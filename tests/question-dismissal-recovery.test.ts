import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionModel } from "../components/session-core.ts";
import { endsInDismissal, newAnswerResult, pendingQuestionOf, type LhMessage } from "../src/core/native-messages.ts";
import { dismissedAnswer } from "../src/core/question-core.ts";

const pose = (id: string, callId = "quiz-call"): LhMessage => ({
	id, role: "assistant", api: "dsh", provider: "fixture", model: "fixture-teacher", timestamp: 1,
	stopReason: "toolUse",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	content: [{ type: "toolCall", id: callId, name: "quiz", arguments: { question: "Which set is empty?",
		options: [{ label: "A" }, { label: "B" }], correctAnswer: "A", explanation: "A has no elements." } }],
});
const question = pose("original-question");
const key = pendingQuestionOf([question])!.key;
const answer = dismissedAnswer("quiz", "Which set is empty?");
const skip = newAnswerResult("quiz-call", "quiz", answer);
const recordPath = "/api/chats/skip-test";
const dismissPath = recordPath + "/dismiss";
const refused = () => Response.json({ error: "Fixture could not save" }, { status: 503 });
const snapshot = (messages: LhMessage[]) => Response.json({ messages, turnInFlight: false });

function fixture(respond: (kind: "dismiss" | "record", signal?: AbortSignal | null) => Response | Promise<Response>, messages = [question]) {
	const calls: string[] = [];
	const model = new SessionModel({
		chatId: "skip-test", initialMessages: messages,
		fetch: async (url, init) => {
			if (url === dismissPath) {
				assert.equal(init?.method, "POST");
				assert.deepEqual(JSON.parse(String(init.body)), { input: { type: "dismiss", toolCallId: "quiz-call", answer } });
				calls.push("dismiss");
				return respond("dismiss", init?.signal);
			}
			assert.equal(url, recordPath, "No teacher turns or other requests");
			assert.notEqual(init?.method, "POST");
			calls.push("record");
			return respond("record", init?.signal);
		},
	});
	return { model, calls, dismiss: () => model.dismissQuestion("quiz-call", answer, key) };
}

test("a refused Skip reads the saved question, restores its draft and leaves an explicit retry", async () => {
	let attempts = 0;
	const f = fixture(kind => kind === "record" ? snapshot([question]) :
		++attempts === 1 ? refused() : Response.json({ ok: true }));
	f.model.saveQuestionDraft(key, { readingThinking: "Keep the unsent reasoning." });
	await f.dismiss();
	assert.deepEqual(f.calls, ["dismiss", "record"]);
	const state = f.model.getState();
	assert.equal(pendingQuestionOf(state.nativeMessages)?.key, key);
	assert.equal(endsInDismissal(state.nativeMessages), false);
	assert.equal(state.reconciliation, "ready");
	assert.match(state.error?.message ?? "", /dismissal failed \(503\)/);
	assert.equal(f.model.questionDraft(key)?.readingThinking, "Keep the unsent reasoning.");
	await f.dismiss();
	assert.deepEqual(f.calls, ["dismiss", "record", "dismiss"]);
	assert.equal(endsInDismissal(f.model.getState().nativeMessages), true);
	assert.equal(f.model.getState().error, null);
});

test("a lost skip reply does not undo a skip verified in the saved record", async () => {
	let saved = [question];
	const f = fixture(kind => {
		if (kind === "record") return snapshot(saved);
		saved = [question, skip];
		throw new TypeError("Fixture transport lost its response.");
	});
	await f.dismiss();
	assert.deepEqual(f.calls, ["dismiss", "record"]);
	const state = f.model.getState();
	assert.equal(pendingQuestionOf(state.nativeMessages), null);
	assert.equal(endsInDismissal(state.nativeMessages), true);
	assert.equal(state.error, null);
	assert.deepEqual(state.nativeMessages, JSON.parse(JSON.stringify(saved)));
});

