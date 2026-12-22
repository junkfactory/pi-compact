import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionCommandContext, SessionBeforeCompactResult } from "@earendil-works/pi-coding-agent";
import { registerCompactionHook } from "../src/compaction.js";
import defaultExtension from "../src/pi-compact.js";
import { saveCompactionModelOverride, savePermanentSetting } from "../src/settings-write.js";
import { SUMMARIZATION_PROMPT, SUMMARIZATION_SYSTEM_PROMPT } from "../src/prompt.js";
import {
	commandHandler,
	compactEvent,
	compactHandler,
	deferredComplete,
	fakeCtx,
	fakePi,
	renderCard,
	scriptComplete,
	sessionCompactHandler,
	sessionShutdownHandler,
	summaryCardRenderer,
	type FakeCtxOptions,
	type FakeCtxState,
} from "./fakes.js";

const CONFIGURED = { compaction: { model: "prov/mdl" } };
/** Session model for the threshold tests (pi's 128k registry default window). */
const THRESHOLD_MODEL = { provider: "prov", id: "mdl", contextWindow: 128000 };
/** Never exists, so tests never read a real ~/.pi/agent/extensions/pi-compact.md. */
const MISSING_OVERRIDE = join(tmpdir(), `pi-compact-missing-${process.pid}`, "pi-compact.md");
/** Scratch path for `/pi-compact prompt` save tests; tests clear it before use. */
const PROMPT_DIR = join(tmpdir(), `pi-compact-prompt-${process.pid}`);
const PROMPT_PATH = join(PROMPT_DIR, "override.md");
/** Scratch agent dir for permanent-save tests; tests clear it before use. */
const AGENT_DIR = join(tmpdir(), `pi-compact-agent-${process.pid}`);
const SETTINGS_PATH = join(AGENT_DIR, "settings.json");

function notifiedWith(state: FakeCtxState, pattern: RegExp): boolean {
	return countNotified(state, pattern) > 0;
}

function countNotified(state: FakeCtxState, pattern: RegExp): number {
	return state.notifications.filter((notification) => pattern.test(notification.message)).length;
}

