import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { DEFAULT_THEME, FACTORY_SETTINGS, type GraphSettings } from "../src/core/index.ts";
import { installModalDom } from "./modal-dom.ts";

const old: GraphSettings = { enabled: false, rendering: true, importConcurrency: 1, extractionChunkTokens: 5000 };

async function mount(t: TestContext) {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="host"></main></body></html>');
	Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
	const saves: Array<{ payload: GraphSettings; resolve: (response: Response) => void }> = [];
	let reads = 0;
	const globals = {
		React, window: dom.window, self: dom.window, document: dom.document,
		Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node,
		Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "PUT") {
				assert.equal(String(url), "/api/settings/graph");
				const payload = JSON.parse(String(init.body)) as GraphSettings;
				return new Promise<Response>(resolve => saves.push({ payload, resolve }));
			}
			assert.equal(String(url), "/api/settings");
			reads++;
			return Response.json({ settings: { version: 1, graph: old } });
		},
	};
	const saved = new Map(Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
	Object.assign(globalThis, globals);
	const restore = installModalDom(dom);
	const previousPrefix = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	const { createRoot } = await import("react-dom/client");
	const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
	const { AppearanceProvider } = await import("../components/settings/appearance.tsx");
	const { SettingsDialogProvider, useSettingsDialog } = await import("../components/settings/settings-dialog.tsx");
	const { LanguageProvider } = await import("../components/ui-language.tsx");
	if (previousPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
	else process.env.LH_RELEASE_PREFIX = previousPrefix;
	let settings!: ReturnType<typeof useSettingsDialog>;
	function Probe() { settings = useSettingsDialog(); return null; }
	const root = createRoot(dom.document.getElementById("host")!);
	t.after(async () => {
		try {
			await act(async () => root.unmount());
			await new Promise<void>(done => setTimeout(done, 5));
		}
		finally {
			restore();
			for (const [name, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name);
			}
		}
	});
	await act(async () => root.render(<LanguageProvider initial="en"><InteractionLayersProvider>
		<AppearanceProvider skipCatalog initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
			<SettingsDialogProvider><Probe /></SettingsDialogProvider>
		</AppearanceProvider>
	</InteractionLayersProvider></LanguageProvider>));
	await act(async () => settings.open("graph"));
	const $ = <E extends HTMLElement>(selector: string) => dom.document.querySelector<E>(selector);
	const rendering = () => $<HTMLButtonElement>('[data-testid="graph-row-rendering"] [role="switch"]');
	const capacity = () => $<HTMLButtonElement>('[data-testid="graph-import-concurrency"]');
	const chunk = () => $<HTMLInputElement>('[data-testid="input-chunk-tokens"]');
	const click = (control: HTMLButtonElement | null) => act(async () => {
		assert.ok(control?.isConnected);
		assert.equal(control.disabled, false);
		assert.notEqual(control.getAttribute("aria-disabled"), "true");
		control.click();
	});
	const chooseCapacity = async (capacityValue: number) => {
		await click(capacity());
		await click($<HTMLButtonElement>(`[data-testid="graph-import-concurrency-menu"] [role="menuitemradio"][value="${capacityValue}"]`));
	};
	const setChunk = (value: string) => act(async () => {
		const input = chunk()!;
		assert.equal(input.disabled, false);
		input.focus();
		Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		input.dispatchEvent(new dom.window.Event("focusout", { bubbles: true }));
	});
	const savedGraph = (i: number, graph: GraphSettings) =>
		act(async () => { saves[i]!.resolve(Response.json({ settings: { version: 1, graph, general: { uiLanguage: "en" } } })); });
	const refused = (i: number) =>
		act(async () => { saves[i]!.resolve(Response.json({ error: "Synthetic graph save refused" }, { status: 503 })); });
	return { rendering, capacity, chunk, click, chooseCapacity, setChunk, saves, savedGraph, refused,
		reads: () => reads, selectedRendering: () => rendering()?.getAttribute("aria-checked"),
		errors: () => Array.from(dom.document.querySelectorAll('[role="alert"]')).map(n => n.textContent).join(" "),
	};
}

for (const phase of ["settled", "overlapping", "refused", "unset-default"] as const) test(
	`independent Graph display and capacity edits preserve the accepted record: ${phase}`, async t => {
	const f = await mount(t);
	assert.equal(f.selectedRendering(), "true");
	await f.click(f.rendering());
	assert.deepEqual(f.saves.map(s => s.payload), [{ ...old, rendering: false }]);
	const firstAck = phase === "settled" ? { ...old, rendering: false } : { ...old, rendering: false, extractionChunkTokens: 5200 };
	if (phase === "settled") await f.savedGraph(0, firstAck);
	const pick = phase === "unset-default" ? FACTORY_SETTINGS.graph.importConcurrency : 2;
	await f.chooseCapacity(pick);
	if (phase !== "settled") {
		assert.equal(f.saves.length, 1, "existing queue holds the second write, not its click");
		if (phase === "refused") await f.refused(0);
		else await f.savedGraph(0, firstAck);
	}
	assert.equal(f.saves.length, 2, "one request per intentional edit");
	assert.equal(f.selectedRendering(), phase === "refused" ? "true" : "false");
	assert.equal(f.chunk()?.value, String((phase === "refused" ? old : firstAck).extractionChunkTokens));
	// Delay the queued import acknowledgement too; the first canonical display
	// value stays visible while the second preference alone awaits approval.
	const expected = { ...(phase === "refused" ? old : firstAck) };
	if (phase === "unset-default") delete expected.importConcurrency;
	else expected.importConcurrency = 2;
	await f.savedGraph(1, f.saves[1]!.payload);
	assert.deepEqual(f.saves.map(s => s.payload), [{ ...old, rendering: false }, expected]);
	assert.equal(f.selectedRendering(), phase === "refused" ? "true" : "false");
	assert.match(f.capacity()?.textContent ?? "", new RegExp(`^${pick}\\b`));
	assert.doesNotMatch(f.errors(), /Synthetic graph save refused/, "latest successful edit keeps existing feedback semantics");
	assert.equal(f.reads(), 1);
});

test("typing the prior Graph chunk value while a newer value is held remains an explicit edit", async t => {
	const f = await mount(t);
	await f.setChunk("6000");
	await f.setChunk("5000");
	assert.deepEqual(f.saves.map(s => s.payload), [{ ...old, extractionChunkTokens: 6000 }]);
	await f.savedGraph(0, { ...old, extractionChunkTokens: 6000 });
	assert.equal(f.saves.length, 2);
	await f.savedGraph(1, f.saves[1]!.payload);
	assert.deepEqual(f.saves.map(s => s.payload), [{ ...old, extractionChunkTokens: 6000 }, old]);
	assert.equal(f.chunk()?.value, "5000");
	assert.equal(f.reads(), 1);
});

test("a held capacity receipt cannot be reverted by the later display toggle", async t => {
	const f = await mount(t);
	await f.chooseCapacity(2);
	await f.click(f.rendering());
	assert.deepEqual(f.saves.map(s => s.payload), [{ ...old, importConcurrency: 2 }]);
	await f.savedGraph(0, { ...old, importConcurrency: 2 });
	assert.equal(f.saves.length, 2);
	await f.savedGraph(1, f.saves[1]!.payload);
	assert.deepEqual(f.saves.map(s => s.payload), [{ ...old, importConcurrency: 2 }, { ...old, importConcurrency: 2, rendering: false }]);
	assert.equal(f.selectedRendering(), "false");
	assert.match(f.capacity()?.textContent ?? "", /^2\b/);
	assert.equal(f.reads(), 1);
});
