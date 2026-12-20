import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import React, { act } from "react";
import { NotesImportFeedback } from "../components/dsh/import-feedback.tsx";
import { NotesImportPolicy, parseNotesImportResults, postNotesImport, useNotesImport, type NotesImportResult } from "../components/notes-import.tsx";
import { notifySettingsSaved } from "../components/settings-signal.ts";
import { createNotesImportQueue } from "../components/notes-import-queue.ts";
import { LanguageProvider } from "../components/ui-language.tsx";
import { IMAGE_RECOGNITION_MAX_PAGES } from "../lib/notes-import-limits.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const pdf = (value: string, name = "概率论.pdf") => new File([value], name, { type: "application/pdf" });
const imageModel = { provider: "test", id: "vision", supportsImages: true };
const scanned: NotesImportResult = {
	requestIndex: 0, outcome: "failed", ok: false, filePath: "概率论.pdf", error: "Scanned pages",
	code: "pdf_image_only", skippedImagePages: 2, imageModel,
};

test("image capability, file identity and page counts must be verified before showing an action", async () => {
	const files = [pdf("scan")];
	for (const invalid of [
		{ skippedImagePages: -1 }, { skippedImagePages: 0 }, { skippedImagePages: 1.5 }, { skippedImagePages: "3" },
		{ imageModel: null }, { imageModel: { ...imageModel, supportsImages: "no" } },
		{ imageModel: { ...imageModel, provider: "" } }, { imageModel: { ...imageModel, id: 123 } },
		{ recognizedImagePages: -1 }, { recognizedImagePages: IMAGE_RECOGNITION_MAX_PAGES + 1 },
	]) assert.throws(() => parseNotesImportResults({ results: [{ ...scanned, ...invalid }] }, files), /Invalid import response/);
	await assert.rejects(postNotesImport(files.concat(files), { provider: "test", id: "vision", pages: 2 }), /one PDF/);
});

test("recognition is one-shot, file-specific, and revoked by dismissal or a new selection", async () => {
	const original = pdf("first"), duplicate = pdf("second");
	const sent: File[] = [];
	const queue = createNotesImportQueue(async ([file], confirmation) => {
		if (confirmation) sent.push(file!);
		return [scanned];
	});
	queue.append([original, duplicate]);
	await setImmediate();
	const [first, second] = queue.getSnapshot().reports!;
	assert.equal(sent.length, 0);
	assert.ok(queue.recognize(second!));
	assert.equal(queue.recognize(second!), false);
	await setImmediate();
	assert.deepEqual(sent, [duplicate]);
	assert.equal(sent[0], duplicate);
	assert.equal(queue.getSnapshot().reports![1]!.recognition, undefined, "no repeat offer for a failed confirmed upload");
	queue.dismiss();
	assert.equal(queue.recognize(first!), false);
	queue.append([original]);
	await setImmediate();
	const stale = queue.getSnapshot().reports![0]!;
	queue.append([duplicate]);
	await setImmediate();
	assert.equal(queue.recognize(stale), false);
	assert.equal(sent.length, 1);
});

test("a cancelled scan approval cannot be reused, including when a different scan has the same name", async () => {
	const a = pdf("first"), b = pdf("second");
	const sent: File[] = [];
	let release!: () => void;
	const queue = createNotesImportQueue(async ([file], confirmation) => {
		if (confirmation) {
			sent.push(file!);
			await new Promise<void>(done => { release = done; });
		}
		return [scanned];
	});
	queue.append([a, b], 1);
	await setImmediate();
	const [first, second] = queue.getSnapshot().reports!;
	assert.ok(queue.recognize(first!, 1));
	assert.ok(queue.recognize(second!, 3));
	const waiting = queue.getSnapshot().work!.waiting[0]!;
	assert.ok(waiting.recognizing);
	assert.ok(queue.cancelWaiting(waiting.id));
	assert.equal(queue.recognize(second!), false);
	release();
	await setImmediate();
	assert.deepEqual(sent, [a]);
	assert.equal(sent[0], a);
	assert.equal(queue.getSnapshot().work, undefined);
	assert.equal(queue.getSnapshot().reports!.length, 1);
	assert.equal(queue.cancelWaiting(waiting.id), false);
	assert.equal(queue.recognize(second!), false);
});

