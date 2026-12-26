import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	activeProblemOf, activeProblemOccurrenceOf, malformedQuestionsOf, pendingPluginQuestionOf, pendingQuestionOf,
	kbdEventForAction,
	newCompactionMarker,
	newUserMessage,
	projectView,
	sameViewMessage,
	sideEntryPoints,
	stabilizeViewMessages,
	type LhMessage,
	type LhViewMessage,
} from "../src/core/index.ts";
import { reasoningGroups } from "../components/dsh-lesson-display.ts";
import { authoritySignature, nativeAnalysis, SessionModel, settledPrefix, visibleQueuedSteers, visibleQueuedSteersByIds } from "../components/session-core.ts";
import { parseHTML } from "linkedom";
import { act, createElement, StrictMode, type ReactNode } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import type { StickToBottomContext } from "use-stick-to-bottom";
import { computeRowBusy, TranscriptMessageRow, transcriptReader } from "../components/chat.tsx";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import {
	computeHistoryStart,
	groupSettledParts,
	computePartWindowStart,
	pinTranscriptTail,
	snapReasoningStart,
	TranscriptHistory,
	TranscriptPartWindow,
} from "../components/transcript-history.tsx";
import { isPlainMarkdownText } from "../components/answered-card.tsx";

function assistant(id: string, content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): LhMessage {
	return {
		role: "assistant",
		id,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content,
		stopReason,
		timestamp: 1,
	} as LhMessage;
}

function toolCall(id: string, name: string, args: ToolCall["arguments"] = {}): ToolCall {
	return { type: "toolCall", id, name, arguments: args };
}

function toolResult(id: string, toolCallId: string, toolName: string, details: unknown, text = "ok"): LhMessage {
	return {
		role: "toolResult",
		id,
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		details,
		isError: false,
		timestamp: 2,
	} as ToolResultMessage & LhMessage;
}

describe("sideEntryPoints stability", () => {
	it("returns the exact same empty Map reference when there are no assistant messages", () => {
		const user = { ...newUserMessage("hello"), id: "u1" };
		const a = sideEntryPoints([], []);
		const b = sideEntryPoints([user], projectView([user]));
		assert.equal(a.size, 0);
		assert.equal(b.size, 0);
		assert.equal(a, b, "empty outer map must be a shared singleton");
	});

	it("returns the exact same empty inner Map reference for assistant messages with no visible side entries", () => {
		const workA = assistant("a1", [{ type: "thinking", thinking: "hmm" }]);
		const workB = assistant("a2", [{ type: "text", text: "   " }]);
		const first = sideEntryPoints([workA], projectView([workA])).get("a1");
		const second = sideEntryPoints([workB], projectView([workB])).get("a2");
		assert.ok(first);
		assert.ok(second);
		assert.equal(first.size, 0);
		assert.equal(second.size, 0);
		assert.equal(first, second, "empty per-message map must be a shared singleton");
	});
});

