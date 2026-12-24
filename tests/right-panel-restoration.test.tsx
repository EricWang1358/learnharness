import React, { act, useRef } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { it } from "node:test";
import { RightPanelRegion, RightPanelRevealButton } from "../components/right-panel";
import { SurfaceRegion, usePageSurfaceBoundary } from "../components/plugin-surfaces";
import { findCurrentSurfaceBoundary } from "../components/plugin-surface-targets";
import { PluginWidgets } from "../components/plugins";
import { rightPanelLayouts } from "../components/right-panel-layout";
import type { PluginFrontendContext, PluginSidePanelRegistration, PluginSidePanelContext } from "../src/core/plugins";
import { mountPluginChrome, pluginInfo } from "./helpers/plugin-chrome";

const a = ["plugin", "fixture", "alpha"] as const;
const b = ["plugin", "fixture", "beta"] as const;
const storageKey = "lh:right-panel-layout";

function Page({ view }: { view: string }) {
	const body = useRef<HTMLDivElement>(null), frame = useRef<HTMLDivElement>(null), region = useRef<HTMLElement>(null);
	const target = usePageSurfaceBoundary({ active: true, viewKey: view, panelView: ["plugin-view", "fixture", view], bodyRef: body, frameRef: frame, panelRef: region });
	return <div ref={frame} data-page-frame=""><div><RightPanelRevealButton target={target} /><div ref={body} data-page-main-body=""><input data-main-focus="" /><SurfaceRegion target={target} /></div></div><RightPanelRegion regionRef={region} /></div>;
}
const tree = (view = "first", hidden = false) => <><React.Activity mode={hidden ? "hidden" : "visible"}><Page view={view} /></React.Activity><PluginWidgets /></>;

async function fixture(storage: Map<string, string>, { fail = () => false, registerBeta = true, catalogFetch }: { fail?: () => boolean; registerBeta?: boolean; catalogFetch?: typeof fetch } = {}) {
	let ctx!: PluginFrontendContext, alpha!: PluginSidePanelRegistration, beta!: PluginSidePanelRegistration;
	const mounts: { id: string; context: PluginSidePanelContext; root: HTMLElement }[] = [];
	const cleanups: string[] = [];
	const f = await mountPluginChrome({ activate(context) {
		ctx = context;
		const register = (id: string, title: string) => context.registerSidePanel({ id, title, mount(root, context) {
			mounts.push({ id, context, root });
			const input = root.ownerDocument.createElement("input"); input.dataset.registeredInput = id; root.append(input);
			if (id === "alpha" && fail()) throw new Error("Fixture mount failed");
			return () => { cleanups.push(id); };
		} });
		alpha = register("alpha", "Alpha");
		if (registerBeta) beta = register("beta", "Beta");
	} }, tree(), { catalogFetch, prepareDom(dom) {
		const previous = Object.getOwnPropertyDescriptor(dom.window, "localStorage");
		Object.defineProperty(dom.window, "localStorage", { configurable: true, value: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, raw: string) => { storage.set(key, raw); },
		} });
		return () => { if (previous) Object.defineProperty(dom.window, "localStorage", previous); else Reflect.deleteProperty(dom.window, "localStorage"); };
	} });
	return { ...f, ctx, alpha, beta, mounts, cleanups,
		panel() { const panel = findCurrentSurfaceBoundary(document)?.rightPanel; assert.ok(panel); return panel; },
		layout(view = "first") { return rightPanelLayouts(document).get(["plugin-view", "fixture", view]); },
		async enter(view = "first", hidden = false) { await f.render(tree(view, hidden)); },
		async open(registration: PluginSidePanelRegistration) { let handle!: ReturnType<PluginSidePanelRegistration["open"]>; await act(async () => { handle = registration.open(); }); return handle; },
	};
}

