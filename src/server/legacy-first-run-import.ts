/** Private first-run boundary. Never load the live stores, an Agent, or a provider here. */
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, opendirSync, openSync, readSync, readdirSync, realpathSync, unlinkSync,
	writeFileSync, type BigIntStats,
} from "node:fs";
import { dirname, isAbsolute, join, normalize, parse } from "node:path";
import { z } from "zod";
import { CONCLUDE_ACK_TEXT } from "../core/contracts/chat.ts";
import { PRACTICE_CONCLUDE_TOOL, PRACTICE_PROBLEM_TOOL, SEND_TO_USER_TOOL } from "../core/native-messages.ts";
import { QUESTION_TOOLS, toolQuestionKind } from "../core/pending.ts";

// This fixed slot is the first-run decision as well as the archive. There
// must never be a skippable second path racing with a completed import.
const ARCHIVE = "legacy-archive";
const SKIP_V1 = Buffer.from('{"kind":"skipped","version":1}\n');
const TEMP = /^\.legacy-archive\.tmp-[0-9a-f-]{36}$/;
const VERSION = 1;
const FILE_LIMIT = 16 * 1024 * 1024;
const SNAPSHOT_LIMIT = 64 * 1024 * 1024;
const ARCHIVE_LIMIT = 128 * 1024 * 1024;
const CHAT_LIMIT = 2_000;

const errors = {
	"invalid-location": "The selected locations must be distinct real local directories.",
	"source-not-closed": "The original app was not confirmed closed for this import.",
	"source-changed": "The original data changed; no new archive was published.",
	"invalid-source": "The selected data is not a supported legacy archive source.",
	"size-limit": "The selected data exceeds this import's supported limits.",
	"target-not-empty": "The new profile is not empty; nothing was overwritten.",
	"archive-invalid": "The first-run record could not be verified; nothing was overwritten.",
	"choice-conflict": "A different first-run choice is already saved; nothing was overwritten.",
	"first-run-not-owned": "The trusted desktop first-run session could not be confirmed.",
	"different-archive": "A different snapshot is already archived; nothing was overwritten.",
	"storage-unavailable": "Could not complete the local archive safely.",
} as const;

export class LegacyFirstRunImportError extends Error {
	readonly code: keyof typeof errors;
	constructor(code: keyof typeof errors) {
		super(errors[code]);
		this.name = "LegacyFirstRunImportError";
		this.code = code;
	}
}

function fail(code: keyof typeof errors): never {
	throw new LegacyFirstRunImportError(code);
}

export type LegacyFirstRunImport =
	| { kind: "skip" }
	| {
		kind: "import";
		/** Canonical, user-selected Electron data directory, not `userData` itself. */
		sourceDataDir: string;
		/** A separate, empty directory owned by the new desktop profile. */
		forkProfileDir: string;
		/** Private host capability, never a UI-supplied claim. The caller must
		 * keep the source closed and the directories exclusively owned through
		 * return. Called before reading any records and again before publish. */
		verifySourceClosed: () => boolean | Promise<boolean>;
	};

