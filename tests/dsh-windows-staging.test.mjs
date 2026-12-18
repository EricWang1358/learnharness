import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DSH_RUNTIME_FILES } from "../scripts/dsh-runtime-files.mjs";
import packDshServer from "../scripts/pack-dsh-server.cjs";

test("Windows installer accepts only current DSH sources and refuses private modules or stale workers", t => {
	const fixtureDir = mkdtempSync(join(tmpdir(), "lh-windows-stage-"));
	t.after(() => rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 4 }));
	// A runner's temp path may be an alias. Start this fixture at its
	// canonical root; the packager must still reject redirected stages.
	const projectDir = realpathSync.native(fixtureDir);
	const staged = join(projectDir, ".next", "dsh");
	const source = join(projectDir, "runtime", "dsh");
	const server = join(projectDir, ".next", "standalone");
	const appOutDir = join(projectDir, "app");
	const pack = () => packDshServer({ appOutDir, packager: { info: { projectDir } } });
	for (const dir of [source, join(staged, "node_modules"), join(server, ".next")]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(server, "server.js"), "");
	writeFileSync(join(server, ".next", "BUILD_ID"), "test");
	for (const name of DSH_RUNTIME_FILES) {
		writeFileSync(join(source, name), name);
		writeFileSync(join(staged, name), name);
	}
	for (const name of ["node.exe", "LICENSE-node"]) writeFileSync(join(staged, name), "");
	writeFileSync(join(staged, "windows-product.ts"), "private");
	assert.throws(pack, /Unexpected DSH runtime file/);
	rmSync(join(staged, "windows-product.ts"));
	writeFileSync(join(staged, "worker.ts"), "stale");
	assert.throws(pack, /Outdated DSH runtime/);
	writeFileSync(join(staged, "worker.ts"), "worker.ts");
	rmSync(join(staged, "workspace.ts"));
	assert.throws(pack, /Incomplete DSH runtime/);
	writeFileSync(join(staged, "workspace.ts"), "workspace.ts");
	const keep = [
		"dsh/node_modules/@deepseek-ai/dsh-feature/lib/index.js",
		"dsh/node_modules/@deepseek-ai/dsh-feature/src/example.d.ts",
		"dsh/node_modules/@deepseek-ai/dsh-sdk-app/lib/types/api.d.ts",
		"dsh/node_modules/@deepseek-ai/libreoffice-kit/frame-forwarding/lib/index.d.ts",
		"dsh/node_modules/@deepseek-ai/dsh-feature/locale/zh.json",
		"dsh/node_modules/@types/node/index.d.ts",
		"dsh/node_modules/example/index.d.ts",
		"standalone/node_modules/pdfjs-dist/legacy/build/pdf.mjs",
		"standalone/node_modules/pdfjs-dist/cmaps/font.map",
		"standalone/plugin-authoring/types/sdk.d.ts",
		"standalone/public/plugin-authoring/plugins.zip",
	];
	const prune = [
		"dsh/node_modules/@deepseek-ai/dsh-feature/lib/index.js.map",
		"dsh/node_modules/@deepseek-ai/dsh-feature/lib/types/test.d.ts",
		"dsh/node_modules/openai/request.d.mts",
		"dsh/node_modules/openai/request.d.mts.map",
		"standalone/.next/node_modules/pdfjs-dist-1234567890abcdef/legacy/build/pdf.mjs.map",
		"standalone/node_modules/pdfjs-dist/legacy/build/pdf.mjs.map",
	];
	for (const name of keep.concat(prune)) {
		const file = join(projectDir, ".next", name);
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, name);
	}
	pack();
	for (const name of keep) assert.equal(readFileSync(join(appOutDir, "resources", "server", name), "utf8"), name);
	for (const name of prune) {
		assert.throws(() => readFileSync(join(appOutDir, "resources", "server", name)), { code: "ENOENT" });
		assert.equal(readFileSync(join(projectDir, ".next", name), "utf8"), name);
	}
	for (const name of DSH_RUNTIME_FILES) {
		assert.equal(readFileSync(join(appOutDir, "resources", "server", "dsh", name), "utf8"), name);
	}
});

