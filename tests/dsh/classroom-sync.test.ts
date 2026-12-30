import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ChatRecord } from "../../src/core/contracts/chat.ts";
import type { RetestDetail, RetestPage } from "../../src/core/dsh-workspace.ts";
import { ClassroomSync } from "../../src/server/dsh-classroom-sync.ts";
import { getRetestBatch, retestCandidates, retestRequest } from "../../src/server/dsh-retest.ts";
import { CourseDirectory } from "../../src/server/dsh-workspaces.ts";
import { desktopSource, sharedHistory } from "../../src/server/dsh-sync-book.ts";
import { desktopProjection, desktopSearchTarget } from "../../src/server/dsh-sync-projection.ts";
import { exerciseVersion, withBook, type Book } from "../../dsh-plugin/sync/store.mjs";
import { lessonProjection } from "../../dsh-plugin/sync/plugin.mjs";
import { teacherContext } from "../../dsh-plugin/sync/context.mjs";
import type { Submission } from "../../dsh-plugin/sync/schema.mjs";
import { assistedPractice, cuedCheck } from "../helpers/session-query-fixtures.ts";

const opening = '/learnharness 续学\n课程名："微积分"\n课程目录："DSHLearn/微积分"\n本次主题："复合函数"';
test("desktop search verifies the saved text and returns to the question for submitted answers", () => {
	const projection = desktopProjection(cuedCheck, "DSHLearn/微积分")!;
	const question = projection.rows.find(r => r.tag === "question")!;
	const answer = projection.rows.find(r => r.tag === "answer")!;
	const target = desktopSearchTarget(cuedCheck, question);
	assert.ok(target?.messageId && target.course === cuedCheck.id);
	assert.deepEqual(desktopSearchTarget(cuedCheck, answer), target);
	assert.equal(desktopSearchTarget(cuedCheck, { ...answer, text: "changed" }), undefined);
	assert.equal(desktopSearchTarget(assistedPractice, answer), undefined);
});
const user = (seq: number, text: string) => ({ seq, time: 100 + seq, type: "user/message", data: { source: { kind: "user" }, content: text } });
const teacher = (seq: number, text: string) => ({ seq, time: 100 + seq, type: "assistant/message", data: { message: { content: [{ type: "text", text }] } } });
const plugin = () => lessonProjection("plugin-test", [
	user(0, opening),
	teacher(1, "### 学习计划\n- [x] 复合\n- [ ] 求导\n### 学习进度\n已完成复合\n### 随堂题 · 单选\n先求哪一层？\nA. 外层\nB. 内层"),
	user(2, "【作答 #1】\n选择：B. 内层\n把握度：90%\n思路：对内层求导"),
	teacher(3, "### 批改 · 需复习\n先看外层的导数。"),
]) as Submission;

function fixture(t: TestContext, initial: ChatRecord[] = []) {
	const temp = fs.realpathSync.native(tmpdir());
	const parent = fs.mkdtempSync(join(temp, "lh-sync-"));
	t.after(() => {
		assert.equal(dirname(fs.realpathSync.native(parent)), temp);
		fs.rmSync(parent, { recursive: true, force: true, maxRetries: 5 });
	});
	const root = join(parent, "work");
	fs.mkdirSync(root);
	const directory = new CourseDirectory(join(parent, "data"), join(parent, "private"));
	const space = directory.register(root).id;
	for (const record of initial) directory.birth(record.id, "read-only");
	const byId = new Map(initial.map(row => [row.id, structuredClone(row)]));
	const chats = {
		listChats: () => Array.from(byId.values()),
		getChat: (id: string) => byId.get(id) ?? null,
		createChat(title: string, kind?: "practice"): ChatRecord {
			const id = "course" + (byId.size + 1);
			const createdAt = new Date().toISOString();
			const record = { id, title, createdAt, updatedAt: createdAt, kind, messages: [] };
			byId.set(id, record);
			return record;
		},
		deleteChat: (id: string) => byId.delete(id),
	};
	const bridge = new ClassroomSync(directory, chats);
	const book = <T,>(fn: (db: Book) => T) => withBook(root, fn, directory.syncRoot);
	const list = (status = "pending") => retestRequest(directory, chats, { action: "retest-list", space, status }) as RetestPage;
	return { root, directory, space, byId, chats, bridge, book, list };
}