it("registered entries restore exact view and order, selected tab, hidden state and preferred width, without retaining old mounts", async () => {
	const storage = new Map([["lh:right-panel-width", "390"]]);
	let f = await fixture(storage);
	try {
		assert.equal(f.mounts.length, 0, "registration alone does not open a panel");
		assert.equal(f.panel().getSnapshot().preferredWidth, 390);
		const oldHandle = await f.open(f.alpha);
		await f.open(f.beta);
		await f.open(f.alpha);
		assert.deepEqual(f.mounts.map(m => m.id), ["alpha", "beta"], "open is idempotent per view");
		const panel = f.panel(), original = panel.getSnapshot();
		assert.deepEqual(original.entries.map(e => e.identity), [a, b]);
		assert.deepEqual(original.entries.find(e => e.id === original.active)?.identity, a);
		assert.equal(f.mounts[0]?.context.surface, "plugin-view");
		assert.equal(f.mounts[0]?.context.surfaceTarget, findCurrentSurfaceBoundary(document)?.target);
		await act(async () => { panel.setPreferredWidth(516); panel.hide(); });
		const remembered = f.layout();
		assert.deepEqual(remembered, { entries: [{ id: a }, { id: b }], recent: [b, a], active: a, visible: false, width: 516 });
		await f.enter("second");
		assert.equal(f.panel().getSnapshot().entries.length, 0);
		assert.equal(f.panel().getSnapshot().preferredWidth, 390);
		assert.ok(f.mounts.every(m => m.context.signal.aborted));
		assert.deepEqual(f.cleanups.sort(), ["alpha", "beta"]);
		await f.enter("first");
		assert.deepEqual(f.layout(), remembered);
		assert.deepEqual(f.panel().getSnapshot().entries.map(e => e.identity), [a, b]);
		assert.equal(f.panel().getSnapshot().visible, false);
		assert.equal(f.panel().getSnapshot().preferredWidth, 516);
		await act(async () => oldHandle.dispose());
		assert.deepEqual(f.layout(), remembered, "stale handle cannot forget new entry");
		const input = document.querySelector<HTMLElement>("[data-main-focus]")!;
		input.focus();
		await f.enter("first", true);
		assert.ok(f.mounts.every(m => m.context.signal.aborted));
		await f.enter("first");
		assert.equal(f.panel().getSnapshot().visible, false);
		assert.deepEqual(f.layout(), remembered);
	} finally { await f.close(); }
	// New document/manager, same browser preference. No plugin action invoked.
	f = await fixture(storage);
	try {
		assert.deepEqual(f.mounts.map(m => m.id), ["alpha", "beta"]);
		const restored = f.panel().getSnapshot();
		assert.deepEqual(restored.entries.map(e => e.identity), [a, b]);
		assert.deepEqual(restored.entries.find(e => e.id === restored.active)?.identity, a);
		assert.equal(restored.visible, false);
		assert.equal(restored.preferredWidth, 516);
		assert.equal(storage.get("lh:right-panel-width"), "390");
		await act(async () => { f.panel().show(); f.panel().getSnapshot().entries[0]!.close(); });
		assert.deepEqual(f.layout().entries, [{ id: b }]);
		await act(async () => f.beta.dispose());
		assert.equal(f.layout().entries.length, 0);
		assert.equal(f.panel().getSnapshot().entries.length, 0);
		assert.equal(f.panel().getSnapshot().visible, false);
	} finally { await f.close(); }
});

it("a failed pin does not publish an attachment or change hidden panel intent, order, or layout", async () => {
	const storage = new Map<string, string>();
	const f = await fixture(storage);
	try {
		await f.open(f.alpha); await f.open(f.beta); await f.open(f.alpha);
		const panel = f.panel();
		const lifetime = panel.getPageLifetime(); assert.ok(lifetime);
		let publishes = 0;
		await act(async () => {
			panel.setPreferredWidth(512);
			panel.hide();
			const before = panel.getSnapshot(), persisted = storage.get(storageKey);
			const layout = panel.getLayout(), motion = panel.region.hasAttribute("data-right-panel-motion");
			const stop = panel.subscribe(() => { publishes++; });
			const root = document.createElement("div");
			panel.region.append(root);
			try {
				assert.throws(() => panel.attachPin({ id: "pin", root, title: "Pin", opener: null, close() {}, unpin() {} }, lifetime, () => {
					assert.equal(panel.getSnapshot(), before, "a pending move is not a published tab");
					throw new Error("Deliberate move failure");
				}), /Deliberate move failure/);
				assert.equal(panel.getSnapshot(), before);
				assert.equal(panel.getLayout(), layout);
				assert.equal(storage.get(storageKey), persisted);
				assert.equal(panel.region.hasAttribute("data-right-panel-motion"), motion);
				assert.equal(publishes, 0);
			} finally { stop(); root.remove(); }
			panel.setNarrow(true); panel.setNarrow(false);
			assert.equal(panel.getSnapshot().visible, false, "unchanged wantsVisible must not resurrect the panel");
			assert.equal(panel.getSnapshot().active, before.active);
			assert.deepEqual(panel.getSnapshot().entries.map(e => e.identity), [a, b]);
		});
	} finally { await f.close(); }
});

