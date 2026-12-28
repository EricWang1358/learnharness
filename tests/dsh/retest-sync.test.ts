import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { withBook, workspaceKey, type Book } from "../../dsh-plugin/sync/store.mjs";
import type { Submission } from "../../dsh-plugin/sync/schema.mjs";
import type { ChatRecord } from "../../src/core/contracts/chat.ts";
import type { RetestAttempt, RetestItem, RetestPage } from "../../src/core/dsh-workspace.ts";
import { ClassroomSync } from "../../src/server/dsh-classroom-sync.ts";
import { retestRequest } from "../../src/server/dsh-retest.ts";
import { readRetests } from "../../src/server/dsh-retest-store.ts";
import { CourseDirectory, hashText } from "../../src/server/dsh-workspaces.ts";

function fixture(t: TestContext) {
	const sandbox = fs.realpathSync.native(tmpdir());
	const parent = fs.mkdtempSync(join(sandbox, "lh-review-sync-"));
	t.after(() => {
		assert.equal(dirname(fs.realpathSync.native(parent)), sandbox);
		fs.rmSync(parent, { recursive: true, force: true, maxRetries: 5 });
	});
	const root = join(parent, "work");
	const base = join(parent, "library");
	fs.mkdirSync(root);
	const directory = new CourseDirectory(join(parent, "data"), base);
	const space = directory.register(root).id;
	const course = "empty-shell";
	const records = new Map<string, ChatRecord>();
	const chats = {
		getChat: (id: string) => records.get(id) ?? null,
		listChats: () => [...records.values()],
		createChat(title: string) {
			assert.equal(records.size, 0);
			const createdAt = new Date().toISOString();
			const record: ChatRecord = { id: course, title, createdAt, updatedAt: createdAt, messages: [] };
			records.set(course, record);
			return record;
		},
		deleteChat: (id: string) => records.delete(id),
	};
	const book = <T,>(fn: (b: Book) => T) => withBook(root, fn, base);
	const [first, second] = [hashText("one"), hashText("two")] as const;
	const snap: Submission = {
		source: hashText("plugin/origin"), directory: "DSHLearn/代数", channel: "plugin", title: "代数",
		updated: 10, revision: 1, rows: [], mastery: [],
		attempts: [first, second].map(id => ({ id, question: "示例", grade: "incorrect", time: 10 })),
	};
	const key = book(b => b.publish(snap));
	const bridge = new ClassroomSync(directory, chats);
	assert.equal(bridge.refresh().added, 1);
	const request = (payload: Record<string, unknown>) => retestRequest(directory, chats, { space, ...payload });
	const save = (id: string) => request({ action: "retest-record", course, id, outcome: "independent", expected: null, answer: "完成" }) as RetestItem;
	const passed = () => request({ action: "retest-list", status: "passed" }) as RetestPage;
	const lock = (fn: () => void) => {
		const db = new DatabaseSync(join(base, workspaceKey(root) + ".sqlite"));
		try {
			db.exec("BEGIN IMMEDIATE");
			fn();
		} finally {
			db.close();
		}
	};
	const file = join(directory.folder, "retest-" + hashText(course) + ".json");
	const legacy = (attempts: Record<string, RetestAttempt>) => fs.writeFileSync(file, JSON.stringify({ version: 1, attempts }));
	return { root, course, first, second, save, bridge, book, key, lock, legacy, file, passed, directory, chats, snap };
}

test("a locked library leaves one durable pending review and a single refresh delivers it without a desktop message", t => {
	const { course, first, save, bridge, book, key, lock, file, passed, chats } = fixture(t);
	let recorded: RetestItem;
	lock(() => {
		recorded = save(first);
		assert.equal(recorded.status, "passed");
		assert.equal(recorded.pendingRetests, 1);
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pending, [first]);
		assert.equal(book(b => b.reviews(key)[first]), undefined);
		const blocked = bridge.refresh();
		assert.equal(blocked.pendingRetests[course], 1);
		assert.ok(blocked.unavailable > 0);
	});
	assert.equal(passed().total, 1);
	const recovered = bridge.refresh();
	assert.equal(recovered.unavailable, 0);
	assert.deepEqual(recovered.pendingRetests, {});
	assert.deepEqual(book(b => b.reviews(key)[first]), recorded!.last);
	const version = book(b => b.version(key));
	assert.equal(save(first).pendingRetests, 0);
	assert.equal(bridge.refresh().versions[course], version);
	assert.equal(passed().total, 1);
	assert.deepEqual(chats.getChat(course)?.messages, []);
	assert.deepEqual(book(b => b.view(key)?.channels), ["plugin"]);
});

