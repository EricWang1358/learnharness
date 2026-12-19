import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../agent/tool-execute.ts";
import type { AssistantQueue } from "./dsh-assistants.ts";
import type { AssistantKind } from "../core/dsh-workspace.ts";
import { CourseError } from "./dsh-workspaces.ts";

export const ASSISTANT_STATUS_TOOL = "query_assistant_tasks";

export function assistantStatusTool(chatId: string, queue: AssistantQueue): AgentTool<any> {
	const parameters = Type.Object({
		offset: Type.Optional(Type.Integer({ minimum: 0, description: "Use nextOffset for older tasks." })),
	}, { additionalProperties: false });
	return {
		name: ASSISTANT_STATUS_TOOL, label: "查询本课助教进度",
		description: "Check this course's assistant progress or timing on request, newest first. Read only. " +
			"elapsedMs is wall time from first start including waits and retries, not compute time. Null means unknown. Never infer runtime from chat gaps or updatedAt.",
		parameters,
		execute: serverExecute(ASSISTANT_STATUS_TOOL, parameters, ({ offset }) => queue.taskStatus(chatId, offset)),
	};
}

const DELEGATION_RULES = [
	"Handle the learner's message yourself by default. Keep answers, questions, discussion, reading and grading with you. A learner describing steps, tool use or analysis in an answer is not asking you to perform those steps.",
	"Use delegate_to_assistant only for an independent task requested by the learner. Delegate if they explicitly ask for the assistant, your role cannot perform the task (such as writing files while teaching), or doing it yourself would interrupt the lesson. Respect workspace permissions.",
	"For mixed requests, handle the classroom part yourself. When delegating, use a separate call per artifact with notes for course notes, handout for review sheets and work for other tasks. Include the goal and useful context, never hidden answers, credentials or reasoning.",
	"Once queued, continue the lesson immediately without waiting or claiming a file was saved.",
].join(" ");

export const DELEGATION_PROMPT = DELEGATION_RULES +
	" Do not generate files without the learner's request. For a missing workspace, ask the learner to bind the course first.";

export const CREATOR_DELEGATION_PROMPT = DELEGATION_RULES +
	" Create files only on request, with one exception. When exploring a concept interactively would improve teaching, proactively create one self-contained offline HTML demo yourself in the permitted workspace. Skip this for text-only, answer-only or no-file requests and suspended questions." +
	" Inline CSS and scripts, show a useful initial example and make controls give immediate feedback. After saving, point to the file panel where the learner can start the interaction.";

export function delegationTool(chatId: string, queue: AssistantQueue): AgentTool<any> {
	return {
		name: "delegate_to_assistant", label: "后台助教",
		description: "Queue a requested side task when explicitly delegated, beyond your role or disruptive to the lesson. Handle learner answers and questions yourself. Returns a task id immediately.",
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
