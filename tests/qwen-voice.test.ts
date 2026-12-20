import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { isLocalDictationEngine } from "../src/core/dictation.ts";
import { parseDictationSettingsBody } from "../src/server/settings-body.ts";
import { createLocalSttModel, modelBytes, modelFileUrl } from "../src/server/local-stt/model.ts";
import QWEN from "../src/server/local-stt/qwen-manifest.cjs";
import { readAsset } from "../src/server/local-stt/runtime-bundle.ts";

function file(name: string, data: Buffer | string) {
	return { name, size: Buffer.byteLength(data), sha256: createHash("sha256").update(data).digest("hex") };
}

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-qwen-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const dir = path.join(root, "model");
	const source = path.join(root, "source");
	const spec = {
		...QWEN, files: [file("model.gguf", "weights")],
		runtime: { ...QWEN.runtime, folder: "cuda", archive: file("bundle.zip", "pinned"),
			files: [file("runtime.dll", "cuda"), file("test.exe", "data")] },
	};
	fs.mkdirSync(path.join(source, "cuda"), { recursive: true });
	fs.writeFileSync(path.join(source, "model.gguf"), "weights");
	fs.writeFileSync(path.join(source, "cuda", "runtime.dll"), "cuda");
	fs.writeFileSync(path.join(source, "cuda", "test.exe"), "data");
	const model = createLocalSttModel({ spec, dir, fetchImpl: async () => { throw Error("No network during import"); } });
	return { source, dir, model, spec };
}

test("Qwen is a local, pinned optional download, with a strict boolean preference", () => {
	assert.ok(isLocalDictationEngine(QWEN.id));
	assert.equal(modelBytes(QWEN), 3_122_032_398);
	assert.ok(QWEN.files[0]);
	assert.match(modelFileUrl(QWEN, QWEN.files[0].name), /\/resolve\/[a-f0-9]{40}\//);
	assert.match(QWEN.runtime.url, /^https:\/\/github\.com\/CrispStrobe\/CrispASR\/releases\/download\/v[\d.]+\//);
	for (const item of [...QWEN.files, QWEN.runtime.archive, ...QWEN.runtime.files]) {
		assert.match(item.sha256, /^[a-f0-9]{64}$/);
		assert.equal(path.basename(item.name), item.name);
	}
	for (const qwenPreload of [true, false]) {
		const settings = { engine: "qwen3-asr", qwenPreload };
		assert.deepEqual(parseDictationSettingsBody(settings), { ok: true, settings });
	}
	assert.equal(parseDictationSettingsBody({ qwenPreload: "true" }).ok, false);
});

test("expanded offline import checks every binary, rejects extra files on disk, and removes only its copy", async t => {
	const { model, source, dir } = fixture(t);
	assert.equal(model.status().state, "missing");
	await model.download(source);
	assert.equal(model.status().state, "ready");
	assert.equal(await model.verify(), true);
	const extra = path.join(dir, "cuda", "extra.dll");
	fs.writeFileSync(extra, "");
	assert.equal(model.directory(), null);
	fs.unlinkSync(extra);
	fs.writeFileSync(path.join(dir, "cuda", "test.exe"), "fake");
	assert.equal(await model.verify(), false);
	await model.remove();
	assert.equal(fs.existsSync(dir), false);
	assert.ok(fs.existsSync(path.join(source, "cuda", "test.exe")));
});

test("a wrong runtime hash or archive never publishes the model", async t => {
	const { model, source, dir } = fixture(t);
	fs.writeFileSync(path.join(source, "cuda", "runtime.dll"), "fake");
	await assert.rejects(model.download(source), /checksum/);
	assert.equal(model.directory(), null);
	fs.renameSync(path.join(source, "cuda"), path.join(source, "other"));
	fs.writeFileSync(path.join(source, "bundle.zip"), "wrong!");
	await assert.rejects(model.download(source), /checksum/);
	assert.equal(fs.existsSync(dir + ".partial"), false);
	assert.equal(fs.existsSync(dir), false);
});

test("a pinned ZIP downloads and unpacks through the same installer used by Main", { skip: process.platform !== "win32" }, async t => {
	const { source, spec, dir } = fixture(t);
	const archive = path.join(source, "bundle.zip");
	execFileSync(path.join(process.env.SystemRoot!, "System32", "tar.exe"), ["-acf", archive, "cuda"], { cwd: source, windowsHide: true });
	const zip = fs.readFileSync(archive);
	spec.runtime.archive = file("bundle.zip", zip);
	const requests: string[] = [];
	const model = createLocalSttModel({ dir, spec, fetchImpl: async url => {
		requests.push(String(url));
		return new Response(url === spec.runtime.url ? new Uint8Array(zip) : "weights");
	} });
	await model.download();
	assert.deepEqual(requests, [modelFileUrl(spec, "model.gguf"), spec.runtime.url]);
	assert.equal(await model.verify(), true);
	assert.equal(fs.existsSync(path.join(dir, "bundle.zip")), false);
	await model.remove();
	await model.download(source);
	assert.equal(await model.verify(), true);
	assert.equal(requests.length, 2);
});

test("a broken transfer resumes at the next byte, discarding a full response to a partial request", async () => {
	const ranges: string[] = [];
	const stream = readAsset(async (_url, init) => {
		ranges.push(new Headers(init?.headers).get("range")!);
		if (ranges.length === 1) return new Response("abc", { status: 206, headers: { "Content-Range": "bytes 0-5/6" } });
		if (ranges.length === 2) return new Response("abcdef");
		return new Response("def", { status: 206, headers: { "Content-Range": "bytes 3-5/6" } });
	}, "https://example.test/model", 6, new AbortController().signal);
	let text = "";
	for await (const chunk of stream) text += chunk;
	assert.deepEqual(ranges, ["bytes=0-5", "bytes=3-5", "bytes=3-5"]);
	assert.equal(text, "abcdef");
});
