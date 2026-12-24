/**
 * THE PRACTICE TOOLS (practice sessions, owner design 2026-10-04): the
 * practice agent's interaction tools — `problem` (pose: terminates the turn;
 * the commitment rides the call's arguments, hidden from the learner UI)
 * and `conclude` (end the problem: normal result, allowing closing prose).
 * The registry also carries side tools. The gating law (owner
 * ruling): an agent cannot pose while a problem is active and cannot
 * conclude with nothing active — activeProblemOf is the single fold both
 * gates read.
 *
 * Mechanics-only descriptions (the doctrine ruling, 2026-10-04): the tool
 * descriptions carry WHAT to pass and WHAT happens — the theory, the
 * commit-before-pose law, the hint ladder all live in the system prompt
 * (prompts/practice/10-doctrine.md).
 */

import { Type, type Static } from "typebox";
import { parsePracticeOptions } from "../../core/practice-options.ts";
import { practiceProblemInputSchema, problemFigureMissing, concludeRefusal, textEndsWithOpenPrompt, isSnapshotId, type ProblemAttachment } from "../../core/practice-problems.ts";
import type { AgentTool, ToolCallHooks } from "@earendil-works/pi-agent-core";
import { resolveTargetId } from "../../core/chains.ts";
import { readTool } from "./read.ts";
import { lsTool } from "./ls.ts";
import { findTool } from "./find.ts";
import { grepTool } from "./grep.ts";
import { jobTools, type JobToolContext } from "./jobs.ts";
import { proberGraphTools, type GraphToolContext } from "./graph.ts";
import { createShowImageTool } from "./show-image.ts";
import type { ChatStore } from "../../core/ports.ts";
import { activeProblemOf, latestPracticeSubmissionText } from "../../core/native-messages.ts";
import type { LhMessage } from "../../core/native-messages.ts";
import { concludeResult, invalidInputResult, problemResult } from "../tool-execute.ts";
import { healEncodedArguments, healToolRecord } from "./heal.ts";


/** The record-reading context the gates need (the plan-tools idiom). */
export interface PracticeToolContext {
	chatId: string;
	chatStore: { getChat(id: string): { messages: LhMessage[]; kind?: string; imageSnapshots?: Record<string, unknown> } | null } & Partial<Pick<ChatStore, "saveImageSnapshot">>;
	/** The WHOLE-graph node list, read fresh per pose (owner round 9 — the
	 *  mastery-trace contract): targets validate against every proposition,
	 *  not just the session's picks, so pickless sessions and future
	 *  graph-tools poses stay valid. Absent (tests) = no validation. */
	graphNodes?: () => ReadonlyArray<Pick<import("../../core/contracts/graph.ts").GraphNode, "id" | "name">>;
	/** THE RARELY-NEEDED SET (owner round 10, 2026-10-05): the map readers
	 *  behind the SAME settings gate as the prober's (graphToolsEnabled at
	 *  the composition root); the research + pdf jobs (both keyless).
	 *  Each absent context (tests) = absent from the registry. */
	graph?: GraphToolContext;
	jobs?: JobToolContext;
}

/** TURN-SCOPED GATE STATE (the BKT incident, 2026-10-05): the gates used
 *  to read the STORED record — but the record freezes at the turn's
 *  write-ahead (persistTurn lands only at turn END), so a mid-turn
 *  conclude → pose pair could never see each other: every conclude
 *  succeeded against the stale record and every following pose died on
 *  "a problem is already active" until the model gave up ("the problem
 *  slot is stuck"). The gate seeds ONCE from the record at construction
 *  (one practiceTools per turn — chat-handler builds the agent per
 *  request, so there is no cross-turn leakage), and the executes flip
 *  this closure — the intra-turn truth the record cannot hold yet. */
export interface PracticeGate {
	problemActive: boolean;
}

/** Seed the turn's gate from the record (result-aware activeProblemOf —
 *  only a cleanly-posed problem counts). */
export function createPracticeGate(ctx: PracticeToolContext): PracticeGate {
	const record = ctx.chatStore.getChat(ctx.chatId);
	return { problemActive: record ? activeProblemOf(record.messages) !== null : false };
}

// ─── problem: the pose ───────────────────────────────────────────────────────

