import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { Attempt, Submission } from "../../dsh-plugin/sync/schema.mjs";
import { exerciseVersion, withBook, workspaceKey, type Book } from "../../dsh-plugin/sync/store.mjs";
import type { ChatRecord } from "../../src/core/contracts/chat.ts";
import type { RetestDetail, RetestPage, RetestRef } from "../../src/core/dsh-workspace.ts";
import { withJudgeOptionLines } from "../../src/core/practice-options.ts";
import { prepareRetestBatch, recordRetestOutcome, retestTurn } from "../../src/server/dsh-retest-practice.ts";
import { deliverRetests, retestJournal } from "../../src/server/dsh-retest-store.ts";
import { getRetestBatch, retestCandidates, retestRequest } from "../../src/server/dsh-retest.ts";
import { CourseDirectory, CourseError, hashText } from "../../src/server/dsh-workspaces.ts";
import { assistedPractice } from "../helpers/session-query-fixtures.ts";

const signal = new AbortController().signal;
const conflict = (e: unknown) => e instanceof CourseError && e.status === 409;

function fixture(t: TestContext) {
	const sandbox = fs.realpathSync.native(tmpdir());
	const parent = fs.mkdtempSync(join(sandbox, "lh-practice-sync-"));
	t.after(() => {
		assert.equal(dirname(fs.realpathSync.native(parent)), sandbox);
		fs.rmSync(parent, { recursive: true, force: true, maxRetries: 5 });
	});
	const root = join(parent, "workspace");
	const library = join(parent, "library");
	fs.mkdirSync(root);
	const reopen = () => new CourseDirectory(join(parent, "data"), library);
	const directory = reopen();
	const space = directory.register(root).id;
	const course = "shared";
	const time = "2026-01-01T00:00:00.000Z";
	const chat: ChatRecord = { id: course, title: "复习", createdAt: time, updatedAt: time, messages: [] };
	const chats = { listChats: () => [chat], getChat: (id: string) => id === course ? chat : null };
	const book = <T,>(read: (b: Book) => T) => withBook(root, read, library);
	const id = hashText("first");
	const original: Attempt = { id, question: "结果是？", options: ["10", "30"], multiple: false, time: 20, grade: "incorrect" };
	let revision = 0;
	const publish = (patch: Partial<Attempt> = {}) => {
		const q = { ...original, ...patch };
		const snapshot: Submission = {
			source: hashText("origin"), channel: "plugin", projection: 3, directory: "DSHLearn/复习", title: "复习",
			updated: 20, revision: ++revision, mastery: [],
			rows: [{ id: hashText("question"), time: 20, who: "teacher", tag: "question", text: JSON.stringify(q) }],
			attempts: [q, { ...original, id: hashText("second") }],
		};
		return book(b => b.publish(snapshot));
	};
	const key = publish();
	directory.birth(course, "read-only");
	directory.edit(index => { index.courses[course]!.syncId = key; });
	const list = () => retestRequest(directory, chats, { action: "retest-list", space }) as RetestPage;
	const ref = list().selectable.find(item => item.id === id)!;
	const detail = (item: RetestRef = { course, id }) =>
		retestRequest(directory, chats, { action: "retest-detail", space, ...item }) as RetestDetail;
	const record = { ...structuredClone(assistedPractice), id: "practice" };
	const create = async (legacy = false) => {
		const raw = { order: "list" as const, items: [{ course, id }] };
		const retestBatch = legacy ? raw : await prepareRetestBatch(directory, chats, raw, space, signal);
		directory.birth(record.id, "read-only", undefined, { retestBatch });
		return retestBatch;
	};
	const args = (index: number) => {
		const m = record.messages[index];
		assert.ok(m?.role === "assistant" && m.content[0]?.type === "toolCall");
		return m.content[0].arguments;
	};
	const pose = () => {
		const turn = retestTurn(reopen(), chats, { ...record, messages: [] }, { type: "text", text: "go" })!;
		const statement = withJudgeOptionLines(turn.statement!);
		Object.assign(args(0), { statement, retestMultiple: turn.multiple });
		return { statement, original: turn.statement };
	};
	Object.assign(args(5), { outcome: "solved", rung: null, retest: false });
	const grade = () => recordRetestOutcome(reopen(), chats, record, 5);
	const offlineGrade = () => {
		const db = new DatabaseSync(join(library, workspaceKey(root) + ".sqlite"));
		try {
			db.exec("BEGIN IMMEDIATE");
			grade();
		} finally { db.close(); }
	};
	const local = () => retestJournal(reopen(), course);
	const flush = () => book(b => deliverRetests(reopen(), course, local(), b, key));
	const remote = () => book(b => b.reviews(key)[id]);
	return { directory, chats, space, course, id, original, record, ref, create, pose, grade, offlineGrade,
		publish, list, detail, local, flush, remote, args };
}

