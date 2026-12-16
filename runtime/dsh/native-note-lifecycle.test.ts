import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { SessionLogOffset } from "@deepseek-ai/dsh-session";
import { createOwnedNativeNoteLifecycle } from "./native-note-lifecycle.ts";
import { nativeMarkdownCitation, nativeMarkdownOutput, type NativeMarkdownCitation } from "./markdown-artifact.ts";

const sessionId = "chat_proof_e31ca47f";
const inputId = "app-owned-save";
const replyId = "native-complete-reply";
const name = "binary-tree.md";
const text = "# 二叉树\nA 的直接孩子是 B 和 C。\n";
const bytes = Buffer.from(text, "utf8");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const identity = Object.freeze({ volume: "13".repeat(8), fileId: "47".repeat(16) });
const lookup = { sessionId, inputId, replyId, view: "managed-dsh" as const };
const cwd = join(process.cwd(), "synthetic-note-workspace", sessionId);
const path = join(cwd, name);

const log = {
	session: { id: sessionId, cwd, createdAt: "2026-01-01T00:00:00.000Z" },
	inheritedEventCount: 0,
	events: [
		{ type: "turn/start", seq: 10, data: { turn: 1 } },
		{ type: "user/message", seq: 11, data: { source: { kind: "user", learnharnessInputId: inputId } } },
		{ type: "tool/call", seq: 12, data: { turn: 1, step: 1, callId: "write-once", name: "write", arguments: JSON.stringify({ file_path: name, content: text }) } },
		{ type: "tool/result", seq: 13, sourceEventSeqs: [12], data: { turn: 1, step: 1, message: { toolCallId: "write-once" }, meta: { operation: "create", path } } },
		{ type: "tool/call", seq: 14, data: { turn: 1, step: 2, callId: "present-once", name: "present" } },
		{ type: "deliverables/presented", seq: 15, data: { turn: 1, callId: "present-once", files: [{ path }] } },
		{ type: "tool/result", seq: 16, sourceEventSeqs: [14], data: { turn: 1, step: 2, message: { toolCallId: "present-once" } } },
		{ type: "assistant/message", seq: 17, data: { turn: 1, message: { id: replyId } } },
		{ type: "turn/end", seq: 18, data: { turn: 1, reason: { kind: "completed" } } },
	],
} as unknown as Parameters<typeof nativeMarkdownCitation>[0];

function fixture(options?: { read?: (signal: AbortSignal) => Promise<{ bytes: Uint8Array; identity: typeof identity }>; stop?: () => Promise<boolean> }) {
	const lifetime = new AbortController();
	const counts = { reads: 0, stops: 0 };
	const cited = nativeMarkdownCitation(log, lookup, cwd);
	assert.ok(cited);
	let isCurrent = true;
	let sameDurable = true;
	let onCheck: (() => void) | undefined;
	const turn = Object.freeze({ owner: lifetime.signal, sessionId, inputId, turn: 1, isCurrent() {
		const check = onCheck;
		onCheck = undefined;
		check?.();
		return isCurrent;
	} });
	const lifecycle = createOwnedNativeNoteLifecycle(turn);
	assert.ok(lifecycle);
	const intent = Object.freeze({ token: Symbol("synthetic stock executor"), callId: cited.writeCallId,
		sequence: cited.writerSequence, name, size: bytes.length, sha256 });
	const original = Object.freeze({
		...intent, owner: turn, identity,
		async read(signal: AbortSignal) {
			counts.reads += 1;
			return options?.read ? await options.read(signal) : { identity, bytes };
		},
		async stop() {
			counts.stops += 1;
			return options?.stop ? await options.stop() : true;
		},
	});
	const durable = Object.freeze({
		citation: cited, through: SessionLogOffset(19), lifetime: lifecycle.reader.lifetime, isCurrent: () => sameDurable,
	});
	const request = (requestSignal = new AbortController().signal) =>
		nativeMarkdownOutput(log, { ...lookup, outputId: cited.id }, cwd, lifecycle.reader, requestSignal);
	return { turn, lifetime, counts, cited, lifecycle, intent, original, durable, request,
		newTurn() { isCurrent = false; }, replaceDurable() { sameDurable = false; },
		checkOnce(action: () => void) { onCheck = action; } };
}

function retain(f: ReturnType<typeof fixture>) {
	assert.equal(f.lifecycle.reserve(f.intent), true);
	assert.equal(f.lifecycle.retain(f.original), true);
}

