/**
 * Compaction progress: turn llama-server's live slot state into a progress
 * view while pi compacts the context.
 *
 * Pi's own "Compacting context..." / "Auto-compacting..." indicator is a bare
 * spinner and extensions cannot change its text, so a long compaction (a
 * summary request that first prefills the whole conversation) gave no sign of
 * how far along it was. llama-server's GET /slots reports, for the request it
 * is serving:
 *
 *   n_prompt_tokens            prompt size
 *   n_prompt_tokens_cache      tokens reused from the KV cache
 *   n_prompt_tokens_processed  prompt tokens evaluated so far
 *   next_token[0].n_decoded    tokens generated so far
 *
 * which is enough for "prefill 52% · 43.1k/83.0k · 312 tok/s · ~2m12s left",
 * then "writing summary · 1,234 tok · 17 tok/s". Pure: no Pi imports and no
 * timers; the network goes through an injected fetch so tests can drive it.
 * The wiring (events, widget) lives in extensions/compaction-progress.ts.
 */

/** One poll of the slot serving the compaction request. */
export interface SlotSnapshot {
  processing: boolean;
  /** llama-server's id_task: constant for one request, so a change marks a new one. */
  taskId: number | null;
  promptTotal: number;
  promptCached: number;
  promptProcessed: number;
  decoded: number;
}

export type CompactionPhase = "waiting" | "prefill" | "summary";

