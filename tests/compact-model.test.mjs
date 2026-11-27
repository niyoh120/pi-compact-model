// Behavior tests for pi-compact-model's `session_before_compact` hook.
//
// The hook swaps the model pi uses for compaction. It has three outcomes that
// matter to a user:
//   1. no config           -> returns undefined so pi runs its default compaction
//   2. config resolves     -> calls pi's compact() with the configured model and
//                             returns { compaction } so pi stores that summary
//   3. compact() throws    -> warns and returns undefined (default compaction)
//
// The tests run the real compact() from pi; only the LLM transport is stubbed
// via registerApiProvider(), so a regression in how the extension forwards
// model/auth/signal surfaces here instead of only in a live session.
//
// Run: node --test tests/compact-model.test.mjs
// Requires Node >=23 (native TypeScript stripping unflagged).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { registerApiProvider, streamSimple, unregisterApiProviders } from "@earendil-works/pi-ai/compat";
import { providerHeadersToRecord } from "@earendil-works/pi-ai/utils/headers";

const EXTENSION_URL = new URL("../extensions/compact-model.ts", import.meta.url);
const STUB_API = "compact-model-test-stub";
const STUB_SOURCE_ID = "compact-model-test";

/** Load a fresh module instance so the module-level `inCompaction` guard
 * and cached config reads never leak across tests. */
let loadCounter = 0;
async function loadFresh() {
	loadCounter += 1;
	return import(`${EXTENSION_URL.href}?t=${loadCounter}-${Math.random()}`);
}

/** The SDK terminal event for a finished AssistantMessage: `done` for a normal
 * stop (reason = the message's own stopReason), `error` (with the message as
 * `error`) for a failed or aborted response — so partial text on a failed
 * message survives, exactly as with pi-ai's real providers. */
function terminalEvent(message) {
	if (message.stopReason === "error" || message.stopReason === "aborted") {
		return { type: "error", reason: message.stopReason, error: message };
	}
	return { type: "done", reason: message.stopReason, message };
}

/** Register a provider whose streamSimple returns `respond()`; records each
 * request so the test can assert which model/options the extension passed.
 * `respond` returns an AssistantMessage-shaped value; returning an Error is
 * normalized to a stopReason:"error" message the way real providers do.
 * With `{ throwSync: true }`, a synchronous throw from `respond()` propagates
 * out of streamSimple() itself, which is how a provider surfaces an abort
 * before the stream is created.
 * The provider stays in pi-ai's process-wide registry until `unregister()`
 * is called, which driveHook() does in its finally. */
function installStubProvider(respond, { throwSync = false } = {}) {
	const calls = [];
	const makeStream = (model, context, options) => {
		calls.push({ model, context, options });
		// Synchronous throw path: a provider that aborts before a stream exists.
		// Call respond() right here so its throw propagates out of streamSimple()
		// and reaches the hook's catch block, the way a real provider's abort does.
		if (throwSync) {
			const out = respond(model, context, options);
			if (out instanceof Error) throw out;
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => stream.push(terminalEvent(out)));
			return stream;
		}
		const stream = createAssistantMessageEventStream();
		// respond() may return a message, an Error, or a Promise of either; it may
		// also throw. Everything is normalized to a terminal event.
		void (async () => {
			try {
				const out = await respond(model, context, options);
				if (out instanceof Error) throw out;
				stream.push(terminalEvent(out));
			} catch (err) {
				stream.push(terminalEvent({
					...assistantText("", model),
					stopReason: "error",
					errorMessage: err instanceof Error ? err.message : String(err),
				}));
			}
		})();
		return stream;
	};
	registerApiProvider({ api: STUB_API, stream: makeStream, streamSimple: makeStream }, STUB_SOURCE_ID);
	return { calls, unregister: () => unregisterApiProviders(STUB_SOURCE_ID) };
}

function assistantText(text, model) {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** Make a throwaway home dir and register its removal with the test runner. */
function makeHome(t) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "compact-model-home-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	return home;
}