const forbiddenKey = new Set(["constructor", "prototype", "__proto__"]);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/).refine(value => !forbiddenKey.has(value));
const noteId = id.refine(value => value.startsWith("src_"));
const toolId = z.string().min(1).max(300).refine(value => !forbiddenKey.has(value) && !/[\x00-\x1f]/.test(value));
const iso = z.iso.datetime({ offset: true });
const timestamp = z.number().int().nonnegative();
const count = z.number().int().nonnegative();
const checksum = z.string().regex(/^[0-9a-f]{64}$/);
const kind = z.enum(["teach", "practice"]).default("teach");
const fields = { id, timestamp };
const textBlock = z.object({ type: z.literal("text"), text: z.string() });
const toolCall = z.object({ type: z.literal("toolCall"), id: toolId, name: z.string().min(1).max(300), arguments: z.unknown(), argumentsError: z.unknown().optional() });
const legacyChat = z.object({
	id, title: z.string().min(1).max(2_048), createdAt: iso, updatedAt: iso, kind,
	// Reviewed legacy formats, not whatever newer build version happens to ship.
	version: z.union([z.literal(1), z.literal(2)]).default(1),
	messages: z.array(z.discriminatedUnion("role", [
		z.object({ ...fields, role: z.literal("user"), content: z.union([
			z.string(), z.array(z.discriminatedUnion("type", [textBlock, z.object({ type: z.literal("image") })])),
		]) }),
		z.object({ ...fields, role: z.literal("assistant"),
			stopReason: z.enum(["stop", "toolUse", "length", "error", "aborted", "pending", "deferred"]),
			content: z.array(z.discriminatedUnion("type", [textBlock, toolCall, z.object({ type: z.literal("thinking"), thinking: z.string() })])),
			lhQuestions: z.unknown().optional(),
		}),
		z.object({ ...fields, role: z.literal("toolResult"), toolCallId: toolId,
			toolName: z.string().min(1).max(300), isError: z.boolean(), details: z.unknown().optional(),
			content: z.array(z.discriminatedUnion("type", [textBlock, z.object({ type: z.literal("image") })])),
			lhQuestionOccurrence: z.unknown().optional(),
		}),
		z.object({ ...fields, role: z.literal("custom"), customType: z.string().min(1) }),
	])),
});

const noteSource = z.object({ id: noteId, filePath: z.string().min(1).max(8_192), importedAt: iso });
const part = z.strictObject({ id: z.string().regex(/^[A-Za-z0-9_-]{1,200}-t[0-9]+$/), text: z.string().min(1) });
const completionAnchor = { messageId: id, contentIndex: count, resultMessageId: id };
const progress = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("probe-completed"), ...completionAnchor }),
	z.strictObject({ kind: z.literal("question-answered"), ...completionAnchor }),
	z.strictObject({ kind: z.literal("practice-concluded"), ...completionAnchor,
		outcome: z.enum(["solved", "solvedWithHints", "movedOn", "surrendered"]) }),
]);
const lesson = z.strictObject({
	id, title: z.string().min(1).max(2_048), kind, createdAt: iso, updatedAt: iso,
	messages: z.array(z.strictObject({ id, role: z.enum(["user", "assistant"]), timestamp, parts: z.array(part) })),
	completed: z.array(progress),
});
const payloadSchema = z.strictObject({
	lessons: z.array(lesson).max(CHAT_LIMIT),
	notes: z.array(z.strictObject({ id: noteId, label: z.string().min(1).max(512), importedAt: iso, body: z.literal("unavailable") })),
});
const manifestSchema = z.strictObject({
	version: z.literal(VERSION), sourceKey: checksum, sourceFingerprint: checksum, archiveSha256: checksum,
	counts: z.strictObject({ lessons: count, messages: count, completed: count, notesWithoutBody: count }),
});
const archiveSchema = z.strictObject({ manifest: manifestSchema, payload: payloadSchema });
export type LegacyReadOnlyArchive = z.infer<typeof archiveSchema>;
export type LegacyFirstRunResult =
	| { status: "skipped" }
	| { status: "imported" | "already-imported"; manifest: LegacyReadOnlyArchive["manifest"] };

type Lesson = z.infer<typeof lesson>;
type Payload = z.infer<typeof payloadSchema>;
type LegacyMessage = z.infer<typeof legacyChat>["messages"][number];
type Call = { block: z.infer<typeof toolCall>; at: number; messageId: string; contentIndex: number; valid: boolean; pluginQuestion: boolean };
type Result = Extract<LegacyMessage, { role: "toolResult" }> & { at: number };
type Code = LegacyFirstRunImportError["code"];

function hash(data: string | Uint8Array) {
	return createHash("sha256").update(data).digest("hex");
}

