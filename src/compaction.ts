import type { CompactionResult, ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import { uuidv7 } from "@earendil-works/pi-ai";
import { buildSummaryMessages, loadPromptOverride } from "./prompt.js";
import { readConfig } from "./settings.js";

/**
 * Resolves a `"provider/modelId"` spec against the model registry. Splits on the
 * FIRST "/" so model IDs that themselves contain "/" (e.g. OpenRouter, Ollama)
 * keep working. Returns undefined for specs without a non-empty provider and ID.
 */
export function resolveModel(
	spec: string,
	modelRegistry: { find(provider: string, modelId: string): unknown },
): unknown | undefined {
	const i = spec.indexOf("/");
	if (i <= 0 || i === spec.length - 1) return undefined;
	return modelRegistry.find(spec.slice(0, i), spec.slice(i + 1));
}

/** Model and request-option shapes are derived from the registry so no `any` is needed. */
type ChatModel = Parameters<ModelRegistry["streamSimple"]>[0];
type ChatOptions = NonNullable<Parameters<ModelRegistry["streamSimple"]>[2]>;

const RETRY_DELAYS_MS = [1_000, 2_000];

/** An error carrying `nonRetryable` truthy is rethrown without another attempt. */
type RetryableError = Error & { nonRetryable?: boolean };

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs `run` once per entry in `retryDelaysMs`, sleeping that delay between
 * attempts. Only thrown errors are retried; a resolved response is returned
 * as-is, and an error marked `nonRetryable` rethrows at once without sleeping.
 * Abort checks bracket each sleep, so a signal that fires during a sleep is
 * observed only after that sleep resolves. Returns undefined when the signal
 * aborts mid-retry.
 */
async function withRetries<T>(
	run: () => Promise<T>,
	signal: AbortSignal,
	retryDelaysMs: number[],
): Promise<T | undefined> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await run();
		} catch (error) {
			if ((error as RetryableError).nonRetryable) throw error;
			if (attempt >= retryDelaysMs.length) throw error;
			if (signal.aborted) return undefined;
			await sleep(retryDelaysMs[attempt]);
			if (signal.aborted) return undefined;
		}
	}
}

/** Data appended as a custom entry after a successful pi-compact summary. */
export interface SummaryCardData {
	model: string;
	prompt: "native" | "override";
	/** Resolved thinking effort actually used; "off" when reasoning was omitted. */
	thinking?: string;
	/**
	 * Token counts of the summarizer request. `cacheRead`/`cacheWrite` are absent
	 * on cards created before this change.
	 */
	usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
}

/** Custom-entry type the transcript renderer picks up; see registerEntryRenderer. */
export const SUMMARY_ENTRY_TYPE = "pi-compact";

/** Everything one summarizer request needs; the caller resolves all of it. */
interface SummaryRequest {
	conversationText: string;
	previousSummary?: string;
	customInstructions?: string;
	/** `"provider/modelId"` spec the request runs with; used for card attribution. */
	spec: string;
	model: ChatModel;
	modelRegistry: ModelRegistry;
	/** Resolved effort level; undefined or "off" omits the reasoning option. */
	thinkingLevel: string | undefined;
	/** Cut point snapshot: used verbatim as the compaction result. */
	firstKeptEntryId: string;
	tokensBefore: number;
	/** Request signal; owns cancellation, not tied to the triggering event. */
	signal: AbortSignal;
	/** Background requests defer to the next compaction check instead of falling back. */
	background?: boolean;
	notify(message: string, level: "info" | "warning"): void;
}

/** A finished summary: the compaction pi will apply and the card describing it. */
interface SummaryResult {
	compaction: CompactionResult;
	card: SummaryCardData;
}

/** A summary request running in the background; it owns its own cancellation. */
interface PendingBackground {
	/** Owned on purpose: `event.signal` dies with an unrelated turn. */
	controller: AbortController;
	/** Settles when the request finishes; never rejects. */
	promise: Promise<void>;
}

/** Formats a token count with thousands separators. */
function fmtTokens(n: number): string {
	return n.toLocaleString("en-US");
}

/**
 * Renders a card's token counts: the total prompt tokens, then the output, plus
 * the cached share when the provider reported one. The total counts the cached
 * tokens in, so a cache-reporting provider shows the real request size. Cache
 * writes are billed at a premium, so when both cached counters are reported the
 * suffix breaks them out. Returns undefined when the card carries no usage at
 * all.
 */
