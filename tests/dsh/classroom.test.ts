import assert from "node:assert/strict";
import { tutorFixture } from "./upstream.ts";
import { resolve } from "node:path";
import test from "node:test";
import { probeQuizTool } from "../../src/agent/tools.ts";
import { withArgumentHeal } from "../../src/agent/tools/heal.ts";
import { buildAnswer, compactAnswerForModel, questionDisplayOptions, resolveCorrect } from "../../src/core/question-core.ts";
import { parseQuizInput } from "../../src/core/tool-parts.ts";
import { startClassroom } from "../../src/server/dsh-classroom.ts";

test("H8–H9: use the existing probe, grade, stream and cancel through a private DSH process", {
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
	await classroom.release(lesson.sessionId);
	const { questions } = await classroom.open(lesson, true);
	assert.deepEqual(questions, result.questions);
	assert.equal(questions.length, 1);
	const q = questions[0]!;
	const quiz = parseQuizInput(q.input);
	assert.ok(quiz);
	const { options, optionOrder } = questionDisplayOptions(quiz.options, "quiz", false, q.callId);
	const answer = buildAnswer({
		id: q.callId, kind: "quiz", mode: "single-select", question: quiz.question,
		options, optionOrder, correctIndices: resolveCorrect(quiz.correctAnswer, options).indices,
		createdAt: new Date().toISOString(),
	}, { values: ["four"] }, q.name);
	assert.equal(answer.correct, true);
	const text = JSON.stringify(compactAnswerForModel(answer));
	const stream: string[] = [];
	const reply = await classroom.answer(lesson.sessionId, [{ seq: q.seq, text }], event => {
		if (event.type === "text") stream.push(event.text);
	});
	assert.equal(reply.text, "Well done!");
	assert.equal(stream.join(""), reply.text);
	assert.ok(JSON.stringify(requests[2]!.messages).includes(JSON.stringify(text).slice(1, -1)));
	const pending = classroom.prompt(lesson.sessionId, "Wait");
	const cancelled = assert.rejects(pending, /cancel|abort/i);
	await stalled;
	await classroom.cancel(lesson.sessionId);
	await cancelled;
	assert.equal(requests.length, 4);
});