test("a fresh coordinator replays a pre-upgrade file once and preserves a newer shared result", t => {
	const { course, first, second, legacy, file, directory, chats, book, key } = fixture(t);
	const local: RetestAttempt = { time: 30, outcome: "independent", answer: "本地" };
	const newer: RetestAttempt = { time: 40, outcome: "assisted", answer: "更新" };
	legacy({ [first]: local, [second]: local });
	book(b => b.review(key, second, newer));
	const restart = () => new ClassroomSync(directory, chats).refresh();
	assert.deepEqual(restart().pendingRetests, {});
	assert.deepEqual(book(b => b.reviews(key)), { [first]: local, [second]: newer });
	assert.deepEqual(readRetests(directory, course)[second], newer);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pending, []);
	const offline = new CourseDirectory(dirname(directory.folder));
	assert.equal(readRetests(offline, course)[second], undefined);
	assert.deepEqual(readRetests(offline, course)[first], local);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).attempts[second], local);
	const version = book(b => b.version(key));
	assert.equal(restart().versions[course], version);
});

test("a genuine offline pass supersedes a provisional plugin pass after a restart", t => {
	const { first, course, directory, chats, snap, book, key, save, lock } = fixture(t);
	const old: RetestAttempt = { time: 20, outcome: "independent", answer: "无关题" };
	let real: RetestAttempt;
	lock(() => { real = save(first).last!; });
	book(b => {
		b.publish({ ...snap, revision: 2, attempts: [{ ...snap.attempts[0]!, review: old }, snap.attempts[1]!] });
		const corrected: Submission & { projection: 2 } = { ...snap, revision: 2, projection: 2, attempts: [...snap.attempts,
			{ id: hashText("unrelated"), time: old.time, question: "不同的问题", grade: "correct", answer: old.answer }] };
		b.publish(corrected);
		assert.equal(b.corrections(key)[0]?.action, "pending");
	});
	const fresh = new CourseDirectory(dirname(directory.folder), directory.syncRoot);
	const result = new ClassroomSync(fresh, chats).refresh();
	assert.deepEqual(result.pendingRetests, {});
	assert.deepEqual(book(b => b.reviews(key)[first]), real!);
	assert.deepEqual(book(b => b.corrections(key)), []);
	assert.deepEqual(readRetests(fresh, course)[first], real!);
});

test("an unresolved source stays queued without blocking other questions or creating a foreign review", t => {
	const { first, course, bridge, book, key, legacy, file } = fixture(t);
	const missing = hashText("absent");
	const local: RetestAttempt = { time: 25, outcome: "incorrect", answer: "回答" };
	legacy({ [missing]: local, [first]: local });
	const result = bridge.refresh();
	assert.equal(result.pendingRetests[course], 1);
	assert.ok(result.unavailable > 0);
	assert.deepEqual(book(b => b.reviews(key)), { [first]: local });
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pending, [missing]);
	assert.ok(!JSON.stringify(result).includes(local.answer!));
});

test("repeating a submission after a lost acknowledgement reconciles the existing review without changing its time", t => {
	const { first, save, legacy, file, book, key } = fixture(t);
	const saved = save(first);
	assert.equal(saved.pendingRetests, 0);
	const version = book(b => b.version(key));
	legacy({ [first]: saved.last! });
	assert.deepEqual(save(first), saved);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pending, []);
	assert.equal(book(b => b.version(key)), version);
});

test("a malformed delivery journal is reported and never replaced", t => {
	const { first, file, save, bridge, book, key } = fixture(t);
	const original = JSON.stringify({ version: 1, attempts: {}, pending: [first] });
	fs.writeFileSync(file, original);
	assert.ok(bridge.refresh().unavailable > 0);
	assert.throws(() => save(first), /无法读取本课复测记录/u);
	assert.equal(fs.readFileSync(file, "utf8"), original);
	assert.deepEqual(book(b => b.reviews(key)), {});
});
