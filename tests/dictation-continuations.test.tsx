import React, { act, useState } from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Home } from "../components/home.tsx";
import { DraftShell } from "../components/new-session.tsx";
import { Chat } from "../components/chat.tsx";
import { appendToPrimaryInput, joinDictation, METER_TICK_MS } from "../components/dictation.tsx";
import { readPathInput } from "../components/path-input-dom.ts";
import { PluginStandardComposer } from "../components/plugin-composer.tsx";
import { notifySettingsSaved } from "../components/settings-signal.ts";
import { rightPanelLayouts } from "../components/right-panel-layout.ts";
import { NATIVE_SIDE_PANEL_IDENTITY } from "../components/right-panel-state.ts";
import { findCurrentSurfaceBoundary } from "../components/plugin-surface-targets.ts";
import type { LhMessage } from "../src/core/index.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const error = "Fixture transcription failed";
test("speech separators keep the first note clean and respect existing text", () => {
	assert.equal(joinDictation("", "首段", "newline"), "首段");
	assert.equal(joinDictation("原稿\n", "新段", "newline"), "原稿\n新段");
	assert.equal(joinDictation("原稿", "。", "none"), "原稿。");
	assert.equal(joinDictation("original  ", "reply", "space"), "original reply");
});
class AudioGraph {
	state = "running"; destination = {};
	audioWorklet = { addModule: async () => {} };
	createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
}
class Worklet {
	static current: Worklet;
	constructor() { Worklet.current = this; }
	port = {
		onmessage: (_event: { data: unknown }) => {},
		postMessage: (message: { type: string }) => {
			if (message.type === "flush") {
				this.port.onmessage({ data: { type: "audio", buffer: new Int16Array([1, 2]) } });
				this.port.onmessage({ data: { type: "flushed" } });
			}
		},
	};
	failFlush() {
		this.port.onmessage({ data: { type: "audio", buffer: new Int16Array([1, 2]) } });
		this.port.postMessage = () => { throw new Error("audio port unavailable"); };
	}
	connect() {} disconnect() {}
}
const lesson: LhMessage[] = [{
	id: "question", role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture", timestamp: 1,
	stopReason: "toolUse", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	content: [{ type: "text", text: "Synthetic lesson." }, { type: "toolCall", id: "pending", name: "recall", arguments: { question: "Explain the result", correctAnswer: "Fixture" } }],
}];

