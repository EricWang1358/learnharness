import { isDeepStrictEqual } from "node:util";
import { LONG_IMAGE_MAX_PARTS } from "../../dsh-plugin/src/long-image.js";
import { composeInstructions, type AgentKind } from "../agent/teacher-agent.ts";
import { questionResult } from "../agent/tool-execute.ts";
import { probeQuizTool, probeExplainTool, teachQuizToolFor, teachExplainToolFor } from "../agent/tools.ts";
import { withArgumentHeal } from "../agent/tools/heal.ts";
import { planSnapshot } from "../core/plan-blocks.ts";
import { planTools } from "../agent/tools/plan.ts";
import { probeDoneTool } from "../agent/tools/probe.ts";
import { deliverJobResult, noteSteersDurable } from "./jobs.ts";
import { HANDOFF_TEXT, type ChatRecord, type PlanTree, type SteerMessage } from "../core/contracts.ts";
import type { DshAnswerReceipt, DshLiveDraft, LegacyLessonReservation, LessonOpenMode, LessonResult, LessonSpec, PracticeImageInput, StreamUpdate } from "../core/contracts/dsh-classroom.ts";
import { emit } from "../core/events.ts";
import { sideConversationEntries } from "../core/side-chat.ts";
import type { SideChatService } from "./side-chat.ts";
import { currentLessonReply, isLessonSave, type LessonSave } from "../core/dsh-lesson-save.ts";
import { answerRetryInput, ChatInputError, dismissAppends, inputAppends, type TurnInput } from "../core/input-events.ts";
import { asAgentMessages, isNeutralTailMarker, hasProbeDone, nativeInlineImageContent, newHandoffMessage, probeHandoffOwed, hasUnresolvedQuestion, newMessageId, pendingDshAnswer, pendingQuestionOf, type LhMessage } from "../core/native-messages.ts";
import { toolQuestionKind } from "../core/pending.ts";
import { dismissedAnswer } from "../core/question-core.ts";
import { isCourseAnswer } from "../core/dsh-workspace.ts";
import { DSH_RETRY_IMAGE_WARNING } from "../core/dsh-diagnostic.ts";
import { graphToolsEnabled, resolveQuizMechanics } from "../core/settings-resolution.ts";
import type { startClassroom } from "./dsh-classroom.ts";
import { dshCourseHistoryKind, dshOwned, dshTextInputId, initialGraphContext, supportsDshCourse } from "./dsh-legacy-history.ts";
import { dshResponse, lessonUsage, questionStep, reconcileBatch, stepMessages } from "./dsh-questions.ts";
import { withCaseMaterial } from "./dsh-case.ts";
import { createTurnStream } from "./pi/ui-stream.ts";
import { DshLiveReply } from "./dsh-live-reply.ts";
import type { AssistantQueue } from "./dsh-assistants.ts";
import { RENAME_PROMPT, renameCourseTool } from "./dsh-rename.ts";
import { CREATOR_DELEGATION_PROMPT, DELEGATION_PROMPT, assistantStatusTool, delegationTool } from "./dsh-delegate.ts";
import { LESSON_END_PROMPT, markLessonComplete, noteEvent, practiceNoteEvent } from "./dsh-note-events.ts";
import { applyParkedDismissal } from "./dismissal-park.ts";
import { effectiveSettings, stores } from "./stores.ts";
import { masteryFlavorSection, teachingPreferenceSection } from "./dsh-teaching-preferences.ts";
import { checkFollowup, evidenceForTeacher, probeFollowup } from "./dsh-evidence.ts";
import { DSH_GRAPH_PROMPT, dshGraphTool } from "./dsh-graph.ts";
import { pickerGraph, studyGraphFor } from "./graph.ts";
import { dshLinkTool, studyLinkScope, STUDY_LINK_PROMPT } from "./dsh-graph-links.ts";
import type { LinkScope } from "../core/knowledge-links.ts";
import { recoverCreator } from "./dsh-interlude.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { claimPreparingTurn, type TurnPreparation } from "./turn-preparation.ts";
import { answerFailure, recoveredAnswerFailure, turnDiagnosticFor } from "./dsh-answer-failure.ts";
import { privateDshBetaRequested } from "./desktop-access.ts";
import { rememberTurnFailure, settledTurnResponse, turnDiagnostic, turnFailure } from "./turn-runs.ts";
import { persistTurn } from "./turn-service.ts";
import { classroomDesktop, CourseError, courses, hashText } from "./dsh-workspaces.ts";
import { classroomSync } from "./dsh-classroom-sync.ts";
import { sharedTeacherContext } from "./dsh-sync-book.ts";
import { recordRetestOutcome, retestTurn, type RetestTurn } from "./dsh-retest-practice.ts";
import { assertPracticeImageInput, assertPrivatePracticeResult, createPracticeLane, isPracticeInput, isPracticeMarker, practicePrompt, practiceToolResults, validatePracticeInput } from "./dsh-practice.ts";

type Classroom = ReturnType<typeof startClassroom>;
type DesktopLesson = { workspace: NonNullable<LessonSpec["workspace"]>; tasks: AssistantQueue; imageInput?: PracticeImageInput };
interface Binding {
	sharedTag?: string;
	desktop?: DesktopLesson;
	classroom: Classroom;
	model: LessonSpec["model"];
	ready: boolean;
	handoff?: SteerMessage;
	showPlan?: (tree: PlanTree) => void;
	turnTitle?: string;
	linkScope?: LinkScope;
	active?: { view: string; before: ChatRecord; legacy: boolean };
	nativeBefore?: ChatRecord;
	legacyProvisioning?: boolean;
	practice?: ReturnType<typeof createPracticeLane>;
	imageInput?: PracticeImageInput;
}

// Route bundles share one process. An opening or closing session still owns its chat.
const registry = globalThis as typeof globalThis & { __lhDshChats?: Map<string, Binding> };
const bindings = registry.__lhDshChats ??= new Map<string, Binding>();
export { dshOwned, supportsDshCourse };

export function releaseDshBindings(classroom: Classroom) {
	for (const [id, binding] of bindings) {
		if (binding.classroom === classroom) bindings.delete(id);
	}
}

