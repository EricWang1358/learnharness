import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { exerciseVersion, withBook, workspaceKey, type Book } from "../../dsh-plugin/sync/store.mjs";
import type { Submission } from "../../dsh-plugin/sync/schema.mjs";
import type { ChatRecord } from "../../src/core/contracts/chat.ts";
import type { RetestAttempt, RetestItem, RetestPage } from "../../src/core/dsh-workspace.ts";
import { ClassroomSync } from "../../src/server/dsh-classroom-sync.ts";
import { getRetestBatch, retestRequest } from "../../src/server/dsh-retest.ts";
import { prepareRetestDeletion, deliverRetests, readRetests, retestJournal } from "../../src/server/dsh-retest-store.ts";
import { CourseDirectory, hashText } from "../../src/server/dsh-workspaces.ts";

async function fixture(t: TestContext, peer?: string) {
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
			const id = records.size ? peer : course;
			assert.ok(id && !records.has(id));
			const createdAt = new Date().toISOString();
			const record: ChatRecord = { id, title, createdAt, updatedAt: createdAt, messages: [] };
			records.set(id, record);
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
	assert.equal((await bridge.refresh()).added, 1);
	const request = (payload: Record<string, unknown>) => retestRequest(directory, chats, { space, ...payload });
	const save = (id: string) => request({ action: "retest-record", course, id, outcome: "independent", expected: null, answer: "完成" }) as RetestItem;
	const passed = () => request({ action: "retest-list", status: "passed" }) as RetestPage;
	const lock = async (fn: () => void | Promise<void>) => {
		const db = new DatabaseSync(join(base, workspaceKey(root) + ".sqlite"));
		try {
			db.exec("BEGIN IMMEDIATE");
			await fn();
		} finally {
			db.close();
		}
	};
	const file = join(directory.folder, "retest-" + hashText(course) + ".json");
	const legacy = (attempts: Record<string, RetestAttempt>) => fs.writeFileSync(file, JSON.stringify({ version: 1, attempts }));
	return { root, course, first, second, save, bridge, book, key, lock, legacy, file, passed, directory, chats, snap, request };
}

test("a locked library leaves one durable pending review and a single refresh delivers it without a desktop message", async t => {
	const { course, first, save, bridge, book, key, lock, file, passed, chats } = await fixture(t);
	let recorded: RetestItem;
	await lock(async () => {
		recorded = save(first);
		assert.equal(recorded.status, "passed");
		assert.equal(recorded.pendingRetests, 1);
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pending, [first]);
		assert.equal(book(b => b.reviews(key)[first]), undefined);
		const blocked = await bridge.refresh();
		assert.equal(blocked.pendingRetests[course], 1);
		assert.ok(blocked.unavailable > 0);
	});
	assert.equal(passed().total, 1);
	const recovered = await bridge.refresh();
	assert.equal(recovered.unavailable, 0);
	assert.deepEqual(recovered.pendingRetests, {});
	assert.deepEqual(book(b => b.reviews(key)[first]), recorded!.last);
	const version = book(b => b.version(key));
	assert.equal(save(first).pendingRetests, 0);
	assert.equal((await bridge.refresh()).versions[course], version);
	assert.equal(passed().total, 1);
	assert.deepEqual(chats.getChat(course)?.messages, []);
	assert.deepEqual(book(b => b.view(key)?.channels), ["plugin"]);
});

test("a fresh coordinator replays a pre-upgrade file once and preserves a newer shared result", async t => {
	const { course, first, second, legacy, file, directory, chats, book, key } = await fixture(t);
	const local: RetestAttempt = { time: 30, outcome: "independent", answer: "本地" };
	const newer: RetestAttempt = { time: 40, outcome: "assisted", answer: "更新" };
	legacy({ [first]: local, [second]: local });
	book(b => b.review(key, second, newer));
	const restart = async () => new ClassroomSync(directory, chats).refresh();
	assert.deepEqual((await restart()).pendingRetests, {});
	assert.deepEqual(book(b => b.reviews(key)), { [first]: local, [second]: newer });
	assert.deepEqual(readRetests(directory, course)[second], newer);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pending, []);
	const offline = new CourseDirectory(dirname(directory.folder));
	assert.equal(readRetests(offline, course)[second], undefined);
	assert.deepEqual(readRetests(offline, course)[first], local);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).attempts[second], local);
	const version = book(b => b.version(key));
	assert.equal((await restart()).versions[course], version);
});

test("a genuine offline pass supersedes a provisional plugin pass after a restart", async t => {
	const { first, course, directory, chats, snap, book, key, save, lock } = await fixture(t);
	const old: RetestAttempt = { time: 20, outcome: "independent", answer: "无关题" };
	let real: RetestAttempt;
	await lock(() => { real = save(first).last!; });
	book(b => {
		b.publish({ ...snap, revision: 2, attempts: [{ ...snap.attempts[0]!, review: old }, snap.attempts[1]!] });
		const corrected: Submission & { projection: 2 } = { ...snap, revision: 2, projection: 2, attempts: [...snap.attempts,
			{ id: hashText("unrelated"), time: old.time, question: "不同的问题", grade: "correct", answer: old.answer }] };
		b.publish(corrected);
		assert.equal(b.corrections(key)[0]?.action, "pending");
	});
	const fresh = new CourseDirectory(dirname(directory.folder), directory.syncRoot);
	const result = await new ClassroomSync(fresh, chats).refresh();
	assert.deepEqual(result.pendingRetests, {});
	assert.deepEqual(book(b => b.reviews(key)[first]), real!);
	assert.deepEqual(book(b => b.corrections(key)), []);
	assert.deepEqual(readRetests(fresh, course)[first], real!);
});

