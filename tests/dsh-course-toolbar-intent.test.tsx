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
		getSelection: () => ({ anchorNode: null, focusNode: null, anchorOffset: 0, focusOffset: 0 }),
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
	const get = <T extends HTMLElement = HTMLElement>(id: string) => dom.document.querySelector<T>('[data-testid="' + id + '"]');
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
	const typeCreatorDraft = async (text: string) => {
		const input = get<HTMLTextAreaElement>("dsh-creator-input");
		const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")?.set;
		assert.ok(input && setter);
		await act(async () => {
			setter.call(input, text);
			input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
			input.dispatchEvent(new dom.window.Event("keyup", { bubbles: true }));
		});
		assert.equal(input.value, text);
	};
	return { get, click, navigate, start, acknowledge, savedPreferences, writes, creatorReads, typeCreatorDraft, focused: () => dom.document.activeElement };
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

test("accepted Learn preference cannot close the newer Tools panel in the same course", async t => {
	const view = await mount(t, "create", { mode: "learn" });
	await view.navigate("A");
	await view.start();
	assert.ok(view.get("dsh-creator-input"), "the earlier Creator panel is still open while the save is held");
	assert.equal(view.savedPreferences().A?.mode, "create", "the old mode remains the confirmed value while the write is held");
	const tools = view.get("dsh-tools");
	assert.ok(tools instanceof HTMLElement, "the ordinary toolbar Tools control remains reachable");
	assert.equal(tools.hasAttribute("disabled"), false);
	assert.equal(tools.getAttribute("aria-disabled"), null);
	await view.click("dsh-tools");
	const panel = view.get("dsh-panel");
	assert.equal(panel?.getAttribute("aria-label"), "工具过程");
	assert.equal(view.get("dsh-creator-input"), null);
	const close = view.get("dsh-close-panel");
	assert.ok(close);
	close.focus();
	assert.ok(view.focused() === close, "the reader now owns focus in the newer Tools panel");

	await act(async () => { view.acknowledge(); });
	assert.equal(view.savedPreferences().A?.mode, "learn", "the old mode change is still canonically accepted");
	assert.deepEqual(view.writes, [{ action: "course", course: "A", mode: "learn" }]);
	assert.deepEqual(view.creatorReads, ["A"], "no additional Creator read");
	assert.equal(view.get("dsh-panel")?.getAttribute("aria-label"), "工具过程", "the old ACK must not close a later ordinary same-course panel choice");
	assert.ok(view.get("dsh-panel") === panel);
	assert.ok(view.focused() === close);
});

test("accepted Learn preference cannot close a reopened Creator panel in the same course", async t => {
	const view = await mount(t, "create", { mode: "learn" });
	await view.navigate("A");
	await view.start();
	const earlier = view.get("dsh-creator-input");
	assert.ok(earlier, "Creator is the panel the old Learn action meant to close");
	await view.click("dsh-tools");
	assert.equal(view.get("dsh-panel")?.getAttribute("aria-label"), "工具过程");
	assert.equal(earlier.isConnected, false);
	const reopen = view.get("dsh-park");
	assert.ok(reopen instanceof HTMLElement, "the ordinary toolbar can reopen Creator while the old save is held");
	assert.equal(reopen.hasAttribute("disabled"), false);
	await view.click("dsh-park");
	const later = view.get<HTMLTextAreaElement>("dsh-creator-input");
	assert.ok(later && later !== earlier, "reopen installs a new Creator input");
	assert.ok(view.focused() === later);
	const draft = "Unsent synthetic draft";
	await view.typeCreatorDraft(draft);
	const send = view.get<HTMLButtonElement>("dsh-creator-send");
	assert.ok(send && !send.disabled, "the mounted form accepted the typed draft without submitting it");

	await act(async () => { view.acknowledge(); });
	assert.equal(view.savedPreferences().A?.mode, "learn", "the old mode change is still canonically accepted");
	assert.deepEqual(view.writes, [{ action: "course", course: "A", mode: "learn" }]);
	assert.deepEqual(view.creatorReads, ["A", "A"], "one existing read per explicit Creator opening");
	assert.ok(view.get("dsh-creator-input") === later, "the reopened same-kind panel is a new occurrence");
	assert.ok(view.focused() === later);
	assert.equal(later.value, draft);
	await view.typeCreatorDraft("");
	assert.equal(send.disabled, true);
});
