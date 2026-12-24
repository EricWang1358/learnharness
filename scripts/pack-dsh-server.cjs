"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DSH_RUNTIME_FILES } = require("./dsh-runtime-files.mjs");

// The installer can also run against prebuilt .next output. Refuse a
// stale worker, private-beta modules or a profile accidentally left there.
function verifyDshStage(project, staged) {
	const allowed = new Set([...DSH_RUNTIME_FILES, "node.exe", "LICENSE-node", "node_modules"]);
	if (fs.realpathSync.native(staged) !== staged) throw new Error("Unexpected DSH stage");
	for (const entry of fs.readdirSync(staged, { withFileTypes: true })) {
		if (!allowed.delete(entry.name) || !(entry.name === "node_modules" ? entry.isDirectory() : entry.isFile())) {
			throw new Error("Unexpected DSH runtime file");
		}
	}
	if (allowed.size) throw new Error("Incomplete DSH runtime. Run npm run desktop:dsh first.");
	for (const name of DSH_RUNTIME_FILES) {
		if (!fs.readFileSync(path.join(staged, name)).equals(fs.readFileSync(path.join(project, "runtime", "dsh", name)))) {
			throw new Error("Outdated DSH runtime. Run npm run desktop:dsh first.");
		}
	}
}

// Only prune the packaged dependency copies. Keep the authoring SDK,
// source files, documents, native assets and unreviewed declarations.
// The DSH compiler emits declarations below lib/types; the runtime
// imports lib/*.js. Do not generalize this to arbitrary .ts or .map files.
function isDevelopmentFile(relative) {
	const dependency = /^(?:\.next\/)?node_modules\/(.+)$/.exec(relative)?.[1];
	if (!dependency || /^(?:@deepseek-ai\/(?:libreoffice-kit|dsh-sdk-)|typescript\/|@types\/)/.test(dependency)) return false;
	if (/\.(?:[cm]?js|d\.[cm]?ts)\.map$/.test(dependency)) return true;
	if (!/\.d\.[cm]?ts$/.test(dependency)) return false;
	return /^@deepseek-ai\/dsh-[^/]+\/lib\/types\//.test(dependency) ||
		/^(?:openai|@opentelemetry|@anthropic-ai|@google|@modelcontextprotocol|@aws-sdk|@smithy|zod|@earendil-works|@agentclientprotocol|lru-cache|sharp)\//.test(dependency);
}

/** Hardlink-assemble a filtered tree: same-inode, zero copy on NTFS; copy fallback otherwise. */
function linkOrCopyTree(source, target, filter) {
	if (!filter(source)) return;
	fs.mkdirSync(target, { recursive: true });
	for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
		const src = path.join(source, entry.name);
		const dst = path.join(target, entry.name);
		if (!filter(src)) continue;
		const stat = fs.lstatSync(src);
		if (stat.isDirectory()) linkOrCopyTree(src, dst, filter);
		else {
			try { fs.linkSync(src, dst); }
			catch { fs.copyFileSync(src, dst); }
		}
	}
}

// Next emits absolute junctions on Windows. Copy the canonical package
// contents for the generated aliases so installation needs no symlinks.
module.exports = function packDshServer({ appOutDir, packager, collectText }) {
	const root = path.join(packager.info.projectDir, ".next");
	const server = path.join(appOutDir, "resources", "server");
	const blocked = /^(?:\.env(?:$|\.)|\.npmrc$|\.git$|auth\.json$|\.credentials\.ya?ml$|.*-credentials\.json$)/i;
	verifyDshStage(packager.info.projectDir, path.join(root, "dsh"));
	for (const name of ["standalone", "dsh"]) {
		const src = path.join(root, name);
		const target = path.join(server, name);
		if (fs.realpathSync.native(src) !== src || fs.existsSync(path.join(src, "data"))) throw new Error("Unexpected server root");
		const filter = (file) => {
			if (blocked.test(path.basename(file))) throw new Error("Unexpected local state in server output");
			const entry = fs.lstatSync(file);
			const alias = path.relative(src, file).split(path.sep).join("/");
			if (entry.isSymbolicLink()) {
				const match = /^\.next\/node_modules\/((?:@[^/]+\/)?[^/]+)-[a-f0-9]{16}$/.exec(alias);
				if (name !== "standalone" || !match ||
					fs.realpathSync.native(file) !== path.join(src, "node_modules", match[1])) {
					throw new Error("Unexpected link in server output: " + alias);
				}
			}
			if (!entry.isFile()) return true;
			if (isDevelopmentFile(alias)) return false;
			return !collectText?.(name + "/" + alias, file, entry.size);
		};
		if (name === "dsh") linkOrCopyTree(src, target, filter);
		else fs.cpSync(src, target, { recursive: true, dereference: true, force: false, errorOnExist: true, filter });
	}
	for (const relative of ["standalone/server.js", "standalone/.next/BUILD_ID", "dsh/node.exe", "dsh/worker.ts", "dsh/LICENSE-node"]) {
		if (!fs.statSync(path.join(server, relative)).isFile()) throw new Error("Missing " + relative);
	}
};
