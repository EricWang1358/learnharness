import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import {
	managedMarkdownOutput, nativeMarkdownCitation, nativeMarkdownOutput as verifyNativeMarkdownOutput,
	type NativeMarkdownCitation, type NativeMarkdownFileIdentity, type NativeMarkdownWrite,
	type OwnedNativeMarkdownReader,
} from "./markdown-artifact.ts";

const sessionId = "chat_a_fedcba98";
const inputId = "msg_owned_native_input";
const replyId = "reply_owned_native";
const name = "tree-notes.md";
const path = join(process.cwd(), sessionId);
const file = join(path, name);
const text = "# 二叉树\n\n按边数计算树高。\n";
const data = Buffer.from(text);
const digest = createHash("sha256").update(data).digest("hex");
const identity = Object.freeze({ volume: "ab".repeat(8), fileId: "cd".repeat(16) });

function journal(content = text) {
	const events = [
		{ type: "turn/start", seq: 10, data: { turn: 1 } },
		{ type: "user/message", seq: 11, data: { source: { kind: "user", learnharnessInputId: inputId } } },
		{ type: "tool/call", seq: 12, data: { turn: 1, step: 1, name: "write", callId: "write-original", arguments: JSON.stringify({ file_path: name, content }) } },
		{ type: "tool/result", seq: 13, sourceEventSeqs: [12], data: { turn: 1, step: 1, message: { toolCallId: "write-original" }, meta: { operation: "create", path: file } } },
		{ type: "tool/call", seq: 14, data: { turn: 1, step: 2, name: "present", callId: "present-original" } },
		{ type: "deliverables/presented", seq: 15, data: { turn: 1, callId: "present-original", files: [{ path: file }] } },
		{ type: "tool/result", seq: 16, sourceEventSeqs: [14], data: { turn: 1, step: 2, message: { toolCallId: "present-original" } } },
		{ type: "assistant/message", seq: 17, data: { turn: 1, message: { id: replyId } } },
		{ type: "turn/end", seq: 18, data: { turn: 1, reason: { kind: "completed" } } },
	];
	const session = { id: sessionId, cwd: path, createdAt: "2026-01-01T00:00:00.000Z" };
	return { events, session, inheritedEventCount: 0 };
}
type Journal = Parameters<typeof nativeMarkdownCitation>[0];
const proof = (value: unknown = journal()) => value as Journal;
const lookup = { sessionId, inputId, replyId, view: "managed-dsh" as const };
function reference(log = proof()) {
	const cited = nativeMarkdownCitation(log, lookup, path);
	assert.ok(cited);
	return cited;
}

function owner(cited = reference(), override: {
	citation?: NativeMarkdownCitation;
	identity?: NativeMarkdownFileIdentity;
	read?: OwnedNativeMarkdownReader["readHeld"];
} = {}) {
	const life = new AbortController();
	let returned: NativeMarkdownWrite | undefined = Object.freeze({ citation: Object.freeze(override.citation ?? cited), identity: Object.freeze(override.identity ?? identity) });
	const accepted = returned;
	const count = { lookup: 0, file: 0 };
	const reader: OwnedNativeMarkdownReader = {
		lifetime: life.signal,
		currentWrite(actual) {
			count.lookup += 1;
			assert.equal(actual.id, cited.id);
			return returned;
		},
		async readHeld(write, signal) {
			count.file += 1;
			assert.equal(write, accepted);
			assert.equal(signal.aborted, false);
			return override.read ? await override.read(write, signal) : { bytes: data, identity };
		},
	};
	return { reader, life, count, lose() { returned = undefined; }, replace() { if (returned) returned = { ...returned }; } };
}
const select = (cited: NativeMarkdownCitation) => ({ ...lookup, outputId: cited.id });
const nativeMarkdownOutput = (log: Journal, selected: Parameters<typeof verifyNativeMarkdownOutput>[1], cwd: string, reader: OwnedNativeMarkdownReader) =>
	verifyNativeMarkdownOutput(log, selected, cwd, reader, new AbortController().signal);


test("a native citation shares the saved receipt id without including snapshot text or a file path", () => {
	const log = proof();
	const cited = reference(log);
	assert.deepEqual(cited, {
		id: managedMarkdownOutput(log, lookup, path)?.id,
		sessionId, inputId, replyId, name, turn: 1, writerSequence: 12, writeResultSequence: 13, presentSequence: 15,
		writeCallId: "write-original", presentCallId: "present-original", size: data.length, sha256: digest,
	});
	assert.equal(Object.isFrozen(cited), true);
	const saved = managedMarkdownOutput(log, select(cited), path);
	assert.deepEqual(saved, { id: cited.id, name, view: "managed-dsh-snapshot", size: data.length, text });
});

test("a journal must still show the exact same owned course and first new write followed by native presentation", () => {
	const badOutput = { ...lookup, outputId: "0".repeat(64) };
	for (const selected of [badOutput, { ...lookup, sessionId: "chat_b_fedcba98" }, { ...lookup, inputId: "different" },
		{ ...lookup, replyId: "older" }, { ...lookup, view: undefined }]) {
		assert.equal(nativeMarkdownCitation(proof(), selected, path), undefined);
	}
	const base = journal();
	assert.equal(nativeMarkdownCitation(proof(base), lookup, join(path, "other")), undefined);
	assert.equal(nativeMarkdownCitation(proof({ ...base, inheritedEventCount: 1 }), lookup, path), undefined);
	for (const events of [
		base.events.filter(e => e.type !== "deliverables/presented"),
		base.events.map(e => e.type === "tool/result" && e.seq === 13 ? { ...e, data: { ...e.data, meta: { operation: "update", path: file } } } : e),
		base.events.map(e => e.type === "tool/call" && e.seq === 12 ? { ...e, seq: 100 } : e),
	]) {
		assert.equal(nativeMarkdownCitation(proof({ ...base, events }), lookup, path), undefined);
	}
	assert.equal(nativeMarkdownCitation(proof(journal("\0bad")), lookup, path), undefined);
	assert.equal(nativeMarkdownCitation(proof(journal("\ud800")), lookup, path), undefined);
	assert.equal(nativeMarkdownCitation(proof(journal("x".repeat(32 * 1024 + 1))), lookup, path), undefined);
});

