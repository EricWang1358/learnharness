"use strict";

// Exercise the packaged shell in a test Electron with an isolated appData
// path. Never launch a registered copy or contact the live update channel.
const assert = require("node:assert/strict");
const { existsSync, mkdirSync, writeFileSync } = require("node:fs");
const { basename, dirname, join } = require("node:path");
const { app, BrowserWindow, dialog, shell } = require("electron");
const base = process.env.APPDATA;
const actual = dirname(process.env.LH_DSH_SMOKE_SERVER);
const partial = process.argv.includes("--partial");
assert.ok(/^lh-dsh-/.test(basename(base)) && base === process.env.USERPROFILE && base === process.env.LOCALAPPDATA);
assert.equal(basename(process.execPath).toLowerCase(), "electron.exe");
assert.ok(existsSync(join(actual, "server", ".lh-ready")));
const resources = partial ? join(base, "incomplete") : actual;
const data = join(base, "LearnHarness DSH", "data");
mkdirSync(data, { recursive: true });
writeFileSync(join(data, "settings.json"), JSON.stringify({ version: 1, general: { autoUpdate: false } }));
Object.defineProperty(process, "resourcesPath", { value: resources });
Object.defineProperty(app, "isPackaged", { value: true });
app.setPath("appData", base);
app.commandLine.appendSwitch("disable-renderer-backgrounding");
const updates = require(join(actual, "app.asar", "electron/dsh-windows-updates.cjs"));
const createUpdater = updates.createUpdater;
updates.createUpdater = () => {
	const updater = createUpdater();
	assert.equal(updater.autoDownload, false);
	assert.equal(updater.autoInstallOnAppQuit, false);
	updater.checkForUpdates = updater.downloadUpdate = updater.quitAndInstall = () => app.exit(9);
	return updater;
};
shell.openExternal = () => app.exit(8);
dialog.showErrorBox = (_title, message) => {
	if (!partial || app.hasSingleInstanceLock() || BrowserWindow.getAllWindows().length || !message.includes("等待安装结束")) app.exit(7);
	else console.log("[release] incomplete, lock released");
};
app.on("browser-window-created", (_event, win) => {
	win.show = win.focus = () => {};
	if (partial) return app.exit(6);
	win.webContents.setBackgroundThrottling(false);
	win.webContents.once("did-finish-load", async () => {
		try {
			const location = new URL(win.webContents.getURL());
			if (location.protocol === "data:") {
				assert.equal(win.webContents.getTitle(), "LearnHarness × DSH");
				assert.match(decodeURIComponent(location.href), /default-src 'none'/);
				return;
			}
			assert.equal(location.pathname, "/chat/new");
			assert.equal(app.hasSingleInstanceLock(), true);
			assert.equal(app.getPath("userData"), dirname(data));
			const page = await win.webContents.executeJavaScript(`(async () => {
				await window.lh.downloadUpdate(0);
				await window.lh.cancelUpdate(0);
				return { form: !!document.querySelector('[data-testid="composer"]'), state: await window.lh.getUpdateState() };
			})()`);
			assert.equal(page.form, true);
			assert.equal(page.state.status, "idle");
			assert.equal(page.state.requiresConfirmation, true);
			console.log("[release] classroom ready, updater idle");
			app.quit();
		} catch (error) {
			console.error(error.message);
			app.exit(5);
		}
	});
});
setTimeout(() => app.exit(4), 55_000);
require(join(actual, "app.asar", "electron/main.cjs"));
