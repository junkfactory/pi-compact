# Changelog

## [0.9.1]

- Prefer the lowest-ranked model among equal-id picker entries


## [0.9.0]

- The `/pi-compact threshold` picker now offers presets in 5% steps from `95` down to `25` (15 choices) instead of the four fixed presets `90`, `75`, `40`, `25`; all previous choices remain on the grid. Off-grid percentages (any integer 1–99 outside the grid) still get their own `(requested)` entry when passed as the argument, and `reset` behavior is unchanged.

## [0.8.0]

- The `/pi-compact model` picker now shows each model's label next to its spec (e.g. `prov/mdl (preset · active)`), orders ranked models first, and demotes higher-ranked copies while typing so secondary copies rank after the primary in search results — matching pi's own `/model` ranking (pi 1.9.0 model metadata).
- Upgraded the pi SDK dependencies to 1.10.0 (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, transitive `pi-tui`); no API changes were needed.

## [0.7.0]

- A finished background summary now lands immediately when the agent is idle: pi-compact calls `ctx.compact()` right after the completion notice, so pi's `[compaction]` block appears at once instead of waiting for the next user message to trigger the next compaction check. A turn that is still streaming keeps landing the summary at its own post-run check, a trigger awaiting the in-flight summary still consumes the cache itself (no nested landing), and a failed or superseded request never triggers a landing.

## [0.6.0]

- Background compactions now report completion as soon as the summary request finishes (`pi-compact: background summary via <provider/model> (N → M tokens)`), instead of staying silent until the summary lands at the next compaction check. The notice fires once per compaction; landing adds no second notification next to pi's `[compaction]` block. The distinct `background …` wording keeps a later-discarded summary's notice from reading as a landed compaction; the inline path keeps the original `pi-compact: summary via …` text.

## [0.5.0]

- Bare `/pi-compact` now also shows pi's native compaction settings — `enabled`, `reserveTokens`, `keepRecentTokens`, and `modelOverrides`, each with its source — and the auto-compaction trigger percentage when the session model's context window is known.

## [0.4.0]

- New `/pi-compact threshold` subcommand: pick the auto-compaction trigger as a percentage of the session model's context window — the percentage counts context used, so `25` triggers once the context reaches 25% of the window (presets `90`, `75`, `40`, `25`, plus `reset`). Enter previews the resulting reserve tokens; Ctrl+S saves them as `compaction.modelOverrides["<provider>/<id>"].reserveTokens` in the global settings (`reset` clears the saved `reserveTokens`), which applies after `/reload` or a new session.
- Threshold compaction now runs in the background: pi-compact defers pi's blocking compaction and starts the summarizer request asynchronously, so the prompt that tripped the threshold is never blocked.
- The finished summary lands at the next compaction check, and entries appended while the request runs stay past the cut point and are kept verbatim — no context is lost, only (transiently) less compression. The `pi-compact: summary via ...` card now appears at landing time, next to pi's `[compaction]` block.
- Further threshold triggers while a request is in flight defer again; if the context still overflows, pi's built-in blocking overflow recovery compacts as before.
- Manual `/compact` and overflow recovery consume a ready summary instantly and await an in-flight one instead of starting a second request.
- Session shutdown or replacement aborts the background request; a failed request clears the cache so the next trigger falls back to blocking compaction.

## [0.3.1]

- Use readonly render signatures in remaining test fakes
- Upgrade pi-ai and pi-coding-agent to 1.7.0

## [0.3.0]

- The `/pi-compact model` and `/pi-compact thinking` pickers gain type-to-filter fuzzy search: typing narrows the list by matching on the model spec or effort level, Enter picks from the filtered list, and the highlighted selection is retained across query refinements and zero-match gaps. PageUp/PageDown still page the list, Ctrl+S persists the filtered selection to settings, and Escape cancels.

## [0.2.0]

- New `compaction.thinking` setting controls the summarizer's thinking effort (default `high`); `auto` follows the session's thinking level and `off` disables reasoning. Invalid values warn and are ignored.
- `/pi-compact thinking` opens a picker over the same effort levels (Esc keeps the current state); Enter applies for the session, Ctrl+S persists it to settings. Picking `off` permanently keeps `compaction.thinking: "off"` in settings — a session-only `off` reverts to the configured default on the next session. Bare `/pi-compact` shows the combined model, thinking, and prompt status, with settings warnings surfaced in the same message.
- The summary card records the resolved effort, rendered as e.g. `@ high effort`.
- Empty summaries are retried instead of falling back to pi's default compaction immediately.

## [0.1.0]

- Initial release: route every pi compaction (manual, threshold, overflow) to a model configured as `compaction.model` in settings, with an optional prompt override at `~/.pi/agent/extensions/pi-compact.md` and fallback to pi's default compaction on any failure.
- Successful compactions are verifiable: a dim `pi-compact: summary via <provider/model> (N → M tokens)` card is rendered under pi's `[compaction]` block and persisted as a custom session entry (plus an info notification for RPC clients), so the model that produced each summary stays visible across restarts and reloads.
- `/pi-compact` opens an interactive model picker (`model` subcommand) mirroring pi's model list, with an `off` entry and the active model marked; headless mode keeps text status. Enter applies for the session; Ctrl+S persists the choice to `compaction.model` in the global settings (Ctrl+S on `off` removes the setting).
- New `prompt` subcommand edits the prompt-override file in pi's built-in editor (Ctrl+G for the external `$EDITOR`), with starter template for missing files and blank-save warnings; `prompt reset` deletes the file to revert to the native prompt.
- Command arguments autocomplete (`model`, `prompt`, `off`).
