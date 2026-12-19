import React, { act } from "react";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { newNextMessage, newThinkingMessage, type LhMessage } from "../src/core/native-messages.ts";
import type { ChatInput } from "../src/core/index.ts";

const prefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
after(() => {
	if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
	else process.env.LH_RELEASE_PREFIX = prefix;
});
const { Chat } = await import("../components/chat.tsx");
const { PracticeDock } = await import("../components/practice-dock.tsx");
const { mountPluginChrome } = await import("./helpers/plugin-chrome.tsx");

// Deliberately reuse the provider's call id to exercise legacy DeepSeek history.
function exercise(index: number, statement?: string): LhMessage[] {
	const name = statement ? "problem" : "conclude";
	const id = statement ? "call_0" : "grade-" + index;
	const args: JsonObject = statement ? { statement, mode: "recall", modelSolution: "Hidden solution " + index }
		: { outcome: "solved", verdict: "Correct" };
	const message = fauxAssistantMessage([fauxText("Step " + index), fauxToolCall(name, args, { id })], { stopReason: "toolUse" });
	return [
		{ ...message, id: name + index },
		{ id: name + "-ack-" + index, role: "toolResult", toolCallId: id, toolName: name,
			content: [fauxText("Accepted")], details: null, isError: false, timestamp: index },
		...(!statement ? [{ ...fauxAssistantMessage("Ready for another?"), id: "pause-" + index }] : []),
	];
}

test("DSH practice hands focus across delayed next, answer, grading and another question", async () => {
	let history = [...exercise(1, "Previous question"), ...exercise(1)];
	const posts: ChatInput[] = [];
	const streams: ((response: Response) => void)[] = [];
	const finish = async (...reply: LhMessage[]) => {
		const settle = streams.shift();
		assert.ok(settle, "an intercepted turn is waiting for its reply");
		history = [...history, ...reply];
		await act(async () => settle(new Response("data: [DONE]\n\n")));
	};
	const f = await mountPluginChrome({ activate() {} }, <Chat chatId="one" title="Practice" kind="practice" initialMessages={history} initialConfigured />, {
		pathname: "/chat/one",
		prepareDom(dom) {
			const values = new Map<string, string>();
			const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value),
				removeItem: (key: string) => values.delete(key) };
			const globals = { React, location: new URL("http://fixture/chat/one"), localStorage: storage, sessionStorage: storage,
				ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } };
			const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
			Object.assign(globalThis, globals);
			const proto = dom.window.HTMLElement.prototype;
			const methods = ["getAnimations", "animate", "offsetWidth"].map(key => [key, Object.getOwnPropertyDescriptor(proto, key)] as const);
			Object.defineProperty(proto, "getAnimations", { configurable: true, value: () => [] });
			Object.defineProperty(proto, "animate", { configurable: true, value: () => ({ cancel() {}, finished: Promise.resolve() }) });
			Object.defineProperty(proto, "offsetWidth", { configurable: true, get() { return this.clientWidth; } });
			return () => {
				for (const [obj, descriptors] of [[globalThis, previous], [proto, methods]] as const) {
					for (const [key, descriptor] of descriptors) {
						if (descriptor) Object.defineProperty(obj, key, descriptor);
						else Reflect.deleteProperty(obj, key);
					}
				}
			};
		},
		fetch: async (input, init) => {
			const url = String(input);
			if (url === "/api/chat" && init?.method === "POST") {
				const sent = JSON.parse(String(init.body)).input as ChatInput;
				posts.push(sent);
				if (sent.type === "next") history = [...history, newNextMessage()];
				else if (sent.type === "thinking") history = [...history, newThinkingMessage(sent.problemCallId, sent.text)];
				else assert.fail("Unexpected practice input");
				return Response.json({ ok: true });
			}
			assert.ok(!init?.method || init.method === "GET");
			if (url === "/api/chats/one") return Response.json({ id: "one", messages: history, turnInFlight: false });
			if (url === "/api/chats/one/stream") return new Promise<Response>(resolve => streams.push(resolve));
			if (url === "/api/jobs?chatId=one") return Response.json({ jobs: [], turnInFlight: false });
			if (url === "/api/chats/one/side-chats") return Response.json({ threads: [] });
			if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
			return Response.json({});
		},
	});
	const field = (owner: string) => {
		const input = f.document.querySelector<HTMLElement>('[data-testid="' + owner + '"] [data-file-path-input]');
		assert.ok(input, owner);
		return input;
	};
	const enter = async (field: HTMLElement, isComposing = false) => {
		const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter", isComposing });
		await act(async () => { field.dispatchEvent(event); });
	};
	try {
		const composer = field("composer");
		composer.focus();
		await enter(composer);
		assert.deepEqual(posts, [{ type: "next" }]);
		assert.ok(f.document.activeElement === composer, "thinking still uses the original composer");
		await finish(...exercise(2, "Which answer?\nA、First\nB、Second"));
		const answer = field("practice-thinking-field");
		assert.ok(f.document.activeElement === answer, "the new editor receives the next keystroke");
		assert.equal(f.document.querySelectorAll('[data-testid="problem-card"]').length, 1);
		assert.match(f.document.querySelector('[data-testid="problem-card"]')?.textContent ?? "", /Previous question/);
		assert.equal(f.document.body.textContent?.split("Which answer?").length, 2, "the active question appears once");
		assert.doesNotMatch(f.document.body.textContent ?? "", /Hidden solution 2/);

		const option = f.document.querySelector<HTMLElement>('[data-practice-option="B"]')!;
		option.focus();
		await f.click(option);
		assert.equal(answer.textContent, "B");
		assert.ok(f.document.activeElement === answer, "clicking a choice returns to the same field");
		await enter(answer, true);
		assert.equal(posts.length, 1, "IME confirmation must not submit");
		await enter(answer);
		assert.equal(posts[1]?.type, "thinking");
		assert.equal(posts[1]?.type === "thinking" && posts[1].text, "B");
		await finish(...exercise(2));
		assert.ok(f.document.activeElement === field("composer"), "the follow-up field can receive text or Enter");
		assert.equal(f.document.querySelectorAll('[data-testid="problem-card"]').length, 2, "the completed exercise returns to the record");
		await enter(field("composer"));
		assert.deepEqual(posts.map(post => post.type), ["next", "thinking", "next"]);
		const other = f.document.createElement("input");
		f.document.body.append(other);
		other.focus();
		await finish(...exercise(3, "Fill in the blank: ____"));
		assert.ok(f.document.activeElement === other, "the learner has moved on to another field");
		assert.equal(field("practice-thinking-field").textContent, "");
	} finally { await f.close(); }
});

