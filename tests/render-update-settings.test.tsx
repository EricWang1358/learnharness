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
import { UpdateSettings, updateStatusText, MANUAL_UPDATE_HINT, AUTO_UPDATE_HINT, type UpdateState } from "../components/settings/update-settings.tsx";
import UpdateBanner from "../components/update-banner.tsx";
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
	process.env.LH_DSH_MAIN_BUILD = "1111111111-20261217T061111111Z";
	try {
		const fixture = bridge(state({ status: "disabled" }));
		const calls: string[] = [];
		window.lh!.mainUpdate = async op => {
			calls.push(op);
			return { phase: op === "update" ? "build" : "idle", busy: op === "update", keep: false, previous: null };
		};
		const host = await mount(<UpdateSettings {...props} />);
		assert.deepEqual(calls, ["get"]);
		const start = [...host.querySelectorAll("button")].find(el => el.textContent === "Update now");
		assert.ok(start);
		await click(start);
		assert.ok(start.disabled && host.querySelector("progress"));
		assert.match(host.textContent ?? "", /4\/6 Building/);
		assert.deepEqual(calls, ["get", "update"]);
		assert.equal(fixture.calls.check, 0);
	} finally {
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
		const start = buttons.find(el => el.textContent === "Update now");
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
});