export function nativeTurnChanged(classroom: Classroom, chatId: string, busy: boolean, result?: LessonResult) {
	const binding = bindings.get(chatId);
	if (!binding || binding.classroom !== classroom) return;
	// Native input is not authority to project the archive or open a
	// new classroom turn before the first private receipt is persisted.
	if (binding.legacyProvisioning) return;
	try {
		if (result?.nativeInputs?.length || result?.skippedOwnerId) {
			const record = stores.chatStore.getChat(chatId);
			if (record) reconcileLesson(chatId, record.messages, result);
		}
		// Native tools can edit the plan before their turn commits. Keep the
		// application checkpoint aligned with the host's pre-input log cut.
		binding.nativeBefore = busy ? stores.chatStore.getChat(chatId) ?? undefined : undefined;
	} catch {
		binding.nativeBefore = undefined;
		rememberTurnFailure(chatId, "Could not sync the native DSH reply.");
	}
}

export function nativeTurnRunning(chatId: string) {
	return !!bindings.get(chatId)?.nativeBefore;
}

export function classroomWorkRunning() {
	return Array.from(bindings.values()).some(b => b.active || b.nativeBefore || b.legacyProvisioning);
}

export function peerCheckpoint(chatId: string, view: string) {
	const binding = bindings.get(chatId);
	// The app's pre-migration cut has no corresponding native history.
	// Let a second classroom wait rather than constructing a phantom fork.
	if (binding?.practice || binding?.legacyProvisioning || binding?.active?.legacy) return;
	const before = binding?.active ? (binding.active.view !== view && binding.active.before)
		: binding?.nativeBefore;
	if (before && !hasUnresolvedQuestion(before.messages)) return before;
}

// Keep this next to the tool-routing instructions. Names of graded tools
// change at handoff, but references to a shared passage survive it.
const CASE_GUIDANCE = " A generated linked case (综合题、综合大题、共用材料逐问) is a sequence of separately graded cards. " +
	"Start with caseMaterial containing the full scenario, givens and code. Ask ONLY the first decision now. " +
	"On each later card of that case set caseMaterial to @previous. Wait for each answer before designing the next part. " +
	"Keep other parts and solutions off this card. Preserve supplied originals. Omit caseMaterial on standalone tasks.";

function phaseSpec(binding: Binding, chatId: string, teacher: boolean) {
	const settings = effectiveSettings();
	const { agent } = settings;
	const desktop = binding.desktop;
	const graphAccess = desktop && desktop.workspace.role !== "assistant" && graphToolsEnabled(settings);
	const canLink = graphAccess && desktop.workspace.mode === "create";
	const linking = () => canLink && binding.linkScope && graphToolsEnabled(effectiveSettings())
		? studyGraphFor(chatId, binding.linkScope) : undefined;
	const desktopTools = desktop ? [
		delegationTool(chatId, desktop.tasks),
		...(desktop.workspace.role !== "assistant" ? [assistantStatusTool(chatId, desktop.tasks)] : []),
		renameCourseTool(chatId, stores.chatStore, () => binding.turnTitle ?? binding.nativeBefore?.title),
		...(graphAccess ? [dshGraphTool(() => graphToolsEnabled(effectiveSettings()), () => pickerGraph(), canLink ? linking : undefined)] : []),
		...(canLink ? [dshLinkTool(linking)] : []),
	] : [];
	const canCloseLesson = desktop?.workspace.mode === "learn";
	if (canCloseLesson) desktopTools.push(markLessonComplete);
	const workspace = desktop?.workspace;
	const phase = binding.practice ? "practice" : teacher ? "teacher" : "prober";
	const studyPreferences = [teachingPreferenceSection(agent.teaching, phase, workspace),
		masteryFlavorSection(agent.teachingFlavor, phase, workspace)].filter(Boolean).join("\n\n");
	const canMakeDemo = workspace?.mode === "create" && workspace.role !== "assistant" && workspace.cwd &&
		(workspace.permission === "workspace-write" || workspace.permission === "danger-full-access");
	const desktopPrompt = [canMakeDemo ? CREATOR_DELEGATION_PROMPT : DELEGATION_PROMPT, RENAME_PROMPT,
		canCloseLesson && (binding.practice
			? "Use conclude with endsSet=true on the last result of a requested set. A normal pause, hint or follow-up is not the end. Only if the learner ends the whole set between problems, call mark_lesson_complete once. Never delegate automatic notes."
			: LESSON_END_PROMPT), graphAccess && DSH_GRAPH_PROMPT, canLink && STUDY_LINK_PROMPT].filter(Boolean).join(" ");
	function coursePrompt(kind: AgentKind) {
		const prompt = composeInstructions(kind, agent.prompts);
		// The shared coverage paragraph names the two legacy Pi tools.
		return desktop ? prompt.replace(" (`list_sessions`, `list_propositions`)", "") : prompt;
	}
	if (binding.practice) return {
		...(desktop ? { workspace: desktop.workspace } : { practice: true as const }),
		sessionId: chatId, instructions: !desktop ? coursePrompt("practice")
			: desktop.workspace.mode === "create"
				? "For practice, use problem for one interactive exercise. Call conclude only when solved or the learner asks to end it, then wait. Never conclude during a separate task. " + desktopPrompt + CASE_GUIDANCE
				: coursePrompt("practice") + "\n\n" + desktopPrompt + CASE_GUIDANCE,
		...(studyPreferences && { studyPreferences }),
		model: binding.model, tools: [...binding.practice.tools, ...desktopTools],
	};
	const ctx = { chatId, chatStore: stores.chatStore };
	// Protected classrooms without a desktop workspace bind a single format.
	const mechanics = resolveQuizMechanics(agent.tools, !!desktop);
	const choice = teacher ? teachQuizToolFor(ctx) : probeQuizTool;
	const free = teacher ? teachExplainToolFor(ctx) : probeExplainTool;
	const formats = mechanics === "auto" ? [choice, free] : [mechanics === "free" ? free : choice];
	const questions = formats.map(tool => withCaseMaterial(tool, () => stores.chatStore.getChat(chatId)?.messages ?? [],
		mechanics === "auto" && tool === choice ? free.name : undefined));
	const questionNames = questions.map(q => q.name).join(" or ");
	const formatHint = (mechanics === "auto"
		? ` Prefer ${free.name} when the goal is to produce a design, trace, repair or implementation. Let the learner do the decisive work. ` +
			`Choose ${choice.name} to discriminate between credible alternatives. If only the key sounds competent or the task needs written steps, use ${free.name}. ` +
			"Respect explicit format requests. Target the unresolved decision without repeating the steps already demonstrated."
		: "") + (desktop
		? ` For any scored task, including placement and final challenges, call ${questionNames}. Never put a test in ask_user_question or chat prose. ` +
			"Reserve ask_user_question for ungraded preferences. Wait for the answer before choosing the next task." + CASE_GUIDANCE
		: "");
	const tools = teacher
		? [...questions, ...Object.values(planTools({ ...ctx, onPlanSaved: tree => binding.showPlan?.(tree) }))]
		: [...questions, ...Object.values(probeDoneTool({
			...ctx, deliver: steer => { binding.handoff = steer; },
		}))];
	const teaching = coursePrompt(teacher ? "teacher" : "prober");
	const instructions = !desktop ? teaching : desktop.workspace.mode === "create"
		? (teacher
			? `For guided study, teach in steps. Use plan_init when a course needs a plan and ${questionNames} for interactive checks on existing plan nodes. `
			: `For guided study or a quiz, use ${questionNames} for an interactive question. Use probe_done only for an ongoing course once the goal and evidence of the learner's starting point are clear. `) + desktopPrompt
		: teaching + "\n\n" + desktopPrompt +
			" When the learner brings a new exercise or pasted exam question covering several distinct concepts and their learning goal is open, offer a topic choice before a full solution or plan. " +
			"If asked for the answer, give a brief verdict first. In that same response use ask_user_question once with one ungraded question (multi_select: true), 2–4 concrete concepts from the exercise and a just-explain-this-item option. " +
			"Teach only the selected topics. On skip or explanation only, briefly explain the item and move on. Do not repeat the offer for the same exercise, for answers to your own questions, or when the learner already specified the scope (including answer only). " +
			" During guided study, you may read and query, load skills and run read-only research commands, teach and assess. Do not change files or run side-effecting commands. Send all changes to files or projects to the assistant." +
			" In graded choices, index and letter are displayed positions. originalIndex and value identify the authored option. Trust correct. Confidence is a self-rating that may be unchanged from the default. Never re-grade from a letter." +
			" After a prediction, teach the step in normal learner-facing prose before a check. Reasoning, tool arguments and post-answer explanations do not deliver the lesson. " +
			"If a tool call failed, check for visible text since the last learner answer. Supply any missing explanation before retrying. If the check was already answered, repair the gap without asking the same question again.";
	return { sessionId: chatId, instructions: instructions + formatHint, ...(studyPreferences && { studyPreferences }), ...(desktop && { workspace: desktop.workspace }),
		model: binding.model, tools: [...tools.map(withArgumentHeal), ...desktopTools] };
}

