import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DshNativeAttachments } from "../../components/dsh-native-attachments.tsx";
import type { LessonResult } from "../../src/core/contracts/dsh-classroom.ts";
import type { LhMessage } from "../../src/core/native-messages.ts";
import { tutorFixture } from "./upstream.ts";

test("H51b: real DSH native upload projects safe file labels and recovers its attachment-only message", { timeout: 60_000 }, async t => {
	const { home, env, requests } = await tutorFixture(t, () => "Attachment received");
	await appendFile(join(home, "cordis.patch.yml"), "            input: [text, image]\n");
	const fixture = resolve(import.meta.dirname, "../../runtime/dsh/native-attachments.fixture.ts");
	for (const phase of ["send", "reopen"]) {
		await promisify(execFile)(process.execPath, [fixture, phase], {
			cwd: home, env, timeout: 25_000, windowsHide: true, signal: t.signal,
		});
	}
	assert.equal(requests.length, 2, "recovering the native record must not call the model");
	const request = JSON.stringify(requests[0]!.messages);
	assert.match(request, /notes\.md/);
	assert.match(request, /quiz\.txt/);
	assert.match(request, /data:image\/webp/);
	assert.doesNotMatch(request, /bytes stay inside DSH/);
});

test("H51b: a host receipt persists display metadata once without changing learner text or model input", { timeout: 60_000 }, async t => {
	const { home, env, requests } = await tutorFixture(t, () => "Classroom reply");
	process.env.LH_DATA_DIR = join(home, "learnharness");
	const { bindDshChat, nativeTurnChanged } = await import("../../src/server/dsh-chat.ts");
	const { startClassroom } = await import("../../src/server/dsh-classroom.ts");
	const { chatStore } = await import("../../src/store/chats.ts");
	const { GET } = await import("../../app/api/chats/[id]/route.ts");
	const { POST } = await import("../../app/api/chat/route.ts");
	const { GET: STREAM } = await import("../../app/api/chats/[id]/stream/route.ts");
	const { asAgentMessages, toLlmMessages } = await import("../../src/core/native-messages.ts");
	const { projectView } = await import("../../src/core/view.ts");
	const { subscribe } = await import("../../src/core/events.ts");

	const chat = chatStore.createChat("Attachment class");
	const model = { provider: "classroom", model: "tutor" };
	const classroom = startClassroom({ node: process.execPath, entry: resolve(import.meta.dirname, "../../runtime/dsh/worker.ts"), cwd: home, env });
	let release: (() => Promise<void>) | undefined;
	try {
		release = await bindDshChat(classroom, chat.id, model);
		const timestamp = Date.now();
		// The app boundary copies only presentation fields from a native receipt.
		const fixtureFile = { name: "notes.md", bytes: 13, attachmentId: "internal-reference", storagePath: "internal-location" };
		const result: LessonResult = {
			text: "", batch: { questions: [], companions: [] },
			nativeInputs: [{ id: "native-file", text: "", files: [fixtureFile], timestamp, beforeStep: 0 }],
			steps: [{ tools: [], response: {
				...model, id: "native-reply", timestamp, parts: [{ type: "text", text: "File noted" }],
				usage: { inputTokens: 2, outputTokens: 3 },
			} }],
		};
		let recordChanges = 0;
		const unsubscribe = subscribe(event => {
			if (event.type === "record-changed" && event.chatId === chat.id) recordChanges++;
		});
		try {
			for (let i = 0; i < 2; i++) nativeTurnChanged(classroom, chat.id, false, result);
		} finally {
			unsubscribe();
		}
		assert.equal(recordChanges, 1, "the classroom refreshes only for the newly committed native record");
		const params = { params: Promise.resolve({ id: chat.id }) };
		const get = async () => {
			const response = await GET(new Request("http://localhost/api/chats/" + chat.id), params);
			assert.equal(response.status, 200);
			const json = await response.text();
			assert.doesNotMatch(json, /internal-reference|internal-location/);
			return JSON.parse(json) as { messages: LhMessage[] };
		};
		const { messages } = await get();
		assert.deepEqual((await get()).messages, messages);
		assert.deepEqual(messages.map(m => m.id), ["native-file", "native-reply"]);
		assert.equal(chatStore.getChat(chat.id)?.turns?.length, 1);
		assert.equal(messages[0]?.content, "");
		assert.deepEqual(messages[0]?.dshNativeFiles, [{ name: "notes.md", bytes: 13 }]);
		assert.deepEqual(projectView(messages)[0], {
			id: "native-file", role: "user", parts: [], dshNativeFiles: [{ name: "notes.md", bytes: 13 }],
		});
		assert.deepEqual(projectView([{ ...messages[0]!, dshNativeFiles: [fixtureFile] }])[0]?.dshNativeFiles,
			[{ name: "notes.md", bytes: 13 }]);
		const { dshInput: _ownership, ...unbound } = messages[0]!;
		assert.equal(projectView([unbound])[0]?.dshNativeFiles, undefined);
		assert.doesNotMatch(JSON.stringify(toLlmMessages(asAgentMessages(messages))), /notes\.md|dshNativeFiles/);
		assert.equal(requests.length, 0);

		const accepted = await POST(new Request("http://localhost/api/chat", {
			method: "POST",
			body: JSON.stringify({ chatId: chat.id, input: {
				type: "text", text: "Original learner text", dshInput: true,
				dshNativeFiles: [{ name: "not-from-host.md", bytes: 10 }],
			} }),
		}));
		assert.equal(accepted.status, 200, await accepted.text());
		const stream = await STREAM(new Request("http://localhost/stream"), params);
		const wire = await stream.text();
		assert.match(wire, /\[DONE\]/);
		assert.doesNotMatch(wire, /"type":"error"/);
		const authored = (await get()).messages.find(m => m.role === "user" && m.content === "Original learner text");
		assert.ok(authored);
		assert.equal(authored.dshNativeFiles, undefined);
		assert.equal(requests.length, 1);
		assert.doesNotMatch(JSON.stringify(requests[0]?.messages), /not-from-host/);
	} finally {
		try { await release?.(); }
		finally { await classroom.close(); }
	}
});

test("native file labels are rendered as non-interactive text", () => {
	const html = renderToStaticMarkup(createElement(DshNativeAttachments, {
		files: [{ name: "Lab <draft>.md", bytes: 1 }, { name: "Notes [final].txt", bytes: 12 }],
	}));
	assert.match(html, /aria-label="DSH attachments"/);
	assert.match(html, /Lab &lt;draft&gt;\.md/);
	assert.match(html, /Notes \[final\]\.txt/);
	assert.match(html, />1 byte</);
	assert.match(html, />12 bytes</);
	assert.doesNotMatch(html, /<a\b|<button\b|href=|download=/i);
});
