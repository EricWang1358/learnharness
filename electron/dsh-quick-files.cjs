"use strict";

// Shared by the Windows packager and the isolated preparation process. The
// application owns only the paths in its local catalog. The runtime is a
// compatibility check, never a destination for a lightweight update.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { brotliDecompressSync } = require("node:zlib");

const EXE = "LearnHarness DSH.exe";
const ASAR = "resources/app.asar";
const CATALOG = "resources/dsh-app.br";
const SERVER = "resources/server/";
const BLOCK = 64 * 1024;
const MAX_PACK = 128 * 1024 * 1024;
const GROUPS = 5;
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const fingerprint = value => hash(JSON.stringify(value));
const isHash = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

function check(ok, code = "DSH_QUICK_INVALID") {
	if (!ok) throw Object.assign(new Error(code), { code });
}

// Never interpret a package path as an absolute path, drive/stream, DOS
// device, or a link. New parents are created one checked component at a time.
function safeName(name) {
	check(typeof name === "string" && name.length < 1400 && name.split("/").every(part =>
		part && !/[<>:"\\|?*\x00-\x1f]|[. ]$/u.test(part) &&
		!/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part)));
	return name;
}

function directory(dir) {
	const resolved = path.resolve(dir);
	check(path.isAbsolute(dir) && fs.lstatSync(dir).isDirectory() && fs.realpathSync.native(dir) === resolved);
	return resolved;
}

function member(root, relative, create = false) {
	const pieces = safeName(relative).split("/");
	let dir = root;
	for (const part of pieces.slice(0, -1)) {
		dir = path.join(dir, part);
		if (create && !fs.existsSync(dir)) fs.mkdirSync(dir);
		const item = fs.lstatSync(dir, { throwIfNoEntry: false });
		if (!item) break;
		check(item.isDirectory());
	}
	const file = path.join(root, relative);
	const stat = fs.lstatSync(file, { throwIfNoEntry: false });
	check(!stat || stat.isFile());
	return file;
}

function runtimeFile(name) {
	return name === "dsh/node.exe" || name === "dsh/LICENSE-node" || name.startsWith("dsh/node_modules/") ||
		name.startsWith("standalone/node_modules/") || name.startsWith("standalone/.next/node_modules/");
}

function cache(name) {
	return name === "standalone/.next/cache" || name === "standalone/.next/server/route-cache";
}

// Stable sections let a client reuse whole groups with one or two range
// requests, even if it skipped a release. Group zero is the desktop envelope.
function group(name) {
	if (name.startsWith("dsh/")) return 4;
	if (name.startsWith("standalone/.next/static/")) return 2;
	if (name.startsWith("standalone/.next/") || name === ".lh-ready" || name === "standalone/server.js") return 1;
	return 3;
}

function inventory(server, electronVersion) {
	const app = [], runtime = [];
	const walk = (dir, prefix) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const name = safeName(prefix + entry.name);
			check(entry.isFile() || entry.isDirectory(), "DSH_QUICK_LOCAL");
			if (cache(name)) continue;
			check(!["data", "dsh/data", "standalone/data"].includes(name), "DSH_QUICK_LOCAL");
			const file = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(file, name + "/");
			else {
				const data = fs.readFileSync(file);
				(runtimeFile(name) ? runtime : app).push([name, hash(data), data.length]);
			}
		}
	};
	walk(directory(server), "");
	const byName = (a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
	const node = runtime.find(([name]) => name === "dsh/node.exe");
	check(node && app.some(([name]) => name === ".lh-ready"), "DSH_QUICK_LOCAL");
	return { runtime: fingerprint([electronVersion, runtime.sort(byName)]), node: node[1], files: app.sort(byName) };
}

function groups(files) {
	return Array.from({ length: GROUPS - 1 }, (_, i) => files.filter(([name]) => group(name) === i + 1));
}

function catalog(data, version, runtime) {
	const info = JSON.parse(brotliDecompressSync(data, { maxOutputLength: 12 * 1024 * 1024 }));
	check(info.version === version && info.runtime === runtime && isHash(runtime) &&
		Array.isArray(info.files) && info.files.length <= 30000);
	const seen = new Set();
	let total = 0;
	for (const [name, digest, size] of info.files) {
		const lower = safeName(name).toLowerCase();
		check((name === ".lh-ready" || /^(?:dsh|standalone)\//.test(name)) && !seen.has(lower) &&
			!runtimeFile(lower) && !/^(?:dsh|standalone)\/data(?:\/|$)|^standalone\/\.next\/(?:cache|server\/route-cache)(?:\/|$)/.test(lower) &&
			isHash(digest) && Number.isSafeInteger(size) && size >= 0);
		total += size;
		seen.add(lower);
	}
	check(total <= 512 * 1024 * 1024 && [".lh-ready", "dsh/worker.ts", "standalone/.next/build_id", "standalone/server.js"].every(k => seen.has(k)));
	return info;
}

function validDescriptor(q) {
	return q?.format === 1 && isHash(q.runtime) && Number.isSafeInteger(q.size) && q.size > 0 && q.size <= MAX_PACK &&
		Array.isArray(q.parts) && q.parts.length === GROUPS &&
		q.parts.every((part, i) => Number.isSafeInteger(part?.size) && part.size > 0 && isHash(part.hash) &&
			(i === 0 || isHash(part.content))) &&
		q.parts.reduce((n, part) => n + part.size, 0) === q.size;
}

module.exports = { EXE, ASAR, CATALOG, SERVER, BLOCK, MAX_PACK, hash, fingerprint, check, directory, member,
	inventory, groups, catalog, validDescriptor, safeName, isHash };
