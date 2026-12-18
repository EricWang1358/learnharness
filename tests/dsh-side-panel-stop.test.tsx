import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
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
const other = "fixture-other";
const space = "fixture-space";
const question = { messageId: "fixture-question", toolCallId: "fixture-call" };
type Mode = "question" | "create";
type Abort = { kind: "turn"; id: string };
const turn = (mode: Mode, id: string, status: CreatorTurn["status"] = "running"): CreatorTurn => ({
	id, owner: question.messageId, time: 123, request: "Synthetic interlude",
	status, parts: [], ...(mode === "question" ? { questionCallId: question.toolCallId } : {}),
});
const unavailable = () => Response.json({ error: "Fixture transport temporarily refused" }, { status: 503 });
const notRunning = () => Response.json({ ok: false, reason: "not_running" }, { status: 409 });
const accepted = () => Response.json({ ok: true });

function Controls({ activeCourse }: { activeCourse: string }) {
	const w = useWorkspace()!;
	return <>
		<button type="button" data-testid="fixture-question" onClick={() => w.show({ tab: "question", course: activeCourse, question })}>Ask first</button>
		<button type="button" data-testid="fixture-create" onClick={() => w.show({ tab: "create", course: activeCourse })}>Temporary work</button>
		<button type="button" data-testid="fixture-refresh" onClick={() => void w.reload()}>Synthetic journal revision</button>
	</>;
}

