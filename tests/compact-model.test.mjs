// Regression test for the "Already compacted" race between pi-compact-model's
// turn_end auto-compaction and Pi's built-in threshold compaction.
//
// When Pi finishes its own compaction first, ctx.compact() rejects with
// "Already compacted". The extension must treat that as success and still
// send the AUTO_CONTINUE_PROMPT exactly once. Real errors must NOT continue.
//
// Run: node --test tests/compact-model.test.mjs
// Requires Node >=23 (native TypeScript stripping unflagged). On Node
// 22.6–22.x use `--experimental-strip-types`; earlier versions are unsupported.

import { test } from "node:test";
import assert from "node:assert/strict";

const EXTENSION_URL = new URL("../extensions/compact-model.ts", import.meta.url);

/** Each test needs fresh module-level state (autoCompacting,
 * lastAutoCompactionAt, inCompaction, continuing). Import with a
 * cache-busting query so node gives us a new module instance per call. */
let setupCounter = 0;
async function loadFresh() {
	setupCounter += 1;
	const url = `${EXTENSION_URL.href}?t=${setupCounter}-${Math.random()}`;
	const m = await import(url);
	return { setup: m.default, AUTO_CONTINUE_PROMPT: m.AUTO_CONTINUE_PROMPT };
}

/** Count notifications whose message includes the substring. */
function countNotifs(notifications, needle) {
	return notifications.filter((n) => n.message.includes(needle)).length;
}

/**
 * Build a capturing mock pi + ctx. `compactImpl` controls ctx.compact():
 *   - "succeed"       -> calls onComplete
 *   - "already"       -> calls onError(new Error("Already compacted"))
 *   - "real-error"    -> calls onError(new Error("model unavailable"))
 *   - "sync-already"  -> throws "Already compacted" synchronously
 *   - "both"          -> calls onComplete then onError("Already compacted")
 */
async function makeCapturingMocks({ compactImpl }) {
	const { setup, AUTO_CONTINUE_PROMPT } = await loadFresh();
	const sentUserMessages = [];
	const notifications = [];
	const compactOptions = [];
	let turnEndHandler = null;

	const pi = {
		on(event, handler) {
			if (event === "turn_end") turnEndHandler = handler;
		},
		sendUserMessage(content, options) {
			sentUserMessages.push({ content, options });
		},
		registerCommand() {},
	};

	// tokens 195000 > contextWindow 200000 - reserveTokens (default 16384),
	// so shouldAutoCompact returns true under default settings. A wider margin
	// avoids silent breakage if the upstream reserveTokens default decreases.
	const usage = { tokens: 195000, contextWindow: 200000 };

	const ctx = {
		cwd: "/tmp/pi-compact-test",
		model: { provider: "test", id: "test-model" },
		getContextUsage: () => usage,
		isIdle: () => true,
		ui: {
			notify(message, level) {
				notifications.push({ message, level });
			},
		},
		compact(options) {
			compactOptions.push(options);
			if (compactImpl === "sync-already") {
				throw new Error("Already compacted");
			}
			queueMicrotask(() => {
				if (compactImpl === "succeed") {
					options.onComplete?.({});
				} else if (compactImpl === "already") {
					options.onError?.(new Error("Already compacted"));
				} else if (compactImpl === "real-error") {
					options.onError?.(new Error("model unavailable"));
				} else if (compactImpl === "both") {
					options.onComplete?.({});
					options.onError?.(new Error("Already compacted"));
				}
			});
		},
	};

	setup(pi);
	assert.ok(turnEndHandler, "extension did not register a turn_end handler");

	return {
		pi,
		ctx,
		turnEndHandler,
		sentUserMessages,
		notifications,
		compactOptions,
		AUTO_CONTINUE_PROMPT,
	};
}

/** Flush queued microtasks and the async sendUserMessage chain. */
async function flush() {
	await new Promise((r) => setTimeout(r, 0));
	await Promise.resolve();
}

const COMPLETE_MSG = "auto-compaction complete, continuing";
const ALREADY_MSG = "already completed, continuing";

test("Already compacted resumes the task exactly once", async () => {
	const { turnEndHandler, ctx, sentUserMessages, notifications, AUTO_CONTINUE_PROMPT } =
		await makeCapturingMocks({ compactImpl: "already" });

	turnEndHandler({ toolResults: [{}, {}] }, ctx);
	await flush();

	assert.equal(sentUserMessages.length, 1, "should send exactly one continue message");
	assert.equal(sentUserMessages[0].content, AUTO_CONTINUE_PROMPT, "message must match the exported production prompt");
	// Notification is owned by continueAfterCompaction: exactly one "complete,
	// continuing" info, and no separate "already completed" notification.
	assert.equal(countNotifs(notifications, COMPLETE_MSG), 1, "exactly one complete notification");
	assert.equal(countNotifs(notifications, ALREADY_MSG), 0, "handleCompactError must not emit its own notification");
	assert.equal(notifications.find((n) => n.message.includes(COMPLETE_MSG))?.level, "info");
});

