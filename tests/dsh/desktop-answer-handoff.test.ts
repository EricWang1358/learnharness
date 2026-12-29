import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import React, { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { SessionModel } from "../../components/session-core.ts";
import { answerForm, nativeAnswerKey, queuedAnswer, shareAnswer } from "../../components/dsh/answer-fields.ts";
import { type AnswerHandoff, useAnswerHandoff } from "../../components/dsh/answer-handoff.ts";
import { useAnswerText } from "../../components/dsh/answer-text.ts";
import { DepartingAnswers } from "../../components/dsh/departing-answers";
import { type ClassroomDraft, draftCard } from "../../components/dsh/drafts.ts";
import type { DraftCommand, DraftMutation, DraftRow, DraftValue } from "../../dsh-plugin/sync/answer-drafts.mjs";
import type { NativeQuestionViewState } from "../../components/session-view-readers.ts";
import type { AnswerRequest, LhMessage, PendingQuestion, QuestionData, QuestionFormDraft } from "../../src/core/index.ts";

const quiz: PendingQuestion = {
	messageId: "assistant1", contentIndex: 1, tool: "probe", toolCallId: "first", key: "first",
	input: {
		question: "4 + 2?", options: [{ label: "five", value: "hidden-a" }, { label: "six", value: "hidden-b" }],
		correctAnswer: "hidden-b", explanation: "PRIVATE",
	},
};
const recall: PendingQuestion = { ...quiz, tool: "recall", input: { question: "4 + 2?", correctAnswer: "PRIVATE" } };
const value: DraftValue = { text: "", thinking: "addition", picks: [1], confidence: 70, dontKnow: false, followup: "" };
const form = answerForm(value, quiz, 2, false)!;
const key = nativeAnswerKey(quiz, false)!;
const ask: DraftRow = { id: "key", rev: "v1", channel: "desktop", state: "editing", value,
	card: { stem: "4 + 2?", options: ["five", "six"], multi: false, canSkip: true, confidence: true } };
const question = { kind: "quiz", mode: "single-select", id: quiz.toolCallId, options: draftCard(quiz)!.options } as QuestionData;

test("Main resolves shuffled indices privately, bounds confidence and keeps v1 repair local", () => {
	assert.equal(key, JSON.stringify(["assistant1", 1, "first"]));
	assert.equal(nativeAnswerKey(quiz, true), undefined);
	assert.equal(nativeAnswerKey({ ...quiz, messageId: "c_live" }, false), undefined);
	assert.equal(nativeAnswerKey({ ...quiz, tool: "ask_user_question" }, false), undefined);
	assert.notEqual(key, nativeAnswerKey({ ...quiz, contentIndex: 2 }, false));
	assert.deepEqual(shareAnswer(quiz, { readingThinking: "PRIVATE", card: draftCard(quiz), form }), value);
	assert.equal(shareAnswer(quiz, { form, review: {} as ClassroomDraft["review"] }), undefined);
	for (const change of [{ confidence: 65 }, { picks: [-1] }, { picks: [2] }, { picks: [0, 1] },
		{ picks: [1, 1] }, { text: "hidden" }, { followup: "hidden" }, { dontKnow: true }]) {
		assert.equal(answerForm({ ...value, ...change }, quiz, 2, false), undefined);
	}
	const multi = { ...value, picks: [1, 0], confidence: 0 };
	assert.deepEqual(shareAnswer(quiz, { form: answerForm(multi, quiz, 2, true) }), multi);
	assert.deepEqual(queuedAnswer(question, value)?.values, [question.options[1]!.value]);
	const text = { ...value, picks: [], text: "six", confidence: 50, thinking: "" };
	assert.deepEqual(shareAnswer(recall, { form: answerForm(text, recall, 0, false) }), text);
	assert.equal(queuedAnswer({ ...question, kind: "explain" }, text)?.text, "six");
});

type CloseCheck = (invalidate?: () => void) => Promise<boolean>;

function setup(t: TestContext, onPrepareClose?: (check: CloseCheck, revocable?: boolean) => () => void) {
	const dom = parseHTML("<html><body><main></main></body></html>");
	const data = new Map<string, string>();
	const storage = { getItem: (key: string) => data.get(key) ?? null,
		setItem: (key: string, value: string) => data.set(key, value), removeItem: (key: string) => data.delete(key) };
	const settings = { React, window: dom.window, document: dom.document, localStorage: storage, sessionStorage: storage,
		...(onPrepareClose && { lh: { onPrepareClose } }),
		HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true, fetch };
	const old = new Map(Object.keys(settings).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
	for (const [key, value] of Object.entries(settings)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	const prefix = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	const element = document.querySelector("main")!;
	const root = createRoot(element);
	t.after(async () => {
		await act(async () => root.unmount());
		for (const [key, value] of old) {
			if (value) Object.defineProperty(globalThis, key, value);
			else Reflect.deleteProperty(globalThis, key);
		}
		if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
		else process.env.LH_RELEASE_PREFIX = prefix;
	});
	return { data, root, element };
}

for (const end of ["commit", "cancel", "unmount"]) test("answer and follow-up fields keep IME candidates local: " + end, async t => {
	const { root } = setup(t);
	const changes: string[] = [];
	let paused = 0, input!: ReturnType<typeof useAnswerText>;
	const hold = () => { paused++; return () => { paused--; }; };
	let binding = hold;
	function Field() {
		input = useAnswerText("原文", text => changes.push(text), binding);
		return null;
	}
	const target = (value: string) => ({ currentTarget: { value } } as React.CompositionEvent<HTMLTextAreaElement>);
	await act(async () => root.render(createElement(Field)));
	await act(async () => input.onCompositionStart(target("原文")));
	for (const syllable of ["z", "zhong", "zhongwen"]) {
		await act(async () => input.onChange({
			currentTarget: { value: "原文" + syllable }, nativeEvent: { isComposing: true },
		} as unknown as React.ChangeEvent<HTMLTextAreaElement>));
		assert.equal(input.value, "原文" + syllable);
		assert.equal(paused, 1);
		assert.deepEqual(changes, []);
	}
	binding = () => hold();
	await act(async () => root.render(createElement(Field)));
	assert.equal(input.value, "原文zhongwen");
	assert.equal(paused, 1);
	if (end === "unmount") await act(async () => root.render(null));
	else await act(async () => input.onCompositionEnd(target(end === "commit" ? "原文中文" : "原文")));
	assert.equal(paused, 0);
	assert.deepEqual(changes, end === "commit" ? ["原文中文"] : []);
});

for (const outcome of ["saved", "offline", "conflict", "changed"] as const) {
	test("Main closes only after its current native answer is acknowledged: " + outcome, async t => {
		const checks = new Set<CloseCheck>();
		const { root } = setup(t, (check, revocable) => {
			assert.equal(revocable, true);
			checks.add(check);
			return () => { checks.delete(check); };
		});
		const initial = { ...value, picks: [], confidence: 50, thinking: "", text: "四乘七" };
		const latest = { ...initial, text: "四乘七等于二十八" };
		let row: DraftRow = { ...ask, id: "a".repeat(64), value: initial,
			card: { ...ask.card, options: [], confidence: false, canSkip: false } };
		let draft: ClassroomDraft = { form: answerForm(initial, recall, 0, false) };
		let dock!: ReturnType<typeof useAnswerHandoff>;
		let submitted = 0;
		const host: AnswerHandoff = {
			space: "space", owner: true, read: () => draft, clear: () => assert.fail(),
			async prepare() { submitted++; return false; },
		};
		const writes: DraftCommand[] = [];
		let release!: () => void;
		const saving = new Promise<void>(resolve => { release = resolve; });
		globalThis.fetch = async (_, init) => {
			const cmd: DraftCommand = JSON.parse(String(init?.body)).command;
			if (cmd.op === "list") return Response.json({ items: [], own: row });
			writes.push(cmd);
			if (cmd.op !== "save") throw new Error("unexpected hand-in");
			await saving;
			if (outcome === "offline") throw new Error("offline");
			const conflict = outcome === "conflict";
			row = { ...row, rev: "v2", value: conflict ? { ...initial, text: "另一端" } : cmd.value };
			return Response.json({ ok: !conflict, row });
		};
		function NativeDock() {
			dock = useAnswerHandoff("course", host, recall, false, false, 50, { current: null },
				form => { draft = { form }; }, () => assert.fail("unexpected submit"));
			return dock.panel;
		}
		await act(async () => root.render(createElement(NativeDock)));
		const edit = (text: string) => dock.changed(answerForm({ ...initial, text }, recall, 0, false)!);
		await act(async () => edit(latest.text));
		assert.equal(checks.size, 1);
		let revoked = false;
		let approved: boolean | undefined;
		const close = [...checks][0]!(() => { revoked = true; }).then(result => { approved = result; });
		try {
			const deadline = Date.now() + 3000;
			while (!writes.length && approved === undefined && Date.now() < deadline) {
				await new Promise<void>(resolve => setImmediate(resolve));
			}
			assert.equal(approved, undefined, "must wait for the save receipt");
			assert.equal(writes.length, 1);
			assert.equal(writes[0]!.op, "save");
			const command = writes[0]!;
			assert.ok(command.op === "save");
			assert.equal(command.id, row.id);
			assert.equal(command.base, "v1");
			assert.deepEqual(command.value, latest);
			if (outcome === "changed") await act(async () => edit("最后修改"));
		} finally {
			await act(async () => { release(); await close; });
		}
		assert.equal(approved, outcome === "saved");
		assert.equal(row.state, "editing");
		assert.equal(draft.form?.text, outcome === "changed" ? "最后修改" : latest.text);
		assert.equal(row.value?.text, outcome === "conflict" ? "另一端" : outcome === "offline" ? initial.text : latest.text);
		if (outcome === "saved") {
			assert.equal(revoked, false);
			await act(async () => edit("再改一次"));
			assert.equal(revoked, true, "new input revokes approval while another window is still saving");
		}
		assert.deepEqual(writes.map(w => w.op), ["save"]);
		assert.equal(submitted, 0);
		await act(async () => root.render(null));
		assert.equal(checks.size, 0);
	});
}

function barrier() {
	let release!: () => void;
	const wait = new Promise<void>(resolve => { release = resolve; });
	return { wait, release };
}

// Keep the workspace mounted while the original question leaves and returns.
// The synthetic service rejects stale revisions just like the shared book.
function switchingCourse(t: TestContext, initial: string | null = "四乘七") {
	const checks = new Set<CloseCheck>();
	let generation = 0;
	const { root, element } = setup(t, (check, revocable) => {
		assert.equal(revocable, true);
		generation++;
		checks.add(check);
		return () => { if (checks.delete(check)) generation++; };
	});
	const departures = new DepartingAnswers();
	const close = async () => {
		const started = generation;
		const result = await Promise.all([...checks].map(check => check(() => { generation++; })));
		return started === generation && result.every(Boolean);
	};
	const answer = (text: string): DraftValue => ({ ...value, picks: [], confidence: 50, thinking: "", text });
	const local = (text: string) => answerForm(answer(text), recall, 0, false)!;
	const row: DraftRow = {
		...ask, id: "a".repeat(64), state: initial === null ? "empty" : "editing", rev: initial === null ? null : "v1",
		card: { ...ask.card, options: [], confidence: false, canSkip: false },
		value: initial === null ? undefined : answer(initial),
	};
	const draft: ClassroomDraft = { form: initial === null ? undefined : local(initial), card: draftCard(recall) };
	const writes: DraftMutation[] = [];
	const requests: string[] = [];
	const service: { offline: boolean; hold?: Promise<void>; initialRead?: Promise<void> } = { offline: false };
	let revision = initial === null ? 0 : 1;
	function publish(v: DraftValue) {
		row.state = "editing";
		row.rev = "v" + ++revision;
		row.value = v;
	}
	globalThis.fetch = async (_, init) => {
		const body = String(init?.body);
		requests.push(body);
		const cmd: DraftCommand = JSON.parse(body).command;
		if (cmd.op === "list") {
			const snapshot = Response.json({ items: [], own: row });
			if (requests.length === 1) await service.initialRead;
			return snapshot;
		}
		writes.push(cmd);
		await service.hold;
		if (service.offline) throw Error("offline");
		if (cmd.id !== row.id || cmd.base !== row.rev || !["editing", "empty"].includes(row.state))
			return Response.json({ ok: false, row });
		if (cmd.value && (cmd.op === "save" || cmd.op === "claim")) publish(cmd.value);
		else throw Error("unexpected mutation");
		if (cmd.op === "claim") row.state = "sending";
		return Response.json({ ok: true, row });
	};
	let dock!: ReturnType<typeof useAnswerHandoff>;
	let submitted = 0;
	const host: AnswerHandoff = {
		space: "space", owner: true, departures, read: () => draft, clear: () => assert.fail("unexpected local clear"),
		async prepare(input, gate) {
			input.capture();
			if (!await gate.claim?.()) return false;
			submitted++;
			return true;
		},
	};
	function NativeDock() {
		dock = useAnswerHandoff("course", host, recall, false, false, 50, { current: null },
			form => { draft.form = form; }, () => assert.fail("unexpected submit"));
		return dock.panel;
	}
	const edit = (text: string) => dock.changed(local(text));
	const leave = (text?: string) => act(async () => {
		if (text !== undefined) edit(text);
		root.render(null);
	});
	const until = async (ready: () => boolean, message: string) => {
		const end = Date.now() + 3000;
		while (!ready() && Date.now() < end)
			await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 5)); });
		assert.ok(ready(), message);
	};
	const show = async () => {
		const loaded = requests.length === 0 && initial !== null && !service.initialRead;
		await act(async () => root.render(createElement(NativeDock)));
		// A WebCrypto acknowledgement may finish after React's act().
		if (loaded) await until(() => !!element.textContent?.includes("草稿已同步"), "initial version was not acknowledged");
	};
	t.after(() => {
		for (const body of requests) {
			const { course, space, native } = JSON.parse(body);
			assert.deepEqual([course, space, native], ["course", "space", key]);
			assert.doesNotMatch(body, /PRIVATE|hidden-/);
		}
	});
	return { show, edit, leave, until, service, writes, row, draft, close, checks, element, departures,
		dropForm: () => { draft.form = undefined; }, remote: (text: string) => publish(answer(text)),
		submitted: () => submitted, dock: () => dock };
}