function openPhase(binding: Binding, chatId: string, teacher: boolean, mode: LessonOpenMode) {
	return binding.classroom.open(phaseSpec(binding, chatId, teacher), mode);
}

export interface LegacyDshHandoff {
	claim: TurnPreparation;
	context: string;
	reservation: LegacyLessonReservation;
	messages: LhMessage[];
	isCurrent(): boolean;
}

/** Called only with an unflushed worker lease held under the same app claim. */
export function writeLegacyInput(
	record: ChatRecord, input: Extract<TurnInput, { type: "text" }>, reservation: LegacyLessonReservation,
) {
	const appends = inputAppends(record, input);
	const user = appends[0];
	if (record.id !== reservation.sessionId || reservation.inputId !== dshTextInputId(input) ||
		appends.length !== 1 || user?.role !== "user" || record.messages.some(message => message.id === reservation.inputId)) {
		throw new ChatInputError("Legacy lesson input no longer matches its reservation");
	}
	const messages: LhMessage[] = [...record.messages, { ...user, id: reservation.inputId, dshInput: true }];
	stores.chatStore.saveMessages(record.id, messages, { requireAtomic: true });
	return messages;
}

/** True when an app-persisted first result still needs a regular rebind to
 * release a native guard whose completion acknowledgement did not settle. */
export function dshLegacyGateHeld(chatId: string) {
	return bindings.get(chatId)?.legacyProvisioning === true;
}

function validHandoff(chatId: string, before: LhMessage[], marker: LhMessage | undefined) {
	return marker?.role === "custom" && marker.customType === "probe-handoff" &&
		Number.isSafeInteger(marker.timestamp) && marker.timestamp >= 0 &&
		isDeepStrictEqual(marker, { ...newHandoffMessage(chatId), timestamp: marker.timestamp }) &&
		!before.some(m => m.id === marker.id || (m.role === "custom" && m.customType === "probe-handoff")) &&
		probeHandoffOwed(before) && !hasUnresolvedQuestion(before);
}

/** A wake is not learner input. Only the app's exact, still-unanswered
 * separator can identify a committed teaching turn on an ordinary reopen. */
export function pendingDshHandoff(record: ChatRecord) {
	const { messages } = record;
	const index = messages.findLastIndex(m => !isNeutralTailMarker(m));
	const marker = messages[index];
	if (marker?.role !== "custom" || marker.customType !== "probe-handoff" || record.kind === "practice" ||
		privateDshBetaRequested() || !dshOwned(record) || pendingLegacyDshInput(record) ||
		!validHandoff(record.id, messages.slice(0, index), marker) || messages.slice(index + 1).some(m => m.id === marker.id)) return;
	return marker.id;
}

