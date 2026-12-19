import assert from "node:assert/strict";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { DshWorkspace } from "../../src/core/contracts/dsh-classroom.ts";
import { tutorFixture } from "./upstream.ts";

test("desktop Creator keeps ordinary work and the current classroom tools available in one course", { timeout: 90_000 }, async t => {
	let close: (() => Promise<void>) | undefined;
	const html = '<style>output{color:blue}</style><input type="range" value="2"><output>4</output><script>document.querySelector("input").oninput=e=>document.querySelector("output").value=e.target.value*2</script>';
	const { home, env, requests } = await tutorFixture(t, n => {
		switch (n) {
			case 1: return "Four.";
			case 2: return { name: "write", input: { file_path: "double.html", content: html } };
			case 3: return "Open double.html.";
			case 4: return { name: "probe", input: {
				question: "Double 2?", explanation: "Two pairs.", correctAnswer: "four",
				options: [{ value: "four", label: "4" }, { value: "five", label: "5" }],
			} };
			case 5: return "I'll keep your question open.";
			case 6: return { name: "problem", input: { mode: "recall", statement: "Double 3.", modelSolution: "Six." } };
			case 9: return { name: "probe_done", input: {
				assessment: { strands: [{ strand: "Doubling", assessment: "Can add equal pairs." }] },
			} };
			default: return "Ready.";
		}
	}, () => close?.());
	Object.assign(process.env, env, { LH_DATA_DIR: resolve(home, "data"), LH_AUTH_FILE: resolve(home, "auth.json"),
		LH_DSH_DESKTOP_PROVIDERS: "1", LH_DESKTOP_SERVER: "1" });
	delete process.env.LH_DSH_RUNTIME_DIR; // This test owns the worker and binding.
	await mkdir(resolve(home, "study"));
	const cwd = await realpath(resolve(home, "study"));
	const { startClassroom } = await import("../../src/server/dsh-classroom.ts");
	const { assistantQueue } = await import("../../src/server/dsh-runtime.ts");
	const { bindDshChat, handleDshChat } = await import("../../src/server/dsh-chat.ts");
	const { runningTurn, turnFailure } = await import("../../src/server/turn-runs.ts");
	const { stores: { chatStore, settingsStore } } = await import("../../src/server/stores.ts");
	const { pendingQuestionOf, activeProblemOf } = await import("../../src/core/native-messages.ts");
	const classroom = startClassroom({ node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"),
		cwd: home, env: { ...env, LH_DSH_DESKTOP_PROVIDERS: "1" } });
	close = () => classroom.close();
	const writable: DshWorkspace = { mode: "create", cwd, permission: "workspace-write" };
	async function open(workspace: DshWorkspace, practice = false) {
		const { id } = chatStore.createChat("Doubling", practice ? "practice" : undefined);
		const release = await bindDshChat(classroom, id, { provider: "classroom", model: "tutor" }, undefined, undefined, practice,
			{ workspace, tasks: assistantQueue() });
		const record = () => chatStore.getChat(id)!;
		async function send(text: string) {
			const result = handleDshChat(record(), { type: "text", text }, { snapshot: () => [] });
			assert.equal(result?.status, 200);
			await new Response(runningTurn(id)?.subscribe()).text();
			assert.equal(turnFailure(id), undefined);
			return requests.at(-1)!;
		}
		return { id, release, record, send };
	}
	type Request = typeof requests[number];
	const system = (request: Request) => JSON.stringify(request.messages.find(m => (m as { role: string }).role === "system"));
	const names = (request: Request) => request.tools.map(t => t.function.name);

	const course = await open(writable);
	const first = await course.send("只告诉我 2 的两倍是多少，不要写文件。");
	assert.equal(requests.length, 1, "a direct answer needs no classifier or mandatory assessment");
	assert.match(system(first), /DSH Learn's Creator mode.*without requiring a lesson/);
	assert.match(system(first), /use probe or recall for an interactive question.*probe_done/);
	assert.match(system(first), /self-contained offline HTML.*text-only.*answer-only.*no-file.*suspended questions/);
	assert.doesNotMatch(system(first), /Do not generate files without the learner's request/);
	for (const name of ["write", "probe", "recall", "probe_done", "delegate_to_assistant"]) assert.ok(names(first).includes(name), name);
	assert.equal(pendingQuestionOf(course.record().messages), null);
	await course.send("用滑块让我看看一个数和它的两倍怎么一起变化。");
	assert.equal(await readFile(resolve(cwd, "double.html"), "utf8"), html);
	assert.equal(requests.length, 3, "one write and its receipt");
	const quiz = await course.send("再出一道选择题考考我。");
	assert.equal(requests.length, 4);
	assert.ok(JSON.stringify(first.messages) === JSON.stringify(quiz.messages.slice(0, first.messages.length)));
	assert.ok(JSON.stringify(first.tools) === JSON.stringify(quiz.tools));
	const pending = pendingQuestionOf(course.record().messages);
	assert.ok(pending?.tool === "probe");
	const side = await classroom.interlude(course.id, { suspendedOwnerId: pending.messageId, inputId: "side", text: "先保留这题。" });
	assert.equal(side.suspendedOwnerId, pending.messageId);
	assert.ok(!names(requests.at(-1)!).some(name => ["probe", "recall", "probe_done"].includes(name)));
	assert.deepEqual(pendingQuestionOf(course.record().messages), pending);
	await course.release();

	const practice = await open(writable, true);
	const exercise = await practice.send("用原题练习。");
	assert.match(system(exercise), /use problem.*Call conclude.*Never conclude during a separate task/);
	assert.ok(names(exercise).includes("problem") && names(exercise).includes("conclude") && !names(exercise).includes("probe"));
	assert.ok(activeProblemOf(practice.record().messages));
	await practice.release();

	settingsStore.writeSettings({ version: 1, agent: { tools: { explain: true } } });
	for (const workspace of [{ ...writable, permission: "read-only" }, { ...writable, cwd: undefined }]) {
		const restricted = await open(workspace);
		const request = await restricted.send("解释一下。");
		assert.match(system(request), /use recall for an interactive question/);
		assert.match(system(request), /Do not generate files without the learner's request/);
		assert.doesNotMatch(system(request), /proactively create|use probe for an interactive question/);
		assert.ok(names(request).includes("recall") && !names(request).includes("probe"));
		await restricted.release();
	}

	// Register the normal wake handler. DSH appends phase changes as context
	// updates so the initial system message can stay in the cache.
	await import("../../src/server/chat-handler.ts");
	const guided = await open(writable);
	const start = requests.length;
	await guided.send("我会算 3+3=6，想系统学习怎么用乘法表示。");
	for (let i = 0; i < 200 && (requests.length < 10 || runningTurn(guided.id)) && !turnFailure(guided.id); i++) await wait(50);
	assert.equal(turnFailure(guided.id), undefined);
	assert.equal(requests.length, 10);
	const before = requests[start]!, after = requests.at(-1)!;
	assert.ok(names(after).includes("plan_init") && names(after).includes("explain") && !names(after).includes("probe_done"));
	assert.ok(JSON.stringify(before.messages) === JSON.stringify(after.messages.slice(0, before.messages.length)));
	assert.match(JSON.stringify(after.messages.slice(before.messages.length)), /plan_init.*explain for interactive checks/);
	await guided.release();

	const learn = await open({ ...writable, mode: "learn" });
	const lesson = await learn.send("带我学倍数。");
	assert.match(system(lesson), /Do not generate files without the learner's request/);
	assert.doesNotMatch(system(lesson), /DSH Learn's Creator mode|self-contained offline HTML demo/);
	assert.ok(names(lesson).includes("mark_lesson_complete") && !names(lesson).includes("write"));
	await learn.release();
});
