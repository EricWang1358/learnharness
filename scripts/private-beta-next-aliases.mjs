/** A private QA-only overlay of the eight observed Next 16.4.6 aliases.
 * The caller owns an otherwise empty QA directory and an already completed,
 * on-volume build. Never follow an alias for content or modify the build tree.
 * Identity rechecks are not an OS security boundary against a writer with
 * access to the same private build directories.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const rootLock = "71913c01a147c2a2d02ed93cf8d43d76d5d6e320a9530608931969a563f89e5e";
const aliasBase = "standalone/.next/node_modules";
const pairs = [
	["pdfjs-dist-29912611d2e8a9df", "pdfjs-dist"],
	["puppeteer-core-3cc12a7b2479c6f0", "puppeteer-core"],
	["shiki-43d062b67f27bbdc", "shiki"],
	["@silvia-odwyer/photon-node-7e3f0fa95cf5be5e", "@silvia-odwyer/photon-node"],
	["@resvg/resvg-js-e5b1c6a35b487cd5", "@resvg/resvg-js"],
	["@napi-rs/canvas-1a9ce9c965db10fa", "@napi-rs/canvas"],
	["@earendil-works/pi-agent-core-5d200ad36c59a00e", "@earendil-works/pi-agent-core"],
	["@earendil-works/pi-ai-5e96b54476ded9ea", "@earendil-works/pi-ai"],
];
export const PRIVATE_BETA_NEXT_ALIAS_PATHS = Object.freeze(pairs.map(([alias]) => `${aliasBase}/${alias}`));
const prefix = ".next-alias-overlay";
const isWindows = process.platform === "win32";
const staged = new WeakMap();
const io = Buffer.allocUnsafe(128 * 1024);
const MiB = 1024 * 1024;
// The observed trace is 594 files / 24,596,457 bytes, not a package install.
const memberLimit = 8 * MiB;
const treeByteLimit = 25_000_000;
const treeEntryLimit = 768;
const treeDepthLimit = 32;
const own = (root, relative) => path.join(root, ...relative.split("/"));
const inspect = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const id = (first, now) => Boolean(first && now && first.ino > 0n && first.dev === now.dev && first.ino === now.ino);
const exact = (first, now) => id(first, now) && first.mode === now.mode && first.nlink === now.nlink &&
	first.size === now.size && first.mtimeNs === now.mtimeNs && first.ctimeNs === now.ctimeNs;

class Refusal extends Error {}
const refuse = reason => { throw new Refusal(`Private Beta Next aliases refused: ${reason}.`); };
function checked(run) {
	try { return run(); }
	catch (error) {
		if (error instanceof Refusal) throw error;
		refuse("an owned build input could not be verified");
	}
}

// Next's observed Win fallback provided only ordinary DOS drive paths.
// Do not accept UNC, device/extended namespace, relative or dot-segment links.
function local(file) {
	return typeof file === "string" && path.isAbsolute(file) && path.normalize(file) === file &&
		(!isWindows || /^[A-Za-z]:\\/.test(file));
}
function spelling(file) {
	return isWindows ? file[0].toUpperCase() + file.slice(1) : file;
}
const equalPath = (first, second) => local(first) && local(second) && spelling(first) === spelling(second);
const canonical = file => equalPath(file, fs.realpathSync.native(file));
const normalFile = stat => stat?.isFile() && stat.ino > 0n && stat.nlink === 1n;
const normalDir = stat => stat?.isDirectory() && stat.ino > 0n;

function allowedSegment(name) {
	return name !== "." && name !== ".." && !/^\s|[. ]$/u.test(name) && !/[\\/:<>"|?*\x00-\x1f\x7f]/u.test(name) &&
		!/^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[0-9¹²³])(?:\.|$)/iu.test(name) &&
		!/^(?:\.env(?:$|[._]|rc$)|\.npmrc$|\.ssh$|\.aws$|\.codex$|\.memory$|\.git$|\.git-credentials$|auth\.json(?:$|\.)|(?:chatgpt|github-copilot|xai)-credentials\.json|credentials\.json$|id_(?:rsa|ed25519)$)/iu.test(name);
}

function audit(root) {
	const anchored = local(root) && inspect(root);
	if (!normalDir(anchored) || !canonical(root)) refuse("the project root is not an ordinary local directory");
	const pinned = new Map([[root, anchored]]);
	function directory(dir) {
		const relative = path.relative(root, dir);
		if (!local(dir) || path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep) ||
			!equalPath(path.join(root, relative), dir)) refuse("a resource path left the project");
		let current = root;
		for (const part of ["", ...(relative ? relative.split(path.sep) : [])]) {
			current = path.join(current, part);
			const prior = pinned.get(current);
			const observed = inspect(current);
			if (!normalDir(observed) || observed.dev !== anchored.dev || (prior ? !id(prior, observed) : !canonical(current))) {
				refuse("a directory changed or is redirected");
			}
			if (!prior) pinned.set(current, observed);
		}
	}
	function names(dir) {
		directory(dir);
		const handle = fs.opendirSync(dir);
		const filenames = [], folded = new Set();
		try {
			for (let entry; (entry = handle.readSync());) {
				const name = entry.name;
				if (filenames.length >= treeEntryLimit || !allowedSegment(name) || folded.has(name.toLowerCase())) {
					refuse("an unsafe resource name was found");
				}
				filenames.push(name);
				folded.add(name.toLowerCase());
			}
		} finally { handle.closeSync(); }
		directory(dir);
		return filenames.sort();
	}
	function regular(file, limit, consume) {
		const parent = path.dirname(file);
		directory(parent);
		const seen = inspect(file);
		if (!normalFile(seen) || seen.dev !== anchored.dev || seen.size > BigInt(limit) || !canonical(file)) {
			refuse("a resource file is redirected, multiply linked or too large");
		}
		const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
		try {
			directory(parent);
			const actual = fs.fstatSync(fd, { bigint: true });
			if (!normalFile(actual) || !exact(seen, actual)) refuse("a checked resource file changed before it was opened");
			const result = consume(fd, Number(seen.size), seen);
			directory(parent);
			if (!exact(seen, fs.fstatSync(fd, { bigint: true })) || !exact(seen, inspect(file))) refuse("a resource file changed while it was being read");
			return result;
		} finally { fs.closeSync(fd); }
	}
	function mkdir(dir) {
		directory(path.dirname(dir));
		fs.mkdirSync(dir, { mode: 0o700 });
		directory(dir);
	}
	return { directory, names, regular, mkdir, volume: anchored.dev };
}

function sameNames(actual, wanted) {
	if (actual.length !== wanted.length || actual.some((item, i) => item !== wanted[i])) refuse("the observed alias set changed");
}

function aliasGroups(root, checkedTree) {
	const groups = new Map();
	for (const [alias] of pairs) {
		const [head, tail] = alias.split("/");
		if (tail) groups.set(head, [...(groups.get(head) ?? []), tail]);
		else groups.set(head, []);
	}
	sameNames(checkedTree.names(root), [...groups.keys()].sort());
	for (const [head, list] of groups) if (list.length) sameNames(checkedTree.names(path.join(root, head)), list.sort());
}

function sourceWitnesses(next, checkedTree, previous = []) {
	aliasGroups(own(next, aliasBase), checkedTree);
	return pairs.map(([alias, name], index) => {
		const link = own(next, `${aliasBase}/${alias}`);
		const target = own(next, `standalone/node_modules/${name}`);
		checkedTree.directory(path.dirname(link));
		const before = inspect(link);
		if (!before?.isSymbolicLink() || before.ino <= 0n || before.nlink !== 1n || before.dev !== checkedTree.volume ||
			(previous[index] && !exact(previous[index], before)) || !equalPath(fs.readlinkSync(link), target) || !exact(before, inspect(link))) {
			refuse("an expected alias no longer names its fixed package");
		}
		// Never resolve the link path. Enter the separately anchored fixed target.
		checkedTree.directory(target);
		if (id(before, inspect(target))) refuse("an alias and its fixed package had the same identity");
		checkedTree.directory(path.dirname(link));
		return before;
	});
}

function digestFile(fd, size, out) {
	const hash = createHash("sha256");
	for (let position = 0; position < size;) {
		const n = fs.readSync(fd, io, 0, Math.min(size - position, io.length), position);
		if (n <= 0) refuse("a resource ended before its checked length");
		hash.update(io.subarray(0, n));
		if (out !== undefined) for (let written = 0; written < n;) {
			const count = fs.writeSync(out, io, written, n - written);
			if (count <= 0) refuse("a resource write could not be completed");
			written += count;
		}
		position += n;
	}
	return hash.digest("hex");
}

function boundedBytes(fd, size) {
	const buffer = Buffer.allocUnsafe(size);
	for (let cursor = 0; cursor < size;) {
		const n = fs.readSync(fd, buffer, cursor, size - cursor, cursor);
		if (n <= 0) refuse("metadata ended before its checked length");
		cursor += n;
	}
	return buffer;
}

function packageIdentity(target, name, version, tree) {
	const pkg = tree.regular(path.join(target, "package.json"), 256 * 1024,
		(fd, length) => JSON.parse(boundedBytes(fd, length)));
	if (pkg.name !== name || pkg.version !== version) refuse("a package no longer matches the reviewed lock");
}

function snapshot(input, destination, tree, budget) {
	const hash = createHash("sha256");
	let files = 0, bytes = 0;
	function visit(dir, suffix, output, depth) {
		if (depth > treeDepthLimit) refuse("a package tree is too deep");
		const list = tree.names(dir);
		if (output) tree.mkdir(output);
		hash.update(JSON.stringify(["dir", suffix]) + "\n");
		for (const entry of list) {
			if (++budget.entries > treeEntryLimit) refuse("the alias closure contains too many entries");
			const rel = suffix ? `${suffix}/${entry}` : entry;
			const source = path.join(dir, entry);
			const target = output && path.join(output, entry);
			if (normalDir(inspect(source))) visit(source, rel, target, depth + 1);
			else {
				const { size, sha256 } = tree.regular(source, memberLimit, (fd, size, seen) => {
					if ((budget.bytes += size) > treeByteLimit) refuse("the alias closure is too large");
					if (!target) return { size, sha256: digestFile(fd, size) };
					tree.directory(output);
					const dest = fs.openSync(target, "wx", seen.mode & 0o111n ? 0o755 : 0o644);
					let sha256;
					try { sha256 = digestFile(fd, size, dest); }
					finally { fs.closeSync(dest); }
					const identical = tree.regular(target, memberLimit, (bytes, length) => length === size && digestFile(bytes, length) === sha256);
					if (!identical) refuse("copied package bytes did not match the fixed source");
					return { size, sha256 };
				});
				files++;
				bytes += size;
				hash.update(JSON.stringify(["file", rel, size, sha256]) + "\n");
			}
		}
		sameNames(tree.names(dir), list);
	}
	visit(input, "", destination, 0);
	if (!files) refuse("an expected traced package was empty");
	return { sha256: hash.digest("hex"), files, bytes };
}

function outwardDirectories(parent, tree) {
	const standalone = path.join(parent, "standalone");
	tree.mkdir(standalone);
	tree.mkdir(path.join(standalone, ".next"));
	const aliases = own(parent, aliasBase);
	tree.mkdir(aliases);
	const scopes = new Set(pairs.map(([entry]) => entry.split("/")[0]).filter(entry => entry.startsWith("@")));
	for (const scope of scopes) tree.mkdir(path.join(aliases, scope));
}

/** @typedef {Readonly<{ relative: string, sha256: string, files: number, bytes: number }>} AliasReceipt */
/** @typedef {Readonly<{ overlayRoot: string, aliases: readonly AliasReceipt[] }>} PrivateBetaAliasReceipt */