export function formatCardTokens(usage: SummaryCardData["usage"]): string | undefined {
	if (!usage) return undefined;
	const cachedRead = usage.cacheRead ?? 0;
	const cachedWrite = usage.cacheWrite ?? 0;
	const cached = cachedRead + cachedWrite;
	const total = usage.input + cached;
	const suffix =
		cachedRead > 0 && cachedWrite > 0
			? `; ${fmtTokens(cached)} cached (${fmtTokens(cachedRead)} read / ${fmtTokens(cachedWrite)} written)`
			: cached > 0
				? `; ${fmtTokens(cached)} cached`
				: "";
	return `(${fmtTokens(total)} → ${fmtTokens(usage.output)} tokens${suffix})`;
}

/**
 * Completion-time confirmation that a summary came from the configured model.
 * The prefix distinguishes a background request's notice from the inline path's.
 */
function summaryNotice(card: SummaryCardData, prefix = ""): string {
	const tokens = formatCardTokens(card.usage);
	return `pi-compact: ${prefix}summary via ${card.model}${tokens ? ` ${tokens}` : ""}`;
}

/**
 * Registers the `session_before_compact` handler. It intercepts every compaction
 * path (manual, threshold, overflow). Any problem — no model configured, unknown
 * model, empty summary, provider error, abort — returns undefined so pi's default
 * compaction runs instead.
 *
 * Threshold compaction runs in the background: the first trigger cancels pi's
 * compaction and starts the summarizer request, later triggers cancel again while
 * it is in flight, and the finished summary lands at the next check. Manual and
 * overflow compaction use a cached summary when one is ready, wait for an
 * in-flight request when one is pending, and otherwise block as before.
 *
 * After a successful interception it stashes which model produced the summary
 * and, when `session_compact` confirms pi accepted the extension-provided entry,
 * appends a durable `pi-compact` custom entry to the session so the transcript
 * shows exactly which model ran (surviving pi's compaction re-render).
 *
 * `getRuntimeModel` returns the session override: undefined follows settings,
 * "" disables interception, anything else is a "provider/modelId" spec.
 *
 * Returns a reset callback the caller invokes on `session_start`.
 */
