import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { startClassroom } from "../../src/server/dsh-classroom.ts";
import { nativeMarkdownCitation } from "../../runtime/dsh/markdown-artifact.ts";
import { tutorFixture } from "./upstream.ts";

const school = "chat_a_deadbeef";
const other = "chat_b_fedcba98";
const note = "addition-notes.md";
const saved = "# Addition notes\n\nTwo pairs make four.\n";
const model = { provider: "classroom", model: "tutor" };
const worker = resolve(import.meta.dirname, "../../runtime/dsh/worker.ts");
const flag = { LH_DSH_PRIVATE_BETA_DEFAULT: "1", LH_DSH_PRIVATE_BETA_COURSE_TOOLS: "1" };

const parameters = Type.Object({});
const teaching: AgentTool<typeof parameters> = {
	name: "probe",
	label: "Synthetic teaching tool",
	description: "Not invoked in the note test",
	parameters,
	execute: async () => { throw new Error("The fixed synthetic reply makes no teaching call"); },
};

test("protective mode requires the exact private Beta worker marker", { timeout: 20_000 }, async t => {
	const { env, home, requests } = await tutorFixture(t, () => "No model request is expected.");
	const classroom = startClassroom({
		node: process.execPath, entry: worker, cwd: home,
		env: { ...env, LH_DSH_DEBUG: undefined, LH_DSH_PRIVATE_BETA_COURSE_TOOLS: "1" },
	});
	try { await assert.rejects(classroom.catalog(), /disconnected/); }
	finally { await classroom.close(); }
	assert.equal(requests.length, 0);
});