/** Used only after the QA caller has completed the clean, owned source build.
 * @param {{ projectRoot: string, qaRoot: string }} scope
 * @returns {PrivateBetaAliasReceipt}
 */
export function preparePrivateBetaNextAliasOverlay({ projectRoot, qaRoot }) {
	return checked(() => {
		const tree = audit(projectRoot);
		if (!local(qaRoot) || !equalPath(path.dirname(qaRoot), path.join(projectRoot, "dist")) ||
			!/^\.lh-private-beta-qa-[A-Za-z0-9]{6}$/u.test(path.basename(qaRoot)) || tree.names(qaRoot).length !== 0) {
			refuse("the QA root is not a fresh owned directory");
		}
		const lock = tree.regular(path.join(projectRoot, "package-lock.json"), 2 * MiB, boundedBytes);
		if (createHash("sha256").update(lock).digest("hex") !== rootLock) refuse("the reviewed dependency lock did not match");
		const packages = JSON.parse(lock).packages;
		const next = path.join(projectRoot, ".next");
		const links = sourceWitnesses(next, tree);
		const versions = pairs.map(([, name]) => {
			const locked = packages[`node_modules/${name}`];
			if (typeof locked?.version !== "string" || !locked.integrity) refuse("the expected package is not in the reviewed lock");
			packageIdentity(own(projectRoot, `node_modules/${name}`), name, locked.version, tree);
			const target = own(next, `standalone/node_modules/${name}`);
			// The exact Win Next output elides only pdfjs-dist's manifest.
			// Check its installed identity above, but never add untraced data.
			if (name !== "pdfjs-dist" || inspect(path.join(target, "package.json"))) packageIdentity(target, name, locked.version, tree);
			return locked.version;
		});
		const overlayRoot = path.join(qaRoot, prefix);
		if (tree.names(qaRoot).length !== 0) refuse("the fresh QA directory changed");
		tree.mkdir(overlayRoot);
		outwardDirectories(overlayRoot, tree);
		const budget = { entries: 0, bytes: 0 };
		const aliases = pairs.map(([, name], index) => {
			const relative = PRIVATE_BETA_NEXT_ALIAS_PATHS[index];
			const bytes = snapshot(own(next, `standalone/node_modules/${name}`), own(overlayRoot, relative), tree, budget);
			const copied = own(overlayRoot, relative);
			if (name !== "pdfjs-dist" || inspect(path.join(copied, "package.json"))) packageIdentity(copied, name, versions[index], tree);
			return Object.freeze({ relative, ...bytes });
		});
		sourceWitnesses(next, tree, links);
		const receipt = Object.freeze({ overlayRoot, aliases: Object.freeze(aliases) });
		staged.set(receipt, { qaRoot, next, links, tree, verified: false });
		return receipt;
	});
}

