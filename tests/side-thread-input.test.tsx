import React, { act, useState } from "react";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { parseHTML } from "linkedom";
import { SideThreadBody } from "../components/side-thread.tsx";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";
import { createSideDraftStore, useSideThread, type SideThreadState } from "../components/use-side-thread.ts";
import { useEnterSubmits } from "../components/enter-submits.ts";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { LhMessage } from "../src/core/index.ts";

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => { await dispose?.(); dispose = undefined; });

async function fixture(recording: boolean, mode: "popover" | "panel" = "popover", restored = false, acceptDraft?: () => Promise<boolean>) {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	// Linkedom has no native oninput property; advertise modern input
	// support so React does not select its legacy IE value-change polyfill.
	Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries({ React, window: dom.window, document: dom.document,
		navigator: { userAgent: "", platform: "" }, IS_REACT_ACT_ENVIRONMENT: true })) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	const focusPrototype = dom.window.HTMLElement.prototype;
	const focusDescriptor = Object.getOwnPropertyDescriptor(focusPrototype, "focus");
	const originalFocus = focusPrototype.focus;
	const focused: HTMLElement[] = [];
	focusPrototype.focus = function () { focused.push(this); originalFocus.call(this); };
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(document.getElementById("root")!);
	const sent: string[] = [];
	let saved = ""; let toggles = 0; let finishes = 0; let mainSubmits = 0;
	const levelRef = { current: 0 };
	let state: SideThreadState = { threadId: "side_lesson", segmentId: "lesson", messages: [], answering: false,
		streamText: "", mode, anchor: { kind: "composer" }, restored };
	function Harness() {
		useEnterSubmits(() => { mainSubmits++; });
		const [draft, setDraft] = useState(saved);
		const [active, setActive] = useState(recording);
		return <SideThreadBody key={state.threadId} state={state} draft={draft} readDraft={() => saved}
			onDraftChange={(text) => { saved = text; }}
			dictation={{ active, phase: active ? "recording" : "idle", blocked: false, error: null, levelRef,
				toggle: () => { toggles++; }, finish: async () => {
					finishes++; saved = "Dictated clarification"; setDraft(saved); setActive(false);
				} }}
			onAsk={async (text) => { sent.push(text); return acceptDraft ? await acceptDraft() : true; }} onStop={() => {}} onExpand={() => {}} onFloat={() => {}} onClose={() => {}} />;
	}
	dispose = async () => {
		await act(async () => root.unmount());
		if (focusDescriptor) Object.defineProperty(focusPrototype, "focus", focusDescriptor);
		else Reflect.deleteProperty(focusPrototype, "focus");
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	await act(async () => root.render(<Harness />));
	return { dom, sent, saved: () => saved, finishes: () => finishes, toggles: () => toggles, levelRef, mainSubmits: () => mainSubmits, focused,
		changeThread: async (change: Partial<SideThreadState>) => { state = { ...state, ...change }; await act(async () => root.render(<Harness />)); } };
}

test("side Send finishes speech before reading the authoritative draft, even before React commits", async () => {
	const f = await fixture(true);
	const send = document.querySelector<HTMLButtonElement>('[aria-label="Send side question"]')!;
	assert.equal(send.disabled, false, "a speech-only draft can be submitted");
	await act(async () => { send.click(); });
	assert.equal(f.finishes(), 1);
	assert.deepEqual(f.sent, ["Dictated clarification"]);
	assert.equal(f.saved(), "");
});

test("the dictate chord in the side composer is consumed locally, not also sent to the main recorder", async () => {
	const f = await fixture(false);
	let reachedWindow = 0;
	window.addEventListener("keydown", () => { reachedWindow++; });
	const chord = Object.assign(new f.dom.window.Event("keydown", { bubbles: true, cancelable: true }), {
		key: "d", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false,
	});
	await act(async () => { document.querySelector("textarea")!.dispatchEvent(chord); });
	assert.equal(f.toggles(), 1);
	assert.equal(chord.defaultPrevented, true);
	assert.equal(reachedWindow, 0);
});