describe("stabilizeViewMessages", () => {
	it("preserves exact object references for settled rows while the streaming tail appends text", () => {
		const u1 = { ...newUserMessage("First question"), id: "u1" };
		const a1 = assistant("a1", [{ type: "text", text: "First settled answer." }]);
		const u2 = { ...newUserMessage("Follow-up"), id: "u2" };
		const a2Start = assistant("a2", [{ type: "text", text: "Stream" }], "pending");
		const a2Next = assistant("a2", [{ type: "text", text: "Streaming more..." }], "pending");

		const prev = projectView([u1, a1, u2, a2Start], {
			executions: new Map(),
			inFlight: true,
			streamingIds: new Set(["a2"]),
		});
		const nextRaw = projectView([u1, a1, u2, a2Next], {
			executions: new Map(),
			inFlight: true,
			streamingIds: new Set(["a2"]),
		});
		const next = stabilizeViewMessages(prev, nextRaw);

		assert.notEqual(next, prev);
		assert.equal(next.length, 4);
		assert.equal(next[0], prev[0]);
		assert.equal(next[1], prev[1]);
		assert.equal(next[2], prev[2]);
		assert.notEqual(next[3], prev[3]);
		assert.equal(next[3]!.parts.find((p) => p.type === "text")?.text, "Streaming more...");
	});

	it("returns the exact same array reference when nothing changed", () => {
		const u1 = { ...newUserMessage("hi"), id: "u1" };
		const a1 = assistant("a1", [{ type: "text", text: "hello" }]);
		const prev = projectView([u1, a1]);
		const next = stabilizeViewMessages(prev, projectView([u1, a1]));
		assert.equal(next, prev);
	});

	it("emits a fresh reference when a tool output arrives late", () => {
		const u1 = { ...newUserMessage("Run check"), id: "u1" };
		const a1 = assistant("a1", [
			{ type: "text", text: "Checking now." },
			toolCall("tc1", "quiz", { question: "2+2?", options: [{ label: "4", value: "4" }] }),
		]);
		const u2 = { ...newUserMessage("Unrelated"), id: "u2" };
		const prev = projectView([u1, a1, u2]);

		const lateAnswer = toolResult("r1", "tc1", "quiz", {
			kind: "quiz",
			tool: "quiz",
			questionText: "2+2?",
			correct: true,
			answers: [{ index: 1, label: "4", value: "4" }],
		});
		const next = stabilizeViewMessages(prev, projectView([u1, a1, u2, lateAnswer]));

		assert.equal(next[0], prev[0]);
		assert.notEqual(next[1], prev[1], "row receiving late tool output must get a fresh reference");
		assert.equal(next[2], prev[2]);
	});

	it("emits a fresh reference when dshRenderKeys changes on a view message", () => {
		const prev: LhViewMessage[] = [
			{
				id: "m1",
				role: "assistant",
				parts: [{ type: "text", id: "m1-t0", text: "Hello" }],
				dshRenderKeys: new Map([["m1", "draft-1"]]),
			} as LhViewMessage,
		];
		const same = stabilizeViewMessages(prev, [
			{
				id: "m1",
				role: "assistant",
				parts: [{ type: "text", id: "m1-t0", text: "Hello" }],
				dshRenderKeys: new Map([["m1", "draft-1"]]),
			} as LhViewMessage,
		]);
		assert.equal(same[0], prev[0]);

		const changed = stabilizeViewMessages(prev, [
			{
				id: "m1",
				role: "assistant",
				parts: [{ type: "text", id: "m1-t0", text: "Hello" }],
				dshRenderKeys: new Map([["m1", "draft-2"]]),
			} as LhViewMessage,
		]);
		assert.notEqual(changed[0], prev[0]);
	});

	it("emits a fresh reference when pluginQuestion updates", () => {
		const basePart = {
			type: "tool-custom_q",
			toolCallId: "pq1",
			sourceMessageId: "m1",
			sourceContentIndex: 0,
			state: "input-available",
		};
		const prev: LhViewMessage[] = [
			{
				id: "m1",
				role: "assistant",
				parts: [
					{
						...basePart,
						pluginQuestion: {
							status: "posed",
							snapshot: { questionId: "q1", version: 1 },
						} as never,
					},
				],
			},
		];
		const next = stabilizeViewMessages(prev, [
			{
				id: "m1",
				role: "assistant",
				parts: [
					{
						...basePart,
						pluginQuestion: {
							status: "posed",
							snapshot: { questionId: "q1", version: 2 },
						} as never,
					},
				],
			},
		]);
		assert.notEqual(next[0], prev[0]);
	});

	it("emits a fresh reference when part text or dshNativeFiles changes", () => {
		const prev: LhViewMessage[] = [
			{
				id: "u1",
				role: "user",
				parts: [{ type: "text", text: "original" }],
				dshNativeFiles: [{ name: "a.ts", bytes: 10 }],
			},
		];
		const textChanged = stabilizeViewMessages(prev, [
			{
				id: "u1",
				role: "user",
				parts: [{ type: "text", text: "edited" }],
				dshNativeFiles: [{ name: "a.ts", bytes: 10 }],
			},
		]);
		const filesChanged = stabilizeViewMessages(prev, [
			{
				id: "u1",
				role: "user",
				parts: [{ type: "text", text: "original" }],
				dshNativeFiles: [{ name: "a.ts", bytes: 20 }],
			},
		]);
		assert.notEqual(textChanged[0], prev[0]);
		assert.notEqual(filesChanged[0], prev[0]);
	});

	it("reuses unchanged rows across compaction while emitting fresh cut and altered messages", () => {
		const u1 = { ...newUserMessage("Old turn"), id: "u1" };
		const a1 = assistant("a1", [{ type: "text", text: "Old reply" }]);
		const u2 = { ...newUserMessage("Kept turn"), id: "u2" };
		const a2 = assistant("a2", [{ type: "text", text: "Kept reply" }]);
		const prev = projectView([u1, a1, u2, a2]);

		const marker = newCompactionMarker("Summary", {
			firstKeptMessageId: "u2",
			tokensBefore: 1000,
			at: "2026-12-25T00:00:00.000Z",
		});
		const next = stabilizeViewMessages(prev, projectView([u1, a1, u2, a2, marker]));

		assert.equal(next.length, 6);
		assert.equal(next[0], prev[0]);
		assert.equal(next[1], prev[1]);
		assert.equal(next[2]!.id, `cut_${marker.id}`);
		assert.equal(next[3], prev[2], "kept user row shifts index but preserves reference by id");
		assert.equal(next[4], prev[3], "kept assistant row shifts index but preserves reference by id");
		assert.equal(next[5]!.id, marker.id);

		const a1Altered = assistant("a1", [{ type: "text", text: "Compacted reply" }]);
		const altered = stabilizeViewMessages(next, projectView([u1, a1Altered, u2, a2, marker]));
		assert.equal(altered[0], next[0]);
		assert.notEqual(altered[1], next[1], "altered earlier message must get a fresh reference");
		assert.equal(altered[2], next[2]);
		assert.equal(altered[3], next[3]);
		assert.equal(altered[4], next[4]);
		assert.equal(altered[5], next[5]);
	});

	it("handles empty ids and duplicate ids without aliasing distinct messages", () => {
		const prev: LhViewMessage[] = [
			{ id: "", role: "user", parts: [{ type: "text", text: "first" }] },
			{ id: "", role: "user", parts: [{ type: "text", text: "second" }] },
			{ id: "dup", role: "user", parts: [{ type: "text", text: "dup-a" }] },
			{ id: "dup", role: "user", parts: [{ type: "text", text: "dup-b" }] },
		];
		const same = stabilizeViewMessages(prev, [
			{ id: "", role: "user", parts: [{ type: "text", text: "first" }] },
			{ id: "", role: "user", parts: [{ type: "text", text: "second" }] },
			{ id: "dup", role: "user", parts: [{ type: "text", text: "dup-a" }] },
			{ id: "dup", role: "user", parts: [{ type: "text", text: "dup-b" }] },
		]);
		assert.equal(same, prev);

		const swapped = stabilizeViewMessages(prev, [
			{ id: "", role: "user", parts: [{ type: "text", text: "second" }] },
			{ id: "dup", role: "user", parts: [{ type: "text", text: "dup-b" }] },
		]);
		assert.notEqual(swapped[0], prev[0]);
		assert.notEqual(swapped[1], prev[2]);
	});

	it("compares own keys honestly in sameViewMessage", () => {
		const a: LhViewMessage = { id: "m1", role: "assistant", parts: [{ type: "text", text: "hi" }] };
		const b: LhViewMessage = { id: "m1", role: "assistant", parts: [{ type: "text", text: "hi", extra: undefined }] };
		assert.equal(sameViewMessage(a, b), false);
	});

	it("returns false without throwing on cyclic payloads", () => {
		const cycleA: Record<string, unknown> = { label: "node" };
		cycleA.self = cycleA;
		const cycleB: Record<string, unknown> = { label: "node" };
		cycleB.self = cycleB;
		const a: LhViewMessage = { id: "c1", role: "assistant", parts: [{ type: "data-x", data: cycleA }] };
		const b: LhViewMessage = { id: "c1", role: "assistant", parts: [{ type: "data-x", data: cycleB }] };
		assert.equal(sameViewMessage(a, b), false);
	});

	it("treats non-cyclic shared DAG references as equal", () => {
		const shared = { nested: "ok" };
		const a: LhViewMessage = { id: "d1", role: "assistant", parts: [{ type: "data-x", data: [shared, shared] }] };
		const b: LhViewMessage = { id: "d1", role: "assistant", parts: [{ type: "data-x", data: [{ nested: "ok" }, { nested: "ok" }] }] };
		assert.equal(sameViewMessage(a, b), true);
	});

	it("distinguishes sparse array holes from explicit undefined", () => {
		const sparse: unknown[] = new Array(1);
		const explicit: unknown[] = [undefined];
		const a: LhViewMessage = { id: "s1", role: "assistant", parts: [{ type: "data-x", data: sparse }] };
		const b: LhViewMessage = { id: "s1", role: "assistant", parts: [{ type: "data-x", data: explicit }] };
		assert.equal(sameViewMessage(a, b), false);
	});

	it("never invokes getters when comparing view messages", () => {
		let callsA = 0;
		let callsB = 0;
		const dataA: Record<string, unknown> = {};
		const dataB: Record<string, unknown> = {};
		Object.defineProperty(dataA, "boom", { enumerable: true, get: () => { callsA++; return 1; } });
		Object.defineProperty(dataB, "boom", { enumerable: true, get: () => { callsB++; return 1; } });
		const a: LhViewMessage = { id: "g1", role: "assistant", parts: [{ type: "data-x", data: dataA }] };
		const b: LhViewMessage = { id: "g1", role: "assistant", parts: [{ type: "data-x", data: dataB }] };
		assert.equal(sameViewMessage(a, b), false);
		assert.equal(callsA, 0);
		assert.equal(callsB, 0);
	});

	it("never aliases the same previous object twice when next contains duplicate ids", () => {
		const prev: LhViewMessage[] = [
			{ id: "same", role: "user", parts: [{ type: "text", text: "once" }] },
		];
		const next = stabilizeViewMessages(prev, [
			{ id: "same", role: "user", parts: [{ type: "text", text: "once" }] },
			{ id: "same", role: "user", parts: [{ type: "text", text: "once" }] },
		]);
		assert.equal(next[0], prev[0]);
		assert.notEqual(next[1], prev[0], "second duplicate id in next must not alias prev[0]");
	});
});

