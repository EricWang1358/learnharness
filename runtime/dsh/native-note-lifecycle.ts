import type { SessionLogOffset } from "@deepseek-ai/dsh-session";
import type { NativeMarkdownCitation, NativeMarkdownFileIdentity, NativeMarkdownWrite, OwnedNativeMarkdownReader } from "./markdown-artifact.ts";

const course = /^chat_[0-9a-z]{1,16}_[a-f0-9]{8}$/u;
const noteName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}\.md$/u;
const device = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])\.md$/iu;
const digest = /^[a-f0-9]{64}$/u;
const volumeId = /^[a-f0-9]{16}$/u;
const fileId = /^[a-f0-9]{32}$/u;
const nonzero = (value: string) => /[1-9a-f]/u.test(value);
const positiveInteger = (value: number) => Number.isSafeInteger(value) && value > 0;
const identifier = (value: string) => typeof value === "string" && value.length > 0 && value.length <= 256;

/** One exact application-owned course turn, from its authorized tool call
 * through the settled reply. A newer turn, losing the window/worker/agent,
 * or changing the profile must permanently revoke the owner signal. */
type OwnedTurn = Readonly<{
	sessionId: string; inputId: string; turn: number; owner: AbortSignal; isCurrent(): boolean;
}>;

type Readback = Awaited<ReturnType<OwnedNativeMarkdownReader["readHeld"]>>;

/** Built only by the guarded original publisher, not by a path open or a
 * detached tool result. The carrier must cancel/quiesce its own native work
 * and close only its original object. An uncertain stop returns false. */
type OriginalPublication = Readonly<{
	owner: OwnedTurn; token: symbol; callId: string; sequence: number;
	name: string; size: number; sha256: string; identity: NativeMarkdownFileIdentity;
	read(signal: AbortSignal): Promise<Readback>;
	stop(): Promise<boolean>;
}>;

/** Supplied by the already-bound journal writer after the real completed
 * turn has been flushed. This is not a caller assertion or a path lookup. */
type DurableCitation = Readonly<{
	citation: NativeMarkdownCitation; through: SessionLogOffset; lifetime: AbortSignal; isCurrent(): boolean;
}>;

type Pending = Readonly<{
	token: symbol; callId: string; sequence: number; name: string; size: number; sha256: string;
}>;
type State =
	| { kind: "empty" | "closed" }
	| { kind: "reserved"; expected: Pending }
	| { kind: "held"; original: OriginalPublication }
	| { kind: "certified"; original: OriginalPublication; durable: DurableCitation; write: NativeMarkdownWrite };

const citationKeys = [
	"id", "sessionId", "inputId", "replyId", "name", "turn", "writerSequence",
	"writeResultSequence", "presentSequence", "writeCallId", "presentCallId", "size", "sha256",
] as const satisfies readonly (keyof NativeMarkdownCitation)[];

const matches = (left: NativeMarkdownCitation, right: NativeMarkdownCitation) =>
	citationKeys.every(key => left[key] === right[key]);

/** The live native journal and publication meet here, not in a renderer.
 * Intentionally unmounted: caller must already own the native scope/turn,
 * original publish object and real durable same-writer boundary. The helper
 * stores no paths, history or note bytes and never opens/reopens a file. */