test("docked side-control Enter stays native and cannot submit the main question", async () => {
	const f = await fixture(false, "panel");
	const button = document.querySelector<HTMLButtonElement>('[data-testid="side-dictation-toggle"]')!;
	const enter = Object.assign(new f.dom.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" });
	await act(async () => { button.dispatchEvent(enter); });
	assert.equal(f.mainSubmits(), 0);
	assert.equal(enter.defaultPrevented, false, "the browser still owns native button activation");
	await act(async () => button.click());
	assert.equal(f.toggles(), 1);
});

test("restored side dock never autofocuses until an explicit open or presentation change", async () => {
	const f = await fixture(false, "panel", true);
	assert.deepEqual(f.focused, []);
	await f.changeThread({ answering: true, streamText: "Live answer" });
	assert.deepEqual(f.focused, [], "stream updates must not claim focus");
	await f.changeThread({ restored: undefined });
	assert.equal(f.focused.at(-1), document.querySelector("textarea"));
	await f.changeThread({ mode: "popover" });
	assert.equal(f.focused.length, 2, "explicit floating still requests focus");
	await f.changeThread({ mode: "panel" });
	assert.equal(f.focused.length, 3, "explicit docking still requests focus");
	await f.changeThread({ threadId: "side_next", segmentId: "next" });
	assert.equal(f.focused.length, 4, "explicit conversation switch still requests focus");
	assert.equal(f.focused.at(-1), document.querySelector("textarea"));
});

test("side input bars follow actual microphone level, not a decorative animation", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const f = await fixture(true);
	const meter = () => document.querySelector('[data-testid="side-input-meter"]')!;
	assert.equal(meter().getAttribute("aria-valuenow"), "0");
	f.levelRef.current = 0.5;
	await act(async () => t.mock.timers.tick(60));
	assert.equal(meter().getAttribute("aria-valuenow"), "100");
	const loud = meter().children[1]!.getAttribute("style");
	f.levelRef.current = 0;
	await act(async () => t.mock.timers.tick(60));
	assert.equal(meter().getAttribute("aria-valuenow"), "0");
	assert.notEqual(meter().children[1]!.getAttribute("style"), loud);
	assert.equal(f.mainSubmits(), 0); assert.deepEqual(f.sent, []);
});

for (const [edit, accepted, expected] of [
	["same-text retype", true, "Original question"],
	["unchanged", true, ""],
	["different text", true, "Newer question"],
	["refused", false, "Original question"],
] as const) test(`side draft receipt preserves the current edit: ${edit}`, async () => {
	const ack = Promise.withResolvers<boolean>();
	const f = await fixture(false, "panel", true, () => ack.promise);
	const input = document.querySelector<HTMLTextAreaElement>("textarea")!;
	async function type(text: string) {
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(f.dom.window.HTMLTextAreaElement.prototype, "value")?.set;
			assert.ok(setter);
			setter.call(input, text);
			input.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
		});
		assert.equal(f.saved(), text, "the actual input handler saved this edit");
	}
	await type("Original question");
	const send = document.querySelector<HTMLButtonElement>('[aria-label="Send side question"]')!;
	await act(async () => send.click());
	assert.deepEqual(f.sent, ["Original question"]);
	await f.changeThread({ answering: true });
	assert.equal(input.hasAttribute("disabled") || input.hasAttribute("readonly"), false);
	if (edit === "same-text retype") { await type(""); await type("Original question"); }
	if (edit === "different text") await type("Newer question");
	await act(async () => ack.resolve(accepted));
	assert.equal(f.saved(), expected, "only the submitted edit may be cleared by acceptance");
	assert.equal(input.value, expected);
	assert.deepEqual(f.sent, ["Original question"]);
});

test("createSideDraftStore enforces versioned CAS and ignores no-op writes", () => {
	const store = createSideDraftStore();
	assert.equal(store.get("side_a"), "");
	assert.equal(store.version("side_a"), 0);
	assert.equal(store.set("side_a", ""), false);
	assert.equal(store.version("side_a"), 0);
	assert.equal(store.clearIfUnchanged("side_a", "", 0), false);
	assert.equal(store.set("side_a", "A"), true);
	const submitted = store.snapshot("side_a");
	assert.deepEqual(submitted, { text: "A", version: 1 });
	assert.equal(store.set("side_a", "A"), false);
	assert.equal(store.version("side_a"), 1, "re-saving identical text keeps version");
	assert.equal(store.set("side_a", ""), true);
	assert.equal(store.set("side_a", "A"), true);
	assert.equal(store.version("side_a"), 3);
	assert.equal(store.clearIfUnchanged("side_a", "A", submitted.version), false);
	assert.equal(store.get("side_a"), "A");
	assert.equal(store.clearIfUnchanged("side_a", "B", 3), false);
	assert.equal(store.clearIfUnchanged("side_a", "A", 3), true);
	assert.deepEqual(store.snapshot("side_a"), { text: "", version: 4 });
	assert.equal(store.clearIfUnchanged("side_a", "", 4), false);
});

