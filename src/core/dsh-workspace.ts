/** Serializable classroom state. The desktop host owns all absolute paths. */
import type { ProblemAttachment } from "./practice-problems.ts";

export type DshMode = "create" | "learn" | "smart";
export type DshLane = Exclude<DshMode, "smart">;
export type AccessLevel = "read-only" | "workspace-write" | "danger-full-access";
export const MODE_NAMES = { create: "创造模式", learn: "纯净带学", smart: "智能模式" } as const;
export const ACCESS_NAMES = { "read-only": "仅查看", "workspace-write": "工作区内修改", "danger-full-access": "完全权限" } as const;
export const isDshMode = (v: unknown): v is DshMode => v === "learn" || v === "create" || v === "smart";
export const isAccess = (v: unknown): v is AccessLevel => v === "read-only" || v === "workspace-write" || v === "danger-full-access";
export type AssistantKind = "notes" | "handout" | "work";
export type AssistantModel = { provider: string; model: string; reasoningEffort?: string };
export type AssistantStatus = "queued" | "running" | "approval" | "conflict" | "review" | "completed" | "failed" | "cancelled";
/** Same ID as the course-wide grading evidence. It does not identify a plan node. */
export const courseAnswerId = (id: string) => "course/" + id + "/quiz";
export const isCourseAnswer = (id: string) => /^course\/[^/]+\/quiz$/u.test(id);
export type CreatorTurn = {
	id: string; owner: string; time: number; request: string; status: "running" | "completed" | "interrupted";
	/** Present only for a conversation about an unanswered classroom question. */
	questionCallId?: string;
	parts: ({ type: "thinking"; thinking: string } | { type: "text"; text: string })[];
};

