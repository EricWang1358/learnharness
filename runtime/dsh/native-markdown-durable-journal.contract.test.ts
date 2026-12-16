import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId, type ContentBlock } from "@deepseek-ai/dsh-llm";
import {
	buildSessionHeader, SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, type Session, type SessionHeader,
} from "@deepseek-ai/dsh-session";
import PersistedSessionDataService from "@deepseek-ai/dsh-session-data-persisted";
import { sessionFormatLogFilename } from "@deepseek-ai/dsh-session-format";
import { historicalSessionFormatCatalog } from "@deepseek-ai/dsh-session-format-catalog";
import type SessionPersistence from "@deepseek-ai/dsh-session-persistence";
import { JsonlSessionPersistence, type JsonlCompression } from "@deepseek-ai/dsh-session-persistence-jsonl";
import SessionProjectionRegistry from "@deepseek-ai/dsh-session-projection";
import SqliteSessionQueryEngine from "@deepseek-ai/dsh-session-query-sqlite";
import SessionStore from "@deepseek-ai/dsh-session-store";
import type {} from "@deepseek-ai/dsh-tool-present";
import type { DshMarkdownLookup } from "../../src/core/contracts/dsh-classroom.ts";
import { nativeMarkdownCitation, type OwnedNativeMarkdownReader } from "./markdown-artifact.ts";
import {
	MAX_NATIVE_PLAIN_JOURNAL_BYTES, MAX_NATIVE_PLAIN_JOURNAL_EVENTS,
	readNativeMarkdownFromFlushedPlainJournal, readOwnedPlainMarkdownCitation,
	type OwnedNativeJournalLease, type OwnedNativeJournalStore,
} from "./native-markdown-journal.ts";

const id = SessionId("chat_journal_1234abcd");
const inputId = "msg_fixture_durable_note";
const name = "owned-note.md";
const note = "# 树高\n\n只数边。\n";
const maxPhysicalBytes = MAX_NATIVE_PLAIN_JOURNAL_BYTES;
const maxEvents = MAX_NATIVE_PLAIN_JOURNAL_EVENTS;
const turn = 2;
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

