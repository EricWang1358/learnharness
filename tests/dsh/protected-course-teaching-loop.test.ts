import assert from "node:assert/strict";
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { zstdDecompressSync } from "node:zlib";
import { parseHTML } from "linkedom";
import React, { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { currentLessonReply, isLessonSave, type LessonSave } from "../../src/core/dsh-lesson-save.ts";
import { parseQuizInput } from "../../src/core/tool-parts.ts";
import { hasProbeDone, pendingQuestionOf, type LhMessage } from "../../src/core/native-messages.ts";
import type { QuestionAnswerData } from "../../src/core/question-core.ts";
import { gradedMessage, tutorFixture } from "./upstream.ts";
import { nativeFixture, stageIsolatedWorker } from "../fixtures/windows-private-beta-native-markdown/worker.mjs";
import { feedback, model, note, noteName, plan, q1, secondFeedback, transfer } from "./tree-lesson.ts";

// On Windows the outer process family and Roaming selector are test-only.
// The worker, model editor, JSONL backend, NTFS carrier and UI are real.
test("one protected DSH course diagnoses, corrects, continues, and uses automatic DSH retry to open its own saved note", {
	skip: process.platform !== "linux" && !nativeFixture, timeout: 90_000,
}, async t => {
	let stop: (() => Promise<void>) | undefined;
	const { env, home, requests } = await tutorFixture(t, count => {
		const reply = plan[count - 1];
		assert.ok(reply !== undefined, "no additional scripted model steps are allowed");
		return reply;
	}, () => stop?.());
	const product = nativeFixture ? await stageIsolatedWorker(t, env) : undefined;
	const root = product?.home ?? await realpath(home);
	const workspace = product?.workspace ?? join(root, "courses");
	const sessions = join(root, "sessions");
	const data = join(root, "app");
	if (!product) {
		await mkdir(workspace, { mode: 0o700 });
		const patch = join(root, "cordis.patch.yml");
		await writeFile(patch, (await readFile(patch, "utf8")).trimEnd() +
			"\n- id: session-persistence-jsonl\n  config:\n    root: " + JSON.stringify(sessions) + "\n    compression: none\n");
	}
	const priorData = process.env.LH_DATA_DIR;
	process.env.LH_DATA_DIR = data;
	t.after(() => {
		if (priorData === undefined) delete process.env.LH_DATA_DIR;
		else process.env.LH_DATA_DIR = priorData;
	});
	const { POST } = await import("../../app/api/chat/route.ts");
	const { GET: stream } = await import("../../app/api/chats/[id]/stream/route.ts");
	const { GET: read } = await import("../../app/api/chats/[id]/route.ts");
	const { bindDshChat, handleDshChat, replayedDshText } = await import("../../src/server/dsh-chat.ts");
	const { startClassroom } = await import("../../src/server/dsh-classroom.ts");
	const { stores: { chatStore, settingsStore } } = await import("../../src/server/stores.ts");
	const { isTurnRunning } = await import("../../src/server/turn-liveness.ts");
	const { turnFailure } = await import("../../src/server/turn-runs.ts");
	const classroom = startClassroom({
		node: process.execPath, entry: product?.entry ?? resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"), cwd: workspace,
		env: product?.env ?? { ...env, LH_DSH_DEBUG: undefined, LH_DSH_PRIVATE_BETA_DEFAULT: "1", LH_DSH_PRIVATE_BETA_COURSE_TOOLS: "1" },
	});
	stop = () => classroom.close();
	const { id } = chatStore.createChat("二叉树：直接孩子和树高");
	const record = () => chatStore.getChat(id)!;
	const location = "http://localhost/api/chats/" + id;
	const props = { params: Promise.resolve({ id }) };
	const file = join(workspace, id, noteName);
	const send = (input: unknown) => POST(new Request("http://localhost/api/chat", {
		method: "POST", body: JSON.stringify({ chatId: id, input }),
	}));
	let detach: (() => Promise<void>) | undefined;
	try {
		assert.equal(settingsStore.readSettings(), null);
		if (product) {
			const deadline = AbortSignal.timeout(20_000);
			const choices = await classroom.productChoices(deadline);
			assert.ok(choices.some(c => c.provider === "deepseek-official" && c.effort === "high"));
			assert.deepEqual(choices.filter(c => c.provider === "classroom"), [model]);
			assert.equal(await classroom.privateBetaDefault(), null);
			await assert.rejects(classroom.productSelect({ ...model, model: "invented" }, deadline));
			assert.deepEqual(await classroom.productSelect(model, deadline), model);
			assert.deepEqual(await classroom.privateBetaDefault(), model);
			assert.match(await readFile(join(root, "profiles", "web", "cordis.patch.yml"), "utf8"), /classroom/);
			assert.equal(requests.length, 0);
		}
		detach = await bindDshChat(classroom, id, model);
		await assert.rejects(classroom.desktopEntry(), /Native DSH entry unavailable/);
		const turn = async (input: unknown) => {
			assert.equal((await send(input)).status, 200);
			const response = await stream(new Request(location + "/stream"), props);
			assert.equal(response.status, 200);
			const events = await response.text();
			assert.match(events, /data: \[DONE\]/);
			assert.doesNotMatch(events, /"type":"error"/);
		};

		await turn({ type: "text", text: "开始二叉树课，先诊断我的理解。", requestId: "tree-open" });
		const first = await answerInDock(record().messages, "probe", q1.question, "三个（B、C、D）", q1.explanation);
		assert.equal(first.answer.correct, false, "the learner's actual rendered choice is the misconception");
		assert.equal(requests.length, 1);
		await turn(first);

		// probe_done is the real prober tool. Its persisted handoff opens the
		// teacher on the same Session, eventually producing the next card.
		const deadline = AbortSignal.timeout(15_000);
		for (;;) {
			assert.equal(turnFailure(id), undefined);
			if (!isTurnRunning(id) && pendingQuestionOf(record().messages)?.tool === "quiz") break;
			await wait(25, undefined, { signal: deadline });
		}
		assert.ok(hasProbeDone(record().messages));
		assert.deepEqual(record().tree?.nodes.map(node => node.id), ["children", "height"]);
		const second = await answerInDock(record().messages, "quiz", transfer.question, "两条边", transfer.explanation);
		assert.equal(second.answer.correct, true);
		assert.notEqual(first.occurrence.messageId, second.occurrence.messageId);
		assert.notEqual(first.toolCallId, second.toolCallId);
		const before = record().messages;
		const noteFeedback = before.findIndex(message => message.role === "assistant" &&
			message.content.some(block => block.type === "text" && block.text.includes(feedback)));
		const nextQuestion = before.findIndex(message => message.id === second.occurrence.messageId);
		const firstGrade = before.findIndex(message => message.role === "toolResult" && message.toolCallId === first.toolCallId);
		assert.ok(firstGrade >= 0 && firstGrade < noteFeedback && noteFeedback < nextQuestion,
			"a committed response addresses the wrong answer before the next card");
		assert.equal((await send(first)).status, 400, "a consumed card cannot answer the second occurrence");
		assert.equal(requests.length, 3);
		await turn(second);
		assert.equal(pendingQuestionOf(record().messages), null);
		assert.ok(record().messages.some(message => message.role === "assistant" &&
			message.content.some(block => block.type === "text" && block.text.includes(secondFeedback))));
		await assert.rejects(lstat(file), { code: "ENOENT" });

		// A scripted write on the answer turn above MUST have been denied.
		// The protected Linux fixture owns a bound worker but not the Windows
		// Electron profile. Exercise the actual UI and app dispatch after the
		// private transport gate; the general-purpose POST must refuse it.
		const { SessionModel } = await import("../../components/session-core.ts");
		const history = record().messages;
		const replyId = history.at(-1)!.id;
		assert.ok(currentLessonReply(history, replyId));
		const expected = { type: "save-markdown" as const, courseId: id, requestId: "test-save", replyId };
		assert.equal((await send(expected)).status, 400);
		const dispatch = (event: LessonSave) => handleDshChat(record(), event, { snapshot: () => [] })!;
		assert.equal(dispatch({ ...expected, courseId: "chat_z_fedcba98" }).status, 400);
		assert.equal(dispatch({ ...expected, replyId: first.occurrence.messageId }).status, 409);
		assert.equal(dispatch({ ...expected, requestId: "tree-open" }).status, 400);
		assert.equal(dispatch({ ...expected, text: "replace me" } as LessonSave).status, 400);
		assert.equal(requests.length, 5);
		let submitted: LessonSave | undefined;
		let busyAttempts = 0;
		const busyView = new SessionModel({
			chatId: id, initialMessages: history, pollMs: 0, waitMaxMs: 1,
			async fetch(url) {
				assert.equal(url, "/api/chat", "the client must not poll or resubmit a save against a new reply");
				busyAttempts++;
				return new Response(null, { status: 409 });
			},
		});
		assert.equal(await busyView.send(expected), false);
		assert.equal(busyAttempts, 1);
		const modelView = new SessionModel({
			chatId: id, initialMessages: history,
			async fetch(url, options) {
				if (url === "/api/chat") {
					assert.equal(submitted, undefined, "one confirmation emits one POST");
					assert.equal(options?.method, "POST");
					const body = JSON.parse(String(options?.body));
					assert.equal(body.chatId, id);
					assert.ok(isLessonSave(body.input, id) && body.input.replyId === replyId);
					submitted = body.input;
					return dispatch(body.input);
				}
				if (url === "/api/chats/" + id + "/stream") return stream(new Request(location + "/stream"), props);
				assert.equal(url, "/api/chats/" + id);
				return read(new Request(location), props);
			},
		});
		assert.equal(await modelView.send({ ...expected, replyId: "not-current" }), false);
		assert.equal(await modelView.send({ ...expected, courseId: "chat_z_fedcba98" }), false);
		await saveInDock(id, history, input => modelView.send(input));
		assert.equal(modelView.status, "ready");
		assert.ok(submitted);
		const settled = record();
		const last = settled.messages.at(-1);
		assert.ok(last?.role === "assistant" && last.api === "dsh");
		assert.equal(settled.messages.filter(message => message.role === "assistant" &&
			message.content.some(block => block.type === "text" && block.text === plan.at(-1))).length, 1);
		const savedInput = settled.messages.find(message => message.role === "user" && message.dshSaveFor === replyId);
		assert.ok(savedInput?.role === "user" && savedInput.dshInput && typeof savedInput.content === "string");
		assert.equal(savedInput.id, "msg_dsh_" + submitted.requestId);
		assert.equal(dispatch(submitted).status, 200, "replay acknowledges the same durable input only");
		assert.equal(replayedDshText(settled, { type: "text", requestId: submitted.requestId, text: savedInput.content })?.status, 400);
		assert.equal(dispatch({ ...submitted, requestId: "stale-reissue" }).status, 409);
		assert.doesNotMatch(JSON.stringify(requests[5]!.messages), /dshSaveFor|saveMarkdown|save-markdown/);
		const lookup = { sessionId: id, inputId: savedInput.id, replyId: last.id, view: "managed-dsh" as const };
		const receipt = await classroom.markdownOutput(lookup);
		assert.ok(receipt?.view === "managed-dsh" && receipt.name === noteName && /^[0-9a-f]{64}$/u.test(receipt.id));
		const opened = await classroom.markdownOutput({ ...lookup, outputId: receipt.id });
		assert.ok(opened?.view === (product ? "managed-dsh-native" : "managed-dsh-snapshot") && opened.text === note);
		if (product) await assert.rejects(readFile(file), "Windows keeps the original file exclusively held");
		assert.equal(await classroom.markdownOutput({ ...lookup, inputId: "the-earlier-turn", outputId: receipt.id }), undefined);

		const courseRequest = await read(new Request(location), props);
		assert.equal(courseRequest.status, 200);
		const projected = await courseRequest.json() as { messages: LhMessage[] };
		assert.deepEqual(projected.messages, settled.messages);
		const grades = settled.messages.filter(message => message.role === "toolResult" && message.dshInput &&
			[first.toolCallId, second.toolCallId].includes(message.toolCallId));
		assert.equal(grades.length, 2);
		assert.ok(grades[0]?.role === "toolResult" && grades[1]?.role === "toolResult");
		const disk = JSON.parse(await readFile(join(data, "chats", id + ".json"), "utf8")) as { messages: LhMessage[] };
		assert.deepEqual(disk.messages, settled.messages);
		assert.equal(requests.length, 9, "one automatic retry; reading the record and opening the note call no model");
		assert.deepEqual(requests[6]!.messages, requests[7]!.messages, "rate limit retry keeps exactly the same history");
		assert.deepEqual(requests[6]!.tools, requests[7]!.tools, "the same original step remains on the wire");
		assert.deepEqual(modelGrade(requests[1]!.messages, 1), { label: "三个（B、C、D）", correct: false });
		assert.deepEqual(modelGrade(requests[3]!.messages, 2), { label: "两条边", correct: true });
		const names = (i: number) => requests[i]!.tools.map(tool => tool.function.name).sort();
		assert.deepEqual(names(0), ["present", "probe", "probe_done", "write"]);
		assert.deepEqual(names(2), ["plan_init", "present", "quiz", "write"]);
		assert.ok(requests.every(request => request.model === model.model));

		await detach();
		detach = undefined;
		await classroom.close();
		assert.ok((await readFile(file)).equals(Buffer.from(opened.text, "utf8")));
		const journal = await nativeJournal(sessions, id);
		assert.equal(journal.header.cwd, join(workspace, id));
		const events = journal.events;
		const call = (name: string, id: string) => {
			const hits = events.filter(row => row.type === "tool/call" && row.data.name === name && row.data.callId === id);
			assert.equal(hits.length, 1);
			return hits[0]!;
		};
		const probe = call("probe", "tree-diagnostic");
		const quiz = call("quiz", "tree-transfer");
		const answers = events.filter(row => row.type === "user/message" && row.data.source?.kind === "learnharness-answer");
		assert.equal(answers.length, 2);
		assert.deepEqual(answers.map(row => row.data.source?.questions), [[probe.seq], [quiz.seq]]);
		assert.deepEqual(answers.map(row => row.data.source?.answerIds), [[grades[0].id], [grades[1].id]]);
		assert.ok(probe.seq < answers[0]!.seq && answers[0]!.seq < quiz.seq && quiz.seq < answers[1]!.seq);
		const denied = call("write", "tree-unasked");
		assert.ok(events.some(event => event.type === "tool/result" && event.sourceEventSeqs?.includes(denied.seq) && event.data.message?.isError));
		const write = call("write", "tree-write");
		const publish = call("present", "tree-present");
		const creates = events.filter(row => row.type === "tool/result" && row.data.meta?.operation === "create");
		const delivered = events.filter(row => row.type === "deliverables/presented");
		assert.equal(creates.length, 1);
		assert.equal(delivered.length, 1);
		const [created] = creates;
		const [delivery] = delivered;
		assert.ok(created && delivery);
		assert.ok(created.sourceEventSeqs?.includes(write.seq) && delivery.data.callId === publish.data.callId &&
			answers[1]!.seq < write.seq && write.seq < created.seq && created.seq < publish.seq && publish.seq < delivery.seq);
		const retries = events.filter(row => row.type === "llm/retry" || row.type === "llm/retry-started");
		assert.equal(retries.length, 2);
		const [scheduled, started] = retries;
		assert.ok(scheduled?.type === "llm/retry" && started?.type === "llm/retry-started");
		assert.ok(scheduled.data.retryId && scheduled.data.step !== undefined);
		assert.deepEqual([scheduled.data.provider, scheduled.data.mode, scheduled.data.failure?.code, scheduled.data.retry],
			[model.provider, "normal", "RATE_LIMIT", 1]);
		assert.deepEqual([started.data.retryId, started.data.turn, started.data.step, started.data.retry],
			[scheduled.data.retryId, scheduled.data.turn, scheduled.data.step, 1]);
		assert.equal(scheduled.data.turn, write.data.turn);
		assert.ok(created.seq < scheduled.seq && scheduled.seq < started.seq && started.seq < publish.seq);
		assert.ok(Number.isSafeInteger(write.data.turn) && write.data.turn! > 0);
		const completions = events.filter(row => row.type === "turn/end" && row.data.turn === write.data.turn);
		assert.equal(completions.length, 1);
		assert.ok(completions[0]?.data.reason?.kind === "completed" && completions[0].seq > delivery.seq);
	} finally {
		await detach?.();
		await classroom.close();
	}
});

async function saveInDock(courseId: string, messages: LhMessage[], send: (input: LessonSave) => Promise<boolean>) {
	const { ClassroomNoteAction } = await import("../../components/dsh-lesson-save.tsx");
	const { window, document } = parseHTML("<html><body><main></main></body></html>");
	const globals = { React, window, document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
	const original = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const owner = document.querySelector("main")!;
	const root = createRoot(owner);
	let delivery: Promise<boolean> | undefined;
	const render = (mode: "unavailable" | "confirm", record = messages) => act(async () => root.render(createElement(ClassroomNoteAction, {
		courseId, replyId: record.at(-1)!.id, messages: record, mode, receipt: null,
		onConfirm: input => delivery = send(input),
	})));
	const click = async (label: string) => {
		const button = Array.from(owner.querySelectorAll<HTMLButtonElement>("button")).find(item => item.textContent === label);
		assert.ok(button, label);
		await act(async () => {
			button.click();
			if (delivery) await delivery;
		});
	};
	try {
		await render("unavailable");
		assert.match(owner.textContent!, /unavailable/);
		assert.equal(owner.querySelector("button"), null);
		await render("confirm");
		await click("Save lesson note");
		await click("Cancel");
		assert.equal(delivery, undefined, "cancel makes no request");
		await click("Save lesson note");
		await click("Confirm save");
		assert.equal(await delivery, true);
		const noReceipt = messages.map(m => m.role === "user" ? { ...m, dshSaveFor: "prior" } : m);
		await render("confirm", noReceipt);
		assert.match(owner.textContent!, /No preview is available/);
		assert.equal(owner.querySelector("pre"), null);
	} finally {
		await act(async () => root.unmount());
		for (const [key, descriptor] of original) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
}

function modelGrade(messages: unknown[], count: number) {
	const row = JSON.parse(gradedMessage(messages, count)) as { content: { type: string; text: string }[] };
	const text = row.content.find(block => block.type === "text")?.text;
	assert.ok(text);
	const decoded = JSON.parse(text) as { correct: boolean; answers: { label: string }[] };
	assert.equal(decoded.answers.length, 1);
	return { label: decoded.answers[0]?.label, correct: decoded.correct };
}

async function answerInDock(messages: LhMessage[], tool: "probe" | "quiz", question: string, choose: string, explanation: string) {
	const pending = pendingQuestionOf(messages);
	assert.ok(pending && pending.tool === tool);
	const input = parseQuizInput(pending.input);
	assert.ok(input && input.question === question);
	const { QuestionDock } = await import("../../components/question-dock.tsx");
	const { window, document } = parseHTML("<html><body><main></main></body></html>");
	const globals = { React, window, document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
	const original = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const owner = document.querySelector("main")!;
	const root = createRoot(owner);
	let answer: QuestionAnswerData | undefined;
	try {
		await act(async () => root.render(createElement(QuestionDock, {
			toolName: tool, toolCallId: pending.toolCallId, input, expanded: true,
			onExpand() {}, onSubmit(value) { answer = value; }, dictationClaim: false,
		})));
		assert.ok(owner.textContent?.includes(question));
		assert.ok(!owner.textContent?.includes(explanation), "a resting card does not reveal the explanation");
		const choice = Array.from(owner.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
			.find(element => element.textContent?.includes(choose));
		assert.ok(choice);
		await act(async () => choice.click());
		await act(async () => {
			owner.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
		});
		assert.ok(answer, "the actual QuestionDock emitted an answer");
		return {
			type: "answer", toolCallId: pending.toolCallId, answer,
			occurrence: { messageId: pending.messageId, contentIndex: pending.contentIndex, toolCallId: pending.toolCallId, toolName: tool },
		};
	} finally {
		await act(async () => root.unmount());
		for (const [key, descriptor] of original) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
}

type NativeRow = {
	type: string; id?: string; cwd?: string; seq: number; sourceEventSeqs?: number[];
	data: {
		message?: { isError?: boolean }; name?: string; callId?: string; turn?: number; reason?: {kind?: string}; meta?: {operation?: string};
		retryId?: string; step?: number; retry?: number; provider?: string; mode?: string; failure?: {code?: string};
		source?: { kind?: string; questions?: number[]; answerIds?: string[] };
	};
};

async function nativeJournal(sessions: string, id: string) {
	const paths: string[] = [];
	for (const bucket of await readdir(sessions, { withFileTypes: true })) {
		if (!bucket.isDirectory()) continue;
		const directory = join(sessions, bucket.name, id);
		const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		});
		for (const file of files) if (/^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?$/u.test(file)) paths.push(join(directory, file));
	}
	assert.equal(paths.length, 1);
	const raw = await readFile(paths[0]!);
	const text = (paths[0]!.endsWith(".zstd") ? zstdDecompressSync(raw) : raw).toString("utf8");
	const [header, ...events] = text.trimEnd().split("\n").map(line => JSON.parse(line) as NativeRow);
	assert.ok(header?.type === "session" && header.id === id);
	return { header, events };
}