test("an unresolved source stays queued without blocking other questions or creating a foreign review", async t => {
	const { first, course, bridge, book, key, legacy, file } = await fixture(t);
	const missing = hashText("absent");
	const local: RetestAttempt = { time: 25, outcome: "incorrect", answer: "回答" };
	legacy({ [missing]: local, [first]: local });
	const result = await bridge.refresh();
	assert.equal(result.pendingRetests[course], 1);
	assert.ok(result.unavailable > 0);
	assert.deepEqual(book(b => b.reviews(key)), { [first]: local });
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pending, [missing]);
	assert.ok(!JSON.stringify(result).includes(local.answer!));
});

test("repeating a submission after a lost acknowledgement reconciles the existing review without changing its time", async t => {
	const { first, save, legacy, file, book, key } = await fixture(t);
	const saved = save(first);
	assert.equal(saved.pendingRetests, 0);
	const version = book(b => b.version(key));
	legacy({ [first]: saved.last! });
	assert.deepEqual(save(first), saved);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pending, []);
	assert.equal(book(b => b.version(key)), version);
});

test("one unreadable journal has an explicit scope while a healthy course delivers and local evidence survives", async t => {
	const peer = "peer";
	const { first, second, save, bridge, book, key, passed, directory, file, course, snap } = await fixture(t, peer);
	const other = hashText("other");
	const peerKey = book(b => b.publish({ ...snap, title: "几何", directory: "DSHLearn/几何", source: hashText("plugin/peer"),
		attempts: [{ id: other, question: "示例", grade: "incorrect", time: 10 }] }));
	assert.equal((await bridge.refresh()).added, 1);
	const good = { time: 20, outcome: "independent", answer: "private answer" };
	const raw = JSON.stringify({ version: 1, attempts: { [first]: good, [second]: { ...good, time: -1 } }, pending: [first] });
	const peerFile = join(directory.folder, "retest-" + hashText(peer) + ".json");
	fs.writeFileSync(file, raw);
	fs.writeFileSync(peerFile, JSON.stringify({ version: 1, attempts: { [other]: good }, pending: [other] }));
	const receipt = await bridge.refresh();
	assert.equal(receipt.unavailable, 1);
	assert.deepEqual(receipt.unavailableRetests, [course]);
	assert.deepEqual(receipt.pendingRetests, {});
	assert.ok(!JSON.stringify(receipt).includes(good.answer));
	assert.throws(() => save(second), /无法读取本课复测记录/u);
	assert.equal(fs.readFileSync(file, "utf8"), raw);
	assert.equal(book(b => b.reviews(key)[first]), undefined);
	assert.equal(book(b => b.reviews(peerKey)[other]?.answer), good.answer);
	assert.equal(passed().total, 2);

	// Simulate an explicit local repair. Only now can this file be acknowledged.
	fs.writeFileSync(file, JSON.stringify({ version: 1, attempts: { [first]: good }, pending: [first] }));
	const recovered = await bridge.refresh();
	assert.deepEqual(recovered.unavailableRetests, []);
	assert.deepEqual(recovered.pendingRetests, {});
	assert.equal(book(b => b.reviews(key)[first]?.answer), good.answer);
});

function retire(directory: CourseDirectory, chats: Pick<Awaited<ReturnType<typeof fixture>>["chats"], "getChat" | "deleteChat">, course: string) {
	const batch = prepareRetestDeletion(directory, chats, [course]);
	try {
		if (!chats.deleteChat(course)) return false;
		batch.removed(course);
		return true;
	} finally { batch.rollback(); }
}

test("retiring a source keeps its binding and cannot acknowledge an undelivered answer", async t => {
	const { course, first, file, chats, directory, book, key, legacy } = await fixture(t);
	const binding = directory.read().courses[course];
	legacy({ [first]: { time: 20, outcome: "independent", answer: "not sent" } });
	assert.ok(retire(directory, chats, course));
	assert.equal(fs.existsSync(file), false);
	const receipt = await new ClassroomSync(directory, chats).refresh();
	assert.deepEqual(receipt.retiredRetests, [course]);
	assert.deepEqual(receipt.unavailableRetests, []);
	assert.deepEqual(receipt.pendingRetests, {});
	assert.equal(receipt.added, 0);
	assert.deepEqual(directory.read().courses[course], binding);
	assert.equal(book(b => b.reviews(key)[first]), undefined);
});

