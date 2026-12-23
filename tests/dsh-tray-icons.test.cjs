"use strict";
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { trayIcons } = require("../electron/dsh-tray-icons.cjs");

const ROOT = path.resolve(__dirname, "..");
const ASSET_DIR = path.join(ROOT, "build", "dsh-tray");
const SIZES = [16, 20, 24, 32];
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function pngSize(buffer) {
	assert.deepEqual(buffer.subarray(0, 8), PNG_SIG, "expected PNG signature");
	return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function findElectronBinary() {
	const resolved = require("electron");
	return typeof resolved === "string" && fs.existsSync(resolved) ? resolved : null;
}

test("bundled tray and menu glyph PNGs exist at exact 16/20/24/32 sizes", () => {
	for (const name of ["tray", "open", "exit"]) {
		for (const size of SIZES) {
			const file = path.join(ASSET_DIR, `${name}-${size}.png`);
			const buf = fs.readFileSync(file);
			assert.ok(buf.length > 0 && buf.length < 16 * 1024, `${name}-${size}.png size ${buf.length}`);
			assert.deepEqual(pngSize(buf), { width: size, height: size }, `${name}-${size}.png dimensions`);
		}
	}
});

test("dsh-tray-icons never calls app.getFileIcon or shell ICO extraction", () => {
	const source = fs.readFileSync(path.join(ROOT, "electron", "dsh-tray-icons.cjs"), "utf8");
	assert.doesNotMatch(source, /getFileIcon|child_process|extractIcon|shell/i);
});

test("packaged mode reads only resourcesPath/dsh-tray and degrades safely on missing or corrupt files", t => {
	const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-tray-icons-"));
	const prevResources = process.resourcesPath;
	t.after(() => {
		Object.defineProperty(process, "resourcesPath", { value: prevResources, configurable: true, writable: true });
		fs.rmSync(tempRoot, { recursive: true, force: true });
	});
	const setResources = value => Object.defineProperty(process, "resourcesPath", { value, configurable: true, writable: true });

	const makeMockElectron = isPackaged => ({
		app: { isPackaged },
		nativeImage: {
			createEmpty() {
				const reps = new Map();
				return {
					isEmpty: () => reps.size === 0,
					addRepresentation: ({ scaleFactor, buffer }) => { reps.set(scaleFactor, buffer); },
					getScaleFactors: () => [...reps.keys()],
					toDataURL: ({ scaleFactor = 1 } = {}) => {
						const buf = reps.get(scaleFactor);
						return buf ? "data:image/png;base64," + buf.toString("base64") : "";
					},
				};
			},
			createFromBuffer(buffer) {
				const valid = Buffer.isBuffer(buffer) && buffer.length >= 24 && buffer.subarray(0, 8).equals(PNG_SIG);
				return { isEmpty: () => !valid };
			},
		},
	});

	// Missing packaged directory must NOT fall back to repo build/dsh-tray.
	setResources(path.join(tempRoot, "missing-resources"));
	const missing = trayIcons(makeMockElectron(true));
	assert.equal(missing.tray.isEmpty(), true);
	assert.equal(missing.open, undefined);
	assert.equal(missing.exit, undefined);

	// Partial/corrupt packaged directory preserves valid tray sizes and drops corrupt menu glyphs.
	const partialDir = path.join(tempRoot, "partial", "dsh-tray");
	fs.mkdirSync(partialDir, { recursive: true });
	fs.copyFileSync(path.join(ASSET_DIR, "tray-16.png"), path.join(partialDir, "tray-16.png"));
	fs.writeFileSync(path.join(partialDir, "tray-20.png"), Buffer.from("not-a-png"));
	fs.copyFileSync(path.join(ASSET_DIR, "tray-32.png"), path.join(partialDir, "tray-32.png"));
	fs.writeFileSync(path.join(partialDir, "open-16.png"), Buffer.from("corrupt"));
	fs.copyFileSync(path.join(ASSET_DIR, "exit-16.png"), path.join(partialDir, "exit-16.png"));
	// Directory pretending to be exit-20.png must be skipped safely.
	fs.mkdirSync(path.join(partialDir, "exit-20.png"));
	setResources(path.join(tempRoot, "partial"));
	const partial = trayIcons(makeMockElectron(true));
	assert.equal(partial.tray.isEmpty(), false);
	assert.deepEqual(partial.tray.getScaleFactors(), [1, 2]);
	assert.equal(partial.open, undefined);
	assert.equal(partial.exit.isEmpty(), false);
	assert.deepEqual(partial.exit.getScaleFactors(), [1]);
});

test("real Electron 44 loads multi-size NativeImages, 32px dataURL, Tray and Menu icons", {
	skip: process.platform !== "win32" || process.env.LH_DSH_TRAY_SMOKE !== "1",
	timeout: 25000,
}, t => {
	const electronBin = findElectronBinary();
	assert.ok(electronBin, "Electron 44 binary not found");
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-tray-e44-"));
	t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
	const script = path.join(scratch, "probe.cjs");
	const modulePath = path.join(ROOT, "electron", "dsh-tray-icons.cjs");
	const userData = path.join(scratch, "userdata");
	fs.mkdirSync(userData, { recursive: true });
	fs.writeFileSync(script, `
const assert = require("node:assert/strict");
const electron = require("electron");
const { app, Menu, Tray } = electron;
const { trayIcons } = require(${JSON.stringify(modulePath)});
app.setPath("userData", ${JSON.stringify(userData)});
app.whenReady().then(() => {
	const icons = trayIcons(electron);
	for (const key of ["tray", "open", "exit"]) {
		assert.ok(icons[key], key + " missing");
		assert.equal(icons[key].isEmpty(), false, key + " empty");
		assert.deepEqual(icons[key].getSize(), { width: 16, height: 16 }, key + " 1x size");
		assert.deepEqual(icons[key].getScaleFactors(), [1, 1.25, 1.5, 2], key + " scales");
	}
	const url32 = icons.tray.toDataURL({ scaleFactor: 2 });
	assert.ok(url32.startsWith("data:image/png;base64,"), "32px dataURL prefix");
	const png32 = Buffer.from(url32.slice("data:image/png;base64,".length), "base64");
	assert.deepEqual({ w: png32.readUInt32BE(16), h: png32.readUInt32BE(20) }, { w: 32, h: 32 }, "32px PNG dims");
	const url16 = icons.tray.toDataURL();
	assert.ok(url16.startsWith("data:image/png;base64,"), "16px dataURL prefix");
	const menu = Menu.buildFromTemplate([
		{ label: "打开", icon: icons.open },
		{ type: "separator" },
		{ label: "彻底退出", icon: icons.exit },
	]);
	assert.equal(menu.items.length, 3);
	const tray = new Tray(icons.tray);
	tray.setToolTip("LearnHarness DSH Main Probe");
	tray.setContextMenu(menu);
	assert.equal(tray.isDestroyed(), false);
	tray.destroy();
	assert.equal(tray.isDestroyed(), true);
	console.log("E44_TRAY_ICONS_OK", png32.length);
	app.exit(0);
}).catch(err => {
	console.error(err);
	app.exit(1);
});
`);
	const out = execFileSync(electronBin, [script], {
		encoding: "utf8",
		timeout: 20000,
		windowsHide: true,
	});
	assert.match(out, /E44_TRAY_ICONS_OK \d+/);
});
