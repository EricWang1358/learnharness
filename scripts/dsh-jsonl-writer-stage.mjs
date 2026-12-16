import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createRequire } from "node:module";

// Only the reviewed private product stages this package-private RC writer.
// Keep it out of the normal desktop/QA build, dev loaders and installers.
const PACKAGE = "@deepseek-ai/dsh-session-persistence-jsonl";
const APP_LOCK = "deceeba14b077bfd3697f47dd86f5b77a6ecae9929a8f922df045a17309cbc92";
const DSH_LOCK = "3e3cce9806084eefc9659e9c6dbb5d22500894bab4dfe2bf42d97edbe562f00c";
const DISTRIBUTION = "062bedf05da1c2963f1549e2dcdff875cee774e92aeef1493078df1309a3ff05";
const SOURCE = "8ed946abaa2484648c6a250b760abcad7c2aead2f384df591d10adeb6fef1927";
const METADATA = "6b62e95433772f5244538d94cb996bedb65ec171a6553d78deb7f294d4c51345";
const LICENSE = "ebb4f09972aee8608be255debaf78451a68e95c290f55c240dec2ecfa16ea6be";
const ESM = "9e885f7b8d1f018ed1df93c137d517ab212a358291a04ae3bf5b75348047287f";
export const DSH_JSONL_WRITER_DIRECTORY = "private-owned-jsonl-writer";
const require = createRequire(import.meta.url);
const MODULE = "tracker.mjs";
const NOTICE = "LICENSE";
const refuse = () => new Error("The locked private DSH writer material could not be verified.");
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

/** @param {string} path */
function ordinaryDirectory(path) {
	if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path) throw refuse();
	return path;
}

/** @param {string} path */
function canonicalRoot(path) {
	if (typeof path !== "string" || !isAbsolute(path) || resolve(path) !== path) throw refuse();
	return ordinaryDirectory(path);
}

/** @param {string} root @param {string[]} parts */
function childDirectories(root, ...parts) {
	return parts.reduce((parent, part) => ordinaryDirectory(join(parent, part)), root);
}

/** @param {import("node:fs").BigIntStats} before @param {import("node:fs").BigIntStats} after */
function unchanged(before, after) {
	return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
		before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs && after.nlink === 1n && after.isFile();
}

/** Read only an ordinary bounded file under already validated staging parents.
 * This is a private build check, not a Windows handle/ACL or runtime user-file capability.
 * @param {string} path @param {string} expected @param {number} limit
 */
function pinnedBytes(path, expected, limit) {
	const first = lstatSync(path, { bigint: true });
	if (!first.isFile() || first.nlink !== 1n || first.ino === 0n ||
		first.size < 1n || first.size > BigInt(limit) || realpathSync.native(path) !== path) throw refuse();
	const fd = openSync(path, "r");
	try {
		if (!unchanged(first, fstatSync(fd, { bigint: true }))) throw refuse();
		const result = Buffer.alloc(Number(first.size));
		let offset = 0;
		while (offset < result.length) {
			const n = readSync(fd, result, offset, result.length - offset, null);
			if (n === 0) throw refuse();
			offset += n;
		}
		if (readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0 ||
			!unchanged(first, fstatSync(fd, { bigint: true })) || !unchanged(first, lstatSync(path, { bigint: true })) ||
			sha256(result) !== expected) throw refuse();
		return result;
	} finally { closeSync(fd); }
}

/** @param {string} runtimeRoot */
function sourceInputs(runtimeRoot) {
	pinnedBytes(join(runtimeRoot, "package-lock.json"), DSH_LOCK, 1024 * 1024);
	const installed = childDirectories(runtimeRoot, "node_modules", "@deepseek-ai", "dsh-session-persistence-jsonl");
	const manifest = JSON.parse(pinnedBytes(join(installed, "package.json"), METADATA, 4096).toString("utf8"));
	if (manifest.name !== PACKAGE || manifest.version !== "0.3.0-rc.1" || manifest.license !== "MIT") throw refuse();
	pinnedBytes(join(childDirectories(installed, "lib"), "index.js"), DISTRIBUTION, 256 * 1024);
	return {
		source: pinnedBytes(join(childDirectories(installed, "src"), "storage.ts"), SOURCE, 64 * 1024),
		notice: pinnedBytes(join(installed, NOTICE), LICENSE, 4096),
	};
}

/** @param {string} runtimeRoot */
function staged(runtimeRoot) {
	const directory = childDirectories(runtimeRoot, DSH_JSONL_WRITER_DIRECTORY);
	const items = readdirSync(directory).sort();
	if (items.length !== 2 || items[0] !== NOTICE || items[1] !== MODULE) throw refuse();
	pinnedBytes(join(directory, MODULE), ESM, 64 * 1024);
	pinnedBytes(join(directory, NOTICE), LICENSE, 4096);
	return Object.freeze({ module: join(directory, MODULE), source: SOURCE, sha256: ESM, distribution: DISTRIBUTION });
}

/** Build-only transformation. Node's native strip-only loader cannot
 * handle the RC's TS parameter properties; this emits the one fixed normal
 * ESM leaf, with no vendor patch, installer or added runtime dependency.
 * @param {string} appRoot @param {string} runtimeRoot
 */
export function stageDshJsonlWriter(appRoot, runtimeRoot) {
	try {
		const project = canonicalRoot(appRoot);
		const root = canonicalRoot(runtimeRoot);
		const destination = relative(project, root).split(sep).join("/");
		if (!/^dist\/\.lh-private-beta-qa-[A-Za-z0-9]{6}\/win-unpacked\/resources\/server\/dsh$/u.test(destination)) throw refuse();
		pinnedBytes(join(project, "package-lock.json"), APP_LOCK, 1024 * 1024);
		const { source, notice } = sourceInputs(root);
		/** @type {typeof import("typescript")} */
		const ts = require("typescript");
		if (ts.version !== "5.9.3") throw refuse();
		const fileName = "owned-jsonl-tracker.ts";
		const emitted = ts.transpileModule(new TextDecoder("utf-8", { fatal: true }).decode(source), {
			fileName, reportDiagnostics: true, compilerOptions: {
				module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: true,
				newLine: ts.NewLineKind.LineFeed, sourceMap: false, removeComments: false,
			},
		});
		const esm = Buffer.from(emitted.outputText, "utf8");
		if (emitted.diagnostics?.length || sha256(esm) !== ESM) throw refuse();
		// In an already isolated staging tree; no reusing, repairing or
		// overwriting a prior directory (including an incomplete attempt).
		const directory = join(root, DSH_JSONL_WRITER_DIRECTORY);
		mkdirSync(directory, { mode: 0o700 });
		writeFileSync(join(directory, MODULE), esm, { flag: "wx", mode: 0o600 });
		writeFileSync(join(directory, NOTICE), notice, { flag: "wx", mode: 0o600 });
		return staged(root);
	} catch { throw refuse(); }
}

/** Read-only check of a produced leaf at its eventual staged location.
 * No authorization to launch it or to inspect a user's journals.
 * @param {string} runtimeRoot
 */
export function inspectStagedDshJsonlWriter(runtimeRoot) {
	try {
		const root = canonicalRoot(runtimeRoot);
		sourceInputs(root);
		return staged(root);
	} catch { throw refuse(); }
}