test("a cleanup failure survives restart without replay through a reused empty shell", async t => {
	const { course, first, file, chats, directory, book, key, legacy, save } = await fixture(t);
	const original = chats.getChat(course)!;
	original.messages.push({ role: "user", id: "first", timestamp: 20, content: "exercise" });
	legacy({ [first]: { time: 20, outcome: "independent", answer: "not sent" } });
	const raw = fs.readFileSync(file, "utf8");
	const remove = fs.rmSync;
	const warn = t.mock.method(console, "warn", () => {});
	const fail = t.mock.method(fs, "rmSync", (path: fs.PathLike, options?: fs.RmOptions) => {
		if (path === file) throw new Error("locked");
		return remove(path, options);
	});
	try { assert.ok(retire(directory, chats, course)); }
	finally { fail.mock.restore(); }
	assert.equal(warn.mock.callCount(), 1);
	const reboot = new CourseDirectory(dirname(directory.folder), directory.syncRoot);
	const bridge = new ClassroomSync(reboot, chats);
	const reads = t.mock.method(chats, "getChat");
	assert.deepEqual((await bridge.refresh()).retiredRetests, [course]);
	assert.deepEqual((await bridge.refresh()).retiredRetests, [course]);
	assert.equal(reads.mock.callCount(), 0);
	reads.mock.restore();
	const native = join(dirname(directory.folder), "chats", course + ".json");
	fs.mkdirSync(dirname(native), { recursive: true });
	fs.writeFileSync(native, JSON.stringify({ ...original, messages: [] }));
	const shell = t.mock.method(chats, "getChat", () => ({ ...original, messages: [] }));
	const receipt = await bridge.refresh();
	assert.deepEqual(receipt.retiredRetests, [course]);
	assert.deepEqual(receipt.unavailableRetests, []);
	assert.equal(book(b => b.reviews(key)[first]), undefined);
	assert.equal(fs.readFileSync(file, "utf8"), raw);
	assert.throws(() => save(first));
	shell.mock.restore();
	fs.writeFileSync(native, JSON.stringify(original));
	t.mock.method(chats, "getChat", () => original);
	assert.deepEqual((await bridge.refresh()).retiredRetests, []);
	assert.equal(reboot.read().retiredRetests, undefined);
	assert.equal(book(b => b.reviews(key)[first]?.answer), "not sent");
});

test("failed deletion and index writes leave the active shell and retry evidence alone", async t => {
	const { course, first, file, chats, directory, legacy, bridge, book, key } = await fixture(t);
	legacy({ [first]: { time: 20, outcome: "independent", answer: "preserved" } });
	const raw = fs.readFileSync(file, "utf8");
	const index = directory.read();
	assert.equal(retire(directory, { ...chats, deleteChat: () => false }, course), false);
	assert.deepEqual(directory.read(), index);
	assert.equal(fs.readFileSync(file, "utf8"), raw);
	const edit = t.mock.method(directory, "edit", () => { throw new Error("read-only index"); });
	assert.throws(() => retire(directory, chats, course), /read-only index/u);
	edit.mock.restore();
	assert.ok(chats.getChat(course));
	assert.deepEqual(directory.read(), index);
	assert.equal(fs.readFileSync(file, "utf8"), raw);
	assert.deepEqual((await bridge.refresh()).retiredRetests, []);
	assert.equal(book(b => b.reviews(key)[first]?.answer), "preserved");
});

test("a transient native read gap keeps the review pending without extra chat reads or retirement", async t => {
	const { course, first, file, chats, directory, legacy, bridge, book, key } = await fixture(t);
	legacy({ [first]: { time: 20, outcome: "independent", answer: "retry" } });
	const raw = fs.readFileSync(file, "utf8");
	const gap = t.mock.method(chats, "getChat", () => null);
	const partial = await bridge.refresh();
	assert.deepEqual(partial.retiredRetests, []);
	assert.equal(partial.pendingRetests[course], 1);
	assert.equal(gap.mock.callCount(), 1);
	assert.equal(directory.read().retiredRetests, undefined);
	assert.equal(book(b => b.reviews(key)[first]), undefined);
	assert.equal(fs.readFileSync(file, "utf8"), raw);
	gap.mock.restore();
	assert.deepEqual(chats.getChat(course)?.messages, []);
	assert.deepEqual((await bridge.refresh()).pendingRetests, {});
	assert.equal(book(b => b.reviews(key)[first]?.answer), "retry");
});

test("stable shared shells do not reopen chats for pending delivery or idle refresh", async t => {
	const { course, first, chats, directory, legacy, bridge, book, key } = await fixture(t);
	const folder = join(dirname(directory.folder), "chats");
	fs.mkdirSync(folder, { recursive: true });
	fs.writeFileSync(join(folder, course + ".json"), JSON.stringify(chats.getChat(course)));
	// Start beyond the native signature's coarse-filesystem timestamp window.
	const now = Date.now;
	t.mock.method(Date, "now", () => now() + 4000);
	const native = t.mock.method(chats, "getChat");
	await bridge.refresh();
	native.mock.resetCalls();
	legacy({ [first]: { time: 20, outcome: "independent", answer: "cached" } });
	await bridge.refresh();
	await bridge.refresh();
	assert.equal(book(b => b.reviews(key)[first]?.answer), "cached");
	assert.equal(native.mock.callCount(), 0);
});

test("a malformed delivery journal is reported and never replaced", async t => {
	const { first, file, save, bridge, book, key } = await fixture(t);
	const original = JSON.stringify({ version: 1, attempts: {}, pending: [first] });
	fs.writeFileSync(file, original);
	assert.ok((await bridge.refresh()).unavailable > 0);
	assert.throws(() => save(first), /无法读取本课复测记录/u);
	assert.equal(fs.readFileSync(file, "utf8"), original);
	assert.deepEqual(book(b => b.reviews(key)), {});
});

