# Pi Control Plane

![Pi extension](https://img.shields.io/badge/Pi-extension-8a2be2)
![Node](https://img.shields.io/badge/node-%E2%89%A522.6-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178c6?logo=typescript&logoColor=white)

An overlay extension for the [Pi coding agent](https://github.com/earendil-works/pi-mono). It makes visible things that are normally invisible while an agent works — what the model can see (context files, skills, tools, system prompt, token usage) and what it is spending.

**It is an overlay, not an enforcement layer.** The extension never intercepts, gates, prompts on, or rewrites a tool call. Tool permissions are entirely Pi's; no mode, policy, sandbox, or confirmation dialog is involved. What it does is render state: a footer, context inspection and editing, task and scratchpad persistence, model tooling, and diagnostics.

## Features

- **Context inspection and editing** — `/context` summaries, diffs, verified source toggles, tool profiles, exact token recounts, and an nvim context editor (`ctrl+alt+e`) / send preview (`alt+s`).
- **Model tooling** — typeahead `/models` picker (`alt+m`) with frecency, paging, and OpenRouter price badges; `/swap` temporary model switches that revert on a condition.
- **Persistent work state** — top-right To-Do overlay, `/task add`, and a `/scratchpad` that survives `/compact`.
- **Live usage** — footer with context %, OpenRouter balance, and live cost projection; per-turn timing ledger.
- **Prefill progress** — `Working NN%` while a llama-swap model processes a long prompt.
- **Diagnostics** — `alt+i` lists this session's overlay events (e.g. a bash command re-run as a background task).
- **Local-first tools** — `local_web_search` (SearxNG) and `transcribe_audio` (local Whisper).

## Quick start

Requirements: [Pi](https://github.com/earendil-works/pi-mono) and Node.js 22.6+ (tests run TypeScript directly).

```bash
git clone https://github.com/BocajBot/pi-control-plane.git
cd pi-control-plane
npm install
pi install "$PWD"
```

Then start `pi` and run `/context` to see what the model sees. Press `alt+h` for the hotkey cheat sheet.

Optional extras each feature uses if present: [SearxNG](https://github.com/searxng/searxng) on `127.0.0.1:8888` (web search), nvim or vim (context editor), llama-swap (exact token recounts and prefill progress), and a local Whisper service (`transcribe_audio`).

With a llama-swap model, the working indicator reports prefill progress
(`Working 42%`) drawn from llama-swap's own log stream. Set `LLAMA_SWAP_URL` when
llama-swap is not on a default port; otherwise `127.0.0.1:8080` and `:9292` are
probed once per session and the first that answers is reused.

## Contents

- [Installation](#installation)
- [Default behavior](#default-behavior)
- [Commands](#commands)
- [Hotkeys](#hotkeys)
- [Model picker](#model-picker-altm--models)
- [Temporary model swap](#temporary-model-swap-swap)
- [Web search](#web-search-local_web_search-tool) and [web access](#web-access-fetch_content--get_search_content--source_check)
- [What each file does](#what-each-file-does)
- [Current limitations](#current-limitations)
- [Development](#development)
- [Continuity contract](#continuity-contract--read-before-changing-pi)
- Docs: [Architecture](docs/ARCHITECTURE.md) · [Security](docs/SECURITY.md) · [TUI](docs/TUI.md) · [Testing](docs/TESTING.md)

## Installation

```bash
pi install /path/to/pi-control-plane
```

This adds the package to `~/.pi/agent/settings.json` (`packages` list). Nothing else is changed. To uninstall:

```bash
pi remove <path>   # the path as shown by: pi list
```

A backup of `settings.json` from before the first install exists at `~/.pi/agent/settings.json.bak.pre-control-plane-<timestamp>`.

## Default behavior

The extension holds no permissions and grants none. Every tool call is Pi's decision; this package only observes and renders.

Persisted state is display context only: source toggles and the previous `/context` snapshot. If a saved session's state is malformed or an unknown schema, restoration falls back to empty defaults and the overlay simply starts clean — a corrupted session can never gain or lose tool power through it.

The default footer keeps directory and usage visible:

```text
cwd /work/pi-control-plane
model-name
Context ~12.0% · OpenRouter $20.00 · Δ −$0.0021
```

The working directory is its own yellow row directly above the input editor, so
it stays visible at any footer width and at every terminal size (its tail is
kept: `…/project`). On narrow terminals the compact status row sheds the help
hint and cache rate, then credits, then context, so the loaded model stays
identifiable; only a model wider than the viewport is clipped. Context pressure
appears only when relevant. Attention text wraps on narrow terminals. In the
detailed footer the model aligns right and narrow stats are shortened rather
than dropping it. Edited context and active extension statuses remain visible;
`LSP Inactive` moves to details. Native Pi tool progress and approval dialogs
are unchanged.

Multi-step work appears in a noncapturing task overlay at the top-right. Open
tasks use hollow bullets. Completing a task removes it from the live list and
writes `Task [id] - description has completed.` into the conversation. Updates
repaint immediately, and workspace-scoped state lets new Pi sessions and
windows resume the same unfinished list. Use `/task clear` (alias
`/todo-clear`) to remove all tasks immediately and persist an empty list,
without starting a new session. This is
separate from the model's `todo clear` operation, which only removes legacy
completed tasks.

Use `/control-ui details` for full path, branch, session name, model/effort,
sent/received tokens, cache usage, cost, context counts, live draft counters,
and the workload timer (`time 4m 12s · 9 turns`).
Use `/control-ui minimal` to return; `/control-ui timing` shows the workload ledger: the last turn (time to first text +
total), cumulative model time across turns (count, total, average, slowest), and recent turn durations — the time the
model spends working between prompts. The ledger is persisted as its own
session entry, so a resumed session keeps its totals. This display preference lasts for this
extension instance; it changes no permissions or model settings.

Context warnings begin at 75%, urgent at 90%. Exact counts describe the last
request; estimates retain `~` and an explicit label. Detailed draft counts are
estimates (about four characters per token); added context uses the prospective
count when available, then the last request, then Pi's estimate. Unknown counts
remain unknown. `/context` and `/effort` retain their controls.

See [TUI design](docs/TUI.md) for hierarchy, disclosure and state examples.

## Commands

### `/context` — what does the model actually see?

- `/context` — redacted summary: provider, model, token usage, message counts, context files, skills, prompt templates, active tools, system-prompt hash, provider-payload hash. Values the extension cannot observe print as `Unavailable`, never guessed.
- `/context diff` — what changed since the last `/context` or `/context full` (sources, tools, skills, model, tokens, hashes). The first run establishes the baseline.
- `/context full` — detailed view including the redacted system prompt (size-limited, truncation marked). Prints a warning first: redaction is pattern-based and cannot guarantee every secret is caught.
- `/context sources` — every prompt source with its toggle status: `enabled`, `disabled`, or `not toggleable`.
- `/context restore` — remove the `ctrl+alt+e` context override (see the context editor section below).
- `/context recount` — re-count the last provider request with the model's own tokenizer (via llama-swap) and compare against pi's estimate. The same count feeds the footer's context segment automatically after every request.

The exact count also drives context-fullness warnings: a warning notification at 75% of the window and an error-level one at 90%, each fired once until usage drops back below 75% (e.g. after `/compact`). This matters because pi's built-in auto-compaction watches its own estimate, which can be off by a large margin (46% observed) — the control plane warns from the accurate number so you can `/compact` before the window actually overflows.
- `/context profile [name]` — tool profiles: named loadouts that enable exactly the listed tools and toggle everything else off (big context savings when many extensions are installed — e.g. `minimal` cut 19 of 26 tools in testing). No argument lists profiles and marks the active one; `all` re-enables everything *except* `policy/profiles.json`'s `alwaysDisabledTools` (see below) — `all` has never meant "literally every tool, no matter what" since that field was added. Ships with `minimal` (core coding + web search and URL fetch) and `reading` (read tools, including web search and URL fetch). Define your own in `policy/profiles.json` — or just ask pi to "create a context profile for X": the bundled `create-context-profile` skill walks it through the schema, validation, and `/reload`. Applied profiles persist with the session like any toggle.
- **`alwaysDisabledTools`** (`policy/profiles.json`, top-level, alongside `profiles`/`defaultProfile`): tools forced off every time *any* profile is applied — including `all` — regardless of which one. This is not another profile; it is a hard denylist layered on top of whichever allowlist a profile computes, specifically for when two installed extensions do the same job and you want exactly one of them reachable no matter which profile gets picked later. Ships with `["web_search"]`: `pi-web-access`, if installed, registers a tool of that exact name, and this package's own `local_web_search` (see below) is the local/free alternative — both being active at once means the model has to guess between two tools for one job, and Pi's tool registry has no picker to help it the way command-name collisions get one (see the `local_web_search` section for why that matters). A tool individually re-enabled afterward with `/context toggle tool:<name>` stays that way for the session — this only guards *bulk* profile application, never a deliberate single-tool override. Restored sessions are never touched by it; only fresh ones.
- `/context toggle <name>` — turn a source on or off for subsequent turns:
  - `tool:<name>` — genuinely removed from the model's tool list.
  - `file:<path>` — the file's content is excised from the system prompt each turn, **with verification**. If the excision cannot be verified, the toggle is reverted and you are warned — a source is never shown as disabled while it still reaches the provider.
  - `skill:<name>` — same verified-excision approach for the skills section.
  - `template:<name>` — not toggleable (Pi provides no honest way to exclude these); shown for visibility only.

When context usage passes 75%, `/context` reminds you that Pi's built-in `/compact` summarizes old context and `/new` starts a fresh session. The control plane does not reimplement compaction.

### `/scratchpad` — structured working notes that survive `/compact`

- `/scratchpad` — list current notes (id, timestamp, text).
- `/scratchpad add <text>` — add a note.
- `/scratchpad remove <id>` — remove one note.
- `/scratchpad clear` — remove all notes (asks to confirm; `force` skips the dialog).

Persisted as its own session entry, the same way control-plane state is: excluded from LLM context, untouched by `/compact` (which only summarizes messages), and injected into the system prompt every turn so the model can actually see and use its own notes across a compaction that would otherwise have wiped that context. The control plane never writes, edits, or summarizes a note's text itself — it only stores what it is told and shows back what is there.

## Hotkeys

| Key | Action |
|---|---|
| `alt+o` | Toggle a live **bash output** widget above the editor: the tail of the running (or last) bash call, with elapsed time and running/done/failed status. Hidden by default and never written to the transcript; output is captured even while hidden, so pressing `alt+o` mid-command shows what has already printed |
| `ctrl+alt+b` `ctrl+alt+b` | Move the running bash command to a **background task** (pi-background-tasks). Pi has no per-tool-call detach, so this aborts the foreground call — and with it the agent turn — and **re-runs the command from the beginning** as a task; side effects it already performed happen again. The first press only prints the warning, the second acts. Output then goes to the task log (`/logs <id>`), and the widget shows `background` |
| `alt+c` | Toggle a context-preview widget above the editor |
| `ctrl+alt+e` | Open the session context in **nvim** to view and edit it |
| `alt+s` | **Send preview**: everything the next message will send — system prompt (with the auto-appended scratchpad/To-Do blocks shown read-only), full history, and your unsent draft — in nvim, editable |
| `ctrl+alt+t` | Tool-profile picker: modal with profile names in a left column (1/5 width) and, on the right, the selected profile's description over its tool list. ↑/↓ or j/k select, **enter** applies for this session only, **space** also saves it as the default for new sessions (written to `policy/profiles.json` as `defaultProfile`), esc closes; `*` marks the active profile, `(default)` the default one |
| `ctrl+alt+r` | Reload Pi resources (same as `/reload`); refuses while Pi is busy |
| `ctrl+alt+u` | Jump to Last User Prompt in fullscreen transcript (also `/last-prompt`); pauses output following |
| `alt+m` | Model picker: typeahead with ↑↓ move, **PgUp/PgDn page**, enter select, **Ctrl+s select + save default**, esc close (also `/models`; `/models <query>` switches directly) |
| `alt+i` | Diagnostics panel: a centered modal listing this session's overlay events (e.g. bash commands re-run as background tasks) |
| `alt+h` | Hotkey cheat sheet as a centered modal (any key closes; `/hotkeys` lists everything) |

`alt+s` is `ctrl+alt+e` plus two things: lines prefixed `#> ` show the scratchpad and To-Do blocks exactly as they will be appended to the system prompt (read-only — edits to them are ignored), and a `DRAFT` section holds your unsent message — editing it rewrites the input box on save. Context edits behave identically to `ctrl+alt+e` (override, `Context edited`, `/context restore`).

### The context editor (`ctrl+alt+e`)

`ctrl+alt+e` suspends the TUI and opens the current session context — the system prompt plus every message the model would receive — in nvim (falls back to vim). Each message sits under a marker line; edit the text, delete whole message sections to remove them, `:wq` to apply, `:q!` to cancel.

- Edits become an **override for future turns in this session**: the model sees your edited history instead of the original. The session file is never rewritten — the chat scrollback still shows what really happened.
- Tool calls, tool results, thinking, and images appear as `[non-text: …]` placeholders and are preserved exactly; only text is editable. (Deleting one half of a tool call/result pair can make the provider reject the request — if that happens, `ctrl+alt+e` again or restore.)
- `/context restore` removes the override. The footer shows `Context edited` while one is active.
- The override lives in memory only: it does not survive quitting, `/reload`, or compaction (compaction invalidates it with a notification, since the conversation no longer lines up).
- Malformed edits (broken markers, missing system-prompt section) are rejected whole — nothing half-applies.

## Model picker (`alt+m` / `/models`)

A typeahead model picker built entirely on public extension APIs — the isolated replacement for the retired `bin/patch-pi-model-page-nav.mjs`, which patched minified anchors inside pi's bundle and broke on every `pi update`. Paged navigation (PageUp/PageDown jump 15 models — the exact feature the patch existed for) is implemented via `SelectList.setSelectedIndex`, so it survives updates by construction. OpenRouter rows retain Pi's input/output price badge (`$input/$output per Mtok`, with `+` for tiered pricing).

- `alt+m` or `/models` — the picker, on demand. Type to filter (substring), ↑↓ move, PgUp/PgDn page, enter selects for this session, **Ctrl+s selects and saves as the global default**, esc closes. **Tab cycles the sort** (frecency → name → price → provider → publisher; `sortModelsBy`): name is plain `provider/model` alphabetical, price is cheapest-input-first with unpriced models last, provider groups by registry provider, publisher groups by upstream publisher (`publisherOf`: first `publisher/model` segment of the id, stealth `~` prefix stripped, provider fallback for local ids), and the highlighted model is kept across a cycle. The model-ref column grows with the longest visible ref (up to 80 chars, `PRIMARY_COLUMN_LAYOUT`), so full `provider/model` references are not truncated when a description column is shown; on narrow terminals the column shrinks with the viewport.
- At interactive startup the picker appears only without a saved `defaultProvider` + `defaultModel` pair (frecency-ordered: most-used-recently first, local models leading while history is cold, usage tracked in `~/.pi/agent/model-usage.json`); esc at launch quits pi — no model chosen, no session. Disable the startup dialog with `"modelPicker": false` in `~/.pi/agent/settings.json` (usage tracking continues either way).
- `/models <query>` (any mode, incl. RPC/print) — switch directly; exact `provider/model` wins, then unique substring match; ambiguous queries list their matches instead of guessing.
- `pi.setModel` switches for this session only (including `/models <query>`). Ctrl+s explicitly saves `defaultProvider` and `defaultModel` through Pi's exported `SettingsManager`, preserving unrelated settings and thinking defaults. Success is reported only after the write finishes; a failed switch never saves, and a failed save reports that the model is session-only. Project settings and CLI overrides still take precedence over global defaults.

Native `/model` retains its own selector. Its installed-runtime scoped
OpenRouter pricing repair is documented in the
[continuity contract](#continuity-contract--read-before-changing-pi) below.

## Jump to Last User Prompt (`/last-prompt`)

`/last-prompt` or `ctrl+alt+u` scrolls directly to the latest rendered user prompt
in fullscreen mode, from any transcript position. It distinguishes user prompts
from assistant output, handles wrapped text and skill prompts, and pauses output
following so streaming does not pull the view back down. `ctrl+end` resumes
following output. Editor text and session state are unchanged. Empty transcripts
and unsupported layouts show a notice instead of moving the viewport.

The extension uses a guarded Pi 1.4 fullscreen-layout adapter because Pi has no
public API for targeting a transcript message. Recheck compatibility after Pi
updates; no installed bundle files are patched. Reload resources with `/reload`
to load the new extension in an existing Pi process.

## Temporary model swap (`/swap`)

Switch to another model for a while — because a long unattended job should run
on a cheaper model until a budget threshold trips, or you want a stronger model
only for the next few prompts — and revert automatically:

- `/swap <model> until <free-text condition>` — the condition is judged by the
  **trusted evaluator**: the saved global default model (Ctrl+s in `/models`);
  falls back to the current session model if no default is saved. The evaluator
  never sees the conversation — it receives only the condition text plus
  ground-truth facts the control plane measured itself: elapsed time, prompts
  completed since the swap started, OpenRouter balance now vs. at swap start
  (from the live credit tracker), and the latest user message. It must answer
  MET or NOT MET; anything else is discarded and retried at the next check,
  never guessed. Example: `/swap anthropic/claude-haiku until openrouter
  balance drops by $5`.
- `/swap <model> for <N> prompts` — reverts after N user turns. Deterministic:
  no evaluator call.
- `/swap <model> for <N> minutes` — reverts after a deadline. Deterministic:
  no evaluator call. The deadline is checked while idle too, so it fires even
  if you never send another prompt.
- `/swap status` — the active swap, its condition, and progress.
- `/swap cancel` — revert to the original model now.

Checking cadence: at every turn end and on a 20-second timer while idle, so
the swap happens at the first turn boundary after the condition is met — never
mid-stream. The swap is applied immediately with `pi.setModel` (session-only,
exactly like `/models`); the status line gains a `⇄ <model> (<condition>)`
segment while it is active.

Lifecycle rules:

- State is a session entry (same persistence pattern as the rest of the overlay's state), so the swap
  survives quit/reload: on restore it re-arms, and if the deadline elapsed
  while the session was closed it reverts immediately.
- Manually changing the model (`/model`, `/models`, `alt+m`, model cycling)
  cancels the swap without touching your new choice — you picked a different
  model on purpose. The extension's own switch/revert does not trigger this.
- If reverting fails (provider auth gone, model unavailable), the swap is
  dropped and you are told to switch manually — the state never claims to be
  active while the model is not swapped.
- Evaluator failures (unreachable evaluator, no auth) notify once and keep
  retrying on later checks; the swap stays armed.

The evaluator call is made directly from the extension via the provider's
`streamSimple` with the registry-resolved API key, so local models
(llama-swap) work as evaluators without any cloud key.

## Web search (`local_web_search` tool)

Registered directly by this package (no separate extension needed): searches the user's local searxng instance rather than a paid API. Read-only: it never mutates anything. Targets `http://127.0.0.1:8888` by default; override with the `PI_CONTROL_PLANE_SEARXNG_URL` environment variable if searxng runs elsewhere. If `typebox` (the parameter-schema library) is not resolvable in the current environment, the tool is silently not registered rather than failing extension load — same fallback pattern already used for the Pi SDK imports themselves.

**Named `local_web_search`, not the more obvious `web_search`:** if you also have `pi-web-access` (or any other extension shipping a tool literally named `web_search`) installed, Pi's tool registry is a flat last-registered-wins map — there is no collision error and no picker the way colliding *command* names get one. A same-named tool from an extension that loads later in `packages` (`~/.pi/agent/settings.json`) would silently and completely replace this one; the model would never see it again, with no warning anywhere. Check `pi list` and grep for `registerTool` in anything else you install before assuming a new tool this package adds is actually reaching the model.

## Web access (`fetch_content` / `get_search_content` / `source_check`)

pi-web-access's non-search tools provide what `local_web_search` deliberately does not: URL reading. `fetch_content` turns URLs (web pages, GitHub repos/PRs/issues, YouTube, PDFs) into readable markdown or text; `get_search_content` retrieves cached search results; `source_check` verifies sourcing. All three are read-only — they write nothing. `minimal` and `reading` ship with `local_web_search` + `fetch_content` enabled; the other two stay off by default (enable with `/context toggle tool:source_check` or a custom profile).

One nuance the classification covers: `fetch_content` also accepts **local files** (a video or image path to analyze). A scheme-less `url` (or a `file://` one) is treated as a filesystem path target, so those reads go through the same canonicalization and credential-deny checks as the `read` tool — `fetch_content` with `url: ~/.env` is blocked in Auto exactly like `read` would be. Scheme-qualified remote URLs are not filesystem paths and get no path checks — fetching a remote page is the whole point.

## Example workflow

```text
/context                 # what is the model seeing right now?
/context toggle skill:some-skill
/compact                 # pi's own compaction, once the window is tight
```

The extension reports and edits context; it does not decide what tools may do.

## What each file does

| File | What it is |
|---|---|
| `extensions/control-plane.ts` | The extension entry point Pi loads. Pure wiring: registers commands, hotkeys, event hooks. The logic lives in `src/`. |
| `src/control-plane/types.ts` | Shared type definitions and constants (state shape, entry types). |
| `src/control-plane/state.ts` | Defaults, validation, and restoration of saved overlay state (source toggles, previous snapshot). Malformed entries fall back to empty defaults. |
| `src/control-plane/redaction.ts` | Pattern-based secret redaction applied before any context is displayed or hashed. |
| `src/control-plane/context-snapshot.ts` | Builds the content-free context snapshot (names, counts, hashes — never raw content). |
| `src/control-plane/context-diff.ts` | Compares two snapshots for `/context diff`. |
| `src/control-plane/toggles.ts` | Verified excision of toggled-off sources from the system prompt. |
| `src/control-plane/scratchpad.ts` | Structured working notes: validation, persistence/restoration, and rendering. Same patterns as `state.ts`, applied to its own entry type. |
| `src/control-plane/model-picker.ts` | Pure model-picker logic: frecency ordering, usage IO, substring filtering, page-jump math, key classification. Wiring (SelectList modal, startup handler, `/models`, `alt+m`) lives in `extensions/model-picker.ts`. |
| `src/control-plane/model-swap.ts` | Temporary model swap: `/swap` argument parsing, strict state validation/restoration, deterministic condition math (prompts, minutes), the trusted-evaluator prompt/reply contract, and status rendering. Wiring (`pi.setModel`, hooks, timer, evaluator call) lives in `extensions/control-plane.ts`. |
| `src/control-plane/turn-timing.ts` | Workload timing ledger: per-turn records (TTFT + total), cumulative totals, strict validation, compaction-safe restoration, footer and summary rendering. |
| `src/control-plane/todo.ts` / `todo-store.ts` | To-Do state, overlay rendering, and workspace-scoped persistence. |
| `src/control-plane/bash-stream.ts` | Bounded live bash-output capture and its widget renderer. |
| `src/control-plane/websearch.ts` | Pure searxng client (injected fetch): URL building, response parsing, result formatting. No Pi imports. |
| `src/control-plane/prefill-progress.ts` | Pure llama.cpp log parsing: incremental "prompt processing … progress = X.XX" extraction, `Working NN%` formatting, and the llama-swap base-URL candidates. Wiring (log stream, `setWorkingMessage`) lives in `extensions/prefill-progress.ts`. |
| `src/control-plane/commands.ts` | Argument parsing for every command (so bad input handling is testable). |
| `src/control-plane/ui.ts` | All text formatting: status line, summaries, context blocks, panels. |
| `policy/profiles.json` | Tool profiles (named loadouts) and `alwaysDisabledTools`. No permission rules: a profile only sets which tools are active. |
| `tests/` | Unit and harness tests. Run with `npm test`. |
| `docs/` | Architecture, security model, TUI, and testing guides. |
| `IMPLEMENTATION-PROMPT.md` | The specification the first milestone was built from (historical; it describes the since-removed enforcement layer). |

## Pi built-ins worth knowing alongside this

- `/compact` — summarize older context to free the window (the control plane points at this, it does not replace it)
- `/new` or `/clear` — fresh session (`/clear` is this extension's alias)
- `/hotkeys` — list active keybindings
- `/model` — Pi native selector with scoped OpenRouter price recovery; this package's `/models` + `alt+m` are typeahead alternative with paging
- `/reload` — reload extensions after editing this repo

## Current limitations

- Chat-visible command output renders in interactive (TUI) mode only; in RPC/print modes command results surface as notifications where possible.
- Provider-payload length/hash appear only after the first LLM call of a session (the payload must be observed to be measured).
- Secret redaction is pattern-based: it reduces risk, it does not guarantee detection of every secret.
- `local_web_search` depends on a local searxng instance being reachable; if it is not, the tool returns a clear error string to the model rather than throwing, but there is no fallback search source (deliberately not a paid API — see `docs/ARCHITECTURE.md`).
- Tool-name collisions across extensions are silent (last-registered-wins, no error) — unlike command-name collisions, which Pi disambiguates automatically. Verify with `pi list` + a grep for `registerTool` before assuming a newly added tool is actually reaching the model, especially after installing another extension.
- Live behavior is validated headlessly by `node tests/smoke/rpc-smoke.mjs` (13 checks over pi's RPC mode against llama-swap); only TUI rendering of dialogs/widget and terminal hotkey delivery still need a human check. See `docs/TESTING.md`.

## Development

```bash
npm install     # installs the typebox peer dependency
npm test        # Node built-in test runner
npm run patch-pi -- --check   # verify the installed-Pi /model pricing patch
/reload         # inside pi, after editing extension code
```

Before changing behavior, read the continuity contract below and
[`AGENTS.md`](AGENTS.md).

## Additions restored 2026-09-14 (overlay only, no harness)

Cherry-picked from branch `harness-refactor-2026-09-14` without `pi-harness`:

- `transcribe_audio` tool (local whisper; `bin/transcribe-voicemail.ts`; "voicemail" profile)
- `generate_image` tool (2026-09-21: local Qwen-Image-2.1 via stable-diffusion.cpp `sd-server`
  behind llama-swap as `qwen-image`; `src/control-plane/imagegen.ts`; env
  `PI_CONTROL_PLANE_IMAGEGEN_URL` / `_MODEL` override the loopback target)
- `/effort` for the thinking level

The enforcement layer that originally shipped alongside these (modes,
tool-policy gating, read-before-edit, backup-before-edit, bwrap sandboxing,
remembered rules, thinking budget, keybind consent) has been removed: this
package is an overlay and never intercepts tool calls.

## Continuity contract — read before changing Pi

This repository is working record for custom Pi behavior. Preserve every item
below unless user explicitly asks to remove or replace it. Read this section,
relevant source, tests, and `docs/` before changing Pi behavior.

### Custom surfaces

- **Control plane (overlay only):** `/context` exposes and controls injected
  context, tool profiles, exact recounting, and edited-context restoration.
  `/control-ui` selects minimal, details, or timing views. `/effort` sets the
  thinking level. The extension must never register a `tool_call` handler that
  returns a decision, rewrite a tool call's input, or add a mode/phase/
  autonomy/policy/sandbox/keybind-consent surface back — that whole layer was
  deliberately removed and `/mode`, `/bwrap`, `/harness-rules`,
  `/harness-thinking-budget`, and `/control-keys` no longer exist.
- **Persistent work state:** `/task add <text>` appends to the persistent task
  list, refreshes the overlay, and injects a model-visible update into the
  current session (steered into a running turn; otherwise included on the next
  turn without starting generation; never a request to duplicate the task).
  `/scratchpad` survives compaction and remains
  injected. `todo` creates visible tasks. Open tasks stay in a noncapturing
  top-right widget; `done` removes task state and writes `Task [id] -
  description has completed.` into transcript. `/task clear` (alias
  `/todo-clear`) removes all tasks (including unfinished ones) without
  completion entries. `/clear` aliases Pi `/new`.
- **Custom model surface:** `/models` and `alt+m` provide typeahead, frecency,
  direct model references, PageUp/PageDown navigation, Ctrl+s to select and
  save the highlighted model as the global default, and OpenRouter
  input/output price badges. Native `/model` also keeps OpenRouter price badges
  for both all and scoped lists.
- **Prompt navigation:** `/last-prompt` and `ctrl+alt+u`, owned by
  `extensions/last-user-prompt.ts` and `src/control-plane/last-user-prompt.ts`,
  target the latest rendered user/skill prompt in fullscreen mode. Preserve
  editor/session content and pause output following. Native previous/next
  prompt navigation also includes assistant messages; it is not a substitute.
  Startup model picker stays closed when native agent settings contain a saved
  default pair; `/models` and `alt+m` remain available on demand.
- **Temporary model swap:** `/swap <model> until <condition>` (or `for <N>
  prompts|minutes`) switches the session to another model immediately and
  reverts to the original when the condition is met — checked at turn
  boundaries and on a 20s idle timer. Free-text conditions are judged by the
  saved global default model (the trusted evaluator) fed ground-truth facts
  measured by the control plane; `/swap status` and `/swap cancel` manage it;
  a manual model change cancels an active swap; state persists with the
  session.
- **Native `/model` patch:** the installed Pi's source and executable bundle
  (located by [`scripts/pi-dist.mjs`](scripts/pi-dist.mjs): `$PI_CODING_AGENT_DIST`,
  else the managed install `~/.pi/agent/install/releases/<current-version>/…/dist`,
  else a legacy global npm prefix) restore cached OpenRouter catalog costs after
  scoped-model refresh. Verified on Pi 0.86.1. `pi update` installs a new
  release directory, which drops this patch. It is applied by
  [`scripts/patch-pi-model-selector.mjs`](scripts/patch-pi-model-selector.mjs)
  (`npm run patch-pi`; `--check` reports without writing): anchored
  replacements, idempotent, aborts without writing if an anchor is not unique,
  computes the `config.js` import path from the target file's location, and
  discovers the bundle's minified fs/path aliases from its own imports. Never
  hand-edit these files (a hand edit once wrote the import one directory
  short). [`tests/native-model-pricing.test.ts`](tests/native-model-pricing.test.ts)
  imports the patched module, runs the script in `--check` mode, and greps
  both artifacts; it fails when either loses the patch.
- **Custom tools:** `local_web_search` uses local SearxNG; `transcribe_audio`
  uses local Whisper service sequentially; `generate_image` renders or edits
  PNGs through llama-swap's `qwen-image` (sd-server, Qwen-Image-2.1) and is
  mutate-classified with `write` semantics because it writes `path`; `todo`
  owns task state. Tool names
  are part of model-visible API. Do not add a second `todo` or collide with
  another extension's tool name.
- **TUI and live usage:** cyberpunk theme supplies readable editor/Working
  state, a yellow cwd row above the editor, and a status row that keeps its
  colour on stock themes (the yellow model name and balance delta fall back to
  stock `warning`/`accent` roles when a theme defines no extension tokens); the
  To-Do widget and open-task
  bullets use stock token fallbacks because Pi 1.4 rejects extension-only theme
  tokens. Visible footer credits, live OpenRouter cost projection, context
  counts, timing, diagnostics, and active-tool header remain. The status row
  leads with the model name and heat-ramped thinking level (see TUI.md).
- **Prefill progress:** `extensions/prefill-progress.ts` tails llama-swap's log
  stream and shows `Working NN%` during prompt processing, restoring the plain
  working message when generation starts. It must resolve the base URL from
  `LLAMA_SWAP_URL` or the `8080`/`9292` candidates — a single hardcoded port
  silently produced no progress on hosts that listen elsewhere.
- **Session UX:** `ctrl+alt+e` edits context in nvim, `alt+s` previews next send,
  `alt+c` toggles context preview, `ctrl+alt+t` picks tool profiles,
  `ctrl+alt+r` reloads when idle, `alt+i` opens diagnostics, `alt+h` opens
  hotkey help, `alt+o` toggles the live bash output widget. `alt+d` remains Pi
  editor delete-word-forward and `alt+b`/`alt+f` remain Pi cursor word
  left/right (built-in since 0.86); this extension must not claim them.

### Preservation rules

- Preserve overlay-only behavior: no tool-call interception, gating, or
  rewriting. Preserve fail-closed malformed-state handling: an unreadable or
  unknown-schema session entry falls back to empty defaults instead of leaking
  garbage into the UI.
- Preserve both model pickers: `/models` is extension-owned; `/model` is
  native Pi with installed-runtime price repair. A fix to one does not repair
  the other.
- Preserve the swap trust boundary: a free-text condition is judged only by
  the saved global default model from ground-truth facts — never by the
  swapped-to model, the working session model, or any model-supplied claim.
  A non-verdict evaluator reply is retried, never guessed. Reverts go only to
  the captured `originalModel`.
- Preserve task persistence, wrapping, overlay placement, completion removal,
  and completion transcript entries together. Do not reintroduce completed
  task rows or a duplicate task tool.
- Preserve live credit updates from completed OpenRouter responses; do not
  defer balance changes until next prompt. The cost projection floor
  (`baseline - reportedCost`) assumes balance only falls, so a snapshot above
  the baseline is treated as an account top-up and rebaselines the projection
  while a cost is being projected.
- Preserve user-local configuration and unrelated dirty files. Never print or
  persist OpenRouter keys, provider credentials, or raw sensitive context.

### Change and documentation protocol

1. Map affected command, tool, event handler, persistence entry, and TUI
   surface before editing. Keep extension source, tests, and installed-runtime
   patches distinct.
2. Add or update regression coverage for changed behavior. For native `/model`,
   run `npm run patch-pi` then `node --test tests/native-model-pricing.test.ts`
   after every Pi update.
3. Update this continuity contract when feature inventory, ownership,
   preservation rule, user-visible behavior, or native-runtime path changes.
   Update command details here, `docs/ARCHITECTURE.md` for data flow/security,
   `docs/TUI.md` for rendering, and `docs/TESTING.md` for validation coverage.
4. Run focused tests, `git diff --check`, then applicable full tests. Record
   failed checks exactly; never claim behavior verified from source inspection
   alone.
