import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { ChatRecord } from "../../src/core/contracts/chat.ts";
import type { RetestDetail, RetestItem, RetestPage, RetestRef } from "../../src/core/dsh-workspace.ts";
import { concludedByDismissalPair } from "../../src/core/native-messages.ts";
import { clearRetests } from "../../src/server/dsh-retest-store.ts";
import { coursePhoneRequest, exportRetestQuestions, getRetestBatch, retestCandidates, retestRequest } from "../../src/server/dsh-retest.ts";
import { CourseDirectory, CourseError } from "../../src/server/dsh-workspaces.ts";
import { assistedPractice, cuedCheck, dismissedPractice, incompleteChecks, legacyRecall, pluginCheck } from "../helpers/session-query-fixtures.ts";

function fixture(t: TestContext, ...records: ChatRecord[]) {
	const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "lh-retest-")));
	t.after(() => {
		assert.equal(resolve(root, ".."), fs.realpathSync.native(tmpdir()));
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	});
	const directory = new CourseDirectory(join(root, "data"));
	const space = directory.register(root).id;
	const byId = new Map(records.map(record => [record.id, record]));
	for (const id of byId.keys()) directory.birth(id, "read-only");
	const reads: string[] = [];
	const chats = {
		listChats: () => [...byId.values()],
		getChat(id: string) { reads.push(id); return byId.get(id) ?? null; },
	};
	const request = (body: Record<string, unknown>) => retestRequest(new CourseDirectory(join(root, "data")), chats, { space, ...body });
	const list = (args: Record<string, unknown> = {}) => request({ action: "retest-list", ...args }) as RetestPage;
	const detail = ({ course, id }: RetestItem) => request({ action: "retest-detail", course, id }) as RetestDetail;
	const save = ({ course, id }: RetestItem, args: Record<string, unknown>) =>
		request({ action: "retest-record", course, id, ...args }) as RetestItem;
	const batch = (refs: readonly RetestRef[]) => getRetestBatch(directory, chats, refs, space);
	const candidates = (args: Record<string, unknown> = {}) => retestCandidates(directory, chats, { space, ...args });
	return { byId, root, directory, reads, space, list, detail, save, batch, candidates, chats };
}

const status = (code: number) => (e: unknown) => e instanceof CourseError && e.status === code;
const quizInput = {
	question: "谁在此处等待？", options: [{ label: "甲" }, { label: "乙" }, { label: "丙" }],
	correctAnswer: ["甲", "丙"], multiSelect: true, explanation: "参考解密文",
};
function quiz(i: number, answer: Record<string, unknown>, input: object = quizInput) {
	return [
		{ id: "pose" + i, role: "assistant", timestamp: i * 10, content: [
			{ type: "text", text: "正文" }, { type: "toolCall", id: "repeated", name: "probe", arguments: input }] },
		{ id: "answer" + i, role: "toolResult", timestamp: i * 10 + 1, toolName: "probe", toolCallId: "repeated", isError: false,
			details: { kind: "quiz", questionText: quizInput.question, ...answer } },
	] as unknown as ChatRecord["messages"];
}
function practice(i: number, outcome: string, retest?: boolean, statement = "原题 " + i + "？\nA. 折线\nB. 正弦曲线\n\n请给出理由。") {
	return [
		{ id: "problem" + i, role: "assistant", timestamp: i * 10, content: [{ type: "toolCall", id: "p", name: "problem",
			arguments: { statement, target: [], modelSolution: "图像参考解" } }] },
		{ id: "opened" + i, role: "toolResult", timestamp: i * 10, toolName: "problem", toolCallId: "p", isError: false },
		{ id: "end" + i, role: "assistant", timestamp: i * 10 + 1, content: [{ type: "toolCall", id: "c", name: "conclude",
			arguments: { outcome, verdict: "原判词", retest } }] },
		{ id: "closed" + i, role: "toolResult", timestamp: i * 10 + 2, toolName: "conclude", toolCallId: "c", isError: false },
	] as unknown as ChatRecord["messages"];
}