test("Plugin to desktop: empty native shell, study plan and AI-selectable retake preserve the original evidence", async t => {
	const { root, directory, space, byId, chats, bridge, book, list } = fixture(t);
	const snap = plugin();
	const id = book(b => b.publish(snap));
	assert.equal((await bridge.refresh()).added, 1);
	assert.equal((await bridge.refresh()).added, 0);
	assert.equal(byId.size, 1);
	const [course, record] = Array.from(byId)[0]!;
	assert.deepEqual(record.messages, []);
	assert.equal(directory.read().courses[course]?.permission, "read-only");
	const history = sharedHistory(directory, course)!;
	assert.equal(history.attempts[0]?.confidence, 90);
	assert.equal(history.plan?.nodes[1]?.status, "current");
	assert.equal(history.mastery[0]?.correct, false);
	assert.match(teacherContext(history), /已完成复合/u);
	const ref = list().selectable[0]!;
	const legacy = { id: snap.attempts[0]!.id, course };
	const questionVersion = exerciseVersion(snap.attempts[0]!);
	assert.deepEqual(ref, { ...legacy, questionVersion });
	const candidates = retestCandidates(directory, chats, { space, query: "单选题" });
	assert.equal(candidates[0]?.id, ref.id);
	assert.equal(candidates[0]?.questionVersion, questionVersion);
	const [detail] = getRetestBatch(directory, chats, [ref], space);
	assert.equal(detail?.questionVersion, questionVersion);
	assert.deepEqual(getRetestBatch(directory, chats, [legacy], space), [detail], "older clients can still resolve the original");
	assert.deepEqual(detail?.options, ["外层", "内层"]);
	assert.match(detail!.previous!, /对内层求导/u);
	assert.match(detail!.verdict!, /先看外层/u);
	assert.equal(detail?.correct, undefined);
	const open = () => retestRequest(directory, chats, { action: "retest-detail", space, ...ref }) as RetestDetail;
	assert.equal(open().question, "先求哪一层？");
	assert.deepEqual(retestRequest(directory, chats, { action: "retest-detail", space, ...legacy }), open());
	retestRequest(directory, chats, { action: "retest-record", ...ref, space, expected: null, outcome: "independent", answer: "外层" });
	assert.equal(list().total, 0);
	assert.equal(list("passed").total, 1);
	assert.equal(list("passed").items[0]?.last?.answer, undefined, "list responses never expose review answers");
	assert.equal(book(b => b.view(id)?.attempts[0]?.review?.outcome), "independent");
	assert.equal((await bridge.refresh()).added, 0);
	assert.deepEqual(fs.readdirSync(root), []);
	assert.deepEqual(record.messages, []);
	byId.delete(course);
	assert.equal((await bridge.refresh()).added, 0, "A local deletion must not be re-created every poll");
});

