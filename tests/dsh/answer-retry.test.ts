import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { answerRetryInput, dismissAppends, parseChatInput, type TurnInput } from "../../src/core/input-events.ts";
import { pendingDshAnswer, pendingQuestionOf } from "../../src/core/native-messages.ts";
import { buildAnswer, dismissedAnswer, questionDisplayOptions, resolveCorrect } from "../../src/core/question-core.ts";
import { tutorFixture } from "./upstream.ts";

test("an explicit retry resumes only the saved DSH answer through a model change and a restart", { timeout: 100_000 }, async t => {
	let close: (() => Promise<void>) | undefined;
	const recall = { question: "Explain how instances keep separate fields.", correctAnswer: "Each instance has its own fields." };
	const choice = { question: "Which field is missing?", explanation: "The label belongs to the other instance.",
		options: [{ value: "one", label: "Receiver" }, { value: "two", label: "Address" }], correctAnswer: "one" };
	const fixture = await tutorFixture(t, n => {
		switch (n) {
			case 1: return { name: "recall", input: recall, id: "same-id" };
			case 2: return 429;
			case 3: return 401;
			case 4: return { name: "probe", input: choice, id: "same-id" };
			case 5: return 401;
			case 7: return [choice, { ...choice, question: "Which field belongs to the other instance?" }];
			case 8: return { quota: true };
			case 10: return { name: "probe", input: choice };
			case 11: return 401;
			default: return "The receiver field only exists on the first instance.";
		}
	}, () => close?.());
	const { home, env, requests } = fixture;
	const patch = resolve(home, "cordis.patch.yml");
	await writeFile(patch, (await readFile(patch, "utf8"))
		.replace("        models:", "        retryPolicy: { mode: normal, maxRetries: 0 }\n        models:")
		.replace("          - id: tutor", "          - { id: tutor, input: [text, image] }\n          - { id: backup, input: [text, image] }"));
	Object.assign(process.env, env, { LH_DATA_DIR: resolve(home, "data"), LH_AUTH_FILE: resolve(home, "auth.json"),
		LH_DSH_DESKTOP_PROVIDERS: "1", LH_DESKTOP_SERVER: "1" });
	delete process.env.LH_DSH_RUNTIME_DIR;
	await mkdir(resolve(home, "study"));
	const cwd = await realpath(resolve(home, "study"));
	const { startClassroom } = await import("../../src/server/dsh-classroom.ts");
	const { assistantQueue } = await import("../../src/server/dsh-runtime.ts");
	const { bindDshChat, handleDshChat } = await import("../../src/server/dsh-chat.ts");
	const { clearTurnFailure, runningTurn, turnDiagnostic, turnFailure } = await import("../../src/server/turn-runs.ts");
	const { stores: { chatStore } } = await import("../../src/server/stores.ts");
	await import("../../src/server/chat-handler.ts");
	const classroom = startClassroom({ node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"),
		cwd: home, env: { ...env, LH_DSH_DESKTOP_PROVIDERS: "1" } });
	close = () => classroom.close();
	const id = chatStore.createChat("Retry the teacher").id;
	const open = (model: string, imageInput: "supported" | "unsupported" = "supported") =>
		bindDshChat(classroom, id, { provider: "classroom", model }, undefined, undefined, false,
			{ workspace: { mode: "learn", cwd, permission: "read-only" }, imageInput, tasks: assistantQueue() });
	const history = () => chatStore.getChat(id)!.messages;
	const send = (input: TurnInput) => handleDshChat(chatStore.getChat(id)!, input, { snapshot: () => [] })!;
	const settled = () => new Response(runningTurn(id)?.subscribe()).text();
	const retry = () => {
		const action = answerRetryInput(history(), turnDiagnostic(id));
		assert.ok(action, "the saved answer and its diagnostic match");
		return action;
	};
	let release = await open("tutor");
	assert.equal(send({ type: "text", text: "Explain instance fields." }).status, 200);
	await settled();
	const first = pendingQuestionOf(history())!;
	assert.equal(first.tool, "recall");
	const long = "原答案标记。" + "每个实例只保留自己设置过的属性。".repeat(90);
	const answer = buildAnswer({ id: first.toolCallId, createdAt: new Date().toISOString(), question: recall.question,
		kind: "explain", mode: "text", options: [], committedAnswer: recall.correctAnswer }, { text: long }, first.tool);
	answer.images = { answer: [{ type: "image", mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }] };
	const withImage: TurnInput = { type: "answer", toolCallId: first.toolCallId, answer, occurrence: {
		messageId: first.messageId, toolCallId: first.toolCallId, contentIndex: first.contentIndex, toolName: first.tool,
	} };
	const beforeImages = history();
	assert.equal(send({ ...withImage, answer: { ...answer, images: { answer: Array(20).fill(answer.images.answer![0]),
		thinking: answer.images.answer } } }).status, 400, "all image channels count against one DSH prompt");
	assert.deepEqual(history(), beforeImages);
	assert.equal(requests.length, 1);
	await release();
	release = await open("tutor", "unsupported");
	assert.equal(send(withImage).status, 400, "a text-only model must refuse before the answer is saved");
	assert.deepEqual(history(), beforeImages);
	assert.equal(requests.length, 1);
	await release();
	release = await open("tutor");
	assert.equal(send(withImage).status, 200);
	await settled();
	const original = history();
	const action = retry();
	assert.equal(turnDiagnostic(id)?.status, 429);
	assert.equal(requests.length, 2);
	assert.deepEqual(parseChatInput({ ...action, answer: { text: "forged" } }), action);
	assert.equal(send({ ...action, answerId: "stale" }).status, 400);
	assert.equal(send({ ...action, failedAt: action.failedAt - 1 }).status, 400);
	assert.equal(send(action).status, 200);
	assert.equal(send(action).status, 409);
	const failure = await settled();
	assert.equal(turnDiagnostic(id)?.status, 401);
	const secondFailure = retry();
	assert.doesNotMatch(failure, /private-provider-fixture|原答案标记/);
	assert.equal(requests.length, 3);
	assert.equal(send(action).status, 400, "a stale click cannot retry a later failure");
	assert.deepEqual(history(), original);
	await release();
	clearTurnFailure(id);
	release = await open("backup", "unsupported");
	const recovered = retry();
	assert.deepEqual(recovered, secondFailure, "reopening preserves the exact time of this failure");
	assert.equal(turnDiagnostic(id)?.model, "tutor", "the failure still names the old model");
	assert.equal(send(recovered).status, 400, "an image cannot silently disappear");
	assert.equal(requests.length, 3, "reads and preflight never call the model");
	await release();
	release = await open("backup");
	assert.equal(send(recovered).status, 200);
	await settled();
	assert.equal(turnFailure(id), undefined);
	assert.equal(requests.length, 4);
	assert.equal(requests[3]?.model, "backup");
	for (const request of requests.slice(1)) {
		const wire = JSON.stringify(request.messages);
		assert.equal(wire.split(long).length, 2, "the complete answer occurs once");
		assert.equal(wire.split('"image_url":').length, 2, "the image occurs once");
	}
	assert.deepEqual(history().slice(0, original.length), original);
	assert.equal(history().length, original.length + 1);
	assert.equal(pendingDshAnswer(history()), undefined);
	assert.equal(send(recovered).status, 400);
	const second = pendingQuestionOf(history())!;
	assert.equal(second.tool, "probe");
	const displayed = questionDisplayOptions(choice.options, "quiz", false, second.toolCallId);
	const selected = buildAnswer({ id: second.toolCallId, createdAt: new Date().toISOString(), ...displayed,
		kind: "quiz", mode: "single-select", question: choice.question, explanation: choice.explanation,
		correctIndices: resolveCorrect(choice.correctAnswer, displayed.options).indices }, { values: ["two"], confidence: 90 }, second.tool);
	assert.equal(send({ type: "answer", toolCallId: second.toolCallId, answer: selected }).status, 200);
	await settled();
	const next = retry();
	assert.notEqual(next.answerId, action.answerId);
	assert.equal(send(recovered).status, 400);
	assert.equal(send(next).status, 200);
	await settled();
	assert.equal(turnFailure(id), undefined);
	assert.equal(requests.length, 6);
	assert.equal(JSON.stringify(requests[5]?.messages).split("optionOrder").length, 2);
	const saved = history();
	assert.equal(saved.filter(row => row.role === "toolResult" && row.dshInput).length, 2);
	assert.equal(saved.filter(row => row.role === "user").length, 1);
	assert.equal(saved.at(-1)?.role, "assistant");
	await release();
	// Simulate a lost application write after DSH committed the retry.
	chatStore.saveMessages(id, saved.slice(0, -1));
	release = await open("backup");
	assert.deepEqual(history(), saved);
	assert.equal(requests.length, 6);
	assert.equal(send(next).status, 400);
	await release();
	// In a batch, an earlier silent dismissal belongs to the same native
	// receipt but never becomes a new answer or starts a separate request.
	release = await open("backup");
	assert.equal(send({ type: "text", text: "Ask two more." }).status, 200);
	await settled();
	const sibling = pendingQuestionOf(history())!;
	const skipped = dismissAppends({ messages: history() }, { type: "dismiss", toolCallId: sibling.toolCallId,
		answer: dismissedAnswer("quiz", choice.question) });
	chatStore.saveMessages(id, [...history(), ...skipped]);
	const last = pendingQuestionOf(history())!;
	assert.equal(last.messageId, sibling.messageId);
	const solve = () => {
		const q = pendingQuestionOf(history())!;
		const item = q.input as typeof choice;
		const options = questionDisplayOptions(item.options, "quiz", false, q.toolCallId);
		const grade = buildAnswer({ id: q.toolCallId, createdAt: new Date().toISOString(), ...options,
			kind: "quiz", mode: "single-select", question: item.question, explanation: item.explanation,
			correctIndices: resolveCorrect(item.correctAnswer, options.options).indices }, { values: ["one"], confidence: 70 }, q.tool);
		assert.equal(send({ type: "answer", toolCallId: q.toolCallId, answer: grade }).status, 200);
	};
	solve();
	await settled();
	const batch = retry();
	const beforeRetry = history();
	assert.equal(requests.length, 8);
	assert.equal(send(batch).status, 200);
	await settled();
	const completedBatch = history();
	assert.equal(completedBatch.length, beforeRetry.length + 1);
	await release();
	chatStore.saveMessages(id, beforeRetry);
	release = await open("backup");
	assert.deepEqual(history(), completedBatch);
	assert.equal(requests.length, 9);
	// A learner may also choose to send a new message instead of retrying.
	assert.equal(send({ type: "text", text: "Ask one more." }).status, 200);
	await settled();
	solve();
	await settled();
	const superseded = retry();
	assert.equal(send({ type: "text", text: "Let's move on." }).status, 200);
	await settled();
	assert.equal(turnFailure(id), undefined);
	assert.equal(requests.length, 12);
	assert.equal(send(superseded).status, 400);
	assert.equal(history().at(-1)?.role, "assistant");
	await release();
});