test("course picker includes correctly answered questions in course order without exporting attempts or changing retests", t => {
	const record = structuredClone(cuedCheck);
	record.messages = [
		...practice(1, "solved", false, "答对的原题\n答案：已存参考答案"),
		...quiz(2, { correct: true, thinking: "个人笔记", readingThinking: "阅读私记", text: "之前作答" }),
		...practice(3, "surrendered"), ...practice(4, "solved").slice(0, 2),
	];
	const original = structuredClone(record);
	const { space, directory, chats, reads, list } = fixture(t, record, pluginCheck);
	const before = list();
	assert.equal(before.items.filter(r => r.course === record.id).length, 1);
	const run = (args: Record<string, unknown> = {}) =>
		coursePhoneRequest(directory, chats, { course: record.id, space, action: "course-phone-list", ...args });
	const rows = run() as { id: string; preview: string; format: string }[];
	assert.equal(rows.length, 3);
	assert.deepEqual(rows.map(r => r.preview), ["答对的原题", quizInput.question, "原题 3？"]);
	assert.equal(rows[1]!.format, "多选题");
	assert.doesNotMatch(JSON.stringify(rows), /笔记|私记|作答|判词|参考|原题 4/);
	assert.deepEqual(run({ course: pluginCheck.id }), []);
	const args = { action: "course-phone-export", ids: rows.toReversed().map(r => r.id), references: true };
	const full = run(args) as { question: string; solution?: string }[];
	assert.deepEqual(full.map(q => q.question.split("\n")[0]), rows.map(r => r.preview));
	assert.match(full[0]!.solution!, /已存参考答案/);
	assert.doesNotMatch(JSON.stringify(full), /笔记|私记|作答|判词|readingThinking|previous|messageId|verdict/);
	const blind = run({ ...args, references: false });
	assert.doesNotMatch(JSON.stringify(blind), /correct|solution|参考|笔记|私记|作答|判词/);
	assert.deepEqual(record, original);
	assert.deepEqual(list(), before);
	assert.throws(() => run({ ...args, ids: [rows[0]!.id, rows[0]!.id] }), status(400));
	assert.throws(() => run({ ...args, ids: Array(201).fill(rows[0]!.id) }), status(400));
	assert.throws(() => run({ ...args, ids: [] }), status(400));
	assert.throws(() => run({ ...args, references: "no" }), status(400));
	reads.length = 0;
	assert.throws(() => run({ space: undefined }), status(400));
	assert.throws(() => run({ space: null }), status(404));
	assert.throws(() => run({ ...args, space: null }), status(404));
	assert.throws(() => run({ course: "../secret" }), status(404));
	assert.deepEqual(reads, []);
	record.messages.splice(0, 4);
	assert.throws(() => run(args), status(409));
});

test("mobile exports resolve only scoped records and project question data in checked order", t => {
	const record = structuredClone(cuedCheck);
	record.messages.push(...quiz(1, { correct: false, thinking: "个人作答" }), ...quiz(2, { correct: false }));
	const { space, directory, chats, list, reads, root } = fixture(t, record);
	const page = list();
	const items = page.selectable.toReversed();
	const get = (data = {}) => exportRetestQuestions(directory, chats, { items, space, ...data });
	reads.length = 0;
	const questions = get();
	assert.deepEqual(reads, [record.id]);
	assert.equal(questions.length, items.length);
	assert.equal(questions[0]!.question, quizInput.question);
	assert.doesNotMatch(JSON.stringify(questions), /个人作答|readingThinking|previous|course|messageId|verdict|missClass/);
	assert.ok(questions.every(q => Object.keys(q).every(k =>
		["kind", "question", "context", "options", "multiple", "correct", "solution"].includes(k))));
	assert.deepEqual(list(), page);
	assert.throws(() => get({ items: [items[0], items[0]] }), status(400));
	assert.throws(() => get({ items: Array(201).fill(items[0]) }), status(400));
	assert.throws(() => get({ items: [] }), status(400));
	assert.throws(() => get({ items: [{ course: "../private", id: items[0]!.id }] }), status(404));
	const another = join(root, "empty");
	fs.mkdirSync(another);
	assert.throws(() => get({ space: directory.register(another).id }), status(404));
});