function verifyBytes(input, proof, tree, budget) {
	const copied = snapshot(input, undefined, tree, budget);
	if (copied.sha256 !== proof.sha256 || copied.files !== proof.files || copied.bytes !== proof.bytes) {
		refuse("an alias or fixed package is not its verified ordinary package copy");
	}
}

function verifyCopies(root, receipt, tree) {
	aliasGroups(own(root, aliasBase), tree);
	const budget = { entries: 0, bytes: 0 };
	for (const proof of receipt.aliases) verifyBytes(own(root, proof.relative), proof, tree, budget);
}

/** @param {string} unpackedServer @param {PrivateBetaAliasReceipt} receipt */
export function verifyPrivateBetaNextAliasOutput(unpackedServer, receipt) {
	return checked(() => {
		const state = staged.get(receipt);
		if (state) state.verified = false;
		if (!state || !equalPath(unpackedServer, path.join(state.qaRoot, "win-unpacked", "resources", "server"))) {
			refuse("no matching owned QA result was selected");
		}
		sourceWitnesses(state.next, state.tree, state.links);
		verifyCopies(unpackedServer, receipt, state.tree);
		const originalBudget = { entries: 0, bytes: 0 }, packagedBudget = { entries: 0, bytes: 0 };
		for (const [index, [, name]] of pairs.entries()) {
			const target = `standalone/node_modules/${name}`;
			verifyBytes(own(state.next, target), receipt.aliases[index], state.tree, originalBudget);
			verifyBytes(own(unpackedServer, target), receipt.aliases[index], state.tree, packagedBudget);
		}
		state.verified = true;
	});
}

/** Call after verifying the final pack. Do not delete an unverified stage.
 * @param {PrivateBetaAliasReceipt} receipt
 */
export function discardPrivateBetaNextAliasOverlay(receipt) {
	return checked(() => {
		const state = staged.get(receipt);
		if (!state?.verified) refuse("the private stage is not eligible for cleanup");
		sameNames(state.tree.names(receipt.overlayRoot), ["standalone"]);
		sameNames(state.tree.names(path.join(receipt.overlayRoot, "standalone")), [".next"]);
		sameNames(state.tree.names(path.join(receipt.overlayRoot, "standalone", ".next")), ["node_modules"]);
		verifyCopies(receipt.overlayRoot, receipt, state.tree);
		fs.rmSync(receipt.overlayRoot, { recursive: true });
		staged.delete(receipt);
	});
}