describe("SessionModel projected view stability", () => {
	it("reads no native prefix and requests no joined history on text updates; invalidates for tool semantics", () => {
		for (const count of [100, 1000]) {
			const model = new SessionModel({ chatId: "native-reader", initialMessages: Array.from({ length: count }, (_, i) => ({ ...newUserMessage("base"), id: `u${i}` })) });
			const prose = (i: number) => assistant("live", [{ type: "thinking", thinking: `think${i}` }, { type: "text", text: String(i) }], "pending");
			model.applyWireEvent({ type: "message_start", message: prose(0) });
			const original = model.getState().nativeSegments.base;
			let reads = 0, joins = 0;
			const base = new Proxy(original, { get(target, key, receiver) {
				if (typeof key === "string" && /^\d+$/.test(key)) reads++;
				return Reflect.get(target, key, receiver);
			} });
			function read() {
				const { nativeSegments } = model.getState();
				assert.equal(nativeSegments.base, original);
				return nativeAnalysis({ base, tail: nativeSegments.tail, get rows() {
					joins++;
					return [...base, ...nativeSegments.tail];
				} });
			}
			const warm = read();
			assert.equal(reads, count);
			reads = joins = 0;
			for (let i = 1; i <= 20; i++) {
				model.applyWireEvent({ type: "message_update", message: prose(i) });
				assert.equal(read(), warm);
			}
			assert.equal(reads, 0);
			assert.equal(joins, 0);
			function update(message: LhMessage) {
				const prior = joins;
				model.applyWireEvent({ type: "message_end", message });
				const result = read();
				assert.equal(joins, prior + 1);
				const rows = model.getState().nativeMessages;
				assert.deepEqual(result.pending, pendingQuestionOf(rows));
				assert.deepEqual(result.malformedQuestions, malformedQuestionsOf(rows));
				assert.deepEqual(result.pendingPlugin, pendingPluginQuestionOf(rows));
				assert.deepEqual(result.activeProblem, activeProblemOf(rows));
				assert.deepEqual(result.activeProblemOccurrence, activeProblemOccurrenceOf(rows));
				return result;
			}
			assert.equal(update(assistant("live", [toolCall("q", "quiz")], "toolUse")).malformedQuestions.length, 1);
			const quiz = { question: "Q?", options: [{ label: "A" }, { label: "B" }], correctAnswer: "A", explanation: "ok" };
			assert.equal(update(assistant("live", [toolCall("q", "quiz", quiz)], "toolUse")).pending?.toolCallId, "q");
			assert.equal(update(toolResult("answer", "q", "quiz", {})).pending, null);
			update(assistant("p", [toolCall("problem1", "problem", { statement: "First", mode: "recall", modelSolution: "s1" })], "toolUse"));
			assert.equal(update(toolResult("posed", "problem1", "problem", null, "posed")).activeProblem?.toolCallId, "problem1");
			update(toolResult("posed", "problem1", "problem", { ok: false }, "changed"));
		}
	});

	it("consumes only changed tail rows after warming plan hits and misses at 100 and 1,000 rows", () => {
		for (const count of [100, 1000]) for (const withPlan of [false, true]) {
			const tree = { nodes: [{ id: "first" }], edges: [] };
			const initialMessages: LhMessage[] = Array.from({ length: count }, (_, i) => ({ ...newUserMessage("base"), id: `u${i}` }));
			if (withPlan) initialMessages.splice(0, 1,
				assistant("plan", [toolCall("plan1", "plan_init", {})], "toolUse"),
				toolResult("plan-result", "plan1", "plan_init", { tree }));
			const model = new SessionModel({ chatId: "split-reader", initialMessages });
			model.applyWireEvent({ type: "message_start", message: assistant("live", [{ type: "text", text: "old" }], "pending") });
			const { base } = model.getState().viewSegments;
			let reads = 0;
			// Instrument numeric reads too: copying the prefix by spread, concat,
			// slice or iteration must fail even without inspecting any row.parts.
			const counted = new Proxy(base, { get(target, key, receiver) {
				if (typeof key === "string" && /^\d+$/.test(key)) reads++;
				return Reflect.get(target, key, receiver);
			} });
			assert.deepEqual(transcriptReader({ base: counted, tail: [] }).plan, withPlan ? tree : null);
			assert.equal(reads, count);
			reads = 0;
			for (let i = 0; i < 20; i++) {
				model.applyWireEvent({ type: "message_update", message: assistant("live", [{ type: "text", text: String(i) }], "pending") });
				const view = model.getState().viewSegments;
				assert.equal(view.base, base);
				const reader = transcriptReader({ base: counted, tail: view.tail });
				assert.equal(reader.count, count + 1);
				assert.equal(reader.rowAt(count), view.tail[0]);
				assert.equal(reader.getPartCount(count), view.tail[0]!.parts.length);
				assert.deepEqual(reader.plan, withPlan ? tree : null);
			}
			assert.equal(reads, 0);
		}
	});

	it("reuses settled native and projected segments across 100- and 1,000-row token updates", () => {
		for (const count of [100, 1000]) {
			const initialMessages = Array.from({ length: count }, (_, i) => ({ ...newUserMessage("base"), id: `u${i}` }));
			const model = new SessionModel({ chatId: "bounded", initialMessages });
			model.applyWireEvent({ type: "message_start", message: assistant("live", [{ type: "text", text: "old" }], "pending") });
			const first = model.getState();
			const viewBase = settledPrefix(first.messages);
			const nativeBase = settledPrefix(first.nativeMessages);
			assert.equal(viewBase?.length, count);
			assert.equal(nativeBase?.length, count);
			for (let i = 0; i < 20; i++) {
				model.applyWireEvent({ type: "message_update", message: assistant("live", [{ type: "text", text: String(i) }], "pending") });
				const state = model.getState();
				assert.equal(settledPrefix(state.messages), viewBase);
				assert.equal(settledPrefix(state.nativeMessages), nativeBase);
				assert.equal(state.messages.length - viewBase!.length, 1);
				assert.equal(state.messages.at(-1)?.parts.at(-1)?.text, String(i));
				assert.equal(state.messages, model.getState().messages);
				assert.equal(state.nativeMessages, model.getState().nativeMessages);
			}
			assert.deepEqual(first.messages, projectView(first.nativeMessages));
			const last = model.getState();
			assert.deepEqual(last.messages, projectView(last.nativeMessages));
		}
	});

	it("keeps settled message references intact across live streaming updates", () => {
		const u1 = { ...newUserMessage("Teach me closures"), id: "u1" };
		const a1 = assistant("a1", [{ type: "text", text: "A closure captures its lexical scope." }]);
		const u2 = { ...newUserMessage("Give an example"), id: "u2" };
		const model = new SessionModel({ chatId: "chat_stability", initialMessages: [u1, a1, u2] });

		const initial = model.getState().messages;
		assert.equal(initial.length, 3);

		model.applyWireEvent({
			type: "message_start",
			message: assistant("a2", [{ type: "text", text: "Sure" }], "pending"),
		});
		const afterStart = model.getState().messages;
		assert.equal(afterStart.length, 4);
		assert.equal(afterStart[0], initial[0]);
		assert.equal(afterStart[1], initial[1]);
		assert.equal(afterStart[2], initial[2]);

		model.applyWireEvent({
			type: "message_update",
			message: assistant("a2", [{ type: "text", text: "Sure, here is a counter." }], "pending"),
		});
		const afterUpdate = model.getState().messages;
		assert.equal(afterUpdate.length, 4);
		assert.equal(afterUpdate[0], initial[0]);
		assert.equal(afterUpdate[1], initial[1]);
		assert.equal(afterUpdate[2], initial[2]);
		assert.notEqual(afterUpdate[3], afterStart[3]);
	});

	it("reuses frozenBase message references with zero re-clone while streaming tail updates", () => {
		const u1 = { ...newUserMessage("Hello"), id: "u1" };
		const a1 = assistant("a1", [{ type: "text", text: "Hi there!" }]);
		const u2 = { ...newUserMessage("Explain promises"), id: "u2" };
		const model = new SessionModel({ chatId: "chat_frozen_base", initialMessages: [u1, a1, u2] });

		const baseState = model.getState();
		assert.equal(Object.isFrozen(baseState.nativeMessages), true);
		const frozenU1 = baseState.nativeMessages[0];
		const frozenA1 = baseState.nativeMessages[1];
		const frozenU2 = baseState.nativeMessages[2];
		// Repeated getState with empty tail returns the exact same frozenBase array.
		assert.equal(model.getState().nativeMessages, baseState.nativeMessages);

		model.applyWireEvent({
			type: "message_start",
			message: assistant("a2", [{ type: "text", text: "Promises" }], "pending"),
		});
		const s1 = model.getState();
		assert.equal(Object.isFrozen(s1.nativeMessages), true);
		assert.equal(s1.nativeMessages[0], frozenU1);
		assert.equal(s1.nativeMessages[1], frozenA1);
		assert.equal(s1.nativeMessages[2], frozenU2);
		assert.deepEqual(s1.messages, projectView(s1.nativeMessages));

		model.applyWireEvent({
			type: "message_update",
			message: assistant("a2", [{ type: "text", text: "Promises represent future values." }], "pending"),
		});
		const s2 = model.getState();
		assert.equal(Object.isFrozen(s2.nativeMessages), true);
		assert.equal(s2.nativeMessages[0], frozenU1);
		assert.equal(s2.nativeMessages[1], frozenA1);
		assert.equal(s2.nativeMessages[2], frozenU2);
		assert.equal(s2.messages[0], s1.messages[0]);
		assert.equal(s2.messages[1], s1.messages[1]);
		assert.equal(s2.messages[2], s1.messages[2]);
		assert.deepEqual(s2.messages, projectView(s2.nativeMessages));
	});

	it("matches full projectView identically during active streaming SSE with live streamingIds", async () => {
		const u1 = { ...newUserMessage("Teach"), id: "u1" };
		const a1 = assistant("a1", [{ type: "text", text: "Settled reply." }]);
		const u2 = { ...newUserMessage("More"), id: "u2" };
		const model = new SessionModel({ chatId: "chat_sse_stream", initialMessages: [u1, a1, u2] });

		const initial = model.getState();
		const frozenU1 = initial.nativeMessages[0];
		const encoder = new TextEncoder();
		let push!: (chunk: string) => void;
		let close!: () => void;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				push = (chunk) => controller.enqueue(encoder.encode(chunk));
				close = () => controller.close();
			},
		});
		const res = new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
		const done = model.consumeStream(res, null, false);

		push(`data: ${JSON.stringify({ type: "message_start", message: assistant("a2", [{ type: "text", text: "" }], "pending") })}\n\n`);
		await new Promise((r) => setTimeout(r, 0));
		const emptyStreaming = model.getState();
		assert.equal(emptyStreaming.status, "streaming");
		assert.equal(emptyStreaming.nativeMessages[0], frozenU1);
		assert.equal(emptyStreaming.messages[0], initial.messages[0]);
		assert.equal(emptyStreaming.messages[1], initial.messages[1]);
		assert.equal(emptyStreaming.messages[2], initial.messages[2]);
		assert.deepEqual(emptyStreaming.messages, projectView(emptyStreaming.nativeMessages, {
			executions: new Map(),
			inFlight: true,
			streamingIds: new Set(["a2"]),
		}));

		push(`data: ${JSON.stringify({ type: "message_update", message: assistant("a2", [{ type: "text", text: "Chunk 1" }], "pending") })}\n\n`);
		await new Promise((r) => setTimeout(r, 0));
		const chunk1 = model.getState();
		assert.equal(chunk1.nativeMessages[0], frozenU1);
		assert.equal(chunk1.messages[0], initial.messages[0]);
		assert.equal(chunk1.messages[1], initial.messages[1]);
		assert.equal(chunk1.messages[2], initial.messages[2]);
		assert.deepEqual(chunk1.messages, projectView(chunk1.nativeMessages, {
			executions: new Map(),
			inFlight: true,
			streamingIds: new Set(["a2"]),
		}));

		push(`data: ${JSON.stringify({ type: "message_update", message: assistant("a2", [{ type: "text", text: "Chunk 1 + 2" }], "pending") })}\n\n`);
		await new Promise((r) => setTimeout(r, 0));
		const chunk2 = model.getState();
		assert.equal(chunk2.nativeMessages[0], frozenU1);
		assert.equal(chunk2.messages[0], initial.messages[0]);
		assert.equal(chunk2.messages[1], initial.messages[1]);
		assert.equal(chunk2.messages[2], initial.messages[2]);
		assert.deepEqual(chunk2.messages, projectView(chunk2.nativeMessages, {
			executions: new Map(),
			inFlight: true,
			streamingIds: new Set(["a2"]),
		}));

		// Cleanly cancel the test stream (avoid recovery/reconcile fetches).
		close();
		await done.catch(() => {});
	});

	it("matches full projectView identically across multi-step tool merges across base/tail boundary", () => {
		const u1 = { ...newUserMessage("Step through this"), id: "u1" };
		const a1 = assistant("a1", [
			{ type: "text", text: "Calling tool." },
			toolCall("tc1", "lookup", { q: "x" }),
		], "toolUse");
		const tr1 = toolResult("r1", "tc1", "lookup", { value: 42 }, "42");
		const model = new SessionModel({ chatId: "chat_merge", initialMessages: [u1, a1, tr1] });

		const initial = model.getState();
		assert.equal(initial.messages.length, 2);
		assert.deepEqual(initial.messages, projectView(initial.nativeMessages));

		// Second assistant step arrives in tail and must merge into base's trailing assistant group.
		model.applyWireEvent({
			type: "message_start",
			message: assistant("a2", [{ type: "text", text: "Result is" }], "pending"),
		});
		const streaming1 = model.getState();
		assert.equal(streaming1.messages.length, 2, "assistant tail must merge into base assistant group");
		assert.deepEqual(streaming1.messages, projectView(streaming1.nativeMessages));

		model.applyWireEvent({
			type: "message_update",
			message: assistant("a2", [{ type: "text", text: "Result is 42." }], "pending"),
		});
		const streaming2 = model.getState();
		assert.equal(streaming2.messages.length, 2);
		assert.equal(streaming2.messages[0], initial.messages[0]);
		assert.deepEqual(streaming2.messages, projectView(streaming2.nativeMessages));
	});

	it("matches full projectView identically for late tool results and compaction in tail", () => {
		const u1 = { ...newUserMessage("Question 1"), id: "u1" };
		const a1 = assistant("a1", [
			{ type: "text", text: "Checking" },
			toolCall("tc_base", "quiz", { question: "2+2?", options: [{ label: "4", value: "4" }] }),
		]);
		const u2 = { ...newUserMessage("Later user note"), id: "u2" };
		const model = new SessionModel({ chatId: "chat_late_and_compact", initialMessages: [u1, a1, u2] });

		const initial = model.getState();
		assert.deepEqual(initial.messages, projectView(initial.nativeMessages));

		// Late tool result in tail resolving a toolCall that lives in base.
		const lateResult = toolResult("r_late", "tc_base", "quiz", {
			kind: "quiz",
			tool: "quiz",
			questionText: "2+2?",
			correct: true,
			answers: [{ index: 1, label: "4", value: "4" }],
		});
		model.applyWireEvent({ type: "message_start", message: lateResult });
		const afterLate = model.getState();
		assert.deepEqual(afterLate.messages, projectView(afterLate.nativeMessages));
		assert.notEqual(afterLate.messages[1], initial.messages[1]);
		assert.equal(afterLate.messages[0], initial.messages[0]);
		assert.equal(afterLate.messages[2], initial.messages[2]);

		// Compaction marker in tail targeting u2 inside base.
		const marker = newCompactionMarker("Summary", {
			firstKeptMessageId: "u2",
			tokensBefore: 500,
			at: "2026-12-25T00:00:00.000Z",
		});
		model.applyWireEvent({ type: "message_start", message: marker });
		const afterCompact = model.getState();
		assert.deepEqual(afterCompact.messages, projectView(afterCompact.nativeMessages));
		assert.ok(afterCompact.messages.some((m) => m.id === `cut_${marker.id}`));
		assert.equal(afterCompact.messages[0], afterLate.messages[0]);
		assert.equal(afterCompact.messages[1], afterLate.messages[1]);
	});

	it("matches full projectView identically when a conclude toolCall in tail references a problem in base", () => {
		const u1 = { ...newUserMessage("Practice"), id: "u1" };
		const a1 = assistant("a1", [
			toolCall("prob1", "problem", { statement: "Solve x+1=2", mode: "recall", modelSolution: "x = 1" }),
		], "toolUse");
		const tr1 = toolResult("rp1", "prob1", "problem", null, "posed");
		const u2 = { ...newUserMessage("I think x = 1"), id: "u2" };
		const model = new SessionModel({ chatId: "chat_conclude", initialMessages: [u1, a1, tr1, u2] });

		const initial = model.getState();
		assert.deepEqual(initial.messages, projectView(initial.nativeMessages));

		model.applyWireEvent({
			type: "message_start",
			message: assistant("a2", [
				toolCall("conc1", "conclude", { outcome: "solved" }),
			], "toolUse"),
		});
		const withConclude = model.getState();
		assert.deepEqual(withConclude.messages, projectView(withConclude.nativeMessages));
		const concludePart = withConclude.messages.at(-1)!.parts.find((p) => p.type === "tool-conclude");
		assert.equal(concludePart?.reveal, "x = 1");
	});

	it("preserves exact idle messages array reference identity across repeated getState calls", () => {
		const u1 = { ...newUserMessage("Hello"), id: "u1" };
		const a1 = assistant("a1", [{ type: "text", text: "World" }]);
		const model = new SessionModel({ chatId: "chat_idle_id", initialMessages: [u1, a1] });

		const s1 = model.getState();
		const s2 = model.getState();
		const s3 = model.getState();
		assert.equal(s2.messages, s1.messages, "idle getState must keep identical messages array ref");
		assert.equal(s3.messages, s1.messages, "repeated idle getState must keep identical messages array ref");
	});

	it("matches full projectView identically when base has legacy reused practice IDs and tail streams a problem", async () => {
		const u1 = { ...newUserMessage("Old practice"), id: "u1" };
		const a1 = assistant("a1", [
			toolCall("call_0", "problem", { statement: "First", mode: "recall", modelSolution: "s1" }),
		], "toolUse");
		const tr1 = toolResult("rp1", "call_0", "problem", null, "posed");
		const a2 = assistant("a2", [
			toolCall("call_0", "conclude", { outcome: "solved" }),
		], "toolUse");
		const tr2 = toolResult("rc1", "call_0", "conclude", null, "concluded");
		const u2 = { ...newUserMessage("Next problem"), id: "u2" };
		const model = new SessionModel({ chatId: "chat_legacy_practice", initialMessages: [u1, a1, tr1, a2, tr2, u2] });

		const encoder = new TextEncoder();
		let push!: (chunk: string) => void;
		let close!: () => void;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				push = (chunk) => controller.enqueue(encoder.encode(chunk));
				close = () => controller.close();
			},
		});
		const res = new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
		const done = model.consumeStream(res, null, false);

		push(`data: ${JSON.stringify({ type: "message_start", message: assistant("a3", [toolCall("p_new", "problem", { statement: "New", mode: "recall", modelSolution: "s2" })], "pending") })}\n\n`);
		push(`data: ${JSON.stringify({ type: "tool_execution_end", toolCallId: "p_new", toolName: "problem", result: { content: [{ type: "text", text: "bad input" }], details: null }, isError: true })}\n\n`);
		await new Promise((r) => setTimeout(r, 0));

		const state = model.getState();
		assert.equal(state.status, "streaming");
		assert.deepEqual(state.messages, projectView(state.nativeMessages, {
			executions: new Map([["p_new", {
				isError: true,
				output: null,
				errorText: "bad input",
				result: { content: [{ type: "text", text: "bad input" }], details: null, isError: true },
			}]]),
			inFlight: true,
			streamingIds: new Set(["a3"]),
		}));

		close();
		await done.catch(() => {});
	});
});

