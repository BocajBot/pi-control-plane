/**
 * Integration tests that load the real extension entry against a fake Pi API.
 * Covers wiring that pure-module tests cannot: command handling, restoration,
 * footer/widget rendering, injected context, and tool registration.
 *
 * The control plane is an overlay: nothing here should ever gate a tool call.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import controlPlaneExtension, {
  buildDiagnosticEntry,
  describeDiagnostic,
  formatDiagnosticLine,
} from "../extensions/control-plane.ts";
import { STATE_ENTRY_TYPE, DIAGNOSTIC_ENTRY_TYPE } from "../src/control-plane/types.ts";

// Harness must never contact a real billing account inherited from the shell.
const savedCreditEnv = ["OPENROUTER_API_KEY", "OPENROUTER_MANAGEMENT_KEY"].map((key) => [key, process.env[key]] as const);
test.before(() => { for (const [key] of savedCreditEnv) delete process.env[key]; });
test.after(() => { for (const [key, value] of savedCreditEnv) { if (value !== undefined) process.env[key] = value; } });

type Handler = (event: unknown, ctx: unknown) => unknown;

class FakePi {
  handlers = new Map<string, Handler[]>();
  commands = new Map<string, { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }>();
  shortcuts = new Map<string, (ctx: unknown) => unknown>();
  /** Loosely typed: this test double only needs enough of ToolDefinition's
   * shape to invoke a tool's execute() from a test, not the full pi type. */
  tools = new Map<string, { name: string; execute: (...args: unknown[]) => unknown }>();
  entries: { type: string; customType: string; data: unknown }[] = [];
  sentUserMessages: string[] = [];
  sentMessages: { message: { customType: string; content: string; display: boolean }; options: unknown }[] = [];
  sendMessage(message: { customType: string; content: string; display: boolean }, options: unknown) {
    this.sentMessages.push({ message, options });
  }
  activeTools = ["read", "bash", "edit", "write", "grep", "find", "ls"];
  thinkingLevel = "medium";
  getThinkingLevel() {
    return this.thinkingLevel;
  }

  on(event: string, handler: Handler) {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }
  registerCommand(name: string, options: { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }) {
    this.commands.set(name, options);
  }
  registerShortcut(key: string, options: { handler: (ctx: unknown) => unknown }) {
    this.shortcuts.set(key, options.handler);
  }
  registerTool(tool: { name: string; execute: (...args: unknown[]) => unknown }) {
    this.tools.set(tool.name, tool);
    if (!this.activeTools.includes(tool.name)) this.activeTools.push(tool.name);
  }
  registerEntryRenderer() {}
  appendEntry(customType: string, data?: unknown) {
    this.entries.push({ type: "custom", customType, data: JSON.parse(JSON.stringify(data ?? null)) });
  }
  sendUserMessage(content: string) {
    this.sentUserMessages.push(content);
  }
  // Includes a couple of extras beyond what any shipped profile lists (like
  // local_web_search and todo, standing in for other installed extensions'
  // tools) so "minimal" and "all minus alwaysDisabledTools" are never
  // coincidentally the same set here, the way they would be in a toy
  // universe of exactly minimal's own tools + one extra.
  allToolNames = ["read", "bash", "edit", "write", "grep", "find", "ls", "web_search", "local_web_search", "transcribe_audio", "generate_image", "todo"];
  getActiveTools() {
    return [...this.activeTools];
  }
  getAllTools() {
    return this.allToolNames.map((name) => ({ name, description: `${name} tool`, parameters: {}, sourceInfo: {} }));
  }
  setActiveTools(names: string[]) {
    this.activeTools = [...names];
  }
  getCommands() {
    return [];
  }
  async emit(event: string, payload: unknown, ctx: unknown): Promise<unknown> {
    let result: unknown;
    for (const handler of this.handlers.get(event) ?? []) {
      const r = await handler(payload, ctx);
      if (r !== undefined) result = r;
    }
    return result;
  }
}

interface FakeCtxOptions {
  cwd?: string;
  hasUI?: boolean;
  confirmResult?: boolean;
  branchEntries?: unknown[];
  contextFiles?: { path: string; content: string }[];
  systemPrompt?: string;
  /** When true, ctx.ui.custom is provided (an interactive session with the
   * custom-component primitive). It resolves `customChoice` (default null =
   * escape) WITHOUT invoking the factory, so the real SelectList is never
   * needed in tests. */
  withCustom?: boolean;
  customChoice?: string | null;
  /** Queue of scripted ui.custom results, consumed in order (dialog →
   * recorder → …). Falls back to null once exhausted. Takes precedence over
   * `customChoice`. */
  customChoices?: (string | null)[];
}

function makeCtx(options: FakeCtxOptions = {}) {
  const notifications: { message: string; type?: string }[] = [];
  const statuses: Record<string, string | undefined> = {};
  const widgets: Record<string, string[] | undefined> = {};
  const customCalls: unknown[] = [];
  const ui: Record<string, unknown> = {
    notify: (message: string, type?: string) => notifications.push({ message, type }),
    confirm: async () => options.confirmResult ?? false,
    setStatus: (key: string, text: string | undefined) => {
      statuses[key] = text;
    },
    setWidget: (key: string, content: string[] | undefined) => {
      widgets[key] = content;
    },
  };
  if (options.withCustom) {
    // Resolve the scripted choice without invoking the factory (so the real
    // SelectList never has to load under the test harness).
    const queue = options.customChoices;
    ui.custom = async (factory: unknown) => {
      customCalls.push(factory);
      if (queue !== undefined) return queue.length > 0 ? queue.shift() : null;
      return options.customChoice === undefined ? null : options.customChoice;
    };
  }
  const ctx = {
    notifications,
    statuses,
    widgets,
    customCalls,
    hasUI: options.hasUI ?? true,
    cwd: options.cwd ?? process.cwd(),
    mode: "tui",
    ui,
    sessionManager: {
      getBranch: () => options.branchEntries ?? [],
    },
    getContextUsage: () => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
    getSystemPrompt: () => options.systemPrompt ?? "BASE SYSTEM PROMPT",
    getSystemPromptOptions: () => ({
      cwd: options.cwd ?? process.cwd(),
      contextFiles: options.contextFiles ?? [],
      skills: [],
    }),
    model: { id: "test-model", provider: "test-provider", contextWindow: 1000 },
    isIdle: () => true,
  };
  return ctx;
}

function tmpRoot(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cp-harness-")));
}

/**
 * File-scoped fake pi agent dir, so no test can touch the real ~/.pi/agent
 * (model usage, task state, keybindings). Nothing needs seeding in it: the
 * extension no longer keeps consent or policy state there.
 */
const harnessAgentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cp-harness-agent-")));
test.after(() => fs.rmSync(harnessAgentDir, { recursive: true, force: true }));

async function boot(): Promise<FakePi> {
  // Default to the seeded fake agent dir unless the test set its own.
  process.env.PI_CODING_AGENT_DIR ??= harnessAgentDir;
  const pi = new FakePi();
  await controlPlaneExtension(pi as never);
  return pi;
}

test("registers the commands, the local_web_search tool, and the shortcuts", async () => {
  const pi = await boot();
  for (const name of ["clear", "context", "scratchpad", "task", "effort", "todo-clear", "control-reload", "control-ui"]) {
    assert.ok(pi.commands.has(name), `missing /${name}`);
  }
  // Enforcement surfaces are gone: no mode, sandbox, rule, or
  // keybind-consent commands.
  for (const name of ["mode", "bwrap", "harness-rules", "control-keys", "harness-thinking-budget"]) {
    assert.ok(!pi.commands.has(name), `/${name} should no longer be registered`);
  }
  assert.ok(!pi.commands.has("phase") && !pi.commands.has("autonomy"), "no phase/autonomy commands");
  assert.ok(pi.tools.has("local_web_search"), "local_web_search tool not registered");
  for (const key of ["alt+c", "alt+s", "alt+h", "alt+i", "alt+o", "ctrl+alt+b", "ctrl+alt+e", "ctrl+alt+t", "ctrl+alt+r"]) {
    assert.ok(pi.shortcuts.has(key), `missing shortcut ${key}`);
  }
  // The mode-cycle hotkeys are gone with the enforcement layer.
  assert.ok(!pi.shortcuts.has("alt+p"), "alt+p mode cycle must be removed");
});

