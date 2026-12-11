# Security model

## What this extension is

An **overlay**: it renders state (footer, context inspection, tasks) and never
intercepts, gates, confirms, or rewrites a tool call. It handles no `tool_call`
or `tool_result` event, ships no policy file, and holds no permission of its
own. Whatever a tool is allowed to do is Pi's decision (and any other installed
extension's), not this package's.

That is a deliberate reduction in surface area. Earlier versions were an
authorization layer — modes, path policy, credential denylists, pre-mutation
backups, remembered approvals, a bubblewrap sandbox. Cooperative in-process
policy that looks like a security boundary is worse than no boundary at all:
it invites trust it cannot earn. So it was removed rather than reassured about.

## Threat model

What this extension still helps with:

- **Context opacity** — not knowing what the model can see. `/context` shows
  sources, tool lists, token usage, system-prompt and payload hashes, and
  diffs, all redacted.
- **Unwanted context** — toggling a source off actually removes it from the
  assembled prompt, with verification (see below).
- **Spend visibility** — live OpenRouter balance and cost projection.

What it does **not** do, and must not be described as doing:

- It does not restrict which tools run, which paths are writable, or which
  commands execute. There is no mode, sandbox, denylist, or confirmation here.
- It does not defend against a malicious or compromised Pi process, extension,
  or model provider.
- It does not stop a hostile model from misleading you in prose.

## Trust boundaries

Everything runs inside Pi's Node process with the user's full privileges. The
extension reads session state and Pi's registry, spawns an editor on request,
and makes outbound HTTP calls (OpenRouter balance, SearxNG, llama-swap, local
Whisper / image services). Each of those is user-visible and none of them
changes what the agent may do.

## Verified excision (context toggles)

`/context toggle file:<path>` and `skill:<name>` remove a source from the
assembled system prompt and then **verify** the removal (`toggles.ts`). If
verification fails, the toggle is reverted and the user is warned: a source is
never displayed as disabled while it still reaches the provider. Prompt
templates are reported as `not toggleable` because Pi offers no honest exclusion
mechanism for them. `tool:<name>` genuinely removes the tool from the active
list via `pi.setActiveTools()`.

## Secret redaction and its limits

Deterministic regex redaction (`redaction.ts`) runs before context display,
before hashing, and before any diagnostic preview. Covered: private-key blocks,
JWTs, OpenAI/Anthropic/GitHub/AWS key formats, Authorization/Cookie headers,
bearer tokens, password assignments, `.env`-style secrets, generic credential
assignments. **Pattern matching cannot guarantee detection of every secret** —
an unrecognized format passes through. `/context full` prints this warning
before output. Do not treat redacted output as safe to publish.

## Fail-closed behavior that remains

Fail-closed here means "never show or act on garbage", not "block a tool":

| Failure | Result |
|---|---|
| Saved state malformed / unknown schema | Empty overlay defaults; nothing leaks into the UI |
| Scratchpad entry malformed / unknown schema | That entry ignored; newest valid one restored, or empty |
| Task entry malformed / unknown schema | Newest valid list restored from session or workspace |
| Tool-profiles file (`policy/profiles.json`) missing/invalid | Profiles unavailable; `/context profile` reports it, tool toggles unaffected |
| Source excision unverifiable | Source re-enabled and reported as enabled |
| Provider payload unobservable | Counts/hashes print `Unavailable`, never guessed |

The one policy-like mechanism left in the package is `alwaysDisabledTools` in
`policy/profiles.json`. It is not enforcement: it only decides which tools a
*profile loadout* enables, it never blocks a call, and an individual
`/context toggle tool:<name>` overrides it.

## What is and is not persisted

Persisted (in the Pi session file, via custom entries excluded from LLM context):

- Overlay state: source toggles and one content-free context snapshot
  (names/counts/hashes only).
- Command output entries (already-redacted display text).
- Diagnostic entries: a kind, a subject (tool name or target), and a timestamp.
- Scratchpad notes: exactly the text given to `/scratchpad add`, capped at 4000
  chars per note. This is user/model-authored working content, not redacted like
  system-prompt or provider-payload text — treat it like any other note content.
- The To-Do list, workload-timing ledger, and any active model swap.

Never persisted by this extension:

- Raw provider payloads, full system prompts, message histories, credentials, or
  any automatic context-capture files. Payloads are observed in memory, reduced
  to `{length, sha256}`, and discarded.

One deliberate, user-initiated exception: the `ctrl+alt+e` context editor writes
the **unredacted** session context to a temp file (mode 0600 in the system temp
dir) so nvim can edit it, and deletes it when the editor exits — including on
error. This only happens when the user presses `ctrl+alt+e`; nothing writes
context to disk automatically. The resulting override lives in process memory
only and is never appended to the session file.

## If you need real isolation

Run Pi itself inside an OS-level boundary: a container, a VM, a restricted Unix
user, or bubblewrap wrapping the whole process. Nothing in this extension
substitutes for that, and it should not be presented as if it does.
