/**
 * THE SESSION MARKDOWN EXPORT ROUTE (owner, release polish 2026-10-06):
 * GET /api/chats/:id/markdown — the user-facing export. The engine
 * itself is pinned by tests/session-markdown.test.ts; this file pins
 * the ROUTE contract: 404 unknown chat, the attachment headers, the
 * slugified filename, the anchorless document with the title header.
 *
 * Runs under an isolated LH_DATA_DIR (the chat-birth-stamp discipline:
 * the seam is set before any config-loading import, so every
 * app-module import is dynamic).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { Streamdown } from "streamdown";

// ── the seam, BEFORE any config-loading import ──────────────────────────────
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-md-export-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.TZ = "Europe/Helsinki";

/** The route handler + the store seam, loaded AFTER the env is set. */
type Get = (req: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
let GET: Get;
let createChat: (title: string, kind?: "practice") => { id: string; title: string; createdAt: string };
let saveMessages: (id: string, messages: unknown[]) => void;

before(async () => {
	const route = await import("../app/api/chats/[id]/markdown/route.ts");
	GET = route.GET;
	const server = await import("../src/server/chats.ts");
	createChat = server.createChat;
	const { chatStore } = await import("../src/store/chats.ts");
	saveMessages = (id, messages) => chatStore.saveMessages(id, messages as never);
});

function assertCreationTime(body: string, createdAt: string): void {
	const timestamp = body.match(/^\*\*Created:\*\* (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+0[23]:00)$/m)?.[1];
	assert.ok(timestamp, "creation time in Helsinki, with seconds and its numeric offset");
	assert.equal(Date.parse(timestamp), Math.floor(Date.parse(createdAt) / 1000) * 1000);
}

describe("GET /api/chats/:id/markdown", () => {
	it("404s an unknown chat", async () => {
		const res = await GET(new Request("http://x/api/chats/nope/markdown"), { params: Promise.resolve({ id: "nope" }) });
		assert.equal(res.status, 404);
	});

	it("exports the session as an anchorless markdown attachment, filename from the title", async () => {
		const chat = createChat("Relational Databases — Joins & Normal Forms");
		saveMessages(chat.id, [
			{ id: "m1", role: "user", content: "Teach me joins", timestamp: 1796716800000 },
			{ id: "m2", role: "assistant", content: "A join combines rows.", timestamp: 1796716801000 },
			{ id: "m3", role: "toolResult", toolName: "quiz", toolCallId: "q1", isError: false, timestamp: 1796716802000,
				details: { questionText: "What does a join combine?", options: [{ index: 1, label: "Rows" }, { index: 2, label: "Tablespaces" }], optionOrder: { A: 2, B: 1 }, answers: [{ index: 1, label: "Rows", value: "row" }], correct: true, correctIndices: [1], explanation: "A join combines matching rows from its input relations.", confidence: 90, thinking: "I pictured matching rows.", readingThinking: "The key connects them." } },
		]);
		const res = await GET(new Request("http://x/api"), { params: Promise.resolve({ id: chat.id }) });
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("content-type"), "text/markdown; charset=utf-8");
		const disposition = res.headers.get("content-disposition") ?? "";
		assert.ok(disposition.startsWith("attachment;"), "it is a download");
		assert.ok(disposition.includes('filename="relational-databases-joins-normal-forms.md"'), "slugified title names the file");
		const body = await res.text();
		assert.ok(body.startsWith("# Relational Databases"), "the title mints the document header");
		assert.ok(body.includes("### Learner"), "learner blocks render");
		assert.ok(body.includes("### Teacher"), "teacher blocks render");
		assert.ok(!body.includes("m1"), "anchorless — no message-id provenance in the user-facing export");
		assertCreationTime(body, chat.createdAt);
		assert.match(body, /### Learner · 2026-12-08T10:00:00\+02:00/);
		assert.match(body, /\*\*Confidence:\*\* 90%/);
		assert.match(body, /- A\. \*\(chosen\)\* \*\(correct\)\* Rows/);
		assert.match(body, /\*\*Explanation:\*\*\n\n> A join combines matching rows from its input relations\./);
		assert.match(body, /I pictured matching rows\./);
		assert.match(body, /The key connects them\./);
	});

	for (const [kind, label, expected] of [
		["pipe delimiter", "\n| --- |\nData", "| --- |\nData"],
		["colon delimiter with CRLF", "\r\n:---:\r\nData", ":---:\nData"],
		["Setext underline", "\n===\nData", "===\nData"],
		["Setext underline after spaces and a tab", " \t\n===\nData", "===\nData"],
	] as const) {
		it(`preserves saved prose with a blank first line and ${kind}`, async () => {
			const chat = createChat("Saved quiz");
			saveMessages(chat.id, [{
				id: "m1", role: "toolResult", toolName: "quiz", toolCallId: "q1", isError: false, timestamp: 1796716800000,
				details: {
					questionText: "Which?", options: [{ index: 1, label }, { index: 2, label: "Next option" }],
					optionOrder: { A: 1, B: 2 }, answers: [{ index: 1, label }], correct: true, correctIndices: [1],
				},
			}]);
			const res = await GET(new Request("http://x/api"), { params: Promise.resolve({ id: chat.id }) });
			assert.equal(res.status, 200);
			const children = await res.text();
			const html = renderToStaticMarkup(createElement(Streamdown, { mode: "static", children }));
			const option = parseHTML(html).document.querySelector("ul > li");
			assert.ok(option);
			assert.deepEqual([...option.querySelectorAll("p")].map(p => p.textContent), ["A. (chosen) (correct)", expected]);
			assert.ok(!option.querySelector("table"));
		});
	}

	it("a title without ASCII letters gets the session fallback but keeps its UTF-8 name", async () => {
		const chat = createChat("日本語"); // no ascii alphanumerics survive the slug
		saveMessages(chat.id, [{ id: "m1", role: "user", content: "hello" }]);
		const res = await GET(new Request("http://x/api"), { params: Promise.resolve({ id: chat.id }) });
		assert.equal(res.status, 200);
		const disposition = res.headers.get("content-disposition") ?? "";
		assert.ok(disposition.includes('filename="session.md"'));
		const encoded = disposition.match(/filename\*=UTF-8''(\S+)/)?.[1] ?? "";
		assert.equal(decodeURIComponent(encoded), "日本語.md");
	});

	it("a symbol-only title falls back to session in both filenames", async () => {
		const chat = createChat("🧮 / …");
		const res = await GET(new Request("http://x/api"), { params: Promise.resolve({ id: chat.id }) });
		assert.equal(res.status, 200);
		const disposition = res.headers.get("content-disposition") ?? "";
		assert.ok(disposition.includes('filename="session.md"'));
		const encoded = disposition.match(/filename\*=UTF-8''(\S+)/)?.[1] ?? "";
		assert.equal(decodeURIComponent(encoded), "session.md");
	});

	it("non-Latin titles keep their letters in the UTF-8 filename", async () => {
		const chat = createChat("🧮 Emoji 数学 العربية title");
		const res = await GET(new Request("http://x/api"), { params: Promise.resolve({ id: chat.id }) });
		const disposition = res.headers.get("content-disposition") ?? "";
		assert.ok(disposition.includes('filename="emoji-title.md"'), "ASCII fallback for old clients");
		const encoded = disposition.match(/filename\*=UTF-8''(\S+)/)?.[1] ?? "";
		assert.equal(decodeURIComponent(encoded), "emoji-数学-العربية-title.md");
	});

	it("a long title is capped to a valid filename length", async () => {
		// U+20000 is a letter outside the BMP: 4 bytes in UTF-8, 2 UTF-16 code units.
		const letter = "𠀀";
		const chat = createChat("a" + letter.repeat(100) + " word ".repeat(150));
		const res = await GET(new Request("http://x/api"), { params: Promise.resolve({ id: chat.id }) });
		const disposition = res.headers.get("content-disposition") ?? "";
		const plain = disposition.match(/filename="([^"]+)"/)?.[1] ?? "";
		const encoded = disposition.match(/filename\*=UTF-8''(\S+)/)?.[1] ?? "";
		assert.ok(plain.startsWith("a-word-word-") && plain.length <= 63, `plain name capped: ${plain.length}`);
		const unicode = decodeURIComponent(encoded);
		assert.equal(unicode, "a" + letter.repeat(59) + ".md");
		assert.ok(Buffer.byteLength(unicode) <= 255, "decoded name fits the filename limit");
	});

	it("exports a practice learner's recorded working", async () => {
		const chat = createChat("Practice integrals", "practice");
		saveMessages(chat.id, [
			{ id: "m1", role: "assistant", content: [{ type: "toolCall", id: "p1", name: "problem", arguments: { statement: "Integrate x.", modelSolution: "x²/2 + C" } }], timestamp: 1796716800000 },
			{ id: "m2", role: "toolResult", toolName: "problem", toolCallId: "p1", isError: false, timestamp: 1796716801000 },
			{ id: "m3", role: "custom", customType: "practice-thinking", content: "Your thinking:\nPower rule", display: true, details: { problemCallId: "p1", text: "Power rule" }, timestamp: 1796716802000 },
			{ id: "m4", role: "assistant", content: [{ type: "toolCall", id: "c1", name: "conclude", arguments: { outcome: "solved", verdict: "Correct." } }], timestamp: 1796716803000 },
			{ id: "m5", role: "toolResult", toolName: "conclude", toolCallId: "c1", isError: false, timestamp: 1796716804000 },
		]);
		const res = await GET(new Request("http://x/api"), { params: Promise.resolve({ id: chat.id }) });
		assert.equal(res.status, 200);
		const body = await res.text();
		assert.match(body, /### Problem · .*\n\nIntegrate x\./);
		assert.match(body, /### Learner \(notes on the problem\) · 2026-12-08T10:00:02\+02:00\n\n> Power rule/);
		assert.match(body, /### Concluded · .*\n\n\*\*Solved\.\*\* Correct\./);
		assert.match(body, /x²\/2 \+ C/);
	});

	it("exports each occurrence of a reused practice tool ID without borrowing an answer", async () => {
		const chat = createChat("Saved practice", "practice");
		const attempts = [
			{ name: "problem", args: { statement: "Compute 2 + 3.", modelSolution: "2 + 3 = 5." } },
			{ name: "conclude", args: { outcome: "solved", verdict: "First answer correct." } },
			{ name: "problem", args: { statement: "Compute 6 × 7.", modelSolution: "6 × 7 = 42." } },
			{ name: "conclude", args: { outcome: "solvedWithHints", verdict: "Second answer with hints." } },
			{ name: "problem", args: { statement: "This problem was skipped.", modelSolution: "Never reveal the skipped solution." } },
			{ name: "conclude", args: { outcome: "dismissed", verdict: "Not shown." } },
			{ name: "problem", args: { statement: "This pose failed.", modelSolution: "Never reveal the failed solution." }, failed: true },
			{ name: "conclude", args: { outcome: "notSolved", verdict: "No confirmed pose.", solutionReveal: "Never use a late reveal." } },
		];
		saveMessages(chat.id, attempts.flatMap(({ name, args, failed }, i) => [
			{ id: "practice-call-" + i, role: "assistant", stopReason: "toolUse", timestamp: 1796716800000 + i * 2000,
				content: [{ type: "toolCall", id: "call_0", name, arguments: args }] },
			{ id: "practice-result-" + i, role: "toolResult", toolName: name, toolCallId: "call_0", isError: failed === true,
				timestamp: 1796716801000 + i * 2000, content: [{ type: "text", text: "recorded" }], details: null },
		]));
		const res = await GET(new Request("http://x/api"), { params: Promise.resolve({ id: chat.id }) });
		assert.equal(res.status, 200);
		const body = await res.text();
		const blocks = body.split(/^### (?=Problem|Concluded)/m).slice(1);
		assert.equal(blocks.length, 7);
		assert.match(blocks[0]!, /Compute 2 \+ 3\./);
		assert.match(blocks[1]!, /\*\*Solved\.\*\* First answer correct\.[\s\S]*2 \+ 3 = 5\./);
		assert.match(blocks[2]!, /Compute 6 × 7\./);
		assert.match(blocks[3]!, /\*\*Solved with hints\.\*\* Second answer with hints\.[\s\S]*6 × 7 = 42\./);
		assert.doesNotMatch(blocks[1]!, /6 × 7|Second answer/);
		assert.doesNotMatch(blocks[3]!, /2 \+ 3|First answer/);
		assert.match(blocks[4]!, /This problem was skipped\./);
		assert.match(blocks[5]!, /The learner skipped this problem\./);
		assert.match(blocks[6]!, /\*\*Not solved\.\*\* No confirmed pose\./);
		assert.doesNotMatch(body, /Never reveal|Never use a late reveal|This pose failed|Not shown\./);
	});

	for (const sharedId of [false, true]) it(`uses authored practice order for reversed results (shared sibling ID: ${sharedId})`, async () => {
		const chat = createChat("Saved practice batches", "practice");
		const secondPoseId = sharedId ? "reused-outcome" : "reused-pose";
		const call = (id: string, name: string, args: Record<string, string>) => ({ type: "toolCall", id, name, arguments: args });
		const assistant = (id: string, ...content: ReturnType<typeof call>[]) =>
			({ id, role: "assistant", stopReason: "toolUse", content, timestamp: 1796716800000 });
		const result = (id: string, toolCallId: string, toolName: string) =>
			({ id, role: "toolResult", toolCallId, toolName, isError: false, timestamp: 1796716801000 });
		saveMessages(chat.id, [
			assistant("first", call("reused-pose", "problem", { statement: "First prompt.", modelSolution: "First committed solution." })),
			result("first-result", "reused-pose", "problem"),
			assistant("second-batch",
				call("reused-outcome", "conclude", { outcome: "solved", verdict: "First assessed." }),
				call(secondPoseId, "problem", { statement: "Second prompt.", modelSolution: "Second committed solution." })),
			result("second-pose-ack", secondPoseId, "problem"),
			result("first-conclude-ack", "reused-outcome", "conclude"),
			assistant("last", call("reused-outcome", "conclude", { outcome: "solvedWithHints", verdict: "Second assessed." })),
			result("second-conclude-ack", "reused-outcome", "conclude"),
		]);
		const res = await GET(new Request("http://x/api"), { params: Promise.resolve({ id: chat.id }) });
		assert.equal(res.status, 200);
		const [_, first, second] = (await res.text()).split(/^### Concluded/m);
		assert.match(first!, /First assessed\.[\s\S]*First committed solution\./);
		assert.doesNotMatch(first!, /Second committed solution\./);
		assert.match(second!, /Second assessed\.[\s\S]*Second committed solution\./);
		assert.doesNotMatch(second!, /First committed solution\./);
	});

	it("keeps a confirmed solution when unrelated IDs repeat alongside legacy assistant text", async () => {
		const chat = createChat("Mixed practice history", "practice");
		const turns = [
			{ id: "p", name: "problem", args: { statement: "Saved prompt.", modelSolution: "Saved solution." } },
			{ id: "c", name: "conclude", args: { outcome: "solved", verdict: "Saved verdict." } },
			{ id: "x", name: "read", args: {} },
			{ id: "x", name: "read", args: {} },
		];
		saveMessages(chat.id, [
			...turns.flatMap(({ id, name, args }, i) => [
				{ id: `call-${i}`, role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] },
				{ id: `ack-${i}`, role: "toolResult", toolName: name, toolCallId: id, isError: false },
			]),
			{ id: "old-text", role: "assistant", content: "Legacy text." },
		]);
		const res = await GET(new Request("http://x/api"), { params: Promise.resolve({ id: chat.id }) });
		assert.equal(res.status, 200);
		assert.match(await res.text(), /Saved verdict\.[\s\S]*Saved solution\.[\s\S]*Legacy text\./);
	});

	it("an empty session exports the header and creation time", async () => {
		const chat = createChat("Quiet one");
		const res = await GET(new Request("http://x/api"), { params: Promise.resolve({ id: chat.id }) });
		assert.equal(res.status, 200);
		const body = await res.text();
		assert.match(body, /^# Quiet one\n\n\*\*Created:\*\* [^\n]+$/);
		assertCreationTime(body, chat.createdAt);
	});
});

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});