function readJson(bytes: Uint8Array, code: Code): unknown {
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes), (key, value: unknown) => {
			if (forbiddenKey.has(key)) fail(code);
			return value;
		}) as unknown;
	} catch { fail(code); }
}

function validated<T>(schema: z.ZodType<T>, data: unknown, code: Code): T {
	const parsed = schema.safeParse(data);
	if (!parsed.success) fail(code);
	return parsed.data;
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function list<T>(map: Map<string, T[]>, key: string, value: T) {
	const current = map.get(key);
	if (current) current.push(value);
	else map.set(key, [value]);
}

function projectLesson(bytes: Uint8Array, expectedId: string): Lesson {
	const raw = validated(legacyChat, readJson(bytes, "invalid-source"), "invalid-source");
	if (raw.id !== expectedId) fail("invalid-source");
	const ids = new Set<string>();
	const calls = new Map<string, Call[]>();
	const results = new Map<string, Result[]>();
	for (const [at, message] of raw.messages.entries()) {
		if (ids.has(message.id)) fail("invalid-source");
		ids.add(message.id);
		if (message.role === "assistant") for (const [contentIndex, block] of message.content.entries()) {
			if (block.type !== "toolCall") continue;
			list(calls, block.id, {
				block, at, contentIndex, messageId: message.id,
				valid: (message.stopReason === "stop" || message.stopReason === "toolUse") && !block.argumentsError,
				pluginQuestion: Object.hasOwn(object(message.lhQuestions) ?? {}, contentIndex),
			});
		}
		if (message.role === "toolResult") list(results, message.toolCallId, { ...message, at });
	}
	function receipt(call: Call): Result | undefined {
		if (!call.valid || call.pluginQuestion || calls.get(call.block.id)?.length !== 1) return;
		const found = results.get(call.block.id);
		const result = found?.[0];
		if (found?.length === 1 && result && result.at > call.at && result.toolName === call.block.name &&
			!result.isError && result.lhQuestionOccurrence === undefined) return result;
	}
	const completed: Lesson["completed"] = [];
	let posedAt: number | undefined;
	for (const group of calls.values()) {
		const call = group[0]!;
		const result = receipt(call);
		if (!result) continue;
		const scope = { messageId: call.messageId, contentIndex: call.contentIndex, resultMessageId: result.id };
		const detail = object(result.details);
		const args = object(call.block.arguments);
		if (raw.kind === "practice" && call.block.name === PRACTICE_PROBLEM_TOOL && result.details === null) posedAt = result.at;
		if (call.block.name === "probe_done" && detail?.ok === true) {
			completed.push({ kind: "probe-completed", ...scope });
		} else if ((QUESTION_TOOLS as readonly string[]).includes(call.block.name) && detail?.kind === toolQuestionKind(call.block.name) &&
			detail.dismissed !== true && detail.dontKnow === false && typeof detail.answeredAt === "string" &&
			iso.safeParse(detail.answeredAt).success && Array.isArray(detail.answers) &&
			(detail.answers.length > 0 || [detail.text, detail.other].some(value => typeof value === "string" && value.trim()))) {
			completed.push({ kind: "question-answered", ...scope });
		} else if (raw.kind === "practice" && call.block.name === PRACTICE_CONCLUDE_TOOL) {
			const outcome = args?.outcome;
			// The legacy conclude result is a null-details acknowledgement.
			// Read just the closed outcome, never its verdict or solution.
			if (posedAt === undefined || posedAt >= call.at ||
				raw.messages.slice(posedAt + 1, call.at).some(m => m.role === "custom" && m.customType === "problem-dismissed") ||
				!result.content.some(block => block.type === "text" && block.text === CONCLUDE_ACK_TEXT)) continue;
			posedAt = undefined;
			if (outcome === "solved" || outcome === "solvedWithHints" || outcome === "movedOn" || outcome === "surrendered") {
				completed.push({ kind: "practice-concluded", ...scope, outcome });
			}
		}
	}
	const messages: Lesson["messages"] = [];
	const progressAnchors = new Set(completed.map(entry => entry.messageId));
	for (const message of raw.messages) {
		if (message.role !== "user" && (message.role !== "assistant" || (message.stopReason !== "stop" && message.stopReason !== "toolUse"))) continue;
		let textNumber = 0;
		const parts: Lesson["messages"][number]["parts"] = [];
		const append = (text: string, admitted: boolean) => {
			const id = `${message.id}-t${textNumber++}`;
			if (admitted && text.length) parts.push({ id, text });
		};
		if (typeof message.content === "string") append(message.content, true);
		else for (const [contentIndex, block] of message.content.entries()) {
			if (block.type === "text") append(block.text, true);
			if (block.type !== "toolCall" || block.name !== SEND_TO_USER_TOOL) continue;
			const call = calls.get(block.id)?.find(candidate => candidate.messageId === message.id && candidate.contentIndex === contentIndex);
			const text = object(block.arguments)?.message;
			// Match the legacy view's assistant text-part numbering, even
			// when an ambiguous/orphaned output is not admitted to the archive.
			if (typeof text === "string" && text.trim() && !call?.pluginQuestion &&
				!results.get(block.id)?.some(result => result.isError && result.toolName === SEND_TO_USER_TOOL)) {
				append(text, !!call && !!receipt(call));
			}
		}
		// A tool-only step with confirmed progress still has an archived
		// anchor. The empty text array never stands for a restored tool card.
		if (parts.length || progressAnchors.has(message.id)) messages.push({ id: message.id, role: message.role, timestamp: message.timestamp, parts });
	}
	return { id: raw.id, title: raw.title, kind: raw.kind, createdAt: raw.createdAt, updatedAt: raw.updatedAt, messages, completed };
}

function projectNotes(bytes: Uint8Array | undefined): Payload["notes"] {
	if (!bytes) return [];
	const raw = object(readJson(bytes, "invalid-source"));
	if (!raw) fail("invalid-source");
	return Object.keys(raw).sort().map(key => {
		const source = validated(noteSource, raw[key], "invalid-source");
		if (key !== source.id) fail("invalid-source");
		// The original path is metadata, not a capability to read the note.
		// The Electron metadata contract never included the original body.
		const label = source.filePath.split(/[\\/]/u).at(-1)?.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu, "").trim();
		if (!label || label === "." || label === ".." || label.length > 512) fail("invalid-source");
		return { id: source.id, label, importedAt: source.importedAt, body: "unavailable" as const };
	});
}

