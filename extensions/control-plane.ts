/**
 * Pi Control Plane — extension entry point.
 *
 * A pure overlay for Pi: footer status, context inspection and editing,
 * To-Do and scratchpad state, model tooling, diagnostics, and session
 * persistence. It never intercepts, gates, or rewrites tool calls.
 *
 * All presentation logic lives in ../src/control-plane/ and is unit-tested
 * without Pi. This file is wiring only.
 */

import { CreditBalance, openRouterMessageCost, readOpenRouterBalance } from "../src/control-plane/credits.ts";
import {
  buildEvaluationPrompt,
  conditionMet,
  inactiveSwapEntry,
  parseEvaluationReply,
  parseSwapCommand,
  restoreSwapFromEntries,
  swapStatusLines,
  swapStatusSegment,
} from "../src/control-plane/model-swap.ts";
import { SWAP_ENTRY_TYPE, SWAP_SCHEMA_VERSION, type SwapState } from "../src/control-plane/types.ts";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import {
  emptyTimingState,
  recordTurn,
  renderTimingSummary,
  restoreTimingFromEntries,
  TIMING_ENTRY_TYPE,
  timingFooterSegment,
} from "../src/control-plane/turn-timing.ts";
import {
  addTodo,
  clearCompleted,
  completeTodo,
  emptyTodoState,
  reopenTodo,
  removeTodo,
  renderTodoBlock,
  renderTodoList,
  renderTodoWidget,
  restoreTodoFromEntries,
  TODO_COMPLETION_ENTRY_TYPE,
  TODO_ENTRY_TYPE,
  type TodoOpResult,
  type TodoState,
} from "../src/control-plane/todo.ts";
import {
  newerTodo,
  readWorkspaceTodo,
  writeWorkspaceTodo,
} from "../src/control-plane/todo-store.ts";
import {
  parseContextArgs,
  parseScratchpadArgs,
  parseTaskArgs,
} from "../src/control-plane/commands.ts";
import { diffIsEmpty, diffSnapshots } from "../src/control-plane/context-diff.ts";
import {
  applyEdits,
  extractText,
  mergeOverlay,
  type MessageLike,
  type Overlay,
  parseEditedContext,
  serializeContext,
} from "../src/control-plane/context-editor.ts";
import { buildSnapshot, sha256 } from "../src/control-plane/context-snapshot.ts";
import { redactSecrets } from "../src/control-plane/redaction.ts";
import { resolveModelArgument } from "../src/control-plane/model-picker.ts";
import {
  addNote,
  clearScratchpad,
  emptyScratchpad,
  generateNoteId,
  removeNote,
  renderScratchpadBlock,
  renderScratchpadList,
  restoreScratchpadFromEntries,
} from "../src/control-plane/scratchpad.ts";
import {
  type CustomEntryLike,
  defaultState,
  restoreFromEntries,
} from "../src/control-plane/state.ts";
import { applyContextFileToggles, replaceSkillsBlock, toggleName } from "../src/control-plane/toggles.ts";
import {
  ALL_PROFILE,
  applyAlwaysDisabled,
  applyProfile,
  clearToolToggles,
  currentProfileForActiveTools,
  currentProfileName,
  type ProfilesConfig,
  validateProfiles,
} from "../src/control-plane/profiles.ts";
import {
  countPayloadTokens,
  type JsonFetch,
  serializeForCounting,
  type TokenCountResult,
} from "../src/control-plane/token-counter.ts";
import {
  applyBashOutput,
  backgroundTaskName,
  type BashStreamState,
  endBashStream,
  extractStreamText,
  isDoublePress,
  markBackgrounded,
  renderBashStream,
  startBashStream,
} from "../src/control-plane/bash-stream.ts";
import {
  contextWarningLevel,
  compactFooterState,
  formatAddedContext,
  formatContextWarning,
  formatDraftCounter,
  formatCacheRates,
  formatFooterStats,
  formatStatus,
  formatTokenCount,
  LIMITS,
  type ProfilePickerItem,
  renderContextSummary,
  renderActiveTools,
  renderDiagnosticsPanel,
  renderDiff,
  renderHotkeyCheatsheet,
  renderProfilePicker,
  renderSources,
  SENSITIVE_OUTPUT_WARNING,
  USAGE,
} from "../src/control-plane/ui.ts";
import {
  type ContextSnapshot,
  type ControlPlaneState,
  DIAGNOSTIC_ENTRY_TYPE,
  OUTPUT_ENTRY_TYPE,
  SCRATCHPAD_ENTRY_TYPE,
  type ScratchpadState,
  type SnapshotItem,
  STATE_ENTRY_TYPE,
} from "../src/control-plane/types.ts";
import {
  DEFAULT_TRANSCRIPTION_BASE_URL,
  DEFAULT_TRANSCRIPTION_LANGUAGE,
  DEFAULT_TRANSCRIPTION_MODEL,
  formatTranscript,
  type PostAudio,
  transcribeAudio,
} from "../src/control-plane/transcription.ts";
import {
  DEFAULT_IMAGE_SIZE,
  DEFAULT_IMAGEGEN_BASE_URL,
  DEFAULT_IMAGEGEN_MODEL,
  formatImageResult,
  generateImage,
  MAX_REFERENCE_IMAGES,
  parseImageSize,
  type PostImageGen,
} from "../src/control-plane/imagegen.ts";
import {
  DEFAULT_SEARXNG_BASE_URL,
  formatSearchResults,
  type GetFetch,
  MAX_RESULTS as MAX_SEARCH_RESULTS,
  searchSearxng,
} from "../src/control-plane/websearch.ts";

/** Transcription measures 0.03-0.04x realtime on real 8kHz voicemails now
 * that it runs on the GPU, so this is a very generous ceiling: it exists to
 * cover a llama-swap cold start that may first evict a 23 GiB chat model,
 * not a typical HTTP round trip. */
const TRANSCRIPTION_TIMEOUT_MS = 900_000;
/** Image generation: llama-swap cold-loads sd-server (13 GB onto the XTX,
 * evicting the resident chat model) and a 2048x2048 render is minutes, so
 * this is a ceiling for the whole round trip, not a typical HTTP call. */
const IMAGEGEN_TIMEOUT_MS = 1_800_000;

const STATUS_KEY = "control-plane";
const WIDGET_KEY = "control-plane-context";
const BASH_STREAM_WIDGET_KEY = "control-plane-bash-stream";
// pi-background-tasks eventbus v1 (docs/api/eventbus-v1.md in that package).
const BG_REQUEST_CHANNEL = "pi-background-tasks:request:v1";
const BG_RESPONSE_CHANNEL = "pi-background-tasks:response:v1";
const BG_REQUEST_SCHEMA = "pi-background-tasks.extension-request.v1";
const BG_RESPONSE_SCHEMA = "pi-background-tasks.extension-response.v1";
/** How long to wait for pi-background-tasks to answer a run request. */
const BG_RESPONSE_TIMEOUT_MS = 5000;
/** Shared left grid: every extension-owned footer/header row starts at column 1. */
const PAD = " ";

interface OutputEntryData {
  title: string;
  lines: string[];
}

interface TodoCompletionEntryData {
  message: string;
}

/**
 * One-line render for a control-plane diagnostic entry. Kind-aware: renders
 * as the actual kind plus whatever subject it carries (a toolName, or a
 * target) so any kind still shows something meaningful instead of a bare "?".
 */
export function formatDiagnosticLine(data: Record<string, unknown> | undefined): string {
  const kind = typeof data?.kind === "string" ? data.kind : "diagnostic";
  const at = typeof data?.at === "string" ? data.at : "";
  const subject =
    typeof data?.toolName === "string" && data.toolName.length > 0
      ? ` "${data.toolName}"`
      : typeof data?.target === "string" && data.target.length > 0
        ? ` ${data.target}`
        : "";
  const body = `${kind}${subject}`;
  return `[control plane] diagnostic: ${body}${at ? ` (${at})` : ""}`;
}

export type DiagnosticTone = "dim" | "warning" | "success" | "error";
export interface DiagnosticRow {
  glyph: "○" | "◐" | "✓" | "✗";
  tone: DiagnosticTone;
  label: string;
  subject: string;
  at: string;
}

/** kind -> [glyph, tone, sentence-case label]. Unknown kinds render pending.
 * The enforcement-era kinds are no longer emitted, but transcripts written by
 * older builds still contain them, so they keep a readable label here. */
const DIAGNOSTIC_LABELS: Record<string, [DiagnosticRow["glyph"], DiagnosticTone, string]> = {
  "blocked-read-before-edit": ["✗", "error", "Blocked: read before edit"],
  "blocked-thinking-overexpansion": ["✗", "error", "Blocked: thinking over budget"],
  "read-out-of-scope-denied": ["✗", "error", "Read out of scope"],
  "backup-before-edit-failed": ["✗", "error", "Backup failed"],
  "advisor-budget-blocked": ["✗", "error", "Advisor budget blocked"],
  "advisor-consult": ["◐", "warning", "Advisor consult"],
  "backup-before-edit": ["✓", "success", "Backup before edit"],
  "advisor-budget-lifted": ["✓", "success", "Advisor budget lifted"],
  "unattended-call-allowed": ["✓", "success", "Unattended call allowed"],
  "remembered-rule-added": ["✓", "success", "Rule remembered"],
  "remembered-rule-allow": ["✓", "success", "Rule allowed"],
  "remembered-rule-revoked": ["✓", "success", "Rule revoked"],
  "remembered-rules-cleared": ["✓", "success", "Rules cleared"],
  "phase-switch-via-dialog": ["✓", "success", "Phase switched"],
  "bash-backgrounded": ["✓", "success", "Bash command re-run in background"],
  "bash-background-failed": ["✗", "error", "Backgrounding failed"],
};

/** Visual form of a diagnostic entry (transcript row and alt+i panel). */
export function describeDiagnostic(data: Record<string, unknown> | undefined): DiagnosticRow {
  const kind = typeof data?.kind === "string" ? data.kind : "diagnostic";
  const [glyph, tone, label] = DIAGNOSTIC_LABELS[kind] ?? ["○", "dim", kind];
  const subject =
    typeof data?.toolName === "string" && data.toolName.length > 0
      ? `"${data.toolName}"`
      : typeof data?.target === "string" && data.target.length > 0
        ? data.target
        : "";
  return { glyph, tone, label, subject, at: typeof data?.at === "string" ? data.at : "" };
}

/** Component shapes the diagnostic entry renderer needs from pi-tui. */
export interface DiagnosticEntryComponents {
  Box: new (px?: number, py?: number, bgFn?: (s: string) => string) => { addChild(c: unknown): void };
  Text: new (text: string, px?: number, py?: number) => unknown;
  Container: new () => { addChild(c: unknown): void };
  Spacer: new (lines?: number) => unknown;
}

/**
 * One opaque transcript row per diagnostic (Box with the customMessageBg
 * background) followed by one blank line. Text wraps char-by-char inside Pi,
 * so no explicit clip is needed here.
 */
export function buildDiagnosticEntry(
  data: Record<string, unknown> | undefined,
  theme: { fg(color: string, text: string): string; bg?(color: string, text: string): string },
  c: DiagnosticEntryComponents,
): unknown {
  const row = describeDiagnostic(data);
  const bg = typeof theme.bg === "function" ? (s: string) => theme.bg!("customMessageBg", s) : undefined;
  const box = new c.Box(1, 0, bg);
  box.addChild(
    new c.Text(
      `${theme.fg(row.tone, row.glyph)} ${theme.fg("text", row.label)}` +
        (row.subject ? ` ${theme.fg("text", row.subject)}` : "") +
        (row.at ? `  ${theme.fg("muted", row.at)}` : ""),
      0,
      0,
    ),
  );
  const container = new c.Container();
  container.addChild(box);
  container.addChild(new c.Spacer(1));
  return container;
}

