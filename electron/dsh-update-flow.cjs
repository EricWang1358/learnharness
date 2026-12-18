"use strict";

const { createHash } = require("node:crypto");
const { createReadStream } = require("node:fs");
const { lstat, readFile } = require("node:fs/promises");
const { basename, join } = require("node:path");
const { CancellationToken } = require("builder-util-runtime");
const { validateManifest } = require("./dsh-windows-updates.cjs");

// The expected name, size and digest come from the pinned release feed,
// never the renderer or a local update-info.json. Check again on install:
// a downloaded installer can sit in the cache for days.
async function verifyInstaller(file, info) {
	if (!file || basename(file) !== info.path) return false;
	const before = await lstat(file);
	if (!before.isFile() || before.size !== info.files[0].size) return false;
	const hash = createHash("sha512");
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	const after = await lstat(file);
	return after.isFile() && after.ino === before.ino && after.ctimeMs === before.ctimeMs &&
		after.size === before.size && hash.digest("base64") === info.sha512;
}

// electron-updater's downloadUpdate() can fall through from an invalid
// cache to a network transfer. Never call it to restore a previous session.
// Reattach only the verified installer using the same helper as NSIS.
async function restoreInstaller(updater, info) {
	try {
		const helper = await updater.getOrCreateDownloadHelper();
		const dir = helper.cacheDirForPendingUpdate;
		if (!(await lstat(helper.cacheDir)).isDirectory() || !(await lstat(dir)).isDirectory()) return false;
		const metadata = join(dir, "update-info.json");
		const stat = await lstat(metadata);
		if (!stat.isFile() || stat.size > 8192) return false;
		const cached = JSON.parse(await readFile(metadata, "utf8"));
		if (cached.fileName !== info.path || cached.sha512 !== info.sha512) return false;
		const file = join(dir, info.path);
		if (!await verifyInstaller(file, info)) return false;
		const provider = await updater.clientPromise;
		await helper.setDownloadedFile(file, null, info, provider.resolveFiles(info)[0], info.path, false);
		return updater.installerPath === file;
	} catch {
		// No cache, inaccessible, or unsupported by this updater version.
		return false;
	}
}

// Only a successful check can make an offer. Each action consumes its
// ticket, so a late click from another window cannot accept a newer offer.
// Use promises for terminal transitions: NSIS can emit update-downloaded
// before finishing cache writes and even after a late cancellation.
function createDshUpdateFlow(updater, report, log, install) {
	let phase = "idle";
	let info = null;
	let ticket = 0;
	let transfer = null;
	function show(status, extra = {}) {
		phase = status;
		report(status, info?.version, extra.progress, {
			requiresConfirmation: true, ticket, fullSize: info?.files[0].size, ...extra,
		});
	}
	function fail(action, error) {
		log("DSH update " + action + " failed: " + (error?.message ?? error));
		show("error", { failed: action });
	}
	async function check() {
		if (phase === "checking" || transfer || phase === "downloaded" || phase === "installing") return;
		ticket++;
		info = null;
		show("checking");
		try {
			const result = await updater.checkForUpdates();
			if (!result) return show("idle");
			if (!result.isUpdateAvailable) return show("up-to-date");
			info = validateManifest(result.updateInfo);
			const restored = await restoreInstaller(updater, info);
			// NSIS normally skips hashing a file it cached in this process.
			// Drop only that in-memory shortcut if verification failed. The
			// next explicit download will validate the on-disk cache again.
			if (!restored && updater.downloadedUpdateHelper?.file) updater.downloadedUpdateHelper = null;
			show(restored ? "downloaded" : "available");
		} catch (error) {
			fail("check", error);
		}
	}
	updater.on("download-progress", progress => {
		if (!transfer || transfer.cancelled || phase !== "downloading") return;
		const { transferred, total, bytesPerSecond } = progress ?? {};
		if (!Number.isFinite(transferred) || transferred < 0) return;
		show("downloading", { progress: {
			transferred, total: Number.isFinite(total) && total > 0 ? total : null,
			bytesPerSecond: Number.isFinite(bytesPerSecond) && bytesPerSecond > 0 ? bytesPerSecond : null,
		} });
	});
	async function download(id) {
		if (id !== ticket || !info || phase !== "available" || transfer) return;
		ticket++;
		const token = transfer = new CancellationToken();
		show("downloading");
		try {
			const [file] = await updater.downloadUpdate(token);
			if (token.cancelled) return show("available");
			if (!file || file !== updater.installerPath || !await verifyInstaller(file, info)) throw new Error("Unexpected installer");
			if (token.cancelled) return show("available");
			log("DSH update downloaded: " + info.version);
			show("downloaded");
		} catch (error) {
			if (token.cancelled) show("available");
			else fail("download", error);
		} finally {
			transfer = null;
		}
	}
	function cancel(id) {
		if (id !== ticket || phase !== "downloading" || !transfer) return;
		show("cancelling");
		transfer.cancel();
	}
	async function installReady(id) {
		if (id !== ticket || !info || phase !== "downloaded") return;
		ticket++;
		show("installing");
		try {
			const file = updater.installerPath;
			if (!await verifyInstaller(file, info) || file !== updater.installerPath) throw new Error("Installer unavailable or changed");
			install();
		} catch (error) {
			fail("install", error);
		}
	}
	return { check, download, cancel, installReady };
}

module.exports = { createDshUpdateFlow };