test("quiz retests use the original shuffled snapshot, exclude clean passes and put explicitly cued passes last", t => {
	const record = structuredClone(cuedCheck);
	const answer = record.messages.find(m => m.id === "msg_teach_answer")!;
	assert.ok(answer.role === "toolResult");
	answer.details = { ...(answer.details as object), correct: false, weakEvidence: true, readingThinking: "看单位是否抵消",
		answers: [{ index: 1, label: "The rates are independent" }] };
	record.messages.push(...quiz(1, { correct: true }), ...quiz(2, { correct: true, weakEvidence: true }),
		...quiz(3, { correct: false, dontKnow: true }), ...quiz(4, { correct: false }), ...quiz(5, { dismissed: true }));
	const before = JSON.stringify(record);
	const { list, detail } = fixture(t, record);
	const page = list();
	assert.deepEqual(page.counts, { pending: 4, skipped: 1, passed: 0 });
	assert.deepEqual(page.items.map(i => i.reason), ["incorrect", "incorrect", "dontKnow", "weakEvidence"]);
	assert.doesNotMatch(JSON.stringify(page), /rates are independent|intermediate units cancel|opaque-fixture|参考解密文/);
	const checked = detail(page.items[0]!);
	assert.equal(checked.messageId, "msg_teach_pose");
	assert.equal(checked.title, record.title);
	assert.deepEqual(checked.options, ["The rates are independent", "The units convert in sequence"]);
	assert.deepEqual(checked.correct, [1]);
	assert.equal(checked.previous, "The rates are independent");
	assert.match(checked.solution!, /intermediate units cancel/);
	assert.match(checked.context!, /nonzero/);
	assert.match(checked.thinking!, /seconds cancel/);
	assert.equal(checked.readingThinking, "看单位是否抵消");
	assert.doesNotMatch(JSON.stringify(checked), /scratchpad|fixture-signature|synthetic summary/);
	const skipped = detail(list({ status: "skipped" }).items[0]!);
	assert.equal(skipped.multiple, true);
	assert.deepEqual(skipped.options, ["甲", "乙", "丙"]);
	assert.deepEqual(skipped.correct, [0, 2]);
	assert.equal(JSON.stringify(record), before);
});

test("practice statements defer an embedded answer without hiding source code or empty blanks", t => {
	const source = "**看这段代码**\n~~~js\nanswer: 42\n~~~\n程序输出什么？\nA. 2\nB. 4";
	const blank = "另一个问题\n答案：____";
	const record = { ...assistedPractice, messages: [
		...practice(1, "surrendered", false, source + "\n\n**参考答案：** B，旧解析"),
		...practice(2, "surrendered", false, blank),
	] };
	const { list, detail } = fixture(t, record);
	const page = list();
	assert.equal(page.items.length, 2);
	assert.equal(list({ query: "旧解析" }).total, 0);
	assert.match(page.items.find(v => v.messageId === "problem1")!.preview, /^看这段代码 /);
	const question = detail(page.items.find(v => v.messageId === "problem1")!);
	assert.equal(question.question, source);
	assert.equal(question.solution, "B，旧解析\n\n图像参考解");
	assert.equal(detail(page.items.find(v => v.messageId === "problem2")!).question, blank);
});

