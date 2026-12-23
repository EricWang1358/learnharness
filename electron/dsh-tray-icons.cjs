"use strict";
const fs = require("node:fs");
const path = require("node:path");

const ICON_DIR = "dsh-tray";
const MAX_ICON_BYTES = 64 * 1024;
const REPRESENTATIONS = [
	{ size: 16, scaleFactor: 1 },
	{ size: 20, scaleFactor: 1.25 },
	{ size: 24, scaleFactor: 1.5 },
	{ size: 32, scaleFactor: 2 },
];

function resolveIconDir(electron) {
	if (electron?.app?.isPackaged) {
		return process.resourcesPath ? path.join(process.resourcesPath, ICON_DIR) : null;
	}
	return path.resolve(__dirname, "..", "build", ICON_DIR);
}

function readIconBuffer(dir, name, size) {
	const file = path.join(dir, `${name}-${size}.png`);
	try {
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || stat.size === 0 || stat.size > MAX_ICON_BYTES) return null;
		return fs.readFileSync(file);
	} catch {
		return null;
	}
}

function loadIcon(nativeImage, dir, name) {
	if (!dir) return null;
	const image = nativeImage.createEmpty();
	let added = 0;
	for (const { size, scaleFactor } of REPRESENTATIONS) {
		const buffer = readIconBuffer(dir, name, size);
		if (!buffer) continue;
		try {
			const probe = nativeImage.createFromBuffer(buffer);
			if (!probe || probe.isEmpty()) continue;
			image.addRepresentation({ scaleFactor, buffer });
			added++;
		} catch {
			// Skip unreadable or corrupt representation and keep the rest.
		}
	}
	return added > 0 && !image.isEmpty() ? image : null;
}

function trayIcons(electron) {
	const nativeImage = electron?.nativeImage;
	if (!nativeImage) throw new Error("Missing Electron nativeImage.");
	const dir = resolveIconDir(electron);
	const tray = loadIcon(nativeImage, dir, "tray") ?? nativeImage.createEmpty();
	const open = loadIcon(nativeImage, dir, "open") ?? undefined;
	const exit = loadIcon(nativeImage, dir, "exit") ?? undefined;
	return { tray, open, exit };
}

module.exports = { trayIcons };
