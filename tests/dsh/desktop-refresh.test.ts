import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { withBook, workspaceKey, type Book } from "../../dsh-plugin/sync/store.mjs";
import type { Submission } from "../../dsh-plugin/sync/schema.mjs";
import { lessonProjection } from "../../dsh-plugin/sync/plugin.mjs";
import type { ChatRecord } from "../../src/core/contracts/chat.ts";
import { ClassroomSync } from "../../src/server/dsh-classroom-sync.ts";
import { desktopProjection } from "../../src/server/dsh-sync-projection.ts";
import { CourseDirectory } from "../../src/server/dsh-workspaces.ts";
import { cuedCheck } from "../helpers/session-query-fixtures.ts";

const address = "DSHLearn/代数";
const course = "local";
const record = (text: string) => {
	const copy = structuredClone(cuedCheck);
	copy.id = course;
	copy.title = "代数";
	const first = copy.messages[0]!;
	assert.equal(first.role, "user");
	first.content = text;
	return copy;
};

function fixture(t: TestContext) {
	const base = fs.realpathSync.native(tmpdir());
	const parent = fs.mkdtempSync(join(base, "lh-desktop-refresh-"));
	t.after(() => {
		assert.equal(dirname(fs.realpathSync.native(parent)), base);
		fs.rmSync(parent, { recursive: true, force: true, maxRetries: 5 });
	});
	const root = join(parent, "workspace");
	const data = join(parent, "data");
	fs.mkdirSync(join(root, address), { recursive: true });
	fs.mkdirSync(join(data, "chats"), { recursive: true });
	fs.writeFileSync(join(root, address, "课堂笔记.md"), "<!-- DSHLearn:begin -->\n手写笔记\n<!-- DSHLearn:end -->");
	fs.writeFileSync(join(root, address, "学习进度.md"), "<!-- learnharness:course:v1 -->\n### 学习进度\n合并同类项");
	const directory = new CourseDirectory(data, join(parent, "library"));
	directory.register(root);
	const file = join(data, "chats", course + ".json");
	const write = (text: string) => {
		fs.writeFileSync(file, JSON.stringify(record(text)));
		fs.utimesSync(file, 1700000000, 1700000000);
	};
	const chats = {
		created: 0, reads: 0, afterRead: undefined as (() => void) | undefined,
		getChat(id: string): ChatRecord {
			assert.equal(id, course);
			this.reads++;
			const saved = JSON.parse(fs.readFileSync(file, "utf8")) as ChatRecord;
			this.afterRead?.();
			return saved;
		},
		createChat(title: string, kind?: "practice"): ChatRecord {
			this.created++;
			const createdAt = new Date().toISOString();
			const saved = { id: course, title, kind, messages: [], createdAt, updatedAt: createdAt };
			fs.writeFileSync(file, JSON.stringify(saved), { flag: "wx" });
			return saved;
		},
		deleteChat: (): boolean => assert.fail("unexpected rollback"),
	};
	const bridge = new ClassroomSync(directory, chats);
	const book = <T,>(fn: (b: Book) => T) => withBook(root, fn, directory.syncRoot);
	const history = () => book(b => b.view(b.byPath(address)!)!);
	const learner = () => history().rows.find(row => row.channel === "desktop" && row.who === "user")?.text;
	return { directory, root, chats, file, write, bridge, book, learner, history };
}

test("overlapping desktop refreshes import just one read-only shell and notice its first native turn", async t => {
	const { bridge, directory, chats, book, history, learner, write } = fixture(t);
	const lesson = lessonProjection("plugin", [{
		seq: 0, time: 100, type: "user/message", data: {
			source: { kind: "user" }, content: '/learnharness 续学\n课程名："代数"\n课程目录："DSHLearn/代数"\n本次主题："数学"',
		},
	}]) as Submission;
	const id = book(b => b.publish(lesson));
	assert.equal((await bridge.refresh(true)).added, 0);
	assert.equal(chats.created, 0);
	const peer = new ClassroomSync(directory, chats);
	const results = await Promise.all([bridge.refresh(), bridge.refresh(), peer.refresh(), bridge.refresh(true)]);
	assert.ok(results.every(result => result.unavailable === 0));
	assert.equal(results.reduce((n, result) => n + result.added, 0), 1);
	assert.equal(results[3]!.added, 0);
	const courses = directory.read().courses;
	assert.deepEqual(Object.keys(courses), [course]);
	assert.equal(courses[course]?.syncId, id);
	assert.equal(courses[course]?.folder, "代数");
	assert.equal(courses[course]?.permission, "read-only");
	assert.deepEqual(chats.getChat(course).messages, []);
	assert.ok(!history().rows.some(row => row.channel === "desktop"));
	write("alpha");
	assert.equal((await bridge.refresh()).unavailable, 0);
	assert.equal(learner(), "alpha");
	assert.equal(chats.created, 1);
	assert.equal(history().attempts.length, 1);
});

