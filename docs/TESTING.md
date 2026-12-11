# Testing

## Unit and harness tests

```bash
npm test          # = node --test "tests/*.test.ts"
```

No dependencies: Node 22's built-in test runner executes the TypeScript directly (native type stripping; verified on v22.22.3). Twenty-eight files:

| File | Covers |
|---|---|
| `state.test.ts` | Empty overlay defaults, serialization round-trip, malformed/unknown-schema rejection, backward-walking restoration, and legacy `phase`/`autonomy` fields being ignored rather than rejected |
| `redaction.test.ts` | Every redaction category with fabricated credentials; non-secret text preserved; determinism |
| `context-snapshot.test.ts` | Normalization stability, hash stability, no-raw-secret persistence, all diff categories, deterministic ordering |
| `context-editor.test.ts` | Context serialization/parsing round-trip, overlay merge/invalidation, edit application |
| `toggles.test.ts` | Verified excision success/failure, skills-block replacement, toggle naming |
| `profiles.test.ts` | Tool-profile validation, application, active-profile detection, `alwaysDisabledTools` (schema v2: applyAlwaysDisabled, "all" no longer meaning literally every tool, already-disabled/not-present edge cases) |
| `token-counter.test.ts` | Payload-format detection, message serialization for counting, count-endpoint dispatch (Anthropic vs OpenAI shaped payloads) |
| `ui.test.ts` | Status strings, footer stats formatting, context-warning thresholds, draft/added-context counters, and that the compact footer carries context attention only |
| `scratchpad.test.ts` | Note CRUD, truncation and capacity limits, strict validation, compaction-safe restoration, injection-block rendering (incl. the empty-scratchpad-renders-nothing rule) |
| `task-command.test.ts` | `/task` parsing: `add <text>` (whitespace-preserving, case-insensitive op), `clear` (no extra args, case-insensitive), usage on bare/absent text, unknown subcommands, and `addition` prefix confusion |
| `todo.test.ts` | Task CRUD, completion removal, strict restoration, prompt injection, open-task bullets, rounded widget rendering, wrapping, and item caps |
| `todo-store.test.ts` | Atomic workspace persistence, workspace isolation, malformed-state rejection, and newest-snapshot selection |
| `websearch.test.ts` | searxng URL building, response parsing (missing URL/results dropped gracefully), network/HTTP/JSON failure handling (caught, never thrown), result formatting |
| `extension-harness.test.ts` | The real entry against a fake Pi API: attended deny-blocks/approve-allows, no-UI fail-closed, cross-"session" restoration incl. tool toggles, sandboxed alias warning, injection block + verified excision + honest failure, hotkey cycling through all four modes, `/scratchpad` end-to-end incl. system-prompt injection, `local_web_search` tool registration + Pi-native `{ content }` result contract (regression: legacy `{ output }` crashed the interactive renderer), Unattended's per-call audit logging, workload-timing ledger end-to-end, compact and detailed footer rendering including narrow-width retention of the loaded model, todo overlay positioning, immediate repaint, completion transcript, cleanup, cross-session restoration, `/todo-clear` (unfinished-task removal, empty-state persistence, repaint, preserved IDs, no false completions, invalid arguments), `/task clear` (same clear-all path via the task command, extra-args rejection without mutation), `/task add` (same-state append + workspace persistence + overlay repaint + two sentMessage surfaces while busy/idle, pre-agent injection, invalid-input no-mutation/no-notify, restore, and warning without task loss on delivery failure), and keybind consent (silent seeded default boots, claude/custom/keep flows, unbind confirms + declines, invalid and self-conflicting recordings, esc-no-op, drift reporting without auto-repair, malformed consent recovery, `/control-keys` usage + forced re-run) |
| `credits.test.ts` | OpenRouter balance parsing, live response-cost projection, reconciliation, and formatting (`CreditBalance`) |
| `prefill-progress.test.ts` | Incremental llama.cpp log parsing across chunk boundaries, mid-value splits, latest-wins within a chunk, unrelated "progress" lines, clamping, reset, `Working NN%` formatting, and llama-swap base-URL candidates (configured first, defaults, trailing-slash trim, de-duplication) |
| `prefill-progress-extension.test.ts` | Turn lifecycle around the working message: progress display, restore on first content / turn end / agent end, non-llama-swap and headless skips |
| `model-picker.test.ts` | Frecency ordering (recency decay, local-provider boost), usage IO (record, atomic save, tolerant load), OpenRouter input/output price labels, substring filtering, page-jump clamping, key classification (printables, backspace, PageUp/PageDown incl. modifier variants, Tab sort), sort modes (`sortModelsBy` frecency/name/price/provider/publisher, `publisherOf` extraction, `nextSortMode` cycle), `modelPicker:false` opt-out, `/models` argument resolution, explicit-save sequencing, switch/load/write failures, flush-before-success |
| `model-picker-layout.test.ts` | Real Pi loader/SelectList: a long `provider/model` reference and its price badge render in full at 120 columns (regression for SelectList's 32-column label clipping). Skips without an installed Pi; supports `PI_CODING_AGENT_DIST` |
| `model-picker-runtime.test.ts` | Real Pi loader/SelectList with temporary settings: Ctrl+s (legacy and Kitty), filtered selection, Enter session-only, empty matches/Esc, failed switch/save, unrelated settings preservation, narrow hints, long model refs rendering untruncated next to a description column, Tab sort cycling (header + full list order per mode, incl. provider/publisher groupings), and alt+m. Skips without an installed Pi; supports `PI_CODING_AGENT_DIST` |
| `native-model-pricing.test.ts` | Installed Pi `/model` regression guard: the patched `model-selector.js` imports cleanly, `scripts/patch-pi-model-selector.mjs --check` reports every hunk present, and scoped OpenRouter models retain cached input/output prices in source and executable bundle |
| `turn-timing.test.ts` | Workload ledger: turn recording and accumulation, recent cap, strict validation, backward-walking restoration, duration formatting, footer segment and summary rendering |
| `model-swap.test.ts` | `/swap` parsing (until free-text, for prompts/minutes, status/cancel, error cases), strict state validation and walk-backward restoration (incl. cancelled tombstones), deterministic condition math (prompt countdown, minute deadline, floor-at-zero), trusted-evaluator contract (condition embedded verbatim, ground-truth facts incl. unknown-never-guessed balances, signed delta, strict MET/NOT MET verdict parsing that rejects near-misses like UNMET), and status rendering |
| `theme.test.ts` | The packaged `pi-cyberpunk` theme validates and loads through the installed Pi's strict theme schema with its validator installed (the startup path); fails when the theme carries unknown color tokens, which makes Pi report `Theme not found`. Skips without an installed Pi; supports `PI_CODING_AGENT_DIST` |
| `transcription.test.ts` | Audio transcription tool (`transcribe_audio`) logic |
| `imagegen.test.ts` | Image generation tool (`generate_image`) logic: size parsing, generations vs edits routing, transport/response failures |
| `extension-harness.test.ts` (gated) | `CP_LIVE_IMAGEGEN=1` runs one real 512x512 render through llama-swap's `qwen-image` (loads sd-server on the XTX, evicts the resident chat model); skipped otherwise |

Expected result: `pass 252, skip 1, fail 0` (skip count varies with optional runtime suites). `native-model-pricing.test.ts` additionally requires the installed Pi's `/model` patch anchor to match; when an installed Pi update moves it, that single test fails until the patch is repaired (`npm run patch-pi`). A previous `model-picker-runtime.test.ts` failure ("Cannot find module dist/modes/config.js") was caused by the local pricing patch to installed Pi's `dist/modes/interactive/components/model-selector.js`, which imported `../../config.js` from the `components/` directory (one level short; siblings use `../../../config.js`). Fixed in the installed file; a backup of the pre-fix patched file is in `~/.pi/backups/`. Reinstalling Pi reverts both the pricing patch and this fix.

## Testing without exposing credentials

All secrets in tests are fabricated (`sk-FAKE…`, `AKIAIOSFODNN7EXAMPLE`, dummy PEM bodies). Follow that pattern; never paste a real credential into a test. For a live redaction check, put a fabricated key in a scratch file, `/context full`, and confirm it renders as `[REDACTED:…]`.

## Loader smoke (headless, already run)

Loading the entries through Pi's real extension loader must produce zero
errors. `control-plane.ts` registers: commands `task, todo-clear,
control-reload, swap, clear, control-ui, context, effort, scratchpad`;
shortcuts `ctrl+alt+r, ctrl+alt+e, alt+s, alt+c, alt+o, ctrl+alt+b, alt+h, alt+i,
ctrl+alt+t`; handlers `session_start, session_tree, before_agent_start,
before_provider_request, tool_execution_start, tool_execution_update,
tool_execution_end, agent_end (x2: workload ledger + swap), agent_settled,
model_select (x2: status + swap cancel), context, message_update, message_end`;
two entry renderers. It registers **no** `tool_call` or `tool_result` handler,
and none of `mode, bwrap, harness-rules, control-keys,
harness-thinking-budget` (enforcement surfaces removed; `alt+p` and `shift+tab`
are gone). `model-picker.ts` registers: command `models`; shortcut `alt+m`;
handlers `model_select` (usage tracking), `session_start` (startup picker).
`prefill-progress.ts` registers: handlers `turn_start, message_update (second),
turn_end, agent_end (second)`. `last-user-prompt.ts` registers `/last-prompt`
and `ctrl+alt+u`. Reproduce with a small script calling
`loadExtensions([...control-plane.ts], repoRoot)` from
`@earendil-works/pi-coding-agent`'s loader module, or run
`tests/extension-harness.test.ts`, which asserts the registered surface.

## Live smoke suite (headless, automated)

```bash
node tests/smoke/rpc-smoke.mjs
```

Drives a **real pi session** over RPC mode against the local llama-swap provider (`~/.pi/agent/models.json`, provider `llama-swap` on :9292). Override with `CP_SMOKE_MODEL=provider/model` or `CP_SMOKE_REPO=/path`. Checks: the footer status renders context without a mode segment, `/mode` no longer exists, **a write executes with no confirmation dialog** (the overlay never gates), `/context` and `/context diff` emit output entries, the child's own session file carries state and output entries without raw prompts or provider payloads, its snapshot is content-free, and a relaunched `pi --session <file>` restores the overlay. Expected: `9/9 smoke checks passed`. Requires llama-swap running; each run costs a handful of short local-model turns.

## /swap live smoke (headless, automated)

```bash
node tests/smoke/rpc-swap-smoke.mjs
```

Drives a real pi session over RPC and exercises the temporary model swap end to end: `/swap <model B> for 2 prompts` (immediate switch + notification), `/swap status`, the `⇄` status-line segment, the prompt countdown across a real turn, `/swap cancel` (revert to model A), and the persisted swap entries (final entry inactive). Expected: `8/8 swap RPC checks passed`. Two models must be available on llama-swap (`CP_SMOKE_MODEL`, `CP_SMOKE_SWAP_B`).

## Manual smoke checklist (interactive TUI)

The TUI-only remainder is widget/modal rendering and hotkey delivery.

1. `pi` in any project → footer shows the context segment and the model; there is **no** mode segment.
2. `/context` → summary renders; values are labeled, unknowns say `Unavailable`.
3. `/context diff` → first run states no previous snapshot exists and sets the baseline.
4. `/mode` → reported as an unknown command.
5. Ask the model to write a file → it is written with no confirmation dialog anywhere.
6. `/context toggle tool:bash` → bash disappears from the model's tool list (ask the model to run a command; it reports the tool unavailable).
7. Quit, `pi /resume` the session → toggles restored, still no mode segment.
8. Put `FAKE_API_KEY=sk-FAKEFAKEFAKEFAKEFAKE1` in a project file, `/context full` → shows `[REDACTED:…]`.
9. `/task add <text>` → task appears in the overlay; with the model working, the notification steers; when idle, it joins the next turn without starting one; invalid input shows usage. `/task clear` (or `/todo-clear`) → overlay empties and the empty list persists across sessions.
10. `/models` → filter and highlight a model, Ctrl+s → selection closes and confirms default saved. Restart to check the default (absent project/CLI overrides). Enter must not change defaults; verify PgUp/PgDn and OpenRouter pricing still work. Repeat with `alt+m` and startup picker.
11. `ctrl+alt+e` → nvim opens the context; `:q!` cancels; a real edit sets `Context edited` in the footer and `/context restore` clears it.
12. `alt+h`, `alt+i`, `ctrl+alt+t`, `alt+c`, `alt+o` → each modal/widget renders and every line fits the terminal width.
13. `grep -r "systemPrompt" ~/.pi/sessions/<session>.jsonl` → no raw system prompt/payload stored by the control plane (only hashes/lengths in its entries).

## Environment-dependent tests

- Steps 5–7 need a configured, reachable model provider (this machine: pi-llama expects a llama.cpp endpoint; point it at a running server or log into a provider first).
- The `alt+c` widget only exists in TUI mode. Nothing about tool permission depends on the TUI: the extension never gates calls in any mode.
- `alt+*` hotkeys depend on the terminal delivering Alt combinations (foot/kitty/alacritty fine; some terminals swallow Alt).


## Prompt navigation / saved-default startup regression

```bash
node --test tests/last-user-prompt.test.ts tests/model-picker.test.ts tests/model-picker-runtime.test.ts tests/model-picker-layout.test.ts
```

Navigation uses installed Pi message components, fullscreen layout, ScrollView
and extension loader; covers both entry points, old/new scroll positions,
Unicode wrapping at narrow/wide widths, streaming output, empty transcripts and
unsupported modes. Model tests cover saved/partial defaults, custom tilde agent
directory, unsaved startup, reload, and manual command/shortcut preservation.
No provider requests are needed. Runtime tests require installed Pi; run all
checks with `npm test` and report unrelated failures separately.
