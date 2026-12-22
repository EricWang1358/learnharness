"use strict";

// The DSH release tags are dsh-<version>, whereas the upstream GitHub
// provider expects v<version>. Only consume this product's Windows feed.
const release = require("../dsh-windows.json");
const feed = Object.freeze({
	provider: "generic",
	url: release.homepage + "/releases/latest/download/",
	channel: release.channel,
	useMultipleRangeRequest: false,
});

function invalidManifest(message) {
	return Object.assign(new Error(message), { code: "ERR_UPDATER_INVALID_UPDATE_INFO" });
}

function installerName(version) {
	if (typeof version !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-alpha\.(?:0|[1-9]\d*))?$/.test(version)) {
		throw invalidManifest("Expected a stable or numbered alpha DSH release version");
	}
	return "LearnHarness-DSH-" + version + "-x64-Setup.exe";
}

function installerUrl(version) {
	return new URL(release.homepage + "/releases/download/dsh-" + version + "/" + installerName(version));
}

function quickName(version) {
	return installerName(version).replace("-Setup.exe", "-Update.lhp");
}

function validateManifest(info, { packagedVersion } = {}) {
	const name = installerName(info?.version);
	// Only the offline packager can validate its own alpha. The live
	// updater always consumes the stable channel, even from an alpha build.
	if (info.version.includes("-") && info.version !== packagedVersion) throw invalidManifest("Expected a stable DSH update");
	const file = info.files?.[0];
	if (!Array.isArray(info.files) || info.files.length !== 1 || file?.url !== name ||
		info.path !== name || info.packages != null || !Number.isSafeInteger(file.size) || file.size < 1 ||
		typeof file.sha512 !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512) ||
		info.sha512 !== file.sha512) throw invalidManifest("Invalid LearnHarness DSH Windows installer manifest");
	return info;
}

// NSIS copies the running setup to installer.exe for the next delta.
// After a successful upgrade only the same-version pending EXE is redundant.
// Never empty pending: another update may already be staged there.
async function cleanInstalledCopy(version, local = process.env.LOCALAPPDATA) {
	const path = require("node:path");
	const fs = require("node:fs/promises");
	const { createReadStream } = require("node:fs");
	const { createHash } = require("node:crypto");
	if (!local || !path.isAbsolute(local)) return 0;
	const cache = path.join(local, release.name + "-updater");
	const pending = path.join(cache, "pending");
	const base = path.join(cache, "installer.exe");
	const copy = path.join(pending, installerName(version));
	async function digest(file) {
		const hash = createHash("sha512");
		for await (const chunk of createReadStream(file)) hash.update(chunk);
		return hash.digest("hex");
	}
	try {
		if (!(await fs.lstat(cache)).isDirectory() || !(await fs.lstat(pending)).isDirectory()) return 0;
		const before = await fs.lstat(copy);
		const installed = await fs.lstat(base);
		if (!before.isFile() || !installed.isFile() || !before.size || before.size !== installed.size) return 0;
		if (await digest(copy) !== await digest(base)) return 0;
		const after = await fs.lstat(copy);
		if (!after.isFile() || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs || before.size !== after.size) return 0;
		await fs.unlink(copy);
		return before.size;
	} catch (error) {
		if (error.code === "ENOENT") return 0;
		throw error;
	}
}

function createUpdater(app) {
	const { NsisUpdater } = require("electron-updater");
	const { GenericProvider } = require("electron-updater/out/providers/GenericProvider");
	class DshProvider extends GenericProvider {
		constructor(_options, updater, runtime) {
			super(feed, updater, { ...runtime, isUseMultipleRangeRequest: false });
		}
		async getLatestVersion() {
			return validateManifest(await super.getLatestVersion());
		}
		resolveFiles(info) {
			// Only discover through "latest". Pin both copies of the version in the
			// URL so electron-updater finds the previous blockmap under its own tag.
			// This also keeps the EXE stable when a new release lands mid-download.
			const { version } = validateManifest(info);
			return super.resolveFiles(info).map(file => ({
				...file, url: installerUrl(version),
			}));
		}
	}
	const updater = new NsisUpdater({ provider: "custom", updateProvider: DshProvider }, app);
	// Checking the DSH feed never consents to a download or an install.
	updater.autoDownload = false;
	updater.autoInstallOnAppQuit = false;
	updater.disableWebInstaller = true;
	updater.allowPrerelease = false;
	updater.allowDowngrade = false;
	return updater;
}

module.exports = { cleanInstalledCopy, createUpdater, feed, installerName, installerUrl, quickName, validateManifest };
