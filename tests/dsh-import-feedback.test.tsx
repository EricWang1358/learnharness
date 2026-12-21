import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import React, { act } from "react";
import { NotesImportFeedback } from "../components/dsh/import-feedback.tsx";
import { ImportTopics, OpenImportTopics } from "../components/dsh/import-topics.tsx";
import { NotesImportControl, NotesImportPolicy, parseNotesImportResults, postNotesImport, useNotesImport, type NotesImportResult } from "../components/notes-import.tsx";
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
		{ localPort: 3425 }, { code: "extraction_local_refused", localPort: 65536 }, { stage: "other" },
		{ retryable: "true" }, { retryable: true, outcome: "partial" }, { retryable: true, stats: { nodes: 1 } },
		{ retryable: true, recognizedImagePages: 1 },
		{ skippedImagePages: -1 }, { skippedImagePages: 0 }, { skippedImagePages: 1.5 }, { skippedImagePages: "3" },
		{ imageModel: null }, { imageModel: { ...imageModel, supportsImages: "no" } },
		{ imageModel: { ...imageModel, provider: "" } }, { imageModel: { ...imageModel, id: 123 } },
		{ recognizedImagePages: -1 }, { recognizedImagePages: IMAGE_RECOGNITION_MAX_PAGES + 1 },
	]) assert.throws(() => parseNotesImportResults({ results: [{ ...scanned, ...invalid }] }, files), /Invalid import response/);
	await assert.rejects(postNotesImport(files.concat(files), { provider: "test", id: "vision", pages: 2 }), /one PDF/);
});

test("manual retries keep exact file identity and revoke stale clicks, including previous scan consent", async () => {
	const a = pdf("first"), b = pdf("second");
	const requests: File[] = [];
	const failed: NotesImportResult = { requestIndex: 0, filePath: a.name, outcome: "failed", ok: false,
		code: "extraction_local_refused", error: "stopped", stage: "extractor", provider: "magpie", retryable: true };
	const queue = createNotesImportQueue(async ([file], approval) => {
		requests.push(file!);
		if (file === b) {
			if (approval) return [{ ...failed, recognizedImagePages: 0 }];
			return [scanned];
		}
		return [failed];
	});
	queue.append([a, b]);
	await setImmediate();
	const [first, scan] = queue.getSnapshot().reports!;
	assert.equal(queue.retry(scan!), false);
	assert.equal(queue.recognize(first!), false);
	assert.ok(queue.recognize(scan!));
	await setImmediate();
	const second = queue.getSnapshot().reports![1]!;
	assert.equal(second.recognition, undefined);
	assert.ok(queue.retry(second));
	assert.equal(queue.retry(second), false);
	await setImmediate();
	assert.ok(queue.getSnapshot().reports![1]!.recognition, "the original authorization was not reused");
	assert.equal(requests[3], b);
	assert.ok(queue.retry(first!));
	assert.equal(queue.retry(first!), false);
	await setImmediate();
	assert.equal(requests[4], a);
	const stale = queue.getSnapshot().reports![0]!;
	queue.append([a]);
	assert.equal(queue.retry(stale), false);
	await setImmediate();
	const current = queue.getSnapshot().reports![0]!;
	queue.dismiss();
	assert.equal(queue.retry(current), false);
	assert.equal(requests.length, 6);
});

