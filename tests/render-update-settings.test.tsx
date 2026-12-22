/** Update UI with a fake preload bridge: no Electron, network or updates. */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { describe, it, after, afterEach } from "node:test";
import { readFileSync } from "node:fs";
import { renderWithInteractionLayers as renderToStaticMarkup } from "./interaction-layer-render.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { installModalDom } from "./modal-dom.ts";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { UpdateSettings, offerHint, updateStatusText, MANUAL_UPDATE_HINT, AUTO_UPDATE_HINT, type UpdateState } from "../components/settings/update-settings.tsx";
import UpdateBanner from "../components/update-banner.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import { updatePrompt } from "../components/settings/update-diagnostics.ts";
import { SettingsDialogBody, SettingsDialogProvider } from "../components/settings/settings-dialog.tsx";
import nextConfig from "../next.config.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement, CustomEvent: dom.window.CustomEvent });
const restoreModalDom = installModalDom(dom);
after(restoreModalDom);
const originalFetch = globalThis.fetch;
const roots: { root: Root; host: HTMLElement }[] = [];
const state = (over: Partial<UpdateState> = {}): UpdateState => ({ status: "idle", version: null, revision: 0, ...over });
const props = { autoUpdate: true, onAutoUpdateChange: () => {}, version: "0.3.7", homepage: "https://github.com/amosblomqvist/learnharness" };
const q = (host: ParentNode, id: string) => host.querySelector<HTMLElement>(`[data-testid='${id}']`);

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

function bridge(initial = state(), snapshot = Promise.resolve(initial)) {
	const listeners = new Set<(value: UpdateState) => void>();
	const calls = { check: 0, install: 0, get: 0 };
	let onOpen: ((section: string) => void) | null = null;
	let checkFailure: Error | null = null;
	window.lh = {
		expandWindow() {},
		getUpdateState: () => { calls.get++; return snapshot; },
		onUpdateStatus: cb => { listeners.add(cb); return () => { listeners.delete(cb); }; },
		checkForUpdates: async () => { calls.check++; if (checkFailure) throw checkFailure; },
		installUpdate: () => { calls.install++; },
		onOpenSettings: cb => { onOpen = cb; return () => { onOpen = null; }; },
	};
	return {
		calls, listeners,
		failCheck: () => { checkFailure = new Error("sensitive raw diagnostics"); },
		push: async (value: UpdateState) => { await act(async () => { for (const listener of listeners) listener(value); }); },
		open: async () => { await act(async () => onOpen?.("general")); },
	};
}

async function mount(element: React.ReactElement) {
	const host = document.createElement("div"); document.body.append(host);
	const root = createRoot(host); roots.push({ root, host });
	await act(async () => { root.render(<InteractionLayersProvider>{element}</InteractionLayersProvider>); });
	return host;
}

async function click(element: HTMLElement | null) {
	assert.ok(element, "missing click target");
	await act(async () => { element.click(); });
}

afterEach(async () => {
	for (const { root, host } of roots.splice(0)) {
		await act(async () => { root.unmount(); }); host.remove();
	}
	// FocusScope's delayed cleanup still needs the installed fixture DOM.
	await new Promise(resolve => setTimeout(resolve, 5));
	delete window.lh;
	globalThis.fetch = originalFetch;
});

describe("version and contextual copy", () => {
	it("build metadata comes from package.json and exposes only public version/homepage values", () => {
		const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		assert.deepEqual(nextConfig.env, { LH_VERSION: pkg.version, LH_HOMEPAGE: pkg.homepage });
	});

	it("never claims live/latest information and keeps updater errors generic", () => {
		assert.equal(updateStatusText(null), null);
		assert.equal(updateStatusText(state()), null);
		assert.equal(updateStatusText(state({ status: "disabled" })), null);
		assert.equal(updateStatusText(state({ status: "checking" })), "Checking for updates…");
		assert.equal(updateStatusText(state({ status: "downloading", version: "0.3.8" })), "Downloading version 0.3.8…");
		assert.equal(updateStatusText(state({ status: "up-to-date" })), "No newer version was found at the last check.");
		assert.equal(updateStatusText(state({ status: "downloaded", version: "0.3.8" })), "Version 0.3.8 is ready. It will install when you quit the app.");
		assert.equal(updateStatusText(state({ status: "error" })), "Couldn’t check for updates. Try again later.");
		assert.equal(updateStatusText(state({ status: "downloading" })), "Downloading an update…");
		assert.equal(updateStatusText(state({ status: "downloaded" })), "An update is ready. It will install when you quit the app.");
	});
});

