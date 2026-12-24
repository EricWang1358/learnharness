import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { classroomDesktop } from "./dsh-workspaces.ts";
import { DSH_GRAPH_TOOL } from "./dsh-graph.ts";
import { KNOWLEDGE_LINK_TOOL } from "../core/knowledge-links.ts";
import { ASSISTANT_STATUS_TOOL } from "./dsh-delegate.ts";
import { invalidInputResult } from "../agent/tool-execute.ts";
import { concludeTool, problemTool, type PracticeToolContext } from "../agent/tools/practice.ts";
import type { ChatRecord } from "../core/contracts.ts";
import { stripModelValueDebris } from "../core/value-debris.ts";
import type { CompletedTool, LessonPrompt, LessonResult, PracticeImageInput } from "../core/contracts/dsh-classroom.ts";
import { ChatInputError, assertNativeSubmissionTarget, inputAppends, type TurnInput } from "../core/input-events.ts";
import { activeProblemOf, activeProblemOccurrenceOf, latestPracticeSubmissionText, newMessageId, pendingProblemDismissalOf, practiceSubmissionOf, type LhMessage } from "../core/native-messages.ts";
import { samePluginQuestionOccurrence } from "../core/plugin-questions.ts";
import { dshOwned, initialGraphContext, supportsDshCourse } from "./dsh-legacy-history.ts";
import type { RetestTurn } from "./dsh-retest-practice.ts";
import { normalizeJudgeAnswer, withJudgeOptionLines } from "../core/practice-options.ts";
import { previousMaterial, withCaseMaterial } from "./dsh-case.ts";
import { markLessonComplete } from "./dsh-note-events.ts";

export const PREVIOUS_PRACTICE_READ_ONLY = "This previous practice session is read-only. Start a new practice session to continue.";

export function privatePracticeRequired(record: ChatRecord) {
	// A marked product server must not fall through if setup is incomplete.
	// Nor may an already-owned private exercise be continued through Pi.
	return record.kind === "practice" && (process.env.LH_TAURI_SERVICE_BRIDGE === "1" || dshOwned(record) ||
		(classroomDesktop() && supportsDshCourse(record, true)));
}

export function previousPracticeReadOnly(record: ChatRecord) {
	return privatePracticeRequired(record) && !supportsDshCourse(record, true);
}

export type PracticeInput = Extract<TurnInput, { type: "text" | "thinking" | "next" | "resume-grading" }>;

export function isPracticeInput(input: TurnInput): input is PracticeInput {
	return input.type === "text" || input.type === "thinking" || input.type === "next" || input.type === "resume-grading";
}

/** Check before opening a model and again against the current record
 * after opening. An older tab cannot grade another answer or card. */
function gradingTarget(record: ChatRecord, input: Extract<PracticeInput, { type: "resume-grading" }>) {
	const pose = activeProblemOccurrenceOf(record.messages);
	const saved = pose && samePluginQuestionOccurrence(pose, input.occurrence) && practiceSubmissionOf(record.messages, pose);
	if (!saved || saved.afterId !== input.afterId) throw new ChatInputError("The practice submission has changed. Check the latest question.");
	return saved;
}

export function validatePracticeInput(record: ChatRecord, input: PracticeInput) {
	if (record.kind !== "practice") throw new ChatInputError("Expected a practice session");
	if (input.type === "resume-grading") {
		const { answer } = gradingTarget(record, input);
		return [{
			id: newMessageId(), role: "custom", customType: "practice-grade", display: false, timestamp: Date.now(),
			content: "[Practice] The learner requested a review of their last saved submission to this problem. This is not a new answer or a request to end.",
			details: { problemCallId: input.occurrence.toolCallId, answerId: answer.id },
		} satisfies LhMessage];
	}
	if (input.type === "thinking") {
		// Server-side backstop: even a stale renderer or direct API caller that
		// submits a bare "A"/"B"/"对"/"T" on a judge pose gets explicit wording
		// in both the persisted card and the prompt DSH sends to the model.
		const active = activeProblemOf(record.messages);
		const rawStatement = active && active.toolCallId === input.problemCallId &&
			active.input && typeof active.input === "object" &&
			typeof (active.input as { statement?: unknown }).statement === "string"
			? (active.input as { statement: string }).statement : undefined;
		if (rawStatement !== undefined) {
			const text = normalizeJudgeAnswer(withJudgeOptionLines(rawStatement), input.text);
			if (text !== input.text) input = { ...input, text };
		}
	}
	assertNativeSubmissionTarget(record.messages, input);
	return inputAppends(record, input);
}

export function assertPracticeImageInput(input: PracticeInput, capability: PracticeImageInput | undefined, record?: ChatRecord) {
	if (input.type === "next" || capability === "supported") return;
	if (input.type === "resume-grading") {
		if (!record) throw new ChatInputError("A saved practice submission is required.");
		if (!gradingTarget(record, input).images?.length) return;
	} else if (!input.images?.length) return;
	const reason = capability === "unsupported" ? "The selected DSH practice model does not support images."
		: "Image support could not be verified for the selected DSH practice model.";
	throw new ChatInputError(reason + " Your input has been kept.");
}