test("ambiguous, invalid and missing keys stay self-assessed; plain prose, open prompts and incomplete calls never supply a grade", t => {
	const options = [{ index: 1, label: "丙" }, { index: 2, label: "甲" }, { index: 3, label: "乙" }];
	const record = { ...legacyRecall, messages: [...legacyRecall.messages,
		...quiz(1, { dontKnow: true, options, correctIndices: [0] }),
		...quiz(2, { dontKnow: true, options, correctIndices: [2, 2] }),
		...quiz(3, { dontKnow: true, options, correctIndices: [1, 2] }),
		...quiz(4, { dontKnow: true, options }),
		...quiz(5, { dontKnow: true, options, explanation: "仅保留的说明" }, {}),
		...quiz(6, { correct: false }).slice(0, 1),
		...quiz(7, { dontKnow: true, options, correctIndices: [2, 3] }),
		...quiz(8, { dontKnow: true, options: [options[0], { index: 2, label: "丙" }], correctIndices: [1] }, {}),
	] };
	const { list, detail, candidates } = fixture(t, record, incompleteChecks);
	const page = list();
	assert.deepEqual(page.counts, { pending: 7, skipped: 1, passed: 0 });
	const check = (pose: string) => detail(page.items.find(row => row.messageId === pose)!);
	assert.equal(check("pose1").correct, undefined);
	assert.equal(check("pose2").correct, undefined);
	assert.deepEqual(check("pose3").correct, [0, 1]);
	assert.deepEqual(check("pose4").correct, [0, 1]);
	const legacy = check("pose5");
	assert.equal(legacy.correct, undefined);
	assert.equal(legacy.solution, "仅保留的说明");
	assert.equal(candidates().find(row => row.id === legacy.id)!.format, undefined);
	assert.equal(check("pose7").correct, undefined, "author's key conflicts with the saved display index");
	assert.equal(check("pose8").correct, undefined, "indistinguishable choices cannot be graded reliably");
	assert.equal(list({ status: "skipped" }).items[0]?.kind, "explain");
});

test("legacy free responses preserve reference, reasoning and question without inferring a grade from the conversation", t => {
	const missed = structuredClone(legacyRecall);
	const answer = missed.messages[2]!;
	assert.ok(answer.role === "toolResult");
	answer.details = { ...(answer.details as object), correct: false };
	const { list, detail } = fixture(t, missed, { ...legacyRecall, id: "ungraded" });
	const page = list();
	assert.equal(page.total, 1);
	assert.equal(list({ query: "简答" }).total, 1);
	const row = detail(page.items[0]!);
	assert.equal(row.reason, "incorrect");
	assert.equal(row.kind, "explain");
	assert.equal(row.messageId, "msg_recall_pose");
	assert.equal(row.correct, undefined);
	assert.match(row.previous!, /I remember multiplying/);
	assert.match(row.thinking!, /Adding seems/);
	assert.match(row.solution!, /Each derivative/);
});

test("practice pairs work with the source question; explicit and temporary skips stay separate from incorrect answers", t => {
	const record = { ...assistedPractice, messages: [...assistedPractice.messages,
		...practice(1, "surrendered"), ...practice(2, "solved", true), ...practice(3, "solved", false),
		...practice(4, "movedOn", true), ...practice(5, "surrendered").slice(0, -1)] };
	const dismissed = { ...dismissedPractice, messages: [...dismissedPractice.messages, ...concludedByDismissalPair("call_problem_skipped")] };
	const { list, detail } = fixture(t, record, dismissed);
	const page = list();
	assert.deepEqual(page.counts, { pending: 3, skipped: 2, passed: 0 });
	assert.deepEqual(page.items.map(i => i.reason), ["solvedWithHints", "retest", "surrendered"]);
	assert.doesNotMatch(JSON.stringify(page), /曲线|参考解|原判词|错因/);
	const first = detail(page.items[0]!);
	assert.equal(first.messageId, "msg_problem");
	assert.match(first.previous!, /rate is 3/);
	assert.match(first.verdict!, /after a cue/);
	assert.match(first.solution!, /rate is 30/);
	assert.equal(first.missClass, "cue");
	assert.equal(first.hint, undefined);
	const old = detail(page.items[1]!);
	assert.match(old.question, /A\. 折线\nB\. 正弦曲线/);
	assert.equal(old.correct, undefined);
	assert.equal(old.previous, undefined);
	assert.equal(old.solution, "图像参考解");
	assert.equal(old.verdict, "原判词");
	assert.equal(list({ query: "原题 1" }).total, 1);
});