async function seeded(t: TestContext) {
	const f = fixture(t);
	f.directory.birth(course, "read-only");
	f.directory.edit(index => { index.courses[course]!.folder = "代数"; });
	f.write("alpha");
	assert.equal((await f.bridge.refresh()).unavailable, 0);
	assert.equal(f.learner(), "alpha");
	return f;
}

test("busy desktop publications return immediately and recover the latest native message after unlock", async t => {
	const { bridge, directory, root, write, learner, history } = await seeded(t);
	const db = new DatabaseSync(join(directory.syncRoot!, workspaceKey(root) + ".sqlite"));
	const before = history().attempts;
	try {
		db.exec("BEGIN IMMEDIATE");
		write("during");
		const started = performance.now();
		bridge.publish(course);
		bridge.publish(course);
		assert.ok(performance.now() - started < 1000, "no synchronous lock timeout per publication");
		await wait(70);
		assert.equal(learner(), "alpha");
		write("after");
		db.exec("COMMIT");
		for (let i = 0; i < 50 && learner() !== "after"; i++) await wait(25);
		assert.equal(learner(), "after");
		assert.deepEqual(history().attempts, before);
	} finally {
		db.close();
	}
});

test("a same-size same-time native rewrite updates the projection without a restart or duplicate attempt", async t => {
	const { bridge, file, write, history, learner } = await seeded(t);
	const before = fs.statSync(file);
	const original = history();
	write("bravo");
	const after = fs.statSync(file);
	assert.deepEqual([after.size, after.mtimeMs, after.ino], [before.size, before.mtimeMs, before.ino]);
	assert.equal((await bridge.refresh()).unavailable, 0);
	assert.equal(learner(), "bravo");
	assert.deepEqual(history().attempts, original.attempts);
	assert.notEqual(history().version, original.version);
});

test("desktop refresh reconciles a restored same-revision library against unchanged native bytes", async t => {
	// Exercise a real cache hit even on file systems with coarse timestamps.
	const now = Date.now;
	t.mock.method(Date, "now", () => now() + 3000);
	const { bridge, book, file, history, learner } = await seeded(t);
	const bytes = fs.readFileSync(file);
	const attempts = history().attempts;
	book(b => b.publish(desktopProjection(record("bravo"), address)!));
	assert.equal(learner(), "bravo");
	assert.equal((await bridge.refresh()).unavailable, 0);
	assert.equal(learner(), "alpha");
	assert.deepEqual(history().attempts, attempts);
	assert.deepEqual(fs.readFileSync(file), bytes);
});

test("a hot desktop cache restores the native high-water mark even when a restored v1 body is identical", async t => {
	const now = Date.now;
	t.mock.method(Date, "now", () => now() + 3000);
	const { bridge, history, chats, directory, root } = await seeded(t);
	const before = history();
	const db = new DatabaseSync(join(directory.syncRoot!, workspaceKey(root) + ".sqlite"));
	try {
		const revision = () => db.prepare("SELECT revision FROM source WHERE channel='desktop'").get()!.revision;
		const high = revision();
		assert.ok(Number(high) > 1);
		db.exec("UPDATE source SET revision=1 WHERE channel='desktop'");
		const reads = chats.reads;
		assert.equal((await bridge.refresh()).unavailable, 0);
		assert.equal(revision(), high);
		assert.equal(chats.reads, reads + 1);
		assert.deepEqual(history(), before);
		await bridge.refresh();
		assert.equal(chats.reads, reads + 1);
	} finally { db.close(); }
});

test("a rewrite during the native read is picked up by the next queued refresh", async t => {
	const { bridge, chats, write, history, learner } = await seeded(t);
	write("first pass");
	let rewritten = false;
	chats.afterRead = () => {
		chats.afterRead = undefined;
		write("final pass");
		rewritten = true;
	};
	const results = await Promise.all([bridge.refresh(), bridge.refresh()]);
	assert.ok(rewritten);
	assert.equal(results[1]!.unavailable, 0);
	assert.equal(learner(), "final pass");
	assert.equal(history().attempts.length, 1);
});

test("explicit file verification always reopens a stable native record", async t => {
	const now = Date.now;
	t.mock.method(Date, "now", () => now() + 3000);
	const { bridge, chats, history } = await seeded(t);
	const before = history();
	const reads = chats.reads;
	assert.equal((await bridge.refresh()).unavailable, 0);
	assert.equal(chats.reads, reads);
	assert.equal((await bridge.refresh(false, true)).unavailable, 0);
	assert.ok(chats.reads > reads);
	assert.deepEqual(history(), before);
});
