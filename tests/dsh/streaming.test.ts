import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { StreamUpdate } from "../../src/core/contracts/dsh-classroom.ts";
import { startClassroom } from "../../src/server/dsh-classroom.ts";
import { tutorFixture } from "./upstream.ts";

test("live classroom exposes provider reasoning before any prose, then settles once", { timeout: 45000 }, async t => {
	const resume = Promise.withResolvers<void>();
	async function* fragments() {
		yield { reasoning_content: "示例一" };
		await resume.promise;
		yield { reasoning_content: "示例二" };
		yield { content: "结果" };
	}
	const { home, env, requests } = await tutorFixture(t, () => ({ stream: fragments() }));
	const classroom = startClassroom({ cwd: home, entry: resolve("runtime/dsh/worker.ts"), node: process.execPath,
		env: { ...env, LH_DSH_DESKTOP_PROVIDERS: "1" } });
	const sessionId = "live-reasoning";
	const events: StreamUpdate[] = [];
	try {
		await classroom.open({ sessionId, tools: [], instructions: "Test", model: { provider: "classroom", model: "tutor" } });
		const turn = classroom.prompt(sessionId, "hi", event => events.push(event));
		void turn.catch(() => undefined);
		for (let i = 0; i < 100 && !events.some(e => e.type === "reasoning"); i++) await wait(50);
		assert.ok(events.some(e => e.type === "reasoning" && e.text === "示例一"), "first delta before prose");
		assert.equal(events.some(e => e.type === "text"), false);
		resume.resolve();
		const result = await turn;
		assert.equal(requests.length, 1);
		assert.equal(result.text, "结果");
		assert.deepEqual(result.steps.at(-1)?.response.parts, [{type: "reasoning", text: "示例一示例二"}, {type: "text", text: "结果"}]);
		assert.ok(events.some(e => e.type === "end" && e.committed));
	} finally { resume.resolve(); await classroom.close(); }
});
