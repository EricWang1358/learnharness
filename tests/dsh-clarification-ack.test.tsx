import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { DshQuestionSlot } from "../components/dsh-clarification.tsx";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";
import { installModalDom } from "./modal-dom.ts";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import type { DshClarification } from "../src/core/index.ts";

const first = { requestId: "fixture-request", questions: [{ id: "fixture-question", question: "A synthetic question",
	options: [{ label: "Fixture answer" }] }] } satisfies DshClarification;
const next = { requestId: "next-request", questions: [{ id: "next-question", question: "Next synthetic question" }] } satisfies DshClarification;
const accepted = () => new Response(null, { status: 204 });
const route = "/api/dsh-clarification?chatId=fixture";

async function mount(t: TestContext, replies: Promise<Response>[]) {
	const dom = parseHTML("<html><body><main id='root'></main></body></html>");
	const posts: unknown[] = [];
	const reads: ReturnType<typeof Promise.withResolvers<Response>>[] = [];
	const events = new Map<string, (body: string) => void>();
	const values = { React, window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: unknown, init?: RequestInit) => {
			if (url === "/api/settings") return Response.json({ settings: null, dictationEngine: null, availableEngines: [] });
			assert.equal(url, route);
			if (init?.method === "POST") {
				posts.push(JSON.parse(String(init.body)));
				return replies[posts.length - 1]!;
			}
			const pending = Promise.withResolvers<Response>();
			reads.push(pending);
			return pending.promise;
		},
	};
	const saved = new Map(Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, values);
	const restore = installModalDom(dom);
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(dom.document.querySelector("#root")!);
	t.after(async () => {
		try { await act(async () => root.unmount()); } finally {
			restore();
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	const connect = (): NotifySource => ({ close() {}, onOpen() {}, onEvent: (name, listener) => { events.set(name, listener); } });
	await act(async () => root.render(<InteractionLayersProvider><ServerEventsProvider connect={connect}>
		<DshQuestionSlot chatId="fixture"><button data-testid="main-composer">Main composer</button></DshQuestionSlot>
	</ServerEventsProvider></InteractionLayersProvider>));
	const get = (id: string) => dom.document.querySelector('[data-testid="' + id + '"]');
	const card = () => get("dsh-clarification");
	const read = (i: number, value: DshClarification | null) => act(async () => reads[i]!.resolve(Response.json(value)));
	await read(0, first);
	assert.ok(card());
	const click = (label: string) => act(async () => {
		const action = [...card()!.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === label);
		assert.ok(action && !action.disabled, label);
		action.click();
	});
	const choose = () => act(async () => {
		const option = card()!.querySelector<HTMLInputElement>('input[type="radio"]')!;
		option.checked = true;
		option.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
	});
	const notify = () => act(async () => events.get("chats-changed")!("{}"));
	return { get, card, click, choose, read, notify, posts, reads };
}

test("accepted Skip releases the classroom even when no server event arrives", async t => {
	const f = await mount(t, [Promise.resolve(accepted())]);
	await f.click("跳过");
	assert.deepEqual(f.posts, [{ requestId: first.requestId, answers: [{ id: "fixture-question", selected: [] }] }]);
	assert.ok(f.get("main-composer"), "the accepted card no longer owns the composer");
	assert.equal(f.card(), null);
	assert.equal(f.reads.length, 1, "no new polling or acknowledgement read");
});

test("a pre-acknowledgement read cannot reopen the accepted card; a later event can open a successor", async t => {
	const reply = Promise.withResolvers<Response>();
	const f = await mount(t, [reply.promise]);
	await f.choose();
	await f.click("提交回答");
	await f.notify();
	await f.read(1, first);
	assert.match(f.card()?.textContent ?? "", /A synthetic question/, "a fresh read before ACK can still truthfully show the request");
	await f.notify();
	assert.equal(f.reads.length, 3, "another normal read is now pending when the ACK arrives");
	await act(async () => reply.resolve(accepted()));
	assert.ok(f.get("main-composer"));
	await f.read(2, first);
	assert.ok(f.get("main-composer"), "the still-pending old response cannot restore a settled question");
	await f.notify();
	await f.read(3, next);
	assert.match(f.card()?.textContent ?? "", /Next synthetic question/);
	assert.equal(f.reads.length, 4, "one read per actual server event only");
	assert.deepEqual(f.posts, [{ requestId: first.requestId, answers: [{ id: "fixture-question", selected: ["Fixture answer"] }] }]);
});

test("an old acknowledgement cannot close an already displayed successor", async t => {
	const reply = Promise.withResolvers<Response>();
	const f = await mount(t, [reply.promise]);
	await f.click("跳过");
	await f.notify();
	await f.read(1, next);
	assert.match(f.card()?.textContent ?? "", /Next synthetic question/);
	await act(async () => reply.resolve(accepted()));
	assert.match(f.card()?.textContent ?? "", /Next synthetic question/);
	assert.equal(f.reads.length, 2);
	assert.equal(f.posts.length, 1);
});

test("a refused reply preserves the selected answer and retries only when explicitly submitted", async t => {
	const f = await mount(t, [Promise.resolve(new Response(null, { status: 503 })), Promise.resolve(accepted())]);
	await f.choose();
	await f.click("提交回答");
	assert.match(f.card()?.querySelector('[role="alert"]')?.textContent ?? "", /提交失败/);
	assert.equal(f.card()?.querySelector<HTMLInputElement>('input[type="radio"]')?.checked, true);
	assert.equal(f.posts.length, 1);
	assert.equal(f.reads.length, 1);
	await f.click("提交回答");
	assert.deepEqual(f.posts, Array(2).fill({ requestId: first.requestId, answers: [{ id: "fixture-question", selected: ["Fixture answer"] }] }));
	assert.ok(f.get("main-composer"));
	assert.equal(f.reads.length, 1);
});