export function registerCompactionHook(
	pi: ExtensionAPI,
	getRuntimeModel: () => string | undefined,
	opts?: {
		promptOverridePath?: string;
		retryDelaysMs?: number[];
		getRuntimeThinking?: () => string | undefined;
	},
): () => void {
	const retryDelaysMs = opts?.retryDelaysMs ?? RETRY_DELAYS_MS;
	let lastSummary: SummaryCardData | undefined;
	/** Request in flight; the threshold path never awaits it. */
	let pending: PendingBackground | undefined;
	/** Finished summary waiting for the next compaction trigger to land. */
	let ready: CompactionResult | undefined;
	/** A trigger is awaiting the in-flight summary; landing must not race it. */
	let awaitingTrigger = false;

	/**
	 * Hands the cached summary to pi. It reports nothing: the summary already
	 * notified at completion time, so landing stays silent to avoid duplicates.
	 * Returns undefined when nothing is cached, so pi's default compaction runs.
	 */
	const landReady = (): CompactionResult | undefined => {
		const compaction = ready;
		if (!compaction) return undefined;
		ready = undefined;
		return compaction;
	};

	/**
	 * Starts one summary request in the background. The record owns its abort
	 * controller (never `event.signal`, which an unrelated turn can abort) and a
	 * promise that settles once the result is cached in `ready`, or once state is
	 * cleared on failure/abort. The promise never rejects.
	 *
	 * `requestLanding` lets a finished summary land at once (see the idle check
	 * in `session_before_compact`) instead of waiting for the next trigger.
	 */
	const startBackground = (
		input: Omit<SummaryRequest, "signal">,
		notify: (message: string, level: "info" | "warning") => void,
		requestLanding: () => void,
	): PendingBackground => {
		const controller = new AbortController();
		const request: SummaryRequest = { ...input, signal: controller.signal, background: true };
		const promise = (async () => {
			try {
				const result = await runSummaryRequest(request);
				// A cleared/superseded slot drops the late result on the floor.
				if (!result || pending?.controller !== controller) return;
				ready = result.compaction;
				lastSummary = result.card;
				// Report at completion time, once per request: landing is silent.
				// The wording stays distinct from the inline path's so a discarded
				// summary's notice cannot be mistaken for a landed compaction.
				notify(summaryNotice(result.card, "background "), "info");
				// Then try to land it immediately; the deferred fallback stays.
				requestLanding();
			} catch (error) {
				if (pending?.controller !== controller) return;
				ready = undefined;
				lastSummary = undefined;
				if (!controller.signal.aborted) {
					const message = error instanceof Error ? error.message : String(error);
					// Nothing compacts right now: the next trigger retries this request
					// and only its own failure falls back to pi's default compaction.
					notify(`pi-compact: background compaction failed (${message}); retrying at the next compaction check`, "warning");
				}
			} finally {
				if (pending?.controller === controller) pending = undefined;
			}
		})();
		return { controller, promise };
	};

	/**
	 * Runs one summarizer request and returns the compaction plus the card data
	 * describing it. Returns undefined when the response cannot be used (abort,
	 * tool call), and throws on real failures so the caller can notify and fall
	 * back to pi's default compaction. Everything is passed in: the caller owns
	 * the cut point, the model choice and the signal.
	 */
	const runSummaryRequest = async (input: SummaryRequest): Promise<SummaryResult | undefined> => {
		const override = await loadPromptOverride(opts?.promptOverridePath);
		if (override.warning) input.notify(override.warning, "warning");
		const card: SummaryCardData = { model: input.spec, prompt: override.text ? "override" : "native" };

		const messages = buildSummaryMessages({
			conversationText: input.conversationText,
			previousSummary: input.previousSummary,
			customInstructions: input.customInstructions,
			overridePrompt: override.text,
		});

		const chatModel = input.model;
		// Summarizer effort defaults to high regardless of the session's
		// chat thinking level: compaction runs unattended (threshold/
		// overflow) and the task needs steady effort.
		const options: ChatOptions = {
			signal: input.signal,
			cacheRetention: "none",
			sessionId: uuidv7(),
		};
		if (chatModel.reasoning && input.thinkingLevel && input.thinkingLevel !== "off") {
			options.reasoning = input.thinkingLevel as ChatOptions["reasoning"];
		}
		card.thinking = options.reasoning ?? "off";

		const response = await withRetries(
			async () => {
				const message = await input.modelRegistry.streamSimple(input.model, messages, options).result();
				// An aborted request is not a failure: fall back silently to pi's default compaction.
				if (message.stopReason === "aborted") return undefined;
				// Provider failures resolve as a message with stopReason "error"; rethrow so
				// the retry path handles them and the real provider text is surfaced.
				if (message.stopReason === "error") {
					throw new Error(message.errorMessage || "provider error");
				}
				// A truncated summary must never become a checkpoint, and retrying cannot help.
				if (message.stopReason === "length") {
					const truncated: RetryableError = new Error("summary output truncated (stopReason length)");
					truncated.nonRetryable = true;
					throw truncated;
				}
				// A resolved "stop" response whose text channel is empty (e.g. a
				// reasoning-only model that emitted everything into the thinking block
				// and no text tokens) is usually transient: throw so withRetries runs
				// the request again. A tool-call-only response is left for the
				// dedicated tool-call check below, which warns more precisely.
				const emptySummary = !message.content.some((block) => block.type === "toolCall") &&
					message.content
						.filter((block) => block.type === "text")
						.map((block) => block.text)
						.join("")
						.trim() === "";
				if (emptySummary) {
					throw new Error("empty summary");
				}
				return message;
			},
			input.signal,
			retryDelaysMs,
		);
		if (!response) return undefined;

		// Mirror pi's native behavior: a summary that tries to call tools is a failure.
		if (response.content.some((block) => block.type === "toolCall")) {
			// A background failure compacts nothing yet: the next trigger retries.
			input.notify(
				input.background
					? "pi-compact: summary request attempted a tool call; retrying at the next compaction check"
					: "pi-compact: summary request attempted a tool call, using default compaction",
				"warning",
			);
			return undefined;
		}

		// The retry loop guarantees non-empty text: a text-less "stop" response
		// throws "empty summary" inside the retry closure, so every response that
		// reaches here carries at least one non-whitespace text block.
		const summary = response.content
			.filter((content) => content.type === "text")
			.map((content) => content.text)
			.join("\n");

		const compaction: CompactionResult = {
			summary,
			firstKeptEntryId: input.firstKeptEntryId,
			tokensBefore: input.tokensBefore,
		};
		if (response.usage) {
			compaction.usage = response.usage;
			// A conditional spread keeps the card free of explicit-undefined keys
			// when a provider (or test fake) reports no cached counters.
			card.usage = {
				input: response.usage.input,
				output: response.usage.output,
				...(response.usage.cacheRead !== undefined && { cacheRead: response.usage.cacheRead }),
				...(response.usage.cacheWrite !== undefined && { cacheWrite: response.usage.cacheWrite }),
			};
		}

		return { compaction, card };
	};

	// Session teardown aborts the owned request so it cannot outlive the session.
	pi.on("session_shutdown", () => {
		pending?.controller.abort();
		pending = undefined;
		ready = undefined;
	});

	pi.on("session_compact", (event) => {
		// Only claim compactions pi actually took from us; a stale stash from a
		// hook whose compaction never landed must never be attributed.
		if (!event.fromExtension || !lastSummary) return;
		pi.appendEntry(SUMMARY_ENTRY_TYPE, lastSummary);
		lastSummary = undefined;
	});
	pi.on("session_before_compact", async (event, ctx) => {
		const runtime = getRuntimeModel();
		const { config, warnings } = readConfig(pi.getSettings());

		// Warn about invalid settings before any early return, so a bad
		// `compaction.model` is reported even when nothing is intercepted.
		// Best-effort at the single choke point: every notify site (settings
		// warnings, model-not-found, override/tool-call warnings, background and
		// inline completion) throws safely, so a broken `ctx.ui.notify` can never
		// reject the hook and discard a valid summary.
		const notify = (message: string, level: "info" | "warning") => {
			try {
				if (ctx.hasUI) ctx.ui.notify(message, level);
			} catch {
				// Notifications are best-effort.
			}
		};
		for (const warning of warnings) notify(warning, "warning");

		const spec = runtime === "" ? undefined : runtime || config.model;
		if (spec === undefined) {
			// pi-compact off or not configured: nothing may stay in flight or cached.
			pending?.controller.abort();
			pending = undefined;
			ready = undefined;
			lastSummary = undefined;
			return undefined;
		}

		/**
		 * Prompts pi to run a compaction check so a cached summary lands now.
		 * pi only checks the threshold at turn boundaries, so a background summary
		 * finishing while the agent is idle would otherwise stay invisible until
		 * the user sends the next message. When idle, `ctx.compact()` re-enters
		 * `session_before_compact`, `landReady()` hands the cached summary back —
		 * no new request — and pi renders its `[compaction]` entry at once.
		 * Streaming turns skip this: their own post-run check lands the summary.
		 * The `ready` guard keeps the call from triggering pi's native compaction
		 * when the cache is gone, `awaitingTrigger` yields to a trigger that is
		 * already about to consume the cache, and try/catch keeps landing
		 * best-effort with the deferred fallback intact.
		 */
		const requestLanding = () => {
			if (!ready || awaitingTrigger || !ctx.isIdle()) return;
			try {
				ctx.compact();
			} catch {
				// Landing stays deferred to the next compaction check.
			}
		};

		// A finished summary is a complete artifact: land it for any trigger reason.
		const cached = landReady();
		if (cached) return { compaction: cached };

		lastSummary = undefined;
		const model = resolveModel(spec, ctx.modelRegistry);
		if (!model) {
			// A fallback to pi's default compaction may append an entry the in-flight
			// request's snapshot does not cover; its stale cache must never land.
			pending?.controller.abort();
			pending = undefined;
			ready = undefined;
			notify(`pi-compact: model "${spec}" not found, using default compaction`, "warning");
			return undefined;
		}

		try {
			// A session override (via /pi-compact thinking) wins; "" means off for
			// the session, "auto" follows the session's level.
			const configured = config.thinking ?? "high";
			const sessionThinking = opts?.getRuntimeThinking?.();
			const resolved = sessionThinking === "" ? "off" : (sessionThinking ?? configured);
			const thinkingLevel = resolved === "auto" ? ctx.thinkingLevel : resolved;

			if (pending) {
				// Threshold: defer again; the prompt runs on the over-threshold
				// context, whose reserve headroom covers another turn.
				if (event.reason === "threshold") return { cancel: true };
				// Manual/overflow: wait for the in-flight summary, then land it.
				awaitingTrigger = true;
				try {
					await pending.promise;
				} finally {
					awaitingTrigger = false;
				}
				const awaited = landReady();
				return awaited ? { compaction: awaited } : undefined;
			}

			const request: SummaryRequest = {
				conversationText: serializeConversation(
					convertToLlm([...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages]),
				),
				previousSummary: event.preparation.previousSummary,
				customInstructions: event.customInstructions,
				spec,
				model: model as ChatModel,
				modelRegistry: ctx.modelRegistry,
				thinkingLevel,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				signal: event.signal,
				notify,
			};

			if (event.reason === "threshold") {
				// Start the summary in the background and cancel this trigger: the
				// loop proceeds and the result lands at a later compaction check
				// (immediately via `requestLanding` when the agent is idle).
				pending = startBackground(request, notify, requestLanding);
				return { cancel: true };
			}

			const result = await runSummaryRequest(request);
			lastSummary = result?.card;
			if (result) notify(summaryNotice(result.card), "info");
			return result ? { compaction: result.compaction } : undefined;
		} catch (error) {
			lastSummary = undefined;
			if (!event.signal.aborted) {
				const message = error instanceof Error ? error.message : String(error);
				notify(`pi-compact: compaction failed (${message}), using default compaction`, "warning");
			}
			return undefined;
		}
	});

	// New sessions must not inherit this session's cached or in-flight summary;
	// the identity guard in `startBackground` drops any late result.
	return () => {
		pending?.controller.abort();
		pending = undefined;
		ready = undefined;
	};
}