describe("pinTranscriptTail margin write guard", () => {
	it("clears a prior non-zero marginBlock when delta returns to 0 and deduplicates CSSOM-rounded writes", () => {
		const prevWindow = (globalThis as { window?: unknown }).window;
		(globalThis as { window?: unknown }).window = { devicePixelRatio: 1, location: { hash: "" } };
		try {
			const viewportBottom = 500;
			let contentBottom = 500.5;
			let rawMargin = "";
			let setCount = 0;
			let removeCount = 0;
			const column = {
				style: {
					get marginBlock() { return rawMargin; },
					set marginBlock(value: string) {
						setCount++;
						// Simulate Chrome CSSOM float rounding that breaks raw string equality.
						rawMargin = value.replace(/(\d+\.\d{6})\d+px/g, "$1px");
					},
					removeProperty(prop: string) {
						if (prop === "margin-block") {
							removeCount++;
							rawMargin = "";
						}
					},
				},
			} as unknown as HTMLDivElement;
			const ctx = {
				state: {
					isAtBottom: true,
					animation: undefined,
					calculatedTargetScrollTop: 100,
					scrollTop: 100,
				},
				scrollRef: { current: { getBoundingClientRect: () => ({ bottom: viewportBottom }) } },
				contentRef: { current: { getBoundingClientRect: () => ({ bottom: contentBottom }) } },
			} as unknown as Parameters<typeof pinTranscriptTail>[0];

			// 1) delta = +0.5 -> writes rounded offset once
			pinTranscriptTail(ctx, column);
			assert.equal(setCount, 1);
			assert.notEqual(rawMargin, "");

			// 2) same delta = +0.5 -> deduped via WeakMap even though CSSOM rounded string differs
			pinTranscriptTail(ctx, column);
			assert.equal(setCount, 1, "identical offset must not rewrite marginBlock");

			// 3) delta returns to 0 (opposing margins sum to 0 so rect bottom is invariant) -> must clear stale margin
			contentBottom = 501;
			pinTranscriptTail(ctx, column);
			assert.equal(removeCount, 1, "stale non-zero marginBlock must be removed when delta returns to 0");
			assert.equal(rawMargin, "");

			// 4) repeated delta = 0 -> no redundant removeProperty
			pinTranscriptTail(ctx, column);
			assert.equal(removeCount, 1, "already-cleared marginBlock must not trigger redundant removeProperty");

			// 5) !target when clean -> no redundant removeProperty
			ctx.state.calculatedTargetScrollTop = 0;
			pinTranscriptTail(ctx, column);
			assert.equal(removeCount, 1);
		} finally {
			if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
			else (globalThis as { window?: unknown }).window = prevWindow;
		}
	});
});