/** Write a global config pointing at the stub provider. Returns the home dir. */
function writeGlobalConfig(t) {
	const home = makeHome(t);
	fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
	fs.writeFileSync(
		path.join(home, ".pi", "agent", "compact-model.json"),
		JSON.stringify({ provider: "stub", model: "cheap-model" }),
	);
	return home;
}

/** Plant a decoy global settings.json in the temp HOME. Only used to prove the
 * extension does NOT read it: the retry policy must come from pi.getSettings(). */
function writeGlobalSettings(home, settings) {
	const file = path.join(home, ".pi", "agent", "settings.json");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(settings, null, 2));
}

/** Minimal session entries that prepareCompaction-style callers hand the
 * hook. compact() only reads these fields; it never touches the session. */
function makePreparation() {
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [
			{ role: "user", content: "please fix the bug", timestamp: Date.now() },
			{
				role: "assistant",
				content: [{ type: "text", text: "looking at it" }],
				api: STUB_API,
				provider: "stub",
				model: "cheap-model",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
				stopReason: "stop",
				timestamp: Date.now(),
			},
		],
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 12345,
		previousSummary: undefined,
		fileOps: { read: new Set(), written: new Set(), edited: new Set() },
		settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
	};
}

/** Build a ctx whose modelRegistry returns the stub model and a fixed key. */
function makeCtx(cwd, modelRegistry, notifications = [], onNotify) {
	return {
		cwd,
		modelRegistry,
		ui: {
			notify(message, level) {
				notifications.push({ message, level });
				onNotify?.(message, level);
			},
		},
	};
}

// Mirrors the real ModelRegistry surface the extension relies on. It has no
// stream method: the extension deliberately leaves compact()'s streamFn
// undefined so requests go straight to the stub provider registered by
// installStubProvider() with the apiKey/headers the extension resolved.
const stubRegistry = {
	find: (provider, id) =>
		provider === "stub" && id === "cheap-model"
			? { api: STUB_API, provider, id, name: "Cheap", contextWindow: 200000, maxTokens: 8192 }
			: undefined,
	getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key", headers: { "x-test": "1" } }),
};

/** Drive the hook once and return { result, notifications, calls }.
 * `retry` is what pi.getSettings().retry reports; that is the extension's
 * only source for the retry policy (it never reads settings.json itself).
 *
 * Cleanup is split: this function owns the process env (saved/restored in
 * finally), makeHome(t) owns the temp directory (t.after), and driveHook()
 * owns the stub provider registration (finally). */
