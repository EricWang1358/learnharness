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
import { CONFIDENCE_STOPS } from "../src/core/question-core.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { installModalDom } from "./modal-dom.ts";

const originalPrefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { WorkspaceProvider, useWorkspace } = await import("../components/dsh/workspace.tsx");
const { WorkspacePanel } = await import("../components/dsh/panel.tsx");
const { Chat } = await import("../components/chat.tsx");
const { mountPluginChrome } = await import("./helpers/plugin-chrome.tsx");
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

async function mount(t: TestContext, assistantCourse?: string, temporaryWork = false) {
	const current = assistantCourse ?? course;
	const mode = temporaryWork ? "create" : "learn";
	const action = temporaryWork ? "creator" : "delegate";
	const dom = parseHTML('<!doctype html><html><body><main id="root"></main></body></html>');
	const state: WorkspaceView = {
		...(assistantCourse ? { active: "fixture", spaces: [{ id: "fixture", name: "Fixture", root: "/fixture", output: "notes" }] } : { spaces: [] }),
		courses: { [current]: { mode, permission: "read-only", notes: false, ...(assistantCourse && { spaceId: "fixture" }) } },
		flavor: { mode, autoNotes: false }, defaultPermission: "read-only",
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
			if (assistantCourse && request.action === action) {
				assert.equal(request.course, current);
				const text = temporaryWork ? request.text : request.request;
				assert.equal(typeof text, "string");
				if (temporaryWork) assert.deepEqual(request, { action: "creator", course: current, text });
				const response = Promise.withResolvers<Response>();
				delegates.push({ request: text, response });
				return response.promise;
			}
			const body = request as Ask;
			if ((body.action as string) === "creator-read") {
				assert.deepEqual(body, { action: "creator-read", course: current });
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
		return <><button data-testid="fixture-tasks" onClick={() => workspace.show({ tab: temporaryWork ? "create" : "tasks", course: current })}>Open</button>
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
	const editor = () => node<HTMLTextAreaElement>(temporaryWork ? "dsh-creator-input" : assistantCourse ? "dsh-task-input" : "dsh-teacher-input");
	const button = () => node<HTMLButtonElement>(temporaryWork ? "dsh-creator-send" : assistantCourse ? "dsh-task-send" : "dsh-teacher-send");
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
		send: () => click(temporaryWork ? "dsh-creator-send" : assistantCourse ? "dsh-task-send" : "dsh-teacher-send"),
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

const offlineCourse = "offline-clear-draft-fixture";
const recordPath = "/api/chats/" + offlineCourse;
const draft = "  Draft I explicitly removed.\nSecond line.  ";
const assistant = {
	role: "assistant", api: "dsh", provider: "fixture", model: "fixture", timestamp: 1, stopReason: "toolUse",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
} as const;
const lesson: LhMessage[] = [
	{ ...assistant, id: "probe", content: [{ type: "toolCall", id: "done", name: "probe_done", arguments: {} }] },
	{ id: "done-result", role: "toolResult", toolCallId: "done", toolName: "probe_done", content: [{ type: "text", text: "Done" }], details: { ok: true }, isError: false, timestamp: 2 },
	{ ...assistant, id: "question", content: [{ type: "text", text: "Synthetic lesson." }, { type: "toolCall", id: "pending", name: "explain",
		arguments: { type: "check", nodeId: "node", question: "Explain the result", correctAnswer: "Fixture" } }] },
];

for (const scenario of ["erase", "keep", "replace"] as const) test({
	erase: "an explicitly erased offline answer stays empty on returning without losing the reading draft",
	keep: "an untouched offline answer and reading draft restore verbatim",
	replace: "production Chat requires explicit restoration when an offline question is replaced",
}[scenario], async t => {
	const erase = scenario === "erase";
	let displayLesson = lesson;
	const previousPrefix = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	t.after(() => {
		if (previousPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
		else process.env.LH_RELEASE_PREFIX = previousPrefix;
	});
	const path = "/chat/" + offlineCourse;
	const writes: string[] = [];
	const unexpected: string[] = [];
	let workspaceReads = 0, recovered = false;
	const available = Promise.withResolvers<void>();
	const notes = "  A separate reading note.\nKeep this text.  ";
	const view = (present = true) => <WorkspaceProvider>{present ?
		<Chat key={offlineCourse} chatId={offlineCourse} title="Synthetic offline draft" initialMessages={displayLesson} initialConfigured /> : <div>Another page</div>
	}</WorkspaceProvider>;
	const f = await mountPluginChrome({ activate() {} }, view(), {
		pathname: path,
		prepareDom(dom) {
			const selection = () => ({ anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0, rangeCount: 0, setBaseAndExtent() {} });
			Object.assign(dom.document, { getSelection: selection });
			Object.assign(dom.window, { getSelection: selection });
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
			if (method !== "GET") { writes.push(method + " " + url); throw new Error("No synthetic submissions in this fixture"); }
			if (url === "/api/dsh-workspace") {
				workspaceReads++;
				if (!recovered) return Response.json({ error: "Synthetic workspace offline" }, { status: 503 });
				available.resolve();
				return Response.json({
					spaces: [], active: null, courses: {}, flavor: { mode: "learn", autoNotes: false, defaultConfidence: 90 },
					tasks: [], approvals: [], permissions: [], defaultPermissions: [], traces: {}, creator: {},
				});
			}
			if (url === recordPath) return Response.json({ id: offlineCourse, messages: displayLesson, turnInFlight: false });
			if (url === recordPath + "?view=stats") return Response.json({ turns: [] });
			if (url === recordPath + "?view=coverage") return Response.json({ coverage: null });
			if (url === recordPath + "?view=model") return Response.json(null);
			if (url === recordPath + "/side-chats") return Response.json({ threads: [], answering: {} });
			if (url === recordPath + "/dsh-markdown") return new Response("Fixture output absent", { status: 404 });
			if (url === "/api/settings") return Response.json({ settings: { version: 1 } });
			if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
			if (url === "/api/jobs?chatId=" + offlineCourse) return Response.json({ jobs: [], turnInFlight: false });
			if (url === "/api/chats") return Response.json({ chats: [] });
			if (url === "/api/graph") return Response.json({ propositions: [], chains: [], sessions: [] });
			if (url === "/api/graph/costs") return Response.json(null);
			unexpected.push(url); throw new Error("Unexpected fixture read");
		},
	});
	const get = (id: string) => f.document.querySelector<HTMLElement>('[data-testid="' + id + '"]');
	const field = (id: string) => get(id)?.querySelector<HTMLElement>('[data-file-path-input]');
	const answer = () => field("answer-field");
	const reading = () => field("reading-thinking-field");
	const storage = () => JSON.parse(window.sessionStorage.getItem("lh.dsh.answer." + offlineCourse) ?? "null");
	const type = (target: HTMLElement, text: string) => act(async () => {
		target.focus();
		target.textContent = text;
		target.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
	try {
		assert.equal(workspaceReads, 1);
		const reveal = get("teach-check-reveal");
		assert.ok(reveal);
		const readingBefore = reading();
		assert.ok(readingBefore);
		await type(readingBefore, notes);
		await f.click(reveal);
		const editor = answer();
		assert.ok(editor);
		await type(editor, draft);
		assert.equal(storage()?.form?.text, draft, "the occurrence persists the nonempty answer");
		if (erase) await type(editor, "");
		assert.equal(answer()?.textContent, erase ? "" : draft);
		const recentlySaved = storage()?.form?.text;
		const stored = () => window.sessionStorage.getItem("lh.dsh.answer." + offlineCourse);
		const original = stored();
		await f.render(view(false));
		assert.equal(answer(), undefined);
		if (scenario === "replace") {
			displayLesson = structuredClone(lesson);
			const current = displayLesson[2]!;
			assert.equal(current.role, "assistant");
			const call = current.content[1]!;
			assert.equal(call.type, "toolCall");
			call.arguments.question = "A replacement stem";
		}
		await f.render(view());
		if (scenario === "replace") {
			const revealReview = get("teach-check-reveal");
			if (revealReview) await f.click(revealReview);
			const review = get("draft-review");
			assert.ok(review);
			assert.ok(review.textContent?.includes("Explain the result"));
			assert.ok(review.textContent?.includes("A replacement stem"));
			assert.ok(review.textContent?.includes(notes.trim()));
			assert.ok(!reading() && !answer());
			assert.equal(stored(), original);
			const restore = get("draft-text");
			assert.ok(restore);
			await f.click(restore);
			assert.ok(!get("draft-review"));
		}
		const revealAfter = get("teach-check-reveal");
		if (scenario !== "replace") assert.ok(revealAfter);
		assert.equal(reading()?.textContent, notes, "clearing or keeping the answer never clears the separate reading channel");
		assert.equal(storage()?.readingThinking, notes);
		if (revealAfter) await f.click(revealAfter);
		assert.ok(answer());
		assert.deepEqual(writes, []);
		assert.deepEqual(unexpected, []);
		assert.equal(answer()?.textContent, erase ? "" : draft, "returning to the exact unresolved question must not resurrect the deleted answer or clear the untouched one");
		assert.equal(recentlySaved, erase ? undefined : draft);
		if (erase) {
			assert.equal(storage()?.form, undefined, "while offline the erase stores no guessed confidence");
			recovered = true;
			await act(async () => { window.dispatchEvent(new window.Event("focus")); await available.promise; });
			assert.equal(workspaceReads, 2);
			assert.equal(storage()?.form?.confidenceIndex, CONFIDENCE_STOPS.indexOf(90), "existing delayed preference still wins after erase");
			assert.equal(storage()?.form?.text, "");
			assert.equal(answer()?.textContent, "");
			assert.equal(storage()?.readingThinking, notes);
		}
		assert.deepEqual(writes, []);
		assert.deepEqual(unexpected, []);
	} finally { await f.close(); }
});

const sent = "First fixture request";
for (const scenario of ["same-accepted", "different-accepted", "same-refused", "unchanged-accepted"] as const) {
	test("temporary work draft ownership: " + scenario, async t => {
		const f = await mount(t, "creator-" + scenario, true);
		await f.open();
		await f.type(sent);
		await f.send();
		assert.deepEqual(f.delegates(), [sent]);
		assert.equal(f.button()?.disabled, true, "existing submission remains locked");
		assert.equal(f.editor()?.hasAttribute("disabled"), false, "the learner may edit a next draft before the old receipt");
		const latest = scenario === "different-accepted" ? "Different unsent fixture draft" : sent;
		if (scenario !== "unchanged-accepted") {
			await f.type("Intermediate unsent text");
			await f.type(latest);
		} else await f.type(sent); // A duplicate input signal does not establish a new draft.
		if (scenario === "same-refused") {
			await f.settleDelegate(0, Response.json({ error: "Inert fixture refusal" }, { status: 503 }));
			assert.match(f.dom.document.querySelector('.ds-feedback[role="alert"]')?.textContent ?? "", /Inert fixture refusal/);
			assert.equal(f.editor()?.value, latest);
			assert.equal(f.button()?.disabled, false);
			await f.send();
			assert.deepEqual(f.delegates(), [sent, latest], "only an explicit click starts a retry");
			await f.settleDelegate(1);
			assert.equal(f.editor()?.value, "");
		} else {
			await f.settleDelegate(0);
			assert.deepEqual(f.delegates(), [sent], "never automatically sends the next draft");
			assert.equal(f.editor()?.value, scenario === "unchanged-accepted" ? "" : latest,
				"only the actual acknowledged draft may clear");
		}
	});
}
