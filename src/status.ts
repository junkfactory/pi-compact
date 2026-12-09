import type { CompactConfig } from "./settings.js";
import {
	DEFAULT_KEEP_RECENT_TOKENS,
	resolveCurrentReserveTokens,
	resolveCurrentTokenSetting,
} from "./threshold.js";

/**
 * The bare `/pi-compact` status display. Pure: every input is passed in, so the
 * model/thinking/prompt lines match the command's existing text exactly and the
 * pi-owned compaction lines stay testable without a live session.
 */

export interface StatusInput {
	config: CompactConfig;
	warnings: readonly string[];
	/** undefined = follow settings, "" = off, otherwise "provider/modelId". */
	runtimeModel: string | undefined;
	/** undefined = follow settings, "" = off, otherwise a thinking level. */
	runtimeThinking: string | undefined;
	promptOverride: { text?: string; warning?: string };
	promptPath: string;
	/** Effective settings.compaction; may be undefined or malformed. */
	compaction: unknown;
	/** Session model; absent = none selected. */
	model?: { provider: string; id: string; contextWindow: number };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One `key (reserveTokens N, keepRecentTokens M)` contribution, or the bare key. */
function describeOverride(key: string, raw: unknown): string {
	const entry = isPlainObject(raw) ? raw : {};
	const parts: string[] = [];
	if (entry["reserveTokens"] !== undefined) parts.push(`reserveTokens ${tokenLabel(entry["reserveTokens"])}`);
	if (entry["keepRecentTokens"] !== undefined) parts.push(`keepRecentTokens ${tokenLabel(entry["keepRecentTokens"])}`);
	return parts.length > 0 ? `${key} (${parts.join(", ")})` : key;
}

/**
 * Render an override entry's token value: a non-negative safe integer as-is
 * (the values pi honours), anything else flagged as invalid instead of
 * rendered raw.
 */
function tokenLabel(value: unknown): string {
	const valid = typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
	return valid ? String(value) : `${String(value)} (invalid)`;
}

export function buildStatusLines(input: StatusInput): { lines: string[]; severity: "info" | "warning" } {
	const { config, runtimeModel, runtimeThinking, promptOverride, compaction, model } = input;

	// Identical to the command's thinkingCurrent helper: session override wins,
	// then settings, then the built-in default.
	const thinking =
		runtimeThinking === ""
			? `off (default ${config.thinking ?? "high"})`
			: runtimeThinking || config.thinking || "high (default)";

	const promptLine = promptOverride.warning
		? promptOverride.warning
		: promptOverride.text
			? `pi-compact prompt: ${input.promptPath}`
			: "pi-compact prompt: native";

	// pi does not type-validate `enabled`: getCompactionEnabled is
	// `this.settings.compaction?.enabled ?? true` (core/settings-manager.js),
	// and shouldCompact tests it by truthiness (compaction.js:174-176).
	const enabledValue = isPlainObject(compaction) ? compaction["enabled"] : undefined;
	const enabled = enabledValue ?? true;
	const active = Boolean(enabled);

	const modelKey = model ? `${model.provider}/${model.id}` : undefined;
	const reserve = resolveCurrentReserveTokens(compaction, modelKey);
	const keep = resolveCurrentTokenSetting(compaction, modelKey, "keepRecentTokens", DEFAULT_KEEP_RECENT_TOKENS);

	const overrides = isPlainObject(compaction) ? compaction["modelOverrides"] : undefined;
	const contributions = isPlainObject(overrides)
		? Object.entries(overrides).map(([key, raw]) => describeOverride(key, raw))
		: [];

	// pi triggers when contextTokens > contextWindow - reserveTokens
	// (core/compaction/compaction.js:173-176), but never triggers at all while
	// compaction is disabled (compaction.js:174-175); the percentage counts
	// used context.
	let threshold: string;
	if (model && model.contextWindow > 0) {
		const percent = Math.max(0, Math.round((1 - reserve.tokens / model.contextWindow) * 100));
		const triggerAt = Math.max(0, model.contextWindow - reserve.tokens);
		const counts = `${triggerAt.toLocaleString("en-US")} of ${model.contextWindow.toLocaleString("en-US")} tokens`;
		threshold = active
			? `pi-compact threshold: ~${percent}% (auto-compaction fires when context exceeds ${counts})`
			: `pi-compact threshold: inactive (auto-compaction is disabled — would fire at ~${percent}%, exceeding ${counts})`;
	} else {
		threshold = active
			? `pi-compact threshold: unknown (${model ? "model has no context window metadata" : "no model selected"})`
			: "pi-compact threshold: inactive (auto-compaction is disabled)";
	}

	const lines = [
		...input.warnings,
		`pi-compact model: ${runtimeModel === "" ? "off (default compaction)" : runtimeModel || config.model || "not configured"}`,
		`pi-compact thinking: ${thinking}`,
		promptLine,
		// The displayed boolean is pi's effective truthiness, not the raw value:
		// a string "false" would print `false` while pi keeps compaction on.
		// `null` resolves to pi's default just like `undefined` does.
		`pi-compact enabled: ${String(active)} (${enabledValue == null ? "pi default" : "settings"})`,
		`pi-compact reserveTokens: ${reserve.tokens} (${reserve.source})`,
		`pi-compact keepRecentTokens: ${keep.tokens} (${keep.source})`,
		`pi-compact modelOverrides: ${contributions.length > 0 ? contributions.join(", ") : "none"}`,
		threshold,
	];

	const severity = input.warnings.length > 0 || promptOverride.warning !== undefined ? "warning" : "info";
	return { lines, severity };
}