export interface CompactionView {
  phase: CompactionPhase;
  /** False when no llama-server slot endpoint answered (e.g. a hosted API). */
  live: boolean;
  elapsedMs: number;
  /** Prefill fraction 0..1 (prefill phase only). */
  fraction: number | null;
  promptDone: number;
  promptTotal: number;
  decoded: number;
  /** Tokens per second for the current phase, once two samples exist. */
  rate: number | null;
  /** Seconds left in the prefill, from the current rate. */
  etaSec: number | null;
  /** Summary requests seen so far (a split turn makes two). */
  request: number;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/**
 * Pick the busy slot from a GET /slots body. With several slots the busy one
 * is the request in flight; an all-idle response means the compaction request
 * has not reached the server yet (queued, or the model is still loading).
 */
export function parseSlots(body: unknown): SlotSnapshot | null {
  if (!Array.isArray(body)) return null;
  const slots = body.filter((s): s is Record<string, unknown> => s !== null && typeof s === "object");
  if (slots.length === 0) return null;
  const busy = slots.find((s) => s.is_processing === true);
  if (busy === undefined) {
    return { processing: false, taskId: null, promptTotal: 0, promptCached: 0, promptProcessed: 0, decoded: 0 };
  }
  const next = Array.isArray(busy.next_token) ? (busy.next_token[0] as Record<string, unknown> | undefined) : undefined;
  return {
    processing: true,
    taskId: typeof busy.id_task === "number" ? busy.id_task : null,
    promptTotal: num(busy.n_prompt_tokens),
    promptCached: num(busy.n_prompt_tokens_cache),
    promptProcessed: num(busy.n_prompt_tokens_processed),
    decoded: num(next?.n_decoded),
  };
}

/** Server root of an OpenAI-style ".../v1" base URL, or null. */
export function serverRoot(baseUrl: string | undefined): string | null {
  if (typeof baseUrl !== "string" || baseUrl.trim() === "") return null;
  return baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
}

/**
 * Which loaded llama-swap model to read slots from, given GET /running.
 *
 * Only a model llama-swap already runs may be polled: /upstream/<model>/
 * starts the model on demand, so polling one that is not loaded would swap out
 * whatever another client is using. Prefer the entry named like the pi model
 * id; pi often uses an alias, which /running does not list, so a single
 * running model is taken as the one serving the request. Returns null while
 * nothing suitable runs (the compaction request is still queued or loading).
 */
export function pickRunningModel(body: unknown, modelId: string | undefined): string | null {
  const list = (body as { running?: unknown } | null)?.running;
  if (!Array.isArray(list)) return null;
  const entries = list
    .filter((e): e is Record<string, unknown> => e !== null && typeof e === "object")
    .filter((e) => typeof e.model === "string" && (e.state === undefined || e.state === "ready"));
  const exact = entries.find((e) => e.model === modelId);
  if (exact) return exact.model as string;
  return entries.length === 1 ? (entries[0]!.model as string) : null;
}

/** /slots of a model llama-swap runs, via its /upstream/<model>/ proxy. */
export function upstreamSlotsUrl(root: string, runningModel: string): string {
  return `${root}/upstream/${encodeURIComponent(runningModel)}/slots`;
}

export interface CompactionTracker {
  /** Record one poll result (null = no slot data this tick) and return the view. */
  update(snapshot: SlotSnapshot | null, nowMs: number): CompactionView;
}

/**
 * Track successive slot snapshots for one compaction. Rates are smoothed so
 * the ETA does not jump with every ubatch; a new request (another id_task, or
 * counters going backwards when the server reports no task id) restarts the
 * rate and bumps the request number. n_prompt_tokens is not a request key: it
 * grows with every generated token.
 */
export function createCompactionTracker(startMs: number): CompactionTracker {
  let live = false;
  let request = 0;
  let lastTask: number | null = null;
  let prev: { t: number; done: number; decoded: number } | null = null;
  let rate: number | null = null;
  let ratePhase: CompactionPhase | null = null;
  let last: CompactionView | null = null;

  return {
    update(snapshot, nowMs) {
      const elapsedMs = Math.max(0, nowMs - startMs);
      if (snapshot !== null) live = true;
      if (snapshot === null || !snapshot.processing) {
        // Between the two requests of a split turn, keep showing the last
        // request's numbers rather than flashing back to "waiting".
        if (snapshot !== null && last !== null && last.phase !== "waiting") {
          return (last = { ...last, live, elapsedMs });
        }
        return (last = {
          phase: "waiting", live, elapsedMs, fraction: null, promptDone: 0, promptTotal: 0,
          decoded: 0, rate: null, etaSec: null, request,
        });
      }

      const total = snapshot.promptTotal;
      const done = Math.min(total, snapshot.promptCached + snapshot.promptProcessed);
      const fresh = request === 0 ||
        (snapshot.taskId !== null
          ? snapshot.taskId !== lastTask
          : prev !== null && (done < prev.done || snapshot.decoded < prev.decoded));
      if (fresh) {
        request += 1;
        lastTask = snapshot.taskId;
        prev = null;
        rate = null;
        ratePhase = null;
      }
      const phase: CompactionPhase = snapshot.decoded > 0 || (total > 0 && done >= total) ? "summary" : "prefill";
      if (ratePhase !== phase) {
        // The interval that spans the phase change mixes prefill and decode
        // time, so measure the new phase from this sample onwards.
        rate = null;
        ratePhase = phase;
        prev = null;
      }
      if (prev !== null && nowMs > prev.t) {
        const delta = phase === "prefill" ? done - prev.done : snapshot.decoded - prev.decoded;
        if (delta > 0) {
          const sample = (delta * 1000) / (nowMs - prev.t);
          rate = rate === null ? sample : rate * 0.6 + sample * 0.4;
        }
      }
      prev = { t: nowMs, done, decoded: snapshot.decoded };

      const fraction = phase === "prefill" && total > 0 ? done / total : null;
      const etaSec = phase === "prefill" && rate !== null && rate > 0 ? (total - done) / rate : null;
      return (last = {
        phase, live, elapsedMs, fraction, promptDone: done, promptTotal: total,
        decoded: snapshot.decoded, rate, etaSec, request,
      });
    },
  };
}

/** "83.0k", "1.2M", "512". */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

/** "45s", "2m05s", "1h03m". */
export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/** Text bar of `cells` cells: "██████░░░░". */
export function progressBar(fraction: number, cells: number): { filled: string; empty: string } {
  const n = Math.max(0, Math.min(cells, Math.round(Math.max(0, Math.min(1, fraction)) * cells)));
  return { filled: "█".repeat(n), empty: "░".repeat(cells - n) };
}

/** Segments of the widget line; the extension paints and fits them. */
export interface CompactionLine {
  label: string;
  bar: { filled: string; empty: string } | null;
  /** Ordered most to least important; trailing ones are dropped to fit. */
  details: string[];
}

export function describeCompaction(view: CompactionView, barCells = 24): CompactionLine {
  const elapsed = formatDuration(view.elapsedMs / 1000);
  const req = view.request > 1 ? ` (${view.request})` : "";
  if (view.phase === "prefill" && view.fraction !== null) {
    const details = [
      `${Math.floor(view.fraction * 100)}%`,
      `${formatTokens(view.promptDone)}/${formatTokens(view.promptTotal)} tok`,
    ];
    if (view.etaSec !== null) details.push(`~${formatDuration(view.etaSec)} left`);
    if (view.rate !== null) details.push(`${Math.round(view.rate)} tok/s`);
    details.push(elapsed);
    return { label: `Compacting${req} · reading context`, bar: progressBar(view.fraction, barCells), details };
  }
  if (view.phase === "summary") {
    const details = [`${formatTokens(view.decoded)} tok`];
    if (view.rate !== null) details.push(`${view.rate.toFixed(1)} tok/s`);
    details.push(elapsed);
    return { label: `Compacting${req} · writing summary`, bar: null, details };
  }
  return {
    label: view.live ? "Compacting · waiting for the model" : "Compacting",
    bar: null,
    details: [elapsed],
  };
}