test("The same notebook links both origins, cross-client retest is reflected, and names alone never merge lessons", async t => {
	const { root, directory, space, byId, bridge, book, list } = fixture(t, [cuedCheck, assistedPractice]);
	const submitted = byId.get(cuedCheck.id)!.messages.find(m => m.id === "msg_teach_answer")!;
	assert.equal(submitted.role, "toolResult");
	Object.assign(submitted.details as object, { correct: false, answers: [{ index: 1, label: "The rates are independent" }] });
	const folder = join(root, "DSHLearn", "微积分");
	fs.mkdirSync(folder, { recursive: true });
	const file = join(folder, "课堂笔记.md");
	const original = "<!-- DSHLearn:begin -->\n手写笔记\n<!-- DSHLearn:end -->";
	fs.writeFileSync(file, original);
	directory.edit(index => { index.courses[cuedCheck.id]!.folder = "微积分"; });
	const previous = structuredClone(byId);
	const first = await bridge.refresh();
	assert.equal(first.added, 0);
	assert.equal(first.unavailable, 0);
	const id = book(b => b.bySource(desktopSource(cuedCheck.id)))!;
	const local = book(b => b.view(id))!;
	assert.equal(local.channels.includes("notes"), true);
	assert.ok(local.rows.some(r => r.tag === "question"));
	assert.ok(local.rows.some(r => r.tag === "answer"));
	assert.equal(book(b => b.list()).length, 2);
	assert.ok(book(b => b.list()).some(c => c.kind === "practice"));
	const native = list().items.find(r => r.course === cuedCheck.id)!;
	assert.ok(native);
	const snap = plugin();
	assert.equal(book(b => b.publish(snap)), id);
	assert.equal((await bridge.refresh()).added, 0);
	assert.ok(sharedHistory(directory, cuedCheck.id)?.rows.every(r => r.channel !== "desktop"));
	book(b => b.review(id, native.id, { time: Date.now(), outcome: "independent" }, null));
	assert.equal(list("passed").items[0]?.id, native.id);
	assert.ok(list().items.some(r => r.id === snap.attempts[0]?.id));
	assert.equal((await bridge.refresh()).added, 0);
	assert.deepEqual(byId, previous);
	assert.equal(fs.readFileSync(file, "utf8"), original);
	assert.deepEqual(fs.readdirSync(folder), ["课堂笔记.md"]);
	const second = join(root, "..", "second");
	fs.mkdirSync(second);
	const alternate = directory.register(second);
	assert.notEqual(alternate.id, space);
	assert.equal(withBook(second, b => b.byPath(snap.directory), directory.syncRoot), undefined);
});

test("Hidden reasoning, drafts, untrusted native fields and pending side messages are absent from the private export", () => {
	const record = structuredClone(cuedCheck);
	record.messages.unshift({ role: "assistant", id: "prior", timestamp: 42, content: [
		{ type: "text", text: "可见内容" }, { type: "thinking", thinking: "HIDDEN" },
	] } as ChatRecord["messages"][number]);
	record.sideChats = [{ id: "s", open: true, createdAt: record.createdAt, anchor: { messageId: "prior", partId: "a", blockIndex: 0, blockText: "可见内容" },
		messages: [{ role: "user", id: "visible", text: "插问", at: record.createdAt },
			{ role: "assistant", id: "pending", text: "DRAFT", at: record.createdAt, pending: true }] }];
	const result = desktopProjection(record, "DSHLearn/微积分", {}, [
		{ id: "ask1", owner: "unused", request: "侧问", status: "completed", time: 90, parts: [
			{ type: "thinking", thinking: "PRIVATE" }, { type: "text", text: "可见回答" },
		] },
	]);
	assert.ok(result);
	const body = JSON.stringify(result);
	for (const item of ["可见内容", "插问", "侧问", "可见回答"]) assert.ok(body.includes(item));
	assert.doesNotMatch(body, /HIDDEN|DRAFT|PRIVATE|toolCallId|imageSnapshots|provider|usage/u);
});

