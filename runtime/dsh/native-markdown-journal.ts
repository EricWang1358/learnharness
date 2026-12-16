import { basename } from "node:path";
import { SESSION_FORMAT_VERSION, type SessionHeader, type SessionId, type SessionLogOffset } from "@deepseek-ai/dsh-session";
import { sessionFormatLogFilename } from "@deepseek-ai/dsh-session-format";
import type { SessionHandle, SessionPersistence, SessionPersistenceOpenOptions } from "@deepseek-ai/dsh-session-persistence";
import { validateSessionLog } from "@deepseek-ai/dsh-session-store";
import type { DshMarkdownLookup } from "../../src/core/contracts/dsh-classroom.ts";
import { nativeMarkdownCitation, nativeMarkdownOutput, type OwnedNativeMarkdownReader } from "./markdown-artifact.ts";

export const MAX_NATIVE_PLAIN_JOURNAL_BYTES = 64 * 1024;
export const MAX_NATIVE_PLAIN_JOURNAL_EVENTS = 128;
const READ_MS = 2_500;
const OWNED_COURSE = /^chat_[0-9a-z]{1,16}_[a-f0-9]{8}$/u;
const currentPlainFilename = sessionFormatLogFilename(SESSION_FORMAT_VERSION);

type ReadHandle = Pick<SessionHandle, "id" | "header" | "inheritedEventCount" | "access" | "read" | "close">;
export type OwnedNativeJournalStore = Pick<SessionPersistence, "identity" | "stat"> & {
	open(id: SessionId, access: "read", options?: SessionPersistenceOpenOptions): Promise<ReadHandle>;
};

/** A first-party writer supplies this only after its own bound per-Session
 * flush succeeds. The service identity, immutable header and exclusive
 * completed boundary originate there, not in an HTTP request or a stat.
 * The original stored Session and owner must persist through the operation.
 */
export type OwnedNativeJournalLease = Readonly<{
	instance: symbol; header: SessionHeader; through: SessionLogOffset; owner: AbortSignal; isCurrent(): boolean;
}>;

function currentUnseeded(header: SessionHeader) {
	return header.version === SESSION_FORMAT_VERSION && (header.delegationDepth ?? 0) === 0 &&
		!header.isSeeded && !header.parentSession && !header.origin;
}

function sameHeader(header: SessionHeader, expected: SessionHeader) {
	return currentUnseeded(header) && header.id === expected.id &&
		header.cwd === expected.cwd && header.createdAt === expected.createdAt && header.agentPreset === expected.agentPreset;
}

type CheckedLog = Parameters<typeof nativeMarkdownCitation>[0];