export async function bindDshChat(classroom: Classroom, chatId: string, model: LessonSpec["model"], forkFrom?: string, legacy?: LegacyDshHandoff, privatePractice = false, desktop?: DesktopLesson) {
	const record = stores.chatStore.getChat(chatId);
	if (!record || record.id !== chatId || bindings.has(chatId) || (legacy ? !legacy.claim.isCurrent() || legacy.claim.signal.aborted : isTurnRunning(chatId))) {
		throw new Error("Chat unavailable");
	}
	if (legacy ? !legacy.isCurrent() || !!forkFrom || pendingLegacyDshInput(record) !== legacy.reservation.inputId
		: !supportsDshCourse(record, privatePractice) || pendingLegacyDshInput(record) || (privatePractice && !!forkFrom)) {
		throw new Error("Chat requires migration");
	}
	// Only explicitly selected plan titles are targets in this practice.
	const seed = record.messages[0];
	const picks = privatePractice && desktop && seed?.role === "custom" && seed.customType === "graph-context"
		? (seed.details as { propositions?: Array<{ id: string; name: string }> })?.propositions : undefined;
	const topics = Array.isArray(picks) ? picks.filter(p => typeof p?.id === "string" &&
		(p.id.startsWith("plan:") || isCourseAnswer(p.id)) && typeof p.name === "string") : [];
	const binding: Binding = {
		classroom, model, desktop, ready: false, legacyProvisioning: !!legacy,
		practice: privatePractice ? createPracticeLane(() => [...stores.graphStore.readNodes(), ...topics],
			desktop ? () => graphToolsEnabled(effectiveSettings()) : undefined,
			(snapshotId) => !!stores.chatStore.getChat(chatId)?.imageSnapshots?.[snapshotId]) : undefined,
	};
	bindings.set(chatId, binding);
	let opened = false;
	try {
		const result = legacy
			? await classroom.commitLegacy(legacy.reservation, phaseSpec(binding, chatId, hasProbeDone(record.messages)))
			: await openPhase(binding, chatId, hasProbeDone(record.messages), forkFrom ? { forkFrom } : dshOwned(record));
		opened = true;
		const current = stores.chatStore.getChat(chatId);
		if (!current || current.id !== chatId || current.createdAt !== record.createdAt || !isDeepStrictEqual(current.messages, record.messages) ||
			(legacy && !legacy.isCurrent())) {
			throw new Error("Chat changed during recovery");
		}
		const tail = current.messages.findLast(m => !isNeutralTailMarker(m));
		if (legacy) {
			if (result.receipt || result.steps.length || result.batch.questions.length || result.nativeInputs?.length) {
				throw new Error("The legacy lesson cannot use an existing DSH conversation");
			}
		} else if (!privatePractice && !privateDshBetaRequested() && tail?.role === "custom" && tail.customType === "probe-handoff") {
			// Never let a different receipt (including a native dismissal) consume the wake.
			if (result.receipt || result.batch.questions.length || result.steps.length || result.skippedOwnerId || result.nativeInputs?.length) {
				const id = pendingDshHandoff(current);
				if (!id || forkFrom || result.nativeInputs?.length) throw new Error("Unexpected DSH handoff history");
				persistLesson(chatId, current.messages, result, false, id);
				emit("record-changed", { chatId });
			}
		} else reconcileLesson(chatId, current.messages, result, privatePractice);
		if (result.failedAnswer && !privatePractice && !privateDshBetaRequested() && !turnFailure(chatId)) {
			const pending = pendingDshAnswer(current.messages);
			const { errorText, diagnostic } = recoveredAnswerFailure(result.failedAnswer);
			if (pending && pending.answerId === diagnostic.retryAnswerId && matchesAnswerReceipt(current.messages, result.failedAnswer.receipt)) {
				rememberTurnFailure(chatId, errorText, undefined, diagnostic);
			}
		}
		binding.imageInput = desktop?.imageInput ?? (privatePractice ? result.practiceImageInput : undefined);
		if (desktop && result.suspendedOwnerId) recoverCreator(chatId, result);
		binding.ready = true;
	} catch (error) {
		bindings.delete(chatId);
		if (opened && !legacy) await classroom.release(chatId);
		throw error;
	}
	return async () => {
		if (bindings.get(chatId) !== binding || !binding.ready) return;
		if (isTurnRunning(chatId)) throw new Error("Chat is running");
		binding.ready = false;
		try { await classroom.release(chatId); }
		finally { bindings.delete(chatId); }
	};
}

function failure(error: string, status: number) {
	return Response.json({ error }, { status });
}

/** Fence both the answer and this failure. A second tab may have resumed
 * the same answer and failed again while the model picker was open. */
export function checkAnswerRetry(record: ChatRecord, input: Extract<TurnInput, { type: "retry-answer" }>) {
	const expected = answerRetryInput(record.messages, turnDiagnostic(record.id));
	if (record.kind === "practice" || privateDshBetaRequested() || !expected ||
		expected.failedAt !== input.failedAt || expected.answerId !== input.answerId) {
		return failure("The saved answer or its reply has changed. Check the latest lesson.", 400);
	}
}

/** Only the dedicated, app-confirmed action gets a server-authored
 * instruction. Matching this text in ordinary chat never grants a write. */
function asLessonInput(event: TurnInput | LessonSave): TurnInput {
	return event.type === "save-markdown" ? {
		type: "text", requestId: event.requestId,
		text: "请把本课要点整理成一份新的 Markdown 笔记，保存在本课中并展示给我，不要覆盖已有笔记。",
	} : event;
}

/** Recognize an accepted user command before a second window can fork it.
 * The same text under a different ID is a legitimate separate request. */
export function replayedDshText(record: ChatRecord, event: TurnInput | LessonSave): Response | undefined {
	const input = asLessonInput(event);
	if (input.type !== "text") return;
	const id = dshTextInputId(input);
	if (!id) return;
	const saved = record.messages.find(message => message.id === id);
	if (!saved) return;
	if (saved.role !== "user" || !saved.dshInput || saved.dshSaveFor !== (event.type === "save-markdown" ? event.replyId : undefined) ||
		!isDeepStrictEqual(saved.content, nativeInlineImageContent(input.text, input.images))) {
		return failure("This text request ID is already associated with another message.", 400);
	}
	if (!isTurnRunning(record.id) && pendingLegacyDshInput(record)) return unconfirmedLegacyReply();
	return Response.json({ ok: true });
}

export function unconfirmedLegacyReply(): Response {
	return failure("DSH has not confirmed the first migrated reply. Reopen the course to check its saved result. The original history has been kept.", 503);
}

export function pendingLegacyDshInput(record: ChatRecord): string | undefined {
	const first = record.messages.findIndex(message => message.dshInput);
	if (first <= 0 || dshCourseHistoryKind({ ...record, messages: record.messages.slice(0, first) }) !== "legacy") return;
	const message = record.messages[first]!;
	if (message.role !== "user" || !message.id.startsWith("msg_dsh_")) return;
	if (!record.messages.slice(first + 1).some(message => message.role === "assistant")) return message.id;
}

