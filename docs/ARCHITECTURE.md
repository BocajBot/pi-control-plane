# Architecture

## Layering

```text
extensions/control-plane.ts     <- wiring only: Pi API calls, event hooks
        |
src/control-plane/*.ts          <- pure logic: no Pi imports, no I/O (except
                                   node:crypto, node:path; fs is injected)
```

The entry point registers everything against the `ExtensionAPI` Pi passes to the factory. Every decision (authorization, parsing, diffing, redaction, validation) is a pure function in `src/`, unit-tested without launching Pi. The entry imports `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` **dynamically** with fallbacks, so the same entry file can be loaded by the test harness (`tests/extension-harness.test.ts`) under plain Node: inside Pi both imports resolve; outside, skill toggles report as not applied and entry renderers render nothing.

## Extension lifecycle

Verified against pi 0.85.1 (`dist/core/extensions/types.d.ts`):

| Hook | Used for |
|---|---|---|
| `session_start` | Restore state from session entries and workspace task storage, re-apply tool toggles, show status |
| `before_agent_start` | Apply source toggles (verified excision), append the scratchpad and To-Do blocks to the system prompt (ephemeral, per-turn) |
| `before_provider_request` | Capture redacted payload length + sha256 (metadata only; payload never stored or persisted) |
| `context` | Context-editor overlay merge (ctrl+alt+e override applied per turn, invalidated on shrink) |
| `message_update` | Time-to-first-text timing and throttled live credit refreshes |
| `message_end` | Immediate OpenRouter response-cost projection and endpoint reconciliation |
| `agent_end` | Record the workload-timing ledger turn (persisted as its own entry), refresh credits, schedule delayed-billing reconciliation |
| `agent_settled`, `model_select` | Refresh the footer status segment; settled agents also refresh credits |
| `session_tree` | Select newest valid branch/workspace task state and repaint the top-right overlay |

**`tool_call` and `tool_result` are deliberately not handled.** The overlay never
observes, blocks, confirms, or rewrites a tool call; tool permission is entirely
Pi's and any other extension's business. `tests/extension-harness.test.ts`
asserts that emitting `tool_call` produces no handler result, no dialog, and no
input mutation, so the property cannot regress silently.

## State model

`ControlPlaneState` (schemaVersion 2): previousContextSnapshot, sourceToggles, updatedAt.

- Persisted via `pi.appendEntry("pi-control-plane-state", state)` on every change. Custom entries live in the session file but never enter LLM context, and they survive `/compact` (compaction summarizes messages; entries remain on the branch). The same pattern carries the scratchpad, the To-Do list, the model swap, and the workload-timing ledger, each with its own entry type and schema.
- Restoration (`state.ts: restoreFromEntries`) walks the branch backward, takes the newest entry that passes strict validation, ignores malformed ones, and falls back to empty defaults. An unknown `schemaVersion` is malformed by definition (bumped 1 -> 2 when the task-brief subsystem was removed). Legacy `phase`/`autonomy` fields written by the enforcement-era build are ignored rather than rejected, so old sessions resume with their toggles intact and no mode state.
- Task state also uses an atomic workspace-keyed JSON file under `~/.pi/agent/state/control-plane/todos/` (or `PI_CONTROL_PLANE_STATE_DIR`). Startup selects the newer valid session or workspace snapshot. This lets separate Pi sessions/windows in the same workspace resume one workload without putting runtime state in the repository.

`/task clear` (`/todo-clear` is an alias) replaces the in-memory task items
with an empty list (preserving monotonic task IDs), then uses the same
session/workspace persistence and widget
refresh path as the `todo` tool. It emits no completion entries. The next turn's
system prompt omits the empty task block; existing transcript entries remain.

## Context snapshot model

Snapshots are **content-free**: names, paths, counts, lengths, and sha256 hashes of *redacted* text — never raw prompt or message content. Lists are sorted so identical state produces identical snapshots (`context-snapshot.ts`), which makes `/context diff` (`context-diff.ts`) deterministic. The one stored snapshot (`previousContextSnapshot`, the diff baseline) is therefore safe to persist in the session file.

Provider payload observation: `before_provider_request` serializes the payload, redacts it, records `{length, hash}`, and drops the text. Nothing is written to disk.

## Source toggles

Three mechanisms, by kind:

- **Tools** — `pi.setActiveTools()`: the tool genuinely disappears from the model's tool list. Applied incrementally (only the toggled tool is added/removed) so other extensions' tool management is not clobbered. Re-applied on restore.
- **Context files** — the file's content is excised from the assembled system prompt in `before_agent_start`, then the result is verified to no longer contain it (`toggles.ts: exciseExact`).
- **Skills** — Pi's own `formatSkillsForPrompt()` renders the skills block for the full and the filtered skill list; the former is replaced with the latter, with verification.