test("ctrl+alt+r dispatches reload as a command, not a model prompt, and refuses while busy", async () => {
  const pi = await boot();
  const ctx = makeCtx({ cwd: tmpRoot() });
  const sent: { text: string; options: unknown }[] = [];
  pi.sendUserMessage = (text: string, options?: unknown) => { sent.push({ text, options }); };
  let reloads = 0;
  const commandCtx = { ...ctx, reload: async () => { reloads++; } };

  await pi.shortcuts.get("ctrl+alt+r")!(ctx);
  assert.deepEqual(sent, [{ text: "/control-reload", options: { expandPromptTemplates: true } }]);
  assert.equal(reloads, 0, "shortcut dispatch is not itself a completed reload");
  await pi.commands.get(sent[0].text.slice(1))!.handler("", commandCtx);
  assert.equal(reloads, 1);

  ctx.isIdle = () => false;
  await pi.shortcuts.get("ctrl+alt+r")!(ctx);
  assert.equal(sent.length, 1, "busy shortcut must not queue a prompt");
  await pi.commands.get("control-reload")!.handler("", { ...commandCtx, isIdle: () => false });
  assert.equal(reloads, 1, "command rechecks idle state");
  assert.ok(ctx.notifications.some((n) => /busy/.test(n.message)));
});

test("/clear starts a fresh session as an alias for /new", async () => {
  const pi = await boot();
  const ctx = makeCtx();
  let newSessions = 0;
  Object.assign(ctx, {
    newSession: async () => {
      newSessions++;
      return { cancelled: false };
    },
  });

  await pi.commands.get("clear")!.handler("", ctx);

  assert.equal(newSessions, 1);
});

test("state restores across sessions from persisted entries (toggles)", async () => {
  const pi = await boot();
  const root = tmpRoot();
  const ctx = makeCtx({ cwd: root });
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  await pi.commands.get("context")!.handler("toggle tool:bash", ctx);
  assert.ok(!pi.activeTools.includes("bash"), "bash removed from active tools");

  // New process: fresh extension instance restores from the persisted entries.
  const pi2 = new (pi.constructor as new () => FakePi)();
  await controlPlaneExtension(pi2 as never);
  const ctx2 = makeCtx({ cwd: root, branchEntries: pi.entries.filter((e) => e.customType === STATE_ENTRY_TYPE) });
  await pi2.emit("session_start", { type: "session_start", reason: "resume" }, ctx2);
  assert.ok(!pi2.activeTools.includes("bash"), "tool toggle reapplied after restore");
  // The footer carries context pressure only — no mode segment at all.
  assert.doesNotMatch(ctx2.statuses["control-plane"] ?? "", /Mode:/);
});

test("legacy mode state restores without a mode segment or a failure", async () => {
  const pi = await boot();
  const ctx = makeCtx({
    cwd: tmpRoot(),
    branchEntries: [
      // A session written by the old enforcement build: valid schema, plus
      // phase/autonomy that the overlay now ignores.
      {
        type: "custom",
        customType: STATE_ENTRY_TYPE,
        data: {
          schemaVersion: 2,
          previousContextSnapshot: null,
          sourceToggles: { "tool:bash": false },
          updatedAt: new Date().toISOString(),
          phase: "execute",
          autonomy: "attended",
        },
      },
    ],
  });
  await pi.emit("session_start", { type: "session_start", reason: "resume" }, ctx);
  assert.doesNotMatch(ctx.statuses["control-plane"] ?? "", /Mode:/);
  assert.ok(!pi.activeTools.includes("bash"), "legacy toggles still restore");
});

test("injected system prompt carries the control-plane block and applies verified file toggles", async () => {
  const pi = await boot();
  const root = tmpRoot();
  const ctx = makeCtx({
    cwd: root,
    contextFiles: [{ path: `${root}/AGENTS.md`, content: "AGENTS FILE CONTENT" }],
  });
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  await pi.commands.get("context")!.handler(`toggle file:${root}/AGENTS.md`, ctx);

  const result = (await pi.emit(
    "before_agent_start",
    {
      type: "before_agent_start",
      prompt: "user prompt",
      systemPrompt: "BASE PROMPT\nAGENTS FILE CONTENT\nEND",
      systemPromptOptions: { cwd: root, contextFiles: [{ path: `${root}/AGENTS.md`, content: "AGENTS FILE CONTENT" }], skills: [] },
    },
    ctx,
  )) as { systemPrompt?: string };
  assert.ok(!result?.systemPrompt?.includes("AGENTS FILE CONTENT"), "disabled file must be excised");
});

test("failed excision re-enables the source and warns (never silently claims disabled)", async () => {
  const pi = await boot();
  const root = tmpRoot();
  const filePath = `${root}/AGENTS.md`;
  const ctx = makeCtx({ cwd: root, contextFiles: [{ path: filePath, content: "CONTENT NOT IN PROMPT" }] });
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  await pi.commands.get("context")!.handler(`toggle file:${filePath}`, ctx);
  await pi.emit(
    "before_agent_start",
    {
      type: "before_agent_start",
      prompt: "p",
      systemPrompt: "PROMPT WITHOUT THAT CONTENT",
      systemPromptOptions: { cwd: root, contextFiles: [{ path: filePath, content: "CONTENT NOT IN PROMPT" }], skills: [] },
    },
    ctx,
  );
  assert.ok(ctx.notifications.some((n) => /could not verifiably exclude/i.test(n.message)));
});

test("unknown toggle target produces an actionable error, not a state change", async () => {
  const pi = await boot();
  const ctx = makeCtx({ cwd: tmpRoot() });
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  await pi.commands.get("context")!.handler("toggle definitely-not-a-source", ctx);
  assert.ok(ctx.notifications.some((n) => /unknown source/i.test(n.message)));
});

test("context overlay: /context restore with no override says so; ctrl+alt+e registered", async () => {
  const pi = await boot();
  const ctx = makeCtx({ cwd: tmpRoot() });
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  assert.ok(pi.shortcuts.has("ctrl+alt+e"), "ctrl+alt+e shortcut registered");
  await pi.commands.get("context")!.handler("restore", ctx);
  assert.ok(ctx.notifications.some((n) => /no context override/i.test(n.message)));
});

test("alt+h and alt+s registered; alt+h without modal support falls back to chat output", async () => {
  const pi = await boot();
  const ctx = makeCtx({ cwd: tmpRoot() });
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  assert.ok(pi.shortcuts.has("alt+h"));
  assert.ok(pi.shortcuts.has("alt+s"));
  assert.ok(pi.shortcuts.has("ctrl+alt+t"));
  assert.ok(!pi.shortcuts.has("alt+t"), "Alt+T belongs to tmux");
  await pi.shortcuts.get("alt+h")!(ctx);
  const output = pi.entries.find((e) => e.customType === "pi-control-plane-output");
  assert.ok(output, "cheat sheet emitted as chat entry when no modal UI exists");
  assert.ok(JSON.stringify(output!.data).includes("ctrl+alt+e"));
});