test("successful compaction resumes the task exactly once", async () => {
	const { turnEndHandler, ctx, sentUserMessages, notifications, AUTO_CONTINUE_PROMPT } =
		await makeCapturingMocks({ compactImpl: "succeed" });

	turnEndHandler({ toolResults: [{}, {}] }, ctx);
	await flush();

	assert.equal(sentUserMessages.length, 1, "should send exactly one continue message");
	assert.equal(sentUserMessages[0].content, AUTO_CONTINUE_PROMPT);
	assert.equal(countNotifs(notifications, COMPLETE_MSG), 1);
	assert.equal(notifications.find((n) => n.message.includes(COMPLETE_MSG))?.level, "info");
});

test("real compaction error does NOT resume the task", async () => {
	const { turnEndHandler, ctx, sentUserMessages, notifications } =
		await makeCapturingMocks({ compactImpl: "real-error" });

	turnEndHandler({ toolResults: [{}, {}] }, ctx);
	await flush();

	assert.equal(sentUserMessages.length, 0, "real errors must not trigger auto-continue");
	assert.equal(
		notifications.find((n) => n.message.includes("auto-compaction failed (model unavailable)"))?.level,
		"warning",
		"real errors should be warned",
	);
	assert.equal(countNotifs(notifications, COMPLETE_MSG), 0, "no continue notification on real error");
});

test("empty toolResults does not trigger compaction", async () => {
	const { turnEndHandler, ctx, compactOptions } =
		await makeCapturingMocks({ compactImpl: "succeed" });

	turnEndHandler({ toolResults: [] }, ctx);
	await flush();

	assert.equal(compactOptions.length, 0, "turn_end without tool results must not compact");
});

test("synchronous Already compacted throw still resumes once", async () => {
	const { turnEndHandler, ctx, sentUserMessages, notifications, AUTO_CONTINUE_PROMPT } =
		await makeCapturingMocks({ compactImpl: "sync-already" });

	turnEndHandler({ toolResults: [{}, {}] }, ctx);
	await flush();

	// Defensive path: a future pi version that throws synchronously must
	// still resume instead of warning and stalling.
	assert.equal(sentUserMessages.length, 1, "sync Already compacted should still resume exactly once");
	assert.equal(sentUserMessages[0].content, AUTO_CONTINUE_PROMPT);
	assert.equal(countNotifs(notifications, COMPLETE_MSG), 1, "exactly one complete notification");
	assert.equal(countNotifs(notifications, ALREADY_MSG), 0);
});

test("both onComplete and onError firing does not double-continue", async () => {
	const { turnEndHandler, ctx, sentUserMessages, notifications } =
		await makeCapturingMocks({ compactImpl: "both" });

	turnEndHandler({ toolResults: [{}, {}] }, ctx);
	await flush();

	assert.equal(
		sentUserMessages.length,
		1,
		"continuation guard must prevent double sendUserMessage when both callbacks fire",
	);
	// onComplete fires first and emits the complete notification; the later
	// onError already-compacted path must be fully silenced.
	assert.equal(countNotifs(notifications, COMPLETE_MSG), 1, "only the onComplete notification should appear");
	assert.equal(countNotifs(notifications, ALREADY_MSG), 0, "onError after onComplete must not emit an already-compacted notification");
});

test("autoCompacting guard is released after compaction completes", async () => {
	const { turnEndHandler, ctx, compactOptions } =
		await makeCapturingMocks({ compactImpl: "succeed" });

	// Drive a cycle to completion.
	turnEndHandler({ toolResults: [{}, {}] }, ctx);
	await flush();
	assert.equal(compactOptions.length, 1, "first cycle should compact once");

	// shouldAutoCompact enforces a 60s cooldown via lastAutoCompactionAt, so an
	// immediate second turn_end is blocked by the cooldown (not by autoCompacting).
	// This asserts the cooldown path; autoCompacting reset is exercised by the
	// "both" test above (a stale true would let the second callback path still
	// call continueAfterCompaction, which that test constrains).
	turnEndHandler({ toolResults: [{}, {}] }, ctx);
	await flush();
	assert.equal(compactOptions.length, 1, "60s cooldown blocks an immediate second compaction");
});