async function runHook({ home, registry = stubRegistry, respond, throwSync, signal, retry, hook, preparation, onNotify }) {
	const cwd = path.join(home, "project");
	// os.homedir() reads these on Linux/Windows; resolveConfig() uses it to find
	// ~/.pi/agent/compact-model.json. Point both at the temp home and restore
	// in finally so the caller's real config never leaks into (or out of) a test.
	const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	try {
		return await driveHook({ cwd, registry, respond, throwSync, signal, retry, hook, preparation, onNotify });
	} finally {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

/** Minimal session entries that prepareBranchEntries() can serialize. */
function makeBranchEntries() {
	return [
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: { role: "user", content: "please fix the bug", timestamp: Date.now() },
		},
	];
}

async function driveHook({ cwd, registry, respond, throwSync, signal, retry, hook = "session_before_compact", preparation, onNotify }) {
	const mod = await loadFresh();
	let handler = null;
	mod.default({
		on: (event, h) => { if (event === hook) handler = h; },
		registerCommand() {},
		getSettings: () => ({ ...(retry !== undefined ? { retry } : {}) }),
	});
	assert.ok(handler, `extension did not register ${hook}`);
	const notifications = [];
	const stub = installStubProvider(respond, { throwSync });
	const controller = new AbortController();
	try {
		const ctx = makeCtx(cwd, registry, notifications, onNotify);
		const event =
			hook === "session_before_tree"
				? { preparation: { userWantsSummary: true, entriesToSummarize: makeBranchEntries(), customInstructions: undefined, replaceInstructions: undefined }, signal: signal ?? controller.signal }
				: { preparation: preparation ?? makePreparation(), branchEntries: [], reason: "threshold", willRetry: false, signal: signal ?? controller.signal };
		const result = await handler(event, ctx);
		return { result, notifications, calls: stub.calls };
	} finally {
		stub.unregister();
	}
}

test("no config returns undefined so pi keeps its default compaction", async (t) => {
	const home = makeHome(t);
	let called = 0;
	const { result, calls, notifications } = await runHook({
		home,
		respond: () => { called += 1; return new Error("must not be called"); },
	});
	assert.equal(result, undefined);
	assert.equal(calls.length, 0, "LLM must not be called without config");
	assert.equal(called, 0);
	assert.equal(notifications.length, 0, "missing config is silent, not a warning");
});

test("configured model is used and its summary is returned as the compaction", async (t) => {
	const home = writeGlobalConfig(t);
	const { result, calls, notifications } = await runHook({
		home,
		respond: (model) => assistantText("## Goal\nship it", model),
	});
	assert.equal(calls.length, 1, "exactly one summarization request");
	assert.equal(calls[0].model.id, "cheap-model", "request went to the configured model, not the conversation model");
	assert.equal(calls[0].options.apiKey, "test-key", "api key forwarded from the registry");
	assert.equal(calls[0].options.headers["x-test"], "1", "headers forwarded from the registry");
	assert.ok(result?.compaction, "hook returns { compaction } so pi stores the extension summary");
	assert.equal(result.compaction.summary.startsWith("## Goal\nship it"), true, "summary text comes from the stubbed model");
	assert.equal(result.compaction.firstKeptEntryId, "kept-1");
	assert.equal(result.compaction.tokensBefore, 12345);
	assert.equal(
		notifications.some((n) => n.message.includes("summarizing with stub/cheap-model (global)") && n.level === "info"),
		true,
		"user is told which model produced the summary and from which scope",
	);
});

test("non-retryable compact() failure warns and falls back to default compaction", async (t) => {
	const home = writeGlobalConfig(t);
	const { result, calls, notifications } = await runHook({
		home,
		retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 },
		// Not in pi-ai's RETRYABLE_PROVIDER_ERROR_PATTERN, so retry never kicks in.
		respond: () => new Error("invalid request: bad auth"),
	});
	assert.equal(calls.length, 1, "non-retryable errors must not be retried");
	assert.equal(result, undefined, "hook must not return a partial compaction");
	assert.equal(
		notifications.some((n) => n.level === "warning" && n.message.includes("compaction failed") && n.message.includes("bad auth")),
		true,
		"failure is surfaced as a warning that names the cause",
	);
	assert.equal(
		notifications.some((n) => n.message.includes("retry")),
		false,
		"no retry notification when the error is not retryable",
	);
});

test("transient failures are retried using settings.retry and the summary is kept", async (t) => {
	const home = writeGlobalConfig(t);
	let attempt = 0;
	const { result, calls, notifications } = await runHook({
		home,
		retry: { enabled: true, maxRetries: 5, baseDelayMs: 1 },
		respond: (model) => {
			attempt += 1;
			// Fail twice with a retryable status, succeed on the third call.
			return attempt <= 2
				? new Error("HTTP 503 upstream")
				: assistantText("## Goal\nrecovered", model);
		},
	});
	assert.equal(calls.length, 3, "two failures then one success");
	assert.equal(
		result?.compaction?.summary.startsWith("## Goal\nrecovered"),
		true,
		"the retried request's summary is what the hook returns",
	);
	const retryNotifs = notifications.filter((n) => n.message.includes("summarization retry"));
	assert.equal(retryNotifs.length, 2, "one notification per backoff");
	assert.match(retryNotifs[0].message, /retry 1\/5/, "max attempts comes from settings.retry, not a hard-coded value");
	assert.equal(
		notifications.some((n) => n.message.includes("compaction failed")),
		false,
		"no failure warning once a retry succeeds",
	);
});

test("settings.retry.enabled=false disables retries", async (t) => {
	const home = writeGlobalConfig(t);
	const { result, calls, notifications } = await runHook({
		home,
		retry: { enabled: false },
		respond: () => new Error("HTTP 503 upstream"),
	});
	assert.equal(calls.length, 1, "a retryable error is still not retried when disabled");
	assert.equal(result, undefined, "falls back to default compaction");
	assert.equal(notifications.some((n) => n.message.includes("summarization retry")), false);
	assert.equal(
		notifications.some((n) => n.level === "warning" && n.message.includes("HTTP 503")),
		true,
		"the single failure is still reported",
	);
});

