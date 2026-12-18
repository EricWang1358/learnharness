import assert from "node:assert/strict";
import test, { after, type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { HostDialog } from "../components/host-dialog.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import { installModalDom } from "./modal-dom.ts";

const prefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { NativeDictation } = await import("../components/dsh/native-dictation.tsx");
after(() => {
	if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
	else process.env.LH_RELEASE_PREFIX = prefix;
});

class FakeAudioGraph {
	state = "running";
	destination = {};
	audioWorklet = { addModule: async () => {} };
	createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
}
class FakeWorklet {
	static current: FakeWorklet;
	constructor() { FakeWorklet.current = this; }
	port = {
		onmessage: (_event: { data: unknown }) => {},
		postMessage: ({ type }: { type: string }) => {
			assert.equal(type, "flush");
			this.port.onmessage({ data: { type: "flushed" } });
		},
	};
	push() { this.port.onmessage({ data: { type: "audio", buffer: new Int16Array([1, -2, 3]) } }); }
	connect() {} disconnect() {}
}

async function mount(t: TestContext) {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const pins: Array<string | false | Promise<string | false>> = [];
	const results: Array<boolean | Promise<boolean>> = [];
	const insertions: Array<{ ticket: string; text: string }> = [];
	let pinCount = 0, captures = 0, transcriptions = 0, text = "";
	const globals = {
		React, window: dom.window, document: dom.document, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent,
		Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
		getSelection: () => ({ anchorNode: null, focusNode: null, anchorOffset: 0, focusOffset: 0 }),
		AudioContext: FakeAudioGraph, AudioWorkletNode: FakeWorklet,
		WebSocket: class { constructor() { assert.fail("no real network or streaming speech"); } },
		ResizeObserver: class { observe() {} disconnect() {} },
		navigator: { userAgent: "", platform: "", mediaDevices: { getUserMedia: async () => {
			captures++;
			return { getTracks: () => [{ stop() {}, addEventListener() {} }] };
		} } },
		localStorage: { getItem() { return ""; }, setItem() { assert.fail("no settings writes"); } },
		fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
			if (url === "/api/settings" && !init?.method) return Response.json({
				settings: { version: 1, dictation: { engine: "sensevoice", language: "multi" } },
				dictationEngine: "sensevoice", availableEngines: ["sensevoice"],
			});
			if (url === "/api/stt/local?engine=sensevoice" && !init?.method) return Response.json({ model: { state: "ready" } });
			assert.equal(url, "/api/stt/transcribe/sensevoice", "only the local mock may see the synthetic clip");
			assert.equal(init?.method, "POST");
			transcriptions++;
			return Response.json({ text });
		},
	};
	const originals = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	const restore = installModalDom(dom);
	const inputPrototype = dom.window.HTMLInputElement.prototype;
	const type = Object.getOwnPropertyDescriptor(inputPrototype, "type")!;
	// LinkeDOM doesn't return type=text for an input without the optional attribute.
	Object.defineProperty(inputPrototype, "type", { ...type, get() { return type.get?.call(this) || "text"; } });
	window.lh = {
		expandWindow: () => assert.fail("the synthetic fixture never opens a window"),
		pinDshDictation: async () => {
			pinCount++;
			assert.ok(pins.length, "unexpected attempt to pin a chat");
			return pins.shift()!;
		},
		appendDshDictation: async (ticket, next) => {
			insertions.push({ ticket, text: next });
			assert.ok(results.length, "unexpected transcript insertion");
			return results.shift()!;
		},
	};
	const root = createRoot(dom.document.querySelector("#root")!);
	t.after(async () => {
		try {
			// Radix restores focus asynchronously; keep the synthetic DOM installed until it runs.
			await act(async () => { root.unmount(); await new Promise(resolve => setTimeout(resolve, 0)); });
		} finally {
			Object.defineProperty(inputPrototype, "type", type);
			restore();
			for (const [key, descriptor] of originals) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});

	async function show(open: boolean) {
		await act(async () => root.render(<InteractionLayersProvider><LanguageProvider initial="en">
			<HostDialog open={open} onClose={() => {}} aria-label="Synthetic DSH workspace" frame={<div className="ds ds-native" />}>
				<header><NativeDictation close={() => {}} /></header>
			</HostDialog>
		</LanguageProvider></InteractionLayersProvider>));
	}
	const node = () => dom.document.querySelector('[data-testid="dsh-native-voice"]');
	const field = () => node()?.querySelector<HTMLInputElement>("input") ?? null;
	const mic = () => node()?.querySelector<HTMLButtonElement>('[data-testid="dictation-toggle"]') ?? null;
	const status = () => node()?.querySelector<HTMLElement>('[role="status"]') ?? null;
	const button = (name: string) => Array.from(node()?.querySelectorAll("button") ?? []).find(item => item.textContent.trim() === name);
	const click = async (el: HTMLButtonElement | null | undefined) => {
		assert.ok(el);
		await act(async () => { el.focus(); el.click(); });
	};
	async function edit(value: string) {
		const input = field();
		assert.ok(input);
		const set = Object.getOwnPropertyDescriptor(inputPrototype, "value")!.set!;
		await act(async () => {
			input.focus();
			set.call(input, value);
			input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
			input.dispatchEvent(new dom.window.Event("keyup", { bubbles: true }));
		});
	}
	async function record(ticket: string, transcript: string, accepted = false) {
		text = transcript;
		pins.push(ticket); results.push(accepted);
		await click(mic());
		assert.ok(node()?.querySelector('[data-testid="dictation-bar"]'), "actual recorder has mounted its fake audio graph");
		FakeWorklet.current.push();
		await click(mic());
	}
	await show(true);
	return {
		pins, insertions, show, field, mic, status, button, click, edit, record, results,
		counts: () => ({ pinCount, captures, transcriptions, insertions: insertions.length }),
	};
}

test("a refused native voice draft remains editable through empty text and is only inserted on request", async t => {
	const f = await mount(t);
	const originalStatus = f.status();
	await f.record("original", "Keep these recognized words");
	const draft = f.field();
	assert.equal(draft?.value, "Keep these recognized words");
	assert.equal(f.mic(), null);

	// This is the edit produced by Select all + Backspace; no explicit Cancel occurred.
	await f.edit("");
	assert.ok(f.field() === draft, "clearing the editable text must not discard the recovery form");
	assert.ok(f.button("Insert into current chat")?.disabled);
	assert.equal(f.mic(), null, "clearing does not return to recording");
	await f.click(f.button("Insert into current chat"));
	await f.edit("  ");
	assert.ok(f.field() === draft && f.button("Insert into current chat")?.disabled);
	await f.click(f.button("Insert into current chat"));
	assert.deepEqual(f.counts(), { pinCount: 1, captures: 1, transcriptions: 1, insertions: 1 });

	const notice = f.status();
	assert.ok(notice && notice === originalStatus, "one live status survives the arrival of the draft");
	assert.match(notice.textContent, /original chat changed or is unavailable/);
	assert.ok(!notice.classList.contains("sr-only"), "show the refusal without requiring a tooltip");
	assert.equal(draft?.getAttribute("aria-describedby"), notice.id);
	await f.edit("  Replacement, typed by the user.  ");
	assert.ok(f.field() === draft);
	assert.equal(f.counts().insertions, 1, "editing cannot insert anything");
	f.pins.push("explicit-target"); f.results.push(true);
	await f.click(f.button("Insert into current chat"));
	assert.deepEqual(f.insertions, [
		{ ticket: "original", text: "Keep these recognized words" },
		{ ticket: "explicit-target", text: "  Replacement, typed by the user.  " },
	]);
	assert.equal(f.field(), null);
	assert.ok(f.mic());
	assert.equal(f.status()?.textContent, "");
	assert.deepEqual(f.counts(), { pinCount: 2, captures: 1, transcriptions: 1, insertions: 2 });
});

test("a pending retry cannot repeat, and an unavailable target remains visible until explicit Cancel", async t => {
	const f = await mount(t);
	await f.record("original", "Text to keep");
	const input = f.field(), status = f.status(), insert = f.button("Insert into current chat"), cancel = f.button("Cancel");
	assert.ok(input && status && insert && cancel);
	const pin = Promise.withResolvers<string | false>();
	f.pins.push(pin.promise);
	await act(async () => { insert.click(); insert.click(); cancel.click(); });
	assert.deepEqual(f.counts(), { pinCount: 2, captures: 1, transcriptions: 1, insertions: 1 });
	assert.ok(insert.disabled);
	assert.ok(f.button("Cancel")?.disabled);
	assert.ok(f.status() === status);
	assert.equal(status.textContent, "Working…");
	await act(async () => { pin.resolve(false); });
	assert.ok(f.field() === input);
	assert.equal(input.value, "Text to keep");
	assert.equal(status.textContent, "Open an editable DSH chat first");
	assert.ok(!status.classList.contains("sr-only"));
	assert.ok(!insert.disabled);
	const append = Promise.withResolvers<boolean>();
	f.pins.push("manual target"); f.results.push(append.promise);
	await f.click(insert);
	assert.equal(status.textContent, "Working…");
	await act(async () => { append.resolve(false); });
	assert.ok(f.field() === input);
	assert.equal(input.value, "Text to keep");
	assert.match(status.textContent, /transcript is saved here/);
	assert.ok(!insert.disabled);
	await f.click(cancel);
	assert.equal(f.field(), null);
	assert.ok(f.mic());
	assert.equal(f.status()?.textContent, "");
	assert.deepEqual(f.counts(), { pinCount: 3, captures: 1, transcriptions: 1, insertions: 2 });
});

test("reopening the workspace retires an old retry without affecting ordinary pinned insertion", async t => {
	const f = await mount(t);
	await f.record("old", "Old workspace transcript");
	const pending = Promise.withResolvers<string | false>();
	f.pins.push(pending.promise);
	await f.click(f.button("Insert into current chat"));
	await f.show(false);
	await f.show(true);
	await act(async () => { pending.resolve("late old target"); });
	assert.equal(f.field(), null);
	assert.ok(f.mic());
	assert.equal(f.status()?.textContent ?? "", "");
	assert.deepEqual(f.insertions, [{ ticket: "old", text: "Old workspace transcript" }]);
	await f.record("new", "New workspace transcript", true);
	assert.equal(f.field(), null);
	assert.ok(f.mic());
	assert.deepEqual(f.insertions, [
		{ ticket: "old", text: "Old workspace transcript" },
		{ ticket: "new", text: "New workspace transcript" },
	]);
	assert.deepEqual(f.counts(), { pinCount: 3, captures: 2, transcriptions: 2, insertions: 2 });
});
