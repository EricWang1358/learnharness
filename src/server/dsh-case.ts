import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { invalidInputResult } from "../agent/tool-execute.ts";
import { readContentSpans } from "../core/content-reader.ts";
import { PRACTICE_PROBLEM_TOOL, type LhMessage } from "../core/native-messages.ts";
import { QUESTION_TOOLS } from "../core/pending.ts";
import { caseMaterialOf, PREVIOUS_CASE_MATERIAL } from "../core/question-core.ts";

const cards = new Set<string>([PRACTICE_PROBLEM_TOOL, ...QUESTION_TOOLS]);

/** Use the latest committed card of this course, irrespective of its format.
 * An ordinary card ends the case. Never search older material, tool outputs,
 * a solution or the learner's answer for a plausible alternative. */
export function previousMaterial(messages: readonly LhMessage[]) {
	for (let i = messages.length - 1; i >= 0; i--) {
		const owner = messages[i]!;
		if (owner.role !== "assistant" || owner.stopReason === "error" || owner.stopReason === "aborted") continue;
		const card = owner.content.findLast(part => part.type === "toolCall" && cards.has(part.name));
		if (card?.type !== "toolCall") continue;
		if (owner.api !== "dsh" || card.name === "ask_user_question" || card.argumentsError) return;
		return caseMaterialOf(card.arguments);
	}
}

function reusesMaterial(input: unknown) {
	const value = (input as { caseMaterial?: unknown } | null)?.caseMaterial;
	return typeof value === "string" && value.trim() === PREVIOUS_CASE_MATERIAL;
}

/** Flash sometimes sends both sections in statement. Accept only an explicit
 * shared heading at the start followed by a first-part heading in prose.
 * Slice the original, never a Markdown reserialization. The retest lane still
 * replaces this prepared input with the exact selected original afterwards. */
function separatePracticeMaterial(input: unknown) {
	if (!input || typeof input !== "object" || !("statement" in input)) return input;
	const { statement } = input;
	if (typeof statement !== "string" || !/公共题干|共用材料/u.test(statement)) return input;
	if ("caseMaterial" in input && input.caseMaterial !== undefined &&
		(typeof input.caseMaterial !== "string" || input.caseMaterial.trim())) return input;
	const visible = readContentSpans(statement).map(span => span.kind === "prose" ? span.raw : "\uFFFC".repeat(span.raw.length)).join("");
	const headings = /^ {0,3}(?:#{1,6}[ \t]+)?(?:\*\*|__|【)?(公共题干|共用材料|第[ \t]*[1１一][ \t]*小?问)(?:[：:]?(?:\*\*|__|】)|(?=[ \t]*(?:[：:（(]|$)))[ \t]*[：:]?/gmu;
	const [shared, part] = visible.matchAll(headings);
	if (!shared || !part || shared[1]!.startsWith("第") || !part[1]!.startsWith("第") || visible.slice(0, shared.index).trim()) return input;
	if (!statement.slice(shared.index + shared[0].length, part.index).trim() || !statement.slice(part.index + part[0].length).trim()) return input;
	return { ...input, caseMaterial: statement.slice(0, part.index), statement: statement.slice(part.index) };
}

/** Scope the optional wire field to DSH. No change to the Pi/plugin schemas
 * or to grading. Resolve only on the classroom copy, not in model replay. */
export function withCaseMaterial(tool: AgentTool<any>, history: () => readonly LhMessage[], writtenTool?: string): AgentTool<any> {
	const field = tool.name === PRACTICE_PROBLEM_TOOL ? "statement" : "question";
	const caseMaterial = Type.Optional(Type.String({
		description: "Required for a generated multi-part case. This stays above the question. Include all shared Markdown, code and data here on the first part. Reuse with @previous. Omit for standalone tasks.",
	}));
	const properties = { caseMaterial, ...tool.parameters.properties };
	if (properties.details) {
		properties.details = { ...properties.details, description: "Optional givens or response format. Visible before the attempt. Do not give hints, the rule being tested or solution steps here." };
	}
	if (tool.name === "probe" || tool.name === "quiz") {
		// The choice tool cannot collect required written work. Mention a
		// free-response alternative only when this phase actually offers it.
		properties.question = {
			...properties.question,
			description: "Ask for a decision fully answered by selecting options. Keep choices in options only. " +
				(writtenTool ? `For a trace, filled table, implementation or written derivation use ${writtenTool} instead.`
					: "If assessing a procedure, ask which complete result follows."),
		};
		properties.options = {
			...properties.options,
			description: "Solve the final version of the question first. Include the exact result. Test every option against every condition. " +
				properties.options.description,
		};
	} else if (tool.name === "explain" || tool.name === "recall") {
		properties.question = { ...properties.question, description: "The current task. Put any shared passage or code in caseMaterial." };
	} else if (tool.name === PRACTICE_PROBLEM_TOOL) {
		properties.statement = {
			...properties.statement,
			description: "Only the current task (Markdown + LaTeX). Keep shared material in caseMaterial. Do not announce the target proposition.",
		};
	}
	return {
		...tool,
		description: (writtenTool ? `Selection only. For work the learner must produce, call ${writtenTool}. ` : "") +
			`For a generated case, include these fields alongside the required arguments: {"caseMaterial":"<shared givens>","${field}":"<first part only>"}. ` +
			"One graded part per call. Give its solution only. Do not bundle a list of later questions. " + tool.description,
		parameters: { ...tool.parameters, properties },
		prepareArguments(args) {
			const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
			return tool.name === PRACTICE_PROBLEM_TOOL ? separatePracticeMaterial(prepared) : prepared;
		},
		async execute(callId, input, signal, onUpdate) {
			if (reusesMaterial(input) && !previousMaterial(history())) {
				return invalidInputResult(tool.name, ["No shared passage on the previous card. Retry this part with the actual Markdown in caseMaterial instead of @previous."]);
			}
			return tool.execute(callId, input, signal, onUpdate);
		},
	};
}

/** Replay uses the same history prefix as the original projection, including
 * after a restart. The native call and its original arguments stay untouched. */
export function resolveCaseMaterial(message: LhMessage, history: readonly LhMessage[]) {
	if (message.role !== "assistant") return;
	for (const part of message.content) {
		if (part.type !== "toolCall" || !cards.has(part.name) || part.name === "ask_user_question" || !reusesMaterial(part.arguments)) continue;
		const caseMaterial = previousMaterial(history);
		if (caseMaterial) part.arguments = { ...part.arguments, caseMaterial };
	}
}
