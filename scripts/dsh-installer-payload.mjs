import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";
import packDshServer from "./pack-dsh-server.cjs";
import { addQuickCatalog } from "./dsh-quick-pack.mjs";
import restore from "../build/dsh-restore.cjs";

const { BATCHES, PER_BATCH, MAX_FILE, MAX_BLOCK, digest, isTextAsset } = restore;
const compress = promisify(brotliCompress);

const require = createRequire(import.meta.url);

// Stable path hashing isolates changes to one small Brotli block. Keep
// the more frequently changing web assets separate from DSH dependencies.
// Unchanged blocks are byte-identical for the NSIS differential updater.
export function textPayload(dir) {
	const buckets = Array.from({ length: BATCHES * PER_BATCH }, () => []);
	let count = 0, kib = 0;
	function collect(name, file, size) {
		if (size > MAX_FILE || !isTextAsset(name)) return false;
		const bytes = readFileSync(file);
		const body = bytes.toString("utf8");
		if (!Buffer.from(body).equals(bytes)) return false;
		const key = createHash("sha256").update(name).digest()[0];
		const web = name.startsWith("standalone/");
		// Preserve blocks 0-63 byte for byte for existing installations.
		// Medium text gets separate dependency and web blocks (64-95).
		const bucket = size <= 16 * 1024 ? (web ? 48 + key % 16 : key % 48) : (web ? 80 : 64) + key % 16;
		buckets[bucket].push([name, body]);
		count++;
		kib += Math.ceil(size / 4096) * 4;
		return true;
	}
	async function write() {
		mkdirSync(dir);
		const hashes = new Array(buckets.length);
		let next = 0;
		// Bound transient buffers even on hosts with a large libuv pool.
		await Promise.all(Array.from({ length: 4 }, async () => {
			while (next < buckets.length) {
				const i = next++;
				const entries = buckets[i];
				entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
				const json = JSON.stringify(entries);
				entries.length = 0;
				if (Buffer.byteLength(json) > MAX_BLOCK) throw new Error("Oversized installer text block " + i);
				const data = await compress(json, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } });
				writeFileSync(join(dir, i + ".br"), data, { flag: "wx" });
				hashes[i] = digest(data);
			}
		}));
		const index = JSON.stringify(hashes);
		writeFileSync(join(dir, "index.json"), index, { flag: "wx" });
		return { count, kib, indexHash: digest(index) };
	}
	return { collect, write };
}

// Keep the stock NSIS installation, shortcuts, update cache and blockmap.
// Stage the large server tree separately to avoid a second per-file copy.
export function serverInclude(server, stage, text = { count: 0, kib: 0, indexHash: "" }) {
	if (!/^lh-server-[a-zA-Z0-9]{6}$/.test(stage)) throw new Error("Invalid installer stage");
	let count = 0, bytes = 0;
	for (const entry of readdirSync(server, { recursive: true, withFileTypes: true })) {
		if (entry.isDirectory()) continue;
		if (!entry.isFile()) throw new Error("Unexpected link in server payload");
		const { size } = statSync(join(entry.parentPath, entry.name));
		count++;
		// Reserve a whole cluster even for small files on a typical NTFS volume.
		bytes += Math.ceil(size / 4096) * 4096;
	}
	const hash = file => createHash("sha256").update(readFileSync(join(server, file))).digest("hex");
	return [
		'!define LH_SERVER_ARCHIVE "${PROJECT_DIR}\\dist\\' + stage + '\\server.7z"',
		'!define LH_TEXT_DIR "${PROJECT_DIR}\\dist\\' + stage + '\\text"',
		"!define LH_TEXT_INDEX " + text.indexHash,
		"!define LH_TEXT_BATCHES " + BATCHES,
		"!define LH_RESTORE_HASH " + digest(readFileSync(new URL("../build/dsh-restore.cjs", import.meta.url))),
		"!define LH_SERVER_COUNT " + (count + text.count),
		"!define LH_SERVER_KIB " + (Math.ceil(bytes / 1024) + text.kib),
		"!define LH_NODE_HASH " + hash("dsh/node.exe"),
		"!define LH_WORKER_HASH " + hash("dsh/worker.ts"),
		"!define LH_STANDALONE_HASH " + hash("standalone/server.js"),
		"!define LH_WEB_HASH " + hash("standalone/.next/BUILD_ID"),
		'!include "${BUILD_RESOURCES_DIR}\\dsh-server.nsh"',
		"",
	].join("\n");
}

