import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { IMAGE_RECOGNITION_MAX_PAGES } from "../../lib/notes-import-limits.ts";
import { tinyPdf } from "../helpers/tiny-pdf.ts";
import { localDeepSeekPatch, tutorFixture } from "./upstream.ts";

test("desktop PDF imports use isolated DSH roles with the same provider directory as the picker", {
	timeout: 120_000,
}, async t => {
	let stop: (() => Promise<void>) | undefined;
	let holdAudit = false;
	let onAudit: (() => void) | undefined;
	let failScan = false;
	let holdScan: (() => void) | undefined;
	const held = Promise.withResolvers<void>();
	const { home, env, requests, endpoint } = await tutorFixture(t, n => {
		if (requests[n - 1]?.model === "scanner") {
			if (holdScan) { holdScan(); return undefined; }
			if (failScan) return "Unreadable page.";
		}
		if (JSON.stringify(requests[n - 1]?.tools).includes('"submit_findings"')) return { name: "submit_findings", input: {
			propositions: [{ id: "p1", name: "Event probability", statement: "Probabilities lie between zero and one." }],
			chains: [],
		} };
		if (holdAudit) { held.resolve(); return undefined; }
		onAudit?.();
		return { name: "submit_review", input: { links: [] } };
	}, () => stop?.());
	const data = resolve(home, "data");
	const runtime = resolve(import.meta.dirname, "../../runtime/dsh");
	const profile = resolve(data, "dsh/home");
	Object.assign(process.env, env, {
		LH_DATA_DIR: data, LH_AUTH_FILE: resolve(home, "auth.json"), LH_DSH_RUNTIME_DIR: runtime,
		LH_DSH_DESKTOP_PROVIDERS: "1", LH_DESKTOP_SERVER: "1",
		OPENROUTER_API_KEY: "fixture-router", DEEPSEEK_API_KEY: "local-fixture",
	});
	await mkdir(profile, { recursive: true });
	await writeFile(process.env.LH_AUTH_FILE!, "{}");
	const patch = (await readFile(resolve(home, "cordis.patch.yml"), "utf8")).replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY");
	await writeFile(resolve(profile, "cordis.patch.yml"), patch +
		"            input: [text]\n          - id: scanner\n            input: [text, image]\n" + localDeepSeekPatch(endpoint));
	const { desktopClassroom, dshPickerModels, dshProviders, shutdownDshRuntime } = await import("../../src/server/dsh-runtime.ts");
	stop = shutdownDshRuntime;
	const { POST } = await import("../../app/api/graph/import/route.ts");
	const { abortExtraction, extractionStatuses, stores: { graphStore, settingsStore, sourceOrganizationStore } } =
		await import("../../src/server/index.ts");
	const official = { model: { provider: "deepseek-official", id: "deepseek-flash" }, thinkingLevel: "high" as const };
	const custom = { model: { provider: "classroom", id: "tutor" }, thinkingLevel: "off" as const };
	const vision = { model: { provider: "classroom", id: "scanner" }, thinkingLevel: "off" as const };
	const missing = { model: { provider: "classroom", id: "missing-model" } };
	const text = "The probability of a fair coin landing heads is one half.";
	const mixed = tinyPdf([{ runs: [{ text, x: 72, y: 720 }] }, { image: true }]);
	const scanned = tinyPdf([{ image: true }, {}, { image: "inline" }]);
	const confirmation = { ...vision.model, pages: 2 };
	async function upload(name: string, bytes = mixed, approval?: typeof confirmation, signal?: AbortSignal) {
		const form = new FormData();
		form.append("files", new File([bytes], name));
		form.append("paths", "Probability/" + name);
		if (approval) form.append("imageRecognition", JSON.stringify(approval));
		const res = await POST(new Request("http://localhost/api/graph/import", { method: "POST", body: form, signal }));
		assert.equal(res.status, 200);
		return (await res.json()).results[0];
	}

	await t.test("invalid roles or unavailable DSH refuse before registration and never switch providers", async () => {
		const before = sourceOrganizationStore.read();
		settingsStore.writeSettings({ version: 1 });
		assert.equal((await upload("missing.pdf")).code, "models_not_configured");
		assert.equal((await upload("missing.pdf", scanned)).imageModel, undefined);
		settingsStore.writeSettings({ version: 1, models: { strong: official, cheap: missing } });
		assert.equal((await upload("missing.pdf")).code, "extraction_model_unavailable");
		settingsStore.writeSettings({ version: 1, models: { strong: official, cheap: custom }, agent: { models: { auditor: missing } } });
		const refused = await upload("missing.pdf");
		assert.equal(refused.code, "extraction_model_unavailable");
		assert.doesNotMatch(refused.error, /missing-model|local-fixture/);
		settingsStore.writeSettings({ version: 1, models: { strong: official } });
		delete process.env.LH_DSH_RUNTIME_DIR;
		try {
			assert.equal((await upload("missing.pdf")).code, "extraction_model_unavailable");
		} finally { process.env.LH_DSH_RUNTIME_DIR = runtime; }
		assert.equal(requests.length, 0);
		assert.deepEqual(sourceOrganizationStore.read(), before);
		assert.equal(graphStore.readSources().length, 0);
		assert.equal(extractionStatuses().length, 0);
	});

	await t.test("primary-only DeepSeek profiles extract text, audit without the raw PDF and keep their settings", async () => {
		settingsStore.writeSettings({ version: 1, models: { strong: official } });
		const before = settingsStore.readSettings();
		const result = await upload("1.1-1.2.pdf");
		assert.equal(result.outcome, "completed", result.error);
		assert.equal(result.stats.nodes, 1);
		assert.equal(result.skippedImagePages, 1);
		assert.match(result.notice, /Imported text only\. Skipped 1 image-only page\./);
		assert.doesNotMatch(result.notice, /OCR is not supported/i);
		const selected = (await dshPickerModels()).find(m => m.provider === official.model.provider && m.id === official.model.id);
		assert.ok(selected);
		assert.deepEqual(result.imageModel, { ...official.model, supportsImages: selected.input.includes("image") });
		assert.deepEqual(requests.map(r => r.model), ["deepseek-flash", "deepseek-flash"]);
		assert.equal(requests[0]?.output_config?.effort, "high");
		assert.ok(JSON.stringify(requests[0]?.messages).includes(text));
		assert.ok(!JSON.stringify(requests[1]?.messages).includes(text));
		assert.match(JSON.stringify(requests[0]?.tools), /submit_findings/);
		assert.match(JSON.stringify(requests[1]?.tools), /submit_review/);
		assert.doesNotMatch(JSON.stringify(requests.map(r => r.tools)), /"name":"(?:bash|read|shell)"/);
		assert.deepEqual(settingsStore.readSettings(), before);
		const source = graphStore.readSources()[0]!;
		assert.equal(source.filePath, "Probability/1.1-1.2.pdf");
		assert.equal(source.extractions?.[0]?.stages.extractor.model, "deepseek-official:deepseek-flash");
		assert.equal(source.extractions?.[0]?.stages.auditor.model, "deepseek-official:deepseek-flash");
		assert.deepEqual(graphStore.readNodes()[0]?.provenance, [{ chatId: source.id, messageId: "" }]);
	});

	await t.test("an explicit role wins over cheap and a legacy DeepSeek pin resolves only the matching ID", async () => {
		const legacy = { ...official, model: { ...official.model, provider: "deepseek" } };
		settingsStore.writeSettings({ version: 1, models: { strong: missing, cheap: custom }, agent: { models: { auditor: legacy } } });
		const before = settingsStore.readSettings();
		const result = await upload("1.3.pdf");
		assert.equal(result.outcome, "completed", result.error);
		assert.deepEqual(requests.slice(-2).map(r => r.model), ["tutor", "deepseek-flash"]);
		assert.deepEqual(settingsStore.readSettings(), before);
	});

	await t.test("a separately configured deepseek provider cannot send a missing model to the official route", async t => {
		const panel = await dshProviders({ action: "list" });
		// A migrated profile may still own the old provider ID even when
		// that route no longer lists this particular model.
		t.mock.method(desktopClassroom(), "providers", async () => ({
			...panel, rows: [...panel.rows, { ...panel.rows[0]!, id: "deepseek", active: true }],
		}));
		const count = requests.length;
		settingsStore.writeSettings({ version: 1, models: { strong: official,
			cheap: { model: { provider: "deepseek", id: "deepseek-flash" } } } });
		assert.equal((await upload("unavailable.pdf")).code, "extraction_model_unavailable");
		assert.equal(requests.length, count);
	});

	await t.test("mixed Chinese paths in one batch keep PDF and model results separate", async () => {
		settingsStore.writeSettings({ version: 1, models: { cheap: official } });
		const count = requests.length;
		const form = new FormData();
		const names = ["概率论1.pdf", "扫描件.pdf", "空白.pdf", "概率论2.pdf", "概率论3.pdf"];
		for (const [i, name] of names.entries()) {
			const page = i === 1 ? { image: true } : i === 2 ? {} : { runs: [{ text, x: 72, y: 700 }] };
			form.append("files", new File([tinyPdf([page])], name));
			form.append("paths", "期末复习/" + name);
		}
		const response = await POST(new Request("http://localhost/api/graph/import", { method: "POST", body: form }));
		const { results } = await response.json();
		assert.equal(results.length, names.length);
		for (const { requestIndex, filePath, code, outcome } of results) {
			assert.equal(filePath, "期末复习/" + names[requestIndex]);
			assert.equal(code ?? outcome, requestIndex === 1 ? "pdf_image_only" : requestIndex === 2 ? "pdf_no_text" : "completed");
		}
		assert.equal(requests.length - count, 6, "only text PDFs run extraction and audit");
		assert.doesNotMatch(JSON.stringify(requests), /data:image\//, "the initial import sends no images");
	});

	await t.test("image capability follows the configured extractor without running it or registering the file", async () => {
		const count = requests.length;
		const before = graphStore.readSources();
		settingsStore.writeSettings({ version: 1, models: { strong: vision, cheap: custom, vision } });
		const unsupported = await upload("scan.pdf", scanned);
		assert.equal(unsupported.code, "pdf_image_only");
		assert.equal(unsupported.skippedImagePages, 2, "the blank page is not submitted");
		assert.deepEqual(unsupported.imageModel, { ...custom.model, supportsImages: false });
		assert.match(unsupported.error, /does not support image input/);
		assert.equal((await upload("scan.pdf", scanned, { ...custom.model, pages: 2 })).code, "pdf_image_unsupported");
		assert.equal((await upload("scan.pdf", scanned, confirmation)).code, "pdf_image_model_changed");
		settingsStore.writeSettings({ version: 1, models: { cheap: custom }, agent: { models: { extractor: vision } } });
		const available = await upload("scan.pdf", scanned);
		assert.deepEqual(available.imageModel, { ...vision.model, supportsImages: true });
		assert.match(available.error, /Images are not sent automatically\. Confirm image recognition/);
		assert.doesNotMatch(available.error, /not supported/i);
		const oversized = tinyPdf(Array.from({ length: IMAGE_RECOGNITION_MAX_PAGES + 1 }, () => ({ image: true })));
		const limited = await upload("large.pdf", oversized);
		assert.equal(limited.code, "pdf_image_only");
		assert.ok(limited.error.includes(`up to ${IMAGE_RECOGNITION_MAX_PAGES} scanned pages`));
		assert.doesNotMatch(limited.error, /Confirm image recognition/);
		assert.equal((await upload("scan.pdf", scanned, { ...confirmation, pages: 1 })).code, "pdf_image_mismatch");
		assert.equal((await upload("scan.pdf", mixed, { ...confirmation, pages: 1 })).code, "pdf_image_mismatch");
		assert.equal(requests.length, count);
		assert.deepEqual(graphStore.readSources(), before);
	});

	await t.test("confirmed scans send one page per isolated extraction and no images to the auditor", async () => {
		settingsStore.writeSettings({ version: 1, models: { cheap: custom }, agent: { models: { extractor: vision } } });
		const count = requests.length;
		const result = await upload("scan.pdf", scanned, confirmation);
		assert.equal(result.outcome, "completed", result.error);
		assert.equal(result.recognizedImagePages, 2);
		assert.equal(result.stats.nodes, 2);
		const turns = requests.slice(count);
		assert.deepEqual(turns.map(r => r.model), ["scanner", "tutor", "scanner", "tutor"]);
		for (const [i, req] of turns.entries()) {
			const payload = JSON.stringify(req.messages);
			assert.equal(payload.match(/data:image\//g)?.length ?? 0, i % 2 === 0 ? 1 : 0);
			if (i % 2 === 0) assert.ok(payload.includes(`--- Page ${i + 1} ---`));
		}
		const source = graphStore.readSources().find(s => s.filePath === "Probability/scan.pdf");
		assert.equal(source?.extractions?.length, 2);
		assert.doesNotMatch(JSON.stringify(source), /data:image\//);
	});

	await t.test("a model swap between pages keeps the first merge without sending the next page", async () => {
		settingsStore.writeSettings({ version: 1, models: { cheap: custom }, agent: { models: { extractor: vision } } });
		const count = requests.length;
		onAudit = () => { settingsStore.writeSettings({ version: 1, models: { cheap: custom } }); };
		try {
			const result = await upload("changed.pdf", scanned, confirmation);
			assert.equal(result.outcome, "partial");
			assert.equal(result.code, "pdf_image_model_changed");
			assert.equal(result.recognizedImagePages, 1);
			assert.equal(result.stats.nodes, 1);
			assert.deepEqual(requests.slice(count).map(r => r.model), ["scanner", "tutor"]);
		} finally { onAudit = undefined; }
	});

	await t.test("a failed or cancelled scan cannot dispatch more pages", async () => {
		settingsStore.writeSettings({ version: 1, models: { cheap: custom }, agent: { models: { extractor: vision } } });
		const count = requests.length;
		failScan = true;
		try {
			const failed = await upload("failed.pdf", scanned, confirmation);
			assert.equal(failed.code, "pdf_image_failed");
			assert.equal(failed.recognizedImagePages, 0);
			assert.equal(requests.length - count, 1);
		} finally { failScan = false; }
		const entered = Promise.withResolvers<void>();
		const controller = new AbortController();
		holdScan = entered.resolve;
		try {
			const pending = upload("cancelled.pdf", scanned, confirmation, controller.signal);
			await Promise.race([entered.promise, pending.then(r => assert.fail(r.error ?? "Did not start recognition"))]);
			assert.deepEqual(extractionStatuses()[0]?.part, { i: 1, n: 2 });
			controller.abort();
			const result = await pending;
			assert.equal(result.outcome, "aborted");
			assert.equal(result.recognizedImagePages, 0);
			assert.deepEqual(extractionStatuses(), []);
			assert.equal(requests.length - count, 2);
		} finally { controller.abort(); holdScan = undefined; }
	});

	await t.test("the activity stop control keeps the first merge and cancels the second page", async () => {
		settingsStore.writeSettings({ version: 1, models: { cheap: custom }, agent: { models: { extractor: vision } } });
		const count = requests.length;
		const entered = Promise.withResolvers<void>();
		onAudit = () => { holdScan = entered.resolve; };
		try {
			const pending = upload("stopped.pdf", scanned, confirmation);
			await Promise.race([entered.promise, pending.then(r => assert.fail(r.error ?? "Did not start page two"))]);
			const active = extractionStatuses().find(run => run.label === "Probability/stopped.pdf");
			assert.ok(active);
			assert.deepEqual(active.part, { i: 2, n: 2 });
			assert.equal(abortExtraction(active.chatId), true);
			const result = await pending;
			assert.equal(result.outcome, "aborted");
			assert.equal(result.recognizedImagePages, 1);
			assert.equal(result.stats.nodes, 1);
			assert.deepEqual(extractionStatuses(), []);
			assert.deepEqual(requests.slice(count).map(r => r.model), ["scanner", "tutor", "scanner"]);
		} finally { onAudit = undefined; holdScan = undefined; }
	});

	await t.test("a cancelled DSH audit cannot merge or restart the source", async () => {
		const before = graphStore.readNodes();
		const count = requests.length;
		settingsStore.writeSettings({ version: 1, models: { cheap: custom } });
		holdAudit = true;
		const pending = upload("1.4.pdf");
		await Promise.race([held.promise, pending.then(result => assert.fail(result.error ?? "Did not enter audit"))]);
		const active = extractionStatuses().find(run => run.label === "Probability/1.4.pdf");
		assert.ok(active && active.phase === "auditing");
		assert.equal((await upload("1.4.pdf")).outcome, "busy");
		assert.equal(abortExtraction(active.chatId), true);
		assert.equal((await pending).outcome, "aborted");
		assert.deepEqual(graphStore.readNodes(), before);
		assert.deepEqual(extractionStatuses(), []);
		assert.equal(requests.length - count, 2);
	});
});
