import assert from "node:assert/strict";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { probeQuizTool } from "../../src/agent/tools.ts";
import { withArgumentHeal } from "../../src/agent/tools/heal.ts";
import { inputAppends } from "../../src/core/input-events.ts";
import { startClassroom } from "../../src/server/dsh-classroom.ts";
import { questionStep } from "../../src/server/dsh-questions.ts";
import { pendingQuestionOf } from "../../src/core/native-messages.ts";
import { buildAnswer, questionDisplayOptions, resolveCorrect } from "../../src/core/question-core.ts";
import { parseQuizInput } from "../../src/core/tool-parts.ts";
import { tutorFixture } from "./upstream.ts";

test("same-session Creator interludes survive restart with the original graded question and its sibling intact", {
	timeout: 90_000,
}, async t => {
	let runtime: ReturnType<typeof startClassroom> | undefined;
	const stalled = Promise.withResolvers<void>();
	const quiz = {
		question: "2 + 2?", explanation: "Two pairs.",
		options: JSON.stringify([{ value: "four", label: "4" }, { value: "five", label: "5" }]),
		correctAnswer: "four",
	};
	const { home, env, requests } = await tutorFixture(t, attempt => {
		switch (attempt) {
			case 1: return { calls: [{ name: "delegate_to_assistant", input: quiz }, { name: "probe", input: quiz }] };
			case 2: return { name: "write", input: { file_path: "chart.md", content: "Created chart" } };
			case 3: return "Your chart is ready.";
			case 4: return { name: "probe", input: quiz };
			case 5: return "Keep the original question.";
			case 6: return "Good work!";
			case 7: return { name: "probe", input: quiz };
			case 8: stalled.resolve(); return;
			default: return "done";
		}
	}, () => runtime?.close());
	await mkdir(resolve(home, "study"));
	const cwd = await realpath(resolve(home, "study"));
	const start = () => runtime = startClassroom({ node: process.execPath, entry: resolve("runtime/dsh/worker.ts"),
		cwd: home, env: { ...env, LH_DSH_DESKTOP_PROVIDERS: "1" } });
	const sessionId = "arithmetic";
	const probe = withArgumentHeal(probeQuizTool);
	const tools = [probe, { ...probe, name: "delegate_to_assistant", async execute() {
		return { content: [{ type: "text" as const, text: "queued" }], details: { ok: true } };
	} }];
	const open = (mode: "learn" | "create", resume = true) => runtime!.open({
		sessionId, instructions: "Test.", model: { provider: "classroom", model: "tutor" }, tools,
		workspace: { cwd, mode, permission: "workspace-write" },
	}, resume);
	let classroom = start();
	await open("learn", false);
	const posed = await classroom.prompt(sessionId, "Test me.");
	assert.equal(posed.batch.companions.length, 1);
	const { message, results } = questionStep(posed.batch);
	const original = [message, ...results];
	const first = pendingQuestionOf(original)!;
	const prompt = { suspendedOwnerId: first.messageId, inputId: "turn-2", text: "Draw a chart." };
	await assert.rejects(classroom.interlude(sessionId, prompt));
	await classroom.release(sessionId);
	assert.deepEqual((await open("create")).batch, posed.batch);
	await assert.rejects(classroom.prompt(sessionId, prompt.text));
	await assert.rejects(classroom.interlude(sessionId, { ...prompt, suspendedOwnerId: "different" }));
	const live: string[] = [];
	const chart = await classroom.interlude(sessionId, prompt, e => { if (e.type === "text") live.push(e.text); });
	assert.equal(chart.text, "Your chart is ready.");
	assert.equal(live.join(""), chart.text);
	assert.equal(chart.suspendedOwnerId, message.id);
	assert.deepEqual(chart.receipt, { inputId: "turn-2" });
	assert.deepEqual(chart.batch, posed.batch);
	assert.equal(await readFile(resolve(cwd, "chart.md"), "utf8"), "Created chart");
	assert.ok(requests[1]!.tools.some(t => t.function.name === "delegate_to_assistant"));
	assert.ok(!requests[1]!.tools.some(t => t.function.name === "probe"));
	const second = await classroom.interlude(sessionId, { ...prompt, inputId: "turn-3", text: "Make another." });
	assert.equal(second.text, "Keep the original question.");
	assert.deepEqual(second.batch, posed.batch);
	await classroom.close();
	classroom = start();
	const recovered = await open("learn");
	assert.deepEqual(recovered.batch, posed.batch);
	assert.deepEqual(recovered.receipt, { inputId: "turn-3" });
	assert.equal(recovered.suspendedOwnerId, message.id);
	assert.deepEqual(recovered.steps, second.steps);
	const restored = questionStep(recovered.batch);
	const pending = pendingQuestionOf([restored.message, ...restored.results])!;
	assert.equal(pending.key, first.key);
	const input = parseQuizInput(pending.input)!;
	const { options, optionOrder } = questionDisplayOptions(input.options, "quiz", false, pending.toolCallId);
	const answer = buildAnswer({ id: pending.toolCallId, kind: "quiz", mode: "single-select", options, optionOrder,
		createdAt: new Date().toISOString(), question: input.question,
		correctIndices: resolveCorrect(input.correctAnswer, options).indices }, { values: ["four"], confidence: 50 });
	assert.equal(answer.correct, true);
	const { messageId, contentIndex, toolCallId, tool: toolName } = pending;
	const messages = [...original, ...inputAppends({ messages: original }, { type: "answer", toolCallId, answer,
		occurrence: { messageId, contentIndex, toolCallId, toolName } })];
	const graded = await classroom.answer(sessionId, messages);
	assert.equal(graded.text, "Good work!");
	assert.equal(graded.suspendedOwnerId, undefined);
	assert.equal(graded.batch.questions.length, 0);
	assert.match(JSON.stringify(requests.at(-1)?.messages), /Your chart is ready/);
	await assert.rejects(classroom.interlude(sessionId, prompt));
	await classroom.close();
	classroom = start();
	const final = await open("learn");
	assert.equal(final.question, undefined);
	assert.deepEqual(final.receipt, { ownerId: message.id, answerIds: [messages.at(-1)!.id] });
	assert.deepEqual(final.steps, graded.steps);
	await classroom.release(sessionId);
	await open("create");
	const next = await classroom.prompt(sessionId, "Resume teaching.");
	assert.equal(next.batch.questions.length, 1);
	assert.ok(requests.at(-1)!.tools.some(t => t.function.name === "probe"));
	const owner = next.batch.questions[0]!.owner.id;
	assert.notEqual(owner, message.id);
	await assert.rejects(classroom.interlude(sessionId, prompt));
	const cancelled = assert.rejects(classroom.interlude(sessionId, { ...prompt, suspendedOwnerId: owner, inputId: "turn-5" }));
	await stalled.promise;
	await classroom.cancel(sessionId);
	await cancelled;
	await classroom.release(sessionId);
	const afterCancel = await open("learn");
	assert.deepEqual(afterCancel.batch, next.batch);
	assert.equal(afterCancel.suspendedOwnerId, undefined);
	assert.equal(afterCancel.receipt, undefined);
});