for (const text of ["四乘七等于二十八", ""]) test("Main saves the last native edit before leaving, including a clear: " + JSON.stringify(text), async t => {
	const c = switchingCourse(t);
	await c.show();
	await c.leave(text);
	await c.until(() => c.row.value?.text === text, "navigation discarded an edit inside the debounce interval");
	assert.equal(await c.close(), true);
	assert.deepEqual(c.writes.map(w => [w.op, w.id, w.base, w.original, w.value?.text]), [["save", c.row.id, "v1", true, text]]);
	assert.equal(c.draft.form?.text, text);
	assert.equal(c.submitted(), 0);
});

test("Main saves a later departure on the revision returned by an in-flight native save", async t => {
	const c = switchingCourse(t);
	await c.show();
	const first = barrier();
	c.service.hold = first.wait;
	try {
		await act(async () => c.edit("四乘七等于"));
		await c.until(() => c.writes.length === 1, "first save not in flight");
		await c.leave("四乘七等于二十八");
		assert.equal(c.writes.length, 1);
	} finally { first.release(); }
	await c.until(() => c.row.value?.text === "四乘七等于二十八", "last edit did not follow the first receipt");
	assert.equal(await c.close(), true);
	assert.deepEqual(c.writes.map(w => [w.op, w.base, w.value?.text]),
		[["save", "v1", "四乘七等于"], ["save", "v2", "四乘七等于二十八"]]);
	assert.equal(c.submitted(), 0);
});

