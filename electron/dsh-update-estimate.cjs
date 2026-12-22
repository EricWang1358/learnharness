"use strict";

const { createReadStream } = require("node:fs");
const { lstat } = require("node:fs/promises");
const { join } = require("node:path");
const { promisify } = require("node:util");
const gunzip = promisify(require("node:zlib").gunzip);
const { installerUrl } = require("./dsh-windows-updates.cjs");

const maxBytes = 2 * 1024 * 1024;

// External NSIS blockmaps from our builder: one file, 18-byte block digests.
async function readMap(stream, expectedSize, signal) {
	const bytes = Buffer.alloc(maxBytes);
	let length = 0;
	for await (const chunk of stream) {
		signal.throwIfAborted();
		if (length + chunk.length > maxBytes) throw new Error("Oversized blockmap");
		bytes.set(chunk, length);
		length += chunk.length;
	}
	signal.throwIfAborted();
	const data = await gunzip(bytes.subarray(0, length), { maxOutputLength: 4 * maxBytes });
	signal.throwIfAborted();
	const map = JSON.parse(data.toString());
	const file = map.files?.[0];
	if (map.version !== "2" || !Array.isArray(map.files) || map.files.length !== 1 ||
		file?.name !== "file" || file.offset !== 0 || !Array.isArray(file.sizes) || !Array.isArray(file.checksums) ||
		file.sizes.length > 100000 || file.sizes.length !== file.checksums.length ||
		file.checksums.some(sum => typeof sum !== "string" || !/^[A-Za-z0-9+/]{24}$/.test(sum)) ||
		file.sizes.some(size => !Number.isSafeInteger(size) || size <= 0) ||
		file.sizes.reduce((a, b) => a + b, 0) !== expectedSize) throw new Error("Invalid blockmap");
	return map;
}

async function plan(updater, info, request, signal) {
	if (updater.disableDifferentialDownload) return;
	const { cacheDir } = await updater.getOrCreateDownloadHelper();
	if (!(await lstat(cacheDir)).isDirectory()) return;
	const base = await lstat(join(cacheDir, "installer.exe"));
	if (!base.isFile() || !Number.isSafeInteger(base.size) || !base.size) return;
	if (updater.previousBlockmapBaseUrlOverride) return;
	const provider = await updater.clientPromise;
	const [file] = provider.resolveFiles(info);
	const version = updater.app.version;
	const [oldUrl, newUrl] = await provider.getBlockMapFiles(file.url, version, info.version);
	if (oldUrl.href !== installerUrl(version) + ".blockmap" || newUrl.href !== installerUrl(info.version) + ".blockmap") return;

	async function remote(url, size) {
		signal.throwIfAborted();
		const response = await request(url.href, { credentials: "omit", cache: "no-store", signal });
		if (response.status !== 200 || Number(response.headers.get("content-length")) > maxBytes) throw new Error("Unexpected blockmap response");
		return readMap(response.body, size, signal);
	}
	async function previous() {
		const path = join(cacheDir, "current.blockmap");
		const stat = await lstat(path).catch(error => {
			if (error.code !== "ENOENT") throw error;
		});
		if (!stat) return remote(oldUrl, base.size);
		signal.throwIfAborted();
		if (!stat.isFile() || stat.size > maxBytes) throw new Error("Invalid cached blockmap");
		return readMap(createReadStream(path, { signal }), base.size, signal);
	}
	const full = info.files[0].size;
	const [oldMap, newMap] = await Promise.all([previous(), remote(newUrl, full)]);
	const { computeOperations, OperationKind } = require("electron-updater/out/differentialDownloader/downloadPlanBuilder");
	let download = 0, copy = 0;
	for (const op of computeOperations(oldMap, newMap, { info() {}, warn() {} })) {
		if (op.kind === OperationKind.DOWNLOAD) download += op.end - op.start;
		else if (op.kind === OperationKind.COPY) copy += op.end - op.start;
		else return;
	}
	if (download > 0 && copy > 0 && download + copy === full) return download;
}

// Do not call differentialDownloadInstaller: it writes the cache and starts a transfer.
async function estimateDownloadSize(updater, info, request = (url, init) => require("electron").net.fetch(url, init)) {
	const controller = new AbortController();
	let timer;
	try {
		const deadline = new Promise(resolve => { timer = setTimeout(resolve, 5000); });
		return await Promise.race([plan(updater, info, request, controller.signal), deadline]);
	} catch {
		// Missing base, invalid metadata or unsupported updater: still offer the installer.
		return undefined;
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}

module.exports = { estimateDownloadSize };