describe("General update rows", () => {
	it("browser/SSR shows version and installed-version release notes, without inactive controls or claims", () => {
		const html = renderToStaticMarkup(<UpdateSettings {...props} />);
		assert.ok(html.includes("Version 0.3.7"));
		assert.ok(html.includes(`${props.homepage}/releases/tag/v0.3.7`));
		assert.ok(!html.includes("update-check")); assert.ok(!html.includes("row-auto-update"));
		assert.ok(!html.includes(MANUAL_UPDATE_HINT)); assert.ok(!html.includes("update-status"));
	});

	it("unpackaged/unavailable updater shows the version-only surface", async () => {
		const b = bridge(state({ status: "disabled" })); const host = await mount(<UpdateSettings {...props} />);
		assert.ok(q(host, "row-version")); assert.equal(q(host, "update-check"), null);
		assert.equal(q(host, "row-auto-update"), null); assert.equal(b.calls.check, 0);
	});

	it("idle shows two rows and clear consequences; opening Settings never checks", async () => {
		const b = bridge(); const seen: boolean[] = [];
		const host = await mount(<UpdateSettings {...props} onAutoUpdateChange={value => seen.push(value)} />);
		assert.deepEqual([...host.children].map(el => el.getAttribute("data-testid")), ["row-version", "row-auto-update"]);
		assert.ok(q(host, "row-version")!.contains(q(host, "update-check")));
		assert.ok(host.textContent!.includes(MANUAL_UPDATE_HINT)); assert.ok(host.textContent!.includes(AUTO_UPDATE_HINT));
		assert.equal(q(host, "update-status"), null); assert.equal(b.calls.check, 0);
		await click(q(host, "toggle-auto-update")); assert.deepEqual(seen, [false]);
		await click(q(host, "update-check")); assert.equal(b.calls.check, 1);
	});

	it("manual check remains available while automatic checks are OFF", async () => {
		const b = bridge(); const host = await mount(<UpdateSettings {...props} autoUpdate={false} />);
		assert.equal(q(host, "toggle-auto-update")!.getAttribute("aria-checked"), "false");
		await click(q(host, "update-check")); assert.equal(b.calls.check, 1);
	});

	it("checking/downloading shows context and disables only the UI button; ready offers Restart", async () => {
		const b = bridge(); const host = await mount(<UpdateSettings {...props} />);
		await b.push(state({ status: "checking", revision: 1 }));
		assert.equal((q(host, "update-check") as HTMLButtonElement).disabled, true);
		assert.equal(q(host, "update-check")!.getAttribute("aria-busy"), "true");
		assert.equal(q(host, "update-status")!.textContent, "Checking for updates…");
		await b.push(state({ status: "downloading", version: "0.3.8", revision: 2 }));
		assert.equal(q(host, "update-status")!.textContent, "Downloading version 0.3.8…");
		const downloading = state({ status: "downloading", version: "1.0.0", revision: 3,
			progress: { transferred: 155 * 1048576, total: 369 * 1048576 } });
		await b.push(downloading);
		assert.equal(q(host, "update-status")!.textContent, "Downloading version 1.0.0 · 42% (155 / 369 MiB)");
		assert.equal(updateStatusText(downloading, true), "正在下载 1.0.0 · 42%（155 / 369 MiB）");
		assert.equal(updateStatusText({ ...downloading, progress: { transferred: 1048576, total: null } }, true), "正在下载 1.0.0 · 1 MiB");
		assert.equal((q(host, "update-check") as HTMLButtonElement).disabled, true);
		await b.push(state({ status: "downloaded", version: "0.3.8", revision: 3 }));
		assert.equal(q(host, "update-check"), null); assert.ok(q(host, "update-status")!.textContent!.includes("quit the app"));
		await click(q(host, "update-restart")); assert.equal(b.calls.install, 1);
	});

	it("up-to-date and failure statuses allow another manual check", async () => {
		const b = bridge(); const host = await mount(<UpdateSettings {...props} />);
		await b.push(state({ status: "up-to-date", revision: 1 }));
		assert.equal(q(host, "update-status")!.textContent, "No newer version was found at the last check.");
		await b.push(state({ status: "error", revision: 2 }));
		assert.equal((q(host, "update-check") as HTMLButtonElement).disabled, false);
		assert.equal(q(host, "update-status")!.textContent, "Couldn’t check for updates. Try again later.");
		await click(q(host, "update-check")); assert.equal(b.calls.check, 1);
	});

	it("bridge command rejection is handled without exposing raw diagnostics", async () => {
		const b = bridge(); b.failCheck(); const host = await mount(<UpdateSettings {...props} />);
		await click(q(host, "update-check"));
		assert.equal(q(host, "update-status")!.textContent, "Couldn’t check for updates. Try again later.");
		assert.ok(!host.textContent!.includes("sensitive"));
	});

	it("late Settings and banner subscribers recover the staged update without an event", async () => {
		const b = bridge(state({ status: "downloaded", version: "0.3.8", revision: 5 }));
		const host = await mount(<><UpdateSettings {...props} /><UpdateBanner /></>);
		assert.ok(q(host, "update-restart")); assert.ok(q(host, "update-banner"));
		assert.ok(q(host, "update-banner")!.textContent!.includes("0.3.8"));
		await click(q(host, "update-banner")!.querySelector("button")); assert.equal(b.calls.install, 1);
		assert.equal(b.calls.check, 0);
	});

	for (const version of ["0.3.8", null]) {
		it(`dismisses ${version ?? "an unnamed update"} without installing, keeps Settings available, and shows a new version`, async () => {
			const b = bridge(state({ status: "downloaded", version, revision: 1 }));
			const host = await mount(<><UpdateSettings {...props} /><UpdateBanner /></>);
			const dismiss = host.querySelector<HTMLElement>("[aria-label='Dismiss update notification']");
			await click(dismiss);
			assert.equal(q(host, "update-banner"), null);
			assert.equal(b.calls.install, 0, "dismiss must not restart or install");
			assert.equal(b.calls.check, 0, "dismiss must not check for updates");

			await b.push(state({ status: "downloaded", version, revision: 2 }));
			assert.equal(q(host, "update-banner"), null, "repeated status must stay dismissed");
			await click(q(host, "update-restart"));
			assert.equal(b.calls.install, 1, "Settings still offers installation");

			await b.push(state({ status: "downloaded", version: "0.4.0", revision: 3 }));
			assert.ok(q(host, "update-banner")!.textContent!.includes("0.4.0"));
		});
	}

	it("dismissal survives status transitions but is forgotten when the banner remounts", async () => {
		const b = bridge(state({ status: "downloaded", version: "0.4.1", revision: 1 }));
		const host = await mount(<UpdateBanner />);
		await click(host.querySelector("[aria-label='Dismiss update notification']"));
		await b.push(state({ status: "checking", revision: 2 }));
		await b.push(state({ status: "downloaded", version: "0.4.1", revision: 3 }));
		assert.equal(q(host, "update-banner"), null, "the same staged version stays hidden");

		const { root } = roots.pop()!;
		await act(async () => { root.unmount(); });
		host.remove();
		assert.equal(b.listeners.size, 0);
		bridge(state({ status: "downloaded", version: "0.4.1", revision: 3 }));
		const reopened = await mount(<UpdateBanner />);
		assert.ok(q(reopened, "update-banner"), "dismissal is local state, not a persisted preference");
	});

	it("a delayed older snapshot cannot overwrite a newer push in Settings or the banner", async () => {
		const snapshot = deferred<UpdateState>(); const b = bridge(state(), snapshot.promise);
		const host = await mount(<><UpdateSettings {...props} /><UpdateBanner /></>);
		await b.push(state({ status: "downloaded", version: "0.3.8", revision: 4 }));
		await act(async () => { snapshot.resolve(state({ status: "checking", revision: 3 })); });
		assert.ok(q(host, "update-restart")); assert.ok(q(host, "update-banner"));
	});

	it("snapshot rejection cannot erase an already received event and late callbacks are unsubscribed", async () => {
		const snapshot = deferred<UpdateState>(); const b = bridge(state(), snapshot.promise);
		const host = await mount(<UpdateSettings {...props} />);
		await b.push(state({ status: "downloaded", version: "0.3.8", revision: 1 }));
		await act(async () => { snapshot.reject(new Error("IPC disconnected")); });
		assert.ok(q(host, "update-restart"));
		const { root } = roots.pop()!; await act(async () => { root.unmount(); }); host.remove();
		assert.equal(b.listeners.size, 0);
	});

	it("snapshot rejection without an event is handled with a generic message", async () => {
		const snapshot = deferred<UpdateState>(); bridge(state(), snapshot.promise);
		const host = await mount(<UpdateSettings {...props} />);
		await act(async () => { snapshot.reject(new Error("sensitive error")); });
		assert.equal(q(host, "update-status")!.textContent, "Couldn’t check for updates. Try again later.");
		assert.ok(!host.textContent!.includes("sensitive"));
	});
});