test("/context profile applies loadouts, lists them, and 'all' restores", async () => {
  const pi = await boot();
  const ctx = makeCtx({ cwd: tmpRoot() });
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);


  await pi.commands.get("context")!.handler("profile minimal", ctx);
  assert.ok(!pi.activeTools.includes("web_search"), "profile must remove unlisted tools");
  assert.ok(pi.activeTools.includes("bash"));
  assert.ok(ctx.notifications.some((n) => /Profile "minimal"/.test(n.message)));

  await pi.commands.get("context")!.handler("profile", ctx);
  const listing = pi.entries.filter((e) => e.customType === "pi-control-plane-output").at(-1);
  const listingText = JSON.stringify(listing?.data);
  assert.ok(/minimal/.test(listingText) && /reading/.test(listingText) && /Active: minimal/.test(listingText));

  await pi.commands.get("context")!.handler("profile all", ctx);
  assert.ok(pi.activeTools.includes("local_web_search"), "'all' re-enables everything not always-disabled");
  assert.ok(
    !pi.activeTools.includes("web_search"),
    "except alwaysDisabledTools (policy/profiles.json) - 'all' does not mean literally all",
  );
  assert.ok(
    ctx.notifications.some((n) => /kept off/.test(n.message)),
    "the override is explained in the notification, not silent",
  );

  await pi.commands.get("context")!.handler("profile bogus", ctx);
  assert.ok(ctx.notifications.some((n) => /Unknown profile "bogus"/.test(n.message)));
});

test("applied profile persists and is restored in a new session", async () => {
  const pi = await boot();
  const root = tmpRoot();
  const ctx = makeCtx({ cwd: root });
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  await pi.commands.get("context")!.handler("profile reading", ctx);
  // The fake registry registers local_web_search but no pi-web-access
  // tools, so the reading profile's active set is its intersection with the
  // registry: the four core reads plus both registered read-classified tools.
  assert.deepEqual([...pi.activeTools].sort(), ["find", "grep", "local_web_search", "ls", "read", "todo"]);

  const pi2 = new (pi.constructor as new () => FakePi)();
  await controlPlaneExtension(pi2 as never);
  const ctx2 = makeCtx({ cwd: root, branchEntries: pi.entries.filter((e) => e.customType === STATE_ENTRY_TYPE) });
  await pi2.emit("session_start", { type: "session_start", reason: "resume" }, ctx2);
  // Registered extension tools begin active, matching Pi's registry. Restore
  // removes profile-disabled tools and retains enabled reading tools.
  assert.deepEqual([...pi2.activeTools].sort(), ["find", "grep", "local_web_search", "ls", "read", "todo"], "profile toggles reapplied on restore");
});

test("/scratchpad: add, list, remove, clear round-trip and persist across a session restore", async () => {
  const pi = await boot();
  const root = tmpRoot();
  const ctx = makeCtx({ cwd: root });
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);


  await pi.commands.get("scratchpad")!.handler("add remember to check the config", ctx);
  assert.ok(ctx.notifications.some((n) => /added/i.test(n.message)));

  await pi.commands.get("scratchpad")!.handler("", ctx);
  const listEntry = pi.entries.at(-1);
  assert.equal(listEntry?.customType, "pi-control-plane-output");
  const listLines = (listEntry?.data as { lines: string[] }).lines;
  assert.ok(listLines.some((l) => l.includes("remember to check the config")));

  // Persists across a fresh session restore, same as control-plane state.
  const pi2 = new (pi.constructor as new () => FakePi)();
  await controlPlaneExtension(pi2 as never);
  const ctx2 = makeCtx({ cwd: root, branchEntries: pi.entries });
  await pi2.emit("session_start", { type: "session_start", reason: "resume" }, ctx2);
  await pi2.commands.get("scratchpad")!.handler("", ctx2);
  const restoredLines = (pi2.entries.at(-1)?.data as { lines: string[] }).lines;
  assert.ok(restoredLines.some((l) => l.includes("remember to check the config")));

  // Injected into the system prompt each turn.
  const result = (await pi2.emit(
    "before_agent_start",
    { type: "before_agent_start", prompt: "user prompt", systemPrompt: "BASE", systemPromptOptions: { cwd: root, contextFiles: [], skills: [] } },
    ctx2,
  )) as { systemPrompt?: string };
  assert.ok(result?.systemPrompt?.includes("[SCRATCHPAD]"));
  assert.ok(result?.systemPrompt?.includes("remember to check the config"));

  // Remove by id, then clear.
  const noteId = listLines.find((l) => l.trim().startsWith("("))?.trim().match(/\(([a-z0-9]+)\)/)?.[1];
  assert.ok(noteId, "could not parse a note id out of the rendered list");
  await pi.commands.get("scratchpad")!.handler(`remove ${noteId}`, ctx);
  assert.ok(ctx.notifications.some((n) => /removed/i.test(n.message)));
  await pi.commands.get("scratchpad")!.handler("add another note", ctx);
  await pi.commands.get("scratchpad")!.handler("clear force", ctx);
  assert.ok(ctx.notifications.some((n) => /cleared/i.test(n.message)));
  await pi.commands.get("scratchpad")!.handler("", ctx);
  const finalLines = (pi.entries.at(-1)?.data as { lines: string[] }).lines;
  assert.ok(finalLines.some((l) => /empty/i.test(l)));
});

test("local_web_search tool: registered and returns Pi-native content", async () => {
  const pi = await boot();
  const tool = pi.tools.get("local_web_search");
  assert.ok(tool, "local_web_search must be registered");
  // Executing it does not require network access to prove the wiring: a
  // failed fetch (no searxng reachable in this test environment) still
  // returns a structured, non-throwing result via formatSearchResults.
  // Regression: this tool once returned the legacy `{ output }` shape, which
  // crashed Pi's interactive renderer (getTextOutput reads result.content
  // unconditionally) and killed the whole session. The result MUST carry the
  // Pi-native `content: [{ type: "text", ... }]` array; a bare `output` key
  // is forbidden here.
  const result = (await tool!.execute("call-1", { query: "test query" }, undefined, undefined, {})) as {
    content: { type: string; text: string }[];
    output?: unknown;
  };
  assert.equal(result.output, undefined, "legacy { output } results crash Pi's interactive renderer");
  assert.deepEqual(
    result.content.map(({ type }) => type),
    ["text"],
    "result must be a single text content block",
  );
  assert.ok(result.content[0].text.length > 0);
});

test("transcribe_audio tool: registered sequentially and returns Pi-native content", async () => {
  const pi = await boot();
  const tool = pi.tools.get("transcribe_audio");
  assert.ok(tool, "transcribe_audio must be registered");
  assert.equal(
    tool!.executionMode,
    "sequential",
    "multiple voicemail calls must not race through whisper-server's one model context",
  );
  // A path that cannot exist proves the wiring end to end without needing
  // llama-swap running: the tool must return a structured failure string
  // rather than throwing.
  const result = (await tool!.execute(
    "call-1",
    { path: path.join(os.tmpdir(), "pi-control-plane-no-such-audio.wav") },
    undefined,
    undefined,
    {},
  )) as { content: { type: string; text: string }[]; output?: unknown };
  assert.equal(result.output, undefined, "legacy { output } results crash Pi's interactive renderer");
  assert.deepEqual(
    result.content.map(({ type }) => type),
    ["text"],
    "the TUI expects AgentToolResult.content to be an array of content blocks",
  );
  assert.match(result.content[0]?.text ?? "", /Transcription failed: audio file not found/);
});

test("generate_image tool: registered sequentially and fails structurally before any upload", async () => {
  const pi = await boot();
  const tool = pi.tools.get("generate_image");
  assert.ok(tool, "generate_image must be registered");
  assert.equal(tool!.executionMode, "sequential", "sd-server holds one model context; sibling renders must not race");
  // An invalid size is rejected before the tool touches the network or the
  // output path, which proves the wiring without llama-swap running.
  const result = (await tool!.execute(
    "call-1",
    { prompt: "a cat", path: path.join(os.tmpdir(), "pi-control-plane-never-written.png"), size: "1000x1000" },
    undefined,
    undefined,
    {},
  )) as { content: { type: string; text: string }[]; output?: unknown };
  assert.equal(result.output, undefined, "legacy { output } results crash Pi's interactive renderer");
  assert.deepEqual(result.content.map(({ type }) => type), ["text"]);
  assert.match(result.content[0]?.text ?? "", /Image generation failed: size must be/);
  assert.equal(fs.existsSync(path.join(os.tmpdir(), "pi-control-plane-never-written.png")), false);
});

