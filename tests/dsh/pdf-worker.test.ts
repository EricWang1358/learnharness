import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { copyFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { fireJobAbort } from "../../src/agent/subagents/aborts.ts";
import { runPdfReaderAgent } from "../../src/agent/subagents/pdf-reader.ts";
import type { ManagedSubagentExecution } from "../../src/agent/subagents/pi-run.ts";
import { createJobRunner } from "../../src/agent/subagents/runner.ts";
import { setFileAccessPolicy } from "../../src/agent/tools/file-access.ts";
import type { JobRecord, PdfResult, PdfToolInput, SteerMessage } from "../../src/core/contracts.ts";
import type { ChatStore, JobStore } from "../../src/core/ports.ts";
import { startClassroom } from "../../src/server/dsh-classroom.ts";
import { tinyPdf } from "../helpers/tiny-pdf.ts";
import { tutorFixture } from "./upstream.ts";

test("DSH PDF runner keeps authorized bytes local and delivers only a scoped brief", { timeout: 120_000 }, async t => {
	let classroom: ReturnType<typeof startClassroom> | undefined;
	let source = "";
	let hold!: () => void;
	const holding = new Promise<void>(resolve => { hold = resolve; });
	const { home, env, requests } = await tutorFixture(t, attempt => {
		if (attempt === 1) return { name: "pdf_extract", input: { pages: "1" } };
		if (attempt === 2) return { name: "pdf_info", input: {} };
		if (attempt === 3) {
			// The path stays the same, but later tools must stay on the original
			// snapshot rather than reopening a different file between calls.
			writeFileSync(source, tinyPdf([{ runs: [{ text: "Replacement-only text", x: 72, y: 700 }] }]));
			return { name: "pdf_search", input: { query: "integral", literal: true } };
		}
		if (attempt === 4) return { name: "pdf_extract", input: { pages: "2,999" } };
		if (attempt === 5) return { name: "pdf_render", input: { pages: "3", dpi: 100 } };
		if (attempt === 6) return "The document covers the integral (p. 1) and force (p. 2). Pages consulted: 1, 2, 3.";
		if (attempt === 7) return { name: "pdf_info", input: {} };
		hold();
		return undefined;
	}, () => classroom?.close());
	const allowed = resolve(home, "allowed");
	await mkdir(allowed);
	source = resolve(allowed, "private-input.pdf");
	await copyFile(resolve(import.meta.dirname, "../fixtures/sample-3page.pdf"), source);
	const canonical = await realpath(source);
	const patch = resolve(home, "cordis.patch.yml");
	await writeFile(patch, (await readFile(patch, "utf8")) + "            input: [text, image]\n");
	classroom = startClassroom({
		node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"), cwd: home, env,
	});
	const catalog = await classroom.catalog();
	const vision = catalog.find(model => model.provider === "classroom" && model.id === "tutor");
	assert.ok(vision);
	assert.ok(vision.input.includes("image"));
	const managed: ManagedSubagentExecution = {
		input: vision.input, model: { provider: "classroom", id: "tutor" },
		runner: {
			start(request, tools, observer) {
				assert.doesNotMatch(JSON.stringify({ request, tools }), /private-input\.pdf/);
				return classroom!.managedAgent(request, tools, observer);
			},
		},
	};
	setFileAccessPolicy(() => ({ restricted: true, folders: [allowed] }));
	t.after(() => setFileAccessPolicy(() => ({ restricted: false, folders: [] })));
	const input: PdfToolInput = { path: source, question: `What does ${source} teach?` };
	const jobs = new Map<string, JobRecord>();
	const delivered: SteerMessage[] = [];
	const chatStore = { getChat: (id: string) => ({
		id, messages: [{ dshInput: true }],
	}) } as unknown as ChatStore;
	const jobStore = {
		createJob() { throw new Error("not used"); },
		getJob(id) { return jobs.get(id) ?? null; },
		updateJob(id, patch) {
			const current = jobs.get(id);
			if (!current) return null;
			const next = { ...current, ...patch };
			jobs.set(id, next);
			return next;
		},
		listJobs: () => [...jobs.values()], findJobByToolCallId: () => null, deleteJobsForChat: () => 0,
	} satisfies JobStore;
	let current = managed;
	const runner = createJobRunner({
		chatStore, jobStore,
		deliver: async steer => { delivered.push(steer); },
		managedFor: async (id, role) => {
			assert.equal(id, "chat_dsh");
			assert.equal(role, "pdfReader");
			return current;
		},
		engineFor: () => { throw new Error("DSH PDF work must not resolve a Pi engine"); },
	});
	function job(id: string, path = source) {
		const now = new Date().toISOString();
		jobs.set(id, {
			id, chatId: "chat_dsh", kind: "pdf", toolCallId: "call_" + id,
			input: { ...input, path }, status: "running", activity: "starting", createdAt: now, updatedAt: now,
		});
		return id;
	}

	await t.test("resumes saved work; triage, distinct page accounting and DSH vision stay in the worker", async () => {
		const id = job("pdf_success");
		await runner.runJob(id);
		const done = jobs.get(id)!;
		assert.equal(done.status, "done", done.error);
		const value = done.result as PdfResult;
		assert.equal(value.path, canonical);
		assert.deepEqual(value.pagesRead, [2, 3]);
		assert.deepEqual(value.pagesConsulted, [1, 2, 3]);
		assert.equal(requests.length, 6);
		assert.deepEqual(requests[0]?.tools.map(tool => tool.function.name).sort(), ["pdf_extract", "pdf_info", "pdf_render", "pdf_search"]);
		const wire = (index: number) => JSON.stringify(requests[index]?.messages);
		assert.match(wire(1), /read its triage/);
		assert.match(wire(2), /Pages: 3/);
		assert.match(wire(3), /integral/i);
		assert.match(wire(4), /Page 2.*[Ff]orce/);
		assert.match(wire(5), /data:image\//);
		assert.ok(!JSON.stringify(requests).includes("private-input.pdf"));
		assert.ok(!JSON.stringify(requests).includes("Replacement-only text"));
		assert.equal(done.usage?.model, "classroom:tutor");
		assert.equal(done.usage?.steps, 6);
		assert.equal(delivered.length, 1);
		assert.match(delivered[0]!.content, /the integral/);
		assert.doesNotMatch(JSON.stringify(delivered[0]), /data:image\//);
		await runner.runJob(id);
		assert.equal(delivered.length, 1, "a settled job is not dispatched or delivered twice");
	});

	await t.test("denied evidence and a text-only model cannot start a worker or fall back", async () => {
		const logSize = delivered.length;
		const denied = resolve(home, "outside.pdf");
		await copyFile(source, denied);
		await runner.runJob(job("pdf_denied", denied));
		assert.equal(jobs.get("pdf_denied")?.status, "error");
		current = { ...managed, input: ["text"] };
		try { await runner.runJob(job("pdf_text")); }
		finally { current = managed; }
		assert.match(jobs.get("pdf_text")?.error ?? "", /image-capable Vision model/);
		assert.equal(requests.length, 6);
		assert.deepEqual(delivered.slice(logSize).map(m => (m.details as { result: PdfResult }).result.pagesRead), [[], []]);
	});

	await t.test("aborting the in-flight model discards the brief and leaves partial usage only", async () => {
		const id = job("pdf_cancel");
		const before = delivered.length;
		const active = runner.runJob(id);
		await holding;
		jobStore.updateJob(id, { status: "error", error: "Aborted by learner", activity: "aborted" });
		assert.ok(fireJobAbort(id));
		await active;
		assert.equal(requests.length, 8);
		assert.equal(jobs.get(id)?.result, undefined);
		assert.equal(delivered.length, before);
		assert.equal(jobs.get(id)?.usage?.steps, 1);
	});
});

test("DSH PDF search uses bounded literal windows and rechecks source permission at projection", { timeout: 120_000 }, async t => {
	let classroom: ReturnType<typeof startClassroom> | undefined;
	const { home, env, requests } = await tutorFixture(t, attempt => {
		switch (attempt) {
			case 1: return { name: "pdf_info", input: {} };
			case 2: return { name: "pdf_search", input: { query: "printed heading", literal: false } };
			case 3: return { name: "pdf_search", input: { query: "x".repeat(257) } };
			case 4: return { name: "pdf_search", input: { query: "printed heading", context_lines: 9 } };
			case 5: return { name: "pdf_search", input: { query: "later-only citation", context_lines: 0 } };
			case 6: return { name: "pdf_search", input: { query: "later-only citation", start_page: 49, context_lines: 0 } };
			case 7: return { name: "pdf_search", input: { query: "Printed Heading", context_lines: 0 } };
			case 8: return "The later-only citation appears on page 51 (p. 51).";
			case 9: return { name: "pdf_info", input: {} };
			case 10: return { name: "pdf_search", input: { query: "revocation check", start_page: 54, context_lines: 0 } };
			default: return "This unsupported answer should not be delivered.";
		}
	}, () => classroom?.close());
	const allowed = resolve(home, "references");
	await mkdir(allowed);
	const source = resolve(allowed, "notes.pdf");
	const sentinel = "Withheld body text from the final page";
	await writeFile(source, tinyPdf(Array.from({ length: 54 }, (_, index) => ({ runs: [{
		text: index === 50 ? "later-only citation" : index === 53 ? "revocation check: " + sentinel : "printed heading",
		x: 72, y: 700,
	}] }))));
	const patch = resolve(home, "cordis.patch.yml");
	await writeFile(patch, (await readFile(patch, "utf8")) + "            input: [text, image]\n");
	classroom = startClassroom({
		node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"), cwd: home, env,
	});
	const managed: ManagedSubagentExecution = {
		input: ["text", "image"], model: { provider: "classroom", id: "tutor" },
		runner: { start: (request, tools, observer) => classroom!.managedAgent(request, tools, observer) },
	};
	let allowedNow = true;
	setFileAccessPolicy(() => ({ restricted: true, folders: allowedNow ? [allowed] : [] }));
	t.after(() => setFileAccessPolicy(() => ({ restricted: false, folders: [] })));
	const input = { path: source, question: "Find the citation pages." };
	const wire = (index: number) => JSON.stringify(requests[index]?.messages);
	const activities: string[] = [];
	const answer = await runPdfReaderAgent(input, {
		managed, onActivity: line => { activities.push(line); },
	});
	assert.match(answer.brief, /page 51/);
	assert.deepEqual(answer.pagesRead, []);
	assert.deepEqual(answer.pagesConsulted, [...Array.from({ length: 40 }, (_, index) => index + 1), 51]);
	assert.equal(requests.length, 8);
	assert.match(wire(2), /only supports literal search/);
	assert.deepEqual(activities, [
		"pdf_info: triaging", 'pdf_search: "later-only citation"', 'pdf_search: "later-only citation"', 'pdf_search: "Printed Heading"',
	], "regex, overlong query and excessive context never reach PDF matching");
	assert.match(wire(5), /Searched pages 1 through 48.*Continue with start_page 49/);
	assert.match(wire(6), /=== Page 51, line/);
	assert.match(wire(7), /Searched pages 1 through 40.*Results or page text were capped/);
	assert.doesNotMatch(wire(7), /=== Page 41, line/);

	const stopped = await runPdfReaderAgent(input, {
		managed, onActivity(line) {
			if (line.startsWith("pdf_search:")) queueMicrotask(() => { allowedNow = false; });
		},
	});
	assert.equal(allowedNow, false);
	assert.match(stopped.brief, /^PDF failed: Access to the supplied PDF has changed/);
	assert.deepEqual(stopped.pagesConsulted, []);
	assert.deepEqual(stopped.pagesRead, []);
	assert.match(wire(10), /Access to the supplied PDF has changed/);
	assert.ok(!JSON.stringify(requests).includes(sentinel));
});