async function mount(t: TestContext, mode: Mode, initial: CreatorTurn, language: "en" | "zh" = "en") {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="root"></main></body></html>');
	const history = new Map<string, CreatorTurn[]>([[course, [initial]], [other, [turn(mode, "other-interlude")]]]);
	const state: WorkspaceView = {
		active: space, spaces: [{ id: space, name: "Synthetic workspace", root: "fixture:/workspace", output: "notes" }],
		courses: {
			[course]: { spaceId: space, mode: "create", permission: "read-only", notes: false },
			[other]: { spaceId: space, mode: "create", permission: "read-only", notes: false },
		},
		flavor: { mode: "create", autoNotes: false }, defaultPermission: "read-only",
		permissions: [], defaultPermissions: [], tasks: [], approvals: [], traces: {},
		creator: { [course]: 1, [other]: 1 }, interludeRunning: [course, other],
	};
	const aborts: { payload: Abort; response: PromiseWithResolvers<Response> }[] = [];
	const journal: string[] = [];
	const heldJournals: PromiseWithResolvers<Response>[] = [];
	let nextJournal: { course: string; response: PromiseWithResolvers<Response> } | undefined;
	const globals = {
		React, document: dom.document, window: dom.window, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
		getSelection: () => ({ anchorNode: null, focusNode: null, anchorOffset: 0, focusOffset: 0 }),
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/activity/abort") {
				assert.equal(init?.method, "POST");
				const payload = JSON.parse(String(init.body)) as Abort;
				assert.ok(history.has(payload.id), "only synthetic course IDs may be addressed");
				assert.deepEqual(payload, { kind: "turn", id: payload.id });
				const response = Promise.withResolvers<Response>();
				aborts.push({ payload, response });
				return response.promise;
			}
			assert.equal(url, "/api/dsh-workspace", "no actual endpoints");
			if (init?.method !== "POST") return Response.json(state);
			const payload = JSON.parse(String(init.body)) as { action: string; course: string };
			assert.deepEqual(payload, { action: "creator-read", course: payload.course }, "only the existing read; no other activity or settings");
			assert.ok(history.has(payload.course));
			journal.push(payload.course);
			if (nextJournal?.course === payload.course) {
				const held = nextJournal;
				nextJournal = undefined;
				return held.response.promise;
			}
			return Response.json(history.get(payload.course));
		},
	};
	const original = new Map(Object.keys(globals).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const));
	for (const [k, value] of Object.entries(globals)) Object.defineProperty(globalThis, k, { configurable: true, writable: true, value });
	const restore = installModalDom(dom);
	const root = createRoot(dom.document.querySelector("#root")!);
	t.after(async () => {
		try {
			await act(async () => {
				root.unmount();
				for (const { response } of aborts) response.resolve(unavailable());
				for (const held of heldJournals) held.resolve(unavailable());
			});
		} finally {
			restore();
			for (const [key, descriptor] of original) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	const connect = (): NotifySource => ({ close() {}, onOpen() {}, onEvent() {} });
	const router = { bfcacheId: "side-panel-stop", back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
	const route = async (id: string) => act(async () => root.render(
		<PathnameContext.Provider value={"/chat/" + id}><AppRouterContext.Provider value={router}>
			<ServerEventsProvider connect={connect}><InteractionLayersProvider><LanguageProvider initial={language}>
				<WorkspaceProvider><Controls activeCourse={id} /><WorkspacePanel /></WorkspaceProvider>
			</LanguageProvider></InteractionLayersProvider></ServerEventsProvider>
		</AppRouterContext.Provider></PathnameContext.Provider>,
	));
	const get = <T extends HTMLElement = HTMLElement>(id: string) => dom.document.querySelector<T>('[data-testid="' + id + '"]');
	const click = async (id: string) => {
		const node = get(id);
		assert.ok(node, id);
		await act(async () => { node.click(); });
	};
	const open = (tab: Mode = mode) => click("fixture-" + tab);
	await route(course);
	await open();
	const stop = () => get<HTMLButtonElement>("dsh-stop-turn");
	const status = () => get("dsh-stop-status");
	const pressStop = () => click("dsh-stop-turn");
	const setJournal = (rows: CreatorTurn[], id = course) => {
		history.set(id, rows);
		state.creator[id] = (state.creator[id] ?? 0) + 1;
		state.interludeRunning = [ ...history ].filter(([, turns]) => turns.some(row => row.status === "running")).map(([key]) => key);
	};
	const holdJournal = (id = course) => {
		const response = Promise.withResolvers<Response>();
		heldJournals.push(response);
		nextJournal = { course: id, response };
		return response;
	};
	return { get, stop, pressStop, status, journal, setJournal, holdJournal, open, route, click, aborts, focused: () => dom.document.activeElement };
}

test("teacher Stop is focusable while guarded, retries only after a live read and waits for authoritative finish", async t => {
	const first = turn("question", "teacher-1");
	const f = await mount(t, "question", first);
	const button = f.stop();
	const status = f.status();
	assert.ok(button && status);
	assert.equal(status.getAttribute("role"), "status");
	assert.equal(status.getAttribute("aria-atomic"), "true");
	await act(async () => { button.focus(); button.click(); button.click(); });
	assert.equal(f.aborts.length, 1);
	assert.equal(f.stop() === button && f.focused() === button, true);
	assert.equal(button.hasAttribute("disabled"), false);
	assert.equal(button.getAttribute("aria-disabled"), "true");
	assert.equal(button.getAttribute("aria-describedby"), status.id);
	assert.equal(status.textContent, "Sending stop request…");
	await f.pressStop();
	assert.equal(f.aborts.length, 1);
	await act(async () => f.aborts[0]!.response.resolve(unavailable()));
	assert.equal(f.status() === status && f.focused() === button, true);
	assert.equal(button.textContent, "Retry stop");
	assert.equal(button.getAttribute("aria-disabled"), null);
	assert.equal(status.textContent, "Could not confirm the stop. Try again.");
	const recheck = f.holdJournal();
	await act(async () => { button.click(); button.click(); });
	assert.equal(status.textContent, "Checking response status…");
	assert.equal(f.journal.length, 2);
	assert.equal(f.aborts.length, 1, "no write before the authoritative read");
	await act(async () => recheck.resolve(Response.json([first])));
	assert.equal(f.aborts.length, 2);
	assert.deepEqual(f.aborts.map(row => row.payload), [{ kind: "turn", id: course }, { kind: "turn", id: course }]);
	await act(async () => f.aborts[1]!.response.resolve(accepted()));
	assert.equal(f.stop() === button, true, "ack is not settled");
	assert.equal(status.textContent, "Stop requested. Waiting for the current response to end.");
	assert.equal(button.getAttribute("aria-disabled"), "true");
	await f.pressStop();
	assert.equal(f.aborts.length, 2);
	f.setJournal([{ ...first, status: "interrupted" }]);
	await f.click("fixture-refresh");
	assert.equal(f.stop(), null);
	assert.equal(status.textContent, "");
	assert.equal(f.get("dsh-interlude")?.getAttribute("data-status"), "interrupted");
});

test("an already-ended temporary-work stop refreshes the journal and sends no second abort", async t => {
	const first = turn("create", "create-1");
	const f = await mount(t, "create", first, "zh");
	await f.pressStop();
	assert.equal(f.status()?.textContent, "正在发送停止请求…");
	assert.equal(f.journal.length, 1);
	f.setJournal([{ ...first, status: "interrupted" }]);
	await act(async () => f.aborts[0]!.response.resolve(notRunning()));
	assert.equal(f.journal.length, 2, "a 409 triggers the existing read even without an overview event");
	assert.equal(f.get("dsh-interlude")?.getAttribute("data-status"), "interrupted");
	assert.equal(f.stop(), null);
	assert.equal(f.status()?.textContent, "");
	assert.equal(f.aborts.length, 1);
});

test("a failed transport cannot double-stop an already-settled interlude after explicit retry", async t => {
	const first = turn("question", "teacher-2");
	const f = await mount(t, "question", first);
	await f.pressStop();
	await act(async () => f.aborts[0]!.response.reject(new TypeError("Synthetic offline")));
	assert.equal(f.stop()?.textContent, "Retry stop");
	assert.match(f.status()?.textContent ?? "", /Could not confirm/);
	const unreadable = f.holdJournal();
	await f.pressStop();
	await act(async () => unreadable.resolve(unavailable()));
	assert.equal(f.aborts.length, 1);
	assert.equal(f.stop()?.textContent, "Retry stop");
	f.setJournal([{ ...first, status: "interrupted" }]);
	await f.pressStop();
	assert.equal(f.aborts.length, 1, "settled journal cannot authorize a new stop");
	assert.equal(f.stop(), null);
	assert.equal(f.status()?.textContent, "");
});

test("closing the question during its rejected stop recheck prevents a delayed POST", async t => {
	const first = turn("question", "teacher-3");
	const f = await mount(t, "question", first);
	await f.pressStop();
	await act(async () => f.aborts[0]!.response.resolve(unavailable()));
	const held = f.holdJournal();
	await f.pressStop();
	assert.equal(f.aborts.length, 1);
	await f.click("dsh-resume-question");
	assert.equal(f.stop(), null);
	await f.route(other);
	await f.open();
	const newer = f.stop();
	assert.ok(newer);
	assert.equal(newer.getAttribute("aria-disabled"), null, "a different course is independently operable");
	await act(async () => held.resolve(Response.json([first])));
	assert.equal(f.aborts.length, 1);
	assert.equal(f.stop() === newer, true);
	assert.equal(f.status()?.textContent, "", "no feedback from older pane can enter the new course");
});

test("reopening keeps the lock for the same interlude and old responses cannot stop a later one", async t => {
	const first = turn("question", "teacher-4");
	const f = await mount(t, "question", first);
	const button = f.stop();
	await f.pressStop();
	await f.click("dsh-resume-question");
	await f.open();
	assert.equal(f.stop() === button, false);
	assert.equal(f.stop()?.getAttribute("aria-disabled"), "true");
	await f.pressStop();
	assert.equal(f.aborts.length, 1);
	await act(async () => f.aborts[0]!.response.resolve(accepted()));
	assert.match(f.status()?.textContent ?? "", /Stop requested/);
	await f.pressStop();
	assert.equal(f.aborts.length, 1);
	const second = turn("question", "teacher-successor");
	f.setJournal([{ ...first, status: "interrupted" }, second]);
	await f.click("fixture-refresh");
	assert.equal(f.stop()?.getAttribute("aria-disabled"), null);
	assert.equal(f.status()?.textContent, "");
	await f.pressStop();
	const third = turn("create", "creator-successor");
	f.setJournal([{ ...second, status: "interrupted" }, third]);
	await f.click("fixture-refresh");
	await f.open("create");
	assert.match(f.status()?.textContent ?? "", /previous stop request/);
	await f.pressStop();
	assert.equal(f.aborts.length, 2, "same course avoids a parallel abort across pane changes");
	await act(async () => f.aborts[1]!.response.resolve(unavailable()));
	assert.equal(f.stop()?.textContent, "Stop");
	assert.equal(f.stop()?.getAttribute("aria-disabled"), null);
	assert.equal(f.status()?.textContent, "");
});

for (const [label, response] of [["503 refusal", unavailable], ["409 not running", notRunning]] as const) {
	test("a reopened turn must recheck before repeating Stop after an older " + label, async t => {
		const first = turn("question", "reopened-" + label);
		const f = await mount(t, "question", first);
		await f.pressStop();
		await f.click("dsh-resume-question");
		await f.open();
		assert.equal(f.stop()?.getAttribute("aria-disabled"), "true");
		const reads = f.journal.length;
		await act(async () => f.aborts[0]!.response.resolve(response()));
		assert.equal(f.journal.length, reads, "the retired view cannot initiate a later recheck");
		assert.equal(f.stop()?.textContent, "Retry stop", "the exact same live turn retains its unconfirmed stop");
		const held = f.holdJournal();
		await f.pressStop();
		assert.equal(f.journal.length, reads + 1);
		assert.equal(f.aborts.length, 1, "an older refusal cannot become a blind new stop");
		await act(async () => held.resolve(Response.json([{ ...first, status: "interrupted" }])));
		assert.equal(f.stop(), null);
		assert.equal(f.status()?.textContent, "");
		assert.equal(f.aborts.length, 1);
	});
}

test("closing and reopening the same turn during its explicit Retry recheck cannot reset the read requirement", async t => {
	const first = turn("question", "recheck-same-turn");
	const f = await mount(t, "question", first);
	await f.pressStop();
	await act(async () => f.aborts[0]!.response.resolve(unavailable()));
	const olderRead = f.holdJournal();
	await f.pressStop();
	assert.equal(f.aborts.length, 1);
	await f.click("dsh-resume-question");
	await f.open();
	assert.equal(f.stop()?.getAttribute("aria-disabled"), "true");
	await act(async () => olderRead.resolve(Response.json([first])));
	assert.equal(f.aborts.length, 1, "retired recheck cannot post Stop even if its snapshot was running");
	assert.equal(f.stop()?.textContent, "Retry stop", "the original refusal has not been authoritatively cleared");
	const newRead = f.holdJournal();
	await f.pressStop();
	assert.equal(f.aborts.length, 1);
	await act(async () => newRead.resolve(Response.json([first])));
	assert.equal(f.aborts.length, 2, "only a check owned by the new view permits its explicit retry");
});