export function isPracticeMarker(message: LhMessage | undefined): boolean {
	return message?.role === "custom" && (message.customType === "practice-thinking" || message.customType === "practice-grade" || message.customType === "practice-next");
}

/** Original native card inputs, projected as learner content, not tool calls. */
export function practicePrompt(record: ChatRecord, input: PracticeInput, tail: LhMessage | undefined): LessonPrompt {
	const text = input.type === "text" ? input.text : isPracticeMarker(tail) && tail?.role === "custom" ? tail.content : undefined;
	if (typeof text !== "string" || !tail?.dshInput) throw new Error("Missing practice input receipt");
	if (input.type === "resume-grading") {
		const saved = gradingTarget(record, input);
		// With no completed reply the previous turn may never have reached
		// DSH. Reattach only that saved work, without duplicating it on disk.
		const replay = saved.delivered ? "" : "\n\n" + saved.answer.content;
		return {
			text: text + replay + "\n\n[Practice] No result was recorded. Recheck the saved submission against the actual givens, including valid objections to the key. If correct, call conclude now and wait for success before closing. Use solvedWithHints after help, solved for independent success. This review is never a skip. For a hint request, unfinished work or a retry keep the card open. Do not pose a new problem.",
			images: saved.delivered ? undefined : saved.images, inputId: tail.id,
		};
	}
	// Some models announce the verdict in prose and leave the card open.
	// Append only to this new model input. The saved answer, tool definitions,
	// system prompt and prior messages retain their exact cacheable prefix.
	const reminder = input.type === "thinking"
		? "\n\n[Practice] Verify the actual answer, even a letter or fill-in. If correct, call conclude (solved, or solvedWithHints after help) before feedback, even when asked to wrap up. A final answer is not a skip. Conclude unfinished work only if explicitly abandoned. Keep hints and retries open. No new problem this turn."
		: input.type === "next" && previousMaterial(record.messages)
			? "\n\n[Practice] If continuing a linked case, reuse caseMaterial via @previous and pose only the next part. Otherwise omit caseMaterial."
			: "";
	const dismissal = pendingProblemDismissalOf(record.messages) ? "[Session state] The learner dismissed the previous practice problem.\n\n" : "";
	return {
		text: dismissal + text + reminder,
		images: input.type === "next" ? undefined : input.images,
		graphContext: initialGraphContext(record),
		inputId: tail.id,
	};
}

type PracticeNodes = NonNullable<PracticeToolContext["graphNodes"]>;