test("one failed file can be retried without the picker, and its topics are limited to that file in the global graph", async t => {
	const old = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	t.after(() => { if (old === undefined) delete process.env.LH_RELEASE_PREFIX; else process.env.LH_RELEASE_PREFIX = old; });
	let current!: ReturnType<typeof useNotesImport>;
	let starts = 0, posts = 0, reads = 0;
	const drafts: [string, string[]][] = [];
	function Graph() {
		current = useNotesImport({ onStart() { starts++; } });
		const [source, setSource] = React.useState<string | null>();
		return <LanguageProvider initial="zh">
			<OpenImportTopics.Provider value={setSource}><NotesImportFeedback state={current} /></OpenImportTopics.Provider>
			{source && <ImportTopics filePath={source} onClose={() => setSource(undefined)}
				onStudy={(mode, picks) => drafts.push([mode, picks.map(row => row.id)])} />}
		</LanguageProvider>;
	}
	const file = pdf("synthetic bytes");
	const f = await mountPluginChrome({ activate() {} }, <Graph />, { fetch: async (url, init) => {
		if (url === "/api/graph?practice=1") {
			if (++reads === 1) return new Response("", { status: 503 });
			return Response.json({
				fileSources: { src_a: file.name, src_b: "another/" + file.name },
				propositions: [
					{ id: "one", name: "样本空间", statement: "此文件的具体说明", provenance: [{ chatId: "src_a" }] },
					{ id: "two", name: "条件概率", statement: "合并过的知识点", provenance: [{ chatId: "other" }, { chatId: "src_a" }] },
					{ id: "three", name: "无关节点", statement: "不应展示", provenance: [{ chatId: "src_b" }] },
				],
			});
		}
		assert.equal(url, "/api/graph/import");
		const form = init!.body as FormData;
		assert.equal(await (form.get("files") as File).text(), "synthetic bytes");
		const base = { filePath: file.name, requestIndex: 0 };
		return Response.json({ results: [++posts === 1
			? { ...base, outcome: "failed", ok: false, code: "extraction_local_refused", provider: "magpie",
				stage: "extractor", localPort: 3425, error: "private upstream detail", retryable: true }
			: { ...base, outcome: "completed", ok: true, stats: { nodes: 107, chains: 7 }, notice: "Scanned pages may have errors." }] });
	} });
	t.after(f.close);
	const query = (id: string) => f.document.querySelector<HTMLElement>('[data-testid="' + id + '"]');
	const panel = () => query("notes-import-feedback")!.textContent!;
	await act(async () => { current.onImportFiles([file] as unknown as FileList); });
	assert.match(panel(), /请检查 Magpie 是否已启动.*3425.*提取模型/);
	assert.doesNotMatch(panel(), /private|timeout|超时/);
	assert.equal(posts, 1);
	await f.click(query("retry-import")!);
	assert.equal(starts, 2);
	assert.match(panel(), /全局图谱.*新增 107 个知识点、7 条推理链/);
	assert.doesNotMatch(panel(), /核对|Magpie|扫描/);
	assert.equal(query("retry-import"), null);
	assert.equal(reads, 0);
	await f.click(query("view-import-topics")!);
	const dialog = query("import-topics")!;
	assert.match(dialog.textContent!, /无需再次导入/);
	await f.click(dialog.querySelector<HTMLButtonElement>(".ds-button")!);
	assert.match(dialog.textContent!, /2 \/ 2.*样本空间.*此文件的具体说明.*条件概率.*合并过的知识点/);
	assert.doesNotMatch(dialog.textContent!, /无关节点|不应展示/);
	const study = query("study-import") as HTMLButtonElement, practice = query("practice-import") as HTMLButtonElement;
	assert.ok(study.disabled && practice.disabled);
	const pickAll = Array.from(dialog.querySelectorAll("button")).find(button => button.textContent === "全选")!;
	await f.click(pickAll);
	assert.match(dialog.textContent!, /已选 2 个知识点.*带我学.*考考我/);
	await f.click(study);
	await f.click(practice);
	assert.deepEqual(drafts, [["teach", ["one", "two"]], ["practice", ["one", "two"]]]);
	await f.click(pickAll);
	assert.ok(study.disabled && practice.disabled);
	assert.equal(reads, 2, "only opening the list and explicitly retrying it should read the graph");
	assert.equal(posts, 2, "review only reads the graph");
	await f.click(dialog.querySelector<HTMLButtonElement>(".ds-icon")!);
	await f.click(query("dismiss-import-feedback")!);
});