for (const [startMode, edit, accepted, expected] of [
	["popover", "same-text retype", true, "Original question"],
	["panel", "same-text retype", true, "Original question"],
	["popover", "unchanged", true, ""],
	["popover", "different text", true, "Newer question"],
	["popover", "unchanged", false, "Original question"],
] as const) test(`side draft receipt across ${startMode} remount preserves the current edit: ${edit}`, async () => {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
	// Linkedom does not mirror a textarea's mount-time defaultValue into .value,
	// which makes React's _valueTracker suppress clearing back to "".
	const textareaProto = dom.window.HTMLTextAreaElement.prototype;
	const defaultValueDescriptor = Object.getOwnPropertyDescriptor(textareaProto, "defaultValue");
	const valueSetter = Object.getOwnPropertyDescriptor(textareaProto, "value")?.set;
	assert.ok(valueSetter);
	const defaultValues = new WeakMap<HTMLTextAreaElement, string>();
	Object.defineProperty(textareaProto, "defaultValue", {
		configurable: true,
		get(this: HTMLTextAreaElement) { return defaultValues.get(this) ?? ""; },
		set(this: HTMLTextAreaElement, value: string) {
			defaultValues.set(this, value);
			valueSetter.call(this, value);
		},
	});
	const postAck = Promise.withResolvers<Response>();
	const source: NotifySource = { close() {}, onOpen() {}, onEvent() {} };
	const fakeFetch: typeof fetch = async (_url, options) => {
		if (options?.method === "POST") return postAck.promise;
		return Response.json({ threads: [], answering: {} });
	};
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries({ React, window: dom.window, document: dom.document,
		fetch: fakeFetch, navigator: { userAgent: "", platform: "" }, IS_REACT_ACT_ENVIRONMENT: true })) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(document.getElementById("root")!);
	dispose = async () => {
		await act(async () => root.unmount());
		if (defaultValueDescriptor) Object.defineProperty(textareaProto, "defaultValue", defaultValueDescriptor);
		else Reflect.deleteProperty(textareaProto, "defaultValue");
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	const messages: LhMessage[] = [{ ...fauxAssistantMessage("Lesson explanation."), id: "lesson" }];
	let side!: ReturnType<typeof useSideThread>;
	let mountedBody: HTMLElement | null = null;
	function Harness() {
		side = useSideThread("chat_test", messages);
		if (!side.state) return null;
		const id = side.state.threadId;
		const body = (
			<SideThreadBody
				key={id}
				state={side.state}
				chatId="chat_test"
				draft={side.draftFor(id)}
				readDraft={side.draftFor.bind(null, id)}
				onDraftChange={side.saveDraft.bind(null, id)}
				onAsk={(text, retry) => side.ask(text, retry, id)}
				onStop={side.stop}
				onExpand={side.expand}
				onFloat={side.float}
				onClose={() => side.close(id)}
			/>
		);
		// Match chat.tsx: popover and panel sit in distinct branches, so mode switches remount SideThreadBody.
		return side.state.mode === "popover"
			? <div data-branch="popover" ref={(node) => { mountedBody = node; }}>{body}</div>
			: <section data-branch="panel" ref={(node) => { mountedBody = node; }}>{body}</section>;
	}
	const type = async (input: HTMLTextAreaElement, text: string) => {
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")?.set;
			assert.ok(setter);
			setter.call(input, text);
			input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		});
		assert.equal(side.draftFor("side_lesson"), text);
	};
	await act(async () => root.render(<ServerEventsProvider connect={() => source}><Harness /></ServerEventsProvider>));
	await act(async () => side.open({ anchor: { kind: "composer" }, sourceMessageId: "lesson" }));
	if (startMode === "panel") await act(async () => side.expand());
	else await act(async () => side.float());
	const firstBranch = mountedBody;
	const firstInput = document.querySelector<HTMLTextAreaElement>("textarea")!;
	await type(firstInput, "Original question");
	await act(async () => { document.querySelector<HTMLButtonElement>('[aria-label="Send side question"]')!.click(); });
	assert.equal(side.state?.answering, true);
	if (startMode === "popover") await act(async () => side.expand());
	else await act(async () => side.float());
	assert.notEqual(mountedBody, firstBranch, "switching mode must remount SideThreadBody");
	const secondInput = document.querySelector<HTMLTextAreaElement>("textarea")!;
	assert.notEqual(secondInput, firstInput);
	assert.equal(secondInput.value, "Original question");
	if (edit === "same-text retype") { await type(secondInput, ""); await type(secondInput, "Original question"); }
	if (edit === "different text") await type(secondInput, "Newer question");
	await act(async () => {
		postAck.resolve(accepted
			? new Response(`${JSON.stringify({ type: "done", thread: { id: "side_lesson", anchor: { messageId: "lesson", partId: "lesson-t0", blockIndex: 0, blockText: "Lesson" }, open: true, createdAt: "", messages: [] } })}\n`)
			: Response.json({ error: "Rejected" }, { status: 500 }));
	});
	assert.equal(side.draftFor("side_lesson"), expected);
	assert.equal(secondInput.value, expected);
});

