import assert from "node:assert/strict";
import { mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { activeProblemOccurrenceOf } from "../../src/core/native-messages.ts";
import { desktopFixture } from "./desktop-fixture.ts";
import { tutorFixture } from "./upstream.ts";

// Exercise the real desktop host and DSH worker with a local streaming provider.
// The update helper must see work even if the lesson is in another window.
test("Windows restart waits for grading and assistants and fences new work after consent",
	{ timeout: 120000 }, async t => {
	const grading = Promise.withResolvers<void>();
	const assistant = Promise.withResolvers<void>();
	const finishGrading = Promise.withResolvers<void>();
	const finishTask = Promise.withResolvers<void>();
	async function* pause(start: () => void, resume: Promise<void>) {
		yield { content: "处理中" };
		start();
		await resume;
		yield { content: "已完成" };
	}
	let turns = 0;
	const fixture = await tutorFixture(t, n => {
		const request = fixture.requests[n - 1]!;
		if (request.model === "assistant") return { stream: pause(assistant.resolve, finishTask.promise) };
		if (++turns === 1) return { name: "problem", input: {
			mode: "recall", statement: "求 2 + 3 的值。", modelSolution: "5", target: [],
		} };
		return { stream: pause(grading.resolve, finishGrading.promise) };
	});
	t.after(() => { finishGrading.resolve(); finishTask.resolve(); });
	const { api, send, workspacePath, select, workspace } = await desktopFixture(t, fixture);
	const reserve = async () => {
		const result = await send(workspacePath, { action: "reserve-restart" }, "POST", true);
		assert.equal(result.status, 200);
		return (await result.json()).idle;
	};
	assert.equal((await send(workspacePath, { action: "reserve-restart" })).status, 403);
	const dir = resolve(fixture.home, "课堂");
	await mkdir(dir);
	await select(await realpath(dir));
	const provider = "restart-test";
	const { revision } = await (await api("/api/dsh-providers")).json();
	await api("/api/dsh-providers", { action: "add", provider, name: "课堂", api: "openai-completions",
		models: ["teacher", "assistant"], baseURL: fixture.endpoint, key: "local-fixture", revision });
	await api("/api/settings/models", { strong: { model: { provider, id: "teacher" } } }, "PUT");
	await workspace({ action: "flavor", role: "work", model: { provider, model: "assistant" }, mode: "smart" });
	const { id } = await (await api("/api/chats", { title: "加法", kind: "practice",
		workspace: { permission: "workspace-write" } })).json();
	const start = async (input: object) => (await api("/api/chat", { chatId: id, input })).body?.cancel();
	const end = async () => {
		const wire = await (await api("/api/chats/" + id + "/stream")).text();
		assert.ok(!wire.includes('"type":"error"'), wire.slice(-500));
		assert.match(wire, /\[DONE\]/);
	};
	await start({ type: "next" });
	await end();
	const record = await (await api("/api/chats/" + id)).json();
	const occurrence = activeProblemOccurrenceOf(record.messages);
	assert.ok(occurrence);
	const answer = { type: "thinking", occurrence, problemCallId: occurrence.toolCallId, text: "5" };
	await start(answer);
	await grading.promise;
	try { assert.equal(await reserve(), false, "grading is in progress"); }
	finally { finishGrading.resolve(); }
	await end();

	const task = { action: "delegate", course: id, kind: "work", request: "整理一张加法表", fromConversation: true };
	await workspace(task);
	await assistant.promise;
	try { assert.equal(await reserve(), false, "assistant is in progress"); }
	finally { finishTask.resolve(); }
	for (let i = 0; i < 100 && (await workspace()).tasks[0]?.status !== "completed"; i++) await wait(100);
	assert.equal((await workspace()).tasks[0]?.status, "completed");
	assert.equal(await reserve(), true);
	assert.equal(await reserve(), false, "a second updater cannot claim the same restart");
	assert.equal((await send(workspacePath, task)).status, 409);
	const rejected = await send("/api/chat", { chatId: id, input: answer });
	assert.equal(rejected.status, 409, (await rejected.text()).slice(0, 200));
});