test("selection spans all pages of a keyword intersection in list order without exposing answers", t => {
	const record = { ...assistedPractice, title: "AI Agent",
		messages: Array.from({ length: 42 }, (_, i) => practice(i, "surrendered", false, "中等 · 简答题\n请解释第 " + i + " 个场景。")).flat() };
	record.messages.push(...practice(42, "surrendered", false, "简单 · 简答题\n请解释。"),
		...practice(43, "movedOn", false, "中等 · 简答题\n请解释。"));
	const { list, save, batch, candidates, reads } = fixture(t, record);
	const filter = { query: "  简答\t中等  aGeNt　" };
	const first = list(filter);
	const second = list({ ...filter, offset: 30 });
	assert.deepEqual(first.counts, { pending: 42, skipped: 1, passed: 0 });
	assert.equal(first.items.length, 30);
	assert.equal(second.items.length, 12);
	const full = list({ ...filter, limit: 100 });
	const beyond = list({ ...filter, offset: 90 });
	assert.deepEqual([...first.items, ...second.items], full.items);
	assert.deepEqual(list({ ...filter, offset: 40, limit: 1 }).items, full.items.slice(40, 41));
	assert.equal(beyond.offset, 90);
	assert.deepEqual(beyond.items, []);
	assert.deepEqual(beyond.selectable, full.selectable);
	assert.deepEqual(beyond.counts, full.counts);
	assert.doesNotMatch(JSON.stringify(full), /deferredPreview|图像参考解|原判词/);
	const expected = full.items.map(({ course, id }) => ({ course, id }));
	assert.deepEqual(first.selectable, expected);
	assert.deepEqual(second.selectable, expected);
	assert.equal(new Set(first.selectable.map(x => x.id)).size, 42);
	reads.length = 0;
	const pool = candidates({ ...filter, offset: 30, limit: 1, selectable: [], items: [{ preview: "伪造题" }] });
	assert.deepEqual(reads, [record.id]);
	assert.deepEqual(pool.map(({ id, course }) => ({ id, course })), expected);
	assert.ok(pool.every(row => row.format === "简答题"));
	assert.deepEqual(batch(first.selectable).map(x => x.messageId), Array.from({ length: 42 }, (_, i) => "problem" + (41 - i)));
	assert.equal(list({ query: "简单 agent 简答" }).total, 1);
	assert.equal(list({ query: "中等 图像参考解" }).total, 0);
	assert.equal(list({ query: "中等 原判词" }).total, 0);
	save(first.items[0]!, { outcome: "independent" });
	assert.deepEqual(list(filter).selectable, expected.slice(1));
	assert.deepEqual(list({ ...filter, status: "passed" }).selectable, expected.slice(0, 1));
	assert.deepEqual(candidates({ ...filter, status: "passed" }), pool.slice(0, 1));
	assert.deepEqual(candidates(filter), pool.slice(1));
	assert.equal(list({ ...filter, status: "skipped" }).selectable.length, 1);
});

test("paginated retest previews keep desktop word banks and Unicode truncation consistent with details and suggestions", t => {
	const beforeEmoji = "X".repeat(119);
	const source = { ...assistedPractice, messages: [
		...practice(1, "surrendered", false, beforeEmoji + "😀tail"),
		...practice(2, "surrendered", false, "请填写：____\n词库：甲、乙"),
	] };
	const { list, detail, candidates } = fixture(t, source);
	const page = list();
	const previews = page.items.map(({ preview }) => preview);
	assert.equal(previews.length, 2);
	assert.equal(previews[page.items.findIndex(row => row.messageId === "problem1")], beforeEmoji + "…");
	assert.equal(previews[page.items.findIndex(row => row.messageId === "problem2")], "请填写：____");
	assert.deepEqual(page.items.map(row => detail(row).preview), previews);
	assert.deepEqual(candidates().map(row => row.preview), previews);
});

