// The authenticated Windows product worker arms this package-private
// boundary before the final Cordis composition replaces the stock JSONL row.
// Ordinary and first-hop QA runtimes do not ship this provider.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Agent, AgentHandle, AgentSetup } from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-app-boot";
import type { Context, Fiber } from "@deepseek-ai/cordis";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import { SESSION_FORMAT_VERSION, type SessionEvent, type SessionHeader, type SessionId, type SessionLogOffset } from "@deepseek-ai/dsh-session";
import type { JsonlSessionPersistence } from "@deepseek-ai/dsh-session-persistence-jsonl";
import type {} from "@deepseek-ai/dsh-tool-present/types";
import type {} from "@deepseek-ai/dsh-working-directory";
import type { DshMarkdownLookup } from "../../src/core/contracts/dsh-classroom.ts";
import { nativeMarkdownCitation } from "./markdown-artifact.ts";
import type { FreshOptions, OwnedJsonlWriterLane, OwnedJsonlWriterProvider, OwnedJsonlWriterTurn, OwnedWriterProfile } from "./lesson-writer.ts";
export type { OwnedJsonlWriterTurn } from "./lesson-writer.ts";

const pkg = "@deepseek-ai/dsh-session-persistence-jsonl";
const rc = "0.3.0-rc.1";
const staged = "private-owned-jsonl-writer";
const lockHash = "3e3cce9806084eefc9659e9c6dbb5d22500894bab4dfe2bf42d97edbe562f00c";
const packageHash = "6b62e95433772f5244538d94cb996bedb65ec171a6553d78deb7f294d4c51345";
const distributionHash = "062bedf05da1c2963f1549e2dcdff875cee774e92aeef1493078df1309a3ff05";
const trackerHash = "9e885f7b8d1f018ed1df93c137d517ab212a358291a04ae3bf5b75348047287f";
const licenseHash = "ebb4f09972aee8608be255debaf78451a68e95c290f55c240dec2ecfa16ea6be";
const courseId = /^chat_[0-9a-z]{1,16}_[a-f0-9]{8}$/u;
const MAX_ROWS = 128;
const MAX_CAPTURE_BYTES = 256 * 1024;
const MAX_CAPTURE_MEMBERS = 8_192;
const allowedTools = new Set(["write", "present", "probe", "recall", "probe_done", "quiz", "explain", "plan_init"]);
const refused = () => new Error("The private DSH journal writer is unavailable.");
const boundedId = (value: string) => typeof value === "string" && value.length > 0 && value.length <= 256;

type Provider = typeof JsonlSessionPersistence;
type Tracker = NonNullable<ConstructorParameters<Provider>[2]>;
type Writer = ReturnType<Tracker["adopt"]>;

async function plainDirectory(path: string) {
	if (!isAbsolute(path) || resolve(path) !== path || !(await lstat(path)).isDirectory() || await realpath(path) !== path) throw refused();
	return path;
}

async function newJournalRoot(path: string) {
	try { await lstat(path); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw refused();
	}
	await plainDirectory(path);
	// First isolated course check only: do not inspect, import or migrate
	// an existing namespace. A later restart with an existing product course
	// refuses too; do not delete records or fall back to another provider.
	const directory = await opendir(path);
	try { if (await directory.read() !== null) throw refused(); }
	finally { await directory.close(); }
}

function sameOwnedFile(before: BigIntStats, after: BigIntStats) {
	return after.isFile() && after.nlink === 1n && before.dev === after.dev && before.ino === after.ino &&
		before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

async function pinned(path: string, expected: string, limit: number) {
	const before = await lstat(path, { bigint: true });
	if (!before.isFile() || before.nlink !== 1n || before.ino === 0n || before.size < 1n ||
		before.size > BigInt(limit) || await realpath(path) !== path) throw refused();
	const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		if (!sameOwnedFile(before, await handle.stat({ bigint: true }))) throw refused();
		const bytes = Buffer.alloc(Number(before.size));
		let offset = 0;
		while (offset < bytes.length) {
			const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
			if (!bytesRead) throw refused();
			offset += bytesRead;
		}
		if ((await handle.read(Buffer.alloc(1), 0, 1, offset)).bytesRead !== 0 ||
			!sameOwnedFile(before, await handle.stat({ bigint: true })) ||
			!sameOwnedFile(before, await lstat(path, { bigint: true })) || await realpath(path) !== path ||
			createHash("sha256").update(bytes).digest("hex") !== expected) throw refused();
		return bytes;
	} finally { await handle.close(); }
}

