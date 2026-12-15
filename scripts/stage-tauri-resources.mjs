/**
 * Assemble already-curated desktop artifacts for the Tauri resource root.
 * Usage: node scripts/stage-tauri-resources.mjs
 * Run the existing production build, build-server.mjs, and desktop:dsh first,
 * on the target OS/architecture. Use the same Node used by desktop:dsh.
 * The source checkout must also have the reviewed, root-lock-matched
 * dependencies installed. Only the fixed private first-run import closure
 * is copied from there, with its locks and notices. Importing that module
 * does not act. This command does not install or execute the staged inputs,
 * take caller-supplied paths, or replace an existing output.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DSH_RUNTIME_FILES } from "./dsh-runtime-files.mjs";
import { collectFirstRun, FirstRunClosureError } from "./tauri-first-run-resources.mjs";

const root = fs.realpathSync(path.resolve(import.meta.dirname, ".."));
const next = path.join(root, ".next");
const standalone = path.join(next, "standalone");
const dsh = path.join(next, "dsh");
const output = path.join(next, "tauri-resources");
const nodeName = process.platform === "win32" ? "node.exe" : "node";
const bridgeName = "tauri-service-bridge.cjs";
const bridge = path.join(root, "scripts", bridgeName);
const dshEntries = new Set([...DSH_RUNTIME_FILES, nodeName, "LICENSE-node", "node_modules"]);
const prunedRoots = new Set([
	"agents.md", "app", "components", "data", "dist", "docs", "electron", "first-run",
	"logs", "plugins", "real-data-extraction", "tests",
]);
const chunk = Buffer.allocUnsafe(128 * 1024);

class StagingError extends Error {}
const fail = message => { throw new StagingError(message); };

const inspect = file => fs.lstatSync(file, { throwIfNoEntry: false });
const relative = (from, to) => path.relative(path.toNamespacedPath(from), path.toNamespacedPath(to));
const samePath = (from, to) => relative(from, to) === "";
const sameFile = (a, b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
const validFile = info => Boolean(info?.isFile() && info.nlink === 1);

function directory(file, label) {
	const info = inspect(file);
	if (!info?.isDirectory() || !samePath(file, fs.realpathSync(file))) {
		fail("Missing or redirected build directory: " + label);
	}
	return info;
}

function file(file, label) {
	const info = inspect(file);
	if (!validFile(info) || !samePath(file, fs.realpathSync(file))) {
		fail("Missing, redirected or hard-linked build file: " + label);
	}
	return info;
}

function forbidPrivateEntry(name) {
	const lower = name.toLowerCase();
	if (/^(?:\.env(?:$|[._]|rc$)|\.npmrc$|\.ssh$|\.aws$|\.codex$|\.memory$|\.git$|\.git-credentials$|auth\.json(?:$|[.])|(?:chatgpt|github-copilot|xai)-credentials\.json|credentials\.json$|id_(?:rsa|ed25519)$)/.test(lower)) {
		fail("Unexpected local configuration or credential file in the build inputs");
	}
}

function readBuildFile(source, metadata) {
	const handle = fs.openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
	const current = fs.fstatSync(handle);
	if (!validFile(current) || !sameFile(current, metadata)) {
		fs.closeSync(handle);
		fail("Build inputs changed while staging");
	}
	return handle;
}

function readSmallBuildFile(source, label) {
	const metadata = file(source, label);
	if (metadata.size > 8 * 1024 * 1024) fail("Unexpectedly large build metadata: " + label);
	const handle = readBuildFile(source, metadata);
	try { return fs.readFileSync(handle); }
	finally { fs.closeSync(handle); }
}

function sha256(handle) {
	const hash = createHash("sha256");
	for (let size; (size = fs.readSync(handle, chunk, 0, chunk.length, null)) > 0;) {
		hash.update(chunk.subarray(0, size));
	}
	return hash.digest("hex");
}

function buildFileDigest(source, label) {
	const handle = readBuildFile(source, file(source, label));
	try { return sha256(handle); }
	finally { fs.closeSync(handle); }
}

function currentNodeDigest() {
	// build-dsh copies this exact executable. Compare to the one already
	// running this script; do not execute an untrusted staged binary.
	const handle = fs.openSync(fs.realpathSync(process.execPath), "r");
	try {
		if (!fs.fstatSync(handle).isFile()) fail("Cannot verify the Node build executable");
		return sha256(handle);
	} finally { fs.closeSync(handle); }
}

function copyFile(source, target, metadata) {
	const input = readBuildFile(source, metadata);
	try {
		// Installer payload files are readable after a system-wide install.
		// Preserve whether they were executable, never set-id or write grants.
		const mode = metadata.mode & 0o111 ? 0o755 : 0o644;
		const sink = fs.openSync(target, "wx", mode);
		try {
			for (let size; (size = fs.readSync(input, chunk, 0, chunk.length, null)) > 0;) {
				let offset = 0;
				while (offset < size) offset += fs.writeSync(sink, chunk, offset, size - offset);
			}
			if (process.platform !== "win32") fs.fchmodSync(sink, mode);
		} finally { fs.closeSync(sink); }
	} finally { fs.closeSync(input); }
}

const scopeName = name => Boolean(name && name.length > 1 && name.startsWith("@"));
const packageName = name => Boolean(name && !name.startsWith("@") && !name.startsWith("."));
const topPackage = parts => (parts.length === 1 && packageName(parts[0])) ||
	(parts.length === 2 && scopeName(parts[0]) && packageName(parts[1]));

function externalPackage(source, parts, inStandalone) {
	// Same compatibility boundary as build-server.mjs §2d. Materialize only
	// Next's external-module aliases to top-level packages; nested targets
	// cannot resolve their sibling dependencies after an installer flattens
	// the link. The result has no symlinks or privileged Windows install step.
	if (!inStandalone || parts[0] !== ".next" || parts[1] !== "node_modules" || !topPackage(parts.slice(2))) {
		fail("Unrecognized symlink in packaged build inputs");
	}
	const target = path.resolve(path.dirname(source), fs.readlinkSync(source));
	const targetParts = relative(standalone, target).split(path.sep);
	if (targetParts[0] !== "node_modules" || !topPackage(targetParts.slice(1))) {
		fail("Standalone external module does not target an in-tree top-level package");
	}
	directory(target, "standalone external module target");
	return target;
}

function copyTree(source, target, inStandalone) {
	const metadata = inspect(source);
	if (!metadata) fail("Build inputs changed while staging");
	const parts = relative(inStandalone ? standalone : dsh, source).split(path.sep);
	if (parts[0]) forbidPrivateEntry(parts.at(-1));
	if (!inStandalone && parts.length === 1 && parts[0] && !dshEntries.has(parts[0])) {
		fail("Unexpected item in .next/dsh; run the clean desktop:dsh builder");
	}
	if (inStandalone && (parts.length === 1 && prunedRoots.has(parts[0].toLowerCase()) ||
		parts.length === 2 && parts[0] === "node_modules" && parts[1].toLowerCase() === "electron" ||
		parts.length === 2 && parts[0] === ".next" && parts[1].toLowerCase() === "cache")) {
		fail("Standalone contains an uncurated repository entry; run build-server.mjs");
	}
	if (metadata.isSymbolicLink()) return copyTree(externalPackage(source, parts, inStandalone), target, true);
	if (metadata.isDirectory()) {
		installDirectory(target);
		for (const name of fs.readdirSync(source).sort()) {
			copyTree(path.join(source, name), path.join(target, name), inStandalone);
		}
	} else if (validFile(metadata)) {
		copyFile(source, target, metadata);
	} else {
		fail("A hard link or non-regular build entry cannot be staged");
	}
}

function installDirectory(target) {
	fs.mkdirSync(target, { mode: 0o755 });
	if (process.platform !== "win32") fs.chmodSync(target, 0o755);
}

function verifySourceLayout() {
	directory(next, ".next");
	directory(standalone, ".next/standalone");
	for (const name of [".next", ".next/server", ".next/static", "node_modules", "public", "core-plugins", "scripts"]) {
		directory(path.join(standalone, name), ".next/standalone/" + name);
	}
	for (const name of ["server.js", "package.json", "scripts/plugin-loader.cjs"]) {
		file(path.join(standalone, name), ".next/standalone/" + name);
	}
	directory(dsh, ".next/dsh");
	directory(path.join(dsh, "node_modules"), ".next/dsh/node_modules");
	for (const name of fs.readdirSync(dsh)) {
		if (!dshEntries.has(name)) fail("Unexpected item in .next/dsh; run the clean desktop:dsh builder");
	}
	const runtimeSource = path.join(root, "runtime", "dsh");
	directory(runtimeSource, "runtime/dsh");
	const expectedFiles = new Map();
	for (const name of DSH_RUNTIME_FILES) {
		const original = readSmallBuildFile(path.join(runtimeSource, name), "runtime/dsh/" + name);
		const built = readSmallBuildFile(path.join(dsh, name), ".next/dsh/" + name);
		if (!original.equals(built)) fail("The staged DSH source/lock does not match this checkout; rerun desktop:dsh");
		expectedFiles.set(name, original);
	}
	const license = readSmallBuildFile(path.join(dsh, "LICENSE-node"), ".next/dsh/LICENSE-node");
	if (!license.includes("Copyright Node.js contributors")) fail("The packaged Node distribution license is missing");
	const binary = file(path.join(dsh, nodeName), ".next/dsh/" + nodeName);
	if (binary.size === 0 || (process.platform !== "win32" && (binary.mode & 0o111) === 0)) {
		fail("The bundled Node is empty or not executable");
	}
	const nodeDigest = currentNodeDigest();
	if (buildFileDigest(path.join(dsh, nodeName), ".next/dsh/" + nodeName) !== nodeDigest) {
		fail("Bundled Node does not match this process; use the same Node as desktop:dsh");
	}
	expectedFiles.set("LICENSE-node", license);
	return { bridgeMetadata: file(bridge, "scripts/" + bridgeName), expectedFiles, nodeDigest };
}

function installFirstRun(root, files) {
	const directoryNames = new Map([["", new Set()]]);
	installDirectory(root);
	for (const [relativeName, bytes] of files) {
		const parts = relativeName.split("/");
		let parent = "";
		for (const part of parts.slice(0, -1)) {
			directoryNames.get(parent).add(part);
			parent = parent ? parent + "/" + part : part;
			if (!directoryNames.has(parent)) {
				installDirectory(path.join(root, parent));
				directoryNames.set(parent, new Set());
			}
		}
		directoryNames.get(parent).add(parts.at(-1));
		const target = path.join(root, relativeName);
		fs.writeFileSync(target, bytes, { flag: "wx", mode: 0o644 });
		if (process.platform !== "win32") fs.chmodSync(target, 0o644);
	}
	for (const [name, children] of directoryNames) {
		const target = path.join(root, name);
		directory(target, "staged first-run directory");
		const actual = fs.readdirSync(target);
		if (actual.length !== children.size || actual.some(child => !children.has(child))) {
			fail("Unexpected extra item in the staged first-run closure");
		}
	}
	for (const [name, expected] of files) {
		if (!expected.equals(readSmallBuildFile(path.join(root, name), "staged first-run file"))) {
			fail("The first-run closure changed while staging");
		}
	}
}

function stage() {
	if (process.argv.length !== 2) fail("No arguments are supported; staging paths are fixed");
	const { bridgeMetadata, expectedFiles, nodeDigest } = verifySourceLayout();
	if (inspect(output)) fail(".next/tauri-resources already exists; refusing to replace it");
	// The closure is built from the owned, checked checkout. A pre-existing
	// generated input is never accepted or substituted for the manifest.
	if (inspect(path.join(next, "first-run"))) fail("Unexpected prebuilt first-run input; only the reviewed closure is supported");
	const firstRun = collectFirstRun(name => readSmallBuildFile(path.join(root, name), "first-run " + name));
	const temporary = fs.mkdtempSync(path.join(next, ".tauri-stage-"));
	let ownedOutput;
	let complete = false;
	try {
		const server = path.join(temporary, "server");
		installDirectory(server);
		copyTree(standalone, path.join(server, "standalone"), true);
		const stagedDsh = path.join(server, "dsh");
		copyTree(dsh, stagedDsh, false);
		copyFile(bridge, path.join(server, bridgeName), bridgeMetadata);
		installFirstRun(path.join(server, "first-run"), firstRun);
		for (const [name, expected] of expectedFiles) {
			if (!expected.equals(readSmallBuildFile(path.join(stagedDsh, name), "staged DSH " + name))) {
				fail("The DSH source, lock or license changed while staging");
			}
		}
		if (buildFileDigest(path.join(stagedDsh, nodeName), "staged Node") !== nodeDigest) {
			fail("The bundled Node changed while staging");
		}

		// Claim the output independently of the early check (two concurrent
		// builders cannot replace one another). Only move a complete server.
		fs.mkdirSync(output, { mode: 0o700 });
		ownedOutput = inspect(output);
		fs.renameSync(server, path.join(output, "server"));
		complete = true;
	} finally {
		try {
			if (!complete && sameFile(ownedOutput, inspect(output))) fs.rmdirSync(output);
		} finally { fs.rmSync(temporary, { recursive: true, force: true }); }
	}
}

try {
	stage();
	console.log("[stage-tauri] resource payload staged at .next/tauri-resources");
} catch (error) {
	const detail = error instanceof StagingError || error instanceof FirstRunClosureError
		? error.message : "Could not stage the resource payload";
	console.error("[stage-tauri] " + detail);
	process.exitCode = 1;
}
