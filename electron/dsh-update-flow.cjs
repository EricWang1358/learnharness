"use strict";

const { createHash } = require("node:crypto");
const { createReadStream } = require("node:fs");
const { lstat, readFile } = require("node:fs/promises");
const { basename, join } = require("node:path");
const { CancellationToken } = require("builder-util-runtime");
const { validateManifest } = require("./dsh-windows-updates.cjs");
const { estimateDownloadSize } = require("./dsh-update-estimate.cjs");
const { readHighlights } = require("./dsh-highlights.cjs");
const codes = require("./dsh-update-codes.json");

// HttpError can include headers, signed redirects and even the response body.
// Only a known token or a three-digit HTTP status may cross the IPC boundary.
function updateErrorCode(error) {
	for (let depth = 0; error && depth < 4; depth++, error = error.cause) {
		const { code, statusCode } = error;
		if (Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599) return "HTTP " + statusCode;
		if (typeof code === "string" && Object.hasOwn(codes, code)) return code;
		const message = typeof error === "string" ? error : error.message;
		if (typeof message !== "string") continue;
		// Chromium often supplies only "net::ERR_…". builder-util-runtime
		// also uses plain Errors for file transfers and socket timeouts.
		const net = /^(?:Error: )?net::(ERR_[A-Z0-9_]+)\b/.exec(message)?.[1];
		if (net && Object.hasOwn(codes, net)) return net;
		const http = /^Cannot download "[^"]+", status ([45]\d\d):/.exec(message)?.[1];
		if (http) return "HTTP " + http;
		if (message === "Request timed out") return "ETIMEDOUT";
		if (message === "Request has been aborted by the server") return "ERR_CONNECTION_ABORTED";
		if (message.startsWith("Too many redirects (> ")) return "ERR_TOO_MANY_REDIRECTS";
	}
}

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
function createDshUpdateFlow(updater, report, log, install, quick, request, prepareClose) {
	let estimatedDownloadSize;
	let phase = "idle";
	let info = null;
	let highlights;
	let ticket = 0;
	let transfer = null;
	let route = {};
	let prepared = null;
	function show(status, extra = {}) {
		phase = status;
		report(status, info?.version, extra.progress, {
			...(highlights && { highlights }),
			...(status === "available" && estimatedDownloadSize && { estimatedDownloadSize }),
			requiresConfirmation: true, ticket, fullSize: info?.files[0].size, ...route, ...extra,
		});
	}
	function fail(action, error) {
		log("DSH update " + action + " failed: " + (error?.message ?? error));
		show("error", { failed: action, errorCode: updateErrorCode(error) });
	}
	function fallback(error, failed) {
		prepared?.dispose();
		prepared = null;
		// No implicit retry with the full installer. A distinct ticket and
		// user action are required after a failed lightweight update.
		ticket++;
		route = { fallback: updateErrorCode(error) || "DSH_QUICK_INVALID", failed };
		show("available");
	}
	async function check() {
		if (phase === "checking" || transfer || phase === "downloaded" || phase === "installing") return;
		ticket++;
		info = null;
		highlights = undefined;
		estimatedDownloadSize = undefined;
		route = {};
		show("checking");
		try {
			const result = await updater.checkForUpdates();
			if (!result) return show("idle");
			if (!result.isUpdateAvailable) return show("up-to-date");
			info = validateManifest(result.updateInfo);
			highlights = readHighlights(info.dshHighlights, info.version);
			const restored = await restoreInstaller(updater, info);
			// NSIS normally skips hashing a file it cached in this process.
			// Drop only that in-memory shortcut if verification failed. The
			// next explicit download will validate the on-disk cache again.
			if (!restored && updater.downloadedUpdateHelper?.file) updater.downloadedUpdateHelper = null;
			if (!restored && quick) route = quick.offer(info);
			if (!restored && !route.quick) estimatedDownloadSize = await estimateDownloadSize(updater, info, request);
			show(restored ? "downloaded" : "available");
		} catch (error) {
			fail("check", error);
		}
	}
	updater.on("download-progress", progress => {
		if (route.quick || !transfer || transfer.cancelled || phase !== "downloading") return;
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
			if (route.quick) {
				const controller = new AbortController();
				token.onCancel(() => controller.abort());
				prepared = await quick.prepare(info, controller.signal,
					progress => { if (!token.cancelled) show("downloading", { progress }); },
					() => { if (!token.cancelled) show("downloading", { preparing: true }); });
				if (token.cancelled) {
					prepared.dispose();
					prepared = null;
					return show("available");
				}
				return show("downloaded");
			}
			const [file] = await updater.downloadUpdate(token);
			if (token.cancelled) return show("available");
			if (!file || file !== updater.installerPath || !await verifyInstaller(file, info)) {
				throw Object.assign(new Error("Unexpected installer"), { code: "DSH_INSTALLER_INVALID" });
			}
			if (token.cancelled) return show("available");
			log("DSH update downloaded: " + info.version);
			show("downloaded");
		} catch (error) {
			if (token.cancelled) show("available");
			else if (route.quick) fallback(error, "download");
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
	// NSIS may report a failed launch by event instead of throwing.
	// Check/download errors are already handled by their promises.
	updater.on("error", error => {
		if (phase === "installing" && !route.quick) fail("install", error);
	});
	async function installReady(id) {
		if (id !== ticket || !info || phase !== "downloaded") return;
		ticket++;
		show("installing");
		let approval;
		const canRestart = () => {
			if (phase !== "installing") return false;
			if (approval === true || approval?.current?.() === true) return true;
			show("downloaded");
			return false;
		};
		try {
			// Finish any editor interaction before the final file verification
			// and before starting the short restart reservation. Revalidate
			// synchronously at each boundary, especially before arming the
			// helper (its eventual disconnect already commits the swap).
			approval = prepareClose ? await prepareClose() : true;
			if (!canRestart()) return;
			if (route.quick) {
				await prepared.verify();
				if (!canRestart()) return;
				const idle = await quick.idle().catch(() => null);
				if (!canRestart()) return;
				if (!idle) return show("downloaded", { blocked: idle === false ? "busy" : "unknown" });
				await prepared.arm();
				quick.quit();
				return;
			}
			const file = updater.installerPath;
			if (!await verifyInstaller(file, info) || file !== updater.installerPath) {
				throw Object.assign(new Error("Installer unavailable or changed"), { code: "DSH_INSTALLER_INVALID" });
			}
			if (!canRestart()) return;
			if (quick) {
				const idle = await quick.idle().catch(() => null);
				if (!canRestart()) return;
				if (!idle) return show("downloaded", { blocked: idle === false ? "busy" : "unknown" });
			}
			install();
		} catch (error) {
			if (route.quick) return fallback(error, "install");
			fail("install", error);
		} finally {
			approval?.release?.();
		}
	}
	return { check, download, cancel, installReady };
}

module.exports = { createDshUpdateFlow };