test("native history refuses a second learner, another ending or an out-of-order present result without changing snapshots", () => {
	const base = journal();
	const odd = [
		[...base.events.slice(0, 4), { type: "user/message", seq: 13, data: { source: { kind: "learnharness-answer" } } }, ...base.events.slice(4)],
		[...base.events, { type: "turn/end", seq: 19, data: { turn: 1, reason: { kind: "error" } } }],
		base.events.map(e => e.type === "tool/result" && e.seq === 16 ? { ...e, seq: 8 } : e),
	];
	for (const events of odd) {
		const log = proof({ ...base, events });
		assert.ok(managedMarkdownOutput(log, lookup, path), "only the future native read applies this stricter predicate");
		assert.equal(nativeMarkdownCitation(log, lookup, path), undefined);
	}
});

test("only the independently retained original native publish plus matching current bytes can produce the live view", async () => {
	const log = proof();
	const cited = reference(log);
	const { reader, count } = owner(cited);
	const result = await nativeMarkdownOutput(log, select(cited), path, reader);
	assert.deepEqual(result, { id: cited.id, name, view: "managed-dsh-native", size: data.length, text });
	assert.deepEqual(count, { lookup: 2, file: 1 });
	assert.equal(Object.isFrozen(result), true);
});

test("a mismatched or absent journal and an aborted or different retained write do not call the native read", async () => {
	const log = proof();
	const cited = reference(log);
	const canceled = owner(cited);
	canceled.life.abort();
	for (const fixture of [owner(cited, { citation: { ...cited, writeCallId: "replacement" } }),
		owner(cited, { citation: { ...cited, sessionId: "chat_b_fedcba98" } }),
		owner(cited, { identity: { ...identity, fileId: "0".repeat(32) } }), canceled]) {
		assert.equal(await nativeMarkdownOutput(log, select(cited), path, fixture.reader), undefined);
		assert.equal(fixture.count.file, 0);
	}
	const fixture = owner(cited);
	assert.equal(await nativeMarkdownOutput(log, lookup, path, fixture.reader), undefined);
	assert.equal(fixture.count.lookup, 0);
	fixture.lose();
	assert.equal(await nativeMarkdownOutput(log, select(cited), path, fixture.reader), undefined);
	assert.equal(fixture.count.file, 0);
});

test("equal markdown at a different native object, same-size changes, truncation and unknown bytes all fail closed", async () => {
	const log = proof();
	const cited = reference(log);
	const changed = Buffer.from(text);
	changed[0] = 33;
	for (const observed of [
		{ identity: { ...identity, volume: "ee".repeat(8) }, bytes: data },
		{ identity: { ...identity, fileId: "ee".repeat(16) }, bytes: data },
		{ identity, bytes: changed },
		{ identity, bytes: data.subarray(0, data.length - 1) },
		{ identity, bytes: Buffer.concat([data, Buffer.from("a")]) },
		undefined,
	]) {
		const { reader } = owner(cited, { read: async () => observed });
		assert.equal(await nativeMarkdownOutput(log, select(cited), path, reader), undefined);
	}
});

test("lost or replaced native lease and failures or cancellations during an outstanding read never return snapshot text", async () => {
	const log = proof();
	const cited = reference(log);
	let finish: ((value: { bytes: Uint8Array; identity: NativeMarkdownFileIdentity }) => void) | undefined;
	let seen: AbortSignal | undefined;
	const fixture = owner(cited, { read: async (_write, signal) => {
		seen = signal;
		return await new Promise(resolve => { finish = resolve; });
	} });
	const inFlight = nativeMarkdownOutput(log, select(cited), path, fixture.reader);
	assert.ok(seen && finish);
	fixture.life.abort();
	assert.equal(await inFlight, undefined, "abort does not wait for the withheld native reply");
	assert.equal(seen.aborted, true);
	finish({ bytes: data, identity });

	const replaced = owner(cited, { read: async () => {
		replaced.replace();
		return { bytes: data, identity };
	} });
	assert.equal(await nativeMarkdownOutput(log, select(cited), path, replaced.reader), undefined);
	const throwing = owner(cited, { read: async () => { throw new Error("a private native path must not be reported"); } });
	assert.equal(await nativeMarkdownOutput(log, select(cited), path, throwing.reader), undefined);
});

test("canceling the individual read does not authorize a late result or revoke the distinct product owner", async () => {
	const log = proof();
	const cited = reference(log);
	const request = new AbortController();
	let reply: ((value: { bytes: Uint8Array; identity: NativeMarkdownFileIdentity }) => void) | undefined;
	let signal: AbortSignal | undefined;
	const fixture = owner(cited, { read: async (_write, current) => {
		signal = current;
		return await new Promise(resolve => { reply = resolve; });
	} });
	const pending = verifyNativeMarkdownOutput(log, select(cited), path, fixture.reader, request.signal);
	assert.ok(signal && reply);
	request.abort();
	assert.equal(await pending, undefined);
	assert.equal(signal.aborted, true);
	assert.equal(fixture.life.signal.aborted, false);
	reply({ bytes: data, identity });
	assert.deepEqual(fixture.count, { lookup: 1, file: 1 });
});