export function createOwnedNativeNoteLifecycle(turn: OwnedTurn) {
	if (!turn || !Object.isFrozen(turn) || !course.test(turn.sessionId) || !identifier(turn.inputId) ||
		!positiveInteger(turn.turn) || turn.owner.aborted) return;
	const scope = new AbortController();
	const lifetime = AbortSignal.any([turn.owner, scope.signal]);
	let state: State = { kind: "empty" };
	let stopPromise: Promise<boolean> | undefined;
	let inFlight = false;

	function stop() {
		if (stopPromise) return stopPromise;
		const current = state;
		state = { kind: "closed" };
		turn.owner.removeEventListener("abort", onOwnerLost);
		const original = current.kind === "held" || current.kind === "certified" ? current.original : undefined;
		stopPromise = Promise.resolve().then(async () => !original || await original.stop() === true).catch(() => false);
		// Mark the state closed and set the sole cleanup promise before a
		// synchronous abort listener could call back into stop/read.
		scope.abort();
		return stopPromise;
	}
	const onOwnerLost = () => { void stop(); };

	function live(expected: State) {
		if (lifetime.aborted || state !== expected) return false;
		try {
			const current = turn.isCurrent() && (expected.kind !== "certified" || expected.durable.isCurrent());
			if (current && state === expected && !lifetime.aborted) return true;
		} catch { /* Owner checks never disclose raw native/host errors. */ }
		void stop();
		return false;
	}

	const reader: OwnedNativeMarkdownReader = Object.freeze({
		lifetime,
		currentWrite(citation: NativeMarkdownCitation) {
			const current = state;
			return current.kind === "certified" && matches(citation, current.write.citation) &&
				live(current) ? current.write : undefined;
		},
		async readHeld(write: NativeMarkdownWrite, signal: AbortSignal) {
			const current = state;
			if (current.kind !== "certified" || current.write !== write || inFlight || signal.aborted) return;
			// Take the sole read slot before running any owner callbacks. An
			// owner check can synchronously cancel or re-enter this scope.
			inFlight = true;
			const readSignal = AbortSignal.any([signal, lifetime]);
			try {
				if (!live(current) || readSignal.aborted) return;
				const result = await current.original.read(readSignal);
				if (!live(current) || readSignal.aborted) return;
				if (result === undefined) void stop();
				return result;
			} catch {
				if (!readSignal.aborted) void stop();
				return;
			} finally { inFlight = false; }
		},
	});

	turn.owner.addEventListener("abort", onOwnerLost, { once: true });
	if (!live(state)) return;
	return Object.freeze({
		reader,
		/** Reserve before the one permitted native write; later calls do not
		 * replace this occurrence, even if the eventual publication fails. */
		reserve(note: Pending) {
			const current = state;
			if (current.kind !== "empty" || !note || !Object.isFrozen(note) || typeof note.token !== "symbol" ||
				!identifier(note.callId) || !positiveInteger(note.sequence) || !noteName.test(note.name) ||
				device.test(note.name) || !positiveInteger(note.size) || note.size > 32 * 1024 ||
				!digest.test(note.sha256) || !live(current)) return false;
			state = { kind: "reserved", expected: note };
			return true;
		},
		/** Ownership transfers only on true. The caller still has to stop an
		 * unaccepted native object; the previous object never gets replaced. */
		retain(original: OriginalPublication) {
			const current = state;
			if (current.kind !== "reserved" || !original || !Object.isFrozen(original) || original.owner !== turn ||
				original.token !== current.expected.token || original.callId !== current.expected.callId ||
				original.sequence !== current.expected.sequence || original.name !== current.expected.name ||
				original.size !== current.expected.size || original.sha256 !== current.expected.sha256 ||
				typeof original.read !== "function" || typeof original.stop !== "function" ||
				!original.identity || !Object.isFrozen(original.identity) || typeof original.identity.volume !== "string" ||
				typeof original.identity.fileId !== "string" || !volumeId.test(original.identity.volume) ||
				!fileId.test(original.identity.fileId) || !nonzero(original.identity.volume) ||
				!nonzero(original.identity.fileId) || !live(current)) return false;
			state = { kind: "held", original };
			return true;
		},
		certify(durable: DurableCitation) {
			const current = state;
			const cited = durable?.citation;
			if (current.kind !== "held" || !durable || !Object.isFrozen(durable) || !cited || !Object.isFrozen(cited) ||
				durable.lifetime !== lifetime || cited.sessionId !== turn.sessionId || cited.inputId !== turn.inputId ||
				cited.turn !== turn.turn || !digest.test(cited.id) || !identifier(cited.replyId) ||
				cited.writerSequence !== current.original.sequence || cited.writeCallId !== current.original.callId ||
				cited.name !== current.original.name || cited.size !== current.original.size ||
				cited.sha256 !== current.original.sha256 || !identifier(cited.presentCallId) ||
				cited.presentCallId === cited.writeCallId || !positiveInteger(cited.writeResultSequence) ||
				!positiveInteger(cited.presentSequence) || !positiveInteger(durable.through) ||
				cited.writerSequence >= cited.writeResultSequence || cited.writeResultSequence >= cited.presentSequence ||
				cited.presentSequence >= durable.through - 1 || !live(current)) return false;
			try { if (!durable.isCurrent() || !live(current)) return false; }
			catch { return false; }
			state = { kind: "certified", original: current.original, durable,
				write: Object.freeze({ citation: cited, identity: current.original.identity }) };
			return true;
		},
		stop,
	});
}
