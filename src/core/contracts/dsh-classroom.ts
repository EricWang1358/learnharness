import type { AssistantMessageEvent, Message, Usage } from "@earendil-works/pi-ai";
import type { PluginInferenceOptions } from "../plugins.ts";

export interface PluginStreamRequest {
	provider: string;
	model: string;
	reasoningEffort?: string;
	systemPrompt?: string;
	messages: readonly Message[];
	tools?: readonly { name: string; description: string; parameters: Record<string, unknown> }[];
	options: PluginInferenceOptions;
}

/** Serializable managed-agent input. Tool functions and credentials stay in the application. */
export interface ManagedAgentTool {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
	endRun?: boolean;
}

export interface ManagedAgentRequest {
	provider: string;
	model: string;
	reasoningEffort?: string;
	instructions: string;
	messages: readonly Message[];
	tools: readonly ManagedAgentTool[];
	maxTokens?: number;
	/** Stop before the model request following this many completed assistant turns. */
	maxTurns?: number;
	/** Keep only the supplied instructions and tools; do not mount the profile preset. */
	isolated?: boolean;
}
export interface ManagedAgentToolResult {
	content: readonly (
		| { type: "text"; text: string }
		| { type: "image"; data: string; mimeType: string }
	)[];
	isError?: boolean;
	terminate?: boolean;
}
export type ManagedAgentEvent =
	| { kind: "assistant"; message: Extract<Message, { role: "assistant" }> }
	| { kind: "tool-start"; callId: string; name: string; input: unknown }
	| { kind: "tool-result"; message: Extract<Message, { role: "toolResult" }> };

export interface DshWorkspace {
	cwd?: string;
	mode: "learn" | "create";
	permission: string;
	role?: "teacher" | "assistant";
}

export interface DshPermissionOption {
	value: string;
	name: string;
	description?: string;
	sandbox: string;
	approval: string;
}

export interface DshSubagentLimits {
	maxDepth: number;
	maxActiveSubagents: number;
}
export interface DshPermissionCatalog {
	subagent?: DshSubagentLimits;
	options: DshPermissionOption[];
	defaultOptions: DshPermissionOption[];
	defaultPreset: string;
}

export type DshWorkspaceEvent = { sessionId: string } & (
	| { type: "approval"; requestId: string; tool: string; callId?: string; reason: string }
	| { type: "approval-closed"; requestId: string; outcome: "allowed-once" | "rejected" | "cancelled" | "unavailable" }
	| { type: "tool"; callId: string; tool: string; phase: "start" | "update" | "end"; text: string; isError?: boolean }
);

/** Private Node IPC. Only serializable data crosses the application/runtime boundary. */
export interface LessonSpec {
	workspace?: DshWorkspace;
	/** Accepted only by the isolated LearnHarness practice worker. */
	practice?: true;
	sessionId: string;
	instructions: string;
	/** A separate prompt section so preference edits don't repeat the lesson doctrine. */
	studyPreferences?: string;
	model: { provider: string; model: string; reasoningEffort?: string };
}

/** A tool-free call with caller-owned, already projected history. */
export interface TextRequest extends LessonSpec {
	turns: readonly { role: "user" | "assistant"; text: string }[];
}

export interface TextResult {
	text: string;
	outcome: "done" | "aborted" | "error";
	usage?: LessonResponse["usage"];
}

export interface LessonResponse {
	id: string;
	timestamp: number;
	provider: string;
	model: string;
	parts: ({ type: "text" | "reasoning"; text: string } | { type: "call"; callId: string })[];
	usage?: {
		inputTokens: number;
		outputTokens: number;
		totalTokens?: number;
		cacheReadTokens?: number;
		cacheWriteTokens?: number;
		reasoningTokens?: number;
	};
}

export interface LessonCall {
	owner: LessonResponse;
	seq: number;
	callId: string;
	name: string;
	input: unknown;
}

export type Question = LessonCall;

export interface TeachingResult {
	text: string;
	waitForAnswer?: boolean;
	conclude?: boolean;
	detailsJson?: string;
}

export interface CompletedTool extends LessonCall {
	text: string;
	details: unknown;
}

export interface LessonPrompt {
	text: string;
	/** Manual continuation of the exact answer already consumed by DSH. */
	retryAnswerId?: string;
	/** Private host only. A separate app-confirmed request, never inferred from text. */
	saveMarkdown?: { courseId: string; replyId: string };
	inputId?: string;
	graphContext?: string;
	sideUpdates?: SideUpdate[];
	images?: readonly { type: "image"; data: string; mimeType: string }[];
}

/** The host supplies the exact unanswered batch, never a model-generated ID. */
export type InterludePrompt = LessonPrompt & {
	suspendedOwnerId: string;
	inputId: string;
	/** Only a question discussion may borrow a guided lesson. Older callers are Creator work. */
	purpose?: "question";
};