test("An old managed note is readable without DSH, while arbitrary folders and other roots remain unbound", async t => {
	const { root, bridge, directory, byId, book } = fixture(t);
	const files = ["课程", "随手记"];
	for (const folder of files) {
		const dir = join(root, "DSHLearn", folder);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(join(dir, "课堂笔记.md"), folder === files[0] ? "<!-- DSHLearn:begin -->\n重点\n<!-- DSHLearn:end -->" : "不应同步");
	}
	assert.equal((await bridge.refresh()).added, 1);
	assert.equal(book(b => b.list()).length, 1);
	const course = Array.from(byId.keys())[0]!;
	assert.equal(sharedHistory(directory, course)?.rows[0]?.tag, "note");
	assert.equal((await bridge.refresh()).added, 0);
	assert.equal(directory.read().courses[course]?.notes, false);
	assert.deepEqual(fs.readdirSync(join(root, "DSHLearn", "课程")), ["课堂笔记.md"]);
});

test("desktop refresh reconciles older and equal-time files across restart without a new course or writes to the workspace", async t => {
	const { root, bridge, directory, byId, chats } = fixture(t);
	const where = join(root, "DSHLearn", "数学");
	fs.mkdirSync(where, { recursive: true });
	const note = join(where, "课堂笔记.md");
	const progress = join(where, "学习进度.md");
	const update = (file: string, text: string, stamp: number) => {
		fs.writeFileSync(file, text);
		fs.utimesSync(file, stamp, stamp);
	};
	const header = "<!-- learnharness:course:v1 -->\n### 学习进度\n";
	update(note, "原始笔记", 100);
	update(progress, header + "原始进度", 200);
	const initial = await bridge.refresh();
	const course = [...byId.keys()][0]!;
	assert.equal(initial.added, 1);
	update(progress, header + "恢复的进度", 50);
	const second = await new ClassroomSync(directory, chats).refresh();
	assert.notEqual(second.versions[course], initial.versions[course]);
	assert.equal(sharedHistory(directory, course)?.progress, "恢复的进度");
	assert.deepEqual(sharedHistory(directory, course)?.noteRecovery, { progress: "older" });
	update(note, "同一时间的新笔记", 100);
	const next = await bridge.refresh();
	const view = sharedHistory(directory, course)!;
	assert.equal(view.rows[0]?.text, "同一时间的新笔记");
	assert.deepEqual(view.noteRecovery, { note: "same", progress: "older" });
	assert.equal(next.versions[course], view.version);
	assert.deepEqual((await new ClassroomSync(directory, chats).refresh()).versions, next.versions);
	assert.equal(byId.size, 1);
	assert.equal(fs.readFileSync(progress, "utf8"), header + "恢复的进度");
	assert.equal(fs.statSync(progress).mtimeMs, 50_000);
	assert.deepEqual(fs.readdirSync(where).sort(), ["学习进度.md", "课堂笔记.md"].sort());
});

test("an unreadable source is partial, keeps its prior view and does not block a healthy notebook", async t => {
	const { root, bridge, directory, byId } = fixture(t);
	const add = (name: string) => {
		const dir = join(root, "DSHLearn", name);
		fs.mkdirSync(dir, { recursive: true });
		const file = join(dir, "课堂笔记.md");
		fs.writeFileSync(file, "<!-- DSHLearn:begin -->\n" + name + "\n<!-- DSHLearn:end -->");
		return file;
	};
	const old = add("数学");
	assert.equal((await bridge.refresh()).added, 1);
	const course = [...byId.keys()][0]!;
	fs.writeFileSync(old, Buffer.from([0xff]));
	add("物理");
	const partial = await bridge.refresh();
	assert.equal(partial.unavailable, 1);
	assert.equal(partial.added, 1);
	assert.equal(sharedHistory(directory, course)?.rows[0]?.text, "数学");
	add("数学");
	assert.equal((await bridge.refresh()).unavailable, 0);
	assert.equal(byId.size, 2);
});

function desktopQuiz() {
	const record = structuredClone(cuedCheck);
	const pose = record.messages.find(m => m.id === "msg_teach_pose")!;
	assert.equal(pose.role, "assistant");
	const call = pose.content[0]!;
	assert.equal(call.type, "toolCall");
	const result = record.messages.find(m => m.id === "msg_teach_answer")!;
	assert.equal(result.role, "toolResult");
	return { record, call, saved: result.details as Record<string, unknown> };
}

