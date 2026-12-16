import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { CONCLUDE_ACK_TEXT } from "../../src/core/contracts/chat.ts";
import {
	LegacyFirstRunImportError, readLegacyFirstRunArchive, runLegacyFirstRunImport, type LegacyFirstRunImport,
} from "../../src/server/legacy-first-run-import.ts";

const at = "2026-12-13T00:00:00.000Z";
const timestamp = Date.parse(at);
const json = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
const text = (text: string) => ({ type: "text", text });
const user = { id: "user_A", role: "user", timestamp, content: [text("Help me count the pairs."), { type: "image", data: "PRIVATE_IMAGE_BLOB" }] };
const tool = (id: string, name: string, args: object) => ({ type: "toolCall", id, name, arguments: args });
const reply = (id: string, content: unknown[], stopReason = "toolUse") => ({
	id, role: "assistant", timestamp, stopReason, content,
	provider: "PRIVATE_MODEL_PROVIDER", diagnostics: [{ responseId: "PRIVATE_DIAGNOSTICS" }],
});
const result = (id: string, toolCallId: string, toolName: string, details: unknown, body = "PRIVATE_TOOL_BODY", isError = false) => ({
	id, role: "toolResult", timestamp, toolCallId, toolName, isError, details, content: [text(body)],
});

function lesson(id: string, messages: unknown[] = [user], kind = "teach") {
	return { id, title: "Counting", createdAt: at, updatedAt: at, kind, messages, version: 2 };
}

function fixture(t: TestContext) {
	const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "lh-first-run-")));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	const source = join(temp, "old-electron", "data");
	const chats = join(source, "chats");
	const profile = join(temp, "new-fork");
	const graph = join(source, "graph");
	mkdirSync(chats, { recursive: true });
	mkdirSync(graph);
	mkdirSync(profile);
	const chat = join(chats, "chat_A.json");
	json(chat, lesson("chat_A"));
	function request(overrides: Partial<Extract<LegacyFirstRunImport, { kind: "import" }>> = {}) {
		return { kind: "import" as const, sourceDataDir: source, forkProfileDir: profile, verifySourceClosed: () => true, ...overrides };
	}
	return { temp, source, chats, graph, profile, chat, request };
}

function code(expected: LegacyFirstRunImportError["code"]) {
	return (error: unknown) => error instanceof LegacyFirstRunImportError && error.code === expected;
}