test("Main can leave during the first read and immediately close, waiting for the new answer", async t => {
	const c = switchingCourse(t, null);
	const list = barrier(), save = barrier();
	c.service.initialRead = list.wait;
	c.service.hold = save.wait;
	let result: boolean | undefined;
	try {
		await c.show();
		await c.leave("二十八");
		await c.until(() => c.writes.length === 1, "the first list held up the departure");
		const closing = c.close().then(v => { result = v; });
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.equal(result, undefined, "exit requires the pending save receipt");
		save.release();
		await closing;
	} finally { list.release(); save.release(); }
	assert.equal(result, true);
	assert.deepEqual(c.writes.map(w => [w.op, w.base]), [["save", null]]);
	assert.equal(c.row.value?.text, "二十八");
	assert.equal(c.submitted(), 0);
});

test("reopening after both writes fail prefers the unsaved edit over the older verified session copy", async t => {
	const c = switchingCourse(t);
	await c.show();
	const previous = c.draft.form;
	c.service.offline = true;
	await c.leave("四乘七等于二十八");
	await c.until(() => !!c.departures.read(), "unsaved edit");
	// Session storage still contains a valid but earlier snapshot.
	c.draft.form = previous;
	await c.show();
	assert.equal(c.dock().form?.text, "四乘七等于二十八");
	assert.equal(c.draft.form?.text, "四乘七等于二十八");
	await act(async () => { assert.equal(await c.close(), false); });
	assert.equal(c.row.value?.text, "四乘七");
	c.service.offline = false;
	await act(async () => { assert.equal(await c.close(), true); });
	assert.equal(c.row.value?.text, "四乘七等于二十八");
	assert.equal(c.submitted(), 0);
});

