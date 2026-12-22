import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { LhMessage } from "../../src/core/native-messages.ts";
import { gradedMessage, tutorFixture } from "./upstream.ts";

const isPlanBlock = (m: LhMessage) => m.role === "custom" && m.customType === "plan-block";
const isHandoffMarker = (m: LhMessage) => m.role === "custom" && m.customType === "probe-handoff";

function planBlockShape(m: LhMessage) {
	assert.ok(m.role === "custom" && m.customType === "plan-block");
	const details = m.details as {
		planCallId: string;
		block: { kind: string; current: string | null; nodes: unknown; edges: unknown };
	};
	return {
		planCallId: details.planCallId,
		kind: details.block.kind,
		current: details.block.current,
		nodes: details.block.nodes,
		edges: details.block.edges,
	};
}

test("ordinary probe_done -> plan_init -> pending quiz recovers once after dropped handoff reply", {
	timeout: 30_000,
}, async t => {
	let close: (() => Promise<void>) | undefined;
	const { home, env, requests } = await tutorFixture(t, n => {
		if (n === 1) return { name: "probe_done", input: {
			assessment: { strands: [{ strand: "Counting", assessment: "Ready for addition." }] },
		} };
		if (n === 2) return { name: "plan_init", text: "Here is our map.", input: {
			mermaid: "graph TD\ncount[Counting] --> add[Addition]",
		} };
		if (n === 3) return { name: "quiz", input: {
			type: "check", nodeId: "add",
			question: "2 + 2?", explanation: "Two pairs.", correctAnswer: "four",
			options: [{ value: "four", label: "4" }, { value: "five", label: "5" }],
		} };
		return "Correct.";
	}, () => close?.());
	process.env.LH_DATA_DIR = resolve(home, "app");
	const { POST } = await import("../../app/api/chat/route.ts");
	const { chatStore } = await import("../../src/store/chats.ts");
	const { hasProbeDone, pendingQuestionOf } = await import("../../src/core/native-messages.ts");
	const { runningTurn, turnFailure } = await import("../../src/server/turn-runs.ts");
	const { bindDshChat } = await import("../../src/server/dsh-chat.ts");
	const { startClassroom } = await import("../../src/server/dsh-classroom.ts");
	const { useProbeDock } = await import("./dock.tsx");
	const options = {
		node: process.execPath,
		entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"),
		cwd: home,
		env,
	};
	let classroom = startClassroom(options);
	close = () => classroom.close();
	const { id } = chatStore.createChat("Handoff recovery");
	const record = () => chatStore.getChat(id)!;
	const model = { provider: "classroom", model: "tutor" };
	let release = await bindDshChat(classroom, id, model);

	async function post(input: string | object) {
		return POST(new Request("http://localhost/api/chat", {
			method: "POST",
			body: JSON.stringify({ chatId: id, input: typeof input === "string" ? { type: "text", text: input } : input }),
		}));
	}
	async function send(input: string | object) {
		const ack = await post(input);
		assert.equal(ack.status, 200, await ack.text());
		const wire = await new Response(runningTurn(id)?.subscribe()).text();
		assert.equal(turnFailure(id), undefined);
		return wire;
	}

	await send("Let's learn addition");
	assert.equal(hasProbeDone(record().messages), true);
	for (let i = 0; i < 400 && (!pendingQuestionOf(record().messages) || runningTurn(id)) && !turnFailure(id); i++) {
		await wait(50);
	}
	assert.equal(turnFailure(id), undefined);
	assert.equal(requests.length, 3);
	assert.match(JSON.stringify(requests[1]!.messages), /Ready for addition/);

	const saved = structuredClone(record());
	const savedPending = pendingQuestionOf(saved.messages);
	assert.ok(savedPending && savedPending.tool === "quiz");
	assert.equal((savedPending.input as { nodeId: string }).nodeId, "add");
	assert.deepEqual(saved.tree?.nodes.map(node => node.id), ["count", "add"]);
	assert.equal(saved.messages.filter(isHandoffMarker).length, 1);
	const savedBlocks = saved.messages.filter(isPlanBlock);
	assert.equal(savedBlocks.length, 1);
	assert.deepEqual(saved.turns?.map(turn => turn.steps.length), [1, 2]);

	const markerIndex = saved.messages.findIndex(isHandoffMarker);
	assert.ok(markerIndex > 0);
	const marker = saved.messages[markerIndex]!;
	assert.ok(marker.role === "custom" && marker.customType === "probe-handoff");
	assert.equal(marker.id, `steer_probe_${id}`);
	const truncated = saved.messages.slice(0, markerIndex + 1);
	assert.equal(pendingQuestionOf(truncated), null);

	await release();
	await classroom.close();
	classroom = startClassroom(options);

	const mismatchCases: Array<[string, LhMessage[]]> = [
		["wrong marker id", [...truncated.slice(0, -1), { ...marker, id: "steer_probe_unrelated" }]],
		["wrong chat details", [...truncated.slice(0, -1), { ...marker, details: { chatId: "other-chat" } }]],
		["duplicate marker", [...truncated, { ...marker }]],
	];
	for (const [label, tampered] of mismatchCases) {
		await t.test(`rejects ${label} without projecting or replaying`, async () => {
			chatStore.saveMessages(id, [...tampered]);
			await assert.rejects(bindDshChat(classroom, id, model));
			assert.deepEqual(record().messages, tampered);
			assert.deepEqual(record().turns, saved.turns);
			assert.equal(requests.length, 3);
		});
	}

	// Simulate losing only the LH handoff reply while preserving the canonical marker.
	chatStore.saveMessages(id, [...truncated]);
	let recovered: ReturnType<typeof record> | undefined;
	for (let i = 0; i < 2; i++) {
		const unbind = await bindDshChat(classroom, id, model);
		const current = record();
		assert.equal(runningTurn(id), undefined);
		assert.equal(requests.length, 3);
		assert.deepEqual(current.tree, saved.tree);
		assert.deepEqual(current.turns, saved.turns);
		assert.deepEqual(pendingQuestionOf(current.messages), savedPending);
		assert.equal(current.messages.filter(isHandoffMarker).length, 1);
		const blocks = current.messages.filter(isPlanBlock);
		assert.equal(blocks.length, 1);
		assert.deepEqual(planBlockShape(blocks[0]!), planBlockShape(savedBlocks[0]!));
		assert.deepEqual(
			current.messages.filter(m => !isPlanBlock(m)),
			saved.messages.filter(m => !isPlanBlock(m)),
		);
		if (i === 0) {
			recovered = structuredClone(current);
		} else {
			assert.deepEqual(current.messages, recovered!.messages);
		}
		await unbind();
	}

	release = await bindDshChat(classroom, id, model);
	const { answer, pending: { messageId, contentIndex, toolCallId, tool } } = await useProbeDock(record().messages, true, "quiz");
	assert.equal(answer?.correct, true);
	const validAnswer = {
		type: "answer",
		answer,
		toolCallId,
		occurrence: { messageId, contentIndex, toolCallId, toolName: tool },
	};
	assert.equal((await post({ ...validAnswer, toolCallId: "stale-call" })).status, 400);
	assert.equal((await post({ type: "text", text: "bypass" })).status, 409);
	assert.equal(requests.length, 3);

	await send(validAnswer);
	assert.equal(requests.length, 4);
	assert.match(gradedMessage(requests[3]!.messages, 1), /correct.{1,6}true/);
	assert.equal(pendingQuestionOf(record().messages), null);
	assert.equal(record().messages.filter(isHandoffMarker).length, 1);
	assert.equal(record().messages.filter(isPlanBlock).length, 1);
	assert.deepEqual(record().turns?.map(turn => turn.steps.length), [1, 2, 1]);
	await release();
});
