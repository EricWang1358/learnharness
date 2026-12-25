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
import { SessionModel } from "../components/session-core.ts";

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
});