test("settling another import preserves focused file controls and retry uses the current page and exact file", async t => {
	const old = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	t.after(() => { if (old === undefined) delete process.env.LH_RELEASE_PREFIX; else process.env.LH_RELEASE_PREFIX = old; });
	let current!: ReturnType<typeof useNotesImport>;
	const starts: string[] = [], requested: string[] = [];
	const waiting = new Map<string, (receipt: Response) => void>();
	const a = pdf("same-name-a"), b = pdf("same-name-b"), c = pdf("unrelated", "另一个.pdf");
	function Feedback({ page }: { page: string }) {
		current = useNotesImport({ onStart() { starts.push(page); } });
		return <LanguageProvider initial="zh"><NotesImportFeedback state={current} /></LanguageProvider>;
	}
	const f = await mountPluginChrome({ activate() {} }, <Feedback page="old" />, { fetch: async (url, init) => {
		assert.equal(url, "/api/graph/import");
		const file = (init!.body as FormData).get("files") as File;
		const data = await file.text();
		requested.push(data);
		return new Promise(resolve => waiting.set(data, resolve));
	} });
	t.after(f.close);
	const settle = (data: string, file: File, ok: boolean) => act(async () => {
		const resolve = waiting.get(data)!;
		waiting.delete(data);
		const row = { requestIndex: 0, filePath: file.name };
		resolve(Response.json({ results: [ok
			? { ...row, outcome: "completed", ok: true, stats: { nodes: 2 } }
			: { ...row, outcome: "failed", ok: false, error: "Stopped", retryable: true }] }));
	});
	const buttons = () => [...f.document.querySelectorAll<HTMLButtonElement>('[data-testid="retry-import"]')];
	await act(async () => current.onImportFiles([a, b, c] as unknown as FileList));
	await settle("same-name-a", a, false);
	assert.equal(buttons().length, 1);
	assert.equal(buttons()[0]!.closest("details"), null);
	await settle("same-name-b", b, false);
	const second = buttons()[1]!;
	const group = second.closest("details")!;
	assert.ok(group);
	group.setAttribute("open", "");
	await act(async () => second.focus());
	await f.render(<Feedback page="current" />);
	await settle("unrelated", c, true);
	assert.equal(f.document.activeElement, second);
	assert.equal(buttons()[1], second);
	assert.equal(group.getAttribute("open"), "");
	await f.click(second);
	assert.deepEqual(requested, ["same-name-a", "same-name-b", "unrelated", "same-name-b"]);
	assert.deepEqual(starts, ["old", "current"]);
	assert.equal(buttons().length, 1);
	assert.equal(buttons()[0]!.closest("details"), null);
	await f.click(second);
	assert.equal(requested.length, 4, "detached stale control did not start another request");
	await settle("same-name-b", b, true);
	await f.click(f.document.querySelector<HTMLElement>('[data-testid="dismiss-import-feedback"]')!);
});

test("the existing import menu browses files once and copies only topic fields into a draft", async t => {
	let reads = 0;
	const drafts: unknown[] = [];
	function Library() {
		const [file, setFile] = React.useState<string | null>();
		return <LanguageProvider initial="zh"><OpenImportTopics.Provider value={setFile}>
			<NotesImportControl importing={false} onImportFiles={() => assert.fail("no new import")} />
			{file !== undefined && <ImportTopics filePath={file} onClose={() => setFile(undefined)}
				onStudy={(mode, picks, path) => drafts.push({ mode, picks, path })} />}
		</OpenImportTopics.Provider></LanguageProvider>;
	}
	const f = await mountPluginChrome({ activate() {} }, <Library />, { fetch: async url => {
		assert.equal(url, "/api/graph?practice=1");
		reads++;
		return Response.json({
			fileSources: { big: "1/book.pdf", small: "2/book.pdf" },
			startedFrom: { p0: [{ id: "old", title: "已有课程", practice: false }] },
			propositions: Array.from({ length: 65 }, (_, i) => ({
				id: "p" + i, name: "考点 " + i, statement: "说明", provenance: i === 0
					? [{ chatId: "big" }, { chatId: "small" }, { chatId: "small" }] : [{ chatId: "big" }],
			})),
		});
	} });
	t.after(f.close);
	const query = (id: string) => f.document.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')!;
	assert.equal(reads, 0);
	await f.click(query("import-notes"));
	await f.click(query("browse-imports"));
	const dialog = query("import-topics");
	assert.match(dialog.textContent!, /1\/book.pdf65 个知识点.*2\/book.pdf1 个知识点/);
	await f.click(query("imported-file"));
	const all = () => Array.from(dialog.querySelectorAll("button")).find(button => button.textContent === "全选")!;
	assert.equal(all().disabled, true);
	assert.match(dialog.textContent!, /最多选 64 个/);
	await f.click(dialog.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!);
	await f.click(dialog.querySelectorAll<HTMLButtonElement>('[data-testid="imported-file"]')[1]!);
	assert.equal(query("topic-sessions").querySelector("a")?.getAttribute("href"), "/chat/old");
	await f.click(all());
	await f.click(query("practice-import"));
	assert.deepEqual(drafts, [{ mode: "practice", picks: [{ id: "p0", name: "考点 0", statement: "说明" }], path: "2/book.pdf" }]);
	assert.equal(reads, 1);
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
