import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import {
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
import { SessionModel } from "../components/session-core.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	computeHistoryStart,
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

	it("defers the history button and observer until the leading part window finishes", () => {
		const ref = { current: null };
		const partProps = { column: ref, scroll: ref, enabled: true, totalParts: 65, children: () => null };
		const history = new TranscriptHistory({ column: ref, scroll: ref, historyEnd: 0, partCounts: [1, 65],
			children: [null, createElement(TranscriptPartWindow, partProps)] });
		const part = new TranscriptPartWindow(partProps);
		const provider = history.render().props;
		part.context = provider.value;
		const button = provider.children[0].props;
		const sentinel = { hidden: false, nextElementSibling: {
			hasAttribute: () => true,
			querySelector: () => part.render().props.children[0] || null,
		} };
		button.ref(sentinel);
		const prevRaf = globalThis.requestAnimationFrame;
		let frames = 0;
		globalThis.requestAnimationFrame = () => ++frames;
		try {
			provider.value.refresh();
			assert.equal(sentinel.hidden, true);
			button.children.props.onClick();
			assert.equal(frames, 0, "outer load blocked even on stale clicks");
			const previous = part.state;
			part.state = { start: 0 };
			part.componentDidUpdate(partProps, previous);
			assert.equal(sentinel.hidden, false);
			assert.equal(frames, 1, "outer observer rearmed on the next frame");
		} finally {
			globalThis.requestAnimationFrame = prevRaf;
		}
	});

	it("reveals full history/parts immediately on find and hashchange listeners", () => {
		const listeners = new Map<string, Set<EventListener>>();
		const prevWindow = (globalThis as { window?: unknown }).window;
		const prevRaf = globalThis.requestAnimationFrame;
		const prevCancel = globalThis.cancelAnimationFrame;
		(globalThis as { window?: unknown }).window = {
			location: { hash: "" },
			addEventListener: (type: string, fn: EventListener) => {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type)!.add(fn);
			},
			removeEventListener: (type: string, fn: EventListener) => {
				listeners.get(type)?.delete(fn);
			},
		};
		globalThis.requestAnimationFrame = () => 1;
		globalThis.cancelAnimationFrame = () => {};
		try {
			const noopRef = { current: null };
			const history = new TranscriptHistory({
				column: noopRef,
				scroll: noopRef,
				historyEnd: 0,
				partCounts: [1, 32, 1, 65],
				children: [
					createElement("div", { key: "m0" }),
					createElement("div", { key: "m1" }),
					createElement("div", { key: "m2" }),
					createElement("div", { key: "m3" }),
				],
			});
			history.setState = ((update: { start: number } | ((prev: { start: number }) => { start: number })) => {
				history.state = typeof update === "function" ? update(history.state) : update;
			}) as typeof history.setState;
			assert.equal(history.state.start, 3);
			history.componentDidMount();
			const findHandlers = [...listeners.entries()].find(([k]) => k !== "hashchange")?.[1];
			assert.ok(findHandlers && findHandlers.size === 1, "must register find listener");
			for (const fn of findHandlers) fn(new Event("find"));
			assert.equal(history.state.start, 0, "find must flush TranscriptHistory start to 0");
			history.componentWillUnmount();

			listeners.clear();
			const partWin = new TranscriptPartWindow({
				enabled: true,
				totalParts: 65,
				initialTail: 10,
				snapStart: (idx) => (idx === 55 ? 52 : idx),
				column: noopRef,
				scroll: noopRef,
				children: () => null,
			});
			partWin.setState = ((update: { start: number } | ((prev: { start: number }) => { start: number })) => {
				partWin.state = typeof update === "function" ? update(partWin.state) : update;
			}) as typeof partWin.setState;
			assert.equal(partWin.state.start, 52);
			partWin.componentDidMount();
			const hashHandlers = listeners.get("hashchange");
			assert.ok(hashHandlers && hashHandlers.size === 1, "must register hashchange listener");
			for (const fn of hashHandlers) fn(new Event("hashchange"));
			assert.equal(partWin.state.start, 0, "hashchange must flush TranscriptPartWindow start to 0");
			partWin.componentWillUnmount();
		} finally {
			if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
			else (globalThis as { window?: unknown }).window = prevWindow;
			globalThis.requestAnimationFrame = prevRaf;
			globalThis.cancelAnimationFrame = prevCancel;
		}
	});
});