// The real user installer must never run on the build machine. Compile
// just its payload hooks with the pinned NSIS toolset. This also makes
// win-unpacked the actual result of extraction, not a pre-install copy.
async function verifyPayload(project, stage, header, toolset) {
	const { getMakeNsisPath, getNsisPluginsPath } = require("app-builder-lib/out/toolsets/windows");
	const compiler = await getMakeNsisPath(toolset);
	const plugins = await getNsisPluginsPath(toolset);
	const stdUtils = require.resolve("app-builder-lib/templates/nsis/include/StdUtils.nsh");
	const options = { cwd: stage, windowsHide: true, stdio: "inherit", timeout: 15 * 60 * 1000 };
	execFileSync(compiler.path, [
		"/V1", "/INPUTCHARSET", "UTF8", "/DPROJECT_DIR=" + project, "/DBUILD_RESOURCES_DIR=" + join(project, "build"),
		"/DLH_TEST_DIR=" + stage, "/DLH_HEADER=" + header, "/DLH_STDUTILS=" + stdUtils,
		"/DLH_PLUGINS=" + join(plugins, "x86-unicode"), join(project, "build/dsh-verify.nsi"),
	], { ...options, env: { ...process.env, ...compiler.env } });
	const started = Date.now();
	const exe = join(stage, "verify.exe");
	execFileSync(exe, [], options);
	unlinkSync(exe);
	const actual = join(stage, "fixture/resources/server");
	if (realpathSync.native(actual) !== actual) throw new Error("Unexpected verification output");
	require("../electron/dsh-startup.cjs").checkDshInstallation(actual);
	console.log("[DSH] verified NSIS payload and startup marker in " + (Date.now() - started) + " ms");
	return actual;
}

export async function stageInstallerServer(project, config) {
	const dist = resolve(project, "dist");
	const out = resolve(config.directories.output);
	if (realpathSync.native(dist) !== dist || out !== join(dist, "dsh-windows") ||
		realpathSync.native(out) !== out || config.afterPack !== "./scripts/pack-dsh-server.cjs" ||
		config.win.target.length !== 1 || config.win.target[0].target !== "nsis" || config.win.target[0].arch.join() !== "x64") {
		throw new Error("Expected the Windows x64 Release output directory");
	}
	const stage = mkdtempSync(join(dist, "lh-server-"));
	const server = join(stage, "resources", "server");
	const textDir = join(stage, "text");
	const text = textPayload(textDir);
	await packDshServer({ appOutDir: stage, packager: { info: { projectDir: project } }, collectText: text.collect });
	const header = join(stage, "payload.nsh");
	const payload = join(stage, "server.7z");
	// Same archive options as the x64 NSIS differential installer. Solid
	// archives turn a tiny change into a full download. Other 7z filters can
	// cause the bundled NSIS plugin to silently skip native modules.
	const { archive } = require("app-builder-lib/out/targets/archive");
	// The 7z input tree is sealed. Its encoder and the independent text
	// blocks can run together without changing either archive's contents.
	const [parts] = await Promise.all([
		text.write(),
		archive("7z", payload, server, {
			withoutDir: true, compression: "normal", installTimeDecodable: true, solid: false, dictSize: 1,
		}),
	]);
	writeFileSync(header, serverInclude(server, basename(stage), parts), { flag: "wx" });
	const verified = await verifyPayload(project, stage, header, config.toolsets.nsis);
	addQuickCatalog(verified, stage, config);
	config.afterExtract = "./scripts/dsh-quick-pack.mjs";
	delete config.afterPack;
	config.nsis.include = header;
	config.nsis.preCompressedFileExtensions = [];
	return installer => {
		const resources = join(out, "win-unpacked", "resources");
		const target = join(resources, "server");
		if (realpathSync.native(resources) !== resources || realpathSync.native(verified) !== verified ||
			existsSync(target) || statSync(installer).size <= statSync(payload).size) {
			throw new Error("Missing or unexpected NSIS server payload");
		}
		// Retain a complete win-unpacked tree for the installer smoke tests.
		renameSync(verified, target);
		return join(stage, "electron-blocks.json");
	};
}