describe("isPlainMarkdownText fast path", () => {
	it("accepts plain single-paragraph English and Chinese prose", () => {
		assert.equal(isPlainMarkdownText("What is a closure in Python?"), true);
		assert.equal(isPlainMarkdownText("什么是闭包？"), true);
		assert.equal(isPlainMarkdownText("请用一句话解释变量作用域。"), true);
	});

	it("rejects markdown, math, code, HTML, link, list, and multiline syntax", () => {
		const samples = [
			"*bold*",
			"**strong**",
			"_italic_",
			"`code`",
			"~~strike~~",
			"$x + 1$",
			"[link](https://example.com)",
			"# heading",
			"- list item",
			"+ plus item",
			"> quote",
			"1. numbered item",
			"line1\nline2",
			"line1\r\nline2",
			"<tag>",
			"a | b",
			"x = 1",
			"escape\\n",
			"https://example.com",
			"www.example.com",
			"A &amp; B",
			"&#39;",
			"&#x27;",
			"---",
			"  ----  ",
		];
		for (const sample of samples) {
			assert.equal(isPlainMarkdownText(sample), false, `expected false for ${JSON.stringify(sample)}`);
		}
	});
});

describe("tail-first TranscriptHistory and TranscriptPartWindow", () => {
	it("defers earlier giant assistant groups on single-prompt courses (4 messages, 99 parts)", () => {
		assert.equal(computeHistoryStart(4, 0, [1, 32, 1, 65]), 3);
		assert.equal(computeHistoryStart(4, 0, [1, 2, 1, 2]), 0);
		assert.equal(computeHistoryStart(20, 18, Array.from({ length: 20 }, () => 1)), 8);

		const noopRef = { current: null };
		const html = renderToStaticMarkup(
			createElement(TranscriptHistory, {
				column: noopRef,
				scroll: noopRef,
				historyEnd: 0,
				partCounts: [1, 32, 1, 65],
				children: [
					createElement("div", { key: "m0" }, "MSG_ZERO"),
					createElement("div", { key: "m1" }, "MSG_ONE"),
					createElement("div", { key: "m2" }, "MSG_TWO"),
					createElement("div", { key: "m3" }, "MSG_THREE"),
				],
			}),
		);
		assert.match(html, /transcript-history-sentinel/);
		assert.doesNotMatch(html, /MSG_ZERO/);
		assert.doesNotMatch(html, /MSG_ONE/);
		assert.doesNotMatch(html, /MSG_TWO/);
		assert.match(html, /MSG_THREE/);
	});

	it("windows oversized restored messages to tail ~10 parts without splitting reasoning groups", () => {
		const snap = (idx: number) => (idx === 55 ? 52 : idx);
		assert.equal(computePartWindowStart(65, 10, true, snap), 52);
		assert.equal(computePartWindowStart(14, 10, true, snap), 0);
		assert.equal(computePartWindowStart(65, 10, false, snap), 0);

		const noopRef = { current: null };
		let seenStart = -1;
		const html = renderToStaticMarkup(
			createElement(TranscriptPartWindow, {
				enabled: true,
				totalParts: 65,
				initialTail: 10,
				snapStart: snap,
				column: noopRef,
				scroll: noopRef,
				children: (start: number) => {
					seenStart = start;
					return createElement("div", { "data-start": start }, `START_${start}`);
				},
			}),
		);
		assert.equal(seenStart, 52);
		assert.match(html, /transcript-part-sentinel/);
		assert.match(html, /START_52/);
	});

	it("snaps step markers and trace continuations back to the merged reasoning head", () => {
		const parts = [{ type: "text", text: "intro" }, { type: "reasoning", text: "a" },
			{ type: "step-start" }, { type: "reasoning", text: "b" }, { type: "step-start" },
			{ type: "step-start" }, { type: "reasoning", text: "c" }, { type: "step-start" }];
		const traces = reasoningGroups(parts);
		for (const index of [1, 2, 3, 4, 5, 6]) assert.equal(snapReasoningStart(index, parts, traces), 1);
		assert.equal(snapReasoningStart(7, parts, traces), 7);
	});

	it("SSR emits only the leading restored part button, never two prepend controls", () => {
		const ref = { current: null };
		const html = renderToStaticMarkup(createElement(TranscriptHistory, {
			column: ref, scroll: ref, historyEnd: 0, partCounts: [1, 65],
			initialWindowedRow: index => index === 1,
			children: [null, createElement("div", { key: "row", "data-transcript-row": "" },
				createElement(TranscriptPartWindow, {
					column: ref, scroll: ref, totalParts: 65, enabled: true, children: start => `START_${start}`,
				}))],
		}));
		assert.match(html, /transcript-part-sentinel/);
		assert.match(html, /START_55/);
		assert.doesNotMatch(html, /transcript-history-sentinel/);
		assert.equal(html.match(/<button/g)?.length, 1);
	});
});

