import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { isLocalDictationEngine, isQwenDictationEngine } from "../src/core/dictation.ts";
import { parseDictationSettingsBody } from "../src/server/settings-body.ts";
import { createLocalSttModel, modelBytes, modelFileUrl } from "../src/server/local-stt/model.ts";
import QWEN from "../src/server/local-stt/qwen-manifest.cjs";
import { createSharedRuntime, readAsset } from "../src/server/local-stt/runtime-bundle.ts";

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
	assert.ok(isLocalDictationEngine(QWEN.q4.id));
	assert.ok(isQwenDictationEngine(QWEN.q4.id));
	assert.equal(QWEN.runtime, QWEN.q4.runtime);
	assert.equal(modelBytes(QWEN.q4), 2_222_518_030);
	assert.equal(modelBytes(QWEN), 3_122_032_398);
	assert.ok(QWEN.files[0]);
	assert.match(modelFileUrl(QWEN, QWEN.files[0].name), /\/resolve\/[a-f0-9]{40}\//);
	assert.match(QWEN.runtime.url, /^https:\/\/github\.com\/CrispStrobe\/CrispASR\/releases\/download\/v[\d.]+\//);
	for (const item of [...QWEN.files, ...QWEN.q4.files, QWEN.runtime.archive, ...QWEN.runtime.files]) {
		assert.match(item.sha256, /^[a-f0-9]{64}$/);
		assert.equal(path.basename(item.name), item.name);
	}
	for (const engine of [QWEN.id, QWEN.q4.id]) for (const qwenPreload of [true, false]) {
		const settings = { engine, qwenPreload };
		assert.deepEqual(parseDictationSettingsBody(settings), { ok: true, settings });
	}
	assert.equal(parseDictationSettingsBody({ qwenPreload: "true" }).ok, false);
});

function tiers(f: ReturnType<typeof fixture>, fetchImpl: typeof fetch = async () => { throw Error("No downloads expected"); }) {
	const { spec, dir } = f;
	const light = { ...spec, id: QWEN.q4.id, files: [file("light.gguf", "lite")] };
	const shared = createSharedRuntime(dir, spec.runtime, [...light.files, ...spec.files]);
	return {
		q4: createLocalSttModel({ dir, shared, fetchImpl, spec: light }),
		q8: createLocalSttModel({ dir, shared, fetchImpl, spec }),
	};
}

test("a legacy Q8 install accepts only the Q4_K weight, then either tier can be removed independently", async t => {
	const f = fixture(t);
	await f.model.download(f.source);
	const cuda = path.join(f.dir, "cuda", "runtime.dll");
	const original = fs.statSync(cuda);
	const { q4, q8 } = tiers(f);
	assert.equal(q8.directory(), f.dir);
	assert.deepEqual(q4.status(), { state: "missing", totalBytes: 4 });
	fs.renameSync(path.join(f.source, "cuda"), path.join(f.source, "not-needed"));
	fs.writeFileSync(path.join(f.source, "light.gguf"), "lite");
	await q4.download(f.source);
	assert.equal(await q4.verify(), true);
	assert.equal(await q8.verify(), true);
	assert.equal(fs.statSync(cuda).ino, original.ino);
	assert.equal(fs.statSync(cuda).mtimeMs, original.mtimeMs);
	await q8.remove();
	assert.equal(await q4.verify(), true);
	assert.equal(q8.directory(), null);
	await q8.download(f.source);
	await q4.remove();
	assert.equal(await q8.verify(), true);
	await q8.remove();
	assert.equal(fs.existsSync(f.dir), false);
	assert.equal(q4.status().totalBytes, 4 + f.spec.runtime.archive.size);
});

test("Q4_K first, failed Q8 import and cancelled Q8 download all preserve the installed CUDA and Q4_K", async t => {
	const f = fixture(t);
	const { q4, q8 } = tiers(f, async (url, init) => {
		assert.equal(url, modelFileUrl(f.spec, "model.gguf"));
		return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(Error("cancelled"))));
	});
	fs.writeFileSync(path.join(f.source, "light.gguf"), "lite");
	await q4.download(f.source);
	assert.equal(await q4.verify(), true);
	fs.writeFileSync(path.join(f.source, "model.gguf"), "corrupt");
	await assert.rejects(q8.download(f.source), /checksum/);
	assert.equal(await q4.verify(), true);
	const pending = assert.rejects(q8.download(), /cancelled/);
	assert.equal(q8.status().state, "downloading");
	await q8.remove();
	await pending;
	assert.equal(await q4.verify(), true);
	assert.equal(q8.directory(), null);
	await q4.remove();
	assert.equal(fs.existsSync(f.dir), false);
});

test("concurrent first-time installs fetch CUDA only once and never redownload it for an additional tier", { skip: process.platform !== "win32" }, async t => {
	const f = fixture(t);
	const archive = path.join(f.source, "bundle.zip");
	execFileSync(path.join(process.env.SystemRoot!, "System32", "tar.exe"), ["-acf", archive, "cuda"], { cwd: f.source, windowsHide: true });
	const zip = fs.readFileSync(archive);
	f.spec.runtime.archive = file("bundle.zip", zip);
	const requests: string[] = [];
	const { q4, q8 } = tiers(f, async url => {
		requests.push(String(url));
		return new Response(url === f.spec.runtime.url ? new Uint8Array(zip) : String(url).endsWith("light.gguf") ? "lite" : "weights");
	});
	await Promise.all([q4.download(), q8.download(), q4.download()]);
	assert.equal(requests.length, 3);
	assert.equal(await q8.verify(), true);
	assert.equal(await q4.verify(), true);
	await q4.remove();
	await q4.download();
	assert.equal(requests.length, 4);
	assert.equal(requests.filter(url => url === f.spec.runtime.url).length, 1);
	await Promise.all([q8.remove(), q4.remove()]);
	assert.equal(fs.existsSync(f.dir), false);
});

test("a damaged shared runtime cannot be reused on a size match alone", async t => {
	const f = fixture(t);
	const { q4, q8 } = tiers(f);
	await q8.download(f.source);
	fs.writeFileSync(path.join(f.dir, "cuda", "runtime.dll"), "fake");
	assert.equal(await q8.verify(), false);
	fs.writeFileSync(path.join(f.source, "light.gguf"), "lite");
	await q4.download(f.source);
	assert.equal(await q8.verify(), true);
	assert.equal(await q4.verify(), true);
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