const errno = (error: unknown, code: string) => (error as NodeJS.ErrnoException | undefined)?.code === code;
function stat(path: string): BigIntStats | undefined {
	try { return lstatSync(path, { bigint: true }); }
	catch (error) { if (!errno(error, "ENOENT")) throw error; }
}
const identity = (s: BigIntStats) => `${s.dev}:${s.ino}`;
const contentsStamp = (s: BigIntStats) => `${identity(s)}:${s.size}:${s.mtimeNs}`;
const stamp = (s: BigIntStats) => `${contentsStamp(s)}:${s.ctimeNs}`;
const samePath = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

function realDirectory(path: string, code: Code): BigIntStats {
	const info = stat(path);
	if (!info?.isDirectory() || !samePath(normalize(realpathSync.native(path)), path)) fail(code);
	return info;
}

function directory(path: string) {
	// Select the canonical path at a trusted host boundary, not by following
	// aliases here. In particular, a Windows UNC root is not a local source.
	if (!isAbsolute(path) || path !== normalize(path) || path === parse(path).root || /^[\\/]{2}/.test(path)) fail("invalid-location");
	return realDirectory(path, "invalid-location");
}

function hasAncestor(path: string, wanted: string): boolean {
	for (;;) {
		const entry = lstatSync(path, { bigint: true });
		if (identity(entry) === wanted) return true;
		const parent = dirname(path);
		if (parent === path) return false;
		path = parent;
	}
}

