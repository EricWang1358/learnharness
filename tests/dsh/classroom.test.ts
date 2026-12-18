import assert from "node:assert/strict";
import { tutorFixture } from "./upstream.ts";
import { resolve } from "node:path";
import test from "node:test";
import { probeQuizTool } from "../../src/agent/tools.ts";
import { withArgumentHeal } from "../../src/agent/tools/heal.ts";
import { inputAppends } from "../../src/core/input-events.ts";
import { pendingQuestionOf } from "../../src/core/native-messages.ts";
import { useProbeDock } from "./dock.tsx";
import { startClassroom } from "../../src/server/dsh-classroom.ts";

test("DSH rewrites once per learner turn, grades a stubborn draft and clears the warning for a clean revision", { timeout: 90_000 }, async t => {
	let classroom: ReturnType<typeof startClassroom> | undefined;
	const item = (label: string) => ({
		question: "2 + 2?", explanation: "Two pairs.", correctAnswer: "four",
		options: [{ value: "three", label: "3" }, { value: "four", label }, { value: "five", label: "5" }],
	});
	const { home, env, requests } = await tutorFixture(t, n => {
		if (n === 1 || n === 3) return [item("4 because two pairs contain four objects")];
		if (n === 2) return [item("4 because this is still two pairs")];
		if (n === 4) return [item("4")];
		return "Finished";
	}, () => classroom?.close());
	classroom = startClassroom({
		node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"), cwd: home, env,
	});
	const id = "rewrite-fixture";
	await classroom.open({ sessionId: id, instructions: "Use the probe tool.", model: { provider: "classroom", model: "tutor" },
		tools: [withArgumentHeal(probeQuizTool)] });
	const first = await classroom.prompt(id, "Test me");
	assert.equal(requests.length, 2);
	assert.match(JSON.stringify(requests[1]!.messages), /Rewrite this item once/);
	assert.ok(first.question);
	assert.equal(first.batch.questions.length, 1);
	assert.doesNotMatch(JSON.stringify(first.question), /four objects|Rewrite this item/);
	const submit = async (message: NonNullable<typeof first.question>, weak: boolean) => {
		const { answer, pending } = await useProbeDock(message, true);
		assert.ok(answer?.correct);
		const appended = inputAppends({ messages: [message] }, { type: "answer", toolCallId: pending.toolCallId, answer: { ...answer, confidence: 90 } });
		const result = appended[0];
		assert.ok(result?.role === "toolResult" && result.content[0]?.type === "text");
		const compact = JSON.parse(result.content[0].text);
		assert.equal(compact.correct, true);
		assert.equal(compact.confidence, 90);
		assert.equal(compact.weakEvidence, weak ? true : undefined);
		return classroom!.answer(id, [message, ...appended]);
	};
	const second = await submit(first.question, true);
	assert.equal(requests.length, 4);
	assert.match(JSON.stringify(requests[2]!.messages), /weakEvidence/);
	assert.ok(second.question);
	assert.deepEqual(second.batch.questions[0]?.input, item("4"));
	const done = await submit(second.question, false);
	assert.equal(done.text, "Finished");
	assert.equal(requests.length, 5);
});

test("H8–H10: use the existing probe, grade, stream and cancel through a private DSH process", {
	timeout: 90_000,
}, async t => {
	let classroom: ReturnType<typeof startClassroom> | undefined;
	let notify!: () => void;
	const stalled = new Promise<void>(resolve => { notify = resolve; });
	const { home, env, requests } = await tutorFixture(t, attempt => {
		if (attempt === 4) {
			notify();
			return;
		}
		if (attempt > 2) return "Well done!";
		return [{
			question: "2 + 2?", explanation: "Two pairs.",
			options: JSON.stringify([{ value: "four", label: "4" }, { value: "five", label: "5" }]),
			correctAnswer: attempt === 1 ? "missing" : "four",
		}];
	}, () => classroom?.close());
	classroom = startClassroom({
		node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"), cwd: home, env,
	});
	const lesson = {
		sessionId: "course-one", instructions: "Arithmetic",
		model: { provider: "classroom", model: "tutor" }, tools: [withArgumentHeal(probeQuizTool)],
	};
	await classroom.open(lesson);
	const result = await classroom.prompt(lesson.sessionId, "Test me");
	assert.equal(requests.length, 2);
	const tool = requests[0]!.tools.find(entry => entry.function.name === "probe");
	assert.match(JSON.stringify(tool?.function.parameters), /correctAnswer/);
	assert.match(JSON.stringify(requests[1]!.messages), /correctAnswer/);
	assert.ok(result.question);
	const before = await useProbeDock(result.question, false);
	await classroom.release(lesson.sessionId);
	const { question: message } = await classroom.open(lesson, true);
	assert.ok(message);
	assert.deepEqual(message, result.question);
	const { labels, answer, pending } = await useProbeDock(message, true);
	assert.deepEqual(labels, before.labels);
	assert.equal(pending.key, before.pending.key);
	assert.ok(answer?.correct);
	const { messageId, contentIndex, toolCallId, tool: toolName } = pending;
	const occurrence = { messageId, contentIndex, toolCallId, toolName };
	const input = { type: "answer" as const, toolCallId, answer, occurrence };
	const record = { messages: [message] };
	assert.throws(() => inputAppends(record, { ...input, occurrence: { ...occurrence, messageId: "stale" } }));
	const messages = [message, ...inputAppends(record, input)];
	assert.equal(pendingQuestionOf(messages), null);
	await assert.rejects(classroom.answer(lesson.sessionId, [message]), /Incomplete/);
	await assert.rejects(classroom.answer(lesson.sessionId, [{ ...message, id: "stale" }, ...messages.slice(1)]), /match/);
	const graded = messages[1]!;
	assert.ok(graded.role === "toolResult" && graded.content[0]?.type === "text");
	const text = graded.content[0].text;
	assert.equal(JSON.parse(text).correct, true);
	const stream: string[] = [];
	const reply = await classroom.answer(lesson.sessionId, messages, event => {
		if (event.type === "text") stream.push(event.text);
	});
	assert.equal(reply.text, "Well done!");
	assert.equal(reply.question, undefined);
	await assert.rejects(classroom.answer(lesson.sessionId, messages), /Missing/);
	assert.equal(stream.join(""), reply.text);
	assert.ok(JSON.stringify(requests[2]!.messages).includes(JSON.stringify(text).slice(1, -1)));
	const waiting = classroom.prompt(lesson.sessionId, "Wait");
	const cancelled = assert.rejects(waiting, /cancel|abort/i);
	await stalled;
	await classroom.cancel(lesson.sessionId);
	await cancelled;
	assert.equal(requests.length, 4);
});
