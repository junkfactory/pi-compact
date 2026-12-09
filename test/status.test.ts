import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildStatusLines, type StatusInput } from "../src/status.js";

function status(over: Partial<StatusInput> = {}): StatusInput {
	return {
		config: {},
		warnings: [],
		runtimeModel: undefined,
		runtimeThinking: undefined,
		promptOverride: {},
		promptPath: "/tmp/pi-compact.md",
		compaction: undefined,
		...over,
	};
}

const linesOf = (over: Partial<StatusInput> = {}) => buildStatusLines(status(over)).lines;

const model = { provider: "anthropic", id: "claude-sonnet-4", contextWindow: 1_000_000 };

describe("buildStatusLines", () => {
	it("reports pi's defaults when no settings exist", () => {
		assert.deepEqual(linesOf(), [
			"pi-compact model: not configured",
			"pi-compact thinking: high (default)",
			"pi-compact prompt: native",
			"pi-compact enabled: true (pi default)",
			"pi-compact reserveTokens: 16384 (pi default)",
			"pi-compact keepRecentTokens: 20000 (pi default)",
			"pi-compact modelOverrides: none",
			"pi-compact threshold: unknown (no model selected)",
		]);
		assert.equal(buildStatusLines(status()).severity, "info");
	});

	it("derives the threshold from the session model's context window", () => {
		const lines = linesOf({ model });
		assert.equal(
			lines.at(-1),
			"pi-compact threshold: ~98% (auto-compaction fires when context exceeds 983,616 of 1,000,000 tokens)",
		);
		assert.equal(lines[4], "pi-compact reserveTokens: 16384 (pi default)");
	});

	it("prefers a per-model reserveTokens override", () => {
		const compaction = { modelOverrides: { "anthropic/claude-sonnet-4": { reserveTokens: 100_000 } } };
		const lines = linesOf({ model, compaction });
		assert.equal(lines[4], "pi-compact reserveTokens: 100000 (model override)");
		assert.equal(
			lines.at(-1),
			"pi-compact threshold: ~90% (auto-compaction fires when context exceeds 900,000 of 1,000,000 tokens)",
		);
	});

	it("falls back to the global reserveTokens without a model", () => {
		const lines = linesOf({ compaction: { reserveTokens: 32_000 } });
		assert.equal(lines[4], "pi-compact reserveTokens: 32000 (global)");
		assert.equal(lines.at(-1), "pi-compact threshold: unknown (no model selected)");
	});

	it("mirrors enabled from settings without type validation", () => {
		assert.equal(linesOf({ compaction: { enabled: false } })[3], "pi-compact enabled: false (settings)");
		assert.equal(linesOf({ compaction: { enabled: true } })[3], "pi-compact enabled: true (settings)");
		// pi tests truthiness: a string "false" keeps compaction on, 0 turns it off.
		assert.equal(linesOf({ compaction: { enabled: "false" } })[3], "pi-compact enabled: true (settings)");
		assert.equal(linesOf({ compaction: { enabled: 0 } })[3], "pi-compact enabled: false (settings)");
		// null resolves to pi's default, so the source is pi default too.
		assert.equal(linesOf({ compaction: { enabled: null } })[3], "pi-compact enabled: true (pi default)");
	});

	it("reflects runtime model/thinking overrides, including off", () => {
		assert.equal(
			linesOf({ runtimeModel: "", runtimeThinking: "" })[0],
			"pi-compact model: off (default compaction)",
		);
		assert.equal(linesOf({ runtimeThinking: "" })[1], "pi-compact thinking: off (default high)");
		assert.equal(
			linesOf({ config: { thinking: "low" }, runtimeThinking: "" })[1],
			"pi-compact thinking: off (default low)",
		);
		assert.equal(linesOf({ runtimeModel: "openai/gpt-5" })[0], "pi-compact model: openai/gpt-5");
		assert.equal(linesOf({ config: { model: "openai/gpt-5" } })[0], "pi-compact model: openai/gpt-5");
		assert.equal(linesOf({ config: { thinking: "low" } })[1], "pi-compact thinking: low");
		assert.equal(linesOf({ runtimeThinking: "xhigh" })[1], "pi-compact thinking: xhigh");
	});

	it("reports the prompt override in effect", () => {
		assert.deepEqual(linesOf({ promptOverride: { text: "custom" } })[2], "pi-compact prompt: /tmp/pi-compact.md");
	});

	it("warns on a prompt override warning", () => {
		const result = buildStatusLines(status({ promptOverride: { warning: "pi-compact: broken prompt file" } }));
		assert.equal(result.lines[2], "pi-compact: broken prompt file");
		assert.equal(result.severity, "warning");
	});

	it("puts settings warnings first and flags them", () => {
		const result = buildStatusLines(status({ warnings: ["warn one", "warn two"] }));
		assert.deepEqual(result.lines.slice(0, 2), ["warn one", "warn two"]);
		assert.equal(result.severity, "warning");
	});

	it("lists modelOverrides contributions in insertion order", () => {
		const compaction = {
			modelOverrides: {
				"a/one": { reserveTokens: 1000, keepRecentTokens: 2000 },
				"b/two": { keepRecentTokens: 500 },
				"c/three": "not an object",
				"d/four": { other: true },
			},
		};
		assert.equal(
			linesOf({ compaction })[6],
			"pi-compact modelOverrides: a/one (reserveTokens 1000, keepRecentTokens 2000), b/two (keepRecentTokens 500), c/three, d/four",
		);
	});

	it("flags malformed modelOverrides token values as invalid", () => {
		const compaction = {
			modelOverrides: {
				"a/bad": { reserveTokens: {} },
				"b/worse": { keepRecentTokens: null },
			},
		};
		assert.equal(
			linesOf({ compaction })[6],
			"pi-compact modelOverrides: a/bad (reserveTokens [object Object] (invalid)), b/worse (keepRecentTokens null (invalid))",
		);
	});

	it("reports no modelOverrides for absent, empty, or malformed values", () => {
		for (const compaction of [undefined, {}, { modelOverrides: {} }, { modelOverrides: [] }, { modelOverrides: 42 }]) {
			assert.equal(linesOf({ compaction })[6], "pi-compact modelOverrides: none");
		}
	});

	it("reports an unknown threshold when the model has no context window", () => {
		const lines = linesOf({ model: { ...model, contextWindow: 0 } });
		assert.equal(lines.at(-1), "pi-compact threshold: unknown (model has no context window metadata)");
	});

	it("reports an inactive threshold when compaction is disabled", () => {
		const lines = linesOf({ model, compaction: { enabled: false } });
		assert.equal(lines[3], "pi-compact enabled: false (settings)");
		assert.equal(
			lines.at(-1),
			"pi-compact threshold: inactive (auto-compaction is disabled — would fire at ~98%, exceeding 983,616 of 1,000,000 tokens)",
		);
	});

	it("reports a plain inactive threshold when disabled without a model", () => {
		const lines = linesOf({ compaction: { enabled: false } });
		assert.equal(lines.at(-1), "pi-compact threshold: inactive (auto-compaction is disabled)");
	});
});