export function repairLegacyDshReply(record: ChatRecord, result: LessonResult) {
	const current = stores.chatStore.getChat(record.id);
	if (!current || current.createdAt !== record.createdAt || isTurnRunning(current.id) ||
		!isDeepStrictEqual(current.messages, record.messages)) return false;
	const inputId = pendingLegacyDshInput(current);
	if (!inputId || !result.receipt || !("inputId" in result.receipt) || result.receipt.inputId !== inputId ||
		!result.steps.length || result.nativeInputs?.length || result.skippedOwnerId) return false;
	reconcileLesson(current.id, current.messages, result);
	const next = stores.chatStore.getChat(current.id);
	return !!next && next.createdAt === current.createdAt && !pendingLegacyDshInput(next);
}

/** Only a server-owned binding selects the DSH path. Never replay migrated input through another engine. */
export function handleDshChat(record: ChatRecord, event: TurnInput | LessonSave, sideContext: Pick<SideChatService, "snapshot">, view?: string, legacy?: LegacyDshHandoff,
	privateHandoff?: (course: ChatRecord) => boolean): Response | undefined {
	const chatId = record.id;
	const input = asLessonInput(event);
	const save = event.type === "save-markdown" ? event : undefined;
	if (save && (!isLessonSave(save, chatId) || legacy || view || !dshOwned(record) || record.kind === "practice")) {
		return failure("Invalid classroom note request", 400);
	}
	const binding = bindings.get(chatId);
	if (!binding && !dshOwned(record)) {
		if (process.env.LH_DSH_RUNTIME_DIR && supportsDshCourse(record)) return failure("The DSH classroom is still opening. Try again.", 409);
		return;
	}
	if (!binding?.ready) return failure("DSH classroom is unavailable", 503);
	if (legacy ? !legacy.claim.isCurrent() || legacy.claim.signal.aborted : isTurnRunning(chatId)) {
		return failure("A turn is already running for this session", 409);
	}
	const practice = binding.practice;
	const retry = input.type === "retry-answer" ? input : undefined;
	if (retry) {
		const stale = checkAnswerRetry(record, retry);
		if (stale) return stale;
		const owner = record.messages.findLastIndex(m => m.role === "assistant");
		if (binding.imageInput === "unsupported" && record.messages.slice(owner + 1).some(m =>
			m.role === "toolResult" && m.dshInput && m.content.some(block => block.type === "image"))) {
			return failure(DSH_RETRY_IMAGE_WARNING, 400);
		}
	}
	if (practice ? !isPracticeInput(input) : input.type !== "text" && input.type !== "answer" && input.type !== "steers" && !retry) {
		return failure("Unsupported classroom input", 409);
	}
	if (legacy && (input.type !== "text" || dshTextInputId(input) !== legacy.reservation.inputId || !legacy.isCurrent())) {
		return failure("The lesson changed during DSH preparation. The original history has been kept.", 503);
	}
	if (!legacy) {
		const replay = replayedDshText(record, event);
		if (replay) return replay;
		if (pendingLegacyDshInput(record)) return unconfirmedLegacyReply();
	}
	if (input.type === "steers") {
		const [marker] = input.steers;
		if (input.steers.length !== 1 || !dshOwned(record) || !validHandoff(chatId, record.messages, marker)) return failure("Unexpected classroom wake", 409);
	}
	if (save && (practice || !currentLessonReply(record.messages, save.replyId))) return failure("The classroom reply changed", 409);
	if (input.type === "text" && hasUnresolvedQuestion(record.messages)) return failure("A question is pending", 409);
	let merged: LhMessage[];
	let retest: RetestTurn | undefined;
	try {
		const id = input.type === "text" ? dshTextInputId(input) : undefined;
		if (practice && isPracticeInput(input)) assertPracticeImageInput(input, binding.imageInput, record);
		// A model may change before the first send or while a question is open.
		// Refuse before persisting an answer that would lose its image channels.
		let imageCount = input.type === "answer" ? Object.values(input.answer.images ?? {}).reduce((n, images) => n + images.length, 0)
			: input.type === "text" || input.type === "thinking" ? input.images?.length ?? 0 : 0;
		if (input.type === "answer") {
			// DSH sends sibling answers in a single message, even though the
			// editor saves them individually. Count only this pending batch.
			const owner = record.messages.findLastIndex(m => m.role === "assistant");
			for (const m of record.messages.slice(owner + 1)) {
				if (m.role === "toolResult" && m.dshInput) imageCount += m.content.filter(block => block.type === "image").length;
			}
		}
		if (imageCount > LONG_IMAGE_MAX_PARTS) {
			throw new ChatInputError("Use up to 20 images per message, including other answers in this group. Your input has been kept.");
		}
		if (!practice && imageCount && binding.imageInput === "unsupported") {
			throw new ChatInputError("The selected DSH model does not support images. Choose an image model and resend. Your input has been kept.");
		}
		const appended = retry ? [] : practice && isPracticeInput(input) ? validatePracticeInput(record, input)
			: input.type === "steers" ? input.steers : inputAppends(record, input);
		if (practice && binding.desktop && isPracticeInput(input)) retest = retestTurn(courses, stores.chatStore, record, input);
		const appends = appended.map((m, index) => {
			const isTail = index === appended.length - 1;
			if ((practice && !isTail) || input.type === "steers") return m;
			return { ...m, ...(id && m.role === "user" && isTail ? { id, ...(save && { dshSaveFor: save.replyId }) } : {}), dshInput: true as const };
		});
		merged = legacy?.messages ?? [...record.messages, ...appends];
	} catch (error) {
		if (error instanceof CourseError) return failure(error.message, error.status);
		if (error instanceof ChatInputError) return failure(error.message, 400);
		throw error;
	}
	const claim = legacy?.claim ?? claimPreparingTurn(chatId);
	if (!claim) return failure("A turn is already running for this session", 409);
	try {
		if (!legacy && !retry) stores.chatStore.saveMessages(chatId, merged, practice || save || input.type === "steers" ? { requireAtomic: true } : undefined);
		if (input.type === "steers") noteSteersDurable(chatId, merged);
		if (hasUnresolvedQuestion(merged)) {
			// In a batch the first answers settle without a teacher request.
			// Only consider this newly persisted answer, never the whole batch.
			if (!legacy && input.type === "answer" && binding.desktop?.workspace.mode === "learn") {
				try {
					const checkpoint = noteEvent(record.messages, merged.slice(record.messages.length), []);
					if (checkpoint) binding.desktop.tasks.advance(chatId, checkpoint);
				} catch { /* A note failure must not invalidate a saved answer. */ }
			}
			emit("record-changed", { chatId });
			claim.finish();
			return settledTurnResponse();
		}
	} catch {
		claim.finish();
		return failure("Your input could not be saved. Please try again.", 500);
	}

	const { classroom, model } = binding;
	const activeBinding = binding;
	let stage: "reply" | "sync" | "handoff" = "reply";
	binding.turnTitle = record.title;
	binding.linkScope = !save && input.type === "text" && binding.desktop?.workspace.mode === "create" &&
		binding.desktop.workspace.role !== "assistant" ? studyLinkScope(input.text) : undefined;
	if (view) binding.active = { view, before: record, legacy: !!legacy };
	const wire = createTurnStream();
	let cancelled = false;
	claim.handoff({
		subscribe: wire.subscribe,
		abort() {
			cancelled = true;
			void classroom.cancel(chatId).catch(() => undefined);
		},
	}, { untilSettled: true });
	const startDraft = () => {
		const draft = dshResponse({ ...model, parts: [], id: newMessageId(), timestamp: Date.now() });
		draft.stopReason = "pending";
		return draft;
	};
	let draft = startDraft();
	binding.handoff = undefined;
	let live = new DshLiveReply();
	let plan: DshLiveDraft["plan"];
	const publish = ({ content, ends, activity }: ReturnType<DshLiveReply["snapshot"]>) => {
		wire.send({ type: "message_update", message: { ...draft, content, dshLive: { ends, plan, activity } satisfies DshLiveDraft } as LhMessage });
	};
	// A native question may pause the turn before persistLesson. Put the
	// saved map at its step boundary in every replayable draft until then.
	binding.showPlan = tree => {
		if (cancelled || !claim.isCurrent()) return;
		const snapshot = live.snapshot();
		plan = { after: snapshot.content.length, data: { ...planSnapshot(tree, merged), version: tree.version } };
		publish(snapshot);
	};
	const stream = (event: StreamUpdate) => {
		if (!claim.isCurrent() || cancelled) return;
		if (event.type === "retry") {
			if (privateHandoff) wire.send({ type: "dsh_retry", waiting: event.waiting });
			return;
		}
		const content = live.apply(event);
		if (content) publish(live.snapshot(content));
	};
	async function execute() {
		wire.send({ type: "agent_start" });
		wire.send({ type: "turn_start" });
		wire.send({ type: "message_start", message: draft });
		const sideUpdates = legacy || practice || save || retry ? [] : sideConversationEntries({ messages: merged, sideChats: sideContext.snapshot(chatId) })
			.map(({ id, timestamp, content, details }) => ({ id, timestamp, content, details }));
		const prompt = save && input.type === "text" ? {
			text: input.text, inputId: merged.at(-1)?.id, saveMarkdown: { courseId: chatId, replyId: save.replyId },
		} : practice && isPracticeInput(input) ? practicePrompt(record, input, merged.at(-1)) : input.type === "text" ? {
			text: input.text, images: input.images, graphContext: legacy?.context ?? initialGraphContext(record), inputId: merged.at(-1)?.id, sideUpdates,
		} : input.type === "steers" ? { text: HANDOFF_TEXT, inputId: input.steers[0]!.id, sideUpdates } : { text: "", sideUpdates };
		const reports = !retry && !save && input.type !== "steers" ? activeBinding.desktop?.tasks.pendingReports(chatId) : undefined;
		let sharedTag: string | undefined;
		if (!retry && !save && activeBinding.desktop && input.type !== "steers") {
			let evidence = "";
			try { if (!activeBinding.linkScope) evidence = evidenceForTeacher({ ...record, messages: merged }, prompt.text); }
			catch { /* An unreadable graph must not block a lesson. */ }
			let followup: string | undefined;
			if (!practice && activeBinding.desktop.workspace.mode === "learn" && input.type === "answer") {
				followup = hasProbeDone(merged)
					? checkFollowup(merged.at(-1), pendingQuestionOf(record.messages)?.input)
					: probeFollowup(merged.at(-1));
			}
			const shared = activeBinding.linkScope ? "" : sharedTeacherContext(chatId);
			sharedTag = shared ? hashText(shared) : undefined;
			const update = sharedTag !== activeBinding.sharedTag ? shared : "";
			prompt.graphContext = [prompt.graphContext, update, evidence, reports?.text, followup, retest?.instructions].filter(Boolean).join("\n") || undefined;
		}
		practice?.begin(merged, () => !cancelled && claim?.isCurrent() === true, retest);
		// Never pass history to prompt on retry: a failed answer consumed
		// the native batch even if the bridge still has its old snapshot.
		const result = retry
			? await classroom.prompt(chatId, { text: "", retryAnswerId: retry.answerId }, stream)
			: input.type === "answer"
			? await classroom.answer(chatId, merged, stream, prompt)
			: await classroom.prompt(chatId, prompt, stream, record.messages);
		if (!claim?.isCurrent() || (practice && cancelled)) return;
		if (sharedTag) activeBinding.sharedTag = sharedTag;
		stage = "sync";
		if (retry && (!result.receipt || !("ownerId" in result.receipt) || result.receipt.answerIds.at(-1) !== retry.answerId ||
			!matchesAnswerReceipt(merged, result.receipt))) throw new Error("DSH answer receipt changed");
		if (practice) assertPrivatePracticeResult(result, prompt.inputId);
		if (legacy && (!legacy.isCurrent() || !result.receipt || !("inputId" in result.receipt) ||
			result.receipt.inputId !== legacy.reservation.inputId || !result.steps.length ||
			result.nativeInputs?.length || result.skippedOwnerId)) throw new Error("First legacy reply does not match the saved request");
		if (input.type === "steers" || retry) {
			const latest = stores.chatStore.getChat(chatId);
			if (!latest || latest.id !== chatId || latest.createdAt !== record.createdAt || bindings.get(chatId) !== activeBinding ||
				!isDeepStrictEqual(latest.messages, merged)) throw new Error("Lesson changed during DSH reply");
		}
		const { replies, snapshots } = persistLesson(chatId, merged, result, !!practice, input.type === "steers" ? input.steers[0]!.id : undefined);
		reports?.acknowledge();
		if (legacy) {
			activeBinding.legacyProvisioning = false;
			try { await classroom.finishLegacy(legacy.reservation); }
			catch { activeBinding.legacyProvisioning = true; } // The saved reply is authoritative; a later open can restore the native window.
		}
		// A queued native turn can start before the classroom receipt reaches IPC.
		if (binding?.nativeBefore) binding.nativeBefore.messages = [...merged, ...replies];
		emitSteps(snapshots);
		if (binding?.handoff && hasProbeDone(replies)) {
			stage = "handoff";
			const handoff = binding.handoff;
			binding.handoff = undefined;
			await classroom.release(chatId);
			await openPhase(binding, chatId, true, true);
			binding.legacyProvisioning = false;
			if (!claim.isCurrent() || cancelled) return;
			if (privateHandoff) {
				// The product has no background wake API or event subscription.
				// Keep the accepted request's claim and SSE stream across the switch.
				// Only the server's just-completed probe can authorize this one step.
				const current = stores.chatStore.getChat(chatId);
				if (!current || current.createdAt !== record.createdAt || bindings.get(chatId) !== activeBinding ||
					!privateHandoff(current) || handoff.id !== `steer_probe_${chatId}` || handoff.customType !== "probe-handoff" ||
					!probeHandoffOwed(current.messages) || current.messages.some(m => m.id === handoff.id)) {
					throw new Error("The private lesson changed during handoff");
				}
				const teaching = [...current.messages, handoff];
				stores.chatStore.saveMessages(chatId, teaching, { requireAtomic: true });
				draft = startDraft();
				plan = undefined;
				live = new DshLiveReply();
				wire.send({ type: "turn_start" });
				wire.send({ type: "message_start", message: draft });
				const next = await classroom.prompt(chatId, { text: HANDOFF_TEXT, sideUpdates: [] }, stream, current.messages);
				if (!claim.isCurrent() || cancelled) return;
				const latest = stores.chatStore.getChat(chatId);
				const marker = latest?.messages.at(-1);
				if (!latest || latest.createdAt !== record.createdAt || bindings.get(chatId) !== activeBinding ||
					!privateHandoff(latest) || latest.messages.length !== teaching.length || marker?.role !== "custom" ||
					marker.id !== handoff.id || marker.customType !== "probe-handoff") {
					throw new Error("The private lesson changed before the teaching reply");
				}
				const teacher = persistLesson(chatId, latest.messages, next);
				emitSteps(teacher.snapshots);
				replies.push(handoff, ...teacher.replies);
			} else void deliverJobResult(handoff);
		}
		wire.send({ type: "agent_end", messages: asAgentMessages(replies) });
		if (activeBinding.desktop && input.type !== "steers" && !save && !legacy &&
			activeBinding.desktop.workspace.mode === "learn") {
			// A successful explicit note request already enabled ongoing notes
			// and started the writer. Settling this same turn must not bill it twice.
			const startedNotes = replies.some(m => m.role === "toolResult" && m.toolName === "delegate_to_assistant" &&
				!m.isError && (m.details as { kind?: string } | undefined)?.kind === "notes");
			try {
				// Earlier siblings already settled. Only the final saved answer
				// was still waiting for its normal post-reply notes checkpoint.
				const offset = retry ? merged.findLastIndex(m => m.id === retry.answerId) : record.messages.length;
				const event = !startedNotes && (practice
					? practiceNoteEvent({ ...record, messages: [...merged, ...replies] }, merged.length, courses.read().courses[chatId]?.retestBatch?.items.length)
					: noteEvent(retry ? merged.slice(0, offset) : record.messages, merged.slice(offset), replies));
				if (event) activeBinding.desktop.tasks.advance(chatId, event);
			}
			catch { /* An unavailable note folder must not invalidate a committed lesson. */ }
		}
	}
	function emitSteps(snapshots: ReturnType<typeof stepMessages>[]) {
		for (const [i, { message, results }] of snapshots.entries()) {
			if (i > 0) wire.send({ type: "message_start", message });
			wire.send({ type: "message_end", message });
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				const tool = { toolName: block.name, toolCallId: block.id };
				const output = results.find(m => m.toolCallId === block.id) ?? questionResult();
				wire.send({ type: "tool_execution_start", ...tool, args: block.arguments });
				wire.send({ type: "tool_execution_end", ...tool, result: output, isError: false });
			}
			wire.send({ type: "turn_end", message, toolResults: results });
		}
	}
	void execute().catch(error => {
		const disconnected = error instanceof Error && error.message === "DSH classroom disconnected";
		if (disconnected || !claim.isCurrent() || cancelled) return;
		if (process.env.LH_DSH_DEBUG === "1") {
			console.error("[lh-dsh-chat] classroom turn failed", chatId, error instanceof Error ? error.stack ?? error.message : error);
		}
		const errorText = retry || input.type === "answer" ? answerFailure(error) : "DSH could not complete this turn.";
		// The accepted input has already been written. A saved request is
		// not evidence that its note or the subsequent reply was saved.
		const saved = retry || input.type === "answer" ? "answer" : input.type === "steers" ? "handoff"
			: save || input.type !== "text" ? "request" : "message";
		const diagnostic = privateDshBetaRequested() ? undefined : turnDiagnosticFor(error, model, saved, stage);
		rememberTurnFailure(chatId, errorText, undefined, diagnostic);
		wire.send({ type: "error", errorText, diagnostic });
	}).finally(() => {
		practice?.end();
		binding.active = undefined;
		binding.linkScope = undefined;
		binding.showPlan = undefined;
		binding.turnTitle = undefined;
		try {
			if (claim.isCurrent()) applyParkedDismissal(stores.chatStore, chatId);
		} catch {
			rememberTurnFailure(chatId, "Could not save the question dismissal.");
		} finally {
			wire.closeAll();
			claim.finish();
		}
	});
	return Response.json({ ok: true });
}

