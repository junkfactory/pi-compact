import type { SelectItem } from "@earendil-works/pi-tui";

/**
 * Threshold helpers: pi's native auto-compaction trigger is absolute tokens
 * (`contextTokens > contextWindow - reserveTokens`, core/compaction/compaction.js:172),
 * so a percentage choice converts to `reserveTokens` for the current model.
 */

/** Preset trigger points, as percentages of the context window. */
export const THRESHOLD_PRESETS: readonly number[] = Array.from({ length: 15 }, (_, i) => 95 - 5 * i);

/** Picker value meaning "delete the model's override"; exact-match only. */
export const RESET_ITEM = "reset";

/** pi's built-in `compaction.reserveTokens` default (core/settings-defaults.js:8-12). */
const DEFAULT_RESERVE_TOKENS = 16384;

/** pi's built-in `compaction.keepRecentTokens` default (core/settings-defaults.js:8-12). */
export const DEFAULT_KEEP_RECENT_TOKENS = 20000;

/** Strict integer 1..99 or the literal "reset"; undefined = invalid (caller shows usage). */
export function parseThresholdArg(arg: string): number | "reset" | undefined {
	if (arg === RESET_ITEM) return RESET_ITEM;
	if (!/^\d+$/.test(arg)) return undefined;
	const percent = Number.parseInt(arg, 10);
	return percent >= 1 && percent <= 99 ? percent : undefined;
}

/** Tokens to reserve so compaction triggers at `percent` of `contextWindow`. */
export function computeReserveTokens(contextWindow: number, percent: number): number {
	return Math.max(1, Math.round((1 - percent / 100) * contextWindow));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** pi's schema is nonNegativeSafeInteger: a literal `0` override is honoured (0 reserve = trigger late). */
function tokenValue(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Resolve the `field` tokens pi uses for `modelKey`, mirroring its precedence
 * (core/settings-manager.js:667-697): model override, then global, then
 * `defaultTokens`. `modelKey` undefined skips the `modelOverrides` lookup
 * entirely, like pi does without a model.
 *
 * Unlike pi, which throws on malformed token values
 * (core/settings-manager.js:667-683, called unguarded from agent-session),
 * malformed values are treated as unset and fall through, so a bad settings
 * file still shows a usable status line.
 */
export function resolveCurrentTokenSetting(
	compaction: unknown,
	modelKey: string | undefined,
	field: "reserveTokens" | "keepRecentTokens",
	defaultTokens: number,
): { tokens: number; source: "model override" | "global" | "pi default" } {
	const settings = isPlainObject(compaction) ? compaction : {};
	const overrides = settings["modelOverrides"];
	const entry = modelKey !== undefined && isPlainObject(overrides) ? overrides[modelKey] : undefined;
	const modelTokens = isPlainObject(entry) ? tokenValue(entry[field]) : undefined;
	if (modelTokens !== undefined) return { tokens: modelTokens, source: "model override" };
	const global = tokenValue(settings[field]);
	if (global !== undefined) return { tokens: global, source: "global" };
	return { tokens: defaultTokens, source: "pi default" };
}

/**
 * Resolve the reserveTokens pi uses for `modelKey`, mirroring its precedence
 * (core/settings-manager.js:667-697): model override, then global, then default.
 * Unlike pi, which throws on malformed values, malformed settings fall through,
 * so a bad file still shows a usable status line.
 */
export function resolveCurrentReserveTokens(
	compaction: unknown,
	modelKey: string | undefined,
): { tokens: number; source: "model override" | "global" | "pi default" } {
	return resolveCurrentTokenSetting(compaction, modelKey, "reserveTokens", DEFAULT_RESERVE_TOKENS);
}

/** Picker items for the presets, `(active)` marking the one in effect, plus reset. */
export function buildThresholdItems(
	currentReserveTokens: number | undefined,
	contextWindow: number,
): SelectItem[] {
	const items: SelectItem[] = THRESHOLD_PRESETS.map((preset) => ({
		value: String(preset),
		label:
			currentReserveTokens !== undefined && computeReserveTokens(contextWindow, preset) === currentReserveTokens
				? `${preset}% (active)`
				: `${preset}%`,
	}));
	items.push({ value: RESET_ITEM, label: RESET_ITEM });
	return items;
}
