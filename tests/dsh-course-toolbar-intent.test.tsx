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
import type { CoursePrefs, DshMode, WorkspaceView } from "../src/core/dsh-workspace.ts";
import { installModalDom } from "./modal-dom.ts";

const prefixBefore = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { WorkspaceProvider, useWorkspace } = await import("../components/dsh/workspace.tsx");
const { CourseToolbar } = await import("../components/dsh/course-controls.tsx");
const { WorkspacePanel } = await import("../components/dsh/panel.tsx");
if (prefixBefore === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = prefixBefore;

type Change = { mode: "create" | "learn" } | { nextLane: "create" };
const cases = [
	{ name: "Create mode", mode: "learn", change: { mode: "create" } },
	{ name: "Smart Creator lane", mode: "smart", change: { nextLane: "create" } },
	{ name: "Learn mode", mode: "create", change: { mode: "learn" } },
] as const satisfies readonly { name: string; mode: DshMode; change: Change }[];

function PreferenceReadout() {
	const workspace = useWorkspace();
	return <output data-testid="fixture-preferences">{JSON.stringify(workspace?.state?.courses)}</output>;
}

async function mount(t: TestContext, initial: DshMode, change: Change) {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="root"></main></body></html>');
	const space = { id: "fixture-space", name: "Fixture space", root: "/synthetic", output: "/synthetic/output" };
	const prefs = (mode: DshMode): CoursePrefs => ({ spaceId: space.id, mode, permission: "read-only", notes: false });
	const state: WorkspaceView = {
		spaces: [space], active: space.id, flavor: { mode: "learn", autoNotes: false }, defaultPermission: "read-only",
		permissions: [], defaultPermissions: [], courses: { A: prefs(initial), B: prefs("learn") },
		tasks: [], approvals: [], traces: {}, creator: {},
	};
	const writes: unknown[] = [], creatorReads: unknown[] = [];
	const payload = { action: "course", course: "A", ...change };
	let acknowledge!: () => void;
	const delayed = new Promise<void>(done => { acknowledge = done; });
	const globals = {
		React, window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: RequestInfo | URL, options?: RequestInit) => {
			assert.equal(url, "/api/dsh-workspace", "only synthetic workspace requests");
			if (options?.method !== "POST") return Response.json(state);
			const request = JSON.parse(String(options.body)) as { action: string; course: string };
			if (request.action === "creator-read") {
				creatorReads.push(request.course);
				return Response.json([]);
			}
			assert.deepEqual(request, payload, "only the intended A preference can be saved");
			writes.push(request);
			await delayed;
			Object.assign(state.courses.A!, change);
			return Response.json({ ok: true });
		},
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	const restoreDom = installModalDom(dom);
	const app = createRoot(dom.document.querySelector("#root")!);
	t.after(async () => {
		try {
			await act(async () => app.unmount());
			await new Promise<void>(resolve => setTimeout(resolve, 0));
		} finally {
			restoreDom();
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	const router = { bfcacheId: "course-toolbar-fixture", back() {}, forward() {}, refresh() {}, replace() {}, prefetch() {}, push() { assert.fail("saving preferences must not navigate"); } };
	const connect = (): NotifySource => ({ close() {}, onOpen() {}, onEvent() {} });
	const navigate = (course: "A" | "B") => act(async () => app.render(
		<InteractionLayersProvider><AppRouterContext.Provider value={router}>
			<PathnameContext.Provider value={"/chat/" + course}><ServerEventsProvider connect={connect}>
				<LanguageProvider initial="zh"><WorkspaceProvider>
					<CourseToolbar key={course} course={course} parked />
					<input key={"composer-" + course} data-testid="fixture-composer" aria-label={"Composer " + course} />
					<WorkspacePanel /><PreferenceReadout />
				</WorkspaceProvider></LanguageProvider>
			</ServerEventsProvider></PathnameContext.Provider>
		</AppRouterContext.Provider></InteractionLayersProvider>,
	));
	const get = (id: string) => dom.document.querySelector<HTMLElement>('[data-testid="' + id + '"]');
	const click = (id: string) => act(async () => {
		const button = get(id);
		assert.ok(button, id);
		button.click();
	});
	const savedPreferences = () => JSON.parse(get("fixture-preferences")?.textContent ?? "{}") as Record<string, CoursePrefs>;
	const start = async () => {
		if (initial === "create") await click("dsh-park");
		if ("mode" in change) await click("dsh-mode-" + change.mode);
		else {
			await click("dsh-lane");
			await act(async () => {
				const option = get("dsh-lane-menu")?.querySelector<HTMLButtonElement>('[role="menuitemradio"][value="create"]');
				assert.ok(option, "the real Creator lane option is available");
				option.click();
			});
		}
		assert.deepEqual(writes, [payload], "the one A preference is accepted and held");
	};
	return { get, click, navigate, start, acknowledge, savedPreferences, writes, creatorReads, focused: () => dom.document.activeElement };
}

for (const scenario of cases) {
	test("a late " + scenario.name + " save cannot alter another course's open panel", async t => {
		const view = await mount(t, scenario.mode, scenario.change);
		await view.navigate("A");
		await view.start();
		const reads = [...view.creatorReads];
		await view.navigate("B");
		await view.click("dsh-tools");
		const composer = view.get("fixture-composer");
		assert.ok(composer);
		composer.focus();
		await act(async () => { view.acknowledge(); });
		assert.equal(view.get("dsh-panel")?.getAttribute("aria-label"), "工具过程");
		assert.equal(view.get("dsh-creator-input") === null, true);
		assert.equal(view.focused() === composer, true, "another course's composer keeps focus");
		assert.deepEqual(view.creatorReads, reads, "do not read an old course's Creator history");
		assert.deepEqual(view.writes, [{ action: "course", course: "A", ...scenario.change }]);
		const saved = view.savedPreferences();
		assert.deepEqual(saved.A, { spaceId: "fixture-space", mode: scenario.mode, permission: "read-only", notes: false, ...scenario.change });
		assert.equal(saved.B?.mode, "learn");
	});

	test("same-course " + scenario.name + " still applies its panel effect after saving", async t => {
		const view = await mount(t, scenario.mode, scenario.change);
		await view.navigate("A");
		await view.start();
		await act(async () => { view.acknowledge(); });
		if ("mode" in scenario.change && scenario.change.mode === "learn") {
			assert.equal(view.get("dsh-panel") === null, true);
		} else {
			const input = view.get("dsh-creator-input");
			assert.ok(input);
			assert.equal(view.focused() === input, true);
			assert.deepEqual(view.creatorReads, ["A"]);
		}
	});
}

test("returning to the same course does not revive an earlier toolbar's deferred panel", async t => {
	const view = await mount(t, "learn", { mode: "create" });
	await view.navigate("A");
	await view.start();
	await view.navigate("B");
	await view.navigate("A");
	await view.click("dsh-tools");
	await act(async () => { view.acknowledge(); });
	assert.equal(view.get("dsh-panel")?.getAttribute("aria-label"), "工具过程");
	assert.deepEqual(view.creatorReads, []);
	assert.equal(view.savedPreferences().A?.mode, "create", "the earlier requested preference still saves");
});