/** A prior receipt must never consume a partial submission for the new question set. */
function matchesAnswerReceipt(messages: readonly LhMessage[], receipt: DshAnswerReceipt) {
	const owner = messages.findLastIndex(m => m.role === "assistant");
	if (messages[owner]?.id !== receipt.ownerId || !receipt.answerIds.length) return false;
	// The native batch includes silently dismissed siblings. They have
	// their own graded result ID but no dshInput marker until a real answer.
	const grades = messages.slice(owner + 1).filter(m => !isNeutralTailMarker(m)).slice(-receipt.answerIds.length);
	return grades.length === receipt.answerIds.length && grades.every((m, i) =>
		m.role === "toolResult" && !m.isError && m.id === receipt.answerIds[i] &&
		(m.dshInput || (i < grades.length - 1 && (m.details as { dismissed?: unknown } | undefined)?.dismissed === true)));
}

function reconcileLesson(chatId: string, messages: LhMessage[], result: LessonResult, practice = false) {
	if (practice) assertPrivatePracticeResult(result);
	const { batch, receipt } = result;
	const owner = messages.findLast(m => m.role === "assistant");
	if (result.skippedOwnerId) {
		// Native input advances the whole batch. Only unresolved siblings need
		// the same dismissal the classroom would append for Esc.
		if (result.skippedOwnerId !== owner?.id && !result.nativeInputs?.length) return;
		const resolved = [...messages];
		for (let q = pendingQuestionOf(resolved); q?.messageId === result.skippedOwnerId; q = pendingQuestionOf(resolved)) {
			const question = (q.input as { question?: string } | null)?.question ?? "";
			resolved.push(...dismissAppends({ messages: resolved }, {
				type: "dismiss", toolCallId: q.toolCallId, answer: dismissedAnswer(toolQuestionKind(q.tool), question),
			}));
		}
		if (resolved.length > messages.length) {
			stores.chatStore.saveMessages(chatId, resolved);
			messages = resolved;
			emit("record-changed", { chatId });
		}
	}
	const tail = messages.findLast(m => !isNeutralTailMarker(m));
	let missing = receipt && "inputId" in receipt && tail?.dshInput && tail.id === receipt.inputId &&
		(tail.role === "user" || (practice && isPracticeMarker(tail)));
	if (!receipt && result.nativeInputs?.length && result.steps.length && !hasUnresolvedQuestion(messages)) {
		const saved = new Set(messages.map(message => message.id));
		missing = result.nativeInputs.every(input => !saved.has(input.id))
			&& result.steps.every(step => !saved.has(step.response.id));
	}
	if (receipt && "ownerId" in receipt && owner?.id === receipt.ownerId) {
		if (!matchesAnswerReceipt(messages, receipt)) {
			throw new Error("DSH answer receipt does not match stored grades");
		}
		missing = true;
	}
	if (missing) {
		const { replies } = persistLesson(chatId, messages, result, practice);
		messages = [...messages, ...replies];
		emit("record-changed", { chatId });
	}
	if (batch.questions.length) reconcileBatch(batch, messages);
	else if (hasUnresolvedQuestion(messages)) throw new Error("Question history requires reconciliation");
}

