import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import packDshServer from "./pack-dsh-server.cjs";

const require = createRequire(import.meta.url);

// Keep the stock NSIS installation, shortcuts, update cache and blockmap.
// Stage the large server tree separately to avoid a second per-file copy.
export function serverInclude(server, stage) {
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
		"!define LH_SERVER_COUNT " + count,
		"!define LH_SERVER_KIB " + Math.ceil(bytes / 1024),
		"!define LH_NODE_HASH " + hash("dsh/node.exe"),
		"!define LH_WORKER_HASH " + hash("dsh/worker.ts"),
		"!define LH_STANDALONE_HASH " + hash("standalone/server.js"),
		"!define LH_WEB_HASH " + hash("standalone/.next/BUILD_ID"),
		'!include "${BUILD_RESOURCES_DIR}\\dsh-server.nsh"',
		"",
	].join("\n");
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
	packDshServer({ appOutDir: stage, packager: { info: { projectDir: project } } });
	const header = join(stage, "payload.nsh");
	const payload = join(stage, "server.7z");
	writeFileSync(header, serverInclude(server, basename(stage)), { flag: "wx" });
	// Same archive options as the x64 NSIS differential installer. Solid
	// archives turn a tiny change into a full download. Other 7z filters can
	// cause the bundled NSIS plugin to silently skip native modules.
	const { archive } = require("app-builder-lib/out/targets/archive");
	await archive("7z", payload, server, {
		withoutDir: true, compression: "normal", installTimeDecodable: true, solid: false, dictSize: 1,
	});
	delete config.afterPack;
	config.nsis.include = header;
	config.nsis.preCompressedFileExtensions = [];
	return installer => {
		const resources = join(out, "win-unpacked", "resources");
		const target = join(resources, "server");
		if (realpathSync.native(resources) !== resources || realpathSync.native(server) !== server ||
			existsSync(target) || statSync(installer).size <= statSync(payload).size) {
			throw new Error("Missing or unexpected NSIS server payload");
		}
		// Retain a complete win-unpacked tree for the installer smoke tests.
		renameSync(server, target);
	};
}
