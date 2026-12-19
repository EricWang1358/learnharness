import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { parseHTML } from "linkedom";
import React, { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { AttachFilesButton } from "../components/attach-files-button";
import { FilePathDropZone } from "../components/file-path-drop-zone";
import { HostRouteLifetimeProvider } from "../components/host-content-root";
import { InteractionLayersProvider, useInteractionLayers, type InteractionLayersController } from "../components/interaction-layers";
import { LargePdfAdviceProvider, largePdfSummary } from "../components/large-pdf-advice";
import { useNotesImport } from "../components/notes-import";
import { INSERT_FILE_PATHS_EVENT } from "../components/path-input";
import { LanguageProvider } from "../components/ui-language";
import { LARGE_PDF_ADVICE_KEY } from "../components/ui-preferences";
import { installModalDom } from "./modal-dom";

const MiB = 1024 * 1024;
function file(name: string, size: number, webkitRelativePath = "") {
	const value = new File(["synthetic"], name);
	Object.defineProperties(value, { size: { value: size }, webkitRelativePath: { value: webkitRelativePath } });
	for (const key of ["arrayBuffer", "text", "stream", "slice", "bytes"]) {
		Object.defineProperty(value, key, { value() { assert.fail("advice must not read file contents"); } });
	}
	return value;
}

test("advice is per PDF, strictly above 8 MiB, with no directory traversal or graph-limit changes", () => {
	const small = file("lecture.pdf", 8 * MiB);
	const large = file("chapters.PdF", 8 * MiB + 1);
	const limit = file("limit.PDF", 25 * MiB);
	const huge = file("book.pdf", 25 * MiB + 1);
	assert.equal(largePdfSummary([small, small, file("unrelated.pdf.md", 100 * MiB)], "graph"), undefined);
	assert.equal(largePdfSummary([file("a.pdf", 20 * MiB, "folder/.cache/a.pdf"), file("b.pdf", 20 * MiB, "../b.pdf")], "graph"), undefined);
	assert.deepEqual(largePdfSummary([small, large, limit, huge], "graph"), {
		count: 3, largest: { name: huge.name, size: huge.size }, source: "graph", tooLarge: 1, canProceed: true,
	});
	assert.equal(largePdfSummary([huge], "graph")?.canProceed, false);
	assert.equal(largePdfSummary([huge], "attachment")?.canProceed, true);
});

async function fixture(t: TestContext, language: "zh" | "en" = "zh") {
	const dom = parseHTML("<html><head></head><body><main id='root'></main></body></html>");
	const previous = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	const storage = new Map<string, string>(), submissions: string[] = [], inserted: string[][] = [];
	const globals = {
		React, document: dom.document, window: dom.window, Event: dom.window.Event, HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element, IS_REACT_ACT_ENVIRONMENT: true,
		lh: { getPathForFile: (f: File) => "/notes/" + f.name },
		localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, raw: string) => storage.set(key, raw) },
		fetch: async (input: string, init: RequestInit) => {
			assert.equal(input, "/api/graph/import");
			const filePath = (init.body as FormData).get("paths");
			submissions.push(String(filePath));
			return Response.json({ results: [{ filePath, requestIndex: 0, ok: true, outcome: "completed", stats: { nodes: 1 } }] });
		},
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	const restore = installModalDom(dom);
	const root = createRoot(dom.document.querySelector("#root")!);
	t.after(async () => {
		await act(async () => root.unmount());
		await new Promise(resolve => setTimeout(resolve, 5));
		restore();
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
		if (previous === undefined) delete process.env.LH_RELEASE_PREFIX;
		else process.env.LH_RELEASE_PREFIX = previous;
	});
	let controller!: InteractionLayersController, pick!: ReturnType<typeof useNotesImport>["onImportFiles"];
	function Harness() {
		controller = useInteractionLayers();
		pick = useNotesImport().onImportFiles;
		const ref = useRef<HTMLDivElement>(null);
		return <FilePathDropZone><div ref={ref} data-file-path-input="" tabIndex={0} /><AttachFilesButton editorRef={ref} /></FilePathDropZone>;
	}
	const render = (path: string, key = "first") => act(async () => root.render(
		<HostRouteLifetimeProvider pathname={path}><InteractionLayersProvider><LanguageProvider initial={language}>
			<LargePdfAdviceProvider key={key}><Harness /></LargePdfAdviceProvider>
		</LanguageProvider></InteractionLayersProvider></HostRouteLifetimeProvider>,
	));
	await render("/");
	const el = (selector: string) => {
		const found = dom.document.querySelector<HTMLElement>(selector);
		assert.ok(found, selector);
		return found;
	};
	const editor = el("[data-file-path-input]");
	editor.addEventListener(INSERT_FILE_PATHS_EVENT, event => inserted.push((event as CustomEvent<string[]>).detail));
	const click = (selector: string) => act(async () => el(selector).click());
	return {
		storage, submissions, inserted, render, el, click,
		dialog: () => dom.document.querySelector('[role="dialog"]'),
		accept: () => click('[data-testid="large-pdf-action"]'),
		escape: () => act(async () => {
			const event = Object.assign(new dom.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
			controller.captureKeyDown(event as KeyboardEvent);
			dom.document.activeElement!.dispatchEvent(event);
		}),
		pick: (...files: File[]) => act(async () => {
			pick(files as unknown as FileList);
			files.length = 0; // Native picker reset must not invalidate the approved selection.
		}),
		attach: (...files: File[]) => act(async () => {
			const input = el('[data-testid="attach-files-input"]');
			Object.defineProperty(input, "files", { configurable: true, value: files });
			input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
		}),
		drop: (file: File, directory = false) => act(async () => {
			editor.focus();
			editor.dispatchEvent(Object.assign(new dom.window.Event("drop", { bubbles: true, cancelable: true }), {
				dataTransfer: { types: ["Files"], files: [file], items: [{ kind: "file", webkitGetAsEntry: () => ({ isDirectory: directory }) }] },
			}));
		}),
	};
}

test("a graph batch waits for consent, closes for now, and never submits oversize siblings", async t => {
	const f = await fixture(t);
	const a = file("a.pdf", 11 * MiB), b = file("b.pdf", 28 * MiB);
	await f.pick(a, b);
	assert.match(f.dialog()!.textContent!, /共 2 份大 PDF.*MinerU.*Markdown.*token.*25 MB/);
	assert.equal(f.submissions.length, 0);
	await f.escape();
	assert.ok(!f.dialog());
	assert.equal(f.submissions.length, 0);
	assert.equal(f.storage.size, 0);
	await f.pick(a, b);
	await f.accept();
	assert.deepEqual(f.submissions, ["a.pdf"]);
	await f.pick(b);
	assert.equal(f.el('[data-testid="large-pdf-action"]').textContent, "知道了");
	await f.accept();
	assert.deepEqual(f.submissions, ["a.pdf"]);
});

test("picking and dropping paths share the opt-out, skip directories and never upload", async t => {
	const f = await fixture(t, "en");
	const x = file("notes.pdf", 40 * MiB);
	await f.drop(x, true);
	assert.deepEqual(f.inserted, [["/notes/notes.pdf/"]]);
	await f.attach(x);
	assert.match(f.dialog()!.textContent!, /MinerU.*Markdown.*tokens/);
	assert.doesNotMatch(f.dialog()!.textContent!, /25 MB/);
	await f.click('[aria-label="Close for now"]');
	assert.equal(f.inserted.length, 1);
	await f.drop(x);
	(f.el('[type="checkbox"]') as HTMLInputElement).checked = true;
	await f.accept();
	assert.deepEqual(f.inserted[1], ["/notes/notes.pdf"]);
	assert.deepEqual([...f.storage], [[LARGE_PDF_ADVICE_KEY, "true"]]);
	await f.attach(x);
	assert.ok(!f.dialog());
	assert.equal(f.inserted.length, 3);
	assert.deepEqual(f.submissions, []);
	await f.render("/graph", "new-provider");
	await f.pick(file("another.pdf", 10 * MiB));
	assert.ok(!f.dialog());
	assert.deepEqual(f.submissions, ["another.pdf"]);
});

test("a previous page cannot submit a selection after navigation", async t => {
	const f = await fixture(t);
	await f.pick(file("previous.pdf", 10 * MiB));
	assert.ok(f.dialog());
	await f.render("/next");
	assert.ok(!f.dialog());
	assert.deepEqual(f.submissions, []);
});

test("storage denial still permits dismissal without submission and remembers the choice for this window", async t => {
	const f = await fixture(t);
	Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("Storage unavailable"); } });
	const pdf = file("private.pdf", 9 * MiB);
	await f.pick(pdf);
	(f.el('[type="checkbox"]') as HTMLInputElement).checked = true;
	await f.click('[aria-label="本次关闭"]');
	assert.deepEqual(f.submissions, []);
	await f.attach(pdf);
	assert.ok(!f.dialog());
	assert.deepEqual(f.inserted, [["/notes/private.pdf"]]);
});