function file(parent: string, name: string, limit: number, code: Code, owner: string, allowedLinkCount = 1) {
	const path = join(parent, name);
	if (identity(realDirectory(parent, code)) !== owner) fail(code);
	const before = stat(path);
	if (!before) return;
	// Dropping the post-publication stage link changes ctime but not the
	// complete published bytes; verify those against the manifest as well.
	const observed = allowedLinkCount === 1 ? stamp : contentsStamp;
	if (!before.isFile() || before.nlink < 1n || before.nlink > BigInt(allowedLinkCount)) fail(code);
	if (before.size > BigInt(limit)) fail("size-limit");

	const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		// Compare the open handle and the directory before reading any bytes.
		// Do not trust a path that changed after its initial lstat.
		const opened = fstatSync(fd, { bigint: true });
		if (!opened.isFile() || observed(opened) !== observed(before) || identity(realDirectory(parent, code)) !== owner) fail(code);
		const buf = Buffer.alloc(Number(before.size) + 1);
		let end = 0;
		while (end < buf.length) {
			const read = readSync(fd, buf, end, buf.length - end, end);
			if (read === 0) break;
			end += read;
		}
		const after = stat(path);
		if (end !== Number(before.size) || observed(fstatSync(fd, { bigint: true })) !== observed(before) || !after || observed(after) !== observed(before) ||
			identity(realDirectory(parent, code)) !== owner) fail(code);
		return { bytes: buf.subarray(0, end), stamp: stamp(before), info: after };
	} finally { closeSync(fd); }
}

interface Snapshot {
	chats: Array<{ id: string; bytes: Uint8Array }>;
	graph: { sources?: Uint8Array; format?: Uint8Array };
	fingerprint: string;
	witness: string;
}

function snapshot(root: string, owner: string, retain: boolean): Snapshot {
	const rootStamp = stamp(realDirectory(root, "invalid-source"));
	if (identity(lstatSync(root, { bigint: true })) !== owner) fail("source-changed");
	const result: Snapshot = { chats: [], graph: {}, fingerprint: "", witness: "" };
	const dirStamps = [["", rootStamp]];
	const fileStamps: string[][] = [];
	const digests: string[][] = [];
	let remaining = SNAPSHOT_LIMIT;
	for (const child of ["chats", "graph"] as const) {
		const dir = join(/* turbopackIgnore: true */ root, child);
		if (!stat(dir)) continue;
		const info = realDirectory(dir, "invalid-source");
		dirStamps.push([child, stamp(info)]);
		const names = child === "chats" ? boundedChatNames(dir) : ["format.json", "sources.json"];
		for (const name of names) {
			const stableId = child === "chats" ? validated(id, name.slice(0, -5), "invalid-source") : "";
			const input = file(dir, name, Math.min(FILE_LIMIT, remaining), "invalid-source", identity(info));
			if (!input) {
				if (child === "chats") fail("source-changed");
				continue;
			}
			remaining -= input.bytes.byteLength;
			const address = `${child}/${name}`;
			fileStamps.push([address, input.stamp]);
			digests.push([address, hash(input.bytes)]);
			if (retain) {
				if (child === "chats") result.chats.push({ id: stableId, bytes: input.bytes });
				else if (name === "format.json") result.graph.format = input.bytes;
				else result.graph.sources = input.bytes;
			}
		}
		if (stamp(realDirectory(dir, "invalid-source")) !== stamp(info)) fail("source-changed");
	}
	if (stamp(realDirectory(root, "invalid-source")) !== rootStamp) fail("source-changed");
	result.fingerprint = hash(JSON.stringify(digests));
	result.witness = hash(JSON.stringify([dirStamps, fileStamps, digests]));
	return result;
}

function boundedChatNames(dir: string) {
	const names: string[] = [];
	const handle = opendirSync(dir);
	try {
		let scanned = 0;
		for (let entry; (entry = handle.readSync());) {
			if (++scanned > 4 * CHAT_LIMIT) fail("size-limit");
			if (entry.name.endsWith(".json")) names.push(entry.name);
			if (names.length > CHAT_LIMIT) fail("size-limit");
		}
	} finally { handle.closeSync(); }
	return names.sort();
}

