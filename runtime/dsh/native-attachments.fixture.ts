import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { brandString } from "@deepseek-ai/dsh-brand";
import type { SessionPromptRequest, SessionRequestId } from "@deepseek-ai/dsh-api-session-controller";
import type {} from "@deepseek-ai/dsh-client-file-upload";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type { LessonResult } from "../../src/core/contracts/dsh-classroom.ts";
import { startHost } from "./host.ts";

const results: LessonResult[] = [];
const waiting: (() => void)[] = [];
const host = await startHost((_id, _busy, result) => {
	if (!result?.nativeInputs?.length) return;
	results.push(result);
	waiting.shift()?.();
});

async function next(index: number) {
	while (results.length <= index) await new Promise<void>(resolve => waiting.push(resolve));
	return results[index]!;
}

async function* bytes(text: string) {
	yield Buffer.from(text);
}

const sessionId = brandString<SessionId>("native-file-interaction");
const options = {
	sessionId,
	instructions: "Teach from native input.",
	model: { provider: "classroom", model: "tutor" },
};
const expectedFile = "expected-native-inputs.json";

async function exercise() {
	const lesson = await host.openLesson(options);
	const upload = (name: string, text: string) => host.ctx.fileUploads.uploadStream({ sessionId, name, data: bytes(text) });
	const native = (id: string, content: SessionPromptRequest["content"]) => host.ctx.sessionController.prompt({
		sessionId, requestId: brandString<SessionRequestId>(id), mode: "queue", content,
	}, new AbortController().signal);

	const first = await upload("C:\\fixture-only\\notes.md", "bytes stay inside DSH");
	const second = await upload("quiz.txt", "?");
	const imageData = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
	const image = await host.ctx.fileUploads.uploadImageStream({
		sessionId, mediaType: "image/png",
		data: (async function* () { yield imageData; })(),
	});
	assert.deepEqual(await native("native-mixed-files", [
		{ type: "text", text: "Keep this wording." },
		{ type: "file", receiptId: first.receiptId },
		{ type: "file", receiptId: image.receiptId },
		{ type: "file", receiptId: second.receiptId },
	]), { accepted: true });
	const mixed = await next(0);
	assert.equal(mixed.nativeInputs?.length, 1);
	assert.equal(mixed.nativeInputs[0]?.text, "Keep this wording.");
	assert.equal(mixed.nativeInputs[0]?.images?.length, 1);
	assert.deepEqual(mixed.nativeInputs[0]?.files, [
		{ name: "notes.md", bytes: Buffer.byteLength("bytes stay inside DSH") },
		{ name: "quiz.txt", bytes: 1 },
	]);
	assert.doesNotMatch(JSON.stringify(mixed), /fixture-only|sha256:|bytes stay inside DSH/);

	// Test the native 255-byte name bound with multibyte text and keep bidi
	// format controls from changing how the classroom label reads.
	const longName = "\u202e" + "🧪".repeat(70);
	const fileOnly = await upload(longName, "");
	assert.equal(Buffer.byteLength(fileOnly.file.name), 255);
	assert.deepEqual(await native("native-file-only", [{ type: "file", receiptId: fileOnly.receiptId }]), { accepted: true });
	const only = await next(1);
	assert.deepEqual(only.nativeInputs?.map(({ text, files }) => [text, files]), [
		["", [{ name: "�" + "🧪".repeat(63), bytes: 0 }]],
	]);
	await writeFile(expectedFile, JSON.stringify(only.nativeInputs), "utf8");
	await lesson.close();
}

try {
	if (process.argv[2] === "reopen") {
		const expected: unknown = JSON.parse(await readFile(expectedFile, "utf8"));
		const restored = await host.openLesson(options, true);
		assert.deepEqual(restored.result("", true).nativeInputs, expected);
		await restored.close();
	} else {
		await exercise();
	}
} finally {
	await host.close();
}