async function fixture(pathname: string, component: React.ReactNode, messages = lesson, separator?: "none" | "newline") {
	let rejectClip: ((response: Response) => void) | undefined;
	let uploads = 0, posts = 0, preparations = 0;
	const f = await mountPluginChrome({ activate(ctx) {
		ctx.registerSubmissionInterceptor({ id: "observe", intercept() { preparations++; return null; } });
	} }, component, {
		pathname,
		prepareDom(dom) {
			const values = new Map<string, string>();
			const previous = new Map<string, PropertyDescriptor | undefined>();
			for (const [key, value] of Object.entries({
				AudioContext: AudioGraph, AudioWorkletNode: Worklet, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
				DOMRect: class {
					constructor(public x = 0, public y = 0, public width = 0, public height = 0) {}
					get left() { return this.x; } get right() { return this.x + this.width; }
					get top() { return this.y; } get bottom() { return this.y + this.height; }
				},
				navigator: { userAgent: "", platform: "", mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
				location: new URL(`http://fixture${pathname}`),
				localStorage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) },
			})) {
				previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
				Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
			}
			Object.defineProperty(dom.window.HTMLElement.prototype, "getAnimations", { configurable: true, value: () => [] });
			Object.defineProperty(dom.window.HTMLElement.prototype, "animate", { configurable: true, value: () => ({ cancel() {}, finished: Promise.resolve() }) });
			return () => { for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } };
		},
		fetch: async (input, init) => {
			const url = String(input);
			if (url === "/api/settings") return Response.json({ settings: { version: 1, dictation: { engine: "parakeet",
				...(separator && { controls: { separator } }) } }, dictationEngine: "parakeet" });
			if (url === "/api/stt/local") return Response.json({ model: { state: "ready" } });
			if (url === "/api/stt/transcribe/parakeet") { uploads++; return new Promise<Response>(resolve => { rejectClip = resolve; }); }
			if (init?.method === "POST") { posts++; return Response.json({ message: "Unexpected POST" }, { status: 500 }); }
			if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
			if (url === "/api/chats/one") return Response.json({ id: "one", messages });
			if (url === "/api/chats/one/side-chats") return Response.json({ threads: [], answering: {} });
			if (url === "/api/jobs?chatId=one") return Response.json({ jobs: [], turnInFlight: false });
			if (url === "/api/chats") return Response.json({ chats: [] });
			if (url === "/api/graph") return Response.json({ propositions: [], chains: [], sessions: [] });
			if (url === "/api/graph/costs") return Response.json(null);
			throw new Error(`Unexpected fixture request: ${url}`);
		},
	});
	await act(async () => { notifySettingsSaved("dictation"); });
	return { ...f, uploads: () => uploads, posts: () => posts, preparations: () => preparations,
		async settle(response = Response.json({ message: error }, { status: 502 })) {
			assert.ok(rejectClip, "continuation must first finish the actual recording");
			await act(async () => { rejectClip!(response); });
			rejectClip = undefined;
		},
		async dictate() {
			await f.click(f.document.querySelector<HTMLElement>('[data-testid="dictation-toggle"]')!);
			assert.ok(f.document.querySelector('[data-testid="dictation-bar"]'), "recording started");
		},
	};
}
function field(selector = "[data-file-path-input]") { return document.querySelector<HTMLElement>(selector)!; }
async function type(text: string, selector?: string) {
	await act(async () => { const editor = field(selector); editor.textContent = text; editor.dispatchEvent(new window.Event("input", { bubbles: true })); });
}
function expectFailure() { assert.ok(document.querySelector(`[aria-label="Dictation failed: ${error}"]`)); }
async function submitForm(button: HTMLButtonElement) {
	assert.equal(button.disabled, false);
	await act(async () => { button.closest("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
}

test("Home aborts pending session creation and retains the typed draft on failed speech", async () => {
	const f = await fixture("/", <Home initialConfigured={false} rendering={false} />);
	try {
		await type("typed topic"); await f.dictate();
		await act(async () => { field().dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" })); });
		await f.settle(); expectFailure();
		assert.equal(field().textContent, "typed topic"); assert.equal(f.posts(), 0);
		assert.equal(document.querySelector('[role="dialog"]'), null, "no intercepted setup navigation either");
	} finally { await f.close(); }
});

test("DraftShell aborts pending send on provider failure and allows an explicit new send", async () => {
	const sent: string[] = [];
	function Draft() { const [text, setText] = useState("typed topic"); return <DraftShell busy={false} text={text} onChange={setText} onSend={() => { sent.push(text); }} />; }
	const f = await fixture("/chat/new", <Draft />);
	try {
		await f.dictate(); const send = () => document.querySelector<HTMLButtonElement>('[aria-label="Send"]')!;
		await submitForm(send()); assert.deepEqual(sent, []); await f.settle(); expectFailure();
		assert.equal(field().textContent, "typed topic"); assert.deepEqual(sent, []);
		await submitForm(send()); assert.deepEqual(sent, ["typed topic"]);
	} finally { await f.close(); }
});

test("DSH practice review waits for the final spoken words without submitting the draft", async t => {
	const prefix = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	t.after(() => {
		if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
		else process.env.LH_RELEASE_PREFIX = prefix;
	});
	const goals: string[] = [];
	function Draft() {
		const [text, setText] = useState("优先练");
		const mirror = React.useRef(text);
		return <DraftShell mode="practice" busy={false} text={text} onChange={value => {
			mirror.current = value; setText(value);
		}} onReview={() => goals.push(mirror.current)} onSend={() => assert.fail("unexpected send")} />;
	}
	const f = await fixture("/chat/new", <Draft />, lesson, "none");
	try {
		const review = () => document.querySelector<HTMLButtonElement>('[data-testid="practice-retest-ask"]')!;
		await f.dictate();
		await f.click(review());
		assert.deepEqual(goals, []);
		await f.settle();
		assert.deepEqual(goals, []);
		assert.equal(field().textContent, "优先练");
		await f.dictate();
		await f.click(review());
		assert.deepEqual(goals, []);
		await f.settle(Response.json({ text: "工具调用" }));
		assert.deepEqual(goals, ["优先练工具调用"]);
		assert.equal(field().textContent, "优先练工具调用");
		assert.equal(f.posts(), 0);
	} finally { await f.close(); }
});

test("a failed flush request keeps the recovered draft and requires explicit confirmation to send", async () => {
	const sent: string[] = [];
	function Draft() { const [text, setText] = useState("typed topic"); return <DraftShell busy={false} text={text} onChange={setText} onSend={() => { sent.push(text); }} />; }
	const f = await fixture("/chat/new", <Draft />);
	try {
		await f.dictate();
		const send = () => document.querySelector<HTMLButtonElement>('[aria-label="Send"]')!;
		Worklet.current.failFlush();
		await submitForm(send());
		await f.settle(Response.json({ text: "recovered words" }));
		assert.equal(field().textContent, "typed topic recovered words");
		assert.deepEqual(sent, []);
		assert.ok(document.querySelector('[aria-label^="Dictation failed: Recording may be incomplete"]'));
		await submitForm(send());
		assert.deepEqual(sent, ["typed topic recovered words"]);
	} finally { await f.close(); }
});

test("Chat answer preparation aborts before interceptors and releases reservation on failed speech", async () => {
	const f = await fixture("/chat/one", <Chat chatId="one" title="Synthetic lesson" initialMessages={lesson} />);
	try {
		const selector = '[data-testid="answer-field"] [data-file-path-input]';
		await type("typed answer", selector); await f.dictate();
		const submit = () => document.querySelector<HTMLButtonElement>('[type="submit"]')!;
		await submitForm(submit()); await f.settle(); expectFailure();
		assert.equal(field(selector).textContent, "typed answer"); assert.equal(f.posts(), 0); assert.equal(f.preparations(), 0);
		assert.equal(submit().disabled, false);
		await submitForm(submit()); assert.equal(f.preparations(), 1, "retry may reserve a new attempt");
	} finally { await f.close(); }
});

function teachingCheck(callId = "pending"): LhMessage[] {
	return [
		{ ...lesson[0]!, id: "probe", content: [{ type: "toolCall", id: "done", name: "probe_done", arguments: {} }] } as LhMessage,
		{ id: "done-result", role: "toolResult", toolCallId: "done", toolName: "probe_done", content: [{ type: "text", text: "Done" }], details: { ok: true }, isError: false, timestamp: 2 },
		{ ...lesson[0]!, content: [{ type: "text", text: "Synthetic lesson." }, { type: "toolCall", id: callId, name: "explain", arguments: { type: "check", nodeId: "node", question: "Explain the result", correctAnswer: "Fixture" } }] } as LhMessage,
	];
}

test("a speech-only separator never joins a dropped file path onto an existing answer", async t => {
	const prefix = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	t.after(() => {
		if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
		else process.env.LH_RELEASE_PREFIX = prefix;
	});
	const messages = teachingCheck();
	const f = await fixture("/chat/one", <Chat chatId="one" title="Synthetic lesson" initialMessages={messages} />, messages, "none");
	try {
		const answer = '[data-testid="answer-field"] [data-file-path-input]';
		await f.click(document.querySelector<HTMLElement>('[data-testid="teach-check-reveal"]')!);
		await type("第一句", answer);
		await f.dictate();
		await f.click(document.querySelector<HTMLElement>('[data-testid="dictation-toggle"]')!);
		await f.settle(Response.json({ text: "。" }));
		assert.equal(field(answer).textContent, "第一句。");
		await act(async () => { assert.ok(appendToPrimaryInput("`/synthetic/notes.pdf`")); });
		assert.equal(readPathInput(field(answer)), "第一句。 `/synthetic/notes.pdf`");
		assert.equal(f.uploads(), 1);
	} finally { await f.close(); }
});

test("reading mic shows recent input levels only during its own recording", async t => {
	const prefix = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	t.after(() => {
		if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
		else process.env.LH_RELEASE_PREFIX = prefix;
	});
	const messages = teachingCheck();
	const f = await fixture("/chat/one", <Chat chatId="one" title="Synthetic lesson" initialMessages={messages} />, messages);
	try {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const mic = () => document.querySelector<HTMLButtonElement>('[data-testid="reading-dictation-toggle"]')!;
		const heights = () => Array.from(mic().querySelectorAll<HTMLElement>('span[aria-hidden="true"] > span'), bar => parseInt(bar.style.height));
		const sample = async (rms?: number, ticks = 1) => act(async () => {
			if (rms !== undefined) Worklet.current.port.onmessage({ data: { type: "level", rms } });
			t.mock.timers.tick(METER_TICK_MS * ticks);
		});
		assert.deepEqual(heights(), []);
		await f.click(mic());
		const silence = heights();
		assert.ok(silence.length > 0 && silence.every(height => height === 2));
		// The desktop clock flag is read at module load, before this fixture sets the prefix.
		assert.equal(!!document.querySelector('[data-testid="reading-thinking-field"] [role="timer"]'), prefix === "dsh-");
		await sample(0.01);
		await sample(0.2);
		const [quiet, loud] = heights().slice(-2);
		assert.ok(quiet !== undefined && loud !== undefined && quiet > 2 && loud > quiet && loud <= 16);
		await sample(0, silence.length);
		assert.deepEqual(heights(), silence);
		await sample(0.2);
		await f.click(document.querySelector<HTMLButtonElement>('[data-testid="reading-dictation-cancel"]')!);
		assert.deepEqual(heights(), []);
		assert.equal(f.uploads(), 0);
		await f.click(mic());
		await sample();
		assert.deepEqual(heights(), silence, "do not reuse the last recording's level");
		await f.click(mic());
		assert.ok(mic().disabled);
		assert.deepEqual(heights(), []);
		await f.settle(Response.json({ text: "spoken note" }));
		assert.equal(field('[data-testid="reading-thinking-field"] [data-file-path-input]').textContent, "spoken note");
	} finally { await f.close(); }
});

test("DSH reading mic keeps its own destination across reveal, answer edits and submit", async t => {
	const prefix = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	t.after(() => {
		if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
		else process.env.LH_RELEASE_PREFIX = prefix;
	});
	const messages = teachingCheck();
	const f = await fixture("/chat/one", <Chat chatId="one" title="Synthetic lesson" initialMessages={messages} />, messages);
	try {
		const notes = '[data-testid="reading-thinking-field"] [data-file-path-input]';
		const answer = '[data-testid="answer-field"] [data-file-path-input]';
		const mic = () => document.querySelector<HTMLButtonElement>('[data-testid="reading-dictation-toggle"]')!;
		const cancel = () => document.querySelector<HTMLButtonElement>('[data-testid="reading-dictation-cancel"]');
		const main = () => document.querySelector<HTMLButtonElement>('[data-testid="dictation-toggle"]')!;
		const reveal = () => document.querySelector<HTMLElement>('[data-testid="teach-check-reveal"]');
		await type("first", notes);
		assert.equal(cancel(), null);
		await f.click(mic());
		await f.click(cancel()!);
		assert.equal(f.uploads(), 0);
		assert.equal(cancel(), null);
		assert.equal(main().disabled, false);
		assert.equal(field(notes).textContent, "first");
		await f.click(mic());
		await f.click(reveal()!);
		await f.click(cancel()!);
		await f.settle(Response.json({ text: "discard" }));
		assert.ok(reveal(), "canceling before transcription must also cancel the pending reveal");
		assert.equal(field(notes).textContent, "first");
		await f.click(mic());
		assert.equal(mic().getAttribute("aria-pressed"), "true");
		assert.ok(main().disabled);
		await f.click(reveal()!);
		assert.ok(reveal());
		await f.settle(Response.json({ text: "second" }));
		assert.equal(reveal(), null);
		assert.equal(field(notes).textContent, "first second");
		await f.click(mic());
		await type("edited", notes);
		await type("separate", answer);
		await f.click(mic());
		assert.ok(mic().disabled && main().disabled);
		await f.settle(Response.json({ text: "notes" }));
		assert.equal(field(notes).textContent, "edited notes");
		assert.equal(field(answer).textContent, "separate");
		await f.dictate();
		assert.ok(mic().disabled);
		await f.click(main());
		await f.settle(Response.json({ text: "answer" }));
		assert.equal(field(answer).textContent, "separate answer");
		assert.equal(field(notes).textContent, "edited notes");
		await f.click(mic());
		await submitForm(document.querySelector<HTMLButtonElement>('[type="submit"]')!);
		await f.click(cancel()!);
		await f.settle(Response.json({ text: "discard" }));
		assert.equal(f.preparations(), 0, "do not submit an incomplete answer after canceling");
		assert.equal(field(notes).textContent, "edited notes");
		assert.equal(field(answer).textContent, "separate answer");
		await f.click(mic());
		await submitForm(document.querySelector<HTMLButtonElement>('[type="submit"]')!);
		assert.equal(f.preparations(), 0);
		await f.settle();
		assert.equal(f.preparations(), 0);
		assert.equal(field(notes).textContent, "edited notes");
		assert.equal(field(answer).textContent, "separate answer");
		assert.equal(f.uploads(), 6);
	} finally { await f.close(); }
});

test("recovered reading notes respect Chinese IME and never automatically reveal the question", async t => {
	const prefix = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	t.after(() => {
		if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
		else process.env.LH_RELEASE_PREFIX = prefix;
	});
	const messages = teachingCheck("ime-recovery");
	const f = await fixture("/chat/one", <Chat chatId="one" title="Synthetic lesson" initialMessages={messages} />, messages, "none");
	try {
		const notes = '[data-testid="reading-thinking-field"] [data-file-path-input]';
		const reveal = () => document.querySelector<HTMLElement>('[data-testid="teach-check-reveal"]')!;
		await type("先", notes);
		await f.click(document.querySelector<HTMLElement>('[data-testid="reading-dictation-toggle"]')!);
		Worklet.current.failFlush();
		await f.click(reveal());
		await act(async () => {
			field(notes).dispatchEvent(new window.Event("compositionstart", { bubbles: true }));
			field(notes).textContent = "先计算";
			field(notes).dispatchEvent(Object.assign(new window.Event("input", { bubbles: true }), { isComposing: true }));
		});
		await f.settle(Response.json({ text: "再比较" }));
		assert.ok(reveal(), "keep the question closed while the recovered draft needs review");
		assert.equal(field(notes).textContent, "先计算");
		await act(async () => { field(notes).dispatchEvent(new window.Event("compositionend", { bubbles: true })); });
		assert.equal(field(notes).textContent, "先计算再比较");
		await f.click(reveal());
		assert.equal(reveal(), null);
		assert.equal(field(notes).textContent, "先计算再比较");
		assert.equal(field('[data-testid="answer-field"] [data-file-path-input]').textContent, "");
	} finally { await f.close(); }
});

test("native check reveal via click, reading input or bare Enter aborts on failed speech", async () => {
	const messages = teachingCheck();
	const f = await fixture("/chat/one", <Chat chatId="one" title="Synthetic lesson" initialMessages={messages} />, messages);
	try {
		const selector = '[data-testid="reading-thinking-field"] [data-file-path-input]';
		const reveal = () => document.querySelector<HTMLElement>('[data-testid="teach-check-reveal"]')!;
		const enter = (target: HTMLElement) => act(async () => { target.dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" })); });
		assert.ok(reveal()); await type("existing reading", selector);
		for (const action of [() => f.click(reveal()), () => enter(field(selector)), () => enter(document.body)]) {
			await f.dictate(); await action(); await f.settle(); expectFailure();
			assert.ok(reveal(), "check remains unrevealed"); assert.equal(field(selector).textContent, "existing reading");
		}
		await f.click(reveal()); assert.equal(reveal(), null, "explicit retry reveals the check");
	} finally { await f.close(); }
});

test("Plugin standard composer keeps its draft and does not report transcription as a plugin callback failure", async () => {
	const sent: string[] = [], reported: unknown[] = [];
	function Draft() { const [value, setValue] = useState("typed message"); return <PluginStandardComposer composer={{ value, onChange: setValue, onSend: () => { sent.push(value); } }} dictation={{ onTranscript: setValue }} model={{ value: undefined, onChange() {} }} thinking={{ model: undefined, value: "off", onChange() {} }} onError={error => reported.push(error)} />; }
	const f = await fixture("/plugins/fixture/overview", <Draft />);
	try {
		await f.dictate(); const send = () => document.querySelector<HTMLButtonElement>('[aria-label="Send"]')!;
		await submitForm(send()); await f.settle(); expectFailure();
		assert.equal(field('[role="textbox"]').textContent, "typed message"); assert.deepEqual(sent, []); assert.deepEqual(reported, []);
		await submitForm(send()); assert.deepEqual(sent, ["typed message"]);
	} finally { await f.close(); }
});

test("side send, close and navigation leave the companion and draft intact on failed speech", async () => {
	const messages: LhMessage[] = [
		{ ...lesson[0]!, id: "earlier", content: [{ type: "text", text: "Earlier lesson." }], stopReason: "stop" } as LhMessage,
		{ role: "user", id: "learner", timestamp: 2, content: "I follow." },
		...lesson,
	];
	const f = await fixture("/chat/one", <Chat chatId="one" title="Synthetic lesson" initialMessages={messages} />, messages);
	try {
		const earlier = () => document.querySelector<HTMLElement>('[data-side-segment-id="earlier"]')!;
		const current = () => document.querySelector<HTMLElement>('[data-side-segment-id="question"]')!;
		await f.click(earlier());
		const input = () => document.querySelector<HTMLTextAreaElement>('[data-testid="side-thread-input"]')!;
		assert.ok(input());
		const mic = () => document.querySelector<HTMLElement>('[data-testid="side-dictation-toggle"]')!;
		await f.click(mic()); await f.click(mic()); await f.settle(Response.json({ text: "existing question" }));
		assert.equal(input().value, "existing question");
		const send = () => document.querySelector<HTMLElement>('[aria-label="Send side question"]')!;
		const close = () => document.querySelector<HTMLElement>('[aria-label="Close side conversation"]')!;
		for (const action of [send, close, current]) {
			await f.click(mic());
			await f.click(action()); await f.settle();
			assert.ok(input(), "companion remains open");
			assert.equal(input().value, "existing question");
			assert.match(document.querySelector('[data-testid="side-thread"]')!.textContent!, new RegExp(error));
			assert.equal(f.posts(), 0);
		}
		await f.click(close()); assert.equal(input(), null, "explicit retry closes after failure");
	} finally { await f.close(); }
});

test("a held side dictation close or switch cannot undo newer pin, float or hide choices", async () => {
	const messages: LhMessage[] = [
		{ ...lesson[0]!, id: "earlier", content: [{ type: "text", text: "Earlier lesson." }], stopReason: "stop" } as LhMessage,
		{ role: "user", id: "learner", timestamp: 2, content: "I follow." },
		...lesson,
	];
	const chat = <Chat chatId="one" title="Synthetic lesson" initialMessages={messages} />;
	const activity = (hidden = false) => <React.Activity mode={hidden ? "hidden" : "visible"}>{chat}</React.Activity>;
	const f = await fixture("/chat/one", activity(), messages);
	const click = async (selector: string) => { const element = document.querySelector<HTMLElement>(selector); assert.ok(element, selector); await f.click(element); };
	const layout = () => rightPanelLayouts(document).get(["session", "one"]);
	const native = (segmentId: string) => ({ id: NATIVE_SIDE_PANEL_IDENTITY, nativeThread: { threadId: `side_${segmentId}`, segmentId } });
	const popover = () => document.querySelector('[data-testid="side-thread-popover"]');
	const dock = () => document.querySelector('[data-testid="side-thread-panel"]');
	const step = () => document.querySelector('[data-testid="side-current-step"]');
	const mic = () => click('[data-testid="side-dictation-toggle"]');
	const pin = () => click('[aria-label="Dock side conversation"]');
	const float = () => click('[aria-label="Float side conversation"]');
	const close = () => click('[aria-label="Close side conversation"]');
	const switchStep = () => click('[data-testid="side-current-step"]');
	const finish = () => f.settle(Response.json({ text: "kept words" }));
	try {
		await click('[data-side-segment-id="earlier"]');
		await mic(); await close(); // waits for transcription response
		await pin();
		assert.deepEqual(layout().entries, [native("earlier")]);
		await finish();
		assert.ok(dock(), "late floating Close must not close a newly pinned view");
		assert.deepEqual(layout().entries, [native("earlier")]);
		assert.match(document.querySelector<HTMLTextAreaElement>('[data-testid="side-thread-input"]')!.value, /kept words/);
		const serialized = localStorage.getItem("lh:right-panel-layout");
		assert.ok(serialized && !serialized.includes("kept words"), "unsent draft never enters browser layout");
		const retainedPanel = findCurrentSurfaceBoundary(document)?.rightPanel;
		await f.render(activity(true));
		assert.equal(localStorage.getItem("lh:right-panel-layout"), serialized);
		await f.render(activity());
		assert.equal(findCurrentSurfaceBoundary(document)?.rightPanel, retainedPanel, "Activity retained the same Chat instance");
		assert.ok(dock()); assert.ok(step(), "exact earlier blank dock restores instead of the current step");
		assert.deepEqual(layout().entries, [native("earlier")]);
		// React initializes the controlled textarea through defaultValue;
		// linkedom does not implement that property-to-textContent reflection.
		assert.match(document.querySelector<HTMLTextAreaElement>('[data-testid="side-thread-input"]')!.defaultValue, /kept words/, "the existing same-mount draft map survives Activity");

		await mic(); await close(); await float(); await finish();
		assert.ok(popover(), "late docked Close must not close a newly floated view");
		assert.deepEqual(layout().entries, []);

		await pin(); await mic(); await switchStep(); await float(); await finish();
		assert.ok(popover());
		assert.ok(step(), "late switch cannot change a subsequently floated conversation");
		assert.deepEqual(layout().entries, []);

		await pin(); await mic(); await switchStep();
		await click('[aria-label="Hide right panel"]');
		await finish();
		assert.ok(dock()); assert.equal(step(), null, "chosen switch may still complete within the retained dock");
		assert.deepEqual(layout().entries, [native("question")]);
		assert.equal(layout().visible, false, "identity replacement must not reveal a panel hidden while dictation settles");
		assert.equal(findCurrentSurfaceBoundary(document)?.rightPanel?.getSnapshot().visible, false);
		await click('[aria-label="Show right panel"]'); await close();
		assert.equal(dock(), null); assert.deepEqual(layout().entries, []);
		assert.equal(f.posts(), 0, "no side question or other record mutation was submitted");
	} finally { await f.close(); }
});