test("AI candidates use only source previews and known formats, never prior attempts, solutions or client input", t => {
	const source = { ...assistedPractice, title: "不应传出的课程名", messages: [
		...practice(1, "surrendered", false, "第 1 题 · 中等·简答题\n如何保存状态？\n答案：旧答案"),
		...practice(2, "surrendered", false, "请讨论。\n再设计一道多选题。"),
		...practice(3, "surrendered", false, "【01卷·单项选择题 第1题】\n下列哪项成立？"),
		...quiz(4, { correct: false, text: "旧作答", thinking: "旧思路", explanation: "旧讲解" }),
	] };
	const { candidates, list, save } = fixture(t, source);
	const first = list().items.find(row => row.messageId === "problem1")!;
	save(first, { outcome: "assisted", answer: "复测历史答案" });
	const pool = candidates({ candidates: [{ id: "forged", preview: "伪造题目" }], refs: [], query: "课程名" });
	assert.deepEqual(pool[0], {
		id: first.id, course: source.id, kind: "practice", time: first.time, format: "简答题",
		preview: "第 1 题 · 中等·简答题 如何保存状态？",
	});
	assert.deepEqual(pool.map(row => row.format), ["简答题", "多选题", "单选题", undefined]);
	assert.deepEqual(Object.keys(pool[3]!).sort(), ["course", "id", "kind", "preview", "time"]);
	assert.doesNotMatch(JSON.stringify(pool), /课程名|伪造|旧答案|旧作答|旧思路|旧讲解|复测历史答案|图像参考解|原判词|参考解密文/);
});

test("format filters use native quiz settings and practice choices or blanks, without guessing difficulty", t => {
	const record = { ...assistedPractice, title: "Agent", messages: [
		...practice(1, "surrendered"),
		...practice(2, "surrendered", false, "以下哪些成立？Select all\nA. 甲\nB. 乙\nC. 丙"),
		...practice(3, "surrendered", false, "请补充 ____。"),
		...quiz(4, { correct: false }),
		...quiz(5, { correct: false }, { ...quizInput, multiSelect: false, correctAnswer: "甲" }),
	] };
	const { list } = fixture(t, record);
	const ids = (query: string) => list({ query }).items.map(item => item.messageId);
	assert.deepEqual(ids("agent 单选"), ["pose5", "problem1"]);
	assert.deepEqual(ids("多选题"), ["pose4", "problem2"]);
	assert.deepEqual(ids("填空"), ["problem3"]);
	assert.deepEqual(ids("中等"), []);
});

test("date range uses inclusive local calendar days of the original attempts, including midnight", t => {
	const day = new Date(2024, 1, 29).getTime();
	const next = new Date(2024, 2, 1).getTime();
	const messages = [day - 1, day, next - 1, next].flatMap((time, i) =>
		practice(i, "surrendered").map(m => ({ ...m, timestamp: time })));
	const { list, save, candidates } = fixture(t, { ...assistedPractice, messages });
	const filter = { from: "2024-02-29", to: "2024-02-29" };
	const today = list(filter);
	assert.deepEqual(today.items.map(row => row.time), [next - 1, day]);
	assert.deepEqual(candidates(filter).map(row => row.time), [next - 1, day]);
	assert.equal(today.selectable.length, 2);
	assert.equal(list({ from: filter.from }).total, 3);
	assert.equal(list({ to: filter.to }).total, 3);
	assert.equal(list({ from: "", to: "" }).total, 4);
	save(today.items[0]!, { outcome: "independent" });
	assert.deepEqual(list(filter).counts, { pending: 1, passed: 1, skipped: 0 });
	for (const bad of [{ from: "2025-02-29" }, { to: "2024-2-29" }, { to: 0 }, { from: "2024-03-01", to: filter.to }]) {
		assert.throws(() => list(bad), status(400));
		assert.throws(() => candidates(bad), status(400));
	}
});