// Optional live check of the real transport (fetch, FormData, PNG write)
// against llama-swap's `qwen-image` entry. Loads sd-server onto the XTX and
// evicts whatever chat model is resident, so it only runs when asked:
//   CP_LIVE_IMAGEGEN=1 node --test tests/extension-harness.test.ts
test("generate_image tool (live, CP_LIVE_IMAGEGEN=1): renders a PNG through llama-swap", { skip: process.env.CP_LIVE_IMAGEGEN !== "1" }, async () => {
  const pi = await boot();
  const tool = pi.tools.get("generate_image");
  assert.ok(tool);
  const out = path.join(tmpRoot(), "live", "smoke.png");
  const result = (await tool!.execute(
    "call-live",
    { prompt: "a small wooden boat on a calm lake at dawn", path: out, size: "512x512", seed: 7 },
    undefined,
    undefined,
    {},
  )) as { content: { type: string; text: string }[] };
  assert.match(result.content[0]?.text ?? "", /^Saved .*smoke\.png \(512x512, seed 7 [0-9.]+s\)\.$/, result.content[0]?.text);
  const bytes = fs.readFileSync(out);
  assert.ok(bytes.length > 10_000, `png too small: ${bytes.length}`);
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG signature");
});

test("diagnostic line: every kind renders its kind and subject, never a bare ?", () => {
  // The bug: a diagnostic with no toolName used to render with a bare "?"
  // placeholder. It must render its real kind + subject.
  const denied = formatDiagnosticLine({ kind: "read-out-of-scope-denied", target: "/etc/hostname", at: "T" });
  assert.ok(!denied.includes('"?"'), "no bare ? placeholder");
  assert.match(denied, /read-out-of-scope-denied \/etc\/hostname \(T\)/);

  const consult = formatDiagnosticLine({ kind: "advisor-consult", at: "T" });
  assert.ok(!consult.includes('"?"'));
  assert.match(consult, /advisor-consult \(T\)/);

  // A kind with no name shows no "?" either.
  assert.ok(!formatDiagnosticLine({ kind: "backup-before-edit-failed", at: "T" }).includes('"?"'));
});

test("minimal UI renders one row, hides counters, and details remains available", async () => {
  const pi = new FakePi();
  await controlPlaneExtension(pi as never);
  const ctx = makeCtx();
  Object.assign(ctx.sessionManager, {
    getEntries: () => [], getCwd: () => "/work/project", getSessionName: () => undefined,
  });
  let footer: { render: (width: number) => string[] } | undefined;
  let counter: { render: (width: number) => string[] } | undefined;
  let cwdWidget: { render: (width: number) => string[] } | undefined;
  const colors: { color: string; text: string }[] = [];
  const theme = { fg: (color: string, text: string) => {
    colors.push({ color, text });
    return text;
  } };
  ctx.ui.setFooter = (factory: Function) => {
    footer = factory({}, theme, {
      getGitBranch: () => "main", getAvailableProviderCount: () => 1,
      getExtensionStatuses: () => new Map(Object.entries(ctx.statuses).filter(([, value]) => value !== undefined)),
    });
  };
  ctx.ui.getEditorText = () => "draft";
  ctx.ui.setWidget = (key: string, factory: unknown) => {
    if (key === "control-plane-draft-counter" && typeof factory === "function") counter = factory({}, theme);
    if (key === "control-plane-cwd" && typeof factory === "function") cwdWidget = factory({}, theme);
  };
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  assert.ok(footer);
  assert.ok(counter);
  assert.ok(cwdWidget);
  // The directory is its own row above the editor, not part of the status row.
  assert.deepEqual(cwdWidget.render(140), [" /work/project"]);
  for (const width of [30, 40]) {
    assert.match(cwdWidget.render(width)[0]!, /project/, `cwd widget keeps the tail at ${width} cols`);
  }
  assert.ok(cwdWidget.render(24)[0]!.endsWith("project"), "narrow widget shows the deepest directory");
  assert.ok(cwdWidget.render(8).every((line) => line.length <= 8));
  // One natural-width status row. No reserved blank rows or 100-column cap.
  const initial = footer.render(140);
  assert.deepEqual(initial, [
    // The model leads the row: it is what the user reads first. No mode
    // segment (the overlay only reports state). Context reads as used/window
    // (fixture: 100 of 1000), not a bare percent, so the loaded model's
    // context size is always on screen.
    " test-provider/test-model  ·  ctx ~100/1.0k  ·  OpenRouter loading  ·  alt+h help",
  ]);
  assert.match(initial[0], /^ test-provider\/test-model  ·  ctx ~100\/1\.0k  ·  OpenRouter loading/);
  assert.equal(footer.render(80).length, 1);
  assert.deepEqual(counter.render(80), []);
  assert.ok(colors.some((item) => item.color === "footerYellow" && item.text.includes("project")),
    "cwd uses the yellow accent");
  assert.doesNotMatch(initial[0]!, /work\/project/, "cwd is not repeated in the status row");
  for (const width of [0, 1, 12, 24, 40, 80, 120]) {
    assert.ok(footer.render(width).every((line) => line.length <= width));
  }
  // A clipped tail used to remove the model entirely on narrow terminals;
  // low-value segments (help, cache, credits, ctx) now give way first.
  for (const width of [12, 14, 24, 40, 60]) {
    const row = footer.render(width)[0]!;
    assert.match(row, /test-model/, `loaded model stays visible at ${width} cols: ${row}`);
    assert.match(row, /^ (test-provider\/)?test-model/, `model leads the row at ${width} cols: ${row}`);
    if (width >= 30) assert.match(row, /^ test-provider\/test-model/, `provider shown when it fits at ${width} cols: ${row}`);
  }

  assert.deepEqual(footer.render(200), initial);
  ctx.statuses.lsp = "\x1b[90mLSP Inactive\x1b[0m";
  assert.equal(footer.render(80).length, 1, "idle status does not reserve a row");
  ctx.statuses.lsp = "LSP Error: server disconnected";
  assert.equal(footer.render(120).length, 2);
  assert.match(footer.render(80).join("\n"), /LSP Error/);
  ctx.statuses.lsp = "LSP Inactive";
  ctx.statuses.other = "External operation running";
  assert.match(footer.render(80).join("\n"), /External operation running/);
  await pi.commands.get("control-ui")!.handler("details", ctx);
  assert.match(footer.render(80).join("\n"), /context/);
  assert.match(footer.render(80).join("\n"), /LSP Inactive/);
  assert.match(footer.render(80).join("\n"), /OpenRouter/);
  // Detailed line 2 is stats-left/model-right; narrow widths shrink the stats
  // instead of dropping the model.
  for (const width of [20, 30, 40]) {
    assert.match(footer.render(width).join("\n"), /test-model/, `detailed footer keeps the model at ${width} cols`);
  }
  assert.equal(counter.render(80).length, 2);
  assert.ok(counter.render(8).every((line) => line.length <= 8));
  await pi.commands.get("control-ui")!.handler("minimal", ctx);
  assert.deepEqual(counter.render(80), []);
  ctx.getContextUsage = () => ({ tokens: 950, contextWindow: 1000, percent: 95 });
  colors.length = 0;
  footer.render(80);
  assert.ok(colors.some((item) => item.color === "error" && item.text.includes("95%")));
  const narrow = footer.render(12);
  assert.ok(narrow.every((line) => line.length <= 12));
  // Every attention row carries the 1-column grid pad; final row is status.
  assert.ok(narrow.slice(0, -1).every((line) => line.startsWith(" ")), "attention rows sit on the grid");
  assert.match(narrow.map((line) => line.replace(/^ /, "")).join(""), /Context ~95% estimated — \/compact/);
});