function checkReferences(payload: Payload, code: Code) {
	const sourceIds = new Set<string>();
	for (const row of [...payload.lessons, ...payload.notes]) {
		if (sourceIds.has(row.id)) fail(code);
		sourceIds.add(row.id);
	}
	for (const row of payload.lessons) {
		const anchorIds = new Set(row.completed.map(mark => mark.messageId));
		const messages = new Map<string, Lesson["messages"][number]>();
		for (const message of row.messages) {
			if (messages.has(message.id) ||
				(!message.parts.length && (message.role !== "assistant" || !anchorIds.has(message.id)))) fail(code);
			messages.set(message.id, message);
			let previous = -1;
			for (const part of message.parts) {
				const prefix = `${message.id}-t`;
				const index = Number(part.id.slice(prefix.length));
				if (!part.id.startsWith(prefix) || !Number.isSafeInteger(index) || index <= previous) fail(code);
				previous = index;
			}
		}
		const occurrences = new Set<string>();
		const resultIds = new Set<string>();
		for (const mark of row.completed) {
			const key = `${mark.messageId}:${mark.contentIndex}`;
			if (occurrences.has(key) || resultIds.has(mark.resultMessageId) ||
				messages.has(mark.resultMessageId) || messages.get(mark.messageId)?.role !== "assistant" ||
				(mark.kind === "practice-concluded" && row.kind !== "practice")) fail(code);
			occurrences.add(key);
			resultIds.add(mark.resultMessageId);
		}
	}
}

function counts(payload: Payload): LegacyReadOnlyArchive["manifest"]["counts"] {
	return {
		lessons: payload.lessons.length, notesWithoutBody: payload.notes.length,
		messages: payload.lessons.reduce((n, entry) => n + entry.messages.length, 0),
		completed: payload.lessons.reduce((n, entry) => n + entry.completed.length, 0),
	};
}

type StoredChoice = { kind: "skipped" } | { kind: "imported"; archive: LegacyReadOnlyArchive };

function choiceAt(profile: string, owner: string): StoredChoice | undefined {
	// A process can stop after the atomic hard link and before unlinking its
	// private stage. Both names then refer to the same complete snapshot.
	const value = file(profile, ARCHIVE, ARCHIVE_LIMIT, "archive-invalid", owner, 2);
	if (!value) return;
	if (value.info.nlink === 2n) {
		const ownStage = readdirSync(profile).some(name => {
			if (!TEMP.test(name)) return false;
			const stage = stat(join(profile, name));
			return !!stage?.isFile() && identity(stage) === identity(value.info);
		});
		// An unrelated hard link is not an importer artifact.
		if (!ownStage && stat(join(profile, ARCHIVE))?.nlink !== 1n) fail("archive-invalid");
	}
	// The skip record has no source or payload and is accepted only as
	// the exact, versioned record we write. Unknown forms are not absence.
	if (value.bytes.equals(SKIP_V1)) return { kind: "skipped" };
	const raw = readJson(value.bytes, "archive-invalid");
	const archived = validated(archiveSchema, raw, "archive-invalid");
	checkReferences(archived.payload, "archive-invalid");
	const manifest = archived.manifest;
	const data = object(raw)?.payload;
	const actual = counts(archived.payload);
	if (hash(JSON.stringify(data)) !== manifest.archiveSha256 ||
		Object.entries(actual).some(([key, count]) => manifest.counts[key as keyof typeof actual] !== count)) fail("archive-invalid");
	return { kind: "imported", archive: archived };
}

function readChoice(forkProfileDir: string, requireEmptyIfUndecided = false) {
	try {
		const owner = identity(directory(forkProfileDir));
		const choice = choiceAt(forkProfileDir, owner);
		if (!choice && requireEmptyIfUndecided) emptyProfile(forkProfileDir, owner);
		return choice;
	} catch (error) { if (error instanceof LegacyFirstRunImportError) throw error; return fail("storage-unavailable"); }
}

