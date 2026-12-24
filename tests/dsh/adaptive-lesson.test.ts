import assert from "node:assert/strict";
import { mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { buildAnswer, questionDisplayOptions, resolveCorrect } from "../../src/core/question-core.ts";
import type { TurnInput } from "../../src/core/input-events.ts";
import { tutorFixture } from "./upstream.ts";

test("desktop lessons can change format, keep probing and hand off a focused repair", { timeout: 90_000 }, async t => {
	let close: (() => Promise<void>) | undefined;
	const choices = {
		question: "Can the worker safely retry after a timeout?", explanation: "The operation can already have succeeded.",
		options: [{ value: "no", label: "Only if retries are safe" }, { value: "yes", label: "Whenever a timeout occurs" }],
		correctAnswer: "no",
	};
	const retry = { question: "What would identify a retry?", correctAnswer: "A stable id per logical operation." };
	const fixture = await tutorFixture(t, n => {
		switch (n) {
			case 1: return { name: "probe", input: choices, id: "first" };
			case 2: return { name: "recall", input: retry, id: "second" };
			case 3: return { name: "recall", id: "third", input: {
				question: "Two tenants submit the same local id. What belongs in the key?", correctAnswer: "Tenant plus local id.",
			} };
			case 4: return { name: "probe", id: "parallel", input: {
				...choices, question: "Can separate accounts safely deduplicate using local ids alone?",
				explanation: "Account-local ids can collide.",
				options: [{ value: "no", label: "Use a key per account" }, { value: "yes", label: "Use the local id alone" }],
			} };
			case 5: return { name: "probe_done", input: { assessment: {
				strands: [{ strand: "Key scope", assessment: "Understands retries. Verify cross-tenant keys." }],
			} } };
			case 6: return { name: "plan_init", input: { mermaid: "graph TD\nscope[Scope of a key]" } };
			case 7: return "Shall we focus on the boundary between tenants?";
			case 8: return { name: "explain", text: "Each tenant has an independent namespace.", input: {
				type: "check", nodeId: "scope", question: "Design the key for two independent shops.", correctAnswer: "Shop and order.",
			} };
			case 9: return { name: "quiz", text: "An account can hold several shops.", input: {
				...choices, type: "check", nodeId: "scope", question: "Is the account alone sufficient for shop-local ids?",
				options: [{ value: "yes", label: "Keep the account" }, { value: "no", label: "Include the shop" }],
				explanation: "Orders are unique within a shop.",
			} };
			case 10: return "Would you like to integrate these ideas in a single case?";
			case 11: return { name: "mark_lesson_complete", input: {} };
			default: return "Done.";
		}
	}, () => close?.());
	const { home, env, requests } = fixture;
	Object.assign(process.env, env, { LH_DATA_DIR: resolve(home, "data"), LH_AUTH_FILE: resolve(home, "auth.json"),
		LH_DSH_DESKTOP_PROVIDERS: "1", LH_DESKTOP_SERVER: "1" });
	delete process.env.LH_DSH_RUNTIME_DIR;
	await mkdir(resolve(home, "study"));
	const cwd = await realpath(resolve(home, "study"));
	const { startClassroom } = await import("../../src/server/dsh-classroom.ts");
	const { assistantQueue } = await import("../../src/server/dsh-runtime.ts");
	const { bindDshChat, handleDshChat } = await import("../../src/server/dsh-chat.ts");
	const { runningTurn, turnFailure } = await import("../../src/server/turn-runs.ts");
	const { stores: { chatStore, settingsStore } } = await import("../../src/server/stores.ts");
	const { pendingQuestionOf } = await import("../../src/core/native-messages.ts");
	const { checkFollowup, probeFollowup } = await import("../../src/server/dsh-evidence.ts");
	await import("../../src/server/chat-handler.ts");
	const classroom = startClassroom({ node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"),
		cwd: home, env: { ...env, LH_DSH_DESKTOP_PROVIDERS: "1" } });
	close = () => classroom.close();
	async function open(id = chatStore.createChat("Retry safety").id) {
		const release = await bindDshChat(classroom, id, { provider: "classroom", model: "tutor" }, undefined, undefined, false,
			{ workspace: { mode: "learn", cwd, permission: "read-only" }, tasks: assistantQueue() });
		const record = () => chatStore.getChat(id)!;
		async function send(input: TurnInput) {
			const response = handleDshChat(record(), input, { snapshot: () => [] });
			assert.equal(response?.status, 200);
			await new Response(runningTurn(id)?.subscribe()).text();
			assert.equal(turnFailure(id), undefined);
		}
		async function answer(expected: string, value: string) {
			const pending = pendingQuestionOf(record().messages);
			assert.ok(pending);
			const { toolCallId, messageId, contentIndex, tool, input } = pending;
			assert.equal(tool, expected);
			const q = input as typeof choices & { type?: "check" };
			const base = { id: toolCallId, createdAt: new Date().toISOString(), question: q.question, questionType: q.type };
			const display = questionDisplayOptions(q.options ?? [], "quiz", false, toolCallId);
			const answer = q.options
				? buildAnswer({ ...base, ...display, kind: "quiz", mode: "single-select", explanation: q.explanation,
					correctIndices: resolveCorrect(q.correctAnswer, display.options).indices }, { values: [value], confidence: 80 }, tool)
				: buildAnswer({ ...base, kind: "explain", mode: "text", options: [], committedAnswer: q.correctAnswer }, { text: value }, tool);
			await send({ type: "answer", toolCallId, answer, occurrence: { messageId, contentIndex, toolCallId, toolName: tool } });
		}
		return { id, record, send, answer, release };
	}
	const formats = (index: number) => requests[index]!.tools.map(t => t.function.name)
		.filter(name => ["quiz", "explain", "probe", "recall"].includes(name)).sort();
	settingsStore.writeSettings({ version: 1, agent: { teaching: { assessment: "challenge", path: "core", finale: "offer" } } });
	const lesson = await open();
	await lesson.send({ type: "text", text: "Teach me safe retries." });
	assert.match(JSON.stringify(requests[0]!.messages), /Raise difficulty after success/);
	assert.doesNotMatch(JSON.stringify(requests[0]!.messages), /Before closing, offer an optional/);
	await lesson.answer("probe", "no");
	const choice = lesson.record().messages.find(m => m.role === "toolResult" && m.toolName === "probe");
	assert.ok(choice?.role === "toolResult");
	const cue = (details: typeof choice.details) => probeFollowup({ ...choice, details });
	assert.equal(cue({ dismissed: true }), undefined);
	assert.equal(cue({ confidence: 100 }), undefined);
	assert.equal(cue({ correct: true, confidence: 1 }), cue({ correct: true, confidence: 100 }));
	assert.match(cue({ correct: true, confidence: 100 })!, /新条件验证/);
	assert.match(cue({ correct: true, thinking: "Each request needs its own id." })!, /核对选择背后的推理/);
	assert.match(cue({ correct: true, thinking: "I also handled the crash window." })!, /边界条件也算证据/);
	assert.match(cue({ correct: false })!, /改变教学起点/);
	const check = (details: typeof choice.details) => checkFollowup({ ...choice, toolName: "quiz", details });
	assert.equal(check({ questionType: "predict", correct: false }), undefined);
	const free = { ...choice, toolName: "explain", details: { text: "I would scope the key by tenant." } };
	assert.match(checkFollowup(free, { type: "check" })!, /核对推理/);
	assert.equal(checkFollowup(free, { type: "predict" }), undefined);
	assert.equal(check({ questionType: "check", dismissed: true }), undefined);
	assert.match(check({ questionType: "check", correct: false })!, /就地补/);
	assert.match(check({ questionType: "check", correct: true, weakEvidence: true })!, /暗示/);
	assert.match(cue({ correct: false })!, /区分失误与误解/);
	assert.match(cue({ weakEvidence: true, correct: true })!, /核实/);
	assert.match(cue({ dontKnow: true })!, /关键前提/);
	assert.match(JSON.stringify(requests[1]!.messages), /最难的未验证环节/);
	await lesson.answer("recall", "Use a stable operation id.");
	assert.match(JSON.stringify(requests[2]!.messages), /预先承诺的标准/);
	assert.match(JSON.stringify(requests[2]!.messages), /参考答案在提交后才显示/);
	assert.doesNotMatch(JSON.stringify(requests[1]!.messages), /参考答案在提交后才显示/);
	await lesson.answer("recall", "The local id alone.");
	assert.equal(requests.length, 4, "no classifier, forced handoff or extra grading request");
	for (const [index, request] of requests.entries()) {
		assert.deepEqual(formats(index), ["probe", "recall"]);
		assert.deepEqual(request.tools, requests[0]!.tools);
		assert.deepEqual(request.messages.slice(0, requests[0]!.messages.length), requests[0]!.messages);
		assert.doesNotMatch(JSON.stringify(request.messages), /已有多次摸底作答/);
	}
	assert.match(JSON.stringify(requests[3]!.messages), /The local id alone/);
	await lesson.answer("probe", "no");
	for (let i = 0; i < 300 && (!lesson.record().tree || runningTurn(lesson.id)) && !turnFailure(lesson.id); i++) await wait(50);
	assert.equal(turnFailure(lesson.id), undefined);
	assert.equal(requests.length, 7);
	assert.deepEqual(formats(5), ["explain", "quiz"]);
	assert.match(JSON.stringify(requests[5]!.messages), /shortest path through demonstrated blockers/);
	assert.match(JSON.stringify(requests[5]!.messages), /Before closing, offer an optional/);
	const handoff = JSON.stringify(requests[5]);
	assert.match(handoff, /Verify cross-tenant keys/);
	assert.match(handoff, /shortest path/);
	assert.match(handoff, /Keep verification inside the skill it tests/);
	assert.match(handoff, /final application of the same skill in one node/);
	assert.match(handoff, /If the goal is met with no further task requested, skip plan_init/);
	assert.match(handoff, /call quiz or explain/);
	assert.match(handoff, /caseMaterial to @previous/);
	assert.match(handoff, /filled table, implementation or written derivation use explain/);
	assert.doesNotMatch(handoff, /favor a single explain card with shared evidence/);
	assert.doesNotMatch(handoff, /5–15 nodes|plan the full teaching arc/);
	assert.deepEqual(lesson.record().tree?.nodes.map(n => n.id), ["scope"]);
	await lesson.send({ type: "text", text: "Yes." });
	await lesson.answer("explain", "Pair the shop id and order id.");
	await lesson.answer("quiz", "no");
	const teaching = requests[9]!.messages.slice(requests[5]!.messages.length);
	assert.match(JSON.stringify(teaching), /跳过已证明的步骤/);
	assert.doesNotMatch(JSON.stringify(teaching), /\[课程摸底\]/);
	const ends = () => lesson.record().messages.filter(m => m.role === "toolResult" && m.toolName === "mark_lesson_complete");
	assert.equal(ends().length, 0);
	await lesson.send({ type: "text", text: "No more questions. End the lesson." });
	assert.equal(ends().length, 1);
	const closing = JSON.stringify(requests.at(-1)!.messages);
	assert.match(closing, /不要再布置综合题、追加练习或要求回复/);
	assert.doesNotMatch(JSON.stringify(teaching), /结课标记已收到/);
	await lesson.release();
	for (const explain of [true, false, undefined]) {
		settingsStore.writeSettings({ version: 1, agent: { tools: explain === undefined ? {} : { explain } } });
		const course = await open();
		await course.send({ type: "text", text: "Start." });
		assert.deepEqual(formats(requests.length - 1), explain === undefined ? ["probe", "recall"] : [explain ? "recall" : "probe"]);
		const guidance = JSON.stringify(requests.at(-1)!.messages);
		assert.equal(guidance.includes("Choose probe to discriminate"), explain === undefined);
		assert.equal(guidance.includes("Prefer recall when the goal"), explain === undefined);
		const tools = JSON.stringify(requests.at(-1)!.tools);
		assert.equal(tools.includes("written derivation use recall"), explain === undefined);
		assert.equal(tools.includes("Include the exact result"), explain !== true);
		assert.match(guidance, /Never put a test in ask_user_question/);
		assert.doesNotMatch(JSON.stringify(requests.at(-1)!.messages), /Study preferences,/);
		await course.release();
	}
	// A preference change inside an existing course should send just that
	// section. The original history (including earlier instructions) is immutable.
	const normal = await open();
	await normal.send({ type: "text", text: "Study keys." });
	const before = requests.at(-1)!;
	await normal.release();
	settingsStore.writeSettings({ version: 1, agent: { teaching: { assessment: "challenge" } } });
	const edited = await open(normal.id);
	await edited.send({ type: "text", text: "Try another." });
	const changed = requests.at(-1)!;
	const delta = JSON.stringify(changed.messages.slice(before.messages.length));
	assert.deepEqual(changed.messages.slice(0, before.messages.length), before.messages);
	assert.deepEqual(changed.tools, before.tools);
	assert.match(delta, /Raise difficulty after success/);
	assert.doesNotMatch(delta, /Find the decision that matters|Choose probe to discriminate/);
	await edited.release();
	settingsStore.writeSettings({ version: 1 });
	const reset = await open(normal.id);
	await reset.send({ type: "text", text: "Keep going." });
	const reverted = requests.at(-1)!;
	assert.deepEqual(reverted.messages.slice(0, changed.messages.length), changed.messages);
	const resetDelta = JSON.stringify(reverted.messages.slice(changed.messages.length));
	// Resetting assessment leaves the two default teaching preferences active.
	assert.match(resetDelta, /Cross-context mastery rule/);
	assert.match(resetDelta, /Guess-then-reconcile calibration/);
	assert.doesNotMatch(resetDelta, /Study preferences,|Raise difficulty after success|Choose probe to discriminate/);
	await reset.release();
	settingsStore.writeSettings({ version: 1, agent: { teachingFlavor: { crossContextMastery: false, guessCalibrate: false } } });
	const disabled = await open(normal.id);
	await disabled.send({ type: "text", text: "Keep going." });
	const withoutPreferences = requests.at(-1)!;
	assert.deepEqual(withoutPreferences.messages.slice(0, reverted.messages.length), reverted.messages);
	const withdrawn = JSON.stringify(withoutPreferences.messages.slice(reverted.messages.length));
	assert.match(withdrawn, /DSH Learn study preferences no longer apply/);
	assert.doesNotMatch(withdrawn, /Cross-context mastery rule|Guess-then-reconcile calibration|Raise difficulty after success/);
	await disabled.release();
});
