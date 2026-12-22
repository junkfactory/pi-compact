import assert from "node:assert/strict";
import { DEFAULT_COMPACTION_SETTINGS } from "@earendil-works/pi-coding-agent";
import type {
	EntryRenderer,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionBeforeCompactEvent,
	SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";

/** Only the `streamSimple()` surface the hook and tests touch; the real types are far wider. */
export type FakeChatContext = {
	systemPrompt?: string;
	messages: Array<{ role: string; content: Array<{ type: string; text: string }> }>;
};

export type FakeChatOptions = {
	signal?: AbortSignal;
	cacheRetention?: string;
	sessionId?: string;
	reasoning?: string;
};

/** The `AssistantMessage` fields the hook reads, with inert defaults for the rest. */
export type FakeCompletion = {
	content: Array<{ type: string; text?: string }>;
	usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
	stopReason?: string;
	errorMessage?: string;
};

export type FakeComplete = (
	model: unknown,
	context: FakeChatContext,
	options: FakeChatOptions
) => Promise<FakeCompletion>;

export type FakeCtxOptions = {
	hasUI?: boolean;
	thinkingLevel?: string;
	/** Stub returned by `modelRegistry.find`; pass `undefined` to simulate an unknown model. */
	model?: unknown;
	/** Dynamic replacement for the static `model` stub, e.g. to make a spec resolvable only for part of a test. */
	find?: (provider: string, modelId: string) => unknown;
	complete?: FakeComplete;
	/** Models surfaced by the command picker (maps to `ctx.scopedModels`). */
	scopedModels?: Array<{ model: { provider: string; id: string; label?: string; rank?: number } }>;
	/** Models returned by `modelRegistry.getAvailable()` when `scopedModels` is empty. */
	available?: Array<{ provider: string; id: string }>;
	/** `ui.editor` behavior; default returns undefined (cancelled). */
	editor?: (title: string, prefill?: string) => string | undefined;
	/** Make `ui.notify` record the call and then throw; probes best-effort notify guards. */
	notifyThrows?: boolean;
	/** `ctx.isIdle()` value; default true (agent settled). */
	isIdle?: boolean;
	/** `ctx.compact()` behavior; default records the call and does nothing. */
	compact?: () => void;
	/**
	 * Raw key data fed into the `ui.custom` component (the model picker) right
	 * after it is created, e.g. "\r" (enter), "\x1b" (esc), "\x13" (ctrl+s),
	 * "\x1b[B" (down arrow). Without a key the picker promise never settles.
	 */
	customKeys?: string[];
};

export type FakeCustomCall = {
	/** Render the picker component at a width, for asserting its visible lines. */
	render: (width: number) => readonly string[];
};

export type FakeCtxState = {
	notifications: Array<{ message: string; level: string | undefined }>;
	findCalls: Array<{ provider: string; modelId: string }>;
	streamCalls: Array<{ model: unknown; context: FakeChatContext; options: FakeChatOptions }>;
	customCalls: FakeCustomCall[];
	editorCalls: Array<{ title: string; prefill: string | undefined; returned: string | undefined }>;
	/** `ctx.compact()` invocations, for asserting the proactive landing. */
	compactCalls: number;
};

async function defaultComplete(): Promise<FakeCompletion> {
	return {
		content: [{ type: "text", text: "S" }],
		usage: { input: 1, output: 2 },
		stopReason: "stop",
	};
}

/**
 * Playback fake: each `streamSimple().result()` call consumes the next step.
 * `Error` steps reject (for retry tests); message steps resolve. Once the script
 * runs out the last step repeats.
 */
export function scriptComplete(steps: Array<FakeCompletion | Error>): FakeComplete {
	assert.ok(steps.length > 0, "scriptComplete needs at least one step");
	let i = 0;
	return async () => {
		const step = steps[Math.min(i, steps.length - 1)];
		i += 1;
		if (step instanceof Error) throw step;
		return { stopReason: "stop", ...step };
	};
}

/**
 * Controllable fake: every `streamSimple().result()` call parks on a promise the
 * test settles, so a background request can be observed while it is in flight.
 */
export type DeferredComplete = {
	complete: FakeComplete;
	/** Settle the oldest parked call with a completion. */
	resolve(completion: FakeCompletion): void;
	/** Settle the oldest parked call with an error (drives the retry path). */
	reject(error: Error): void;
	/** Parked calls not yet settled; 0 once every request has been fed. */
	pendingCount(): number;
};

export function deferredComplete(): DeferredComplete {
	const parked: Array<{ resolve: (value: FakeCompletion) => void; reject: (error: Error) => void }> = [];
	const take = (what: string) => {
		const next = parked.shift();
		assert.ok(next, `deferredComplete.${what} with no parked call`);
		return next;
	};
	return {
		complete: () =>
			new Promise<FakeCompletion>((resolve, reject) => {
				parked.push({ resolve, reject });
			}),
		resolve(completion) {
			take("resolve").resolve(completion);
		},
		reject(error) {
			take("reject").reject(error);
		},
		pendingCount: () => parked.length,
	};
}

/** Minimal ExtensionContext double: notifications recorder, model registry, no-op UI. */
export function fakeCtx(options: FakeCtxOptions = {}) {
	// `model` may be deliberately undefined (unknown-model case), so probe the key.
	const model = "model" in options ? options.model : { reasoning: false };
	const complete = options.complete ?? defaultComplete;
	const state: FakeCtxState = {
		notifications: [],
		findCalls: [],
		streamCalls: [],
		customCalls: [],
		editorCalls: [],
		compactCalls: 0,
	};

	const modelRegistry = {
		find(provider: string, modelId: string) {
			state.findCalls.push({ provider, modelId });
			return options.find ? options.find(provider, modelId) : model;
		},
		streamSimple(m: unknown, context: FakeChatContext, opts: FakeChatOptions) {
			state.streamCalls.push({ model: m, context, options: opts });
			return { result: () => complete(m, context, opts) };
		},
		getAvailable() {
			return options.available ?? [];
		},
	};

	const ctx = {
		hasUI: options.hasUI ?? true,
		// The session model the extension sees; undefined when a test probes the
		// unknown-model case via `model: undefined`.
		model: "model" in options ? options.model : undefined,
		thinkingLevel: options.thinkingLevel,
		scopedModels: options.scopedModels ?? [],
		ui: {
			notify(message: string, level?: string) {
				// Record before throwing: tests then see the attempted notice.
				state.notifications.push({ message, level });
				if (options.notifyThrows) throw new Error("notify failed");
			},
			custom<T>(
				factory: (
					tui: { requestRender(): void },
					theme: { fg(mode: string, text: string): string; bold(text: string): string },
					keybindings: object,
					done: (result: T | undefined) => void,
				) => { render(width: number): readonly string[]; invalidate(): void; handleInput(data: string): void },
			): Promise<T | undefined> {
				return new Promise<T | undefined>((resolve) => {
					const done = (result: T | undefined) => resolve(result);
					const fakeTheme = {
						fg: (_mode: string, text: string) => text,
						bold: (text: string) => text,
					};
					const component = factory({ requestRender() {} }, fakeTheme, {}, done);
					state.customCalls.push({ render: (width: number) => component.render(width) });
					for (const key of options.customKeys ?? []) component.handleInput(key);
				});
			},
			editor(title: string, prefill?: string) {
				const returned = options.editor?.(title, prefill);
				state.editorCalls.push({ title, prefill, returned });
				return Promise.resolve(returned);
			},
		},
		modelRegistry,
		isIdle: () => options.isIdle ?? true,
		compact: () => {
			state.compactCalls += 1;
			options.compact?.();
		},
	};

	return { ctx: ctx as unknown as ExtensionContext, state };
}

export type FakeHandler = (event: unknown, ctx: ExtensionContext) => unknown;

export type FakeCommand = {
	description?: string;
	handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
	getArgumentCompletions?: (argumentPrefix: string) => Array<{ value: string; label: string; description?: string }> | null;
};

/** Registers are the whole ExtensionAPI surface pi-compact uses. */
export type FakePiState = {
	settings: unknown;
	entryRenderers: Map<string, EntryRenderer>;
	entries: Array<{ customType: string; data?: unknown }>;
};

export function fakePi(options: { settings?: unknown } = {}) {
	const handlers = new Map<string, FakeHandler>();
	const commands = new Map<string, FakeCommand>();
	const entryRenderers = new Map<string, EntryRenderer>();
	const entries: Array<{ customType: string; data?: unknown }> = [];
	const state: FakePiState = { settings: options.settings, entryRenderers, entries };

	const pi = {
		on(event: string, handler: FakeHandler) {
			handlers.set(event, handler);
			return () => {
				handlers.delete(event);
			};
		},
		registerCommand(name: string, command: FakeCommand) {
			commands.set(name, command);
		},
		getSettings() {
			return state.settings;
		},
		registerEntryRenderer(customType: string, renderer: EntryRenderer) {
			entryRenderers.set(customType, renderer);
		},
		appendEntry(customType: string, data?: unknown) {
			entries.push({ customType, data });
		},
	};

	return { pi: pi as unknown as ExtensionAPI, state, handlers, commands };
}

export function summaryCardRenderer(entryRenderers: Map<string, EntryRenderer>): EntryRenderer {
	const renderer = entryRenderers.get("pi-compact");
	assert.ok(renderer, "no pi-compact entry renderer registered");
	return renderer;
}

/** Renders the card the way the TUI would and returns its visible lines. */
export function renderCard(renderer: EntryRenderer, data: unknown): readonly string[] {
	const theme = { fg: (_role: string, text: string) => text } as never;
	const entry = { type: "custom", customType: "pi-compact", data, id: "x", parentId: "", timestamp: "" };
	const component = renderer(entry as never, { expanded: false } as never, theme);
	if (!component) return [];
	return (component as { render(width: number): readonly string[] }).render(200);
}

export function appendEntries(state: { entries: Array<{ customType: string; data?: unknown }> }): Array<{ customType: string; data?: unknown }> {
	return state.entries;
}

export type CompactHandler = (
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext
) => Promise<SessionBeforeCompactResult | undefined>;

export function compactHandler(handlers: Map<string, FakeHandler>): CompactHandler {
	const handler = handlers.get("session_before_compact");
	assert.ok(handler, "no session_before_compact handler registered");
	return async (event, ctx) => (await handler(event, ctx)) as SessionBeforeCompactResult | undefined;
}

/** Drives the `session_compact` confirmation event pi emits after saving the entry. */
export function sessionCompactHandler(
	handlers: Map<string, FakeHandler>,
): (event: { fromExtension: boolean }) => void {
	const handler = handlers.get("session_compact");
	assert.ok(handler, "no session_compact handler registered");
	return (event) => {
		void handler(event, {} as ExtensionContext);
	};
}

/** Drives the `session_shutdown` event pi emits when the session is torn down. */
export function sessionShutdownHandler(handlers: Map<string, FakeHandler>): () => void {
	const handler = handlers.get("session_shutdown");
	assert.ok(handler, "no session_shutdown handler registered");
	return () => {
		void handler({ type: "session_shutdown" }, {} as ExtensionContext);
	};
}

export function commandHandler(commands: Map<string, FakeCommand>, name: string): FakeCommand["handler"] {
	const command = commands.get(name);
	assert.ok(command, `command "${name}" not registered`);
	return command.handler;
}

export type CompactEventOverrides = {
	preparation?: Partial<SessionBeforeCompactEvent["preparation"]>;
	customInstructions?: string;
	reason?: SessionBeforeCompactEvent["reason"];
	willRetry?: boolean;
	signal?: AbortSignal;
};

/**
 * `isSplitTurn`/`fileOps`/`settings` are required by the event type but never read
 * by the hook, so they stay at inert defaults.
 */
export function compactEvent(overrides: CompactEventOverrides = {}): SessionBeforeCompactEvent {
	return {
		type: "session_before_compact",
		preparation: {
			messagesToSummarize: [],
			turnPrefixMessages: [],
			tokensBefore: 50_000,
			firstKeptEntryId: "e1",
			previousSummary: undefined,
			isSplitTurn: false,
			fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
			settings: DEFAULT_COMPACTION_SETTINGS,
			...overrides.preparation,
		},
		branchEntries: [],
		customInstructions: overrides.customInstructions,
		reason: overrides.reason ?? "manual",
		willRetry: overrides.willRetry ?? false,
		signal: overrides.signal ?? new AbortController().signal,
	};
}