test("a late departure receipt cannot erase an undo made after reopening the same Main question", async t => {
	const c = switchingCourse(t);
	const first = barrier();
	c.service.hold = first.wait;
	try {
		await c.show();
		await c.leave("四乘七等于");
		await c.until(() => c.writes.length === 1, "first departure not dispatched");
		// Simulate losing the short-lived local form while its save is pending.
		c.dropForm();
		await c.show();
		assert.equal(c.draft.form?.text, "四乘七等于");
		await c.leave("四乘七");
		assert.equal(c.writes.length, 1);
	} finally { first.release(); }
	assert.equal(await c.close(), true);
	assert.equal(c.draft.form?.text, "四乘七");
	assert.equal(c.row.value?.text, "四乘七");
	assert.deepEqual(c.writes.map(w => [w.op, w.base, w.value?.text]),
		[["save", "v1", "四乘七等于"], ["save", "v2", "四乘七"]]);
	assert.equal(c.submitted(), 0);
});

test("a rewritten Main question cannot inherit a departing draft while the initial list is in flight", async t => {
	const c = switchingCourse(t, null);
	const list = barrier();
	c.service.initialRead = list.wait;
	try {
		await c.show();
		c.row.card = { ...c.row.card, stem: "不同的题目" };
		c.row.id = "b".repeat(64);
		await c.leave("旧题答案");
		await c.until(() => !!c.departures.read(), "the changed question was not flagged");
		assert.equal(await c.close(), false);
		assert.equal(c.draft.form?.text, "旧题答案");
		assert.equal(c.row.state, "empty");
		assert.deepEqual(c.writes, []);
		assert.equal(c.submitted(), 0);
		const unsaved = c.departures.read()!;
		assert.equal(unsaved.card.stem, "4 + 2?");
		assert.equal(unsaved.value.text, "旧题答案");
		c.departures.savedElsewhere(unsaved);
		assert.equal(await c.close(), true);
		assert.equal(c.draft.form?.text, "旧题答案");
		assert.equal(c.writes.length, 0);
	} finally { list.release(); }
});

