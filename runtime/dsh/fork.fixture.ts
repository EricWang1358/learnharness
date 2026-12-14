import assert from "node:assert/strict";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { brandString } from "@deepseek-ai/dsh-brand";
import type { SessionId } from "@deepseek-ai/dsh-session";
import { startHost } from "./host.ts";

const activity: boolean[] = [];
const settled = Promise.withResolvers<void>();
const host = await startHost((_id, busy) => {
	activity.push(busy);
	if (!busy) settled.resolve();
});
const options = { instructions: "Shared teaching instructions", model: { provider: "classroom", model: "tutor" } };
const source = { ...options, sessionId: "parent-course" };
const branch = { ...options, sessionId: "child-course" };
try {
	const parent = await host.openLesson(source);
	const first = parent.prompt("shared question");
	const empty = await host.openLesson({ ...options, sessionId: "first-fork" }, { forkFrom: source.sessionId });
	assert.equal(await first, "shared answer");
	assert.equal(await empty.prompt("empty fork question"), "empty fork answer");
	await empty.close();
	const pending = parent.prompt("unfinished question");
	const child = await host.openLesson(branch, { forkFrom: source.sessionId });
	assert.equal(await child.prompt("branch question"), "branch answer");
	await child.close();
	parent.cancel();
	await assert.rejects(pending, /aborted|cancel/i);
	await parent.close();
	const restored = await host.openLesson(branch, true);
	assert.equal(await restored.prompt("restored branch"), "restored answer");
	assert.deepEqual(activity, []);
	const agent = host.ctx.agents.get(brandString<SessionId>(branch.sessionId))!;
	agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "native pending" }] }));
	assert.deepEqual(activity, [true]);
	const peer = await host.openLesson({ ...options, sessionId: "native-fork" }, { forkFrom: branch.sessionId });
	assert.equal(await peer.prompt("classroom peer"), "peer answer");
	agent.cancel({ kind: "user" });
	await Promise.all([agent.whenIdle(), settled.promise]);
	assert.deepEqual(activity, [true, false]);
} finally {
	await host.close();
}