/** Only content is model-facing. The remaining fields restore the delivery ledger on recovery. */
export interface SideUpdate {
	id: string;
	timestamp: number;
	content: string;
	details: unknown;
}

export type LessonPart = { type: "text"; text: string } | NonNullable<LessonPrompt["images"]>[number];

export interface Answer {
	id: string;
	seq: number;
	content: readonly LessonPart[];
}

/** UI hints only. Never expose tool names, IDs or arguments in a live draft. */
export type DshActivity = "working" | "question";

export type StreamUpdate =
	| { type: "retry"; waiting: boolean }
	| { type: "start"; attempt: string }
	| { type: "activity"; attempt: string; activity: DshActivity }
	| { type: "text"; attempt: string; text: string; index?: number }
	| { type: "reasoning"; attempt: string; text: string; index: number }
	| { type: "block"; attempt: string; kind: "text" | "reasoning"; text: string; index: number }
	| { type: "end"; attempt: string; committed: boolean };

export interface QuestionBatch {
	/** The still-open problem is a completed tool, separate from a question batch. */
	practiceOwnerId?: string;
	questions: Question[];
	companions: CompletedTool[];
}

export interface LessonStep {
	response: LessonResponse;
	tools: CompletedTool[];
}

export interface NativeInputImage {
	type: "image";
	data: string;
	mimeType: string;
}

/** Display only: DSH retains the file, its reference and all access to it. */
export interface NativeInputFile {
	name: string;
	bytes: number;
}

export type PracticeImageInput = "supported" | "unsupported" | "unknown";

export interface DshAnswerReceipt {
	ownerId: string;
	answerIds: string[];
}

export interface LessonResult {
	text: string;
	/** On reopen, recover a failed reply without replaying learner input. */
	failedAnswer?: { receipt: DshAnswerReceipt; failure: DshModelFailure; provider?: string; model?: string };
	/** Private practice open reply only. Never exposed as a record or UI field. */
	practiceImageInput?: PracticeImageInput;
	/** Only the question batch that was pending when DSH claimed native input. */
	skippedOwnerId?: string;
	/** A committed Creator turn left this original question batch untouched. */
	suspendedOwnerId?: string;
	suspendedPractice?: true;
	/** Native input sent before a model step, including steering messages. */
	nativeInputs?: {
		id: string;
		text: string;
		images?: NativeInputImage[];
		files?: NativeInputFile[];
		timestamp: number;
		beforeStep: number;
	}[];
	sideUpdates?: SideUpdate[];
	batch: QuestionBatch;
	steps: LessonStep[];
	receipt?: DshAnswerReceipt | { inputId: string };
}

export type LessonOpenMode = boolean | { forkFrom: string };

type LessonTool = { name: string; description: string; parameters: Record<string, unknown> };

/** Private, single-host lease identity. Neither the token nor the historical
 * context is exposed to the browser or treated as an on-disk receipt. */
export interface LegacyLessonReservation {
	sessionId: string;
	inputId: string;
	/** SHA-256 of the course identity, unchanged old history and first request. */
	sourceHash: string;
	token: string;
}

export type LegacyControl =
	| { type: "reserve-legacy"; reservation: LegacyLessonReservation; model: LessonSpec["model"] }
	| { type: "discard-legacy"; reservation: LegacyLessonReservation }
	| { type: "finish-legacy"; reservation: LegacyLessonReservation };

export type Command = LegacyControl
	| { type: "open"; lesson: LessonSpec; mode: LessonOpenMode; tools: LessonTool[] }
	| { type: "commit-legacy"; reservation: LegacyLessonReservation; lesson: LessonSpec; tools: LessonTool[] }
	| { type: "recover-legacy"; sessionId: string; inputId: string; sourceHash: string }
	| { type: "prompt"; sessionId: string; input: LessonPrompt }
	| { type: "interlude"; sessionId: string; input: InterludePrompt }
	| { type: "answer"; sessionId: string; answers: readonly Answer[]; followup?: LessonPrompt }
	| { type: "cancel" | "release"; sessionId: string };

/** Provider-owned metadata only. Configuration and raw adapter records stay inside DSH. */
export type DshProviderModel = {
	id: string;
	name?: string;
	input?: ("text" | "image")[];
	contextWindow?: number;
	maxTokens?: number;
	/** An explicit edit always wins over a discovered or catalog default. */
	reasoningEfforts?: false | Record<string, string | null>;
	/** Read-only projection of an existing adapter compatibility switch. */
	reasoningDisabled?: true;
	reasoningOffer?: { source: "provider" | "catalog"; efforts: false | Record<string, string | null> };
};
export type DshRetryPolicy = {
	mode: "normal" | "always";
	maxRetries?: number;
	retryableCodes?: string[];
	backoff?: { initialDelayMs?: number; maxDelayMs?: number; jitterRatio?: number };
};