/** Lets queued microtasks (and the fake's resolved promises) run to completion. */
async function flush(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

/** A background request starts after an async prompt read; wait for its effects. */
async function waitFor(check: () => boolean, what: string): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (check()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.fail(`timed out waiting for ${what}`);
}

function setup(
	options: {
		settings?: unknown;
		getRuntimeModel?: () => string | undefined;
		getRuntimeThinking?: () => string | undefined;
		ctx?: FakeCtxOptions;
		promptOverridePath?: string;
	} = {}
) {
	const { pi, handlers, state: piState } = fakePi({ settings: options.settings ?? CONFIGURED });
	const reset = registerCompactionHook(pi, options.getRuntimeModel ?? (() => undefined), {
		promptOverridePath: options.promptOverridePath ?? MISSING_OVERRIDE,
		retryDelaysMs: [0, 0],
		getRuntimeThinking: options.getRuntimeThinking,
	});
	const { ctx, state } = fakeCtx(options.ctx);
	return {
		handler: compactHandler(handlers),
		sessionCompact: sessionCompactHandler(handlers),
		sessionShutdown: sessionShutdownHandler(handlers),
		reset,
		ctx,
		state,
		entries: piState.entries as Array<{ customType: string; data?: unknown }>,
	};
}

describe("session_before_compact handler", () => {
	it("stays out of the way when no model is configured", async () => {
		const { handler, ctx, state } = setup({ settings: {} });

		assert.equal(await handler(compactEvent(), ctx), undefined);
		assert.equal(state.streamCalls.length, 0);
	});

	it("returns the summary and usage when completion succeeds", async () => {
		const stub = { reasoning: false };
		const { handler, ctx, state } = setup({ ctx: { model: stub } });
		const event = compactEvent();

		const result = await handler(event, ctx);

		assert.deepEqual(result, {
			compaction: {
				summary: "S",
				firstKeptEntryId: "e1",
				tokensBefore: 50_000,
				usage: { input: 1, output: 2 },
			},
		});
		assert.deepEqual(state.findCalls, [{ provider: "prov", modelId: "mdl" }]);
		assert.equal(state.streamCalls.length, 1);
		const call = state.streamCalls[0];
		assert.equal(call.model, stub);
		assert.equal(call.options.cacheRetention, "none");
		assert.equal(call.options.signal, event.signal);
		assert.equal(call.context.systemPrompt, SUMMARIZATION_SYSTEM_PROMPT);
		assert.ok(call.context.messages[0].content[0].text.startsWith("<conversation>"));
		// The exact inline wording is pinned: it must not pick up the background
		// prefix (which /summary via/ alone would also match).
		assert.ok(notifiedWith(state, /summary via prov\/mdl \(1 → 2 tokens\)/));
		const inline = state.notifications.find((n) => /summary via/.test(n.message));
		assert.equal(inline?.message, "pi-compact: summary via prov/mdl (1 → 2 tokens)");
		assert.equal(inline?.level, "info");
	});

	it("reports the total prompt tokens and the cached split in the notice", async () => {
		const { handler, ctx, state } = setup({
			ctx: {
				complete: scriptComplete([
					{
						content: [{ type: "text", text: "S" }],
						usage: { input: 2_721, output: 2_718, cacheRead: 0, cacheWrite: 69_703 },
					},
				]),
			},
		});

		await handler(compactEvent(), ctx);

		// The total counts the cached tokens in, so a cache-reporting provider
		// shows the real request size instead of the near-zero uncached input.
		const inline = state.notifications.find((n) => /summary via/.test(n.message));
		assert.equal(inline?.message, "pi-compact: summary via prov/mdl (72,424 → 2,718 tokens; 69,703 cached)");
		assert.equal(inline?.level, "info");
	});

	it("returns the inline summary even when the notify throws", async () => {
		const { handler, ctx, state } = setup({ ctx: { notifyThrows: true } });

		const result = await handler(compactEvent({ reason: "manual" }), ctx);

		// The best-effort guard keeps a throwing notify from rejecting the hook
		// and discarding the valid summary; the notice is still attempted.
		assert.equal(result?.compaction?.summary, "S");
		assert.deepEqual(state.notifications, [{ message: "pi-compact: summary via prov/mdl (1 → 2 tokens)", level: "info" }]);
	});

	it("survives a throwing notify on the settings warning path", async () => {
		// A malformed compaction.model reports a warning before the early return;
		// the single best-effort guard must keep the throw from rejecting the hook.
		const { handler, ctx, state } = setup({ settings: { compaction: { model: 42 } }, ctx: { notifyThrows: true } });

		assert.equal(await handler(compactEvent(), ctx), undefined);
		assert.equal(state.streamCalls.length, 0);
		assert.deepEqual(state.notifications, [{ message: "pi-compact: ignoring compaction.model (expected a string)", level: "warning" }]);
	});

	it("warns and falls back when the configured model is unknown", async () => {
		const { handler, ctx, state } = setup({ ctx: { model: undefined } });

		assert.equal(await handler(compactEvent(), ctx), undefined);
		assert.equal(state.streamCalls.length, 0);
		assert.equal(state.notifications.length, 1);
		assert.match(state.notifications[0].message, /model "prov\/mdl" not found/);
		assert.equal(state.notifications[0].level, "warning");
	});

	it("returns the inline failure fallback even when the notify throws", async () => {
		const { handler, ctx, state } = setup({
			ctx: {
				notifyThrows: true,
				complete: async () => {
					throw new Error("boom");
				},
			},
		});

		// The failure notice is attempted and best-effort: the guard must not
		// reject the hook either.
		assert.equal(await handler(compactEvent({ reason: "manual" }), ctx), undefined);
		assert.deepEqual(state.notifications, [
			{ message: "pi-compact: compaction failed (boom), using default compaction", level: "warning" },
		]);
	});

	it("warns and falls back when the completion rejects", async () => {
		const { handler, ctx, state } = setup({
			ctx: {
				complete: async () => {
					throw new Error("boom");
				},
			},
		});

		assert.equal(await handler(compactEvent(), ctx), undefined);
		assert.equal(state.notifications.length, 1);
		assert.match(state.notifications[0].message, /compaction failed \(boom\)/);
		assert.equal(state.notifications[0].level, "warning");
	});

	it("retries an empty summary and returns the summary on the next attempt", async () => {
		const { handler, ctx, state } = setup({
			ctx: {
				complete: scriptComplete([
					{ content: [{ type: "text", text: "   " }] },
					{ content: [{ type: "text", text: "Recovered" }] },
				]),
			},
		});

		const result = await handler(compactEvent(), ctx);

		assert.equal(state.streamCalls.length, 2);
		assert.ok(notifiedWith(state, /summary via prov\/mdl/));
		assert.equal(result?.compaction?.summary, "Recovered");
	});

	it("warns and falls back when every attempt returns an empty summary", async () => {
		const { handler, ctx, state } = setup({
			ctx: {
				complete: scriptComplete([{ content: [{ type: "text", text: "   " }] }]),
			},
		});

		assert.equal(await handler(compactEvent(), ctx), undefined);
		assert.equal(state.streamCalls.length, 3);
		assert.equal(state.notifications.length, 1);
		assert.match(state.notifications[0].message, /compaction failed \(empty summary\)/);
		assert.equal(state.notifications[0].level, "warning");
	});

	it("warns nothing when an aborted signal meets an empty summary", async () => {
		const controller = new AbortController();
		controller.abort();
		const { handler, ctx, state } = setup({ ctx: { complete: async () => ({ content: [] }) } });

		assert.equal(await handler(compactEvent({ signal: controller.signal }), ctx), undefined);
		assert.deepEqual(state.notifications, []);
		assert.equal(state.streamCalls.length, 1);
	});

	it("honours a runtime override of \"\" as off even when settings have a model", async () => {
		const { handler, ctx, state } = setup({ getRuntimeModel: () => "" });

		assert.equal(await handler(compactEvent(), ctx), undefined);
		assert.deepEqual(state.findCalls, []);
		assert.equal(state.streamCalls.length, 0);
	});

	it("passes custom instructions through as Additional focus", async () => {
		const { handler, ctx, state } = setup();

		await handler(compactEvent({ customInstructions: "focus on tests" }), ctx);

		const text = state.streamCalls[0].context.messages[0].content[0].text;
		assert.ok(text.includes("<conversation>"));
		assert.ok(text.includes("Additional focus: focus on tests"));
	});

	it("warns about invalid settings even when nothing is intercepted", async () => {
		const { handler, ctx, state } = setup({ settings: { compaction: { model: 42 } } });

		assert.equal(await handler(compactEvent(), ctx), undefined);
		assert.equal(state.streamCalls.length, 0);
		assert.equal(state.notifications.length, 1);
		assert.match(state.notifications[0].message, /expected a string/);
		assert.equal(state.notifications[0].level, "warning");
	});

	it("retries a transient provider error and returns the summary on attempt 3", async () => {
		const { handler, ctx, state } = setup({
			ctx: {
				complete: scriptComplete([
					new Error("transient"),
					new Error("transient"),
					{ content: [{ type: "text", text: "Recovered" }] },
				]),
			},
		});

		const result = await handler(compactEvent(), ctx);

		assert.equal(state.streamCalls.length, 3);
		// No usage in the scripted response, so the confirmation carries no token counts.
		assert.ok(notifiedWith(state, /summary via prov\/mdl/));
		assert.ok(result?.compaction);
		assert.equal(result.compaction.summary, "Recovered");
	});

	it("warns and falls back after the retries are exhausted", async () => {
		const { handler, ctx, state } = setup({ ctx: { complete: scriptComplete([new Error("boom")]) } });

		assert.equal(await handler(compactEvent(), ctx), undefined);
		assert.equal(state.streamCalls.length, 3);
		assert.equal(state.notifications.length, 1);
		assert.match(state.notifications[0].message, /compaction failed \(boom\)/);
	});

	it("retries a provider error returned as stopReason error and recovers, confirming via notify", async () => {
		const { handler, ctx, state } = setup({
			ctx: {
				complete: scriptComplete([
					{ content: [], stopReason: "error", errorMessage: "overloaded" },
					{ content: [], stopReason: "error", errorMessage: "overloaded" },
					{ content: [{ type: "text", text: "Recovered" }] },
				]),
			},
		});

		const result = await handler(compactEvent(), ctx);

		assert.equal(state.streamCalls.length, 3);
		assert.ok(notifiedWith(state, /summary via prov\/mdl/));
		assert.equal(result?.compaction?.summary, "Recovered");
	});

	it("surfaces the real provider error after retries of stopReason error", async () => {
		const { handler, ctx, state } = setup({
			ctx: {
				complete: scriptComplete([
					{ content: [], stopReason: "error", errorMessage: "rate limited by provider" },
				]),
			},
		});

		assert.equal(await handler(compactEvent(), ctx), undefined);
		assert.equal(state.streamCalls.length, 3);
		assert.equal(state.notifications.length, 1);
		assert.match(state.notifications[0].message, /rate limited by provider/);
		assert.equal(state.notifications[0].level, "warning");
	});

	it("does not retry a truncated summary (stopReason length)", async () => {
		const { handler, ctx, state } = setup({
			ctx: {
				complete: scriptComplete([{ content: [{ type: "text", text: "partial" }], stopReason: "length" }]),
			},
		});

		assert.equal(await handler(compactEvent(), ctx), undefined);
		assert.equal(state.streamCalls.length, 1);
		assert.equal(state.notifications.length, 1);
		assert.match(state.notifications[0].message, /truncated/);
		assert.equal(state.notifications[0].level, "warning");
	});

	it("stays quiet when the provider reports stopReason aborted", async () => {
		const { handler, ctx, state } = setup({
			ctx: {
				complete: async () => ({
					content: [{ type: "text", text: "partial" }],
					stopReason: "aborted",
					usage: { input: 1, output: 2 },
				}),
			},
		});

		assert.equal(await handler(compactEvent(), ctx), undefined);
		assert.equal(state.streamCalls.length, 1);
		assert.deepEqual(state.notifications, []);
	});

	it("stops retrying silently when the signal aborts mid-retry", async () => {
		const controller = new AbortController();
		const { handler, ctx, state } = setup({
			ctx: {
				complete: async () => {
					controller.abort();
					throw new Error("boom");
				},
			},
		});

		assert.equal(await handler(compactEvent({ signal: controller.signal }), ctx), undefined);
		assert.equal(state.streamCalls.length, 1);
		assert.deepEqual(state.notifications, []);
	});

	it("treats a summary that attempts a tool call as a failure", async () => {
		const { handler, ctx, state } = setup({
			ctx: {
				complete: async () => ({
					content: [{ type: "toolCall" }, { type: "text", text: "S" }],
				}),
			},
		});

		assert.equal(await handler(compactEvent(), ctx), undefined);
		assert.equal(state.streamCalls.length, 1);
		assert.equal(state.notifications.length, 1);
		// The inline wording is pinned: a tool call falls back to pi here and now.
		assert.match(state.notifications[0].message, /attempted a tool call, using default compaction/);
		assert.equal(state.notifications[0].level, "warning");
	});

	it("reports a background tool-call failure as deferred, not as a fallback", async () => {
		const { handler, ctx, state } = setup({
			ctx: {
				complete: async () => ({
					content: [{ type: "toolCall" }, { type: "text", text: "S" }],
				}),
			},
		});

		assert.deepEqual(await handler(compactEvent({ reason: "threshold" }), ctx), { cancel: true });
		// Wait instead of flush(): the background request settles on real fs work,
		// which CI schedules slower than this assertion.
		await waitFor(() => state.notifications.length === 1, "background tool-call warning");
		// Nothing compacts yet: the failure defers to the next compaction check.
		assert.match(state.notifications[0].message, /attempted a tool call; retrying at the next compaction check/);

		// Nothing was cached, so the next trigger starts a fresh request.
		assert.deepEqual(await handler(compactEvent({ reason: "threshold" }), ctx), { cancel: true });
		await waitFor(() => state.streamCalls.length === 2, "fresh background request after tool-call failure");
	});

	it("defaults to high reasoning for reasoning models, ignoring the session thinking level", async () => {
		const { handler, sessionCompact, ctx, state, entries } = setup({
			ctx: { model: { reasoning: true }, thinkingLevel: "low" },
		});

		await handler(compactEvent(), ctx);
		sessionCompact({ fromExtension: true });

		assert.equal(state.streamCalls[0].options.reasoning, "high");
		assert.equal((entries[0].data as { thinking?: string }).thinking, "high");
	});

	it("uses the configured compaction.thinking as reasoning", async () => {
		const { handler, ctx, state } = setup({
			settings: { compaction: { model: "prov/mdl", thinking: "low" } },
			ctx: { model: { reasoning: true }, thinkingLevel: "high" },
		});

		await handler(compactEvent(), ctx);

		assert.equal(state.streamCalls[0].options.reasoning, "low");
	});

	it("follows the session thinking level when compaction.thinking is auto", async () => {
		const { handler, ctx, state } = setup({
			settings: { compaction: { model: "prov/mdl", thinking: "auto" } },
			ctx: { model: { reasoning: true }, thinkingLevel: "medium" },
		});

		await handler(compactEvent(), ctx);

		assert.equal(state.streamCalls[0].options.reasoning, "medium");
	});

	it("omits the reasoning option when thinking is auto and the session level is off", async () => {
		const { handler, ctx, state } = setup({
			settings: { compaction: { model: "prov/mdl", thinking: "auto" } },
			ctx: { model: { reasoning: true }, thinkingLevel: "off" },
		});

		await handler(compactEvent(), ctx);

		assert.ok(!("reasoning" in state.streamCalls[0].options));
	});

	it("omits the reasoning option when thinking is auto and the session level is unset", async () => {
		const { handler, ctx, state } = setup({
			settings: { compaction: { model: "prov/mdl", thinking: "auto" } },
			ctx: { model: { reasoning: true } },
		});

		await handler(compactEvent(), ctx);

		assert.ok(!("reasoning" in state.streamCalls[0].options));
	});

	it("omits the reasoning option when compaction.thinking is off", async () => {
		const { handler, ctx, state } = setup({
			settings: { compaction: { model: "prov/mdl", thinking: "off" } },
			ctx: { model: { reasoning: true }, thinkingLevel: "high" },
		});

		await handler(compactEvent(), ctx);

		assert.ok(!("reasoning" in state.streamCalls[0].options));
	});

	it("omits the reasoning option for non-reasoning models regardless of thinking config", async () => {
		const { handler, ctx, state } = setup({
			settings: { compaction: { model: "prov/mdl", thinking: "high" } },
			ctx: { model: { reasoning: false }, thinkingLevel: "high" },
		});

		await handler(compactEvent(), ctx);

		assert.ok(!("reasoning" in state.streamCalls[0].options));
	});

	it("session thinking override beats the settings value", async () => {
		const { handler, ctx, state } = setup({
			settings: { compaction: { model: "prov/mdl", thinking: "high" } },
			getRuntimeThinking: () => "low",
			ctx: { model: { reasoning: true }, thinkingLevel: "high" },
		});

		await handler(compactEvent(), ctx);

		assert.equal(state.streamCalls[0].options.reasoning, "low");
	});

	it("an empty session thinking override forces reasoning off for the session", async () => {
		const { handler, ctx, state } = setup({
			settings: { compaction: { model: "prov/mdl", thinking: "high" } },
			getRuntimeThinking: () => "",
			ctx: { model: { reasoning: true }, thinkingLevel: "high" },
		});

		await handler(compactEvent(), ctx);

		assert.ok(!("reasoning" in state.streamCalls[0].options));
	});

	it("a session thinking override of auto follows the session thinking level", async () => {
		const { handler, ctx, state } = setup({
			settings: { compaction: { model: "prov/mdl", thinking: "high" } },
			getRuntimeThinking: () => "auto",
			ctx: { model: { reasoning: true }, thinkingLevel: "medium" },
		});

		await handler(compactEvent(), ctx);

		assert.equal(state.streamCalls[0].options.reasoning, "medium");
	});

	it("sends a non-empty sessionId", async () => {
		const { handler, ctx, state } = setup();

		await handler(compactEvent(), ctx);

		const { sessionId } = state.streamCalls[0].options;
		assert.equal(typeof sessionId, "string");
		assert.ok(sessionId && sessionId.length > 0);
	});

	it("uses the native prompt and stays quiet when the override path is missing", async () => {
		const { handler, ctx, state } = setup({ promptOverridePath: MISSING_OVERRIDE });

		const result = await handler(compactEvent(), ctx);

		assert.ok(result);
		// Success is confirmed, not silent: exactly the one info notification.
		assert.equal(state.notifications.length, 1);
		assert.match(state.notifications[0].message, /summary via prov\/mdl/);
		const call = state.streamCalls[0];
		assert.equal(call.context.systemPrompt, SUMMARIZATION_SYSTEM_PROMPT);
		assert.ok(call.context.messages[0].content[0].text.includes(SUMMARIZATION_PROMPT));
	});
});

describe("background compaction dispatch", () => {
	const THRESHOLD = { reason: "threshold" } as const;

	it("cancels the first threshold trigger and starts the request in the background", async () => {
		const deferred = deferredComplete();
		const { handler, ctx, state } = setup({ ctx: { complete: deferred.complete } });
		const event = compactEvent(THRESHOLD);

		assert.deepEqual(await handler(event, ctx), { cancel: true });
		await waitFor(() => state.streamCalls.length === 1, "background summary request");

		// The request owns its signal; the trigger's signal dies with the turn.
		assert.notEqual(state.streamCalls[0].options.signal, event.signal);
		assert.equal(deferred.pendingCount(), 1);
		// Nothing is confirmed until the request itself completes.
		assert.ok(!notifiedWith(state, /summary via/));

		// A second threshold trigger while it is in flight defers again, nothing new starts.
		assert.deepEqual(await handler(compactEvent(THRESHOLD), ctx), { cancel: true });
		assert.equal(state.streamCalls.length, 1);
	});

	it("lands the cached summary on the next threshold trigger with the original cut point", async () => {
		const deferred = deferredComplete();
		const { handler, ctx, state } = setup({ ctx: { complete: deferred.complete } });

		assert.deepEqual(
			await handler(compactEvent({ reason: "threshold", preparation: { firstKeptEntryId: "cut-1", tokensBefore: 41_000 } }), ctx),
			{ cancel: true },
		);
		await waitFor(() => deferred.pendingCount() === 1, "background summary request");
		deferred.resolve({ content: [{ type: "text", text: "BG" }], usage: { input: 5, output: 6 } });
		await flush();

		// The notice reports background completion once; landing is silent to
		// avoid duplicates.
		assert.ok(notifiedWith(state, /background summary via prov\/mdl \(5 → 6 tokens\)/));

		const result = await handler(
			compactEvent({ reason: "threshold", preparation: { firstKeptEntryId: "cut-2", tokensBefore: 60_000 } }),
			ctx,
		);

		// The snapshot taken at trigger time is authoritative, not the later event's.
		assert.deepEqual(result, {
			compaction: { summary: "BG", firstKeptEntryId: "cut-1", tokensBefore: 41_000, usage: { input: 5, output: 6 } },
		});
		assert.equal(state.streamCalls.length, 1);
		assert.equal(countNotified(state, /background summary via prov\/mdl \(5 → 6 tokens\)/), 1);
	});

	it("prompts pi to land a finished background summary immediately when the agent is idle", async () => {
		const deferred = deferredComplete();
		// The fake's compact() replays pi's manual path: re-invoke the registered
		// session_before_compact handler, so the test exercises the real handoff
		// (proactive call → re-entry → landReady) instead of trusting the counter.
		let reenter: () => void = () => {};
		let landed: SessionBeforeCompactResult | undefined;
		const { handler, ctx, state } = setup({
			ctx: {
				complete: deferred.complete,
				compact: () => reenter(),
			},
		});
		reenter = () => {
			void handler(compactEvent({ reason: "manual" }), ctx).then((result) => {
				landed = result;
			});
		};

		assert.deepEqual(
			await handler(compactEvent({ reason: "threshold", preparation: { firstKeptEntryId: "cut-1", tokensBefore: 41_000 } }), ctx),
			{ cancel: true },
		);
		await waitFor(() => deferred.pendingCount() === 1, "background summary request");
		assert.equal(state.compactCalls, 0, "nothing to land while the request is in flight");

		deferred.resolve({ content: [{ type: "text", text: "BG" }], usage: { input: 5, output: 6 } });
		await waitFor(() => landed !== undefined, "proactive ctx.compact() re-entry landed the summary");

		// The re-entry consumed the cache: the original cut point, no new request.
		assert.deepEqual(landed, {
			compaction: { summary: "BG", firstKeptEntryId: "cut-1", tokensBefore: 41_000, usage: { input: 5, output: 6 } },
		});
		assert.equal(state.compactCalls, 1);
		assert.equal(state.streamCalls.length, 1);
	});

	it("does not land proactively while the agent is streaming", async () => {
		const deferred = deferredComplete();
		const { handler, ctx, state } = setup({ ctx: { complete: deferred.complete, isIdle: false } });

		assert.deepEqual(await handler(compactEvent({ reason: "threshold" }), ctx), { cancel: true });
		await waitFor(() => deferred.pendingCount() === 1, "background summary request");
		deferred.resolve({ content: [{ type: "text", text: "BG" }] });
		await waitFor(() => notifiedWith(state, /background summary via prov\/mdl/), "completion notice");

		await flush();
		assert.equal(state.compactCalls, 0, "the streaming turn's own post-run check must land the summary");
	});

	it("defers proactive landing while a trigger is awaiting the in-flight summary", async () => {
		const deferred = deferredComplete();
		const { handler, ctx, state } = setup({ ctx: { complete: deferred.complete } });

		assert.deepEqual(await handler(compactEvent({ reason: "threshold" }), ctx), { cancel: true });
		await waitFor(() => deferred.pendingCount() === 1, "background summary request");

		// A manual trigger parks on the in-flight summary; completing it must feed
		// the awaiting trigger, not fire a nested ctx.compact() that would consume
		// the cache first.
		const manual = handler(compactEvent({ reason: "manual" }), ctx);
		await flush();
		deferred.resolve({ content: [{ type: "text", text: "BG" }] });
		const result = await manual;

		assert.equal(result?.compaction?.summary, "BG");
		assert.equal(result?.compaction?.firstKeptEntryId, "e1");
		assert.equal(state.compactCalls, 0, "no nested compact while a trigger is awaiting");
	});

	it("uses a ready summary for manual compaction", async () => {
		const deferred = deferredComplete();
		const { handler, ctx, state } = setup({ ctx: { complete: deferred.complete } });

		await handler(compactEvent({ reason: "threshold", preparation: { firstKeptEntryId: "cut-1" } }), ctx);
		await waitFor(() => deferred.pendingCount() === 1, "background summary request");
		deferred.resolve({ content: [{ type: "text", text: "BG" }] });
		await flush();
		assert.ok(notifiedWith(state, /background summary via prov\/mdl/));

		const result = await handler(compactEvent({ reason: "manual", preparation: { firstKeptEntryId: "later" } }), ctx);

		assert.equal(result?.compaction?.summary, "BG");
		assert.equal(result?.compaction?.firstKeptEntryId, "cut-1");
		assert.equal(state.streamCalls.length, 1, "no second request for a cached summary");
		assert.equal(countNotified(state, /summary via prov\/mdl/), 1, "landing must not repeat the completion notice");
		assert.equal(countNotified(state, /(?<!background )summary via prov\/mdl/), 0, "the inline wording never appears for a background summary");
	});

	it("awaits an in-flight request for manual compaction", async () => {
		const deferred = deferredComplete();
		const { handler, ctx, state } = setup({ ctx: { complete: deferred.complete } });

		await handler(compactEvent({ reason: "threshold", preparation: { firstKeptEntryId: "cut-1" } }), ctx);
		await waitFor(() => deferred.pendingCount() === 1, "background summary request");

		let settled = false;
		const manual = handler(compactEvent({ reason: "manual" }), ctx).finally(() => {
			settled = true;
		});
		await flush();
		assert.equal(settled, false, "manual compaction must wait for the in-flight summary");

		deferred.resolve({ content: [{ type: "text", text: "BG" }] });
		const result = await manual;

		assert.equal(result?.compaction?.summary, "BG");
		assert.equal(result?.compaction?.firstKeptEntryId, "cut-1");
		assert.equal(state.streamCalls.length, 1);
		assert.equal(countNotified(state, /background summary via prov\/mdl/), 1);
	});

	it("blocks overflow inline and never cancels", async () => {
		const deferred = deferredComplete();
		const { handler, ctx, state } = setup({ ctx: { complete: deferred.complete } });
		const event = compactEvent({ reason: "overflow" });

		const pending = handler(event, ctx);
		await waitFor(() => deferred.pendingCount() === 1, "overflow summary request");
		assert.equal(state.streamCalls[0].options.signal, event.signal);
		deferred.resolve({ content: [{ type: "text", text: "OVERFLOW" }] });
		const result = await pending;

		assert.equal(result?.cancel, undefined);
		assert.equal(result?.compaction?.summary, "OVERFLOW");
		assert.equal(result?.compaction?.firstKeptEntryId, "e1");
	});

	it("uses a ready summary for overflow instead of cancelling", async () => {
		const deferred = deferredComplete();
		const { handler, ctx, state } = setup({ ctx: { complete: deferred.complete } });

		await handler(compactEvent({ reason: "threshold", preparation: { firstKeptEntryId: "cut-1" } }), ctx);
		await waitFor(() => deferred.pendingCount() === 1, "background summary request");
		deferred.resolve({ content: [{ type: "text", text: "BG" }] });
		await flush();
		assert.ok(notifiedWith(state, /background summary via prov\/mdl/));

		const result = await handler(compactEvent({ reason: "overflow", preparation: { firstKeptEntryId: "later" } }), ctx);

		assert.equal(result?.cancel, undefined);
		assert.equal(result?.compaction?.summary, "BG");
		assert.equal(result?.compaction?.firstKeptEntryId, "cut-1");
		assert.equal(state.streamCalls.length, 1);
		assert.equal(countNotified(state, /summary via prov\/mdl/), 1, "landing must not repeat the completion notice");
	});

	it("clears state after a background failure so the next trigger falls back to pi's default", async () => {
		const { handler, ctx, state } = setup({
			ctx: {
				complete: async () => {
					throw new Error("boom");
				},
			},
		});

		assert.deepEqual(await handler(compactEvent({ reason: "threshold" }), ctx), { cancel: true });
		await waitFor(() => notifiedWith(state, /compaction failed \(boom\)/), "background failure notice");

		// The retry ladder ran in the background and reported exactly one warning.
		assert.equal(state.streamCalls.length, 3);
		assert.equal(state.notifications.length, 1);
		assert.equal(state.notifications[0].level, "warning");

		// Nothing is cached, so the next trigger runs inline and hands back to pi.
		assert.equal(await handler(compactEvent({ reason: "manual" }), ctx), undefined);
		assert.equal(state.streamCalls.length, 6);
	});

	it("aborts the in-flight request on session_shutdown", async () => {
		const deferred = deferredComplete();
		const { handler, ctx, state, sessionShutdown } = setup({ ctx: { complete: deferred.complete } });

		assert.deepEqual(await handler(compactEvent({ reason: "threshold" }), ctx), { cancel: true });
		await waitFor(() => deferred.pendingCount() === 1, "background summary request");
		const signal = state.streamCalls[0].options.signal;
		assert.equal(signal?.aborted, false);

		sessionShutdown();

		assert.equal(signal?.aborted, true);
		// The cleared slot starts a fresh request; the aborted one cannot land.
		assert.deepEqual(await handler(compactEvent({ reason: "threshold" }), ctx), { cancel: true });
		await waitFor(() => state.streamCalls.length === 2, "second background summary request");
		assert.equal(deferred.pendingCount(), 2);
	});

	it("clears state when pi-compact is turned off mid-flight", async () => {
		let runtime: string | undefined;
		const deferred = deferredComplete();
		const { handler, ctx, state } = setup({
			getRuntimeModel: () => runtime,
			ctx: { complete: deferred.complete },
		});

		assert.deepEqual(await handler(compactEvent({ reason: "threshold" }), ctx), { cancel: true });
		await waitFor(() => deferred.pendingCount() === 1, "background summary request");
		const signal = state.streamCalls[0].options.signal;

		runtime = "";
		assert.equal(await handler(compactEvent({ reason: "manual" }), ctx), undefined);
		assert.equal(signal?.aborted, true);

		// A late result must not resurrect the cache while interception is off.
		deferred.resolve({ content: [{ type: "text", text: "late" }] });
		await flush();
		assert.equal(await handler(compactEvent({ reason: "manual" }), ctx), undefined);
		assert.equal(state.streamCalls.length, 1);
	});

	it("clears in-flight state when the model becomes unresolvable, so a stale cache never lands", async () => {
		let runtime: string | undefined;
		const deferred = deferredComplete();
		const { handler, ctx, state } = setup({
			getRuntimeModel: () => runtime,
			ctx: { complete: deferred.complete, find: (provider) => (provider === "prov" ? { reasoning: false } : undefined) },
		});

		assert.deepEqual(
			await handler(compactEvent({ reason: "threshold", preparation: { firstKeptEntryId: "cut-1" } }), ctx),
			{ cancel: true },
		);
		await waitFor(() => deferred.pendingCount() === 1, "background summary request");

		// A fallback to pi's default compaction may append an entry the snapshot
		// does not cover; the in-flight request's stale cache must never land.
		runtime = "bad/none";
		assert.equal(await handler(compactEvent({ reason: "manual", preparation: { firstKeptEntryId: "cut-2" } }), ctx), undefined);
		assert.ok(notifiedWith(state, /model "bad\/none" not found/));

		deferred.resolve({ content: [{ type: "text", text: "late" }] });
		await flush();
		assert.equal(await handler(compactEvent({ reason: "manual", preparation: { firstKeptEntryId: "cut-3" } }), ctx), undefined);
		assert.equal(state.streamCalls.length, 1, "the stale background result must not trigger anything");
	});

	it("aborts the in-flight request on the session_start reset", async () => {
		const deferred = deferredComplete();
		const { handler, ctx, state, reset } = setup({ ctx: { complete: deferred.complete } });

		assert.deepEqual(await handler(compactEvent({ reason: "threshold" }), ctx), { cancel: true });
		await waitFor(() => deferred.pendingCount() === 1, "background summary request");
		const signal = state.streamCalls[0].options.signal;
		assert.equal(signal?.aborted, false);

		reset();

		assert.equal(signal?.aborted, true);
		// The late result must be dropped, not cached for the new session.
		deferred.resolve({ content: [{ type: "text", text: "late" }] });
		await flush();
		assert.deepEqual(await handler(compactEvent({ reason: "threshold" }), ctx), { cancel: true });
		await waitFor(() => state.streamCalls.length === 2, "fresh background request after reset");
	});

	it("does not re-notify when a completed summary is discarded without landing", async () => {
		const deferred = deferredComplete();
		const { handler, ctx, state, sessionShutdown, reset } = setup({ ctx: { complete: deferred.complete } });

		assert.deepEqual(await handler(compactEvent(THRESHOLD), ctx), { cancel: true });
		await waitFor(() => deferred.pendingCount() === 1, "background summary request");
		deferred.resolve({ content: [{ type: "text", text: "BG" }] });
		await flush();
		assert.equal(countNotified(state, /background summary via prov\/mdl/), 1);

		// The session_start reset discards the cache; discarding adds no notice.
		reset();
		assert.equal(state.notifications.length, 1);

		// Same for session_shutdown after a second cycle completes.
		assert.deepEqual(await handler(compactEvent(THRESHOLD), ctx), { cancel: true });
		await waitFor(() => deferred.pendingCount() === 1, "second background summary request");
		deferred.resolve({ content: [{ type: "text", text: "BG2" }] });
		await flush();
		assert.equal(state.notifications.length, 2);
		sessionShutdown();
		assert.equal(state.notifications.length, 2, "shutdown discards silently");
	});

	it("caches the summary even when the completion notify throws", async () => {
		const deferred = deferredComplete();
		const { handler, ctx, state } = setup({ ctx: { complete: deferred.complete, notifyThrows: true } });

		assert.deepEqual(await handler(compactEvent(THRESHOLD), ctx), { cancel: true });
		await waitFor(() => deferred.pendingCount() === 1, "background summary request");
		deferred.resolve({ content: [{ type: "text", text: "BG" }] });
		await flush();

		// The never-rejects promise swallowed the throwing notify; the notice was
		// attempted once and the summary must still be cached and landable.
		assert.deepEqual(state.notifications, [
			{ message: "pi-compact: background summary via prov/mdl", level: "info" },
		]);
		const result = await handler(compactEvent({ reason: "manual", preparation: { firstKeptEntryId: "cut-1" } }), ctx);
		assert.equal(result?.compaction?.summary, "BG");
		assert.equal(state.notifications.length, 1, "landing adds no notice");
	});
});

describe("summary card entry", () => {
	it("appends a card naming the model when pi accepts the extension compaction", async () => {
		const { handler, sessionCompact, ctx, entries } = setup();

		await handler(compactEvent(), ctx);
		sessionCompact({ fromExtension: true });

		assert.equal(entries.length, 1);
		assert.equal(entries[0].customType, "pi-compact");
		assert.deepEqual(entries[0].data, {
			model: "prov/mdl",
			prompt: "native",
			thinking: "off",
			usage: { input: 1, output: 2 },
		});
	});

	it("marks the card when the override prompt was used", async () => {
		rmSync(PROMPT_DIR, { recursive: true, force: true });
		mkdirSync(PROMPT_DIR, { recursive: true });
		writeFileSync(PROMPT_PATH, "my override", "utf-8");
		const { handler, sessionCompact, ctx, entries } = setup({ promptOverridePath: PROMPT_PATH });

		await handler(compactEvent(), ctx);
		sessionCompact({ fromExtension: true });

		assert.equal(entries[0].data && (entries[0].data as { prompt: string }).prompt, "override");
	});

	it("appends nothing for native compactions", async () => {
		const { handler, sessionCompact, ctx, entries } = setup();

		await handler(compactEvent(), ctx);
		sessionCompact({ fromExtension: false });

		assert.deepEqual(entries, []);
	});

	it("appends nothing when the hook fell back and never delivered a summary", async () => {
		const { handler, sessionCompact, ctx, entries } = setup({ settings: {} });

		await handler(compactEvent(), ctx);
		sessionCompact({ fromExtension: true });

		assert.deepEqual(entries, []);
	});

	it("consumes the card on the first accepted compaction only", async () => {
		const { handler, sessionCompact, ctx, entries } = setup();

		await handler(compactEvent(), ctx);
		sessionCompact({ fromExtension: true });
		sessionCompact({ fromExtension: true });

		assert.equal(entries.length, 1);
	});
});

describe("summary card renderer", () => {
	it("registers under the pi-compact entry type", () => {
		const { pi, state } = fakePi({ settings: {} });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });

		assert.ok(state.entryRenderers instanceof Map);
		assert.ok(state.entryRenderers.has("pi-compact"));
	});

	it("renders the model and token counts", () => {
		const { pi, state } = fakePi({ settings: {} });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		// No cached fields: the old format survives for cards created before
	// cacheRead/cacheWrite were captured.
		const lines = renderCard(summaryCardRenderer(state.entryRenderers), {
			model: "opencode-go/beam-free",
			prompt: "native",
			thinking: "high",
			usage: { input: 9_347, output: 4_692 },
		});

		assert.match(lines.join("\n"), /pi-compact: summary via opencode-go\/beam-free @ high effort \(9,347 → 4,692 tokens\)/);
	});

	it("renders the total prompt tokens and the cached split", () => {
		const { pi, state } = fakePi({ settings: {} });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const lines = renderCard(summaryCardRenderer(state.entryRenderers), {
			model: "opencode-go/beam-free",
			prompt: "native",
			thinking: "high",
			usage: { input: 2_721, output: 2_718, cacheRead: 0, cacheWrite: 69_703 },
		});

		assert.match(lines.join("\n"), /\(72,424 → 2,718 tokens; 69,703 cached\)/);
	});

	it("breaks out the cached split when read and write are both reported", () => {
		const { pi, state } = fakePi({ settings: {} });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const lines = renderCard(summaryCardRenderer(state.entryRenderers), {
			model: "prov/mdl",
			prompt: "native",
			usage: { input: 100, output: 50, cacheRead: 64, cacheWrite: 69_703 },
		});

		assert.match(lines.join("\n"), /\(69,867 → 50 tokens; 69,767 cached \(64 read \/ 69,703 written\)\)/);
	});

	it("omits the cached split when the provider reports zero cached tokens", () => {
		const { pi, state } = fakePi({ settings: {} });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const lines = renderCard(summaryCardRenderer(state.entryRenderers), {
			model: "prov/mdl",
			prompt: "native",
			usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		});

		assert.match(lines.join("\n"), /\(1 → 2 tokens\)/);
	});

	it("omits token counts when usage is missing", () => {
		const { pi, state } = fakePi({ settings: {} });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const lines = renderCard(summaryCardRenderer(state.entryRenderers), {
			model: "prov/mdl",
			prompt: "native",
		});

		assert.match(lines.join("\n"), /pi-compact: summary via prov\/mdl\s*\n/);
	});

	it("omits the effort segment when thinking was off", () => {
		const { pi, state } = fakePi({ settings: {} });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const lines = renderCard(summaryCardRenderer(state.entryRenderers), {
			model: "prov/mdl",
			prompt: "native",
			thinking: "off",
		});

		assert.match(lines.join("\n"), /pi-compact: summary via prov\/mdl\s*\n/);
		assert.ok(!lines.join("\n").includes("effort"));
	});

	it("renders nothing for a card without a model", () => {
		const { pi, state } = fakePi({ settings: {} });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const lines = renderCard(summaryCardRenderer(state.entryRenderers), {});

		assert.deepEqual(lines, []);
	});
});