it("old ad hoc API remains ephemeral and can update and dispose without opting in", async () => {
	const storage = new Map();
	const f = await fixture(storage);
	try {
		const content = document.createElement("div"); content.textContent = "legacy content";
		let handle!: ReturnType<PluginFrontendContext["ui"]["openSidePanel"]>;
		await act(async () => { handle = f.ctx.ui.openSidePanel({ title: "Legacy", content }, { signal: f.ctx.signal }); });
		assert.deepEqual(f.panel().getSnapshot().entries.map(e => e.title), ["Legacy"]);
		await act(async () => handle.update({ title: "Updated" }));
		assert.equal(f.panel().getSnapshot().entries[0]?.title, "Updated");
		assert.equal(f.layout().entries.length, 0);
		await f.enter("second"); await f.enter("first");
		assert.equal(f.panel().getSnapshot().entries.length, 0);
		await act(async () => handle.dispose());
		assert.equal(storage.has(storageKey), false);
	} finally { await f.close(); }
});

it("failed restored mount keeps intent, does not retry until a new view entry or explicit open; missing source is pruned", async () => {
	const storage = new Map([[storageKey, JSON.stringify({ version: 1, views: [{ key: ["plugin-view", "fixture", "first"], layout: { entries: [{ id: a }, { id: b }], recent: [b, a], active: a, visible: true } }] })]]);
	let fail = true;
	const f = await fixture(storage, { fail: () => fail, registerBeta: false });
	try {
		assert.deepEqual(f.mounts.map(m => m.id), ["alpha"]);
		assert.deepEqual(f.layout().entries, [{ id: a }]);
		assert.equal(f.panel().getSnapshot().entries.length, 0);
		assert.equal(f.panel().getSnapshot().visible, false);
		await act(async () => f.panel().setPreferredWidth(440));
		assert.equal(f.mounts.length, 1, "unrelated publishes do not retry failed mount");
		fail = false;
		await f.enter("second"); await f.enter("first");
		assert.equal(f.mounts.length, 2);
		assert.deepEqual(f.panel().getSnapshot().entries.map(e => e.identity), [a]);
		assert.equal(f.panel().getSnapshot().visible, true);
	} finally { await f.close(); }
});

it("old activation cleanup is not a user close; confirmed disable forgets even with failed truth reload", async () => {
	const info = pluginInfo();
	let failRead = false, failDisable = false;
	const catalogFetch: typeof fetch = async (_url, init) => {
		if (init?.method === "PUT") {
			const enabled = (JSON.parse(String(init.body)) as { enabled: boolean }).enabled;
			if (!enabled && failDisable) return Response.json({ error: "not saved" }, { status: 503 });
			info.enabled = enabled; info.status = enabled ? "active" : "disabled";
		} else if ((!init?.method || init.method === "GET") && failRead) return Response.json({ error: "temporarily unavailable" }, { status: 503 });
		return Response.json({ plugins: [info], directory: "/fixture" });
	};
	const f = await fixture(new Map(), { catalogFetch });
	try {
		const opening = await f.open(f.alpha);
		f.ctx.cleanup(() => opening.dispose());
		await act(async () => { info.revision = "fixture-2"; await f.owner.manager.refresh(); });
		assert.deepEqual(f.mounts.map(m => m.id), ["alpha", "alpha"]);
		assert.ok(f.mounts[0]?.context.signal.aborted);
		assert.deepEqual(f.layout().entries, [{ id: a }]);
		failDisable = true;
		await act(async () => { await f.owner.manager.setEnabled("fixture", false); });
		assert.deepEqual(f.layout().entries, [{ id: a }], "failed disable keeps intent");
		assert.equal(f.panel().getSnapshot().entries.length, 1);
		failDisable = false; failRead = true;
		await act(async () => { await f.owner.manager.setEnabled("fixture", false); });
		assert.equal(f.layout().entries.length, 0, "successful disable forgets despite GET failure");
		failRead = false;
		await act(async () => { await f.owner.manager.setEnabled("fixture", true); });
		assert.equal(f.panel().getSnapshot().entries.length, 0, "re-enable does not reopen forgotten intent");
	} finally { await f.close(); }
});