test("DSH graph groups failures and only sends the selected scan after explicit confirmation", async t => {
	const old = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	t.after(() => { if (old === undefined) delete process.env.LH_RELEASE_PREFIX; else process.env.LH_RELEASE_PREFIX = old; });
	let current!: ReturnType<typeof useNotesImport>;
	let starts = 0;
	function Graph({ language = "zh" }: { language?: "zh" | "en" }) {
		current = useNotesImport({ onStart() { starts++; } });
		return <LanguageProvider key={language} initial={language}><NotesImportFeedback state={current} /></LanguageProvider>;
	}
	const approvals: Array<{ path: string; confirmation: unknown }> = [];
	const f = await mountPluginChrome({ activate() {} }, <Graph />, { fetch: async (url, init) => {
		assert.equal(url, "/api/graph/import");
		const form = init!.body as FormData;
		const path = String(form.get("paths"));
		const approval = form.get("imageRecognition");
		if (approval) approvals.push({ path, confirmation: JSON.parse(String(approval)) });
		const result = path.startsWith("chapter") ? { ...scanned, code: "extraction_model_unavailable", imageModel: undefined, skippedImagePages: undefined }
			: path === "text.pdf" ? { ...scanned, imageModel: { ...imageModel, id: "text-only", supportsImages: false } }
			: path === "unknown.pdf" ? { ...scanned, imageModel: undefined }
			: path === "mixed.pdf" ? { ...scanned, ok: true, stats: { nodes: 1 }, outcome: "completed", notice: "partial text", code: undefined }
			: path === "large.pdf" ? { ...scanned, skippedImagePages: IMAGE_RECOGNITION_MAX_PAGES + 1 }
			: approval ? { recognizedImagePages: 1, requestIndex: 0, outcome: "partial", ok: false, code: "pdf_image_model_changed", error: "changed" }
			: scanned;
		return Response.json({ results: [{ ...result, filePath: path }] });
	} });
	t.after(f.close);
	const copied: string[] = [];
	const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
	Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
		async writeText(text: string) { copied.push(text); },
	} });
	t.after(() => {
		if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
		else Reflect.deleteProperty(navigator, "clipboard");
	});
	const submit = (files: File[]) => act(async () => { current.onImportFiles(files as unknown as FileList); });
	const query = (id: string) => f.document.querySelector<HTMLElement>('[data-testid="' + id + '"]');
	const feedback = () => query("notes-import-feedback");
	await submit(Array.from({ length: 30 }, (_, i) => pdf("text", "chapter" + i + ".pdf")));
	assert.equal(feedback()!.querySelectorAll("[role=alert]").length, 1);
	assert.match(feedback()!.querySelector("summary")!.textContent!, /30/);
	assert.match(feedback()!.textContent!, /chapter29.pdf/);
	assert.match(feedback()!.textContent!, /模型分工/);
	const list = query("import-report-list")!;
	assert.equal(list.querySelector("details")!.hasAttribute("open"), false);
	await f.click(query("copy-diagnostic")!);
	assert.equal(list.querySelector("details")!.hasAttribute("open"), false, "copy never needs to expand a batch");
	assert.equal(copied.length, 1);
	assert.equal(copied[0]!.match(/extraction_model_unavailable/g)?.length, 1);
	assert.deepEqual(copied[0]!.match(/chapter\d+.pdf/g), Array.from({ length: 30 }, (_, i) => "chapter" + i + ".pdf"));
	assert.match(query("copy-diagnostic")!.textContent!, /已复制/);
	await submit([pdf("a", "text.pdf"), pdf("b", "unknown.pdf"), pdf("c", "mixed.pdf"), pdf("d", "large.pdf")]);
	assert.match(feedback()!.textContent!, /text-only.*不支持图片识别/);
	assert.match(feedback()!.textContent!, /无法确认/);
	assert.match(feedback()!.textContent!, /已提取文字部分/);
	assert.match(feedback()!.textContent!, /MinerU/);
	assert.equal(query("review-image-import"), null);
	await f.click(query("copy-diagnostic")!);
	assert.match(copied[1]!, /pdf_image_only/);
	assert.match(copied[1]!, /text-only.*不支持图片识别/);
	assert.doesNotMatch(copied[1]!, /chapter29.pdf/);
	await submit([pdf("scan")]);
	assert.match(feedback()!.textContent!, /只检测到扫描图片，没有可直接提取的文字/);
	assert.match(feedback()!.textContent!, /vision.*支持图片识别/);
	await f.click(query("review-image-import")!);
	const dialog = query("image-import-confirm")!;
	assert.match(dialog.textContent!, /有文字层.*直接提取文字.*这份 PDF.*扫描图片.*没有可直接提取的文字.*概率论.pdf.*2.*vision.*test/);
	assert.match(dialog.textContent!, /确认后.*逐页作为图片发送给所选模型.*费用.*有权分享.*取消.*文字版 PDF.*MinerU.*OCR.*Markdown/);
	assert.match(dialog.querySelector('[tabindex="0"]')!.className, /overflow-y-auto/);
	assert.equal(f.document.activeElement?.textContent, "取消");
	await f.click(dialog.querySelector("button")!);
	assert.equal(query("image-import-confirm"), null);
	assert.equal(approvals.length, 0);
	await f.render(<Graph language="en" />);
	assert.match(feedback()!.textContent!, /only scanned images.*no extractable text/);
	await f.click(query("review-image-import")!);
	const english = query("image-import-confirm")!;
	assert.match(english.textContent!, /extracts text directly.*text layer.*only scanned images.*no extractable text.*vision/);
	assert.match(english.textContent!, /If you confirm.*each scanned page.*selected model.*image.*Charges may apply.*permission to share/);
	assert.match(english.textContent!, /cancel.*text-based PDF.*OCR.*MinerU.*Markdown/);
	assert.equal(f.document.activeElement?.textContent, "Cancel");
	await f.click(english.querySelector("button")!);
	assert.equal(approvals.length, 0);
	await f.render(<Graph />);
	await f.click(query("review-image-import")!);
	await f.click(query("confirm-image-import")!);
	assert.deepEqual(approvals, [{ path: "概率论.pdf", confirmation: { provider: "test", id: "vision", pages: 2 } }]);
	assert.equal(starts, 4);
	assert.equal(query("review-image-import"), null);
	assert.match(feedback()!.textContent!, /已部分导入.*已变更.*已识别页数 1/);
	await f.click(query("dismiss-import-feedback")!);
	assert.equal(feedback(), null);
});

