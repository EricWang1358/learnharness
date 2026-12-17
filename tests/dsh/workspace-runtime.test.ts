import assert from "node:assert/strict";
import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { DshWorkspace, DshWorkspaceEvent } from "../../src/core/contracts/dsh-classroom.ts";
import { startClassroom } from "../../src/server/dsh-classroom.ts";
import { tutorFixture } from "./upstream.ts";

const write = (name: string, ask = false) => ({ name: "write", input: {
	file_path: name, content: "classroom example", ...(ask && { sandbox_permissions: "workspace-write", justification: "Save this example." }),
} });

async function fixture(t: TestContext) {
	let classroom: ReturnType<typeof startClassroom> | undefined;
	const replies: { name: string; input: object }[] = [];
	const { home, env, requests } = await tutorFixture(t, () => replies.shift() ?? "Complete.", () => classroom?.close());
	await mkdir(resolve(home, "study"));
	const cwd = await realpath(resolve(home, "study"));
	const events: DshWorkspaceEvent[] = [];
	const runtime = classroom = startClassroom({ cwd: home, entry: resolve("runtime/dsh/worker.ts"), node: process.execPath,
		env: { ...env, LH_DSH_DESKTOP_PROVIDERS: "1" }, onWorkspaceEvent: event => events.push(event) });
	const open = (sessionId: string, workspace: DshWorkspace, resume = false) => runtime.open({
		sessionId, workspace, tools: [], instructions: "Test.", model: { provider: "classroom", model: "tutor" },
	}, resume);
	const tools = () => new Set(requests.at(-1)?.tools?.map(t => t.function.name));
	const nextApproval = async (sessionId: string) => {
		const start = events.length;
		for (let i = 0; i < 140; i++) {
			const approval = events.slice(start).find(e => e.type === "approval" && e.sessionId === sessionId);
			if (approval?.type === "approval") return approval;
			await wait(50);
		}
		throw new Error("Expected a DSH approval");
	};
	return { home, runtime, open, cwd, tools, events, requests, nextApproval, replies };
}