test("an old copy confirmation cannot dismiss a retry in progress or another failed edit", async t => {
	const c = switchingCourse(t);
	await c.show();
	c.service.offline = true;
	await c.leave("初稿");
	await c.until(() => !!c.departures.read(), "first unsaved edit");
	const first = c.departures.read()!;
	const held = barrier();
	c.service.hold = held.wait;
	const retry = c.departures.retry();
	try {
		c.departures.savedElsewhere(first);
		assert.equal(c.departures.read(), first);
	} finally { held.release(); await retry; }
	await c.show();
	await c.leave("新稿");
	await c.until(() => !!c.departures.read(), "new unsaved edit");
	c.departures.savedElsewhere(first);
	assert.equal(c.departures.read()?.value.text, "新稿");
	assert.equal(await c.close(), false);
	c.service.offline = false;
	await c.departures.retry();
	assert.equal(await c.close(), true);
	assert.equal(c.row.value?.text, "新稿");
	assert.equal(c.submitted(), 0);
});

test("Main keeps a failed departure registered for close and retries without handing in", async t => {
	const c = switchingCourse(t);
	await c.show();
	c.service.offline = true;
	await c.leave("二十八");
	await c.until(() => !!c.departures.read(), "offline save was not surfaced");
	assert.equal(c.departures.read()?.course, "course");
	assert.equal(await c.close(), false);
	assert.equal(c.row.value?.text, "四乘七");
	assert.equal(c.draft.form?.text, "二十八");
	assert.equal(c.writes.length, 1);
	c.service.offline = false;
	await c.departures.retry();
	assert.equal(c.departures.read(), undefined);
	assert.equal(c.row.value?.text, "二十八");
	assert.deepEqual(c.writes.map(w => [w.op, w.base]), [["save", "v1"], ["save", "v1"]]);
	assert.equal(await c.close(), true);
	assert.equal(c.checks.size, 0);
	assert.equal(c.submitted(), 0);
});