/** For the private archive reader, not the active chat store. */
export function readLegacyFirstRunArchive(forkProfileDir: string): LegacyReadOnlyArchive | undefined {
	const choice = readChoice(forkProfileDir);
	return choice?.kind === "imported" ? choice.archive : undefined;
}

/** Small native-facing state, never the archive contents or source identity. */
export function readLegacyFirstRunChoiceState(forkProfileDir: string): "undecided" | StoredChoice["kind"] {
	return readChoice(forkProfileDir, true)?.kind ?? "undecided";
}

function emptyProfile(profile: string, owner: string) {
	if (identity(realDirectory(profile, "invalid-location")) !== owner) fail("invalid-location");
	for (const entry of readdirSync(profile)) {
		if (entry === ARCHIVE) continue; // exclusively created at the one publication boundary
		if (!TEMP.test(entry)) fail("target-not-empty");
		const info = stat(join(profile, entry));
		if (info && (!info.isFile() || (info.nlink !== 1n &&
			(info.nlink !== 2n || !sameArchiveLink(profile, info))))) fail("target-not-empty");
	}
}

function sameArchiveLink(profile: string, stage: BigIntStats): boolean {
	const archive = stat(join(profile, ARCHIVE));
	return !!archive?.isFile() && identity(archive) === identity(stage);
}

function repeated(existing: LegacyReadOnlyArchive, sourceKey: string, snapshot: Snapshot): LegacyFirstRunResult {
	if (existing.manifest.sourceKey !== sourceKey || existing.manifest.sourceFingerprint !== snapshot.fingerprint) fail("different-archive");
	return { status: "already-imported", manifest: existing.manifest };
}

async function verifyClosed(check: () => boolean | Promise<boolean>) {
	const closed = await Promise.resolve().then(check).catch(() => false);
	if (closed !== true) fail("source-not-closed");
}

/** Low-level writer. The old skip probe remains zero-IO; the desktop must
 * use the distinct explicit choice flow to persist either decision. */
export async function runLegacyFirstRunImport(
	request: LegacyFirstRunImport,
	verifyPrivatePublish?: () => Promise<void>,
): Promise<LegacyFirstRunResult> {
	if (request.kind === "skip") return { status: "skipped" };
	const { sourceDataDir: source, forkProfileDir: profile, verifySourceClosed } = request;
	try {
		const profileOwner = identity(directory(profile));
		const choice = choiceAt(profile, profileOwner);
		if (choice?.kind === "skipped") fail("choice-conflict");
		const existing = choice?.archive;
		const sourceOwner = identity(directory(source));
		if (hasAncestor(source, profileOwner) || hasAncestor(profile, sourceOwner)) fail("invalid-location");
		if (!existing) emptyProfile(profile, profileOwner);
		const sourceKey = hash(JSON.stringify([process.platform === "win32" ? source.toLowerCase() : source, sourceOwner]));
		if (existing && existing.manifest.sourceKey !== sourceKey) fail("different-archive");
		await verifyClosed(verifySourceClosed);
		const original = snapshot(source, sourceOwner, !existing);
		if (existing) return repeated(existing, sourceKey, original);
		if (!original.chats.length && !original.graph.sources) fail("invalid-source");
		if (original.graph.format) validated(z.object({ version: z.literal(1) }),
			readJson(original.graph.format, "invalid-source"), "invalid-source");

		const payload = validated(payloadSchema, {
			lessons: original.chats.map(chat => projectLesson(chat.bytes, chat.id)),
			notes: projectNotes(original.graph.sources),
		}, "invalid-source");
		if (!payload.lessons.length && !payload.notes.length) fail("invalid-source");
		checkReferences(payload, "invalid-source");
		const manifest: LegacyReadOnlyArchive["manifest"] = {
			version: VERSION, sourceKey, sourceFingerprint: original.fingerprint, archiveSha256: hash(JSON.stringify(payload)), counts: counts(payload),
		};
		const bytes = Buffer.from(JSON.stringify({ manifest, payload }) + "\n");
		if (bytes.byteLength > ARCHIVE_LIMIT) fail("size-limit");

		const winner = await publishChoice(profile, profileOwner, bytes, {
			ready: async () => {
				await verifyClosed(verifySourceClosed);
				await verifyPrivatePublish?.();
			},
			recheck: () => {
				let current;
				try { current = snapshot(source, sourceOwner, false); }
				catch { return fail("source-changed"); }
				if (current.witness !== original.witness) fail("source-changed");
			},
		});
		if (winner?.kind === "skipped") fail("choice-conflict");
		return winner ? repeated(winner.archive, sourceKey, original) : { status: "imported", manifest };
	} catch (error) {
		if (error instanceof LegacyFirstRunImportError) throw error;
		return fail("storage-unavailable");
	}
}