test("one read-only archive preserves text, original anchors and confirmed progress; paths and hidden state stay behind", async t => {
	const { temp, source, chats, graph, profile, chat, request } = fixture(t);
	t.mock.method(globalThis, "fetch", () => assert.fail("archiving must not make network requests"));
	const notesFile = join(graph, "sources.json");
	const outside = join(temp, "SECRET_ABSOLUTE_DIRECTORY");
	mkdirSync(outside);
	const notePath = join(outside, "notes.md");
	writeFileSync(notePath, "PRIVATE_OUTSIDE_NOTES_BODY");
	const inRootNote = join(source, "within.md");
	writeFileSync(inRootNote, "PRIVATE_UNATTESTED_NOTES_BODY");
	json(notesFile, {
		src_aaaa: { id: "src_aaaa", filePath: notePath, importedAt: at, extractions: [{ secret: "PRIVATE_NOTE_LEDGER" }] },
		src_bbbb: { id: "src_bbbb", filePath: inRootNote, importedAt: at },
	});
	const forbidden = ["auth.json", "settings.json", "cookies.json", "jobs.json", "plugin-tasks.json", "graph/nodes.jsonl"];
	for (const name of forbidden) writeFileSync(join(source, name), "NOT EVEN JSON. PRIVATE_UNAPPROVED_FILE");

	const answered = { kind: "quiz", dontKnow: false, answers: [{ value: "four" }], answeredAt: at, correctIndices: [0], explanation: "PRIVATE_ANSWER_DETAILS" };
	const full = lesson("chat_A", [
		user,
		reply("assistant_A", [
			{ type: "thinking", thinking: "PRIVATE_REASONING" }, text("A pair is two."),
			tool("visible", "send_to_user", { message: "Two pairs give four." }),
			tool("orphan-output", "send_to_user", { message: "PRIVATE_UNCONFIRMED_OUTPUT" }),
			text("Now count another pair."),
			tool("quiz-A", "quiz", { question: "PRIVATE_QUIZ_ARGUMENTS", correctAnswer: "PRIVATE_CORRECT_ANSWER" }),
			tool("probe-close", "probe_done", { rationale: "PRIVATE_PROBE_RATIONALE" }),
		]),
		result("r_visible", "visible", "send_to_user", null),
		result("r_answered", "quiz-A", "quiz", answered),
		result("r_probeclose", "probe-close", "probe_done", { ok: true }),
		reply("pending_ask", [tool("waiting", "quiz", { modelSolution: "PRIVATE_UNANSWERED_SOLUTION" })]),
		result("r_failed", "waiting", "quiz", { correctAnswer: "PRIVATE_FAILED_ANSWER" }, "PRIVATE_FAILED_BODY", true),
		reply("reply_in_progress", [text("PRIVATE_DEFERRED_TEXT")], "deferred"),
		{ id: "job-marker", role: "custom", customType: "subagent-steer", timestamp, content: "PRIVATE_PENDING_JOB" },
	]);
	json(chat, {
		...full, antigravityResume: { token: "PRIVATE_NATIVE_TOKEN" },
		cookie: "PRIVATE_COOKIE_VALUE", sideChats: [{ contextSnapshot: "PRIVATE_UNSENT_SIDE", pending: true }],
	});
	const practice = join(chats, "chat_P.json");
	const oldPractice = lesson("chat_P", [
		reply("p_pose", [tool("problem", "problem", { modelSolution: "PRIVATE_PRECOMMITTED_SOLUTION" })]),
		result("r_pose", "problem", "problem", null),
		reply("p_finish", [tool("finish", "conclude", { outcome: "solvedWithHints", verdict: "PRIVATE_VERDICT" })]),
		result("r_finished", "finish", "conclude", null, CONCLUDE_ACK_TEXT),
	], "practice");
	const { version: _version, ...unstamped } = oldPractice;
	json(practice, unstamped); // existing v1 convention
	const before = new Map([chat, notePath, inRootNote, practice, notesFile, ...forbidden.map(name => join(source, name))]
		.map(path => [path, readFileSync(path)] as const));

	assert.deepEqual(await runLegacyFirstRunImport({ kind: "skip" }), { status: "skipped" });
	assert.deepEqual(readdirSync(profile), []);
	assert.equal(readLegacyFirstRunArchive(profile), undefined);
	const imported = await runLegacyFirstRunImport(request());
	assert.equal(imported.status, "imported");
	const archive = readLegacyFirstRunArchive(profile);
	assert.ok(archive);
	assert.deepEqual(archive.manifest, imported.manifest);
	assert.deepEqual(archive.manifest.counts, { lessons: 2, messages: 3, completed: 3, notesWithoutBody: 2 });
	assert.equal(archive.manifest.version, 1);
	const [teaching, practiceArchive] = archive.payload.lessons;
	assert.equal(teaching?.id, "chat_A");
	assert.deepEqual(teaching?.messages[0]?.parts, [{ id: "user_A-t0", text: "Help me count the pairs." }]);
	assert.deepEqual(teaching?.messages[1]?.parts.map(part => part.id), ["assistant_A-t0", "assistant_A-t1", "assistant_A-t3"]);
	assert.deepEqual(teaching?.completed, [
		{ kind: "question-answered", messageId: "assistant_A", contentIndex: 5, resultMessageId: "r_answered" },
		{ kind: "probe-completed", messageId: "assistant_A", contentIndex: 6, resultMessageId: "r_probeclose" },
	]);
	assert.deepEqual(practiceArchive?.messages, [{ id: "p_finish", role: "assistant", timestamp, parts: [] }]);
	assert.deepEqual(practiceArchive?.completed, [
		{ kind: "practice-concluded", messageId: "p_finish", contentIndex: 0, resultMessageId: "r_finished", outcome: "solvedWithHints" },
	]);
	assert.deepEqual(archive.payload.notes, [
		{ id: "src_aaaa", label: "notes.md", importedAt: at, body: "unavailable" },
		{ id: "src_bbbb", label: "within.md", importedAt: at, body: "unavailable" },
	]);
	const artifact = join(profile, "legacy-archive");
	const published = readFileSync(artifact, "utf8");
	assert.doesNotMatch(published, /PRIVATE_|SECRET_ABSOLUTE_DIRECTORY/);
	assert.ok(!published.includes(source) && !published.includes(notePath));
	assert.deepEqual(readdirSync(profile), ["legacy-archive"]);
	if (process.platform !== "win32") assert.equal(statSync(artifact).mode & 0o077, 0);
	for (const [path, bytes] of before) assert.deepEqual(readFileSync(path), bytes);
	assert.equal((await runLegacyFirstRunImport(request())).status, "already-imported");

	const otherSource = join(temp, "other-data");
	mkdirSync(join(otherSource, "chats"), { recursive: true });
	writeFileSync(join(otherSource, "chats", "chat_A.json"), before.get(chat)!);
	await assert.rejects(runLegacyFirstRunImport(request({ sourceDataDir: otherSource })), code("different-archive"));
	json(chat, { ...full, title: "Changed since import" });
	await assert.rejects(runLegacyFirstRunImport(request()), code("different-archive"));
	assert.equal(readFileSync(artifact, "utf8"), published);
});