test("shared retest pages, suggestions and practice references identify the exact same exercise", async t => {
	const { directory, chats, space, ref, original, list, create, detail, publish } = fixture(t);
	const version = exerciseVersion(original);
	assert.equal(ref.questionVersion, version);
	assert.equal(list().items.find(i => i.id === ref.id)?.questionVersion, version);
	assert.equal(retestCandidates(directory, chats, { space }).find(i => i.id === ref.id)?.questionVersion, version);
	assert.equal(getRetestBatch(directory, chats, [ref], space)[0]?.questionVersion, version);
	assert.deepEqual((await create()).items, [ref], "old clients supply only course and ID, the server stamps the reference");
	publish({ context: "已知前提" });
	assert.throws(() => detail(ref), conflict);
	assert.throws(() => getRetestBatch(directory, chats, [ref], space), conflict);
	assert.notEqual(detail().questionVersion, version, "an old unversioned detail request still works");
});

test("AI ordering and opening a saved practice both reject same-key source edits", async t => {
	const { directory, chats, space, create, pose, list, publish } = fixture(t);
	await create();
	await assert.rejects(prepareRetestBatch(directory, chats, { order: "ai", items: list().selectable }, space, signal, async items => {
		publish({ options: ["30", "10"] });
		return items.reverse();
	}), conflict);
	assert.throws(pose, conflict);
});

test("changing only the selection mode while a question is on screen never transfers a practice grade", async t => {
	const { create, pose, grade, publish, detail, local, remote, id, record } = fixture(t);
	await create();
	pose();
	const before = structuredClone(record);
	publish({ multiple: true });
	assert.equal(detail().multiple, true);
	grade();
	assert.equal(remote(), undefined);
	assert.equal(local().attempts[id], undefined);
	assert.deepEqual(record, before);
});

test("an offline AI grade stays with the old exercise after a same-key rewrite and restart", async t => {
	const { create, pose, offlineGrade, publish, detail, local, flush, remote, id, original } = fixture(t);
	await create();
	pose();
	offlineGrade();
	assert.deepEqual(local().pending, [id]);
	assert.equal(remote(), undefined);
	const answer = local().attempts[id];
	assert.equal(answer?.outcome, "independent");
	publish({ options: ["30", "10"] });
	assert.deepEqual(detail().options, ["30", "10"]);
	flush();
	flush();
	assert.equal(remote(), undefined);
	assert.equal(local().bindings?.[id], exerciseVersion(original));
	assert.deepEqual(local().pending, []);
	assert.deepEqual(local().superseded, [id]);
	assert.equal(detail().last, undefined);
	assert.deepEqual(detail().retained, [answer]);
});

test("a queued legacy exercise is bound on first presentation and a feedback edit allows delivery", async t => {
	const { create, pose, offlineGrade, publish, flush, remote, id, local, original, directory, record } = fixture(t);
	await create(true);
	directory.edit(index => {
		index.flavor.defaultConfidence = 70;
		const batch = index.courses[record.id]!.retestBatch!;
		batch.items.push({ course: batch.items[0]!.course, id: hashText("second") });
	});
	const expected = directory.read();
	expected.courses[record.id]!.retestBatch!.items[0]!.questionVersion = exerciseVersion(original);
	pose();
	assert.deepEqual(directory.read(), expected, "only the exercise being posed changes in the index");
	offlineGrade();
	publish({ feedback: "补充讲评" });
	flush();
	assert.equal(remote()?.outcome, "independent");
	assert.deepEqual(remote(), local().attempts[id]);
	assert.deepEqual(directory.read(), expected);
	assert.equal(local().bindings?.[id], exerciseVersion(original));
});

test("an already posed legacy exercise cannot be certified retroactively using the current source", async t => {
	const { create, args, record, grade, publish, local, remote, id, directory } = fixture(t);
	await create(true);
	Object.assign(args(0), { statement: "结果是？\n\nA. 10\nB. 30", retestMultiple: false });
	const before = structuredClone(record);
	const file = join(directory.folder, "courses.json");
	const bytes = fs.readFileSync(file);
	publish({ multiple: true });
	grade();
	assert.deepEqual(fs.readFileSync(file), bytes);
	assert.deepEqual(record, before);
	assert.equal(directory.read().courses[record.id]?.retestBatch?.items[0]?.questionVersion, undefined);
	assert.equal(local().attempts[id], undefined);
	assert.equal(remote(), undefined);
});

test("canonical true and false options added by the practice tool preserve the original binding", async t => {
	const { publish, create, pose, grade, remote, local, id } = fixture(t);
	publish({ question: "判断题：2 + 2 = 4。", options: undefined, multiple: undefined });
	await create();
	const displayed = pose();
	assert.notEqual(displayed.statement, displayed.original);
	grade();
	assert.equal(remote()?.outcome, "independent");
	assert.equal(local().bindings?.[id]?.length, 64);
});
