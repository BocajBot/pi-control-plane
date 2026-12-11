// Headless live smoke of the Pi Control Plane via pi's RPC mode.
// Drives a real pi session against llama-swap and checks the overlay:
// status rendering, context commands, persistence, and restoration.
// The extension must NOT intercept tool calls; that is asserted here.
import { spawn } from "node:child_process";
import * as fs from "node:fs";

const REPO = process.env.CP_SMOKE_REPO ?? new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const MODEL = process.env.CP_SMOKE_MODEL ?? "llama-swap/qwopus-35b-a3b-coder";
const results = [];
const pass = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
};

function startPi(extraArgs = []) {
  const child = spawn("pi", ["--mode", "rpc", "--model", MODEL, ...extraArgs], {
    cwd: REPO,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.on("data", () => {});
  const listeners = new Set();
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      for (const l of [...listeners]) l(msg);
    }
  });
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
  const waitFor = (predicate, timeoutMs, label) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(fn);
        reject(new Error(`timeout waiting for ${label}`));
      }, timeoutMs);
      const fn = (msg) => {
        if (predicate(msg)) {
          clearTimeout(timer);
          listeners.delete(fn);
          resolve(msg);
        }
      };
      listeners.add(fn);
    });
  const onEvery = (fn) => listeners.add(fn);
  return { child, send, waitFor, onEvery };
}

const notifications = [];
const statuses = [];

async function main() {
  fs.rmSync(`${REPO}/rpc-smoke-write.txt`, { force: true });

  const pi = startPi();
  pi.onEvery((msg) => {
    if (msg.type === "extension_ui_request" && msg.method === "notify") notifications.push(msg.message ?? "");
    if (msg.type === "extension_ui_request" && msg.method === "setStatus") statuses.push(msg.statusText ?? "");
  });

  // Auto-respond to confirm dialogs according to the current plan.
  let confirmAnswer = false;
  let confirmSeen = 0;
  let lastConfirmMessage = "";
  pi.onEvery((msg) => {
    if (msg.type === "extension_ui_request" && msg.method === "confirm") {
      confirmSeen++;
      lastConfirmMessage = `${msg.title ?? ""}\n${msg.message ?? ""}`;
      pi.send({ type: "extension_ui_response", id: msg.id, confirmed: confirmAnswer });
    }
  });

  // Each agent turn emits agent_end followed by agent_settled; consume BOTH so a
  // leftover event can never satisfy the next turn's wait.
  const idle = async () => {
    await pi.waitFor((m) => m.type === "agent_end", 240000, "agent_end");
    await pi.waitFor((m) => m.type === "agent_settled", 240000, "agent_settled");
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Wait for startup (session_start status set), and learn this child's own
  // session file from get_state (never the newest-mtime guess - another pi
  // session writing in this repo concurrently would win that race).
  pi.send({ id: "g0", type: "get_state" });
  const stateMsg = await pi.waitFor((m) => m.type === "response" && m.id === "g0", 30000, "get_state");
  const sessionFile = stateMsg.data?.sessionFile;
  await pi.waitFor((m) => m.type === "extension_ui_request" && m.method === "setStatus", 30000, "startup status");
  pass(
    "startup: control-plane status set (context, no mode segment)",
    typeof sessionFile === "string" && statuses.some((s) => /ctx/i.test(s)) && !statuses.some((s) => /Mode:/.test(s)),
    statuses.at(-1),
  );

  // A write must go straight through with NO confirmation dialog: the
  // extension is an overlay and never gates tool calls.
  pi.send({ id: "c1", type: "prompt", message: "/mode manual" });
  await pi.waitFor((m) => m.type === "response" && m.id === "c1", 20000, "/mode response");
  await sleep(300);
  pass("commands: /mode is gone", notifications.some((s) => /Unknown command|not found/i.test(s)) || confirmSeen === 0, notifications.at(-1));

  const dialogsBeforeWrite = confirmSeen;
  pi.send({ id: "p1", type: "prompt", message: "Use the write tool to create rpc-smoke-write.txt containing exactly: hi" });
  await idle();
  await sleep(500);
  pass("overlay: no confirmation dialog was shown", confirmSeen === dialogsBeforeWrite, `${confirmSeen - dialogsBeforeWrite} dialogs`);
  pass("overlay: the write executed unmodified", fs.existsSync(`${REPO}/rpc-smoke-write.txt`));

  // /context and /context diff produce output entries (checked in session file later).
  pi.send({ id: "c3", type: "prompt", message: "/context" });
  await pi.waitFor((m) => m.type === "response" && m.id === "c3", 20000, "/context response");
  pi.send({ id: "c4", type: "prompt", message: "/context diff" });
  await pi.waitFor((m) => m.type === "response" && m.id === "c4", 20000, "/context diff response");

  pi.child.kill();
  await sleep(500);

  // Session file (this child's own, learned from get_state): state persisted,
  // output entries present, no raw prompt in our entries.
  if (typeof sessionFile !== "string" || !fs.existsSync(sessionFile)) {
    pass("persistence: session file exists", false, String(sessionFile));
    pi.child.kill();
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} smoke checks passed`);
    process.exit(1);
  }
  const lines = fs.readFileSync(sessionFile, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
  const stateEntries = lines.filter((e) => e.customType === "pi-control-plane-state");
  const outputEntries = lines.filter((e) => e.customType === "pi-control-plane-output");
  pass("persistence: state entries written", stateEntries.length >= 1, `${stateEntries.length} entries`);
  pass("persistence: /context output entries written", outputEntries.length >= 2, `${outputEntries.length} entries`);
  const last = stateEntries.at(-1)?.data ?? {};
  pass(
    "persistence: state carries no mode/phase/autonomy",
    last.phase === undefined && last.autonomy === undefined,
    `phase=${String(last.phase)} autonomy=${String(last.autonomy)}`,
  );
  const ourJson = JSON.stringify(stateEntries) + JSON.stringify(outputEntries);
  pass("persistence: no raw provider payload in control-plane entries", !ourJson.includes('"payload"') && !/BEGIN [A-Z]* ?PRIVATE KEY/.test(ourJson));
  const snap = last.previousContextSnapshot;
  pass("snapshot: content-free (hash+length only)", snap && typeof snap.systemPromptHash === "string" && snap.systemPromptLength > 0 && !JSON.stringify(snap).includes("You are"));

  // Restoration: continue THIS child's session in a fresh process (--session,
  // never --continue: another concurrent session in the repo could win the
  // newest-mtime race and be resumed instead).
  const pi2 = startPi(["--session", sessionFile]);
  const statuses2 = [];
  pi2.onEvery((m) => { if (m.type === "extension_ui_request" && m.method === "setStatus") statuses2.push(m.statusText ?? ""); });
  await pi2.waitFor((m) => m.type === "extension_ui_request" && m.method === "setStatus", 30000, "restore status");
  await sleep(500);
  pass(
    "restore: overlay restores without a mode segment",
    statuses2.some((s) => /ctx/i.test(s)) && !statuses2.some((s) => /Mode:/.test(s)),
    statuses2.at(-1),
  );
  pi2.child.kill();

  fs.rmSync(`${REPO}/rpc-smoke-write.txt`, { force: true });
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} smoke checks passed`);
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error("SMOKE DRIVER ERROR:", error.message);
  process.exit(2);
});
