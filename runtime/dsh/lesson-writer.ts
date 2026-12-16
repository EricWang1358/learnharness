// Host-side types only. The normal runtime has no dependency on the
// unmounted, separately staged private JSONL implementation.
import type { Agent, AgentHandle, CreateAgentOptions } from "@deepseek-ai/dsh-agent";
import type { Context } from "@deepseek-ai/cordis";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import type { SessionId, SessionLogOffset } from "@deepseek-ai/dsh-session";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import type { DshMarkdownLookup, DshManagedMarkdownNativeFile, DshManagedMarkdownReceipt } from "../../src/core/contracts/dsh-classroom.ts";
import type { NativeMarkdownCitation, NativeMarkdownFileIdentity, OwnedNativeMarkdownReader } from "./markdown-artifact.ts";

export type FreshOptions = Readonly<{
	sessionId: SessionId; agentOptions: NonNullable<CreateAgentOptions["agentOptions"]>;
	agentPreset?: string; setup: NonNullable<CreateAgentOptions["setup"]>;
}>;

type DurableCut = Readonly<{
	citation: NativeMarkdownCitation; through: SessionLogOffset; lifetime: AbortSignal; isCurrent(): boolean;
}>;

export type OwnedJsonlWriterTurn = Readonly<{
	/** Use this as the native note owner's parent lifetime. */
	lifetime: AbortSignal;
	/** Recheck before the actual create and present, not just certification. */
	canPublish(): boolean;
	claimedTurn(): number | undefined;
	/** Exact call from this in-memory turn, captured at the stock write boundary. */
	writeOccurrence(callId: string, name: string, content: string): number | undefined;
	/** Supply that trusted native lifecycle's child signal, not a transport token. */
	certify(lookup: DshMarkdownLookup, nativeLifetime: AbortSignal, request: AbortSignal): Promise<DurableCut | undefined>;
}>;

export type OwnedJsonlWriterLane = Readonly<{
	handle: AgentHandle;
	/** One transition only, after the app's successful diagnostic tool. */
	releaseForTeacher(): Promise<void>;
	beginTurn(message: UserMessage, signal: AbortSignal): OwnedJsonlWriterTurn | undefined;
}>;

export type OwnedWriterProfile = Readonly<{ dshRoot: string; lifetime: AbortSignal; isCurrent(): boolean }>;

export type OwnedJsonlWriterProvider = Readonly<{
	ownsProfile(profile: OwnedWriterProfile): boolean;
	permits(ctx: Context, id: SessionId, resume: boolean): boolean;
	createFresh(ctx: Context, input: FreshOptions): Promise<OwnedJsonlWriterLane>;
	resumeTeacher(ctx: Context, input: Omit<FreshOptions, "agentPreset">): Promise<OwnedJsonlWriterLane>;
}>;

/** Returned only by the native course owner after exclusive creation. It
 * must keep and read the original object, and settle/stop its own operations.
 * No path, duplicate handle or ambient file authority crosses this contract. */
export type HeldCourseMarkdown = Readonly<{
	name: string; size: number; sha256: string; identity: NativeMarkdownFileIdentity;
	isCurrent(): boolean;
	read(signal: AbortSignal): ReturnType<OwnedNativeMarkdownReader["readHeld"]>;
	stop(): Promise<boolean>;
}>;

export type NativeCourseWorkspace = Readonly<{
	sessionId: string; cwd: string; lifetime: AbortSignal;
	isCurrent(): boolean;
	/** Atomically refuse existing leaves and check the native owner at the
	 * mutation boundary itself. Settle only after cancelled work quiesces.
	 * A JS signal is necessary but not a native lock/epoch guarantee. */
	createAndHold(request: Readonly<{ name: string; bytes: Uint8Array; signal: AbortSignal }>): Promise<HeldCourseMarkdown | undefined>;
	stop(): Promise<boolean>;
}>;

export type NativeLessonProfile = OwnedWriterProfile & Readonly<{
	/** Only the fresh course opens a note carrier and creates a directory.
	 * The teacher reuses it. On refusal native work must already be stopped;
	 * on success course.stop() closes that carrier (not the wider app owner). */
	createCourse(id: string, signal: AbortSignal): Promise<NativeCourseWorkspace | undefined>;
}>;

export type NativeLessonNotes = Readonly<{
	path: string;
	isCurrent(): boolean;
	install(scope: Context, agent: Agent, authorize: (exec: Readonly<ToolExecution>) => boolean): void;
	begin(inputId: string, writer: OwnedJsonlWriterTurn): boolean;
	settle(lookup: DshMarkdownLookup): Promise<boolean>;
	output(lookup: DshMarkdownLookup): Promise<DshManagedMarkdownReceipt | DshManagedMarkdownNativeFile | undefined>;
	stop(): Promise<boolean>;
}>;

/** Dormant by default. A trusted worker startup must supply the same
 * independently held product profile that armed the stock writer. */
export type NativeLessonFiles = Readonly<{
	profile: NativeLessonProfile;
	prepare(id: string, resume: boolean): Promise<NativeLessonNotes>;
	stop(): Promise<boolean>;
}>;