describe("/pi-compact command", () => {
	function setupCommand(settings: unknown, ctxOptions: FakeCtxOptions = {}, promptPath = MISSING_OVERRIDE, agentDir?: string) {
		const { pi, handlers, commands } = fakePi({ settings });
		defaultExtension(pi, { promptOverridePath: promptPath, agentDir });
		const run = commandHandler(commands, "pi-compact");
		const { ctx, state } = fakeCtx({ model: { reasoning: false }, ...ctxOptions });
		return {
			run: (args: string) => run(args, ctx as unknown as ExtensionCommandContext),
			handler: compactHandler(handlers),
			commands,
			ctx,
			state,
		};
	}

	it("bare invocation shows the status without a picker", async () => {
		const { run, state } = setupCommand({});

		await run("");

		// pi's status line replaces the previous notify, so the whole status
		// must arrive as one multi-line message.
		assert.equal(state.notifications.length, 1);
		assert.match(state.notifications[0].message, /pi-compact model: not configured\n/);
		assert.match(state.notifications[0].message, /pi-compact thinking: high \(default\)\n/);
		assert.match(state.notifications[0].message, /\n?pi-compact prompt: native/);
		assert.equal(state.notifications[0].level, "info");
		assert.equal(state.customCalls.length, 0);
	});

	it("bare status carries settings warnings in its single message at warning level", async () => {
		const { run, state } = setupCommand({ compaction: { model: 123 } });

		await run("");

		assert.equal(state.notifications.length, 1);
		assert.equal(state.notifications[0].level, "warning");
		assert.match(state.notifications[0].message, /expected a string/);
		assert.match(state.notifications[0].message, /pi-compact model/);
	});

	it("bare status derives the threshold from the session model's context window", async () => {
		const { run, state } = setupCommand(
			{},
			{ model: { provider: "prov", id: "mdl", contextWindow: 1_000_000, reasoning: false } },
		);

		await run("");

		assert.match(state.notifications[0].message, /pi-compact reserveTokens: 16384 \(pi default\)/);
		assert.match(
			state.notifications[0].message,
			/pi-compact threshold: ~98% \(auto-compaction fires when context exceeds 983,616 of 1,000,000 tokens\)/,
		);
	});

	it("bare status reports an inactive threshold when compaction is disabled", async () => {
		const { run, state } = setupCommand(
			{ compaction: { enabled: false } },
			{ model: { provider: "prov", id: "mdl", contextWindow: 1_000_000, reasoning: false } },
		);

		await run("");

		assert.match(state.notifications[0].message, /pi-compact enabled: false \(settings\)/);
		assert.match(
			state.notifications[0].message,
			/pi-compact threshold: inactive \(auto-compaction is disabled — would fire at ~98%, exceeding 983,616 of 1,000,000 tokens\)/,
		);
	});

	it("bare status resolves per-model overrides through the session model", async () => {
		const { run, state } = setupCommand(
			{ compaction: { modelOverrides: { "prov/mdl": { reserveTokens: 100_000 } } } },
			{ model: { provider: "prov", id: "mdl", contextWindow: 1_000_000, reasoning: false } },
		);

		await run("");

		assert.match(state.notifications[0].message, /pi-compact reserveTokens: 100000 \(model override\)/);
		assert.match(
			state.notifications[0].message,
			/pi-compact threshold: ~90% \(auto-compaction fires when context exceeds 900,000 of 1,000,000 tokens\)/,
		);
	});

	it("opens the model picker with the model status in its title", async () => {
		const { run, state } = setupCommand({}, { customKeys: ["\x1b"] });

		await run("model");

		// The prompt-status line is still notified; the model status moved into the title.
		assert.ok(notifiedWith(state, /prompt: native/));
		assert.equal(state.customCalls.length, 1);
		assert.match(state.customCalls[0].render(100).join("\n"), /not configured/);
		// Cancelling the picker leaves no state change.
		assert.equal(state.streamCalls.length, 0);
	});

	it("prints text status when there is no UI", async () => {
		const { pi, commands } = fakePi({ settings: {} });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const run = commandHandler(commands, "pi-compact");
		const { ctx, state } = fakeCtx({ hasUI: false, model: { reasoning: false } });
		const logged: string[] = [];
		const originalLog = console.log;
		console.log = (message?: string) => {
			if (typeof message === "string") logged.push(message);
		};
		try {
			await run("", ctx as unknown as ExtensionCommandContext);
		} finally {
			console.log = originalLog;
		}

		assert.deepEqual(state.notifications, []);
		assert.deepEqual(state.customCalls, []);
		assert.ok(logged.some((line) => /not configured/.test(line)));
		assert.ok(logged.some((line) => /prompt: native/.test(line)));
		assert.ok(logged.some((line) => /pi-compact thinking: high \(default\)/.test(line)));
	});

	it("picker selection sets the session override", async () => {
		const { pi, handlers, commands } = fakePi({ settings: {} });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const run = commandHandler(commands, "pi-compact");
		const { ctx, state } = fakeCtx({
			model: { reasoning: false },
			scopedModels: [
				{ model: { provider: "prov", id: "mdl" } },
				{ model: { provider: "other", id: "m2" } },
			],
			customKeys: ["\r"],
		});

		await run("model", ctx as unknown as ExtensionCommandContext);

		const rendered = state.customCalls[0].render(100).join("\n");
		assert.match(rendered, /prov\/mdl/);
		assert.match(rendered, /other\/m2/);
		assert.match(rendered, /off — pi default compaction/);
		assert.ok(notifiedWith(state, /will use prov\/mdl for this session/));

		// The selection intercepts the next compaction.
		const result = await compactHandler(handlers)(compactEvent(), ctx);
		assert.ok(result?.compaction);
		assert.deepEqual(state.findCalls.at(-1), { provider: "prov", modelId: "mdl" });
	});

	it("picker marks the active model and offers off", async () => {
		const { pi, handlers, commands } = fakePi({ settings: CONFIGURED });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const run = commandHandler(commands, "pi-compact");
		const { ctx, state } = fakeCtx({
			model: { reasoning: false },
			scopedModels: [{ model: { provider: "prov", id: "mdl" } }],
			customKeys: ["\x1b[B", "\r"],
		});

		await run("model", ctx as unknown as ExtensionCommandContext);

		// "prov/mdl" is active (settings model) and the off entry is selectable.
		const rendered = state.customCalls[0].render(100).join("\n");
		assert.match(rendered, /prov\/mdl \(active\)/);
		assert.ok(notifiedWith(state, /disabled for this session/));
		assert.equal(await compactHandler(handlers)(compactEvent(), ctx), undefined);
		assert.equal(state.streamCalls.length, 0);
	});

	it("prefers the lowest-rank label among equal-id models", async () => {
		const { pi, commands } = fakePi({ settings: {} });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const run = commandHandler(commands, "pi-compact");
		const { ctx, state } = fakeCtx({
			model: { reasoning: false },
			scopedModels: [
				{ model: { provider: "prov", id: "mdl", label: "hf cache", rank: 2 } },
				{ model: { provider: "prov", id: "mdl", label: "preset", rank: 0 } },
			],
			customKeys: ["\r"],
		});

		await run("model", ctx as unknown as ExtensionCommandContext);

		const rendered = state.customCalls[0].render(100).join("\n");
		assert.match(rendered, /prov\/mdl \(preset\)/);
		assert.doesNotMatch(rendered, /hf cache/);
	});

	it("disables interception for the session on \"off\"", async () => {
		const { run, handler, ctx, state } = setupCommand(CONFIGURED);

		await run("off");
		assert.ok(notifiedWith(state, /disabled for this session/));

		assert.equal(await handler(compactEvent(), ctx), undefined);
		assert.equal(state.streamCalls.length, 0);
	});

	it("sets a validated session override that intercepts compaction", async () => {
		const { run, handler, ctx, state } = setupCommand({});

		await run("prov/mdl");
		assert.ok(notifiedWith(state, /will use prov\/mdl/));

		const result = await handler(compactEvent(), ctx);
		assert.ok(result?.compaction);
		assert.equal(state.streamCalls.length, 1);
		assert.deepEqual(state.findCalls.at(-1), { provider: "prov", modelId: "mdl" });
	});

	it("rejects an unknown model without changing session state", async () => {
		const { run, handler, ctx, state } = setupCommand({});

		await run("badmodel");
		assert.equal(state.notifications.length, 1);
		assert.match(state.notifications[0].message, /model "badmodel" not found/);
		assert.equal(state.notifications[0].level, "error");

		assert.equal(await handler(compactEvent(), ctx), undefined);
		assert.equal(state.streamCalls.length, 0);
	});

	it("rejects a registry miss without changing session state", async () => {
		const { pi, handlers, commands } = fakePi({ settings: CONFIGURED });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const run = commandHandler(commands, "pi-compact");
		const rejected = fakeCtx({ model: undefined });

		await run("prov/missing", rejected.ctx as unknown as ExtensionCommandContext);

		assert.deepEqual(rejected.state.findCalls, [{ provider: "prov", modelId: "missing" }]);
		assert.equal(rejected.state.notifications.length, 1);
		assert.match(rejected.state.notifications[0].message, /model "prov\/missing" not found/);
		assert.equal(rejected.state.notifications[0].level, "error");

		// The rejected spec was not recorded: settings (prov/mdl) still intercept.
		const accepted = fakeCtx({ model: { reasoning: false } });
		const result = await compactHandler(handlers)(compactEvent(), accepted.ctx);
		assert.ok(result?.compaction);
		assert.equal(accepted.state.streamCalls.length, 1);
		assert.deepEqual(accepted.state.findCalls, [{ provider: "prov", modelId: "mdl" }]);
	});

	it("ctrl+s saves the selection to settings and applies this session", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		const { run, handler, ctx, state } = setupCommand(
			{},
			{ scopedModels: [{ model: { provider: "prov", id: "mdl" } }, { model: { provider: "other", id: "m2" } }], customKeys: ["\x13"] },
			MISSING_OVERRIDE,
			AGENT_DIR,
		);

		await run("model");

		assert.deepEqual(JSON.parse(readFileSync(SETTINGS_PATH, "utf-8")), { compaction: { model: "prov/mdl" } });
		assert.ok(notifiedWith(state, /will use prov\/mdl \(saved to settings/));

		// Applies to the current session immediately.
		const result = await handler(compactEvent(), ctx);
		assert.ok(result?.compaction);
		assert.deepEqual(state.findCalls.at(-1), { provider: "prov", modelId: "mdl" });
	});

	it("ctrl+s on the off entry removes compaction.model from settings", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		writeFileSync(SETTINGS_PATH, JSON.stringify({ defaultModel: "keep", compaction: { reserveTokens: 100, model: "prov/mdl" } }), "utf-8");
		const { run, handler, ctx, state } = setupCommand(
			CONFIGURED,
			{ scopedModels: [{ model: { provider: "prov", id: "mdl" } }], customKeys: ["\x1b[B", "\x13"] },
			MISSING_OVERRIDE,
			AGENT_DIR,
		);

		await run("model");

		// Only compaction.model is removed; sibling keys are preserved.
		assert.deepEqual(JSON.parse(readFileSync(SETTINGS_PATH, "utf-8")), { defaultModel: "keep", compaction: { reserveTokens: 100 } });
		assert.ok(notifiedWith(state, /disabled \(settings updated/));

		// Session is off: settings never intercept.
		assert.equal(await handler(compactEvent(), ctx), undefined);
		assert.equal(state.streamCalls.length, 0);
	});

	it("completes the thinking subcommand", () => {
		const { commands } = setupCommand({});
		const completions = commands.get("pi-compact")?.getArgumentCompletions?.("") ?? [];
		assert.ok(completions.some((item) => item.value === "thinking"));
	});

	it("thinking picker selection sets the session override", async () => {
		const { run, handler, ctx, state } = setupCommand(CONFIGURED, {
			model: { reasoning: true },
			thinkingLevel: "high",
			customKeys: ["\x1b[B", "\x1b[B", "\x1b[B", "\r"],
		});

		await run("thinking");

		const rendered = state.customCalls[0].render(100).join("\n");
		assert.match(rendered, /pi-compact thinking — current: high \(default\)/);
		assert.match(rendered, /auto/);
		assert.ok(notifiedWith(state, /will think at low for this session/));

		// The override intercepts the next compaction with low reasoning.
		await handler(compactEvent(), ctx);
		assert.equal(state.streamCalls[0].options.reasoning, "low");
	});

	it("thinking picker off disables reasoning for the session", async () => {
		const { run, handler, ctx, state } = setupCommand(CONFIGURED, {
			model: { reasoning: true },
			customKeys: ["\x1b[B", "\r"],
		});

		await run("thinking");

		assert.ok(notifiedWith(state, /thinking off for this session/));

		// Compaction is still intercepted, but without the reasoning option.
		await handler(compactEvent(), ctx);
		assert.ok(!("reasoning" in state.streamCalls[0].options));
	});

	it("thinking picker escape leaves the session state unchanged", async () => {
		const { run, handler, ctx, state } = setupCommand(CONFIGURED, {
			model: { reasoning: true },
			customKeys: ["\x1b"],
		});

		await run("thinking");

		await handler(compactEvent(), ctx);
		assert.equal(state.streamCalls[0].options.reasoning, "high");
	});

	it("thinking picker marks high active when nothing is configured", async () => {
		const { run, state } = setupCommand({}, { customKeys: ["\x1b"] });

		await run("thinking");

		assert.match(state.customCalls[0].render(100).join("\n"), /high \(active\)/);
	});

	it("session_start clears the session thinking override", async () => {
		const { pi, handlers, commands } = fakePi({ settings: CONFIGURED });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const run = commandHandler(commands, "pi-compact");
		const { ctx, state } = fakeCtx({
			model: { reasoning: true },
			customKeys: ["\x1b[B", "\x1b[B", "\x1b[B", "\r"],
		});
		const handler = compactHandler(handlers);

		await run("thinking", ctx as unknown as ExtensionCommandContext);
		await handler(compactEvent(), ctx);
		assert.equal(state.streamCalls[0].options.reasoning, "low");

		const sessionStart = handlers.get("session_start");
		assert.ok(sessionStart, "no session_start handler registered");
		await sessionStart({ type: "session_start" }, ctx);
		await handler(compactEvent(), ctx);
		assert.equal(state.streamCalls[1].options.reasoning, "high");
	});

	it("thinking ctrl+s saves the selection to settings and applies this session", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		const { run, handler, ctx, state } = setupCommand(
			CONFIGURED,
			{ model: { reasoning: true }, thinkingLevel: "medium", customKeys: ["\x13"] },
			MISSING_OVERRIDE,
			AGENT_DIR,
		);

		await run("thinking");

		// The scratch settings file starts empty, so only thinking is written;
		// sibling-key preservation is covered by the savePermanentSetting tests.
		assert.deepEqual(JSON.parse(readFileSync(SETTINGS_PATH, "utf-8")), {
			compaction: { thinking: "auto" },
		});
		assert.ok(notifiedWith(state, /will think at auto \(saved to settings/));

		// Applies to the current session immediately; "auto" follows the
		// session's thinking level.
		await handler(compactEvent(), ctx);
		assert.equal(state.streamCalls[0].options.reasoning, "medium");
	});

	it("thinking ctrl+s on the off entry persists compaction.thinking as off", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		writeFileSync(SETTINGS_PATH, JSON.stringify({ defaultModel: "keep", compaction: { reserveTokens: 100, thinking: "low" } }), "utf-8");
		const { run, handler, ctx, state } = setupCommand(
			CONFIGURED,
			{ model: { reasoning: true }, customKeys: ["\x1b[B", "\x13"] },
			MISSING_OVERRIDE,
			AGENT_DIR,
		);

		await run("thinking");

		// "off" is a valid persisted level; only compaction.thinking is replaced.
		assert.deepEqual(JSON.parse(readFileSync(SETTINGS_PATH, "utf-8")), {
			defaultModel: "keep",
			compaction: { reserveTokens: 100, thinking: "off" },
		});
		assert.ok(notifiedWith(state, /thinking off \(settings updated/));

		await handler(compactEvent(), ctx);
		assert.ok(!("reasoning" in state.streamCalls[0].options));
	});

	it("prints the thinking status when there is no UI", async () => {
		const { run, state } = setupCommand(CONFIGURED, { hasUI: false });
		const logged: string[] = [];
		const originalLog = console.log;
		console.log = (message?: string) => {
			if (typeof message === "string") logged.push(message);
		};
		try {
			await run("thinking");
		} finally {
			console.log = originalLog;
		}

		assert.deepEqual(state.notifications, []);
		assert.deepEqual(state.customCalls, []);
		assert.ok(logged.some((line) => /pi-compact thinking: high \(default\)/.test(line)));
	});

	it("prints the configured thinking level in the model status when there is no UI", async () => {
		const { pi, commands } = fakePi({ settings: { compaction: { model: "prov/mdl", thinking: "low" } } });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const run = commandHandler(commands, "pi-compact");
		const { ctx, state } = fakeCtx({ hasUI: false, model: { reasoning: false } });
		const logged: string[] = [];
		const originalLog = console.log;
		console.log = (message?: string) => {
			if (typeof message === "string") logged.push(message);
		};
		try {
			await run("model", ctx as unknown as ExtensionCommandContext);
		} finally {
			console.log = originalLog;
		}

		assert.deepEqual(state.customCalls, []);
		assert.ok(logged.some((line) => /pi-compact thinking: low$/.test(line)));
		assert.ok(!logged.some((line) => /pi-compact thinking: high/.test(line)));
	});

	it("marks the off entry active in the thinking picker when the session is off", async () => {
		const { pi, handlers, commands } = fakePi({ settings: { compaction: { model: "prov/mdl", thinking: "low" } } });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const run = commandHandler(commands, "pi-compact");
		const turnOff = fakeCtx({ model: { reasoning: true }, customKeys: ["\x1b[B", "\r"] });
		await run("thinking", turnOff.ctx as unknown as ExtensionCommandContext);

		const reopened = fakeCtx({ model: { reasoning: true }, customKeys: ["\x1b"] });
		await run("thinking", reopened.ctx as unknown as ExtensionCommandContext);

		const rendered = reopened.state.customCalls[0].render(100).join("\n");
		assert.match(rendered, /off \(active\)/);
		assert.doesNotMatch(rendered, /low \(active\)/);
		// The title reports the session-off state with the settings fallback.
		assert.match(rendered, /current: off \(default low\)/);

		// Reopening the picker in the session-off state leaves reasoning off.
		await compactHandler(handlers)(compactEvent(), reopened.ctx);
		assert.ok(!("reasoning" in reopened.state.streamCalls[0].options));
	});

	it("reports the effective fallback when the session thinking is off", async () => {
		const { pi, commands } = fakePi({ settings: { compaction: { model: "prov/mdl", thinking: "low" } } });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const run = commandHandler(commands, "pi-compact");
		const turnOff = fakeCtx({ model: { reasoning: true }, customKeys: ["\x1b[B", "\r"] });
		await run("thinking", turnOff.ctx as unknown as ExtensionCommandContext);

		const status = fakeCtx({ model: { reasoning: true } });
		await run("", status.ctx as unknown as ExtensionCommandContext);

		assert.ok(notifiedWith(status.state, /pi-compact thinking: off \(default low\)/));
	});

	it("reports off with the built-in default when no settings thinking is configured", async () => {
		const { pi, commands } = fakePi({ settings: {} });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const run = commandHandler(commands, "pi-compact");
		const turnOff = fakeCtx({ model: { reasoning: true }, customKeys: ["\x1b[B", "\r"] });
		await run("thinking", turnOff.ctx as unknown as ExtensionCommandContext);

		const status = fakeCtx({ model: { reasoning: true } });
		await run("", status.ctx as unknown as ExtensionCommandContext);

		assert.ok(notifiedWith(status.state, /pi-compact thinking: off \(default high\)/));
	});

	it("reports an error when the settings file is malformed", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		writeFileSync(SETTINGS_PATH, "{not json", "utf-8");
		const { run, handler, ctx, state } = setupCommand(
			{},
			{ scopedModels: [{ model: { provider: "prov", id: "mdl" } }], customKeys: ["\x13"] },
			MISSING_OVERRIDE,
			AGENT_DIR,
		);

		await run("model");

		assert.ok(notifiedWith(state, /could not read .*settings\.json/));
		assert.equal(state.notifications.find((n) => /could not read/.test(n.message))?.level, "error");
		// Nothing was set: no session override, no compaction interception.
		assert.equal(await handler(compactEvent(), ctx), undefined);
		assert.equal(state.streamCalls.length, 0);
	});

	it("completes the subcommands", () => {
		const { commands } = setupCommand({});
		const completions = commands.get("pi-compact")?.getArgumentCompletions?.("");

		assert.deepEqual(
			completions?.map((item) => item.value),
			["model", "thinking", "threshold", "prompt", "prompt reset", "off"],
		);
		// No match yields no completions.
		assert.equal(commands.get("pi-compact")?.getArgumentCompletions?.("zzz"), null);
	});

	it("opens the picker on the model subcommand", async () => {
		const { run, state } = setupCommand(
			{},
			{ scopedModels: [{ model: { provider: "prov", id: "mdl" } }], customKeys: ["\x1b"] },
		);

		await run("model");

		assert.equal(state.customCalls.length, 1);
		const rendered = state.customCalls[0].render(100).join("\n");
		assert.match(rendered, /prov\/mdl/);
		assert.match(rendered, /off — pi default compaction/);
	});

	it("prompt opens the editor with a template and saves the result", async () => {
		rmSync(PROMPT_DIR, { recursive: true, force: true });
		const { run, state } = setupCommand({}, { editor: (_title, prefill) => prefill?.replace("-->", "edited -->") }, PROMPT_PATH);

		await run("prompt");

		assert.equal(state.editorCalls.length, 1);
		assert.match(state.editorCalls[0].prefill ?? "", /pi-compact prompt override/);
		assert.ok(existsSync(PROMPT_PATH), "override file written");
		assert.match(readFileSync(PROMPT_PATH, "utf-8"), /edited -->/);
		assert.ok(notifiedWith(state, /saved .*applies on the next compaction/));
	});

	it("prompt prefills the existing file and saves edits", async () => {
		mkdirSync(PROMPT_DIR, { recursive: true });
		writeFileSync(PROMPT_PATH, "existing prompt", "utf-8");
		const { run, state } = setupCommand({}, { editor: () => "existing prompt, edited" }, PROMPT_PATH);

		await run("prompt");

		assert.equal(state.editorCalls[0].prefill, "existing prompt");
		assert.equal(readFileSync(PROMPT_PATH, "utf-8"), "existing prompt, edited");
		assert.ok(notifiedWith(state, /saved/));
	});

	it("prompt reset removes the override file", async () => {
		rmSync(PROMPT_DIR, { recursive: true, force: true });
		mkdirSync(PROMPT_DIR, { recursive: true });
		writeFileSync(PROMPT_PATH, "my override", "utf-8");
		const { run, state } = setupCommand({}, {}, PROMPT_PATH);

		await run("prompt reset");

		assert.ok(!existsSync(PROMPT_PATH), "override file removed");
		assert.ok(notifiedWith(state, /removed .*native prompt/));
	});

	it("prompt reset without a file says so", async () => {
		rmSync(PROMPT_DIR, { recursive: true, force: true });
		const { run, state } = setupCommand({}, {}, PROMPT_PATH);

		await run("prompt reset");

		assert.ok(notifiedWith(state, /no override file/));
	});

	it("prompt warns when the saved override is blank", async () => {
		rmSync(PROMPT_DIR, { recursive: true, force: true });
		const { run, state } = setupCommand({}, { editor: () => "   " }, PROMPT_PATH);

		await run("prompt");

		assert.ok(existsSync(PROMPT_PATH));
		assert.ok(notifiedWith(state, /blank override is ignored/));
		assert.equal(state.notifications.find((n) => /blank/.test(n.message))?.level, "warning");
	});

	it("prompt cancel writes nothing", async () => {
		rmSync(PROMPT_DIR, { recursive: true, force: true });
		const { run, state } = setupCommand({}, {}, PROMPT_PATH);

		await run("prompt");

		assert.equal(state.editorCalls.length, 1);
		assert.ok(!existsSync(PROMPT_PATH), "no file written on cancel");
		assert.ok(notifiedWith(state, /cancelled/));
	});

	it("threshold rejects an invalid percentage with usage and no picker", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		const { run, state } = setupCommand({}, { model: THRESHOLD_MODEL }, MISSING_OVERRIDE, AGENT_DIR);

		await run("threshold abc");

		assert.equal(state.customCalls.length, 0);
		assert.equal(state.notifications.length, 1);
		assert.equal(state.notifications[0].level, "warning");
		assert.match(state.notifications[0].message, /usage — \/pi-compact threshold \[1-99 \| reset\]/);
		assert.ok(!existsSync(SETTINGS_PATH), "nothing written");
	});

	it("threshold prints the current trigger and usage when there is no UI", async () => {
		const { run, state } = setupCommand({}, { model: THRESHOLD_MODEL, hasUI: false });
		const logged: string[] = [];
		const originalLog = console.log;
		console.log = (message?: string) => {
			if (typeof message === "string") logged.push(message);
		};
		try {
			await run("threshold");
		} finally {
			console.log = originalLog;
		}

		assert.deepEqual(state.notifications, []);
		assert.deepEqual(state.customCalls, []);
		// pi's default 16384 of 128000 is ~87% usage at the trigger point.
		assert.ok(logged.some((line) => /prov\/mdl triggers at ~87% \(pi default: 16384 reserve tokens of 128000\)/.test(line)));
		assert.ok(logged.some((line) => /usage — \/pi-compact threshold/.test(line)));
	});

	it("threshold reports a model without a context window without opening the picker", async () => {
		const { run, state } = setupCommand({}, { model: { provider: "prov", id: "mdl", contextWindow: 0 } });

		await run("threshold");

		assert.equal(state.customCalls.length, 0);
		assert.equal(state.notifications.length, 1);
		assert.match(state.notifications[0].message, /model has no context window metadata/);
		assert.equal(state.notifications[0].level, "error");
	});

	it("threshold notes that a no-UI choice is not applied", async () => {
		const { run } = setupCommand({}, { model: THRESHOLD_MODEL, hasUI: false });
		const logged: string[] = [];
		const originalLog = console.log;
		console.log = (message?: string) => {
			if (typeof message === "string") logged.push(message);
		};
		try {
			await run("threshold 75");
		} finally {
			console.log = originalLog;
		}

		assert.ok(logged.some((line) => /triggers at ~87% \(pi default/.test(line)));
		assert.ok(logged.some((line) => /the requested choice is not applied without a UI/.test(line)));
	});

	it("threshold accepts a tab separator", async () => {
		const { run, state } = setupCommand({}, { model: THRESHOLD_MODEL, customKeys: ["\x1b"] });

		await run("threshold\t75");

		// Parsed as 75: the picker opens instead of the usage warning.
		assert.equal(state.customCalls.length, 1);
		assert.deepEqual(state.notifications, []);
	});

	it("threshold reports a missing model without opening the picker", async () => {
		const { run, state } = setupCommand({}, { model: undefined });

		await run("threshold");

		assert.equal(state.customCalls.length, 0);
		assert.equal(state.notifications.length, 1);
		assert.match(state.notifications[0].message, /no model selected/);
		assert.equal(state.notifications[0].level, "error");
	});

	it("threshold previews the token value on enter without writing settings", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		// Presets are 95…25 in 5% steps, then reset: one down step selects 90%.
		const { run, state } = setupCommand(
			{},
			{ model: THRESHOLD_MODEL, customKeys: ["\x1b[B", "\r"] },
			MISSING_OVERRIDE,
			AGENT_DIR,
		);

		await run("threshold");

		assert.ok(
			notifiedWith(
				state,
				/90% would set compaction\.modelOverrides\["prov\/mdl"\]\.reserveTokens = 12800 \(triggers at ~90% of 128000\) — Ctrl\+S to save/,
			),
		);
		assert.ok(!existsSync(SETTINGS_PATH), "preview writes nothing");
	});

	it("threshold previews the reset deletion on enter without writing settings", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		const settings = { compaction: { modelOverrides: { "prov/mdl": { reserveTokens: 32000 } } } };
		const { run, state } = setupCommand(
			settings,
			// reset is preselected by the argument.
			{ model: THRESHOLD_MODEL, customKeys: ["\r"] },
			MISSING_OVERRIDE,
			AGENT_DIR,
		);

		await run("threshold reset");

		assert.ok(
			notifiedWith(
				state,
				/reset would delete compaction\.modelOverrides\["prov\/mdl"\]\.reserveTokens — Ctrl\+S to save/,
			),
		);
		assert.ok(!existsSync(SETTINGS_PATH), "preview writes nothing");
	});

	it("threshold ctrl+s saves the per-model override and notes the reload", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		const { run, state } = setupCommand(
			{},
			{ model: THRESHOLD_MODEL, customKeys: ["\x1b[B", "\x13"] },
			MISSING_OVERRIDE,
			AGENT_DIR,
		);

		await run("threshold");

		assert.deepEqual(JSON.parse(readFileSync(SETTINGS_PATH, "utf-8")), {
			compaction: { modelOverrides: { "prov/mdl": { reserveTokens: 12800 } } },
		});
		assert.ok(
			notifiedWith(
				state,
				/settings\.json; takes effect after \/reload or a new session/,
			),
		);
		assert.ok(notifiedWith(state, /reserveTokens = 12800/));
	});

	it("threshold ctrl+s on reset deletes the override", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		writeFileSync(
			SETTINGS_PATH,
			JSON.stringify({ compaction: { modelOverrides: { "prov/mdl": { reserveTokens: 32000 } } } }),
			"utf-8",
		);
		const { run, state } = setupCommand(
			{ compaction: { modelOverrides: { "prov/mdl": { reserveTokens: 32000 } } } },
			// reset is preselected by the argument.
			{ model: THRESHOLD_MODEL, customKeys: ["\x13"] },
			MISSING_OVERRIDE,
			AGENT_DIR,
		);

		await run("threshold reset");

		assert.deepEqual(JSON.parse(readFileSync(SETTINGS_PATH, "utf-8")), {});
		assert.ok(notifiedWith(state, /reset compaction\.modelOverrides\["prov\/mdl"\]/));
	});

	it("threshold escape leaves the settings file untouched", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		const { run, state } = setupCommand({}, { model: THRESHOLD_MODEL, customKeys: ["\x1b"] }, MISSING_OVERRIDE, AGENT_DIR);

		await run("threshold");

		assert.equal(state.customCalls.length, 1);
		assert.deepEqual(state.notifications, []);
		assert.ok(!existsSync(SETTINGS_PATH), "nothing written");
	});

	it("threshold preselects a non-preset percentage argument", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		const { run, state } = setupCommand(
			{},
			{ model: THRESHOLD_MODEL, customKeys: ["\r"] },
			MISSING_OVERRIDE,
			AGENT_DIR,
		);

		await run("threshold 47");

		// 47 is not on the 5% grid, so it must get its own item and be preselected.
		assert.match(state.customCalls[0].render(100).join("\n"), /→ 47% \(requested\)/);
		assert.ok(
			notifiedWith(
				state,
				/47% would set compaction\.modelOverrides\["prov\/mdl"\]\.reserveTokens = 67840/,
			),
		);
		assert.ok(!existsSync(SETTINGS_PATH), "preview writes nothing");
	});

	it("threshold preselects the percentage argument", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		const { run, state } = setupCommand(
			{},
			{ model: THRESHOLD_MODEL, customKeys: ["\r"] },
			MISSING_OVERRIDE,
			AGENT_DIR,
		);

		await run("threshold 40");

		// An immediate Enter must land on 40, not index 0 (the 95 preset).
		assert.match(state.customCalls[0].render(100).join("\n"), /→ 40%/);
		assert.ok(
			notifiedWith(
				state,
				/40% would set compaction\.modelOverrides\["prov\/mdl"\]\.reserveTokens = 76800 \(triggers at ~40% of 128000\)/,
			),
		);
		assert.ok(!existsSync(SETTINGS_PATH), "preview writes nothing");
	});

	it("threshold ctrl+s reports a write error", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		const original = JSON.stringify({ compaction: { reserveTokens: 100 } }, null, 2) + "\n";
		writeFileSync(SETTINGS_PATH, original, "utf-8");
		// Writable read, failing write: a read-only settings file.
		chmodSync(SETTINGS_PATH, 0o444);
		const { run, state } = setupCommand(
			{ compaction: { reserveTokens: 100 } },
			{ model: THRESHOLD_MODEL, customKeys: ["\x1b[B", "\x13"] },
			MISSING_OVERRIDE,
			AGENT_DIR,
		);

		try {
			await run("threshold");
		} finally {
			chmodSync(SETTINGS_PATH, 0o644);
		}

		assert.ok(notifiedWith(state, /pi-compact: could not write .*settings\.json/));
		assert.equal(state.notifications.find((n) => /could not write/.test(n.message))?.level, "error");
		assert.equal(readFileSync(SETTINGS_PATH, "utf-8"), original);
	});

	it("threshold clamps a negative derived percentage to 0%", async () => {
		// 16384 default reserve tokens on an 8k window would otherwise show ~-105%.
		const small = { provider: "prov", id: "mdl", contextWindow: 8000 };
		const { run, state } = setupCommand({}, { model: small, customKeys: ["\x1b"] });

		await run("threshold");

		const rendered = state.customCalls[0].render(100).join("\n");
		assert.match(rendered, /triggers at ~0% \(pi default\)/);
		assert.doesNotMatch(rendered, /-\d+%/);
	});

	it("threshold ctrl+s reset without a saved override says nothing to reset", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		const { run, state } = setupCommand(
			{},
			{ model: THRESHOLD_MODEL, customKeys: ["\x13"] },
			MISSING_OVERRIDE,
			AGENT_DIR,
		);

		await run("threshold reset");

		assert.ok(
			notifiedWith(
				state,
				/nothing to reset — compaction\.modelOverrides\["prov\/mdl"\]\.reserveTokens was not set/,
			),
		);
		assert.equal(state.notifications.find((n) => /nothing to reset/.test(n.message))?.level, "info");
		assert.ok(!existsSync(SETTINGS_PATH), "no file rewritten");
	});

	it("threshold enter on reset without a saved override says nothing to reset", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		const { run, state } = setupCommand(
			{},
			{ model: THRESHOLD_MODEL, customKeys: ["\r"] },
			MISSING_OVERRIDE,
			AGENT_DIR,
		);

		await run("threshold reset");

		assert.ok(
		notifiedWith(state, /nothing to reset — compaction\.modelOverrides\["prov\/mdl"\]\.reserveTokens was not set/),
	);
		assert.ok(!existsSync(SETTINGS_PATH), "preview writes nothing");
	});

	it("threshold enter on reset with a saved override previews the deletion", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		const { run, state } = setupCommand(
			{ compaction: { modelOverrides: { "prov/mdl": { reserveTokens: 12800 } } } },
			{ model: THRESHOLD_MODEL, customKeys: ["\r"] },
			MISSING_OVERRIDE,
			AGENT_DIR,
		);

		await run("threshold reset");

		assert.ok(
			notifiedWith(state, /reset would delete compaction\.modelOverrides\["prov\/mdl"\]\.reserveTokens/),
		);
		assert.ok(!existsSync(SETTINGS_PATH), "preview writes nothing");
	});

	it("threshold preselects and saves the 1% and 99% boundaries", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		for (const [arg, tokens] of [
			["1", 126720],
			["99", 1280],
		] as const) {
			const { run, state } = setupCommand(
				{},
				{ model: THRESHOLD_MODEL, customKeys: ["\r"] },
				MISSING_OVERRIDE,
				AGENT_DIR,
			);
			await run(`threshold ${arg}`);
			assert.ok(
				notifiedWith(
					state,
					new RegExp(
`${arg}% would set compaction\\.modelOverrides\\["prov\\/mdl"\\]\\.reserveTokens = ${tokens}`,
					),
				),
			);
		}
	});

	it("threshold ctrl+s saves a preselected non-preset percentage", async () => {
		rmSync(AGENT_DIR, { recursive: true, force: true });
		mkdirSync(AGENT_DIR, { recursive: true });
		const { run, state } = setupCommand(
			{},
			{ model: THRESHOLD_MODEL, customKeys: ["\x13"] },
			MISSING_OVERRIDE,
			AGENT_DIR,
		);

		await run("threshold 47");

		assert.ok(
			notifiedWith(
				state,
				/compaction\.modelOverrides\["prov\/mdl"\]\.reserveTokens = 67840 — saved to .*settings\.json; takes effect after \/reload or a new session/,
			),
		);
		assert.deepEqual(JSON.parse(readFileSync(SETTINGS_PATH, "utf-8")), {
			compaction: { modelOverrides: { "prov/mdl": { reserveTokens: 67840 } } },
		});
	});

	it("a model spec starting with threshold is not the subcommand", async () => {
		const { run, state } = setupCommand({}, { model: THRESHOLD_MODEL });

		await run("thresholds/mdl");

		assert.equal(state.customCalls.length, 0);
		assert.ok(notifiedWith(state, /pi-compact will use thresholds\/mdl for this session/));
		assert.ok(!notifiedWith(state, /usage — \/pi-compact threshold/));
	});

	it("threshold marks the current override active and names its source", async () => {
		const settings = { compaction: { modelOverrides: { "prov/mdl": { reserveTokens: 32000 } } } };
		const { run, state } = setupCommand(settings, { model: THRESHOLD_MODEL, customKeys: ["\x1b"] });

		await run("threshold");

		const rendered = state.customCalls[0].render(100).join("\n");
		assert.match(rendered, /75% \(active\)/);
		assert.doesNotMatch(rendered, /90% \(active\)/);
		assert.match(rendered, /currently triggers at ~75% \(model override\)/);
	});
});