export interface DshProviderRow {
	modelDetails?: DshProviderModel[];
	retryPolicy?: DshRetryPolicy;
	id: string;
	name: string;
	active: boolean;
	configured: boolean;
	source: "environment" | "stored" | "account" | "none";
	revision: number;
	custom: boolean;
	baseURL?: string;
	models?: string[];
	api?: string;
	vision?: boolean;
}

export interface DshPanel {
	discovered?: DshProviderModel[];
	rows: DshProviderRow[];
	revision: number;
	account: { signedIn: boolean; phase?: string; url?: string; balance?: string };
	skills: { name: string; description: string; source: string; editable: boolean }[];
	presets: { id: string; name?: string; description?: string; isDefault: boolean; editable: boolean }[];
	subagent?: { defaultModel?: DshAgentRoute; allowedModels?: DshAgentRoute[];
		limits?: DshSubagentLimits; limitsRevision?: number; routesRevision?: number; };
	preset?: { id: string; prompt: string; version: string };
	skill?: { name: string; content: string; version: string };
	imports?: DshImportRow[];
	importResult?: { added: number; updated?: number; skipped: number; keys: number };
}

export type DshAgentRoute = { provider: string; model: string };
export type DshImportRow = {
	token: string; kind: "provider" | "preset"; id: string; label: string; details: string;
	keyRef?: string; unavailable?: string; update?: boolean;
};

export type DshAdminEdit =
	| { action: "primary-model"; choice: DshAgentRoute & { effort?: string }; initialize?: boolean }
	| { action: "assistant-limits"; limits: DshSubagentLimits; revision: number }
	| { action: "assistant-routes"; defaultModel?: DshAgentRoute; allowedModels?: DshAgentRoute[]; revision: number }
	| { action: "import-preview" }
	| { action: "import-selected"; rows: { token: string; withKey: boolean }[] }
	| { action: "preset-view" | "preset-default"; id: string }
	| { action: "preset-save"; id: string; name: string; prompt: string; base?: string; version?: string }
	| { action: "preset-delete"; id: string; version: string }
	| { action: "skill-view"; name: string }
	| { action: "skill-save"; name: string; description: string; content: string; version?: string }
	| { action: "skill-archive"; name: string; version: string };

export type DshProviderEdit =
	| DshAdminEdit
	| { action: "list"; lookup?: { api: string; id: string } }
	| { action: "open" | "signin" | "signout" | "balance" | "cancel" }
	| { action: "save"; provider: string; revision: number; key: string }
	| { action: "discover"; provider: string; revision: number; key: string; api: string; baseURL: string; existing: boolean }
	| { action: "add" | "edit"; modelDetails?: DshProviderModel[]; retryPolicy?: DshRetryPolicy | null; provider: string; revision: number; key: string; name: string; api: string; baseURL: string; models: string[]; vision: boolean }
	| { action: "clear" | "remove"; provider: string; revision: number };

export interface DshModel {
	provider: string;
	id: string;
	name: string;
	input: ("text" | "image")[];
	efforts: string[];
	contextWindow: number | null;
}

/** One persisted app-owned ordinary classroom turn. No filesystem path crosses IPC. */
export interface DshMarkdownLookup {
	sessionId: string;
	inputId: string;
	replyId: string;
	outputId?: string;
	/** Owned managed receipt, or its saved write text when its exact ID is named. */
	view?: "managed-dsh";
}

/** Display-only metadata for the app-owned course, not a path or file grant. */
export interface DshManagedMarkdownReceipt {
	id: string;
	name: string;
	view: "managed-dsh";
}

/** Original UTF-8 text of the durably saved DSH write, never the current file. */
export interface DshManagedMarkdownSnapshot {
	id: string;
	name: string;
	view: "managed-dsh-snapshot";
	size: number;
	text: string;
}

export interface DshClassroomMarkdownFile {
	id: string;
	name: string;
	view?: never;
	size: number;
	/** Actual verified file content, requested only for an individual download. */
	text?: string;
}

/** Original held file, verified against the completed native writer.
 * No public route accepts this view until a product carrier is verified. */
export interface DshManagedMarkdownNativeFile {
	id: string;
	name: string;
	view: "managed-dsh-native";
	size: number;
	text: string;
}

export type DshMarkdownOutput = DshClassroomMarkdownFile | DshManagedMarkdownReceipt |
	DshManagedMarkdownSnapshot | DshManagedMarkdownNativeFile;

/** A verified explicit profile selection, not a model or credential catalog. */
export interface PrivateBetaDshDefault {
	provider: string;
	model: string;
	effort?: string;
}

