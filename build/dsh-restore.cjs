"use strict";

// Runs with the verified, bundled Node binary. No system Node, npm, shell,
// network, third-party modules or code from the restored files is needed.
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { brotliDecompressSync } = require("node:zlib");
const { basename, dirname, join, resolve } = require("node:path");
const { availableParallelism } = require("node:os");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");

const BATCHES = 8;
const PER_BATCH = 12;
const MAX_FILE = 256 * 1024;
const MAX_BLOCK = 16 * 1024 * 1024;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function isTextAsset(name) {
	return /^(?:dsh\/node_modules|standalone\/(?:node_modules|\.next\/(?:node_modules|server|static)))\//.test(name) &&
		!name.startsWith("dsh/node_modules/@deepseek-ai/libreoffice-kit") &&
		/(?:\.(?:[cm]?[jt]sx?|json|md|ya?ml|html|css|txt|svg)|\/LICENSE)$/.test(name) &&
		!/[\\:*?"<>|\x00-\x1f]/.test(name) &&
		name.split("/").every(part => part && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part));
}

function restoreBatch(server, dir, indexHash, batch, lane = 0, lanes = 1) {
	if (!Number.isInteger(batch) || batch < 0 || batch >= BATCHES) throw new Error("Invalid batch");
	const index = fs.readFileSync(join(dir, "index.json"));
	if (digest(index) !== indexHash) throw new Error("Incorrect text index");
	const hashes = JSON.parse(index);
	if (hashes.length !== BATCHES * PER_BATCH) throw new Error("Incomplete text index");

	// The outer archive creates the directories. Never follow a link,
	// and never replace a file already present at the destination.
	const root = resolve(server);
	const checked = new Set();
	function checkDirectory(path) {
		if (checked.has(path)) return;
		if (path !== root) checkDirectory(dirname(path));
		if (!fs.lstatSync(path).isDirectory()) throw new Error("Invalid server directory");
		checked.add(path);
	}
	let restored = 0;
	for (let i = batch * PER_BATCH + lane; i < (batch + 1) * PER_BATCH; i += lanes) {
		const packed = fs.readFileSync(join(dir, i + ".br"));
		if (digest(packed) !== hashes[i]) throw new Error("Incorrect text block");
		const items = JSON.parse(brotliDecompressSync(packed, { maxOutputLength: MAX_BLOCK }));
		for (const [name, body] of items) {
			if (!isTextAsset(name) || typeof body !== "string" || Buffer.byteLength(body) > MAX_FILE) throw new Error("Invalid text asset");
			const file = join(root, name);
			checkDirectory(dirname(file));
			try {
				fs.writeFileSync(file, body, { flag: "wx" });
			} catch (error) {
				// A power loss can leave part of the same batch in place before
				// the uninstaller exists. Resume only byte-identical regular files.
				if (error.code !== "EEXIST") throw error;
				const previous = fs.lstatSync(file);
				if (!previous.isFile() || previous.size !== Buffer.byteLength(body) ||
					!fs.readFileSync(file).equals(Buffer.from(body))) throw error;
			}
			restored++;
		}
	}
	return restored;
}

// Stable path hashing gives each file exactly one owner. Keep NSIS's
// progress and interruption boundaries: a batch completes only after
// every block has been verified and all exclusive writes have closed.
async function restoreParallel(server, dir, indexHash, batch) {
	const lanes = Math.min(8, availableParallelism());
	if (lanes === 1) return restoreBatch(server, dir, indexHash, batch);
	const jobs = Array.from({ length: lanes }, (_, lane) => new Promise((resolve, reject) => {
		const worker = new Worker(__filename, { workerData: { server, dir, indexHash, batch, lane, lanes } });
		let count;
		worker.once("message", n => { count = n; });
		worker.once("error", reject);
		worker.once("exit", code => {
			if (code !== 0 || !Number.isSafeInteger(count)) reject(new Error("Text restore failed"));
			else resolve(count);
		});
	}));
	const results = await Promise.allSettled(jobs);
	return results.reduce((count, result) => {
		if (result.status === "rejected") throw result.reason;
		return count + result.value;
	}, 0);
}

function verifyServer(server, expected) {
	if (!Number.isSafeInteger(expected) || expected < 1 || !fs.lstatSync(server).isDirectory()) throw new Error("Invalid server");
	let count = 0;
	const dirs = [server];
	for (const dir of dirs) {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (entry.isFile()) count++;
			else if (entry.isDirectory()) dirs.push(join(dir, entry.name));
			else throw new Error("Unexpected link in server");
		}
	}
	if (count < expected) throw new Error("Incomplete server");
	return count;
}

// NSIS cleans its own scratch directory after the finish page, but its
// recursive cleanup can miss entries beyond MAX_PATH. Shorten only deep
// paths in the retired tree after uninstall AND verification succeeded.
// No caller-supplied paths, link traversal, recursive deletion or changes
// to either the active installation or the rollback copy.
function shortenRetiredPaths() {
	if (process.platform !== "win32" || basename(__dirname) !== "lh-text") return;
	const scratch = dirname(__dirname);
	const retired = join(scratch, "lh-previous");
	if (!fs.lstatSync(retired, { throwIfNoEntry: false })?.isDirectory() ||
		fs.realpathSync.native(retired) !== retired || !fs.lstatSync(join(retired, ".lh-ready")).isFile()) return;
	const dirs = [retired];
	let short, index = 0;
	for (const dir of dirs) {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isFile() && !entry.isDirectory()) continue;
			let file = join(dir, entry.name);
			// Leave room for the wildcard NSIS uses to enumerate children.
			if (file.length >= 248) {
				short ??= fs.mkdtempSync(join(scratch, "lh-"));
				const target = join(short, String(index++));
				fs.renameSync(file, target);
				file = target;
			}
			if (entry.isDirectory()) dirs.push(file);
		}
	}
}

if (require.main === module && !isMainThread) {
	const { server, dir, indexHash, batch, lane, lanes } = workerData;
	parentPort.postMessage(restoreBatch(server, dir, indexHash, batch, lane, lanes));
} else if (require.main === module) {
	const [server, action, value] = process.argv.slice(2);
	if (action === "verify") {
		verifyServer(server, Number(value));
		// Locked old files must not make a verified replacement unlaunchable.
		try { shortenRetiredPaths(); } catch { /* NSIS still attempts normal cleanup. */ }
	}
	else restoreParallel(server, __dirname, value, Number(action)).catch(() => { process.exitCode = 1; });
}

module.exports = { BATCHES, PER_BATCH, MAX_FILE, MAX_BLOCK, digest, isTextAsset, restoreBatch, restoreParallel, verifyServer };