function certify(f: ReturnType<typeof fixture>) {
	retain(f);
	assert.equal(f.lifecycle.certify(f.durable), true);
}

test("one trusted write, matching durable citation and original held bytes compose; no earlier state opens a reader", async () => {
	const f = fixture();
	assert.equal(await f.request(), undefined);
	assert.equal(f.lifecycle.retain(f.original), false, "native result cannot reserve its own slot");
	assert.equal(f.lifecycle.certify(f.durable), false, "a stored result cannot invent a native object");
	retain(f);
	assert.equal(await f.request(), undefined);
	assert.equal(f.counts.reads, 0);
	assert.equal(f.lifecycle.certify(f.durable), true);
	assert.deepEqual(await f.request(), { id: f.cited.id, name, view: "managed-dsh-native", size: bytes.length, text });
	assert.deepEqual(f.counts, { reads: 1, stops: 0 });
	assert.equal(await f.lifecycle.stop(), true);
	assert.equal(f.counts.stops, 1);
});

test("unowned, reordered, replayed, wrong-file or already-used original publications cannot replace one slot", async () => {
	const f = fixture();
	for (const intent of [
		{ ...f.intent, name: "OTHER/leaf.md" }, { ...f.intent, name: "NUL.md" }, { ...f.intent, size: 32769 },
		{ ...f.intent, sha256: "unset" }, { ...f.intent, sequence: 0 }, { ...f.intent, callId: "" },
	]) assert.equal(f.lifecycle.reserve(Object.freeze(intent)), false);
	assert.equal(f.lifecycle.reserve(f.intent), true);
	assert.equal(f.lifecycle.reserve(f.intent), false);

	for (const original of [
		{ ...f.original, owner: Object.freeze({ ...f.turn }) }, { ...f.original, token: Symbol() },
		{ ...f.original, sequence: 17 }, { ...f.original, callId: "wrong occurrence" },
		{ ...f.original, size: 29 }, { ...f.original, name: "other.md" },
		{ ...f.original, sha256: "0".repeat(64) },
		{ ...f.original, identity: Object.freeze({ ...identity, fileId: "0".repeat(32) }) },
	]) assert.equal(f.lifecycle.retain(Object.freeze(original)), false);
	assert.equal(f.lifecycle.retain(f.original), true);
	assert.equal(f.lifecycle.retain(f.original), false, "even an exact repeated transfer is not another write");
	assert.equal(await f.request(), undefined);
	assert.deepEqual(f.counts, { reads: 0, stops: 0 });
	assert.equal(await f.lifecycle.stop(), true);
	assert.equal(f.counts.stops, 1);
});

test("no course, source, reply generation or completed durable cut substitution", async () => {
	const f = fixture();
	retain(f);
	for (const patch of [
		{ sessionId: "chat_other_e31ca47f" }, { inputId: "some-other-input" }, { turn: 2 },
		{ writerSequence: 13 }, { writeResultSequence: 12 }, { presentSequence: 19 },
		{ writeCallId: "replay" }, { presentCallId: f.cited.writeCallId }, { replyId: "" },
		{ sha256: "0".repeat(64) }, { size: 1 },
	] satisfies Partial<NativeMarkdownCitation>[]) {
		assert.equal(f.lifecycle.certify(Object.freeze({ ...f.durable,
			citation: Object.freeze({ ...f.cited, ...patch }) })), false);
	}
	assert.equal(f.lifecycle.certify(Object.freeze({ ...f.durable, through: SessionLogOffset(15) })), false);
	assert.equal(f.lifecycle.certify(Object.freeze({ ...f.durable, lifetime: new AbortController().signal })), false);
	assert.equal(f.lifecycle.certify(Object.freeze({ ...f.durable, isCurrent: () => false })), false);
	assert.equal(await f.request(), undefined);
	assert.equal(f.counts.reads, 0);
	assert.equal(f.lifecycle.certify(f.durable), true);
	assert.equal(f.lifecycle.certify(f.durable), false);
	assert.equal(f.lifecycle.reader.currentWrite({ ...f.cited, replyId: "other-reply" }), undefined);
	const current = f.lifecycle.reader.currentWrite(f.cited);
	assert.ok(current);
	assert.equal(await f.lifecycle.reader.readHeld({ ...current }, new AbortController().signal), undefined);
	assert.equal(f.counts.reads, 0);
	f.replaceDurable();
	assert.equal(await f.request(), undefined);
	assert.equal(await f.lifecycle.stop(), true);
	assert.deepEqual(f.counts, { reads: 0, stops: 1 });
});