test("desktop restart repairs a same-revision single-select projection and preserves the displayed options and attempt", async t => {
	const { record, call, saved } = desktopQuiz();
	// A multi-select card can have just one correct option. 'check' is the
	// teaching phase, and the learner did not choose any option.
	call.arguments.multiSelect = true;
	Object.assign(saved, { dontKnow: true, answers: [], correct: undefined, optionOrder: undefined });
	const { directory, chats, bridge, book } = fixture(t, [record]);
	directory.edit(index => { index.courses[record.id]!.folder = "微积分"; });
	const old = desktopProjection(record, "DSHLearn/微积分")!;
	const attempt = old.attempts[0]!;
	attempt.multiple = false;
	const id = book(db => db.publish(old));
	const before = book(db => db.view(id))!;
	assert.equal(before.attempts[0]?.multiple, false);
	assert.equal((await bridge.refresh()).unavailable, 0);
	const repaired = book(db => db.view(id))!;
	assert.notEqual(repaired.version, before.version);
	assert.equal(repaired.attempts.length, 1);
	assert.equal(repaired.attempts[0]?.id, attempt.id);
	assert.equal(repaired.attempts[0]?.multiple, true);
	const selected = JSON.parse(teacherContext(repaired, attempt.id).split("\n").at(-1)!).本轮选中复测题;
	assert.deepEqual(selected, [attempt.question, attempt.context, attempt.topic, {
		题型: "多选", 选项: ["The rates are independent", "The units convert in sequence"],
	}]);
	assert.equal((await new ClassroomSync(directory, chats).refresh()).unavailable, 0);
	assert.equal(book(db => db.view(id))!.version, repaired.version);
});

test("desktop quiz mode uses validated authoring or display keys, never a learner's selected answers", () => {
	const { record, call, saved } = desktopQuiz();
	const read = () => desktopProjection(record, "DSHLearn/微积分")!.attempts[0]!;
	saved.answers = saved.options;
	assert.equal(read().multiple, false);
	call.arguments = {};
	assert.equal(read().multiple, undefined, "one correct option alone does not prove single-select");
	saved.correctIndices = [1, 2];
	assert.equal(read().multiple, true);
	for (const indices of [[1, 1], [1, 3], []]) {
		saved.correctIndices = indices;
		assert.equal(read().multiple, undefined);
	}
	assert.equal(desktopProjection(assistedPractice, "DSHLearn/微积分")!.attempts[0]?.multiple, undefined);
});

test("desktop refresh counts an interrupted progress restore only for a registered pair", async t => {
	const { root, bridge, directory, byId, chats } = fixture(t);
	const where = join(root, "DSHLearn", "数学");
	const other = join(root, "DSHLearn", "随笔");
	for (const folder of [where, other]) {
		fs.mkdirSync(folder, { recursive: true });
		fs.writeFileSync(join(folder, "课堂笔记.md"), "普通笔记");
	}
	const progress = join(where, "学习进度.md");
	const header = "<!-- learnharness:course:v1 -->\n### 学习进度\n";
	fs.writeFileSync(progress, header + "原进度");
	const first = await bridge.refresh();
	assert.equal(first.added, 1);
	assert.equal(first.unavailable, 0);
	const course = [...byId.keys()][0]!;
	fs.unlinkSync(progress);
	const partial = await new ClassroomSync(directory, chats).refresh();
	assert.equal(partial.unavailable, 1);
	assert.deepEqual(partial.versions, first.versions);
	assert.equal(sharedHistory(directory, course)?.progress, "原进度");
	fs.writeFileSync(progress, header + "已补齐");
	assert.equal((await bridge.refresh()).unavailable, 0);
	assert.equal(sharedHistory(directory, course)?.progress, "已补齐");
	assert.equal(byId.size, 1);
});