export const problemInputObject = practiceProblemInputSchema;

export type ProblemInput = Static<typeof problemInputObject>;

export function problemTool(
	gate: PracticeGate,
	graphNodes?: PracticeToolContext["graphNodes"],
	selectTargets?: (statement: string, targets: unknown[]) => unknown[],
	hasImageSnapshot?: (snapshotId: string) => boolean,
): AgentTool<typeof problemInputObject> {
	return {
		name: "problem",
		label: "problem",
		description:
			"Pose one practice problem. Ends the turn — the learner works in the thinking field; their thinking " +
			"traces and answer commits arrive back as labeled messages. The modelSolution rides this call's " +
			"arguments and stays hidden from the learner until you conclude (conclude shows it verbatim — the " +
			"reveal needs no new field). Only one problem may be active — conclude it before posing the next. " +
			"For a true/false (判断题) statement with no authored options, the canonical A、正确 / B、错误 pair is appended to the statement for you, so a bare A submission later unambiguously means 正确. " +
			"When the statement refers to a figure the learner must see (图中文字 / 如图所示 / as shown …), first capture the figure with show_image (for a PDF: show_image with the path, page, and crop) and pass its snapshotId in attachments — a pose about an unseen figure is refused.",
		parameters: problemInputObject,
		executionMode: "sequential",
		prepareArguments: (args: unknown) => {
			const healed = { ...(healEncodedArguments(args, problemInputObject) as Record<string, unknown>) };
			// JUDGE FALLBACK (Q109): a true/false statement with no authored options
			// gets the canonical pair appended at pose time, so the persisted
			// statement itself carries the A=正确/B=错误 mapping the grading
			// model reads — synthesized UI options alone left bare-letter
			// submissions ambiguous.
			const poseStatement = (healed as { statement?: unknown }).statement;
			if (typeof poseStatement === "string") {
				const parsedJudge = parsePracticeOptions(poseStatement);
				if (parsedJudge?.synthesized) (healed as { statement: string }).statement = poseStatement.trimEnd() + "\n" + parsedJudge.options.map((o) => o.label).join("\n");
			}
			// TARGET NORMALIZATION (owner round 9): names silently become ids —
			// the RECORD carries canonical ids (the mastery trace groups on
			// them); unresolvable strings pass through for execute to reject.
			// UNTAGGED PROBLEMS (owner round 12): an explicit empty list is
			// the model saying "no targets" — healed AWAY, so the record's
			// canonical form is tagged-or-absent, never [].
			const { target, statement } = healed as { target?: unknown; statement?: unknown };
			// Some providers fill the optional minItems array with [""].
			// Keep non-string values for schema validation and real IDs for admission.
			if (!graphNodes && !Array.isArray(target)) return healed as never;
			const supplied = Array.isArray(target) ? target.filter(t => typeof t !== "string" || t.trim() !== "") : [];
			let normalized = supplied;
			if (selectTargets && typeof statement === "string") {
				normalized = selectTargets(statement, supplied);
			} else if (graphNodes && supplied.length) {
				const list = graphNodes();
				normalized = supplied.map(t => typeof t === "string" ? (resolveTargetId(t, list) ?? t) : t);
			}
			if (!normalized.length) return { ...(healed as Record<string, unknown>), target: undefined } as never;
			if (Array.isArray(target) && normalized.length === target.length && normalized.every((t, i) => t === target[i])) return healed as never;
			return { ...(healed as Record<string, unknown>), target: normalized } as never;
		},
		execute: async (_toolCallId, input) => {
			return admitPracticeProblem(gate, input, graphNodes, "problem", hasImageSnapshot) ?? problemResult();
		},
	};
}

