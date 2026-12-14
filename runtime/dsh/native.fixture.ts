import assert from "node:assert/strict";
import { brandString } from "@deepseek-ai/dsh-brand";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { SessionId } from "@deepseek-ai/dsh-session";
import { startHost } from "./host.ts";

import type { LessonResult } from "../../src/core/contracts/dsh-classroom.ts";

const projected = Promise.withResolvers<LessonResult>();
const skipped = Promise.withResolvers<LessonResult>();
const host = await startHost((_id, _busy, result) => {
	if (result?.nativeInputs?.some(m => m.text === "Skip this quiz")) skipped.resolve(result);
	if (result) projected.resolve(result);
});
try {
	const sessionId = brandString<SessionId>("native-interaction");
	const options = {
		sessionId, instructions: "Teach arithmetic.", model: { provider: "classroom", model: "tutor" },
		tools: [{
			name: "probe", description: "Ask a question",
			parameters: { type: "object", properties: { question: { type: "string" } } },
			async execute() { return { text: "Question posed", waitForAnswer: true }; },
		}],
	};
	const lesson = await host.openLesson(options);
	const agent = host.ctx.agents.get(sessionId)!;
	const native = (text: string) => createUserMessage({
		source: { kind: "user" as const, rpcId: text }, content: [{ type: "text", text }],
	});
	let inject = true;
	const stop = agent.ctx.on("agent/assistant-stream", ({ frame }) => {
		if (frame.type !== "start" || !inject) return;
		inject = false;
		agent.steer(native("Explain step two"));
		agent.followup(native("Queue a separate example"));
	});
	const text = await lesson.prompt({ text: "Original question", inputId: "classroom-input" });
	const original = lesson.result(text);
	assert.deepEqual(original.receipt, { inputId: "classroom-input" });
	assert.equal(original.steps.length, 2);
	assert.deepEqual(original.nativeInputs?.map(m => [m.beforeStep, m.text]), [[1, "Explain step two"]]);
	assert.equal(text, "Step one.Step two.");
	await agent.whenIdle();
	const queued = await projected.promise;
	assert.deepEqual(queued.nativeInputs?.map(m => [m.beforeStep, m.text]), [[0, "Queue a separate example"]]);
	assert.equal(queued.steps.length, 1);
	stop();
	await lesson.close();
	const restored = await host.openLesson(options, true);
	const recovered = restored.result("", true);
	assert.deepEqual(recovered.nativeInputs, queued.nativeInputs);
	assert.deepEqual(recovered.steps, queued.steps);
	assert.equal(await restored.prompt("Continue classroom"), "Continued.");
	await restored.prompt("Next quiz");
	const owner = restored.questions[0]?.owner.id;
	assert.ok(owner);
	const current = host.ctx.agents.get(sessionId)!;
	current.followup(native("Skip this quiz"));
	await current.whenIdle();
	await restored.close();
	const afterSkip = await host.openLesson(options, true);
	assert.deepEqual(afterSkip.questions, []);
	assert.equal((await skipped.promise).skippedOwnerId, owner);
	assert.equal(afterSkip.result("", true).skippedOwnerId, owner);
	assert.equal(await afterSkip.prompt("Resume after skip"), "Resumed.");
} finally {
	await host.close();
}