for (const time of [10, 20, 40]) for (const outcome of ["assisted", "incorrect", "skipped", "independent"] as const)
	test("desktop " + outcome + " at " + time + " survives retraction of the provisional plugin result after delivery", async t => {
		const { first, course, directory, snap, book, key, legacy, bridge, file } = await fixture(t);
		const plugin = { ...snap, source: hashText("plugin/shared"), projection: 3 as const, revision: 1, attempts: [],
			reviews: [{ id: first, review: { time: 20, outcome: "independent" as const, answer: "插件已答" } }] };
		book(b => b.publish(plugin));
		const local: RetestAttempt = { time, outcome, answer: "离线作答" };
		legacy({ [first]: local });
		assert.deepEqual((await bridge.refresh()).pendingRetests, {});
		assert.equal(book(b => b.reviews(key)[first]?.answer), "插件已答");
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).attempts[first], local);
		book(b => b.publish({ ...plugin, revision: 2, reviews: [] }));
		assert.deepEqual((await bridge.refresh()).pendingRetests, {});
		assert.deepEqual(readRetests(directory, course)[first], local);
		assert.deepEqual(book(b => b.reviews(key)[first]), local);
	});

// In v1 the superseded array contains only question IDs. A retired plugin
// proof is not evidence that this particular local answer belongs to the
// current question. Preserve the answer for explicit review, never replay
// it into an empty book based only on a reused key.
for (const history of ["withdrawal", "replacement", "learner-correction"] as const)
	test("a legacy superseded desktop answer needs confirmation after " + history, async t => {
		const { first, course, directory, snap, book, key, bridge, file } = await fixture(t);
		const local: RetestAttempt = { time: 40, outcome: "assisted", answer: "曾经需要提示" };
		const plugin = { ...snap, source: hashText("plugin/shared"), projection: 3 as const, revision: 1, attempts: [],
			reviews: [{ id: first, review: { time: 20, outcome: "independent" as const, answer: "旧复测" } }] };
		book(b => b.publish(plugin));
		fs.writeFileSync(file, JSON.stringify({ version: 1, attempts: { [first]: local }, pending: [], superseded: [first] }));
		book(b => b.publish({ ...plugin, revision: 2, reviews: [] }));
		if (history === "replacement") {
			book(b => b.publish({ ...snap, revision: 2,
				attempts: [{ ...snap.attempts[0]!, question: "同一序号的另一题" }, snap.attempts[1]!] }));
		}
		if (history === "learner-correction") {
			const wrong: RetestAttempt = { time: 30, outcome: "independent", answer: "另一题作答" };
			book(b => {
				b.publish({ ...snap, revision: 2, attempts: [{ ...snap.attempts[0]!, review: wrong }, snap.attempts[1]!] });
				b.publish({ ...snap, revision: 2, projection: 3, attempts: [...snap.attempts,
					{ id: hashText("different"), time: wrong.time, question: "另一题", grade: "correct", answer: wrong.answer }] });
				const entry = b.corrections(key)[0]!;
				assert.equal(entry.action, "pending");
				b.decide(key, b.version(key)!, entry.serial, "correct");
			});
		}
		assert.equal(book(b => b.reviews(key)[first]), undefined);
		const version = book(b => b.version(key));
		for (let i = 0; i < 2; i++) {
			assert.deepEqual((await bridge.refresh()).pendingRetests, {});
			assert.equal(readRetests(directory, course)[first], undefined);
			assert.equal(book(b => b.reviews(key)[first]), undefined);
			assert.equal(book(b => b.version(key)), version);
			assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).attempts[first], local);
		}
		if (history === "learner-correction") assert.equal(book(b => b.corrections(key)[0]?.action), "correct");
	});

test("a user correction cannot be undermined by stale offline redelivery of exactly the withdrawn record", async t => {
	const { first, course, directory, snap, book, key, bridge, legacy, file } = await fixture(t);
	const wrong: RetestAttempt = { time: 30, outcome: "independent", answer: "另一题作答" };
	book(b => {
		b.publish({ ...snap, revision: 2, attempts: [{ ...snap.attempts[0]!, review: wrong }, snap.attempts[1]!] });
		b.publish({ ...snap, revision: 2, projection: 3, attempts: [...snap.attempts,
			{ id: hashText("different"), time: wrong.time, question: "另一题", grade: "correct", answer: wrong.answer }] });
		const entry = b.corrections(key)[0]!;
		assert.equal(entry.action, "pending");
		b.decide(key, b.version(key)!, entry.serial, "correct");
	});
	legacy({ [first]: wrong });
	const firstRefresh = await bridge.refresh();
	const secondRefresh = await bridge.refresh();
	const local = readRetests(directory, course)[first];
	const shared = book(b => b.reviews(key)[first]);
	const record = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.deepEqual(firstRefresh.pendingRetests, {});
	assert.equal(shared, undefined);
	assert.deepEqual(record.attempts[first], wrong);
	assert.equal(local, undefined);
	assert.deepEqual(secondRefresh.pendingRetests, {});
});

