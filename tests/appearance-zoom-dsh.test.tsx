import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { DEFAULT_THEME, type AppearanceSettings, type UserSettings } from "../src/core/index.ts";
import { installModalDom } from "./modal-dom.ts";

interface PendingPut {
	body: unknown;
	resolve: (response: Response) => void;
}

async function mountDsh(t: TestContext, initialAppearance: AppearanceSettings) {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="host"></main></body></html>');
	Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
	const puts: PendingPut[] = [];
	const globals = {
		React,
		window: dom.window,
		self: dom.window,
		document: dom.document,
		Element: dom.window.Element,
		HTMLElement: dom.window.HTMLElement,
		Node: dom.window.Node,
		Event: dom.window.Event,
		CustomEvent: dom.window.CustomEvent,
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "PUT") {
				assert.equal(String(url), "/api/settings/appearance");
				return new Promise<Response>(resolve => puts.push({ body: JSON.parse(String(init.body ?? "null")), resolve }));
			}
			if (String(url) === "/api/settings") {
				const record: UserSettings = { version: 1, appearance: initialAppearance, general: { uiLanguage: "zh" } };
				return Response.json({ settings: record });
			}
			return Response.json({});
		},
	};
	const savedGlobals = new Map(Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
	Object.assign(globalThis, globals);
	const restoreModal = installModalDom(dom);
	const previousPrefix = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	const { createRoot } = await import("react-dom/client");
	const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
	const { AppearanceProvider, PROSE_ZOOM_DEBOUNCE_MS, useAppearance } = await import("../components/settings/appearance.tsx");
	const { SettingsDialogProvider, useSettingsDialog } = await import("../components/settings/settings-dialog.tsx");
	const { LanguageProvider } = await import("../components/ui-language.tsx");
	if (previousPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
	else process.env.LH_RELEASE_PREFIX = previousPrefix;

	let appearanceApi!: ReturnType<typeof useAppearance>;
	let settingsApi!: ReturnType<typeof useSettingsDialog>;
	function Probe() {
		appearanceApi = useAppearance();
		settingsApi = useSettingsDialog();
		return null;
	}
	const root = createRoot(dom.document.getElementById("host")!);
	t.after(async () => {
		try {
			await act(async () => root.unmount());
			await new Promise<void>(done => setTimeout(done, 10));
		} finally {
			restoreModal();
			for (const [name, descriptor] of savedGlobals) {
				if (descriptor) Object.defineProperty(globalThis, name, descriptor);
				else Reflect.deleteProperty(globalThis, name);
			}
		}
	});
	await act(async () => {
		root.render(
			<LanguageProvider initial="zh">
				<InteractionLayersProvider>
					<AppearanceProvider skipCatalog initialAppearance={initialAppearance} initialTheme={DEFAULT_THEME}>
						<SettingsDialogProvider><Probe /></SettingsDialogProvider>
					</AppearanceProvider>
				</InteractionLayersProvider>
			</LanguageProvider>,
		);
	});
	const $ = <E extends HTMLElement>(selector: string) => dom.document.querySelector<E>(selector);
	return {
		puts,
		proseCss: () => dom.document.documentElement.style.getPropertyValue("--lh-prose-size"),
		adjust: (steps: number) => act(async () => appearanceApi.adjustProseFontSize(steps)),
		openSettings: (section = "defaults") => act(async () => settingsApi.open(section)),
		click: (selector: string) => act(async () => {
			const el = $<HTMLButtonElement>(selector);
			assert.ok(el, `missing ${selector}`);
			el.click();
		}),
		ack: (index: number, appearance: AppearanceSettings) => act(async () => {
			puts[index]!.resolve(Response.json({ settings: { version: 1, general: { uiLanguage: "zh" }, appearance } }));
			await new Promise<void>(done => setTimeout(done, 15));
		}),
		flushTimers: () => act(async () => {
			await new Promise<void>(done => setTimeout(done, PROSE_ZOOM_DEBOUNCE_MS + 40));
		}),
		$,
	};
}

test("DSH reset-size cancels pending zoom debounce and removes proseFontSize without clobbering theme", async t => {
	const f = await mountDsh(t, { theme: "default", proseFontSize: 20, questionFontSize: 22 });
	await f.openSettings("defaults");
	await f.adjust(4);
	assert.equal(f.proseCss(), "24px");
	await f.click('[data-testid="reset-size"]');
	assert.equal(f.puts.length, 1);
	assert.deepEqual(f.puts[0]!.body, { theme: "default" });
	await f.ack(0, { theme: "default" });
	await f.flushTimers();
	assert.equal(f.puts.length, 1, "pending zoom timer was cancelled by reset");
	assert.equal(f.proseCss(), "16px");
});

test("DSH classroom answerFontSize save preserves concurrent zoom preview and merges cleanly", async t => {
	const f = await mountDsh(t, { theme: "default", proseFontSize: 16, classroom: { readingLineHeight: 1.5 } });
	await f.openSettings("classroom");
	await f.adjust(4);
	assert.equal(f.proseCss(), "20px");
	const input = f.$<HTMLInputElement>('[data-testid="classroom-answerFontSize"]');
	assert.ok(input);
	await act(async () => {
		input.focus();
		Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, "14");
		input.dispatchEvent(new Event("input", { bubbles: true }));
		input.dispatchEvent(new Event("focusout", { bubbles: true }));
	});
	assert.equal(f.puts.length, 1);
	assert.deepEqual(f.puts[0]!.body, {
		theme: "default",
		proseFontSize: 16,
		classroom: { readingLineHeight: 1.5, answerFontSize: 14 },
	});
	await f.ack(0, f.puts[0]!.body as AppearanceSettings);
	assert.equal(f.proseCss(), "20px", "classroom save does not drop active zoom preview");
	await f.flushTimers();
	assert.equal(f.puts.length, 2);
	assert.deepEqual(f.puts[1]!.body, {
		theme: "default",
		proseFontSize: 20,
		classroom: { readingLineHeight: 1.5, answerFontSize: 14 },
	});
	await f.ack(1, f.puts[1]!.body as AppearanceSettings);
	assert.equal(f.proseCss(), "20px");
});
