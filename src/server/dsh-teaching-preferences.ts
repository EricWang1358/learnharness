import type { DshWorkspace } from "../core/contracts/dsh-classroom.ts";
import type { TeachingPreference, TeachingPreferences } from "../core/teaching-preferences.ts";

type Phase = "prober" | "teacher" | "practice";
const guidance: { [K in TeachingPreference]: Record<NonNullable<TeachingPreferences[K]>, string> } = {
	assessment: {
		quick: "Use existing evidence first. Stop probing as soon as the starting task is clear.",
		challenge: "Start near the upper edge. Raise difficulty after success. On a miss isolate the missing step and verify it with a parallel task.",
		skip: "The learner opts out of preliminary tests. For a course use probe_done once the goal is clear. State what is untested without assuming mastery.",
	},
	path: {
		core: "Take the shortest path through demonstrated blockers. Fold checks into the current task and skip optional detours.",
		transfer: "Include transfer to a contrasting context within the learner's goal. Reuse one case where possible.",
	},
	pace: {
		brisk: "Lead with the key step and a concise reason. Expand only where the learner struggles or asks.",
		guided: "Break unfamiliar reasoning into small connected steps. Explain the purpose of each before advancing.",
		example: "Teach through a concrete worked example, then name the principle and where it stops applying.",
	},
	difficulty: {
		foundation: "Begin with accessible applications of the essential skill and build on success.",
		stretch: "Aim just beyond demonstrated ability. Remove one scaffold or combine familiar steps.",
		exam: "Favor realistic exam-level problems requiring linked decisions, plausible alternatives and reasoning from evidence.",
	},
	emphasis: {
		mixed: "Vary the thinking required across questions: predict, repair, justify, compare or construct as appropriate.",
		apply: "Use concrete situations with consequential constraints. Ask the learner to make and defend a decision.",
		diagnose: "Favor finding a subtle error or counterexample, tracing its effect and proposing a correction.",
	},
	feedback: {
		brief: "Keep feedback to the result, decisive reason and any needed correction.",
		reasoning: "Address the learner's reasoning. Locate the first unsupported step and show how to check it.",
		hints: "When the learner is stuck, offer a small useful hint before a full solution unless asked directly.",
	},
	materials: {
		original: "When given exercises to work through, preserve the original questions, data, choices and order. Flag unreadable parts. Apply difficulty and focus preferences only to new items.",
		variations: "Where permitted, vary the supplied exercise by changing a meaningful constraint while testing the same skill. Identify it as a variant.",
	},
	finale: {
		recap: "At the natural end, recap concrete gains and any gaps briefly. Skip an extra final test unless requested.",
		offer: "Before closing, offer an optional integrated scenario with linked subquestions. Wait for consent and respect a decline.",
		case: "At the natural end, favor an integrated scenario using prior material. Keep shared facts together and assess linked decisions separately.",
	},
};

const phaseKeys: Record<Phase, readonly TeachingPreference[]> = {
	prober: ["assessment", "emphasis", "materials"],
	teacher: ["path", "pace", "difficulty", "emphasis", "feedback", "materials", "finale"],
	practice: ["difficulty", "emphasis", "feedback", "materials"],
};

/** Deterministic suffix only. No per-turn facts or raw setting strings enter
 *  the system prompt. Unconfigured sessions keep their exact cache prefix. */
export function teachingPreferenceSuffix(prefs: TeachingPreferences | undefined, phase: Phase, workspace?: DshWorkspace) {
	if (!prefs || workspace?.mode !== "learn" || workspace.role === "assistant") return "";
	const lines: string[] = [];
	for (const key of phaseKeys[phase]) {
		const value = prefs[key];
		if (value && Object.hasOwn(guidance[key], value)) lines.push((guidance[key] as Record<string, string>)[value]!);
	}
	return lines.length
		? "\n\nStudy preferences, subject to the learner's current request, available tools and time:\n" + lines.join("\n")
		: "";
}
