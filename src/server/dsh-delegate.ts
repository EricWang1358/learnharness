import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AssistantQueue } from "./dsh-assistants.ts";
import type { AssistantKind } from "../core/dsh-workspace.ts";
import { CourseError } from "./dsh-workspaces.ts";

export const DELEGATION_PROMPT = [
	"Use delegate_to_assistant for requested notes (notes), review sheets (handout), and parallel deliverables (work).",
	"Delegate separately when two artifacts are requested. Include the goal and useful context, never hidden answers, credentials or reasoning.",
	"If the user also asks you to teach, read source material or assess a problem, handle that classroom work yourself and delegate only the requested artifact.",
	"The assistant works in the background. Once queued, continue the lesson immediately; do not wait or claim a file was saved.",
	"Do not generate files without the learner's request. For a missing workspace, ask the learner to bind the course first.",
].join(" ");

export function delegationTool(chatId: string, queue: AssistantQueue): AgentTool<any> {
	return {
		name: "delegate_to_assistant", label: "后台助教",
		description: "Queue a requested deliverable for the course assistant without interrupting the lesson. Returns a task id immediately.",
		parameters: Type.Object({
			kind: Type.Union([Type.Literal("notes"), Type.Literal("handout"), Type.Literal("work")]),
			request: Type.String({ minLength: 1, maxLength: 8000 }),
		}, { additionalProperties: false }),
		async execute(_id, input: { kind: AssistantKind; request: string }, signal) {
			signal?.throwIfAborted();
			try {
				const taskId = queue.add(chatId, input.kind, input.request);
				return { content: [{ type: "text", text: "已交给后台助教，任务 " + taskId + "。继续上课，不要等待。" }],
					details: { ok: true, taskId, kind: input.kind } };
			} catch (err) {
				return { content: [{ type: "text", text: err instanceof CourseError ? err.message : "无法创建助教任务。" }],
					details: { ok: false } };
			}
		},
	};
}