function ctor<T extends abstract new (...args: never[]) => unknown>(
	namespace: unknown, key: string, methods: readonly string[],
): T {
	if (!namespace || typeof namespace !== "object" || !Object.hasOwn(namespace, key)) throw refused();
	const value: unknown = Reflect.get(namespace, key);
	if (typeof value !== "function" || !value.prototype || methods.some(method => !Object.hasOwn(value.prototype, method))) throw refused();
	// The staged RC ABI is structural only here and admitted by exact bytes
	// plus layout. Its TypeScript-private tracker is not reflected or bypassed.
	return value as T;
}

async function lockedModules() {
	const root = await plainDirectory(import.meta.dirname);
	const material = await plainDirectory(join(root, staged));
	const modules = await plainDirectory(join(root, "node_modules"));
	const vendor = await plainDirectory(join(modules, "@deepseek-ai"));
	const jsonl = await plainDirectory(join(vendor, "dsh-session-persistence-jsonl"));
	const lib = await plainDirectory(join(jsonl, "lib"));
	const manifest = join(jsonl, "package.json");
	const distribution = join(lib, "index.js");
	const leaf = join(material, "tracker.mjs");
	if (fileURLToPath(import.meta.resolve(pkg)) !== distribution) throw refused();
	const inspect = async () => {
		await pinned(join(root, "package-lock.json"), lockHash, 1024 * 1024);
		const bytes = await pinned(manifest, packageHash, 4096);
		const parsed: unknown = JSON.parse(bytes.toString("utf8"));
		if (!parsed || typeof parsed !== "object" || !("name" in parsed) || parsed.name !== pkg ||
			!("version" in parsed) || parsed.version !== rc || !("license" in parsed) || parsed.license !== "MIT") throw refused();
		await pinned(distribution, distributionHash, 256 * 1024);
		await pinned(leaf, trackerHash, 64 * 1024);
		await pinned(join(material, "LICENSE"), licenseHash, 4096);
	};
	// Defense in depth for already sealed, quiescent packaged code. Node's
	// path-based import itself is not held-handle loading and this does not
	// defend against a hostile same-account replacement between check/import.
	await inspect();
	const [official, generated]: [unknown, unknown] = await Promise.all([
		import(import.meta.resolve(pkg)), import(new URL("./private-owned-jsonl-writer/tracker.mjs", import.meta.url).href),
	]);
	await inspect();
	return {
		Backend: ctor<Provider>(official, "JsonlSessionPersistence", ["create", "open"]),
		Stock: ctor<new (name: string) => Tracker>(generated, "JsonlBackendTracker", ["adopt", "release", "install"]),
	};
}

function ordinary(header: SessionHeader, id: SessionId, cwd: string) {
	return header.version === SESSION_FORMAT_VERSION && header.id === id && header.cwd === cwd &&
		Number.isSafeInteger(header.createdAt) && header.createdAt >= 0 && !header.parentSession && !header.origin &&
		!header.isSeeded && (header.delegationDepth ?? 0) === 0;
}

function sameHeader(a: SessionHeader, b: SessionHeader) {
	return ordinary(a, b.id, b.cwd ?? "") && a.createdAt === b.createdAt && a.agentPreset === b.agentPreset;
}

function capturedRow(event: SessionEvent) {
	return event.type === "turn/start" || event.type === "user/message" || event.type === "assistant/message" ||
		event.type === "tool/call" || event.type === "tool/result" || event.type === "deliverables/presented" || event.type === "turn/end";
}

/** Bound retained immutable rows without eagerly stringify/copying an
 * unbounded model block. Oversize or unknown structures yield no ticket. */