**Honesty rule:** when verification fails, the toggle is reverted, the user is warned, and the source is reported as enabled. A source is never displayed as disabled while it still reaches the provider. Prompt templates are shown as `not toggleable` because Pi provides no honest exclusion mechanism for them.

## Prompt injection: scratchpad and tasks

`before_agent_start` returns `{ systemPrompt: original + "\n\n" + block }` for
the scratchpad notes and the open task list. Because the return value replaces
the prompt only for that turn, injection is ephemeral: no duplicate messages
accumulate in the session. Each block is capped at `LIMITS.injectionTotal` chars
(truncation marked `[TRUNCATED]`) and an empty block renders nothing, so there is
no per-turn noise. Nothing here authorizes anything — it is state the model
should be able to see.

## Context editor (ctrl+alt+e)

`context-editor.ts` (pure) serializes the effective context — system prompt + messages captured from the `context` event — into a marker-delimited document, parses the edited result, and splices text edits back while preserving non-text blocks verbatim. The entry suspends the TUI with the same `tui.stop()` → spawn (stdio inherit) → `tui.start()` pattern Pi's own external-editor support uses, launching nvim (vim fallback) on a mode-0600 temp file that is always unlinked.

An accepted edit becomes an in-memory `Overlay { messages, baseCount, systemPrompt }`. On every `context` event the overlay replaces the first `baseCount` live messages and newer messages are appended unchanged (`mergeOverlay`); if the live conversation shrinks below `baseCount` (compaction, tree navigation) the overlay is invalidated with a notification. The system-prompt override substitutes the base prompt in `before_agent_start` before toggles and the control-plane block apply. `/context restore` clears it; the status segment shows `Context edited` while active. Nothing about the override is persisted.

## Prefill progress

`extensions/prefill-progress.ts` registers `turn_start`, `message_update`,
`turn_end`, and `agent_end`. On each turn it resolves a llama-swap base URL
(`LLAMA_SWAP_URL`, else `127.0.0.1:8080`, else `127.0.0.1:9292`) with a 1 s
probe, then tails `GET /logs/stream/<model>?no-history` on the turn's abort
signal. Parsing lives in `src/control-plane/prefill-progress.ts`: complete lines
are matched against `prompt processing … progress = X.XX`, buffering a partial
line across chunk boundaries. The value becomes `Working NN%` via
`setWorkingMessage`; the first assistant content block, turn end, or agent end
restores the default message.

Only `llama-swap` models are tailed. A probe deadline is intentionally detached
from the stream: leaving a timeout attached to the response would abort the
stream mid-prefill. A cached base is dropped when it stops answering, so a
llama-swap restart on a different port recovers on the next turn.

## Custom model picker persistence

