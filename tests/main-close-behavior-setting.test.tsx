/** Windows Main close-behavior General settings row: fake preload bridge, no Electron or real data. */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import { installModalDom } from "./modal-dom.ts";
import {
	MainCloseBehaviorSetting,
	type MainCloseBehavior,
} from "../components/settings/close-behavior-setting.tsx";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	CustomEvent: dom.window.CustomEvent,
	Event: dom.window.Event,
});
const restoreModalDom = installModalDom(dom);
after(restoreModalDom);

const originalFetch = globalThis.fetch;
const originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
const roots: { root: Root; host: HTMLElement }[] = [];

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

function q(host: ParentNode, id: string) {
	return host.querySelector<HTMLElement>(`[data-testid='${id}']`);
}

function radio(host: ParentNode, value: MainCloseBehavior) {
	return q(host, `main-close-behavior-${value}`) as HTMLButtonElement | null;
}

function setVisibility(state: "visible" | "hidden") {
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		get: () => state,
	});
}

async function mount(element: React.ReactElement) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	roots.push({ root, host });
	await act(async () => {
		root.render(<InteractionLayersProvider>{element}</InteractionLayersProvider>);
	});
	return host;
}

async function click(element: HTMLElement | null) {
	assert.ok(element, "missing click target");
	await act(async () => { element.click(); });
}

function installBridge(
	getImpl: () => Promise<MainCloseBehavior>,
	setImpl: (value: MainCloseBehavior) => Promise<void> = async () => {},
) {
	const getCalls: number[] = [];
	const setCalls: MainCloseBehavior[] = [];
	window.lh = {
		expandWindow() {},
		mainCloseBehavior: {
			get: () => {
				getCalls.push(getCalls.length + 1);
				return getImpl();
			},
			set: (value: MainCloseBehavior) => {
				setCalls.push(value);
				return setImpl(value);
			},
		},
	};
	return { getCalls, setCalls };
}

afterEach(async () => {
	for (const { root, host } of roots.splice(0)) {
		await act(async () => { root.unmount(); });
		host.remove();
	}
	await new Promise(resolve => setTimeout(resolve, 5));
	delete window.lh;
	globalThis.fetch = originalFetch;
	if (originalVisibilityDescriptor) {
		Object.defineProperty(document, "visibilityState", originalVisibilityDescriptor);
	} else {
		Reflect.deleteProperty(document, "visibilityState");
	}
});

