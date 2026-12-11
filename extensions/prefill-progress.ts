/**
 * prefill-progress: show "Working NN%" in pi's working indicator while a
 * llama-swap model prefills a long prompt.
 *
 * On turn_start (one LLM call; for a llama-swap model) it tails the turn's
 * model's upstream log stream (GET /logs/stream/<model>?no-history) and parses llama.cpp's
 * "prompt processing ... progress = X.XX" lines — one per ~3s, only while the
 * prefill exceeds 3s. The latest value is rendered as a percentage appended to
 * the working message ("Working 42%"), so a long prefill is visible instead of
 * a static "Working". When generation starts (first content block) or the turn
 * ends, the default message is restored. Per turn, not per agent run: a model
 * switch mid-run (/model) or an unload/reload that closes the stream would
 * otherwise leave the rest of the run on a dead or wrong-model stream.
 *
 * Pure parsing lives in ../src/control-plane/prefill-progress.ts.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  createPrefillProgressParser,
  formatWorkingMessage,
  swapBaseCandidates,
} from "../src/control-plane/prefill-progress.ts";

const SWAP_BASES = swapBaseCandidates(process.env.LLAMA_SWAP_URL);
/** A closed port must fail fast, not after the kernel's TCP timeout. */
const PROBE_TIMEOUT_MS = 1000;

export default function (pi: ExtensionAPI) {
  let abort: AbortController | null = null;
  // True while the working message carries a prefill % for the current LLM
  // call; cleared when generation starts or the turn ends.
  let percentShown = false;
  // First base URL that answered with a log stream; re-probed when it stops
  // answering (llama-swap restarted on another port).
  let resolvedBase: string | null = null;

  const stopStream = () => {
    abort?.abort();
    abort = null;
  };

  const restoreWorkingMessage = (ctx: ExtensionContext) => {
    if (!percentShown) return;
    percentShown = false;
    ctx.ui.setWorkingMessage();
  };

  pi.on("turn_start", (_event, ctx) => {
    stopStream();
    percentShown = false;

    const model = ctx.model;
    // Only llama-swap models have an upstream log stream to tail; skip the
    // rest (and headless modes, where there is no working indicator).
    if (!model || model.provider !== "llama-swap" || !ctx.hasUI) return;

    const ac = new AbortController();
    abort = ac;
    const parser = createPrefillProgressParser();

    /**
     * Probe each candidate base for llama-swap's /logs endpoint and remember
     * the first that answers. Probes carry their own short timeout so a closed
     * port cannot stall the turn's working indicator; the stream itself is
     * opened separately on the turn's abort signal, because a probe deadline
     * left attached to the response would abort the stream mid-prefill.
     */
    const resolveBase = async (): Promise<string | null> => {
      if (resolvedBase !== null) return resolvedBase;
      for (const base of SWAP_BASES) {
        try {
          const res = await fetch(`${base}/logs`, {
            signal: AbortSignal.any([ac.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
          });
          await res.body?.cancel?.();
          if (res.ok) {
            resolvedBase = base;
            return base;
          }
        } catch {
          if (ac.signal.aborted) return null;
        }
      }
      return null;
    };

    const openStream = async (base: string): Promise<ReadableStream<Uint8Array> | null> => {
      try {
        const res = await fetch(
          `${base}/logs/stream/${encodeURIComponent(model.id)}?no-history`,
          { signal: ac.signal },
        );
        if (res.ok && res.body) return res.body;
      } catch {
        if (ac.signal.aborted) return null;
      }
      // The cached base stopped serving logs (restart on another port).
      resolvedBase = null;
      return null;
    };

    void (async () => {
      try {
        const base = await resolveBase();
        if (base === null) return;
        const body = await openStream(base);
        if (body === null) return;
        const reader = body.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const progress = parser.feed(decoder.decode(value, { stream: true }));
          if (progress !== null) {
            ctx.ui.setWorkingMessage(formatWorkingMessage(progress));
            percentShown = true;
          }
        }
      } catch {
        // Aborted (turn ended / new turn) or llama-swap unreachable — nothing
        // to do; the working indicator keeps its default message.
      } finally {
        if (abort === ac) abort = null;
      }
    })();
  });

  // First content block (thinking, text, or tool call) means prefill is done:
  // drop the stale percentage for the rest of the generation.
  pi.on("message_update", (event, ctx) => {
    if (!percentShown) return;
    const msg = event.message;
    if (msg.role === "assistant" && msg.content.length > 0) {
      restoreWorkingMessage(ctx);
    }
  });

  pi.on("turn_end", (_event, ctx) => {
    stopStream();
    restoreWorkingMessage(ctx);
  });

  pi.on("agent_end", (_event, ctx) => {
    stopStream();
    restoreWorkingMessage(ctx);
  });
}
