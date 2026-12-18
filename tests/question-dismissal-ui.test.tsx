import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act } from "react";
import { Chat } from "../components/chat.tsx";
import { dismissAppends, parseDismissInput } from "../src/core/input-events.ts";
import { pendingQuestionOf, type LhMessage } from "../src/core/native-messages.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const course = "skip-reading-fixture";
const recordPath = "/api/chats/" + course;
const draft = "  A tentative explanation.\nKeep this second line.  ";
const assistant = {
	role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture", timestamp: 1, stopReason: "toolUse",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
} as const;
const lesson: LhMessage[] = [
	{ ...assistant, id: "probe", content: [{ type: "toolCall", id: "done", name: "probe_done", arguments: {} }] },
	{ id: "done-result", role: "toolResult", toolCallId: "done", toolName: "probe_done", content: [{ type: "text", text: "Done" }], details: { ok: true }, isError: false, timestamp: 2 },
	{ ...assistant, id: "question", content: [{ type: "text", text: "Synthetic lesson." }, { type: "toolCall", id: "pending", name: "explain",
		arguments: { type: "check", nodeId: "node", question: "Explain the result", correctAnswer: "Fixture" } }] },
];

test("ordinary Chat keeps the complete local reading draft after a refused confirmed Skip", async () => {
	let durable = [...lesson], accept = false, reads = 0;
	const submitted: (string | undefined)[] = [];
	const path = "/chat/" + course;
	const f = await mountPluginChrome({ activate() {} }, <Chat chatId={course} title="Synthetic skip" initialMessages={lesson} initialConfigured />, {
		pathname: path,
		prepareDom(dom) {
			const values = new Map<string, string>();
			const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value),
				removeItem: (key: string) => values.delete(key) };
			const globals = {
				Event: dom.window.Event,
				ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
				DOMRect: class {
					constructor(public x = 0, public y = 0, public width = 0, public height = 0) {}
					get left() { return this.x; } get right() { return this.x + this.width; }
					get top() { return this.y; } get bottom() { return this.y + this.height; }
				},
				navigator: { userAgent: "", platform: "" }, location: new URL("http://fixture" + path),
				localStorage: storage, sessionStorage: storage,
			};
			const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
			for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
			Object.defineProperty(dom.window.HTMLElement.prototype, "getAnimations", { configurable: true, value: () => [] });
			Object.defineProperty(dom.window.HTMLElement.prototype, "animate", { configurable: true, value: () => ({ cancel() {}, finished: Promise.resolve() }) });
			return () => {
				for (const [key, descriptor] of previous) {
					if (descriptor) Object.defineProperty(globalThis, key, descriptor);
					else Reflect.deleteProperty(globalThis, key);
				}
			};
		},
		fetch: async (input, init) => {
			const url = String(input);
			if (url === recordPath + "/dismiss") {
				assert.equal(init?.method, "POST");
				const body = parseDismissInput(JSON.parse(String(init.body)).input);
				assert.equal(body.type, "dismiss");
				if (body.type !== "dismiss") assert.fail("expected a synthetic built-in question skip");
				assert.equal(body.toolCallId, "pending");
				assert.equal(body.answer.dismissed, true);
				submitted.push(body.answer.readingThinking);
				if (!accept) return Response.json({ error: "Synthetic refusal" }, { status: 503 });
				durable = [...durable, ...dismissAppends({ messages: durable }, body)];
				return Response.json({ ok: true });
			}
			assert.notEqual(init?.method, "POST", "no answer or teacher POST");
			if (url === recordPath) { reads++; return Response.json({ id: course, messages: durable, turnInFlight: false }); }
			if (url === recordPath + "?view=stats") return Response.json({ turns: [] });
			if (url === recordPath + "/side-chats") return Response.json({ threads: [], answering: {} });
			if (url === "/api/settings") return Response.json({ settings: { version: 1 } });
			if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
			if (url === "/api/jobs?chatId=" + course) return Response.json({ jobs: [], turnInFlight: false });
			if (url === "/api/chats") return Response.json({ chats: [] });
			if (url === "/api/graph") return Response.json({ propositions: [], chains: [], sessions: [] });
			if (url === "/api/graph/costs") return Response.json(null);
			throw new Error("Unexpected intercepted fixture request: " + url);
		},
	});
	const field = () => f.document.querySelector<HTMLElement>('[data-testid="reading-thinking-field"] [data-file-path-input]');
	async function confirmSkip() {
		// The global keyboard layer dispatches this event on Escape; the real
		// Chat confirmation owns the reading input, pending target and request.
		await act(async () => { window.dispatchEvent(new CustomEvent("lh:kbd-abort-turn")); });
		const confirm = f.document.querySelector<HTMLElement>('[data-testid="abort-turn-confirm"]');
		assert.ok(confirm);
		await f.click(confirm);
	}
	try {
		const input = field();
		assert.ok(input);
		await act(async () => {
			input.focus();
			input.textContent = draft;
			input.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		assert.equal(field()?.textContent, draft);
		const before = reads;
		await confirmSkip();
		assert.deepEqual(submitted, [draft.trim()], "wire text still follows its original trimmed contract");
		assert.equal(reads, before + 1);
		assert.equal(pendingQuestionOf(durable)?.toolCallId, "pending");
		assert.match(f.document.body.textContent ?? "", /The dismissal failed \(503\)/);
		assert.equal(field()?.textContent, draft, "only a confirmed skip may consume this question's raw reading draft");
		accept = true;
		await confirmSkip();
		assert.deepEqual(submitted, [draft.trim(), draft.trim()]);
		assert.equal(reads, before + 1, "the successful retry stays silent");
		assert.equal(pendingQuestionOf(durable), null);
		assert.equal(field(), null);
	} finally {
		await f.close();
	}
});