test("an uncertain result or reused native call ID is not completed progress", async t => {
	const { profile, chat, request } = fixture(t);
	const finish = { kind: "quiz", dontKnow: true, answers: [{ value: "uncertain" }], answeredAt: at };
	json(chat, lesson("chat_A", [
		reply("checkOne", [tool("reuse", "quiz", {})]),
		result("ambiguous", "reuse", "quiz", { ...finish, dontKnow: false }),
		reply("checkTwo", [tool("reuse", "quiz", {}), tool("dont-know", "quiz", {}), tool("declined", "probe_done", {}), tool("torn", "explain", {})]),
		result("unknown", "dont-know", "quiz", finish),
		result("declined-reply", "declined", "probe_done", { ok: false }),
		result("torn-reply", "torn", "explain", { kind: "explain" }),
		reply("orphan_conclusion", [tool("orphan", "conclude", { outcome: "solved" })]),
		result("r_orphan", "orphan", "conclude", null, CONCLUDE_ACK_TEXT),
	], "practice"));
	await runLegacyFirstRunImport(request());
	assert.deepEqual(readLegacyFirstRunArchive(profile)?.payload.lessons[0]?.completed, []);
});

test("invalid schema, unsafe keys, overlaps, links, nonempty profiles and oversize input fail closed", async t => {
	const { temp, source, graph, profile, chat, request } = fixture(t);
	const original = readFileSync(chat);
	for (const bad of [
		{ ...lesson("chat_A"), version: 99 },
		lesson("not_the_filename"),
		lesson("chat_A", [user, user]),
		lesson("chat_A", [{ id: "legacy_view", role: "user", parts: [] }]),
	]) {
		json(chat, bad);
		await assert.rejects(runLegacyFirstRunImport(request()), code("invalid-source"));
		assert.deepEqual(readdirSync(profile), []);
	}
	writeFileSync(chat, '{"__proto__":{"injected":true}}');
	await assert.rejects(runLegacyFirstRunImport(request()), code("invalid-source"));
	writeFileSync(chat, original);
	const sources = join(graph, "sources.json");
	writeFileSync(sources, '{"constructor":{"id":"src_aaaa"}}');
	await assert.rejects(runLegacyFirstRunImport(request()), code("invalid-source"));
	rmSync(sources);
	const version = join(graph, "format.json");
	json(version, { version: 99 });
	await assert.rejects(runLegacyFirstRunImport(request()), code("invalid-source"));
	rmSync(version);

	await assert.rejects(runLegacyFirstRunImport(request({ forkProfileDir: source })), code("invalid-location"));
	await assert.rejects(runLegacyFirstRunImport(request({ forkProfileDir: temp })), code("invalid-location"));
	const nested = join(source, "nested-fork");
	mkdirSync(nested);
	await assert.rejects(runLegacyFirstRunImport(request({ forkProfileDir: nested })), code("invalid-location"));
	writeFileSync(join(profile, "dsh"), "keep my existing profile intact");
	await assert.rejects(runLegacyFirstRunImport(request()), code("target-not-empty"));
	rmSync(join(profile, "dsh"));
	const outside = join(temp, "outside.json");
	writeFileSync(outside, original);
	rmSync(chat);
	linkSync(outside, chat);
	await assert.rejects(runLegacyFirstRunImport(request()), code("invalid-source"));
	rmSync(chat);
	if (process.platform !== "win32") {
		symlinkSync(outside, chat);
		await assert.rejects(runLegacyFirstRunImport(request()), code("invalid-source"));
		rmSync(chat);
		const alias = join(temp, "source-alias");
		symlinkSync(source, alias, "dir");
		await assert.rejects(runLegacyFirstRunImport(request({ sourceDataDir: alias })), code("invalid-location"));
	}
	writeFileSync(chat, original);
	truncateSync(chat, 16 * 1024 * 1024 + 1);
	await assert.rejects(runLegacyFirstRunImport(request()), code("size-limit"));
	assert.deepEqual(readdirSync(profile), []);
	assert.deepEqual(readFileSync(outside), original);
});