test("a failed sync removes only the unconfirmed Skip and gates any retry until a successful read", async () => {
	const history = [pose("older-question", "older-call"),
		newAnswerResult("older-call", "quiz", dismissedAnswer("quiz", "Earlier question")), question];
	let canSync = false, canSkip = false;
	const f = fixture(kind => {
		if (kind === "dismiss") return canSkip ? Response.json({ ok: true }) : refused();
		if (!canSync) throw new TypeError("Fixture read offline.");
		return snapshot(history);
	}, history);
	f.model.saveQuestionDraft(key, { readingThinking: "Recovery draft" });
	await f.dismiss();
	const failed = f.model.getState();
	assert.equal(failed.reconciliation, "failed");
	assert.deepEqual(failed.nativeMessages, history);
	assert.equal(pendingQuestionOf(failed.nativeMessages)?.key, key);
	assert.equal(f.model.questionDraft(key)?.readingThinking, "Recovery draft");
	await f.dismiss();
	assert.deepEqual(f.calls, ["dismiss", "record"], "no new mutation with an unverified record");
	canSync = true;
	assert.equal(await f.model.reconcile(), true);
	canSkip = true;
	await f.dismiss();
	assert.deepEqual(f.calls, ["dismiss", "record", "record", "dismiss"]);
	assert.equal(endsInDismissal(f.model.getState().nativeMessages), true);
});

test("the failed-Skip record read is bounded; canceling a stalled read leaves Retry syncing available", async t => {
	const halt = new AbortController();
	t.mock.method(AbortSignal, "timeout", (ms: number) => {
		assert.equal(ms, 5000);
		return halt.signal;
	});
	const readStarted = Promise.withResolvers<void>();
	const f = fixture((kind, signal) => {
		if (kind === "dismiss") return refused();
		assert.equal(signal, halt.signal);
		readStarted.resolve();
		return new Promise<Response>((_, reject) => halt.signal.addEventListener("abort", () => reject(halt.signal.reason), { once: true }));
	});
	const action = f.dismiss();
	await Promise.race([readStarted.promise, action]);
	assert.deepEqual(f.calls, ["dismiss", "record"]);
	assert.equal(f.model.getState().reconciliation, "syncing");
	halt.abort(new DOMException("Fixture time elapsed.", "TimeoutError"));
	await action;
	assert.equal(f.model.getState().reconciliation, "failed");
	assert.equal(pendingQuestionOf(f.model.getState().nativeMessages)?.key, key);
});

test("a late Skip refusal from an earlier occurrence cannot disturb a newer same-ID question", async () => {
	const response = Promise.withResolvers<Response>();
	const f = fixture(kind => {
		assert.equal(kind, "dismiss", "a superseded dismissal does not start a read");
		return response.promise;
	});
	const action = f.dismiss();
	const current = [question, pose("newer-question")];
	const currentKey = pendingQuestionOf(current)!.key;
	f.model.setMessages(current);
	f.model.saveQuestionDraft(currentKey, { readingThinking: "New question's draft" });
	response.resolve(refused());
	await action;
	assert.deepEqual(f.calls, ["dismiss"]);
	assert.equal(f.model.getState().error, null);
	assert.equal(f.model.getState().reconciliation, "ready");
	assert.equal(pendingQuestionOf(f.model.getState().nativeMessages)?.key, currentKey);
	assert.equal(f.model.questionDraft(currentKey)?.readingThinking, "New question's draft");
});

test("a newer saved question supersedes a still-pending Skip recovery read", async () => {
	const readStarted = Promise.withResolvers<void>();
	const record = Promise.withResolvers<Response>();
	const f = fixture(kind => {
		if (kind === "dismiss") return refused();
		readStarted.resolve();
		return record.promise;
	});
	const action = f.dismiss();
	await Promise.race([readStarted.promise, action]);
	assert.deepEqual(f.calls, ["dismiss", "record"]);
	const current = [question, pose("newer-question")];
	const currentKey = pendingQuestionOf(current)!.key;
	f.model.setMessages(current);
	f.model.saveQuestionDraft(currentKey, { readingThinking: "Newer draft" });
	record.resolve(snapshot([question]));
	await action;
	const state = f.model.getState();
	assert.deepEqual(state.nativeMessages, current);
	assert.equal(state.error, null);
	assert.equal(state.reconciliation, "ready");
	assert.equal(f.model.questionDraft(currentKey)?.readingThinking, "Newer draft");
});

