import type { AgentTool } from "@earendil-works/pi-agent-core";
import { classroomDesktop } from "./dsh-workspaces.ts";
import { DSH_GRAPH_TOOL } from "./dsh-graph.ts";
import { invalidInputResult } from "../agent/tool-execute.ts";
import { concludeTool, problemTool, type PracticeToolContext } from "../agent/tools/practice.ts";
import type { ChatRecord } from "../core/contracts.ts";
import type { CompletedTool, LessonPrompt, LessonResult, PracticeImageInput } from "../core/contracts/dsh-classroom.ts";
import { ChatInputError, assertNativeSubmissionTarget, inputAppends, type TurnInput } from "../core/input-events.ts";
import { activeProblemOf, pendingProblemDismissalOf, type LhMessage } from "../core/native-messages.ts";
import { dshOwned, initialGraphContext, supportsDshCourse } from "./dsh-legacy-history.ts";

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

/** No native caret, plugin job, shell, or resumed receipt can authorize a practice tool. */
export function createPracticeLane(graphNodes: NonNullable<PracticeToolContext["graphNodes"]>) {
	const gate = { problemActive: false };
	let active: { current(): boolean; terminalAction: boolean } | undefined;
	const tools = [problemTool(gate, graphNodes), concludeTool(gate)].map((tool): AgentTool<any> => ({
		...tool,
		async execute(callId, input, signal) {
			if (!active?.current() || signal?.aborted) return invalidInputResult(tool.name, ["there is no active practice turn"]);
			if (active.terminalAction) return invalidInputResult(tool.name, ["wait for the learner's next input"]);
			if (tool.name === "conclude" && input.outcome === "dismissed") {
				return invalidInputResult(tool.name, ["only the learner can dismiss a problem"]);
			}
			const turn = active;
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
		begin(messages: readonly LhMessage[], current: () => boolean) {
			gate.problemActive = activeProblemOf(messages) !== null;
			active = { current, terminalAction: false };
		},
		end() { active = undefined; },
	};
}

export function practiceToolResults(tools: CompletedTool[]): CompletedTool[] {
	return tools.map(tool => {
		if (classroomDesktop() && (tool.name === "delegate_to_assistant" || tool.name === "rename_course" || tool.name === DSH_GRAPH_TOOL)) return tool;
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