async function readOwnedPlainJournal(
	store: OwnedNativeJournalStore, lease: OwnedNativeJournalLease | undefined,
	lookup: DshMarkdownLookup, cwd: string, signal: AbortSignal,
): Promise<CheckedLog | undefined> {
	try {
		if (!lease || !Object.isFrozen(lease) || lease.instance !== store.identity ||
			lease.header.id !== lookup.sessionId || !OWNED_COURSE.test(lookup.sessionId) ||
			!lookup.inputId || !lookup.replyId || lease.header.cwd !== cwd || lookup.view !== "managed-dsh" ||
			!currentUnseeded(lease.header) || !Number.isSafeInteger(lease.through) ||
			lease.through < 1 || lease.through > MAX_NATIVE_PLAIN_JOURNAL_EVENTS) return;
		const expected = Object.freeze({ ...lease.header });
		const stillCurrent = () => !lease.owner.aborted && !signal.aborted && lease.isCurrent() &&
			sameHeader(lease.header, expected) && store.identity === lease.instance && !signal.aborted && !lease.owner.aborted;
		if (!stillCurrent()) return;

		// This one initial route for future use only accepts an already-known,
		// current, plain JSONL artifact in a quiescent, exclusively owned
		// course with a retained writer exclusion through this entire read.
		// The SDK can parse the complete file in open(). This metadata cap
		// isn't an I/O cap or a safe decompression limit. The deadline gates
		// delivery and passes a signal; native read/close may still take longer.
		const observe = async () => {
			const snapshot = await store.stat(expected.id, { signal });
			const size = snapshot?.sizeBytes;
			const location = snapshot?.location;
			if (snapshot?.formatStatus !== "current" || location?.kind !== "jsonl" ||
				basename(location.path) !== currentPlainFilename ||
				typeof size !== "number" || !Number.isSafeInteger(size) ||
				size < 1 || size > MAX_NATIVE_PLAIN_JOURNAL_BYTES || !sameHeader(snapshot.header, expected)) return;
			return { revision: snapshot.revision, size, path: location.path };
		};

		const before = await observe();
		if (!before || !stillCurrent()) return;
		const storage = await store.open(expected.id, "read", { signal });
		let log: CheckedLog;
		try {
			if (storage.id !== expected.id || storage.access !== "read" || storage.inheritedEventCount !== 0 ||
				!sameHeader(storage.header, expected) || !stillCurrent()) return;
			const { events } = await storage.read(0, lease.through + 1, { signal });
			if (events.length !== lease.through || !stillCurrent()) return;
			const end = events.at(-1);
			const start = events.findLast(event => event.type === "turn/start");
			if (start?.type !== "turn/start" || end?.type !== "turn/end" || start.data.turn !== end.data.turn ||
				end.seq !== lease.through - 1 || end.data.reason.kind !== "completed") return;
			validateSessionLog(storage.header, events, storage.inheritedEventCount);
			log = { session: storage.header, inheritedEventCount: storage.inheritedEventCount, events };
		} finally { await storage.close(); }

		if (!stillCurrent()) return;
		const after = await observe();
		if (!after || after.revision !== before.revision || after.size !== before.size || after.path !== before.path || !stillCurrent()) return;
		return log;
	} catch { return; }
}

export async function readOwnedPlainMarkdownCitation(
	store: OwnedNativeJournalStore, lease: OwnedNativeJournalLease | undefined,
	lookup: DshMarkdownLookup, cwd: string, request: AbortSignal,
) {
	try {
		if (!lease) return;
		const signal = AbortSignal.any([request, lease.owner, AbortSignal.timeout(READ_MS)]);
		const log = await readOwnedPlainJournal(store, lease, lookup, cwd, signal);
		if (!log || signal.aborted) return;
		const citation = nativeMarkdownCitation(log, lookup, cwd);
		if (citation && lease.isCurrent() && store.identity === lease.instance && !signal.aborted && !lease.owner.aborted)
			return citation;
	} catch { /* Unavailable current evidence stays closed. */ }
}

/** Opt-in boundary only, not mounted or packaged for the current Windows
 * candidate. In particular this cannot mint a writer's flush receipt or a
 * held file ticket, read a compressed/legacy log, or fill in a live snapshot.
 */
export async function readNativeMarkdownFromFlushedPlainJournal(
	store: OwnedNativeJournalStore, lease: OwnedNativeJournalLease | undefined, lookup: DshMarkdownLookup,
	cwd: string, native: OwnedNativeMarkdownReader, request: AbortSignal,
) {
	try {
		if (!lease || !lookup.outputId || native.lifetime !== lease.owner) return;
		const signal = AbortSignal.any([request, lease.owner, AbortSignal.timeout(READ_MS)]);
		const log = await readOwnedPlainJournal(store, lease, lookup, cwd, signal);
		if (!log || signal.aborted || !lease.isCurrent()) return;
		const note = await nativeMarkdownOutput(log, lookup, cwd, native, signal);
		if (note && lease.isCurrent() && native.lifetime === lease.owner && store.identity === lease.instance &&
			!signal.aborted && !lease.owner.aborted) return note;
	} catch { /* No journal or raw file diagnostic crosses the viewer boundary. */ }
}
