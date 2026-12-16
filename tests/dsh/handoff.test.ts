import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { gradedMessage, tutorFixture } from "./upstream.ts";

test("H16–H18: persisted assessment wakes the teacher, builds a plan and checks a real node", {
	timeout: 90_000,
}, async t => {
	let close: (() => Promise<void>) | undefined;
	const { home, env, requests } = await tutorFixture(t, n => {
		if (n === 1) return { name: "probe_done", input: {
			assessment: { strands: [{ strand: "Counting", assessment: "Ready for addition." }] },
		} };
		if (n === 2) return { name: "plan_init", text: "Here is our map.", input: {
			mermaid: "graph TD\ncount[Counting] --> add[Addition]",
		} };
		if (n === 3) return "Start with the plan.";
		const quiz = { name: "quiz", input: {
			type: "check", nodeId: n === 4 ? "missing" : "add",
			question: "2 + 2?", explanation: "Two pairs.", correctAnswer: "four",
			options: [{ value: "four", label: "4" }, { value: "five", label: "5" }],
		} };
		if (n === 4) return quiz;
		if (n === 5) return { calls: [
			{ name: "plan_init", input: { mermaid: "graph TD\ncount[Counting] --> add[Addition] --> sub[Subtraction]" } },
			quiz,
		] };
		return "Correct.";
	}, () => close?.());
	process.env.LH_DATA_DIR = resolve(home, "app");
	const { POST } = await import("../../app/api/chat/route.ts");
	const { chatStore } = await import("../../src/store/chats.ts");
	const { hasProbeDone, pendingQuestionOf } = await import("../../src/core/native-messages.ts");
	const { runningTurn, turnFailure } = await import("../../src/server/turn-runs.ts");
	const { bindDshChat } = await import("../../src/server/dsh-chat.ts");
	const { startClassroom } = await import("../../src/server/dsh-classroom.ts");
	const classroom = startClassroom({
		node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"), cwd: home, env,
	});
	close = () => classroom.close();
	const { id } = chatStore.createChat("Arithmetic");
	const record = () => chatStore.getChat(id)!;
	const model = { provider: "classroom", model: "tutor" };
	const release = await bindDshChat(classroom, id, model);
	async function send(input: string | object) {
		const ack = await POST(new Request("http://localhost/api/chat", {
			method: "POST", body: JSON.stringify({ chatId: id, input: typeof input === "string" ? { type: "text", text: input } : input }),
		}));
		assert.equal(ack.status, 200, await ack.text());
		const wire = await new Response(runningTurn(id)?.subscribe()).text();
		assert.equal(turnFailure(id), undefined);
		return wire;
	}
	await send("Let's learn addition");
	assert.ok(hasProbeDone(record().messages));
	for (let i = 0; i < 300 && (!record().tree || runningTurn(id)) && !turnFailure(id); i++) await wait(50);
	assert.equal(turnFailure(id), undefined);
	assert.deepEqual(record().tree?.nodes.map(node => node.id), ["count", "add"]);
	assert.equal(requests.length, 3);
	const plan = record().messages.find(m => m.role === "assistant" && m.content.some(b => b.type === "toolCall" && b.name === "plan_init"));
	assert.ok(plan?.role === "assistant");
	assert.deepEqual(plan.content.map(b => b.type), ["text", "toolCall"]);
	assert.equal(plan.usage.totalTokens, 41);
	assert.deepEqual(record().turns?.map(turn => turn.steps.length), [1, 2]);
	for (const marker of ["probe-handoff", "plan-block"]) {
		assert.equal(record().messages.filter(message => message.role === "custom" && message.customType === marker).length, 1);
	}
	const names = (i: number) => requests[i]!.tools.map(tool => tool.function.name);
	assert.ok(names(0).includes("probe_done") && !names(0).includes("plan_init"));
	assert.ok(names(1).includes("plan_init") && !names(1).includes("probe_done"));
	assert.ok(names(1).includes("read"));
	assert.match(JSON.stringify(requests[1]!.messages), /Ready for addition/);
	await release();
	const finish = await bindDshChat(classroom, id, model);
	const wire = await send("Go ahead");
	assert.ok(names(3).includes("quiz"));
	assert.equal(requests.length, 5);
	const pending = pendingQuestionOf(record().messages);
	assert.equal(pending?.tool, "quiz");
	assert.equal((pending?.input as { nodeId: string }).nodeId, "add");
	await finish();
	await t.test("H23: the plan result survives next to a pending quiz across resume", async () => {
		assert.deepEqual(record().tree?.nodes.map(node => node.id), ["count", "add", "sub"]);
		const owner = record().messages.findLast(m => m.role === "assistant");
		assert.ok(owner?.role === "assistant");
		assert.deepEqual(owner.content.flatMap(b => b.type === "toolCall" ? [b.name] : []), ["plan_init", "quiz"]);
		const events = wire.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
		const end = events.findLast(e => e.type === "turn_end");
		assert.deepEqual(end.toolResults.map((r: { toolName: string }) => r.toolName), ["plan_init"]);
		const after = record().messages.slice(record().messages.findIndex(m => m.id === owner.id) + 1);
		assert.equal(after.filter(m => m.role === "toolResult").length, 1);
		const releaseQuiz = await bindDshChat(classroom, id, model);
		const { useProbeDock } = await import("./dock.tsx");
		const { answer, pending: { messageId, contentIndex, toolCallId, tool } } = await useProbeDock(owner, true, "quiz");
		assert.equal(answer?.correct, true);
		await send({ type: "answer", answer, toolCallId, occurrence: { messageId, contentIndex, toolCallId, toolName: tool } });
		assert.equal(requests.length, 6);
		assert.doesNotMatch(gradedMessage(requests.at(-1)!.messages, 1), /nodeIds|reminder/);
		assert.equal(pendingQuestionOf(record().messages), null);
		assert.equal(record().messages.filter(m => m.role === "toolResult" && m.toolName === "plan_init").length, 2);
		await releaseQuiz();
	});
});