it("keeps one measurement subscription through pointer, keyboard and saved width changes", async () => {
	let frameWidth = 1120, overlayWidth = 0;
	let observed = 0, disconnected = 0, zoomSubscriptions = 0, zoomCleanups = 0;
	const observers = new Set<FixtureObserver>();
	const zoom = new Set<() => void>();
	class FixtureObserver {
		tracksPanel = false;
		constructor(readonly callback: () => void) {}
		observe(target: Element) {
			if (target.hasAttribute("data-right-panel-wco-probe")) {
				this.tracksPanel = true;
				observed++;
				observers.add(this);
			}
		}
		unobserve() {}
		disconnect() {
			if (this.tracksPanel) { observers.delete(this); disconnected++; }
		}
	}
	function ResizePage() {
		const body = useRef<HTMLDivElement>(null), frame = useRef<HTMLDivElement>(null), region = useRef<HTMLElement>(null);
		usePageSurfaceBoundary({ active: true, viewKey: "resize", panelView: ["plugin-view", "fixture", "resize"], bodyRef: body, frameRef: frame, panelRef: region });
		return <div ref={frame} data-page-frame="" data-resize-fixture="">
			<div ref={body} data-page-main-body="" />
			<RightPanelRegion regionRef={region} native={<input aria-label="Keep mounted" />} />
		</div>;
	}
	const f = await mountPluginChrome({ activate() {} }, <ResizePage />, { strictMode: true, prepareDom(dom) {
		const restorers: (() => void)[] = [];
		function define(object: object, key: PropertyKey, descriptor: PropertyDescriptor) {
			const previous = Object.getOwnPropertyDescriptor(object, key);
			Object.defineProperty(object, key, { configurable: true, ...descriptor });
			restorers.push(() => { if (previous) Object.defineProperty(object, key, previous); else Reflect.deleteProperty(object, key); });
		}
		const prototype = dom.window.HTMLElement.prototype;
		const clientWidth = Object.getOwnPropertyDescriptor(prototype, "clientWidth")!.get!;
		const rect = prototype.getBoundingClientRect;
		define(prototype, "clientWidth", { get(this: HTMLElement) { return this.hasAttribute("data-resize-fixture") ? frameWidth : clientWidth.call(this); } });
		define(prototype, "getBoundingClientRect", { value(this: HTMLElement) {
			const fallback = rect.call(this);
			const width = this.hasAttribute("data-right-panel-wco-probe") ? overlayWidth
				: this.hasAttribute("data-right-panel") ? Number.parseFloat(this.style.getPropertyValue("--lh-panel-width")) : fallback.width;
			return { ...fallback, width, right: width };
		} });
		define(prototype, "setPointerCapture", { value() {} });
		define(dom.window, "navigator", { value: { userAgent: "Fixture Electron" } });
		define(dom.window, "lh", { value: { onZoom(callback: () => void) {
			if (![...observers].some(observer => observer.callback === callback)) return () => {};
			zoomSubscriptions++;
			zoom.add(callback);
			return () => { zoom.delete(callback); zoomCleanups++; };
		} } });
		define(globalThis, "ResizeObserver", { value: FixtureObserver });
		return () => { for (const restore of restorers.reverse()) restore(); };
	} });
	try {
		const panel = findCurrentSurfaceBoundary(document)?.rightPanel;
		assert.ok(panel);
		const region = f.document.querySelector<HTMLElement>("[data-right-panel]")!;
		const handle = region.querySelector<HTMLElement>('[role="separator"]')!;
		const input = region.querySelector("input");
		const width = () => Number(handle.getAttribute("aria-valuenow"));
		const pointer = (type: string, clientX: number) => act(async () => {
			const e = new window.Event(type, { bubbles: true, cancelable: true });
			Object.assign(e, { pointerId: 3, clientX, button: 0 });
			handle.dispatchEvent(e);
		});
		assert.equal(observers.size, 1);
		assert.equal(zoom.size, 1);
		const initial = width(), before = { observed, zoomSubscriptions };
		await pointer("pointerdown", 500);
		for (const x of [492, 480, 460, 450, 434]) {
			await pointer("pointermove", x);
			assert.equal(width(), initial + 500 - x);
		}
		await pointer("pointerup", 434);
		await act(async () => {
			const e = new window.Event("keydown", { bubbles: true, cancelable: true });
			Object.assign(e, { key: "ArrowLeft" });
			handle.dispatchEvent(e);
		});
		assert.equal(width(), initial + 82);
		await act(async () => panel.setPreferredWidth(480));
		assert.equal(width(), 480, "external preference still updates geometry before paint");

		frameWidth = 500;
		await act(async () => { for (const observer of [...observers]) observer.callback(); });
		assert.equal(region.hidden, true, "native narrow suppression still follows the measured frame");
		assert.ok(width() < 480);
		frameWidth = 1120;
		await act(async () => { window.dispatchEvent(new window.Event("resize")); });
		assert.equal(width(), 480, "temporary clamping did not replace the preferred width");
		assert.equal(region.hidden, false);
		assert.equal(region.querySelector("input"), input, "mounted panel content survives resizing");

		overlayWidth = 400;
		await act(async () => { for (const callback of [...zoom]) callback(); });
		assert.ok(Number(handle.getAttribute("aria-valuemin")) > 240);
		assert.deepEqual({ observed, zoomSubscriptions }, before, "width changes must neither reconnect the observer nor the zoom listener");
	} finally {
		await f.close();
		assert.equal(observers.size, 0);
		assert.equal(zoom.size, 0);
		assert.equal(disconnected, observed);
		assert.equal(zoomCleanups, zoomSubscriptions);
	}
});
