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

// Next emits absolute junctions on Windows. Copy the canonical package
// contents for the generated aliases so installation needs no symlinks.
module.exports = function packDshServer({ appOutDir, packager }) {
	const root = path.join(packager.info.projectDir, ".next");
	const server = path.join(appOutDir, "resources", "server");
	const blocked = /^(?:\.env(?:$|\.)|\.npmrc$|\.git$|auth\.json$|\.credentials\.ya?ml$|.*-credentials\.json$)/i;
	verifyDshStage(packager.info.projectDir, path.join(root, "dsh"));
	for (const name of ["standalone", "dsh"]) {
		const src = path.join(root, name);
		const target = path.join(server, name);
		if (fs.realpathSync.native(src) !== src || fs.existsSync(path.join(src, "data"))) throw new Error("Unexpected server root");
		fs.cpSync(src, target, {
			recursive: true, dereference: true, force: false, errorOnExist: true,
			filter(file) {
				if (blocked.test(path.basename(file))) throw new Error("Unexpected local state in server output");
				if (fs.lstatSync(file).isSymbolicLink()) {
					const alias = path.relative(src, file).split(path.sep).join("/");
					const match = /^\.next\/node_modules\/((?:@[^/]+\/)?[^/]+)-[a-f0-9]{16}$/.exec(alias);
					if (name !== "standalone" || !match ||
						fs.realpathSync.native(file) !== path.join(src, "node_modules", match[1])) {
						throw new Error("Unexpected link in server output: " + alias);
					}
				}
				return true;
			},
		});
	}
	for (const relative of ["standalone/server.js", "standalone/.next/BUILD_ID", "dsh/node.exe", "dsh/worker.ts", "dsh/LICENSE-node"]) {
		if (!fs.statSync(path.join(server, relative)).isFile()) throw new Error("Missing " + relative);
	}
};
