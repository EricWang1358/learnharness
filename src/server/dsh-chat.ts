import { isDeepStrictEqual } from "node:util";
import { composeInstructions } from "../agent/teacher-agent.ts";
import { questionResult } from "../agent/tool-execute.ts";
import { probeQuizTool, probeExplainTool, quizMechanics, teachQuizToolFor, teachExplainToolFor } from "../agent/tools.ts";
import { withArgumentHeal } from "../agent/tools/heal.ts";
import { planTools } from "../agent/tools/plan.ts";
import { probeDoneTool } from "../agent/tools/probe.ts";
import { deliverJobResult, noteSteersDurable } from "./jobs.ts";
import { HANDOFF_TEXT, type ChatRecord, type SteerMessage } from "../core/contracts.ts";
import type { LessonOpenMode, LessonResult, LessonSpec, StreamUpdate } from "../core/contracts/dsh-classroom.ts";
import { emit } from "../core/events.ts";
import { sideConversationEntries } from "../core/side-chat.ts";
import type { SideChatService } from "./side-chat.ts";
import { ChatInputError, dismissAppends, inputAppends, type TurnInput } from "../core/input-events.ts";
import { asAgentMessages, isNeutralTailMarker, hasProbeDone, nativeInlineImageContent, probeHandoffOwed, hasUnresolvedQuestion, newMessageId, pendingQuestionOf, type LhMessage } from "../core/native-messages.ts";
import { toolQuestionKind } from "../core/pending.ts";
import { dismissedAnswer } from "../core/question-core.ts";
import type { startClassroom } from "./dsh-classroom.ts";
import { boundedDshLegacyContext, dshCourseHistoryKind, dshOwned, dshTextInputId, initialGraphContext, supportsDshCourse } from "./dsh-legacy-history.ts";
import { dshResponse, questionStep, reconcileBatch, stepMessages } from "./dsh-questions.ts";
import { createTurnStream } from "./pi/ui-stream.ts";
import { applyParkedDismissal } from "./dismissal-park.ts";
import { effectiveSettings, stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { claimPreparingTurn, type TurnPreparation } from "./turn-preparation.ts";
import { rememberTurnFailure, settledTurnResponse } from "./turn-runs.ts";
import { persistTurn } from "./turn-service.ts";

type Classroom = ReturnType<typeof startClassroom>;
interface Binding {
	classroom: Classroom;
	model: LessonSpec["model"];
	ready: boolean;
	handoff?: SteerMessage;
	active?: { view: string; before: ChatRecord };
	nativeBefore?: ChatRecord;
	legacyProvisioning?: boolean;
	legacyNativeActivity?: boolean;
}

// Route bundles share one process. An opening or closing session still owns its chat.
const registry = globalThis as typeof globalThis & { __lhDshChats?: Map<string, Binding> };
const bindings = registry.__lhDshChats ??= new Map<string, Binding>();
export { dshOwned, supportsDshCourse };

export function releaseDshBindings(classroom: Classroom) {
	for (const [id, binding] of bindings) {
		if (binding.classroom === classroom) bindings.delete(id);
	}
}

export function nativeTurnChanged(classroom: Classroom, chatId: string, busy: boolean, result?: LessonResult) {
	const binding = bindings.get(chatId);
	if (!binding || binding.classroom !== classroom) return;
	if (binding.legacyProvisioning) {
		// A native window is not authority to commit our provisional
		// import or project its replies into the unbound old course.
		binding.legacyNativeActivity = true;
		return;
	}
	try {
		if (result?.nativeInputs?.length || result?.skippedOwnerId) {
			const record = stores.chatStore.getChat(chatId);
			if (record) reconcileLesson(chatId, record.messages, result);
		}
		// Native tools can edit the plan before their turn commits. Keep the
		// application checkpoint aligned with the host's pre-input log cut.
		binding.nativeBefore = busy ? stores.chatStore.getChat(chatId) ?? undefined : undefined;
	} catch {
		binding.nativeBefore = undefined;
		rememberTurnFailure(chatId, "Could not sync the native DSH reply.");
	}
}

export function nativeTurnRunning(chatId: string) {
	return !!bindings.get(chatId)?.nativeBefore;
}

export function peerCheckpoint(chatId: string, view: string) {
	const binding = bindings.get(chatId);
	const before = binding?.active ? (binding.active.view !== view && binding.active.before)
		: binding?.nativeBefore;
	if (before && !hasUnresolvedQuestion(before.messages)) return before;
}

function openPhase(binding: Binding, chatId: string, teacher: boolean, mode: LessonOpenMode) {
	const { agent } = effectiveSettings();
	const ctx = { chatId, chatStore: stores.chatStore };
	const recall = quizMechanics(agent.tools) === "free";
	const tools = teacher
		? [recall ? teachExplainToolFor(ctx) : teachQuizToolFor(ctx), ...Object.values(planTools(ctx))]
		: [recall ? probeExplainTool : probeQuizTool, ...Object.values(probeDoneTool({
			...ctx, deliver: steer => { binding.handoff = steer; },
		}))];
	return binding.classroom.open({
		sessionId: chatId, instructions: composeInstructions(teacher ? "teacher" : "prober", agent.prompts),
		model: binding.model, tools: tools.map(withArgumentHeal),
	}, mode);
}

export interface LegacyDshHandoff {
	claim: TurnPreparation;
	context: string;
}

export async function bindDshChat(classroom: Classroom, chatId: string, model: LessonSpec["model"], forkFrom?: string, legacy?: LegacyDshHandoff) {
	const record = stores.chatStore.getChat(chatId);
	if (!record || bindings.has(chatId) || (legacy ? !legacy.claim.isCurrent() || legacy.claim.signal.aborted : isTurnRunning(chatId))) {
		throw new Error("Chat unavailable");
	}
	if (legacy ? boundedDshLegacyContext(record) !== legacy.context || forkFrom : !supportsDshCourse(record)) {
		throw new Error("Chat requires migration");
	}
	const binding: Binding = { classroom, model, ready: false, legacyProvisioning: !!legacy };
	bindings.set(chatId, binding);
	let opened = false;
	try {
		const result = await openPhase(binding, chatId, hasProbeDone(record.messages), forkFrom ? { forkFrom } : dshOwned(record));
		opened = true;
		const current = stores.chatStore.getChat(chatId);
		if (!current || current.createdAt !== record.createdAt || !isDeepStrictEqual(current.messages, record.messages)) {
			throw new Error("Chat changed during recovery");
		}
		if (!legacy) reconcileLesson(chatId, current.messages, result);
		else if (result.receipt || result.steps.length || result.batch.questions.length || result.nativeInputs?.length) {
			throw new Error("The legacy lesson cannot use an existing DSH conversation");
		}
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

/** Recognize an accepted user command before a second window can fork it.
 * The same text under a different ID is a legitimate separate request. */
export function replayedDshText(record: ChatRecord, input: TurnInput): Response | undefined {
	if (input.type !== "text") return;
	const id = dshTextInputId(input);
	if (!id) return;
	const saved = record.messages.find(message => message.id === id);
	if (!saved) return;
	if (saved.role !== "user" || !saved.dshInput ||
		!isDeepStrictEqual(saved.content, nativeInlineImageContent(input.text, input.images))) {
		return failure("This text request ID is already associated with another message.", 400);
	}
	if (!isTurnRunning(record.id) && awaitingFirstLegacyReply(record)) return unconfirmedLegacyReply();
	return Response.json({ ok: true });
}

function unconfirmedLegacyReply(): Response {
	return failure("DSH has not confirmed the first migrated reply. Reopen the course to check its saved result. The original history has been kept.", 503);
}

function awaitingFirstLegacyReply(record: ChatRecord): boolean {
	const first = record.messages.findIndex(message => message.dshInput);
	if (first <= 0 || dshCourseHistoryKind({ ...record, messages: record.messages.slice(0, first) }) !== "legacy") return false;
	return !record.messages.slice(first + 1).some(message => message.role === "assistant");
}

/** Only a server-owned binding selects the DSH path. Never replay migrated input through another engine. */
export function handleDshChat(record: ChatRecord, input: TurnInput, sideContext: Pick<SideChatService, "snapshot">, view?: string, legacy?: LegacyDshHandoff): Response | undefined {
	const chatId = record.id;
	const binding = bindings.get(chatId);
	if (!binding && !dshOwned(record)) {
		if (process.env.LH_DSH_RUNTIME_DIR && supportsDshCourse(record)) return failure("The DSH classroom is still opening. Try again.", 409);
		return;
	}
	if (!binding?.ready) return failure("DSH classroom is unavailable", 503);
	if (legacy ? !legacy.claim.isCurrent() || legacy.claim.signal.aborted : isTurnRunning(chatId)) {
		return failure("A turn is already running for this session", 409);
	}
	if (input.type !== "text" && input.type !== "answer" && input.type !== "steers") return failure("Unsupported classroom input", 409);
	if (legacy && binding.legacyNativeActivity) return failure("The native DSH session changed during preparation. The original course has been kept.", 503);
	if (legacy && (input.type !== "text" || !dshTextInputId(input))) return failure("This lesson migration needs an identified new text request.", 400);
	const replay = replayedDshText(record, input);
	if (replay) return replay;
	if (awaitingFirstLegacyReply(record)) return unconfirmedLegacyReply();
	if (input.type === "steers") {
		const [marker] = input.steers;
		if (input.steers.length !== 1 || marker?.role !== "custom" || marker.customType !== "probe-handoff" ||
			!probeHandoffOwed(record.messages)) return failure("Unexpected classroom wake", 409);
	}
	if (input.type === "text" && hasUnresolvedQuestion(record.messages)) return failure("A question is pending", 409);
	let merged: LhMessage[];
	try {
		const id = input.type === "text" ? dshTextInputId(input) : undefined;
		const appends = input.type === "steers" ? input.steers : inputAppends(record, input)
			.map((m, index, appends) => ({
				...m, ...(id && m.role === "user" && index === appends.length - 1 ? { id } : {}), dshInput: true as const,
			}));
		merged = [...record.messages, ...appends];
	} catch (error) {
		if (error instanceof ChatInputError) return failure(error.message, 400);
		throw error;
	}
	const claim = legacy?.claim ?? claimPreparingTurn(chatId);
	if (!claim) return failure("A turn is already running for this session", 409);
	try {
		if (legacy) {
			stores.chatStore.saveMessages(chatId, merged, { requireAtomic: true });
			binding.legacyProvisioning = false;
		} else stores.chatStore.saveMessages(chatId, merged);
		if (input.type === "steers") noteSteersDurable(chatId, merged);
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
	if (view) binding.active = { view, before: record };
	const wire = createTurnStream();
	let cancelled = false;
	claim.handoff({
		subscribe: wire.subscribe,
		abort() {
			cancelled = true;
			void classroom.cancel(chatId).catch(() => undefined);
		},
	});
	const draft = dshResponse({ ...model, parts: [], id: newMessageId(), timestamp: Date.now() });
	draft.stopReason = "pending";
	binding.handoff = undefined;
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
		const sideUpdates = sideConversationEntries({ messages: merged, sideChats: sideContext.snapshot(chatId) })
			.map(({ id, timestamp, content, details }) => ({ id, timestamp, content, details }));
		const prompt = input.type === "text" ? {
			text: input.text, images: input.images, graphContext: legacy?.context ?? initialGraphContext(record), inputId: merged.at(-1)?.id, sideUpdates,
		} : { text: input.type === "steers" ? HANDOFF_TEXT : "", sideUpdates };
		const result = input.type === "answer"
			? await classroom.answer(chatId, merged, stream, prompt)
			: await classroom.prompt(chatId, prompt, stream, record.messages);
		if (!claim?.isCurrent()) return;
		const { replies, snapshots } = persistLesson(chatId, merged, result);
		// A queued native turn can start before the classroom receipt reaches IPC.
		if (binding?.nativeBefore) binding.nativeBefore.messages = [...merged, ...replies];
		for (const [i, { message, results }] of snapshots.entries()) {
			if (i > 0) wire.send({ type: "message_start", message });
			wire.send({ type: "message_end", message });
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				const tool = { toolName: block.name, toolCallId: block.id };
				const output = results.find(m => m.toolCallId === block.id) ?? questionResult();
				wire.send({ type: "tool_execution_start", ...tool, args: block.arguments });
				wire.send({ type: "tool_execution_end", ...tool, result: output, isError: false });
			}
			wire.send({ type: "turn_end", message, toolResults: results });
		}
		if (binding?.handoff && hasProbeDone(replies)) {
			const handoff = binding.handoff;
			binding.handoff = undefined;
			await classroom.release(chatId);
			await openPhase(binding, chatId, true, true);
			if (claim.isCurrent() && !cancelled) void deliverJobResult(handoff);
		}
		wire.send({ type: "agent_end", messages: asAgentMessages(replies) });
	}
	void execute().catch(error => {
		const disconnected = error instanceof Error && error.message === "DSH classroom disconnected";
		if (disconnected || !claim.isCurrent() || cancelled) return;
		if (process.env.LH_DSH_DEBUG === "1") {
			console.error("[lh-dsh-chat] classroom turn failed", chatId, error instanceof Error ? error.stack ?? error.message : error);
			const errorText = error instanceof Error ? `DSH could not complete this turn (${error.message}).` : "DSH could not complete this turn.";
			rememberTurnFailure(chatId, errorText);
			wire.send({ type: "error", errorText });
			return;
		}
		const errorText = "DSH could not complete this turn.";
		rememberTurnFailure(chatId, errorText);
		wire.send({ type: "error", errorText });
	}).finally(() => {
		binding.active = undefined;
		try {
			if (claim.isCurrent()) applyParkedDismissal(stores.chatStore, chatId);
		} catch {
			rememberTurnFailure(chatId, "Could not save the question dismissal.");
		} finally {
			wire.closeAll();
			claim.finish();
		}
	});
	return Response.json({ ok: true });
}

/** A prior receipt must never consume a partial submission for the new question set. */
function reconcileLesson(chatId: string, messages: LhMessage[], result: LessonResult) {
	const { batch, receipt } = result;
	const owner = messages.findLast(m => m.role === "assistant");
	if (result.skippedOwnerId) {
		// Native input advances the whole batch. Only unresolved siblings need
		// the same dismissal the classroom would append for Esc.
		if (result.skippedOwnerId !== owner?.id && !result.nativeInputs?.length) return;
		const resolved = [...messages];
		for (let q = pendingQuestionOf(resolved); q?.messageId === result.skippedOwnerId; q = pendingQuestionOf(resolved)) {
			const question = (q.input as { question?: string } | null)?.question ?? "";
			resolved.push(...dismissAppends({ messages: resolved }, {
				type: "dismiss", toolCallId: q.toolCallId, answer: dismissedAnswer(toolQuestionKind(q.tool), question),
			}));
		}
		if (resolved.length > messages.length) {
			stores.chatStore.saveMessages(chatId, resolved);
			messages = resolved;
			emit("record-changed", { chatId });
		}
	}
	const tail = messages.findLast(m => !isNeutralTailMarker(m));
	let missing = receipt && "inputId" in receipt && tail?.role === "user" && tail.dshInput && tail.id === receipt.inputId;
	if (!receipt && result.nativeInputs?.length && result.steps.length && !hasUnresolvedQuestion(messages)) {
		const saved = new Set(messages.map(message => message.id));
		missing = result.nativeInputs.every(input => !saved.has(input.id))
			&& result.steps.every(step => !saved.has(step.response.id));
	}
	if (receipt && "ownerId" in receipt && owner?.id === receipt.ownerId) {
		const sinceOwner = messages.slice(messages.indexOf(owner) + 1)
			.filter(m => m.role === "toolResult" && m.dshInput);
		const grades = sinceOwner.slice(-receipt.answerIds.length);
		if (grades.length !== receipt.answerIds.length || grades.some((m, i) =>
			m.role !== "toolResult" || !m.dshInput || m.id !== receipt.answerIds[i])) {
			throw new Error("DSH answer receipt does not match stored grades");
		}
		missing = true;
	}
	if (missing) {
		const { replies } = persistLesson(chatId, messages, result);
		messages = [...messages, ...replies];
		emit("record-changed", { chatId });
	}
	if (batch.questions.length) reconcileBatch(batch, messages);
	else if (hasUnresolvedQuestion(messages)) throw new Error("Question history requires reconciliation");
}

function persistLesson(chatId: string, merged: LhMessage[], result: LessonResult) {
	const replies: LhMessage[] = (result.sideUpdates ?? []).map(({ id, timestamp, content, details }) => ({
		id, timestamp, content, details, role: "custom", customType: "side-question", display: false,
	}));
	const snapshots: ReturnType<typeof stepMessages>[] = [];
	for (const [index, { response: step, tools }] of result.steps.entries()) {
		for (const { id, text, images, files, timestamp, beforeStep } of result.nativeInputs ?? []) {
			if (beforeStep !== index) continue;
			replies.push({
				id, timestamp, role: "user", content: nativeInlineImageContent(text, images), dshInput: true,
				// A native host receipt, never a field accepted by the classroom composer.
				...(files?.length ? { dshNativeFiles: files.map(({ name, bytes }) => ({ name, bytes })) } : {}),
			});
		}
		const history = [...merged, ...replies];
		const snapshot = result.batch.questions[0]?.owner.id === step.id ? questionStep(result.batch, history)
			: stepMessages(step, tools, history);
		if (!snapshot.message.content.length) continue;
		snapshots.push(snapshot);
		replies.push(snapshot.message, ...snapshot.results);
	}
	const messages = asAgentMessages([...merged, ...replies]);
	persistTurn(stores.chatStore, chatId, merged.length, messages, false);
	const response = replies.find(m => m.role === "assistant");
	const measured = result.steps.flatMap(({ response: step }) => step.usage ? [{
		inputTokens: step.usage.inputTokens, outputTokens: step.usage.outputTokens,
		cacheReadTokens: step.usage.cacheReadTokens, cacheWriteTokens: step.usage.cacheWriteTokens,
		reasoningTokens: step.usage.reasoningTokens,
	}] : []);
	if (response && measured.length) stores.chatStore.appendTurnUsage(chatId, {
		id: response.id, messageId: response.id, at: new Date(response.timestamp).toISOString(),
		model: `${response.provider}:${response.model}`, steps: measured,
	});
	return { replies, snapshots };
}