describe("Settings integration", () => {
	it("the toggle sends the complete General section and follows stored server truth", async () => {
		bridge();
		// A synthetic future sibling exercises the caller's section-preserving
		// contract without introducing a new product setting or changing its API.
		const record = { version: 1, general: { autoUpdate: true, futureSibling: "keep" } };
		const puts: unknown[] = [];
		globalThis.fetch = async (input, init) => {
			assert.equal(String(input), init?.method === "PUT" ? "/api/settings/general" : "/api/settings");
			if (init?.method === "PUT") {
				const body = JSON.parse(String(init.body)); puts.push(body);
				return Response.json({ settings: { ...record, general: body } });
			}
			return Response.json({ settings: record });
		};
		const host = await mount(<SettingsDialogBody initialSection="general" onClose={() => {}} />);
		await click(q(host, "toggle-auto-update"));
		assert.deepEqual(puts, [{ autoUpdate: false, futureSibling: "keep" }]);
		assert.equal(q(host, "toggle-auto-update")!.getAttribute("aria-checked"), "false");
	});

	it("the shell's navigation request opens General, but opening alone never checks", async () => {
		const b = bridge();
		globalThis.fetch = async () => Response.json({ settings: { version: 1 } });
		const host = await mount(<SettingsDialogProvider><span>app</span></SettingsDialogProvider>);
		assert.equal(q(document, "settings-dialog"), null);
		await b.open();
		assert.equal(q(document, "settings-nav-general")!.getAttribute("aria-current"), "true");
		assert.ok(q(document, "row-version")); assert.equal(b.calls.check, 0);
		assert.ok(host.textContent!.includes("app"));
	});
});

it("Main uses only its own bridge, shows build progress and guards duplicate clicks", async () => {
	const old = process.env.LH_DSH_MAIN_BUILD;
	const prefix = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	process.env.LH_DSH_MAIN_BUILD = "1111111111-20261217T061111111Z";
	try {
		const fixture = bridge(state({ status: "disabled" }));
		const calls: string[] = [];
		window.lh!.mainUpdate = async op => {
			calls.push(op);
			return { phase: op === "update" ? "build" : "idle", busy: op === "update", keep: false, previous: null, alpha: 2 };
		};
		const host = await mount(<UpdateSettings {...props} />);
		assert.deepEqual(calls, ["get"]);
		assert.match(q(host, "row-version")!.textContent!, /Main 0\.3\.7-alpha\.2/);
		assert.ok(q(host, "row-version")!.textContent!.includes(process.env.LH_DSH_MAIN_BUILD));
		const steps = host.querySelector<HTMLButtonElement>("button[aria-controls]")!;
		const instructions = document.getElementById(steps.getAttribute("aria-controls")!)!;
		assert.equal(steps.getAttribute("aria-expanded"), "false");
		assert.equal(instructions.hidden, true);
		await click(steps);
		assert.equal(instructions.hidden, false);
		assert.match(instructions.textContent!, /Git and npm/);
		await click(steps);
		assert.equal(instructions.hidden, true);
		assert.deepEqual(calls, ["get"]);
		const start = [...host.querySelectorAll("button")].find(el => el.textContent === "Check and update Main");
		assert.ok(start);
		await click(start);
		assert.ok(start.disabled && host.querySelector("progress"));
		assert.match(host.textContent ?? "", /4\/6 Building/);
		assert.deepEqual(calls, ["get", "update"]);
		assert.equal(fixture.calls.check, 0);
	} finally {
		if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
		else process.env.LH_RELEASE_PREFIX = prefix;
		if (old === undefined) delete process.env.LH_DSH_MAIN_BUILD;
		else process.env.LH_DSH_MAIN_BUILD = old;
	}
});