test("a delivered v1 record respects an explicit correction, undo and a genuinely new result", async t => {
	const { first, course, directory, snap, book, key, file, save } = await fixture(t);
	const wrong: RetestAttempt = { time: 30, outcome: "independent", answer: "另一题作答" };
	fs.writeFileSync(file, JSON.stringify({ version: 1, attempts: { [first]: wrong }, pending: [] }));
	book(b => {
		b.publish({ ...snap, revision: 2, attempts: [{ ...snap.attempts[0]!, review: wrong }, snap.attempts[1]!] });
		b.publish({ ...snap, revision: 2, projection: 3, attempts: [...snap.attempts,
			{ id: hashText("different"), time: wrong.time, question: "另一题", grade: "correct", answer: wrong.answer }] });
		b.decide(key, b.version(key)!, b.corrections(key)[0]!.serial, "correct");
	});
	assert.equal(readRetests(directory, course)[first], undefined);
	book(b => b.decide(key, b.version(key)!, b.corrections(key)[0]!.serial, "undo"));
	assert.deepEqual(readRetests(directory, course)[first], wrong);
	book(b => b.decide(key, b.version(key)!, b.corrections(key)[0]!.serial, "correct"));
	assert.equal(save(first).last?.answer, "完成");
});

test("a displaced answer remains available in detail only, even after a fresh retest", async t => {
	const { request, course, first, file, save, passed, bridge } = await fixture(t);
	const displaced = { time: 15, answer: "旧版保留的原文", outcome: "assisted" };
	fs.writeFileSync(file, JSON.stringify({ version: 1, attempts: { [first]: displaced }, pending: [], superseded: [first] }));
	const detail = () => request({ action: "retest-detail", course, id: first }) as import("../../src/core/dsh-workspace.ts").RetestDetail;
	const before = fs.readFileSync(file);
	assert.equal(detail().last, undefined);
	assert.deepEqual(detail().retained, [displaced]);
	assert.deepEqual(fs.readFileSync(file), before);
	assert.ok(!JSON.stringify(request({ action: "retest-list", status: "pending" })).includes(displaced.answer));
	assert.equal(save(first).last?.answer, "完成");
	assert.deepEqual(detail().retained, [displaced]);
	assert.ok(!JSON.stringify(passed()).includes(displaced.answer));
	assert.ok(!JSON.stringify((await bridge.refresh())).includes(displaced.answer));
});

test("an unrelated current grade must not erase a displaced desktop answer on the next submission", async t => {
	const { request, course, first, second, file, passed, bridge, book, snap } = await fixture(t);
	const displaced = { time: 15, answer: "早期桌面作答", outcome: "assisted" } satisfies RetestAttempt;
	fs.writeFileSync(file, JSON.stringify({ version: 1, attempts: { [first]: displaced }, pending: [], superseded: [first] }));
	const detail = (id = first) => request({ action: "retest-detail", course, id }) as import("../../src/core/dsh-workspace.ts").RetestDetail;
	assert.deepEqual(detail().retained, [displaced]);
	const current: RetestAttempt = { time: 20, answer: "最新插件作答", outcome: "incorrect" };
	const plugin = { ...snap, source: hashText("plugin/current"), projection: 3 as const, revision: 1, attempts: [],
		reviews: [{ id: first, review: current }] };
	book(b => b.publish(plugin));
	assert.deepEqual(detail().last, current);
	const submit = () => request({ action: "retest-record", course, id: first, expected: current.time, outcome: "independent", answer: "本次通过" }) as RetestItem;
	const accepted = submit();
	assert.deepEqual(submit().last, accepted.last);
	book(b => b.publish({ ...plugin, revision: 2, reviews: [] }));
	assert.deepEqual((await bridge.refresh()).pendingRetests, {});
	assert.equal(detail().last?.answer, "本次通过");
	assert.deepEqual(detail().retained, [displaced]);
	assert.equal(detail(second).retained, undefined);
	assert.ok(!JSON.stringify(passed()).includes(displaced.answer));
});

test("invalid retained history is left intact on refresh and submit", async t => {
	const { file, first, bridge, save } = await fixture(t);
	const original = JSON.stringify({ version: 1, attempts: {}, pending: [], retained: { [first]: [{ time: 10, outcome: "invalid" }] } });
	fs.writeFileSync(file, original);
	assert.ok((await bridge.refresh()).unavailable > 0);
	assert.throws(() => save(first), /无法读取本课复测记录/u);
	assert.equal(fs.readFileSync(file, "utf8"), original);
});

// An offline delivery cannot rely on the native question ID alone. An
// unreviewed card can be replaced while the desktop is waiting to publish.
test("an offline desktop answer cannot pass a rewritten plugin question at the same key", async t => {
	const { first, course, request, file, save, lock, bridge, snap, key, book } = await fixture(t);
	const detail = () => request({ action: "retest-detail", course, id: first }) as import("../../src/core/dsh-workspace.ts").RetestDetail;
	const question = { id: hashText("origin-row"), time: 10, who: "teacher" as const, tag: "question" as const, text: "### 随堂题 · 简答\n2+3？" };
	const source = { ...snap, revision: 2, projection: 3 as const, rows: [question],
		attempts: [{ ...snap.attempts[0]!, question: "2+3？" }, snap.attempts[1]!] };
	book(b => b.publish(source));
	assert.equal(book(b => b.view(key)!.attempts.find(a => a.id === first)?.question), "2+3？");
	await lock(() => assert.equal(save(first).pendingRetests, 1));
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pending, [first]);
	assert.equal(book(b => b.reviews(key)[first]), undefined);
	book(b => b.publish({ ...source, revision: 3, rows: [{ ...question, text: "### 随堂题 · 简答\n8×7？" }],
		attempts: [{ ...source.attempts[0]!, question: "8×7？" }, snap.attempts[1]!] }));
	assert.equal(book(b => b.view(key)!.attempts.find(a => a.id === first)?.question), "8×7？");
	(await bridge.refresh());
	assert.equal(book(b => b.reviews(key)[first]), undefined);
	assert.equal(detail().last, undefined);
	assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).attempts[first].answer, "完成");
});

