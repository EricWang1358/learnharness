import { isDeepStrictEqual } from "node:util";
import { composeInstructions } from "../agent/teacher-agent.ts";
import { questionResult } from "../agent/tool-execute.ts";
import { probeQuizTool, probeExplainTool, quizMechanics } from "../agent/tools.ts";
import { withArgumentHeal } from "../agent/tools/heal.ts";
import type { ChatRecord } from "../core/contracts.ts";
import type { LessonSpec, StreamUpdate } from "../core/contracts/dsh-classroom.ts";
import { emit } from "../core/events.ts";
import { ChatInputError, inputAppends, type TurnInput } from "../core/input-events.ts";
import { asAgentMessages, hasUnresolvedQuestion, newMessageId, type LhMessage } from "../core/native-messages.ts";
import type { startClassroom } from "./dsh-classroom.ts";
import { dshResponse, questionForHistory } from "./dsh-questions.ts";
import { createTurnStream } from "./pi/ui-stream.ts";
import { effectiveSettings, stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { claimPreparingTurn } from "./turn-preparation.ts";
import { rememberTurnFailure, settledTurnResponse } from "./turn-runs.ts";
import { persistTurn } from "./turn-service.ts";

type Classroom = ReturnType<typeof startClassroom>;
interface Binding {
	classroom: Classroom;
	model: LessonSpec["model"];
	ready: boolean;
}

// Route bundles share one process. An opening or closing session still owns its chat.
const registry = globalThis as typeof globalThis & { __lhDshChats?: Map<string, Binding> };
const bindings = registry.__lhDshChats ??= new Map<string, Binding>();
const owned = (record: ChatRecord) => record.messages.some(message => message.dshInput);

export async function bindDshChat(classroom: Classroom, chatId: string, model: LessonSpec["model"]) {
	const record = stores.chatStore.getChat(chatId);
	if (!record || bindings.has(chatId) || isTurnRunning(chatId)) throw new Error("Chat unavailable");
	if (record.kind === "practice" || (record.messages.length && !owned(record))) throw new Error("Chat requires migration");
	const binding = { classroom, model, ready: false };
	bindings.set(chatId, binding);
	let opened = false;
	try {
		const { agent } = effectiveSettings();
		const probe = quizMechanics(agent.tools) === "free" ? probeExplainTool : probeQuizTool;
		const { question } = await classroom.open({
			sessionId: chatId, instructions: composeInstructions("prober", agent.prompts),
			model, tools: [withArgumentHeal(probe)],
		}, owned(record));
		opened = true;
		const current = stores.chatStore.getChat(chatId);
		if (!current || !isDeepStrictEqual(current.messages, record.messages)) throw new Error("Chat changed during recovery");
		const owner = current.messages.findLastIndex(m => m.role === "assistant");
		if (question ? !isDeepStrictEqual(questionForHistory(question, current.messages.slice(0, owner)), current.messages[owner])
			: hasUnresolvedQuestion(current.messages)) throw new Error("Question history requires reconciliation");
		binding.ready = true;
	} catch (error) {
		bindings.delete(chatId);
		if (opened) await classroom.release(chatId);
		throw error;
	}
	return async () => {
		if (bindings.get(chatId) !== binding || !binding.ready) return;
		if (isTurnRunning(chatId)) throw new Error("Chat is running");
		binding.ready = false;
		try { await classroom.release(chatId); }
		finally { bindings.delete(chatId); }
	};
}

function failure(error: string, status: number) {
	return Response.json({ error }, { status });
}

/** Only a server-owned binding selects the DSH path. Never replay migrated input through another engine. */
export function handleDshChat(record: ChatRecord, input: TurnInput): Response | undefined {
	const chatId = record.id;
	const binding = bindings.get(chatId);
	if (!binding && !owned(record)) return;
	if (!binding?.ready) return failure("DSH classroom is unavailable", 503);
	if (isTurnRunning(chatId)) return failure("A turn is already running for this session", 409);
	if (input.type !== "text" && input.type !== "answer") return failure("Unsupported classroom input", 409);
	if (input.type === "text" && hasUnresolvedQuestion(record.messages)) return failure("A question is pending", 409);
	if (input.type === "answer" && input.answer.images) return failure("Question attachments require migration", 409);
	let merged: LhMessage[];
	try {
		const appends = inputAppends(record, input).map(m => ({ ...m, dshInput: true as const }));
		merged = [...record.messages, ...appends];
	} catch (error) {
		if (error instanceof ChatInputError) return failure(error.message, 400);
		throw error;
	}
	const claim = claimPreparingTurn(chatId);
	if (!claim) return failure("A turn is already running for this session", 409);
	try {
		stores.chatStore.saveMessages(chatId, merged);
		if (hasUnresolvedQuestion(merged)) {
			emit("record-changed", { chatId });
			claim.finish();
			return settledTurnResponse();
		}
	} catch {
		claim.finish();
		return failure("Your input could not be saved. Please try again.", 500);
	}

	const { classroom, model } = binding;
	const wire = createTurnStream();
	let cancelled = false;
	claim.handoff({
		subscribe: wire.subscribe,
		abort() {
			cancelled = true;
			void classroom.cancel(chatId).catch(() => undefined);
		},
	});
	const draft = dshResponse({ ...model, id: newMessageId(), timestamp: Date.now() });
	draft.stopReason = "pending";
	let committed = "";
	let live = "";
	const stream = (event: StreamUpdate) => {
		if (!claim.isCurrent() || cancelled) return;
		if (event.type === "start") live = "";
		if (event.type === "text") live += event.text;
		if (event.type === "end") {
			if (event.committed) committed += live;
			live = "";
		}
		wire.send({ type: "message_update", message: { ...draft, content: [{ type: "text", text: committed + live }] } });
	};
	async function execute() {
		wire.send({ type: "agent_start" });
		wire.send({ type: "turn_start" });
		wire.send({ type: "message_start", message: draft });
		const result = input.type === "text"
			? await classroom.prompt(chatId, { text: input.text, images: input.images }, stream)
			: await classroom.answer(chatId, merged, stream);
		if (!claim?.isCurrent()) return;
		const final = result.question ? questionForHistory(result.question, merged) : { ...draft, stopReason: "stop" as const };
		const replies: LhMessage[] = [];
		if (result.text) {
			const prose = { ...draft, stopReason: "stop" as const, content: [{ type: "text" as const, text: result.text }] };
			if (result.question) replies.push(prose);
			else final.content = prose.content;
		}
		replies.push(final);
		const messages = asAgentMessages([...merged, ...replies]);
		persistTurn(stores.chatStore, chatId, merged.length, messages, false);
		for (const [i, message] of replies.entries()) {
			if (message.role !== "assistant") continue;
			if (i > 0) wire.send({ type: "message_start", message });
			wire.send({ type: "message_end", message });
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				const tool = { toolName: block.name, toolCallId: block.id };
				wire.send({ type: "tool_execution_start", ...tool, args: block.arguments });
				wire.send({ type: "tool_execution_end", ...tool, result: questionResult(), isError: false });
			}
		}
		wire.send({ type: "turn_end", message: final, toolResults: [] });
		wire.send({ type: "agent_end", messages: asAgentMessages(replies) });
	}
	void execute().catch(() => {
		if (!claim.isCurrent() || cancelled) return;
		const errorText = "DSH could not complete this turn.";
		rememberTurnFailure(chatId, errorText);
		wire.send({ type: "error", errorText });
	}).finally(() => {
		wire.closeAll();
		claim.finish();
	});
	return Response.json({ ok: true });
}
