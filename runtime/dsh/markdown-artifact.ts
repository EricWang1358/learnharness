import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import type { SessionEvent, SessionHeader } from "@deepseek-ai/dsh-session";
import type { DshClassroomMarkdownFile, DshManagedMarkdownReceipt, DshManagedMarkdownSnapshot, DshMarkdownLookup } from "../../src/core/contracts/dsh-classroom.ts";

const MAX_BYTES = 32 * 1024;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}\.md$/;
const DEVICE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])\.md$/i;
const NATIVE_COURSE = /^chat_[0-9a-z]{1,16}_[a-f0-9]{8}$/u;
const NATIVE_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])\.md$/i;
const NATIVE_READ_MS = 2_500;
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
type Identity = Pick<BigIntStats, "dev" | "ino">;
type Workspace = Identity & { path: string };

function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function sameIdentity(a: Identity, b: Identity) {
	return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function ownedDirectory(dir: BigIntStats) {
	// A Windows Node stat does not prove an AppData DACL. Keep the new
	// classroom download unavailable there until it has a native owner proof.
	return process.getuid !== undefined && dir.isDirectory() && dir.uid === BigInt(process.getuid()) && (dir.mode & 0o022n) === 0n;
}

/** Pin the already-existing ordinary worker workspace, never a renderer/model path. */
export async function captureMarkdownWorkspace(path: string): Promise<Workspace | undefined> {
	try {
		const dir = await lstat(path, { bigint: true });
		if (!ownedDirectory(dir) || dir.ino === 0n || await realpath(path) !== path) return;
		return { path, dev: dir.dev, ino: dir.ino };
	} catch {
		return;
	}
}

type Log = { session: SessionHeader; inheritedEventCount: number; events: readonly SessionEvent[] };

function matchOutput(log: Log, lookup: DshMarkdownLookup, cwd: string) {
	if (log.session.id !== lookup.sessionId || log.session.origin || log.session.cwd !== cwd) return;
	const st = log.events.findLastIndex(event => event.type === "turn/start");
	const start = log.events[st];
	if (start?.type !== "turn/start" || st < log.inheritedEventCount) return;
	const { turn } = start.data;
	const end = log.events.findIndex((event, i) => i > st && event.type === "turn/end" &&
		event.data.turn === turn && event.data.reason.kind === "completed");
	if (end < 0) return;
	const events = log.events.slice(st + 1, end);
	// The app's input id is receipt metadata, not the separately minted DSH message id.
	const input = events.filter(event => event.type === "user/message" && event.data.source.kind === "user" &&
		!("rpcId" in event.data.source) && "learnharnessInputId" in event.data.source &&
		event.data.source.learnharnessInputId === lookup.inputId);
	if (input.length !== 1) return;
	const reply = events.filter(event => event.type === "assistant/message" && event.data.turn === turn &&
		event.data.message.id === lookup.replyId && !event.data.interrupted);
	if (reply.length !== 1) return;
	// The host can insert service reminders as user-role blocks. Only a
	// distinct learner input makes this occurrence's ownership ambiguous.
	if (lookup.view === "managed-dsh" && (events.filter(event => event.type === "user/message" && event.data.source.kind === "user").length !== 1 ||
		events.findLast(event => event.type === "assistant/message")?.seq !== reply[0]!.seq)) return;
	const allCalls = events.filter(event => event.type === "tool/call").filter(event => event.data.turn === turn);
	const results = events.filter(event => event.type === "tool/result").filter(event => event.data.turn === turn);
	function completed(call: typeof allCalls[number]) {
		const matching = results.filter(result => result.sourceEventSeqs?.length === 1 &&
			result.sourceEventSeqs[0] === call.seq && result.data.step === call.data.step &&
			result.data.message.toolCallId === call.data.callId);
		return matching.length === 1 && !matching[0]!.data.message.isError ? matching[0] : undefined;
	}

	// The initial surface supports exactly one declaration of a new, single
	// Markdown file. Non-native or ambiguous calls fail closed; do not recover
	// by searching for a similar filename, tool name string or reply text.
	const deliveries = events.filter(event => (event.type as string) === "deliverables/presented");
	if (deliveries.length !== 1) return;
	const delivery = deliveries[0]!;
	if (delivery.seq >= reply[0]!.seq) return;
	const declared = object(delivery.data);
	if (!declared || declared.turn !== turn || !Array.isArray(declared.files) || declared.files.length !== 1) return;
	const path = object(declared.files[0])?.path;
	if (typeof path !== "string") return;
	const name = basename(path);
	if (!FILE_NAME.test(name) || DEVICE.test(name) || path !== join(cwd, name)) return;

	const presentations = allCalls.filter(call => call.data.name === "present" && call.data.callId === declared.callId);
	if (presentations.length !== 1) return;
	const present = presentations[0]!;
	const presentationResult = completed(present);
	if (present.seq >= delivery.seq || !presentationResult) return;

	const mutations = allCalls.flatMap(call => {
		if (call.data.name !== "write") return [];
		const result = completed(call);
		const meta = object(result?.data.meta);
		return result && meta?.path === path ? [{ call, result, operation: meta.operation }] : [];
	});
	if (mutations.length !== 1) return;
	const writer = mutations[0]!;
	if (writer.operation !== "create" || writer.call.seq <= input[0]!.seq || writer.result.seq >= present.seq) return;
	const raw = writer.call.data.arguments;
	if (Buffer.byteLength(raw) > MAX_BYTES * 6 + 512) return;
	let args: ReturnType<typeof object>;
	try { args = object(JSON.parse(raw)); } catch { return; }
	if (args?.file_path !== name || Object.keys(args).length !== 2 || typeof args.content !== "string") return;
	const size = Buffer.byteLength(args.content, "utf8");
	if (!size || size > MAX_BYTES) return;
	const occurrence = [lookup.sessionId, log.session.createdAt, lookup.inputId, writer.call.seq, delivery.seq, name];
	return {
		occurrence, name, path, content: args.content, size, turn,
		writerSequence: writer.call.seq, writeResultSequence: writer.result.seq, presentSequence: delivery.seq,
		writeCallId: writer.call.data.callId, presentCallId: present.data.callId,
		startIndex: st, endIndex: end,
		nativeOrder: [start.seq, input[0]!.seq, writer.call.seq, writer.result.seq, present.seq, delivery.seq,
			presentationResult.seq, reply[0]!.seq, log.events[end]!.seq],
	};
}

function managedMarkdownSource(log: Log, lookup: DshMarkdownLookup, cwd: string) {
	if (lookup.view !== "managed-dsh") return;
	const source = matchOutput(log, lookup, cwd);
	if (!source) return;
	const bytes = Buffer.from(source.content, "utf8");
	const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	// Buffer encoding can silently replace a lone UTF-16 surrogate. Refuse
	// that case rather than claiming the durable arguments were exact text.
	if (text !== source.content || bytes.length !== source.size) return;
	const digest = sha256(bytes);
	const id = sha256(JSON.stringify(["managed-dsh", ...source.occurrence, lookup.replyId, digest]));
	if (lookup.outputId !== undefined && lookup.outputId !== id) return;
	return { source, text, digest, id };
}

/** Only the completed write journal is read. No basename or declared
 * path is opened: this is the saved write, not a view of the current file. */
export function managedMarkdownOutput(log: Log, lookup: DshMarkdownLookup, cwd: string):
	DshManagedMarkdownReceipt | DshManagedMarkdownSnapshot | undefined {
	const match = managedMarkdownSource(log, lookup, cwd);
	if (!match) return;
	if (lookup.outputId === undefined) return { id: match.id, name: match.source.name, view: "managed-dsh" };
	return { id: match.id, name: match.source.name, view: "managed-dsh-snapshot", size: match.source.size, text: match.text };
}

export type NativeMarkdownCitation = Readonly<{
	id: string; sessionId: string; inputId: string; replyId: string;
	name: string; turn: number; writerSequence: number; writeResultSequence: number; presentSequence: number;
	writeCallId: string; presentCallId: string;
	size: number; sha256: string;
}>;

/** A journal citation says what the original course wrote, not which native
 * file object it was. It deliberately contains no path, file id or content. */
export function nativeMarkdownCitation(log: Log, lookup: DshMarkdownLookup, cwd: string): NativeMarkdownCitation | undefined {
	if (!NATIVE_COURSE.test(lookup.sessionId) || !lookup.inputId || !lookup.replyId) return;
	const match = managedMarkdownSource(log, lookup, cwd);
	if (!match || NATIVE_DEVICE.test(match.source.name) || match.text.includes("\0")) return;
	const { source } = match;
	const learners = log.events.slice(source.startIndex + 1, source.endIndex).filter(event => event.type === "user/message" &&
		(event.data.source.kind === "user" || (event.data.source.kind as string) === "learnharness-answer"));
	const endings = log.events.slice(source.startIndex + 1).filter(event => event.type === "turn/end" && event.data.turn === source.turn);
	if (learners.length !== 1 || endings.length !== 1 || endings[0] !== log.events[source.endIndex] ||
		!Number.isSafeInteger(source.turn) || source.turn < 1 ||
		!source.nativeOrder.every((seq, i, all) => Number.isSafeInteger(seq) && seq > (all[i - 1] ?? 0)) ||
		!source.writeCallId || source.writeCallId.length > 256 || !source.presentCallId || source.presentCallId.length > 256 ||
		source.writeCallId === source.presentCallId) return;
	return Object.freeze({
		id: match.id, sessionId: lookup.sessionId, inputId: lookup.inputId, replyId: lookup.replyId,
		name: source.name, turn: source.turn, writerSequence: source.writerSequence, writeResultSequence: source.writeResultSequence,
		presentSequence: source.presentSequence, writeCallId: source.writeCallId, presentCallId: source.presentCallId,
		size: source.size, sha256: match.digest,
	});
}

export type NativeMarkdownFileIdentity = Readonly<{ volume: string; fileId: string }>;
export type NativeMarkdownWrite = Readonly<{
	citation: NativeMarkdownCitation; identity: NativeMarkdownFileIdentity;
}>;

/** Worker-internal future adapter. Only the live product owner may supply it.
 * The native carrier must have retained the original independently proven
 * create/publish object; it cannot turn a path-based lookup into `currentWrite`.
 * It must own the product/course roots and establish ACL, identity, reparse,
 * link count, and bounded EOF on the held object. The carrier, not this
 * verifier's race, must cancel and close native work when its signal aborts.
 * The exact write and identity records are frozen and cannot be reissued at
 * read time. This interface provides neither OS facts nor a public route.
 */
export type OwnedNativeMarkdownReader = Readonly<{
	lifetime: AbortSignal;
	currentWrite(citation: NativeMarkdownCitation): NativeMarkdownWrite | undefined;
	readHeld(write: NativeMarkdownWrite, signal: AbortSignal): Promise<Readonly<{ identity: NativeMarkdownFileIdentity; bytes: Uint8Array }> | undefined>;
}>;

function nativeIdentity(value: NativeMarkdownFileIdentity) {
	return typeof value?.volume === "string" && /^[0-9a-f]{16}$/u.test(value.volume) && !/^0+$/u.test(value.volume) &&
		typeof value?.fileId === "string" && /^[0-9a-f]{32}$/u.test(value.fileId) && !/^0+$/u.test(value.fileId);
}

function citationMatches(a: NativeMarkdownCitation, b: NativeMarkdownCitation) {
	return a.id === b.id && a.sessionId === b.sessionId && a.inputId === b.inputId &&
		a.replyId === b.replyId && a.name === b.name && a.turn === b.turn &&
		a.writerSequence === b.writerSequence && a.writeResultSequence === b.writeResultSequence &&
		a.presentSequence === b.presentSequence && a.writeCallId === b.writeCallId && a.presentCallId === b.presentCallId &&
		a.size === b.size && a.sha256 === b.sha256;
}

async function readCurrentNativeNote(reader: OwnedNativeMarkdownReader, write: NativeMarkdownWrite, signal: AbortSignal) {
	if (signal.aborted) return;
	let release: () => void = () => {};
	const revoked = new Promise<undefined>(resolve => {
		release = () => resolve(undefined);
		signal.addEventListener("abort", release, { once: true });
	});
	try { return await Promise.race([reader.readHeld(write, signal), revoked]); }
	finally { signal.removeEventListener("abort", release); }
}

/** Join a durable same-course citation with the current, historical native
 * publish evidence. A newly observed file with identical bytes is not enough.
 * On any missing/changed evidence return no live preview, never snapshot text.
 * This has no production caller until a separately verified native adapter
 * supplies the real Win32 boundaries and permitted owner lifecycle. The
 * caller must provide the exact completed turn from verified durable storage;
 * this module cannot distinguish a persisted log from a live detached view.
 */
export async function nativeMarkdownOutput(
	log: Log, lookup: DshMarkdownLookup, cwd: string, reader: OwnedNativeMarkdownReader, request: AbortSignal,
) {
	try {
		const cited = nativeMarkdownCitation(log, lookup, cwd);
		if (cited) return readCertifiedNativeMarkdown(cited, lookup, reader, request);
	} catch { /* An unreadable journal never fills in a missing receipt. */ }
}

/** Same checked read for a citation from the bound stock writer. Do not
 * pass renderer metadata as the citation or reopen a path to fill one in. */
export async function readCertifiedNativeMarkdown(
	cited: NativeMarkdownCitation, lookup: DshMarkdownLookup, reader: OwnedNativeMarkdownReader, request: AbortSignal,
) {
	try {
		const ownerLifetime = reader.lifetime;
		if (lookup.view !== "managed-dsh" || !lookup.outputId || ownerLifetime.aborted || request.aborted ||
			cited.id !== lookup.outputId || cited.sessionId !== lookup.sessionId ||
			cited.inputId !== lookup.inputId || cited.replyId !== lookup.replyId) return;
		const write = reader.currentWrite(cited);
		if (!write || !Object.isFrozen(write) || !Object.isFrozen(write.citation) || !Object.isFrozen(write.identity) ||
			!citationMatches(write.citation, cited) || !nativeIdentity(write.identity) || ownerLifetime.aborted) return;
		const { volume, fileId } = write.identity;
		const lifetime = AbortSignal.any([ownerLifetime, request, AbortSignal.timeout(NATIVE_READ_MS)]);
		const live = await readCurrentNativeNote(reader, write, lifetime);
		if (!live || lifetime.aborted || !nativeIdentity(live.identity) ||
			live.identity.volume !== volume || live.identity.fileId !== fileId ||
			!(live.bytes instanceof Uint8Array) || live.bytes.byteLength !== cited.size) return;
		const bytes = Buffer.from(live.bytes);
		if (bytes.includes(0) || sha256(bytes) !== cited.sha256) return;
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		if (reader.currentWrite(cited) !== write || write.identity.volume !== volume || write.identity.fileId !== fileId ||
			!citationMatches(write.citation, cited) || reader.lifetime !== ownerLifetime || lifetime.aborted) return;
		return Object.freeze({ id: cited.id, name: cited.name, view: "managed-dsh-native" as const, size: bytes.length, text });
	} catch {
		// OS, protocol and decoder errors do not expose paths or fall back to saved text.
		return;
	}
}

function regularSingleLink(file: BigIntStats) {
	return process.getuid !== undefined && file.isFile() && file.nlink === 1n &&
		file.uid === BigInt(process.getuid()) && (file.mode & 0o022n) === 0n;
}

async function sameWorkspace(root: Workspace) {
	const dir = await lstat(root.path, { bigint: true });
	return ownedDirectory(dir) && sameIdentity(dir, root) && await realpath(root.path) === root.path;
}

/** A declaration is not a path grant. Read only the one checked regular file,
 * through its handle, and validate the bytes against the committed write. */
export async function markdownOutput(log: Log, lookup: DshMarkdownLookup, root: Workspace): Promise<DshClassroomMarkdownFile | undefined> {
	if (lookup.view !== undefined) return;
	const source = matchOutput(log, lookup, root.path);
	if (!source) return;
	const expected = sha256(source.content);
	const id = sha256(JSON.stringify([...source.occurrence, expected]));
	if (lookup.outputId !== undefined && lookup.outputId !== id) return;
	let file: FileHandle | undefined;
	try {
		if (!await sameWorkspace(root) || await realpath(source.path) !== source.path) return;
		const named = await lstat(source.path, { bigint: true });
		if (!regularSingleLink(named) || named.size !== BigInt(source.size)) return;
		file = await open(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const held = await file.stat({ bigint: true });
		if (!regularSingleLink(held) || !sameIdentity(held, named) || held.size !== named.size ||
			!await sameWorkspace(root) || await realpath(source.path) !== source.path) return;

		const buffer = Buffer.allocUnsafe(source.size + 1);
		let offset = 0;
		while (offset < buffer.length) {
			const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		const after = await file.stat({ bigint: true });
		const current = await lstat(source.path, { bigint: true });
		if (offset !== source.size || !regularSingleLink(after) || !regularSingleLink(current) ||
			!sameIdentity(held, after) || !sameIdentity(held, current) || after.size !== held.size ||
			after.mtimeNs !== held.mtimeNs || after.ctimeNs !== held.ctimeNs ||
			!await sameWorkspace(root) || await realpath(source.path) !== source.path) return;
		const bytes = buffer.subarray(0, offset);
		if (sha256(bytes) !== expected) return;
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		return { id, name: source.name, size: source.size, ...(lookup.outputId === undefined ? {} : { text }) };
	} catch {
		return;
	} finally {
		await file?.close().catch(() => undefined);
	}
}
