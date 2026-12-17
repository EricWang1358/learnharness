import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createLocalSttModel, SENSEVOICE, WHISPER_TURBO } from "../src/server/local-stt/model.ts";
import { DSH_CLIP_SECONDS } from "../src/core/dictation.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-dsh-voice-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.LH_AUTH_FILE = path.join(tmp, "auth.json");
process.env.LH_DATA_DIR = path.join(tmp, "data");
process.env.LH_IGNORE_ENV_KEYS = "1";
process.env.LH_DSH_DESKTOP_PROVIDERS = "1";
fs.writeFileSync(process.env.LH_AUTH_FILE, JSON.stringify({ DEEPGRAM_API_KEY: "unused", GROQ_API_KEY: "unused", SILICONFLOW_API_KEY: "mock-silicon", GEMINI_API_KEY: "mock-google" }));
const { batchTranscriptionPost } = await import("../src/server/batch-stt.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const { GET } = await import("../app/api/settings/route.ts");
const { manageLocalStt } = await import("../src/server/local-stt/http.ts");
const recording = (engine: string, size = 64) => new Request("http://localhost/api/stt/transcribe/" + engine, {
	method: "POST", body: new Uint8Array(size), headers: {
		"content-type": "application/octet-stream",
		"x-dictation-config": encodeURIComponent(JSON.stringify({ engine, language: "multi", customBaseUrl: "", customModel: "", groqModel: "whisper-large-v3-turbo" })),
	},
});
const never = async () => { assert.fail("Unexpected request"); };

test("DSH defaults to local SenseVoice even with existing cloud keys", async () => {
	const result = await (await GET()).json();
	assert.equal(result.dictationEngine, "sensevoice");
	assert.deepEqual(new Set(result.availableEngines), new Set(["deepgram", "groq", "siliconflow", "gemini-asr"]));
	assert.doesNotMatch(JSON.stringify(result), /mock-silicon|mock-google/);
	const reply = await batchTranscriptionPost(recording("sensevoice"), "sensevoice", {
		fetchFn: never, local: async (_pcm, _signal, deps) => {
			assert.equal(deps?.model.spec.id, "sensevoice");
			return "今天学微积分";
		},
	});
	assert.deepEqual(await reply.json(), { text: "今天学微积分" });
	assert.equal((await batchTranscriptionPost(recording("groq"), "groq", { local: never, fetchFn: never })).status, 409);
	assert.equal((await batchTranscriptionPost(recording("sensevoice", 32000 * DSH_CLIP_SECONDS + 2), "sensevoice", { local: never, fetchFn: never })).status, 413);
});

test("failure cannot send the clip to a second provider or an edited destination", async () => {
	writeSettings({ version: 1, dictation: { engine: "whisper-turbo" } });
	const response = await batchTranscriptionPost(recording("whisper-turbo"), "whisper-turbo", {
		fetchFn: never, local: async () => { throw new Error("missing"); },
	});
	assert.equal(response.status, 502);
	assert.equal((await batchTranscriptionPost(recording("sensevoice"), "sensevoice", { local: never, fetchFn: never })).status, 409);
	for (const engine of ["siliconflow", "gemini-asr"] as const) {
		writeSettings({ version: 1, dictation: { engine } });
		let calls = 0;
		const reply = await batchTranscriptionPost(recording(engine), engine, { local: never, fetchFn: async (input, init) => {
			calls++;
			const url = new URL(String(input));
			const headers = new Headers(init?.headers);
			if (engine === "siliconflow") {
				assert.equal(url.host, "api.siliconflow.cn");
				assert.equal(headers.get("authorization"), "Bearer mock-silicon");
				assert.equal((init?.body as FormData).get("model"), "FunAudioLLM/SenseVoiceSmall");
				return Response.json({ text: "测试" });
			}
			assert.equal(url.host, "generativelanguage.googleapis.com");
			assert.equal(headers.get("x-goog-api-key"), "mock-google");
			assert.equal(JSON.parse(String(init?.body)).contents[0].parts[0].inlineData.mimeType, "audio/wav");
			return Response.json({ candidates: [{ content: { parts: [{ text: "测试" }] } }] });
		} });
		assert.equal(calls, 1);
		assert.deepEqual(await reply.json(), { text: "测试" });
		let denied = 0;
		const failure = await batchTranscriptionPost(recording(engine), engine, {
			local: never, fetchFn: async () => { denied++; return new Response("private detail", { status: 429 }); },
		});
		assert.equal(denied, 1);
		assert.equal(failure.status, 502);
		assert.doesNotMatch(await failure.text(), /private detail/);
	}
});

test("each model has its own state and pinned digest, unknown selections are rejected", async () => {
	for (const spec of [SENSEVOICE, WHISPER_TURBO]) {
		for (const file of spec.files) assert.match(file.sha256, /^[a-f0-9]{64}$/);
		const status = await (await manageLocalStt(new Request("http://localhost/api/stt/local?engine=" + spec.id))).json();
		assert.equal(status.model.id, spec.id);
		assert.equal(status.model.state, "missing");
		assert.equal(path.basename(status.location), spec.id);
	}
	assert.equal((await manageLocalStt(new Request("http://localhost/api/stt/local?engine=other"))).status, 404);
});

test("verified existing files are copied offline, same-size corruption is detected, and the source survives removal", async () => {
	const source = path.join(tmp, "source"), dir = path.join(tmp, "model");
	fs.mkdirSync(source);
	const file = { name: "tokens.txt", size: 3, sha256: createHash("sha256").update("abc").digest("hex") };
	fs.writeFileSync(path.join(source, file.name), "abc");
	const model = createLocalSttModel({ spec: { ...SENSEVOICE, files: [file] }, dir, fetchImpl: never });
	await model.download(source);
	assert.equal(await model.verify(), true);
	fs.writeFileSync(path.join(dir, file.name), "xyz");
	assert.equal(await model.verify(), false);
	await model.remove();
	assert.equal(fs.readFileSync(path.join(source, file.name), "utf8"), "abc");
	await assert.rejects(model.download(tmp), /模型文件/);
	assert.equal(model.status().state, "missing");
	const requests: string[] = [];
	const mirror = createLocalSttModel({ spec: { ...SENSEVOICE, files: [file] }, dir, fetchImpl: async input => {
		requests.push(String(input)); return new Response(requests.length === 1 ? "xyz" : "abc");
	} });
	await mirror.download();
	assert.equal(await mirror.verify(), true);
	assert.match(requests[1]!, /modelscope/);
});
