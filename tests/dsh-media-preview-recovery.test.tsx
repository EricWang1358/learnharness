import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { LargePdfAdviceProvider } from "../components/large-pdf-advice.tsx";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import type { WorkspaceView } from "../src/core/dsh-workspace.ts";
import { installModalDom } from "./modal-dom.ts";

const prefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { WorkspaceProvider, useWorkspace } = await import("../components/dsh/workspace.tsx");
const { WorkspacePanel } = await import("../components/dsh/panel.tsx");
if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = prefix;

const course = "fixture-media-course";
const imagePath = "Fixture/diagram.png";
const pdfPath = "Fixture/sample.pdf";
const connect = (): NotifySource => ({ close() {}, onOpen() {}, onEvent() {} });

function Entry({ references }: { references: string[] }) {
	const w = useWorkspace()!;
	React.useEffect(() => w.attachReference(course, path => { references.push(path); return true; }), [w.attachReference, references]);
	return <>
		<button data-testid="fixture-image" onClick={() => w.show({ tab: "files", course, path: imagePath })}>Open fixture image</button>
		<button data-testid="fixture-pdf" onClick={() => w.show({ tab: "files", course, path: pdfPath })}>Open fixture PDF</button>
		<WorkspacePanel />
	</>;
}

async function mount(t: TestContext, lang: "en" | "zh" = "en", pdfBytes = 64) {
	const dom = parseHTML('<!doctype html><html><body><main id="root"></main></body></html>');
	const space = { id: "fixture-media", name: "Fixture", root: "/fixture-only", output: "/fixture-only/out" };
	const state: WorkspaceView = {
		active: space.id, spaces: [space], courses: { [course]: { spaceId: space.id, mode: "learn", permission: "read-only", notes: false } },
		flavor: { mode: "learn", autoNotes: false }, defaultPermission: "read-only", permissions: [], defaultPermissions: [],
		tasks: [], approvals: [], traces: {}, creator: {}, interludeRunning: [],
	};
	const previews: { path: string; response: PromiseWithResolvers<Response> }[] = [];
	const urls = new Map<string, Blob>();
	const references: string[] = [];
	const revoked: string[] = [];
	t.mock.method(URL, "createObjectURL", (blob: Blob) => {
		const fake = "blob:fixture-" + (urls.size + 1);
		urls.set(fake, blob);
		return fake;
	});
	t.mock.method(URL, "revokeObjectURL", (url: string) => { assert.ok(urls.has(url)); revoked.push(url); });
	const globals = {
		React, document: dom.document, window: dom.window, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true, localStorage: { getItem: () => null },
		fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
			assert.equal(url, "/api/dsh-workspace", "only synthetic workspace requests");
			if (init?.method !== "POST") return Response.json(state);
			const body = JSON.parse(String(init.body)) as { action: string; course: string; path?: string; at?: string };
			assert.equal(body.course, course);
			if (body.action === "list") {
				assert.equal(body.at, "Fixture");
				return Response.json([{ name: "diagram.png", path: imagePath, folder: false, bytes: 32 },
					{ name: "sample.pdf", path: pdfPath, folder: false, bytes: pdfBytes }]);
			}
			assert.equal(body.action, "preview", "a preview never writes or changes course state");
			assert.ok(body.path === imagePath || body.path === pdfPath);
			const response = Promise.withResolvers<Response>();
			previews.push({ path: body.path, response });
			return response.promise;
		},
	};
	const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	const restore = installModalDom(dom);
	const app = createRoot(dom.document.querySelector("#root")!);
	t.after(async () => {
		try {
			await act(async () => {
				app.unmount();
				for (const p of previews) p.response.resolve(Response.json({ error: "Fixture ended." }, { status: 404 }));
			});
			await new Promise(resolve => setTimeout(resolve, 5)); // FocusScope's deferred cleanup.
		} finally {
			restore();
			for (const [key, d] of previous) {
				if (d) Object.defineProperty(globalThis, key, d);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	await act(async () => app.render(
		<PathnameContext.Provider value={"/chat/" + course}><ServerEventsProvider connect={connect}>
			<InteractionLayersProvider><LanguageProvider initial={lang}><WorkspaceProvider>
				<LargePdfAdviceProvider><Entry references={references} /></LargePdfAdviceProvider>
			</WorkspaceProvider></LanguageProvider></InteractionLayersProvider>
		</ServerEventsProvider></PathnameContext.Provider>,
	));
	const node = <T extends HTMLElement = HTMLElement,>(selector: string) => dom.document.querySelector<T>(selector);
	const pane = '[data-testid="dsh-panel"] ';
	const control = (label: string) => [...dom.document.querySelectorAll<HTMLButtonElement>(pane + "button")].find(b => b.textContent === label);
	const click = (el: HTMLButtonElement | undefined | null) => act(async () => {
		assert.ok(el);
		el.click();
	});
	return {
		previews, urls, revoked, control, click, references,
		status: () => node(pane + '[role="status"]'),
		alert: () => node(pane + '[role="alert"]'),
		image: () => node<HTMLImageElement>(pane + "img"),
		pdf: () => node<HTMLIFrameElement>(pane + "iframe"),
		openImage: () => click(node<HTMLButtonElement>('[data-testid="fixture-image"]')),
		openPdf: () => click(node<HTMLButtonElement>('[data-testid="fixture-pdf"]')),
		back: () => click(node<HTMLButtonElement>(pane + 'button[aria-label="' + (lang === "en" ? "Back to folder" : "返回目录") + '"]')),
		reopenImage: () => click(node<HTMLButtonElement>(pane + 'button[title="' + imagePath + '"]')),
		reopenPdf: () => click(node<HTMLButtonElement>(pane + 'button[title="' + pdfPath + '"]')),
		reference: () => click(node<HTMLButtonElement>('[data-testid="dsh-reference"]')),
		accept: () => click(node<HTMLButtonElement>('[data-testid="large-pdf-action"]')),
		active: () => dom.document.activeElement,
		fail: (index: number) => act(async () => {
			previews[index]!.response.resolve(Response.json({ error: "The synthetic file is not ready." }, { status: 404 }));
		}),
		succeed: (index: number, text: string, mime: "image/png" | "application/pdf" = "image/png") => act(async () => {
			previews[index]!.response.resolve(Response.json({ data: Buffer.from(text).toString("base64"), mime }));
		}),
	};
}

function enableAdvice(t: TestContext) {
	process.env.LH_RELEASE_PREFIX = "dsh-";
	t.after(() => {
		if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
		else process.env.LH_RELEASE_PREFIX = prefix;
	});
}

test("only referencing a large PDF offers advice, using the existing listing even if preview failed", async t => {
	enableAdvice(t);
	const v = await mount(t, "zh", 29 * 1024 * 1024);
	await v.openImage();
	await v.back();
	await v.reopenPdf();
	await v.fail(1);
	assert.ok(!document.querySelector('[data-testid="large-pdf-advice"]'));
	await v.reference();
	assert.match(document.querySelector('[data-testid="large-pdf-advice"]')?.textContent ?? "", /sample.pdf.*29.0 MB.*MinerU/);
	assert.deepEqual(v.references, []);
	await v.accept();
	assert.deepEqual(v.references, [pdfPath]);
	assert.deepEqual(v.previews.map(p => p.path), [imagePath, pdfPath]);
});

test("a direct preview uses its existing Blob size without another workspace request", async t => {
	enableAdvice(t);
	const v = await mount(t, "en");
	await v.openPdf();
	t.mock.getter(Blob.prototype, "size", () => 10 * 1024 * 1024);
	await v.succeed(0, "synthetic PDF", "application/pdf");
	await v.reference();
	assert.match(document.querySelector('[data-testid="large-pdf-advice"]')?.textContent ?? "", /sample.pdf.*10.0 MB.*Markdown/);
	await v.accept();
	assert.deepEqual(v.references, [pdfPath]);
	assert.deepEqual(v.previews.map(p => p.path), [pdfPath]);
});

test("a failed preview can be retried in place with one request and localized keyboard-visible feedback", async t => {
	const v = await mount(t);
	await v.openImage();
	await v.fail(0);
	const retry = v.control("Retry");
	assert.ok(retry, "a preview failure should not require leaving the file");
	assert.equal(v.alert()?.textContent, "The synthetic file is not ready.");
	assert.equal(v.status()?.textContent, "", "initial refusal never claims reload success");
	await act(async () => {
		retry.focus();
		retry.click();
		retry.click();
	});
	assert.deepEqual(v.previews.map(p => p.path), [imagePath, imagePath]);
	assert.equal(v.control("Retry"), retry);
	assert.equal(v.active() === retry, true);
	assert.equal(retry.getAttribute("aria-disabled"), "true");
	assert.equal(v.status()?.textContent, "Reading file…");
	assert.equal(v.alert(), null, "a previous error is not still announced while reading");
	const liveStatus = v.status();
	assert.ok(liveStatus);
	await v.succeed(1, "first synthetic PNG");
	assert.equal(v.control("Reload from disk"), retry, "the focused control survives the outcome");
	assert.equal(retry.hasAttribute("aria-disabled"), false);
	assert.equal(v.image()?.getAttribute("alt"), imagePath);
	assert.equal(v.image()?.getAttribute("src"), "blob:fixture-1");
	assert.equal(await v.urls.get("blob:fixture-1")?.text(), "first synthetic PNG");
	assert.equal(v.active(), retry, "accepted retry preserves focus");
	assert.equal(v.status(), liveStatus);
	assert.deepEqual(v.previews.map(p => p.path), [imagePath, imagePath]);
	assert.equal(liveStatus.textContent, "Reloaded.");
});

test("manual refresh replaces the displayed bytes and releases the old object URL once", async t => {
	const v = await mount(t, "zh");
	await v.openImage();
	await v.succeed(0, "former synthetic image");
	assert.equal(v.status()?.textContent, "", "initial successful preview is not a manual reload");
	const reload = v.control("重新读取原件");
	assert.ok(reload, "media needs the same explicit disk refresh as an original text file");
	await v.click(reload);
	assert.equal(v.image(), null, "do not present the old bytes as the refreshed result");
	assert.equal(v.status()?.textContent, "正在读取文件…");
	assert.deepEqual(v.revoked, ["blob:fixture-1"]);
	await v.succeed(1, "replacement synthetic image");
	assert.equal(v.image()?.getAttribute("src"), "blob:fixture-2");
	assert.equal(await v.urls.get("blob:fixture-2")?.text(), "replacement synthetic image");
	assert.deepEqual(v.revoked, ["blob:fixture-1"]);
	const accepted = v.status()?.textContent;
	await v.click(reload);
	assert.equal(v.status()?.textContent, "正在读取文件…", "new manual read replaces the earlier success");
	await v.fail(2);
	assert.equal(v.status()?.textContent, "", "a later refusal must not retain the success message");
	assert.ok(v.alert());
	assert.deepEqual(v.previews.map(p => p.path), [imagePath, imagePath, imagePath]);
	await v.back();
	assert.deepEqual(v.revoked, ["blob:fixture-1", "blob:fixture-2"]);
	assert.equal(accepted, "已重新读取。");
});

test("a switched or closed preview ignores late rejection and never allocates a stale object URL", async t => {
	const v = await mount(t);
	await v.openImage();
	await v.openPdf();
	assert.deepEqual(v.previews.map(p => p.path), [imagePath, pdfPath]);
	await v.succeed(1, "synthetic PDF", "application/pdf");
	assert.equal(v.pdf()?.getAttribute("title"), pdfPath);
	assert.equal(v.pdf()?.getAttribute("src"), "blob:fixture-1");
	await v.fail(0);
	assert.equal(v.alert(), null);
	assert.equal(v.pdf()?.getAttribute("src"), "blob:fixture-1");
	await v.back();
	assert.deepEqual(v.revoked, ["blob:fixture-1"]);
	await v.reopenImage();
	await v.back();
	assert.equal(v.image(), null);
	await v.succeed(2, "late synthetic image");
	assert.equal(v.urls.size, 1, "a late file result cannot allocate an object URL for a closed view");
	assert.equal(v.alert(), null);
	await v.reopenImage();
	await v.succeed(3, "current synthetic image");
	assert.equal(v.image()?.getAttribute("src"), "blob:fixture-2");
	assert.equal(await v.urls.get("blob:fixture-2")?.text(), "current synthetic image");
	const reload = v.control("Reload from disk");
	assert.ok(reload);
	await v.click(reload);
	assert.equal(v.status()?.textContent, "Reading file…");
	await v.openPdf();
	await v.succeed(5, "replacement view", "application/pdf");
	assert.equal(v.status()?.textContent, "", "other file's initial load is not a reload");
	const beforeLateRead = v.urls.size;
	await v.succeed(4, "late manual read");
	assert.equal(v.status()?.textContent, "", "retired manual success cannot announce in the new view");
	assert.equal(v.urls.size, beforeLateRead);
	assert.deepEqual(v.previews.map(p => p.path), [imagePath, pdfPath, imagePath, imagePath, imagePath, pdfPath]);
});
