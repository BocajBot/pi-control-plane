# Codebase Map

## Metadata
- Repository: `pi-control-plane`
- Root: `/home/bocaj/Documents/pi-control-plane`
- Purpose: Overlay extension for Pi — context controls, model selection, diagnostics, credits, and task tracking. It never intercepts or gates tool calls.
- Branch: `master`
- Mapped commit: `d526f2b1be9c13421198b3b2ac2c54e4bc484831` (task-relevant sections verified; older unrelated sections partial)
- Working tree: Initially clean; current prompt-navigation and saved-default changes uncommitted.
- Last updated: 2026-10-24
- Status: partial, task-focused
- Task focus: fullscreen last-user-prompt navigation and saved-default startup picker suppression
- Excluded or unexplored areas: transcription internals, RPC smoke implementation, skill internals

## Technology Stack
- TypeScript executed by Node.js 22 native type stripping
- Pi extension API from `@earendil-works/pi-coding-agent`
- Node built-in test runner

## Top-Level Structure
| Path | Responsibility | Notes |
|------|----------------|-------|
| `extensions/` | Pi extension entry points | `control-plane.ts` owns task registration and TUI wiring |
| `AGENTS.md` | Repository-specific agent continuity | Preservation rules and documentation protocol; README carries feature inventory |
| `src/control-plane/` | Domain and rendering modules | `todo.ts` owns task state transitions and rendering |
| `tests/` | Unit and extension integration tests | `extension-harness.test.ts` exercises fake Pi lifecycle |
| `policy/` | Tool profiles (`profiles.json`) | Loadout allowlists only — no permission rules |
| `docs/` | Architecture, TUI, testing, security | Commands and expected test counts documented here |

## Entry Points
| Entry Point | Path | Execution Flow |
|-------------|------|----------------|
| Control plane | `extensions/control-plane.ts` | Pi loader -> register tools/events/UI -> state restoration -> status/rendering |
| Model picker | `extensions/model-picker.ts` | Startup or `/models` -> model filtering and selection |

## Major Components

### Task tracking
- Responsibility: Model-callable task CRUD, session persistence, prompt injection, pinned rendering.
- Primary paths: `src/control-plane/todo.ts`, `extensions/control-plane.ts`
- Public interfaces: `todo` tool; `pi-control-plane-todo` session entries
- Dependencies: Pi `appendEntry`, `getBranch`, `setWidget`, `showOverlay`, `requestRender`; atomic workspace state under Pi agent state
- Tests: `tests/todo.test.ts`, `tests/extension-harness.test.ts`
- Risks and invariants: IDs remain stable; malformed entries ignored; branch state follows active branch; completing a task removes it from persistent live state and writes a transcript completion entry; widget never exceeds terminal width; task text wraps without dropping words; cyberpunk theme supplies Todo-specific neon-purple tokens with safe stock-theme fallbacks.

### Overlay state and tool profiles
- Responsibility: Source toggles, previous context snapshot, per-feature session entries, active-tool loadouts.
- Primary paths: `src/control-plane/state.ts`, `src/control-plane/types.ts`, `policy/profiles.json`
- Risks and invariants: The extension must never handle `tool_call`/`tool_result` or return a permission decision. Malformed entries fall back to empty defaults. `alwaysDisabledTools` narrows a profile loadout only; a single `/context toggle tool:<name>` still overrides it.

### Model picker
- Responsibility: Filter and select registry models with paging and price badges.
- Primary paths: `extensions/model-picker.ts`, `src/control-plane/model-picker.ts`
- Tests: `tests/model-picker.test.ts`

### TUI and observability
- Responsibility: Header, footer, diagnostics, credits, timing, task widget.
- Primary paths: `extensions/control-plane.ts`, `src/control-plane/ui.ts`, `src/control-plane/credits.ts`, `src/control-plane/turn-timing.ts`

## Important Data Flows

### Task lifecycle
1. Model calls registered `todo` tool.
2. Tool validates operation and mutates immutable task state.
3. Extension appends `pi-control-plane-todo` entry and atomically saves workspace state.
4. Overlay requests immediate TUI render.
5. Session reload or branch switch selects newest valid session/workspace state.
6. Noncapturing overlay renders at top-right.

Relevant symbols:
- `extensions/control-plane.ts`: `installTodoWidget`, `refreshTodoWidget`, `registerTool({ name: "todo" })`
- `src/control-plane/todo.ts`: task mutations, restoration, prompt and widget rendering

