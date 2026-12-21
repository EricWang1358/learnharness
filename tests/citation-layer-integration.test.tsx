import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { createRoot } from "react-dom/client";
import { CitationChip } from "../components/citation-chip.tsx";
import { Chat } from "../components/chat.tsx";
import { readPathInput } from "../components/path-input-dom.ts";
import { UPDATE_CITATION_EVENT } from "../components/path-input.tsx";
import { serializeCitation } from "../src/core/citations.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";
import { CitationCommentPopover } from "../components/citation-comment-popover.tsx";
import { InteractionLayersProvider, useInteractionLayers, type InteractionLayersController } from "../components/interaction-layers.tsx";
import { installModalDom } from "./modal-dom.ts";

const citation = { version: 1 as const, chatId: "chat", messageId: "teacher", text: "A public quotation", start: 0, end: 18, prefix: "", suffix: "" };
async function fixture(run: (f: { controller: InteractionLayersController; dismissals(): number; escape(target?: HTMLElement): Promise<Event>; cover(): Promise<() => Promise<void>> }) => Promise<void>, comment = false) {
	const dom = parseHTML("<!doctype html><html><body><div id='root'></div><div id='composer' contenteditable='true'></div></body></html>");
	Object.assign(dom.window, { getSelection: () => ({ anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0, rangeCount: 0 }) });
	const globals = { React, window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, IS_REACT_ACT_ENVIRONMENT: true };
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const restoreModalDom = installModalDom(dom);
	let controller!: InteractionLayersController;
	let dismissals = 0;
	function Harness() {
		controller = useInteractionLayers();
		const [open, setOpen] = React.useState(true);
		return comment ? (open ? <CitationCommentPopover target={{ citation, start: 0, link: "", host: document.getElementById("composer")! }} transcript={null} composer={() => document.getElementById("composer")} onClose={() => { dismissals++; setOpen(false); }} onSend={() => {}} /> : null) : <CitationChip citation={citation} variant="transcript" />;
	}
	const root = createRoot(document.getElementById("root")!);
	try {
		await act(async () => root.render(<InteractionLayersProvider><Harness /></InteractionLayersProvider>));
		await run({ controller, dismissals: () => dismissals,
			async escape(target) {
				const event = Object.assign(new dom.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
				await act(async () => { controller.captureKeyDown(event as KeyboardEvent); (target ?? document).dispatchEvent(event); });
				return event;
			},
			async cover() {
				const covering = document.createElement("div"); document.body.append(covering);
				let retire!: () => void;
				await act(async () => { retire = controller.register({ id: "cover", kind: "modal", rootRef: { current: covering }, ownerId: null, onClose: () => "blocked" }); });
				await act(async () => covering.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true })));
				assert.equal(dismissals, 0, "a covering modal's outside click cannot dismiss the underlying citation editor");
				return async () => { await act(async () => retire()); covering.remove(); };
			},
		});
	} finally {
		await act(async () => root.unmount()); restoreModalDom();
		for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
	}
}

test("a citation comment popup respects the current Escape owner and survives keys targeting its covered field", async () => fixture(async f => {
	assert.equal(f.controller.getTopLayer()?.kind, "popup");
	assert.equal(document.querySelector("[data-testid='citation-comment-popover']")?.hasAttribute("data-lh-menu-options"), false);
	const area = document.querySelector<HTMLTextAreaElement>("textarea")!;
	const uncover = await f.cover();
	await f.escape(area);
	assert.equal(f.dismissals(), 0);
	await uncover();
	await f.escape();
	assert.equal(f.dismissals(), 1);
	assert.equal(document.querySelector("[data-testid='citation-comment-popover']"), null);
}, true));

test("the sent citation quote card has a real Escape owner; a covering modal cannot close it", async () => fixture(async f => {
	await act(async () => document.querySelector<HTMLButtonElement>("[data-testid='citation-chip'] button")!.click());
	assert.equal(f.controller.getTopLayer()?.kind, "popup");
	assert.ok(document.querySelector("[data-testid='citation-quote-card']"));
	assert.equal(document.querySelector("[data-testid='citation-quote-card']")?.hasAttribute("data-lh-menu-options"), false);
	const uncover = await f.cover();
	await f.escape();
	assert.ok(document.querySelector("[data-testid='citation-quote-card']"));
	await uncover();
	const escape = await f.escape();
	assert.equal(escape.defaultPrevented, true);
	assert.equal(document.querySelector("[data-testid='citation-quote-card']"), null);
	assert.equal(f.controller.getTopLayer(), null);
}));

const course = "local-citation-edit-fixture";
const path = "/chat/" + course;
const recordPath = "/api/chats/" + course;
const citationFor = (id: string, text: string, note?: string) => ({ version: 1 as const, chatId: course, messageId: id, text,
	start: 0, end: text.length, prefix: "", suffix: "", ...(note ? { comment: note } : {}) });
const alpha = citationFor("alpha", "A teaching quote", "Alpha note");
const beta = citationFor("beta", "A different quote", "Beta note");
const raw = "  pre " + serializeCitation(alpha) + " middle " + serializeCitation(beta) + " end  ";
const excessive = "中".repeat(8001);