/** One synchronous admission for native AND plugin poses; no await can split the gate. */
export function admitPracticeProblem(
	gate: PracticeGate,
	input: { target?: string[]; statement?: string; caseMaterial?: string; attachments?: ProblemAttachment[] },
	graphNodes?: PracticeToolContext["graphNodes"],
	toolName = "problem",
	hasImageSnapshot?: (snapshotId: string) => boolean,
) {
	if (gate.problemActive) return invalidInputResult(toolName, ["a problem is already active — call conclude on it before posing the next one"]);
	if (graphNodes && input.target?.length) {
		const list = graphNodes();
		const unknown = input.target.filter(target => resolveTargetId(target, list) === null);
		if (unknown.length) return invalidInputResult(toolName, [`target ${JSON.stringify(unknown)} is not a known proposition — targets must be proposition ids from the session context; if the material is not in the map, omit target entirely`]);
	}
	// FIGURE ATTACHMENTS (the 第80题 incident): a statement that points at a
	// figure the learner must see is incomplete unless the figure actually
	// rides along — as an attachment snapshot, or inline in the statement /
	// case material. Refuse the pose (the model retries with the figure
	// captured) instead of stranding the learner with an unanswerable card.
	// Already-posed legacy poses are NOT rewritten — the dock degrades them
	// with an explicit notice instead.
	const attachments = input.attachments ?? [];
	const malformed = attachments.filter(a => !isSnapshotId(a?.snapshotId));
	if (malformed.length) return invalidInputResult(toolName, ["attachments[].snapshotId must be a 64-char hex snapshot id returned by show_image — capture the figure with show_image first, then pass its snapshotId"]);
	if (hasImageSnapshot) {
		const missing = attachments.filter(a => !hasImageSnapshot(a.snapshotId));
		if (missing.length) return invalidInputResult(toolName, [`attachment snapshot(s) ${missing.map(a => a.snapshotId.slice(0, 8) + "…").join(", ")} do not exist in this session — capture the figure with show_image in this session first, then pass its snapshotId`]);
	}
	if (typeof input.statement === "string" && problemFigureMissing(input.statement, [input.caseMaterial], attachments)) {
		return invalidInputResult(toolName, ["the statement refers to a figure (图中/如图/as shown …) but no figure is attached — capture the actual figure with show_image (for a PDF: show_image with the PDF path, page, and crop) and pass its snapshotId in attachments, or put the figure inline in the statement. Never pose a question about a figure the learner cannot see."]);
	}
	gate.problemActive = true;
	return undefined;
}

// ─── conclude: the end of a problem ──────────────────────────────────────────

export const concludeInputObject = Type.Object({
	outcome: Type.Union(
		[
			Type.Literal("solved"),
			Type.Literal("solvedWithHints"),
			Type.Literal("movedOn"),
			Type.Literal("surrendered"),
			Type.Literal("dismissed"),
		],
		{ description: "REQUIRED — the outcome: solved, solvedWithHints, movedOn, or surrendered — bare words, no quotes (dismissed is synthesized, never yours)." },
	),
	verdict: Type.String({
		description: "REQUIRED — the plain-language verdict: what was credited, where it broke. On a wrong answer: localize the break, do NOT give the correction.",
	}),
	rung: Type.Union(
		[Type.Literal("R0"), Type.Literal("R1"), Type.Literal("R2"), Type.Literal("R3"), Type.Literal("R4"), Type.Literal("R5"), Type.Null()],
		{ description: "REQUIRED — the hint-ladder rung the problem needed: R0 through R5, or null = no hint was given (bare, no quotes)." },
	),
	missClass: Type.Union(
		[
			Type.Literal("cue"),
			Type.Literal("discrimination"),
			Type.Literal("execution"),
			Type.Literal("careless"),
			Type.Literal("structural"),
			Type.Null(),
		],
		{ description: "REQUIRED — the miss classification: cue, discrimination, execution, careless, or structural — or null = no miss (bare, no quotes)." },
	),
	retest: Type.Boolean({ description: "REQUIRED — true marks the problem for a fresh-surface retest before the session ends." }),
});

export type ConcludeInput = Static<typeof concludeInputObject>;

