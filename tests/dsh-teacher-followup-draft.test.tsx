import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import type { CreatorTurn, WorkspaceView } from "../src/core/dsh-workspace.ts";
import { installModalDom } from "./modal-dom.ts";

const originalPrefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { WorkspaceProvider, useWorkspace } = await import("../components/dsh/workspace.tsx");
const { WorkspacePanel } = await import("../components/dsh/panel.tsx");
if (originalPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = originalPrefix;

const course = "fixture-course";
const question = { messageId: "fixture-question", toolCallId: "fixture-call" };
type Ask = {
	action: "ask-teacher"; course: string; text: string; messageId: string; toolCallId: string;
};
function payload(text: string): Ask {
	return { action: "ask-teacher", course, text, ...question };
}
function OpenFollowUp() {
	const workspace = useWorkspace()!;
	return <button data-testid="fixture-ask" onClick={() => workspace.show({ tab: "question", course, focus: true, question })}>
		Ask first
	</button>;
}

async function mount(t: TestContext, assistantCourse?: string) {
	const current = assistantCourse ?? course;
	const dom = parseHTML('<!doctype html><html><body><main id="root"></main></body></html>');
	const state: WorkspaceView = {
		...(assistantCourse ? { active: "fixture", spaces: [{ id: "fixture", name: "Fixture", root: "/fixture", output: "notes" }] } : { spaces: [] }),
		courses: { [current]: { mode: "learn", permission: "read-only", notes: false, ...(assistantCourse && { spaceId: "fixture" }) } },
		flavor: { mode: "learn", autoNotes: false }, defaultPermission: "read-only",
		permissions: [], defaultPermissions: [], tasks: [], approvals: [], traces: {}, creator: {}, interludeRunning: [],
	};
	const asks: { payload: Ask; response: PromiseWithResolvers<Response> }[] = [];
	const history: CreatorTurn[] = [];
	const delegates: { request: string; response: PromiseWithResolvers<Response> }[] = [];
	const snapshots: { started: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> }[] = [];
	let nextSnapshot: (typeof snapshots)[number] | undefined;
	const globals = {
		React, document: dom.document, window: dom.window, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true,
		getSelection: () => ({ anchorNode: null, focusNode: null, anchorOffset: 0, focusOffset: 0 }),
		fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
			assert.equal(url, "/api/dsh-workspace", "only synthetic course requests are permitted");
			if (init?.method !== "POST") {
				const snapshot = nextSnapshot;
				nextSnapshot = undefined;
				if (snapshot) { snapshot.started.resolve(); await snapshot.release.promise; }
				return Response.json(state);
			}
			const request = JSON.parse(String(init.body));
			if (assistantCourse && request.action === "delegate") {
				assert.equal(request.course, current);
				assert.equal(typeof request.request, "string");
				const response = Promise.withResolvers<Response>();
				delegates.push({ request: request.request, response });
				return response.promise;
			}
			const body = request as Ask;
			if ((body.action as string) === "creator-read") {
				assert.deepEqual(body, { action: "creator-read", course });
				return Response.json(history);
			}
			assert.equal(body.action, "ask-teacher");
			assert.deepEqual(body, payload(body.text));
			const response = Promise.withResolvers<Response>();
			asks.push({ payload: body, response });
			return response.promise;
		},
	};
	const original = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) {
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	const restore = installModalDom(dom);
	const root = createRoot(dom.document.querySelector("#root")!);
	const textarea = dom.window.HTMLTextAreaElement.prototype;
	const defaultValue = Object.getOwnPropertyDescriptor(textarea, "defaultValue");
	if (assistantCourse) Object.defineProperty(textarea, "defaultValue", {
		configurable: true, get() { return this.textContent; }, set(value: string) { this.textContent = value; },
	});
	t.after(async () => {
		try {
			await act(async () => {
				root.unmount();
				for (const ask of asks) ask.response.resolve(Response.json({ ok: false, error: "Fixture ended" }, { status: 409 }));
				for (const snapshot of snapshots) snapshot.release.resolve();
				for (const delegate of delegates) delegate.response.resolve(Response.json({ ok: true }));
			});
		} finally {
			if (assistantCourse) {
				if (defaultValue) Object.defineProperty(textarea, "defaultValue", defaultValue);
				else Reflect.deleteProperty(textarea, "defaultValue");
			}
			restore();
			for (const [key, descriptor] of original) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	function OpenTasks() {
		const workspace = useWorkspace()!;
		return <><button data-testid="fixture-tasks" onClick={() => workspace.show({ tab: "tasks", course: current })}>Open</button>
			<button data-testid="fixture-close-tasks" onClick={() => workspace.show()}>Close</button></>;
	}
	const connect = (): NotifySource => ({ close() {}, onOpen() {}, onEvent() {} });
	await act(async () => root.render(
		<PathnameContext.Provider value={"/chat/" + current}><ServerEventsProvider connect={connect}>
			<InteractionLayersProvider><LanguageProvider initial="en"><WorkspaceProvider>
				{assistantCourse ? <OpenTasks /> : <OpenFollowUp />}<WorkspacePanel />
			</WorkspaceProvider></LanguageProvider></InteractionLayersProvider>
		</ServerEventsProvider></PathnameContext.Provider>,
	));
	const node = <T extends HTMLElement = HTMLElement>(id: string) => dom.document.querySelector<T>('[data-testid="' + id + '"]');
	const editor = () => node<HTMLTextAreaElement>(assistantCourse ? "dsh-task-input" : "dsh-teacher-input");
	const button = () => node<HTMLButtonElement>(assistantCourse ? "dsh-task-send" : "dsh-teacher-send");
	async function click(id: string) {
		const el = node(id);
		assert.ok(el, id);
		await act(async () => { el.click(); });
	}
	async function type(value: string) {
		const input = editor();
		assert.ok(input);
		const native = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")?.set;
		assert.ok(native);
		await act(async () => {
			input.focus();
			native.call(input, value);
			input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
			// React's legacy input listener is active with this Node DOM fixture.
			input.dispatchEvent(new dom.window.Event("keyup", { bubbles: true }));
		});
		assert.equal(editor()?.value, value);
	}
	async function enter() {
		const input = editor();
		assert.ok(input);
		await act(async () => {
			input.dispatchEvent(Object.assign(new dom.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" }));
		});
	}
	async function reopen() {
		const before = editor();
		assert.ok(before);
		await click("dsh-resume-question");
		assert.equal(editor(), null, "the learner can still return to the question");
		await click("fixture-ask");
		assert.ok(editor() && editor() !== before, "reopening mounts a new follow-up editor");
	}
	async function accept(index: number) {
		const ask = asks[index];
		assert.ok(ask);
		const id = "turn-" + index;
		history.push({ id, owner: question.messageId, questionCallId: question.toolCallId, request: ask.payload.text,
			time: 1, status: "completed", parts: [{ type: "text", text: "A synthetic teacher reply." }] });
		state.creator[course] = history.length;
		await act(async () => { ask.response.resolve(Response.json({ ok: true, turn: id })); });
	}
	return {
		editor, button, type, enter, reopen, accept, dom,
		open: () => click(assistantCourse ? "fixture-tasks" : "fixture-ask"),
		send: () => click(assistantCourse ? "dsh-task-send" : "dsh-teacher-send"),
		closeTasks: () => click("fixture-close-tasks"),
		delegates: () => delegates.map(row => row.request),
		settleDelegate: (i: number, response = Response.json({ ok: true })) => act(async () => {
			assert.ok(delegates[i]);
			delegates[i].response.resolve(response);
		}),
		asks: () => asks.map(row => row.payload),
		holdNextSnapshot: () => {
			const wait = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			assert.equal(nextSnapshot, undefined);
			nextSnapshot = wait;
			snapshots.push(wait);
			return wait;
		},
		refuse: async (index: number) => {
			const ask = asks[index];
			assert.ok(ask);
			await act(async () => {
				ask.response.resolve(Response.json({ error: "Synthetic refusal; retry." }, { status: 409 }));
			});
		},
	};
}

test("an acknowledged teacher follow-up stays pending across a reopen until its refresh settles, then clears the sent draft", { timeout: 8000 }, async t => {
	const view = await mount(t);
	const text = "Could you explain the last step?";
	await view.open();
	await view.type(text);
	await view.send();
	assert.deepEqual(view.asks(), [payload(text)]);
	const snapshot = view.holdNextSnapshot();
	await view.accept(0);
	await snapshot.started.promise;
	await view.reopen();
	assert.match(view.dom.document.querySelector('[data-testid="dsh-interlude"]')?.textContent ?? "", /synthetic teacher reply/);
	assert.equal(view.editor()?.value, text);
	assert.equal(view.button()?.disabled, true);
	await view.send();
	await view.enter();
	assert.deepEqual(view.asks(), [payload(text)]);
	await act(async () => { snapshot.release.resolve(); });
	assert.equal(view.editor()?.value, "");
	assert.equal(view.button()?.disabled, true);
	await view.reopen();
	assert.equal(view.editor()?.value, "");
});

test("a refused teacher follow-up retains exactly one retryable draft even if reopened before its response", { timeout: 8000 }, async t => {
	const view = await mount(t);
	const text = "Why is this equality true?";
	await view.open();
	await view.type(text);
	await view.send();
	await view.reopen();
	assert.equal(view.button()?.disabled, true);
	await view.enter();
	assert.deepEqual(view.asks(), [payload(text)]);
	await view.refuse(0);
	assert.match(view.dom.document.querySelector('.ds-feedback[role="alert"]')?.textContent ?? "", /Synthetic refusal/);
	assert.equal(view.editor()?.value, text);
	assert.equal(view.button()?.disabled, false);
	await view.enter();
	assert.deepEqual(view.asks(), [payload(text), payload(text)]);
	await view.accept(1);
	assert.equal(view.editor()?.value, "");
});

test("a successful reply does not clear a newer draft with the same text", { timeout: 8000 }, async t => {
	const view = await mount(t);
	const text = "What remains to be proved?";
	await view.open();
	await view.type(text);
	await view.send();
	await view.reopen();
	await view.type("New text I am editing.");
	await view.type(text);
	await view.accept(0);
	assert.equal(view.editor()?.value, text);
	await view.reopen();
	assert.equal(view.editor()?.value, text, "the newer draft survives another reopen too");
	assert.equal(view.button()?.disabled, false);
	await view.enter();
	assert.deepEqual(view.asks(), [payload(text), payload(text)]);
	await view.accept(1);
	assert.equal(view.editor()?.value, "");
});

for (const newer of ["Second unsent request", "First request"]) {
	test("a late assistant acknowledgement respects a new draft: " + newer, async t => {
		const f = await mount(t, "opaque-" + (newer === "First request" ? "equal" : "different"));
		await f.open();
		await f.type("First request");
		await f.send();
		assert.equal(f.editor()!.hasAttribute("disabled"), true);
		await f.closeTasks();
		await f.open();
		await f.type("");
		await f.type(newer);
		await f.settleDelegate(0);
		assert.equal(f.editor()!.value, newer, "late acknowledgement does not replace the mounted input");
		await f.closeTasks();
		await f.open();
		assert.equal(f.editor()!.value, newer, "late acknowledgement does not erase the parked draft");
		assert.deepEqual(f.delegates(), ["First request"], "unsent text is never submitted automatically");
	});
}

test("a refused assistant submission keeps its draft for an explicit retry", async t => {
	const f = await mount(t, "opaque-refusal");
	await f.open();
	await f.type("Retry this request");
	await f.send();
	await f.settleDelegate(0, Response.json({ error: "Fixture refusal" }, { status: 503 }));
	assert.match(f.dom.document.querySelector('.ds-feedback[role="alert"]')?.textContent ?? "", /Fixture refusal/);
	assert.equal(f.editor()!.value, "Retry this request");
	assert.deepEqual(f.delegates(), ["Retry this request"]);
	await f.send();
	await f.settleDelegate(1);
	assert.equal(f.editor()!.value, "");
	assert.deepEqual(f.delegates(), ["Retry this request", "Retry this request"]);
});