async function fixture(t: TestContext, compression: JsonlCompression = "none") {
	const root = await mkdtemp(join(await realpath(tmpdir()), "lh-dsh-native-journal-"));
	const ctx = new Context();
	// The mounted persistence class is stock; the fixture calls its writer explicitly
	// so no plugin's asynchronous session/event queue can make the before-flush test racy.
	// The live store still exposes this same SessionId to the real query engine.
	const liveContext = ctx.isolate("sessionPersistence");
	const store = ctx.plugin(SessionStore);
	const projections = ctx.plugin(SessionProjectionRegistry);
	const provider = ctx.plugin(JsonlSessionPersistence, { root, compression, listConcurrency: 1 });
	const liveData = liveContext.plugin(PersistedSessionDataService);
	const query = ctx.plugin(SqliteSessionQueryEngine, { path: ":memory:", openAt: "never" });
	let releaseLive: (() => Promise<void>) | undefined;
	t.after(async () => {
		try {
			await releaseLive?.();
			await query.dispose();
			await liveData.dispose();
			await provider.dispose();
			await projections.dispose();
			await store.dispose();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
	await Promise.all([store, projections, provider, liveData, query].map(fiber => fiber.await()));
	const cwd = join(root, "owned-course");
	await mkdir(cwd, { mode: 0o700 });
	const header = buildSessionHeader(id, { cwd, createdAt: 1_800_000_000_000 });
	const data = await liveContext.sessionData.create(header);
	const live = ctx.sessions.prepare(data, { mode: "create" });
	const detach = ctx.sessions.enter(live);
	releaseLive = async () => { detach(); await data.close(); };
	ctx.sessions.announce(live);
	return { ctx, root, cwd, live, header, persistence: ctx.sessionPersistence };
}

function syntheticCourse(session: Session, cwd: string) {
	// Valid typed events built by the original Session/LLM factories. This is
	// not a model call, a physical note publication, or a Win32 file receipt.
	const reply = (step: number, content: ContentBlock[]) => {
		const message = createAssistantMessage({ content, source: { provider: "fixture", model: "fixture" } });
		session.append("assistant/message", { turn, step, message, stream: [] }, { surfaceOp: "append" });
		return message.id;
	};
	const tool = (step: number, name: string, args: Record<string, unknown>, delivered: boolean) => {
		session.append("step/start", { turn, step });
		const callId = ToolCallId("fixture-call-" + step);
		const raw = JSON.stringify(args);
		reply(step, [{ type: "tool-call", id: callId, name, arguments: raw }]);
		const call = session.append("tool/call", { turn, step, callId, name, arguments: raw });
		const path = join(cwd, "owned-note.md");
		if (delivered) session.append("deliverables/presented", { turn, callId, files: [{ path }] });
		const message = createToolResultMessage({ callId, content: [{ type: "text", text: "ok" }], isError: false });
		session.append("tool/result", { turn, step, message, ...(delivered ? {} : { meta: { path, operation: "create" } }) },
			{ surfaceOp: "append", sourceEventSeqs: [call.seq] });
		session.append("step/end", { turn, step });
	};
	session.append("turn/start", { turn: 1 });
	session.append("turn/end", { turn: 1, reason: { kind: "completed" } });
	session.append("turn/start", { turn });
	const input = createUserMessage({
		source: { kind: "user", learnharnessInputId: inputId },
		content: [{ type: "text", text: "Synthetic lesson." }],
	});
	session.append("user/message", input, { surfaceOp: "append" });
	tool(1, "write", { file_path: name, content: note }, false);
	tool(2, "present", { files: [{ path: name }] }, true);
	session.append("step/start", { turn, step: 3 });
	const replyId = reply(3, [{ type: "text", text: "Fixed synthetic final reply." }]);
	session.append("step/end", { turn, step: 3 });
	const end = session.append("turn/end", { turn, reason: { kind: "completed" } });
	assert.equal(session.seq, end.seq + 1);
	return { lookup: { sessionId: session.id, inputId, replyId, view: "managed-dsh" } satisfies DshMarkdownLookup, through: session.seq };
}

function exceedPlaintextBound(session: Session) {
	session.append("user/message", createUserMessage({ source: { kind: "user" },
		content: [{ type: "text", text: "x".repeat(maxPhysicalBytes + 1) }] }), { surfaceOp: "append" });
}

type Permit = OwnedNativeJournalLease;
type Stage = "stat" | "open" | "read" | "close";

// Keep the observations outside the real opt-in reader. All IO still
// goes through the original locked DSH JSONL provider.
function observedStore(persistence: SessionPersistence, observe: (stage: Stage) => void): OwnedNativeJournalStore {
	return {
		identity: persistence.identity,
		stat(id, options) { observe("stat"); return persistence.stat(id, options); },
		async open(id, access, options) {
			observe("open");
			const held = await persistence.open(id, access, options);
			return {
				id: held.id, header: held.header, inheritedEventCount: held.inheritedEventCount, access: held.access,
				async read(offset, limit, opts) {
					const result = await held.read(offset, limit, opts);
					observe("read");
					return result;
				},
				async close() { await held.close(); observe("close"); },
			};
		},
	};
}

function readPersistedCitation(
	persistence: SessionPersistence, permit: Permit | undefined, lookup: DshMarkdownLookup,
	cwd: string, request: AbortSignal, observe: (stage: Stage) => void = () => {},
) {
	return readOwnedPlainMarkdownCitation(observedStore(persistence, observe), permit && Object.freeze(permit), lookup, cwd, request);
}

test("stock live-preferred query already sees the completed note, a real read handle does not until we store its exact flushed cut", async t => {
	const f = await fixture(t);
	const writer = await f.persistence.create(f.header);
	try {
		await writer.flush(); // Materialize only the current-format header.
		const { lookup, through } = syntheticCourse(f.live, f.cwd);
		const visible = await f.ctx.sessionQuery.readSession(id);
		const projected = nativeMarkdownCitation(visible, lookup, f.cwd);
		assert.ok(projected);
		assert.equal(projected.sha256, hash(note));
		const headerOnly = await f.persistence.open(id, "read");
		try {
			assert.equal(headerOnly.access, "read");
			assert.deepEqual((await headerOnly.read(0, through + 1)).events, []);
		} finally { await headerOnly.close(); }

		const owner = new AbortController();
		const request = new AbortController();
		const stages: Stage[] = [];
		assert.equal(await readPersistedCitation(f.persistence, undefined, lookup, f.cwd, request.signal, s => stages.push(s)), undefined);
		assert.equal(stages.length, 0);

		await writer.append(await f.live.readEvents(SessionLogOffset(0), through));
		await writer.flush();
		const permit: Permit = Object.freeze({
			instance: f.persistence.identity, header: f.header, through, owner: owner.signal,
			isCurrent: () => f.ctx.sessions.get(id) === f.live && f.live.seq === through,
		});
		const cold = await readPersistedCitation(f.persistence, permit, { ...lookup, outputId: projected.id }, f.cwd,
			request.signal, s => stages.push(s));
		assert.deepEqual(cold, projected, "the original durable citation equals the observation, not the other way round");
		assert.deepEqual(stages, ["stat", "open", "read", "close", "stat"]);
		// The file reader is a stand-in here, not a Windows FILE_ID/ACL
		// attestation. The session log on the other side really is persisted.
		assert.ok(cold);
		const identity = Object.freeze({ volume: "12".repeat(8), fileId: "ab".repeat(16) });
		const retained = Object.freeze({ citation: cold, identity });
		const native: OwnedNativeMarkdownReader = {
			lifetime: owner.signal,
			currentWrite: () => retained,
			readHeld: async () => ({ identity, bytes: Buffer.from(note) }),
		};
		assert.deepEqual(await readNativeMarkdownFromFlushedPlainJournal(
			f.persistence, permit, { ...lookup, outputId: cold.id }, f.cwd, native, request.signal,
		), { id: cold.id, name, size: Buffer.byteLength(note), view: "managed-dsh-native", text: note });
		const wrongOwner = { ...native, lifetime: new AbortController().signal };
		const wrongOwnerStages: Stage[] = [];
		assert.equal(await readNativeMarkdownFromFlushedPlainJournal(
			observedStore(f.persistence, s => wrongOwnerStages.push(s)),
			permit, { ...lookup, outputId: cold.id }, f.cwd, wrongOwner, request.signal,
		), undefined);
		assert.deepEqual(wrongOwnerStages, [], "a different owner must not reach even the metadata lookup");

		let changedTurn = false;
		const currentBeforeRead = Object.freeze({ ...permit, isCurrent: () => !changedTurn && permit.isCurrent() });
		let reads = 0;
		const nativeWithNewTurn = { ...native, async readHeld() {
			reads += 1;
			changedTurn = true;
			return { identity, bytes: Buffer.from(note) };
		} };
		assert.equal(await readNativeMarkdownFromFlushedPlainJournal(
			f.persistence, currentBeforeRead, { ...lookup, outputId: cold.id }, f.cwd, nativeWithNewTurn, request.signal,
		), undefined, "a newer turn invalidates the joined result even when the bytes and original file identity match");
		assert.equal(reads, 1);
		const checkedReadOnly = await f.persistence.open(id, "read");
		try {
			await assert.rejects(checkedReadOnly.append([]), { name: "SessionReadOnlyError" });
			await assert.rejects(checkedReadOnly.flush(), { name: "SessionReadOnlyError" });
			assert.equal(checkedReadOnly.inheritedEventCount, 0);
		} finally { await checkedReadOnly.close(); }

		for (const result of [
			await readPersistedCitation(f.persistence, permit, { ...lookup, sessionId: "chat_other_1234abcd" }, f.cwd, request.signal),
			await readPersistedCitation(f.persistence, permit, lookup, dirname(f.cwd), request.signal),
			await readPersistedCitation(f.persistence, { ...permit, instance: Symbol() }, lookup, f.cwd, request.signal),
			await readPersistedCitation(f.persistence, { ...permit, header: { ...f.header, createdAt: f.header.createdAt + 1 } },
				lookup, f.cwd, request.signal),
			await readPersistedCitation(f.persistence, { ...permit, through: SessionLogOffset(maxEvents + 1) }, lookup, f.cwd, request.signal),
		]) assert.equal(result, undefined);

		const late: Stage[] = [];
		assert.equal(await readPersistedCitation(f.persistence, permit, lookup, f.cwd, request.signal, stage => {
			late.push(stage);
			if (stage === "read") request.abort();
		}), undefined);
		assert.deepEqual(late, ["stat", "open", "read", "close"], "request cancellation after the real read releases the official handle");
		late.length = 0;
		assert.equal(await readPersistedCitation(f.persistence, permit, lookup, f.cwd, new AbortController().signal, stage => {
			late.push(stage);
			if (stage === "read") owner.abort();
		}), undefined);
		assert.deepEqual(late, ["stat", "open", "read", "close"], "owner revocation independently drops the result and closes the handle");
		const preAborted = new AbortController();
		preAborted.abort();
		await assert.rejects(f.persistence.open(id, "read", { signal: preAborted.signal }), { name: "AbortError" });
	} finally { await writer.close(); }
});

test("a new live turn invalidates the old scope; a longer stored generation also cannot satisfy its exact through cut", async t => {
	const f = await fixture(t);
	const writer = await f.persistence.create(f.header);
	try {
		const { lookup, through } = syntheticCourse(f.live, f.cwd);
		await writer.append(await f.live.readEvents());
		await writer.flush();
		const owner = new AbortController();
		const request = new AbortController();
		const permit: Permit = {
			instance: f.persistence.identity, header: f.header, through, owner: owner.signal,
			isCurrent: () => f.ctx.sessions.get(id) === f.live && f.live.seq === through,
		};
		const before = await f.persistence.stat(id);
		f.live.append("turn/start", { turn: turn + 1 });
		assert.equal((await f.ctx.sessionQuery.readSession(id)).events.at(-1)?.type, "turn/start");
		assert.equal((await f.persistence.stat(id))?.revision, before?.revision, "the new live phase is not yet on disk");
		const steps: Stage[] = [];
		assert.equal(await readPersistedCitation(f.persistence, permit, lookup, f.cwd, request.signal, stage => steps.push(stage)), undefined);
		assert.equal(steps.length, 0);
		f.live.append("turn/end", { turn: turn + 1, reason: { kind: "completed" } });
		await writer.append(await f.live.readEvents(through));
		await writer.flush();

		// Isolate the through+one guard even if a caller checks ownership but
		// forgets that the generation advanced. This is not a real owner lease.
		const intentionallyStaleFence = { ...permit, isCurrent: () => true };
		assert.equal(await readPersistedCitation(f.persistence, intentionallyStaleFence, lookup, f.cwd, request.signal,
			stage => steps.push(stage)), undefined);
		assert.deepEqual(steps, ["stat", "open", "read", "close"]);
	} finally { await writer.close(); }
});

test("an oversized plaintext journal and a real migration-required generation do not open for evidence", async t => {
	const f = await fixture(t);
	const writer = await f.persistence.create(f.header);
	const { lookup, through } = syntheticCourse(f.live, f.cwd);
	try {
		f.live.append("turn/start", { turn: turn + 1 });
		exceedPlaintextBound(f.live);
		f.live.append("turn/end", { turn: turn + 1, reason: { kind: "completed" } });
		await writer.append(await f.live.readEvents());
		await writer.flush();
	} finally { await writer.close(); }
	const oversized = await f.persistence.stat(id);
	assert.ok(oversized?.sizeBytes && oversized.sizeBytes > maxPhysicalBytes && oversized.location?.kind === "jsonl");
	const permit: Permit = {
		instance: f.persistence.identity, header: f.header, through, owner: new AbortController().signal, isCurrent: () => true,
	};
	const stages: Stage[] = [];
	const request = new AbortController();
	assert.equal(await readPersistedCitation(f.persistence, permit, lookup, f.cwd, request.signal, s => stages.push(s)), undefined);
	assert.deepEqual(stages, ["stat"]);
	// Replace ONLY the synthetic fixture's closed current generation with an
	// authentic v3 header-only artifact, encoded by the installed catalog.
	const dir = dirname(oversized.location.path);
	const legacyName = sessionFormatLogFilename(3);
	const path = join(dir, legacyName);
	const legacy = JSON.stringify(historicalSessionFormatCatalog.encodeCurrentHeader({
		...f.header, delegationDepth: 0, version: 3,
	}, 0)) + "\n";
	await unlink(oversized.location.path);
	await writeFile(path, legacy, { flag: "wx", mode: 0o600 });
	const baseline = await readdir(dir);
	assert.equal((await f.persistence.stat(id))?.formatStatus, "migration-required");
	stages.length = 0;
	assert.equal(await readPersistedCitation(f.persistence, permit, lookup, f.cwd, request.signal, s => stages.push(s)), undefined);
	assert.deepEqual(stages, ["stat"], "the historical source is not even prepared via open");
	assert.deepEqual(await readdir(dir), baseline);
	assert.equal(await readFile(path, "utf8"), legacy);
});

test("real compressed storage can look physically small without providing a logical size or event count bound", async t => {
	const f = await fixture(t, "zstd");
	const writer = await f.persistence.create(f.header);
	const { lookup, through } = syntheticCourse(f.live, f.cwd);
	try {
		f.live.append("turn/start", { turn: turn + 1 });
		exceedPlaintextBound(f.live);
		f.live.append("turn/end", { turn: turn + 1, reason: { kind: "completed" } });
		await writer.append(await f.live.readEvents());
		await writer.flush();
		const snapshot = await f.persistence.stat(id);
		assert.equal(snapshot?.formatStatus, "current");
		assert.equal(snapshot?.eventCount, undefined);
		assert.ok(snapshot?.location?.path.endsWith(".jsonl.zstd"));
		assert.ok(snapshot.sizeBytes && snapshot.sizeBytes < maxPhysicalBytes,
			"physical bytes alone would pass while the known logical payload already exceeds the plaintext bound");
		const permit: Permit = {
			instance: f.persistence.identity, header: f.header, through, owner: new AbortController().signal, isCurrent: () => true,
		};
		const stages: Stage[] = [];
		assert.equal(await readPersistedCitation(f.persistence, permit, lookup, f.cwd, new AbortController().signal,
			s => stages.push(s)), undefined);
		assert.deepEqual(stages, ["stat"], "the plaintext-only fixture never opens or decompresses an unknown compressed journal");
	} finally { await writer.close(); }
});