/** Shared lexical checks only. Authorization and real-path checks stay on the server. */
export const isWorkspacePart = (p: string) => !!p && p.length <= 200 && !/[. ]$/u.test(p) &&
	!/[<>:"|?*\x00-\x1f]/u.test(p) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(p) &&
	!/^\.DSHLearn$/iu.test(p);
export const isPrivateWorkspacePart = (part: string) => /^(?:\.DSHLearn|\.git|node_modules|\.env(?:\..*)?|\.ssh|\.npmrc|.*-credentials\.json|auth\.json|.*\.(?:pem|key|pfx))$/iu.test(part);

export interface LearningSpace {
	id: string;
	name: string;
	root: string;
	output: string;
}
export type FolderChange = {
	course: string;
	from: string;
	to: string;
};
export type FolderPreview = FolderChange & { revision?: string; blocked?: string };
export function movedPath(file: string, change: FolderChange) {
	return file === change.from || file.startsWith(change.from + "/") ? change.to + file.slice(change.from.length) : file;
}
export interface CoursePrefs {
	retestBatch?: RetestBatch;
	spaceId?: string;
	mode: DshMode;
	permission: AccessLevel;
	notes: boolean;
	folder?: string;
	lastLane?: DshLane;
	lastAssistant?: boolean;
	nextLane?: DshLane;
	origin?: string;
}
export interface Flavor {
	mode: DshMode;
	autoNotes: boolean;
	/** Initial self-assessment for a new quiz, as a percentage, never a grade. */
	defaultConfidence?: number;
	assistant?: AssistantModel;
	roles?: Partial<Record<AssistantKind, AssistantModel>>;
}
/** Only completed model steps count. Prompt tokens include cached reads and
 * writes once. Omitted usage and an explicit zero are different observations. */
export interface AssistantUsage {
	calls: number;
	reported: number;
	input: number;
	output: number;
	total: number;
	cacheReports: number;
	cacheRead: number;
}

export function sumAssistantUsage(items: readonly AssistantUsage[]): AssistantUsage {
	const sum = { calls: 0, reported: 0, input: 0, output: 0, total: 0, cacheReports: 0, cacheRead: 0 };
	for (const item of items) {
		sum.calls += item.calls;
		sum.reported += item.reported;
		sum.input += item.input;
		sum.output += item.output;
		sum.total += item.total;
		sum.cacheReports += item.cacheReports;
		sum.cacheRead += item.cacheRead;
	}
	return sum;
}

export type AssistantInfo = {
	id: string; course: string; title: string; kind: AssistantKind; status: AssistantStatus;
	stage: string; created: number; updated: number; permission: AccessLevel; file?: string; summary?: string;
	spaceId?: string; change?: string; usage?: AssistantUsage; unchanged?: boolean;
	/** Only tasks with a report expose this flag. True after a course turn carrying it commits. */
	reported?: boolean;
};

/** Preserve the caller's priority order. Only the course's running notebook
 * is a shared artifact. An arbitrary task mentioning the file is independent. */
export function assistantGroups(tasks: readonly AssistantInfo[]) {
	const groups = new Map<string, AssistantInfo[]>();
	for (const task of tasks) {
		const key = task.kind === "notes" && task.file
			? JSON.stringify([task.spaceId, task.course, task.file]) : task.id;
		const group = groups.get(key);
		if (group) group.push(task);
		else groups.set(key, [task]);
	}
	return groups;
}
export interface WorkspaceApproval {
	requestId: string; sessionId: string; tool: string; reason: string; callId?: string; task?: string;
}
export interface WorkspaceTrace {
	callId: string; tool: string; phase: "start" | "update" | "end"; text: string; isError?: boolean; timestamp: number;
}
export interface WorkspaceView {
	spaces: LearningSpace[];
	active?: string;
	flavor: Flavor;
	defaultPermission: AccessLevel;
	permissions: { value: string; name: string; description?: string; sandbox: string; approval: string }[];
	defaultPermissions: WorkspaceView["permissions"];
	courses: Record<string, Omit<CoursePrefs, "retestBatch"> & { retestTotal?: number }>;
	tasks: AssistantInfo[];
	approvals: WorkspaceApproval[];
	traces: Record<string, WorkspaceTrace[]>;
	creator: Record<string, number>;
	interludeRunning?: string[];
}
export type WorkspaceFile = { path: string; text: string; revision: string; exists: boolean };
export type FileEntry = { path: string; name: string; folder: boolean; bytes: number };
export type LegacyCourse = { key: string; source: string; title: string; updated: string; count: number; importedId?: string };
export const PRACTICE_RESULTS = { solved: "独立完成", solvedWithHints: "提示后完成", movedOn: "暂时跳过", surrendered: "未解决" } as const;
export type MasteryEntry = { id: string; name: string; sources: string[]; attempts: {
	course: string; time: number; correct: boolean | null; confidence?: string; weakEvidence?: true; practice?: keyof typeof PRACTICE_RESULTS;
}[] };

export type RetestStatus = "pending" | "passed" | "skipped";
export type RetestOutcome = "independent" | "assisted" | "incorrect" | "skipped";
export type RetestReason = "incorrect" | "dontKnow" | "surrendered" | "solvedWithHints" | "retest" | "skipped" | "weakEvidence";
export type RetestAttempt = { time: number; outcome: RetestOutcome; answer?: string };
export type RetestItem = {
	id: string;
	course: string;
	/** Shared question IDs survive edits. Native question IDs already include their content. */
	questionVersion?: string;
	title: string;
	messageId: string;
	time: number | null;
	preview: string;
	reason: RetestReason;
	status: RetestStatus;
	kind: "quiz" | "explain" | "practice" | "plugin";
	last?: RetestAttempt;
	/** Unconfirmed local reviews for this course, returned on a sync-enabled save. */
	pendingRetests?: number;
};
export type RetestRef = Pick<RetestItem, "course" | "id" | "questionVersion">;
export type RetestCandidate = RetestRef & Pick<RetestItem, "kind" | "preview" | "time"> & { format?: string };
export type RetestProposal = { scope: string; items: RetestRef[] };
export type RetestBatch = { order: "list" | "ai"; items: RetestRef[] };
export type RetestPage = { items: RetestItem[]; selectable: RetestRef[]; counts: Record<RetestStatus, number>; offset: number; total: number };
export type RetestDetail = RetestItem & {
	/** Historical local evidence only. Never included in the practice batch or list. */
	retained?: RetestAttempt[];
	question: string;
	context?: string;
	options?: string[];
	multiple?: boolean;
	/** Zero-based positions in options, only when backed by a saved answer key. */
	correct?: number[];
	solution?: string;
	verdict?: string;
	/** Figure screenshots belonging to the original problem (session snapshot ids in the source course). */
	attachments?: ProblemAttachment[];
	previous?: string;
	thinking?: string;
	readingThinking?: string;
	missClass?: string;
	hint?: string;
};

/** Question-only payload. Keep personal responses and source identifiers on the host. */
export type RetestQuestion = Pick<RetestDetail,
	"kind" | "question" | "context" | "options" | "multiple" | "correct" | "solution" | "attachments">;

// A negated pause ("不要暂停讲课", "don't pause the lesson") is
// permission to keep teaching. Strip only that clause, never "不要做…".
const continueClass = /(?:不要|不用|不必|无需|别)(?:打断|影响|中断|停止|暂停|停下)(?:我|课堂|课程|上课|教学|讲课|讲解)*|(?:do not|don't) (?:pause|interrupt|stop) (?:me|teaching|(?:the )?(?:lesson|class))/giu;
const teachRequest = /教我|带我|讲讲|解释一下|先讲|请讲|一边学|考考?我|问我|给我(?:出|讲)(?:个|一?道)?题|出(?:[一二三四五六七八九十几两\d]+道|个|一道)?(?:选择|判断|练习|测试)?题|批改|判题|teach me|explain|quiz me|ask me|give me (?:a |another )?(?:question|quiz)|grade my/iu;

/** An explicit interruption wins over a background cue. A single manual
 * correction applies to one prompt; ambiguous prompts stay with the teacher. */
export function chooseLane(course: Pick<CoursePrefs, "mode" | "nextLane">, input: string, inClass: boolean): DshLane {
	if (course.mode !== "smart") return course.mode;
	if (course.nextLane) return course.nextLane;
	const raw = input.trim();
	const text = raw.replace(continueClass, "");
	if (/先别(?:讲|上课|做题)|暂停(?:一下)?(?:上课|带学|课|讲|教学)|先停(?:一下|课)|切到创造|你来接手|现在专心|先不(?:学|讲|做题)|stop teaching|pause (?:the )?(?:lesson|class)|take over/iu.test(text)) return "create";
	if (text !== raw || teachRequest.test(text)) return "learn";
	if (/顺(?:便|手)|另外|同时|后台|不(?:要|用|必)?(?:打断|影响|停课)|我继续|(?:交给|委托|让)助教|\bdelegate\b|while I|in the background|on the side|without (?:pausing|interrupting)/iu.test(text)) return "learn";
	if (/教我|带我|没(?:懂|理解|学会)|讲解|讲讲|怎么|为什么|练习|出题|考我|解释|复习|学习|help me understand|teach|explain|quiz me|how (?:does|do|can)|why\b/iu.test(text)) return "learn";
	if (/帮我做完|你来做|一起(?:写|改|做)|直接(?:写|做|生成|修改|实现|完成)|请你(?:写|改|做)|finish (?:this|it)|do it for me/iu.test(text)) return "create";
	return !inClass && /(?:写|建|生成|制作|修复|改|做|实现|设计|开发|创建|交付)|\b(?:build|create|write|implement|fix|change|generate|design|make)\b/iu.test(text)
		? "create" : "learn";
}

/** Direct background requests can be submitted while a question is parked.
 * Mixed teaching prompts still go to the teacher, who has a delegation tool. */
export function assistantIntent(input: string): AssistantKind | undefined {
	const s = input.trim().replace(continueClass, "");
	if (!s || /不要|不用|别(?:做|记|写|生成|整理)|不必|无需|别再|取消|停止|怎么|如何|为什么|能否解释|\b(?:don't|do not|cancel|why|how to)\b/iu.test(s)) return;
	if (/(?:将|把)?(?:笔记|错题本|obsidian).{0,12}(?:整理|汇总|合并|改|做|编|制作)成.{0,8}(?:讲义|复习资料|复习提纲)/iu.test(s)) return "handout";
	if (/(?:记|整理|写|更[新改]|生成|保存|补充|同步|放入|存入|加入|记录|归纳|输出).{0,48}(?:笔记|错题本|obsidian)|(?:笔记|错题本).{0,16}(?:更新|整理|记一下|保存)|(?:记下来|记一下|记一笔)|\b(?:take|write|update|save|make|put)\b.*\b(?:notes?|obsidian)\b/iu.test(s)) return "notes";
	if (requestsHandout(s)) return "handout";
	if (/(?:顺便|顺手|后台|助教|额外|同时).{0,70}(?:改|做|写|编|画|跑|创建|制作|执行|生成|整理|查|读|分析)|\b(?:in the background|on the side|delegate)\b/iu.test(s)) return "work";
}

export function requestsHandout(text: string) {
	// Mentioning an existing handout as source material is not a request
	// to create a second, separately billed deliverable.
	return /(?:整理|制作|写|生成|做|出|给我|编|汇总|合并|改成|变成).{0,45}(?:讲义|复习资料|复习提纲)|\b(?:make|create|prepare|write)\b.*\b(?:handout|study guide)\b/iu.test(text)
		&& !/(?:不要|不用|别|取消).{0,14}(?:讲义|复习资料|复习提纲)/iu.test(text);
}

export function backgroundRequest(prefs: Pick<CoursePrefs, "mode" | "nextLane"> | undefined, text: string) {
	if (!prefs || !text || teachRequest.test(text)) return;
	const kind = assistantIntent(text);
	if (!kind) return;
	// Content-only note/handout workers cannot read a source file themselves.
	if (kind !== "work" && /(?:先读|阅读|读一下|读一读|看一下|查看|查阅).{0,48}(?:文件|资料|课件|讲义|文档|附件|\.[a-z0-9]{1,8}\b)|\bread\b.{0,48}(?:\b(?:file|document|attachment|handout)\b|\.[a-z0-9]{1,8}\b)/iu.test(text)) return;
	const explicitlyDelegated = /(?:交给|委托|让)助教|后台|in the background|delegate/iu.test(text);
	// Smart corrections and explicit interruptions must win even when
	// the prompt mentions the background assistant.
	if ((prefs.mode === "smart" || (!explicitlyDelegated && kind === "work")) && chooseLane(prefs, text, true) === "create") return;
	return { kind, handout: kind === "notes" && requestsHandout(text) };
}

export function workspaceNotePath(space: LearningSpace, course?: CoursePrefs) {
	const sep = space.root.includes("\\") ? "\\" : "/";
	return [space.root, space.output.replaceAll("/", sep), ...(course ? [course.folder || "〈课程名称〉", "课堂笔记.md"] : [])].join(sep);
}