test("a stale desktop card and a queued answer both require the original option order", async t => {
	const { first, course, request, file, lock, bridge, snap, key, book } = await fixture(t);
	const detail = () => request({ action: "retest-detail", course, id: first }) as import("../../src/core/dsh-workspace.ts").RetestDetail;
	const setOptions = (revision: number, options: string[]) => book(b => b.publish({
		...snap, revision, projection: 3, attempts: [{ ...snap.attempts[0]!, options, multiple: false }],
		rows: [{ id: hashText("question"), time: 10, who: "teacher", text: options.join(" "), tag: "question" }],
	}));
	setOptions(2, ["4", "5"]);
	const version = detail().questionVersion;
	assert.ok(version);
	const send = () => request({ action: "retest-record", course, id: first, expected: null, questionVersion: version,
		outcome: "independent", answer: "B. 5" }) as RetestItem;
	await lock(() => assert.equal(send().pendingRetests, 1));
	const before = fs.readFileSync(file);
	setOptions(3, ["5", "4"]);
	assert.notEqual(detail().questionVersion, version);
	assert.equal(detail().last, undefined);
	assert.throws(send, /题目已变化/u);
	assert.deepEqual(fs.readFileSync(file), before);
	assert.deepEqual((await bridge.refresh()).pendingRetests, {});
	assert.ok(!book(b => b.reviews(key)[first]));
	assert.equal(detail().retained?.[0]?.answer, "B. 5");
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).superseded, [first]);
});

test("a newer source without an exercise edit can still accept a queued answer", async t => {
	const { first, course, lock, save, bridge, snap, key, book } = await fixture(t);
	await lock(() => assert.equal(save(first).pendingRetests, 1));
	book(b => b.publish({ ...snap, revision: 2, attempts: [{ ...snap.attempts[0]!, feedback: "更新的解析" }] }));
	const result = await bridge.refresh();
	assert.equal(result.pendingRetests[course], undefined);
	assert.equal(book(b => b.reviews(key)[first]?.answer), "完成");
});

// Old writers can leave one bad clock alongside usable evidence. Avoid
// crediting the suspect result and never rewrite a partially readable file.
for (const time of [-1, Number.MAX_SAFE_INTEGER, 1.5]) {
	test("an invalid v1 clock cannot pass an exercise or erase the next answer at " + time, async t => {
		const { file, course, first, second, legacy, directory, passed, bridge, save, book, key } = await fixture(t);
		const valid = { time: 0, outcome: "assisted", answer: "尚待复测" } satisfies RetestAttempt;
		legacy({ [first]: { time, outcome: "independent", answer: "未核实" }, [second]: valid });
		const before = fs.readFileSync(file);
		assert.equal(passed().total, 0);
		assert.deepEqual(readRetests(directory, course), { [second]: valid });
		assert.ok((await bridge.refresh()).unavailable > 0);
		assert.throws(() => save(first), /无法读取本课复测记录/u);
		assert.deepEqual(fs.readFileSync(file), before);
		assert.deepEqual(book(b => b.reviews(key)), {});
	});
}

for (const time of [8640000000000000, Number.MAX_SAFE_INTEGER]) {
	test("an unrepresentable successor leaves the original journal intact at " + time, async t => {
		const { first, file, legacy, request, course } = await fixture(t);
		legacy({ [first]: { time, outcome: "incorrect", answer: "原记录" } });
		const before = fs.readFileSync(file);
		assert.throws(() => request({ action: "retest-record", course, id: first, outcome: "assisted", answer: "修改", expected: time }),
			/原文件已保留/u);
		assert.deepEqual(fs.readFileSync(file), before);
	});
}

test("unreadable local history is not projected and does not clear a healthy attempt", async t => {
	const { file, first, second, request, course, passed, save, bridge } = await fixture(t);
	const valid = { time: 0, outcome: "independent" };
	const content = JSON.stringify({ version: 1, attempts: { [first]: valid, [second]: { outcome: "independent" } },
		retained: { [first]: [{ time: -1, outcome: "independent" }, { time: 0, outcome: "skipped" }] } });
	fs.writeFileSync(file, content);
	const detail = request({ action: "retest-detail", course, id: first }) as import("../../src/core/dsh-workspace.ts").RetestDetail;
	assert.deepEqual(detail.last, valid);
	assert.deepEqual(detail.retained, [{ time: 0, outcome: "skipped" }]);
	assert.equal(passed().total, 1);
	assert.ok((await bridge.refresh()).unavailable > 0);
	assert.throws(() => save(second), /原文件已保留/u);
	assert.equal(fs.readFileSync(file, "utf8"), content);
});