test("null-valued auth headers reach the provider so model defaults stay removed", async (t) => {
	// pi-ai's providerHeadersToRecord() merges sources in order and treats a
	// null value as "remove this header". If the extension filtered null
	// before compact(), a provider default the user explicitly removed in
	// auth.json would silently come back for summaries.
	const home = writeGlobalConfig(t);
	const deleting = {
		...stubRegistry,
		getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key", headers: { "x-test": "1", "x-default": null } }),
	};
	const { result, calls } = await runHook({
		home,
		registry: deleting,
		respond: (model) => assistantText("## Goal\nship it", model),
	});
	assert.ok(result?.compaction, "summary still produced");
	assert.equal(calls[0].options.headers["x-default"], null, "null must survive to the provider layer");
	// Reproduce what the provider does with it: model defaults, then request headers.
	const sent = providerHeadersToRecord(
		{ "user-agent": "pi" },
		{ "x-default": "provider-default", "x-keep": "keep" },
		calls[0].options.headers,
	);
	assert.equal("x-default" in sent, false, "provider default stays removed");
	assert.equal(sent["x-keep"], "keep");
	assert.equal(sent["x-test"], "1");
});

test("retry policy comes from pi.getSettings(), never from settings.json on disk", async (t) => {
	// The extension is a guest in pi's process: pi has already merged global +
	// project settings (honouring project trust) and exposes them via
	// pi.getSettings(). The extension must use that and must not re-read
	// settings.json itself. Plant a decoy on disk that would retry more often;
	// the notification's max attempts reveals which source was used.
	const home = writeGlobalConfig(t);
	writeGlobalSettings(home, { retry: { enabled: true, maxRetries: 7, baseDelayMs: 1 } });
	const { calls, notifications } = await runHook({
		home,
		retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
		respond: () => new Error("HTTP 503 upstream"),
	});
	assert.equal(calls.length, 3, "1 initial + 2 retries (getSettings), not 8 (disk decoy)");
	assert.equal(
		notifications.some((n) => /retry 1\/2/.test(n.message)),
		true,
		"max attempts reported from getSettings()",
	);
	assert.equal(
		notifications.some((n) => /\/7/.test(n.message)),
		false,
		"the on-disk decoy was never consulted",
	);
});

test("cancelling during retry backoff returns { cancel: true } and never stores partial text", async (t) => {
	// pi-ai's retryAssistantCall returns the prior failed response (with its
	// partial content) and stopReason "aborted" when the signal fires during
	// backoff. compact() only rejects "error"/"length". The hook must (a) not
	// return that text as a compaction and (b) tell pi it was cancelled so pi
	// does not run its own compaction with the conversation model afterwards.
	//
	// Timing: the SDK awaits onRetryScheduled (our notification) and then
	// starts its backoff sleep. Aborting synchronously inside the notification
	// would land BEFORE the sleep; deferring by one macrotask lands inside it.
	const home = writeGlobalConfig(t);
	const controller = new AbortController();
	let backoffScheduled = false;
	const { result, calls, notifications } = await runHook({
		home,
		retry: { enabled: true, maxRetries: 5, baseDelayMs: 5000 },
		signal: controller.signal,
		// Fires from inside the hook's retry callback, i.e. after the SDK has
		// committed to a backoff and right before it starts sleeping.
		onNotify: (message) => {
			if (message.includes("summarization retry")) {
				backoffScheduled = true;
				setTimeout(() => controller.abort(), 0);
			}
		},
		respond: (model) => ({
			...assistantText("## Goal\nPARTIAL TEXT THAT MUST NOT BE STORED", model),
			stopReason: "error",
			errorMessage: "HTTP 503 upstream",
		}),
	});
	assert.equal(backoffScheduled, true, "the SDK scheduled a backoff before we cancelled");
	assert.deepEqual(result, { cancel: true }, "explicit cancel, not a fallback to default compaction");
	assert.equal(calls.length, 1, "no retry request after the abort");
	assert.equal(
		notifications.filter((n) => n.message.includes("summarization retry")).length,
		1,
		"exactly one backoff was scheduled; the cancel ended it",
	);
	assert.equal(
		notifications.some((n) => n.message.includes("compaction failed")),
		false,
		"a cancel is not reported as a failure",
	);
});