function rowCost(root: unknown, remaining: number) {
	const queue = [root];
	let members = 0;
	while (queue.length) {
		if (++members > MAX_CAPTURE_MEMBERS || --remaining < 0) return;
		const next = queue.pop();
		if (typeof next === "string") {
			if (next.length > remaining) return;
			remaining -= Buffer.byteLength(next, "utf8");
		} else if (next && typeof next === "object") {
			const prototype = Object.getPrototypeOf(next);
			if (!Array.isArray(next) && prototype !== Object.prototype && prototype !== null) return;
			for (const key in next) {
				const property = Object.getOwnPropertyDescriptor(next, key);
				if (!property || !("value" in property) || queue.length + members >= MAX_CAPTURE_MEMBERS || key.length > remaining) return;
				remaining -= Buffer.byteLength(key, "utf8") + 1;
				queue.push(property.value);
			}
		} else if (typeof next === "number" || typeof next === "boolean" || next === null) remaining -= 16;
		else return;
		if (remaining < 0) return;
	}
	return remaining;
}

type Handoff = Readonly<{
	ctx: Context; header: SessionHeader; through: SessionLogOffset; digest: string;
	former: WeakRef<Writer>; generation: number;
	selection: Pick<FreshOptions["agentOptions"], "provider" | "model" | "reasoningEffort">;
}>;

// A transition compares only bounded, already-resident SDK events. The stock
// resume loads its own seed; this does not query a history, reopen a file,
// change the default compression, or retain a second copy of the course.
async function diagnosisDigest(session: Agent["session"], through: SessionLogOffset) {
	if (through < 1 || through > MAX_ROWS || session.inheritedEventCount !== 0) throw refused();
	const rows = await session.readEvents(undefined, through);
	if (rows.length !== through) throw refused();
	const hash = createHash("sha256");
	let budget = MAX_CAPTURE_BYTES;
	for (const [index, event] of rows.entries()) {
		const next = rowCost(event, budget);
		if (event.seq !== index || next === undefined) throw refused();
		budget = next;
		hash.update(JSON.stringify(event)).update("\n");
	}
	const end = rows.at(-1);
	if (end?.type !== "turn/end" || end.data.reason.kind !== "completed") throw refused();
	const calls = rows.filter(row => row.type === "tool/call" && row.data.turn === end.data.turn && row.data.name === "probe_done");
	const call = calls[0];
	if (calls.length !== 1 || call?.type !== "tool/call") throw refused();
	const results = rows.filter(row => row.type === "tool/result" && row.data.turn === end.data.turn &&
		row.data.step === call.data.step && row.sourceEventSeqs?.length === 1 && row.sourceEventSeqs[0] === call.seq);
	const result = results[0];
	if (results.length !== 1 || result?.type !== "tool/result" || result.data.message.isError ||
		result.data.message.toolCallId !== call.data.callId) throw refused();
	const meta = result.data.meta;
	if (!meta || typeof meta !== "object" || !("learnharnessResult" in meta) ||
		typeof meta.learnharnessResult !== "string") throw refused();
	const details: unknown = JSON.parse(meta.learnharnessResult);
	if (!details || typeof details !== "object" || !("ok" in details) || details.ok !== true) throw refused();
	return hash.digest("hex");
}

type Cleanup = () => unknown;
type Candidate = {
	id: SessionId; cwd: string; lifetime: AbortController; attempts: number; writer?: Writer; invalid: boolean; materialized?: boolean;
	cleanup: Cleanup[];
};

function unlinkObservers(clean: Cleanup[]) {
	for (const off of clean.splice(0)) {
		try { void Promise.resolve(off()).catch(() => undefined); }
		catch { /* Evidence is revoked before removing any observer. */ }
	}
}

let armed: ((ctx: Context) => Promise<void>) | undefined;
let prepared = false;

/** Arm only from the authenticated private worker owner. Its frozen object
 * expresses in-process authority. The native owner must separately prove
 * AppData identity and ACLs before calling. No caller-provided
 * package, persistence path, compression or environment override. */