for (const [problem, value] of Object.entries({
	negative: JSON.stringify({ time: -1, outcome: "independent" }),
	missing: JSON.stringify({ outcome: "independent" }),
	answer: JSON.stringify({ time: 20, outcome: "independent", answer: [] }),
	mismatch: JSON.stringify({ time: 21, outcome: "independent" }),
	invalid: "{",
})) {
	test("damaged shared evidence cannot acknowledge a pending answer or hide its neighbor — " + problem, async t => {
		const { directory, root, course, first, second, key, book, legacy, bridge, passed, file } = await fixture(t);
		const good = { time: 20, outcome: "independent" } satisfies RetestAttempt;
		const local = { time: 30, outcome: "assisted", answer: "本机原答" } satisfies RetestAttempt;
		book(b => b.review(key, second, good));
		const db = new DatabaseSync(join(directory.syncRoot!, workspaceKey(root) + ".sqlite"));
		try {
			db.prepare("INSERT INTO review VALUES(?,?,?,?)").run(key, first, 20, value);
			legacy({ [first]: local });
			const before = fs.readFileSync(file);
			assert.equal(passed().total, 1);
			assert.deepEqual(readRetests(directory, course), { [first]: local, [second]: good });
			const blocked = await bridge.refresh();
			assert.ok(blocked.unavailable > 0);
			assert.equal(blocked.pendingRetests[course], 1);
			assert.deepEqual(fs.readFileSync(file), before);
			assert.equal(db.prepare("SELECT value FROM review WHERE course=? AND question=?").get(key, first)?.value, value);
			const version = book(b => b.version(key));
			db.prepare("UPDATE review SET value=? WHERE course=? AND question=?")
				.run(JSON.stringify({ time: 20, outcome: "incorrect" }), key, first);
			assert.notEqual(book(b => b.version(key)), version);
			assert.deepEqual((await bridge.refresh()).pendingRetests, {});
			assert.deepEqual(book(b => b.reviews(key)), { [first]: local, [second]: good });
			const receipt = fs.readFileSync(file);
			assert.deepEqual((await bridge.refresh()).pendingRetests, {});
			assert.deepEqual(fs.readFileSync(file), receipt);
		} finally { db.close(); }
	});
}

// A list/detail must never combine a question from one shared revision
// and a grade from another. Each request must still observe later changes.
for (const action of ["retest-list", "retest-detail", "batch"]) {
	test("one shared snapshot per course for " + action, async t => {
		const { directory, request, course, first, second, chats, snap, key, book, file } = await fixture(t);
		const source = { ...snap, revision: 2, attempts: snap.attempts.map(q => ({ ...q, context: "Unique shared source probe" })) };
		book(b => b.publish(source));
		const bindings = Object.fromEntries(source.attempts.map(q => [q.id, exerciseVersion(q)]));
		const original = { time: 15, outcome: "independent", answer: "原始记录" } satisfies RetestAttempt;
		fs.writeFileSync(file, JSON.stringify({ version: 1, attempts: { [first]: original }, bindings: { [first]: bindings[first] } }));
		const read = directory.read.bind(directory);
		const parse = JSON.parse;
		let reads = 0, decoded = 0;
		t.mock.method(directory, "read", () => { reads++; return read(); });
		t.mock.method(JSON, "parse", (text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
			if (typeof text === "string" && text.includes("Unique shared source probe")) decoded++;
			return parse(text, reviver);
		});
		if (action === "batch") {
			const items = getRetestBatch(directory, chats, [{ course, id: second }, { course, id: first }]);
			assert.deepEqual(items.map(i => i.id), [second, first]);
			assert.deepEqual(items[1]?.last, original);
		} else if (action === "retest-list") {
			const result = request({ action, status: "passed" }) as RetestPage;
			assert.equal(result.total, 1);
			assert.ok(!JSON.stringify(result).includes(original.answer));
		} else {
			const detail = request({ action, course, id: first }) as RetestItem;
			assert.deepEqual(detail.last, original);
		}
		assert.equal(decoded, 1);
		assert.equal(reads, 1);
		assert.equal(book(b => b.bySource(source.source)), key);
	});
}

test("a competing review between question lookup and journal read is visible on the next request only", async t => {
	const { directory, request, course, first, book, key, file, legacy } = await fixture(t);
	legacy({});
	const read = fs.readFileSync;
	let published = false;
	const updated = { time: 25, outcome: "independent", answer: "来自另一端" } satisfies RetestAttempt;
	t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
		if (!published && args[0] === file) {
			published = true;
			book(b => b.review(key, first, updated));
		}
		return read(...args);
	});
	const detail = () => request({ action: "retest-detail", course, id: first }) as RetestItem;
	assert.equal(detail().last, undefined);
	assert.ok(published);
	assert.deepEqual(detail().last, updated);
	assert.deepEqual(readRetests(directory, course)[first], updated);
});

test("a filter with no matching questions leaves unrelated damaged journal bytes alone", async t => {
	const { request, file } = await fixture(t);
	fs.writeFileSync(file, "{");
	const result = request({ action: "retest-list", query: "不会匹配的内容" }) as RetestPage;
	assert.equal(result.total, 0);
	assert.equal(fs.readFileSync(file, "utf8"), "{");
});