test("batch loading reads each selected course once, preserves interleaved order and rejects invalid selections", t => {
	const source = { ...assistedPractice, id: "source", messages: [...practice(1, "surrendered"), ...practice(2, "surrendered")] };
	const other = { ...cuedCheck, id: "other", messages: quiz(3, { correct: false }) };
	const snapshot = JSON.stringify([source, other]);
	const { list, batch, reads } = fixture(t, source, other, { ...source, id: "unselected" });
	const all = list().selectable;
	const refs = [all.findLast(ref => ref.course === source.id)!, all.find(ref => ref.course === other.id)!, all.find(ref => ref.course === source.id)!];
	reads.length = 0;
	const rows = batch(refs);
	assert.deepEqual(reads, ["source", "other"]);
	assert.deepEqual(rows.map(row => row.messageId), ["problem1", "pose3", "problem2"]);
	assert.deepEqual(rows[1]!.options, ["甲", "乙", "丙"]);
	assert.equal(rows[0]!.question, "原题 1？\nA. 折线\nB. 正弦曲线\n\n请给出理由。");
	assert.equal(JSON.stringify([source, other]), snapshot);
	assert.throws(() => batch([]), status(400));
	assert.throws(() => batch([refs[0]!, refs[0]!]), status(400));
	assert.throws(() => batch([{ ...refs[0]!, id: "bogus" }]), status(404));
	assert.throws(() => batch([{ ...refs[0]!, course: other.id }]), status(404));
	source.messages = source.messages.slice(0, 4);
	assert.throws(() => batch(refs), status(404));
});

test("mistakes from derived practice sessions do not duplicate the original questions", t => {
	const source = { ...assistedPractice, id: "source", messages: practice(1, "surrendered") };
	const copy = { ...source, id: "derived" };
	const { list, batch, detail, save, directory, reads } = fixture(t, source, copy);
	const prior = list();
	const original = prior.selectable.find(ref => ref.course === source.id)!;
	const derived = prior.items.find(row => row.course === copy.id)!;
	directory.edit(index => { index.courses[copy.id]!.retestBatch = { order: "list", items: [original] }; });
	reads.length = 0;
	assert.deepEqual(list().selectable, [original]);
	assert.deepEqual(list({ space: null }).selectable, [original]);
	assert.throws(() => detail(derived), status(404));
	assert.throws(() => save(derived, { outcome: "independent" }), status(404));
	assert.throws(() => batch([derived]), status(404));
	assert.deepEqual(reads, [source.id, source.id]);
});

test("pagination uses question instances across repeated tool IDs, with workspace checks on list, detail and save", t => {
	const record = { ...cuedCheck, id: "first", messages: Array.from({ length: 38 }, (_, i) => quiz(i, { correct: false })).flat() };
	const other = { ...record, id: "second" };
	const { list, detail, save, batch, candidates, directory, byId, reads, root } = fixture(t, record);
	const nextFolder = join(root, "other");
	fs.mkdirSync(nextFolder);
	const otherSpace = directory.register(nextFolder).id;
	directory.birth(other.id, "read-only");
	byId.set(other.id, other);
	const first = list();
	assert.deepEqual(reads, [record.id]);
	assert.equal(first.total, 38);
	assert.equal(first.items.length, 30);
	const second = list({ offset: 30 });
	assert.equal(second.items.length, 8);
	assert.equal(new Set([...first.items, ...second.items].map(x => x.id)).size, 38);
	assert.equal(list({ query: "lesson", space: null }).total, 76);
	const a = first.items[0]!;
	const b = list({ space: otherSpace }).items[0]!;
	assert.notEqual(a.id, b.id);
	assert.deepEqual(candidates({ items: [b], selectable: [b] }).map(row => row.id), first.selectable.map(ref => ref.id));
	assert.throws(() => candidates({ space: "gone" }), status(409));
	reads.length = 0;
	assert.throws(() => batch([a, b]), status(404));
	assert.deepEqual(reads, []);
	assert.throws(() => detail(b), status(404));
	assert.throws(() => save(b, { outcome: "independent" }), status(404));
	assert.throws(() => detail({ ...a, id: b.id }), status(404));
	assert.throws(() => list({ space: "gone" }), status(409));
	assert.throws(() => list({ limit: 101 }), status(400));
	assert.throws(() => list({ status: "oops" }), status(400));
	assert.throws(() => list({ offset: -1 }), status(400));
	assert.throws(() => save(a, { outcome: "correct" }), status(400));
	assert.throws(() => save(a, { outcome: "independent", answer: "A".repeat(32001) }), status(400));
	save(a, { outcome: "independent" });
	assert.equal(list({ space: otherSpace }).counts.passed, 0);
	record.messages = record.messages.slice(0, -2);
	assert.throws(() => detail(a), status(404));
	assert.throws(() => save(a, { outcome: "incorrect" }), status(404));
	assert.equal(list().counts.passed, 0);
	byId.delete(record.id);
	assert.throws(() => detail(first.items[1]!), status(404));
	assert.equal(list().total, 0);
});

