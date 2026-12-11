/**
 * compaction-progress: a live progress line above the editor while pi compacts
 * the context.
 *
 * Pi's compaction indicator is a bare "Compacting context..." spinner that
 * extensions cannot relabel, and the prefill-progress extension only follows
 * agent turns, so a long compaction (the summary request prefills the whole
 * conversation, then writes the summary) showed no progress at all.
 *
 * From session_before_compact until session_compact / session_compact_failed
 * (or the compaction's abort signal) this polls the compaction model's
 * llama-server slot once a second — through llama-swap's /upstream/<model>/
 * proxy, but only for a model /running lists as loaded (an /upstream request
 * for any other model would swap it in), or a bare server's /slots — and
 * renders
 *
 *   Compacting · reading context ▕██████████░░░░░░░░░░░░░░▏ 41% · 34.1k/83.0k tok · ~2m38s left · 312 tok/s · 1m52s
 *   Compacting · writing summary · 1.2k tok · 17.4 tok/s · 3m10s
 *
 * Models without a slot endpoint (hosted APIs) get the elapsed time only.
 * Pure logic lives in ../src/control-plane/compaction-progress.ts.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  createCompactionTracker,
  describeCompaction,
  parseSlots,
  pickRunningModel,
  serverRoot,
  upstreamSlotsUrl,
  type CompactionView,
} from "../src/control-plane/compaction-progress.ts";

const WIDGET_KEY = "compaction-progress";
const POLL_MS = 1000;
/** A slow or swapping server must not stack polls or hang one forever. */
const POLL_TIMEOUT_MS = 1500;
/** Stop polling even if no end event ever arrives. */
const MAX_POLL_MS = 3 * 60 * 60 * 1000;

type Paint = { fg(color: string, text: string): string };

/** Fit "label bar details..." into `width` by dropping trailing details, then the bar. */
export function renderCompactionLine(view: CompactionView, width: number, theme: Paint): string {
  if (width <= 0) return "";
  const line = describeCompaction(view);
  const sep = " · ";
  for (let keepBar = 1; keepBar >= 0; keepBar--) {
    for (let n = line.details.length; n >= 0; n--) {
      const bar = keepBar && line.bar ? ` ▕${line.bar.filled}${line.bar.empty}▏` : "";
      const details = line.details.slice(0, n);
      const plain = ` ${line.label}${bar}${details.length ? sep + details.join(sep) : ""}`;
      if (plain.length > width) continue;
      const paintedBar = bar
        ? " " + theme.fg("dim", "▕") + theme.fg("accent", line.bar!.filled) + theme.fg("dim", line.bar!.empty + "▏")
        : "";
      const paintedDetails = details.length
        ? theme.fg("dim", sep) + details.map((d) => theme.fg("muted", d)).join(theme.fg("dim", sep))
        : "";
      return " " + theme.fg("accent", line.label) + paintedBar + paintedDetails;
    }
  }
  return theme.fg("accent", ` ${line.label}`.slice(0, width));
}

export default function (pi: ExtensionAPI) {
  let stop: (() => void) | null = null;

  pi.on("session_before_compact", (event, ctx: ExtensionContext) => {
    stop?.();
    if (!ctx.hasUI) return;

    const start = Date.now();
    const tracker = createCompactionTracker(start);
    let view: CompactionView = tracker.update(null, start);
    const model = ctx.model as { id?: string; baseUrl?: string } | undefined;
    const root = serverRoot(model?.baseUrl);
    // "swap": llama-swap (poll a loaded model via /upstream), "bare": a plain
    // llama-server (/slots), "none": neither answered with usable data.
    let kind: "unknown" | "swap" | "bare" | "none" = root === null ? "none" : "unknown";
    let inFlight = false;
    let stopped = false;
    let requestRender: (() => void) | null = null;

    ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => {
      requestRender = () => tui.requestRender();
      return {
        render: (width: number) => [renderCompactionLine(view, width, theme as unknown as Paint)],
        invalidate: () => {},
      };
    });

    const getJson = async (url: string): Promise<{ status: "ok"; body: unknown } | { status: "bad" | "down" }> => {
      let res: Response;
      try {
        res = await fetch(url, { signal: AbortSignal.timeout(POLL_TIMEOUT_MS) });
      } catch {
        return { status: "down" }; // unreachable or timed out: retry next tick
      }
      if (!res.ok) return { status: "bad" };
      try {
        return { status: "ok", body: await res.json() };
      } catch {
        return { status: "bad" };
      }
    };

    // Never request /upstream/<model>/ for a model llama-swap is not running:
    // that starts it and swaps out what another client is using.
    const fetchSlots = async (): Promise<unknown> => {
      if (root === null || kind === "none") return null;
      if (kind !== "bare") {
        const running = await getJson(`${root}/running`);
        if (running.status === "ok" && Array.isArray((running.body as { running?: unknown })?.running)) {
          kind = "swap";
          const name = pickRunningModel(running.body, model?.id);
          if (name === null) return [];
          const slots = await getJson(upstreamSlotsUrl(root, name));
          return slots.status === "ok" ? slots.body : null;
        }
        if (running.status === "down") return null;
        if (kind === "swap") return null;
        kind = "bare";
      }
      const slots = await getJson(`${root}/slots`);
      if (slots.status === "ok" && Array.isArray(slots.body)) return slots.body;
      if (slots.status === "bad") kind = "none";
      return null;
    };

    const poll = async () => {
      if (stopped || inFlight) return;
      inFlight = true;
      try {
        const body = await fetchSlots();
        // [] = llama-swap runs nothing suitable yet: the server is reachable
        // but the compaction request has not started (queued or loading).
        const snapshot = Array.isArray(body) && body.length === 0
          ? { processing: false, taskId: null, promptTotal: 0, promptCached: 0, promptProcessed: 0, decoded: 0 }
          : parseSlots(body);
        if (stopped) return;
        view = tracker.update(snapshot, Date.now());
        requestRender?.();
      } finally {
        inFlight = false;
      }
    };

    const timer = setInterval(() => {
      if (Date.now() - start > MAX_POLL_MS) {
        stop?.();
        return;
      }
      void poll();
    }, POLL_MS);
    void poll();

    const onAbort = () => stop?.();
    event.signal?.addEventListener?.("abort", onAbort, { once: true });

    stop = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      event.signal?.removeEventListener?.("abort", onAbort);
      ctx.ui.setWidget(WIDGET_KEY, undefined);
      stop = null;
    };
    if (event.signal?.aborted) stop();
  });

  const end = () => stop?.();
  pi.on("session_compact", end);
  pi.on("session_compact_failed", end);
  pi.on("session_shutdown", end);
}