function persistLesson(chatId: string, merged: LhMessage[], result: LessonResult, practice = false, handoffId?: string) {
	if (handoffId) {
		const { batch, steps } = result;
		const last = steps.at(-1);
		if (!last || !isDeepStrictEqual(result.receipt, { inputId: handoffId }) || result.skippedOwnerId ||
			result.suspendedOwnerId || result.suspendedPractice || batch.practiceOwnerId) {
			throw new Error("DSH teaching receipt does not match the handoff");
		}
		// questionStep uses the batch's own owner, so compare it against the
		// actual committed step before reconstructing or validating the projection.
		if (batch.questions.some(q => !isDeepStrictEqual(q.owner, last.response)) ||
			!isDeepStrictEqual(batch.companions, batch.questions.length ? last.tools : [])) {
			throw new Error("DSH handoff question does not match the final step");
		}
	}
	const replies: LhMessage[] = (result.sideUpdates ?? []).map(({ id, timestamp, content, details }) => ({
		id, timestamp, content, details, role: "custom", customType: "side-question", display: false,
	}));
	const snapshots: ReturnType<typeof stepMessages>[] = [];
	for (const [index, { response: step, tools }] of result.steps.entries()) {
		for (const { id, text, images, files, timestamp, beforeStep } of result.nativeInputs ?? []) {
			if (beforeStep !== index) continue;
			replies.push({
				id, timestamp, role: "user", content: nativeInlineImageContent(text, images), dshInput: true,
				// A native host receipt, never a field accepted by the classroom composer.
				...(files?.length ? { dshNativeFiles: files.map(({ name, bytes }) => ({ name, bytes })) } : {}),
			});
		}
		const history = [...merged, ...replies];
		const snapshot = result.batch.questions[0]?.owner.id === step.id ? questionStep(result.batch, history)
			: stepMessages(step, practice ? practiceToolResults(tools) : tools, history);
		if (!snapshot.message.content.length) continue;
		snapshots.push(snapshot);
		replies.push(snapshot.message, ...snapshot.results);
	}
	const candidate = [...merged, ...replies];
	if (handoffId) {
		const ids = new Set(merged.map(m => m.id));
		for (const { response } of result.steps) {
			if (!response.id?.trim() || ids.has(response.id)) throw new Error("Duplicate DSH handoff response");
			ids.add(response.id);
		}
		if (!snapshots.length || candidate.some(m => !m.id?.trim()) || new Set(candidate.map(m => m.id)).size !== candidate.length) {
			throw new Error("Invalid DSH handoff messages");
		}
		if (result.batch.questions.length) {
			const { grades } = reconcileBatch(result.batch, candidate);
			if (grades.length) throw new Error("Unexpected grades for the DSH handoff");
		} else if (hasUnresolvedQuestion(candidate)) throw new Error("Question history requires reconciliation");
	}
	persistTurn(stores.chatStore, chatId, merged.length, asAgentMessages(candidate), false, handoffId ? { requireAtomic: true } : undefined);
	if (practice && classroomDesktop() && replies.some(m => m.role === "toolResult" && m.toolName === "conclude" && !m.isError)) {
		try {
			const saved = stores.chatStore.getChat(chatId);
			if (saved) recordRetestOutcome(courses, stores.chatStore, saved, merged.length);
		} catch {
			// The committed practice grade remains valid if the source was
			// deleted or its independent local progress file is unavailable.
			console.warn("[DSH] Could not update the original review item. The practice grade was saved.");
		}
	}
	const response = replies.find(m => m.role === "assistant");
	const usage = response && lessonUsage(result, response.id);
	if (usage) stores.chatStore.appendTurnUsage(chatId, usage);
	if (classroomDesktop()) classroomSync().publish(chatId);
	return { replies, snapshots };
}
