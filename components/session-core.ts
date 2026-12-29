/**
 * THE SESSION MODEL (Wave D): the chat session's state machine, extracted
 * PURE — no React, one injectable fetch — so the attach/replay/settle/
 * error/abort paths are testable in the repo's node:test world. The React
 * hook (components/session.ts) is a thin adapter: it re-renders on change
 * and projects the view (core/view.ts).
 *
 * ONE VIEW PROTOCOL: every turn is a server-side background process (owner
 * ruling 2026-09-25); this model is a view. Sends POST one explicit input
 * event ({chatId, input}); the response and the reattach stream
 * (GET /api/chats/[id]/stream) are the SAME verbatim AgentEvent SSE,
 * applied by the same function. Status vocabulary (pre-Wave-D parity):
 * ready | submitted | streaming | error.
 */

import { bindDraft, confirmDraft, desktopDraftsAvailable, draftCard, forgetSharedDraft, inheritDraftRevision, rememberDraft, restoreDraft, type ClassroomDraft, type DraftReview } from "./dsh/drafts.ts";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	ANTIGRAVITY_PROVIDER,
	PRACTICE_CONCLUDE_TOOL,
	PRACTICE_PROBLEM_TOOL,
	SEND_TO_USER_TOOL,
	activeCompactionOf,
	answerRetryInput,
	needsContinuation,
	pendingDshAnswer,
	activeProblemOf,
	activeProblemOccurrenceOf,
	pendingQuestionOf,
	malformedQuestionsOf,
	pluginProblemById,
	nativeSubmissionDraftKey,
	cliContextWindowOf,
	scanSideSegments,
	failedResponseAtEnd,
	measuredContextTokens,
	newAnswerResult,
	newNextMessage,
	newProblemDismissedMarker,
	newThinkingMessage,
	newUserMessage,
	projectView,
	stabilizeViewMessages,
	randomHex,
	sendToUserText,
	currentLessonReply,
	isLessonSave,
	type ChatInput,
	type LessonSave,
	type LhMarkerMessage,
	type LhMessage,
	type LhViewMessage,
	type LiveExecution,
	type LiveTurnState,
	type QuestionAnswerData,
	type QuestionDraft,
	type TurnUsage,
	type SessionPricing,
} from "../src/core";

import { copyImmutableData, pendingPluginQuestionOf, pluginQuestionCallsOf } from "../src/core/index.ts";
import { pluginQuestionOccurrenceKey, samePluginQuestionOccurrence, type PluginQuestionAnswerState, type PluginQuestionSnapshot, type PluginQuestionOccurrence } from "../src/core/index.ts";

import type { PluginProblemSnapshot, PluginProblemSubmissionState } from "../src/core/index.ts";
import { ClipboardImageDraft } from "./clipboard-images";
import { diagnosticDisplayId, isDshAnswerId, type DshActivity, type DshLiveDraft, type DshTurnDiagnostic } from "../src/core/index.ts";

type NativeQuestionDraft = ClassroomDraft & { clipboard?: ClipboardImageDraft };

export interface PluginProblemAvailability { problemId: string; status: "available" | "unavailable" }
export interface PluginProblemDraft { submission: PluginProblemSubmissionState; thinking: string }
export interface PluginQuestionAvailability { questionId: string; status: "available" | "unavailable" }
type ManagedMarkdownReceipt = { id: string; name: string; view: "managed-dsh" };

function notice(message: string, value?: unknown): NonNullable<SessionState["error"]> {
	if (!value || typeof value !== "object") return { message };
	const { code, status, reason, at, saved, stage, provider, model, retryAnswerId } = value as DshTurnDiagnostic;
	if (typeof code !== "string" || !/^[A-Z][A-Z0-9_]{1,49}$/.test(code) ||
		!Number.isSafeInteger(at) || !Number.isFinite(new Date(at).valueOf()) ||
		!["message", "answer", "request", "handoff"].includes(saved) || !["reply", "sync", "handoff"].includes(stage)) return { message };
	return { message, diagnostic: {
		code, at, saved, stage,
		...(isDshAnswerId(retryAnswerId) && { retryAnswerId }),
		...(typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599 && { status }),
		...(reason === "invalid_api_key" && { reason }),
		provider: diagnosticDisplayId(provider), model: diagnosticDisplayId(model),
	} };
}

export interface SessionRecordSnapshot {
	pluginProblemAvailability?: PluginProblemAvailability;
	messages: LhMessage[];
	turnError?: string;
	turnDiagnostic?: DshTurnDiagnostic;
	pluginQuestionAvailability?: PluginQuestionAvailability;
	turnInFlight?: boolean;
	turns?: TurnUsage[];
	pricing?: SessionPricing;
	/** Present only in an authenticated Beta course snapshot; null means no receipt. */
	managedMarkdown?: ManagedMarkdownReceipt | null;
}

export type ManagedMarkdownSelection = { replyId: string; receipt: ManagedMarkdownReceipt } | null;

function managedMarkdownFrom(record: SessionRecordSnapshot): ManagedMarkdownSelection | undefined {
	if (!Object.hasOwn(record, "managedMarkdown")) return;
	const receipt = record.managedMarkdown;
	const reply = record.messages.findLast(message => message.role === "assistant");
	if (!receipt || record.turnInFlight || reply?.api !== "dsh" ||
		receipt.view !== "managed-dsh" || typeof receipt.id !== "string" || !/^[a-f0-9]{64}$/.test(receipt.id) ||
		typeof receipt.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,59}\.md$/.test(receipt.name)) return null;
	return copyImmutableData({ replyId: reply.id, receipt: { id: receipt.id, name: receipt.name, view: receipt.view } });
}

export type SessionStatsSnapshot = Pick<SessionRecordSnapshot, "turns" | "pricing">;

export interface SessionRecordReadOptions {
	adoption?: "replace" | "append" | "none";
	signal?: AbortSignal;
	/** Local React cancellation must be checked after the complete body read. */
	isCurrent?: () => boolean;
	/** Internal pre-replay/terminal reads may replace while status is busy. */
	allowInFlight?: boolean;
	recoveringDrop?: boolean;
	/** Preserve reattach's existing non-OK-record replay fallback. */
	tolerateHttpFailure?: boolean;
}
export interface PluginQuestionDraft { answer: PluginQuestionAnswerState; thinking: string; readingThinking: string }
export type SessionStatus = "ready" | "submitted" | "streaming" | "error";

/** How often to poll turnInFlight while a racing turn runs (409 retry). */
export const TURN_POLL_MS = 500;
/** Give up waiting (a wake turn can run long) and surface the 409. */
export const TURN_WAIT_MAX_MS = 30_000;

export interface SessionModelDeps {
	/** Injectable fetch (tests); defaults to the global. */
	fetch?: typeof globalThis.fetch;
	/** Injectable retry timing (tests). */
	pollMs?: number;
	waitMaxMs?: number;
}

/** A local optimistic id (never a server stamp — absorption and the
 *  settle swap both key on this prefix). */
let localSeq = 0;
function localId(): string {
	return `c_${Date.now().toString(36)}_${(localSeq++).toString(36)}`;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	return new Promise(resolve => {
		const finish = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			resolve();
		};
		const timer = setTimeout(finish, ms);
		signal.addEventListener("abort", finish, { once: true });
	});
}

async function turnInFlight(model: SessionModel, signal: AbortSignal): Promise<boolean | null> {
	try {
		const res = await model.fetch(`/api/jobs?chatId=${encodeURIComponent(model.chatId)}`, { signal });
		if (!res.ok) return null;
		const status = ((await res.json()) as { turnInFlight?: unknown } | null)?.turnInFlight;
		return typeof status === "boolean" ? status : null;
	} catch {
		return null; // a transport failure doesn't establish that the turn ended
	}
}

const STREAM_DROPPED = "The connection dropped before the turn completed.";

/** Mark transport failures without confusing JSON/application bugs with drops. */
class StreamReadError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
	}
}

