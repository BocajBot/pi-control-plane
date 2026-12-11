import assert from "node:assert/strict";
import { test } from "node:test";
import {
  defaultState,
  restoreFromEntries,
  validateState,
} from "../src/control-plane/state.ts";
import {
  SNAPSHOT_SCHEMA_VERSION,
  STATE_ENTRY_TYPE,
  STATE_SCHEMA_VERSION,
  type ContextSnapshot,
} from "../src/control-plane/types.ts";

function sampleSnapshot(overrides: Partial<ContextSnapshot> = {}): ContextSnapshot {
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    timestamp: "2026-07-18T01:00:00.000Z",
    provider: "openrouter",
    model: "anthropic/claude-sonnet-4",
    contextWindow: 200000,
    tokens: 42000,
    percent: 21,
    messageCount: 12,
    messagesByRole: { user: 6, assistant: 6 },
    sources: [],
    tools: ["read", "bash"],
    systemPromptLength: 1000,
    systemPromptHash: "abc",
    providerPayloadLength: 2048,
    providerPayloadHash: "def",
    ...overrides,
  };
}

test("safe default initialization is an empty overlay state", () => {
  const state = defaultState();
  assert.equal(state.schemaVersion, STATE_SCHEMA_VERSION);
  assert.equal(state.previousContextSnapshot, null);
  assert.deepEqual(state.sourceToggles, {});
  assert.equal(typeof state.updatedAt, "string");
});

test("valid state serializes and restores through a JSON round-trip", () => {
  const state = defaultState();
  state.previousContextSnapshot = sampleSnapshot();
  state.sourceToggles["tool:bash"] = false;
  const restored = validateState(JSON.parse(JSON.stringify(state)));
  assert.notEqual(restored, null);
  assert.equal(restored!.previousContextSnapshot?.model, "anthropic/claude-sonnet-4");
  assert.equal(restored!.sourceToggles["tool:bash"], false);
});

test("malformed state is rejected", () => {
  assert.equal(validateState(null), null);
  assert.equal(validateState("nope"), null);
  assert.equal(validateState({}), null);
  assert.equal(validateState({ ...defaultState(), sourceToggles: { a: "yes" } }), null);
  assert.equal(validateState({ ...defaultState(), updatedAt: 42 }), null);
  // A non-null previousContextSnapshot that is not a valid snapshot is rejected.
  assert.equal(validateState({ ...defaultState(), previousContextSnapshot: { schemaVersion: 99 } }), null);
});

test("unknown schema version is rejected", () => {
  assert.equal(validateState({ ...defaultState(), schemaVersion: 1 }), null);
  assert.equal(validateState({ ...defaultState(), schemaVersion: 3 }), null);
  assert.equal(validateState({ ...defaultState(), schemaVersion: "2" }), null);
});

test("legacy phase/autonomy fields are ignored, not rejected", () => {
  // Older sessions persisted phase/autonomy under the same schema version. The
  // overlay drops those fields on validation instead of failing the restore.
  const legacy = {
    ...defaultState(),
    phase: "execute",
    autonomy: "unattended",
  } as unknown as Record<string, unknown>;
  const restored = validateState(legacy);
  assert.notEqual(restored, null);
  assert.equal((restored as unknown as Record<string, unknown>).phase, undefined);
  assert.equal((restored as unknown as Record<string, unknown>).autonomy, undefined);
});

test("restoration walks backward, skips malformed entries, survives interleaved entry types", () => {
  const good = defaultState("2026-07-18T01:00:00.000Z");
  good.sourceToggles["skill:foo"] = false;
  const entries = [
    { type: "custom", customType: STATE_ENTRY_TYPE, data: good },
    { type: "message" },
    { type: "compaction" }, // compaction entries must not disturb restoration
    { type: "custom", customType: "someone-elses-entry", data: { schemaVersion: 1 } },
    { type: "custom", customType: STATE_ENTRY_TYPE, data: { schemaVersion: 99 } },
  ];
  const result = restoreFromEntries(entries, STATE_ENTRY_TYPE);
  assert.equal(result.restored, true);
  assert.equal(result.ignoredMalformed, 1);
  assert.equal(result.state.sourceToggles["skill:foo"], false);
});

test("corrupted restoration falls back to empty defaults", () => {
  // Malformed/unknown prior state must never carry garbage into the UI: it
  // falls back to the empty overlay default.
  const corrupt = [
    [{ type: "custom", customType: STATE_ENTRY_TYPE, data: { schemaVersion: 1 } }], // wrong version
    [{ type: "custom", customType: STATE_ENTRY_TYPE, data: "garbage" }],
  ];
  for (const entries of corrupt) {
    const result = restoreFromEntries(entries as never[], STATE_ENTRY_TYPE);
    assert.equal(result.restored, false);
    assert.deepEqual(result.state.sourceToggles, {});
    assert.equal(result.state.previousContextSnapshot, null);
  }
  // No prior state at all opens on the empty default.
  const fresh = restoreFromEntries([] as never[], STATE_ENTRY_TYPE);
  assert.equal(fresh.restored, false);
  assert.deepEqual(fresh.state.sourceToggles, {});
});

test("source toggles default to enabled (empty map) and persist through restore", () => {
  const persisted = defaultState();
  persisted.sourceToggles["skill:foo"] = false;
  const result = restoreFromEntries(
    [{ type: "custom", customType: STATE_ENTRY_TYPE, data: JSON.parse(JSON.stringify(persisted)) }],
    STATE_ENTRY_TYPE,
  );
  assert.equal(result.state.sourceToggles["skill:foo"], false);
  assert.equal(result.state.sourceToggles["skill:bar"], undefined); // absent = enabled
});
