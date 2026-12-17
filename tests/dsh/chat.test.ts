import assert from "node:assert/strict";
import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { gradedMessage, tutorFixture } from "./upstream.ts";

test("H14–H15: original routes persist DSH questions, reattach and reject stale answers after reopen", {
	timeout: 120_000,
}, async t => {
	let close: (() => Promise<void>) | undefined;
	const question = {
		question: "2 + 2?", explanation: "Two pairs.",
		options: [{ value: "four", label: "4" }, { value: "five", label: "5" }],
		correctAnswer: "four",
	};
	const pair = [question, { ...question, question: "Check again: 2 + 2?" }];
	const { home, env, requests } = await tutorFixture(t, n => n === 1 || n === 4 ? [question] : n === 2 ? pair : "Good work", () => close?.());
	await appendFile(resolve(home, "cordis.patch.yml"), "            input: [text, image]\n");
	process.env.LH_DATA_DIR = resolve(home, "learnharness");
	const { bindDshChat } = await import("../../src/server/dsh-chat.ts");
	const { startClassroom } = await import("../../src/server/dsh-classroom.ts");
	const { chatStore } = await import("../../src/store/chats.ts");
	const { POST } = await import("../../app/api/chat/route.ts");
	const { GET } = await import("../../app/api/chats/[id]/stream/route.ts");
	const { useProbeDock } = await import("./dock.tsx");
	const { isTurnRunning } = await import("../../src/server/turn-liveness.ts");
	const { pendingQuestionOf } = await import("../../src/core/native-messages.ts");
	const chat = chatStore.createChat("Arithmetic");
	const options = { node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"), cwd: home, env };
	const model = { provider: "classroom", model: "tutor" };
	let classroom = startClassroom(options);
	close = () => classroom.close();
	let release = await bindDshChat(classroom, chat.id, model);
	const send = (input: unknown) => POST(new Request("http://localhost/api/chat", {
		method: "POST", body: JSON.stringify({ chatId: chat.id, input }),
	}));
	const view = () => GET(new Request("http://localhost/stream"), { params: Promise.resolve({ id: chat.id }) });
	const record = () => chatStore.getChat(chat.id)!.messages;
	const start = async (input: unknown) => {
		const ack = await send(input);
		assert.equal(ack.status, 200, await ack.text());
		const detached = await view();
		await detached.body!.cancel();
		const wire = await (await view()).text();
		assert.match(wire, /\[DONE\]/);
		assert.doesNotMatch(wire, /"type":"error"/);
		assert.equal(isTurnRunning(chat.id), false);
		return wire;
	};
	const answer = async () => {
		const { pending, answer } = await useProbeDock(record(), true);
		assert.ok(answer?.correct);
		const { toolCallId, tool, messageId, contentIndex } = pending;
		return { type: "answer", toolCallId, answer, occurrence: { messageId, contentIndex, toolCallId, toolName: tool } };
	};

	assert.match(await start({ type: "text", text: "Test me" }), /tool_execution_end/);
	assert.deepEqual(record().map(m => m.role), ["user", "assistant"]);
	assert.equal((await send({ type: "text", text: "bypass" })).status, 409);
	// Even a trivial two-choice item reaches the dock without a review turn.
	assert.equal(requests.length, 1);
	assert.match(JSON.stringify(requests[0]!.messages), /One silent glance/);
	const first = await answer();
	const wrong = first.answer.options!.find(option => option.label === "5")!;
	first.answer = { ...first.answer, answers: [{ ...wrong, value: "five" }], correct: false,
		thinking: "I counted the starting point twice", confidence: 90 };
	await start(first);
	assert.equal(requests.length, 2);
	const evidence = gradedMessage(requests[1]!.messages, 1);
	assert.match(evidence, /I counted the starting point twice/);
	assert.match(evidence, /confidence.{1,6}90/);
	assert.match(evidence, /correct.{1,6}false/);
	const secondId = pendingQuestionOf(record())!.toolCallId;
	assert.notEqual(secondId, first.toolCallId);
	await release();
	await classroom.close();
	classroom = startClassroom(options);
	await t.test("H27: a committed answer reply can be recovered without replaying the grade", async () => {
		const saved = record();
		const turns = chatStore.getChat(chat.id)!.turns;
		const grade = saved.at(-2);
		assert.ok(grade?.role === "toolResult");
		// Simulate interruption after the write-ahead grade, before persisting its DSH reply.
		chatStore.saveMessages(chat.id, [...saved.slice(0, -2), { ...grade, id: "unrelated" }]);
		await assert.rejects(bindDshChat(classroom, chat.id, model), /reconcil|match/i);
		chatStore.saveMessages(chat.id, saved.slice(0, -1));
		for (let i = 0; i < 2; i++) {
			const unbind = await bindDshChat(classroom, chat.id, model);
			assert.deepEqual(record(), saved);
			assert.deepEqual(chatStore.getChat(chat.id)!.turns, turns);
			assert.equal(requests.length, 2);
			await unbind();
		}
	});
	assert.equal((await send(first)).status, 400);
	const second = await answer();
	assert.equal((await send(second)).status, 503);
	release = await bindDshChat(classroom, chat.id, model);
	await t.test("H28: partial grades survive reopening without replaying a previous receipt", async t => {
		const { newSideQuestion, newSideThread } = await import("../../src/core/side-chat.ts");
		const messageId = pendingQuestionOf(record())!.messageId;
		const thread = newSideThread({ messageId, partId: messageId + "-t0", blockIndex: 0, blockText: "Quiz" });
		thread.messages.push(newSideQuestion("Can I count in pairs?", []));
		chatStore.updateSideChats(chat.id, () => [thread]);
		const accepted = await send(second);
		assert.ok(accepted.ok);
		assert.equal(requests.length, 2);
		assert.ok(!record().some(m => m.role === "custom" && m.customType === "side-question"));
		const pending = pendingQuestionOf(record());
		assert.ok(pending && pending.toolCallId !== second.toolCallId);
		await t.test("H52: native input skips only ungraded siblings and a replay cannot skip another batch", async () => {
			const { nativeTurnChanged } = await import("../../src/server/dsh-chat.ts");
			const saved = record();
			const skip = (skippedOwnerId: string) => nativeTurnChanged(classroom, chat.id, true, {
				text: "", steps: [], skippedOwnerId, batch: { questions: [], companions: [] },
			});
			try {
				skip(first.occurrence.messageId);
				assert.deepEqual(record(), saved);
				skip(pending.messageId);
				skip(pending.messageId);
				assert.equal(pendingQuestionOf(record()), null);
				assert.deepEqual(record().slice(0, -1), saved);
				const last = record().at(-1);
				assert.ok(last?.role === "toolResult" && last.toolCallId === pending.toolCallId);
				assert.equal((last.details as { dismissed: boolean }).dismissed, true);
				assert.equal(requests.length, 2);
			} finally {
				nativeTurnChanged(classroom, chat.id, false);
				chatStore.saveMessages(chat.id, saved);
			}
		});
		await release();
		release = await bindDshChat(classroom, chat.id, model);
		assert.deepEqual(pendingQuestionOf(record()), pending);
		assert.equal((await send(second)).status, 400);
	});
	const third = await answer();
	await t.test("H26, H39: deliver side questions after grades and separate answer and thinking images", async () => {
		const image = {
			type: "image", mimeType: "image/png",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
		};
		const answer = { ...third.answer, images: { answer: [image], thinking: [image] } };
		assert.equal((await send({ ...third, answer, occurrence: undefined })).status, 400);
		assert.match(await start({ ...third, answer }), /Good work/);
		const payload = gradedMessage(requests.at(-1)!.messages, 2);
		assert.equal(payload.match(/optionOrder/g)?.length, 2);
		assert.match(payload, /Answer images:.*image\/webp.*Question thinking images:.*image\/webp/);
		assert.equal(payload.match(/data:image\/webp/g)?.length, 2);
		assert.doesNotMatch(payload, /Two pairs/);
		assert.ok(/Question thinking images:.*Can I count in pairs/.test(payload));
	});
	assert.equal(pendingQuestionOf(record()), null);
	assert.deepEqual(record().map(m => m.role), ["user", "assistant", "toolResult", "assistant", "toolResult", "toolResult", "custom", "assistant"]);
	assert.equal(requests.length, 3);
	assert.equal((await send(second)).status, 400);
	await t.test("H30: Esc stays silent until the next user message, including across reopen", async () => {
		const { POST: dismiss } = await import("../../app/api/chats/[id]/dismiss/route.ts");
		await start({ type: "text", text: "One more quiz" });
		const pending = pendingQuestionOf(record())!;
		const skip = () => dismiss(new Request("http://localhost/dismiss", {
			method: "POST", body: JSON.stringify({ input: {
				type: "dismiss", toolCallId: pending.toolCallId, answer: { kind: "quiz", dismissed: true },
			} }),
		}), { params: Promise.resolve({ id: chat.id }) });
		assert.equal((await skip()).status, 200);
		assert.equal((await skip()).status, 400);
		assert.equal(pendingQuestionOf(record()), null);
		await release();
		release = await bindDshChat(classroom, chat.id, model);
		assert.equal(requests.length, 4);
		await start({ type: "text", text: "Change the topic" });
		assert.equal(requests.length, 5);
		assert.match(JSON.stringify(requests[4]!.messages), /dismissed.*Change the topic/);
		assert.equal(record().at(-2)?.content, "Change the topic");
	});
	await t.test("H51: a native reply is projected once and its in-flight plan stays with the parent", async () => {
		const { nativeTurnChanged, peerCheckpoint } = await import("../../src/server/dsh-chat.ts");
		const before = chatStore.getChat(chat.id)!;
		nativeTurnChanged(classroom, chat.id, true);
		chatStore.saveTree(chat.id, { nodes: [{ id: "pending", title: "Pending" }], edges: [], version: 1 });
		assert.deepEqual(peerCheckpoint(chat.id, "peer")?.tree, before.tree);
		const timestamp = Date.now();
		const image = {
			type: "image" as const, mimeType: "image/png",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
		};
		const result = {
			text: "", batch: { questions: [], companions: [] },
			nativeInputs: [{ id: "native", text: "New example", images: [image], timestamp, beforeStep: 0 }],
			steps: [{ tools: [], response: {
				...model, id: "reply", timestamp, parts: [{ type: "text" as const, text: "Here you go" }],
				usage: { inputTokens: 2, outputTokens: 3 },
			} }],
		};
		for (let i = 0; i < 2; i++) nativeTurnChanged(classroom, chat.id, false, result);
		assert.equal(peerCheckpoint(chat.id, "peer"), undefined);
		assert.deepEqual(record().slice(before.messages.length).map(m => m.id), ["native", "reply"]);
		const native = record().find(message => message.id === "native");
		assert.deepEqual(native?.content, [{ type: "text", text: "New example" }, image]);
		assert.equal(chatStore.getChat(chat.id)!.turns?.length, (before.turns?.length ?? 0) + 1);
	});
	await release();
});