test("compaction hook cancelled while auth resolves returns { cancel: true }, not a fallback", async (t) => {
	// resolveModelAndAuth() awaits the registry. If the user cancels during that
	// await, returning undefined would make pi run its default compaction with
	// the conversation model on an already-aborted operation.
	const home = writeGlobalConfig(t);
	const controller = new AbortController();
	const slowRegistry = {
		...stubRegistry,
		getApiKeyAndHeaders: async () => {
			controller.abort(); // cancelled by the time auth resolves
			return { ok: true, apiKey: "test-key", headers: { "x-test": "1" } };
		},
	};
	const { result, calls } = await runHook({
		home,
		registry: slowRegistry,
		signal: controller.signal,
		respond: (model) => assistantText("## Goal\nshould not be requested", model),
	});
	assert.deepEqual(result, { cancel: true });
	assert.equal(calls.length, 0, "no summarization request after cancel");
});

test("/tree hook ignores a summary that lands after cancel and does not touch the branch", async (t) => {
	// generateBranchSummary() only sets `aborted` when the provider reports
	// stopReason "aborted". A successful response that arrives after abort()
	// races the signal and would otherwise be persisted as a branch summary.
	// The stub delays its success until the signal has fired.
	const home = writeGlobalConfig(t);
	const controller = new AbortController();
	const { result, calls, notifications } = await runHook({
		home,
		hook: "session_before_tree",
		signal: controller.signal,
		respond: (model, _context, options) => {
			// Land the abort first, then hand back a perfectly valid summary.
			return new Promise((resolve) => {
				options.signal.addEventListener("abort", () => resolve(assistantText("## Goal\nLATE SUCCESS", model)), { once: true });
				setTimeout(() => controller.abort(), 0);
			});
		},
	});
	assert.deepEqual(result, { cancel: true }, "late success must be discarded as a cancel");
	assert.equal(calls.length, 1);
	assert.equal(notifications.some((n) => n.message.includes("failed")), false, "not reported as a failure");
});

test("/tree hook treats a provider AbortError as a cancel, not a failure", async (t) => {
	// throwSync makes the stub's streamSimple() itself throw, so the error
	// reaches the hook's catch block — the path a real provider takes when it
	// aborts before a stream exists.
	const home = writeGlobalConfig(t);
	const controller = new AbortController();
	const { result, notifications } = await runHook({
		home,
		hook: "session_before_tree",
		throwSync: true,
		signal: controller.signal,
		respond: () => {
			controller.abort();
			throw new Error("This operation was aborted");
		},
	});
	assert.deepEqual(result, { cancel: true });
	assert.equal(
		notifications.some((n) => n.level === "warning" && n.message.includes("aborted")),
		false,
		"an abort must not be reported as a branch-summary failure",
	);
});