test("Main returns to both versions of a conflicting departure and only writes the reviewed choice", async t => {
	const c = switchingCourse(t);
	await c.show();
	c.remote("共享答案");
	await c.leave("我的答案");
	await c.until(() => !!c.departures.read(), "conflicted departure was not surfaced");
	assert.equal(await c.close(), false);
	await c.departures.retry();
	assert.equal(c.row.value?.text, "共享答案");
	assert.equal(c.writes.length, 1);
	await c.show();
	await c.until(() => !!c.element.querySelector('[role=alert]'), "returning to the question lost the conflict");
	assert.match(c.element.textContent!, /我的答案/);
	assert.match(c.element.textContent!, /共享答案/);
	assert.equal(c.draft.form?.text, "我的答案");
	const mine = [...c.element.querySelectorAll("button")].find(b => b.textContent === "用本端覆盖共享版本");
	assert.ok(mine);
	await act(async () => mine.click());
	await c.until(() => c.row.value?.text === "我的答案", "explicit choice not saved");
	await c.leave();
	assert.equal(await c.close(), true);
	assert.deepEqual(c.writes.map(w => [w.op, w.base]), [["save", "v1"], ["save", "v2"]]);
	assert.equal(c.submitted(), 0);
});

test("Main leaves a pristine form alone and never revives a handed-in answer", async t => {
	const c = switchingCourse(t, null);
	await c.show();
	await act(async () => c.edit(""));
	await c.leave();
	assert.equal(c.writes.length, 0);
	assert.equal(c.checks.size, 0);
	await c.show();
	await act(async () => c.edit("六"));
	const q: QuestionData = { ...question, kind: "explain", options: [] };
	await act(async () => c.dock().submit({
		question: q, isCurrent: () => true, capture: () => queuedAnswer(q, shareAnswer(recall, c.draft)!)!,
	}));
	await c.until(() => c.submitted() === 1, "expected one normal hand-in");
	assert.equal(c.row.state, "sending");
	await c.leave();
	assert.equal(await c.close(), true);
	assert.deepEqual(c.writes.map(w => w.op), ["claim"]);
	assert.equal(c.departures.read(), undefined);
});

test("Main remote receipt compares local identity and bytes, preserving detached edits", t => {
	const { data } = setup(t);
	const pose = { role: "assistant", api: "dsh", stopReason: "toolUse", id: "assistant1", timestamp: 1,
		content: [{ type: "toolCall", name: "probe", id: "first", arguments: quiz.input }] } as LhMessage;
	const open = () => new SessionModel({ chatId: "course", initialMessages: [pose], fetch: async () => { throw Error("offline"); } });
	const model = open();
	model.saveQuestionDraft("first", { form });
	const receipt = model.questionDraft("first")!;
	const slot = "lh.dsh.answer.course";
	assert.ok(data.has(slot));
	model.saveQuestionDraft("first", { form: { ...form, thinking: "later" } });
	model.saveQuestionDraft("first", { receipt });
	assert.equal(model.questionDraft("first")?.form?.thinking, "later");
	const newer = open();
	newer.saveQuestionDraft("first", { form: { ...form, thinking: "detached" } });
	model.saveQuestionDraft("first", { receipt: model.questionDraft("first") });
	assert.match(data.get(slot)!, /detached/);
	newer.saveQuestionDraft("first", { receipt: newer.questionDraft("first") });
	assert.equal(data.get(slot), undefined);
});

