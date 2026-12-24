import type { DshWorkspace } from "../core/contracts/dsh-classroom.ts";
import type { TeachingFlavor, TeachingPreference, TeachingPreferences } from "../core/teaching-preferences.ts";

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
		case: "At the natural end, give the requested integrated scenario unless declined. Reuse earlier material. Assess linked decisions one card at a time, adapting to each response.",
	},
};

const phaseKeys: Record<Phase, readonly TeachingPreference[]> = {
	prober: ["assessment", "emphasis", "materials"],
	teacher: ["path", "pace", "difficulty", "emphasis", "feedback", "materials", "finale"],
	practice: ["difficulty", "emphasis", "feedback", "materials"],
};

/** Only fixed instructions in deterministic order. No per-turn facts or
 *  raw setting strings are copied to the model. */
export function teachingPreferenceSection(prefs: TeachingPreferences | undefined, phase: Phase, workspace?: DshWorkspace) {
	if (!prefs || workspace?.mode !== "learn" || workspace.role === "assistant") return "";
	const lines: string[] = [];
	for (const key of phaseKeys[phase]) {
		const value = prefs[key];
		if (value && Object.hasOwn(guidance[key], value)) lines.push((guidance[key] as Record<string, string>)[value]!);
	}
	return lines.length
		? "Study preferences, subject to the learner's current request, available tools and time:\n" + lines.join("\n")
		: "";
}

const crossContextRule =
	"Cross-context mastery rule (for declaring a weakness or concept mastered/resolved — never delay grading or concluding a single answered problem): a single correct answer or repeated correct answers in the same scenario are not enough to call a concept mastered. Require correct answers in 2 distinct scenarios — e.g. a different problem type, a changed surface context, or a new representation. A recent wrong answer or an explicit 'still confused / I don't get it' overrides prior correct answers and keeps the concept unmastered. Two distinct scenarios earn at most 'provisionally mastered / ready to confirm': ask a brief confirmation check rather than declaring permanent mastery.";

const guessCalibrateRule =
	"Guess-then-reconcile calibration: at most 1–2 times per conversation (prefer questions the learner claims to know, previously seen problem types, or review-due material), ask the learner to predict how likely they are to get it right before attempting (e.g. sure / roughly / not sure, or a rough probability). After the attempt, reconcile prediction with outcome in a short read: sure but wrong → do not lecture first; ask which step gave them that confidence to surface premature pattern-matching; unsure but right → note they can move one level up in difficulty, while still verifying on a fresh check; accurate prediction → say nothing extra and move on. Keep it natural; never turn it into a ritual on every question.";

/** Optional flavor switches (both default ON) for learn + practice in the
 *  learn workspace. Lives in the per-turn dynamic studyPreferences section:
 *  turning a switch off withdraws its paragraph on the next turn. */
export function masteryFlavorSection(
	flavor: TeachingFlavor | undefined,
	phase: Phase,
	workspace?: DshWorkspace,
): string {
	const activeLearnOrPractice = (workspace?.mode === "learn" || phase === "practice") &&
		workspace?.mode !== "create" && workspace?.role !== "assistant";
	if (!activeLearnOrPractice) return "";
	const lines: string[] = [];
	if (flavor?.crossContextMastery !== false) lines.push(crossContextRule);
	if (flavor?.guessCalibrate !== false) lines.push(guessCalibrateRule);
	return lines.length
		? "Mastery & calibration preferences (subject to the learner's explicit requests and preferences):\n" + lines.join("\n")
		: "";
}
