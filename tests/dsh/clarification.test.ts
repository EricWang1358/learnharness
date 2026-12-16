import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { tutorFixture } from "./upstream.ts";
import { startClassroom } from "../../src/server/dsh-classroom.ts";

test("a native DSH question is answered in its lesson exactly once", { timeout: 45000 }, async t => {
	const questions = [{ id: "goal", header: "Goal", question: "What do you want to understand?",
		options: ["A specific topic", "Something difficult", "Help me pick"].map(label => ({ label, description: label })) }];
	const { home, env, requests } = await tutorFixture(t, n => n === 1 || n === 3
		? { name: "ask_user_question", input: { questions } } : "Ready.");
	const classroom = startClassroom({ cwd: home, entry: resolve("runtime/dsh/worker.ts"), node: process.execPath,
		env: { ...env, LH_DSH_DESKTOP_PROVIDERS: "1" } });
	const sessionId = "clarify";
	async function current() {
		for (let i = 0; i < 150; i++) {
			const card = classroom.clarification(sessionId);
			if (card) return card;
			await wait(50);
		}
		throw new Error("No question for the classroom");
	}
	try {
		await classroom.open({ sessionId, tools: [], instructions: "Test", model: { provider: "classroom", model: "tutor" } });
		const turn = classroom.prompt(sessionId, "hi");
		const card = await current();
		assert.equal(card.questions[0]!.question, questions[0]!.question);
		assert.equal(classroom.clarification("other"), null);
		const answers = [{ id: "goal", selected: ["Help me pick"] }];
		assert.equal(classroom.reply("other", card.requestId, answers), false);
		assert.equal(classroom.reply(sessionId, card.requestId, [{ id: "goal", selected: ["wrong"] }]), false);
		assert.equal(classroom.reply(sessionId, card.requestId, answers), true);
		assert.equal(classroom.reply(sessionId, card.requestId, answers), false);
		assert.equal((await turn).text, "Ready.");
		assert.equal(requests.length, 2);
		assert.ok(JSON.stringify(requests[1]!.messages).includes("Help me pick"));
		const cancelled = classroom.prompt(sessionId, "again").catch(() => undefined);
		const second = await current();
		await classroom.cancel(sessionId);
		await cancelled;
		assert.equal(classroom.reply(sessionId, second.requestId, answers), false);
		assert.equal(classroom.clarification(sessionId), null);
	} finally { await classroom.close(); }
});