`extensions/model-picker.ts` owns `/models`, `alt+m`, and the startup picker;
native `/model` and its installed pricing patch remain separate. Enter returns
a session-only selection. Ctrl+s (Pi's `matchesKey`, including Kitty encoding)
returns the highlighted filtered model plus explicit save intent. Both flow
through `applyModelPick`: select first, then persist only after success. Saving
the already-current model is supported, as is a one-model catalog.

The save uses a fresh exported `SettingsManager` with project loading disabled
(`projectTrusted: false`), its default agent directory, and
`setDefaultModelAndProvider`. Pi merges the two modified fields under its settings
lock, preserving unrelated fields. `persistDefaultModel` checks load errors,
awaits `flush`, and checks write errors before reporting success. Errors never
include raw settings content. No runtime patch, tool, or global Ctrl+s shortcut
is added; thinking defaults and project settings are untouched.

## Command flow

`registerCommand` handlers parse arguments through the pure parsers in `commands.ts` (usage errors are data, not exceptions), act on state, persist, refresh status, and emit chat-visible output as custom entries (`pi-control-plane-output`) rendered by a registered entry renderer — visible in the TUI, excluded from LLM context.

## Removed: enforcement layer

The package used to be a control plane in the authorization sense: it handled
`tool_call`, classified tools, canonicalized paths, and resolved an
allow / confirm / block decision from a workflow phase plus an autonomy level
(`plan`/`manual`/`accept`/`auto`), with a credential-path policy file, a
read-before-edit read set, pre-mutation backups, remembered "Always" rules, a
bubblewrap sandbox for `bash`, a per-message thinking budget, and a
consent-gated `shift+tab` mode cycle.

All of it was deleted, along with `tool-policy.ts`, `backup.ts`, `rules.ts`,
`sandbox.ts`, `keybind-consent.ts`, `thinking-budget.ts`,
`sensitive-paths.ts`, `policy/default-policy.json`, and their tests. Pi decides
what a tool may do; this extension only renders state. Do not reintroduce a
`tool_call` handler, a mode/phase/autonomy concept, or a policy file: the
overlay's value is that it cannot change or block what the agent does.

## Structured overlay state

Each independently-evolving feature owns its own entry type and schema version,
restored with the identical walk-backward-take-first-valid pattern as
`state.ts` (`SCRATCHPAD_ENTRY_TYPE`, `TODO_ENTRY_TYPE`, `SWAP_ENTRY_TYPE`,
`TIMING_ENTRY_TYPE`, `OUTPUT_ENTRY_TYPE`, `DIAGNOSTIC_ENTRY_TYPE`). Nothing is
folded into `ControlPlaneState` so a feature's schema can evolve without
touching the others.

## Cross-extension tool redundancy: `alwaysDisabledTools`

Discovered 2026-07-22 auditing every extension in `~/.pi/agent/settings.json`'s `packages` list for tool/command/hotkey overlap with this package. Two findings, handled differently because Pi's own collision handling differs by registration kind:

- **Tool names collide silently.** `_refreshToolRegistry` in Pi's `agent-session.js` merges every extension's tools into one flat `Map`, later `packages` entries overwriting earlier ones with no error and no signal anywhere that it happened. This package's `web_search` tool (built the same day, before ever validating this) was silently and completely shadowed by `pi-web-access`'s tool of the identical name from the moment both were active. Renamed to `local_web_search` to fix the specific collision (see the tool's own section above).
- **Command names do not collide silently.** `resolveRegisteredCommands` in `extensions/runner.js` detects a name used by more than one extension and assigns each occurrence a disambiguated `invocationName` (`example:1`, `example:2`, ...), which Pi's TUI resolves via a picker - not a bug, confirmed by reading the source rather than assumed.
- **Beyond exact-name collisions, two extensions do overlapping jobs with different tool names**: this package's `local_web_search` and `pi-web-access`'s `web_search` (paid multi-provider). `alwaysDisabledTools` in `policy/profiles.json` (a field alongside `profiles`/`defaultProfile`, `profiles.ts`) currently disables only `web_search`: it and `local_web_search` are both plain, standalone, general-purpose search tools with no other extension depending on either of them, making the redundancy a clean call. (`pi-task`'s `pi-worker-search`/`pi-worker-fetch` were deliberately left alone while it was installed — they were wired into `pi-task`'s own command-pipeline orchestration, a different job than standalone search; `pi-task` is no longer installed.)
- **Mechanism**: `applyAlwaysDisabled` (`profiles.ts`) forces the listed tools off in a toggle map; `applyNamedProfile` (`extensions/control-plane.ts`) calls it after computing whichever profile's own allowlist, including `"all"` - so `alwaysDisabledTools` wins regardless of which profile is active, and `"all"` no longer means literally every tool (documented in `currentProfileName`'s matching logic, which now excludes `alwaysDisabledTools` from what `"all"` is expected to equal). Applied once more, independently, for a fresh session that starts with no default profile at all (`defaultProfile: null` or `"all"`) so the invariant holds even outside the profile system. Restored sessions are never touched - the same "don't silently revert a toggle set by hand" rule the rest of source-toggle handling already follows. An individual `/context toggle tool:<name>` afterward still works normally; only bulk profile application is guarded.


## Prompt navigation and startup selection

`extensions/last-user-prompt.ts` registers `/last-prompt` and `ctrl+alt+u`. A
zero-height below-editor widget captures Pi's stable renderer reference without
replacing the editor/footer. `src/control-plane/last-user-prompt.ts` reads the
Pi 1.4 fullscreen layout's primary transcript, finds the last native user/skill
component under its Container tree, and measures preceding components at the
current content width. Native ScrollView receives the resulting row with
`disableFollow: true`, then the renderer repaints. No model, session, or draft
mutation occurs. Missing layouts/targets return explicit status. The private
layout/component-name bridge needs compatibility tests after Pi updates.

Startup-only `pickerDisabled` also recognizes nonempty saved default provider
and model fields. `extensions/model-picker.ts` resolves settings and usage paths
through native `getAgentDir()`, including custom/tilde agent directories. Manual
model commands and shortcuts bypass this startup gate.