export function concludeTool(gate: PracticeGate, latestCommitment?: () => string | undefined): AgentTool<typeof concludeInputObject> {
	return {
		name: "conclude",
		label: "conclude",
		description:
			"Conclude the active problem: records the outcome + verdict, reveals the committed solution, and frees " +
			"the learner's composer. After the result, say your closing words about the learner's work if useful, then " +
			"END YOUR TURN — no further tool calls. The next problem is NEVER posed here: it waits for the learner's " +
			"explicit go-ahead (a *Next problem* message, or their own words asking for the next one). Between problems, " +
			"answer their questions about the concluded one. Nothing may conclude unless a problem is active. " +
			"STRICT GATE: never conclude while the learner's latest submission still asks questions (especially definitional ones), with no submission at all, or in the same reply where you put a question to the learner — teach first, keep the problem open, and conclude only after a later submission that answers (or their explicit request to end).",
		parameters: concludeInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, concludeInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			if (!gate.problemActive) {
				return invalidInputResult("conclude", ["no active problem to conclude — pose one first"]);
			}
			const refusal = latestCommitment ? concludeRefusal(latestCommitment(), input.outcome) : undefined;
			if (refusal) return invalidInputResult("conclude", [refusal]);
			gate.problemActive = false;
			return concludeResult();
		},
	};
}

/** The practice toolset (the practice agent's whole registry). */
/** Same-reply guard (Q97 incident): refuse a conclude issued in the very
 *  assistant reply whose last learner-facing text puts an open prompt to
 *  the learner (a trailing question, or "now summarize/answer"). The
 *  problem stays open; the learner answers, and a later turn may conclude.
 *  Capped like the narration guard so a determined loop fails open. */
export function makePracticeConcludeGuard(): ToolCallHooks {
	let blocked = 0;
	return {
		beforeToolCall: async ({ assistantMessage, toolCall }) => {
			if (toolCall.name !== "conclude" || blocked >= 2) return undefined;
			const idx = assistantMessage.content.findIndex((b) => b.type === "toolCall" && b.id === toolCall.id);
			const texts = assistantMessage.content.slice(0, idx < 0 ? undefined : idx)
				.flatMap((b) => b.type === "text" && b.text.trim() ? [b.text.trim()] : []);
			const last = texts.at(-1);
			if (!last || !textEndsWithOpenPrompt(last)) return undefined;
			blocked++;
			return {
				block: true,
				reason: "You just put a question/prompt to the learner in this same reply — concluding now would close the problem before they can answer it. Do not conclude this turn: end your turn and wait for their answer. Conclude only on a later turn, after they commit an answer (or explicitly ask to end it).",
			};
		},
	};
}

export function practiceTools(ctx: PracticeToolContext, gate: PracticeGate = createPracticeGate(ctx)): Record<string, AgentTool<any>> {
	// ONE gate per turn, shared by native/plugin poses and conclude.
	// THE RARELY-NEEDED SET (owner round 10): read/ls/find/grep over the
	// learner's files (always — the same read-only set the teacher and
	// prober carry), show_image when the snapshot port is present, the
	// research + pdf jobs (available without search keys; demo/visual stay
	// teach-only), and the prober's map readers when the settings gate opened. None are
	// toggle-filtered: problem/conclude are the session; these are
	// exceptions the doctrine says to reach for rarely.
	const jobs = ctx.jobs ? jobTools(ctx.jobs) : null;
	// healToolRecord (owner, 2026-10-09 — the whitehead generalization):
	// the standard argument heal over the WHOLE registry. problem/conclude
	// keep their own (target-normalizing) prepareArguments as the composed
	// inner pass; the double heal is idempotent by construction.
	return healToolRecord({
		problem: problemTool(gate, ctx.graphNodes, undefined, (snapshotId) => !!ctx.chatStore.getChat(ctx.chatId)?.imageSnapshots?.[snapshotId]),
		conclude: concludeTool(gate, () => {
			const record = ctx.chatStore.getChat(ctx.chatId);
			if (!record) return undefined;
			const active = activeProblemOf(record.messages);
			return active ? latestPracticeSubmissionText(record.messages, active.toolCallId) : undefined;
		}),
		read: readTool,
		ls: lsTool,
		find: findTool,
		grep: grepTool,
		...(jobs?.research ? { research: jobs.research } : {}),
		...(jobs ? { pdf: jobs.pdf! } : {}),
		...(ctx.graph ? proberGraphTools(ctx.graph) : {}),
		...(ctx.chatStore?.saveImageSnapshot
			? { show_image: createShowImageTool({ chatId: ctx.chatId, chatStore: { saveImageSnapshot: ctx.chatStore.saveImageSnapshot.bind(ctx.chatStore) }, canAnnotate: false }) }
			: {}),
	});
}