test("retry state survives restart, keeps original answers immutable and cannot regress on stale submits", t => {
	const record = structuredClone(dismissedPractice);
	const before = JSON.stringify(record);
	const { list, detail, save, directory } = fixture(t, record);
	const row = list({ status: "skipped" }).items[0]!;
	const submission = { expected: null, outcome: "incorrect", answer: "my new answer" };
	const result = save(row, submission);
	assert.equal(result.status, "pending");
	assert.equal(result.last?.answer, submission.answer);
	assert.equal(list().items[0]?.last?.answer, undefined);
	assert.deepEqual(save(row, submission), result);
	assert.throws(() => save(row, { ...submission, answer: "concurrent answer" }), status(409));
	assert.doesNotMatch(JSON.stringify(list()), /my new answer/);
	assert.equal(detail(row).last?.answer, submission.answer);
	const again = save(row, { expected: result.last!.time, outcome: "skipped" });
	assert.equal(again.status, "skipped");
	const assisted = save(row, { expected: again.last!.time, outcome: "assisted" });
	assert.equal(assisted.status, "pending");
	const final = { expected: assisted.last!.time, outcome: "independent", answer: "done" };
	const passed = save(row, final);
	assert.deepEqual(save(row, final), passed);
	assert.equal(passed.status, "passed");
	assert.throws(() => save(row, submission), status(409));
	assert.throws(() => save(row, { outcome: "incorrect" }), status(409));
	assert.deepEqual(list().counts, { pending: 0, passed: 1, skipped: 0 });
	assert.equal(detail(row).last?.answer, "done");
	assert.equal(JSON.stringify(record), before);
	clearRetests(directory, record.id);
	assert.equal(detail(row).last, undefined);
	assert.deepEqual(list().counts, { pending: 0, passed: 0, skipped: 1 });
});

test("only learner-dismissed plugin prompts offer a source link and no private payload", t => {
	const [pose, answer] = pluginCheck.messages;
	assert.ok(pose && answer?.role === "toolResult" && answer.lhQuestionOccurrence);
	const occurrence = { ...answer.lhQuestionOccurrence };
	const create = (reason: string): ChatRecord => ({ ...pluginCheck, id: reason, messages: [pose, { ...answer, details: {
		kind: "plugin-question-cancelled", questionId: "diagram-question", occurrence, reason,
	} }] });
	const { list, detail, batch, candidates } = fixture(t, pluginCheck, create("dismissed"), create("incompatible"));
	const page = list({ status: "skipped" });
	assert.deepEqual(page.counts, { pending: 0, passed: 0, skipped: 1 });
	assert.equal(page.items[0]?.kind, "plugin");
	assert.deepEqual(page.selectable, []);
	assert.deepEqual(candidates({ status: "skipped" }), []);
	assert.throws(() => batch(page.items), status(400));
	assert.doesNotMatch(JSON.stringify(detail(page.items[0]!)), /Internal|opaque|unrevealed/);
});
