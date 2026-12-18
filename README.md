# pi-compact

A [Pi](https://pi.dev) extension that routes **every** compaction — automatic
threshold/overflow compaction and the native `/compact` command — to a
provider/model of your choice. The summary request is built with pi's own
native compaction prompt mechanics, so the output stays compatible with
everything pi expects. If anything goes wrong (model not found, provider
error, empty summary), pi-compact gets out of the way and pi's default
compaction runs instead.

You keep control over *who summarizes*; pi keeps control over *how*.

## Install

Add the package to the `packages` array in `~/.pi/agent/settings.json`:

```json
{
  "packages": ["git:github.com/junkfactory/pi-compact"]
}
```

Then restart pi, or run `/reload`.

## Configure

Point `compaction.model` at any model in pi's registry, written as
`"provider/modelId"`:

```json
{
  "compaction": {
    "model": "google/gemini-2.5-flash"
  }
}
```

- Global config lives in `~/.pi/agent/settings.json`.
- Project config lives in `<project>/.pi/settings.json` and overrides the
  global value.

Pi's other compaction fields — `enabled`, `reserveTokens`,
`keepRecentTokens`, `modelOverrides` — keep working untouched. pi-compact
only overrides **who summarizes**; it never re-implements cut-point
selection or token budgeting. With `compaction.model` unset, pi-compact stays
completely out of the way and pi's default compaction is used.

pi's auto-compaction trigger is an absolute token count, but
`/pi-compact threshold` expresses it as a percentage of the session model's
context window and converts:

```text
reserveTokens = (1 − pct/100) × contextWindow
```

A permanent choice writes that number to
`compaction.modelOverrides["<provider>/<id>"].reserveTokens` in
`~/.pi/agent/settings.json`, which takes precedence over the global
`compaction.reserveTokens`. The percentage counts context **used**, not context
left free: a threshold of `25` makes pi's auto-compaction fire once the
session's context reaches 25% of the window — about 250k tokens on a
1M-window model like `glm-5.3-flash`. In practice the trigger lands near, not
exactly at, the chosen percentage: pi compares against estimated context
tokens.

Editors validating against pi's settings `$schema` may flag the
extension-added `compaction.model` field as unknown. This is cosmetic — pi
preserves the field.

## Runtime override

The `/pi-compact` command reports the current status on its own; its
subcommands adjust the current session, and the picker can also
persist the choice to settings:

| Command | Effect |
| --- | --- |
| `/pi-compact` | Show a status display: the pi-compact model, thinking, and prompt lines, plus pi's native compaction settings — `enabled`, `reserveTokens`, `keepRecentTokens`, and `modelOverrides` — with each token setting annotated by its source (`pi default`, `global`, or `model override`) and, when the session model carries context-window metadata, the auto-compaction trigger as `~N% (auto-compaction fires when context exceeds X of Y tokens)`. Without that metadata the trigger reads `unknown (no model selected)` or `unknown (model has no context window metadata)` instead, and with compaction disabled it reads `inactive (auto-compaction is disabled…)`. |
| `/pi-compact model` | Open an interactive model picker (session-scoped models when set, otherwise every available model; the active one is marked with `(active)`, plus an `off` entry). The picker title shows the current status and the prompt-override line is notified above it; Esc/cancel keeps the current state. Without a TUI (e.g. RPC mode), it prints the same status as text instead. |
| `/pi-compact prompt` | Open the prompt-override file in pi's built-in editor (Ctrl+G inside it opens your external `$EDITOR`). Missing files are prefilled with a starter template; submit saves (creating directories as needed), Esc leaves the file untouched. A saved blank override is ignored with a warning — the native prompt runs. |
| `/pi-compact prompt reset` | Delete the prompt-override file; the native prompt runs from the next compaction. This is the clean way to revert. |
| `/pi-compact <provider/model>` | Override the compaction model for this session. The model is validated against the model registry. |
| `/pi-compact threshold [pct \| reset]` | Pick the point where pi's auto-compaction triggers, as a percentage of the session model's context window (presets in 5% steps from `95` down to `25`, plus `reset`); passing a percentage or `reset` (e.g. `/pi-compact threshold 40`) preselects it in the picker. The active preset is marked when the current `reserveTokens` comes from a per-model override, and the title shows the current trigger with its source. Enter previews the tokens that would be reserved; **Ctrl+S** writes them to `compaction.modelOverrides["<provider>/<id>"].reserveTokens` in the global settings (`reset` removes the saved `reserveTokens`, keeping other keys in the entry and dropping the entry when nothing else is left in it). A reset with nothing saved for the model says so and writes nothing. The saved value takes effect after `/reload` or a new session. Without a TUI it prints the current trigger as text. |
| `/pi-compact off` | Disable interception for this session; pi's default compaction runs. |

In the `model` and `thinking` pickers, **Enter** applies the selection for the
session only, **Ctrl+S** saves it to `compaction.model` / `compaction.thinking`
in the global `~/.pi/agent/settings.json` (Enter-style: applies immediately for
the current session too, and survives restarts; Ctrl+S on `off` removes
`compaction.model` from settings). A session override is reset on session start.

The `threshold` picker is the exception: **Enter** only previews the token
value (and says there is nothing to reset when no override is saved), and
**Ctrl+S** writes the setting, which takes effect after `/reload` or
a new session. A project `.pi/settings.json` `compaction` override for the same
model key takes precedence over the global settings file, so a Ctrl+S save can
be shadowed there.

`model`, `prompt`, `prompt reset`, and `off` autocomplete as command arguments. Settings edits
made by hand require `/reload`; Ctrl+S saves in the `model` and `thinking`
pickers apply instantly.

## Prompt override

The native base prompt can be replaced with your own instructions by placing
a markdown file at:

```text
~/.pi/agent/extensions/pi-compact.md
```

Its contents replace pi's native base prompt. The surrounding machinery is
always preserved: the `<conversation>` and `<previous-summary>` tags, the
summarization system prompt, and the `Additional focus:` suffix carrying
`customInstructions`.

If the file is absent, pi's native prompt is sent byte-for-byte. If it is
blank or unreadable, pi-compact warns and falls back to the native prompt.

Example override, tuned for a structured engineering summary:

```markdown
Summarize the conversation so work can continue seamlessly. Use these
sections:

- **Goals**: what the user is trying to achieve.
- **Decisions**: choices made and the reasons behind them.
- **Changes**: files created or modified, with paths.
- **State**: what works, what is verified, what is uncommitted.
- **Blockers**: open problems, errors, or pending user input.
- **Next steps**: the concrete actions that follow.

Reference file paths exactly. Prefer facts from tool output over recollection.
Omit conversational filler.
```

## Behavior & fallback

The `session_before_compact` hook fires for manual, threshold, and overflow
compaction alike. A successful interception leaves durable proof in the
transcript: a dim `pi-compact: summary via <provider/model> (N → M tokens)`
line rendered directly under pi's `[compaction]` block. `N` is the summarizer
request's total prompt size — input plus cached tokens. Cache-reporting
providers (OpenAI-style providers) report nearly all prompt tokens as cache
writes and leave `input` near zero, so the total counts the cached tokens in
instead of showing a misleading near-zero input. The line appends `; N cached`
when the provider reported cached tokens, with a `(R read / W written)`
breakout when both are nonzero: cache writes are billed at a premium, so the
split is cost-relevant. The line is stored as
a custom session entry, so it survives restarts, reloads, and tree navigation
— open any old session and you can still see which model produced each
summary. The info notification (for the TUI and RPC clients) fires when the
summary request completes — for a background compaction that is the moment it
finishes, not when it later lands — and fires once per compaction. When the
agent is idle at that moment, pi-compact prompts pi to run a compaction check
right away, so the `[compaction]` block appears immediately instead of waiting
for the next message to trigger one; a turn that is still streaming lands the
summary at its own post-run check as before.
The background wording says `background summary via …`, so a notice for a
summary that is later discarded (shutdown, restart, pi-compact turned off)
cannot be mistaken for a landed compaction. Failures of two kinds are retried
up to 3 attempts with 1s then 2s backoff (delays configurable via the
extension options for tests): errors thrown by the summary request, and
provider failures returned
as a response with `stopReason: "error"` — in both cases the provider's own
error text ends up in the warning. A truncated response (`stopReason:
"length"`) is never retried: partial text must not become a checkpoint. Any
of the following produces a warning notification and hands the turn back to
pi's default compaction:

- the configured model is unknown to the registry;
- the summary request throws, or the provider returns `stopReason: "error"`
  (after retries);
- the summary response is truncated (`stopReason: "length"`) — fails at once;
- the summary request attempts a tool call — fails at once;
- the summary comes back empty.

A user abort is silent — no warning, no fallback noise. Overflow recovery
still works for the same reason: a failed custom attempt simply returns
control to pi, which compacts with its own path.

Known deviation from pi's default compaction: for a split user-message span
pi produces two merged summaries (one for the prefix, one for the rest),
while pi-compact always produces a single summary over all summarized
messages.

Values are pi's natives, not reinventions:

- no custom `maxTokens` — the model's own output limit applies;
- `cacheRetention: "none"` for the summarization request;
- cut-point selection, `reserveTokens`, and `keepRecentTokens` remain pi's.

## Development

```bash
npm install
npm run check   # tsc --noEmit
npm test        # node --test via jiti
```

This repo uses [jj](https://jj-vcs.github.io/jj/) (colocated with git).
Commits follow conventional-commit prefixes (`feat:`, `fix:`, `docs:`,
`test:`, `chore:`, `refactor:`). Never push or release automatically.