test("a second citation pencil cannot discard the blocked over-limit first comment", async () => {
	const unexpected: string[] = [];
	const f = await mountPluginChrome({ activate() {} }, <Chat chatId={course} title="Synthetic chat" initialMessages={[]} initialConfigured />, {
		pathname: path,
		prepareDom(dom) {
			Object.defineProperty(dom.document, "oninput", { value: null, configurable: true });
			Object.defineProperty(dom.document, "compatMode", { value: "CSS1Compat", configurable: true });
			Object.assign(dom.window, { getSelection: () => ({ anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0, rangeCount: 0 }) });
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
			const method = init?.method ?? "GET";
			if (method === "GET") {
				if (url === recordPath) return Response.json({ id: course, messages: [], turnInFlight: false });
				if (url === recordPath + "?view=coverage") return Response.json({ coverage: null });
				if (url === recordPath + "?view=model") return Response.json(null);
				if (url === recordPath + "?view=stats") return Response.json({ turns: [] });
				if (url === recordPath + "/side-chats") return Response.json({ threads: [], answering: {} });
				if (url === "/api/settings") return Response.json({ settings: { version: 1 } });
				if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
				if (url === "/api/jobs?chatId=" + course) return Response.json({ jobs: [], turnInFlight: false });
				if (url === "/api/chats") return Response.json({ chats: [] });
				if (url === "/api/graph") return Response.json({ propositions: [], chains: [], sessions: [] });
				if (url === "/api/graph/costs") return Response.json(null);
			}
			unexpected.push(method + " " + url);
			throw new Error("Unexpected fixture request");
		},
	});
	const input = () => f.document.querySelector<HTMLElement>('[data-testid="composer"] [data-file-path-input]')!;
	let changes = 0;
	const pop = () => f.document.querySelector<HTMLElement>('[data-testid="citation-comment-popover"]');
	const area = () => pop()?.querySelector<HTMLTextAreaElement>("textarea");
	const edit = () => [...input().querySelectorAll<HTMLButtonElement>('button[aria-label="Edit citation comment"]')];
	const outside = () => f.document.querySelector<HTMLElement>('[data-testid="composer"]')!;
	const pointerDown = (node: Element) => act(async () => { node.dispatchEvent(new f.document.defaultView!.Event("pointerdown", { bubbles: true, cancelable: true })); });
	const type = (target: HTMLTextAreaElement, value: string) => act(async () => {
		const setValue = Object.getOwnPropertyDescriptor(f.document.defaultView!.HTMLTextAreaElement.prototype, "value")!.set!;
		target.focus();
		setValue.call(target, value);
		target.dispatchEvent(new f.document.defaultView!.Event("input", { bubbles: true }));
		target.dispatchEvent(new f.document.defaultView!.Event("keyup", { bubbles: true }));
	});
	try {
		await act(async () => {
			const target = input();
			target.focus();
			target.textContent = raw;
			target.dispatchEvent(new f.document.defaultView!.Event("input", { bubbles: true }));
		});
		assert.equal(readPathInput(input()), raw);
		input().addEventListener(UPDATE_CITATION_EVENT, () => { changes++; });
		const [a, b] = edit();
		assert.ok(a && b);
		await f.click(a);
		const original = area();
		assert.equal(original?.defaultValue, "Alpha note");
		await type(original!, excessive);
		assert.equal(original?.value, excessive);
		assert.equal([...pop()!.querySelectorAll("button")].find(btn => btn.textContent === "Shorten comment")?.disabled, true);
		await pointerDown(outside());
		assert.equal(area() === original, true, "over-limit guard really keeps the popover through outside dismissal");
		assert.equal(readPathInput(input()), raw);
		await pointerDown(b);
		assert.equal(area() === original, true, "the same guard blocks the pointerdown on the second pencil");
		const mouseClick = Object.assign(new f.document.defaultView!.Event("click", { bubbles: true }), { detail: 1, button: 0 });
		await act(async () => { b.dispatchEvent(mouseClick); });
		assert.equal(area() === original, true, "the click following blocked dismissal must keep the original textarea");
		assert.equal(area()?.value, excessive, "the first typed comment remains available to shorten");
		assert.equal(readPathInput(input()), raw, "neither saved citation was overwritten");
		const keyboardClick = Object.assign(new f.document.defaultView!.Event("click", { bubbles: true }), { detail: 0 });
		await act(async () => { b.dispatchEvent(keyboardClick); });
		assert.equal(area() === original && area()?.value === excessive, true, "keyboard-style activation cannot switch while blocked either");
		assert.equal(changes, 0);
		await type(original!, "Revised Alpha");
		await pointerDown(b);
		await f.click(edit()[1]!);
		assert.equal(area()?.defaultValue, "Beta note", "normal valid dismissal and second edit still work");
		const saved = raw.replace(serializeCitation(alpha), serializeCitation(citationFor("alpha", "A teaching quote", "Revised Alpha")));
		assert.equal(readPathInput(input()), saved);
		assert.equal(changes, 1, "normal pointer handoff updates the first citation exactly once");
		const secondArea = area()!;
		await type(secondArea, "Unsaved Beta");
		const escape = Object.assign(new f.document.defaultView!.Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
		await act(async () => { secondArea.dispatchEvent(escape); });
		assert.equal(pop(), null);
		assert.equal(readPathInput(input()), saved);
		assert.equal(changes, 1, "explicit Escape cancels without changing the saved composer");
		assert.deepEqual(unexpected, []);
	} finally { await f.close(); }
});
