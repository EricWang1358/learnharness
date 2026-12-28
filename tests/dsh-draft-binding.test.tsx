import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { parseHTML } from "linkedom";
import { installModalDom } from "./modal-dom.ts";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QuestionDock } from "../components/question-dock.tsx";
import { SessionModel } from "../components/session-core.ts";
import type { NativeQuestionViewState, ViewReaderRef } from "../components/session-view-readers.ts";
import { newAnswerResult, pendingQuestionOf, type LhMessage, type QuestionAnswerData, type QuizToolInput } from "../src/core/index.ts";

const key = "call-fixed", slot = "lh.dsh.answer.fixture";
const choices = [{ label: "5", value: "five" }, { label: "4", value: "four" }];
function pose(options = choices, question = "2+3?", id = "q1", multiSelect = false, call = key): LhMessage {
	return {
		id, role: "assistant", stopReason: "toolUse", timestamp: 1, api: "dsh", provider: "fixture", model: "fixture",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: [{ type: "toolCall", id: call, name: "quiz", arguments: {
			question, type: "check", nodeId: "node", options, multiSelect, correctAnswer: "five", explanation: "PRIVATE solution",
		} }],
	};
}
const swapped = () => pose([...choices].reverse());

function fixture(t: TestContext, keyboard = false) {
	const prefix = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	const dom = parseHTML("<html><body><main></main></body></html>");
	const storage = new Map<string, string>();
	const sessionStorage = {
		getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v),
		removeItem: (k: string) => storage.delete(k),
	};
	const globals = { React, window: dom.window, document: dom.document, sessionStorage, HTMLElement: dom.window.HTMLElement,
		Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true };
	const saved = new Map(Object.keys(globals).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
	for (const [k, v] of Object.entries(globals)) Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
	const restoreFocus = keyboard ? installModalDom(dom) : undefined;
	const host = document.querySelector("main")!;
	const root = createRoot(host);
	t.after(async () => {
		await act(async () => root.unmount());
		restoreFocus?.();
		for (const [key, value] of saved) {
			if (value) Object.defineProperty(globalThis, key, value);
			else Reflect.deleteProperty(globalThis, key);
		}
		if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
		else process.env.LH_RELEASE_PREFIX = prefix;
	});
	const reader: ViewReaderRef<NativeQuestionViewState> = { current: null };
	const answers: QuestionAnswerData[] = [];
	const posts: string[] = [];
	const open = (message = pose(), managedDshBeta = false) => new SessionModel({
		chatId: "fixture", initialMessages: [message], managedDshBeta,
		fetch: async url => { posts.push(String(url)); throw new Error("Synthetic offline host"); },
	});
	const draw = (model: SessionModel) => {
		const p = pendingQuestionOf(model.getState().nativeMessages);
		if (!p) return root.render(null);
		const draft = model.questionDraft(p.key);
		root.render(<QuestionDock key={p.key} toolName="quiz" toolCallId={p.toolCallId} input={p.input as QuizToolInput}
			expanded dictationClaim={false} onExpand={() => {}} viewReader={reader} initialDraft={draft?.form}
			draftReview={draft?.review} onResolveDraft={(reviewed, result) => {
				model.saveQuestionDraft(p.key, { ...result, reviewed });
				draw(model);
			}}
			onSaveDraft={form => model.saveQuestionDraft(p.key, { form })} onSubmit={value => answers.push(value)} />);
	};
	const render = async (model: SessionModel) => { await act(async () => draw(model)); };
	const button = (name: string) => host.querySelector<HTMLButtonElement>('[data-testid="' + name + '"]');
	const click = async (name: string) => {
		const b = button(name);
		assert.ok(b, name);
		await act(async () => { b.click(); });
	};
	const submit = async () => {
		const form = host.querySelector("form");
		assert.ok(form);
		await act(async () => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
		assert.equal(answers.length, 1);
		return answers[0]!;
	};
	async function save(message = pose(), detach = true) {
		const model = open(message);
		await render(model);
		const index = reader.current!().question.options.findIndex(o => o.value === "five");
		assert.ok(index >= 0);
		await act(async () => host.querySelectorAll<HTMLButtonElement>('[role="radio"]')[index]!.click());
		const editor = host.querySelector<HTMLElement>('[data-testid="thinking-field"] [data-file-path-input]')!;
		await act(async () => {
			editor.textContent = "Saved reasoning";
			editor.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		model.saveQuestionDraft(key, { readingThinking: "Before reveal" });
		assert.deepEqual(reader.current!().draft.values, ["five"]);
		assert.doesNotMatch(storage.get(slot)!, /PRIVATE|correctAnswer|correctIndices|explanation/);
		if (detach) await act(async () => root.render(null));
		return model;
	}
	return { host, reader, save, open, render, submit, answers, posts, click, button, storage,
		raw: () => storage.get(slot), current: () => JSON.parse(storage.get(slot)!) };
}

test("a verified desktop draft restores its reading, reasoning and choice without changing the visible value", async t => {
	const f = fixture(t);
	await f.save();
	const model = f.open();
	await f.render(model);
	assert.ok(!f.button("draft-review"));
	assert.equal(model.questionDraft(key)?.readingThinking, "Before reveal");
	assert.equal(f.reader.current!().draft.thinking, "Saved reasoning");
	assert.equal((await f.submit()).answers[0]?.value, "five");
});

test("desktop remaps the old position only after the learner verifies a complete permutation", async t => {
	const f = fixture(t);
	await f.save();
	const before = f.raw();
	const model = f.open(swapped());
	await f.render(model);
	assert.ok(!f.host.querySelector("form"));
	assert.equal(f.raw(), before);
	assert.equal(f.reader.current, null);
	assert.match(f.button("draft-review")!.textContent!, /Saved reasoning/);
	await f.click("draft-apply");
	assert.equal(f.answers.length, 0);
	assert.equal(model.questionDraft(key)?.readingThinking, "Before reveal");
	assert.equal(f.reader.current!().draft.thinking, "Saved reasoning");
	assert.equal((await f.submit()).answers[0]?.value, "five");
});

for (const [name, replacement] of [
	["different stem", pose(choices, "8×7?")],
	["new message with the same tool ID", pose(choices, "2+3?", "q2")],
	["different choice text", pose([{ label: "9", value: "five" }, choices[1]!])],
	["different mode", pose(choices, "2+3?", "q1", true)],
	["ambiguous labels", pose([{ label: "5", value: "four" }, choices[0]!])],
] as const) test("desktop requires reselection after " + name, async t => {
	const f = fixture(t);
	await f.save();
	const before = f.raw();
	const model = f.open(replacement);
	await f.render(model);
	assert.equal(f.raw(), before);
	assert.ok(f.button("draft-review"));
	assert.ok(!f.button("draft-apply"));
	assert.equal(model.questionDraft(key)?.readingThinking, undefined);
	await f.click("draft-text");
	assert.deepEqual(f.reader.current!().draft.values, []);
	assert.equal(f.reader.current!().draft.thinking, "Saved reasoning");
	assert.equal(f.host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, true);
	assert.equal(f.posts.length, 0);
});

type Stored = { card?: unknown; form: { selected: number[]; dontKnow: boolean } };
for (const [name, corrupt] of [
	["v1 draft without identity", (data: Stored) => { delete data.card; }],
	["multiple picks on a single-select card", (data: Stored) => { data.form.selected = [0, 1]; }],
	["a conflicting unknown answer", (data: Stored) => { data.form.dontKnow = true; }],
	["duplicate indices", (data: Stored) => { data.form.selected = [1, 1]; }],
	["a partial index list", (data: Stored) => { data.form.selected = [1, -1]; }],
	["an invalid index", (data: Stored) => { data.form.selected = [999]; }],
] as const) test("desktop keeps original bytes and usable writing for " + name, async t => {
	const f = fixture(t);
	await f.save();
	const prior = f.current();
	corrupt(prior);
	f.storage.set(slot, JSON.stringify(prior));
	const raw = f.raw();
	await f.render(f.open());
	assert.equal(f.raw(), raw);
	assert.ok(!f.host.querySelector("form"));
	assert.ok(!f.button("draft-apply"));
	await f.click("draft-text");
	assert.equal(f.current().form.thinking, "Saved reasoning");
	assert.equal(f.current().readingThinking, "Before reveal");
	assert.deepEqual(f.current().form.selected, []);
});

test("a broken confidence field keeps the original writing and unambiguous suggestion until confirmed", async t => {
	const f = fixture(t);
	await f.save();
	const prior = f.current();
	prior.form.confidenceIndex = -10;
	f.storage.set(slot, JSON.stringify(prior));
	const raw = f.raw();
	await f.render(f.open());
	assert.equal(f.raw(), raw);
	await f.click("draft-apply");
	assert.equal(f.current().form.thinking, "Saved reasoning");
	assert.equal(f.current().readingThinking, "Before reveal");
	assert.equal((await f.submit()).answers[0]?.value, "five");
});

test("malformed JSON remains untouched on open and until the second clear action", async t => {
	const f = fixture(t);
	f.storage.set(slot, "{bad");
	await f.render(f.open());
	assert.equal(f.raw(), "{bad");
	await f.click("draft-clear");
	assert.equal(f.raw(), "{bad");
	await f.click("draft-clear-confirm");
	assert.deepEqual(f.current().form.selected, []);
	assert.equal(f.answers.length, 0);
});

test("same-session replacement quarantines an active draft, rejects stale callbacks and restores the original on rollback", async t => {
	const f = fixture(t);
	const model = await f.save(pose(), false);
	const raw = f.raw();
	model.setMessages([swapped()]);
	await f.render(model);
	const old = model.questionDraft(key)?.review;
	assert.ok(old);
	const output: QuestionAnswerData = { questionText: "2+3?", kind: "quiz", answers: [], dontKnow: true, answeredAt: new Date().toISOString() };
	await model.submitAnswer("quiz", key, output, key);
	await model.dismissQuestion(key, output, key);
	assert.deepEqual(f.posts, []);
	model.setMessages([pose(choices, "3+4?")]);
	model.saveQuestionDraft(key, { reviewed: old, readingThinking: "stale" });
	assert.equal(f.raw(), raw);
	model.setMessages([pose()]);
	await f.render(model);
	assert.deepEqual(f.reader.current!().draft.values, ["five"]);
	assert.equal(f.current().readingThinking, "Before reveal");
});

test("temporary disappearance is not a receipt, and a live-to-saved message handover preserves the draft", async t => {
	const f = fixture(t);
	const model = await f.save(pose(choices, "2+3?", "c_live"));
	const raw = f.raw();
	model.setMessages([]);
	assert.equal(f.raw(), raw);
	model.setMessages([pose()]);
	await f.render(model);
	assert.deepEqual(f.reader.current!().draft.values, ["five"]);
	assert.equal(model.questionDraft(key)?.readingThinking, "Before reveal");
});

for (const changed of [false, true]) test("a late canonical result clears " + (changed ? "no newer revision" : "its submitted draft"), async t => {
	const f = fixture(t);
	const model = await f.save(pose(), false);
	const answer = await f.submit();
	await model.submitAnswer("quiz", key, answer, key);
	assert.ok(f.posts.length);
	if (changed) model.saveQuestionDraft(key, { readingThinking: "new draft" });
	const before = f.raw();
	model.setMessages([pose(), newAnswerResult(key, "quiz", answer)]);
	assert.equal(f.raw(), changed ? before : undefined);
	if (changed) assert.equal(f.current().readingThinking, "new draft");
});

test("a late receipt from a detached model leaves the newer model's bytes intact", async t => {
	const f = fixture(t);
	const old = await f.save(pose(), false);
	const answer = await f.submit();
	await old.submitAnswer("quiz", key, answer, key);
	const replacement = f.open();
	replacement.saveQuestionDraft(key, { readingThinking: "different owner" });
	const before = f.raw();
	old.setMessages([pose(), newAnswerResult(key, "quiz", answer)]);
	assert.equal(f.raw(), before);
});

test("a non-DSH client and a managed desktop profile neither consume nor change window storage", t => {
	const f = fixture(t);
	f.storage.set(slot, "{bad");
	assert.equal(f.open(pose(), true).questionDraft(key), undefined);
	delete process.env.LH_RELEASE_PREFIX;
	const model = f.open();
	assert.equal(model.questionDraft(key), undefined);
	model.saveQuestionDraft(key, { readingThinking: "memory" });
	assert.deepEqual(model.questionDraft(key), { readingThinking: "memory" });
	assert.equal(f.raw(), "{bad");
});

test("replaying other cards cannot manufacture a v1 binding or inherit a clear confirmation", async t => {
	const f = fixture(t);
	await f.save();
	const prior = f.current();
	delete prior.card;
	f.storage.set(slot, JSON.stringify(prior));
	const raw = f.raw();
	const model = f.open();
	await f.render(model);
	await f.click("draft-clear");
	for (const message of [swapped(), pose()]) {
		model.setMessages([message]);
		await f.render(model);
		assert.ok(f.button("draft-review"));
		assert.ok(!f.button("draft-clear-confirm"));
		assert.ok(!f.button("draft-apply"));
		assert.equal(f.raw(), raw);
	}
});

test("loading a pending submission preserves its receipt until the matching record arrives", async t => {
	const f = fixture(t);
	const first = await f.save(pose(), false);
	const answer = await f.submit();
	await first.submitAnswer("quiz", key, answer, key);
	const pending = f.raw();
	assert.equal(f.current().submittedAt, answer.answeredAt);
	const replay = f.open();
	await f.render(replay);
	assert.equal(f.raw(), pending);
	replay.setMessages([pose(), newAnswerResult(key, "quiz", { ...answer, answeredAt: "old" })]);
	assert.equal(f.raw(), pending);
	replay.setMessages([pose(), newAnswerResult(key, "quiz", answer)]);
	assert.equal(f.raw(), undefined);
});

const alternate = () => pose(choices, "4+1?", "q2", false, "alternate");

test("two pending calls can trade places without reassigning or overwriting each other's drafts", async t => {
	const f = fixture(t);
	const model = await f.save();
	const first = f.raw();
	model.setMessages([alternate()]);
	assert.equal(model.questionDraft("alternate"), undefined);
	model.saveQuestionDraft("alternate", { readingThinking: "Another explanation" });
	const second = f.raw();
	assert.equal(f.current().key, "alternate");
	model.setMessages([pose()]);
	assert.equal(model.questionDraft(key)?.form?.thinking, "Saved reasoning");
	assert.equal(f.raw(), second);
	const reopened = f.open();
	assert.equal(reopened.questionDraft(key)?.readingThinking, "Before reveal");
	assert.ok([...f.storage.values()].includes(first!));
	reopened.saveQuestionDraft(key, { readingThinking: "Updated" });
	assert.equal(f.current().readingThinking, "Updated");
	assert.equal(f.open(alternate()).questionDraft("alternate")?.readingThinking, "Another explanation");
	assert.deepEqual(f.posts, []);
});

test("displaced legacy draft retains its exact bytes and still requires review after reopening", async t => {
	const f = fixture(t);
	await f.save();
	const legacy = f.current();
	delete legacy.card;
	const bytes = JSON.stringify(legacy, null, 2);
	f.storage.set(slot, bytes);
	f.open(alternate()).saveQuestionDraft("alternate", { readingThinking: "Second answer" });
	const prior = f.open();
	assert.equal(prior.questionDraft(key)?.review?.prior.form?.thinking, "Saved reasoning");
	assert.ok([...f.storage.values()].includes(bytes));
	assert.equal(f.current().key, "alternate");
});

test("a delayed confirmation removes only the displaced submitted revision", async t => {
	const f = fixture(t);
	const first = await f.save(pose(), false);
	const answer = await f.submit();
	await first.submitAnswer("quiz", key, answer, key);
	f.open(alternate()).saveQuestionDraft("alternate", { readingThinking: "Second answer" });
	assert.equal(f.open().questionDraft(key)?.submittedAt, answer.answeredAt);
	first.setMessages([pose(), newAnswerResult(key, "quiz", answer)]);
	assert.equal(f.open().questionDraft(key), undefined);
	assert.equal(f.current().readingThinking, "Second answer");
});

for (const field of ["type", "context", "part"]) test("invalid saved " + field + " marks a draft as damaged and prevents rebinding", async t => {
	const f = fixture(t);
	await f.save();
	const old = f.current();
	old.card[field] = field === "part" ? -1 : { malformed: true };
	const raw = JSON.stringify(old);
	f.storage.set(slot, raw);
	const model = f.open();
	assert.equal(model.questionDraft(key)?.review?.damaged, true);
	assert.equal(model.questionDraft(key)?.review?.previous, undefined);
	assert.equal(f.raw(), raw);
});

test("explicit review after an in-place change replaces only the original saved bytes", async t => {
	const f = fixture(t);
	const model = await f.save(pose(), false);
	const old = f.raw();
	model.setMessages([swapped()]);
	await f.render(model);
	await f.click("draft-apply");
	assert.notEqual(f.raw(), old);
	assert.equal(f.open(swapped()).questionDraft(key)?.review, undefined);
	assert.equal(f.current().form.thinking, "Saved reasoning");
	assert.equal(f.answers.length, 0);
});

test("a returning live question remains editable after a temporary replacement", async t => {
	const f = fixture(t);
	const model = await f.save();
	model.setMessages([swapped()]);
	model.setMessages([pose()]);
	model.saveQuestionDraft(key, { readingThinking: "New text after rollback" });
	assert.equal(f.open().questionDraft(key)?.readingThinking, "New text after rollback");
});

test("detached callbacks cannot restore a superseded revision over the current window", async t => {
	const f = fixture(t);
	const old = await f.save();
	const current = f.open();
	current.saveQuestionDraft(key, { readingThinking: "Fresh text" });
	const bytes = f.raw();
	old.saveQuestionDraft(key, { readingThinking: "Stale" });
	old.saveQuestionDraft(key, { readingThinking: "Even later stale text" });
	assert.equal(f.raw(), bytes);
});

test("keyboard review can inspect both versions and cancel clearing without touching the saved draft", async t => {
	const f = fixture(t, true);
	await f.save();
	const raw = f.raw();
	await f.render(f.open(swapped()));
	const keydown = async (key: string, shiftKey = false) => act(async () => {
		const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key, shiftKey });
		document.activeElement?.dispatchEvent(event);
	});
	const focused = (name: string) => assert.equal(document.activeElement?.getAttribute("data-testid"), name);
	focused("draft-review");
	await keydown("Tab");
	focused("draft-apply");
	await keydown("Tab");
	focused("draft-text");
	await keydown("Tab");
	focused("draft-clear");
	await f.click("draft-clear");
	focused("draft-cancel");
	await keydown("Escape");
	focused("draft-clear");
	await keydown("Tab", true);
	focused("draft-text");
	assert.equal(f.raw(), raw);
	assert.deepEqual(f.answers, []);
});

test("holding Enter to restore does not click a different answer or submit the new form", async t => {
	const f = fixture(t, true);
	await f.save();
	const old = f.current();
	old.form.selected = [old.card.options.findIndex((o: { value: string }) => o.value === "four")];
	f.storage.set(slot, JSON.stringify(old));
	await f.render(f.open(swapped()));
	const enter = (type: string, repeat: boolean) => Object.assign(
		new window.Event(type, { bubbles: true, cancelable: true }), { key: "Enter", code: "Enter", repeat });
	const button = f.button("draft-apply")!;
	button.focus();
	button.dispatchEvent(enter("keydown", false));
	await f.click("draft-apply");
	const option = f.host.querySelector<HTMLElement>('[data-kbdrow][aria-checked="true"]')!;
	assert.ok(option);
	assert.equal(option.getAttribute("data-kbdrow"), "1");
	const repeated = enter("keydown", true);
	option.dispatchEvent(repeated);
	assert.ok(repeated.defaultPrevented);
	assert.deepEqual(f.reader.current!().draft.values, ["four"]);
	assert.deepEqual(f.answers, []);
	option.dispatchEvent(enter("keyup", false));
	// The normal answer row can itself handle Enter and prevent its
	// native default. A new press must reach those keyboard handlers.
	let delivered = false;
	const next = enter("keydown", false);
	document.addEventListener("keydown", e => { delivered = e === next; }, { once: true });
	await act(async () => { option.dispatchEvent(next); });
	assert.equal(delivered, true);
});