test("workspace modes preserve a DSH course and restrict real tool dispatch, not only the prompt", { timeout: 75000 }, async t => {
	const { home, runtime, open, cwd, tools, events, requests, replies } = await fixture(t);
	const permission = "workspace-write";
	const catalog = await runtime.permissions();
	assert.equal(catalog.defaultPreset, permission);
	assert.ok(catalog.options.some(p => p.value === "read-only" && p.sandbox === "read-only" && p.approval === "ask"));
	assert.equal(await runtime.updateDefaultPermission("unknown"), false);
	await open("course", { cwd, permission, mode: "learn" });
	await writeFile(resolve(cwd, "example.txt"), "Unique classroom sentence");
	replies.push({ name: "read", input: { file_path: "example.txt" } });
	await runtime.prompt("course", "Read the example.");
	const shell = process.platform === "win32" ? "pwsh" : "bash";
	for (const name of ["read", "skill", "grep", "ask_user_question", shell]) assert.ok(tools().has(name), name);
	for (const name of ["write", "edit", "apply_patch", "subagent", "workflow", "plugin_manager"]) assert.ok(!tools().has(name), name);
	assert.match(JSON.stringify(requests.at(-1)?.messages), /Unique classroom sentence/);
	assert.ok(events.some(e => e.type === "tool" && e.tool === "read" && e.phase === "start"));
	assert.ok(events.some(e => e.type === "tool" && e.tool === "read" && e.phase === "end" && !e.isError));
	replies.push({ name: shell, input: { description: "Print a classroom research marker", command: process.platform === "win32" ? "Write-Output 'research-through-shell'" : "printf 'research-through-shell'" } });
	await runtime.prompt("course", "Research with a read-only command.");
	assert.match(JSON.stringify(requests.at(-1)?.messages), /research-through-shell/);
	assert.ok(events.some(e => e.type === "tool" && e.tool === shell && e.phase === "end" && !e.isError));
	for (const escalate of [false, true]) {
		replies.push({ name: shell, input: { description: "Attempt a classroom write",
			command: process.platform === "win32" ? "Set-Content blocked-shell.txt test" : "printf test > blocked-shell.txt",
			...(escalate && { sandbox_permissions: "workspace-write", justification: "Try writing." }) } });
		await runtime.prompt("course", "Try a shell write.");
		await assert.rejects(readFile(resolve(cwd, "blocked-shell.txt")), { code: "ENOENT" });
		assert.ok(!events.some(e => e.type === "approval"));
	}
	replies.push(write("not-allowed.txt"));
	await runtime.prompt("course", "Try a write.");
	await assert.rejects(readFile(resolve(cwd, "not-allowed.txt")), { code: "ENOENT" });
	await runtime.release("course");
	await open("course", { cwd, permission, mode: "create" }, true);
	assert.equal(await runtime.updateDefaultPermission("read-only"), true);
	assert.equal((await runtime.permissions()).defaultPreset, "read-only");
	replies.push(write("ok.txt"));
	await runtime.prompt("course", "Build.");
	for (const name of ["write", "edit", "skill", "plugin_manager", "cordis_inspect", "subagent"]) assert.ok(tools().has(name), name);
	assert.match(JSON.stringify(requests.at(-1)?.messages), /Unique classroom sentence/);
	assert.equal(await readFile(resolve(cwd, "ok.txt"), "utf8"), "classroom example");
	await assert.rejects(readFile(resolve(home, "ok.txt")), { code: "ENOENT" });
	// On Unix /tmp itself is an additional native DSH writable root.
	if (process.platform === "win32") {
		replies.push(write("../outside.txt"));
		await runtime.prompt("course", "Save outside the workspace.");
		await assert.rejects(readFile(resolve(home, "outside.txt")), { code: "ENOENT" });
	}
	await runtime.release("course");
	await open("course", { cwd, permission: "read-only", mode: "create" }, true);
	replies.push(write("blocked.txt"));
	await runtime.prompt("course", "Save an example after reopening read-only.");
	assert.ok(tools().has("write"));
	await assert.rejects(readFile(resolve(cwd, "blocked.txt")), { code: "ENOENT" });
	await runtime.release("course");
	await open("course", { cwd, permission, mode: "learn" }, true);
	await runtime.prompt("course", "Back to class.");
	assert.ok(!tools().has("write"));
	await open("draft", { cwd, permission, role: "assistant", mode: "learn" });
	await runtime.prompt("draft", "Summarize.");
	assert.equal(tools().size, 0);
	await open("unbound", { permission: "danger-full-access", mode: "create" });
	replies.push(write("unbound.txt"));
	await runtime.prompt("unbound", "Create something.");
	assert.ok(!tools().has("write") && !tools().has("read") && !tools().has(shell));
	await assert.rejects(readFile(resolve(home, "unbound.txt")), { code: "ENOENT" });
	await runtime.release("unbound");
	await open("unbound", { cwd, permission, mode: "create" }, true);
	replies.push(write("bound.txt"));
	await runtime.prompt("unbound", "Write now.");
	assert.equal(await readFile(resolve(cwd, "bound.txt"), "utf8"), "classroom example");
	await assert.rejects(open("missing", { cwd: resolve(home, "missing"), permission, mode: "create" }));
	await assert.rejects(open("policy", { cwd, permission: "missing", mode: "create" }));
});

