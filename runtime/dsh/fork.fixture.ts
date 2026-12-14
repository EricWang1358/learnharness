import assert from "node:assert/strict";
import { startHost } from "./host.ts";

const host = await startHost();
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
} finally {
	await host.close();
}