it("Main update polling re-enables controls unless a restart is required", async t => {
	const old = process.env.LH_DSH_MAIN_BUILD;
	process.env.LH_DSH_MAIN_BUILD = "1111111111-20261217T061111111Z";
	try {
		bridge(state({ status: "disabled" }));
		const outcomes = [
			["latest", /Up to date/],
			["unverified", /Current build kept/],
			["preview", /Local preview/],
			["error", /Failed\./],
			["ready", /Quit and reopen/],
		] as const;
		const previous = "2222222222-20261217T062222222Z";
		let updates = 0;
		window.lh!.mainUpdate = async op => {
			if (op === "update") {
				updates++;
				return { phase: "check", busy: true, keep: true, previous };
			}
			assert.equal(op, "get");
			return { phase: outcomes[updates - 1]?.[0] ?? "idle", busy: false, keep: true, previous };
		};
		const host = await mount(<UpdateSettings {...props} />);
		const buttons = [...host.querySelectorAll("button")];
		const start = buttons.find(el => el.textContent === "Check and update Main");
		const rollback = buttons.find(el => el.textContent?.startsWith("Roll back"));
		const keep = host.querySelector<HTMLInputElement>('input[aria-label="Keep previous build"]');
		assert.ok(start && rollback && keep);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		for (const [i, [phase, message]] of outcomes.entries()) {
			await click(start);
			assert.equal(updates, i + 1);
			assert.ok(host.querySelector("progress"));
			assert.ok(start.disabled && rollback.disabled && keep.disabled);
			await act(async () => { t.mock.timers.tick(800); });
			assert.match(host.textContent ?? "", message);
			assert.equal(host.querySelector("progress"), null);
			const locked = phase === "ready";
			assert.deepEqual([start.disabled, rollback.disabled, keep.disabled], [locked, locked, locked], phase);
		}
	} finally {
		t.mock.timers.reset();
		if (old === undefined) delete process.env.LH_DSH_MAIN_BUILD;
		else process.env.LH_DSH_MAIN_BUILD = old;
	}
});

