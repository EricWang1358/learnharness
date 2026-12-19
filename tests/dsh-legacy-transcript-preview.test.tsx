import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { act } from "react";
import { parseHTML } from "linkedom";
import { LegacyCourseArchive } from "../components/dsh/legacy-course-archive.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import { installModalDom } from "./modal-dom.ts";

async function mount(t: TestContext, locale: "en" | "zh") {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="root"></main></body></html>');
	const host = dom.document.querySelector("#root")!;
	const requests: Array<{ key: string; resolve(response: Response): void }> = [];
	const unexpected: string[] = [];
	const replacements = {
		window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			const path = String(input);
			if (path !== "/api/dsh-workspace" || init?.method !== "POST") {
				unexpected.push(String(init?.method ?? "GET") + " " + path);
				throw new Error("Unexpected fixture request");
			}
			const payload = JSON.parse(String(init.body)) as { action: string; key: string };
			if (payload.action !== "legacy-view" || !["fixture-a", "fixture-b"].includes(payload.key)) {
				unexpected.push(JSON.stringify(payload));
				throw new Error("Only synthetic archive reads are allowed");
			}
			assert.deepEqual(payload, { action: "legacy-view", key: payload.key });
			return new Promise<Response>(resolve => requests.push({ key: payload.key, resolve }));
		},
	};
	const previous = Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
	for (const [key, value] of Object.entries(replacements)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	const restoreDom = installModalDom(dom);
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(host);
	t.after(async () => {
		try { await act(async () => root.unmount()); }
		finally {
			restoreDom();
			for (const [key, descriptor] of previous) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
		assert.deepEqual(unexpected, []);
	});
	const render = (origin: string | undefined, archiveText: string) => act(async () => root.render(
		<LanguageProvider initial={locale}><LegacyCourseArchive origin={origin} archiveText={archiveText} /></LanguageProvider>,
	));
	await render("fixture-a", "Saved lesson A");
	return {
		dom, requests, render,
		summary: () => host.querySelector("summary"),
		archive: () => host.querySelector('[data-testid="legacy-course-archive"]')!,
		button: () => host.querySelector<HTMLButtonElement>('[data-testid="legacy-course-archive"] button'),
		status: () => host.querySelector('[data-testid="legacy-course-archive"] [role="status"]'),
		reply: (index: number, result: Response) => act(async () => requests[index]!.resolve(result)),
	};
}

for (const copy of [
	{
		locale: "en", preview: "Preview original lesson", pending: "Loading original lesson…",
		refusal: "Original unavailable. Showing the saved copy.", recovered: "Original lesson loaded.", back: "Back to imported copy",
	},
	{
		locale: "zh", preview: "只读预览原课", pending: "正在加载原课…",
		refusal: "原课不可用，仍显示已保存的副本。", recovered: "原课已加载。", back: "返回导入副本",
	},
] as const) {
	test("archive preview keeps one focusable, localized request status and saved copy (" + copy.locale + ")", async t => {
		const f = await mount(t, copy.locale);
		const button = f.button();
		assert.ok(button);
		assert.equal(button.textContent, copy.preview);
		assert.equal(f.requests.length, 0, "mount only shows the existing saved copy");
		const status = f.status();
		assert.ok(status, "prepare a stable announcement region before the first request");
		assert.equal(status.textContent, "");
		assert.equal(button.getAttribute("aria-describedby"), status.id);
		await act(async () => { button.focus(); button.click(); button.click(); });
		assert.deepEqual(f.requests.map(r => r.key), ["fixture-a"], "two same-turn activations coalesce");
		assert.equal(f.button(), button);
		assert.equal(button.getAttribute("aria-disabled"), "true");
		assert.equal(button.disabled, false, "pending must keep the regular keyboard focus target");
		assert.equal(f.dom.document.activeElement, button);
		assert.equal(f.status(), status);
		assert.equal(status.textContent, copy.pending);
		assert.match(f.archive().textContent ?? "", /Saved lesson A/);
		await act(async () => { button.click(); });
		assert.equal(f.requests.length, 1);
		await f.reply(0, Response.json({ error: "Synthetic refusal" }, { status: 503 }));
		assert.equal(f.status(), status);
		assert.equal(status.textContent, copy.refusal);
		assert.equal(button.getAttribute("aria-disabled"), null);
		assert.equal(f.dom.document.activeElement, button);
		assert.match(f.archive().textContent ?? "", /Saved lesson A/);
		assert.equal(f.requests.length, 1, "no automatic retry");
		await act(async () => button.click());
		await f.reply(1, Response.json({ excerpt: " \n\t " }));
		assert.equal(status.textContent, copy.refusal, "empty original is not displayed as a success");
		assert.match(f.archive().textContent ?? "", /Saved lesson A/);
		await act(async () => button.click());
		await f.reply(2, Response.json({ excerpt: "Original fixture dialogue 原课" }));
		assert.equal(status.textContent, copy.recovered);
		assert.equal(f.button(), button);
		assert.equal(button.textContent, copy.back);
		assert.equal(f.dom.document.activeElement, button);
		assert.match(f.archive().textContent ?? "", /Original fixture dialogue 原课/);
		assert.doesNotMatch(f.archive().textContent ?? "", /Saved lesson A/);
		await act(async () => button.click());
		assert.match(f.archive().textContent ?? "", /Saved lesson A/);
		assert.doesNotMatch(f.archive().textContent ?? "", /Original fixture dialogue/);
		assert.equal(button.textContent, copy.preview);
		assert.equal(f.dom.document.activeElement, button);
		assert.equal(status.textContent, "");
		assert.equal(f.requests.length, 3, "Back changes only what the card displays");
	});
}

test("replacing the archive origin leaves its summary and new explicit preview available", async t => {
	const f = await mount(t, "en");
	const oldSummary = f.summary();
	await act(async () => f.button()!.click());
	assert.deepEqual(f.requests.map(r => r.key), ["fixture-a"]);
	await f.render("fixture-b", "Saved lesson B");
	assert.equal(f.summary(), oldSummary, "do not replace the native disclosure");
	assert.match(f.archive().textContent ?? "", /Saved lesson B/);
	const button = f.button();
	assert.ok(button);
	assert.equal(button.textContent, "Preview original lesson");
	assert.equal(button.getAttribute("aria-disabled"), null);
	await act(async () => { button.click(); button.click(); });
	assert.deepEqual(f.requests.map(r => r.key), ["fixture-a", "fixture-b"]);
	await f.reply(0, Response.json({ excerpt: "Late previously opened lesson A" }));
	assert.match(f.archive().textContent ?? "", /Saved lesson B/);
	assert.doesNotMatch(f.archive().textContent ?? "", /Late previously opened/);
	assert.equal(f.status()?.textContent, "Loading original lesson…");
	assert.equal(button.getAttribute("aria-disabled"), "true");
	await f.reply(1, Response.json({ excerpt: "Original lesson B text" }));
	assert.match(f.archive().textContent ?? "", /Original lesson B text/);
	assert.equal(button.textContent, "Back to imported copy");
	await f.render(undefined, "Copy without an original preview");
	assert.equal(f.button(), null);
	assert.equal(f.summary(), oldSummary);
	assert.match(f.archive().textContent ?? "", /Copy without an original preview/);
	assert.equal(f.requests.length, 2);
});