// Linkedom supplies real DOM mutation and event propagation, but no layout,
// focus tracking or intersection scheduling. Model those boundaries only.
function transcriptDom(t: TestContext, hash = "") {
	const win = parseHTML("<html><body><div id='column'></div></body></html>");
	const column = win.document.querySelector<HTMLDivElement>("#column")!;
	const state = { isAtBottom: false, scrollTop: 200 };
	const refs = {
		column: { current: column },
		scroll: { current: { state, scrollRef: { current: column }, contentRef: { current: column } } as unknown as StickToBottomContext },
	};
	const observed = new Map<Observer, Element>();
	class Observer {
		constructor(readonly fire: (entries: { target: Element; isIntersecting: boolean }[]) => void) {}
		observe(target: Element) { observed.set(this, target); }
		disconnect() { observed.delete(this); }
	}
	const frames = new Map<number, FrameRequestCallback>();
	let id = 0;
	let root: Root | undefined;
	const errors: unknown[] = [];
	const globals = {
		window: win, document: win.document, location: { hash }, IntersectionObserver: Observer,
		IS_REACT_ACT_ENVIRONMENT: true,
		requestAnimationFrame: (cb: FrameRequestCallback) => { frames.set(++id, cb); return id; },
		cancelAnimationFrame: (handle: number) => frames.delete(handle),
	};
	const restore = Object.keys(globals).map(key => {
		const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
		return () => descriptor ? Object.defineProperty(globalThis, key, descriptor) : Reflect.deleteProperty(globalThis, key);
	});
	t.after(async () => {
		try {
			await act(() => root?.unmount());
			assert.equal(observed.size, 0, "observer leaked after unmount");
			assert.equal(frames.size, 0, "frame leaked after unmount");
			assert.deepEqual(errors, [], "recoverable hydration errors");
		} finally {
			for (const undo of restore) undo();
		}
	});
	let active: HTMLElement | undefined;
	Object.defineProperty(win.document, "activeElement", { get: () => active?.isConnected ? active : win.document.body });
	t.mock.method(win.HTMLElement.prototype, "focus", function (this: HTMLElement, options?: FocusOptions) {
		if (this.tagName !== "BUTTON") {
			assert.ok(this.hasAttribute("tabindex"));
			assert.equal(options?.preventScroll, true);
		}
		active = this;
	});
	// Each visible sentinel or keyed item consumes one line of vertical space.
	t.mock.method(win.HTMLElement.prototype, "getBoundingClientRect", function (this: HTMLElement) {
		const lines = [...column.querySelectorAll("[data-item], [data-testid$='-sentinel']:not([hidden])")];
		const index = lines.findIndex(line => line === this || this.contains(line));
		return { top: index * 24 - state.scrollTop };
	});
	async function flushFrames() {
		for (let i = 0; frames.size; i++) {
			assert.ok(i < 5, "idle frame loop");
			await act(() => {
				for (const [key, cb] of [...frames]) if (frames.delete(key)) cb(i * 16);
			});
		}
	}
	async function render(content: ReactNode) {
		const tree = createElement(StrictMode, null, content);
		if (!root) {
			column.innerHTML = renderToString(tree);
			Object.assign(globalThis, globals);
			await act(() => { root = hydrateRoot(column, tree, { onRecoverableError: err => errors.push(err) }); });
		} else {
			await act(() => root!.render(tree));
		}
		await flushFrames();
	}
	function owner(kind?: "history" | "part") {
		assert.equal(column.querySelectorAll("button").length, kind ? 1 : 0);
		assert.equal(observed.size, kind ? 1 : 0);
		for (const target of observed.values()) {
			assert.ok(target.isConnected && !target.hasAttribute("hidden"));
			assert.equal(target.getAttribute("data-testid"), `transcript-${kind}-sentinel`);
			assert.equal(target.querySelector("button"), column.querySelector("button"));
		}
	}
	function intersect() {
		const [observer, target] = [...observed][0]!;
		observer.fire([{ target, isIntersecting: true }]);
		assert.equal(frames.size, 1);
	}
	async function activate() {
		const button = column.querySelector("button")!;
		button.focus();
		await act(() => button.click());
		await flushFrames();
		assert.equal(win.document.activeElement, column.querySelector("[data-item]"));
	}
	return { win, column, refs, render, owner, intersect, activate, flushFrames };
}

