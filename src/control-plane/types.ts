/**
 * Shared types and constants for the Pi Control Plane.
 *
 * This module is pure: no Pi imports, no I/O. Everything here can be used
 * from unit tests without launching Pi.
 *
 * The control plane is an overlay: it renders status, usage, context
 * inspection, and task state on top of Pi. It does not intercept, gate, or
 * authorize tool calls — there is no mode, phase, autonomy, or policy
 * machinery here anymore.
 */

export const STATE_SCHEMA_VERSION = 2;
export const SNAPSHOT_SCHEMA_VERSION = 1;
export const SCRATCHPAD_SCHEMA_VERSION = 1;

/** Session entry customType used to persist control-plane state. */
export const STATE_ENTRY_TYPE = "pi-control-plane-state";
/** Session entry customType used for chat-visible command output. */
export const OUTPUT_ENTRY_TYPE = "pi-control-plane-output";
/** Session entry customType used for diagnostic events (e.g. a bash command
 * re-run as a background task). */
export const DIAGNOSTIC_ENTRY_TYPE = "pi-control-plane-diagnostic";
/** Session entry customType used to persist the scratchpad. Survives /compact
 * the same way state does: entries are excluded from LLM context and are
 * untouched by compaction, which only summarizes messages. */
export const SCRATCHPAD_ENTRY_TYPE = "pi-control-plane-scratchpad";

export type SourceKind = "context-file" | "skill" | "tool" | "prompt-template";

export interface SnapshotItem {
  /** Stable toggle name, e.g. "file:/path/AGENTS.md", "skill:foo", "tool:bash". */
  name: string;
  kind: SourceKind;
  /** Short human-readable detail (description or path). Never raw content. */
  detail?: string;
  enabled: boolean;
  toggleable: boolean;
}

export interface ContextSnapshot {
  schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
  timestamp: string;
  provider: string | null;
  model: string | null;
  contextWindow: number | null;
  tokens: number | null;
  percent: number | null;
  messageCount: number | null;
  messagesByRole: Record<string, number>;
  /** Context files, skills, and prompt templates. Sorted by name. */
  sources: SnapshotItem[];
  /** Active tool names. Sorted. */
  tools: string[];
  systemPromptLength: number | null;
  /** sha256 of the redacted system prompt. */
  systemPromptHash: string | null;
  providerPayloadLength: number | null;
  /** sha256 of the redacted provider payload JSON. */
  providerPayloadHash: string | null;
}

export interface ControlPlaneState {
  schemaVersion: typeof STATE_SCHEMA_VERSION;
  previousContextSnapshot: ContextSnapshot | null;
  /** Source toggle map: toggle name -> enabled. Missing key means enabled. */
  sourceToggles: Record<string, boolean>;
  updatedAt: string;
}

export interface SnapshotDiff {
  previousAt: string;
  currentAt: string;
  providerChange: { from: string | null; to: string | null } | null;
  modelChange: { from: string | null; to: string | null } | null;
  addedSources: string[];
  removedSources: string[];
  /** Sources present in both but with changed enabled state or detail. */
  changedSources: string[];
  addedTools: string[];
  removedTools: string[];
  addedSkills: string[];
  removedSkills: string[];
  messageCountDelta: number | null;
  tokenDelta: number | null;
  systemPromptHashChanged: boolean;
  providerPayloadHashChanged: boolean;
}

/** One structured working note. Text only - the model decides what to write;
 * the control plane never fabricates or summarizes content into a note. */
export interface ScratchpadNote {
  id: string;
  text: string;
  createdAt: string;
}

export interface ScratchpadState {
  schemaVersion: typeof SCRATCHPAD_SCHEMA_VERSION;
  notes: ScratchpadNote[];
  updatedAt: string;
}

/**
 * Temporary model swap (`/swap`): the session switches to `swapModel` now and
 * reverts to `originalModel` when `condition` is met. Deterministic conditions
 * (prompts, minutes) are evaluated locally; free-text conditions are evaluated
 * by a trusted evaluator model (the saved global default) that receives the
 * condition plus ground-truth facts and answers MET / NOT MET. State
 * persistence mirrors scratchpad.ts exactly. See model-swap.ts.
 */
export const SWAP_SCHEMA_VERSION = 1;
export const SWAP_ENTRY_TYPE = "pi-control-plane-model-swap";

export interface SwapConditionBase {
  kind: "free-text" | "prompts" | "minutes";
}
export interface SwapFreeTextCondition extends SwapConditionBase {
  kind: "free-text";
  /** The user's condition, verbatim. Judged by the trusted evaluator model. */
  text: string;
}
export interface SwapPromptsCondition extends SwapConditionBase {
  kind: "prompts";
  /** How many user prompts remain before reverting. */
  remaining: number;
}
export interface SwapMinutesCondition extends SwapConditionBase {
  kind: "minutes";
  /** Total swap duration in minutes (>= 1). Deadline = startedAt + duration. */
  minutes: number;
}
export type SwapCondition = SwapFreeTextCondition | SwapPromptsCondition | SwapMinutesCondition;

export interface SwapModelRef {
  provider: string;
  id: string;
}

export interface SwapState {
  schemaVersion: typeof SWAP_SCHEMA_VERSION;
  /** Model the session temporarily switches to. */
  swapModel: SwapModelRef;
  /** Model to revert to once the condition is met (captured at swap time). */
  originalModel: SwapModelRef;
  condition: SwapCondition;
  /** Whether the session is currently ON the swap model (false only before
   * the initial switch applies or after a revert/cancel entry is written). */
  applied: boolean;
  /** ISO timestamp captured when the swap was created. */
  startedAt: string;
  /** OpenRouter balance (USD) observed at swap time, when known. Feeds the
   * evaluator's ground truth for balance-shaped conditions; null = unknown. */
  balanceAtStart: number | null;
  /** User prompts seen while the swap has been active. */
  promptsSeen: number;
  updatedAt: string;
}