/**
 * Compaction progress: slot parsing, phase/rate tracking, line rendering, and
 * the extension wiring (widget shown on session_before_compact, polled from
 * the model's llama-swap upstream /slots, cleared on every end path).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import compactionProgressExtension, { renderCompactionLine } from "../extensions/compaction-progress.ts";
import {
  createCompactionTracker,
  describeCompaction,
  formatDuration,
  formatTokens,
  parseSlots,
  pickRunningModel,
  serverRoot,
  upstreamSlotsUrl,
} from "../src/control-plane/compaction-progress.ts";

const slot = (o: { total?: number; cache?: number; done?: number; decoded?: number; busy?: boolean; task?: number }) => ({
  id: 0,
  id_task: o.task ?? 7,
  is_processing: o.busy ?? true,
  n_prompt_tokens: o.total ?? 0,
  n_prompt_tokens_cache: o.cache ?? 0,
  n_prompt_tokens_processed: o.done ?? 0,
  next_token: [{ n_decoded: o.decoded ?? 0 }],
});

const plain = { fg: (_c: string, t: string) => t };

test("parseSlots reads the busy slot and reports idle servers", () => {
  assert.equal(parseSlots(null), null);
  assert.equal(parseSlots({ error: "x" }), null);
  assert.deepEqual(parseSlots([slot({ busy: false })]), {
    processing: false, taskId: null, promptTotal: 0, promptCached: 0, promptProcessed: 0, decoded: 0,
  });
  assert.deepEqual(parseSlots([slot({ busy: false }), slot({ total: 100, cache: 10, done: 40, decoded: 0 })]), {
    processing: true, taskId: 7, promptTotal: 100, promptCached: 10, promptProcessed: 40, decoded: 0,
  });
});

test("serverRoot / upstreamSlotsUrl / pickRunningModel", () => {
  assert.equal(serverRoot("http://127.0.0.1:8080/v1/"), "http://127.0.0.1:8080");
  assert.equal(serverRoot(undefined), null);
  assert.equal(upstreamSlotsUrl("http://h:9292", "a/b"), "http://h:9292/upstream/a%2Fb/slots");
  const running = (...models: [string, string?][]) => ({ running: models.map(([model, state]) => ({ model, state: state ?? "ready" })) });
  assert.equal(pickRunningModel(running(["qwen4-35b-a3b"]), "qwen4-35b-a3b"), "qwen4-35b-a3b");
  // pi uses an alias that /running does not list: a single running model serves it.
  assert.equal(pickRunningModel(running(["Qwen4-35B-A3B-UD-Q6_K_XL"]), "qwen4-35b-a3b"), "Qwen4-35B-A3B-UD-Q6_K_XL");
  assert.equal(pickRunningModel(running(["a"], ["b"]), "c"), null, "ambiguous: poll nothing");
  assert.equal(pickRunningModel(running(["a", "starting"]), "a"), null, "not ready yet");
  assert.equal(pickRunningModel(running(), "a"), null);
  assert.equal(pickRunningModel({ nope: 1 }, "a"), null);
});

test("tracker: waiting, prefill with rate and ETA, then summary", () => {
  const t = createCompactionTracker(0);
  let v = t.update(parseSlots([slot({ busy: false })]), 500);
  assert.equal(v.phase, "waiting");
  assert.equal(v.live, true);

  v = t.update(parseSlots([slot({ total: 10_000, cache: 1_000, done: 0 })]), 1_000);
  assert.equal(v.phase, "prefill");
  assert.equal(v.request, 1);
  assert.equal(v.fraction, 0.1);
  assert.equal(v.rate, null);

  v = t.update(parseSlots([slot({ total: 10_000, cache: 1_000, done: 2_000 })]), 2_000);
  assert.equal(v.rate, 2_000);
  assert.equal(v.promptDone, 3_000);
  assert.equal(v.etaSec, 3.5);

  v = t.update(parseSlots([slot({ total: 10_000, cache: 1_000, done: 9_000, decoded: 10 })]), 6_000);
  assert.equal(v.phase, "summary");
  assert.equal(v.rate, null, "rate restarts for the new phase");
  // llama-server's n_prompt_tokens grows with each generated token; same request.
  v = t.update(parseSlots([slot({ total: 10_020, cache: 1_000, done: 9_000, decoded: 30 })]), 7_000);
  assert.equal(v.rate, 20);
  assert.equal(v.request, 1);

  // Slot goes idle between the two requests of a split turn: keep the last numbers.
  const idle = t.update(parseSlots([slot({ busy: false })]), 8_000);
  assert.equal(idle.phase, "summary");
  // A second request (different prompt) is counted.
  v = t.update(parseSlots([slot({ total: 4_000, done: 100, task: 8 })]), 9_000);
  assert.equal(v.request, 2);
  assert.equal(v.phase, "prefill");
});

test("tracker without any slot data stays in elapsed-only mode", () => {
  const t = createCompactionTracker(0);
  const v = t.update(null, 65_000);
  assert.equal(v.live, false);
  assert.deepEqual(describeCompaction(v), { label: "Compacting", bar: null, details: ["1m05s"] });
});

test("formatting helpers", () => {
  assert.equal(formatTokens(512), "512");
  assert.equal(formatTokens(83_012), "83.0k");
  assert.equal(formatTokens(1_250_000), "1.3M");
  assert.equal(formatDuration(45.4), "45s");
  assert.equal(formatDuration(125), "2m05s");
  assert.equal(formatDuration(3_780), "1h03m");
});

test("renderCompactionLine drops trailing details, then the bar, to fit", () => {
  const t = createCompactionTracker(0);
  t.update(parseSlots([slot({ total: 83_000, done: 10_000 })]), 1_000);
  const v = t.update(parseSlots([slot({ total: 83_000, done: 34_100 })]), 2_000);
  const wide = renderCompactionLine(v, 200, plain);
  assert.match(wide, /^ Compacting · reading context ▕█+░+▏ · 41% · 34\.1k\/83\.0k tok · ~2s left · 24100 tok\/s · 2s$/);
  for (const width of [0, 10, 30, 50, 70, 90, 120]) {
    const line = renderCompactionLine(v, width, plain);
    assert.ok(line.length <= width, `fits ${width}: ${line}`);
  }
  assert.match(renderCompactionLine(v, 60, plain), /▕/, "bar kept while details shrink");
  assert.match(renderCompactionLine(v, 40, plain), /41%/, "percent kept when the bar goes");
});

class FakePi {
  handlers = new Map<string, ((e: unknown, c: unknown) => unknown)[]>();
  on(event: string, handler: (e: unknown, c: unknown) => unknown) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
  }
  async emit(event: string, payload: unknown, ctx: unknown) {
    for (const h of this.handlers.get(event) ?? []) await h(payload, ctx);
  }
}

const tick = () => new Promise((r) => setImmediate(r));

function fakeCtx() {
  const widgets: { key: string; content: unknown }[] = [];
  let component: { render(width: number): string[] } | null = null;
  let renders = 0;
  const ctx = {
    hasUI: true,
    model: { id: "qwen4-35b-a3b", provider: "llama-swap", baseUrl: "http://127.0.0.1:8080/v1" },
    ui: {
      setWidget(key: string, content: unknown) {
        widgets.push({ key, content });
        if (typeof content === "function") {
          component = (content as (tui: unknown, theme: unknown) => { render(w: number): string[] })(
            { requestRender: () => renders++ },
            plain,
          );
        } else if (content === undefined) {
          component = null;
        }
      },
    },
  };
  return { ctx, widgets, render: (w: number) => component?.render(w) ?? null, renders: () => renders };
}

test("extension polls the upstream slot and clears the widget on every end path", async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(url);
    if (url.endsWith("/running")) return { ok: true, json: async () => ({ running: [{ model: "qwen4-35b-a3b", state: "ready" }] }) };
    return { ok: true, json: async () => [slot({ total: 1_000, done: 250 })] };
  }) as unknown as typeof fetch;
  try {
    for (const endEvent of ["session_compact", "session_compact_failed", "session_shutdown", "abort"]) {
      const pi = new FakePi();
      compactionProgressExtension(pi as unknown as Parameters<typeof compactionProgressExtension>[0]);
      const f = fakeCtx();
      const ac = new AbortController();
      await pi.emit("session_before_compact", { reason: "manual", signal: ac.signal }, f.ctx);
      await tick();
      await tick();
      try {
      assert.equal(f.widgets[0]!.key, "compaction-progress");
      assert.equal(urls.at(-1), "http://127.0.0.1:8080/upstream/qwen4-35b-a3b/slots");
      assert.match(f.render(200)![0]!, /reading context .* 25% · 250\/1\.0k tok/);
      assert.ok(f.renders() >= 1, "poll result requests a render");
      } catch (error) {
        await pi.emit("session_shutdown", { reason: "quit" }, f.ctx);
        throw error;
      }
      if (endEvent === "abort") ac.abort();
      else await pi.emit(endEvent, { reason: "manual" }, f.ctx);
      assert.equal(f.widgets.at(-1)!.content, undefined, `${endEvent} clears the widget`);
      assert.equal(f.render(80), null);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("extension stays silent without a UI and shows elapsed-only for hosted models", async () => {
  const originalFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = (async () => {
    fetched++;
    throw new Error("unexpected");
  }) as unknown as typeof fetch;
  try {
    const pi = new FakePi();
    compactionProgressExtension(pi as unknown as Parameters<typeof compactionProgressExtension>[0]);
    const headless = fakeCtx();
    (headless.ctx as { hasUI: boolean }).hasUI = false;
    await pi.emit("session_before_compact", { reason: "threshold", signal: new AbortController().signal }, headless.ctx);
    assert.equal(headless.widgets.length, 0);

    const hosted = fakeCtx();
    (hosted.ctx as { model: unknown }).model = { id: "z-ai/glm-5", provider: "openrouter" };
    await pi.emit("session_before_compact", { reason: "threshold", signal: new AbortController().signal }, hosted.ctx);
    await tick();
    assert.equal(fetched, 0, "no slot endpoint to poll without a baseUrl");
    assert.match(hosted.render(80)![0]!, /^ Compacting · 0s$/);
    await pi.emit("session_compact", { reason: "threshold" }, hosted.ctx);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a hosted API's non-slot answer stops polling it", async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(url);
    return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
  }) as unknown as typeof fetch;
  try {
    const pi = new FakePi();
    compactionProgressExtension(pi as unknown as Parameters<typeof compactionProgressExtension>[0]);
    const f = fakeCtx();
    (f.ctx as { model: unknown }).model = { id: "z-ai/glm-5", provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" };
    await pi.emit("session_before_compact", { reason: "threshold", signal: new AbortController().signal }, f.ctx);
    await tick();
    await tick();
    assert.deepEqual(urls, ["https://openrouter.ai/api/running", "https://openrouter.ai/api/slots"]);
    assert.match(f.render(80)![0]!, /^ Compacting · \d+s$/);
    await pi.emit("session_compact", { reason: "threshold" }, f.ctx);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("never requests /upstream for a model llama-swap is not running (that would swap it in)", async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(url);
    if (url.endsWith("/running")) {
      return { ok: true, json: async () => ({ running: [{ model: "other-a", state: "ready" }, { model: "other-b", state: "ready" }] }) };
    }
    return { ok: true, json: async () => [slot({ total: 1_000, done: 250 })] };
  }) as unknown as typeof fetch;
  try {
    const pi = new FakePi();
    compactionProgressExtension(pi as unknown as Parameters<typeof compactionProgressExtension>[0]);
    const f = fakeCtx();
    await pi.emit("session_before_compact", { reason: "threshold", signal: new AbortController().signal }, f.ctx);
    await tick();
    await tick();
    assert.deepEqual(urls, ["http://127.0.0.1:8080/running"]);
    assert.match(f.render(80)![0]!, /^ Compacting · waiting for the model · \d+s$/);
    await pi.emit("session_compact", { reason: "threshold" }, f.ctx);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