test("only a definite refusal releases the existing Main hand-in lease", async t => {
	setup(t);
	const pose = { role: "assistant", api: "dsh", stopReason: "toolUse", id: "assistant1", timestamp: 1,
		content: [{ type: "toolCall", name: "probe", id: "first", arguments: quiz.input }] } as LhMessage;
	for (const [status, releases] of [[400, 1], [409, 1], [408, 0], [500, 0], [0, 0]] as const) {
		let calls = 0, released = 0;
		const model = new SessionModel({ chatId: "course", initialMessages: [pose], waitMaxMs: 0, fetch: async () => {
			calls++;
			if (!status) throw new Error("reply lost");
			return new Response("unavailable", { status });
		} });
		model.saveQuestionDraft("first", { form });
		await model.send({ type: "answer", toolCallId: "first", answer: {
			kind: "quiz", questionText: "4 + 2?", answers: [], dontKnow: true, answeredAt: new Date().toISOString(),
		} }, undefined, "first", undefined, () => { released++; });
		assert.equal(calls, 1);
		assert.equal(released, releases);
		assert.ok(model.questionDraft("first")?.form);
	}
});

test("local Main submit takes one lease for the latest value and releases it if another edit wins during claim", async t => {
	const { root } = setup(t);
	let draft: ClassroomDraft = { form };
	let api!: ReturnType<typeof useAnswerHandoff>;
	const commands: DraftCommand[] = [];
	let delivered = 0;
	let finish!: () => void;
	const prepared = new Promise<void>(resolve => { finish = resolve; });
	const host: AnswerHandoff = {
		space: "space", owner: true, read: () => draft, clear: () => assert.fail(),
		async prepare(input, gate) {
			try {
				input.capture();
				if (!await gate.claim?.()) return false;
				delivered++;
				return true;
			} finally { finish(); }
		},
	};
	globalThis.fetch = async (_, init) => {
		const command = JSON.parse(String(init?.body)).command as DraftCommand;
		commands.push(command);
		if (command.op === "list") return Response.json({ items: [], own: ask });
		if (command.op === "claim") {
			assert.deepEqual(command.value, value);
			draft = { form: { ...form, thinking: "new" } };
			return Response.json({ ok: true, row: { ...ask, state: "sending", rev: "v2" } });
		}
		assert.equal(command.op, "release");
		assert.equal(command.base, "v2");
		return Response.json({ ok: true, row: { ...ask, state: "editing", rev: "v3" } });
	};
	function TestDock() {
		api = useAnswerHandoff("course", host, quiz, false, false, 50, { current: null }, () => {}, () => assert.fail());
		return null;
	}
	await act(async () => root.render(createElement(TestDock)));
	await act(async () => {
		api.submit({ question, isCurrent: () => true, capture: () => queuedAnswer(question, value)! });
		await prepared;
	});
	assert.deepEqual(commands.map(c => c.op), ["list", "claim", "release"]);
	assert.equal(delivered, 0);
	assert.equal(draft.form?.thinking, "new");
});

for (const confirm of [false, true]) test("leaving Main saves the DSH multi-select without queuing it, confirmation " + confirm, async t => {
	const { root, element, data } = setup(t);
	const host: AnswerHandoff = {
		space: "space", owner: true, read: () => undefined, clear: () => assert.fail(),
		prepare: () => assert.fail("the peer cannot submit locally"),
	};
	let row: DraftRow = { ...ask, id: "b".repeat(64), channel: "plugin",
		card: { ...ask.card, multi: true }, value: { ...value, confidence: 0, followup: "追问" } };
	const writes: DraftCommand[] = [];
	globalThis.fetch = async (_, init) => {
		const { command, native } = JSON.parse(String(init?.body)) as { command: DraftCommand; native?: string };
		assert.equal(native, undefined);
		if (command.op === "list") return Response.json({ items: [row] });
		writes.push(command);
		assert.equal(command.op, "save");
		assert.equal(command.base, row.rev);
		row = { ...row, rev: "v2", value: command.value };
		return Response.json({ ok: true, row });
	};
	function Peer() {
		return useAnswerHandoff("course", host, null, false, false, 50, { current: null },
			() => assert.fail(), () => assert.fail()).panel;
	}
	const press = (selector: string) => act(async () => element.querySelector<HTMLButtonElement>(selector)!.click());
	const open = async () => {
		await act(async () => root.render(createElement(Peer)));
		await press("summary");
	};
	await open();
	await press('[data-peer-choice="0"]');
	if (confirm) {
		await press("button.primary");
		assert.ok(element.querySelector(".peer-confirm"));
	}
	await act(async () => root.render(null));
	await open();
	assert.deepEqual(writes.map(c => c.op), ["save"]);
	assert.equal(row.state, "editing");
	assert.deepEqual(row.value, { ...value, picks: [1, 0], confidence: 0, followup: "追问" });
	assert.equal(element.querySelectorAll('[data-peer-choice][aria-checked="true"]').length, 2);
	assert.equal(element.querySelector(".peer-confirm"), null);
	assert.equal([...data.values()].some(raw => raw.includes("追问")), false);
});