test("footer stays coloured on a stock theme (unknown token names throw, like real Pi)", async () => {
  // Regression: Pi's Theme.fg THROWS on an unknown token name, and no shipped
  // theme defines the extension's "footerYellow"/"footerPurple" tokens. A
  // muted fallback made the model name and balance delta invisible grey, so
  // the status row lost all colour. The fallback must be a bright stock role.
  const STOCK = new Set([
    "accent", "border", "borderAccent", "borderMuted", "success", "error",
    "warning", "muted", "dim", "text", "thinkingText",
  ]);
  const pi = new FakePi();
  await controlPlaneExtension(pi as never);
  const ctx = makeCtx();
  Object.assign(ctx.sessionManager, {
    getEntries: () => [], getCwd: () => "/work/project", getSessionName: () => undefined,
  });
  let footer: { render: (width: number) => string[] } | undefined;
  const colors: { color: string; text: string }[] = [];
  const theme = {
    fg: (color: string, text: string) => {
      if (!STOCK.has(color)) throw new Error(`Unknown theme color: ${color}`);
      colors.push({ color, text });
      return text;
    },
  };
  ctx.ui.setFooter = (factory: Function) => {
    footer = factory({}, theme, {
      getGitBranch: () => "main", getAvailableProviderCount: () => 1,
      getExtensionStatuses: () => new Map(Object.entries(ctx.statuses).filter(([, value]) => value !== undefined)),
    });
  };
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  assert.ok(footer);
  for (const width of [40, 80, 140]) {
    colors.length = 0;
    footer.render(width);
    assert.ok(
      colors.some((c) => c.color === "warning" && c.text.includes("test-model")),
      `the loaded model keeps its accent at ${width} cols`,
    );
  }
});

test("thinking level rides a heat ramp and escalates with effort", async () => {
  // Fire palette: the footer level uses Pi's thinking* tokens, the same scale
  // as thinking borders (off = cold ash → max = white-hot). The theme here is
  // strict like real Pi (unknown token names throw), so a level whose token is
  // missing must degrade instead of taking the footer down.
  const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const STOCK = new Set([
    "accent", "border", "borderAccent", "borderMuted", "success", "error",
    "warning", "muted", "dim", "text", "thinkingText",
    ...LEVELS.map((level) => `thinking${level.charAt(0).toUpperCase()}${level.slice(1)}`),
  ]);
  const pi = new FakePi();
  await controlPlaneExtension(pi as never);
  const ctx = makeCtx();
  Object.assign(ctx.sessionManager, {
    getEntries: () => [], getCwd: () => "/work/project", getSessionName: () => undefined,
  });
  ctx.model = { id: "test-model", provider: "test-provider", contextWindow: 1000, reasoning: true };
  let footer: { render: (width: number) => string[] } | undefined;
  const colors: { color: string; text: string }[] = [];
  ctx.ui.setFooter = (factory: Function) => {
    footer = factory({}, { fg: (color: string, text: string) => {
      if (!STOCK.has(color)) throw new Error(`Unknown theme color: ${color}`);
      colors.push({ color, text });
      return `[${color}]${text}`;
    } }, {
      getGitBranch: () => "main", getAvailableProviderCount: () => 1,
      getExtensionStatuses: () => new Map(Object.entries(ctx.statuses).filter(([, value]) => value !== undefined)),
    });
  };
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  assert.ok(footer);
  const seen: string[] = [];
  for (const level of LEVELS) {
    pi.thinkingLevel = level;
    colors.length = 0;
    footer.render(140);
    const token = `thinking${level.charAt(0).toUpperCase()}${level.slice(1)}`;
    assert.ok(colors.some((c) => c.color === token && c.text === level),
      `${level} is painted with ${token}`);
    assert.ok(!colors.some((c) => c.color === "footerYellow" && c.text === level),
      `${level} never borrows the model's yellow`);
    seen.push(token);
  }
  // The ramp is ordered and distinct: every level gets its own heat colour.
  assert.equal(new Set(seen).size, LEVELS.length);
  // A level with no token yet degrades to muted, never throws.
  pi.thinkingLevel = "ultra";
  colors.length = 0;
  footer.render(140);
  assert.ok(colors.some((c) => c.color === "muted" && c.text === "ultra"));
  // Model + level lead the row (far left), ahead of context. The model's
  // footerYellow token is absent on stock themes, so it takes the `warning`
  // role — the same fallback that keeps the cwd row yellow.
  pi.thinkingLevel = "high";
  const row = footer.render(140)[0]!;
  assert.match(row, /^ \[warning\]test-provider\/test-model\[dim\] · \[muted\]thinking \[thinkingHigh\]high/, row);
});

test("top-right context tools header reads active registry on every render", async () => {
  const pi = new FakePi();
  await controlPlaneExtension(pi as never);
  const ctx = makeCtx();
  let header: { render: (width: number) => string[] } | undefined;
  ctx.ui.setHeader = (factory: Function) => {
    header = factory({}, { fg: (_color: string, text: string) => text });
  };
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  assert.ok(header);
  assert.ok(
    !ctx.notifications.some((notification) => /Profile "minimal"/.test(notification.message)),
    "fresh-session profile confirmation stays in the persistent header",
  );
  assert.equal(header.render(80).length, 1, "header is one line");
  assert.ok(header.render(80)[0].startsWith(" PROFILE minimal"), "profile and left grid");
  pi.setActiveTools(["read", "custom_tool"]);
  assert.match(header.render(80).join("\n"), /PROFILE custom/);
  assert.match(header.render(80).join("\n"), /custom_tool · read/);
  assert.doesNotMatch(header.render(80).join("\n"), /bash/);
  await pi.commands.get("context")!.handler("toggle tool:read", ctx);
  assert.match(header.render(80).join("\n"), /TOOLS 1/);
  assert.doesNotMatch(header.render(80).join("\n"), /read/);
  await pi.commands.get("context")!.handler("profile reading", ctx);
  const rendered = header.render(120).join("\n");
  for (const tool of pi.getActiveTools()) assert.ok(rendered.includes(tool));
  pi.setActiveTools(pi.allToolNames);
  // 140 columns: generate_image lengthens the seven-name grid past what 120 fits before the shortcut.
  assert.match(header.render(140)[0], /\+5 more  ·  ctrl\+alt\+t/, "12 tools collapse to 7 + more");
  for (const width of [1, 12, 40, 80]) assert.ok(header.render(width).every((line) => line.length <= width));
});

