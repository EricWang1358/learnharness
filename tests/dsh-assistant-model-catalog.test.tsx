import React, { act } from "react";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import { installModalDom } from "./modal-dom.ts";

const previousPrefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { WorkspaceProvider, useWorkspace } = await import("../components/dsh/workspace.tsx");
const { FlavorSettings } = await import("../components/dsh/flavor.tsx");
if (previousPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = previousPrefix;

const model = { provider: "fixture-provider", model: "fixture-model" };
const ok = (name = "Fixture model") => {
	const picker = { ...model, name };
	return Response.json({
		models: [picker], catalog: [picker], routesRevision: 2, limitsRevision: 3,
		limits: { maxDepth: 1, maxActiveSubagents: 2 },
	});
};
const refused = (error: string) => Response.json({ error }, { status: 503 });

function ReloadProbe() {
	const { reload } = useWorkspace()!;
	return <button type="button" data-testid="test-overview-reload" onClick={() => void reload()}>Fixture overview reload</button>;
}

async function mount(t: TestContext, locale: "en" | "zh", responses: Promise<Response>[]) {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="root"></main></body></html>');
	const requests: string[] = [];
	let catalogReads = 0;
	const globals = {
		React, window: dom.window, document: dom.document,
		Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, CustomEvent: dom.window.CustomEvent,
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			assert.equal(String(input), "/api/dsh-workspace", "no live endpoint access");
			if (init?.method !== "POST") {
				requests.push("overview");
				return Response.json({
					active: null, spaces: [], courses: {}, tasks: [], approvals: [], traces: {},
					flavor: { mode: "learn", autoNotes: false, assistant: model }, permissions: [], defaultPermissions: [],
				});
			}
			assert.deepEqual(JSON.parse(String(init.body)), { action: "models" }, "no mutation or provider calls");
			requests.push("catalog");
			const next = responses[catalogReads++];
			assert.ok(next, "no unexpected catalog attempt");
			return next;
		},
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	const restoreDom = installModalDom(dom);
	const root = createRoot(dom.document.querySelector("#root")!);
	t.after(async () => {
		try { await act(async () => root.unmount()); }
		finally {
			restoreDom();
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	const connect = (): NotifySource => ({ close() {}, onOpen() {}, onEvent() {} });
	const paint = (show: boolean) => act(async () => root.render(
		<InteractionLayersProvider><PathnameContext.Provider value="/chat/new">
			<ServerEventsProvider connect={connect}><LanguageProvider initial={locale}>
				<WorkspaceProvider><ReloadProbe />{show && <FlavorSettings />}</WorkspaceProvider>
			</LanguageProvider></ServerEventsProvider>
		</PathnameContext.Provider></InteractionLayersProvider>,
	));
	await paint(true);
	const get = <E extends HTMLElement = HTMLElement>(id: string) => dom.document.querySelector<E>('[data-testid="' + id + '"]');
	const status = () => get("dsh-model-catalog-status");
	const retry = () => get<HTMLButtonElement>("dsh-model-catalog-retry");
	const roles = () => [...(status()?.parentElement?.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]') ?? [])];
	const focused = () => dom.document.activeElement;
	return { get, status, retry, roles, requests, paint, focused };
}

test("assistant catalog refusal has one persistent status and a keyboard-focusable explicit retry", async t => {
	const first = Promise.withResolvers<Response>();
	const retryOnce = Promise.withResolvers<Response>();
	const retryTwice = Promise.withResolvers<Response>();
	const f = await mount(t, "en", [first.promise, retryOnce.promise, retryTwice.promise]);
	const status = f.status();
	assert.ok(status, "show a status while the initial assistant catalog is loading");
	assert.equal(status.getAttribute("role"), "status");
	assert.equal(status.getAttribute("aria-atomic"), "true");
	assert.equal(status.textContent, "Loading assistant models…");
	assert.equal(f.roles().length, 4);
	assert.ok(f.roles().every(button => button.hasAttribute("disabled")));
	assert.equal(f.get("dsh-delegation-routes"), null);
	await act(async () => first.resolve(refused("Fixture catalog unavailable")));
	assert.equal(f.status(), status);
	assert.equal(status.textContent, "Could not load assistant models. Try again. Fixture catalog unavailable");
	const retry = f.retry();
	assert.ok(retry, "recover within Preferences after a refused catalog read");
	assert.equal(retry.getAttribute("aria-label"), "Retry loading assistant models");
	assert.equal(retry.getAttribute("aria-describedby"), status.id);
	assert.equal(retry.getAttribute("aria-disabled"), null);
	await act(async () => { f.get("test-overview-reload")!.click(); });
	assert.equal(f.requests.filter(v => v === "catalog").length, 1, "workspace updates must not auto-refresh the catalog");
	await act(async () => { retry.focus(); retry.click(); retry.click(); });
	assert.equal(f.retry(), retry);
	assert.equal(f.focused(), retry);
	assert.equal(retry.hasAttribute("disabled"), false);
	assert.equal(retry.getAttribute("aria-disabled"), "true");
	assert.equal(status.textContent, "Loading assistant models…");
	assert.equal(f.requests.filter(v => v === "catalog").length, 2, "no duplicate retry before React commits");
	await act(async () => { retry.click(); });
	assert.equal(f.requests.filter(v => v === "catalog").length, 2, "no duplicate after pending render");
	await act(async () => retryOnce.resolve(refused("Fixture refusal again")));
	assert.equal(f.retry(), retry);
	assert.equal(f.focused(), retry);
	assert.equal(retry.getAttribute("aria-disabled"), null);
	assert.equal(status.textContent, "Could not load assistant models. Try again. Fixture refusal again");
	await act(async () => { retry.click(); });
	await act(async () => retryTwice.resolve(ok()));
	assert.equal(f.status(), status);
	assert.equal(status.textContent, "Assistant models loaded.");
	assert.equal(f.retry(), null);
	assert.ok(f.roles().every(button => !button.hasAttribute("disabled")));
	assert.equal(f.focused(), f.roles()[0], "move from the disappearing Retry to the now-enabled first role");
	assert.ok(f.get("dsh-delegation-routes"));
	assert.ok(f.get("dsh-delegation-limits"));
	assert.deepEqual(f.requests.filter(v => v === "catalog"), ["catalog", "catalog", "catalog"]);
});

test("localized manual recovery does not steal deliberately changed focus", async t => {
	const next = Promise.withResolvers<Response>();
	const f = await mount(t, "zh", [Promise.resolve(refused("模拟暂不可用")), next.promise]);
	const retry = f.retry();
	assert.ok(retry, "recover within Preferences after a refused catalog read");
	assert.equal(retry.getAttribute("aria-label"), "重试加载助教模型");
	assert.equal(f.status()?.textContent, "无法读取助教模型，请重试。 模拟暂不可用");
	await act(async () => { retry.focus(); retry.click(); });
	assert.equal(f.status()?.textContent, "正在读取助教模型…");
	const elsewhere = f.get("dsh-auto-notes")!;
	await act(async () => elsewhere.focus());
	await act(async () => next.resolve(ok()));
	assert.equal(f.status()?.textContent, "助教模型已加载。");
	assert.equal(f.focused(), elsewhere);
	assert.equal(f.requests.filter(v => v === "catalog").length, 2);
});

test("a settled old retry cannot change the catalog or focus after leaving and reopening Preferences", async t => {
	const late = Promise.withResolvers<Response>();
	const f = await mount(t, "en", [Promise.resolve(refused("Obsolete error")), late.promise, Promise.resolve(ok("Fresh fixture model"))]);
	const retry = f.retry();
	assert.ok(retry, "an old request must be controllable by the original Preferences tab");
	await act(async () => { retry.focus(); retry.click(); });
	await f.paint(false);
	await f.paint(true);
	assert.equal(f.retry(), null);
	assert.equal(f.status()?.textContent, "");
	const current = f.roles()[0]!;
	assert.match(current.textContent ?? "", /Fresh fixture model/);
	await act(async () => current.focus());
	await act(async () => late.resolve(ok("Obsolete fixture model")));
	assert.equal(f.roles()[0], current);
	assert.equal(f.focused(), current);
	assert.match(current.textContent ?? "", /Fresh fixture model/);
	assert.equal(f.status()?.textContent, "");
	assert.deepEqual(f.requests.filter(v => v === "catalog"), ["catalog", "catalog", "catalog"]);
});