export default async function controlPlaneExtension(pi: ExtensionAPI) {
  // Pi-provided modules are imported dynamically so the entry can also be
  // loaded by the unit-test harness outside of Pi. Inside Pi both imports
  // resolve; outside, the affected features degrade explicitly (skill toggles
  // report as not applied, entry renderers render nothing).
  let formatSkillsForPrompt: ((skills: { name: string; description: string }[]) => string) | null = null;
  let Box: DiagnosticEntryComponents["Box"] | null = null;
  let Text: DiagnosticEntryComponents["Text"] | null = null;
  let Container: DiagnosticEntryComponents["Container"] | null = null;
  let Spacer: DiagnosticEntryComponents["Spacer"] | null = null;
  let matchesKey: ((data: string, keyId: string) => boolean) | null = null;
  let visibleWidth: ((text: string) => number) | null = null;
  let truncateToWidth: ((text: string, width: number, ellipsis?: string) => string) | null = null;
  try {
    const piPkg = (await import("@earendil-works/pi-coding-agent")) as unknown as {
      formatSkillsForPrompt: typeof formatSkillsForPrompt;
    };
    formatSkillsForPrompt = piPkg.formatSkillsForPrompt;
  } catch {
    formatSkillsForPrompt = null;
  }
  try {
    const tui = (await import("@earendil-works/pi-tui")) as unknown as {
      Box: typeof Box;
      Text: typeof Text;
      Container: typeof Container;
      Spacer: typeof Spacer;
      matchesKey: (data: string, keyId: string) => boolean;
      visibleWidth: (text: string) => number;
      truncateToWidth: (text: string, width: number, ellipsis?: string) => string;
    };
    Box = tui.Box;
    Text = tui.Text;
    Container = tui.Container;
    Spacer = tui.Spacer;
    matchesKey = tui.matchesKey;
    visibleWidth = tui.visibleWidth;
    truncateToWidth = tui.truncateToWidth;
  } catch {
    Box = null;
    Text = null;
    Container = null;
    Spacer = null;
    matchesKey = null;
    visibleWidth = null;
    truncateToWidth = null;
  }
  // Width invariant: base pi's doRender throws (and pi exits) on any rendered
  // line wider than the terminal, so every render(width) below returns lines
  // that went through clipLine/clipLines. Cell-aware inside Pi; plain
  // character fallback under the unit-test harness.
  const measureWidth = (text: string): number =>
    visibleWidth !== null ? visibleWidth(text) : Array.from(text).length;
  const clipLine = (text: string, max: number, ellipsis = "…"): string =>
    truncateToWidth !== null ? truncateToWidth(text, max, ellipsis) : Array.from(text).slice(0, max).join("");
  const clipLines = (lines: string[], width: number): string[] =>
    width <= 0 ? [] : lines.map((line) => clipLine(line, width));
  // TypeBox backs pi.registerTool()'s parameter schema. Same
  // dynamic-import-with-fallback pattern as the two imports above: if it
  // cannot be resolved (e.g. under the unit-test harness, outside Pi), the
  // web_search tool is simply not registered rather than throwing at load.
  let TypeBoxType: Record<string, (...args: never[]) => unknown> | null = null;
  try {
    const typebox = (await import("typebox")) as unknown as { Type: typeof TypeBoxType };
    TypeBoxType = typebox.Type;
  } catch {
    TypeBoxType = null;
  }

  /** Key matching that works under both legacy escape codes and the kitty
   * keyboard protocol (pi enables kitty in supporting terminals, where e.g.
   * escape arrives as a CSI-u sequence, not a bare \x1b). */
  const keyIs = (data: string, keyId: string, legacy: string[]): boolean => {
    if (matchesKey !== null) {
      try {
        if (matchesKey(data, keyId)) return true;
      } catch {
        // fall through to legacy comparison
      }
    }
    return legacy.includes(data);
  };

  let state: ControlPlaneState = defaultState();
  let scratchpad: ScratchpadState = emptyScratchpad();
  let lastPayloadMeta: { length: number; hash: string } | null = null;
  let projectRoot: string | null = null;
  let widgetVisible = false;
  // Live bash output: the current (or last) call's bounded tail, shown only
  // while the alt+o widget is open. Never written to the transcript.
  let bashStream: BashStreamState | null = null;
  let bashStreamVisible = false;
  /** Timestamp of the last ctrl+alt+b, for the double-press backgrounding gesture. */
  let lastBackgroundPress: number | null = null;
  let hotkeysModalOpen = false;
  // Context-editor state (memory only; raw context is never persisted).
  let lastContextMessages: MessageLike[] | null = null;
  /** Length of the live (unmerged) conversation at the last context event. */
  let lastIncomingCount = 0;
  let lastBaseSystemPrompt: string | null = null;
  let contextOverlay: Overlay | null = null;
  // Exact token counting (memory only; raw payloads are never persisted).
  let lastProviderRequest: { payload: unknown; model: string; baseUrl: string } | null = null;
  let lastTokenCount: TokenCountResult | null = null;
  let tokenCountInFlight = false;

  const jsonFetch: JsonFetch = async (url, body) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000),
    });
    return { ok: res.ok, json: () => res.json() as Promise<unknown> };
  };

  // Highest warning level already notified; re-warned only after usage drops
  // back below the warn threshold (e.g. after /compact) or on session start.
  let contextWarnedLevel: "urgent" | "warn" | null = null;

  const checkContextThreshold = (ctx: ExtensionContext | ExtensionCommandContext): void => {
    if (lastTokenCount === null) return;
    const window = ctx.getContextUsage()?.contextWindow ?? 0;
    if (window <= 0) return;
    const level = contextWarningLevel((lastTokenCount.tokens / window) * 100);
    if (level === null) {
      contextWarnedLevel = null;
      return;
    }
    const rank = { warn: 1, urgent: 2 };
    if (contextWarnedLevel !== null && rank[contextWarnedLevel] >= rank[level]) return;
    contextWarnedLevel = level;
    ctx.ui.notify(
      formatContextWarning(level, lastTokenCount.tokens, window),
      level === "urgent" ? "error" : "warning",
    );
  };

  // Forward-looking count: what the NEXT request will carry (system prompt +
  // injection block + full history + active tool definitions), counted by the
  // model's tokenizer while the agent is idle. The serialization approximates
  // the provider wire format, so the value is shown with "~".
  let prospectiveCount: { tokens: number; countedAt: string } | null = null;
  let prospectiveInFlight = false;
  /** Messages produced since the last provider request (assistant replies),
   * appended to the real last payload for the forward-looking count. */
  let messagesSinceLastRequest: Array<{ role: string; content: string }> = [];

  const refreshProspectiveCount = async (
    ctx: ExtensionContext | ExtensionCommandContext,
  ): Promise<void> => {
    if (prospectiveInFlight) return;
    const model = ctx.model as { id?: string; baseUrl?: string } | undefined;
    if (typeof model?.id !== "string" || typeof model.baseUrl !== "string") return;
    let payload: unknown;
    // Preferred: the REAL last request payload (pi's exact wire format) plus
    // whatever arrived since — no reconstruction error. Falls back to
    // rebuilding from scratch before the first request of a session.
    if (lastProviderRequest !== null && lastProviderRequest.model === model.id) {
      const base = lastProviderRequest.payload as { messages?: unknown[] };
      if (Array.isArray(base.messages)) {
        payload = {
          ...(lastProviderRequest.payload as Record<string, unknown>),
          messages: [...base.messages, ...messagesSinceLastRequest],
        };
      }
    }
    if (payload === undefined) {
      try {
        const messages: Array<{ role: string; content: string }> = [
          { role: "system", content: ctx.getSystemPrompt() },
        ];
        for (const entry of ctx.sessionManager.getBranch() as unknown as Array<{
          type: string;
          message?: { role?: string; content?: unknown };
        }>) {
          if (entry.type === "message" && entry.message !== undefined) {
            messages.push(serializeForCounting(entry.message));
          }
        }
        const active = new Set(pi.getActiveTools());
        const tools = pi
          .getAllTools()
          .filter((t) => active.has(t.name))
          .map((t) => ({
            type: "function",
            function: { name: t.name, description: t.description, parameters: t.parameters },
          }));
        payload = { messages, tools };
      } catch {
        return;
      }
    }
    prospectiveInFlight = true;
    try {
      const result = await countPayloadTokens(model.baseUrl, model.id, payload, jsonFetch);
      if (result !== null) {
        prospectiveCount = { tokens: result.tokens, countedAt: result.countedAt };
      }
    } finally {
      prospectiveInFlight = false;
    }
  };

  const refreshTokenCount = async (
    ctx: ExtensionContext | ExtensionCommandContext | null = null,
  ): Promise<void> => {
    if (tokenCountInFlight || lastProviderRequest === null) return;
    tokenCountInFlight = true;
    try {
      const req = lastProviderRequest;
      const result = await countPayloadTokens(req.baseUrl, req.model, req.payload, jsonFetch);
      if (result !== null) {
        lastTokenCount = result;
        if (ctx !== null) checkContextThreshold(ctx);
      }
    } finally {
      tokenCountInFlight = false;
    }
  };

  // ---- profiles loading (invalid file -> profiles unavailable; safety unaffected) ----
  let profilesConfig: ProfilesConfig | null = null;
  let profilesLoadError: string | null = null;
  const profilesPath = fileURLToPath(new URL("../policy/profiles.json", import.meta.url));
  try {
    profilesConfig = validateProfiles(JSON.parse(fs.readFileSync(profilesPath, "utf8")));
    if (profilesConfig === null) {
      profilesLoadError = "policy/profiles.json failed validation; /context profile is unavailable.";
    }
  } catch (error) {
    profilesLoadError = `policy/profiles.json could not be loaded (${String(error)}); /context profile is unavailable.`;
  }

  // ---- helpers ----

  const rootOf = (ctx: ExtensionContext): string => {
    if (projectRoot === null) {
      try {
        projectRoot = fs.realpathSync(ctx.cwd);
      } catch {
        projectRoot = ctx.cwd;
      }
    }
    return projectRoot;
  };

  const persist = () => {
    state.updatedAt = new Date().toISOString();
    pi.appendEntry(STATE_ENTRY_TYPE, state);
  };

  const persistScratchpad = () => {
    scratchpad.updatedAt = new Date().toISOString();
    pi.appendEntry(SCRATCHPAD_ENTRY_TYPE, scratchpad);
  };

  const persistTiming = () => {
    timing.updatedAt = new Date().toISOString();
    pi.appendEntry(TIMING_ENTRY_TYPE, timing);
  };

  let todoWorkspace: string | null = null;
  const persistTodo = (ctx?: ExtensionContext) => {
    todo.updatedAt = new Date().toISOString();
    pi.appendEntry(TODO_ENTRY_TYPE, todo);
    if (todoWorkspace !== null) {
      const error = writeWorkspaceTodo(todoWorkspace, todo);
      if (error !== null && ctx !== undefined) {
        ctx.ui.notify(`Control plane: task list could not be saved across sessions (${error}).`, "warning");
      }
    }
  };

  // ---- temporary model swap (/swap) ----
  // The session switches to another model now and reverts when a condition is
  // met. Deterministic conditions (prompts, minutes) are checked locally;
  // free-text conditions are judged by the trusted evaluator model (the saved
  // global default) fed ground-truth facts measured here — never by the
  // swapped-to model or anything the working model claims. State follows the
  // session-entry persistence pattern (appendEntry + strict validation).
  let swap: SwapState | null = null;
  let applyingSwap = false; // guards model_select from self-inflicted cancels
  let swapEvalInFlight = false;
  let swapEvalErrorNotified = false;
  let swapTimer: ReturnType<typeof setInterval> | null = null;

  const persistSwap = () => {
    if (swap === null) return;
    swap.updatedAt = new Date().toISOString();
    pi.appendEntry(SWAP_ENTRY_TYPE, swap);
  };

  const stopSwapTimer = () => {
    if (swapTimer !== null) {
      clearInterval(swapTimer);
      swapTimer = null;
    }
  };

  const findModel = (ctx: ExtensionContext, provider: string, id: string) => {
    const registry = (ctx as unknown as {
      modelRegistry?: { getAll?: () => Array<{ provider: string; id: string }> };
    }).modelRegistry;
    const all = typeof registry?.getAll === "function" ? registry.getAll() : [];
    return all.find((m) => m.provider === provider && m.id === id) ?? null;
  };

  /** Read the saved global default model (Ctrl+s in /models) as the trusted
   * evaluator; falls back to the session's current model. */
  const trustedEvaluatorModel = (ctx: ExtensionContext): { provider: string; id: string } | null => {
    try {
      const settingsPath = path.join(os.homedir(), ".pi", "agent", "settings.json");
      const parsed: unknown = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const provider = (parsed as Record<string, unknown>).defaultProvider;
        const model = (parsed as Record<string, unknown>).defaultModel;
        if (typeof provider === "string" && provider.length > 0 && typeof model === "string" && model.length > 0) {
          return { provider, id: model };
        }
      }
    } catch {
      // Unreadable settings: fall through to the current session model.
    }
    const current = (ctx as unknown as { model?: { provider?: string; id?: string } }).model;
    return current?.provider && current?.id ? { provider: current.provider, id: current.id } : null;
  };

  const latestUserMessage = (ctx: ExtensionContext): string | null => {
    const entries = ctx.sessionManager.getEntries() as unknown as Array<{
      type?: string;
      message?: { role?: string; content?: unknown };
    }>;
    for (let i = entries.length - 1; i >= 0; i--) {
      const message = entries[i]?.message;
      if (message?.role !== "user") continue;
      const text = extractText(message).trim();
      return text.length === 0 ? null : text;
    }
    return null;
  };

  /** One trusted-evaluator call for a free-text condition. Guarded against
   * overlap; failures notify once per swap and keep retrying on later ticks. */
  const evaluateSwapCondition = async (ctx: ExtensionContext): Promise<void> => {
    if (swap === null || swap.condition.kind !== "free-text" || swapEvalInFlight) return;
    swapEvalInFlight = true;
    try {
      const evaluator = trustedEvaluatorModel(ctx);
      if (evaluator === null) throw new Error("no evaluator model available");
      const provider = (ctx as unknown as {
        modelRegistry?: { getProvider?: (id: string) => unknown };
      }).modelRegistry?.getProvider?.(evaluator.provider);
      if (provider === undefined || provider === null) throw new Error(`provider ${evaluator.provider} unavailable`);
      const evaluatorModel = findModel(ctx, evaluator.provider, evaluator.id);
      if (evaluatorModel === null) throw new Error(`evaluator model ${evaluator.provider}/${evaluator.id} not found`);
      const apiKey = await (ctx as unknown as {
        modelRegistry?: { getApiKeyForProvider?: (id: string) => Promise<string | undefined> };
      }).modelRegistry?.getApiKeyForProvider?.(evaluator.provider);
      const facts = {
        startedAt: swap.startedAt,
        promptsSeen: swap.promptsSeen,
        balanceAtStart: swap.balanceAtStart,
        balanceNow: credits?.balance ?? null,
        lastUserMessage: latestUserMessage(ctx),
      };
      const prompt = buildEvaluationPrompt(swap.condition.text, facts);
      const stream = (provider as {
        streamSimple: (
          model: unknown,
          context: { messages: Array<{ role: string; content: string }> },
          options?: { apiKey?: string; signal?: AbortSignal; timeoutMs?: number },
        ) => { result: () => Promise<{ content?: unknown }> };
      }).streamSimple(
        evaluatorModel,
        { messages: [{ role: "user", content: prompt }] },
        { apiKey, timeoutMs: 30_000 },
      );
      const message = await stream.result();
      const text = extractText(message as { role?: string; content?: unknown });
      const verdict = text === null || text.trim().length === 0 ? null : parseEvaluationReply(text);
      if (verdict === true) {
        await revertSwap(ctx, "the evaluator judged the condition met");
      }
    } catch (error) {
      if (!swapEvalErrorNotified) {
        swapEvalErrorNotified = true;
        try {
          ctx.ui.notify(`Swap condition evaluation failed (will retry): ${String(error)}`, "warning");
        } catch {
          /* ctx stale after session replacement */
        }
      }
    } finally {
      swapEvalInFlight = false;
    }
  };

  const revertSwap = async (ctx: ExtensionContext, reason: string): Promise<void> => {
    const active = swap;
    if (active === null) return;
    swap = null;
    stopSwapTimer();
    const original = findModel(ctx, active.originalModel.provider, active.originalModel.id);
    if (original !== null) {
      applyingSwap = true;
      try {
        await pi.setModel(original as never);
      } catch {
        try {
          ctx.ui.notify(`Swap ended but reverting to ${active.originalModel.provider}/${active.originalModel.id} failed. Switch manually.`, "error");
        } catch {
          /* ctx stale */
        }
      } finally {
        applyingSwap = false;
      }
    }
    pi.appendEntry(SWAP_ENTRY_TYPE, inactiveSwapEntry(active, new Date().toISOString()));
    try {
      ctx.ui.notify(`Model swap ended (${reason}): back on ${active.originalModel.provider}/${active.originalModel.id}.`, "info");
      updateStatus(ctx);
    } catch {
      /* ctx stale */
    }
  };

  const cancelSwap = (ctx: ExtensionContext, reason: string): void => {
    const active = swap;
    if (active === null) return;
    swap = null;
    stopSwapTimer();
    pi.appendEntry(SWAP_ENTRY_TYPE, inactiveSwapEntry(active, new Date().toISOString()));
    ctx.ui.notify(`Model swap cancelled (${reason}); ${active.originalModel.provider}/${active.originalModel.id} stays as-is.`, "info");
    updateStatus(ctx);
  };

  const startSwapTimer = (ctx: ExtensionContext) => {
    stopSwapTimer();
    swapTimer = setInterval(() => {
      const active = swap;
      if (active === null) {
        stopSwapTimer();
        return;
      }
      if (conditionMet(active, Date.now())) {
        void revertSwap(ctx, "time was up");
        return;
      }
      if (active.condition.kind === "free-text") void evaluateSwapCondition(ctx);
    }, 20_000);
    swapTimer.unref();
  };

  const beginSwap = async (ctx: ExtensionContext, target: { provider: string; id: string }, condition: SwapState["condition"]): Promise<void> => {
    const current = (ctx as unknown as { model?: { provider?: string; id?: string } }).model;
    if (!current?.provider || !current?.id) {
      ctx.ui.notify("Swap failed: no active model to revert to.", "error");
      return;
    }
    const targetModel = findModel(ctx, target.provider, target.id);
    if (targetModel === null) {
      ctx.ui.notify(`Swap failed: model ${target.provider}/${target.id} is not in the available model list.`, "error");
      return;
    }
    applyingSwap = true;
    try {
      const ok = await pi.setModel(targetModel as never);
      if (!ok) throw new Error("model switch failed");
    } catch (error) {
      ctx.ui.notify(`Swap failed: could not switch models (${String(error)}). Session model unchanged.`, "error");
      return;
    } finally {
      applyingSwap = false;
    }
    swap = {
      schemaVersion: SWAP_SCHEMA_VERSION,
      swapModel: { provider: target.provider, id: target.id },
      originalModel: { provider: current.provider, id: current.id },
      condition,
      applied: true,
      startedAt: new Date().toISOString(),
      balanceAtStart: credits?.balance ?? null,
      promptsSeen: 0,
      updatedAt: new Date().toISOString(),
    };
    swapEvalErrorNotified = false;
    persistSwap();
    startSwapTimer(ctx);
    ctx.ui.notify(
      `Swapped to ${target.provider}/${target.id} ${condition.kind === "free-text" ? `until: ${condition.text}` : condition.kind === "prompts" ? `for ${condition.remaining} more prompts` : `for ${condition.minutes} minutes`}. Reverts to ${current.provider}/${current.id} when met.`,
      "info",
    );
    updateStatus(ctx);
  };


  const updateStatus = (ctx: ExtensionContext) => {
    const percent = ctx.getContextUsage()?.percent ?? null;
    const base = formatStatus(percent);
    const swapSegment = swapStatusSegment(swap, Date.now());
    const line = swapSegment !== null ? `${base} · ${swapSegment}` : base;
    ctx.ui.setStatus(STATUS_KEY, contextOverlay !== null ? `${line} | Context edited` : line);
  };

  // ---- readable footer ----
  // Replaces pi's compact stats line ("↑4.2k ↓30 R4.2k CH99.2% 8.6%/49k")
  // with plain words. Same data sources as pi's built-in footer; values the
  // extension cannot observe (e.g. the auto-compact toggle) are omitted, not
  // guessed.
  let footerInstalled = false;
  let detailedUI = false;
  let credits: CreditBalance | null = null;
  let promptStarted = 0;
  let firstTextMs: number | null = null;
  let creditTurn = 0;
  let lastCreditRefreshAt = 0;
  const creditRefreshIntervalMs = 5_000;
  const creditSettlementDelaysMs = [2_000, 5_000, 10_000, 20_000] as const;
  // Workload ledger: every completed turn (count, total model time, slowest,
  // recent) persisted as its own session entry so resumed sessions keep their
  // totals. Pure logic + rendering live in src/control-plane/turn-timing.ts.
  let timing = emptyTimingState();
  // Task tracking: the model's to-do list (todo tool + top-right widget),
  // persisted as its own session entry like the scratchpad. Pure logic in
  // src/control-plane/todo.ts.
  let todo = emptyTodoState();
  // Nonblocking: session_start constructs the balance poller and queues its
  // first lookup without awaiting network I/O. The footer therefore starts at
  // "loading" and resolves to the real balance without requiring a prompt.
  // before_agent_start calls ensureCredits defensively, then queues the prompt
  // baseline. Missing credentials or request failures become "unavailable".
  let creditsInit = false;
  const ensureCredits = (ctx: ExtensionContext): void => {
    if (creditsInit) return;
    creditsInit = true;
    credits = new CreditBalance(
      async () => {
        const key =
          process.env.OPENROUTER_MANAGEMENT_KEY ??
          process.env.OPENROUTER_API_KEY ??
          (await ctx.modelRegistry?.getApiKeyForProvider?.("openrouter"));
        if (!key) throw new Error("No OpenRouter credential");
        return readOpenRouterBalance(key);
      },
      // A refresh can resolve after a session replacement; a stale ctx makes
      // updateStatus throw. Guard it so a late poll never crashes the session.
      () => {
        try {
          updateStatus(ctx);
        } catch {
          /* ctx stale after session replacement */
        }
      },
    );
    void credits.refresh("idle");
  };
  const refreshCredits = (
    phase: "start" | "live" | "end",
    ctx: ExtensionContext,
    force = false,
  ): void => {
    ensureCredits(ctx);
    const now = Date.now();
    if (phase === "live" && !force && now - lastCreditRefreshAt < creditRefreshIntervalMs) return;
    lastCreditRefreshAt = now;
    void credits?.refresh(phase);
  };
  const scheduleCreditSettlement = (ctx: ExtensionContext, turn: number): void => {
    for (const delay of creditSettlementDelaysMs) {
      const timer = setTimeout(() => {
        if (creditTurn !== turn || promptStarted !== 0 || !credits?.needsReconciliation()) return;
        refreshCredits("live", ctx, true);
      }, delay);
      timer.unref();
    }
  };
  pi.on("message_update", (event, ctx) => {
    if (promptStarted && firstTextMs === null && event.assistantMessageEvent?.type === "text_delta") {
      firstTextMs = Date.now() - promptStarted;
    }
    if (promptStarted) refreshCredits("live", ctx);
  });
  pi.on("message_end", (event, ctx) => {
    const cost = openRouterMessageCost(event.message);
    if (cost === null) return;
    credits?.recordCost(cost);
    refreshCredits("live", ctx);
  });

  /**
   * Footer accents. "footerYellow"/"footerPurple" are optional custom theme
   * tokens; Pi THROWS on an unknown token name, and no shipped theme defines
   * them, so the fallback is the normal path — it must be a bright stock role,
   * never "muted". Falling back to muted greyed the model name and the balance
   * delta out of the status row entirely whenever the tokens were absent,
   * leaving a colourless footer.
   */
  const footerPaint = (
    theme: { fg(color: string, text: string): string },
    token: "footerYellow" | "footerPurple",
    text: string,
  ): string => {
    try {
      return theme.fg(token, text);
    } catch {
      return theme.fg(token === "footerYellow" ? "warning" : "accent", text);
    }
  };

  /**
   * Heat ramp for the thinking level. Uses Pi's own thinking* tokens, so the
   * footer level reads on the same scale as thinking borders: cold ash at
   * "off", through ember and orange, to white-hot at "max". Every level has a
   * value on stock themes too (Pi backfills them), so this cannot throw for a
   * known level; an unknown level degrades to muted instead of vanishing.
   */
  const thinkingPaint = (
    theme: { fg(color: string, text: string): string },
    level: string,
  ): string => {
    const token = `thinking${level.charAt(0).toUpperCase()}${level.slice(1)}`;
    try {
      return theme.fg(token, level);
    } catch {
      return theme.fg("muted", level);
    }
  };

  /** Session token usage for the footer: cumulative counts plus the latest
   * turn's cache hit rate. Shared by the compact and detailed footers. */
  const collectSessionUsage = (ctx: ExtensionContext) => {
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let cost = 0;
    let cacheHitPercent: number | null = null;
    for (const entry of ctx.sessionManager.getEntries() as unknown as Array<{
      type: string;
      message?: {
        role?: string;
        usage?: {
          input?: number;
          output?: number;
          cacheRead?: number;
          cacheWrite?: number;
          cost?: { total?: number };
        };
      };
    }>) {
      if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
      const u = entry.message.usage;
      if (u === undefined) continue;
      input += u.input ?? 0;
      output += u.output ?? 0;
      cacheRead += u.cacheRead ?? 0;
      cacheWrite += u.cacheWrite ?? 0;
      cost += u.cost?.total ?? 0;
      const prompt = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
      cacheHitPercent = prompt > 0 ? ((u.cacheRead ?? 0) / prompt) * 100 : null;
    }
    return { input, output, cacheRead, cacheWrite, cost, cacheHitPercent };
  };

  // Compact footer uses one status row plus a contextual row only when needed.
  const installFooter = (ctx: ExtensionContext) => {
    if (footerInstalled) return;
    const ui = ctx.ui as unknown as {
      setFooter?: (
        factory: (
          tui: unknown,
          theme: { fg(color: string, text: string): string },
          footerData: {
            getGitBranch(): string | null;
            getExtensionStatuses(): ReadonlyMap<string, string>;
            getAvailableProviderCount(): number;
          },
        ) => { render(width: number): string[] },
      ) => void;
    };
    if (typeof ui.setFooter !== "function") return;
    const width = measureWidth;
    const clip = clipLine;
    footerInstalled = true;
    ui.setFooter((_tui, theme, footerData) => ({
      render: (cols: number): string[] => {
        if (!detailedUI) {
          if (cols <= 0) return [];
          const usage = ctx.getContextUsage();
          const exact = lastTokenCount !== null && lastTokenCount.model === ctx.model?.id;
          const window = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
          const percent = exact && window > 0
            ? (lastTokenCount!.tokens / window) * 100 : usage?.percent ?? null;
          const view = compactFooterState(percent, exact && window > 0);
          const lines: string[] = [];
          // Attention rows sit on the shared left grid (1-space pad) when room allows.
          const pad = cols >= 2 ? PAD : "";
          // Wrap attention text instead of clipping away the reason or action.
          const wrap = (text: string): string[] => {
            const rows: string[] = [];
            let row = "";
            const max = cols - pad.length;
            for (const char of text) {
              if (width(row + char) > max) {
                if (row) rows.push(row);
                row = "";
              }
              if (width(char) <= max) row += char;
            }
            if (row) rows.push(row);
            return rows;
          };
          for (const message of view.attention) {
            lines.push(...wrap(message.text).map((line) => pad + theme.fg(message.color, line)));
          }
          // provider/model, so the footer says which endpoint serves the model
          // (the same id can exist under several providers).
          const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "No model";
          const statusWidth = cols;
          // Absolute usage against the loaded model's window ("ctx ~42k/1.0M")
          // rather than a bare percent, so the window size is always visible.
          // `percent` is still computed above and drives the warning colour.
          const usedTokens = exact && window > 0 ? lastTokenCount!.tokens : usage?.tokens ?? null;
          const contextValue =
            usedTokens === null
              ? "?"
              : window > 0
                ? `${exact ? "" : "~"}${formatTokenCount(usedTokens)}/${formatTokenCount(window)}`
                : `${exact ? "" : "~"}${formatTokenCount(usedTokens)}`;
          const level = percent === null ? null : contextWarningLevel(percent);
          const contextPainted =
            level === "urgent" ? theme.fg("error", `ctx ${contextValue}`)
              : level === "warn" ? theme.fg("warning", `ctx ${contextValue}`)
                : theme.fg("muted", `ctx ${contextValue}`);
          // Natural-width status line. Preserve cwd and model whenever the terminal has room.
          // Anchor-accent palette: a quiet muted/dim baseline carrying exactly
          // one bright accent per element — yellow model + thinking level,
          // accent-coloured balance + Δ (stock roles when the custom footer
          // tokens are absent, which is the normal case). ctx keeps its
          // semantic warn/error colours under pressure.
          const separator = theme.fg("dim", "  ·  ");
          const creditsText = credits?.compact() ?? "OpenRouter loading";
          const creditsGap = creditsText.indexOf(" ");
          const creditsPainted = creditsGap === -1
            ? theme.fg("muted", creditsText)
            : theme.fg("muted", creditsText.slice(0, creditsGap)) +
              footerPaint(theme, "footerPurple", creditsText.slice(creditsGap));
          let thinkingSuffix = "";
          if ((ctx.model as { reasoning?: boolean } | undefined)?.reasoning === true) {
            let thinking = "off";
            try {
              thinking = pi.getThinkingLevel();
            } catch {
              thinking = "off";
            }
            thinkingSuffix = theme.fg("dim", " · ") +
              theme.fg("muted", "thinking ") + thinkingPaint(theme, thinking);
          }
          const modelPainted = footerPaint(theme, "footerYellow", model) + thinkingSuffix;
          // Bare model id: the last resort when provider/model cannot fit, so
          // the model name itself is never the part that clips away.
          const modelShortPainted = ctx.model
            ? footerPaint(theme, "footerYellow", ctx.model.id) + thinkingSuffix : modelPainted;
          const cacheRates = formatCacheRates(collectSessionUsage(ctx).cacheHitPercent);
          const cachePainted = cacheRates === null ? null : theme.fg("muted", cacheRates);
          const composeStatus = (sections: (string | null)[]): string =>
            PAD + sections.filter((section): section is string => section !== null).join(separator);
          // Narrow terminals: shed low-value segments before clipping. The
          // model leads the row (it is what the user reads first), so shedding
          // drops from the tail and the model never clips away. A plain clip
          // would cut the tail of the line, which is exactly where credits and
          // help sit. The directory lives above the editor (installCwdWidget)
          // so it never competes for this row.
          const tiers: (string | null)[][] = [
            [modelPainted, contextPainted, cachePainted, creditsPainted, theme.fg("dim", "alt+h help")],
            [modelPainted, contextPainted, creditsPainted],
            [modelPainted, contextPainted],
            [modelPainted],
            [modelShortPainted],
          ];
          let status = composeStatus(tiers[tiers.length - 1]!);
          for (const tier of tiers) {
            const candidate = composeStatus(tier);
            if (width(candidate) <= statusWidth) {
              status = candidate;
              break;
            }
          }
          lines.push(clip(status, statusWidth, "…"));
          const contextual = [contextOverlay !== null ? "Context edited" : ""];
          for (const [key, text] of footerData.getExtensionStatuses()) {
            // Known idle status adds no action; detailed view retains it verbatim.
            const plain = text.replace(/\x1b\[[0-9;:]*m/g, "").trim();
            if (key !== STATUS_KEY && plain && !/^LSP Inactive$/i.test(plain)) contextual.push(text);
          }
          // Preserve third-party status colors; omit the row when no context needs attention.
          const statuses = contextual.filter(Boolean).map((text) => text.replace(/[\r\n\t]/g, " "));
          if (statuses.length) lines.push(clip(PAD + statuses.join("  "), statusWidth, "…"));
          return lines;
        }
        // Cumulative token usage across the whole session, like pi's footer.
        const { input, output, cacheRead, cacheWrite, cost, cacheHitPercent } =
          collectSessionUsage(ctx);
        const usage = ctx.getContextUsage();
        const model = ctx.model as
          | { id?: string; provider?: string; reasoning?: boolean; contextWindow?: number }
          | undefined;
        const contextWindow = usage?.contextWindow ?? model?.contextWindow ?? 0;
        const contextPercent = usage?.percent ?? null;
        const exactTokens =
          lastTokenCount !== null && lastTokenCount.model === model?.id ? lastTokenCount.tokens : null;
        const { stats, context } = formatFooterStats({
          input,
          output,
          cacheRead,
          cacheWrite,
          cost,
          cacheHitPercent,
          contextPercent,
          contextWindow,
          exactTokens,
        });

        // Line 1: cwd (+ git branch), like pi's footer.
        const home = process.env.HOME ?? "";
        let cwd = ctx.sessionManager.getCwd();
        if (home !== "" && (cwd === home || cwd.startsWith(`${home}/`))) {
          cwd = cwd === home ? "~" : `~${cwd.slice(home.length)}`;
        }
        const branch = footerData.getGitBranch();
        if (branch !== null) cwd = `${cwd} (${branch})`;
        const sessionName = ctx.sessionManager.getSessionName();
        if (sessionName !== undefined && sessionName !== "") cwd = `${cwd} • ${sessionName}`;
        const lineWidth = cols;
        const pwdLine = clip(
          theme.fg("muted", cwd),
          lineWidth,
          theme.fg("muted", "..."),
        );

        // Line 2: stats left, model right — same anchor-accent palette as the
        // compact footer: muted/dim baseline, yellow model + thinking
        // level, purple balance, semantic warn/error on ctx under pressure.
        // The workload timer segment ("time 4m 12s · 9 turns") joins the
        // cumulative token stats once any turn has completed.
        const timeSegment = timingFooterSegment(timing);
        const leftPlain =
          [stats, ...(timeSegment.length > 0 ? [timeSegment] : []), context]
            .filter((part) => part.length > 0)
            .join(" · ") || context;
        const pct =
          exactTokens !== null && contextWindow > 0
            ? (exactTokens / contextWindow) * 100
            : (contextPercent ?? 0);
        const contextColored =
          contextWarningLevel(pct) === "urgent" ? theme.fg("error", context) : contextWarningLevel(pct) === "warn" ? theme.fg("warning", context) : null;
        let left =
          contextColored !== null
            ? (stats.length > 0 ? theme.fg("muted", `${stats} · `) : "") + contextColored
            : theme.fg("muted", leftPlain);
        let leftWidth = width(leftPlain);
        if (leftWidth > lineWidth) {
          left = clip(left, lineWidth, theme.fg("muted", "..."));
          leftWidth = lineWidth;
        }
        let thinkingSuffix = "";
        if (model?.reasoning === true) {
          let level = "off";
          try {
            level = pi.getThinkingLevel();
          } catch {
            level = "off";
          }
          thinkingSuffix = theme.fg("dim", " · ") +
            theme.fg("muted", "thinking ") + footerPaint(theme, "footerYellow", level);
        }
        let right = footerPaint(theme, "footerYellow", model?.id ?? "no-model") + thinkingSuffix;
        // provider/model whenever it fits on the line (the stats shrink first,
        // below), matching the compact footer; the bare id otherwise, so the
        // model name is never what clips away.
        if (model?.provider !== undefined && model.id !== undefined) {
          const withProvider = footerPaint(theme, "footerYellow", `${model.provider}/${model.id}`) + thinkingSuffix;
          if (width(withProvider) + 2 < lineWidth) right = withProvider;
        }
        let statsLine: string;
        // The model is right-aligned, so a plain "stats win" fallback dropped
        // it entirely on narrow terminals. Shrink the stats instead, and when
        // the model alone does not fit, keep the model rather than the stats.
        const rightWidth = width(right);
        if (leftWidth + 2 + rightWidth <= lineWidth) {
          const padding = " ".repeat(lineWidth - leftWidth - rightWidth);
          statsLine = left + theme.fg("muted", padding) + right;
        } else if (rightWidth + 2 < lineWidth) {
          const clippedLeft = clip(left, lineWidth - rightWidth - 2, theme.fg("muted", "..."));
          const clippedLeftWidth = width(clippedLeft);
          const padding = " ".repeat(Math.max(2, lineWidth - clippedLeftWidth - rightWidth));
          statsLine = clippedLeft + theme.fg("muted", padding) + right;
        } else {
          statsLine = clip(right, lineWidth, theme.fg("muted", "..."));
        }

        // Line 3: extension statuses (includes our own status segment).
        // Credits line carries the same anchor accents: "OpenRouter" label
        // muted, the balance + Δ value purple.
        const creditsDetail = credits?.text() ?? "OpenRouter loading";
        const creditsDetailGap = creditsDetail.indexOf(" ");
        const creditsDetailPainted = creditsDetailGap === -1
          ? theme.fg("muted", creditsDetail)
          : theme.fg("muted", creditsDetail.slice(0, creditsDetailGap)) +
            footerPaint(theme, "footerPurple", creditsDetail.slice(creditsDetailGap));
        const lines = [pwdLine, statsLine, clip(creditsDetailPainted, lineWidth, "…")];
        const statuses = Array.from(footerData.getExtensionStatuses().entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([, text]) => text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim());
        if (statuses.length > 0) {
          lines.push(clip(statuses.join(" "), lineWidth, theme.fg("muted", "...")));
        }
        return clipLines(lines, cols);
      },
    }));
  };

  // Native header stays in document flow: no overlay over conversation or approvals.
  let toolsHeaderInstalled = false;
  const installToolsHeader = (ctx: ExtensionContext) => {
    if (toolsHeaderInstalled || typeof ctx.ui.setHeader !== "function") return;
    ctx.ui.setHeader((_tui, theme) => ({
      invalidate() {},
      render: (width: number): string[] => {
        const lines = clipLines(
          renderActiveTools(
            pi.getActiveTools(),
            width,
            measureWidth,
            currentProfileForActiveTools(
              profilesConfig,
              pi.getAllTools().map((tool) => tool.name),
              pi.getActiveTools(),
            ) ?? "custom",
          ).map((line) => theme.fg("text", line)),
          width,
        );
        return lines;
      },
    }));
    toolsHeaderInstalled = true;
  };

  // Directory above the editor (not in the status row), so the path stays
  // visible at every width and the footer can spend its width on model/state.
  const CWD_WIDGET_KEY = "control-plane-cwd";
  const installCwdWidget = (ctx: ExtensionContext) => {
    if (typeof ctx.ui.setWidget !== "function") return;
    ctx.ui.setWidget(
      CWD_WIDGET_KEY,
      (_tui, theme) => ({
        invalidate() {},
        render: (cols: number): string[] => {
          if (cols <= 0) return [];
          const home = process.env.HOME ?? "";
          let cwd = ctx.sessionManager.getCwd();
          if (home !== "" && (cwd === home || cwd.startsWith(`${home}/`))) {
            cwd = cwd === home ? "~" : `~${cwd.slice(home.length)}`;
          }
          // Yellow accent: the custom token when a theme still defines it,
          // else the stock yellow role (Pi 1.4 rejects unknown theme tokens).
          const paintCwd = (text: string): string => {
            try {
              return theme.fg("footerYellow", text);
            } catch {
              return theme.fg("warning", text);
            }
          };
          const full = PAD + paintCwd(cwd);
          if (measureWidth(full) <= cols) return [full];
          // Keep the deepest directory: a clipped head ("/home/…") would not
          // identify where the session is.
          const budget = Math.max(0, cols - 2);
          const tail = Array.from(cwd).slice(-budget).join("");
          return [clipLine(PAD + paintCwd(`…${tail}`), cols)];
        },
      }),
      { placement: "aboveEditor" },
    );
  };

  // Keep open work in a noncapturing top-right overlay. A zero-height widget
  // owns its lifecycle so Pi removes the overlay during UI/session reset.
  const TODO_WIDGET_KEY = "control-plane-todo";
  let todoWidgetTui: { requestRender(force?: boolean): void } | null = null;
  const installTodoWidget = (ctx: ExtensionContext) => {
    if (typeof ctx.ui.setWidget !== "function") return;
    ctx.ui.setWidget(
      TODO_WIDGET_KEY,
      (tui, theme) => {
        todoWidgetTui = tui;
        const component = {
          invalidate() {},
          render: (width: number): string[] => renderTodoWidget(
            todo,
            width,
            { fg: (color, text) => theme.fg(color, text) },
            { measure: measureWidth, clip: (text, max) => clipLine(text, max) },
          ),
        };
        const overlay = tui.showOverlay(component, {
          anchor: "top-right",
          width: 44,
          margin: { top: 1, right: 1 },
          nonCapturing: true,
          visible: (width, height) => todo.items.some((item) => !item.done) && width >= 48 && height >= 8,
        });
        return {
          invalidate() {},
          render: (): string[] => [],
          dispose() {
            overlay.hide();
            if (todoWidgetTui === tui) todoWidgetTui = null;
          },
        };
      },
      { placement: "aboveEditor" },
    );
  };
  const refreshTodoWidget = () => todoWidgetTui?.requestRender(true);

  // ---- live bash output (alt+o) ----
  // A component-factory widget re-renders every TUI frame, so reading
  // `bashStream` in render() keeps the tail live while the command runs.
  let bashStreamTui: { requestRender(force?: boolean): void } | null = null;
  const showBashStreamWidget = (ctx: ExtensionContext) => {
    const setWidget = ctx.ui.setWidget as
      | ((key: string, factory: unknown, options?: unknown) => void)
      | undefined;
    if (typeof setWidget !== "function") return false;
    setWidget(
      BASH_STREAM_WIDGET_KEY,
      (tui: { requestRender(force?: boolean): void }, theme: { fg(color: string, text: string): string }) => {
        bashStreamTui = tui;
        return {
          invalidate() {},
          render: (width: number): string[] =>
            renderBashStream(
              bashStream,
              width,
              Date.now(),
              { fg: (color, text) => theme.fg(color, text) },
              { measure: measureWidth, clip: (text, max) => clipLine(text, max) },
            ),
          dispose() {
            if (bashStreamTui === tui) bashStreamTui = null;
          },
        };
      },
      { placement: "aboveEditor" },
    );
    return true;
  };
  const hideBashStreamWidget = (ctx: ExtensionContext) => {
    const setWidget = ctx.ui.setWidget as
      | ((key: string, factory: unknown) => void)
      | undefined;
    if (typeof setWidget === "function") setWidget(BASH_STREAM_WIDGET_KEY, undefined);
    bashStreamTui = null;
  };
  const refreshBashStreamWidget = () => bashStreamTui?.requestRender(true);

  const logBackgroundDiagnostic = (kind: string, target: string) => {
    pi.appendEntry(DIAGNOSTIC_ENTRY_TYPE, { kind, target, at: new Date().toISOString() });
  };

  /**
   * Hand the running bash command to pi-background-tasks over its eventbus and
   * resolve with the new task id.
   *
   * Pi has no per-tool-call detach: the foreground call is aborted by the
   * caller and the command is RE-RUN from the beginning as a background task.
   * Resolves to null when pi-background-tasks is not loaded (no answer) or
   * rejects the request.
   */
  const requestBackgroundRun = (command: string): Promise<string | null> =>
    new Promise((resolve) => {
      const events = (pi as unknown as {
        events?: { emit(channel: string, data: unknown): void; on(channel: string, handler: (data: unknown) => void): () => void };
      }).events;
      if (events === undefined) {
        resolve(null);
        return;
      }
      const requestId = `control-plane-bg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      let settled = false;
      const finish = (taskId: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        off();
        resolve(taskId);
      };
      const off = events.on(BG_RESPONSE_CHANNEL, (data) => {
        const frame = data as {
          schema_version?: string;
          request_id?: string;
          ok?: boolean;
          result?: { task?: { id?: string }; id?: string };
          error?: string;
        };
        if (frame?.schema_version !== BG_RESPONSE_SCHEMA || frame.request_id !== requestId) return;
        if (frame.ok !== true) {
          logBackgroundDiagnostic("bash-background-failed", frame.error ?? "unknown error");
          finish(null);
          return;
        }
        finish(frame.result?.task?.id ?? frame.result?.id ?? null);
      });
      const timer = setTimeout(() => {
        logBackgroundDiagnostic("bash-background-failed", "no answer from pi-background-tasks");
        finish(null);
      }, BG_RESPONSE_TIMEOUT_MS);
      try {
        events.emit(BG_REQUEST_CHANNEL, {
          schema_version: BG_REQUEST_SCHEMA,
          request_id: requestId,
          operation: "run",
          payload: {
            name: backgroundTaskName(command),
            command,
            isAgent: false,
            notifyOnCompletion: true,
            triggerOnCompletion: true,
          },
        });
      } catch (error) {
        logBackgroundDiagnostic("bash-background-failed", String(error));
        finish(null);
      }
    });

  // ---- draft token counter (bottom-right, under the input box) ----
  // A component-factory widget re-renders every TUI frame, so reading the
  // editor text in render() keeps the count live while typing. The count is an
  // estimate (~4 chars/token; no tokenizer is available in-process), hence "~".
  let draftCounterInstalled = false;

  const installDraftCounter = (ctx: ExtensionContext) => {
    if (draftCounterInstalled) return;
    const ui = ctx.ui as unknown as {
      getEditorText?: () => string;
      setWidget?: (
        key: string,
        content: (tui: unknown, theme: { fg(color: string, text: string): string }) => {
          render(width: number): string[];
        },
        options?: { placement?: string },
      ) => void;
    };
    if (typeof ui.setWidget !== "function" || typeof ui.getEditorText !== "function") return;
    draftCounterInstalled = true;
    ui.setWidget(
      "control-plane-draft-counter",
      (_tui, theme) => ({
        render: (width: number): string[] => {
          if (!detailedUI || width <= 0) return [];
          let draft = "";
          try {
            draft = ui.getEditorText?.() ?? "";
          } catch {
            draft = "";
          }
          // What accompanies the draft when it is sent. Preferred source: the
          // forward-looking pre-send count (model tokenizer over the NEXT
          // request's content, "~" because the serialization approximates the
          // wire format). Fallbacks: exact count of the last request, then
          // pi's estimate.
          let added: number | null = null;
          let exact = false;
          if (prospectiveCount !== null) {
            added = prospectiveCount.tokens;
          } else if (lastTokenCount !== null) {
            added = lastTokenCount.tokens;
            exact = true;
          } else {
            const tokens = ctx.getContextUsage()?.tokens;
            // 0 before the first request means "nothing measured yet", not zero.
            if (typeof tokens === "number" && tokens > 0) added = tokens;
          }
          return [
            theme.fg("muted", truncateToWidth?.(formatDraftCounter(draft, width), width) ?? formatDraftCounter(draft, width).slice(0, width)),
            theme.fg("muted", truncateToWidth?.(formatAddedContext(added, exact, width), width) ?? formatAddedContext(added, exact, width).slice(0, width)),
          ];
        },
      }),
      { placement: "belowEditor" },
    );
  };

  const clearOverlay = (ctx: ExtensionContext, reason: string) => {
    if (contextOverlay === null) return;
    contextOverlay = null;
    updateStatus(ctx);
    ctx.ui.notify(`Context override removed: ${reason}`, "info");
  };

  const emit = (title: string, lines: string[]) => {
    const capped =
      lines.length > LIMITS.outputLines
        ? [...lines.slice(0, LIMITS.outputLines), `[TRUNCATED: ${lines.length - LIMITS.outputLines} more lines]`]
        : lines;
    pi.appendEntry<OutputEntryData>(OUTPUT_ENTRY_TYPE, { title, lines: capped });
  };

  const messagesByRole = (ctx: ExtensionContext): { counts: Record<string, number>; total: number } => {
    const counts: Record<string, number> = {};
    let total = 0;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "message") {
        const role = (entry as { message?: { role?: string } }).message?.role ?? "unknown";
        counts[role] = (counts[role] ?? 0) + 1;
        total++;
      }
    }
    return { counts, total };
  };

  const buildCurrentSnapshot = (ctx: ExtensionCommandContext | ExtensionContext): ContextSnapshot => {
    const usage = ctx.getContextUsage();
    const model = ctx.model as
      | { id?: string; provider?: string; contextWindow?: number }
      | undefined;
    let options: { contextFiles?: { path: string; content: string }[]; skills?: { name: string; description: string }[] } | undefined;
    const maybeGet = (ctx as ExtensionCommandContext).getSystemPromptOptions;
    if (typeof maybeGet === "function") {
      try {
        options = maybeGet.call(ctx);
      } catch {
        options = undefined;
      }
    }
    const sources: SnapshotItem[] = [];
    for (const file of options?.contextFiles ?? []) {
      const name = toggleName.contextFile(file.path);
      sources.push({
        name,
        kind: "context-file",
        detail: file.path,
        enabled: state.sourceToggles[name] !== false,
        toggleable: true,
      });
    }
    for (const skill of options?.skills ?? []) {
      const name = toggleName.skill(skill.name);
      sources.push({
        name,
        kind: "skill",
        detail: skill.description,
        enabled: state.sourceToggles[name] !== false,
        toggleable: true,
      });
    }
    for (const command of pi.getCommands()) {
      if (command.source === "prompt") {
        sources.push({
          name: toggleName.template(command.name),
          kind: "prompt-template",
          detail: command.description,
          enabled: true,
          toggleable: false,
        });
      }
    }
    const activeTools = pi.getActiveTools();
    for (const tool of pi.getAllTools()) {
      sources.push({
        name: toggleName.tool(tool.name),
        kind: "tool",
        detail: tool.description.slice(0, 100),
        enabled: activeTools.includes(tool.name),
        toggleable: true,
      });
    }
    let redactedPrompt: string | null = null;
    try {
      redactedPrompt = redactSecrets(ctx.getSystemPrompt()).text;
    } catch {
      redactedPrompt = null;
    }
    const { counts, total } = messagesByRole(ctx);
    return buildSnapshot({
      timestamp: new Date().toISOString(),
      provider: model?.provider ?? null,
      model: model?.id ?? null,
      contextWindow: usage?.contextWindow ?? model?.contextWindow ?? null,
      tokens: usage?.tokens ?? null,
      percent: usage?.percent ?? null,
      messageCount: total,
      messagesByRole: counts,
      sources,
      tools: activeTools,
      redactedSystemPrompt: redactedPrompt,
      providerPayload: lastPayloadMeta,
    });
  };

  /** Re-apply persisted tool toggles after restore (incremental, additive-safe). */
  const reapplyToolToggles = () => {
    const disabled = Object.entries(state.sourceToggles)
      .filter(([name, enabled]) => name.startsWith("tool:") && enabled === false)
      .map(([name]) => name.slice("tool:".length));
    if (disabled.length === 0) return;
    const active = pi.getActiveTools().filter((t) => !disabled.includes(t));
    pi.setActiveTools(active);
  };

  const knownToggleTargets = (ctx: ExtensionCommandContext): SnapshotItem[] =>
    buildCurrentSnapshot(ctx).sources;

  const resolveToggleTarget = (
    name: string,
    targets: SnapshotItem[],
  ): SnapshotItem | { error: string } => {
    const exact = targets.find((t) => t.name === name);
    if (exact) return exact;
    for (const prefix of ["tool:", "skill:", "file:", "template:"]) {
      const candidate = targets.find((t) => t.name === prefix + name);
      if (candidate) return candidate;
    }
    // Unique basename match for files.
    const fileMatches = targets.filter(
      (t) => t.kind === "context-file" && t.name.split("/").pop() === name,
    );
    if (fileMatches.length === 1) return fileMatches[0];
    const near = targets
      .filter((t) => t.name.toLowerCase().includes(name.toLowerCase()))
      .map((t) => t.name)
      .slice(0, 5);
    return {
      error:
        near.length > 0
          ? `Unknown source "${name}". Close matches: ${near.join(", ")}`
          : `Unknown source "${name}". Run /context sources to list toggleable sources.`,
    };
  };

  /**
   * Apply a profile by name ("all" included), then force alwaysDisabledTools
   * off on top - this always wins regardless of which profile was picked, so
   * a redundant tool disabled for a known reason (see policy/profiles.json)
   * can never come back just by switching profiles. Individually toggling
   * that exact tool back on via /context toggle afterward still works - this
   * only guards bulk profile application, not the explicit single-tool
   * escape hatch. Manual applications notify; fresh-session defaults are
   * already visible in the persistent header and skip duplicate transcript UI.
   */
  const applyNamedProfile = (
    ctx: ExtensionContext,
    name: string,
    options: { notify?: boolean } = {},
  ): boolean => {
    const shouldNotify = options.notify !== false;
    const allTools = pi.getAllTools().map((t) => t.name);
    const alwaysDisabledTools = profilesConfig?.alwaysDisabledTools ?? [];
    if (name === ALL_PROFILE) {
      const forced = applyAlwaysDisabled(clearToolToggles(state.sourceToggles), alwaysDisabledTools, allTools);
      state.sourceToggles = forced.toggles;
      pi.setActiveTools(allTools.filter((t) => !forced.newlyDisabled.includes(t)));
      persist();
      updateStatus(ctx);
      const forcedNote =
        forced.newlyDisabled.length > 0
          ? ` (${forced.newlyDisabled.join(", ")} kept off - see policy/profiles.json alwaysDisabledTools)`
          : "";
      if (shouldNotify) {
        ctx.ui.notify(
          `Profile "all": ${allTools.length - forced.newlyDisabled.length} tool(s) enabled.${forcedNote}`,
          "info",
        );
      }
      void refreshProspectiveCount(ctx);
      return true;
    }
    const profile = profilesConfig?.profiles[name];
    if (profile === undefined) {
      const known = [ALL_PROFILE, ...Object.keys(profilesConfig?.profiles ?? {})].join(", ");
      ctx.ui.notify(profilesLoadError ?? `Unknown profile "${name}". Available: ${known}`, "error");
      return false;
    }
    const result = applyProfile(profile.tools, allTools, state.sourceToggles);
    const forced = applyAlwaysDisabled(result.toggles, alwaysDisabledTools, allTools);
    state.sourceToggles = forced.toggles;
    pi.setActiveTools(result.enabled.filter((t) => !forced.newlyDisabled.includes(t)));
    persist();
    updateStatus(ctx);
    const enabledCount = result.enabled.length - forced.newlyDisabled.length;
    const disabledCount = result.disabled.length + forced.newlyDisabled.length;
    const missingNote =
      result.missing.length > 0
        ? ` Not present in this session (skipped): ${result.missing.join(", ")}.`
        : "";
    const forcedNote =
      forced.newlyDisabled.length > 0
        ? ` (${forced.newlyDisabled.join(", ")} kept off - see policy/profiles.json alwaysDisabledTools)`
        : "";
    if (shouldNotify) {
      ctx.ui.notify(
        `Profile "${name}": ${enabledCount} tool(s) enabled, ${disabledCount} disabled.${forcedNote}${missingNote}`,
        "info",
      );
    }
    void refreshProspectiveCount(ctx);
    return true;
  };

  /**
   * Persist a profile name as the default for fresh sessions by writing
   * "defaultProfile" back into policy/profiles.json. The file is re-validated
   * after the edit so an unexpected on-disk shape can never be made worse.
   */
  const setDefaultProfile = (ctx: ExtensionContext, name: string): boolean => {
    if (name !== ALL_PROFILE && profilesConfig?.profiles[name] === undefined) {
      ctx.ui.notify(profilesLoadError ?? `Unknown profile "${name}".`, "error");
      return false;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(profilesPath, "utf8")) as Record<string, unknown>;
      raw.defaultProfile = name;
      const revalidated = validateProfiles(raw);
      if (revalidated === null) {
        ctx.ui.notify(
          "policy/profiles.json on disk does not validate; default profile not saved.",
          "error",
        );
        return false;
      }
      fs.writeFileSync(profilesPath, JSON.stringify(raw, null, 2) + "\n", "utf8");
      profilesConfig = revalidated;
      ctx.ui.notify(
        `Default profile is now "${name}" — new sessions will start with it.`,
        "info",
      );
      return true;
    } catch (error) {
      ctx.ui.notify(`Could not save default profile: ${String(error)}`, "error");
      return false;
    }
  };

  // ---- entry renderers (chat-visible output, excluded from LLM context) ----

  pi.registerEntryRenderer<OutputEntryData>(OUTPUT_ENTRY_TYPE, (entry, _options, theme) => {
    if (Box === null || Text === null) return undefined;
    const data = entry.data ?? { title: "control plane", lines: [] };
    const box = new Box(1, 0);
    box.addChild(new Text(theme.fg("accent", `[control plane] ${data.title}`), 0, 0));
    for (const line of data.lines) {
      box.addChild(new Text(line.length > 0 ? line : " ", 0, 0));
    }
    return box as never;
  });

  pi.registerEntryRenderer<TodoCompletionEntryData>(
    TODO_COMPLETION_ENTRY_TYPE,
    (entry, _options, theme) => {
      if (Text === null || typeof entry.data?.message !== "string") return undefined;
      return new Text(theme.fg("success", entry.data.message), 0, 0) as never;
    },
  );

  pi.registerEntryRenderer<Record<string, unknown>>(
    DIAGNOSTIC_ENTRY_TYPE,
    (entry, _options, theme) => {
      if (Box === null || Text === null || Container === null || Spacer === null) return undefined;
      return buildDiagnosticEntry(entry.data, theme, { Box, Text, Container, Spacer }) as never;
    },
  );

  // ---- session lifecycle ----

  pi.on("session_start", (_event, ctx) => {
    creditTurn++;
    const entries = ctx.sessionManager.getBranch() as unknown as CustomEntryLike[];
    const result = restoreFromEntries(entries, STATE_ENTRY_TYPE);
    state = result.state;
    if (result.ignoredMalformed > 0) {
      ctx.ui.notify(
        `Control plane: ignored ${result.ignoredMalformed} malformed state entr${result.ignoredMalformed === 1 ? "y" : "ies"}; ${result.restored ? "restored an earlier valid state" : "using safe defaults (Plan / read-only)"}.`,
        "warning",
      );
    }
    const scratchpadResult = restoreScratchpadFromEntries(entries, SCRATCHPAD_ENTRY_TYPE);
    scratchpad = scratchpadResult.scratchpad;
    if (scratchpadResult.ignoredMalformed > 0) {
      ctx.ui.notify(
        `Control plane: ignored ${scratchpadResult.ignoredMalformed} malformed scratchpad entr${scratchpadResult.ignoredMalformed === 1 ? "y" : "ies"}; ${scratchpadResult.restored ? "restored the latest valid scratchpad" : "starting with an empty scratchpad"}.`,
        "warning",
      );
    }
    const timingResult = restoreTimingFromEntries(entries, TIMING_ENTRY_TYPE);
    timing = timingResult.timing;
    if (timingResult.ignoredMalformed > 0) {
      ctx.ui.notify(
        `Control plane: ignored ${timingResult.ignoredMalformed} malformed timing entr${timingResult.ignoredMalformed === 1 ? "y" : "ies"}; starting the workload ledger from zero.`,
        "warning",
      );
    }
    const todoResult = restoreTodoFromEntries(entries, TODO_ENTRY_TYPE);
    todoWorkspace = rootOf(ctx);
    const workspaceTodo = readWorkspaceTodo(todoWorkspace);
    todo = newerTodo(todoResult.restored ? todoResult.todo : null, workspaceTodo.todo) ?? todoResult.todo;
    if (todoResult.ignoredMalformed > 0) {
      const recovery = todoResult.restored
        ? "restored the newest valid task list"
        : "starting with an empty task list";
      ctx.ui.notify(
        `Control plane: ignored ${todoResult.ignoredMalformed} malformed task entr${todoResult.ignoredMalformed === 1 ? "y" : "ies"}; ${recovery}.`,
        "warning",
      );
    }
    if (workspaceTodo.malformed) {
      ctx.ui.notify("Control plane: ignored malformed workspace task state; using session state or an empty list.", "warning");
    }
    if (todoResult.restored && todo === todoResult.todo && workspaceTodo.todo !== todo) {
      writeWorkspaceTodo(todoWorkspace, todo);
    }
    reapplyToolToggles();
    // Fresh sessions (no saved control-plane state) start on the default
    // profile, if one is configured. Restored sessions keep their own toggles.
    const defaultProfile = profilesConfig?.defaultProfile ?? null;
    if (!result.restored && defaultProfile !== null && defaultProfile !== ALL_PROFILE) {
      applyNamedProfile(ctx, defaultProfile, { notify: false });
    } else if (!result.restored && (profilesConfig?.alwaysDisabledTools.length ?? 0) > 0) {
      // No named default profile ran above (none configured, or the default
      // is literally "all") - apply the always-disabled overlay on its own
      // so the invariant holds even without a profile in the loop. Restored
      // sessions are still left alone, same reasoning as applyNamedProfile.
      const allTools = pi.getAllTools().map((t) => t.name);
      const forced = applyAlwaysDisabled(state.sourceToggles, profilesConfig!.alwaysDisabledTools, allTools);
      if (forced.newlyDisabled.length > 0) {
        state.sourceToggles = forced.toggles;
        pi.setActiveTools(pi.getActiveTools().filter((t) => !forced.newlyDisabled.includes(t)));
        persist();
        ctx.ui.notify(
          `Control plane: ${forced.newlyDisabled.join(", ")} kept off by default (see policy/profiles.json alwaysDisabledTools).`,
          "info",
        );
      }
    }
    ctx.ui.setToolsExpanded?.(false);
    installToolsHeader(ctx);
    installCwdWidget(ctx);
    installTodoWidget(ctx);
    refreshTodoWidget();
    installFooter(ctx);
    installDraftCounter(ctx);
    ensureCredits(ctx);
    // Temporary model swap (/swap): re-arm a swap persisted by an earlier
    // session of this conversation. The session model itself is restored by
    // Pi (it was the swap model when the session was saved). If the condition
    // already elapsed while the session was closed, revert immediately.
    const swapResult = restoreSwapFromEntries(entries, SWAP_ENTRY_TYPE);
    swap = swapResult.swap;
    if (swapResult.ignoredMalformed > 0) {
      ctx.ui.notify(
        `Control plane: ignored ${swapResult.ignoredMalformed} malformed swap entr${swapResult.ignoredMalformed === 1 ? "y" : "ies"}; ${swapResult.restored ? "restored the latest valid swap" : "no swap is active"}.`,
        "warning",
      );
    }
    if (swap !== null) {
      swapEvalErrorNotified = false;
      startSwapTimer(ctx);
      ctx.ui.notify(
        `Temporary model swap still active: on ${swap.swapModel.provider}/${swap.swapModel.id} (reverts to ${swap.originalModel.provider}/${swap.originalModel.id}).`,
        "info",
      );
      if (conditionMet(swap, Date.now())) {
        void revertSwap(ctx, "the condition elapsed while the session was closed");
      }
    }
    // Editor state is process/session scoped; a new or resumed session starts clean.
    contextOverlay = null;
    lastContextMessages = null;
    lastBaseSystemPrompt = null;
    lastProviderRequest = null;
    lastTokenCount = null;
    prospectiveCount = null;
    messagesSinceLastRequest = [];
    contextWarnedLevel = null;
    void refreshProspectiveCount(ctx);
    updateStatus(ctx);
  });

  pi.on("agent_settled", (_event, ctx) => {
    updateStatus(ctx);
    void refreshProspectiveCount(ctx);
    refreshCredits("live", ctx);
  });
  pi.on("model_select", (_event, ctx) => updateStatus(ctx));
  // A manual model change while a swap is active cancels the swap — the user
  // picked a different model on purpose. Restore-driven selections and this
  // extension's own switch/revert (applyingSwap guard) are ignored.
  pi.on("model_select", (event: { source?: string; model?: { provider?: string; id?: string } }, ctx) => {
    if (swap === null || applyingSwap) return;
    if (event.source !== "set" && event.source !== "cycle") return;
    if (event.model?.provider === swap.swapModel.provider && event.model?.id === swap.swapModel.id) return;
    cancelSwap(ctx, `model changed manually to ${event.model?.provider ?? "?"}/${event.model?.id ?? "?"}`);
  });

  // Bash output stream. Pi sends the cumulative output on every update, so the
  // buffer is replaced rather than appended to. Captured even while the widget
  // is hidden, so alt+o can show what a running command has already printed.
  pi.on("tool_execution_start", (event) => {
    if (event.toolName !== "bash") return;
    const command = typeof (event.args as { command?: unknown })?.command === "string"
      ? (event.args as { command: string }).command
      : "";
    bashStream = startBashStream(event.toolCallId, command, Date.now());
    refreshBashStreamWidget();
  });

  pi.on("tool_execution_update", (event) => {
    if (event.toolName !== "bash" || bashStream === null) return;
    if (bashStream.toolCallId !== event.toolCallId) return;
    const text = extractStreamText(event.partialResult);
    if (text === null) return;
    bashStream = applyBashOutput(bashStream, text);
    refreshBashStreamWidget();
  });

  pi.on("tool_execution_end", (event) => {
    if (event.toolName !== "bash" || bashStream === null) return;
    if (bashStream.toolCallId !== event.toolCallId) return;
    const text = extractStreamText(event.result);
    if (text !== null) bashStream = applyBashOutput(bashStream, text);
    bashStream = endBashStream(bashStream, Date.now(), event.isError === true);
    refreshBashStreamWidget();
  });

  // Branch navigation may reveal a newer session snapshot, but never discards
  // newer workspace state shared by other sessions/windows.
  pi.on("session_tree", (_event, ctx) => {
    const result = restoreTodoFromEntries(
      ctx.sessionManager.getBranch() as unknown as CustomEntryLike[],
      TODO_ENTRY_TYPE,
    );
    const workspaceTodo = todoWorkspace === null ? null : readWorkspaceTodo(todoWorkspace).todo;
    todo = newerTodo(result.restored ? result.todo : null, workspaceTodo) ?? todo;
    refreshTodoWidget();
  });

  // ---- context capture ----

  // Fires before every LLM call: capture the effective messages for the
  // context editor and apply any active override (edited prefix + live tail).
  pi.on("context", (event, ctx) => {
    const incoming = event.messages as unknown as MessageLike[];
    lastIncomingCount = incoming.length;
    if (contextOverlay !== null) {
      const merged = mergeOverlay(contextOverlay, incoming);
      if (!merged.ok) {
        clearOverlay(ctx, merged.reason);
        lastContextMessages = [...incoming];
        return;
      }
      lastContextMessages = merged.messages;
      return { messages: merged.messages as never };
    }
    lastContextMessages = [...incoming];
  });

  pi.on("before_provider_request", (event, ctx) => {
    try {
      const json = JSON.stringify(event.payload);
      const redacted = redactSecrets(json).text;
      lastPayloadMeta = { length: redacted.length, hash: sha256(redacted) };
    } catch {
      lastPayloadMeta = null;
    }
    // Exact token counting: keep the payload in memory only (never persisted,
    // never returned) and count it asynchronously against the provider's own
    // llama-swap endpoints so the request itself is not delayed.
    const model = ctx.model as { id?: string; baseUrl?: string } | undefined;
    if (typeof model?.id === "string" && typeof model.baseUrl === "string") {
      lastProviderRequest = { payload: event.payload, model: model.id, baseUrl: model.baseUrl };
      messagesSinceLastRequest = [];
      void refreshTokenCount(ctx);
    }
  });

  // ---- per-turn injection + source toggles ----

  pi.on("before_agent_start", (event, ctx) => {
    promptStarted = Date.now();
    firstTextMs = null;
    creditTurn++;
    refreshCredits("start", ctx, true); // defensive if an embedding skips session_start
    // The context editor can override the base system prompt; toggles and the
    // control-plane block still apply on top of the override.
    let prompt = contextOverlay?.systemPrompt ?? event.systemPrompt;
    lastBaseSystemPrompt = prompt;
    const options = event.systemPromptOptions;

    // Context-file toggles: verified excision, honest failure handling.
    const fileResult = applyContextFileToggles(prompt, options.contextFiles ?? [], state.sourceToggles);
    prompt = fileResult.prompt;
    const failed: string[] = [...fileResult.failed];

    // Skill toggles: replace the skills block with a filtered rebuild.
    const skills = options.skills ?? [];
    const disabledSkills = skills.filter(
      (skill) => state.sourceToggles[toggleName.skill(skill.name)] === false,
    );
    if (disabledSkills.length > 0) {
      if (formatSkillsForPrompt === null) {
        failed.push(...disabledSkills.map((skill) => toggleName.skill(skill.name)));
      } else {
        const fullBlock = formatSkillsForPrompt(skills);
        const filteredBlock = formatSkillsForPrompt(
          skills.filter((skill) => state.sourceToggles[toggleName.skill(skill.name)] !== false),
        );
        const replaced = replaceSkillsBlock(prompt, fullBlock, filteredBlock);
        if (replaced === null) {
          failed.push(...disabledSkills.map((skill) => toggleName.skill(skill.name)));
        } else {
          prompt = replaced;
        }
      }
    }

    if (failed.length > 0) {
      // Honesty rule: never report a source as disabled while it still reaches
      // the provider. Re-enable and tell the user.
      for (const name of failed) {
        delete state.sourceToggles[name];
      }
      persist();
      ctx.ui.notify(
        `Control plane: could not verifiably exclude ${failed.join(", ")} from the system prompt — re-enabled (content is still sent to the provider).`,
        "warning",
      );
    }

    const scratchpadBlock = renderScratchpadBlock(scratchpad, LIMITS.injectionTotal);
    if (scratchpadBlock !== null) prompt += "\n\n" + scratchpadBlock;
    const todoBlock = renderTodoBlock(todo, LIMITS.injectionTotal);
    if (todoBlock !== null) prompt += "\n\n" + todoBlock;
    updateStatus(ctx);
    return { systemPrompt: prompt };
  });

  pi.on("agent_end", (event, ctx) => {
    // For the forward-looking count: the turn's final assistant reply is the
    // one message the last provider request has not seen yet.
    const tail = event.messages.at(-1) as { role?: string; content?: unknown } | undefined;
    if (tail?.role === "assistant") {
      messagesSinceLastRequest.push(serializeForCounting(tail));
    }
    if (promptStarted) {
      // Workload ledger: one record per completed turn. The turn boundary is
      // before_agent_start -> agent_end: model streaming, tool calls and
      // hooks combined — the time the model spends working between prompts.
      timing = recordTurn(
        timing,
        {
          firstTextMs,
          totalMs: Date.now() - promptStarted,
          endedAt: new Date().toISOString(),
        },
        new Date().toISOString(),
      );
      persistTiming();
      promptStarted = 0;
    }
    const completedCreditTurn = creditTurn;
    refreshCredits("end", ctx, true);
    scheduleCreditSettlement(ctx, completedCreditTurn);
  });

  // Temporary model swap (/swap): one user prompt has completed. Prompt-count
  // conditions decrement here; free-text conditions are re-evaluated by the
  // trusted evaluator at this turn boundary (plus the idle timer). A turn that
  // ended in a provider error does not consume the budget: pi retries the same
  // user prompt, which fires agent_end a second time (observed live), and the
  // retry's successful turn is the one that counts.
  pi.on("agent_end", (event, ctx) => {
    const active = swap;
    if (active === null) return;
    const tail = event.messages.at(-1) as { role?: string; stopReason?: string } | undefined;
    if (tail?.role === "assistant" && tail.stopReason === "error") return;
    active.promptsSeen += 1;
    if (active.condition.kind === "prompts") {
      active.condition.remaining = Math.max(0, active.condition.remaining - 1);
      persistSwap();
      if (active.condition.remaining === 0) {
        void revertSwap(ctx, "the prompt count ran out");
        return;
      }
    } else {
      persistSwap();
    }
    if (active.condition.kind === "free-text") void evaluateSwapCondition(ctx);
    updateStatus(ctx);
  });

  // ---- commands ----

  /** Shared by /todo-clear and /task clear: remove every task (unfinished
   * included), persist the empty list, and repaint the overlay. */
  const clearAllTasks = (ctx: ExtensionContext): void => {
    const count = todo.items.length;
    todo = { ...todo, items: [] };
    persistTodo(ctx);
    refreshTodoWidget();
    ctx.ui.notify(count === 0 ? "No tasks to clear." : `Cleared ${count} task${count === 1 ? "" : "s"}.`, "info");
  };

  pi.registerCommand("task", {
    description: "To-Do list: /task add <text> (inform the current model) | /task clear (remove all tasks)",
    handler: async (args, ctx) => {
      const command = parseTaskArgs(args);
      if (command.kind === "usage") {
        ctx.ui.notify("Usage: /task add <text> (500 chars max) | /task clear", "warning");
        return;
      }
      if (command.kind === "clear") {
        clearAllTasks(ctx);
        return;
      }
      const result = addTodo(todo, command.text, new Date().toISOString());
      if (!result.ok) {
        ctx.ui.notify(result.error, "warning");
        return;
      }
      todo = result.state;
      persistTodo(ctx);
      refreshTodoWidget();
      // Unlike appendEntry/notify, custom messages enter the model's context.
      // Steer a running turn; when idle, append without starting generation.
      try {
        pi.sendMessage({
          customType: "pi-control-plane-task-added",
          content: `The user added a task to the To-Do list via /task add.\n${result.message}\nThe task is already tracked; do not add a duplicate.`,
          display: true,
        }, { deliverAs: "steer", triggerTurn: false });
      } catch {
        ctx.ui.notify(`${result.message}. Model notification failed; the task remains saved and will appear in the next task-context refresh.`, "warning");
      }
    },
  });

  pi.registerCommand("todo-clear", {
    description: "Clear all To-Do tasks, including unfinished tasks (alias of /task clear)",
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify("Usage: /todo-clear (clears all tasks)", "warning");
        return;
      }
      clearAllTasks(ctx);
    },
  });

  pi.registerCommand("control-reload", {
    description: "Reload Pi resources (same as /reload)",
    handler: async (_args, ctx) => {
      if (!ctx.isIdle()) {
        ctx.ui.notify("Pi is busy; reload when the current turn finishes.", "warning");
        return;
      }
      await ctx.reload();
      return;
    },
  });

  // Shortcut contexts lack reload(); dispatch through a command context.
  pi.registerShortcut("ctrl+alt+r", {
    description: "Reload Pi resources (same as /reload, when idle)",
    handler: (ctx) => {
      if (!ctx.isIdle()) {
        ctx.ui.notify("Pi is busy; reload when the current turn finishes.", "warning");
        return;
      }
      pi.sendUserMessage("/control-reload", { expandPromptTemplates: true });
    },
  });

  pi.registerCommand("swap", {
    description: "Temporary model swap: /swap <model> until <condition> | for <N> prompts|minutes; status; cancel",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const parsed = parseSwapCommand(args);
      if (parsed.kind === "error") {
        ctx.ui.notify(`Swap: ${parsed.reason}`, "error");
        return;
      }
      if (parsed.kind === "status") {
        ctx.ui.notify(swapStatusLines(swap, Date.now()).join("\n"), "info");
        return;
      }
      if (parsed.kind === "cancel") {
        if (swap === null) {
          ctx.ui.notify("No temporary model swap is active.", "info");
          return;
        }
        await revertSwap(ctx, "you cancelled it");
        return;
      }
      // set: resolve the model query against the available catalogue, then
      // swap immediately and arm the condition.
      const registry = (ctx as unknown as {
        modelRegistry?: { getAll?: () => Array<{ provider: string; id: string }> };
      }).modelRegistry;
      const models = typeof registry?.getAll === "function" ? registry.getAll() : [];
      const matches = resolveModelArgument(models, parsed.modelQuery);
      if (matches.length === 0) {
        ctx.ui.notify(`Swap: no model matches "${parsed.modelQuery}".`, "error");
        return;
      }
      if (matches.length > 1) {
        ctx.ui.notify(
          `Swap: "${parsed.modelQuery}" is ambiguous (${matches.length} matches): ${matches.slice(0, 8).map((m) => `${m.provider}/${m.id}`).join(", ")}${matches.length > 8 ? ", …" : ""}`,
          "error",
        );
        return;
      }
      const target = matches[0]!;
      const condition = parsed.condition.kind === "free-text"
        ? { kind: "free-text" as const, text: parsed.condition.text }
        : parsed.condition.kind === "prompts"
        ? { kind: "prompts" as const, remaining: parsed.condition.count }
        : { kind: "minutes" as const, minutes: parsed.condition.count };
      await beginSwap(ctx, target, condition);
    },
  });

  pi.registerCommand("clear", {
    description: "Start a fresh session (alias for /new)",
    handler: async (_args, ctx) => {
      await ctx.newSession();
    },
  });

  pi.registerCommand("control-ui", {
    description: "Show minimal UI, detailed usage or prompt timing: /control-ui minimal|details|timing",
    getArgumentCompletions: (prefix) => ["minimal", "details", "timing"]
      .filter((value) => value.startsWith(prefix))
      .map((value) => ({ value, label: value })),
    handler: async (args, ctx) => {
      const choice = args.trim();
      if (choice === "timing") {
        for (const line of renderTimingSummary(timing)) ctx.ui.notify(line, "info");
        return;
      }
      if (choice !== "minimal" && choice !== "details") {
        ctx.ui.notify("Usage: /control-ui minimal|details|timing", "info");
        return;
      }
      detailedUI = choice === "details";
      updateStatus(ctx);
    },
  });

  pi.registerCommand("context", {
    description: "Inspect the effective context (summary, diff, full, sources, toggle)",
    getArgumentCompletions: (prefix) => {
      const subs = ["diff", "full", "sources", "toggle ", "restore", "profile ", "recount"];
      const matches = subs.filter((s) => s.startsWith(prefix.toLowerCase()));
      return matches.length > 0 ? matches.map((s) => ({ value: s, label: s.trim() })) : null;
    },
    handler: async (args, ctx) => {
      const command = parseContextArgs(args);
      switch (command.kind) {
        case "usage":
          emit("usage", USAGE.context);
          return;
        case "summary": {
          const snapshot = buildCurrentSnapshot(ctx);
          state.previousContextSnapshot = snapshot;
          persist();
          updateStatus(ctx);
          emit("context", renderContextSummary(snapshot, { compactHint: true }));
          return;
        }
        case "diff": {
          const current = buildCurrentSnapshot(ctx);
          const previous = state.previousContextSnapshot;
          if (previous === null) {
            state.previousContextSnapshot = current;
            persist();
            emit("context diff", [
              "No previous snapshot exists. This snapshot is now the baseline;",
              "run /context diff again after the context changes.",
            ]);
            return;
          }
          const diff = diffSnapshots(previous, current);
          emit("context diff", renderDiff(diff, diffIsEmpty(diff)));
          return;
        }
        case "full": {
          const snapshot = buildCurrentSnapshot(ctx);
          state.previousContextSnapshot = snapshot;
          persist();
          const lines: string[] = [SENSITIVE_OUTPUT_WARNING, ""];
          lines.push(...renderContextSummary(snapshot, { compactHint: true }));
          lines.push("");
          lines.push("Tools (with descriptions):");
          for (const tool of pi.getAllTools()) {
            lines.push(`  ${tool.name}: ${tool.description.split("\n")[0].slice(0, 120)}`);
          }
          let redactedPrompt: string | null = null;
          try {
            redactedPrompt = redactSecrets(ctx.getSystemPrompt()).text;
          } catch {
            redactedPrompt = null;
          }
          lines.push("");
          if (redactedPrompt === null) {
            lines.push("System prompt: Unavailable");
          } else {
            lines.push(`System prompt (redacted, first ${LIMITS.fullPromptPreview} chars):`);
            const preview =
              redactedPrompt.length > LIMITS.fullPromptPreview
                ? redactedPrompt.slice(0, LIMITS.fullPromptPreview) +
                  `\n[TRUNCATED: ${redactedPrompt.length - LIMITS.fullPromptPreview} more chars]`
                : redactedPrompt;
            lines.push(...preview.split("\n"));
          }
          emit("context full", lines);
          return;
        }
        case "sources": {
          emit("context sources", renderSources(buildCurrentSnapshot(ctx)));
          return;
        }
        case "restore": {
          if (contextOverlay === null) {
            ctx.ui.notify("No context override is active.", "info");
            return;
          }
          clearOverlay(ctx, "restored by /context restore");
          return;
        }
        case "recount": {
          if (lastProviderRequest === null) {
            ctx.ui.notify(
              "No provider request observed yet this session — send a message first, then /context recount.",
              "info",
            );
            return;
          }
          await refreshTokenCount(ctx);
          if (lastTokenCount === null) {
            emit("token recount", [
              "Exact count unavailable: the provider did not answer the token-counting",
              "endpoints (llama-swap /v1/messages/count_tokens or /upstream tokenize).",
              "The footer keeps showing pi's estimate, labeled as such.",
            ]);
            return;
          }
          const usage = ctx.getContextUsage();
          const window = usage?.contextWindow ?? 0;
          const lines = [
            `Exact tokens (last provider request): ${lastTokenCount.tokens.toLocaleString("en-US")}`,
            `Counted by:  ${lastTokenCount.source} (model's own tokenizer)`,
            `Model:       ${lastTokenCount.model}`,
            `Counted at:  ${lastTokenCount.countedAt}`,
            window > 0
              ? `Of window:   ${((lastTokenCount.tokens / window) * 100).toFixed(1)}% of ${window.toLocaleString("en-US")}`
              : "Of window:   Unavailable",
            usage?.tokens !== undefined && usage?.tokens !== null
              ? `Pi estimate: ${Number(usage.tokens).toLocaleString("en-US")} (for comparison)`
              : "Pi estimate: Unavailable",
            "",
            "Note: this counts what was actually sent on the LAST request; messages",
            "added since then are not included until the next request.",
          ];
          emit("token recount", lines);
          updateStatus(ctx);
          return;
        }
        case "profile": {
          const allTools = pi.getAllTools().map((t) => t.name);
          if (command.name === null) {
            const active = currentProfileName(profilesConfig, allTools, state.sourceToggles);
            const lines: string[] = [];
            if (profilesLoadError !== null) lines.push(profilesLoadError);
            lines.push(`Active: ${active ?? "(custom toggle state, matches no profile)"}`);
            lines.push("");
            lines.push(`  ${active === ALL_PROFILE ? "*" : " "} all — every tool enabled (built-in)`);
            for (const [name, profile] of Object.entries(profilesConfig?.profiles ?? {})) {
              lines.push(`  ${active === name ? "*" : " "} ${name} — ${profile.description}`);
              lines.push(`      tools: ${profile.tools.join(", ")}`);
            }
            lines.push("");
            lines.push("Apply with /context profile <name>. Define profiles in policy/profiles.json (then /reload).");
            emit("tool profiles", lines);
            return;
          }
          applyNamedProfile(ctx, command.name);
          return;
        }
        case "toggle": {
          const targets = knownToggleTargets(ctx);
          const resolved = resolveToggleTarget(command.name, targets);
          if ("error" in resolved) {
            ctx.ui.notify(resolved.error, "error");
            return;
          }
          if (!resolved.toggleable) {
            ctx.ui.notify(
              `"${resolved.name}" is not toggleable (Pi provides no honest way to exclude it).`,
              "warning",
            );
            return;
          }
          const nowEnabled = !(state.sourceToggles[resolved.name] !== false);
          if (nowEnabled) {
            delete state.sourceToggles[resolved.name];
          } else {
            state.sourceToggles[resolved.name] = false;
          }
          if (resolved.kind === "tool") {
            const bare = resolved.name.slice("tool:".length);
            if (nowEnabled) {
              const all = pi.getAllTools().map((t) => t.name);
              const active = pi.getActiveTools();
              if (all.includes(bare) && !active.includes(bare)) {
                pi.setActiveTools([...active, bare]);
              }
            } else {
              pi.setActiveTools(pi.getActiveTools().filter((t) => t !== bare));
            }
          }
          persist();
          updateStatus(ctx);
          const effect =
            resolved.kind === "tool"
              ? nowEnabled
                ? "restored to the model's tool list"
                : "removed from the model's tool list"
              : nowEnabled
                ? "will be included in the system prompt"
                : "will be excised from the system prompt (verified each turn; you'll be warned if excision fails)";
          ctx.ui.notify(`${resolved.name}: ${nowEnabled ? "enabled" : "disabled"} — ${effect}.`, "info");
          return;
        }
      }
    },
  });

  const EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
  type EffortLevel = Parameters<typeof pi.setThinkingLevel>[0];
  pi.registerCommand("effort", {
    description: "Show or set the thinking level (off/minimal/low/medium/high/xhigh/max)",
    getArgumentCompletions: (prefix) => {
      const matches = EFFORT_LEVELS.filter((s) => s.startsWith(prefix.toLowerCase()));
      return matches.length > 0 ? matches.map((s) => ({ value: s, label: s })) : null;
    },
    handler: async (args, ctx) => {
      const requested = (args ?? "").trim().toLowerCase();
      if (requested === "") {
        emit("effort", [
          `Thinking level: ${pi.getThinkingLevel()}`,
          `Usage: /effort ${EFFORT_LEVELS.join("|")}`,
        ]);
        return;
      }
      if (!(EFFORT_LEVELS as readonly string[]).includes(requested)) {
        emit("effort", [
          `Unknown thinking level "${requested}".`,
          `Usage: /effort ${EFFORT_LEVELS.join("|")}`,
        ]);
        return;
      }
      pi.setThinkingLevel(requested as EffortLevel);
      emit("effort", [
        `Thinking level set to ${pi.getThinkingLevel()} (requested ${requested}; clamped to model capabilities).`,
      ]);
    },
  });

  pi.registerCommand("scratchpad", {
    description: "Structured working notes that survive /compact (show, add, remove, clear)",
    getArgumentCompletions: (prefix) => {
      const subs = ["add ", "remove ", "clear"];
      const matches = subs.filter((s) => s.startsWith(prefix.toLowerCase()));
      return matches.length > 0 ? matches.map((s) => ({ value: s, label: s.trim() })) : null;
    },
    handler: async (args, ctx) => {
      const command = parseScratchpadArgs(args);
      switch (command.kind) {
        case "usage":
          emit("usage", [
            "Usage: /scratchpad [add <text>|remove <id>|clear]",
            "  /scratchpad          — list current notes",
            "  /scratchpad add <text>  — add a note (survives /compact)",
            "  /scratchpad remove <id> — remove one note by id",
            "  /scratchpad clear       — remove all notes (asks to confirm)",
          ]);
          return;
        case "show":
          emit("scratchpad", renderScratchpadList(scratchpad));
          return;
        case "add": {
          const id = generateNoteId(new Set(scratchpad.notes.map((n) => n.id)));
          const result = addNote(scratchpad, command.text, id);
          if (!result.ok) {
            ctx.ui.notify(result.error, "error");
            return;
          }
          scratchpad = result.scratchpad;
          persistScratchpad();
          ctx.ui.notify(`Note (${result.note.id}) added.`, "info");
          return;
        }
        case "remove": {
          const result = removeNote(scratchpad, command.id);
          if (!result.ok) {
            ctx.ui.notify(result.error, "error");
            return;
          }
          scratchpad = result.scratchpad;
          persistScratchpad();
          ctx.ui.notify(`Note (${command.id}) removed.`, "info");
          return;
        }
        case "clear": {
          if (scratchpad.notes.length === 0) {
            ctx.ui.notify("Scratchpad is already empty.", "info");
            return;
          }
          let confirmed = command.force;
          if (!confirmed && ctx.hasUI) {
            confirmed = await ctx.ui.confirm(
              "Clear the scratchpad?",
              `This removes all ${scratchpad.notes.length} note(s). This cannot be undone.`,
            );
          } else if (!confirmed) {
            ctx.ui.notify('No confirmation UI available. Use "/scratchpad clear force" to clear without a dialog.', "warning");
            return;
          }
          if (!confirmed) {
            ctx.ui.notify("Clear cancelled.", "info");
            return;
          }
          scratchpad = clearScratchpad();
          persistScratchpad();
          ctx.ui.notify("Scratchpad cleared.", "info");
          return;
        }
      }
    },
  });

  // ---- web search tool (searxng-backed, see websearch.ts) ----
  // Named "local_web_search", not the more obvious "web_search": pi-web-access
  // (if installed) already registers a tool literally named "web_search", and
  // Pi's tool registry is last-registered-wins with no collision detection or
  // picker - reusing that name would silently shadow whichever one loads
  // second, not error or merge.

  if (TypeBoxType !== null) {
    const T = TypeBoxType;
    pi.registerTool({
      name: "local_web_search",
      label: "Local Web Search",
      description:
        "Search the web via the user's local searxng instance (free, no API key). Read-only: never mutates anything.",
      promptSnippet: "local_web_search(query) — search the web via local searxng",
      parameters: T.Object({
        query: T.String({ description: "The search query." }),
      }) as never,
      execute: async (_toolCallId, params) => {
        const query = (params as { query: string }).query;
        const fetchGet: GetFetch = async (url) => {
          const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
          return { ok: res.ok, status: res.status, json: () => res.json() as Promise<unknown> };
        };
        const baseUrl = process.env.PI_CONTROL_PLANE_SEARXNG_URL ?? DEFAULT_SEARXNG_BASE_URL;
        const outcome = await searchSearxng(baseUrl, query, fetchGet, MAX_SEARCH_RESULTS);
        // AgentToolResult contract: `content` is REQUIRED. Returning the
        // legacy `{ output }` shape here crashed Pi's interactive renderer
        // (getTextOutput reads result.content.filter) and killed the whole
        // session with uncaughtException the moment the result rendered.
        return {
          content: [{ type: "text", text: formatSearchResults(outcome) }],
        } as never;
      },
    });

    // ---- audio transcription tool (whisper-voicemail, see transcription.ts) ----
    // Backed by the `whisper-voicemail` llama-swap model. Read-only in the
    // same sense as local_web_search: it uploads a file the user pointed at
    // and returns text, mutating nothing.
    pi.registerTool({
      name: "transcribe_audio",
      label: "Transcribe Audio",
      // Pi executes sibling tool calls in parallel unless any tool in the
      // batch opts into sequential execution. whisper-server owns one mutable
      // model context: two simultaneous uploads both returned HTTP 200 in a
      // live directory test, but their text drifted from the deterministic
      // single-file baselines. Serialize the whole sibling batch whenever it
      // contains transcription so each result has an isolated inference.
      executionMode: "sequential",
      description:
        "Transcribe a voicemail, call recording or other audio/video file to plain text using the local whisper large-v3-turbo model. Accepts any ffmpeg-readable container (wav, mp3, mp4, m4a, ogg, opus, ...). Phone numbers come back as digits (555-1234), never spelled out as words. Read-only: uploads the file to a loopback service and returns text.",
      promptSnippet:
        "transcribe_audio(path) — transcribe a local audio/video file to text via the local whisper model",
      parameters: T.Object({
        path: T.String({
          description: "Path to the audio or video file to transcribe.",
        }),
        language: T.Optional(
          T.String({
            description:
              'Spoken-language hint such as "en", or "auto" to let the model detect it. Defaults to "en".',
          }),
        ),
      }) as never,
      execute: async (_toolCallId, params) => {
        const { path: audioPath, language } = params as { path: string; language?: string };
        const resolved = path.resolve(audioPath.replace(/^~(?=$|\/)/, os.homedir()));

        let bytes: Buffer;
        try {
          const stat = fs.statSync(resolved);
          if (!stat.isFile()) {
            return {
              content: [{ type: "text", text: `Transcription failed: not a file: ${resolved}` }],
            } as never;
          }
          bytes = fs.readFileSync(resolved);
        } catch {
          return {
            content: [
              { type: "text", text: `Transcription failed: audio file not found: ${resolved}` },
            ],
          } as never;
        }

        // See TRANSCRIPTION_TIMEOUT_MS: a generous ceiling covering a
        // llama-swap cold start, not a typical HTTP call.
        const postAudio: PostAudio = async (url, request) => {
          const form = new FormData();
          form.append("file", new Blob([request.bytes]), request.filename);
          form.append("model", request.model);
          form.append("response_format", "json");
          form.append("temperature", "0");
          // Always sent, including the literal "auto": whisper-server runs
          // with `-l en`, so omitting it would mean English, not detection.
          form.append("language", request.language);
          const res = await fetch(url, {
            method: "POST",
            body: form,
            signal: AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS),
          });
          return { ok: res.ok, status: res.status, json: () => res.json() as Promise<unknown> };
        };

        const baseUrl =
          process.env.PI_CONTROL_PLANE_TRANSCRIBE_URL ?? DEFAULT_TRANSCRIPTION_BASE_URL;
        const outcome = await transcribeAudio(
          baseUrl,
          {
            filename: path.basename(resolved),
            bytes,
            language: language ?? DEFAULT_TRANSCRIPTION_LANGUAGE,
            model: process.env.PI_CONTROL_PLANE_TRANSCRIBE_MODEL ?? DEFAULT_TRANSCRIPTION_MODEL,
          },
          postAudio,
        );
        return {
          content: [{ type: "text", text: formatTranscript(outcome) }],
        } as never;
      },
    });

    // ---- image generation tool (qwen-image via sd-server, see imagegen.ts) ----
    // Writes a PNG at `path` (creates or overwrites it).
    pi.registerTool({
      name: "generate_image",
      label: "Generate Image",
      // sd-server owns one model context, and llama-swap serialises loads;
      // parallel sibling calls would only queue behind each other while
      // holding the batch open. Same stance as transcribe_audio.
      executionMode: "sequential",
      description:
        `Generate an image from a text prompt, or edit reference images according to the prompt, using the local Qwen-Image-2.1 model (llama-swap "${DEFAULT_IMAGEGEN_MODEL}", runs on the GPU, about 70 s per 1024x1024 image). Renders text in images accurately. Writes a PNG to \`path\`; pass \`reference_paths\` (up to ${MAX_REFERENCE_IMAGES} local images) to edit instead of generate. Mutating: creates or overwrites the output file.`,
      promptSnippet:
        "generate_image(prompt, path, size?, seed?, reference_paths?) — render a PNG with the local Qwen-Image-2.1 model; reference_paths switches to editing",
      parameters: T.Object({
        prompt: T.String({ description: "What to draw, or how to edit the reference images." }),
        path: T.String({ description: "Output PNG path (created or overwritten)." }),
        size: T.Optional(
          T.String({
            description: `"WIDTHxHEIGHT", each a multiple of 32 between 256 and 2048. Defaults to ${DEFAULT_IMAGE_SIZE}.`,
          }),
        ),
        seed: T.Optional(T.Number({ description: "Sampler seed for reproducible output." })),
        reference_paths: T.Optional(
          T.Array(T.String(), { description: "Local image files to edit (PNG/JPEG); omit for text-to-image." }),
        ),
      }) as never,
      execute: async (_toolCallId, params) => {
        const { prompt, path: outPath, size, seed, reference_paths } = params as {
          prompt: string;
          path: string;
          size?: string;
          seed?: number;
          reference_paths?: string[];
        };
        const expand = (p: string) => path.resolve(p.replace(/^~(?=$|\/)/, os.homedir()));
        const dims = parseImageSize(size ?? DEFAULT_IMAGE_SIZE);
        if (dims === null) {
          return {
            content: [
              {
                type: "text",
                text: `Image generation failed: size must be WIDTHxHEIGHT with multiples of 32 between 256 and 2048, got "${size}".`,
              },
            ],
          } as never;
        }
        const references: { filename: string; bytes: Uint8Array }[] = [];
        for (const ref of reference_paths ?? []) {
          const resolved = expand(ref);
          try {
            references.push({ filename: path.basename(resolved), bytes: fs.readFileSync(resolved) });
          } catch {
            return {
              content: [{ type: "text", text: `Image generation failed: reference image not found: ${resolved}` }],
            } as never;
          }
        }
        const post: PostImageGen = async (url, payload) => {
          let res: Response;
          if (payload.kind === "json") {
            res = await fetch(url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload.body),
              signal: AbortSignal.timeout(IMAGEGEN_TIMEOUT_MS),
            });
          } else {
            const form = new FormData();
            for (const [k, v] of Object.entries(payload.fields)) form.append(k, v);
            for (const f of payload.files) form.append(f.field, new Blob([f.bytes]), f.filename);
            res = await fetch(url, { method: "POST", body: form, signal: AbortSignal.timeout(IMAGEGEN_TIMEOUT_MS) });
          }
          return { ok: res.ok, status: res.status, json: () => res.json() as Promise<unknown> };
        };
        const started = Date.now();
        const outcome = await generateImage(
          process.env.PI_CONTROL_PLANE_IMAGEGEN_URL ?? DEFAULT_IMAGEGEN_BASE_URL,
          {
            prompt,
            width: dims.width,
            height: dims.height,
            seed,
            model: process.env.PI_CONTROL_PLANE_IMAGEGEN_MODEL ?? DEFAULT_IMAGEGEN_MODEL,
            references,
          },
          post,
        );
        let saved: string | null = null;
        if (outcome.ok) {
          const resolvedOut = expand(outPath);
          try {
            fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
            fs.writeFileSync(resolvedOut, Buffer.from(outcome.pngBase64, "base64"));
            saved = resolvedOut;
          } catch (error) {
            return {
              content: [{ type: "text", text: `Image generation failed: could not write ${resolvedOut}: ${String(error)}` }],
            } as never;
          }
        }
        return {
          content: [{ type: "text", text: formatImageResult(outcome, saved, Date.now() - started) }],
        } as never;
      },
    });

    // ---- task tracking tool (see todo.ts) ----
    // Replaces rpiv-todo's same-named tool (that package was removed: it
    // could not be restyled or repositioned, and two tools named "todo" would
    // collide silently in Pi's flat last-registered-wins registry). One task
    // list, owned by this package: the model calls this tool, the user sees
    // the top-right widget, and the list is re-injected into the system prompt
    // every turn so open tasks survive compaction. Read-classified: it mutates
    // only its own state store and session entry.
    pi.registerTool({
      name: "todo",
      label: "Task List",
      description:
        "Track the tasks in the current workload. Ops: 'list' (show open tasks), 'add' (text: new task), 'done' (id: complete and remove), 'undo' (id: reopen a legacy completed task), 'remove' (id: delete), 'clear' (remove legacy completed tasks). Completing a task writes its completion to the conversation and removes it from the live widget and system prompt. Open tasks survive compaction. Structuring work with this tool is expected for multi-step tasks.",
      promptSnippet: "todo(op, id?, text?) — track tasks: list|add|done|undo|remove|clear",
      promptGuidelines: [
        "For multi-step work, use todo to add concrete tasks before execution, mark each task done immediately after completion, and keep unfinished tasks open.",
      ],
      parameters: T.Object({
        op: T.String({
          description: "One of: list, add, done, undo, remove, clear.",
        }),
        id: T.Optional(
          T.Number({ description: "Task id (for done, undo, remove)." }),
        ),
        text: T.Optional(
          T.String({ description: "Task text (for add)." }),
        ),
      }) as never,
      execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
        const { op, id, text } = params as { op?: string; id?: number; text?: string };
        const now = new Date().toISOString();
        if (op === "list") {
          return { content: [{ type: "text", text: renderTodoList(todo).join("\n") }] } as never;
        }
        let result: TodoOpResult;
        switch (op) {
          case "add":
            result = addTodo(todo, text ?? "", now);
            break;
          case "done":
            result = completeTodo(todo, typeof id === "number" ? id : 0, now);
            break;
          case "undo":
            result = reopenTodo(todo, typeof id === "number" ? id : 0, now);
            break;
          case "remove":
            result = removeTodo(todo, typeof id === "number" ? id : 0, now);
            break;
          case "clear":
            result = clearCompleted(todo, now);
            break;
          default:
            result = { ok: false, error: `Unknown op "${op}". Use list, add, done, undo, remove or clear.` };
        }
        if (result.ok && result.state !== todo) {
          todo = result.state as TodoState;
          persistTodo(ctx);
          if (op === "done") {
            pi.appendEntry<TodoCompletionEntryData>(TODO_COMPLETION_ENTRY_TYPE, { message: result.message });
          }
          refreshTodoWidget();
        }
        const body = result.ok
          ? `${result.message}\n\n${renderTodoList(result.state).join("\n")}`
          : result.error;
        return { content: [{ type: "text", text: body }] } as never;
      },
    });
  }

  // ---- context editor (ctrl+alt+e) ----

  const pickEditor = (): string | null => {
    for (const candidate of ["nvim", "vim"]) {
      try {
        const found = process.env.PATH?.split(path.delimiter).some((dir) =>
          fs.existsSync(path.join(dir, candidate)),
        );
        if (found) return candidate;
      } catch {
        // keep looking
      }
    }
    return null;
  };

  /**
   * Suspend the TUI, open the content in nvim/vim, resume, and return the
   * edited text (null on cancel/error). Uses the same stop/spawn/start
   * pattern as Pi's own external-editor support. The temp file holds raw
   * context (user-initiated), is chmod 600, and is always deleted.
   */
  const editInEditor = (ctx: ExtensionContext, initial: string): Promise<string | null> => {
    const uiAny = ctx.ui as { custom?: <T>(factory: unknown, options?: unknown) => Promise<T> };
    if (ctx.mode !== "tui" || typeof uiAny.custom !== "function") {
      ctx.ui.notify("The context editor needs the interactive TUI.", "error");
      return Promise.resolve(null);
    }
    const editor = pickEditor();
    if (editor === null) {
      ctx.ui.notify("Neither nvim nor vim was found on PATH.", "error");
      return Promise.resolve(null);
    }
    return uiAny.custom<string | null>((tui: { stop(): void; start(): void; requestRender(force?: boolean): void }, _theme: unknown, _kb: unknown, done: (r: string | null) => void) => {
      setTimeout(async () => {
        const tmpFile = path.join(os.tmpdir(), `pi-control-plane-ctx-${process.pid}-${Date.now()}.md`);
        let result: string | null = null;
        try {
          fs.writeFileSync(tmpFile, initial, { encoding: "utf8", mode: 0o600 });
          tui.stop();
          const code = await new Promise<number | null>((resolve) => {
            const child = spawn(editor, [tmpFile], { stdio: "inherit" });
            child.on("error", () => resolve(null));
            child.on("close", (c) => resolve(c));
          });
          if (code === 0) result = fs.readFileSync(tmpFile, "utf8");
        } catch {
          result = null;
        } finally {
          try {
            fs.unlinkSync(tmpFile);
          } catch {
            // ignore cleanup failure
          }
          tui.start();
          tui.requestRender(true);
          done(result);
        }
      }, 10);
      return { render: () => [] };
    });
  };

  const runContextEditor = async (ctx: ExtensionContext, opts: { includeDraft: boolean }) => {
    // lastContextMessages is the merged view when an overlay is active, so
    // re-edits see previous edits plus any newer live messages.
    const baseMessages = lastContextMessages;
    let systemPrompt = contextOverlay?.systemPrompt ?? lastBaseSystemPrompt;
    if (systemPrompt === null) {
      try {
        systemPrompt = ctx.getSystemPrompt();
      } catch {
        systemPrompt = "";
      }
    }
    const messages = baseMessages ?? [];
    let draft: string | undefined;
    if (opts.includeDraft) {
      try {
        draft = ctx.ui.getEditorText();
      } catch {
        draft = "";
      }
    }
    const appendedPreview: string[] = [];
    const scratchPreview = renderScratchpadBlock(scratchpad, LIMITS.injectionTotal);
    const todoPreview = renderTodoBlock(todo, LIMITS.injectionTotal);
    if (scratchPreview !== null) appendedPreview.push(scratchPreview);
    if (todoPreview !== null) appendedPreview.push(todoPreview);
    const serialized =
      serializeContext(systemPrompt, messages, {
        draft,
        previewLines: opts.includeDraft && appendedPreview.length > 0
          ? [
              "──── appended automatically to the system prompt each turn (read-only preview): ────",
              ...appendedPreview.join("\n\n").split("\n"),
            ]
          : undefined,
      }) +
      (baseMessages === null
        ? "\n## Note: no LLM call has happened yet this session, so there are no messages to edit.\n"
        : "");
    const edited = await editInEditor(ctx, serialized);
    if (edited === null) {
      ctx.ui.notify("Context edit cancelled.", "info");
      return;
    }
    if (edited === serialized) {
      ctx.ui.notify("No changes made.", "info");
      return;
    }
    const parsed = parseEditedContext(edited, messages.length);
    if (!parsed.ok) {
      ctx.ui.notify(`Context edit rejected: ${parsed.error}`, "error");
      return;
    }
    const applied = applyEdits(messages, parsed.edit);
    const systemPromptChanged = parsed.edit.systemPrompt !== systemPrompt;
    const draftChanged =
      opts.includeDraft && parsed.edit.draft !== null && parsed.edit.draft !== (draft ?? "");
    if (draftChanged) {
      try {
        ctx.ui.setEditorText(parsed.edit.draft!);
      } catch {
        ctx.ui.notify("Could not update the draft in the input editor.", "warning");
      }
    }
    if (applied.editedCount === 0 && applied.droppedCount === 0 && !systemPromptChanged) {
      ctx.ui.notify(draftChanged ? "Draft updated; context unchanged." : "No effective changes.", "info");
      return;
    }
    contextOverlay = {
      messages: applied.messages,
      // Anchor to the live conversation length so future messages append cleanly.
      baseCount: lastIncomingCount,
      systemPrompt: systemPromptChanged ? parsed.edit.systemPrompt : (contextOverlay?.systemPrompt ?? null),
      createdAt: new Date().toISOString(),
    };
    lastContextMessages = applied.messages;
    updateStatus(ctx);
    const summary = [
      systemPromptChanged ? "system prompt edited" : null,
      applied.editedCount > 0 ? `${applied.editedCount} message(s) edited` : null,
      applied.droppedCount > 0 ? `${applied.droppedCount} message(s) removed` : null,
      draftChanged ? "draft updated" : null,
    ]
      .filter(Boolean)
      .join(", ");
    ctx.ui.notify(
      `Context override active (${summary}). Applies to future turns this session; "/context restore" undoes it.`,
      "info",
    );
  };

  // ---- hotkeys ----

  pi.registerShortcut("ctrl+alt+e", {
    description: "Control plane: view/edit session context in nvim",
    handler: async (ctx) => {
      await runContextEditor(ctx, { includeDraft: false });
    },
  });

  pi.registerShortcut("alt+s", {
    description: "Control plane: send preview — everything the next message sends, editable",
    handler: async (ctx) => {
      await runContextEditor(ctx, { includeDraft: true });
    },
  });

  pi.registerShortcut("alt+c", {
    description: "Control plane: toggle context preview widget",
    handler: (ctx) => {
      if (widgetVisible) {
        ctx.ui.setWidget(WIDGET_KEY, undefined);
        widgetVisible = false;
        return;
      }
      const snapshot = buildCurrentSnapshot(ctx);
      const lines = renderContextSummary(snapshot, { compactHint: false }).map((line) =>
        line.length > 0 ? line : " ",
      );
      (ctx.ui.setWidget as (key: string, factory: unknown, options?: unknown) => void)(
        WIDGET_KEY,
        (_tui: unknown) => ({ render: (w: number) => clipLines(lines, w), invalidate() {} }),
        { placement: "aboveEditor" },
      );
      widgetVisible = true;
    },
  });

  pi.registerShortcut("alt+o", {
    description: "Control plane: toggle live bash output widget",
    handler: (ctx) => {
      if (bashStreamVisible) {
        hideBashStreamWidget(ctx);
        bashStreamVisible = false;
        return;
      }
      if (showBashStreamWidget(ctx)) bashStreamVisible = true;
    },
  });

  // (ctrl+alt+b)x2 moves the running bash command to a background task. Pi has no
  // per-tool-call detach, so this aborts the foreground call (and with it the
  // agent turn) and RE-RUNS the command from the start under
  // pi-background-tasks. The command therefore restarts: anything it already
  // did happens again. The double press is the deliberate-action gate; a
  // single press only explains the gesture.
  // ctrl+b alone is unusable under tmux: it is the default prefix, so the
  // terminal multiplexer swallows it and pi never sees the key.
  pi.registerShortcut("ctrl+alt+b", {
    description: "Control plane: press twice to re-run the running bash command as a background task",
    handler: async (ctx) => {
      const now = Date.now();
      const running = bashStream !== null && bashStream.endedAt === null &&
        bashStream.backgroundTaskId === null;
      if (!running) {
        lastBackgroundPress = null;
        ctx.ui.notify("No bash command is running to background.", "info");
        return;
      }
      if (!isDoublePress(lastBackgroundPress, now)) {
        lastBackgroundPress = now;
        ctx.ui.notify(
          "Press ctrl+alt+b again to background this bash command — it restarts from the beginning as a task.",
          "info",
        );
        return;
      }
      lastBackgroundPress = null;
      const command = bashStream!.command;
      // The abort below makes pi deliver tool_execution_end, which replaces
      // the state object — correlate by call id, not object identity.
      const pendingCallId = bashStream!.toolCallId;
      // Stop the foreground copy first, so the command never runs twice at once.
      ctx.abort();
      const taskId = await requestBackgroundRun(command);
      if (taskId === null) {
        ctx.ui.notify(
          "Backgrounding failed: pi-background-tasks did not accept the run. The foreground command was already stopped.",
          "error",
        );
        return;
      }
      if (bashStream !== null && bashStream.toolCallId === pendingCallId) {
        bashStream = markBackgrounded(bashStream, taskId);
        refreshBashStreamWidget();
      }
      logBackgroundDiagnostic("bash-backgrounded", taskId);
      ctx.ui.notify(`Restarted as background task ${taskId} — /logs ${taskId}`, "info");
    },
  });

  pi.registerShortcut("alt+h", {
    description: "Control plane: hotkey cheat sheet (modal)",
    handler: async (ctx) => {
      const uiAny = ctx.ui as {
        custom?: <T>(factory: unknown, options?: unknown) => Promise<T>;
      };
      if (ctx.mode !== "tui" || typeof uiAny.custom !== "function") {
        emit("hotkeys", renderHotkeyCheatsheet());
        return;
      }
      if (hotkeysModalOpen) return;
      hotkeysModalOpen = true;
      try {
        await uiAny.custom<void>(
          (_tui: unknown, theme: { fg(color: string, text: string): string }, _kb: unknown, done: (r: void) => void) => ({
            render: (width: number) => {
              const lines = renderHotkeyCheatsheet();
              const inner = Math.max(20, Math.min(width - 6, Math.max(...lines.map((l) => l.length)) + 2));
              const top = "╭" + "─".repeat(inner + 2) + "╮";
              const bottom = "╰" + "─".repeat(inner + 2) + "╯";
              const body = lines.map((line, i) => {
                const clipped = line.length > inner ? line.slice(0, inner - 1) + "…" : line;
                const padded = clipped.padEnd(inner);
                return "│ " + (i === 0 ? theme.fg("accent", padded) : padded) + " │";
              });
              return clipLines([top, ...body, bottom], width);
            },
            handleInput: () => done(undefined),
          }),
          { overlay: true, overlayOptions: { width: "85%", maxHeight: "90%" } },
        );
      } finally {
        hotkeysModalOpen = false;
      }
    },
  });

  // Diagnostics panel. Workspace dimming is NOT available in pi-tui (no
  // scrim/backdrop primitive; overlays composite over content), so the
  // terminal-native equivalent is an opaque panel: every line is painted with
  // customMessageBg after padding to the panel width, so nothing beneath shows
  // through its region. Hover is not implemented either: pi-tui routes mouse
  // events only in fullscreen mode, which this extension does not enable;
  // focus is conveyed by the selected row alone (selectedBg + accent glyph).
  let diagnosticsModalOpen = false;
  pi.registerShortcut("alt+i", {
    description: "Control plane: diagnostics panel (modal)",
    handler: async (ctx) => {
      const uiAny = ctx.ui as { custom?: <T>(factory: unknown, options?: unknown) => Promise<T> };
      const rows = (ctx.sessionManager.getBranch() as unknown as CustomEntryLike[])
        .filter((e) => e.customType === DIAGNOSTIC_ENTRY_TYPE)
        .map((e) => describeDiagnostic(e.data as Record<string, unknown> | undefined));
      if (ctx.mode !== "tui" || typeof uiAny.custom !== "function") {
        emit(
          "diagnostics",
          rows.length
            ? rows.map((r) => `${r.glyph} ${r.label}${r.subject ? ` ${r.subject}` : ""}${r.at ? `  ${r.at}` : ""}`)
            : ["(no diagnostics this session)"],
        );
        return;
      }
      if (diagnosticsModalOpen) return;
      diagnosticsModalOpen = true;
      try {
        await uiAny.custom<void>(
          (
            tui: { requestRender(force?: boolean): void },
            theme: { fg(color: string, text: string): string; bg?(color: string, text: string): string },
            _kb: unknown,
            done: (r: void) => void,
          ) => {
            let selectedIndex = Math.max(0, rows.length - 1);
            const bg = (color: string, s: string) => (typeof theme.bg === "function" ? theme.bg(color, s) : s);
            const paint = {
              bg: (s: string) => bg("customMessageBg", s),
              selectedBg: (s: string) => bg("selectedBg", s),
              fg: (color: string, s: string) => theme.fg(color, s),
            };
            return {
              render: (width: number) => {
                // Overlay maxHeight is 60% of the terminal; 7 chrome rows.
                const maxRows = Math.max(1, Math.floor((process.stdout.rows ?? 24) * 0.6) - 7);
                return clipLines(
                  renderDiagnosticsPanel(rows, selectedIndex, width, paint, maxRows, measureWidth, clipLine),
                  width,
                );
              },
              handleInput: (data: string) => {
                if (keyIs(data, "up", ["\x1b[A", "k"])) {
                  selectedIndex = Math.max(0, selectedIndex - 1);
                  tui.requestRender();
                } else if (keyIs(data, "down", ["\x1b[B", "j"])) {
                  selectedIndex = Math.min(Math.max(0, rows.length - 1), selectedIndex + 1);
                  tui.requestRender();
                } else if (
                  keyIs(data, "enter", ["\r", "\n"]) ||
                  keyIs(data, "escape", ["\x1b"]) ||
                  keyIs(data, "ctrl+c", ["\x03"]) ||
                  data === "q"
                ) {
                  done(undefined);
                }
              },
            };
          },
          { overlay: true, overlayOptions: { anchor: "center", width: "70%", minWidth: 40, maxHeight: "60%" } },
        );
      } finally {
        diagnosticsModalOpen = false;
      }
    },
  });

  let profileModalOpen = false;
  pi.registerShortcut("ctrl+alt+t", {
    description: "Control plane: tool-profile picker (modal)",
    handler: async (ctx) => {
      const uiAny = ctx.ui as { custom?: <T>(factory: unknown, options?: unknown) => Promise<T> };
      if (ctx.mode !== "tui" || typeof uiAny.custom !== "function") {
        ctx.ui.notify("The profile picker needs the interactive TUI. Use /context profile instead.", "warning");
        return;
      }
      if (profileModalOpen) return;
      const allTools = pi.getAllTools().map((t) => t.name);
      const active = currentProfileName(profilesConfig, allTools, state.sourceToggles);
      const defaultName = profilesConfig?.defaultProfile ?? null;
      const items: ProfilePickerItem[] = [
        {
          name: ALL_PROFILE,
          description: "Every tool enabled (built-in).",
          tools: [...allTools].sort(),
          active: active === ALL_PROFILE,
          isDefault: defaultName === ALL_PROFILE,
        },
        ...Object.entries(profilesConfig?.profiles ?? {}).map(([name, profile]) => ({
          name,
          description: profile.description,
          tools: [...profile.tools].sort(),
          active: active === name,
          isDefault: defaultName === name,
        })),
      ];
      profileModalOpen = true;
      try {
        type PickerChoice = { kind: "session" | "default"; name: string } | null;
        const chosen = await uiAny.custom<PickerChoice>(
          (
            tui: { requestRender(force?: boolean): void },
            _theme: unknown,
            _kb: unknown,
            done: (r: PickerChoice) => void,
          ) => {
            let selectedIndex = Math.max(0, items.findIndex((item) => item.active));
            return {
              render: (width: number) =>
                clipLines(renderProfilePicker(items, selectedIndex, Math.min(width, 100)), width),
              handleInput: (data: string) => {
                if (keyIs(data, "up", ["\x1b[A", "k"])) {
                  selectedIndex = (selectedIndex + items.length - 1) % items.length;
                  tui.requestRender();
                } else if (keyIs(data, "down", ["\x1b[B", "j", "\t"])) {
                  selectedIndex = (selectedIndex + 1) % items.length;
                  tui.requestRender();
                } else if (keyIs(data, "enter", ["\r", "\n"])) {
                  done({ kind: "session", name: items[selectedIndex].name });
                } else if (keyIs(data, "space", [" "])) {
                  done({ kind: "default", name: items[selectedIndex].name });
                } else if (
                  keyIs(data, "escape", ["\x1b"]) ||
                  keyIs(data, "ctrl+c", ["\x03"]) ||
                  data === "q"
                ) {
                  done(null);
                }
              },
            };
          },
          { overlay: true, overlayOptions: { width: "80%", maxHeight: "80%" } },
        );
        if (chosen !== null) {
          if (chosen.kind === "default") {
            // Space = make it the default for new sessions AND switch to it now.
            if (setDefaultProfile(ctx, chosen.name)) applyNamedProfile(ctx, chosen.name);
          } else {
            applyNamedProfile(ctx, chosen.name);
          }
        }
      } finally {
        profileModalOpen = false;
      }
    },
  });

}
