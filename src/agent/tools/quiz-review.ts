import type { AgentTool } from "@earendil-works/pi-agent-core";
import { quizCue } from "../../core/quiz-quality.ts";
import { invalidInputResult } from "../tool-execute.ts";

/** One optional rewrite per learner turn, shared across calls in a batch.
 * PI creates fresh registries per request. DSH reuses a lesson's registry. */
export class QuizReview {
	private used = false;

	reset() { this.used = false; }

	wrap(tool: AgentTool<any>): AgentTool<any> {
		if (tool.name !== "probe" && tool.name !== "quiz") return tool;
		return {
			...tool,
			execute: async (...args) => {
				const result = await tool.execute(...args);
				if (this.used || result.isError || !result.terminate) return result;
				const input = args[1];
				if (!Array.isArray(input?.options) || typeof input.question !== "string") return result;
				const cue = quizCue(input);
				if (!cue) return result;
				this.used = true;
				return invalidInputResult(tool.name, [
					cue + " Rewrite this item once. Keep the same learning target and role. " +
					"Use parallel claims, each wrong one based on a specific common mistake. Three credible options suffice. " +
					"Move reasons to explanation, then recheck the key. Return the revised tool call without discussing the draft.",
				]);
			},
		};
	}
}