describe("hydrated transcript windows", () => {
	it("returns ownership to history when a keyed long row is replaced by a short row", async t => {
		const { refs, render, owner } = transcriptDom(t);
		const update = (key: string, totalParts: number) => render(createElement(TranscriptHistory, {
			...refs, historyEnd: 0, partCounts: [1, totalParts], initialWindowedRow: () => totalParts > 14,
			children: [item(0, 1), createElement("div", { key, "data-transcript-row": "" },
				createElement(TranscriptPartWindow, {
					...refs, enabled: totalParts > 14, totalParts, children: from => `START_${from}`,
				}))],
		}));
		await update("a", 65);
		owner("part");
		await update("b", 3);
		owner("history");
	});

	for (const [key, lines, top] of [["b", 10, 100], ["a", 10, 100], ["b", 1, 200]] as const) {
		it(`preserves scroll across owner handoff to ${key} with ${lines} lines`, async t => {
			const { refs, render, owner, column } = transcriptDom(t);
			const state = refs.scroll.current.state;
			state.scrollTop = top;
			const update = (key: string, totalParts: number) => render([
				createElement(TranscriptHistory, {
					...refs, key: "history", historyEnd: 0, partCounts: [1, totalParts], initialWindowedRow: () => totalParts > 14,
					children: [item(0, 1), createElement("div", { key, "data-transcript-row": "" },
						createElement(TranscriptPartWindow, {
							...refs, enabled: totalParts > 14, totalParts, children: () => Array.from({ length: lines }, (_, i) => item(i, lines)),
						}))],
				}),
				lines === 10 ? item(99, 100) : null,
			]);
			await update("a", 65);
			owner("part");
			const sibling = column.querySelector('[data-item="99"]');
			if (sibling) assert.equal(sibling.getBoundingClientRect().top, 164);
			await update(key, 3);
			owner("history");
			assert.equal(state.scrollTop, top);
			if (lines === 10) {
				assert.ok(sibling?.isConnected);
				assert.ok(Math.abs(sibling.getBoundingClientRect().top - 164) <= 1);
			}
		});
	}

	for (const trigger of ["hashchange", "find"]) {
		it(`keeps a single-row ${trigger} reveal through shrink and regrowth`, async t => {
			const { refs, render, owner, win, column } = transcriptDom(t);
			const update = (totalParts: number) => render(createElement(TranscriptHistory, {
				...refs, historyEnd: 0, partCounts: [totalParts],
				children: [createElement(TranscriptPartWindow, {
					...refs, key: "same", enabled: totalParts > 14, totalParts, children: from => `START_${from}`,
				})],
			}));
			await update(21);
			owner("part");
			await act(() => { win.dispatchEvent(new win.Event(trigger === "find" ? kbdEventForAction("find") : trigger)); });
			await update(3);
			await update(21);
			owner();
			assert.equal(column.textContent, "START_0");
		});
	}
	// Preserve the same final item across truncation, not merely a matching label.
	function item(index: number, count: number) {
		return createElement("div", { key: count - index, "data-item": index, "data-transcript-row": "" }, String(index));
	}
	function checkAnchor(column: Element) {
		const last = [...column.querySelectorAll("[data-item]")].at(-1)!;
		const top = last.getBoundingClientRect().top;
		return (first: number) => {
			assert.equal(column.querySelector("[data-item]")?.getAttribute("data-item"), String(first));
			assert.ok(last.isConnected);
			const drift = last.getBoundingClientRect().top - top;
			assert.ok(Math.abs(drift) <= 1, `anchor drifted ${drift}px at start ${first}`);
		};
	}

	it("hands off the single connected observer across 65 → 3 → 21 parts and focuses the first revealed part", async t => {
		const { column, refs, render, owner, activate, intersect, flushFrames } = transcriptDom(t);
		const update = (totalParts: number) => render(createElement(TranscriptHistory, {
			...refs, historyEnd: 1, count: 2, initialWindowedRow: index => index === 1,
			partCounts: [1, totalParts],
			renderItem: index => index !== 1 ? null : createElement("div", { key: "row", "data-transcript-row": "" },
				createElement(TranscriptPartWindow, {
					...refs, totalParts, enabled: true,
					children: from => Array.from({ length: totalParts - from }, (_, i) => item(i + from, totalParts)),
				})),
		}));
		await update(65);
		const check = checkAnchor(column);
		check(55);
		owner("part");
		intersect();
		await flushFrames();
		check(43);
		intersect(); // an old pending callback must not load into the new window
		await update(3);
		owner("history");
		check(0);
		await update(21);
		owner("part");
		check(11);
		await activate();
		owner("history");
		check(0);
	});

	it("re-arms a same-keyed part window on re-enable and cancels pending work on unmount", async t => {
		const { column, refs, render, owner, intersect } = transcriptDom(t);
		const update = (enabled: boolean) => render(createElement(TranscriptPartWindow, {
			...refs, enabled, totalParts: 21,
			children: from => Array.from({ length: 21 - from }, (_, i) => item(i + from, 21)),
		}));
		await update(true);
		const check = checkAnchor(column);
		owner("part");
		await update(false);
		owner();
		check(0);
		await update(true);
		owner("part");
		check(11);
		intersect(); // leave a real scheduled load for teardown
	});

	it("reconnects lazy history across 20 → 1 → 20 rows without jumping or constructing hidden rows", async t => {
		const { column, refs, render, owner, activate, intersect, flushFrames } = transcriptDom(t);
		const built = new Set<number>();
		const update = (count: number) => render(createElement(TranscriptHistory, {
			...refs, count, historyEnd: count, renderItem: index => { built.add(index); return item(index, count); },
		}));
		await update(20);
		assert.deepEqual([...built], [12, 13, 14, 15, 16, 17, 18, 19]);
		const check = checkAnchor(column);
		owner("history");
		await update(1);
		owner();
		check(0);
		await update(20);
		owner("history");
		check(12);
		intersect();
		await flushFrames();
		check(6);
		await activate();
		owner();
		check(0);
	});

	for (const trigger of ["initial hash", "hashchange", "find"]) {
		it(`reveals even unmounted nested windows on ${trigger}`, async t => {
			const { win, column, refs, render, owner } = transcriptDom(t, trigger === "initial hash" ? "#part" : "");
			const update = (partCounts: number[]) => render(createElement(TranscriptHistory, {
				...refs, historyEnd: 1, partCounts, initialWindowedRow: () => true,
				children: partCounts.map(totalParts => createElement("div", { key: totalParts, "data-transcript-row": "" },
					createElement(TranscriptPartWindow, {
						...refs, enabled: true, totalParts,
						children: from => createElement("span", { "data-start": from }),
					}))),
			}));
			await update([32, 65]);
			if (trigger !== "initial hash") {
				owner("part");
				await act(() => { win.dispatchEvent(new win.Event(trigger === "find" ? kbdEventForAction("find") : trigger)); });
			}
			owner();
			assert.equal(column.querySelectorAll('[data-start="0"]').length, 2);
			// A late mount cannot rely on checking location.hash itself.
			win.location.hash = "";
			await update([32, 65, 21]);
			assert.equal(column.querySelectorAll('[data-start="0"]').length, 3);
			owner();
		});
	}

	it("keeps old passages and coordinates through partially grouped prepends and Find", async t => {
		const { refs, render, column, intersect, flushFrames, win } = transcriptDom(t);
		await render(createElement(TranscriptPartWindow, {
			...refs, enabled: true, totalParts: 65,
			children: (from, tailStart) => groupSettledParts(Array.from({ length: 65 - from }, (_, i) => item(i + from, 65)), from, tailStart),
		}));
		const check = checkAnchor(column);
		for (const start of [43, 31]) {
			intersect();
			await flushFrames();
			check(start);
		}
		const first = column.querySelector('[data-item="31"]')!;
		assert.ok(first.closest("[data-settled-part-group]"));
		assert.equal(column.querySelector('[data-item="55"]')!.closest("[data-settled-part-group]"), null);
		await act(() => { win.dispatchEvent(new win.Event(kbdEventForAction("find"))); });
		check(0);
		assert.equal(column.querySelector('[data-item="31"]'), first);
		assert.equal(column.querySelectorAll("[data-item]").length, 65);
	});

	function assistantRow(message: LhViewMessage, refs: ReturnType<typeof transcriptDom>["refs"], isRestored: boolean) {
		return (isLastMessage: boolean) => createElement(TranscriptMessageRow, {
			key: message.id, message, messageIndex: 0, chatId: "test", isRestored, isOlder: !isLastMessage,
			isLiveTail: false, busy: false, showTeachDivider: false, teachStep: -1,
			activeMarkdownPartId: undefined, dshReplyId: undefined, dockedProblem: null, pendingPluginQuestionId: undefined,
			malformedQuestions: [], hasPendingQuestion: false, compacting: false, blurRevealEnabled: false,
			managedDshBeta: false, isWorkspace: true, courseOrigin: undefined, courseFiles: undefined,
			sourceTextParts: new Map(), sideEntryMap: undefined, sideHistoryIds: new Set<string>(),
			pluginProblemSnapshots: undefined, hasNonBuiltinTool: false, pluginToolRenderers: [], jobs: [],
			onOpenPlan() {}, onOpenSideThread() {}, onGetSideCopyText: () => undefined, onRetryQuestion() {},
			scrollContextRef: refs.scroll, transcriptColumnRef: refs.column,
		});
	}

	it("preserves all six leading passages and an edited nested input when a live row becomes older", async t => {
		const { column, refs, render } = transcriptDom(t);
		const row = assistantRow({
			id: "live", role: "assistant",
			parts: Array.from({ length: 16 }, (_, i) => ({ type: "text", text: `line${i}` })),
		}, refs, false);
		await render([row(true)]);
		const passages = () => [...column.querySelectorAll(".lh-source-passage")];
		const before = passages();
		assert.equal(before.length, 16);
		// Model a plugin's private React root: its uncontrolled input must
		// remain attached to the visible row, not a discarded subtree.
		const host = column.ownerDocument.createElement("div");
		before[0]!.append(host);
		const editor = createRoot(host);
		try {
			await act(() => editor.render(createElement("input", { key: "draft", defaultValue: "initial" })));
			const input = host.querySelector("input")!;
			input.value = "unsaved solution";
			await render([row(false), createElement("div", { key: "next" }, "new question")]);
			const after = passages();
			for (let i = 0; i < 6; i++) assert.equal(before[i] === after[i], true, `part ${i} remounted`);
			assert.equal(column.querySelector("input"), input);
			assert.equal(input.value, "unsaved solution");
			assert.equal(column.querySelector("[data-settled-part-group]"), null);
		} finally {
			await act(() => editor.unmount());
		}
	});

	it("formats short Markdown before trailing markers on open and never downgrades it on append", async t => {
		const { column, refs, render } = transcriptDom(t);
		const message: LhViewMessage = {
			id: "restored", role: "assistant",
			parts: Array.from({ length: 21 }, (_, i) => i < 13
				? { type: "text", text: `**line${i}**` } : { type: "step-start" }),
		};
		const row = assistantRow(message, refs, true);
		const opening = [row(true)];
		assert.doesNotMatch(renderToString(opening), /\*\*line/);
		await render(opening);
		const first = column.querySelector("strong");
		assert.equal(first?.textContent, "line11");
		await render([row(false), createElement("div", { key: "next" }, "new question")]);
		assert.equal(column.querySelector("strong"), first);
		assert.equal(column.querySelectorAll("strong").length, 2);
		assert.doesNotMatch(column.textContent!, /\*\*line/);
	});

	it("skips getBoundingClientRect calls on scrolled-up same-row streaming updates while keeping 0px drift on keyed swap", async t => {
		const { refs, render, owner, column, win } = transcriptDom(t);
		const state = refs.scroll.current.state;
		state.scrollTop = 100;
		const update = (key: string, totalParts: number, streamText: string) => render([
			createElement(TranscriptHistory, {
				...refs, key: "history", historyEnd: 0, partCounts: [1, totalParts, 1], initialWindowedRow: index => index === 1 && totalParts > 14,
				children: [
					item(0, 1),
					createElement("div", { key, "data-transcript-row": "" },
						createElement(TranscriptPartWindow, {
							...refs, enabled: totalParts > 14, totalParts, children: () => Array.from({ length: 10 }, (_, i) => item(i, 10)),
						})),
					createElement("div", { key: "live", "data-transcript-row": "", "data-item": 2 }, streamText),
				],
			}),
			item(99, 100),
		]);
		await update("a", 65, "tok0");
		owner("part");
		const sibling = column.querySelector('[data-item="99"]');
		assert.ok(sibling);
		const initialSiblingTop = sibling.getBoundingClientRect().top;

		let rectCalls = 0;
		const origRect = win.HTMLElement.prototype.getBoundingClientRect;
		win.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
			rectCalls++;
			return origRect.call(this);
		};
		try {
			for (let i = 1; i <= 5; i++) {
				await update("a", 65, `tok${i}`);
			}
			assert.equal(rectCalls, 0, "same-row streaming updates must not force getBoundingClientRect when scrolled up with suppressButton");
		} finally {
			win.HTMLElement.prototype.getBoundingClientRect = origRect;
		}

		await update("b", 3, "tok5");
		owner("history");
		assert.equal(state.scrollTop, 100);
		assert.ok(sibling.isConnected);
		assert.equal(sibling.getBoundingClientRect().top - initialSiblingTop, 0);
	});
	for (const variant of ["outer-swap", "inner-swap", "same-key-resnap"] as const) {
		it(`preserves 0px drift across [1,65] -> [1,65] renderItem snap collapse (55 -> 0) for ${variant}`, async t => {
			const { refs, render, owner, column, win } = transcriptDom(t);
			const state = refs.scroll.current.state;
			state.scrollTop = 100;
			const update = (outerKey: string, innerKey: string, snapped: number, streamText = "tok0") => render([
				createElement(TranscriptHistory, {
					...refs,
					key: "history",
					historyEnd: 0,
					count: 3,
					getPartCount: index => index === 1 ? 65 : 1,
					getRowKey: index => index === 1 ? outerKey : index === 0 ? "m0" : "live",
					initialWindowedRow: index => index === 1,
					renderItem: index => {
						if (index === 0) return item(0, 1);
						if (index === 2) return createElement("div", { key: "live", "data-transcript-row": "", "data-item": 2 }, streamText);
						return createElement("div", { key: outerKey, "data-transcript-row": "" },
							createElement(TranscriptPartWindow, {
								...refs,
								key: innerKey,
								enabled: true,
								totalParts: 65,
								snapStart: () => snapped,
								children: start => Array.from({ length: 65 - start }, (_, i) => item(start + i, 65)),
							}));
					},
				}),
				item(99, 100),
			]);

			await update("A", "wA", 55, "tok0");
			owner("part");
			const sibling = column.querySelector('[data-item="99"]');
			assert.ok(sibling);
			const initialTop = sibling.getBoundingClientRect().top;
			assert.equal(initialTop, 188);

			// Unchanged same-row streaming updates must perform 0 layout reads.
			let rectCalls = 0;
			const origRect = win.HTMLElement.prototype.getBoundingClientRect;
			win.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
				rectCalls++;
				return origRect.call(this);
			};
			try {
				await update("A", "wA", 55, "tok1");
				await update("A", "wA", 55, "tok2");
				assert.equal(rectCalls, 0, `${variant}: unchanged streaming must do 0 getBoundingClientRect calls`);
			} finally {
				win.HTMLElement.prototype.getBoundingClientRect = origRect;
			}

			if (variant === "outer-swap") {
				await update("B", "wA", 0, "tok2");
			} else if (variant === "inner-swap") {
				await update("A", "wB", 0, "tok2");
			} else {
				await update("A", "wA", 0, "tok2");
			}
			owner("history");
			assert.equal(state.scrollTop, 1420, `${variant}: scrollTop must compensate +1320px for 55 revealed items`);
			assert.ok(sibling.isConnected);
			assert.equal(sibling.getBoundingClientRect().top, 188, `${variant}: surviving sibling must keep exact 188px top (0px drift)`);
		});
	}
});