/**
 * Private worker transport only. The official launch URL carries a
 * process-scoped DSH credential, not a one-shot grant. Keep it in memory
 * and off HTTP, renderer IPC, logs, and public/session records.
 */
export interface PrivateBetaDshDesktopEntry {
	origin: string;
	entryUrl: string;
}

export interface DshClarification {
	requestId: string;
	questions: { id: string; question: string; header?: string; detail?: string; multiSelect?: boolean;
		options?: { label: string; description?: string }[] }[];
}
export type DshReply = { id: string; selected: string[]; custom?: string }[];

/** Internal read-only recovery for old, one-task note sessions. The renderer
 * gets a short change description and counters only. */
export interface DshNoteReceipt {
	usage: (NonNullable<LessonResponse["usage"]> | null)[];
	text: string;
}

export type FromApplication = { id: number } & (Command
	| { type: "note-receipt"; taskId: string }
	| { type: "approval-answer"; sessionId: string; requestId: string; allow: boolean }
	| { type: "permissions" }
	| { type: "default-permission"; value: string }
	| { type: "clarification-answer"; sessionId: string; requestId: string; answers: DshReply }
	| { type: "markdown-output"; lookup: DshMarkdownLookup }
	| { type: "desktop-entry"; workspaceRoot?: string; uiLanguage?: "zh" | "en" }
	| { type: "private-beta-desktop-entry" }
	| { type: "cancel-private-beta-desktop-entry" }
	| { type: "private-beta-default" }
	| { type: "product-choices" }
	| { type: "product-select"; choice: PrivateBetaDshDefault }
	| { type: "cancel-product-select" }
	| { type: "generate"; input: TextRequest }
	| { type: "plugin-stream"; input: PluginStreamRequest }
	| { type: "managed-agent"; input: ManagedAgentRequest }
	| { type: "cancel-generation" }
	| { type: "catalog" }
	| { type: "providers"; edit: DshProviderEdit }
	| { type: "managed-committed"; checkpoint: number }
	| { type: "managed-tool-result"; callId: string; result: ManagedAgentToolResult }
	| { type: "tool-result"; result: TeachingResult }
	| { type: "tool-error"; error: string });

/** Bounded facts only. Never send the provider message, headers or request body. */
export interface DshModelFailure {
	code: string;
	status?: number;
	reason?: "invalid_api_key";
	/** Set only when the worker retained the failed answer's receipt. */
	retryAnswerId?: string;
	/** Session event time, stable across a worker restart. */
	at?: number;
}

/** Transient diagnostics for the already accepted classroom input. */
export interface DshTurnDiagnostic extends DshModelFailure {
	at: number;
	provider?: string;
	model?: string;
	saved: "message" | "answer" | "request" | "handoff";
	stage: "reply" | "sync" | "handoff";
}

export type FromHost = { type: "native-turn"; sessionId: string; busy: boolean; result?: LessonResult } | { id: number } & (
	| { type: "note-receipt"; receipt?: DshNoteReceipt }
	| { type: "workspace-event"; event: DshWorkspaceEvent }
	| { type: "catalog-changed" }
	| { type: "permissions"; catalog: DshPermissionCatalog }
	| { type: "approval-answer"; ok: boolean }
	| { type: "default-permission"; ok: boolean }
	| { type: "clarification"; sessionId: string; card: DshClarification }
	| { type: "clarification-closed"; sessionId: string; requestId: string }
	| { type: "desktop-entry"; url: string }
	| { type: "private-beta-desktop-entry"; entry: PrivateBetaDshDesktopEntry }
	| { type: "private-beta-default"; selection: PrivateBetaDshDefault | null }
	| { type: "product-choices"; choices: PrivateBetaDshDefault[] }
	| { type: "product-select"; selection: PrivateBetaDshDefault }
	| { type: "generated"; result: TextResult }
	| { type: "markdown-output"; output?: DshMarkdownOutput }
	| { type: "plugin-stream"; event: AssistantMessageEvent }
	| { type: "managed-event"; event: ManagedAgentEvent; checkpoint?: number }
	| { type: "managed-done"; usage: Usage }
	| { type: "catalog"; models: DshModel[] }
	| { type: "providers"; panel: DshPanel }
	| { type: "result"; result: LessonResult }
	| { type: "legacy-ack" }
	| { type: "error"; error: string; modelFailure?: DshModelFailure }
	| { type: "stream"; event: StreamUpdate }
	| { type: "execute"; sessionId: string; name: string; callId: string; input: unknown }
	| { type: "abort" }
);

/** Wire-only. The host commits separate native messages for the same steps. */
export interface DshLiveDraft {
	ends: readonly number[];
	activity?: DshActivity;
	plan?: { after: number; data: import("./chat.ts").PlanBlockData & { version: number } };
}