test("installer text blocks restore exact bytes, isolate changes and never touch native files", async t => {
	const { textPayload } = await import("../scripts/dsh-installer-payload.mjs");
	const { default: restore } = await import("../build/dsh-restore.cjs");
	const { createHash } = await import("node:crypto");
	const scratch = mkdtempSync(join(tmpdir(), "lh-课堂 安装-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 4 }));
	const files = new Map([
		["standalone/.next/static/chunks/client.js", "\uFEFF/* 课堂 */\r\n"],
		["standalone/.next/server/chunks/index.js", "console.log(1)"],
		["standalone/node_modules/pdfjs-dist/package.json", "{}\n"],
		["dsh/node_modules/@deepseek-ai/dsh-ui/LICENSE", "copyright"],
		["dsh/node_modules/tool/locale/zh-CN.json", '{"a":"编程 🧑‍💻"}'],
		["dsh/node_modules/empty/index.ts", ""],
	]);
	const server = join(scratch, "resources", "server");
	const input = join(scratch, "sample");
	const build = (subdir, order) => {
		const groups = textPayload(join(scratch, subdir));
		for (const [name, data] of order) {
			const path = join(server, name);
			mkdirSync(join(path, ".."), { recursive: true });
			writeFileSync(input, data);
			assert.ok(groups.collect(name, input, Buffer.byteLength(data)));
		}
		for (const path of ["dsh/node.exe", "dsh/worker.ts", "standalone/server.js", "dsh/node_modules/voice/runtime.node",
			"dsh/node_modules/@deepseek-ai/libreoffice-kit/scripts/run.js", "standalone/plugin-authoring/sdk.ts"]) {
			assert.equal(groups.collect(path, input, 6), false);
		}
		writeFileSync(input, Buffer.from([0x80, 0x81]));
		assert.equal(groups.collect("dsh/node_modules/example/binary.js", input, 2), false);
		assert.equal(groups.collect("dsh/node_modules/example/large.js", input, restore.MAX_FILE + 1), false);
		return groups.write();
	};
	const parts = build("a", files);
	assert.equal(parts.count, files.size);
	assert.equal(parts.indexHash, build("b", [...files].reverse()).indexHash);
	const changed = new Map(files);
	changed.set("standalone/.next/server/chunks/index.js", "console.log(2)");
	assert.notEqual(parts.indexHash, build("c", changed).indexHash);
	const index = sub => JSON.parse(readFileSync(join(scratch, sub, "index.json"), "utf8"));
	const next = index("c");
	assert.equal(index("a").filter((hash, i) => hash !== next[i]).length, 1);
	const restoreAll = () => {
		let count = 0;
		for (let i = 0; i < restore.BATCHES; i++) count += restore.restoreBatch(server, join(scratch, "a"), parts.indexHash, i);
		return count;
	};
	assert.equal(restoreAll(), files.size);
	assert.equal(restore.verifyServer(server, files.size), files.size);
	for (const [name, data] of files) assert.ok(readFileSync(join(server, name)).equals(Buffer.from(data)));
	const interrupted = join(server, "standalone/.next/server/chunks/index.js");
	rmSync(interrupted);
	assert.equal(restoreAll(), files.size, "resume an interrupted deployment without replacing identical files");
	assert.equal(readFileSync(interrupted, "utf8"), files.get("standalone/.next/server/chunks/index.js"));
	writeFileSync(interrupted, "console.log(2)");
	assert.throws(restoreAll, { code: "EEXIST" });
	assert.equal(readFileSync(interrupted, "utf8"), "console.log(2)", "never overwrite a different file");
	assert.throws(() => restore.verifyServer(server, files.size + 1), /Incomplete server/);
	const header = (await import("../scripts/dsh-installer-payload.mjs")).serverInclude;
	for (const name of ["standalone/server.js", "standalone/.next/BUILD_ID", "dsh/worker.ts", "dsh/node.exe"]) {
		mkdirSync(join(server, name, ".."), { recursive: true });
		writeFileSync(join(server, name), name);
	}
	const extra = { ...parts, count: 9, kib: 36 };
	const include = header(server, "lh-server-xyzABC", extra);
	assert.ok(include.includes("!define LH_SERVER_COUNT " + (files.size + 4 + 9) + "\n"));
	assert.ok(include.includes("!define LH_TEXT_INDEX " + parts.indexHash));
	assert.ok(include.includes(createHash("sha256").update(readFileSync(new URL("../build/dsh-restore.cjs", import.meta.url))).digest("hex")));
});

test("corrupt blocks, unsafe paths and linked directories fail closed", async t => {
	const { default: restore } = await import("../build/dsh-restore.cjs");
	const { brotliCompressSync } = await import("node:zlib");
	const { symlinkSync } = await import("node:fs");
	const scratch = mkdtempSync(join(tmpdir(), "lh-blocks-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 4 }));
	const server = join(scratch, "server");
	mkdirSync(join(server, "dsh", "node_modules"), { recursive: true });
	const outside = join(scratch, "external");
	mkdirSync(outside);
	symlinkSync(outside, join(server, "dsh/node_modules/alias"), "junction");
	const run = name => {
		const blob = brotliCompressSync(JSON.stringify([[name, "data"]]));
		const index = JSON.stringify(Array(restore.BATCHES * restore.PER_BATCH).fill(restore.digest(blob)));
		writeFileSync(join(scratch, "index.json"), index);
		writeFileSync(join(scratch, "0.br"), blob);
		return restore.restoreBatch(server, scratch, restore.digest(index), 0);
	};
	assert.throws(() => run("dsh/node_modules/alias/write.js"), /Invalid server directory/);
	assert.throws(() => readFileSync(join(outside, "write.js")), { code: "ENOENT" });
	for (const name of ["dsh/node_modules/../../other.js", "standalone/.next/server/x:meta.js",
		"dsh/node_modules/abc\\..\\x.js", "dsh/node_modules/con.js", "/outside/file.js", "dsh/node_modules/foo./x.js"]) {
		assert.throws(() => run(name), /Invalid text asset/);
	}
	assert.throws(() => restore.restoreBatch(server, scratch, "invalid", 0), /Incorrect text index/);
	assert.throws(() => restore.restoreBatch(server, scratch, "invalid", restore.BATCHES), /Invalid batch/);
	const digest = restore.digest(readFileSync(join(scratch, "index.json")));
	writeFileSync(join(scratch, "0.br"), "corrupt");
	assert.throws(() => restore.restoreBatch(server, scratch, digest, 0), /Incorrect text block/);
	assert.throws(() => restore.verifyServer(server, 1), /Unexpected link/);
});