test("closed-source authority, source byte/identity changes, and staging corruption are rechecked before publication", async t => {
	const { profile, chat, request } = fixture(t);
	await assert.rejects(runLegacyFirstRunImport(request({ verifySourceClosed: () => false })), code("source-not-closed"));
	let check = 0;
	await assert.rejects(runLegacyFirstRunImport(request({ verifySourceClosed: () => ++check === 1 })), code("source-not-closed"));
	assert.deepEqual(readdirSync(profile), []);
	check = 0;
	await assert.rejects(runLegacyFirstRunImport(request({ verifySourceClosed: () => {
		if (++check === 2) json(chat, { ...lesson("chat_A"), title: "Changed during the private stage" });
		return true;
	} })), code("source-changed"));
	assert.deepEqual(readdirSync(profile), []);
	check = 0;
	await assert.rejects(runLegacyFirstRunImport(request({ verifySourceClosed: () => {
		if (++check === 2) {
			const next = chat + ".replacement";
			writeFileSync(next, readFileSync(chat));
			renameSync(next, chat); // Same bytes, a different filesystem identity.
		}
		return true;
	} })), code("source-changed"));
	assert.deepEqual(readdirSync(profile), []);
	check = 0;
	await assert.rejects(runLegacyFirstRunImport(request({ verifySourceClosed: () => {
		if (++check === 2) {
			const [stage] = readdirSync(profile);
			assert.match(stage ?? "", /^\.legacy-archive\.tmp-/);
			writeFileSync(join(profile, stage!), "invalid staged bytes");
		}
		return true;
	} })), code("storage-unavailable"));
	assert.deepEqual(readdirSync(profile), []);

	const archive = join(profile, "legacy-archive");
	writeFileSync(archive, '{"manifest":{"version":1},"payload":{}}');
	assert.throws(() => readLegacyFirstRunArchive(profile), code("archive-invalid"));
	await assert.rejects(runLegacyFirstRunImport(request()), code("archive-invalid"));
	assert.equal(readFileSync(archive, "utf8"), '{"manifest":{"version":1},"payload":{}}');
});