test("protected original DSH holds the scope, retries a step, saves one note, and refuses to overwrite or re-present it", {
	timeout: 45_000, skip: process.platform === "win32",
}, async t => {
	const { env, home, requests } = await tutorFixture(t, n => {
		if (n === 1) return { name: "write", input: { file_path: note, content: saved } };
		if (n === 2) return "An ordinary lesson turn has no save grant.";
		switch (n - 2) {
			case 1: return { name: "write", input: { file_path: note, content: saved } };
			case 2: return 429;
			case 3: return { name: "present", input: { files: [{ path: note }] } };
			case 4: return "The addition notes are ready.";
			case 5: return { name: "write", input: { file_path: note, content: "This must not replace the saved note." } };
			case 6: return "The original note remains unchanged.";
			case 7: return { name: "present", input: { files: [{ path: note }] } };
			case 8: return "No new note was written in this turn.";
			default: return "Unexpected extra fake model request.";
		}
	});
	const workspace = join(await realpath(home), "courses");
	await mkdir(workspace, { mode: 0o700 });
	const patch = join(home, "cordis.patch.yml");
	const sessions = join(home, "sessions");
	// tutorFixture normally suppresses title inference; this case leaves
	// that decision to the production product overlay instead.
	const provider = (await readFile(patch, "utf8")).replace(/^- id: session-title-llm\n  disabled: true\n/mu, "").trimEnd();
	await writeFile(patch, provider
		+ "\n        retryPolicy:\n          mode: normal\n          maxRetries: 1\n"
		+ "          backoff: { initialDelayMs: 10, maxDelayMs: 10, jitterRatio: 0 }\n"
		+ "- id: session-persistence-jsonl\n  config:\n    root: " + JSON.stringify(sessions) + "\n    compression: none\n");
	const classroom = startClassroom({
		node: process.execPath, entry: worker, cwd: workspace,
		env: { ...env, ...flag, LH_DSH_DEBUG: undefined },
	});
	const lesson = (sessionId: string) => ({ sessionId, model, instructions: "This is a fixed synthetic arithmetic lesson.", tools: [teaching] });
	const prompt = (inputId: string, text: string) => classroom.prompt(school, { inputId, text });
	const filename = join(workspace, school, note);
	try {
		await classroom.open(lesson(school));
		await classroom.open(lesson(other));
		await assert.rejects(classroom.desktopEntry(), /Native DSH entry unavailable/);
		await assert.rejects(classroom.privateBetaDesktopEntry(new AbortController().signal), /Native DSH entry unavailable/);
		assert.equal(requests.length, 0);

		const inputId = "msg_dsh_protected-first-note";
		const text = "Write and present a short addition note.";
		const ordinary = await prompt("msg_dsh_unconfirmed", text);
		assert.deepEqual(await readdir(join(workspace, school)), [], "even the identical text and a real write call confer no grant");
		const priorId = ordinary.steps.at(-1)?.response.id;
		assert.ok(priorId);
		const saveMarkdown = { courseId: school, replyId: priorId };
		const request = { text, inputId, saveMarkdown };
		for (const invalid of [
			{ ...request, saveMarkdown: { ...saveMarkdown, courseId: other } },
			{ ...request, saveMarkdown: { ...saveMarkdown, replyId: "earlier" } },
			{ ...request, saveMarkdown: { ...saveMarkdown, extra: true } },
			{ ...request, inputId: "" }, { ...request, graphContext: "extra" },
			{ ...request, images: [] }, { ...request, sideUpdates: [] },
		]) await assert.rejects(classroom.prompt(school, invalid));
		assert.equal(requests.length, 2, "invalid grants never reached the model");
		const done = await classroom.prompt(school, request);
		assert.equal(done.text, "The addition notes are ready.");
		assert.deepEqual(done.receipt, { inputId });
		assert.equal(requests.length, 6, "no background title model request; one scheduled 429 retry");
		assert.deepEqual(requests[3]!.messages, requests[4]!.messages);
		assert.ok(requests.every(request => request.model === model.model &&
			request.tools.map(tool => tool.function.name).sort().join(",") === "present,probe,write"));
		assert.equal(await readFile(filename, "utf8"), saved);
		assert.deepEqual(await readdir(join(workspace, other)), []);
		const { events, header } = await journal(sessions, school);
		assert.equal(header.cwd, join(workspace, school));
		const [retry, started] = events.filter(event => /^llm\/retry(?:-started)?$/.test(event.type));
		assert.ok(retry && started && retry.data.retryId === started.data.retryId && retry.data.turn === started.data.turn &&
			retry.data.step === started.data.step && retry.data.failure?.code === "RATE_LIMIT");
		assert.equal(events.filter(event => event.type === "deliverables/presented").length, 1);
		const replyId = events.findLast(event => event.type === "assistant/message")?.data.message?.id;
		assert.ok(replyId);
		const lookup = { sessionId: school, inputId, replyId, view: "managed-dsh" as const };
		const receipt = await classroom.markdownOutput(lookup);
		assert.ok(receipt?.view === "managed-dsh" && receipt.name === note);
		// This comes from the actual stock persistent journal of the same
		// protected fixture, not from a made-up Win32 handle or a route.
		const citation = nativeMarkdownCitation(
			{ session: header, events, inheritedEventCount: 0 } as unknown as Parameters<typeof nativeMarkdownCitation>[0],
			{ ...lookup, outputId: receipt.id }, join(workspace, school),
		);
		assert.ok(citation);
		assert.equal(citation.id, receipt.id);
		assert.equal(citation.sessionId, school);
		assert.equal(citation.name, note);
		assert.equal(citation.sha256, createHash("sha256").update(saved).digest("hex"));
		assert.ok(citation.writerSequence < citation.writeResultSequence && citation.writeResultSequence < citation.presentSequence);
		assert.notEqual(citation.writeCallId, citation.presentCallId);
		const snapshot = await classroom.markdownOutput({ ...lookup, outputId: receipt.id });
		assert.ok(snapshot?.view === "managed-dsh-snapshot" && snapshot.text === saved);
		assert.equal(await classroom.markdownOutput({ ...lookup, sessionId: other, outputId: receipt.id }), undefined);
		await classroom.release(school);
		assert.equal(await classroom.markdownOutput({ ...lookup, outputId: receipt.id }), undefined, "a read never activates an owner");
		await classroom.open(lesson(school), true);
		assert.deepEqual(await classroom.markdownOutput(lookup), receipt, "resume binds the same course directory, not a fresh slot");

		// The next lesson may ask to use the same harmless name. The original
		// DSH CREATE intent must refuse before reading old text or overwriting.
		await assert.rejects(classroom.prompt(school, request), "a grant cannot be replayed at a newer reply");
		await classroom.prompt(school, {
			inputId: "msg_dsh_protected-existing-note", text: "Do not replace the existing addition note.",
			saveMarkdown: { courseId: school, replyId },
		});
		assert.equal(await readFile(filename, "utf8"), saved);
		assert.equal(await classroom.markdownOutput({ ...lookup, outputId: receipt.id }), undefined);
		await prompt("msg_dsh_protected-no-new-note", "Refer to the addition note without writing a new file.");
		assert.equal(await readFile(filename, "utf8"), saved);
		const final = await journal(sessions, school);
		assert.equal(final.events.filter(event => event.type === "deliverables/presented").length, 1,
			"a later present does not gain authority from the previous write");
		assert.equal(final.events.filter(event => event.type === "tool/result" && event.data.meta?.operation === "create").length, 1);
		assert.equal(requests.length, 10);
	} finally {
		await classroom.close();
	}
});

type Row = {
	type: string;
	id?: string;
	cwd?: string;
	data: {
		retryId?: string; turn?: number; step?: number; failure?: { code?: string };
		message?: { id?: string }; meta?: { operation?: string };
	};
};

async function journal(root: string, id: string) {
	const paths: string[] = [];
	for (const bucket of await readdir(root, { withFileTypes: true })) {
		if (!bucket.isDirectory()) continue;
		const directory = join(root, bucket.name, id);
		const leaves = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		});
		for (const file of leaves) if (/^session(?:\.v[1-9][0-9]*)?\.jsonl$/u.test(file)) paths.push(join(directory, file));
	}
	assert.equal(paths.length, 1);
	const [header, ...events] = (await readFile(paths[0]!, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line) as Row);
	assert.ok(header?.type === "session" && header.id === id);
	return { header, events };
}