test("one in-flight native read and irreversible owner loss; late bytes do not fill a view", async () => {
	const held = Promise.withResolvers<{ bytes: Uint8Array; identity: typeof identity }>();
	let carrierSignal: AbortSignal | undefined;
	const f = fixture({ read(signal) { carrierSignal = signal; return held.promise; } });
	certify(f);
	const active = f.request();
	assert.ok(carrierSignal);
	assert.equal(await f.request(), undefined);
	assert.equal(f.counts.reads, 1);
	f.lifetime.abort();
	assert.equal(await active, undefined, "app refuses late bytes without waiting for a wedged I/O reply");
	assert.equal(carrierSignal.aborted, true);
	const close = f.lifecycle.stop();
	assert.equal(f.lifecycle.stop(), close);
	assert.equal(await close, true);
	assert.deepEqual(f.counts, { reads: 1, stops: 1 });
	held.resolve({ bytes, identity });
	assert.equal(await f.request(), undefined);
	assert.equal(f.lifecycle.reserve(f.intent), false);
});

test("a new turn notifies the holder on verification; an uncertain or broken stop cannot count as clean", async () => {
	for (const stop of [async () => false, async () => { throw new Error("private native failure"); }]) {
		const f = fixture({ stop });
		certify(f);
		f.newTurn();
		assert.equal(await f.request(), undefined);
		assert.equal(f.lifecycle.reader.lifetime.aborted, true);
		assert.equal(await f.lifecycle.stop(), false);
		assert.deepEqual(f.counts, { reads: 0, stops: 1 });
	}
});

test("a reentrant owner check can neither start a second read nor dispatch a canceled one", async () => {
	const f = fixture();
	certify(f);
	const write = f.lifecycle.reader.currentWrite(f.cited);
	assert.ok(write);
	const request = new AbortController();
	let inner: ReturnType<typeof f.lifecycle.reader.readHeld> | undefined;
	f.checkOnce(() => {
		inner = f.lifecycle.reader.readHeld(write, new AbortController().signal);
		request.abort();
	});
	assert.equal(await f.lifecycle.reader.readHeld(write, request.signal), undefined);
	assert.ok(inner);
	assert.equal(await inner, undefined);
	assert.equal(f.counts.reads, 0);
	assert.deepEqual(await f.lifecycle.reader.readHeld(write, new AbortController().signal), { bytes, identity });
	assert.equal(f.counts.reads, 1);
	await f.lifecycle.stop();
});

test("a synchronous request abort during the post-read owner check suppresses direct readback too", async () => {
	const request = new AbortController();
	const f = fixture({ read: async () => {
		f.checkOnce(() => request.abort());
		return { bytes, identity };
	} });
	certify(f);
	const write = f.lifecycle.reader.currentWrite(f.cited);
	assert.ok(write);
	assert.equal(await f.lifecycle.reader.readHeld(write, request.signal), undefined);
	assert.equal(f.counts.reads, 1);
	assert.equal(f.lifecycle.reader.lifetime.aborted, false);
	await f.lifecycle.stop();
});

test("unexplained native failure retires the original once instead of replaying a read", async () => {
	const f = fixture({ read: async () => { throw new Error("private native path"); } });
	certify(f);
	assert.equal(await f.request(), undefined);
	assert.equal(await f.lifecycle.stop(), true);
	assert.equal(await f.request(), undefined);
	assert.deepEqual(f.counts, { reads: 1, stops: 1 });
});

test("individual viewer cancellation is separate from an otherwise verified live course", async () => {
	let signal: AbortSignal | undefined;
	const held = Promise.withResolvers<{ bytes: Uint8Array; identity: typeof identity }>();
	const f = fixture({ read(input) { signal = input; return held.promise; } });
	certify(f);
	const request = new AbortController();
	const pending = f.request(request.signal);
	assert.ok(signal);
	request.abort();
	assert.equal(await pending, undefined);
	assert.equal(signal.aborted, true);
	assert.equal(f.lifecycle.reader.lifetime.aborted, false);
	held.resolve({ bytes, identity });
	assert.equal(await f.lifecycle.stop(), true);
	assert.deepEqual(f.counts, { reads: 1, stops: 1 });
});