const moduleUrl = new URL("../../src/server/legacy-first-run-import.ts", import.meta.url).href;
const exec = promisify(execFile);

test("a stopped process leaves only a private stage; retry publishes a whole archive without deleting unknown remnants", async t => {
	const { source, profile, request } = fixture(t);
	const program = `
		import {runLegacyFirstRunImport} from ${JSON.stringify(moduleUrl)};
		let check=0;
		await runLegacyFirstRunImport({kind:"import", sourceDataDir:process.argv[1], forkProfileDir:process.argv[2],
			verifySourceClosed:()=>{if(++check===2) process.exit(73); return true}});
	`;
	await assert.rejects(exec(process.execPath, ["--input-type=module", "-e", program, source, profile], { timeout: 8_000 }),
		error => (error as { code: number }).code === 73);
	assert.equal(readLegacyFirstRunArchive(profile), undefined);
	const [stage] = readdirSync(profile);
	assert.match(stage ?? "", /^\.legacy-archive\.tmp-/);
	if (process.platform !== "win32") assert.equal(statSync(join(profile, stage!)).mode & 0o077, 0);
	assert.equal((await runLegacyFirstRunImport(request())).status, "imported");
	assert.deepEqual(readdirSync(profile).sort(), [stage, "legacy-archive"]);
	assert.equal(readLegacyFirstRunArchive(profile)?.manifest.counts.lessons, 1);

	// Model a stop just after publication, before cleanup of its own link.
	const artifact = join(profile, "legacy-archive");
	const cleanupStage = join(profile, ".legacy-archive.tmp-00000000-0000-0000-0000-000000000000");
	linkSync(artifact, cleanupStage);
	assert.equal(readLegacyFirstRunArchive(profile)?.manifest.counts.lessons, 1);
	rmSync(cleanupStage);
	const foreignCopy = join(source, "foreign-link");
	linkSync(artifact, foreignCopy);
	assert.throws(() => readLegacyFirstRunArchive(profile), code("archive-invalid"));
	rmSync(foreignCopy);
	const modified = JSON.parse(readFileSync(artifact, "utf8"));
	modified.payload.lessons[0].title = "Not the manifest's original archive";
	json(artifact, modified);
	assert.throws(() => readLegacyFirstRunArchive(profile), code("archive-invalid"));
});

test("two independent processes cannot replace a published archive", async t => {
	const { source, profile, temp } = fixture(t);
	const gate = join(temp, "synthetic-barrier");
	mkdirSync(gate);
	const program = `
		import {runLegacyFirstRunImport} from ${JSON.stringify(moduleUrl)};
		import {writeFileSync,readdirSync} from "node:fs";
		import {join} from "node:path";
		import {setTimeout as wait} from "node:timers/promises";
		const [,source,profile,gate,worker] = process.argv;
		let check=0;
		const result = await runLegacyFirstRunImport({kind:"import",sourceDataDir:source,forkProfileDir:profile,
			verifySourceClosed:async()=> {
				if(++check===1) return true;
				writeFileSync(join(gate,worker),"private-ready");
				for(let count=0;count<100;count++){ if(readdirSync(gate).length===2) return true; await wait(20); }
				return false;
			}});
		console.log(result.status);
	`;
	const results = await Promise.all(["a", "b"].map(worker => exec(process.execPath,
		["--input-type=module", "-e", program, source, profile, gate, worker], { timeout: 10_000 })));
	assert.deepEqual(results.map(result => result.stdout.trim()).sort(), ["already-imported", "imported"]);
	assert.deepEqual(readdirSync(profile), ["legacy-archive"]);
	assert.equal(readLegacyFirstRunArchive(profile)?.manifest.counts.lessons, 1);
});