for (const [edit, accepted, expected] of [
	["same-text retype", true, "Original question"],
	["unchanged", true, ""],
	["different text", true, "Newer question"],
	["unchanged", false, "Original question"],
] as const) test(`useSideThread single-point clear preserves or clears without duplicate writes (same mount): ${edit}`, async () => {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
	const postAck = Promise.withResolvers<Response>();
	const source: NotifySource = { close() {}, onOpen() {}, onEvent() {} };
	const fakeFetch: typeof fetch = async (_url, options) => {
		if (options?.method === "POST") return postAck.promise;
		return Response.json({ threads: [], answering: {} });
	};
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries({ React, window: dom.window, document: dom.document,
		fetch: fakeFetch, navigator: { userAgent: "", platform: "" }, IS_REACT_ACT_ENVIRONMENT: true })) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(document.getElementById("root")!);
	dispose = async () => {
		await act(async () => root.unmount());
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	const messages: LhMessage[] = [{ ...fauxAssistantMessage("Lesson explanation."), id: "lesson" }];
	const writes: string[] = [];
	let side!: ReturnType<typeof useSideThread>;
	function Harness() {
		side = useSideThread("chat_test", messages);
		if (!side.state) return null;
		const id = side.state.threadId;
		return (
			<SideThreadBody
				key={id}
				state={side.state}
				chatId="chat_test"
				draft={side.draftFor(id)}
				readDraft={side.draftFor.bind(null, id)}
				onDraftChange={(text) => { writes.push(text); side.saveDraft(id, text); }}
				onAsk={(text, retry) => side.ask(text, retry, id)}
				onStop={side.stop}
				onExpand={side.expand}
				onFloat={side.float}
				onClose={() => side.close(id)}
			/>
		);
	}
	const type = async (text: string) => {
		const input = document.querySelector<HTMLTextAreaElement>("textarea")!;
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")?.set;
			assert.ok(setter);
			setter.call(input, text);
			input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		});
		assert.equal(side.draftFor("side_lesson"), text);
	};
	await act(async () => root.render(<ServerEventsProvider connect={() => source}><Harness /></ServerEventsProvider>));
	await act(async () => side.open({ anchor: { kind: "composer" }, sourceMessageId: "lesson" }));
	await type("Original question");
	await act(async () => { document.querySelector<HTMLButtonElement>('[aria-label="Send side question"]')!.click(); });
	assert.equal(side.state?.answering, true);
	if (edit === "same-text retype") { await type(""); await type("Original question"); }
	if (edit === "different text") await type("Newer question");
	const writesBeforeAck = writes.length;
	await act(async () => {
		postAck.resolve(accepted
			? new Response(`${JSON.stringify({ type: "done", thread: { id: "side_lesson", anchor: { messageId: "lesson", partId: "lesson-t0", blockIndex: 0, blockText: "Lesson" }, open: true, createdAt: "", messages: [] } })}\n`)
			: Response.json({ error: "Rejected" }, { status: 500 }));
	});
	assert.equal(side.draftFor("side_lesson"), expected);
	assert.equal(document.querySelector<HTMLTextAreaElement>("textarea")!.value, expected);
	assert.equal(writes.length, writesBeforeAck, "SideThreadBody must not issue a second draft write after useSideThread clears");
});