/** Returns a concurrently published decision, or undefined after our commit. */
async function publishChoice(profile: string, profileOwner: string, bytes: Buffer, guards: {
	ready(): Promise<void>;
	recheck?(): void;
}): Promise<StoredChoice | undefined> {
	const stage = join(profile, `.legacy-archive.tmp-${randomUUID()}`);
	emptyProfile(profile, profileOwner);
	const fd = openSync(stage, "wx", 0o600);
	let stagedIdentity: string | undefined;
	try {
		let savedStamp: string;
		try {
			stagedIdentity = identity(fstatSync(fd, { bigint: true }));
			writeFileSync(fd, bytes);
			fsyncSync(fd);
			savedStamp = stamp(fstatSync(fd, { bigint: true }));
		} finally { closeSync(fd); }
		await guards.ready();
		// No await between the source snapshot recheck and claiming the
		// one slot; the trusted native caller holds its ownership until return.
		guards.recheck?.();
		emptyProfile(profile, profileOwner);
		const ready = stat(stage);
		if (!ready?.isFile() || stamp(ready) !== savedStamp || ready.nlink !== 1n) fail("storage-unavailable");
		try {
			// Same-filesystem link publishes all bytes or none, and cannot
			// replace an existing entry. No rename/in-place fallback.
			// The file is synced, but this is not a cross-platform
			// directory-entry persistence guarantee on sudden power loss.
			linkSync(stage, join(profile, ARCHIVE));
		} catch (error) {
			if (!errno(error, "EEXIST")) throw error;
			const winner = choiceAt(profile, profileOwner);
			if (!winner) fail("archive-invalid");
			return winner;
		}
	} finally {
		// Clean only our own stage; a crash can leave this private file.
		// If unlink fails after commit the published archive is still whole.
		try {
			if (stagedIdentity && identity(realDirectory(profile, "invalid-location")) === profileOwner) {
				const current = stat(stage);
				if (current?.isFile() && identity(current) === stagedIdentity) unlinkSync(stage);
			}
		} catch { /* No cleanup of unknown files or reports carrying paths. */ }
	}
}

/** Standalone packing helper for the trusted explicit first-run flow only.
 * No source path or source callback is accepted on this branch. */
export async function saveLegacyFirstRunSkip(
	profile: string,
	verifyPrivatePublish: () => Promise<void>,
): Promise<boolean> {
	try {
		const profileOwner = identity(directory(profile));
		const existing = choiceAt(profile, profileOwner);
		if (existing?.kind === "imported") fail("choice-conflict");
		if (existing) return false;
		const winner = await publishChoice(profile, profileOwner, SKIP_V1, { ready: verifyPrivatePublish });
		if (winner?.kind === "imported") fail("choice-conflict");
		return !winner;
	} catch (error) {
		if (error instanceof LegacyFirstRunImportError) throw error;
		return fail("storage-unavailable");
	}
}
