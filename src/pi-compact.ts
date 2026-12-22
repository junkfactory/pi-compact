import type { EntryRenderer, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Text, type SelectItem } from "@earendil-works/pi-tui";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { formatCardTokens, registerCompactionHook, resolveModel, SUMMARY_ENTRY_TYPE, type SummaryCardData } from "./compaction.js";
import { pickerLabel, pickModel, sortByRank, type PickerEntry } from "./picker.js";
import { loadPromptOverride, PROMPT_OVERRIDE_PATH } from "./prompt.js";
import { readConfig, THINKING_LEVELS } from "./settings.js";
import { saveCompactionModelOverride, savePermanentSetting } from "./settings-write.js";
import { buildStatusLines } from "./status.js";
import {
	buildThresholdItems,
	computeReserveTokens,
	parseThresholdArg,
	RESET_ITEM,
	resolveCurrentReserveTokens,
	THRESHOLD_PRESETS,
} from "./threshold.js";

type NotifyLevel = "info" | "warning" | "error";

/**
 * Durable transcript card: rendered right under pi's `[compaction]` block for
 * every summary pi-compact produced, and persisted in the session file.
 */
const summaryCardRenderer: EntryRenderer<SummaryCardData> = (entry, _options, theme) => {
	const data = entry.data;
	if (!data?.model) return undefined;
	const effort = data.thinking && data.thinking !== "off" ? ` @ ${data.thinking} effort` : "";
	const tokens = formatCardTokens(data.usage);
	return new Text(theme.fg("dim", `pi-compact: summary via ${data.model}${effort}${tokens ? ` ${tokens}` : ""}`));
};

const OFF_ITEM = "off";
const OFF_LABEL = "off — pi default compaction";
const PROMPT_EDITOR_TITLE = "pi-compact prompt override";
const PROMPT_TEMPLATE =
	"<!-- pi-compact prompt override.\n" +
	"     Replaces pi's native compaction prompt entirely for the configured model.\n" +
	"     Saving an empty file falls back to the native prompt (a warning notifies you). -->\n\n";

/**
 * Model specs offered by the picker: session-scoped models when the session has
 * scoping (mirrors pi's built-in /model picker), otherwise every available model.
 */
type PickerModel = { provider: string; id: string; label?: string; rank?: number };

function pickerModelEntries(ctx: { scopedModels: readonly { model: PickerModel }[]; modelRegistry: { getAvailable(): PickerModel[] } }): PickerEntry[] {
	const models = ctx.scopedModels.length > 0 ? ctx.scopedModels.map((scoped) => scoped.model) : ctx.modelRegistry.getAvailable();
	const byValue = new Map<string, PickerEntry>();
	for (const model of models) {
		const value = `${model.provider}/${model.id}`;
		const current = byValue.get(value);
		const rank = model.rank ?? Number.MAX_SAFE_INTEGER;
		const currentRank = current?.rank ?? Number.MAX_SAFE_INTEGER;
		if (current === undefined || rank < currentRank) {
			byValue.set(value, { value, label: value, modelLabel: model.label, rank: model.rank });
		}
	}
	return [...byValue.values()];
}

/**
 * pi-compact entry point.
 *
 * The hook intercepts compaction; this extension adds a `/pi-compact` command
 * to pick the session model, edit the prompt override, and disable interception.
 */