describe("authoritySignature, computeRowBusy, and visibleQueuedSteersByIds", () => {
	it("never aliases data: quiz questions or middle-differing image payloads while keeping MB images compact", () => {
		const bigA = "A".repeat(1_200_000);
		const bigB = "B" + "A".repeat(1_199_999);
		const bigC = "A".repeat(1_199_999) + "C";
		const bigD = "A".repeat(1_200_001);
		const bigMidX = "A".repeat(600_000) + "X" + "A".repeat(599_999);
		const bigMidY = "A".repeat(600_000) + "Y" + "A".repeat(599_999);
		const userWithImage = (data: string, mimeType = "image/png"): LhMessage => ({
			role: "user",
			id: "u_img",
			content: [
				{ type: "text", text: "See image" },
				{ type: "image", mimeType, data },
			],
			timestamp: 1,
		} as LhMessage);
		const liveProse = (text: string) => assistant("a_live", [{ type: "text", text }], "pending");

		const sigA = authoritySignature([userWithImage(bigA), liveProse("hello")]);
		assert.ok(sigA.signature.length < 1000, `signature must stay compact, got length ${sigA.signature.length}`);
		assert.equal(sigA.imagePayloads.length, 1);
		assert.equal(sigA.imagePayloads[0], bigA);
		assert.deepEqual(
			authoritySignature([userWithImage(bigA), liveProse("hello world")]),
			sigA,
			"assistant text updates keep signature and image refs stable",
		);
		assert.notDeepEqual(authoritySignature([userWithImage(bigB), liveProse("hello")]), sigA, "prefix change invalidates");
		assert.notDeepEqual(authoritySignature([userWithImage(bigC), liveProse("hello")]), sigA, "suffix change invalidates");
		assert.notDeepEqual(authoritySignature([userWithImage(bigD), liveProse("hello")]), sigA, "length change invalidates");
		assert.notDeepEqual(authoritySignature([userWithImage(bigA, "image/jpeg"), liveProse("hello")]), sigA, "mimeType change invalidates");

		// Middle-byte difference with identical length & head/tail MUST invalidate nativeAnalysis.
		const base: LhMessage[] = [{ ...newUserMessage("base"), id: "u0" }];
		const midX = nativeAnalysis({ base, tail: [userWithImage(bigMidX)], rows: [...base, userWithImage(bigMidX)] });
		const midXAgain = nativeAnalysis({ base, tail: [userWithImage(bigMidX)], rows: [...base, userWithImage(bigMidX)] });
		assert.equal(midXAgain, midX, "identical MB image payload reuses cached nativeAnalysis");
		const midY = nativeAnalysis({ base, tail: [userWithImage(bigMidY)], rows: [...base, userWithImage(bigMidY)] });
		assert.notEqual(midY, midX, "middle-byte difference in image payload must invalidate cached nativeAnalysis");

		// Quiz question starting with data:image/png;base64,... differing only in middle MUST invalidate!
		const quizWith = (marker: string) => assistant("q_live", [toolCall("tc_q", "quiz", {
			question: `data:image/png;base64,${"a".repeat(200)}${marker}${"b".repeat(200)}`,
			options: [{ label: "A" }, { label: "B" }],
			correctAnswer: "A",
			explanation: "ok",
		})], "toolUse");
		const qx = quizWith("X");
		const qy = quizWith("Y");
		const analysisX = nativeAnalysis({ base, tail: [qx], rows: [...base, qx] });
		const analysisY = nativeAnalysis({ base, tail: [qy], rows: [...base, qy] });
		assert.notEqual(analysisY, analysisX, "quiz data: question differing in middle must invalidate nativeAnalysis");
		assert.notEqual(
			(analysisY.pending?.input as { question?: string } | undefined)?.question,
			(analysisX.pending?.input as { question?: string } | undefined)?.question,
		);
		assert.deepEqual(analysisY.pending, pendingQuestionOf([...base, qy]));
	});

	it("keeps rowBusy true for a non-last active DSH reply followed by a marker and false for settled historical rows", () => {
		assert.equal(computeRowBusy({
			busy: true,
			isLiveTail: false,
			matchesMalformed: false,
			isDsh: true,
			hasReasoning: true,
			hasActiveDshReply: true,
			isLastMessage: false,
		}), true);
		assert.equal(computeRowBusy({
			busy: true,
			isLiveTail: false,
			matchesMalformed: false,
			isDsh: true,
			hasReasoning: true,
			hasActiveDshReply: false,
			isLastMessage: false,
		}), false);
		assert.equal(computeRowBusy({
			busy: true,
			isLiveTail: false,
			matchesMalformed: false,
			isDsh: true,
			hasReasoning: true,
			hasActiveDshReply: false,
			isLastMessage: true,
		}), true);
	});

	it("keeps visibleQueuedSteersByIds in exact parity with visibleQueuedSteers", () => {
		const queue = [
			{ id: "s1", text: "first" },
			{ id: "s2", text: "second" },
			{ id: "s3", text: "third" },
		];
		const cases: LhMessage[][] = [
			[],
			[{ id: "other" } as LhMessage],
			[{ id: "s1" } as LhMessage, { id: "s3" } as LhMessage],
			[{ id: "s1" } as LhMessage, { id: "s2" } as LhMessage, { id: "s3" } as LhMessage],
			[{ id: undefined } as unknown as LhMessage, { id: "s2" } as LhMessage],
		];
		for (const messages of cases) {
			const ids = new Set(messages.map((m) => (m as { id?: string }).id));
			assert.deepEqual(visibleQueuedSteersByIds(queue, ids), visibleQueuedSteers(queue, messages));
		}
		assert.deepEqual(visibleQueuedSteersByIds([], new Set(["s1"])), []);
	});
});