test("DSH practice preserves the draft and returns focus when the collapsed exercise reopens", async () => {
	const view = (expanded: boolean) => <PracticeDock problemCallId="p1" expanded={expanded} input={{ statement: "Fill the gap: ____" }}
		onExpand={() => {}} onSubmit={() => assert.fail("unexpected submission")} />;
	const f = await mountPluginChrome({ activate() {} }, view(true));
	try {
		const answer = () => f.document.querySelector<HTMLElement>("[data-file-path-input]")!;
		assert.ok(f.document.activeElement === answer());
		await act(async () => {
			answer().textContent = "My draft";
			answer().dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		await f.render(view(false));
		assert.equal(answer(), null);
		f.document.querySelector<HTMLElement>('[data-testid="practice-dock-bar"]')!.focus();
		await f.render(view(true));
		assert.ok(f.document.activeElement === answer());
		assert.equal(answer().textContent, "My draft");
		await f.render(view(false));
		f.document.body.focus();
		Object.defineProperty(f.document, "getSelection", { configurable: true, value: () => ({ isCollapsed: false }) });
		await f.render(view(true));
		assert.ok(f.document.activeElement === f.document.body, "reading a selected passage takes priority");
		Reflect.deleteProperty(f.document, "getSelection");
		await f.render(<div inert>{view(true)}</div>);
		assert.ok(f.document.activeElement === f.document.body, "a covered session cannot claim focus");
	} finally { await f.close(); }
});
