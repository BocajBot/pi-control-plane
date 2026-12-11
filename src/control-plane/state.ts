/**
 * Control-plane state: defaults, validation, and restoration from persisted
 * session entries.
 *
 * The control plane is an overlay: state only carries user-facing context
 * preferences (source toggles) and the last /context snapshot. There is no
 * mode, phase, or autonomy here — nothing in this state authorizes or gates
 * anything. Restoration still validates strictly and falls back to empty
 * defaults on malformed entries, so a corrupted session never carries garbage
 * into the UI.
 */

import {
  type ContextSnapshot,
  type ControlPlaneState,
  SNAPSHOT_SCHEMA_VERSION,
  STATE_SCHEMA_VERSION,
} from "./types.ts";

export function defaultState(now: string = new Date().toISOString()): ControlPlaneState {
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    previousContextSnapshot: null,
    sourceToggles: {},
    updatedAt: now,
  };
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateSnapshot(value: unknown): ContextSnapshot | null {
  if (!isRecord(value)) return null;
  if (value.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) return null;
  if (!isString(value.timestamp)) return null;
  if (!Array.isArray(value.sources) || !Array.isArray(value.tools)) return null;
  // Structural check is intentionally shallow; snapshots are display/diff
  // data, not authorization data. Legacy mode fields (phase/autonomy) from
  // older sessions are ignored rather than rejected.
  return value as unknown as ContextSnapshot;
}

/**
 * Validate a persisted state object. Returns null when anything malformed is
 * found that the overlay still depends on (toggles, snapshot shape, schema
 * version). Never repairs partially valid state.
 */
export function validateState(value: unknown): ControlPlaneState | null {
  if (!isRecord(value)) return null;
  if (value.schemaVersion !== STATE_SCHEMA_VERSION) return null;

  const snapshot =
    value.previousContextSnapshot === null ? null : validateSnapshot(value.previousContextSnapshot);
  if (value.previousContextSnapshot !== null && snapshot === null) return null;
  if (!isString(value.updatedAt)) return null;

  if (!isRecord(value.sourceToggles)) return null;
  const sourceToggles: Record<string, boolean> = {};
  for (const [key, toggled] of Object.entries(value.sourceToggles)) {
    if (typeof toggled !== "boolean") return null;
    sourceToggles[key] = toggled;
  }

  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    previousContextSnapshot: snapshot,
    sourceToggles,
    updatedAt: value.updatedAt,
  };
}

/** Minimal structural view of a session entry, matching Pi's CustomEntry. */
export interface CustomEntryLike {
  type?: string;
  customType?: string;
  data?: unknown;
}

/**
 * Restore state from session entries (newest-last order, as returned by
 * Pi's sessionManager.getBranch()). Walks backward, takes the first valid
 * state entry, ignores malformed ones, and falls back to empty defaults.
 */
export function restoreFromEntries(
  entries: CustomEntryLike[],
  stateEntryType: string,
  now: string = new Date().toISOString(),
): { state: ControlPlaneState; restored: boolean; ignoredMalformed: number } {
  let ignoredMalformed = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "custom" || entry.customType !== stateEntryType) continue;
    const validated = validateState(entry.data);
    if (validated !== null) {
      return { state: validated, restored: true, ignoredMalformed };
    }
    ignoredMalformed++;
  }
  return { state: defaultState(now), restored: false, ignoredMalformed };
}