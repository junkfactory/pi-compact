import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	buildThresholdItems,
	computeReserveTokens,
	DEFAULT_KEEP_RECENT_TOKENS,
	parseThresholdArg,
	RESET_ITEM,
	resolveCurrentReserveTokens,
	resolveCurrentTokenSetting,
	THRESHOLD_PRESETS,
} from "../src/threshold.js";

describe("parseThresholdArg", () => {
	it("accepts integers 1..99", () => {
		assert.equal(parseThresholdArg("1"), 1);
		assert.equal(parseThresholdArg("75"), 75);
		assert.equal(parseThresholdArg("99"), 99);
	});

	it("rejects out-of-range integers", () => {
		assert.equal(parseThresholdArg("0"), undefined);
		assert.equal(parseThresholdArg("100"), undefined);
		assert.equal(parseThresholdArg("999"), undefined);
	});

	it("does not trim whitespace", () => {
		assert.equal(parseThresholdArg(" 75"), undefined);
		assert.equal(parseThresholdArg("75 "), undefined);
	});

	it("rejects non-integer and non-numeric input", () => {
		assert.equal(parseThresholdArg("7.5"), undefined);
		assert.equal(parseThresholdArg("abc"), undefined);
		assert.equal(parseThresholdArg(""), undefined);
		assert.equal(parseThresholdArg("+75"), undefined);
		assert.equal(parseThresholdArg("0x10"), undefined);
	});

	it("accepts only the exact reset literal", () => {
		assert.equal(parseThresholdArg("reset"), RESET_ITEM);
		assert.equal(parseThresholdArg("RESET"), undefined);
		assert.equal(parseThresholdArg("Reset"), undefined);
		assert.equal(parseThresholdArg(" reset"), undefined);
	});
});

describe("computeReserveTokens", () => {
	it("converts percentages of a 128000 window", () => {
		assert.equal(computeReserveTokens(128000, 90), 12800);
		assert.equal(computeReserveTokens(128000, 75), 32000);
		assert.equal(computeReserveTokens(128000, 40), 76800);
		assert.equal(computeReserveTokens(128000, 25), 96000);
		assert.equal(computeReserveTokens(128000, 1), 126720);
	});

	it("rounds to the nearest token", () => {
		assert.equal(computeReserveTokens(128001, 90), 12800);
		assert.equal(computeReserveTokens(128006, 90), 12801);
	});

	it("clamps to at least one token", () => {
		assert.equal(computeReserveTokens(10, 50), 5);
		assert.equal(computeReserveTokens(1, 99), 1);
		assert.equal(computeReserveTokens(0, 90), 1);
	});
});

describe("resolveCurrentReserveTokens", () => {
	const modelKey = "prov/mdl";

	it("prefers the model override over the global value", () => {
		const compaction = { reserveTokens: 500, modelOverrides: { [modelKey]: { reserveTokens: 12800 } } };
		assert.deepEqual(resolveCurrentReserveTokens(compaction, modelKey), {
			tokens: 12800,
			source: "model override",
		});
	});

	it("honours an override of 0", () => {
		// pi resolves `override ?? ordinary ?? default`, so 0 is a real value.
		const compaction = { reserveTokens: 500, modelOverrides: { [modelKey]: { reserveTokens: 0 } } };
		assert.deepEqual(resolveCurrentReserveTokens(compaction, modelKey), { tokens: 0, source: "model override" });
	});

	it("falls back to the global value", () => {
		assert.deepEqual(resolveCurrentReserveTokens({ reserveTokens: 500 }, modelKey), {
			tokens: 500,
			source: "global",
		});
	});

	it("falls back to pi's default when nothing is set", () => {
		assert.deepEqual(resolveCurrentReserveTokens({}, modelKey), { tokens: 16384, source: "pi default" });
		assert.deepEqual(resolveCurrentReserveTokens(undefined, modelKey), {
			tokens: 16384,
			source: "pi default",
		});
	});

	it("falls through malformed compaction and override values", () => {
		for (const compaction of ["nope", 42, null, []]) {
			assert.deepEqual(resolveCurrentReserveTokens(compaction, modelKey), {
				tokens: 16384,
				source: "pi default",
			});
		}
		const badOverrides = [
			{ [modelKey]: "nope" },
			{ [modelKey]: 42 },
			{ [modelKey]: [] },
			{ [modelKey]: { reserveTokens: "12800" } },
			{ [modelKey]: { reserveTokens: -5 } },
			{ [modelKey]: { reserveTokens: Number.NaN } },
			{ [modelKey]: { reserveTokens: Number.POSITIVE_INFINITY } },
		];
		for (const modelOverrides of badOverrides) {
			assert.deepEqual(resolveCurrentReserveTokens({ reserveTokens: 500, modelOverrides }, modelKey), {
				tokens: 500,
				source: "global",
			});
		}
	});

	it("treats a non-object modelOverrides as absent", () => {
		for (const modelOverrides of ["nope", 42, null, []]) {
			assert.deepEqual(resolveCurrentReserveTokens({ reserveTokens: 500, modelOverrides }, modelKey), {
				tokens: 500,
				source: "global",
			});
		}
	});

	it("uses the global value for a model without an entry", () => {
		const compaction = { reserveTokens: 500, modelOverrides: { "other/mdl": { reserveTokens: 1 } } };
		assert.deepEqual(resolveCurrentReserveTokens(compaction, modelKey), { tokens: 500, source: "global" });
	});

	it("ignores an override entry that only sets keepRecentTokens", () => {
		const compaction = { reserveTokens: 500, modelOverrides: { [modelKey]: { keepRecentTokens: 20000 } } };
		assert.deepEqual(resolveCurrentReserveTokens(compaction, modelKey), { tokens: 500, source: "global" });
	});

	it("skips the modelOverrides lookup when the model is unknown", () => {
		const noModel = undefined as unknown as string;
		const compaction = { reserveTokens: 500, modelOverrides: { "": { reserveTokens: 12800 } } };
		assert.deepEqual(resolveCurrentReserveTokens(compaction, noModel), { tokens: 500, source: "global" });
		assert.deepEqual(resolveCurrentReserveTokens({}, noModel), { tokens: 16384, source: "pi default" });
	});
});