test("a confirmed or parked Skip stays silent and does not add a record read", async () => {
	for (const status of [200, 202]) {
		const f = fixture(kind => {
			assert.equal(kind, "dismiss");
			return Response.json({ ok: true }, { status });
		});
		await f.dismiss();
		assert.deepEqual(f.calls, ["dismiss"]);
		assert.equal(f.model.getState().error, null);
		assert.equal(endsInDismissal(f.model.getState().nativeMessages), true);
	}
});

test("an earlier same-question refresh cannot certify an in-flight Skip with a lost reply", async () => {
	const reply = Promise.withResolvers<Response>();
	let durable = [question];
	const f = fixture(kind => kind === "record" ? snapshot(durable) : reply.promise);
	const action = f.dismiss();
	assert.ok(await f.model.readRecord(), "unrelated refresh saw the old pending question before the save");
	assert.equal(pendingQuestionOf(f.model.getState().nativeMessages)?.key, key);
	assert.deepEqual(f.calls, ["dismiss", "record"]);
	// Use a separate promise, so even a regression cannot block test cleanup
	// by waiting for a second POST whose first reply is deliberately held.
	const duplicate = f.dismiss();
	const postsBeforeReply = f.calls.filter(call => call === "dismiss").length;
	durable = [question, skip];
	reply.resolve(refused());
	await Promise.all([action, duplicate]);
	assert.equal(postsBeforeReply, 1, "re-exposed same question must not resubmit the in-flight skip");
	assert.deepEqual(f.calls, ["dismiss", "record", "record"], "only a post-refusal read can verify the saved skip");
	assert.equal(endsInDismissal(f.model.getState().nativeMessages), true);
	assert.equal(f.model.getState().error, null);
});

test("confirmed Skip still leaves the question after an earlier refresh temporarily restored it", async () => {
	const reply = Promise.withResolvers<Response>();
	const f = fixture(kind => kind === "record" ? snapshot([question]) : reply.promise);
	const action = f.dismiss();
	assert.ok(await f.model.readRecord());
	assert.equal(pendingQuestionOf(f.model.getState().nativeMessages)?.key, key);
	reply.resolve(Response.json({ ok: true }));
	await action;
	assert.deepEqual(f.calls, ["dismiss", "record"]);
	assert.equal(endsInDismissal(f.model.getState().nativeMessages), true);
});

test("a different occurrence from an earlier saved-record read still outranks the delayed Skip", async () => {
	const reply = Promise.withResolvers<Response>();
	const newer = [question, pose("incoming-same-call-id-question")];
	const f = fixture(kind => kind === "record" ? snapshot(newer) : reply.promise);
	const action = f.dismiss();
	assert.ok(await f.model.readRecord());
	reply.resolve(refused());
	await action;
	assert.deepEqual(f.calls, ["dismiss", "record"]);
	assert.equal(pendingQuestionOf(f.model.getState().nativeMessages)?.messageId, "incoming-same-call-id-question");
	assert.equal(f.model.getState().error, null);
});

test("a detached Skip cannot restart recovery or overwrite a new view's same-question attempt", async () => {
	const old = Promise.withResolvers<Response>(), current = Promise.withResolvers<Response>();
	let writes = 0;
	const f = fixture(kind => {
		assert.equal(kind, "dismiss");
		return (++writes === 1 ? old : current).promise;
	});
	const previous = f.dismiss();
	f.model.stop();
	f.model.setMessages([question]);
	const action = f.dismiss();
	assert.deepEqual(f.calls, ["dismiss", "dismiss"]);
	old.resolve(refused());
	await previous;
	assert.equal(f.model.getState().error, null);
	current.resolve(Response.json({ ok: true }));
	await action;
	assert.deepEqual(f.calls, ["dismiss", "dismiss"]);
	assert.equal(endsInDismissal(f.model.getState().nativeMessages), true);
});
