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

type DirectoryFixture = { output: string; save: (output: string) => Promise<Response> };

async function mount(t: TestContext, locale: "en" | "zh", responses: Promise<Response>[], directory?: DirectoryFixture,
	saveSubagents?: (payload: Record<string, unknown>) => Promise<Response>) {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="root"></main></body></html>');
	const requests: string[] = [];
	let catalogReads = 0;
	const globals = {
		React, window: dom.window, document: dom.document,
		Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, CustomEvent: dom.window.CustomEvent,
		getSelection: () => ({ anchorNode: null, focusNode: null, anchorOffset: 0, focusOffset: 0 }),
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			assert.equal(String(input), "/api/dsh-workspace", "no live endpoint access");
			if (init?.method !== "POST") {
				requests.push("overview");
				return Response.json({
					active: directory ? "workspace-fixture" : null,
					spaces: directory ? [{ id: "workspace-fixture", name: "Fixture directory", root: "/fake-fixture", output: directory.output }] : [],
					courses: {}, tasks: [], approvals: [], traces: {},
					flavor: { mode: "learn", autoNotes: false, assistant: model }, permissions: [], defaultPermissions: [],
				});
			}
			const payload = JSON.parse(String(init.body));
			if (directory && payload.action === "output") {
				assert.deepEqual(Object.keys(payload).sort(), ["action", "output", "space"]);
				assert.equal(payload.space, "workspace-fixture");
				assert.equal(typeof payload.output, "string");
				return directory.save(payload.output);
			}
			if (saveSubagents && (payload.action === "assistant-limits" || payload.action === "assistant-routes")) return saveSubagents(payload);
			assert.deepEqual(payload, { action: "models" }, "no mutation or provider calls");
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
	return { dom, get, status, retry, roles, requests, paint, focused };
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

test("acknowledging a workspace directory save does not erase newer unsaved text", async t => {
	const first = Promise.withResolvers<Response>();
	const saves: string[] = [];
	const directory: DirectoryFixture = { output: "Original", save: async value => {
		saves.push(value);
		if (saves.length === 1) return first.promise;
		if (saves.length === 2) return refused("Fixture save refused");
		directory.output = value.replaceAll("\\", "/");
		return Response.json({ ok: true });
	} };
	const f = await mount(t, "zh", [Promise.resolve(ok())], directory);
	const input = f.dom.document.querySelector<HTMLInputElement>('input[aria-label="工作区笔记目录"]')!;
	const save = [...input.parentElement!.querySelectorAll("button")].find(button => button.textContent === "保存")!;
	const setValue = Object.getOwnPropertyDescriptor(f.dom.window.HTMLInputElement.prototype, "value")!.set!;
	const type = (text: string) => act(async () => {
		// LinkeDOM does not supply the browser's default input type.
		if (!input.hasAttribute("type")) input.setAttribute("type", "text");
		input.focus();
		setValue.call(input, text);
		input.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
		input.dispatchEvent(new f.dom.window.Event("keyup", { bubbles: true }));
	});

	await type("First save");
	await act(async () => save.click());
	assert.deepEqual(saves, ["First save"]);
	const newer = "Newer\\Choice";
	await type(newer);
	await act(async () => {
		directory.output = "First save";
		first.resolve(Response.json({ ok: true }));
	});
	assert.equal(input.value, newer);
	assert.deepEqual(saves, ["First save"], "acknowledging the first save does not auto-save a later edit");

	await act(async () => save.click());
	assert.deepEqual(saves, ["First save", newer]);
	assert.equal(input.value, newer);
	assert.match(f.dom.document.querySelector('[role="alert"]')?.textContent ?? "", /Fixture save refused/);
	assert.equal(save.hasAttribute("disabled"), false);

	await act(async () => save.click());
	assert.deepEqual(saves, ["First save", newer, newer]);
	assert.equal(input.value, "Newer/Choice", "successful save shows the server's normalized directory");
	assert.equal(save.hasAttribute("disabled"), true);
});

test("saving subagent limits does not erase another field edited during acknowledgement", async t => {
	const first = Promise.withResolvers<Response>();
	const requests: Record<string, unknown>[] = [];
	const stored = (limitsRevision: number, maxDepth: number, maxActiveSubagents: number) =>
		Response.json({ models: [{ ...model, name: "Fixture model" }], catalog: [], routesRevision: 2, limitsRevision,
			limits: { maxDepth, maxActiveSubagents } });
	const f = await mount(t, "en", [Promise.resolve(ok())], undefined, async payload => {
		requests.push(payload);
		if (requests.length === 1) return first.promise;
		if (requests.length === 2) return refused("Fixture save refused");
		return stored(5, 2, 5);
	});
	const limits = () => f.get("dsh-delegation-limits")!;
	const fields = () => [...limits().querySelectorAll<HTMLInputElement>("input")];
	const save = () => limits().querySelector<HTMLButtonElement>("button")!;
	const setValue = Object.getOwnPropertyDescriptor(f.dom.window.HTMLInputElement.prototype, "value")!.set!;
	const type = async (input: HTMLInputElement, value: string) => act(async () => {
		input.focus();
		setValue.call(input, value);
		input.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
		input.dispatchEvent(new f.dom.window.Event("keyup", { bubbles: true }));
	});
	const clickSave = () => act(async () => save().click());
	await type(fields()[0]!, "2");
	await clickSave();
	assert.deepEqual(requests, [{ action: "assistant-limits", revision: 3, maxDepth: 2, maxActiveSubagents: 2 }]);
	await type(fields()[1]!, "5");
	assert.deepEqual(fields().map(field => field.value), ["2", "5"], "the in-flight form accepted the newer edit");
	await act(async () => first.resolve(stored(4, 2, 2)));
	assert.deepEqual(fields().map(field => field.value), ["2", "5"], "acknowledge the submitted fields while retaining the newer draft");
	assert.equal(save().disabled, false);
	assert.equal(requests.length, 1, "no automatic save");
	await clickSave();
	assert.deepEqual(fields().map(field => field.value), ["2", "5"], "refusal preserves the draft for explicit retry");
	await clickSave();
	assert.deepEqual(requests.slice(1), Array(2).fill({ action: "assistant-limits", revision: 4, maxDepth: 2, maxActiveSubagents: 5 }));
	assert.deepEqual(fields().map(field => field.value), ["2", "5"]);
	assert.equal(save().disabled, true, "the current submitted values are acknowledged");
});

test("a revision from another edit still resets the limits draft to authoritative values", async t => {
	const requests: Record<string, unknown>[] = [];
	const f = await mount(t, "en", [Promise.resolve(ok())], undefined, async payload => {
		requests.push(payload);
		return Response.json({ models: [], catalog: [], routesRevision: 3, limitsRevision: 7,
			limits: { maxDepth: 5, maxActiveSubagents: 6 } });
	});
	const fields = () => [...f.get("dsh-delegation-limits")!.querySelectorAll<HTMLInputElement>("input")];
	const depth = fields()[0]!;
	const setValue = Object.getOwnPropertyDescriptor(f.dom.window.HTMLInputElement.prototype, "value")!.set!;
	await act(async () => {
		depth.focus();
		setValue.call(depth, "4");
		depth.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
		depth.dispatchEvent(new f.dom.window.Event("keyup", { bubbles: true }));
	});
	assert.deepEqual(fields().map(field => field.value), ["4", "2"]);
	const saveRoutes = [...f.get("dsh-delegation-routes")!.querySelectorAll("button")].at(-1)!;
	await act(async () => saveRoutes.click());
	assert.deepEqual(requests, [{ action: "assistant-routes", revision: 2, defaultModel: null, allowedModels: null }]);
	assert.deepEqual(fields().map(field => field.value), ["5", "6"]);
});