describe("DSH update consent", () => {
	const notes = { version: "1.0.7", zh: ["从 PDF 开练", "复制题目与讲解", "多练薄弱点"], en: ["Practice from a PDF", "Copy an explanation", "Review weak topics"] };

	it("shows just the offered version in the banner and settings, with a separate link to the full notes", async () => {
		const offer = state({ requiresConfirmation: true, status: "available", version: notes.version, ticket: 5,
			highlights: notes, installedHighlights: { ...notes, version: props.version, zh: ["旧版亮点"] },
			quick: true, quickSize: 5 * 1048576 });
		const b = bridge(offer);
		const host = await mount(<LanguageProvider initial="zh"><UpdateSettings {...props} /><UpdateBanner /></LanguageProvider>);
		for (const id of ["row-version", "update-banner"]) {
			const parent = q(host, id)!;
			const items = q(parent, "release-highlights")!.querySelectorAll("[role=listitem]");
			assert.deepEqual(Array.from(items, item => item.textContent), notes.zh);
			assert.doesNotMatch(parent.textContent!, /旧版亮点/);
			assert.match(parent.textContent!, /轻量更新约 5 MiB/);
		}
		assert.ok(q(host, "release-notes")!.getAttribute("href")!.endsWith(notes.version));
		await click(q(host, "update-later"));
		assert.equal(q(host, "update-banner"), null);
		assert.ok(q(host, "release-highlights"));
		await b.push({ ...offer, version: "1.0.8", revision: 2 });
		assert.equal(q(host, "release-highlights"), null);
		await b.push({ ...offer, highlights: undefined, version: "1.0.9", revision: 3 });
		assert.equal(q(host, "release-highlights"), null);
		assert.ok(q(host, "update-download"));
		assert.equal(b.calls.check + b.calls.install, 0);
	});

	it("the one-time notice can be dismissed without hiding the installed copy in settings or starting a check", async () => {
		const idle = state({ requiresConfirmation: true, installedHighlights: notes });
		const b = bridge(idle);
		let claims = 0;
		window.lh!.takeUpdateHighlights = async () => ++claims === 1 ? notes : null;
		const host = await mount(<React.StrictMode><LanguageProvider initial="en">
			<UpdateSettings {...props} version={notes.version} /><UpdateBanner />
		</LanguageProvider></React.StrictMode>);
		const notice = q(host, "installed-highlights")!;
		assert.equal(claims, 1);
		assert.match(notice.textContent!, /Updated to 1\.0\.7/);
		assert.match(notice.textContent!, /Practice from a PDF/);
		assert.equal(q(host, "update-banner"), null);
		await b.push({ ...idle, status: "checking", revision: 1 });
		await b.push({ ...idle, status: "up-to-date", revision: 2 });
		await click(notice.querySelector("button"));
		assert.equal(q(host, "installed-highlights"), null);
		assert.ok(q(q(host, "row-version")!, "release-highlights"));
		assert.equal(claims, 1);
		assert.equal(b.calls.check + b.calls.install, 0);
	});

	it("a fresh install, failed receipt or ordinary desktop never creates a welcome banner", async () => {
		bridge(state({ requiresConfirmation: true }));
		window.lh!.takeUpdateHighlights = async () => null;
		assert.equal((await mount(<UpdateBanner />)).textContent, "");
		window.lh!.takeUpdateHighlights = async () => { throw new Error("no profile"); };
		assert.equal((await mount(<UpdateBanner />)).textContent, "");
		bridge(state({ status: "disabled" }));
		assert.equal((await mount(<UpdateBanner />)).textContent, "");
	});

	it("shows a lightweight download estimate, an explicit restart and a separate regular fallback", async () => {
		const light = state({ requiresConfirmation: true, version: "1.0.5", quick: true, quickSize: 9 * 1048576,
			ticket: 9, status: "available", fullSize: 326 * 1048576 });
		const b = bridge(light);
		const actions: number[] = [];
		window.lh!.downloadUpdate = async id => { actions.push(id!); };
		window.lh!.installUpdate = id => { actions.push(id!); };
		const host = await mount(<LanguageProvider initial="zh"><UpdateSettings {...props} /><UpdateBanner /></LanguageProvider>);
		assert.match(host.textContent!, /轻量更新约 9 MiB/);
		assert.match(q(host, "update-download")!.textContent!, /下载并准备/);
		await click(q(host, "update-download"));
		await b.push({ ...light, status: "downloading", preparing: true, revision: 1, ticket: 10 });
		assert.match(host.textContent!, /继续学习/);
		assert.equal(q(host, "update-restart"), null);
		await b.push({ ...light, status: "downloaded", revision: 2, ticket: 11 });
		assert.deepEqual(actions, [9]);
		assert.match(q(host, "update-restart")!.textContent!, /快速重启/);
		await click(q(host, "update-restart"));
		await b.push({ ...light, status: "downloaded", blocked: "busy", revision: 3, ticket: 12 });
		assert.match(host.textContent!, /任务结束/);
		assert.deepEqual(actions, [9, 11]);
		await b.push({ ...light, quick: false, fallback: "DSH_QUICK_LOCAL", revision: 4, ticket: 13 });
		assert.match(host.textContent!, /程序文件与当前版本不一致/);
		assert.match(q(host, "update-download")!.textContent!, /下载常规更新/);
		assert.ok(q(host, "copy-diagnostic"));
		assert.ok(q(host, "update-check"));
		assert.deepEqual(actions, [9, 11]);
	});

	it("explains the failure and copies public troubleshooting steps only on request", async t => {
		const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
		const writes: string[] = [];
		let refuse = false;
		Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
			clipboard: { async writeText(value: string) { writes.push(value); if (refuse) throw new Error("refused"); } },
		} });
		t.after(() => { if (original) Object.defineProperty(globalThis, "navigator", original); else Reflect.deleteProperty(globalThis, "navigator"); });
		const error = state({ requiresConfirmation: true, status: "error", failed: "check", errorCode: "ERR_PROXY_CONNECTION_FAILED" });
		const b = bridge(error);
		const host = await mount(<LanguageProvider initial="zh"><UpdateSettings {...props} version="1.0.3" /></LanguageProvider>);
		assert.match(q(host, "update-status")!.textContent!, /代理连接失败/);
		assert.equal(q(host, "release-notes")!.getAttribute("href"), "https://github.com/EricWang1358/learnharness/releases/latest");
		assert.match(q(host, "copy-diagnostic")!.textContent!, /复制排查提示词/);
		assert.equal(writes.length, 0);
		await click(q(host, "copy-diagnostic"));
		assert.equal(writes.length, 1);
		assert.match(writes[0]!, /Release 1\.0\.3/);
		assert.match(writes[0]!, /检查更新失败 · ERR_PROXY_CONNECTION_FAILED/);
		assert.match(writes[0]!, /releases\/latest\/download\/learnharness-dsh-win-x64\.yml/);
		assert.match(writes[0]!, /release-assets\.githubusercontent\.com/);
		assert.match(writes[0]!, /只读检查/);
		assert.equal(b.calls.check, 0);
		assert.match(q(host, "copy-diagnostic")!.textContent!, /已复制/);
		await b.push({ ...error, revision: 1, failed: "download", version: "1.0.4", errorCode: "ENOSPC" });
		assert.match(q(host, "update-status")!.textContent!, /磁盘空间不足/);
		refuse = true;
		await click(q(host, "copy-diagnostic"));
		const manual = host.querySelector("textarea")!;
		assert.equal(manual.defaultValue, writes[1]);
		assert.match(writes[1]!, /1\.0\.3 → 1\.0\.4/);
		assert.doesNotMatch(writes[1]!, /代理|清单|ERR_PROXY/);
		await b.push({ ...error, revision: 2, failed: "install", version: "1.0.4", errorCode: "DSH_INSTALLER_INVALID" });
		assert.equal(host.querySelector("textarea"), null);
		assert.match(q(host, "update-status")!.textContent!, /安装包未通过校验/);
		await click(q(host, "update-check"));
		assert.equal(b.calls.check, 1);
		await b.push(state({ requiresConfirmation: true, revision: 3, status: "checking" }));
		assert.equal(q(host, "copy-diagnostic"), null);
		assert.doesNotMatch(host.textContent!, /ENOSPC|未通过校验/);
	});

	it("does not guess a proxy outage or share an unrecognized code, private URL or path", () => {
		const failure = (errorCode?: string) => updateStatusText(state({ requiresConfirmation: true, status: "error", failed: "check", errorCode }), true)!;
		assert.match(failure("ERR_TIMED_OUT"), /超时.*若使用代理/);
		assert.match(failure("HTTP 429"), /限流/);
		assert.match(failure("HTTP 503"), /服务或网关/);
		assert.doesNotMatch(failure("HTTP 403"), /限流|代理/);
		assert.match(failure("ERR_CERT_DATE_INVALID"), /系统时间/);
		assert.match(failure("ENOTFOUND"), /DNS/);
		assert.match(failure("ERR_UPDATER_CHANNEL_FILE_NOT_FOUND"), /未找到/);
		assert.match(failure(), /原因未知/);
		const prompt = updatePrompt("check", "https://hidden.invalid/?token=hidden", "C:\\hidden", "1.0.4\nhidden", false);
		assert.match(prompt, /No recognized error code/);
		assert.doesNotMatch(prompt, /hidden|token=/);
	});

	it("distinguishes a desktop bridge failure and ignores stale command errors", async () => {
		const idle = state({ requiresConfirmation: true });
		const b = bridge(idle);
		const host = await mount(<UpdateSettings {...props} />);
		b.failCheck();
		await click(q(host, "update-check"));
		assert.match(q(host, "update-status")!.textContent!, /desktop updater/);
		assert.ok(q(host, "copy-diagnostic"));
		const available = { ...idle, status: "available" as const, version: "1.0.4", ticket: 1, revision: 1 };
		await b.push(available);
		const late = deferred<void>();
		window.lh!.downloadUpdate = () => late.promise;
		await click(q(host, "update-download"));
		await b.push({ ...available, ticket: 2, revision: 2 });
		await act(async () => { late.reject(new Error("sensitive raw diagnostics")); });
		assert.equal(q(host, "copy-diagnostic"), null);
		window.lh!.downloadUpdate = async () => { throw new Error("sensitive raw diagnostics"); };
		await click(q(host, "update-download"));
		assert.match(q(host, "update-status")!.textContent!, /Update download failed/);
		assert.ok(q(host, "update-download"));
		await b.push({ ...available, status: "downloaded", ticket: 3, revision: 3 });
		window.lh!.installUpdate = () => { throw new Error("sensitive raw diagnostics"); };
		await click(q(host, "update-restart"));
		assert.match(q(host, "update-status")!.textContent!, /Update installation failed/);
		assert.ok(q(host, "copy-diagnostic"));
		assert.ok(q(host, "update-restart"));
		assert.doesNotMatch(host.textContent!, /sensitive raw diagnostics/);
	});

	it("Later leaves settings available, download is explicit, delta bytes and cancellation use the current ticket", async () => {
		const offer = state({ requiresConfirmation: true, version: "1.0.2", ticket: 5, status: "available", fullSize: 360 * 1048576 });
		const b = bridge(offer);
		const calls: string[] = [];
		window.lh!.downloadUpdate = async id => { calls.push("download " + id); };
		window.lh!.cancelUpdate = async id => { calls.push("cancel " + id); };
		window.lh!.installUpdate = id => { calls.push("install " + id); };
		const host = await mount(<><UpdateSettings {...props} /><UpdateBanner /></>);
		assert.deepEqual(calls, []);
		assert.ok(host.textContent?.includes("Full installer 360 MiB"));
		assert.ok(!host.textContent?.includes(MANUAL_UPDATE_HINT));
		await click(q(host, "update-later"));
		assert.equal(q(host, "update-banner"), null);
		assert.deepEqual(calls, []);
		await click(q(host, "update-download"));
		assert.deepEqual(calls, ["download 5"]);
		const current = { ...offer, status: "downloading" as const, revision: 1, ticket: 6 };
		await b.push(current);
		const busy = q(host, "update-banner")!.querySelector("progress");
		assert.ok(busy && !busy.hasAttribute("value"), "no invented percentage while computing the delta");
		await b.push({ ...current, revision: 2, progress: { transferred: 4 * 1048576, total: 20 * 1048576, bytesPerSecond: 524288 } });
		assert.ok(host.textContent?.includes("Delta download 20% · 4 / 20 MiB · 512 KiB/s"));
		await click(q(host, "update-cancel"));
		assert.deepEqual(calls, ["download 5", "cancel 6"]);
		await b.push({ ...offer, revision: 3, ticket: 7, status: "downloaded" });
		const banner = q(host, "update-banner")!;
		assert.ok(banner.textContent?.includes("Quitting won't install it."));
		await click(q(banner, "update-later"));
		assert.equal(q(host, "update-banner"), null);
		assert.equal(calls.length, 2);
		await click(q(host, "update-restart"));
		assert.deepEqual(calls, ["download 5", "cancel 6", "install 7"]);
	});

	it("distinguishes full size, verified readiness, unknown lengths and cancellation in Chinese", () => {
		const offer = state({ requiresConfirmation: true, status: "available", version: "1.0.2", fullSize: 360 * 1048576 });
		assert.match(updateStatusText(offer, true)!, /发现新版本 1\.0\.2 · 完整包 360 MiB/);
		const download = { ...offer, status: "downloading" as const };
		assert.equal(updateStatusText({ ...download, progress: { transferred: 1048576, total: null } }, true), "正在下载 · 1 MiB");
		assert.match(updateStatusText({ ...download, progress: { transferred: 20, total: 20 } }, true)!, /正在校验/);
		assert.match(updateStatusText({ ...offer, status: "cancelling" }, true)!, /正在取消/);
		assert.match(updateStatusText({ ...offer, status: "downloaded" }, true)!, /正常退出不会安装/);
	});

	it("shows a validated delta estimate and full-installer fallback in both Settings and banner (zh/en)", async () => {
		const fullSize = Math.round(321.4 * 1048576);
		const estimatedDownloadSize = Math.round(44.9 * 1048576);
		const offer = state({ requiresConfirmation: true, status: "available", version: "1.0.7", ticket: 11,
			highlights: notes, fullSize, estimatedDownloadSize });
		assert.equal(updateStatusText(offer, true), "发现新版本 1.0.7 · 预计下载 44.9 MiB");
		assert.equal(updateStatusText(offer, false), "Version 1.0.7 available · Estimated 44.9 MiB");
		assert.equal(offerHint(offer, true), "若差分不可用，需下载完整包 321.4 MiB。");
		assert.equal(offerHint(offer, false), "If a delta update isn’t available, the full installer is 321.4 MiB.");

		const tiny = { ...offer, estimatedDownloadSize: 1024 };
		assert.equal(updateStatusText(tiny, true), "发现新版本 1.0.7 · 预计下载 不足 0.1 MiB");
		assert.equal(updateStatusText(tiny, false), "Version 1.0.7 available · Estimated < 0.1 MiB");

		const bZh = bridge(offer);
		const zhHost = await mount(<LanguageProvider initial="zh"><UpdateSettings {...props} /><UpdateBanner /></LanguageProvider>);
		for (const id of ["row-version", "update-banner"]) {
			const parent = q(zhHost, id)!;
			assert.ok(parent.textContent!.includes("发现新版本 1.0.7 · 预计下载 44.9 MiB"));
			assert.ok(parent.textContent!.includes("若差分不可用，需下载完整包 321.4 MiB。"));
			assert.doesNotMatch(parent.textContent!, /实际流量可能更小|暂时无法估算/);
			assert.ok(q(parent, "release-highlights"));
			assert.equal((q(parent, "update-download") as HTMLButtonElement).disabled, false);
		}
		assert.equal(bZh.calls.check + bZh.calls.install, 0);

		const bEn = bridge({ ...offer, highlights: undefined });
		const enHost = await mount(<LanguageProvider initial="en"><UpdateSettings {...props} /><UpdateBanner /></LanguageProvider>);
		for (const id of ["row-version", "update-banner"]) {
			const parent = q(enHost, id)!;
			assert.ok(parent.textContent!.includes("Version 1.0.7 available · Estimated 44.9 MiB"));
			assert.ok(parent.textContent!.includes("If a delta update isn’t available, the full installer is 321.4 MiB."));
			assert.doesNotMatch(parent.textContent!, /may use less data|Can’t estimate/);
			assert.equal((q(parent, "update-download") as HTMLButtonElement).disabled, false);
		}
		assert.equal(bEn.calls.check + bEn.calls.install, 0);
	});

	it("falls back to unavailable estimate copy when missing or invalid and still allows downloading", async () => {
		const fullSize = Math.round(321.4 * 1048576);
		const invalidEstimates: Array<number | undefined> = [
			undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1234.5, fullSize, fullSize + 1,
		];
		for (const estimatedDownloadSize of invalidEstimates) {
			const offer = state({ requiresConfirmation: true, status: "available", version: "1.0.7", ticket: 12, fullSize, estimatedDownloadSize });
			assert.equal(updateStatusText(offer, true), "发现新版本 1.0.7 · 完整包 321.4 MiB");
			assert.equal(updateStatusText(offer, false), "Version 1.0.7 available · Full installer 321.4 MiB");
			assert.equal(offerHint(offer, true), "暂时无法估算下载量，仍可直接下载。");
			assert.equal(offerHint(offer, false), "Can’t estimate the download size right now. You can still download.");
			assert.doesNotMatch(updateStatusText(offer, true)! + offerHint(offer, true), /预计下载/);
		}
		const noFull = state({ requiresConfirmation: true, status: "available", version: "1.0.7", estimatedDownloadSize: 1024 });
		assert.equal(updateStatusText(noFull, true), "发现新版本 1.0.7");
		assert.equal(offerHint(noFull, true), "暂时无法估算下载量，仍可直接下载。");

		const b = bridge(state({ requiresConfirmation: true, status: "available", version: "1.0.7", ticket: 12, fullSize }));
		const downloads: number[] = [];
		window.lh!.downloadUpdate = async id => { downloads.push(id!); };
		const host = await mount(<LanguageProvider initial="zh"><UpdateSettings {...props} /><UpdateBanner /></LanguageProvider>);
		for (const id of ["row-version", "update-banner"]) {
			const parent = q(host, id)!;
			assert.ok(parent.textContent!.includes("发现新版本 1.0.7 · 完整包 321.4 MiB"));
			assert.ok(parent.textContent!.includes("暂时无法估算下载量，仍可直接下载。"));
			assert.doesNotMatch(parent.textContent!, /预计下载|实际流量可能更小/);
		}
		await click(q(q(host, "update-banner")!, "update-download"));
		assert.deepEqual(downloads, [12]);
		assert.equal(b.calls.check + b.calls.install, 0);
	});

	it("replaces pre-download estimate with actual progress and ignores stray estimates only on quick offers", async () => {
		const fullSize = Math.round(321.4 * 1048576);
		const estimatedDownloadSize = Math.round(44.9 * 1048576);
		const offer = state({ requiresConfirmation: true, status: "available", version: "1.0.7", ticket: 15, fullSize, estimatedDownloadSize });
		const b = bridge(offer);
		const host = await mount(<LanguageProvider initial="zh"><UpdateSettings {...props} /><UpdateBanner /></LanguageProvider>);
		assert.ok(q(host, "update-banner")!.textContent!.includes("预计下载 44.9 MiB"));
		await b.push({ ...offer, status: "downloading", revision: 1, ticket: 16 });
		for (const id of ["row-version", "update-banner"]) {
			const text = q(host, id)!.textContent!;
			assert.match(text, /正在准备下载 1\.0\.7…/);
			assert.doesNotMatch(text, /预计下载 44\.9 MiB|若差分不可用/);
		}
		await b.push({ ...offer, status: "downloading", revision: 2, ticket: 16,
			progress: { transferred: 10 * 1048576, total: 40 * 1048576, bytesPerSecond: 2 * 1048576 } });
		for (const id of ["row-version", "update-banner"]) {
			const text = q(host, id)!.textContent!;
			assert.ok(text.includes("差分下载 25% · 10 / 40 MiB · 2 MiB/s"));
			assert.doesNotMatch(text, /预计下载 44\.9 MiB|若差分不可用/);
		}
		assert.equal(updateStatusText({ ...offer, status: "downloading",
			progress: { transferred: 10 * 1048576, total: 40 * 1048576, bytesPerSecond: 2 * 1048576 } }, false),
			"Delta download 25% · 10 / 40 MiB · 2 MiB/s");

		const quick = { ...offer, quick: true, quickSize: 6 * 1048576 };
		assert.equal(updateStatusText(quick, true), "发现新版本 1.0.7 · 轻量更新约 6 MiB");
		assert.match(offerHint(quick, true), /沿用本机 DSH/);
		const fallback = { ...offer, fallback: "DSH_QUICK_LOCAL" };
		assert.equal(updateStatusText(fallback, true), "发现新版本 1.0.7 · 预计下载 44.9 MiB");
		assert.match(offerHint(fallback, true), /程序文件与当前版本不一致.*若差分不可用，需下载完整包 321\.4 MiB。/);
	});

	it("shows estimate, unavailable fallback and full size on DSH_QUICK_RUNTIME and DSH_QUICK_INVALID while keeping diagnostics and confirmation", async () => {
		const fullSize = Math.round(321.4 * 1048576);
		const estimatedDownloadSize = Math.round(44.9 * 1048576);
		const cases = [
			{
				fallback: "DSH_QUICK_RUNTIME",
				help: false,
				zhTip: "新版需要更新 DSH 底层或桌面运行环境，请选择常规安装。",
				enTip: "This release needs a newer DSH or desktop runtime. Use the regular installer.",
			},
			{
				fallback: "DSH_QUICK_INVALID",
				help: true,
				zhTip: "轻量包不兼容或未通过校验。请重新检查或选择常规安装。",
				enTip: "The lightweight package is incompatible or failed verification. Check again or use the regular installer.",
			},
		] as const;

		for (const item of cases) {
			const withEstimate = state({
				requiresConfirmation: true, status: "available", version: "1.0.7", ticket: 21,
				highlights: notes, fullSize, estimatedDownloadSize, fallback: item.fallback,
			});
			const withoutEstimate = { ...withEstimate, estimatedDownloadSize: undefined, ticket: 22 };
			const bZh = bridge(withEstimate);
			const downloads: number[] = [];
			window.lh!.downloadUpdate = async id => { downloads.push(id!); };
			const zhHost = await mount(<LanguageProvider initial="zh"><UpdateSettings {...props} /><UpdateBanner /></LanguageProvider>);
			for (const id of ["row-version", "update-banner"]) {
				const parent = q(zhHost, id)!;
				const text = parent.textContent!;
				assert.ok(text.includes(item.zhTip), `${item.fallback} zh tip in ${id}`);
				assert.ok(text.includes("发现新版本 1.0.7 · 预计下载 44.9 MiB"), `${item.fallback} zh estimate in ${id}`);
				assert.ok(text.includes("若差分不可用，需下载完整包 321.4 MiB。"), `${item.fallback} zh full fallback in ${id}`);
				assert.equal(q(parent, "update-download")!.textContent, "下载常规更新");
			}
			assert.equal(q(zhHost, "row-version")!.querySelectorAll("[data-testid='update-status']").length, 1);
			assert.equal(q(zhHost, "row-version")!.textContent!.split(item.zhTip).length - 1, 1);
			if (item.help) {
				assert.ok(q(q(zhHost, "row-version")!, "copy-diagnostic"));
				assert.ok(q(q(zhHost, "row-version")!, "update-check"));
				assert.ok(q(zhHost, "row-version")!.textContent!.includes(item.fallback));
			} else {
				assert.equal(q(q(zhHost, "row-version")!, "copy-diagnostic"), null);
			}
			await bZh.push({ ...withoutEstimate, revision: 1 });
			for (const id of ["row-version", "update-banner"]) {
				const text = q(zhHost, id)!.textContent!;
				assert.ok(text.includes(item.zhTip), `${item.fallback} zh unavailable tip in ${id}`);
				assert.ok(text.includes("发现新版本 1.0.7 · 完整包 321.4 MiB"), `${item.fallback} zh full size in ${id}`);
				assert.ok(text.includes("暂时无法估算下载量，仍可直接下载。"), `${item.fallback} zh unavailable hint in ${id}`);
				assert.doesNotMatch(text, /预计下载/);
			}
			await click(q(q(zhHost, "row-version")!, "update-download"));
			assert.deepEqual(downloads, [22]);
			assert.equal(bZh.calls.check + bZh.calls.install, 0);

			bridge(withEstimate);
			const enHost = await mount(<LanguageProvider initial="en"><UpdateSettings {...props} /><UpdateBanner /></LanguageProvider>);
			for (const id of ["row-version", "update-banner"]) {
				const text = q(enHost, id)!.textContent!;
				assert.ok(text.includes(item.enTip), `${item.fallback} en tip in ${id}`);
				assert.ok(text.includes("Version 1.0.7 available · Estimated 44.9 MiB"), `${item.fallback} en estimate in ${id}`);
				assert.ok(text.includes("If a delta update isn’t available, the full installer is 321.4 MiB."), `${item.fallback} en full fallback in ${id}`);
				assert.equal(q(q(enHost, id)!, "update-download")!.textContent, "Download regular update");
			}
			assert.equal(updateStatusText(withoutEstimate, false), "Version 1.0.7 available · Full installer 321.4 MiB");
			assert.equal(offerHint(withoutEstimate, false), item.enTip + " Can’t estimate the download size right now. You can still download.");
		}
	});
});