/** Wire events; return true ONLY for the explicit completion marker. */
export async function* sseEvents(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<Record<string, unknown>, boolean> {
	const decoder = new TextDecoder();
	let buf = "";
	for (;;) {
		let chunk: ReadableStreamReadResult<Uint8Array>;
		try { chunk = await reader.read(); }
		catch (err) { throw new StreamReadError(err); }
		const { done, value } = chunk;
		if (done) return false;
		buf += decoder.decode(value, { stream: true });
		for (;;) {
			const end = buf.indexOf("\n\n");
			if (end === -1) break;
			const event = buf.slice(0, end);
			buf = buf.slice(end + 2);
			const dataLine = event.split("\n").find((l) => l.startsWith("data: "));
			if (!dataLine) continue;
			const data = dataLine.slice("data: ".length);
			if (data === "[DONE]") return true;
			yield JSON.parse(data) as Record<string, unknown>;
		}
	}
}

/** The dangling question call's tool name (the optimistic answer result's
 *  toolName — the server stamps the same from its own record scan). */
export function pendingCallTool(messages: readonly LhMessage[], toolCallId: string): string | null {
	// Match projection's newest-occurrence pairing for pre-uniquifier records.
	for (let mi = messages.length - 1; mi >= 0; mi--) {
		const m = messages[mi]!;
		if (m.role !== "assistant") continue;
		for (let bi = m.content.length - 1; bi >= 0; bi--) {
			const block = m.content[bi]!;
			if (block.type === "toolCall" && block.id === toolCallId) return block.name;
		}
	}
	return null;
}

/**
 * Has the record ABSORBED this optimistic tail entry? The write-ahead
 * normally persists content-identical copies with server-stamped ids — match
 * content, not the (local) id. Image normalization uses the separate temporary
 * POST adoption gate, never weaker byte matching. Only `c_` entries are ever
 * absorbed (live turn content is never dropped).
 */
export function absorbed(m: LhMessage, record: readonly LhMessage[]): boolean {
	if (typeof m.id !== "string" || !m.id.startsWith("c_")) return false;
	const role = (m as { role?: string }).role;
	if (role === "user") {
		const content = (m as { content?: unknown }).content;
		return record.some(
			(r) => (r as { role?: string }).role === "user" && (Array.isArray(content) ? sameDetails((r as { content?: unknown }).content, content) : (r as { content?: unknown }).content === content),
		);
	}
	if (role === "toolResult") {
		const toolCallId = (m as ToolResultMessage).toolCallId;
		return record.some(
			(r) =>
				(r as { role?: string }).role === "toolResult" &&
				(r as ToolResultMessage).toolCallId === toolCallId,
		);
	}
	if (role === "custom") {
		// Markers (the thinking submission, 2026-10-05 — the doubled-card
		// bug: the optimistic practice-thinking card was never absorbed, so
		// the adoption window rendered it beside the write-ahead's server
		// copy for the whole turn). TOTAL over roles by identity key — a
		// marker is itself when its customType AND structured details match;
		// types that never appear optimistically simply never reach here.
		const marker = m as LhMarkerMessage;
		return record.some(
			(r) =>
				(r as { role?: string }).role === "custom" &&
				(r as LhMarkerMessage).customType === marker.customType &&
				sameDetails((r as LhMarkerMessage).details, marker.details),
		);
	}
	return false;
}

/** Structural deep-equal for marker details (JSON-stable payloads — the
 *  constructors mint plain data). */
function sameDetails(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

// The wire carries full partial messages, not the individual token events.
// The last native block is the best available indication of which Markdown
// can still grow. Use its projected step, not the last displayed part:
// projectView moves reasoning above prose and groups several native messages.
function activeMarkdownPartId(message: LhMessage | undefined, view: readonly LhViewMessage[]): string | undefined {
	if (message?.role !== "assistant") return undefined;
	const block = message.content.at(-1);
	const kind = !block || block.type === "thinking" ? "reasoning"
		: block.type === "text" || sendToUserText(block) !== undefined ? "text" : undefined;
	if (!kind) return undefined;
	for (let i = view.length - 1; i >= 0; i--) {
		let candidate: string | undefined;
		const parts = view[i]!.parts;
		for (let j = parts.length - 1; j >= 0; j--) {
			const part = parts[j]!;
			if (part.type === "step-start") {
				if (part.sourceMessageId === message.id) return candidate;
				candidate = undefined;
			} else if (part.type === kind && candidate === undefined) candidate = part.id;
		}
	}
	return undefined;
}

// Keep ordinary dense arrays for callers (including structuredClone). Only
// materialize a joined array when a consumer actually requests the full list.
const prefixes = new WeakMap<readonly unknown[], readonly unknown[]>();
export function settledPrefix<T extends LhMessage | LhViewMessage>(rows: readonly T[]): readonly T[] | undefined {
	return prefixes.get(rows) as readonly T[] | undefined;
}

function snapshot<T>(base: T[], tail: T[], joined?: T[], split = true) {
	let rows = joined;
	return {
		base, tail,
		get rows(): T[] {
			if (!rows) rows = tail.length ? Object.freeze(base.concat(tail)) as T[] : base;
			if (split) prefixes.set(rows, base);
			return rows;
		},
	};
}

export interface ViewSegments {
	readonly base: readonly LhViewMessage[];
	readonly tail: readonly LhViewMessage[];
	readonly rows: LhViewMessage[];
}

export interface NativeSegments {
	readonly base: readonly LhMessage[];
	readonly tail: readonly LhMessage[];
	readonly rows: LhMessage[];
}

export interface AuthoritySignature {
	readonly signature: string;
	readonly imagePayloads: readonly string[];
}

// Preserve block positions and all wire annotations. Only assistant prose and
// reasoning strings are irrelevant to authority; user and result text is not.
// Restrict compaction strictly to binary image blocks (`type === "image"` with
// string `data`), storing exact string references for O(1) identity comparison
// so image-bearing tails never serialize megabytes per token and can never alias.
export function authoritySignature(tail: readonly LhMessage[]): AuthoritySignature {
	const imagePayloads: string[] = [];
	const signature = JSON.stringify(
		tail.map(message => message.role !== "assistant" ? message : {
			...message,
			content: message.content.map(block => block.type === "text" ? { ...block, text: undefined }
				: block.type === "thinking" ? { ...block, thinking: undefined } : block),
		}),
		function (this: unknown, key: string, value: unknown) {
			if (
				key === "data" &&
				typeof value === "string" &&
				this &&
				typeof this === "object" &&
				(this as { type?: unknown }).type === "image"
			) {
				const idx = imagePayloads.length;
				imagePayloads.push(value);
				return `__lh_img_${idx}__:${value.length}`;
			}
			return value;
		},
	);
	return { signature, imagePayloads };
}

function sameAuthoritySignature(a: AuthoritySignature, b: AuthoritySignature): boolean {
	if (a.signature !== b.signature) return false;
	const len = a.imagePayloads.length;
	if (len !== b.imagePayloads.length) return false;
	for (let i = 0; i < len; i++) {
		if (a.imagePayloads[i] !== b.imagePayloads[i]) return false;
	}
	return true;
}

function analyzeNative(rows: readonly LhMessage[]) {
	const activeProblemOccurrence = activeProblemOccurrenceOf(rows);
	const problems = new Map<string, ReturnType<typeof pluginProblemById>>();
	return {
		pluginProblem(id: string) {
			if (!problems.has(id)) problems.set(id, pluginProblemById(rows, id));
			return problems.get(id) ?? null;
		},
		pending: pendingQuestionOf(rows), malformedQuestions: malformedQuestionsOf(rows),
		pendingPlugin: pendingPluginQuestionOf(rows), activeProblem: activeProblemOf(rows), activeProblemOccurrence,
		practiceDraftKey: activeProblemOccurrence ? nativeSubmissionDraftKey(rows, activeProblemOccurrence) : undefined,
		cliContextWindow: cliContextWindowOf(rows), side: scanSideSegments(rows),
		ids: new Set(rows.map(m => m.id)),
		retestPosition: rows.filter(m => m.role === "toolResult" && !m.isError && m.toolName === PRACTICE_PROBLEM_TOOL).length,
		grading: !!activeProblemOccurrence && rows.some(m => m.role === "custom" && m.customType === "practice-thinking" && !m.dshInput &&
			(m.details as { problemCallId?: string } | null)?.problemCallId === activeProblemOccurrence.toolCallId),
	};
}

const nativeAnalyses = new WeakMap<NativeSegments["base"], { key: AuthoritySignature; value: ReturnType<typeof analyzeNative> }>();
export function nativeAnalysis(native: NativeSegments) {
	const key = authoritySignature(native.tail);
	const prior = nativeAnalyses.get(native.base);
	if (prior && sameAuthoritySignature(prior.key, key)) return prior.value;
	const value = analyzeNative(native.rows);
	nativeAnalyses.set(native.base, { key, value });
	return value;
}

export interface SessionState {
	readonly nativeSegments: NativeSegments;
	readonly viewSegments: ViewSegments;
	pluginProblemAvailability?: PluginProblemAvailability;
	messages: LhViewMessage[];
	/** Client-only presentation: the active Markdown part, distinct from turn/tool liveness. */
	activeMarkdownPartId: string | undefined;
	nativeMessages: LhMessage[];
	canonicalMessages: LhMessage[];
	managedMarkdown?: ManagedMarkdownSelection;
	/** Server-read history only; optimistic bubbles are not delivery proof. */
	hasConfirmedConversation: boolean;
	/** Completed conversation usage; null after compaction or before first usage. */
	contextTokens: number | null;
	status: SessionStatus;
	/** Local submission with optional grading/processing, awaiting its POST response. */
	evaluating: boolean;
	dshRetrying?: boolean;
	dshActivity?: DshActivity;
	dshProse?: string;
	dshReplyId?: string;
	dshRenderKeys?: ReadonlyMap<string, string>;
	reconciliation: "ready" | "syncing" | "failed";
	pluginQuestionAvailability?: PluginQuestionAvailability;
	error: { message: string; diagnostic?: DshTurnDiagnostic } | null;
	/** Steers sent but not yet drained (composer steering, 2026-10-03):
	 *  the queued indicator's truth. An entry dies when its id lands in
	 *  the messages (the drain's verbatim events upsert the real card) —
	 *  visibleQueuedSteers is the pure fold. */
	steerQueue: SteerQueueItem[];
}

/** One queued composer steer: the client-minted id (the upsert key) + text. */
export interface SteerQueueItem {
	id: string;
	text: string;
}

/** Filter queued steers against a precomputed set of message ids. */
export function visibleQueuedSteersByIds(
	queue: readonly SteerQueueItem[],
	ids: ReadonlySet<string | undefined>,
): SteerQueueItem[] {
	return queue.filter((s) => !ids.has(s.id));
}

/** The indicator's fold (pure): a queued steer stays visible until its id
 *  lands in the message list — from the live stream's upsert, the settle
 *  sync, or a reload. A steer parked server-side (stranded behind a
 *  question) keeps its line: honest "waiting" until the next run drains it. */
export function visibleQueuedSteers(
	queue: readonly SteerQueueItem[],
	messages: readonly LhMessage[],
): SteerQueueItem[] {
	const ids = new Set(messages.map((m) => (m as { id?: string }).id));
	return visibleQueuedSteersByIds(queue, ids);
}

export interface SessionModelOptions extends SessionModelDeps {
	managedDshBeta?: boolean;
	onFork?: (chatId: string) => void;
	chatId: string;
	initialMessages: LhMessage[];
	/** Retained, memory-only server failure when reopening a session. */
	initialError?: string;
	initialDiagnostic?: DshTurnDiagnostic;
	/** Fires on every state change (the hook re-renders). */
	onChange?: () => void;
	/** The reattach settled terminal (turn-settled): no turn running, the
	 *  record is current — the caller refetches it. */
	onReattachSettled?: () => void;
}

export class SessionModel {
	private readonly view = crypto.getRandomValues(new Uint32Array(4)).join("-");
	private inputHeaders() {
		return { "Content-Type": "application/json", ...(this.onFork && { "x-lh-view": this.view }) };
	}
	private readonly onFork?: (chatId: string) => void;
	private readonly managedDshBeta: boolean;
	private dshRetrying = false;
	readonly chatId: string;
	/** Injectable fetch (tests); defaults to the global. */
	fetch: typeof globalThis.fetch;
	/** Steers sent but not yet drained (the queued indicator's truth). */
	private steerQueueValue: SteerQueueItem[] = [];
	private readonly pollMs: number;
	private readonly waitMaxMs: number;
	private onReattachSettled?: () => void;
	/** The hook's re-render trigger (set by the adapter). */
	onChange?: () => void;

	// THE STATE: the record (server canon) + the live tail (this client's
	// optimistic appends and the streaming turn's messages). The tail dies
	// at every full sync; the write-ahead absorbs the optimistic entries.
	private base: LhMessage[];
	// All writes replace the array. Detach caller-owned partials at that
	// boundary, including adoption paths that read history inside mutate().
	private frozenTail: LhMessage[] = copyImmutableData([]);
	private get tail() { return this.frozenTail; }
	private set tail(next: LhMessage[]) { this.frozenTail = copyImmutableData(next); }
	private managedMarkdown?: ManagedMarkdownSelection;
	private questionDrafts = new Map<string, NativeQuestionDraft>();
	private pluginQuestionDrafts = new Map<string, PluginQuestionDraft>();
	private pluginProblemDrafts = new Map<string, PluginProblemDraft>();
	private pluginProblemAvailability?: PluginProblemAvailability;
	private reconciliationValue: SessionState["reconciliation"] = "ready";
	private pluginQuestionAvailability?: PluginQuestionAvailability;
	private reconciliationTask: Promise<boolean> | null = null;
	private reconciliationOwner: AbortController | null = null;
	private activeStream?: { owner: AbortController; done: Promise<void> };
	// Effect reconnections may have no stream owner on either side of stop().
	// Their read tasks still belong to distinct connections, unlike data epochs
	// whose invalidation can legitimately require a current terminal retry.
	private connectionGeneration = 0;
	private reconciliationConnectionGeneration = 0;
	// Shared authority for EVERY canonical GET writer, including independent
	// Chat refreshes. Issuing a read does not invalidate another response:
	// only accepted canonical adoption or an action/stream epoch does.
	private canonicalIssued = 0;
	private canonicalAcknowledged = 0;
	private canonicalEpoch = 0;
	/** Normalized bytes cannot identify an optimistic image entry before its
	 * POST resolves. Defer transcript adoption only for this live HTTP owner. */
	private imagePostOwner: AbortController | null = null;
	private imagePreview: { owner: AbortController; ids: ReadonlySet<string> } | null = null;
	/** Only learner answers submitted through send(), never silent dismissals. */
	private unconfirmedAnswers = new Map<string, string>();
	private questionDismissal?: { key: string; owner: AbortController | null; connection: number };
	// The live turn's execution layer (view model mid-turn states):
	private executions = new Map<string, LiveExecution>();
	private streamingIds = new Set<string>();
	private incompleteUsageIds = new Set<string>();
	/** The in-flight assistant message's client id (see applyWireEvent). */
	private streamingMessageId: string | null = null;
	// Keep the provisional React key when DSH commits its first live step.
	// This prevents remounting the passage and reopening a folded trace.
	private dshRenderKeys = new Map<string, string>();
	private justCommittedDshId?: string;
	private statusValue: SessionStatus = "ready";
	/** Presentation only; never changes admission, persistence or turn ownership. */
	private evaluationOwner: AbortController | null = null;
	/** Request/loop failures are transient; provider failures derive from messages. */
	private errorValue: SessionState["error"] = null;
	/** Dismissing a banner must not authorize an automatic replacement turn. */
	private automaticContinuationBlocked = false;
	/** A completed failure from THIS consume, not the previous attempt's record. */
	private liveFailureId: string | null = null;
	// The single live consume (POST response or reattach stream): a newer
	// consume cancels the older — one reader at a time.
	private consumeAbort: AbortController | null = null;
	/** Retain the latest request across stop(): an opening POST still owns
	 * its refusal after view detachment, but never after a newer request. */
	private latestRequest: AbortController | null = null;
	/** Synchronous ready check for the gate (send/read mount logic). */
	readyRef = true;

	private frozenBaseCache: {
		raw: readonly LhMessage[];
		frozen: readonly LhMessage[];
		hasConfirmed: boolean;
		baseIds: ReadonlySet<string>;
		baseToolCallIds: ReadonlySet<string>;
		baseOutputErrorIds: ReadonlySet<string>;
		baseHasConclude: boolean;
		baseHasLegacyPractice: boolean;
		baseHasAgyAssistant: boolean;
		baseCompactionKeptId: string | null;
		contextTokens: number | null;
		agyContextTokens: number | null;
	} | null = null;
	private projectedBaseCache: {
		frozenBase: readonly LhMessage[];
		view: LhViewMessage[];
	} | null = null;
	private lastSplitBase: readonly LhMessage[] | null = null;
	private history?: ReturnType<typeof snapshot<LhMessage>>;
	private projectedView = snapshot<LhViewMessage>([], []);

	constructor(opts: SessionModelOptions) {
		this.managedDshBeta = !!opts.managedDshBeta;
		this.onFork = this.managedDshBeta ? undefined : opts.onFork;
		this.chatId = opts.chatId;
		this.base = copyImmutableData(opts.initialMessages);
		if (!this.managedDshBeta && desktopDraftsAvailable()) {
			const pending = pendingQuestionOf(this.base);
			const draft = pending && restoreDraft(this.chatId, pending);
			if (pending && draft) this.questionDrafts.set(pending.key, draft);
		}
		if (pluginQuestionCallsOf(this.base).some(call => call.status === "answerable" || call.status === "unreadable")) { this.reconciliationValue = "syncing"; this.readyRef = false; }
		this.errorValue = opts.initialError === undefined ? null : notice(opts.initialError, opts.initialDiagnostic);
		this.automaticContinuationBlocked = opts.initialError !== undefined;
		// BOUND: the browser's native fetch is a Window method — storing it
		// unbound makes every call throw "Illegal invocation" in the browser
		// (Node's undici doesn't care, so the tests never saw it). Always go
		// through a receiver-preserving wrapper.
		this.fetch = opts.fetch ?? ((...args) => globalThis.fetch(...args));
		this.pollMs = opts.pollMs ?? TURN_POLL_MS;
		this.waitMaxMs = opts.waitMaxMs ?? TURN_WAIT_MAX_MS;
		this.onChange = opts.onChange;
		this.onReattachSettled = opts.onReattachSettled;
	}

	/** Injectable settle hook (the adapter wires its ref). */
	setReattachSettled(fn: () => void): void {
		this.onReattachSettled = fn;
	}

	/** Compute and cache the frozen base snapshot and boundary metadata once
	 *  per `this.base` reference so streaming tokens never re-clone or re-scan
	 *  settled historical messages. */
	private getFrozenBase() {
		if (this.frozenBaseCache?.raw === this.base) return this.frozenBaseCache;
		// Constructor, replaceMessages and appendMessages already detach base.
		const frozen = this.base;
		let hasConfirmed = false;
		let baseHasConclude = false;
		let baseHasAgyAssistant = false;
		const baseIds = new Set<string>();
		const baseToolCallIds = new Set<string>();
		const baseOutputErrorIds = new Set<string>();
		for (const m of frozen) {
			if (typeof m.id === "string") baseIds.add(m.id);
			const role = (m as { role?: string }).role;
			if (role === "user") {
				hasConfirmed = true;
			} else if (role === "assistant") {
				hasConfirmed = true;
				const assistant = m as AssistantMessage;
				if (assistant.provider === ANTIGRAVITY_PROVIDER) baseHasAgyAssistant = true;
				for (const block of assistant.content) {
					if (block.type === "toolCall") {
						baseToolCallIds.add(block.id);
						if (block.name === PRACTICE_CONCLUDE_TOOL) baseHasConclude = true;
					}
				}
			} else if (role === "toolResult") {
				const result = m as ToolResultMessage;
				if (result.toolName === SEND_TO_USER_TOOL && result.isError) {
					baseOutputErrorIds.add(result.toolCallId);
				}
			}
		}
		let baseHasLegacyPractice = false;
		if (baseHasConclude) {
			const seen = new Map<string, boolean>();
			outer: for (const m of frozen) {
				if ((m as { role?: string }).role !== "assistant") continue;
				for (const block of (m as AssistantMessage).content) {
					if (block.type !== "toolCall") continue;
					const practice = block.name === PRACTICE_PROBLEM_TOOL || block.name === PRACTICE_CONCLUDE_TOOL;
					const previous = seen.get(block.id);
					if (previous !== undefined && (previous || practice)) {
						baseHasLegacyPractice = true;
						break outer;
					}
					seen.set(block.id, practice);
				}
			}
		}
		const baseCompactionKeptId = activeCompactionOf(frozen)?.details.firstKeptMessageId ?? null;
		this.frozenBaseCache = {
			raw: this.base,
			frozen,
			hasConfirmed,
			baseIds,
			baseToolCallIds,
			baseOutputErrorIds,
			baseHasConclude,
			baseHasLegacyPractice,
			baseHasAgyAssistant,
			baseCompactionKeptId,
			contextTokens: measuredContextTokens(frozen),
			agyContextTokens: measuredContextTokens(frozen, undefined, true),
		};
		return this.frozenBaseCache;
	}

	/** Verify that splitting projectView(base ++ tail, live) into
	 *  [...projectView(base, undefined), ...projectView(tail, live)] is
	 *  guaranteed equivalent to a full projection. */
	private canSplitProject(
		baseMeta: NonNullable<SessionModel["frozenBaseCache"]>,
		baseView: readonly LhViewMessage[],
		tail: readonly LhMessage[],
		live: LiveTurnState | undefined,
	): boolean {
		if (live) {
			for (const id of live.streamingIds) if (baseMeta.baseIds.has(id)) return false;
			for (const tcId of live.executions.keys()) if (baseMeta.baseToolCallIds.has(tcId)) return false;
		}
		if (tail.length === 0) return true;
		if (baseMeta.baseHasLegacyPractice) return false;
		if (baseMeta.baseCompactionKeptId !== null && !baseMeta.baseIds.has(baseMeta.baseCompactionKeptId)) {
			return false;
		}
		const baseEndsAssistant = baseView.length > 0 && baseView[baseView.length - 1]!.role === "assistant";
		if (baseEndsAssistant && tail[0]!.role !== "user") return false;
		let tailToolCallIds: Set<string> | undefined;
		for (const m of tail) {
			if (typeof m.id === "string" && baseMeta.baseIds.has(m.id)) return false;
			const role = (m as { role?: string }).role;
			if (role === "custom") {
				if ((m as LhMarkerMessage).customType === "compaction") return false;
			} else if (role === "toolResult") {
				if (baseMeta.baseToolCallIds.has((m as ToolResultMessage).toolCallId)) return false;
			} else if (role === "assistant") {
				const assistant = m as AssistantMessage;
				if (baseMeta.baseHasAgyAssistant && assistant.provider === ANTIGRAVITY_PROVIDER && assistant.stopReason === "error") {
					return false;
				}
				for (const block of assistant.content) {
					if (block.type !== "toolCall") continue;
					if (block.name === PRACTICE_CONCLUDE_TOOL) return false;
					if (baseMeta.baseOutputErrorIds.has(block.id)) return false;
					if (baseMeta.baseHasConclude) {
						if (baseMeta.baseToolCallIds.has(block.id)) return false;
						if (!tailToolCallIds) tailToolCallIds = new Set();
						if (tailToolCallIds.has(block.id)) return false;
						tailToolCallIds.add(block.id);
					}
				}
			}
		}
		return true;
	}

	/** Status/dock updates do not change native history. Immutable message
	 * identities let all historical question readers share the same analysis. */
	private nativeSnapshot() {
		if (this.history?.base !== this.base || this.history.tail !== this.tail) {
			this.history = snapshot(this.base, this.tail);
		}
		return this.history;
	}

	private nativeHistory(): LhMessage[] {
		return this.nativeSnapshot().rows;
	}

	getState(selectedModel?: string): SessionState {
		const live: LiveTurnState | undefined =
			this.statusValue === "submitted" || this.statusValue === "streaming"
				? { executions: this.executions, inFlight: true, streamingIds: this.streamingIds }
				: undefined;
		const baseMeta = this.getFrozenBase();
		const native = this.nativeSnapshot();
		const { tail } = native;
		const latest = failedResponseAtEnd(!tail.length ? native.base : tail.at(-1)?.role === "custom" ? native.rows : tail);
		// Presentation/compaction markers do not resolve a failure. While
		// trying again, hide the old banner from the first Thinking frame,
		// but show a new completed failure from this consume immediately.
		const providerError =
			latest !== undefined &&
			!this.incompleteUsageIds.has(latest.id) && (!live || latest.id === this.liveFailureId)
				? { message: latest.errorMessage ?? "An error occurred." }
				: null;
		if (!this.projectedBaseCache || this.projectedBaseCache.frozenBase !== baseMeta.frozen) {
			this.projectedBaseCache = {
				frozenBase: baseMeta.frozen,
				view: projectView(baseMeta.frozen, undefined),
			};
			this.lastSplitBase = null;
		}
		const baseView = this.projectedBaseCache.view;
		const previous = this.projectedView;
		const split = this.canSplitProject(baseMeta, baseView, tail, live);
		if (split) {
			const tailView = tail.length ? projectView(tail, live) : [];
			if (this.lastSplitBase === baseMeta.frozen) {
				const next = stabilizeViewMessages(previous.tail, tailView);
				if (next !== previous.tail && (next.length || previous.tail.length)) {
					this.projectedView = snapshot(baseView, next);
				}
			} else {
				// Base replacement or fallback recovery: reconcile once across the
				// boundary, then retain both segments for subsequent token updates.
				const candidate = tailView.length ? baseView.concat(tailView) : baseView;
				const stable = stabilizeViewMessages(previous.rows, candidate);
				// A rebase can move the boundary without changing any row. Give
				// each boundary a distinct key, even if older snapshots read later.
				const rows = stable === previous.rows ? stable.slice() : stable;
				const prefix = tailView.length ? rows.slice(0, baseView.length) : rows;
				Object.freeze(prefix);
				this.projectedBaseCache.view = prefix;
				this.projectedView = snapshot(prefix, rows.slice(baseView.length), rows);
				this.lastSplitBase = baseMeta.frozen;
			}
		} else {
			this.lastSplitBase = null;
			const stable = stabilizeViewMessages(previous.rows, projectView(native.rows, live));
			const rows = prefixes.has(stable) ? stable.slice() : stable;
			this.projectedView = snapshot(rows, [], rows, false);
		}
		const view = this.projectedView;
		const agy = selectedModel?.startsWith(`${ANTIGRAVITY_PROVIDER}:`) ?? false;
		// A compaction cuts off prior usage; replay can also temporarily mask
		// a completed message in the base. Preserve the full reader in that case.
		const contextTokens = measuredContextTokens(tail, this.incompleteUsageIds, agy) ?? (
			tail.some(m => m.role === "custom" && m.customType === "compaction") ? null :
			Array.from(this.incompleteUsageIds).some(id => baseMeta.baseIds.has(id))
				? measuredContextTokens(native.base, this.incompleteUsageIds, agy)
				: agy ? baseMeta.agyContextTokens : baseMeta.contextTokens
		);
		const activeMessage = live && this.streamingMessageId !== null
			? this.tail.findLast(m => m.id === this.streamingMessageId) : undefined;
		const dsh = activeMessage?.role === "assistant" && activeMessage.api === "dsh" && activeMessage.stopReason === "pending"
			? activeMessage as typeof activeMessage & { dshLive?: DshLiveDraft } : undefined;
		const activity = dsh?.dshLive?.activity;
		const last = dsh?.content.at(-1);
		return {
			nativeSegments: native,
			viewSegments: view,
			get messages() { return view.rows; },
			activeMarkdownPartId: activity ? undefined : activeMarkdownPartId(activeMessage, split ? view.tail : view.rows),
			dshActivity: activity,
			dshProse: !activity && last?.type === "text" ? last.text : undefined,
			dshReplyId: dsh?.id ?? this.justCommittedDshId,
			dshRenderKeys: this.dshRenderKeys,
			get nativeMessages() { return native.rows; },
			canonicalMessages: this.base,
			managedMarkdown: this.managedMarkdown,
			...(this.dshRetrying && { dshRetrying: true }),
			hasConfirmedConversation: baseMeta.hasConfirmed,
			contextTokens,
			status: this.statusValue,
			evaluating: this.statusValue === "submitted" && this.evaluationOwner !== null && this.evaluationOwner === this.consumeAbort,
			reconciliation: this.reconciliationValue,
			pluginQuestionAvailability: this.pluginQuestionAvailability,
			pluginProblemAvailability: this.pluginProblemAvailability,
			error: this.errorValue ?? providerError,
			steerQueue: this.steerQueueValue,
		};
	}

	get status(): SessionStatus {
		return this.statusValue;
	}

	/** Mutate model state + notify (the hook re-renders). */
	private mutate(fn: () => void): void {
		fn();
		this.onChange?.();
	}

	private setStatus(status: SessionStatus): void {
		if (status !== "streaming") this.dshRetrying = false;
		if (status === "submitted") {
			this.justCommittedDshId = undefined;
			this.liveFailureId = null;
			if (this.managedMarkdown) this.managedMarkdown = null;
			this.invalidateCanonicalReads();
		}
		this.statusValue = status;
		this.readyRef = status === "ready" && this.reconciliationValue === "ready";
		this.onChange?.();
	}

	private setError(message: string | null, diagnostic?: unknown): void {
		this.errorValue = message === null ? null : notice(message, diagnostic);
		if (message !== null) this.automaticContinuationBlocked = true;
		this.onChange?.();
	}

	private invalidateCanonicalReads(): void { this.canonicalEpoch++; }

	private releaseImagePost(owner: AbortController | null): void {
		if (owner && this.imagePostOwner === owner) {
			this.imagePostOwner = null;
			// A GET issued during the deferred interval must not land later.
			this.invalidateCanonicalReads();
		}
	}
	private retireImagePreview(owner: AbortController | null): void {
		if (!owner || this.imagePreview?.owner !== owner) return;
		const ids = this.imagePreview.ids;
		this.imagePreview = null;
		this.mutate(() => {
			this.tail = this.tail.filter(message => !ids.has(message.id));
			for (const id of ids) this.unconfirmedAnswers.delete(id);
		});
	}
	private imagePostPending(owner: AbortController, pending: boolean): void {
		if (!pending) { this.releaseImagePost(owner); return; }
		if (this.consumeAbort !== owner || this.latestRequest !== owner) return;
		this.imagePostOwner = owner;
		this.invalidateCanonicalReads();
	}

	/** Shared canonical read/adoption seam. A stale or locally canceled read
	 * returns undefined, never a snapshot callers may adopt independently. */
	async readRecord(options: SessionRecordReadOptions = {}): Promise<SessionRecordSnapshot | undefined> {
		const ticket = ++this.canonicalIssued;
		const epoch = this.canonicalEpoch;
		const response = await this.fetchView(`/api/chats/${encodeURIComponent(this.chatId)}`, options.signal, options.recoveringDrop === true);
		if (!response.ok) {
			const detail = await response.text();
			if (options.tolerateHttpFailure) return undefined;
			throw new Error(detail || "Could not sync the saved session.");
		}
		let text: string;
		try { text = await response.text(); }
		catch (error) { if (options.recoveringDrop && !options.signal?.aborted) throw new StreamReadError(error); throw error; }
		const record = JSON.parse(text) as SessionRecordSnapshot;
		if (!Array.isArray(record.messages)) throw new Error("Could not sync the saved session.");
		if (epoch !== this.canonicalEpoch || ticket < this.canonicalAcknowledged || options.signal?.aborted || options.isCurrent?.() === false) return undefined;
		const mode = options.adoption ?? "replace";
		// Returning undefined also prevents callers from certifying a deferred
		// append/replace as applied canonical authority. No stale snapshot is queued.
		if (mode !== "none" && this.imagePostOwner) return undefined;
		if (mode === "replace" && !options.allowInFlight && (this.statusValue === "submitted" || this.statusValue === "streaming")) return undefined;
		if (mode === "append") {
			if (!this.appendMessages(record.messages, record.pluginQuestionAvailability, true, record.pluginProblemAvailability, managedMarkdownFrom(record))) return undefined;
			this.canonicalAcknowledged = Math.max(this.canonicalAcknowledged, ticket);
		} else if (mode === "replace") {
			this.canonicalAcknowledged = Math.max(this.canonicalAcknowledged, ticket);
			this.replaceMessages(record.messages, record.turnError, record.pluginQuestionAvailability, record.pluginProblemAvailability, managedMarkdownFrom(record), record.turnDiagnostic);
		}
		return record;
	}

	/** Usage-only read. Observe canonical ordering without adopting a record or
	 * letting a stats response invalidate a pending transcript read. */
	async readStats(signal?: AbortSignal): Promise<SessionStatsSnapshot | undefined> {
		const ticket = ++this.canonicalIssued;
		const epoch = this.canonicalEpoch;
		const response = await this.fetch(`/api/chats/${encodeURIComponent(this.chatId)}?view=stats`, { signal });
		if (!response.ok) throw new Error("Could not refresh session stats.");
		const stats = await response.json() as SessionStatsSnapshot;
		if (signal?.aborted || epoch !== this.canonicalEpoch || ticket < this.canonicalAcknowledged) return undefined;
		return stats;
	}

	/** Read-only canonical adoption: never sends a replacement teacher turn. */
	async reconcile({ signal, yieldToNewerRecord = false }: { signal?: AbortSignal; yieldToNewerRecord?: boolean } = {}): Promise<boolean> {
		if (this.reconciliationTask && this.reconciliationOwner === this.consumeAbort && this.reconciliationConnectionGeneration === this.connectionGeneration) return this.reconciliationTask;
		this.reconciliationValue = "syncing";
		this.readyRef = false;
		this.onChange?.();
		const owner = this.consumeAbort;
		const connection = this.connectionGeneration;
		const isCurrent = () => this.consumeAbort === owner && this.connectionGeneration === connection;
		const epoch = this.canonicalEpoch;
		const requiredTicket = this.canonicalIssued + 1;
		const savedBase = this.base;
		// A dismissal's read must not lock a newer, already adopted question.
		const adoptedNewerRecord = () => yieldToNewerRecord && this.canonicalEpoch !== epoch && this.base !== savedBase;
		const ready = () => {
			this.reconciliationValue = "ready";
			this.readyRef = this.statusValue === "ready";
			return true;
		};
		this.reconciliationOwner = owner;
		this.reconciliationConnectionGeneration = connection;
		let task!: Promise<boolean>;
		task = (async () => {
			try {
				const record = await this.readRecord({ allowInFlight: true, isCurrent, signal });
				if (!isCurrent()) return false;
				if (adoptedNewerRecord()) return ready();
				if (this.canonicalEpoch !== epoch) throw new Error("Canonical read was invalidated.");
				// A newer successfully adopted GET is authority too; a merely
				// issued/pending read cannot suppress this terminal response.
				if (!record && this.canonicalAcknowledged < requiredTicket) {
					if (signal?.aborted) throw signal.reason;
					return false;
				}
				return ready();
			} catch {
				if (!isCurrent()) return false;
				if (adoptedNewerRecord() || (this.canonicalEpoch === epoch && this.canonicalAcknowledged >= requiredTicket)) return ready();
				this.reconciliationValue = "failed";
				this.readyRef = false;
				return false;
			} finally {
				if (this.reconciliationTask === task) this.reconciliationTask = null;
				if (isCurrent()) this.onChange?.();
			}
		})();
		this.reconciliationTask = task;
		return task;
	}

	pluginProblemDraft(snapshot: PluginProblemSnapshot): PluginProblemDraft {
		let draft = this.pluginProblemDrafts.get(snapshot.problemId);
		if (!draft) { draft = { submission: { status: "empty" }, thinking: "" }; this.pluginProblemDrafts.set(snapshot.problemId, draft); }
		return draft;
	}

	pluginQuestionDraft(snapshot: PluginQuestionSnapshot): PluginQuestionDraft {
		const key = pluginQuestionOccurrenceKey(snapshot.occurrence);
		let draft = this.pluginQuestionDrafts.get(key);
		if (!draft) { draft = { answer: { status: "empty" }, thinking: "", readingThinking: "" }; this.pluginQuestionDrafts.set(key, draft); }
		return draft;
	}

	async dismissPluginQuestion(occurrence: PluginQuestionOccurrence, questionId?: string): Promise<void> {
		if (!this.readyRef) return;
		const current = pluginQuestionCallsOf(this.base).find(call => (call.status === "answerable" || call.status === "unreadable") && samePluginQuestionOccurrence(call.occurrence, occurrence));
		if (!current || (current.snapshot ? current.snapshot.questionId !== questionId : current.annotation.status !== "unreadable" || (questionId !== undefined && (current.annotation.binding?.questionId ?? current.annotation.identity?.questionId) !== questionId))) return;
		this.setStatus("submitted");
		try {
			const response = await this.fetch(`/api/chats/${encodeURIComponent(this.chatId)}/dismiss`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: { type: "dismiss-plugin-question", occurrence, ...(questionId ? { questionId } : {}) } }) });
			if (!response.ok) throw new Error("The dismissal failed.");
			await response.text();
			this.invalidateCanonicalReads();
			await this.reconcile();
		} catch (error) { this.setError((error as Error).message); }
		finally { this.setStatus("ready"); }
	}

	/** The 409 identity-retry fetch (the Wave B contract): the event was
	 *  never persisted (write-ahead happens only on acceptance), so the
	 *  retry waits out the running turn and re-POSTs the SAME body. Plugin
	 *  submissions and confirmed lesson saves never auto-retry on 409. */
	async postInputEvent(input: ChatInput | LessonSave, signal?: AbortSignal, onPostPending?: (pending: boolean) => void): Promise<Response> {
		const event = input.type === "text" && !input.requestId ? { ...input, requestId: randomHex(16) } : input;
		const body = JSON.stringify({ chatId: this.chatId, input: event });
		const init: RequestInit = {
			method: "POST",
			headers: this.inputHeaders(),
			body,
			signal,
		};
		const post = async () => {
			onPostPending?.(true);
			try { return await this.fetch("/api/chat", init); }
			finally { onPostPending?.(false); }
		};
		let response = await post();
		// A private 409 can be a stale question. Never poll unrelated jobs
		// or resubmit a learner's answer. Inference retries belong to DSH.
		if (response.status !== 409 || this.managedDshBeta || input.type === "save-markdown" || input.type === "resume-grading" || input.type === "retry-answer" ||
			input.type === "plugin-question-answer" || input.type === "plugin-problem-submission" ||
			this.waitMaxMs <= 0 || signal?.aborted) return response;

		// One elapsed budget for sleeps and liveness reads, including a slow
		// status response body. Never put this deadline on a write-owning POST.
		const until = performance.now() + this.waitMaxMs;
		const wait = new AbortController();
		const waitSignal = signal ? AbortSignal.any([signal, wait.signal]) : wait.signal;
		const timer = setTimeout(() => wait.abort(), this.waitMaxMs);
		const canWait = () => !waitSignal.aborted && performance.now() < until;
		try {
			while (response.status === 409 && canWait()) {
				await delay(this.pollMs, waitSignal);
				if (!canWait()) break;
				if (await turnInFlight(this, waitSignal) !== false) continue;
				if (!canWait()) break; // the timer callback may still be queued
				const retry = post(); // may return another 409 under the same budget
				// This refusal is superseded only after another POST starts;
				// preserve its body if waiting expires without a retry.
				void response.body?.cancel().catch(() => {});
				response = await retry;
			}
			return response;
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * ONE event application for both the POST stream and the reattach
	 * replay (pi's events carry the FULL partial message — a view REPLACES,
	 * never assembles deltas). Returns whether the event did VIEW WORK:
	 * the consume flips submitted→streaming on the first ACTED event, not
	 * the first wire byte — agent_start/turn_start release nothing, so
	 * the Thinking… placeholder (gated on submitted) covers the whole
	 * provider-connect gap (owner, optimistic round 3, 2026-10-02).
	 */
	applyWireEvent(event: Record<string, unknown>): boolean {
		if (event.type === "dsh_retry") {
			if (this.managedDshBeta && typeof event.waiting === "boolean" && this.dshRetrying !== event.waiting) {
				this.dshRetrying = event.waiting;
				this.onChange?.();
			}
			return false;
		}
		if (event.type === "error") {
			// Loop-level failure (agent.continue threw outside the stream) —
			// raw text (owner ruling, Wave D): the banner shows exactly this.
			this.setError(String(event.errorText ?? "An error occurred."), event.diagnostic);
			return false;
		}
		const agent = event as unknown as AgentEvent;
		switch (agent.type) {
			case "agent_start":
				// Positive evidence of a new/replayed server-owned turn. Any
				// later failure in that replay blocks continuation again.
				this.automaticContinuationBlocked = false;
				if (this.errorValue !== null) this.setError(null);
				return false;
			case "message_start":
			case "message_update":
			case "message_end": {
				const message = agent.message as LhMessage & {
					role?: string;
					id?: string;
				};
				if ((message as { role?: string }).role !== "assistant") {
					// Wave C: markers injected mid-run (pi's follow-up delivery)
					// arrive as custom-role message_start/message_end events -
					// UPSERT by id (markers always carry steer_<id> ids; id-less
					// non-assistant events never occur - injected messages emit
					// start+end only, no streaming partials). Without this the
					// live stream dropped the marker until the settle sync.
					const mid = message.id;
					if (mid === undefined) return false;
					// Adoption/refetch may already carry this durable message before
					// its start/end is replayed. The record owns that identity;
					// adding it to the tail would duplicate it until the next sync.
					if (this.base.some((m) => m.id === mid)) return false;
					this.mutate(() => {
						const idx = this.tail.findIndex((m) => m.id === mid);
						this.tail =
							idx === -1 ? [...this.tail, message as LhMessage] : this.tail.with(idx, message as LhMessage);
					});
					return true;
				}
				// pi streams AssistantMessages with NO id — the id exists only
				// once the server's persistTurn stamps the record (the live
				// streaming bug, 2026-09-26: minting a fresh id per event made
				// every message_update APPEND a full copy — a divider + thinking
				// block per chunk, cleaned up only by the settle sync). The
				// in-flight message is tracked by SLOT instead: message_start
				// mints and remembers the id; updates and the end REPLACE that
				// same tail entry. Exactly one assistant message streams at a
				// time (pi's strict start → updates → end ordering per step; the
				// reattach replay replays the same sequence), so the slot is
				// unambiguous. An explicit message.id (if one ever appears on
				// the wire) still wins.
				const id = message.id ?? this.streamingMessageId ?? localId();
				const withId = { ...message, id } as LhMessage;
				// Every DSH stream starts with a provisional id. The first
				// committed step owns a different, durable id used by the next
				// question. Retire the provisional slot in the same view update.
				const draftId = agent.type === "message_end" &&
					message.role === "assistant" && message.api === "dsh" && this.streamingMessageId !== id
					? this.streamingMessageId : null;
				if (agent.type === "message_end") {
					if (draftId) {
						if (!this.base.some(m => m.id === id)) {
							this.dshRenderKeys = new Map(this.dshRenderKeys).set(id, draftId);
							this.justCommittedDshId = id;
						}
						this.incompleteUsageIds.delete(draftId);
						this.streamingIds.delete(draftId);
						this.streamingIds.add(id);
					}
					this.incompleteUsageIds.delete(id);
					if (message.role === "assistant" && message.stopReason === "error") {
						this.liveFailureId = id;
						// A newer provider failure replaces an earlier connection/loop
						// error, just as the live message_end did before restoration.
						this.errorValue = null;
					}
				} else this.incompleteUsageIds.add(id);
				// Set the active slot before notifying the view, including at the
				// message_end boundary (the application turn may still be running).
				if (agent.type === "message_end") this.streamingMessageId = null;
				if (agent.type === "message_start") {
					this.streamingMessageId = id;
					this.streamingIds.add(id);
					this.mutate(() => {
						this.tail = [...this.tail, withId];
					});
				} else {
					this.mutate(() => {
						const tail = draftId ? this.tail.filter(m => m.id !== draftId) : this.tail;
						if (draftId && this.base.some(m => m.id === id)) {
							this.tail = tail;
							return;
						}
						const idx = tail.findIndex((m) => m.id === id);
						this.tail = idx === -1 ? [...tail, withId] : tail.with(idx, withId);
					});
				}
				return true; // a message event is view work, even empty content
			}
			case "tool_execution_end": {
				// The execution layer: clean question placeholders are IGNORED
				// downstream (view.ts fork 2); errors keep their validation text.
				const result = agent.result as
					| Pick<ToolResultMessage, "content" | "details">
					| null;
				const text = result?.content?.find((c) => c.type === "text")?.text ?? "The tool call failed.";
				this.mutate(() => {
					this.executions = new Map(this.executions).set(agent.toolCallId, {
						isError: agent.isError,
						output: result?.details,
						errorText: text,
						...(result ? { result: { content: result.content, details: result.details, isError: agent.isError } } : {}),
					});
				});
				return true; // the execution layer updated the tool part's card
			}
			case "turn_end": {
				// The results batch: append as native messages (client-stamped
				// ids — the settle sync lands the server canon).
				this.mutate(() => {
					this.tail = [
						...this.tail,
						...(agent.toolResults as ToolResultMessage[]).map(
							(r) => ({ ...r, id: localId() }) as unknown as LhMessage,
						),
					];
				});
				return true;
			}
			default:
				return false; // agent_start/turn_start/tool_execution_start|update: no view work
		}
	}

	/** Consume one SSE body to its [DONE] terminal. The turn-settled
	 *  terminal (stream-route only) fires the settle hook and ends. */
	async consumeStream(res: Response, controller = this.consumeAbort, allowRecovery = true): Promise<void> {
		if (!res.body) throw new Error("The turn stream body is empty.");
		const reader = res.body.getReader();
		let sawEvent = false;
		let sawDone = false;
		try {
			const events = sseEvents(reader);
			for (;;) {
				let next: IteratorResult<Record<string, unknown>, boolean>;
				try { next = await events.next(); }
				catch (err) {
					if (err instanceof StreamReadError) break;
					throw err;
				}
				if (this.consumeAbort !== controller) return;
				if (next.done) { sawDone = next.value; break; }
				const event = next.value;
				if (event.type === "turn-settled") {
					// The raced-settle terminal: no turn to attach to — the
					// record is current; the settle hook refetches.
					sawDone = true;
					return;
				}
				const acted = this.applyWireEvent(event);
				if (!sawEvent && acted) {
					sawEvent = true;
					if (this.statusValue !== "error") this.setStatus("streaming");
				}
			}
		} finally {
			await reader.cancel().catch(() => {});
			reader.releaseLock();
			// A cancelled consume may finish after its replacement has entered
			// Thinking. Only the current owner can settle shared state.
			if (this.consumeAbort === controller) {
				this.streamingMessageId = null;
				this.streamingIds = new Set();
				this.executions = new Map();
				if (sawDone) {
					// Do not expose live annotations as canonical editor authority.
					await this.reconcile();
					if (this.consumeAbort === controller && this.statusValue !== "error") this.setStatus("ready");
					if (this.consumeAbort === controller && this.reconciliationValue === "ready") this.onReattachSettled?.();
				}
			}
		}
		if (this.consumeAbort !== controller || sawDone) return;
		if (!allowRecovery) throw new StreamReadError(new Error(STREAM_DROPPED));
		// One read-only recovery: refresh the canonical base, then replay the
		// SAME server-owned turn. Never resend the learner's input.
		await this.resumeStream(true, false);
	}

	private async fetchView(url: string, signal: AbortSignal | undefined, recoveringDrop: boolean): Promise<Response> {
		try {
			const res = await this.fetch(url, { signal });
			if (recoveringDrop && !res.ok) throw new Error((await res.text()) || STREAM_DROPPED);
			return res;
		} catch (err) {
			if (recoveringDrop && !signal?.aborted) throw new StreamReadError(err);
			throw err;
		}
	}

	/**
	 * Reattach (the wake/handoff/mount path): a server-side turn with no
	 * live view of ours. ATTACH-FIRST (owner, reattach round 2026-10-02):
	 * a fresh-mount reattach passes refetchRecordFirst=false — the page
	 * render just read the record, so the blocking record round-trip only
	 * added handshake latency before the instant replay; the running
	 * turn's partial lives solely in the server event log, and the replay
	 * rebuilds it regardless of the refetch. Mid-session callers (the
	 * handoff watch) keep the default: their base may trail the record,
	 * and the refetch absorbs it (write-ahead adoption) before the replay
	 * lands on top. The stream then replays the turn from its first event
	 * through the SAME consume path.
	 */
	async resumeStream(refetchRecordFirst = true, allowRecovery = true): Promise<void> {
		// External reattachment supersedes unresolved POST preview ownership.
		// Normal post-ack reattach keeps its preview until the atomic record swap.
		this.retireImagePreview(this.imagePostOwner);
		this.releaseImagePost(this.imagePostOwner);
		this.consumeAbort?.abort();
		const controller = new AbortController();
		this.consumeAbort = controller;
		this.latestRequest = controller;
		// REPLAY ONTO A CLEAN SLATE (owner, optimistic round 3, 2026-10-02):
		// the reattach stream replays the turn from its FIRST event — an
		// aborted earlier attempt (React StrictMode's simulated remount)
		// must not leave partials the replay would DOUBLE onto. The old
		// record refetch provided this reset accidentally; attach-first
		// made it explicit.
		//
		// THE FLICKER FIX (owner, 2026-10-10 — connection-diet B follow-up):
		// on the REFETCH path the clear must NOT precede the fetch — send()
		// just landed the optimistic answer/note cards in the tail, and any
		// refetch latency (dev-compile stalls measured at 1.7s) re-showed
		// the answered-away question for the whole window: card vanished,
		// dock returned, both snapped back only when the record landed.
		// The refetch block below swaps base+tail ATOMICALLY when the record
		// arrives (and clears on failure — the clean-slate guard holds on
		// every path that actually replays onto a stale tail).
		if (!refetchRecordFirst) {
			this.mutate(() => {
				this.incompleteUsageIds.clear();
				this.tail = [];
				this.streamingMessageId = null;
			});
		}
		this.setStatus("submitted");
		try {
			if (refetchRecordFirst) {
				const record = await this.readRecord({ signal: controller.signal, allowInFlight: true, recoveringDrop: !allowRecovery, tolerateHttpFailure: true, isCurrent: () => this.consumeAbort === controller });
				if (this.consumeAbort !== controller) return;
				if (!record) {
					// The record did not land — restore the clean-slate guard
					// before the replay (no atomic swap is coming).
					this.mutate(() => {
						this.incompleteUsageIds.clear();
						this.tail = [];
						this.streamingMessageId = null;
					});
				}
			}
			const res = await this.fetchView(`/api/chats/${encodeURIComponent(this.chatId)}/stream`, controller.signal, !allowRecovery);
			if (this.consumeAbort !== controller) return;
			if (!res.ok) throw new Error((await res.text()) || "Failed to attach to the running turn.");
			const stream = { owner: controller, done: this.consumeStream(res, controller, allowRecovery) };
			this.activeStream = stream;
			try { await stream.done; }
			finally { if (this.activeStream === stream) this.activeStream = undefined; }
		} catch (err) {
			if (this.consumeAbort !== controller || controller.signal.aborted) return; // intentionally cancelled
			this.retireImagePreview(this.imagePreview?.owner ?? null);
			// A failed record read can leave the optimistic answer in the tail.
			// Restore its Submit affordance; the next attempt reconciles first.
			this.mutate(() => {
				this.tail = this.tail.filter(m => !this.unconfirmedAnswers.has(m.id));
				this.unconfirmedAnswers.clear();
			});
			this.setError(!allowRecovery && err instanceof StreamReadError ? STREAM_DROPPED : (err as Error).message);
			this.setStatus("error");
		}
	}

	/**
	 * SEND: one explicit input event. Optimistic appends first (the instant
	 * answer/note UX — the server's write-ahead persists the canon), then
	 * POST + consume. Ready-gated: one turn per client at a time (the
	 * server's 409 + identity retry covers the wake-race window).
	 */
	async send(input: ChatInput | LessonSave, onAccepted?: () => void, questionKey?: string, onDeliverySettled?: () => void, onRefusal?: () => void): Promise<boolean> {
		let deliverySettled = false;
		const settleDelivery = () => { if (!deliverySettled) { deliverySettled = true; onDeliverySettled?.(); } };
		const refused = () => { onRefusal?.(); settleDelivery(); return false; };
		const recovering = this.statusValue === "error";
		if (this.reconciliationValue !== "ready" || (!this.readyRef && !recovering)) return refused();
		const retryDiagnostic = input.type === "retry-answer" ? this.errorValue?.diagnostic : undefined;
		if (input.type === "retry-answer") {
			const expected = answerRetryInput(this.base, retryDiagnostic);
			if (this.managedDshBeta || !expected || expected.answerId !== input.answerId || expected.failedAt !== input.failedAt) return refused();
		}
		if (input.type === "save-markdown" && (recovering || !isLessonSave(input, this.chatId) ||
			!currentLessonReply(this.base, input.replyId))) return refused();
		const pluginPending = pendingPluginQuestionOf(this.base);
		if (!pluginPending && pluginQuestionCallsOf(this.base).some(call => call.status === "unreadable")) return refused();
		if (pluginPending) {
			if (this.pluginQuestionAvailability?.questionId !== pluginPending.questionId || this.pluginQuestionAvailability.status !== "available") return refused();
			if (input.type !== "plugin-question-answer" || input.questionId !== pluginPending.questionId || !samePluginQuestionOccurrence(input.occurrence, pluginPending.occurrence)) return refused();
		} else if (input.type === "plugin-question-answer") return refused();
		if (input.type === "plugin-problem-submission") {
			const active = activeProblemOf(this.base)?.pluginProblem, occurrence = activeProblemOccurrenceOf(this.base);
			if (!active || active.problemId !== input.problemId || !occurrence || !samePluginQuestionOccurrence(occurrence, input.occurrence) ||
				this.pluginProblemAvailability?.problemId !== active.problemId || this.pluginProblemAvailability.status !== "available") return refused();
		}
		if (input.type === "thinking" && activeProblemOf(this.base)?.pluginProblem) return refused();
		const subject = input.type === "answer" ? pendingQuestionOf(this.nativeHistory()) : null;
		// A render-scoped answer must not move to another occurrence sharing
		// its id. This identity is local only; the server's wire is unchanged.
		if (subject && this.questionDrafts.get(subject.key)?.review) return refused();
		if (input.type === "answer" && questionKey !== undefined &&
			(subject?.key !== questionKey || subject.toolCallId !== input.toolCallId)) return refused();
		const expectedKey = questionKey ?? (input.type === "answer" && subject?.toolCallId === input.toolCallId ? subject.key : undefined);
		const imageBearing = input.type === "text" || input.type === "thinking" ? !!input.images?.length
			: input.type === "answer" ? Object.values(input.answer.images ?? {}).some(images => images?.length)
				: (input.type === "plugin-question-answer" || input.type === "plugin-problem-submission") && Object.values(input.images ?? {}).some(images => images?.length);
		this.retireImagePreview(this.imagePreview?.owner ?? null);
		this.releaseImagePost(this.imagePostOwner);
		this.consumeAbort?.abort();
		const controller = new AbortController();
		this.consumeAbort = controller;
		this.latestRequest = controller;
		this.evaluationOwner = (input.type === "plugin-question-answer" && pluginPending?.requiresGrading) ||
			(input.type === "plugin-problem-submission" && activeProblemOf(this.base)?.pluginProblem?.requiresProcessing) ? controller : null;
		this.setError(null);
		this.setStatus("submitted");
		if (recovering && input.type === "answer") {
			try {
				const record = await this.readRecord({ signal: controller.signal, allowInFlight: true, isCurrent: () => this.consumeAbort === controller });
				if (this.consumeAbort !== controller || !record) return refused();
				// No verified record/liveness: retain the draft and never guess
				// whether a lost acknowledgement meant the input was accepted.
				if (!Array.isArray(record.messages) || typeof record.turnInFlight !== "boolean") throw new Error("An error occurred.");
				if (record.turnInFlight) {
					settleDelivery();
					await this.resumeStream(false);
					return false;
				}
				const current = pendingQuestionOf(record.messages);
				if (current?.toolCallId !== input.toolCallId || this.questionDrafts.get(current.key)?.review || (expectedKey !== undefined && current.key !== expectedKey)) {
					// The call already resolved, or no longer owns the dock. Adopt
					// truth, never POST that answer a second time.
					this.setStatus("ready");
					return refused();
				}
			} catch (err) {
				if (this.consumeAbort !== controller || controller.signal.aborted) return refused();
				this.setError((err as Error).message);
				this.setStatus("error");
				return refused();
			}
		}
		if (input.type !== "continue") this.automaticContinuationBlocked = false;
		// The optimistic appends — exactly the messages the server's
		// write-ahead will persist (inputAppends), with LOCAL ids so
		// adoption can tell them from the record's absorbed copies.
		const optimistic: LhMessage[] = [];
		if (input.type === "text") optimistic.push({ ...newUserMessage(input.text, input.images), id: localId() });
		else if (input.type === "thinking") {
			// The practice submissions (2026-10-04): the marker lands
			// optimistically — the card renders from its details the
			// moment the button fires.
			optimistic.push({ ...newThinkingMessage(input.problemCallId, input.text, input.images), id: localId() });
		} else if (input.type === "next") {
			// The move-on signal (owner round 16): the NEXT PROBLEM line
			// renders the instant the chip/Enter fires.
			optimistic.push({ ...newNextMessage(), id: localId() });
		} else if (input.type === "answer") {
			const tool = pendingCallTool(this.nativeHistory(), input.toolCallId) ?? "quiz";
			const result = { ...newAnswerResult(input.toolCallId, tool, input.answer), id: localId() };
			optimistic.push(result);
			this.unconfirmedAnswers.set(result.id, expectedKey ?? input.toolCallId);
			if (expectedKey) this.markSubmitted(expectedKey, input.answer.answeredAt);
		}
		if (optimistic.length > 0) this.mutate(() => {
			this.tail = [...this.tail, ...optimistic];
		});
		if (imageBearing) this.imagePreview = { owner: controller, ids: new Set(optimistic.map(message => message.id)) };
		let accepted = false;
		try {
			// SUBMITS ARE NOT ABORTABLE BY VIEW TEARDOWN (owner, 2026-10-10 —
			// the dead-session-start postmortem): the POST must NOT ride
			// consumeAbort. Diet A's abort-on-unmount (session.ts's stop())
			// fires on React StrictMode's simulated remount in dev — it killed
			// the ?prompt first send ~8ms in (POST aborted, never retried:
			// the page's sentInitial guard had already flipped), leaving the
			// session dead until a second message, which then persisted
			// WITHOUT the first — the optimistic tail rode a record that never
			// contained it. Usually the POST is a short Diet B ack. A graded
			// plugin answer instead awaits grading and save (accepted connection
			// contention), but still must not inherit view teardown. The
			// STREAM consume stays on the controller — releasing that held
			// connection is Diet A's whole job.
			let res: Response;
			try {
				res = await this.postInputEvent(input, undefined, imageBearing ? pending => this.imagePostPending(controller, pending) : undefined);
			} finally {
				// The response follows optional processing and save. A detached or
				// superseded request must never clear its successor's label.
				if (this.evaluationOwner === controller) this.mutate(() => { this.evaluationOwner = null; });
			}
			// A timeout or disconnected transport can follow a successful write.
			// Only a definitive refusal may unlock another classroom submission.
			if (res.status >= 400 && res.status < 500 && res.status !== 408) onRefusal?.();
			if (res.status === 409) {
				settleDelivery();
				if (input.type === "save-markdown") throw new Error("Review the latest lesson reply before saving a note.");
				if (this.managedDshBeta && input.type === "answer") throw new Error("This question has changed. Check the latest lesson before answering.");
				throw new Error("A turn is already running — try again in a moment.");
			}
			if (!res.ok) {
				settleDelivery();
				// Keep model/key refusal envelopes verbatim: the page's refusal
				// flow parses them. Retry's 400s are ordinary user-facing
				// guidance, so show their error text without JSON syntax.
				let message = (await res.text()) || `The send failed (${res.status}).`;
				if (this.managedDshBeta || message.includes('"DSH_PROVIDER"') || message.includes('"DSH_SESSION"') ||
					((input.type === "retry" || input.type === "retry-question" || input.type === "retry-answer" || input.type === "resume-grading") && res.status === 400)) {
					try {
						const refusal = JSON.parse(message) as { error?: unknown } | null;
						if (typeof refusal?.error === "string" && refusal.error.length > 0) message = refusal.error;
					} catch { /* Non-envelope failures keep their original text. */ }
				}
				throw new Error(message);
			}
			accepted = true;
			// Acceptance fences reads belonging to THIS action, but a delayed
			// detached POST cannot invalidate a replacement stream's terminal GET.
			if (this.latestRequest === controller) this.invalidateCanonicalReads();
			// Opening-message handover ends at acceptance, not stream completion.
			onAccepted?.();
			settleDelivery();
			// CONNECTION DIET B (owner, 2026-10-10 — parallel-session freeze
			// postmortem): the POST acknowledges and closes; there is no stream
			// on this response to consume. Attach through the SAME reattach wire
			// a returning visitor uses (refetch-first: the record refetch absorbs
			// the server's write-ahead copy of our optimistic messages, then the
			// replay lands on top). One live view connection per page, always —
			// the browser's 6-per-origin pool is the scarce resource.
			await res.text().catch(() => {}); // drain the tiny ack; release the socket
			// A stop() or a newer send/consume won while the ack was in
			// flight: the turn is live server-side either way — do not attach
			// a stream from a view that is gone or superseded.
			if (this.consumeAbort !== controller) return true;
			const fork = res.headers.get("x-lh-fork");
			if (fork && this.onFork) {
				this.onFork(fork);
				return true;
			}
			await this.resumeStream(true);
			return true;
		} catch (err) {
			settleDelivery();
			if (imageBearing && !accepted) this.retireImagePreview(controller);
			const failedOpening = input.type === "text" && onAccepted !== undefined && !accepted;
			if (failedOpening) {
				// The POST outlives stop(), including StrictMode's cleanup. Remove
				// only its own failed optimistic bubble even if a newer request
				// won; never touch canonical messages or another attempt's tail.
				const ids = new Set(optimistic.map(m => m.id));
				this.mutate(() => { this.tail = this.tail.filter(m => !ids.has(m.id)); });
			}
			const detachedOpening = failedOpening && this.consumeAbort === null && this.latestRequest === controller;
			if ((this.consumeAbort !== controller || controller.signal.aborted) && !detachedOpening) return accepted;
			// A detached opening refusal must still reach the replayed mount's
			// existing setup recovery. A newer send/reattach ALWAYS owns errors
			// and status instead, even if that request has since been stopped.
			// Ordinary text and answer teardown behavior stays unchanged.
			if (input.type === "answer" || (input.type === "thinking" && !accepted)) {
				const ids = new Set(optimistic.map(m => m.id));
				this.mutate(() => {
					this.tail = this.tail.filter(m => !ids.has(m.id));
					for (const id of ids) this.unconfirmedAnswers.delete(id);
				});
			}
			this.setError((err as Error).message, !accepted ? retryDiagnostic : undefined);
			this.setStatus("error");
			if ((imageBearing || retryDiagnostic || input.type === "thinking" || input.type === "resume-grading") && !accepted && this.latestRequest === controller) {
				// Refusal and lost acknowledgment both reconcile read-only. Canonical
				// truth is not an acceptance notification and never clears drafts.
				const current = await this.readRecord({ allowInFlight: true, isCurrent: () => this.latestRequest === controller && (this.consumeAbort === controller || detachedOpening) }).catch(() => undefined);
				if (retryDiagnostic && current) {
					if (current.turnInFlight) await this.resumeStream(false);
					else if (current.turnDiagnostic?.at === retryDiagnostic.at) this.setError((err as Error).message, retryDiagnostic);
					else if (!current.turnError) this.setError(null);
				}
			}
			// true means we observed this POST's acknowledgment. false does
			// NOT prove non-delivery: a network failure may hide acceptance.
			// Opening-message callers restore a draft, never automatically retry.
			return accepted;
		}
	}

	/**
	 *  STEER (composer steering, owner arc 2026-10-03): the learner's
	 *  mid-turn message for the RUNNING turn. NOT a turn — no optimistic
	 *  transcript card, no status flip: the message joins the queued
	 *  indicator (the quiet line above the composer) and POSTs to the
	 *  steer route, which hands it to the live agent's steering queue.
	 *  When pi drains it at the next response boundary, the verbatim
	 *  message events upsert the real card (the client-minted id is the
	 *  key) and the indicator's fold drops the line. A 409 means the turn
	 *  settled mid-send (the race): fall back to the plain text send —
	 *  the entry is dropped and send() pushes its own optimistic card.
	 */
	async steer(text: string, images?: import("../src/core/plugin-submissions.ts").PluginSubmissionContent["images"], onAccepted?: () => void, onDeliverySettled?: () => void): Promise<boolean> {
		let deliverySettled = false;
		const settleDelivery = () => { if (!deliverySettled) { deliverySettled = true; onDeliverySettled?.(); } };
		const t = text.trim();
		if (!t && !images?.length) { settleDelivery(); return false; }
		this.invalidateCanonicalReads();
		const id = `steer_${localId()}`;
		const generation = this.connectionGeneration;
		const owner = this.consumeAbort;
		this.steerQueueValue = [...this.steerQueueValue, { id, text: t }];
		this.onChange?.();
		const dropSteer = () => {
			this.steerQueueValue = this.steerQueueValue.filter((s) => s.id !== id);
			this.onChange?.();
		};
		try {
			const res = await this.fetch(`/api/chats/${this.chatId}/steer`, {
				method: "POST",
				headers: this.inputHeaders(),
				body: JSON.stringify({ input: { type: "steer", id, text: t, ...(images?.length ? { images } : {}) } }),
			});
			if (res.ok) {
				this.invalidateCanonicalReads();
				onAccepted?.();
				settleDelivery();
				await res.text().catch(() => {});
				const fork = res.headers.get("x-lh-fork");
				if (fork) {
					dropSteer();
					if (generation === this.connectionGeneration) this.onFork?.(fork);
				}
				return true;
			}
			if (res.status === 409) {
				// The server may finish before the last SSE bytes and the canonical
				// record reach this view. Wait only for that exact turn, never a
				// replacement, and retain the draft if it ended on a question.
				const stream = this.activeStream;
				if (stream && stream.owner === owner && !this.readyRef) {
					const timer = new AbortController();
					try { await Promise.race([stream.done, delay(5000, AbortSignal.any([timer.signal, stream.owner.signal]))]); }
					finally { timer.abort(); }
				}
				dropSteer();
				if (generation !== this.connectionGeneration || owner !== this.consumeAbort || !this.readyRef ||
					pendingQuestionOf(this.nativeHistory()) || activeProblemOf(this.nativeHistory())) {
					settleDelivery();
					return false;
				}
				return await this.send({ type: "text", text: t, ...(images?.length ? { images: images.map(image => ({ ...image })) } : {}) }, onAccepted, undefined, settleDelivery); // reuse the prepared payload
			}
			dropSteer();
			settleDelivery();
			this.setError((await res.text()) || `The steer failed (${res.status}).`);
		} catch (err) {
			dropSteer(); settleDelivery();
			this.setError((err as Error).message);
		}
		return false;
	}

	/** The answer path (the dock): the answer IS the question call's tool
	 *  result (fork 1), riding as its input event. */
	submitAnswer(tool: string, toolCallId: string, output: QuestionAnswerData, questionKey?: string): Promise<void> {
		if (this.managedDshBeta) {
			const question = pendingQuestionOf(this.nativeHistory());
			if (!question || question.tool !== tool || question.toolCallId !== toolCallId || question.key !== questionKey) return Promise.resolve();
			const { messageId, contentIndex } = question;
			return this.send({ type: "answer", toolCallId, answer: output, occurrence: { messageId, contentIndex, toolCallId, toolName: tool } },
				undefined, questionKey).then(() => undefined);
		}
		return this.send({ type: "answer", toolCallId, answer: output }, undefined, questionKey).then(() => undefined);
	}

	/** The dismissal path (owner design 2026-10-03, "A2"): the skipped
	 * toolResult lands optimistically, then the SILENT route persists it
	 * — no turn, no stream, nothing wakes. The session pauses at the
	 * user's choice; the next plain send is the wake. On failure, read the
	 * saved record once before enabling another action: a response might
	 * have been lost after the dismissal was persisted. */
	async dismissQuestion(toolCallId: string, answer: QuestionAnswerData, questionKey?: string, refused?: () => void): Promise<void> {
		if (!this.readyRef || pluginQuestionCallsOf(this.base).some(call => call.status === "answerable" || call.status === "unreadable")) return refused?.();
		const subject = pendingQuestionOf(this.nativeHistory());
		if (!subject || this.questionDrafts.get(subject.key)?.review || subject.toolCallId !== toolCallId || (questionKey !== undefined && subject.key !== questionKey)) return refused?.();
		const owner = this.consumeAbort;
		const connection = this.connectionGeneration;
		const key = JSON.stringify([subject.messageId, subject.contentIndex, toolCallId]);
		const active = this.questionDismissal;
		if (active?.key === key && active.owner === owner && active.connection === connection) return;
		const attempt = { key, owner, connection };
		this.questionDismissal = attempt;
		this.markSubmitted(subject.key, answer.answeredAt);
		const optimistic = { ...newAnswerResult(toolCallId, subject.tool, answer), id: localId() };
		const previousError = this.errorValue;
		const ownsView = () => this.questionDismissal === attempt && this.consumeAbort === owner && this.connectionGeneration === connection;
		const sameQuestion = (pending: ReturnType<typeof pendingQuestionOf>) =>
			pending?.messageId === subject.messageId && pending.contentIndex === subject.contentIndex && pending.toolCallId === toolCallId;
		const hasOptimistic = () => this.tail.some(message => message.id === optimistic.id);
		const stillPending = () => sameQuestion(pendingQuestionOf(this.nativeHistory().filter(message => message.id !== optimistic.id)));
		const showDismissal = () => this.mutate(() => { this.tail = [...this.tail, optimistic]; });
		this.invalidateCanonicalReads();
		showDismissal();
		try {
			const res = await this.fetch(`/api/chats/${this.chatId}/dismiss`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ input: { type: "dismiss", toolCallId, answer } }),
			});
			if (!res.ok) throw new Error(`The dismissal failed (${res.status}).`);
			if (!ownsView()) return;
			if (stillPending()) {
				this.invalidateCanonicalReads();
				if (!hasOptimistic()) showDismissal();
			}
			if (previousError && this.errorValue === previousError) this.setError(null);
		} catch (err) {
			// An earlier read can remove the local row before the POST settles.
			// Only a changed occurrence (or a different view) supersedes this attempt.
			if (!ownsView() || !stillPending()) return;
			const signal = AbortSignal.timeout(5000);
			const synced = await this.reconcile({ signal, yieldToNewerRecord: true });
			if (!ownsView()) return;
			if (!synced && stillPending() && hasOptimistic()) {
				// Do not present an unconfirmed skip as saved when offline.
				// Retry syncing already gates new actions until truth is known.
				this.mutate(() => { this.tail = this.tail.filter(message => message.id !== optimistic.id); });
			}
			if (sameQuestion(pendingQuestionOf(this.nativeHistory()))) {
				if (synced) refused?.();
				this.setError((err as Error).message);
			}
			else if (synced && previousError && this.errorValue === previousError) this.setError(null);
		} finally {
			if (this.questionDismissal === attempt) this.questionDismissal = undefined;
		}
	}

	/** The problem discard (practice sessions, owner 2026-10-04): the
	 *  ask-style dismissal — the UI-only marker lands optimistically, then
	 *  the SILENT route persists it (no turn, no wake). The composer
	 *  returns; the conclude synthesis rides the user's next input. */
	async dismissProblem(problemCallId: string): Promise<void> {
		if (!this.readyRef) return;
		this.invalidateCanonicalReads();
		this.mutate(() => {
			this.tail = [...this.tail, { ...newProblemDismissedMarker(problemCallId), id: localId() }];
		});
		try {
			const res = await this.fetch(`/api/chats/${this.chatId}/dismiss`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ input: { type: "dismiss-problem", problemCallId } }),
			});
			if (!res.ok) throw new Error(`The dismissal failed (${res.status}).`);
			this.invalidateCanonicalReads();
		} catch (err) {
			this.setError((err as Error).message);
		}
	}

	/** Local detach: cancel the consume, keep the partial tail. The page's
	 *  settle watch adopts the record when the server turn finishes. */
	stop(): void {
		this.connectionGeneration++;
		this.retireImagePreview(this.imagePreview?.owner ?? null);
		this.releaseImagePost(this.imagePostOwner);
		this.invalidateCanonicalReads();
		this.consumeAbort?.abort();
		this.consumeAbort = null;
		this.streamingIds = new Set();
		this.streamingMessageId = null;
		this.executions = new Map();
		this.setStatus("ready");
	}

	/** Drafts outlive the dock. DSH also restores written answers in this window. */
	questionDraft(questionKey: string): ClassroomDraft | undefined {
		return this.questionDrafts.get(questionKey);
	}

	saveQuestionDraft(questionKey: string, { reviewed, receipt, ...draft }: Partial<QuestionDraft> & { reviewed?: DraftReview; receipt?: ClassroomDraft }): void {
		const previous = this.questionDrafts.get(questionKey);
		if (receipt) {
			if (previous !== receipt || previous.review || this.managedDshBeta || !desktopDraftsAvailable()) return;
			forgetSharedDraft(this.chatId, questionKey, previous);
			this.questionDrafts.delete(questionKey);
			return;
		}
		// Neither a mount effect, a stale dialog nor a delayed callback can
		// replace an unconfirmed draft. Only its own review may resolve it.
		if (previous?.review !== reviewed) return;
		const value = { ...previous, ...draft };
		if (reviewed) delete value.review;
		delete value.submittedAt;
		if (!this.managedDshBeta && desktopDraftsAvailable() && !value.card) {
			const pending = pendingQuestionOf(this.nativeHistory());
			if (pending?.key === questionKey) value.card = draftCard(pending);
		}
		this.questionDrafts.set(questionKey, value);
		if (!this.managedDshBeta) rememberDraft(this.chatId, questionKey, value, previous);
	}

	private markSubmitted(key: string, answeredAt: string) {
		const value = this.questionDrafts.get(key);
		if (!value?.card || value.review) return;
		value.submittedAt = answeredAt;
		rememberDraft(this.chatId, key, value);
	}

	/** Same lifetime and question key as the existing in-memory form draft. */
	questionImageDraft(questionKey: string): ClipboardImageDraft {
		const draft = this.questionDrafts.get(questionKey) ?? {};
		const clipboard = draft.clipboard ??= new ClipboardImageDraft();
		this.questionDrafts.set(questionKey, draft);
		return clipboard;
	}

	private forgetResolvedDrafts(record: readonly LhMessage[], livePendingKey?: string): void {
		const pending = pendingQuestionOf(record);
		const pendingKey = pending?.key;
		if (pending && !this.managedDshBeta && desktopDraftsAvailable()) {
			const previous = this.questionDrafts.get(pending.key);
			if (!previous) {
				const restored = restoreDraft(this.chatId, pending);
				if (restored) this.questionDrafts.set(pending.key, restored);
			}
			const card = previous?.card && draftCard(pending);
			if (previous && card && JSON.stringify(previous.card) !== JSON.stringify(card)) {
				const bound = bindDraft(card, previous, { live: true });
				const next = bound.review ? bound : { ...previous, ...bound, review: undefined };
				inheritDraftRevision(next, previous);
				this.questionDrafts.set(pending.key, next);
				if (!bound.review) rememberDraft(this.chatId, pending.key, next, previous);
			}
		}
		for (const [key, draft] of this.questionDrafts) {
			if (key === pendingKey || key === livePendingKey) continue;
			if (draft.card && !confirmDraft(this.chatId, draft, record) && !pendingKey) continue;
			this.questionDrafts.delete(key);
		}
		for (const [id, key] of this.unconfirmedAnswers) {
			if (key !== pendingKey) this.unconfirmedAnswers.delete(id);
		}
	}

	/** Full snapshot swap (the idle settle sync — server canon). */
	setMessages(record: LhMessage[], turnError?: string, availability?: PluginQuestionAvailability, problemAvailability?: PluginProblemAvailability): void {
		this.invalidateCanonicalReads();
		this.replaceMessages(record, turnError, availability, problemAvailability);
	}

	private replaceMessages(record: LhMessage[], turnError?: string, availability?: PluginQuestionAvailability, problemAvailability?: PluginProblemAvailability, managedMarkdown?: ManagedMarkdownSelection, diagnostic?: DshTurnDiagnostic): void {
		if (this.imagePostOwner) return;
		record = copyImmutableData(record);
		this.mutate(() => {
			this.base = record;
			this.managedMarkdown = managedMarkdown === undefined && this.managedMarkdown !== undefined ? null : managedMarkdown;
			this.pluginQuestionAvailability = availability;
			this.pluginProblemAvailability = problemAvailability;
			const problemId = activeProblemOf(record)?.pluginProblem?.problemId;
			for (const key of this.pluginProblemDrafts.keys()) if (key !== problemId) this.pluginProblemDrafts.delete(key);
			if (turnError !== undefined) {
				this.errorValue = notice(turnError, diagnostic);
				this.automaticContinuationBlocked = true;
			}
			this.forgetResolvedDrafts(record);
			const pluginKeys = new Set(pluginQuestionCallsOf(record).map(call => pluginQuestionOccurrenceKey(call.occurrence)));
			for (const key of this.pluginQuestionDrafts.keys()) if (!pluginKeys.has(key)) this.pluginQuestionDrafts.delete(key);
			this.incompleteUsageIds.clear();
			this.tail = [];
			this.imagePreview = null;
			this.streamingMessageId = null; // the tail (and its slot) is gone
		});
	}

	/**
	 * Append-only adoption (the mid-turn steer/artifact ground rule): swap
	 * in the record — every current base message must still be present
	 * (the server appends only) — keeping the live tail, minus entries the
	 * record already carries by id and optimistic entries it has absorbed
	 * (their server-stamped copies just landed; without this messages double).
	 */
	adoptRecord(record: LhMessage[]): void {
		this.invalidateCanonicalReads();
		this.appendMessages(record);
	}

	private appendMessages(record: LhMessage[], availability?: PluginQuestionAvailability, updateAvailability = false, problemAvailability?: PluginProblemAvailability, managedMarkdown?: ManagedMarkdownSelection): boolean {
		if (this.imagePostOwner) return false;
		record = copyImmutableData(record);
		const recordIds = new Set(record.map((m) => (m as { id?: string }).id));
		const baseAbsorbed = this.base.some((m) => !recordIds.has((m as { id?: string }).id));
		if (baseAbsorbed) return false; // not a pure append — the idle full sync is the net
		this.mutate(() => {
			this.base = record;
			this.managedMarkdown = managedMarkdown === undefined && this.managedMarkdown !== undefined ? null : managedMarkdown;
			if (updateAvailability) { this.pluginQuestionAvailability = availability; this.pluginProblemAvailability = problemAvailability; }
			this.tail = this.tail.filter((m) => !(typeof m.id === "string" && recordIds.has(m.id)) && !absorbed(m, record));
			// Append-only refreshes can precede a live question's durable pose.
			this.forgetResolvedDrafts(record, pendingQuestionOf(this.nativeHistory())?.key);
		});
		return true;
	}

	/** Automatic mount/sync continuation is never permission to retry a
	 * failed turn. Read current model truth, not a stale React closure. */
	async continueIfOwed(record: readonly LhMessage[]): Promise<void> {
		if (!this.managedDshBeta && this.readyRef && !this.automaticContinuationBlocked && this.getState().error === null && needsContinuation(record)) {
			if (pendingDshAnswer(record)) {
				// A process restart loses transient diagnostics. Read DSH's last
				// receipt without starting a billable turn or posting "continue".
				await this.readRecord({ tolerateHttpFailure: true }).catch(() => undefined);
				return;
			}
			await this.send({ type: "continue" });
		}
	}

	/** The mount/sync continuation fold (native-messages.ts). */
	static needsContinuation = needsContinuation;

	clearError(): void {
		this.setError(null);
	}
}
