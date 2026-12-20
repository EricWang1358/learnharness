import type { AgentTool } from "@earendil-works/pi-agent-core";
import { classroomDesktop } from "./dsh-workspaces.ts";
import { DSH_GRAPH_TOOL } from "./dsh-graph.ts";
import { ASSISTANT_STATUS_TOOL } from "./dsh-delegate.ts";
import { invalidInputResult } from "../agent/tool-execute.ts";
import { concludeTool, problemTool, type PracticeToolContext } from "../agent/tools/practice.ts";
import type { ChatRecord } from "../core/contracts.ts";
import { stripModelValueDebris } from "../core/value-debris.ts";
import type { CompletedTool, LessonPrompt, LessonResult, PracticeImageInput } from "../core/contracts/dsh-classroom.ts";
import { ChatInputError, assertNativeSubmissionTarget, inputAppends, type TurnInput } from "../core/input-events.ts";
import { activeProblemOf, pendingProblemDismissalOf, type LhMessage } from "../core/native-messages.ts";
import { dshOwned, initialGraphContext, supportsDshCourse } from "./dsh-legacy-history.ts";
import type { RetestTurn } from "./dsh-retest-practice.ts";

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

export type PracticeInput = Extract<TurnInput, { type: "text" | "thinking" | "next" }>;

export function isPracticeInput(input: TurnInput): input is PracticeInput {
	return input.type === "text" || input.type === "thinking" || input.type === "next";
}

export function validatePracticeInput(record: ChatRecord, input: PracticeInput) {
	if (record.kind !== "practice") throw new ChatInputError("Expected a practice session");
	assertNativeSubmissionTarget(record.messages, input);
	return inputAppends(record, input);
}

export function assertPracticeImageInput(input: PracticeInput, capability: PracticeImageInput | undefined) {
	if (input.type === "next" || !input.images?.length || capability === "supported") return;
	const reason = capability === "unsupported" ? "The selected DSH practice model does not support images."
		: "Image support could not be verified for the selected DSH practice model.";
	throw new ChatInputError(reason + " Your input has been kept.");
}

export function isPracticeMarker(message: LhMessage | undefined): boolean {
	return message?.role === "custom" && (message.customType === "practice-thinking" || message.customType === "practice-next");
}

/** Original native card inputs, projected as learner content, not tool calls. */
export function practicePrompt(record: ChatRecord, input: PracticeInput, tail: LhMessage | undefined): LessonPrompt {
	const text = input.type === "text" ? input.text : isPracticeMarker(tail) && tail?.role === "custom" ? tail.content : undefined;
	if (typeof text !== "string" || !tail?.dshInput) throw new Error("Missing practice input receipt");
	// Some models announce the verdict in prose and leave the card open.
	// Append only to this new model input. The saved answer, tool definitions,
	// system prompt and prior messages retain their exact cacheable prefix.
	const reminder = input.type === "thinking"
		? "\n\n[Practice] For a correct answer (even one letter or a fill-in) or an explicit request to end, call conclude before giving closing feedback. Wait for success, then pause. Otherwise keep the problem open."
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
export function createPracticeLane(graphNodes: PracticeNodes, graphEnabled?: () => boolean) {
	const gate = { problemActive: false };
	let active: { current(): boolean; terminalAction: boolean; retest?: RetestTurn } | undefined;
	const problem = problemTool(gate, graphNodes, graphEnabled
		? (statement, targets) => desktopTargets(statement, targets, graphNodes, graphEnabled) : undefined);
	problem.description += " DSH renders clickable choices. Put each labeled option (A. …, B. …) on its own line in the original order, then a blank line before any instructions. Do not assume the learner lacks buttons.";
	if (graphEnabled) problem.description += " Use target only for a clear match to a known node ID or unique exact name. Otherwise omit it. Never invent nodes.";
	const tools = [problem, concludeTool(gate)].map((tool): AgentTool<any> => ({
		...tool,
		async execute(callId, input, signal) {
			if (!active?.current() || signal?.aborted) return invalidInputResult(tool.name, ["there is no active practice turn"]);
			if (active.terminalAction) return invalidInputResult(tool.name, ["wait for the learner's next input"]);
			if (tool.name === "conclude" && input.outcome === "dismissed") {
				return invalidInputResult(tool.name, ["only the learner can dismiss a problem"]);
			}
			const turn = active;
			if (tool.name === "problem" && turn.retest) {
				if (!turn.retest.statement) return invalidInputResult(tool.name, ["No new review problem is available this turn. Answer the learner, then stop."]);
				// The model supplies its reasoning and solution. The exact text and
				// option order on the card are owned by the selected original.
				input = { ...input, statement: turn.retest.statement, target: undefined, retestMultiple: turn.retest.multiple };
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
			active = { current, terminalAction: false, retest };
		},
		end() { active = undefined; },
	};
}

export function practiceToolResults(tools: CompletedTool[]): CompletedTool[] {
	return tools.map(tool => {
		if (classroomDesktop() && ["delegate_to_assistant", "rename_course", DSH_GRAPH_TOOL, ASSISTANT_STATUS_TOOL].includes(tool.name)) return tool;
		const args = (tool.details as { practiceArgs?: unknown } | null)?.practiceArgs;
		if ((tool.name !== "problem" && tool.name !== "conclude") || !args || typeof args !== "object" || Array.isArray(args)) {
			throw new Error("Unrecognized practice tool receipt");
		}
		return { ...tool, input: args, details: null };
	});
}

export function assertPrivatePracticeResult(result: LessonResult, inputId?: string) {
	if (result.nativeInputs?.length || result.skippedOwnerId || result.sideUpdates?.length ||
		result.batch.questions.length || (result.receipt && !("inputId" in result.receipt)) ||
		(inputId && (!result.receipt || !("inputId" in result.receipt) || result.receipt.inputId !== inputId))) {
		throw new Error("Unexpected practice turn receipt");
	}
}