test("/task add appends, persists, repaints, and informs the current model without starting a turn", async () => {
  const previous = process.env.PI_CONTROL_PLANE_STATE_DIR;
  const stateDirectory = tmpRoot();
  const workspace = tmpRoot();
  process.env.PI_CONTROL_PLANE_STATE_DIR = stateDirectory;
  try {
    const pi = await boot();
    const ctx = makeCtx({ cwd: workspace });
    let renders = 0;
    let overlay: { render(width: number): string[] } | undefined;
    ctx.ui.setWidget = (key: string, factory: unknown) => {
      if (key !== "control-plane-todo" || typeof factory !== "function") return;
      factory({
        requestRender() { renders++; },
        showOverlay(component: { render(width: number): string[] }) { overlay = component; return { hide() {} }; },
      }, { fg: (_color: string, text: string) => text });
    };
    await pi.emit("session_start", { reason: "startup" }, ctx);
    const tool = pi.tools.get("todo")!;
    await tool.execute("seed", { op: "add", text: "Existing task" }, undefined, undefined, ctx);
    const command = pi.commands.get("task")!;
    const before = renders;
    await command.handler("add User task", ctx);
    ctx.isIdle = () => false;
    await command.handler("add Busy task", ctx);
    assert.ok(renders > before);
    assert.match(overlay!.render(44).join("\n"), /User task/);
    assert.equal(pi.sentMessages.length, 2);
    for (const sent of pi.sentMessages) {
      assert.equal(sent.message.customType, "pi-control-plane-task-added");
      assert.equal(sent.message.display, true);
      assert.deepEqual(sent.options, { deliverAs: "steer", triggerTurn: false });
      assert.match(sent.message.content, /already tracked; do not add a duplicate/);
    }
    assert.match(pi.sentMessages[0].message.content, /Added \[2\] User task/);
    assert.match(pi.sentMessages[1].message.content, /Added \[3\] Busy task/);
    const { readWorkspaceTodo } = await import("../src/control-plane/todo-store.ts");
    assert.deepEqual(readWorkspaceTodo(workspace).todo?.items.map((i) => i.text), ["Existing task", "User task", "Busy task"]);
    const injection = await pi.emit("before_agent_start", {
      systemPrompt: "BASE", systemPromptOptions: ctx.getSystemPromptOptions(),
    }, ctx);
    assert.match(JSON.stringify(injection), /User task/);
    const count = pi.entries.length;
    for (const args of ["", "add", "add   ", "remove 1", `add ${"x".repeat(501)}`]) await command.handler(args, ctx);
    assert.equal(pi.entries.length, count, "invalid input must not mutate state");
    assert.equal(pi.sentMessages.length, 2, "invalid input must not notify model");
    const restored = await boot();
    const restoredCtx = makeCtx({ cwd: workspace });
    await restored.emit("session_start", { reason: "new" }, restoredCtx);
    const list = await restored.tools.get("todo")!.execute("list", { op: "list" }, undefined, undefined, restoredCtx);
    assert.match(JSON.stringify(list), /User task/);
    pi.sendMessage = () => { throw Error("delivery unavailable"); };
    await command.handler("add Retain after notification failure", ctx);
    assert.equal(readWorkspaceTodo(workspace).todo?.items.length, 4);
    assert.ok(ctx.notifications.some((n) => /Model notification failed/.test(n.message)));
  } finally {
    if (previous === undefined) delete process.env.PI_CONTROL_PLANE_STATE_DIR;
    else process.env.PI_CONTROL_PLANE_STATE_DIR = previous;
    fs.rmSync(stateDirectory, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("/todo-clear removes unfinished tasks, persists empty state, and refreshes the widget", async () => {
  const oldStateDirectory = process.env.PI_CONTROL_PLANE_STATE_DIR;
  const stateDirectory = tmpRoot();
  const workspace = tmpRoot();
  process.env.PI_CONTROL_PLANE_STATE_DIR = stateDirectory;
  try {
    const pi = await boot();
    const ctx = makeCtx({ branchEntries: [], cwd: workspace });
    let renderRequests = 0;
    let overlay: { render(width: number): string[] } | undefined;
    ctx.ui.setWidget = (key: string, factory: unknown) => {
      if (key !== "control-plane-todo" || typeof factory !== "function") return;
      factory({
        requestRender: () => { renderRequests++; },
        showOverlay: (component: { render(width: number): string[] }) => {
          overlay = component;
          return { hide() {} };
        },
      }, { fg: (_color: string, text: string) => text });
    };
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    const tool = pi.tools.get("todo")!;
    await tool.execute("add-1", { op: "add", text: "Unfinished task" }, undefined, undefined, ctx);
    await tool.execute("add-2", { op: "add", text: "Another unfinished task" }, undefined, undefined, ctx);
    assert.match(overlay!.render(44).join("\n"), /Unfinished task/);
    const command = pi.commands.get("todo-clear");
    assert.ok(command, "/todo-clear is registered");
    const before = renderRequests;
    await command.handler("", ctx);
    assert.ok(renderRequests > before, "clear requests a fresh frame");
    assert.deepEqual(overlay!.render(44), []);
    const { readWorkspaceTodo } = await import("../src/control-plane/todo-store.ts");
    const saved = readWorkspaceTodo(workspace).todo;
    assert.ok(saved);
    assert.deepEqual(saved.items, []);
    assert.equal(saved.nextId, 3, "clearing must not reuse task IDs");
    assert.deepEqual(pi.entries.filter((entry) => entry.customType === "pi-control-plane-todo").at(-1)?.data, saved);
    assert.ok(!pi.entries.some((entry) => entry.customType === "pi-control-plane-todo-complete"), "clearing is not completion");
    const reloaded = await boot();
    const resumedCtx = makeCtx({ branchEntries: [], cwd: workspace });
    await reloaded.emit("session_start", { type: "session_start", reason: "new" }, resumedCtx);
    const listed = await reloaded.tools.get("todo")!.execute("list", { op: "list" }, undefined, undefined, resumedCtx);
    assert.match(JSON.stringify(listed), /No tasks/);
    await command.handler("", ctx);
    assert.ok(ctx.notifications.some((n) => /No tasks to clear/.test(n.message)));
    await tool.execute("add-3", { op: "add", text: "Preserve on invalid args" }, undefined, undefined, ctx);
    await command.handler("unexpected", ctx);
    assert.equal(readWorkspaceTodo(workspace).todo?.items.length, 1);
  } finally {
    if (oldStateDirectory === undefined) delete process.env.PI_CONTROL_PLANE_STATE_DIR;
    else process.env.PI_CONTROL_PLANE_STATE_DIR = oldStateDirectory;
    fs.rmSync(stateDirectory, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("/task clear removes all tasks like /todo-clear and rejects extra args", async () => {
  const oldStateDirectory = process.env.PI_CONTROL_PLANE_STATE_DIR;
  const stateDirectory = tmpRoot();
  const workspace = tmpRoot();
  process.env.PI_CONTROL_PLANE_STATE_DIR = stateDirectory;
  try {
    const pi = await boot();
    const ctx = makeCtx({ branchEntries: [], cwd: workspace });
    let renderRequests = 0;
    let overlay: { render(width: number): string[] } | undefined;
    ctx.ui.setWidget = (key: string, factory: unknown) => {
      if (key !== "control-plane-todo" || typeof factory !== "function") return;
      factory({
        requestRender: () => { renderRequests++; },
        showOverlay: (component: { render(width: number): string[] }) => {
          overlay = component;
          return { hide() {} };
        },
      }, { fg: (_color: string, text: string) => text });
    };
    await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    const tool = pi.tools.get("todo")!;
    await tool.execute("add-1", { op: "add", text: "Unfinished task" }, undefined, undefined, ctx);
    await tool.execute("add-2", { op: "add", text: "Another unfinished task" }, undefined, undefined, ctx);
    const command = pi.commands.get("task")!;
    assert.match(overlay!.render(44).join("\n"), /Unfinished task/);
    await command.handler("clear now", ctx);
    assert.ok(ctx.notifications.some((n) => /Usage: \/task add/.test(n.message)));
    const { readWorkspaceTodo } = await import("../src/control-plane/todo-store.ts");
    assert.equal(readWorkspaceTodo(workspace).todo?.items.length, 2, "extra args must not clear");
    const before = renderRequests;
    await command.handler("CLEAR", ctx);
    assert.ok(renderRequests > before, "clear requests a fresh frame");
    assert.deepEqual(overlay!.render(44), []);
    const saved = readWorkspaceTodo(workspace).todo;
    assert.ok(saved);
    assert.deepEqual(saved.items, []);
    assert.equal(saved.nextId, 3, "clearing must not reuse task IDs");
    assert.ok(!pi.entries.some((entry) => entry.customType === "pi-control-plane-todo-complete"), "clearing is not completion");
    await command.handler("clear", ctx);
    assert.ok(ctx.notifications.some((n) => /No tasks to clear/.test(n.message)));
  } finally {
    if (oldStateDirectory === undefined) delete process.env.PI_CONTROL_PLANE_STATE_DIR;
    else process.env.PI_CONTROL_PLANE_STATE_DIR = oldStateDirectory;
    fs.rmSync(stateDirectory, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("todo uses top-right overlay, repaints immediately, and persists across new sessions", async () => {
  const oldStateDirectory = process.env.PI_CONTROL_PLANE_STATE_DIR;
  const stateDirectory = tmpRoot();
  const workspace = tmpRoot();
  process.env.PI_CONTROL_PLANE_STATE_DIR = stateDirectory;
  try {
    const pi = await boot();
    const ctx = makeCtx({ branchEntries: [], cwd: workspace });
    let overlayWidget: { render(width: number): string[] } | undefined;
    let overlayOptions: Record<string, unknown> | undefined;
    let ownerWidget: { render(width: number): string[]; dispose?(): void } | undefined;
    let renderRequests = 0;
    let overlayHides = 0;
    ctx.ui.setWidget = (key: string, factory: unknown) => {
      if (key !== "control-plane-todo" || typeof factory !== "function") return;
      ownerWidget = factory(
        {
          requestRender: () => { renderRequests++; },
          showOverlay: (component: { render(width: number): string[] }, options: Record<string, unknown>) => {
            overlayWidget = component;
            overlayOptions = options;
            return { hide: () => { overlayHides++; } };
          },
        },
        { fg: (_color: string, text: string) => text },
      );
    };

    await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    assert.equal(overlayOptions?.anchor, "top-right");
    assert.equal(overlayOptions?.nonCapturing, true);
    assert.deepEqual(ownerWidget?.render(80), [], "lifecycle widget consumes no document-flow rows");
    assert.deepEqual(overlayWidget?.render(44), []);

    const tool = pi.tools.get("todo");
    assert.ok(tool);
    assert.match(
      String((tool as unknown as { promptGuidelines?: string[] }).promptGuidelines?.join("\n")),
      /multi-step work.*mark each task done/i,
      "tool prompt tells models to maintain task lifecycle",
    );
    const beforeAdd = renderRequests;
    await tool!.execute("todo-1", { op: "add", text: "Keep visible" }, undefined, undefined, ctx);
    assert.ok(renderRequests > beforeAdd, "task mutation requests an immediate TUI frame");
    assert.match(overlayWidget!.render(44).join("\n"), /○ \[1\] Keep visible/);
    assert.match(overlayWidget!.render(44)[0]!, /╭─* Tasks 0\/1 ─*╮$/);
    assert.ok(pi.entries.some((entry) => entry.customType === "pi-control-plane-todo"));

    const reloaded = await boot();
    const resumedCtx = makeCtx({ branchEntries: [], cwd: workspace });
    let resumedOverlay: { render(width: number): string[] } | undefined;
    resumedCtx.ui.setWidget = (key: string, factory: unknown) => {
      if (key !== "control-plane-todo" || typeof factory !== "function") return;
      factory(
        {
          requestRender() {},
          showOverlay: (component: { render(width: number): string[] }) => {
            resumedOverlay = component;
            return { hide() {} };
          },
        },
        { fg: (_color: string, text: string) => text },
      );
    };
    await reloaded.emit("session_start", { type: "session_start", reason: "new" }, resumedCtx);
    assert.match(resumedOverlay!.render(44).join("\n"), /○ \[1\] Keep visible/);

    const resumedTool = reloaded.tools.get("todo");
    await resumedTool!.execute("todo-2", { op: "done", id: 1 }, undefined, undefined, resumedCtx);
    assert.deepEqual(resumedOverlay!.render(44), [], "completed tasks leave the live widget");
    assert.deepEqual(
      reloaded.entries.find((entry) => entry.customType === "pi-control-plane-todo-complete")?.data,
      { message: "Task [1] - Keep visible has completed." },
      "completion stays visible in the conversation transcript",
    );

    await reloaded.emit("session_tree", { type: "session_tree" }, makeCtx({ branchEntries: [], cwd: workspace }));
    assert.deepEqual(resumedOverlay!.render(44), []);
    ownerWidget?.dispose?.();
    assert.equal(overlayHides, 1, "session UI cleanup removes overlay");
  } finally {
    if (oldStateDirectory === undefined) delete process.env.PI_CONTROL_PLANE_STATE_DIR;
    else process.env.PI_CONTROL_PLANE_STATE_DIR = oldStateDirectory;
    fs.rmSync(stateDirectory, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("describeDiagnostic: glyph/tone/label per kind, unknown kind pending", () => {
  assert.deepEqual(describeDiagnostic({ kind: "blocked-read-before-edit", toolName: "write", at: "T" }), {
    glyph: "✗", tone: "error", label: "Blocked: read before edit", subject: '"write"', at: "T",
  });
  assert.deepEqual(describeDiagnostic({ kind: "backup-before-edit", target: "/p/f", at: "T" }), {
    glyph: "✓", tone: "success", label: "Backup before edit", subject: "/p/f", at: "T",
  });
  const consult = describeDiagnostic({ kind: "advisor-consult" });
  assert.equal(consult.glyph, "◐");
  assert.equal(consult.tone, "warning");
  assert.deepEqual(describeDiagnostic({ kind: "something-new" }), {
    glyph: "○", tone: "dim", label: "something-new", subject: "", at: "",
  });
  for (const data of [{ kind: "something-new" }, { kind: "read-out-of-scope-denied" }, undefined]) {
    const row = describeDiagnostic(data);
    assert.ok(!JSON.stringify(row).includes("?"), "no bare ? anywhere");
  }
});

test("diagnostic entry renderer paints an opaque background and spacing", () => {
  const themeCalls: string[] = [];
  const theme = {
    fg: (color: string, text: string) => { themeCalls.push(`fg:${color}`); return text; },
    bg: (color: string, text: string) => { themeCalls.push(`bg:${color}`); return `[${color}]${text}`; },
  };
  class FakeBox { args: unknown[]; children: unknown[] = []; constructor(...args: unknown[]) { this.args = args; } addChild(c: unknown) { this.children.push(c); } }
  class FakeText { text: string; px?: number; py?: number; constructor(text: string, px?: number, py?: number) { this.text = text; this.px = px; this.py = py; } }
  class FakeContainer { children: unknown[] = []; addChild(c: unknown) { this.children.push(c); } }
  class FakeSpacer { lines?: number; constructor(lines?: number) { this.lines = lines; } }
  const entry = buildDiagnosticEntry(
    { kind: "blocked-read-before-edit", toolName: "write", at: "T" },
    theme,
    { Box: FakeBox as never, Text: FakeText as never, Container: FakeContainer as never, Spacer: FakeSpacer as never },
  ) as FakeContainer;
  assert.equal(entry.children.length, 2);
  const [box, spacer] = entry.children as [FakeBox, FakeSpacer];
  assert.ok(box instanceof FakeBox && spacer instanceof FakeSpacer);
  assert.equal(spacer.lines, 1);
  assert.deepEqual(box.args.slice(0, 2), [1, 0]);
  const bgFn = box.args[2] as (s: string) => string;
  assert.equal(bgFn("x"), "[customMessageBg]x", "Box background paints customMessageBg");
  const text = box.children[0] as FakeText;
  assert.ok(text.text.includes("✗") && text.text.includes("Blocked: read before edit") && text.text.includes('"write"'));
  assert.ok(themeCalls.includes("fg:error") && themeCalls.includes("fg:text") && themeCalls.includes("fg:muted"));
  assert.ok(!themeCalls.includes("fg:accent"), "diagnostic rows never use accent");
  // A theme without bg() (older pi) still renders, just without the background fill.
  const plain = buildDiagnosticEntry({ kind: "advisor-consult" }, { fg: (_c, t) => t }, {
    Box: FakeBox as never, Text: FakeText as never, Container: FakeContainer as never, Spacer: FakeSpacer as never,
  }) as FakeContainer;
  assert.equal((plain.children[0] as FakeBox).args[2], undefined);
});

test("alt+i registered without shadowing Pi's alt+d editor binding", async () => {
  const pi = await boot();
  const branchEntries = [
    { type: "custom", customType: DIAGNOSTIC_ENTRY_TYPE, data: { kind: "advisor-consult", at: "T1" } },
    { type: "message", message: { role: "user" } },
    { type: "custom", customType: DIAGNOSTIC_ENTRY_TYPE, data: { kind: "read-out-of-scope-denied", target: "/etc/x", at: "T2" } },
  ];
  const ctx = makeCtx({ cwd: tmpRoot(), branchEntries });
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  assert.ok(pi.shortcuts.has("alt+i"));
  assert.ok(!pi.shortcuts.has("alt+d"));
  await pi.shortcuts.get("alt+i")!(ctx);
  const output = pi.entries.filter((e) => e.customType === "pi-control-plane-output").at(-1);
  assert.ok(output, "diagnostics emitted as chat entry when no modal UI exists");
  const data = output!.data as { title: string; lines: string[] };
  assert.equal(data.title, "diagnostics");
  assert.deepEqual(data.lines, ["◐ Advisor consult  T1", "✗ Read out of scope /etc/x  T2"]);
});

test("custom render paths never exceed the given width", async () => {
  const stripAnsi = (line: string) => line.replace(/\x1b\[[0-9;:]*m/g, "");
  const widths = [0, 1, 12, 24, 40, 80, 120];
  const check = (label: string, render: (w: number) => string[]) => {
    for (const w of widths) {
      for (const line of render(w)) {
        assert.ok(Array.from(stripAnsi(line)).length <= w, `${label} overflows at ${w}: ${line}`);
      }
    }
  };
  const theme = {
    fg: (_c: string, t: string) => t,
    bg: (_c: string, t: string) => t,
  };
  const tui = { requestRender() {}, stop() {}, start() {} };
  type Factory = (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => { render: (w: number) => string[] };

  const pi = await boot();
  const root = tmpRoot();
  const diagnostics = Array.from({ length: 3 }, (_, i) => ({
    type: "custom", customType: DIAGNOSTIC_ENTRY_TYPE,
    data: { kind: "backup-before-edit", target: `/${"long/".repeat(30)}f${i}.txt`, at: "2026-09-16T00:00:00.000Z" },
  }));
  const ctx = makeCtx({ cwd: root, withCustom: true, customChoice: "no", branchEntries: diagnostics });
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

  for (const key of ["alt+h", "ctrl+alt+t", "alt+i"]) {
    const before = ctx.customCalls.length;
    await pi.shortcuts.get(key)!(ctx);
    assert.equal(ctx.customCalls.length, before + 1, `${key} opened a modal`);
    const component = (ctx.customCalls.at(-1) as Factory)(tui, theme, {}, () => {});
    check(key, component.render);
  }

  // A tool call is never intercepted: no confirm dialog is ever opened.
  const before = ctx.customCalls.length;
  const call = { type: "tool_call", toolCallId: "1", toolName: "bash", input: { command: "x".repeat(300) } };
  const outcome = await pi.emit("tool_call", call, ctx);
  assert.equal(outcome, undefined, "the overlay never answers a tool_call");
  assert.equal(ctx.customCalls.length, before, "no confirmation dialog is shown");
  assert.equal(call.input.command, "x".repeat(300), "the command is never rewritten");
});


test("prompt lifecycle refreshes credits without blocking and exposes timing", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response(JSON.stringify({ data: { total_credits: 10, total_usage: requests / 100 } }));
  };
  try {
    const pi = new FakePi();
    await controlPlaneExtension(pi as never);
    const ctx = makeCtx();
    Object.assign(ctx.sessionManager, {
      getCwd: () => "/work/project", getSessionName: () => undefined, getEntries: () => [],
    });
    let footer: { render: (width: number) => string[] } | undefined;
    ctx.ui.setFooter = (factory: Function) => {
      footer = factory({}, { fg: (_color: string, text: string) => text }, {
        getGitBranch: () => undefined,
        getAvailableProviderCount: () => 1,
        getExtensionStatuses: () => new Map(),
      });
    };
    Object.assign(ctx, { modelRegistry: { getApiKeyForProvider: async () => "test-key" } });
    await pi.emit("session_start", { reason: "startup" }, ctx);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(requests, 1, "session startup fetches the initial balance without waiting for a prompt");
    assert.match(footer!.render(140).join("\n"), /OpenRouter · \$9\.99/);
    await pi.emit("before_agent_start", { systemPrompt: "", systemPromptOptions: {} }, ctx);
    await pi.emit("message_update", { assistantMessageEvent: { type: "text_delta" } }, ctx);
    await pi.emit("message_end", {
      type: "message_end",
      message: {
        role: "assistant",
        provider: "openrouter",
        usage: { cost: { total: 0.2 } },
      },
    }, ctx);
    assert.match(
      footer!.render(140).join("\n"),
      /OpenRouter · ~\$9\.79 · Δ −\$0\.20/,
      "completed OpenRouter response cost updates the footer before endpoint billing settles",
    );
    await pi.emit("agent_end", { messages: [] }, ctx);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(requests, 3);
    await pi.commands.get("control-ui")!.handler("timing", ctx);
    // The workload ledger: last turn (TTFT + total) and the cumulative line.
    const timingNotifications = ctx.notifications.slice(-3).map((n: { message: string }) => n.message).join("\n");
    assert.match(timingNotifications, /Last turn: first text [0-9.]+s · total [0-9.]+s/);
    assert.match(timingNotifications, /Workload: 1 turn · [0-9.]+s model time · avg [0-9.]+s\/turn/);
    // Every completed turn persists its own ledger entry.
    const timingEntries = pi.entries.filter((e) => e.customType === "pi-control-plane-timing");
    assert.equal(timingEntries.length, 1);
    assert.equal((timingEntries[0]!.data as { turns: number }).turns, 1);
    // A fresh instance restores the ledger from the session entries.
    const pi2 = new FakePi();
    await controlPlaneExtension(pi2 as never);
    const ctx2 = makeCtx({ branchEntries: [...pi.entries] });
    await pi2.emit("session_start", { reason: "resume" }, ctx2);
    await pi2.commands.get("control-ui")!.handler("timing", ctx2);
    const restored = ctx2.notifications.at(-1)!.message;
    assert.match(restored, /Workload: 1 turn · [0-9.]+s model time/);
    // The detailed footer carries the timer segment once a turn completed
    // (the footer factory reads detailedUI at render time, so no reload is
    // needed — and a reload on this ctx's empty branch would reset the ledger).
    await pi.commands.get("control-ui")!.handler("details", ctx);
    const detailLines = footer!.render(140).join("\n");
    assert.match(detailLines, /time [0-9.]+s · 1 turn/);
  } finally { globalThis.fetch = originalFetch; }
});

// ---- keybind consent (shift+tab conflict, resolved only with consent) ----

/** Runs a test against a FRESH fake agent dir, restoring the env afterwards. */
async function withFreshAgentDir(run: (agentDir: string) => Promise<void>): Promise<void> {
  const agentDir = tmpRoot();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    await run(agentDir);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
}

/** Drains the fire-and-forget consent flow: its only awaits are promise
 *  microtasks (fake ui.custom/confirm), so one event-loop turn suffices. */
const settleKeybindFlow = () => new Promise<void>((resolve) => setImmediate(resolve));

const consentPath = (agentDir: string) => path.join(agentDir, "control-plane-keys.json");
const bindingsPath = (agentDir: string) => path.join(agentDir, "keybindings.json");
