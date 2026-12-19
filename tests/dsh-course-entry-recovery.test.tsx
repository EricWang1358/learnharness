import React, { act } from "react";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import type { WorkspaceView } from "../src/core/dsh-workspace.ts";
import { installModalDom } from "./modal-dom.ts";

const previousPrefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { WorkspaceProvider, useWorkspace } = await import("../components/dsh/workspace.tsx");
const { CourseLibrary, WorkspaceNav } = await import("../components/dsh/navigator.tsx");
if (previousPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = previousPrefix;

type Course = "A" | "B" | "Loose";
const updatedAt = "2026-02-02T12:00:00.000Z";
const refusal = "Synthetic switch refusal.";
const dialog = '[data-testid="dsh-library-dialog"]';
const recovered = '[data-testid="dsh-entry-recovery"]';

function CurrentLesson() {
	const w = useWorkspace();
	return <input data-testid="fixture-lesson" aria-label="Lesson" value={w?.current ?? ""} readOnly />;
}

async function mount(t: TestContext, language: "en" | "zh", initial: Course, initialActive: string | null = "a") {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="root"></main></body></html>');
	const space = (id: string) => ({ id, name: "Fixture " + id, root: "/synthetic/" + id, output: "/synthetic/" + id + "/out" });
	const prefs = (spaceId?: string) => ({ spaceId, mode: "learn", permission: "read-only", notes: false } as const);
	const snapshot: WorkspaceView = {
		spaces: [space("a"), space("b")], active: initialActive ?? undefined, flavor: { mode: "learn", autoNotes: false },
		defaultPermission: "read-only", permissions: [], defaultPermissions: [],
		courses: { A: prefs("a"), B: prefs("b"), Loose: prefs() }, tasks: [], approvals: [], traces: {}, creator: {},
	};
	const chats = ["A", "B", "Loose"].map(id => ({ id, title: "Sample " + id, updatedAt }));
	const requests: { space: string | null; settle: (response: Response) => void }[] = [];
	const unknown: string[] = [];
	let overviewReads = 0, listReads = 0, archiveReads = 0;
	const routeCalls: string[] = [];
	const globals = {
		React, window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input), method = init?.method ?? "GET";
			if (url === "/api/chats" && method === "GET") { listReads++; return Response.json({ chats }); }
			if (url === "/api/dsh-workspace") {
				if (method === "GET") { overviewReads++; return Response.json(snapshot); }
				if (method === "POST") {
					const payload = JSON.parse(String(init?.body)) as { action: string; space?: string | null };
					if (payload.action === "legacy") {
						assert.deepEqual(payload, { action: "legacy" });
						archiveReads++;
						return Response.json([]);
					}
					if (payload.action === "switch" && (payload.space === "a" || payload.space === "b" || payload.space === null)) {
						const target = payload.space;
						assert.deepEqual(payload, { action: "switch", space: target });
						return new Promise<Response>(settle => requests.push({ space: target, settle }));
					}
				}
			}
			unknown.push(method + " " + url);
			throw new Error("Unexpected fixture request");
		},
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	const restoreDom = installModalDom(dom);
	const root = createRoot(dom.document.querySelector("#root")!);
	t.after(async () => {
		try {
			await act(async () => root.unmount());
			assert.deepEqual(unknown, []);
		} finally {
			restoreDom();
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	const router = { bfcacheId: "course-entry", back() {}, forward() {}, refresh() {}, push(href: string) { routeCalls.push(href); }, replace() {}, prefetch() {} };
	const connect = (): NotifySource => ({ close() {}, onOpen() {}, onEvent() {} });
	const visit = (course: Course) => act(async () => root.render(
		<InteractionLayersProvider><AppRouterContext.Provider value={router}>
			<PathnameContext.Provider value={"/chat/" + course}><ServerEventsProvider connect={connect}><LanguageProvider initial={language}>
				<WorkspaceProvider><WorkspaceNav /><CurrentLesson /><CourseLibrary /></WorkspaceProvider>
			</LanguageProvider></ServerEventsProvider></PathnameContext.Provider>
		</AppRouterContext.Provider></InteractionLayersProvider>,
	));
	const get = <T extends HTMLElement = HTMLElement>(selector: string) => dom.document.querySelector<T>(selector);
	const click = (selector: string) => act(async () => {
		const button = get(selector);
		assert.ok(button, selector);
		button.click();
	});
	const refresh = () => act(async () => {
		dom.window.dispatchEvent(new dom.window.Event("focus"));
		await new Promise<void>(resolve => setTimeout(resolve, 110));
	});
	const finish = (index: number, accepted = false) => act(async () => {
		const req = requests[index];
		assert.ok(req, "a synthetic switch must already have started");
		if (accepted) snapshot.active = req.space ?? undefined;
		req.settle(accepted ? Response.json({ ok: true }) : Response.json({ error: refusal }, { status: 503 }));
	});
	const setActive = (active: string) => { snapshot.active = active; };
	await visit(initial);
	return {
		get, click, visit, refresh, finish, setActive, routeCalls,
		focused: () => dom.document.activeElement,
		switches: () => requests.map(req => req.space),
		reads: () => ({ overviewReads, listReads, archiveReads }),
		lesson: () => get<HTMLInputElement>('[data-testid="fixture-lesson"]')?.value,
		workspace: () => get('[data-testid="dsh-space"]')?.textContent,
	};
}

test("a refused direct entry explains the sidebar mismatch and opens the existing all-lessons recovery", async t => {
	const fixture = await mount(t, "en", "B");
	assert.equal(fixture.lesson(), "B");
	assert.match(fixture.workspace() ?? "", /Fixture a/);
	assert.deepEqual(fixture.switches(), ["b"]);
	assert.ok(!fixture.get(recovered));
	const lesson = fixture.get('[data-testid="fixture-lesson"]')!;
	lesson.focus();

	await fixture.finish(0);
	const alert = fixture.get('.ds-feedback[role="alert"]');
	assert.match(alert?.textContent ?? "", /Couldn't confirm the workspace switch for this lesson/);
	assert.match(alert?.textContent ?? "", /The sidebar isn't showing this lesson's workspace/);
	assert.match(alert?.textContent ?? "", /Synthetic switch refusal/);
	assert.equal(fixture.get(recovered)?.textContent, "Open all lessons");
	assert.ok(fixture.focused() === lesson, "the notice must not take focus");
	const seen = fixture.reads();
	await fixture.refresh();
	assert.equal(fixture.reads().overviewReads, seen.overviewReads + 1);
	assert.deepEqual(fixture.switches(), ["b"]);
	assert.deepEqual(fixture.routeCalls, []);

	await fixture.click(recovered);
	assert.ok(fixture.get(dialog));
	assert.deepEqual(fixture.reads(), { overviewReads: seen.overviewReads + 1, listReads: 1, archiveReads: 1 });
	assert.deepEqual(fixture.switches(), ["b"], "opening the list does not switch");
	assert.deepEqual(fixture.routeCalls, []);
	await fixture.click(dialog + ' button[aria-label="Open Sample B"]');
	assert.deepEqual(fixture.switches(), ["b", "b"], "only the existing explicit Open retries");
	await fixture.finish(1, true);
	assert.deepEqual(fixture.routeCalls, ["/chat/B"]);
	assert.equal(fixture.lesson(), "B");
	assert.match(fixture.workspace() ?? "", /Fixture b/);
	assert.ok(!fixture.get(dialog));
	assert.ok(!fixture.get(recovered));
	await fixture.refresh();
	assert.deepEqual(fixture.switches(), ["b", "b"]);
});

test("an older failure cannot show on re-entering the same lesson, and a confirming read clears the latest notice", async t => {
	const fixture = await mount(t, "zh", "B");
	await fixture.visit("A");
	await fixture.visit("B");
	assert.deepEqual(fixture.switches(), ["b", "b"]);

	await fixture.finish(0);
	assert.ok(!fixture.get(".ds-feedback"));
	await fixture.finish(1);
	assert.match(fixture.get(".ds-feedback")?.textContent ?? "", /未能确认切换到本课工作区/);
	assert.equal(fixture.get(recovered)?.textContent, "打开全局课程");

	fixture.setActive("b");
	await fixture.refresh();
	assert.ok(!fixture.get(recovered));
	fixture.setActive("a");
	await fixture.refresh();
	assert.ok(!fixture.get(recovered), "a retired refusal cannot return with a later mismatch");
	assert.deepEqual(fixture.switches(), ["b", "b"]);
	assert.deepEqual(fixture.routeCalls, []);
});

test("an unassigned lesson still uses the original refusal without the new recovery notice", async t => {
	const fixture = await mount(t, "en", "Loose");
	assert.deepEqual(fixture.switches(), [null]);
	await fixture.finish(0);
	assert.match(fixture.get('.ds-feedback[role="alert"]')?.textContent ?? "", /Synthetic switch refusal/);
	assert.ok(!fixture.get(recovered));
	assert.deepEqual(fixture.routeCalls, []);
});

test("a confirming workspace read can arrive before the old refusal", async t => {
	const fixture = await mount(t, "en", "B");
	fixture.setActive("b");
	await fixture.refresh();
	await fixture.finish(0);
	assert.match(fixture.workspace() ?? "", /Fixture b/);
	assert.ok(!fixture.get(recovered));
	assert.deepEqual(fixture.switches(), ["b"]);
	assert.deepEqual(fixture.routeCalls, []);
});

test("direct entry has accurate copy even when no workspace was active", async t => {
	const fixture = await mount(t, "en", "B", null);
	await fixture.finish(0);
	assert.match(fixture.get('.ds-feedback[role="alert"]')?.textContent ?? "", /The sidebar isn't showing this lesson's workspace/);
	assert.equal(fixture.get(recovered)?.textContent, "Open all lessons");
	assert.deepEqual(fixture.switches(), ["b"]);
	assert.deepEqual(fixture.routeCalls, []);
});