## Cross-Cutting Systems
- Configuration: `policy/profiles.json` (tool loadouts), Pi user settings outside repository
- Persistence: append-only Pi session custom entries plus atomic workspace task JSON under Pi agent state
- Error handling: malformed persisted state ignored; invalid task operations return structured errors
- Security: the extension never handles tool calls; redacted observation only

## Test Architecture
| Type | Location | Command | Notes |
|------|----------|---------|-------|
| Full unit/integration | `tests/*.test.ts` | `npm test` | Node built-in runner |
| Task-focused | `tests/todo.test.ts`, `tests/extension-harness.test.ts` | `node --test tests/todo.test.ts tests/extension-harness.test.ts` | Includes reload and branch restoration |
| Live RPC | `tests/smoke/rpc-smoke.mjs` | See `docs/TESTING.md` | Requires local model service |

## Build and Validation
| Purpose | Command | Source of Truth |
|---------|---------|-----------------|
| Full tests | `npm test` | `package.json` |
| Diff whitespace | `git diff --check` | Working agreement |

## Change Impact Guide
| Change Type | Likely Areas | Required Validation |
|-------------|--------------|---------------------|
| Task behavior | task module, extension entry, TUI docs | focused tests, full tests, Pi loader smoke |
| Tool profiles | `profiles.ts`, `policy/profiles.json` | profiles and extension harness tests |
| Model picker rows/navigation | model-picker pure logic and extension | model-picker tests, live TUI capture |
| Footer credits | credits module and extension lifecycle | credits and extension harness tests |

## Sensitive or Restricted Areas
- `policy/` holds tool profiles only; it authorizes nothing.
- OpenRouter credentials remain external; tests use fabricated values.
- User Pi settings and session files are runtime state outside repository.

## Generated or Vendored Content
- `node_modules/` when present is third-party and excluded.
- `pnpm-lock.yaml` is currently untracked and not part of this task.

## Evidence-Supported Technical Debt
- Pi's underlying TUI exposes public noncapturing overlays; task widget uses `showOverlay` with `top-right` anchor and widget-owned cleanup.

## Unresolved Questions
- None for current task.

## Recent Updates
| Commit or Working Change | Affected Sections | Update |
|--------------------------|-------------------|--------|
| Working tree | Task tracking, TUI, tests | Added task tool persistence, pinned widget, immediate repaint, reload and branch restoration coverage. |
| Working tree | Task tracking, TUI, tests | Completing a task now removes it from live state and appends its completion sentence to the transcript. |
| Working tree | Model picker | Restored OpenRouter input/output price labels. |
| Working tree | Native Pi model selector | Scoped OpenRouter models now restore cached catalog pricing; runtime-bundle regression test guards installed `/model`. |
| Working tree | Agent continuity | Added root AGENTS.md directing future sessions to preservation rules and required documentation updates. |


## Current task: prompt navigation / startup default (2026-10-24)
- Entry: `package.json` loads `extensions/last-user-prompt.ts`; session_start captures stable TUI via zero-height belowEditor widget. `/last-prompt` and Ctrl+Alt+U call `jumpToLastUserPrompt` in `src/control-plane/last-user-prompt.ts`.
- Flow: primary fullscreen layout, native Container/message component tree, latest user/skill component, preceding rendered heights at live width, ScrollView.scrollTo(disableFollow:true), repaint. No model/session/editor persistence writes. Regular mode/missing layout/empty transcript give notices. Pi 1.4 private layout/component names are a compatibility boundary; installed bundles untouched.
- Selector: `extensions/model-picker.ts` uses Pi `getAgentDir()`; startup calls `pickerDisabled` in `src/control-plane/model-picker.ts` to skip when modelPicker:false or nonempty saved defaultProvider/defaultModel. Manual `/models`, Alt+M and native `/model` unchanged.
- Tests: `tests/last-user-prompt.test.ts`, `tests/model-picker.test.ts`, `tests/model-picker-runtime.test.ts`, `tests/model-picker-layout.test.ts`; node --test focused22PASS before docs/help update. Full suite baseline has unrelated missing native /model pricing patch; do not claim full green. Final evidence recorded in delivery.
- UI help: `src/control-plane/ui.ts` and README hotkeys; ownership/compatibility in README continuity and docs ARCHITECTURE/TUI/TESTING. Existing Pi requires /reload; no live user session interrupted. No commits or remote operations.
