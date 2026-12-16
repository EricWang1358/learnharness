import assert from "node:assert/strict";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { probeQuizTool } from "../../src/agent/tools.ts";
import { withArgumentHeal } from "../../src/agent/tools/heal.ts";
import { startClassroom } from "../../src/server/dsh-classroom.ts";
import { tutorFixture } from "./upstream.ts";
import type { DshWorkspaceEvent } from "../../src/core/contracts/dsh-classroom.ts";

test("a native child receives only its own task, cannot escalate or interrupt a suspended assessment", { timeout: 65_000 }, async t => {
	let runtime: ReturnType<typeof startClassroom> | undefined;
	const events: DshWorkspaceEvent[] = [];
	const child = "Report progress privately.";
	const release = Promise.withResolvers<void>();
	const delivered = Promise.withResolvers<void>();
	t.after(() => release.resolve());
	const { home, env, requests } = await tutorFixture(t, attempt => {
		if (attempt === 1) return "Separate course.";
		if (attempt === 2) return [{ question: "Unanswered parent question?", explanation: "One pair.",
			options: [{ value: "one", label: "One" }, { value: "two", label: "Two" }], correctAnswer: "one" }];
		if (attempt === 3) return { name: "subagent", input: { name: "reader", prompt: child, description: "Test delegation scope" } };
		const current = requests.at(-1)!;
		const subagent = current.messages.some(m => (m as { role: string }).role === "user" && JSON.stringify(m).includes(child));
		if (!subagent) return "Parent continues.";
		if (!current.messages.some(m => (m as { role: string }).role === "tool")) {
			return { name: "write", input: { file_path: "child-test.txt", content: "no",
				sandbox_permissions: "workspace-write", justification: "Save file." } };
		}
		async function* output() {
			await release.promise;
			yield { content: "Child done." };
			delivered.resolve();
		}
		return { stream: output() };
	}, () => { release.resolve(); return runtime?.close(); });
	await mkdir(resolve(home, "class"));
	const cwd = await realpath(resolve(home, "class"));
	const start = () => runtime = startClassroom({ node: process.execPath, entry: resolve("runtime/dsh/worker.ts"),
		cwd: home, env: { ...env, LH_DSH_DESKTOP_PROVIDERS: "1" }, onWorkspaceEvent: e => events.push(e) });
	const open = (sessionId: string, mode: "learn" | "create", resume = false) => runtime!.open({
		sessionId, workspace: { mode, permission: "read-only", cwd }, tools: [withArgumentHeal(probeQuizTool)],
		instructions: "Act as a parent teacher.", model: { provider: "classroom", model: "tutor" },
	}, resume);
	let classroom = start();
	await open("other", "learn");
	await classroom.prompt("other", "Other course input.");
	await open("parent", "create");
	const question = await classroom.prompt("parent", "Parent course input.");
	const suspendedOwnerId = question.batch.questions[0]!.owner.id;
	const result = await classroom.interlude("parent", { text: "Delegate.", inputId: "task", suspendedOwnerId });
	assert.equal(result.text, "Parent continues.");
	release.resolve();
	await delivered.promise;
	await wait(500);
	assert.equal(requests.length, 6, "the child report must not trigger a new model call");
	const lastChild = requests.slice(3).find(r => r.messages.some(m => JSON.stringify(m).includes(child)) &&
		r.messages.some(m => JSON.stringify(m).includes("denied")))!;
	assert.ok(lastChild);
	assert.doesNotMatch(JSON.stringify(lastChild.messages), /Other course input|Parent course input|Unanswered parent question/i);
	assert.ok(!lastChild.tools.some(t => t.function.name === "probe"));
	assert.ok(!events.some(e => e.type === "approval"));
	await assert.rejects(readFile(resolve(cwd, "child-test.txt")), { code: "ENOENT" });
	await classroom.close();
	classroom = start();
	const restored = await open("parent", "create", true);
	assert.deepEqual(restored.batch, question.batch);
	assert.deepEqual(restored.receipt, { inputId: "task" });
	assert.deepEqual(restored.steps, result.steps);
	await classroom.interlude("parent", { text: "Read the report.", inputId: "report", suspendedOwnerId });
	assert.match(JSON.stringify(requests.at(-1)?.messages), /Child done/);
});
