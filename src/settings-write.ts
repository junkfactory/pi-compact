import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type SettingsResult = { settings: Record<string, unknown> } | { error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Shared read/validate preamble: BOM-stripped JSON.parse, `ENOENT` → `{}`.
 */
function readSettingsFile(settingsPath: string): SettingsResult {
	try {
		let content: string | undefined;
		try {
			content = readFileSync(settingsPath, "utf-8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const settings: unknown = content === undefined ? {} : JSON.parse(content.replace(/^\uFEFF/, ""));
		if (!isRecord(settings)) return { error: `${settingsPath} does not contain a JSON object` };
		return { settings };
	} catch (error) {
		return { error: `could not read ${settingsPath}: ${(error as Error).message}` };
	}
}

/**
 * Persist a pi-compact setting (`model` or `thinking`) to the global settings
 * file (`<agentDir>/settings.json`).
 *
 * pi's SettingsManager has no public API for arbitrary fields, so this does a
 * read-modify-write of the JSON file directly, mirroring pi's own semantics
 * (BOM-stripped JSON.parse, 2-space JSON.stringify output). A `""` spec removes
 * `compaction.<field>` instead of writing an empty string.
 *
 * See also `saveCompactionModelOverride` for per-model `reserveTokens`.
 */
export function savePermanentSetting(
	field: "model" | "thinking",
	spec: string,
	agentDir: string,
): { ok: true } | { ok: false; error: string } {
	const settingsPath = join(agentDir, "settings.json");
	const read = readSettingsFile(settingsPath);
	if ("error" in read) return { ok: false, error: read.error };
	const { settings } = read;
	try {
		const compaction = { ...(settings.compaction as Record<string, unknown> | undefined) };
		if (spec === "") delete compaction[field];
		else compaction[field] = spec;
		settings.compaction = compaction;
		writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf-8");
		return { ok: true };
	} catch (error) {
		return { ok: false, error: `could not write ${settingsPath}: ${(error as Error).message}` };
	}
}

/**
 * Persist `compaction.modelOverrides[modelKey].reserveTokens` to the global
 * settings file, preserving sibling keys (including an existing
 * `keepRecentTokens` in the same entry and other model overrides). `undefined`
 * removes only that entry's `reserveTokens` (reset), keeping its siblings; when
 * the model's entry sets no `reserveTokens` the file is left untouched
 * (`wrote: false`), and a malformed entry value is removed (repair). An entry
 * that becomes empty, an empty `modelOverrides`, and an empty `compaction` are
 * pruned. A write replaces malformed (non-object) `compaction` /
 * `modelOverrides` values; a no-op reset never writes, so malformed top-level
 * values survive untouched.
 */
export function saveCompactionModelOverride(
	agentDir: string,
	modelKey: string,
	reserveTokens: number | undefined,
): { ok: true; wrote: boolean } | { ok: false; error: string } {
	const settingsPath = join(agentDir, "settings.json");
	const read = readSettingsFile(settingsPath);
	if ("error" in read) return { ok: false, error: read.error };
	const settings = read.settings;
	const compaction = isRecord(settings.compaction) ? { ...settings.compaction } : {};
	const modelOverrides = isRecord(compaction.modelOverrides) ? { ...compaction.modelOverrides } : {};

	if (reserveTokens === undefined) {
		const existing = modelOverrides[modelKey];
		if (isRecord(existing)) {
			// A record without reserveTokens has nothing to remove: keep the file
			// (and its sibling keys) byte-identical instead of rewriting it.
			if (existing["reserveTokens"] === undefined) return { ok: true, wrote: false };
			const entry = { ...existing };
			delete entry["reserveTokens"];
			if (Object.keys(entry).length === 0) delete modelOverrides[modelKey];
			else modelOverrides[modelKey] = entry;
		} else if (existing === undefined) {
			// Nothing present at all: no-op, no write.
			return { ok: true, wrote: false };
		} else {
			// A malformed value is a repair, not a reset: replace it.
			delete modelOverrides[modelKey];
		}
	} else {
		const entry = isRecord(modelOverrides[modelKey]) ? modelOverrides[modelKey] : {};
		modelOverrides[modelKey] = { ...entry, reserveTokens };
	}

	if (Object.keys(modelOverrides).length === 0) delete compaction.modelOverrides;
	else compaction.modelOverrides = modelOverrides;
	if (Object.keys(compaction).length === 0) delete settings.compaction;
	else settings.compaction = compaction;

	try {
		writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf-8");
		return { ok: true, wrote: true };
	} catch (error) {
		return { ok: false, error: `could not write ${settingsPath}: ${(error as Error).message}` };
	}
}