describe("resolveCurrentTokenSetting", () => {
	const modelKey = "prov/mdl";

	it("exports pi's keepRecentTokens default", () => {
		assert.equal(DEFAULT_KEEP_RECENT_TOKENS, 20000);
	});

	it("prefers the model override over the global value", () => {
		const compaction = { keepRecentTokens: 500, modelOverrides: { [modelKey]: { keepRecentTokens: 4000 } } };
		assert.deepEqual(
			resolveCurrentTokenSetting(compaction, modelKey, "keepRecentTokens", DEFAULT_KEEP_RECENT_TOKENS),
			{ tokens: 4000, source: "model override" },
		);
	});

	it("honours an override of 0", () => {
		const compaction = { keepRecentTokens: 500, modelOverrides: { [modelKey]: { keepRecentTokens: 0 } } };
		assert.deepEqual(
			resolveCurrentTokenSetting(compaction, modelKey, "keepRecentTokens", DEFAULT_KEEP_RECENT_TOKENS),
			{ tokens: 0, source: "model override" },
		);
	});

	it("falls back to the global value", () => {
		assert.deepEqual(
			resolveCurrentTokenSetting({ keepRecentTokens: 500 }, modelKey, "keepRecentTokens", DEFAULT_KEEP_RECENT_TOKENS),
			{ tokens: 500, source: "global" },
		);
	});

	it("falls back to the passed default when nothing is set", () => {
		const expected = { tokens: 20000, source: "pi default" };
		assert.deepEqual(
			resolveCurrentTokenSetting({}, modelKey, "keepRecentTokens", DEFAULT_KEEP_RECENT_TOKENS),
			expected,
		);
		assert.deepEqual(
			resolveCurrentTokenSetting(undefined, modelKey, "keepRecentTokens", DEFAULT_KEEP_RECENT_TOKENS),
			expected,
		);
	});

	it("falls through malformed override values to the global value", () => {
		const badValues = ["4000", -5, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY, null, {}];
		for (const keepRecentTokens of badValues) {
			const compaction = { keepRecentTokens: 500, modelOverrides: { [modelKey]: { keepRecentTokens } } };
			assert.deepEqual(
				resolveCurrentTokenSetting(compaction, modelKey, "keepRecentTokens", DEFAULT_KEEP_RECENT_TOKENS),
				{ tokens: 500, source: "global" },
			);
		}
	});

	it("falls through malformed override and global values to the default", () => {
		const compaction = { keepRecentTokens: -1, modelOverrides: { [modelKey]: { keepRecentTokens: 1.5 } } };
		assert.deepEqual(
			resolveCurrentTokenSetting(compaction, modelKey, "keepRecentTokens", DEFAULT_KEEP_RECENT_TOKENS),
			{ tokens: 20000, source: "pi default" },
		);
	});

	it("skips the modelOverrides lookup when the model is unknown", () => {
		const compaction = { keepRecentTokens: 500, modelOverrides: { "": { keepRecentTokens: 1 } } };
		assert.deepEqual(
			resolveCurrentTokenSetting(compaction, undefined, "keepRecentTokens", DEFAULT_KEEP_RECENT_TOKENS),
			{ tokens: 500, source: "global" },
		);
		assert.deepEqual(
			resolveCurrentTokenSetting(
				{ modelOverrides: { "": { keepRecentTokens: 1 } } },
				undefined,
				"keepRecentTokens",
				DEFAULT_KEEP_RECENT_TOKENS,
			),
			{ tokens: 20000, source: "pi default" },
		);
	});
});

describe("buildThresholdItems", () => {
	it("lists every preset then reset", () => {
		const items = buildThresholdItems(undefined, 128000);
		assert.deepEqual([...THRESHOLD_PRESETS], Array.from({ length: 15 }, (_, i) => 95 - 5 * i));
		assert.deepEqual(
			items.map((item) => item.value),
			[...THRESHOLD_PRESETS].map(String).concat(RESET_ITEM),
		);
		assert.equal(items[items.length - 1]?.label, "reset");
	});

	it("marks the preset matching the current reserve tokens", () => {
		const items = buildThresholdItems(computeReserveTokens(128000, 75), 128000);
		assert.equal(items.find((item) => item.value === "75")?.label, "75% (active)");
		assert.equal(items.find((item) => item.value === "90")?.label, "90%");
		assert.equal(items.filter((item) => item.label.includes("(active)")).length, 1);
	});

	it("marks nothing when the current tokens are unknown or match no preset", () => {
		for (const current of [undefined, 16384, 1]) {
			const items = buildThresholdItems(current, 128000);
			assert.equal(items.filter((item) => item.label.includes("(active)")).length, 0);
		}
	});
});