export default function (
	pi: ExtensionAPI,
	opts?: { promptOverridePath?: string; retryDelaysMs?: number[]; agentDir?: string },
) {
	// Session runtime override: undefined = follow settings compaction.model,
	// "" = off (pi's default compaction), otherwise "provider/modelId".
	let runtimeModel: string | undefined;
	// Session runtime thinking: undefined = follow settings compaction.thinking
	// (default high), "" = off (no reasoning), otherwise a thinking level.
	let runtimeThinking: string | undefined;
	const promptPath = opts?.promptOverridePath ?? PROMPT_OVERRIDE_PATH;
	const agentDir = opts?.agentDir ?? getAgentDir();

	const resetCompactionState = registerCompactionHook(pi, () => runtimeModel, {
		promptOverridePath: promptPath,
		retryDelaysMs: opts?.retryDelaysMs,
		getRuntimeThinking: () => runtimeThinking,
	});

	pi.on("session_start", () => {
		runtimeModel = undefined;
		runtimeThinking = undefined;
		resetCompactionState();
	});

	pi.registerEntryRenderer(SUMMARY_ENTRY_TYPE, summaryCardRenderer);

	pi.registerCommand("pi-compact", {
		description: "Configure pi-compact compaction model and prompt",
		// Only subcommands are completed here; model specs are offered by the
		// picker, which has registry access via the command context.
		getArgumentCompletions: (prefix) => {
			const items = [
				{ value: "model", label: "model", description: "pick the compaction model" },
				{ value: "thinking", label: "thinking", description: "pick the summarizer thinking effort" },
				{ value: "threshold", label: "threshold", description: "pick the auto-compaction trigger point (% of context window)" },
				{ value: "prompt", label: "prompt", description: "edit the prompt override" },
				{ value: "prompt reset", label: "prompt reset", description: "remove the override, back to native" },
				{ value: "off", label: "off", description: "use pi's default compaction" },
			];
			const remaining = items.filter((item) => item.value.startsWith(prefix));
			return remaining.length > 0 ? remaining : null;
		},
		handler: async (args, ctx) => {
			const say = (msg: string, level: NotifyLevel = "info") => {
				if (ctx.hasUI) ctx.ui.notify(msg, level);
				else console.log(msg);
			};
			// Effective thinking effort for display: session override wins, then
			// settings, then the built-in default.
			const thinkingCurrent = (configured?: string) =>
				runtimeThinking === "" ? `off (default ${configured ?? "high"})` : runtimeThinking || configured || "high (default)";

			const trimmed = args.trim();

			if (trimmed === "") {
				// Bare invocation: a status display, no picker. pi's status line
				// shows only the latest notify, so all lines go out as one message.
				const { config, warnings } = readConfig(pi.getSettings());
				const override = await loadPromptOverride(promptPath);
				const { lines, severity } = buildStatusLines({
					config,
					warnings,
					runtimeModel,
					runtimeThinking,
					promptOverride: override,
					promptPath,
					compaction: pi.getSettings()?.compaction,
					model: ctx.model,
				});
				say(lines.join("\n"), severity);
				return;
			}

			if (trimmed === "model") {
				const { config, warnings } = readConfig(pi.getSettings());
				for (const warning of warnings) say(warning, "warning");
				const configured = config.model;
				const current = runtimeModel === "" ? "off (default compaction)" : runtimeModel || configured || "not configured";

				const override = await loadPromptOverride(promptPath);
				if (override.warning) say(override.warning, "warning");
				else if (override.text) say(`pi-compact prompt: ${promptPath}`, "info");
				else say("pi-compact prompt: native", "info");

				if (!ctx.hasUI) {
					say(`pi-compact model: ${current}`, "info");
					say(`pi-compact thinking: ${thinkingCurrent(config.thinking)}`, "info");
					return;
				}

				// Interactive: a picker mirroring pi's model list; Esc/cancel keeps
				// the current state. The title carries the model status.
				const active = runtimeModel || configured;
				const items: PickerEntry[] = sortByRank(
					pickerModelEntries(ctx).map((entry) => ({
						...entry,
						label: pickerLabel(entry.value, [entry.modelLabel, entry.value === active && runtimeModel !== "" ? "active" : undefined]),
					})),
				);
				items.push({ value: OFF_ITEM, label: runtimeModel === "" ? `${OFF_LABEL} (active)` : OFF_LABEL });
				const choice = await pickModel(ctx, items, `pi-compact compaction model — current: ${current}`);
				if (choice === undefined) return;

				if (choice.permanent) {
					const result = savePermanentSetting("model", choice.spec === OFF_ITEM ? "" : choice.spec, agentDir);
					if (!result.ok) {
						say(`pi-compact: ${result.error}`, "error");
						return;
					}
				}

				if (choice.spec === OFF_ITEM) {
					runtimeModel = "";
					say(
						choice.permanent
							? "pi-compact disabled (settings updated; default compaction)"
							: "pi-compact disabled for this session (default compaction)",
						"info",
					);
					return;
				}

				if (!resolveModel(choice.spec, ctx.modelRegistry)) {
					say(`pi-compact: model "${choice.spec}" not found`, "error");
					return;
				}
				runtimeModel = choice.spec;
				say(
					choice.permanent
						? `pi-compact will use ${choice.spec} (saved to settings, applies immediately)`
						: `pi-compact will use ${choice.spec} for this session`,
					"info",
					);
				return;
			}

			if (trimmed === "thinking") {
				const { config, warnings } = readConfig(pi.getSettings());
				for (const warning of warnings) say(warning, "warning");
				const current = thinkingCurrent(config.thinking);

				if (!ctx.hasUI) {
					say(`pi-compact thinking: ${current}`, "info");
					return;
				}

				// Interactive: the same picker the model branch uses; Esc/cancel
				// keeps the current state. The title carries the effort status.
				const active = runtimeThinking === "" ? "off" : runtimeThinking || config.thinking || "high";
				const items: SelectItem[] = THINKING_LEVELS.map((level) => ({
					value: level,
					label: level === active ? `${level} (active)` : level,
				}));
				const choice = await pickModel(ctx, items, `pi-compact thinking — current: ${current}`);
				if (choice === undefined) return;

				if (choice.permanent) {
					// "off" is a valid persisted level (readConfig accepts it), so it is
				// written literally — only the model field uses "" = unset.
				const result = savePermanentSetting("thinking", choice.spec, agentDir);
					if (!result.ok) {
						say(`pi-compact: ${result.error}`, "error");
						return;
					}
				}

				if (choice.spec === "off") {
					runtimeThinking = "";
					say(
						choice.permanent
							? "pi-compact thinking off (settings updated; the summarizer runs without reasoning)"
							: "pi-compact thinking off for this session",
						"info",
					);
					return;
				}

				runtimeThinking = choice.spec;
				say(
					choice.permanent
						? `pi-compact will think at ${choice.spec} (saved to settings, applies immediately)`
						: `pi-compact will think at ${choice.spec} for this session`,
					"info",
				);
				return;
			}

			if (trimmed === "prompt reset") {
				const existed = existsSync(promptPath);
				rmSync(promptPath, { force: true });
				say(
					existed
						? `pi-compact prompt: removed ${promptPath} — the native prompt is used from the next compaction`
						: `pi-compact prompt: no override file at ${promptPath}`,
					"info",
				);
				return;
			}

			if (trimmed === "prompt") {
				if (!ctx.hasUI) {
					console.log(`pi-compact prompt: editing requires an interactive UI; edit ${promptPath} directly`);
					return;
				}
				let existing: string | undefined;
				try {
					existing = readFileSync(promptPath, "utf-8");
				} catch {
					existing = undefined; // Missing or unreadable: start from the template.
				}
				const text = await ctx.ui.editor(PROMPT_EDITOR_TITLE, existing ?? PROMPT_TEMPLATE);
				if (text === undefined) {
					ctx.ui.notify("pi-compact prompt: cancelled — file unchanged", "info");
					return;
				}
				mkdirSync(dirname(promptPath), { recursive: true });
				writeFileSync(promptPath, text, "utf-8");
				if (text.trim() === "") {
					ctx.ui.notify(`pi-compact prompt: saved ${promptPath} — blank override is ignored; the native prompt is used`, "warning");
				} else {
					ctx.ui.notify(`pi-compact prompt: saved ${promptPath} — applies on the next compaction`, "info");
				}
				return;
			}

			if (trimmed === "off") {
				runtimeModel = "";
				say("pi-compact disabled for this session (default compaction)", "info");
				return;
			}

			if (trimmed === "threshold" || /^threshold\s/.test(trimmed)) {
				const usage = "pi-compact: usage — /pi-compact threshold [1-99 | reset]";
				const arg = trimmed.slice("threshold".length).trim();
				const parsed = parseThresholdArg(arg);
				if (arg !== "" && parsed === undefined) {
					say(usage, "warning");
					return;
				}

				// pi's trigger is absolute tokens, so the percentage is derived from the
				// session model's window and the reserveTokens pi would use today.
				const model = ctx.model;
				const current =
					model && model.contextWindow > 0
						? {
								key: `${model.provider}/${model.id}`,
								window: model.contextWindow,
								...resolveCurrentReserveTokens(
									pi.getSettings()?.compaction,
									`${model.provider}/${model.id}`,
								),
							}
						: undefined;
				const percent = current ? Math.max(0, Math.round((1 - current.tokens / current.window) * 100)) : undefined;
				// A missing model and one without a usable window are different mistakes.
				const missing = model ? "model has no context window metadata" : "no model selected";

				if (!ctx.hasUI) {
					say(
						[
							current
								? `pi-compact threshold: ${current.key} triggers at ~${percent}% (${current.source}: ${current.tokens} reserve tokens of ${current.window})`
								: `pi-compact threshold: ${missing}`,
							...(parsed !== undefined
								? ["pi-compact threshold: the requested choice is not applied without a UI"]
								: []),
							usage,
						].join("\n"),
						"info",
					);
					return;
				}

				if (!current) {
					say(`pi-compact: ${missing}`, "error");
					return;
				}

				// Enter previews, Ctrl+S persists; pi exposes no runtime settings write.
				// Marking is only meaningful when the current tokens come from an override.
				const items = buildThresholdItems(current.source === "model override" ? current.tokens : undefined, current.window);
				// A non-preset argument still gets its own entry so the preselect can land on
				// it, inserted in descending order before the reset item.
				if (typeof parsed === "number" && !THRESHOLD_PRESETS.some((preset) => preset === parsed)) {
					const active =
						current.source === "model override" && computeReserveTokens(current.window, parsed) === current.tokens;
					const label = active ? `${parsed}% (active)` : `${parsed}% (requested)`;
					const index = items.findIndex((item) => item.value !== RESET_ITEM && Number(item.value) < parsed);
					items.splice(index === -1 ? items.length - 1 : index, 0, { value: String(parsed), label });
				}
				const preselect = parsed === undefined ? undefined : parsed === RESET_ITEM ? RESET_ITEM : String(parsed);
				const choice = await pickModel(
					ctx,
					items,
					`pi-compact threshold — ${current.key}: currently triggers at ~${percent}% (${current.source})`,
					preselect,
				);
				if (choice === undefined) return;

				if (!choice.permanent) {
					if (choice.spec === RESET_ITEM) {
						say(
							current.source === "model override"
								? `pi-compact threshold: reset would delete compaction.modelOverrides["${current.key}"].reserveTokens — Ctrl+S to save`
								: `pi-compact threshold: nothing to reset — compaction.modelOverrides["${current.key}"].reserveTokens was not set — Ctrl+S to save`,
							"info",
						);
						return;
					}
					const tokens = computeReserveTokens(current.window, Number(choice.spec));
					say(
						`pi-compact threshold: ${choice.spec}% would set compaction.modelOverrides["${current.key}"].reserveTokens = ${tokens} (triggers at ~${choice.spec}% of ${current.window}) — Ctrl+S to save`,
						"info",
					);
					return;
				}

				const reset = choice.spec === RESET_ITEM;
				const tokens = reset ? undefined : computeReserveTokens(current.window, Number(choice.spec));
				const result = saveCompactionModelOverride(agentDir, current.key, tokens);
				if (!result.ok) {
					say(`pi-compact: ${result.error}`, "error");
					return;
				}
				if (!result.wrote) {
					say(
						`pi-compact threshold: nothing to reset — compaction.modelOverrides["${current.key}"].reserveTokens was not set`,
						"info",
					);
					return;
				}
				const savedNote = ` — saved to ${join(agentDir, "settings.json")}; takes effect after /reload or a new session`;
				say(
					reset
						? `pi-compact threshold: reset compaction.modelOverrides["${current.key}"]${savedNote}`
						: `pi-compact threshold: compaction.modelOverrides["${current.key}"].reserveTokens = ${tokens}${savedNote}`,
					"info",
				);
				return;
			}

			if (!resolveModel(trimmed, ctx.modelRegistry)) {
				say(`pi-compact: model "${trimmed}" not found`, "error");
				return;
			}

			runtimeModel = trimmed;
			say(`pi-compact will use ${trimmed} for this session`, "info");
		},
	});
}