test("Main imports a plugin-only draft, switches to a settled question and consumes an explicit queue exactly once", async t => {
	const { root, element } = setup(t);
	let pending: PendingQuestion | null = null;
	let draft: ClassroomDraft | undefined;
	let row = ask;
	const requests: DraftCommand[] = [];
	const answers: AnswerRequest[] = [];
	let privateInput = false;
	const skip: NonNullable<AnswerHandoff["skip"]> = { current: null };
	const host: AnswerHandoff = {
		skip, hasPrivateInput: () => privateInput,
		space: "space", owner: true, read: () => draft, clear: () => { draft = undefined; },
		async prepare(input) {
			assert.ok(input.isCurrent());
			answers.push(input.capture());
			return true;
		},
	};
	const reader = { current: () => ({ question } as NativeQuestionViewState) };
	globalThis.fetch = async (_, init) => {
		const payload = JSON.parse(String(init?.body));
		assert.equal(payload.action, "answer-drafts");
		assert.equal(payload.course, "course");
		assert.equal(payload.space, "space");
		assert.doesNotMatch(String(init?.body), /PRIVATE|hidden-/);
		const cmd: DraftCommand = payload.command;
		requests.push(cmd);
		if (!payload.native) return Response.json({ items: [{ ...ask, channel: "plugin" }] });
		assert.equal(payload.native, key);
		if (cmd.op === "list") return Response.json({ items: [], own: row });
		assert.equal(cmd.op, "claim");
		assert.equal(cmd.base, "v2");
		row = { ...row, state: "sending", rev: "v3" };
		return Response.json({ ok: true, row });
	};
	function TestDock() {
		const handoff = useAnswerHandoff("course", host, pending, false, false, 50, reader,
			(form?: QuestionFormDraft) => { draft = { form }; }, () => assert.fail("unexpected submit"));
		return createElement("div", null, handoff.panel);
	}
	const show = () => act(async () => root.render(createElement(TestDock)));
	// The controller coalesces focus events while a prior list/ack digest
	// is pending. Wait for each observed transition, including WebCrypto.
	const focus = async (settled: () => boolean) => {
		const deadline = Date.now() + 5000;
		do {
			await act(async () => {
				window.dispatchEvent(new window.Event("focus"));
				await new Promise<void>(resolve => setImmediate(resolve));
			});
			if (settled()) return;
		} while (Date.now() < deadline);
		assert.fail("answer handoff failed to settle");
	};
	await show();
	assert.equal(element.querySelector("summary .peer-status")?.textContent, "继续答题");
	pending = { ...quiz, messageId: "c_live" };
	await show();
	assert.equal(draft, undefined);
	pending = quiz;
	await show();
	assert.deepEqual(shareAnswer(quiz, draft), value);
	assert.equal(answers.length, 0);
	row = { ...row, state: "queued", rev: "v2" };
	privateInput = true;
	await focus(() => element.textContent!.includes("暂停自动交卷"));
	await skip.current!(function unexpectedSkip() { assert.fail("skip overtook the queued answer"); });
	assert.equal(requests.filter(cmd => cmd.op === "claim").length, 0);
	privateInput = false;
	await focus(() => answers.length > 0);
	const before = requests.length;
	await focus(() => requests.length > before);
	assert.equal(answers.length, 1);
	assert.deepEqual(answers[0]!.values, [question.options[1]!.value]);
	assert.equal(answers[0]!.confidence, 70);
	assert.equal(requests.filter(cmd => cmd.op === "claim").length, 1);
	row = { ...row, value: undefined, state: "closed", rev: "v4" };
	await focus(() => !draft);
	assert.equal(draft, undefined);
});