export async function prepareOwnedJsonlWriterProvider(owner: OwnedWriterProfile): Promise<OwnedJsonlWriterProvider> {
	if (prepared) throw refused();
	prepared = true;
	try {
		if (!owner || !Object.isFrozen(owner) || owner.lifetime.aborted || !owner.isCurrent() || owner.lifetime.aborted) throw refused();
		const directory = await plainDirectory(owner.dshRoot);
		if (basename(directory) !== "dsh") throw refused();
		const home = await plainDirectory(join(directory, "home"));
		const workspace = await plainDirectory(join(directory, "workspace"));
		const journals = join(home, "sessions");
		await newJournalRoot(journals);
		const { Backend, Stock } = await lockedModules();
		const activation = new AbortController();
		const available = AbortSignal.any([owner.lifetime, activation.signal]);
		const creations = new AsyncLocalStorage<Candidate>();
		let active: Candidate | undefined;
		let started = false;
		let generation = 0;
		let pendingTeacher: Handoff | undefined;
		let backend: JsonlSessionPersistence | undefined;

		function ownerLive() {
			if (available.aborted) return false;
			try { if (owner.isCurrent() && !available.aborted) return true; }
			catch { /* A broken native owner cannot start or certify anything. */ }
			activation.abort();
			return false;
		}

		function retire(candidate: Candidate) {
			if (active === candidate) active = undefined;
			candidate.lifetime.abort();
			unlinkObservers(candidate.cleanup);
		}

		class ObservedTracker extends Stock {
			override adopt(handle: Writer): Writer {
				const result = super.adopt(handle);
				if (handle.access === "write") generation++;
				const pending = creations.getStore();
				if (pending) {
					pending.attempts++;
					if (pending.attempts !== 1 || active !== pending || pending.lifetime.signal.aborted ||
						result !== handle || handle.access !== "write" || handle.inheritedEventCount !== 0 ||
						!ordinary(handle.header, pending.id, pending.cwd) || handle.id !== pending.id || handle.closeCompletion) pending.invalid = true;
					else pending.writer = handle;
				}
				return result;
			}

			override release(handle: Writer, materialized: boolean) {
				super.release(handle, materialized);
				if (active?.writer === handle) {
					active.materialized = materialized;
					retire(active);
				}
			}
		}

		const tracker = new ObservedTracker("private-owned-classroom-jsonl");
		function providerLive(ctx: Context) {
			return ownerLive() && process.cwd() === workspace && backend !== undefined &&
				ctx.get("sessionPersistence")?.identity === backend.identity;
		}

		function permits(ctx: Context, id: SessionId, resume: boolean) {
			if (!providerLive(ctx) || active || !courseId.test(id) || ctx.sessions.get(id) || ctx.agents.get(id)) return false;
			return resume ? pendingTeacher?.ctx === ctx && pendingTeacher.header.id === id &&
				pendingTeacher.generation === generation : !started;
		}

		async function acquire(ctx: Context, input: FreshOptions, resume: boolean): Promise<OwnedJsonlWriterLane> {
			let binding: Candidate | undefined;
			let handle: AgentHandle | undefined;
			try {
				if (!input || !permits(ctx, input.sessionId, resume) || !input.agentOptions || typeof input.setup !== "function" ||
					(input.agentPreset !== undefined && (resume || !boundedId(input.agentPreset)))) throw refused();
				const { sessionId: id, agentOptions, agentPreset, setup } = input;
				// Consume before the first suspension. A failed open cannot be
				// retried with a stale grant or replaced by a fresh writer.
				const handoff = resume ? pendingTeacher : undefined;
				if (resume && !handoff) throw refused();
				pendingTeacher = undefined;
				if (handoff && (handoff.selection.provider !== agentOptions.provider ||
					handoff.selection.model !== agentOptions.model ||
					handoff.selection.reasoningEffort !== agentOptions.reasoningEffort)) throw refused();
				started = true;
				const expectedGeneration = generation + 1;
				const cwd = join(workspace, id);
				const slot: Candidate = { id, cwd, lifetime: new AbortController(), attempts: 0, invalid: false, cleanup: [] };
				active = binding = slot;
				if (await plainDirectory(cwd) !== cwd || active !== slot || !providerLive(ctx)) throw refused();
				let bound: Agent | undefined;
				const createSignal = AbortSignal.any([available, slot.lifetime.signal]);
				const compose: AgentSetup = async (agentCtx, agent) => {
					const original = slot.writer;
					const check = () => {
						if (!original || slot.writer !== original || active !== slot || slot.invalid || slot.attempts !== 1 ||
							generation !== expectedGeneration || (handoff && (handoff.former.deref() === original ||
								!sameHeader(original.header, handoff.header) || agent.session.firstLiveSeq !== handoff.through)) ||
							original.closeCompletion !== undefined || agent.session.id !== id ||
							ctx.sessions.get(id) !== agent.session || !sameHeader(agent.session.header, original.header) ||
							!providerLive(ctx) || createSignal.aborted) throw refused();
					};
					if (bound) throw refused();
					check();
					bound = agent;
					if (handoff) {
						const suffix = await agent.session.readEvents(handoff.through);
						if (agent.inbox.nextTurn.length || agent.inbox.nextStep.length ||
							suffix.length !== 1 || suffix[0]?.type !== "session/end-seed" ||
							await diagnosisDigest(agent.session, handoff.through) !== handoff.digest) throw refused();
						check();
					}
					const previous = await setup(agentCtx, agent);
					return { commit() { check(); previous?.commit(); check(); } };
				};
				handle = await creations.run(slot, () => handoff
					? ctx.agents.resume({ resumeSessionId: id, agentOptions, setup: compose, signal: createSignal })
					: ctx.agents.create({ sessionId: id, agentOptions, setup: compose, meta: { cwd, agentPreset }, signal: createSignal }));
				const agent = handle.agent;
				const session = agent.session;
				const writer = slot.writer;
				const live = () => {
					try {
						return active === slot && !slot.invalid && generation === expectedGeneration &&
							!slot.lifetime.signal.aborted && providerLive(ctx) &&
							!!writer && writer === slot.writer && writer.closeCompletion === undefined &&
							ctx.agents.get(id) === agent && ctx.sessions.get(id) === session &&
							sameHeader(session.header, writer.header) && ctx.workingDirectory.get(session) === cwd;
					} catch { return false; }
				};
				if (agent !== bound || !writer || !live()) throw refused();
				const boundWriter: Writer = writer;
				const tools = ctx.tools.getAll(agent).map(definition => definition.name);
				if (!tools.includes("write") || !tools.includes("present") || new Set(tools).size !== tools.length ||
					tools.some(name => !allowedTools.has(name)) || (handoff && (tools.length !== 4 || !tools.includes("plan_init") ||
						!(tools.includes("quiz") || tools.includes("explain"))))) throw refused();
				const leave = () => { retire(slot); };
				slot.cleanup.push(ctx.on("session/disposed", disposed => { if (disposed === session) leave(); }));
				slot.cleanup.push(ctx.on("agent/disposed", disposed => { if (disposed.agent === agent) leave(); }));
				available.addEventListener("abort", leave, { once: true });
				slot.cleanup.push(() => available.removeEventListener("abort", leave));
				if (!live()) throw refused();

				type Turn = {
					own: AbortController; lifetime: AbortSignal; clean: Cleanup[]; rows: SessionEvent[];
					next: number; budget: number; writes: number; presentations: number;
					start?: number; claim?: number; through?: SessionLogOffset;
					phase: "observed" | "certifying" | "certified";
				};
				let turn: Turn | undefined;
				let previousMessage: string | undefined;
				let previousInput: string | undefined;
				let transferring = false;

				function revoke(state: Turn) {
					if (turn !== state) return;
					turn = undefined;
					state.rows.length = 0;
					state.own.abort();
					unlinkObservers(state.clean);
				}

				function beginTurn(message: UserMessage, signal: AbortSignal): OwnedJsonlWriterTurn | undefined {
					if (transferring || !message || !signal || !live() || agent.status !== "idle" || signal.aborted ||
						(turn && turn.through === undefined) || !Object.isFrozen(message) ||
						!boundedId(message.id) || message.source.kind !== "user" || "rpcId" in message.source ||
						"learnharnessLegacySource" in message.source || !("learnharnessInputId" in message.source) ||
						typeof message.source.learnharnessInputId !== "string" || !boundedId(message.source.learnharnessInputId)) return;
					const inputId = message.source.learnharnessInputId;
					if (previousMessage === message.id || previousInput === inputId) return;
					if (turn) revoke(turn);
					if (signal.aborted || !live()) return;
					const own = new AbortController();
					const lifetime = AbortSignal.any([available, slot.lifetime.signal, signal, own.signal]);
					const state: Turn = { own, lifetime, clean: [], rows: [], next: session.seq,
						budget: MAX_CAPTURE_BYTES, writes: 0, presentations: 0, phase: "observed" };
					previousMessage = message.id;
					previousInput = inputId;
					const gone = () => { revoke(state); };
					turn = state;
					lifetime.addEventListener("abort", gone, { once: true });
					state.clean.push(() => lifetime.removeEventListener("abort", gone));
					state.clean.push(agent.ctx.on("agent/inbox/claimed", received => {
						if (received.agent !== agent) return;
						if (turn !== state || state.claim !== undefined || received.message.id !== message.id ||
							!Number.isSafeInteger(received.turn) || received.turn < 1 ||
							(state.start !== undefined && state.start !== received.turn)) return gone();
						state.claim = received.turn;
					}));
					state.clean.push(agent.ctx.on("session/event", (observed, event) => {
						if (observed !== session || turn !== state) return;
						if (lifetime.aborted || event.seq !== state.next || state.through !== undefined) return gone();
						state.next++;
						if (event.type === "turn/start") {
							if (state.start !== undefined || !Number.isSafeInteger(event.data.turn) || event.data.turn < 1 ||
								(state.claim !== undefined && state.claim !== event.data.turn)) return gone();
							state.start = event.data.turn;
						}
						if (state.start === undefined) return;
						if (event.type === "tool/call" && (event.data.name === "write" && ++state.writes > 1 ||
							event.data.name === "present" && ++state.presentations > 1)) return gone();
						if (capturedRow(event)) {
							const remaining = rowCost(event, state.budget);
							if (remaining === undefined || state.rows.length >= MAX_ROWS) return gone();
							state.budget = remaining;
							state.rows.push(event);
						}
						if (event.type === "turn/end") {
							if (state.start !== event.data.turn || state.claim !== event.data.turn || event.data.reason.kind !== "completed") return gone();
							state.through = session.seq;
							if (state.through !== event.seq + 1) return gone();
						}
					}));
					function current(nativeLifetime: AbortSignal, request: AbortSignal) {
						return turn === state && state.through !== undefined && state.start === state.claim &&
							session.seq === state.through && agent.status === "idle" && !lifetime.aborted && !nativeLifetime.aborted &&
							!request.aborted && live() && !lifetime.aborted && !nativeLifetime.aborted && !request.aborted;
					}
					if (lifetime.aborted) { gone(); return; }
					return Object.freeze({
						lifetime,
						canPublish: () => turn === state && state.through === undefined && !lifetime.aborted &&
							live() && !lifetime.aborted && turn === state && state.through === undefined,
						claimedTurn() { return turn === state && !lifetime.aborted ? state.claim : undefined; },
						writeOccurrence(callId, name, content) {
							if (turn !== state || state.through !== undefined || state.start === undefined ||
								state.start !== state.claim || state.writes !== 1 || !boundedId(callId) || !live() ||
								lifetime.aborted || turn !== state) return;
							const row = state.rows.findLast(event => event.type === "tool/call" && event.data.name === "write");
							if (row?.type !== "tool/call" || row.data.turn !== state.claim || row.data.callId !== callId ||
								row.data.arguments.length > 32 * 1024 * 6 + 512) return;
							try {
								const args = JSON.parse(row.data.arguments);
								if (args && Object.getPrototypeOf(args) === Object.prototype && Object.keys(args).length === 2 &&
									args.file_path === name && args.content === content) return row.seq;
							} catch { /* No native reservation on ambiguous JSON arguments. */ }
						},
						async certify(lookup: DshMarkdownLookup, nativeLifetime: AbortSignal, request: AbortSignal) {
							if (state.phase !== "observed") return;
							state.phase = "certifying";
							try {
								const acquired = AbortSignal.any([lifetime, nativeLifetime, request]);
								acquired.addEventListener("abort", gone, { once: true });
								state.clean.push(() => acquired.removeEventListener("abort", gone));
								if (lookup.sessionId !== id || lookup.inputId !== inputId || !boundedId(lookup.replyId) ||
									!current(nativeLifetime, request)) return;
								const through = state.through;
								if (through === undefined) return;
								const citation = nativeMarkdownCitation({ session: session.header, inheritedEventCount: 0, events: state.rows }, lookup, cwd);
								if (!citation || citation.turn !== state.claim || !current(nativeLifetime, request)) return;
								// This is the same writer adopted by the stock router:
								// no open/read/stat/query or generic listener-success boolean.
								await boundWriter.drainLive();
								if (!current(nativeLifetime, request)) return;
								await boundWriter.flush({ signal: acquired });
								if (!current(nativeLifetime, request)) return;
								state.phase = "certified";
								state.rows.length = 0;
								return Object.freeze({
									citation, through, lifetime: nativeLifetime,
									isCurrent: () => {
										if (current(nativeLifetime, request)) return true;
										gone();
										return false;
									},
								});
							} catch { /* Storage failure never yields a retained certificate. */ }
							finally { if (state.phase !== "certified") gone(); }
						},
					});
				}

				const ownedHandle = handle;
				async function releaseForTeacher() {
					if (transferring || handoff || !live() || agent.status !== "idle" ||
						agent.inbox.nextTurn.length || agent.inbox.nextStep.length ||
						tools.length !== 4 || !tools.includes("probe_done") ||
						!(tools.includes("probe") || tools.includes("recall"))) throw refused();
					transferring = true;
					if (turn) revoke(turn);
					const through = session.seq;
					try {
						const digest = await diagnosisDigest(session, through);
						if (!live() || session.seq !== through) throw refused();
						await boundWriter.drainLive();
						await boundWriter.flush({ signal: createSignal });
						if (!live() || session.seq !== through || agent.status !== "idle") throw refused();
						await ownedHandle.dispose();
						// Stock tracker.release is not success evidence: even a failed
						// final drain or lease release removes its routing entry.
						const closed = boundWriter.closeCompletion;
						if (!closed) throw refused();
						await closed;
						if (!slot.materialized || active || !slot.lifetime.signal.aborted ||
							!providerLive(ctx) || generation !== expectedGeneration || ctx.agents.get(id) ||
							ctx.sessions.get(id) || session.seq !== through) throw refused();
						pendingTeacher = Object.freeze({ ctx, header: session.header, through, digest,
							former: new WeakRef(boundWriter), generation, selection: {
								provider: agentOptions.provider, model: agentOptions.model, reasoningEffort: agentOptions.reasoningEffort,
							} });
					} catch { throw refused(); }
				}
				return Object.freeze({ handle, beginTurn, releaseForTeacher });
			} catch {
				if (binding) retire(binding);
				try { await handle?.dispose(); } catch { /* The caller receives only a fixed refusal. */ }
				throw refused();
			}
		}

		if (!ownerLive()) throw refused();
		armed = async ctx => {
			if (!ownerLive() || ctx.get("profileContext")?.home !== home || process.cwd() !== workspace ||
				ctx.get("sessionPersistence") !== undefined) throw refused();
			await newJournalRoot(journals);
			if (!ownerLive() || ctx.get("sessionPersistence") !== undefined) throw refused();
			let service!: Fiber;
			ctx.effect(function* () {
				yield tracker.install(ctx);
				service = ctx.plugin({
					name: "private-owned-stock-jsonl",
					apply(scope: Context) {
						if (backend || !ownerLive()) throw refused();
						// Same root and same default encoding as the pinned base
						// profile's dshHomePath('sessions') row. No config channel.
						backend = new Backend(scope, { root: journals }, tracker);
					},
				});
				yield service.dispose;
				yield () => {
					backend = undefined;
					activation.abort();
					if (active) retire(active);
				};
			}, "owned JSONL writer lifetime");
			await service.await();
			if (!backend || !ownerLive()) throw refused();
		};
		return Object.freeze({
			ownsProfile: (profile: OwnedWriterProfile) => profile === owner && ownerLive(),
			permits,
			createFresh: (ctx: Context, input: FreshOptions) => acquire(ctx, input, false),
			resumeTeacher: (ctx: Context, input: Omit<FreshOptions, "agentPreset">) => acquire(ctx, input, true),
		});
	} catch { throw refused(); }
}

/** Entry for one explicit, already-armed Cordis replacement row, never a
 * default provider. A second install or any configured value fails closed. */
export async function apply(ctx: Context, config?: unknown) {
	const mount = armed;
	armed = undefined;
	try {
		if (!mount || (config !== undefined && (config === null || typeof config !== "object" ||
			Object.getPrototypeOf(config) !== Object.prototype || Reflect.ownKeys(config).length !== 0))) throw refused();
		await mount(ctx);
	} catch { throw refused(); }
}