test("split-turn compaction: a cancel during the first backoff never starts the second summary", async (t) => {
	// compact() runs two summaries for a split turn (history, then turn
	// prefix) and checks the signal only at its own boundaries. The extension
	// does NOT take over the stream (see the comment at the streamFn argument).
	// Instead, retryCallbacksOf()'s onRetryFinished throws when the signal is
	// aborted; pi-ai awaits that callback right after a backoff is cancelled and
	// before returning to compact(), so the throw unwinds out of compact() and
	// the turn-prefix summary is never requested.
	//
	// Timing: let the first 503 enter backoff, then cancel from the retry
	// notification (deferred one macrotask so the SDK's sleep has started).
	const home = writeGlobalConfig(t);
	const controller = new AbortController();
	const prep = makePreparation();
	prep.isSplitTurn = true;
	prep.turnPrefixMessages = [
		{ role: "user", content: "and also this second request", timestamp: Date.now() },
	];
	let backoffScheduled = false;
	const { result, calls, notifications } = await runHook({
		home,
		retry: { enabled: true, maxRetries: 3, baseDelayMs: 5000 },
		signal: controller.signal,
		preparation: prep,
		onNotify: (message) => {
			if (message.includes("summarization retry")) {
				backoffScheduled = true;
				setTimeout(() => controller.abort(), 0);
			}
		},
		respond: () => new Error("HTTP 503 upstream"),
	});
	assert.equal(backoffScheduled, true, "the first summary really entered backoff");
	assert.deepEqual(result, { cancel: true }, "pi is told it was cancelled, not handed a compaction");
	assert.equal(calls.length, 1, "history summary only; the turn-prefix summary never reached the provider");
	assert.equal(
		notifications.some((n) => n.message.includes("compaction failed")),
		false,
		"a cancel is not reported as a failure",
	);
});

test("cancel during a failed auth resolution is still a cancel, for both hooks", async (t) => {
	// resolveModelAndAuth() returns null on auth failure. If the user cancelled
	// while auth was resolving, returning undefined would make pi run its
	// default summarizer — for /tree that persists a summary and moves the
	// branch on an operation the user already aborted. The cancel check must
	// come before the null check, and the "auth failed" warning must be
	// suppressed because the fallback never happens.
	const home = writeGlobalConfig(t);
	const failingRegistry = {
		...stubRegistry,
		getApiKeyAndHeaders: async () => ({ ok: false, error: "no key" }),
	};
	for (const hook of ["session_before_compact", "session_before_tree"]) {
		const controller = new AbortController();
		controller.abort(); // already cancelled when the hook starts
		const { result, calls, notifications } = await runHook({
			home,
			hook,
			registry: failingRegistry,
			signal: controller.signal,
			respond: (model) => assistantText("## Goal\nshould never be requested", model),
		});
		assert.deepEqual(result, { cancel: true }, `${hook}: cancel wins over auth failure`);
		assert.equal(calls.length, 0, `${hook}: no provider request`);
		assert.equal(
			notifications.some((n) => n.message.includes("auth failed")),
			false,
			`${hook}: no misleading "using default" warning after a cancel`,
		);
	}
});

test("resolved auth (apiKey, headers) reaches the provider untouched on both hooks", async (t) => {
	// The extension leaves compact()'s streamFn undefined so pi-ai's
	// completeSimple sends the request with exactly what getApiKeyAndHeaders()
	// returned. The registry below ALSO exposes a streamSimple whose headers
	// are a test marker ("RE-RESOLVED"): it does not reproduce the real
	// prepareRequest() merge, it just makes any routing through the registry
	// observable. If the extension ever does, the provider sees the marker and
	// this test fails.
	const home = writeGlobalConfig(t);
	const reAuthingRegistry = {
		...stubRegistry,
		getApiKeyAndHeaders: async () => ({
			ok: true,
			apiKey: "test-key",
			headers: { "x-test": "1", "x-default": null },
		}),
		// Stands in for a registry-routed stream. Not a faithful prepareRequest()
		// (which merges caller headers on top of the re-resolved ones); the
		// marker only needs to be distinguishable from the direct path.
		streamSimple: (model, context, options) =>
			streamSimple(model, context, { ...options, headers: { "x-test": "RE-RESOLVED" } }),
	};
	for (const hook of ["session_before_compact", "session_before_tree"]) {
		const { result, calls } = await runHook({
			home,
			hook,
			registry: reAuthingRegistry,
			respond: (model) => assistantText("## Goal\nok", model),
		});
		assert.ok(result && (result.compaction || result.summary), `${hook}: summary returned`);
		assert.equal(calls.length, 1, `${hook}: exactly one request`);
		assert.equal(calls[0].options.apiKey, "test-key", `${hook}: apiKey forwarded`);
		assert.equal(calls[0].options.headers["x-test"], "1", `${hook}: headers forwarded verbatim, not re-resolved`);
		assert.equal(calls[0].options.headers["x-default"], null, `${hook}: null header (delete) forwarded`);
	}
});
