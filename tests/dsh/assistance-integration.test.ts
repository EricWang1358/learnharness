import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { lessonProjection } from "../../dsh-plugin/sync/plugin.mjs";
import type { Submission } from "../../dsh-plugin/sync/schema.mjs";
import { withBook, type Book } from "../../dsh-plugin/sync/store.mjs";
import type { ChatRecord } from "../../src/core/contracts/chat.ts";
import type { RetestItem, RetestPage } from "../../src/core/dsh-workspace.ts";
import { ClassroomSync } from "../../src/server/dsh-classroom-sync.ts";
import { retestRequest } from "../../src/server/dsh-retest.ts";
import { sharedHistory } from "../../src/server/dsh-sync-book.ts";
import { CourseDirectory } from "../../src/server/dsh-workspaces.ts";

const user = (seq: number, content: string) => ({ type: "user/message", seq, time: 1000 + seq, data: { source: { kind: "user" }, content } });
const teacher = (seq: number, content: string) => ({ type: "assistant/message", seq, time: 1000 + seq, data: { message: { content } } });
const opening = user(0, '/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题："算术"');
const original = [opening, teacher(1, "### 随堂题 · 简答\n1+2 等于几？"), user(2, "【作答 #1】\n思路：4"), teacher(3, "### 批改 · 需复习")];
const root = lessonProjection("original", original) as Submission;
const retry = "### 复测题 · 简答\n4+5 等于几？";
const shared = [opening, user(1, "【跨端复测 #" + root.attempts[0]!.id + "】请换题"), teacher(2, retry)];
const cases = [
	{ name: "first answer", prefix: [opening, teacher(1, "### 随堂题 · 简答\n4+5 等于几？")], assisted: true },
	{ name: "local variation", prefix: [...original, user(4, "【复测 #1】"), teacher(5, retry)], assisted: true },
	{ name: "shared variation", prefix: shared, assisted: true },
	{ name: "unit clarification", prefix: shared, assisted: false, ask: "单位是什么？", reply: "米。" },
	{ name: "ambiguous older discussion", prefix: shared, assisted: false, ask: "怎么理解？", reply: "看例子。" },
];

// Reproduce the old v3 publication independently of the reader's proof
// objects. Replaying the same native journal must preserve its identity.
function previous(snap: Submission) {
	const old = structuredClone(snap);
	for (const entry of old.mastery) delete entry.weak;
	for (const item of old.attempts) {
		if (item.grade === "assisted") item.grade = "correct";
		if (item.review) item.review.outcome = "independent";
	}
	for (const { review } of old.reviews ?? []) review.outcome = "independent";
	return old;
}

function classroom(t: TestContext) {
	const temp = fs.realpathSync.native(tmpdir());
	const parent = fs.mkdtempSync(join(temp, "lh-help-sync-"));
	t.after(() => {
		assert.equal(dirname(fs.realpathSync.native(parent)), temp);
		fs.rmSync(parent, { recursive: true, force: true, maxRetries: 5 });
	});
	const folder = join(parent, "work");
	fs.mkdirSync(folder);
	const directory = new CourseDirectory(join(parent, "data"), join(parent, "private"));
	const space = directory.register(folder).id;
	const records = new Map<string, ChatRecord>();
	const chats = {
		listChats: () => [...records.values()],
		getChat: (id: string) => records.get(id) ?? null,
		createChat(title: string) {
			const id = "course" + (records.size + 1);
			const createdAt = new Date().toISOString();
			const record: ChatRecord = { id, title, createdAt, updatedAt: createdAt, messages: [] };
			records.set(id, record);
			return record;
		},
		deleteChat: (id: string) => records.delete(id),
	};
	const book = <T,>(fn: (db: Book) => T) => withBook(folder, fn, directory.syncRoot);
	const list = (status = "pending") => retestRequest(directory, chats, { action: "retest-list", space, status }) as RetestPage;
	return { folder, directory, chats, space, book, list };
}

for (const { name, prefix, assisted, ask, reply } of cases) test("Main imports DSH assistance evidence for " + name, async t => {
	const { folder, directory, chats, space, book, list } = classroom(t);
	const bridge = new ClassroomSync(directory, chats);
	if (prefix === shared) book(b => b.publish(root));
	const n = prefix.at(-1)!.seq;
	const snap = lessonProjection("lesson", [
		...prefix, user(n + 1, "【先问老师 #" + n + "】先别判分\n" + (ask ?? "给一步提示")),
		teacher(n + 2, reply ?? "把 4 拆成 3 和 1。"), user(n + 3, "【作答 #" + n + "】\n把握度：70%\n思路：9"),
		teacher(n + 4, "### 批改 · 正确\n计算正确。"),
	]) as Submission;
	const old = previous(snap);
	const { course } = book(b => b.publishPlugin(old));
	assert.equal((await bridge.refresh()).added, 1);
	const record = chats.listChats()[0]!;
	assert.equal(list().total, 0);
	assert.equal(list("passed").total, n === 1 ? 0 : 1);
	assert.ok(book(b => b.publishPlugin(snap)).hash);
	assert.equal((await bridge.refresh()).added, 0);
	const history = sharedHistory(directory, record.id)!;
	assert.equal(history.mastery.at(-1)?.confidence, 70);
	if (assisted) {
		assert.equal(history.mastery.at(-1)?.weak, true);
		const pending = list();
		assert.equal(pending.total, 1);
		const item = pending.items[0]!;
		if (n === 1) assert.equal(item.reason, "solvedWithHints");
		else assert.equal(item.last?.outcome, "assisted");
		const saved = retestRequest(directory, chats, {
			action: "retest-record", space, ...pending.selectable[0]!, expected: item.last?.time ?? null,
			outcome: "independent", answer: "独立完成",
		}) as RetestItem;
		assert.equal(saved.status, "passed");
		assert.equal(book(b => b.publishPlugin(old)).hash, undefined);
		assert.equal(book(b => b.view(course))?.attempts[0]?.review?.answer, "独立完成");
	} else {
		assert.equal(history.mastery.at(-1)?.weak, undefined);
		assert.equal(history.attempts[0]?.review?.outcome, "independent");
	}
	assert.equal((await new ClassroomSync(directory, chats).refresh()).added, 0);
	assert.equal(list().total, 0);
	assert.equal(list("passed").total, 1);
	assert.deepEqual(record.messages, []);
	assert.deepEqual(fs.readdirSync(folder), []);
});