test("a study session loads its saved DSH skill and reads a workspace source without changing the file", { timeout:75000 }, async t => {
	const { runtime, open, cwd, tools, events, requests, replies } = await fixture(t);
	const name = "slope-guide";
	const source = resolve(cwd,"斜率.md");
	const text = "课堂数据：两点的纵坐标相差 6。";
	await writeFile(source,text);
	await runtime.providers({ action:"skill-save", name, description:"帮助学习曲线的斜率", content:"先确认两点间横坐标的差值。" });
	for (let i = 0; i < 42; i++) {
		if ((await runtime.providers({ action:"list" })).skills.some(skill => skill.name === name)) break;
		await wait(150);
	}
	await open("class-with-skill",{ cwd, permission:"workspace-write", mode:"learn" });
	const shell = process.platform === "win32" ? "pwsh" : "bash";
	replies.push(
		{ name:"skill", input:{ name } },
		{ name:"read", input:{ file_path:"斜率.md" } },
		{ name:shell, input:{ description:"Run a read-only research CLI", command:process.platform === "win32" ? "Write-Output 'skill-cli-result'" : "printf 'skill-cli-result'" } },
	);
	await runtime.prompt("class-with-skill","请用 slope-guide 带我读这份讲义。");
	assert.ok(tools().has("skill") && tools().has(shell) && !tools().has("write"));
	assert.ok(events.some(e => e.type === "tool" && e.tool === "skill" && e.phase === "end" && !e.isError));
	assert.ok(events.some(e => e.type === "tool" && e.tool === shell && e.phase === "end" && !e.isError));
	const prompt = JSON.stringify(requests.at(-1)!.messages);
	assert.match(prompt,/先确认两点间横坐标的差值/);
	assert.ok(prompt.includes(text));
	assert.match(prompt,/skill-cli-result/);
	assert.equal(await readFile(source,"utf8"),text);
	await runtime.release("class-with-skill");
});

test("only one approved DSH action can write, while the teacher continues independently", { timeout: 75000 }, async t => {
	const { runtime, open, cwd, tools, events, nextApproval, replies } = await fixture(t);
	const permission = "read-only";
	await open("teacher", { cwd, permission, mode: "learn" });
	await open("assistant", { cwd, permission, role: "assistant", mode: "create" });
	for (const choice of ["denied", "allowed", "cancelled"]) {
		const path = choice + ".md";
		replies.push(write(path, true));
		const pending = nextApproval("assistant");
		const work = runtime.prompt("assistant", "Save " + choice);
		void work.catch(() => undefined);
		const approval = await pending;
		assert.equal(approval.tool, "write");
		assert.ok(!tools().has("ask_user_question"));
		assert.ok(approval.reason.includes(path));
		await assert.rejects(readFile(resolve(cwd, path)), { code: "ENOENT" });
		assert.equal((await runtime.prompt("teacher", "Keep teaching.")).text, "Complete.");
		assert.equal(await runtime.answerApproval("teacher", approval.requestId, true), false);
		if (choice === "cancelled") {
			await runtime.cancel("assistant");
			await work.catch(() => undefined);
		} else {
			assert.equal(await runtime.answerApproval("assistant", approval.requestId, choice === "allowed"), true);
			await work;
		}
		assert.equal(await runtime.answerApproval("assistant", approval.requestId, true), false);
		if (choice === "allowed") assert.equal(await readFile(resolve(cwd, path), "utf8"), "classroom example");
		else await assert.rejects(readFile(resolve(cwd, path)), { code: "ENOENT" });
		assert.ok(events.some(e => e.type === "approval-closed" && e.requestId === approval.requestId &&
			e.outcome === (choice === "allowed" ? "allowed-once" : choice === "cancelled" ? "cancelled" : "rejected")));
	}
});

test("advanced DSH window gets a separate session store and exits with the classroom", { timeout: 75000 }, async t => {
	const { home, runtime, cwd, open } = await fixture(t);
	await open("lesson", { cwd, permission: "read-only", mode: "learn" });
	await runtime.prompt("lesson", "Teach");
	const origin = new URL(await runtime.desktopEntry()).origin;
	assert.equal(new URL(await runtime.desktopEntry()).origin, origin);
	assert.match(origin, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
	assert.ok((await readdir(resolve(home, "sessions"))).length > 0);
	const separate = await readdir(resolve(home, "native"));
	assert.ok((await readdir(home)).includes("worker-temp"));
	assert.ok((await readdir(home)).includes("native-worker-temp"));
	assert.ok(separate.includes("storages") || separate.includes("sessions"));
	await runtime.close();
	await assert.rejects(fetch(origin, { signal: AbortSignal.timeout(3000) }));
});
