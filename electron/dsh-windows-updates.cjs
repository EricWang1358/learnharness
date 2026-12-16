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

function installerName(version) {
	if (typeof version !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
		throw new Error("Expected a stable DSH release version");
	}
	return "LearnHarness-DSH-" + version + "-x64-Setup.exe";
}

function validateManifest(info) {
	const name = installerName(info?.version);
	const file = info.files?.[0];
	if (!Array.isArray(info.files) || info.files.length !== 1 || file?.url !== name ||
		info.path !== name || info.packages != null || !Number.isSafeInteger(file.size) || file.size < 1 ||
		typeof file.sha512 !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512) ||
		info.sha512 !== file.sha512) throw new Error("Invalid LearnHarness DSH Windows installer manifest");
	return info;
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
				...file, url: new URL(release.homepage + "/releases/download/dsh-" + version + "/" + installerName(version)),
			}));
		}
	}
	const updater = new NsisUpdater({ provider: "custom", updateProvider: DshProvider }, app);
	updater.allowPrerelease = false;
	updater.allowDowngrade = false;
	return updater;
}

module.exports = { createUpdater, feed, installerName, validateManifest };