test("an exported desktop question is not duplicated in the foreign retest list", async t => {
	const { request, course, snap, book, key } = await fixture(t);
	const desktop = { ...snap, channel: "desktop" as const, source: hashText("desktop/" + course), attempts: [
		{ ...snap.attempts[0]!, id: hashText("desktop-original"), question: "本机另一个原题" },
	] };
	book(b => b.publish(desktop, key));
	const list = request({ action: "retest-list" }) as RetestPage;
	assert.equal(list.total, 2);
	assert.ok(!JSON.stringify(list).includes("本机另一个原题"));
});

// A single transaction must not span a whole offline backlog. Only a
// committed group can release its corresponding local receipt.
async function backlog(t: TestContext, count: number) {
	const f = await fixture(t);
	const questions = Array.from({ length: count }, (_, i) => ({
		...f.snap.attempts[0]!, id: hashText("queued/" + i), context: "Delivery snapshot probe", question: "复测 " + i,
	}));
	const source = { ...f.snap, revision: 2, attempts: questions };
	f.book(b => b.publish(source));
	const ids = questions.map(q => q.id);
	const bindings = Object.fromEntries(questions.map(q => [q.id, exerciseVersion(q)]));
	const attempts = Object.fromEntries(ids.map((id, i) => [id, { time: 10 + i, answer: "原始答案 " + i, outcome: "independent" }]));
	fs.writeFileSync(f.file, JSON.stringify({ version: 1, attempts, pending: ids, bindings }));
	const pending = () => JSON.parse(fs.readFileSync(f.file, "utf8")).pending;
	return { ...f, ids, attempts, source, pending };
}

test("33 offline answers use three independent source checks and survive an idle refresh", async t => {
	const { book, key, bridge, attempts, pending } = await backlog(t, 33);
	const parse = JSON.parse;
	let decoded = 0;
	t.mock.method(JSON, "parse", (text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
		if (typeof text === "string" && text.includes("Delivery snapshot probe")) decoded++;
		return parse(text, reviver);
	});
	assert.deepEqual((await bridge.refresh()).pendingRetests, {});
	assert.deepEqual(pending(), []);
	assert.deepEqual(book(b => b.reviews(key)), attempts);
	assert.equal(decoded, 3);
	assert.deepEqual((await bridge.refresh()).pendingRetests, {});
	assert.equal(decoded, 3);
});

test("an aborted transaction retains its own group while previous groups remain committed", async t => {
	const { root, directory, ids, attempts, pending, bridge, course, book, key } = await backlog(t, 18);
	const db = new DatabaseSync(join(directory.syncRoot!, workspaceKey(root) + ".sqlite"));
	try {
		db.exec("CREATE TRIGGER deny_fixture BEFORE INSERT ON review WHEN NEW.question='" + ids[17] +
			"' BEGIN SELECT RAISE(ABORT,'synthetic write failure'); END");
		const blocked = await bridge.refresh();
		assert.equal(blocked.pendingRetests[course], 2);
		assert.deepEqual(pending(), ids.slice(16));
		assert.deepEqual(book(b => b.reviews(key)), Object.fromEntries(Object.entries(attempts).slice(0, 16)));
		db.exec("DROP TRIGGER deny_fixture");
		assert.deepEqual((await bridge.refresh()).pendingRetests, {});
		assert.deepEqual(book(b => b.reviews(key)), attempts);
		assert.deepEqual(pending(), []);
	} finally { db.close(); }
});

test("a missing question and a damaged winner preserve their pending markers without blocking a healthy neighbor", async t => {
	const { directory, course, first, second, root, key, legacy, book, file, bridge } = await fixture(t);
	const missing = hashText("not here");
	const local = { time: 20, outcome: "independent" } satisfies RetestAttempt;
	legacy({ [first]: local, [missing]: local, [second]: local });
	const db = new DatabaseSync(join(directory.syncRoot!, workspaceKey(root) + ".sqlite"));
	try {
		db.prepare("INSERT INTO review VALUES(?,?,?,?)").run(key, first, 5, "{");
		assert.equal((await bridge.refresh()).pendingRetests[course], 2);
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pending, [first, missing]);
		assert.deepEqual(book(b => b.reviews(key)), { [second]: local });
		assert.equal(db.prepare("SELECT value FROM review WHERE question=?").get(first)?.value, "{");
	} finally { db.close(); }
});

test("source and local revision are checked again across group boundaries", async t => {
	const { book, key, source, ids, file, directory, course, pending } = await backlog(t, 17);
	const first = ids[0]!, last = ids[16]!;
	const original = retestJournal(directory, course);
	book(b => {
		let calls = 0;
		const wrapped: Book = { ...b, deliverReviews(id, items) {
			const result = b.deliverReviews(id, items);
			if (++calls === 1) {
				b.publish({ ...source, revision: 3, attempts: source.attempts.map(q =>
					q.id === last ? { ...q, question: "老师重写后的原题" } : q) });
				const edited = JSON.parse(fs.readFileSync(file, "utf8"));
				edited.attempts[first].answer = "来自其他窗口的新答案";
				fs.writeFileSync(file, JSON.stringify(edited));
			}
			return result;
		} };
		deliverRetests(directory, course, original, wrapped, key);
	});
	assert.deepEqual(pending(), [first]);
	assert.equal(book(b => b.reviews(key)[last]), undefined);
	const current = retestJournal(directory, course);
	assert.deepEqual(current.superseded, [last]);
	assert.equal(current.attempts[first]?.answer, "来自其他窗口的新答案");
	assert.equal(current.attempts[last]?.answer, "原始答案 16");
});
