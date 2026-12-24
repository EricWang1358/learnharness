"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { verifiedDshModules } = require("./dsh-runtime-base.mjs");
const { DSH_RUNTIME_FILES } = require("./dsh-runtime-files.mjs");

// The installer can also run against prebuilt .next output. Refuse a
// stale worker, private-beta modules or a profile accidentally left there.
function verifyDshStage(project, staged) {
	const allowed = new Set([...DSH_RUNTIME_FILES, "node.exe", "LICENSE-node", "node_modules"]);
	let modules;
	if (fs.realpathSync.native(staged) !== staged) throw new Error("Unexpected DSH stage");
	for (const entry of fs.readdirSync(staged, { withFileTypes: true })) {
		if (process.platform === "win32" && entry.name === "node_modules" && entry.isSymbolicLink()) {
			modules = verifiedDshModules(project);
			if (fs.realpathSync.native(path.join(staged, entry.name)) !== modules) throw new Error("Unexpected DSH dependency link");
			allowed.delete(entry.name);
			continue;
		}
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
	return modules;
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

// One walker checks every entry, including descendants of generated
// aliases. Only the verified DSH base and staged runtime use hardlinks.
// Standalone output changes on the next build and must be copied.
function* files(source, target, name, modules, collectText) {
	const blocked = /^(?:\.env(?:$|\.)|\.npmrc$|\.git$|auth\.json$|\.credentials\.ya?ml$|.*-credentials\.json$)/i;
	function* walk(from, to, prefix) {
		fs.mkdirSync(to);
		for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
			if (blocked.test(entry.name)) throw new Error("Unexpected local state in server output");
			const file = path.join(from, entry.name);
			const output = path.join(to, entry.name);
			const alias = prefix + entry.name;
			if (modules && alias === "node_modules") {
				yield* walk(modules, output, alias + "/");
			} else if (entry.isSymbolicLink()) {
				// Next emits these aliases on Windows. Resolve the expected
				// package directly and never traverse a supplied junction.
				const match = /^\.next\/node_modules\/((?:@[^/]+\/)?[^/]+)-[a-f0-9]{16}$/.exec(alias);
				const pkg = match && path.join(source, "node_modules", match[1]);
				if (name !== "standalone" || !pkg || path.relative(path.join(source, "node_modules"), pkg).split(path.sep).join("/") !== match[1] ||
					fs.realpathSync.native(file) !== pkg || !fs.lstatSync(pkg).isDirectory()) throw new Error("Unexpected link in server output: " + alias);
				yield* walk(pkg, output, alias + "/");
			} else if (entry.isDirectory()) {
				yield* walk(file, output, alias + "/");
			} else if (entry.isFile()) {
				if (!isDevelopmentFile(alias) && !collectText?.(name + "/" + alias, file, fs.lstatSync(file).size)) {
					yield { file, output };
				}
			} else throw new Error("Unexpected server entry: " + alias);
		}
	}
	yield* walk(source, target, "");
}

async function materialize(entries, link) {
	// Keep the queue bounded and drain outstanding I/O on any error.
	const jobs = Array.from({ length: 8 }, async () => {
		for (const { file, output } of entries) {
			if (link) {
				try { await fs.promises.link(file, output); continue; }
				catch (error) { if (error.code === "EEXIST") throw error; }
			}
			await fs.promises.copyFile(file, output, fs.constants.COPYFILE_EXCL);
		}
	});
	const failure = (await Promise.allSettled(jobs)).find(job => job.status === "rejected");
	if (failure) throw failure.reason;
}

// Next emits absolute junctions on Windows. Copy the canonical package
// contents for the generated aliases so installation needs no symlinks.
module.exports = async function packDshServer({ appOutDir, packager, collectText }) {
	const root = path.join(packager.info.projectDir, ".next");
	const server = path.join(appOutDir, "resources", "server");
	const modules = verifyDshStage(packager.info.projectDir, path.join(root, "dsh"));
	fs.mkdirSync(server, { recursive: true });
	if (fs.realpathSync.native(server) !== server) throw new Error("Unexpected server destination");
	for (const name of ["standalone", "dsh"]) {
		const src = path.join(root, name);
		const target = path.join(server, name);
		if (fs.realpathSync.native(src) !== src || fs.existsSync(path.join(src, "data"))) throw new Error("Unexpected server root");
		await materialize(files(src, target, name, name === "dsh" && modules, collectText), name === "dsh");
	}
	for (const relative of ["standalone/server.js", "standalone/.next/BUILD_ID", "dsh/node.exe", "dsh/worker.ts", "dsh/LICENSE-node"]) {
		if (!fs.statSync(path.join(server, relative)).isFile()) throw new Error("Missing " + relative);
	}
};