describe("entry opts reach the hook and status", () => {
	async function withOverrideFile(): Promise<string> {
		const dir = await mkdtemp(join(tmpdir(), "pi-compact-override-"));
		const overridePath = join(dir, "pi-compact.md");
		await writeFile(overridePath, "Custom focus: keep exact file paths.");
		return overridePath;
	}

	it("surfaces invalid-settings warnings in status", async () => {
		const { pi, commands } = fakePi({ settings: { compaction: { model: 123 } } });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const run = commandHandler(commands, "pi-compact");
		const { ctx, state } = fakeCtx({ model: { reasoning: false }, customKeys: ["\x1b"] });

		await run("model", ctx as unknown as ExtensionCommandContext);

		assert.ok(notifiedWith(state, /expected a string/));
		// The model status ("not configured") now lives in the picker title.
		assert.equal(state.customCalls.length, 1);
		assert.match(state.customCalls[0].render(100).join("\n"), /not configured/);
	});

	it("reports the native prompt when no override file exists", async () => {
		const { pi, commands } = fakePi({ settings: {} });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE });
		const run = commandHandler(commands, "pi-compact");
		const { ctx, state } = fakeCtx({ model: { reasoning: false }, customKeys: ["\x1b"] });

		await run("", ctx as unknown as ExtensionCommandContext);

		assert.ok(notifiedWith(state, /prompt: native/));
	});

	it("builds the prompt from the entry's promptOverridePath", async () => {
		const overridePath = await withOverrideFile();
		try {
			const { pi, handlers, commands } = fakePi({ settings: CONFIGURED });
			defaultExtension(pi, { promptOverridePath: overridePath, retryDelaysMs: [0, 0] });
			const { ctx, state } = fakeCtx({ model: { reasoning: false }, customKeys: ["\x1b"] });

			// Status reflects the injected file.
			await commandHandler(commands, "pi-compact")("", ctx as unknown as ExtensionCommandContext);
			assert.ok(notifiedWith(state, new RegExp(`prompt: ${overridePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)));

			// The hook builds the summary prompt from the injected file, not the native one.
			const result = await compactHandler(handlers)(compactEvent(), ctx);
			assert.ok(result?.compaction);
			const promptText = state.streamCalls[0].context.messages[0].content[0].text;
			assert.ok(promptText.includes("Custom focus: keep exact file paths."));
			assert.ok(!promptText.includes(SUMMARIZATION_PROMPT));
		} finally {
			await rm(join(overridePath, ".."), { recursive: true, force: true });
		}
	});

	it("threads retryDelaysMs from the entry into retries", async () => {
		const { pi, handlers } = fakePi({ settings: CONFIGURED });
		defaultExtension(pi, { promptOverridePath: MISSING_OVERRIDE, retryDelaysMs: [0, 0] });
		const { ctx, state } = fakeCtx({
			model: { reasoning: false },
			complete: scriptComplete([
				new Error("boom"),
				new Error("boom"),
				{ content: [{ type: "text", text: "S" }], usage: { input: 1, output: 2 } },
			]),
		});

		// The default 1s/2s backoff would take ~3s for two retries; injected [0, 0]
		// must keep the whole run far below that, which only holds if the entry
		// actually threads the delays through to withRetries.
		const startedAt = Date.now();
		const result = await compactHandler(handlers)(compactEvent(), ctx);
		const elapsedMs = Date.now() - startedAt;

		assert.ok(result?.compaction);
		assert.equal(state.streamCalls.length, 3);
		assert.ok(elapsedMs < 1_000, `expected injected zero delays, took ${elapsedMs}ms`);
	});
});

describe("savePermanentSetting", () => {
	let dirSeq = 0;
	function freshAgentDir(): string {
		// The counter keeps sibling tests from sharing a directory within the same millisecond.
		const dir = join(tmpdir(), `pi-compact-save-${process.pid}-${Date.now()}-${dirSeq++}`);
		mkdirSync(dir, { recursive: true });
		return dir;
	}

	it("creates compaction.model in a missing settings file", () => {
		const agentDir = freshAgentDir();

		const result = savePermanentSetting("model", "prov/mdl", agentDir);

		assert.deepEqual(result, { ok: true });
		assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")), {
			compaction: { model: "prov/mdl" },
		});
	});

	it("preserves existing settings and removes the model on empty spec", () => {
		const agentDir = freshAgentDir();
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ defaultModel: "keep", compaction: { reserveTokens: 100, model: "old/mdl" } }),
			"utf-8",
		);

		const setResult = savePermanentSetting("model", "new/mdl", agentDir);
		assert.deepEqual(setResult, { ok: true });
		assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")), {
			defaultModel: "keep",
			compaction: { reserveTokens: 100, model: "new/mdl" },
		});

		const clearResult = savePermanentSetting("model", "", agentDir);
		assert.deepEqual(clearResult, { ok: true });
		assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")), {
			defaultModel: "keep",
			compaction: { reserveTokens: 100 },
		});
	});

	it("writes and clears compaction.thinking while preserving compaction.model", () => {
		const agentDir = freshAgentDir();
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: { model: "prov/mdl" } }), "utf-8");

		const setResult = savePermanentSetting("thinking", "low", agentDir);
		assert.deepEqual(setResult, { ok: true });
		assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")), {
			compaction: { model: "prov/mdl", thinking: "low" },
		});

		const clearResult = savePermanentSetting("thinking", "", agentDir);
		assert.deepEqual(clearResult, { ok: true });
		assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")), {
			compaction: { model: "prov/mdl" },
		});
	});

	it("reports an error instead of writing on malformed settings", () => {
		const agentDir = freshAgentDir();
		writeFileSync(join(agentDir, "settings.json"), "{oops", "utf-8");

		const result = savePermanentSetting("model", "prov/mdl", agentDir);

		assert.equal(result.ok, false);
		assert.match(result.error, /could not read/);
		assert.equal(readFileSync(join(agentDir, "settings.json"), "utf-8"), "{oops");
	});

	function storedSettings(agentDir: string): unknown {
		return JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
	}

	it("writes the model override into a missing settings file", () => {
		const agentDir = freshAgentDir();

		const result = saveCompactionModelOverride(agentDir, "prov/mdl", 4096);

		assert.deepEqual(result, { ok: true, wrote: true });
		assert.deepEqual(storedSettings(agentDir), {
			compaction: { modelOverrides: { "prov/mdl": { reserveTokens: 4096 } } },
		});
	});

	it("preserves global siblings and other model overrides", () => {
		const agentDir = freshAgentDir();
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				defaultModel: "keep",
				compaction: { reserveTokens: 100, modelOverrides: { "a/b": { reserveTokens: 1 } } },
			}),
			"utf-8",
		);

		assert.deepEqual(saveCompactionModelOverride(agentDir, "prov/mdl", 4096), { ok: true, wrote: true });
		assert.deepEqual(storedSettings(agentDir), {
			defaultModel: "keep",
			compaction: {
				reserveTokens: 100,
				modelOverrides: { "a/b": { reserveTokens: 1 }, "prov/mdl": { reserveTokens: 4096 } },
			},
		});
	});

	it("reset of a keepRecentTokens-only entry is a no-op that leaves the file untouched", () => {
		const agentDir = freshAgentDir();
		const original =
			JSON.stringify({ compaction: { modelOverrides: { "prov/mdl": { keepRecentTokens: 5000 } } } }, null, 2) + "\n";
		writeFileSync(join(agentDir, "settings.json"), original, "utf-8");

		const result = saveCompactionModelOverride(agentDir, "prov/mdl", undefined);

		assert.deepEqual(result, { ok: true, wrote: false });
		assert.equal(readFileSync(join(agentDir, "settings.json"), "utf-8"), original);
	});

	it("reset repairs a malformed override entry", () => {
		const agentDir = freshAgentDir();
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ compaction: { modelOverrides: { "prov/mdl": "junk" } } }),
			"utf-8",
		);

		const result = saveCompactionModelOverride(agentDir, "prov/mdl", undefined);

		assert.deepEqual(result, { ok: true, wrote: true });
		// The malformed entry is removed, then empty modelOverrides and compaction prune away.
		assert.deepEqual(storedSettings(agentDir), {});
	});

	it("preserves keepRecentTokens in the same override entry", () => {
		const agentDir = freshAgentDir();
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ compaction: { modelOverrides: { "prov/mdl": { keepRecentTokens: 5000 } } } }),
			"utf-8",
		);

		assert.deepEqual(saveCompactionModelOverride(agentDir, "prov/mdl", 4096), { ok: true, wrote: true });
		assert.deepEqual(storedSettings(agentDir), {
			compaction: { modelOverrides: { "prov/mdl": { keepRecentTokens: 5000, reserveTokens: 4096 } } },
		});
	});

	it("reset removes the override and prunes empty modelOverrides and compaction", () => {
		const agentDir = freshAgentDir();
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ compaction: { modelOverrides: { "prov/mdl": { reserveTokens: 4096 } } } }),
			"utf-8",
		);

		assert.deepEqual(saveCompactionModelOverride(agentDir, "prov/mdl", undefined), { ok: true, wrote: true });
		assert.deepEqual(storedSettings(agentDir), {});
	});

	it("reset keeps sibling keys in the override entry", () => {
		const agentDir = freshAgentDir();
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				compaction: { modelOverrides: { "prov/mdl": { keepRecentTokens: 5000, reserveTokens: 4096 } } },
			}),
			"utf-8",
		);

		assert.deepEqual(saveCompactionModelOverride(agentDir, "prov/mdl", undefined), { ok: true, wrote: true });
		assert.deepEqual(storedSettings(agentDir), {
			compaction: { modelOverrides: { "prov/mdl": { keepRecentTokens: 5000 } } },
		});
	});

	it("reset on a missing settings file does not create it", () => {
		const agentDir = freshAgentDir();

		assert.deepEqual(saveCompactionModelOverride(agentDir, "prov/mdl", undefined), { ok: true, wrote: false });
		assert.ok(!existsSync(join(agentDir, "settings.json")), "no settings file created");
	});

	it("reset without an existing override succeeds without dropping siblings", () => {
		const agentDir = freshAgentDir();
		const original = JSON.stringify({ defaultModel: "keep" }, null, 2) + "\n";
		writeFileSync(join(agentDir, "settings.json"), original, "utf-8");

		assert.deepEqual(saveCompactionModelOverride(agentDir, "prov/mdl", undefined), { ok: true, wrote: false });
		// Nothing to remove: the file is left byte-identical, not re-serialized.
		assert.equal(readFileSync(join(agentDir, "settings.json"), "utf-8"), original);
	});

	it("replaces non-object compaction and modelOverrides values", () => {
		const agentDir = freshAgentDir();
		const expected = { compaction: { modelOverrides: { "prov/mdl": { reserveTokens: 4096 } } } };

		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: "nope" }), "utf-8");
		assert.deepEqual(saveCompactionModelOverride(agentDir, "prov/mdl", 4096), { ok: true, wrote: true });
		assert.deepEqual(storedSettings(agentDir), expected);

		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: { modelOverrides: 7 } }), "utf-8");
		assert.deepEqual(saveCompactionModelOverride(agentDir, "prov/mdl", 4096), { ok: true, wrote: true });
		assert.deepEqual(storedSettings(agentDir), expected);
	});

	it("reports an error instead of writing on malformed settings", () => {
		const agentDir = freshAgentDir();
		writeFileSync(join(agentDir, "settings.json"), "{oops", "utf-8");

		const result = saveCompactionModelOverride(agentDir, "prov/mdl", 4096);

		assert.equal(result.ok, false);
		assert.match(result.error, /could not read/);
		assert.equal(readFileSync(join(agentDir, "settings.json"), "utf-8"), "{oops");
	});
});