test("a waiting file stays local when cancelled and a saved graph limit applies only to the next batch", async t => {
	const old = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	t.after(() => { if (old === undefined) delete process.env.LH_RELEASE_PREFIX; else process.env.LH_RELEASE_PREFIX = old; });
	let current!: ReturnType<typeof useNotesImport>;
	function Graph() {
		current = useNotesImport();
		return <LanguageProvider initial="zh"><NotesImportFeedback state={current} /></LanguageProvider>;
	}
	const calls: string[] = [];
	const finish: (() => void)[] = [];
	const f = await mountPluginChrome({ activate() {} }, <NotesImportPolicy initial={1}><Graph /></NotesImportPolicy>, {
		fetch: async (url, options) => {
			if (url === "/api/settings") return Response.json({ settings: { graph: { importConcurrency: 2 } } });
			assert.equal(url, "/api/graph/import");
			const filePath = String((options!.body as FormData).get("paths"));
			calls.push(filePath);
			await new Promise<void>(resolve => finish.push(resolve));
			return Response.json({ results: [{ filePath, requestIndex: 0, outcome: "completed", ok: true, stats: { nodes: 1 } }] });
		},
	});
	t.after(f.close);
	const start = (...names: string[]) => act(async () => {
		current.onImportFiles(names.map(name => pdf("data", name)) as unknown as FileList);
	});
	const panel = () => f.document.querySelector<HTMLElement>('[data-testid="import-queue"]');
	await start("a.pdf", "b.pdf", "c.pdf");
	assert.deepEqual(calls, ["a.pdf"]);
	assert.match(panel()!.textContent!, /已处理 0 \/ 3.*等待 2 项/);
	assert.equal(panel()!.hasAttribute("open"), false);
	const buttons = panel()!.querySelectorAll<HTMLElement>('[data-testid="cancel-import-waiting"]');
	assert.equal(buttons.length, 2);
	assert.ok(buttons[0]!.getAttribute("aria-label")!.endsWith("b.pdf"));
	await f.click(buttons[0]!);
	assert.match(panel()!.textContent!, /已移除 1 项/);
	await act(async () => { notifySettingsSaved("graph"); await setImmediate(); });
	await start("d.pdf");
	assert.deepEqual(calls, ["a.pdf"]);
	for (const i of [0, 1, 2]) await act(async () => { finish[i]!(); await setImmediate(); });
	assert.deepEqual(calls, ["a.pdf", "c.pdf", "d.pdf"]);
	assert.equal(panel(), null);
	await start("e.pdf", "f.pdf");
	assert.deepEqual(calls.slice(3), ["e.pdf", "f.pdf"]);
	await act(async () => { finish[3]!(); finish[4]!(); await setImmediate(); });
	assert.equal(panel(), null);
});