describe("MainCloseBehaviorSetting visibility", () => {
	it("renders nothing in SSR and when window.lh.mainCloseBehavior is absent or incomplete", async () => {
		const html = renderToStaticMarkup(
			<InteractionLayersProvider>
				<LanguageProvider initial="zh"><MainCloseBehaviorSetting /></LanguageProvider>
			</InteractionLayersProvider>,
		);
		assert.equal(html, "");

		const empty = await mount(<LanguageProvider initial="zh"><MainCloseBehaviorSetting /></LanguageProvider>);
		assert.equal(q(empty, "row-main-close-behavior"), null);

		window.lh = { expandWindow() {} };
		const noTray = await mount(<LanguageProvider initial="zh"><MainCloseBehaviorSetting /></LanguageProvider>);
		assert.equal(q(noTray, "row-main-close-behavior"), null);

		let called = 0;
		window.lh = {
			expandWindow() {},
			mainCloseBehavior: {
				get: async () => { called++; return "ask"; },
			} as unknown as NonNullable<typeof window.lh>["mainCloseBehavior"],
		};
		const partial = await mount(<LanguageProvider initial="zh"><MainCloseBehaviorSetting /></LanguageProvider>);
		assert.equal(q(partial, "row-main-close-behavior"), null);
		assert.equal(called, 0);
	});

	it("SettingsDialogBody omits the row when dshWindows is false even if bridge exists", async () => {
		const oldPrefix = process.env.LH_RELEASE_PREFIX;
		delete process.env.LH_RELEASE_PREFIX;
		try {
			const b = installBridge(async () => "tray");
			globalThis.fetch = async () => Response.json({ settings: { version: 1, general: { autoUpdate: true } } });
			const { SettingsDialogBody } = await import(`../components/settings/settings-dialog.tsx?non-dsh=${Date.now()}`);
			const host = await mount(<SettingsDialogBody initialSection="general" onClose={() => {}} />);
			assert.ok(q(host, "section-general"));
			assert.equal(q(host, "row-main-close-behavior"), null);
			assert.deepEqual(b.getCalls, []);
			assert.deepEqual(b.setCalls, []);
		} finally {
			if (oldPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
			else process.env.LH_RELEASE_PREFIX = oldPrefix;
		}
	});

	it("SettingsDialogBody mounts the row inside General when dshWindows is true and bridge exists", () => {
		const script = `
import React, { act } from "react";
(globalThis).React = React;
(globalThis).IS_REACT_ACT_ENVIRONMENT = true;
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { createRoot } from "react-dom/client";
import { InteractionLayersProvider } from "./components/interaction-layers.tsx";
import { LanguageProvider } from "./components/ui-language.tsx";
import { installModalDom } from "./tests/modal-dom.ts";
const dom = parseHTML("<!doctype html><html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, CustomEvent: dom.window.CustomEvent, Event: dom.window.Event });
const restore = installModalDom(dom);
let getCalls = 0;
let setCalls = 0;
window.lh = { expandWindow() {}, mainCloseBehavior: { get: async () => { getCalls++; return "tray"; }, set: async () => { setCalls++; } } };
globalThis.fetch = async () => Response.json({ settings: { version: 1, general: { autoUpdate: true } } });
const { SettingsDialogBody } = await import("./components/settings/settings-dialog.tsx");
const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
try {
	await act(async () => {
		root.render(React.createElement(InteractionLayersProvider, null, React.createElement(LanguageProvider, { initial: "zh" }, React.createElement(SettingsDialogBody, { initialSection: "general", onClose() {} }))));
	});
	assert.ok(host.querySelector("[data-testid='row-main-close-behavior']"));
	assert.equal(host.querySelector("[data-testid='main-close-behavior-tray']").getAttribute("aria-checked"), "true");
	assert.equal(getCalls, 1);
	assert.equal(setCalls, 0);
} finally {
	await act(async () => { root.unmount(); });
	host.remove();
	restore();
}
`;
		const loaderArgs = process.execArgv.filter(arg => arg !== "--test" && !arg.startsWith("--test-"));
		execFileSync(process.execPath, [...loaderArgs, "--input-type=module", "-e", script], {
			cwd: process.cwd(),
			env: { ...process.env, LH_RELEASE_PREFIX: "dsh-" },
			stdio: "pipe",
			timeout: 20000,
		});
	});
});

describe("MainCloseBehaviorSetting loading, errors, and localization", () => {
	it("disables controls while reading, never writes on initial read, and normalizes invalid values to ask", async () => {
		const first = deferred<MainCloseBehavior>();
		const b = installBridge(() => first.promise);
		const host = await mount(<LanguageProvider initial="zh"><MainCloseBehaviorSetting /></LanguageProvider>);

		assert.ok(q(host, "main-close-behavior-status"));
		for (const option of ["ask", "exit", "tray"] as const) {
			const btn = radio(host, option)!;
			assert.equal(btn.disabled, true);
			assert.equal(btn.getAttribute("aria-checked"), "false");
		}
		assert.deepEqual(b.setCalls, []);

		await act(async () => { first.resolve("corrupted" as unknown as MainCloseBehavior); });
		assert.equal(q(host, "main-close-behavior-status"), null);
		assert.equal(radio(host, "ask")!.disabled, false);
		assert.equal(radio(host, "ask")!.getAttribute("aria-checked"), "true");
		assert.equal(radio(host, "exit")!.getAttribute("aria-checked"), "false");
		assert.equal(radio(host, "tray")!.getAttribute("aria-checked"), "false");
		assert.deepEqual(b.setCalls, []);
	});

	it("keeps controls disabled on read failure and recovers on retry", async () => {
		let attempt = 0;
		const b = installBridge(async () => {
			if (++attempt === 1) throw new Error("read failed");
			return "tray";
		});
		const host = await mount(<LanguageProvider initial="zh"><MainCloseBehaviorSetting /></LanguageProvider>);

		assert.equal(q(host, "main-close-behavior-error")!.textContent, "未能读取关闭行为设置，请重试。");
		for (const option of ["ask", "exit", "tray"] as const) {
			assert.equal(radio(host, option)!.disabled, true);
			assert.equal(radio(host, option)!.getAttribute("aria-checked"), "false");
		}

		await click(q(host, "main-close-behavior-retry"));
		assert.equal(q(host, "main-close-behavior-error"), null);
		assert.equal(radio(host, "tray")!.disabled, false);
		assert.equal(radio(host, "tray")!.getAttribute("aria-checked"), "true");
		assert.equal(b.getCalls.length, 2);
		assert.deepEqual(b.setCalls, []);
	});

	it("keeps last confirmed value on write failure and allows retry or choosing another option", async () => {
		const pending = deferred<void>();
		let setAttempt = 0;
		const b = installBridge(
			async () => "ask",
			async value => {
				setAttempt++;
				if (setAttempt === 1) return pending.promise;
				if (setAttempt === 2) throw new Error("disk full");
				assert.equal(value, "exit");
			},
		);
		const host = await mount(<LanguageProvider initial="zh"><MainCloseBehaviorSetting /></LanguageProvider>);

		await click(radio(host, "exit"));
		assert.equal(radio(host, "ask")!.getAttribute("aria-checked"), "true");
		assert.equal(radio(host, "exit")!.getAttribute("aria-checked"), "false");
		assert.equal(radio(host, "exit")!.disabled, true);
		assert.ok(q(host, "main-close-behavior-status"));

		await act(async () => { pending.reject(new Error("write failed")); });
		assert.equal(q(host, "main-close-behavior-error")!.textContent, "未能保存，请重试。");
		assert.equal(radio(host, "ask")!.getAttribute("aria-checked"), "true");
		assert.equal(radio(host, "exit")!.disabled, false);

		// First retry also fails; alert stays visible with confirmed value intact.
		await click(q(host, "main-close-behavior-retry"));
		assert.equal(q(host, "main-close-behavior-error")!.textContent, "未能保存，请重试。");
		assert.equal(radio(host, "ask")!.getAttribute("aria-checked"), "true");

		// Second retry succeeds and updates the selected radio.
		await click(q(host, "main-close-behavior-retry"));
		assert.equal(q(host, "main-close-behavior-error"), null);
		assert.equal(radio(host, "exit")!.getAttribute("aria-checked"), "true");
		assert.deepEqual(b.setCalls, ["exit", "exit", "exit"]);
	});

	it("renders localized English labels, options, and error messages", async () => {
		installBridge(async () => { throw new Error("fail"); });
		const host = await mount(<LanguageProvider initial="en"><MainCloseBehaviorSetting /></LanguageProvider>);

		assert.match(host.textContent!, /When closing the main window/);
		assert.equal(radio(host, "ask")!.textContent, "Ask every time");
		assert.equal(radio(host, "exit")!.textContent, "Exit completely");
		assert.equal(radio(host, "tray")!.textContent, "Minimize to tray");
		assert.equal(q(host, "main-close-behavior-error")!.textContent, "Could not load close behavior. Try again.");
		assert.equal(q(host, "main-close-behavior-retry")!.textContent, "Reload settings");
	});
});

describe("MainCloseBehaviorSetting race protection and restore sync", () => {
	it("ignores stale reads resolving after a newer restore read or after a write", async () => {
		const reads = [deferred<MainCloseBehavior>(), deferred<MainCloseBehavior>(), deferred<MainCloseBehavior>()];
		let readIdx = 0;
		const b = installBridge(() => reads[readIdx++]!.promise);
		const host = await mount(<LanguageProvider initial="zh"><MainCloseBehaviorSetting /></LanguageProvider>);

		// Window restore triggers read #2 while read #1 is still in flight.
		await act(async () => { window.dispatchEvent(new dom.window.Event("focus")); });
		assert.equal(b.getCalls.length, 2);

		await act(async () => { reads[1]!.resolve("tray"); });
		assert.equal(radio(host, "tray")!.getAttribute("aria-checked"), "true");

		// Delayed read #1 resolves with "ask" — must not overwrite "tray".
		await act(async () => { reads[0]!.resolve("ask"); });
		assert.equal(radio(host, "tray")!.getAttribute("aria-checked"), "true");

		// Start read #3, then write "exit" before read #3 settles.
		await act(async () => { window.dispatchEvent(new dom.window.Event("focus")); });
		await click(radio(host, "exit"));
		assert.equal(radio(host, "exit")!.getAttribute("aria-checked"), "true");

		await act(async () => { reads[2]!.resolve("ask"); });
		assert.equal(radio(host, "exit")!.getAttribute("aria-checked"), "true");
		assert.deepEqual(b.setCalls, ["exit"]);
	});

	it("syncs with native preference changes on focus and visible visibilitychange, ignores hidden and skips while saving", async () => {
		let stored: MainCloseBehavior = "ask";
		const savePending = deferred<void>();
		let holdSave = false;
		const b = installBridge(
			async () => stored,
			async value => {
				if (holdSave) return savePending.promise;
				stored = value;
			},
		);
		const host = await mount(<LanguageProvider initial="zh"><MainCloseBehaviorSetting /></LanguageProvider>);
		assert.equal(radio(host, "ask")!.getAttribute("aria-checked"), "true");
		assert.equal(b.getCalls.length, 1);

		// Hidden visibilitychange must not poll.
		setVisibility("hidden");
		await act(async () => { document.dispatchEvent(new dom.window.Event("visibilitychange")); });
		assert.equal(b.getCalls.length, 1);

		// Visible visibilitychange syncs native change to "tray".
		stored = "tray";
		setVisibility("visible");
		await act(async () => { document.dispatchEvent(new dom.window.Event("visibilitychange")); });
		assert.equal(radio(host, "tray")!.getAttribute("aria-checked"), "true");
		assert.equal(b.getCalls.length, 2);

		// Passive focus during an in-flight save must not start a competing get().
		holdSave = true;
		await click(radio(host, "exit"));
		const readsBeforeFocus = b.getCalls.length;
		await act(async () => { window.dispatchEvent(new dom.window.Event("focus")); });
		assert.equal(b.getCalls.length, readsBeforeFocus);
		await act(async () => { stored = "exit"; savePending.resolve(); });
		assert.equal(radio(host, "exit")!.getAttribute("aria-checked"), "true");
	});

	it("preserves write error on focus when stored value is unchanged, clears it when native value changed", async () => {
		let stored: MainCloseBehavior = "ask";
		installBridge(
			async () => stored,
			async () => { throw new Error("failed"); },
		);
		const host = await mount(<LanguageProvider initial="zh"><MainCloseBehaviorSetting /></LanguageProvider>);

		await click(radio(host, "tray"));
		assert.ok(q(host, "main-close-behavior-error"));

		// Stored is still "ask" — focus must not wipe the actionable write error.
		await act(async () => { window.dispatchEvent(new dom.window.Event("focus")); });
		assert.ok(q(host, "main-close-behavior-error"));
		assert.equal(radio(host, "ask")!.getAttribute("aria-checked"), "true");

		// Native close dialog saved "tray" — focus syncs UI and clears the stale error.
		stored = "tray";
		await act(async () => { window.dispatchEvent(new dom.window.Event("focus")); });
		assert.equal(q(host, "main-close-behavior-error"), null);
		assert.equal(radio(host, "tray")!.getAttribute("aria-checked"), "true");
	});

	it("handles React StrictMode double-mount cleanly without writing or applying discarded reads", async () => {
		const reads = [deferred<MainCloseBehavior>(), deferred<MainCloseBehavior>()];
		let idx = 0;
		const b = installBridge(() => reads[idx++]!.promise);
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		roots.push({ root, host });
		await act(async () => {
			root.render(
				<React.StrictMode>
					<InteractionLayersProvider>
						<LanguageProvider initial="zh"><MainCloseBehaviorSetting /></LanguageProvider>
					</InteractionLayersProvider>
				</React.StrictMode>,
			);
		});
		assert.equal(b.getCalls.length, 2);
		await act(async () => { reads[1]!.resolve("tray"); });
		await act(async () => { reads[0]!.resolve("exit"); });
		assert.equal(radio(host, "tray")!.getAttribute("aria-checked"), "true");
		assert.deepEqual(b.setCalls, []);
	});
});