// Only explicit handles can affect mastery. Never mine the answers, solution,
// or arbitrary keywords in a question. A repeated name cannot identify a node.
function desktopTargets(statement: string, targets: unknown[], graphNodes: PracticeNodes, enabled: () => boolean) {
	const header = !targets.length && enabled() && statement.trimStart().split(/\r?\n/, 1)[0];
	const topic = header && /^(?:#{1,6}\s+)?(?:【|\*\*)?(?:知识点|考点|topic|concept)\s*[:：]\s*(.+?)(?:】|\*\*)?\s*$/i.exec(header)?.[1];
	if (!targets.length && !topic) return targets;
	// The graph ledger can repeat an ID. As in getGraph, the first
	// occurrence defines its name, later lines only add evidence.
	const ids = new Set<string>();
	const byName = new Map<string, string | null>();
	for (const node of graphNodes()) {
		if (ids.has(node.id)) continue;
		ids.add(node.id);
		const name = stripModelValueDebris(node.name).toLowerCase();
		byName.set(name, byName.has(name) ? null : node.id);
	}
	const selected: unknown[] = [];
	for (const value of topic ? [topic] : targets) {
		if (typeof value !== "string") { selected.push(value); continue; }
		const key = stripModelValueDebris(value);
		if (!key) continue;
		const id = ids.has(key) ? key : byName.get(key.toLowerCase());
		if (id) selected.push(id);
		else if (id === undefined && !topic) selected.push(value); // explicit unknown IDs still fail admission
	}
	return selected;
}

/** No native caret, plugin job, shell, or resumed receipt can authorize a practice tool. */
export function createPracticeLane(graphNodes: PracticeNodes, graphEnabled?: () => boolean, hasImageSnapshot?: (snapshotId: string) => boolean) {
	const gate = { problemActive: false };
	let active: { current(): boolean; terminalAction: boolean; retest?: RetestTurn; messages: readonly LhMessage[] } | undefined;
	const problem = withCaseMaterial(problemTool(gate, graphNodes, graphEnabled
		? (statement, targets) => desktopTargets(statement, targets, graphNodes, graphEnabled) : undefined, hasImageSnapshot), () => active?.messages ?? []);
	problem.description += " Verify all givens needed to solve this part are visible. DSH renders clickable choices. Put each labeled option (A. …, B. …) on its own line in the original order, then a blank line before any instructions. Do not assume the learner lacks buttons.";
	if (graphEnabled) problem.description += " Use target only for a clear match to a known node ID or unique exact name. Otherwise omit it. Never invent nodes.";
	const finish = concludeTool(gate, () => {
		const msgs = active?.messages ?? [];
		const act = activeProblemOf(msgs);
		return act ? latestPracticeSubmissionText(msgs, act.toolCallId) : undefined;
	});
	// A teacher-authored set has no fixed length. Record its boundary with
	// the grade, without making a second model call. A selected review batch
	// has an authoritative length of its own.
	const conclude = graphEnabled ? {
		...finish,
		parameters: { ...finish.parameters, properties: {
			...finish.parameters.properties,
			outcome: {
				...finish.parameters.properties.outcome,
				description: "Grade this part independently of ending the set. Correct: solved without help, solvedWithHints after help. movedOn only for an explicit skip without a solution, surrendered if given up unresolved. Never emit dismissed.",
			},
			endsSet: Type.Optional(Type.Boolean({ description: "True if this is the final grade of the whole requested set. A correct final answer is still solved or solvedWithHints. Omit between problems." })),
		} },
	} : finish;
	const tools = [problem, conclude].map((tool): AgentTool<any> => ({
		...tool,
		async execute(callId, input, signal) {
			if (!active?.current() || signal?.aborted) return invalidInputResult(tool.name, ["there is no active practice turn"]);
			if (active.terminalAction) return invalidInputResult(tool.name, ["wait for the learner's next input"]);
			if (tool.name === "conclude" && input.outcome === "dismissed") {
				return invalidInputResult(tool.name, ["only the learner can dismiss a problem"]);
			}
			const turn = active;
			const tail = turn.messages.at(-1);
			if (tool.name === "conclude" && tail?.role === "custom" && tail.customType === "practice-grade" &&
				(input.outcome === "movedOn" || input.outcome === "surrendered")) {
				return invalidInputResult(tool.name, ["Resuming grading does not authorize skipping or surrender. Only record a supported success. Otherwise explain what is missing and leave the card open."]);
			}
			if (tool.name === "conclude" && turn.retest && input.endsSet !== undefined) {
				input = { ...input };
				delete input.endsSet;
			}
			if (tool.name === "problem" && turn.retest) {
				if (!turn.retest.statement) return invalidInputResult(tool.name, ["No new review problem is available this turn. Answer the learner, then stop."]);
				// The model supplies its reasoning and solution. The exact text and
				// option order on the card are owned by the selected original.
				input = { ...input, statement: turn.retest.statement, target: undefined, retestMultiple: turn.retest.multiple };
				if (turn.retest.attachments) input.attachments = turn.retest.attachments;
				else delete input.attachments;
				// The original already includes its own context, exclusively.
				delete input.caseMaterial;
			}
			if (tool.name === "problem" && typeof input.statement === "string") {
				// Normalize the exact object carried in practiceArgs (the persisted card's
				// statement), because DSH skips prepareArguments.
				input = { ...input, statement: withJudgeOptionLines(input.statement) };
			}
			turn.terminalAction = true;
			try {
				const result = await tool.execute(callId, input, signal);
				if (result.isError) {
					turn.terminalAction = false;
					return result;
				}
				// DSH's log preserves raw calls. The classroom's committed card
				// carries the arguments normalized/validated by its tool instead.
				return { ...result, details: { practiceArgs: input } };
			} catch (error) {
				turn.terminalAction = false;
				throw error;
			}
		},
	}));
	return {
		tools,
		begin(messages: readonly LhMessage[], current: () => boolean, retest?: RetestTurn) {
			gate.problemActive = activeProblemOf(messages) !== null;
			active = { current, terminalAction: false, retest, messages };
		},
		end() { active = undefined; },
	};
}

export function practiceToolResults(tools: CompletedTool[]): CompletedTool[] {
	return tools.map(tool => {
		if (classroomDesktop() && ["delegate_to_assistant", "rename_course", DSH_GRAPH_TOOL, KNOWLEDGE_LINK_TOOL, ASSISTANT_STATUS_TOOL, markLessonComplete.name].includes(tool.name)) return tool;
		const args = (tool.details as { practiceArgs?: unknown } | null)?.practiceArgs;
		if ((tool.name !== "problem" && tool.name !== "conclude") || !args || typeof args !== "object" || Array.isArray(args)) {
			throw new Error("Unrecognized practice tool receipt");
		}
		return { ...tool, input: { ...args, ...(tool.name === "problem" && typeof (args as { statement?: unknown }).statement === "string" ? { statement: withJudgeOptionLines((args as { statement: string }).statement) } : {}) }, details: null };
	});
}

export function assertPrivatePracticeResult(result: LessonResult, inputId?: string) {
	if (result.nativeInputs?.length || result.skippedOwnerId || result.sideUpdates?.length ||
		result.batch.questions.length || (result.receipt && !("inputId" in result.receipt)) ||
		(inputId && (!result.receipt || !("inputId" in result.receipt) || result.receipt.inputId !== inputId))) {
		throw new Error("Unexpected practice turn receipt");
	}
}
