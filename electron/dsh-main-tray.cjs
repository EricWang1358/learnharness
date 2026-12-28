"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { trustedSender } = require("./chatgpt-ipc.cjs");
const { replaceWithOwnedTemp } = require("./owned-temp-file.cjs");

// A single literal, separate from ui-preferences.json: older builds reject
// that entire profile if it contains any keys they don't recognize.
const choices = new Set(["ask", "exit", "tray"]);
function closePreference(profile) {
	const file = path.join(profile, "main-close-behavior");
	function inspect() {
		let stat;
		try { stat = fs.lstatSync(file); }
		catch (error) { if (error.code === "ENOENT") return null; throw error; }
		if (!stat.isFile()) throw new Error("Invalid close preference file.");
		return stat;
	}
	return {
		get() {
			const stat = inspect();
			if (!stat || stat.size > 4) return "ask";
			const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
			try {
				const opened = fs.fstatSync(fd);
				if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error("Close preference changed.");
				const bytes = Buffer.alloc(5);
				const value = bytes.toString("utf8", 0, fs.readSync(fd, bytes));
				return choices.has(value) ? value : "ask";
			} finally { fs.closeSync(fd); }
		},
		set(value) {
			if (!choices.has(value)) throw new Error("Invalid close preference.");
			replaceWithOwnedTemp(file, fd => fs.writeFileSync(fd, value), inspect);
		},
	};
}

function installMainTray({ electron, win, origin, getIcons, getColors, isQuitting, hasCloseChecks = () => false }) {
	const { app, ipcMain, BrowserWindow, dialog, Tray, Menu } = electron;
	const preference = closePreference(app.getPath("userData"));
	const title = app.getName();
	let tray = null, pending = null, disposed = false, querying = false;
	const active = () => !disposed && !querying && !isQuitting() && !win.isDestroyed();
	function authorize(event) {
		if (!active() || event.sender !== win.webContents || !trustedSender(event, origin, BrowserWindow)) {
			throw new Error("Untrusted desktop request.");
		}
	}
	ipcMain.handle("lh:main-close:get", event => {
		authorize(event);
		try { return preference.get(); }
		catch { throw new Error("Cannot read close preference."); }
	});
	ipcMain.handle("lh:main-close:set", (event, value) => {
		authorize(event);
		if (pending) throw new Error("Close decision pending.");
		try { preference.set(value); }
		catch { throw new Error("Cannot save close preference."); }
	});

	function removeTray() {
		const old = tray;
		tray = null;
		if (old && !old.isDestroyed()) old.destroy();
	}
	function restore() {
		// Do not reveal the startup window before the splash hands it off.
		if (!active()) return false;
		const reveal = tray || pending?.hiding;
		pending?.controller.abort();
		pending = null;
		if (!reveal) return false;
		if (win.isMinimized()) win.restore();
		win.show();
		win.focus();
		removeTray();
		return true;
	}
	function createTray({ tray: icon, open: openIcon, exit: exitIcon }) {
		if (!icon || icon.isEmpty()) throw new Error("Empty tray icon.");
		const current = new Tray(icon);
		tray = current;
		const open = () => { if (tray === current) restore(); };
		current.setToolTip(title);
		current.on("click", open);
		current.setContextMenu(Menu.buildFromTemplate([
			{ label: "打开", click: open, ...(openIcon && { icon: openIcon }) },
			{ type: "separator" },
			{ label: "彻底退出", ...(exitIcon && { icon: exitIcon }), click: () => { if (tray === current) void requestExit(); } },
		]));
		if (current.isDestroyed()) throw new Error("Tray unavailable.");
	}

	function requestExit() { return decide(true); }
	async function decide(explicitExit) {
		if (pending || !active()) return;
		const request = { controller: new AbortController(), hiding: false };
		pending = request;
		const { signal } = request.controller;
		let failure = "无法显示关闭提示。";
		try {
			let action = "exit", remember = false, readWarning = "", icons;
			if (!explicitExit) {
				try { action = preference.get(); }
				catch { action = "ask"; readWarning = "无法读取关闭设置，本次请重新选择。\n"; }
			}
			if (action !== "tray") {
				const ask = action === "ask";
				const buttons = ask ? ["彻底退出", "最小化到托盘", "取消"] : ["彻底退出", "取消"];
				const options = {
					title, type: "warning", signal, buttons, cancelId: buttons.length - 1, defaultId: buttons.length - 1,
					message: ask ? "关闭主窗口后要做什么？" : `彻底退出 ${title}？`,
					detail: readWarning + "彻底退出可能会中断正在执行的任务。" + (ask ? "最小化到托盘后，任务会继续运行。" : ""),
					...(ask ? { checkboxLabel: "记住我的选择", checkboxChecked: false } : {}),
				};
				// A hidden parent can leave either dialog inaccessible.
				const parent = !tray && win.isVisible() && !win.isMinimized() ? win : undefined;
				let result;
				try {
					const colors = getColors();
					let logo;
					try {
						icons = getIcons();
						logo = icons.tray.toDataURL({ scaleFactor: 2 });
					}
					catch { /* A missing logo must not prevent confirmation. */ }
					result = await require("./dsh-close-prompt.cjs").showClosePrompt({
						BrowserWindow, parent, colors, ask, readWarning: !!readWarning, logo, signal,
					});
				} catch {
					if (!active() || signal.aborted) return;
					result = await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
				}
				if (!active() || signal.aborted) return;
				if (result.response === 0) action = "exit";
				else if (ask && result.response === 1) action = "tray";
				else return;
				remember = ask && result.checkboxChecked;
			}
			if (action === "tray") {
				failure = "无法创建托盘图标，主窗口将保持打开。";
				request.hiding = true;
				icons = await (icons ?? getIcons());
				if (!active() || signal.aborted) return;
				createTray(icons);
			}
			if (remember) {
				failure = "无法保存关闭设置，主窗口将保持打开。";
				preference.set(action);
			}
			if (action === "tray") {
				failure = "无法隐藏主窗口。";
				win.hide();
			} else {
				// A pending editor check can still cancel before-quit. Keep the
				// tray and its restore action alive until approval in that case.
				if (!hasCloseChecks()) dispose();
				app.quit();
			}
		} catch {
			if (!active() || signal.aborted) return;
			if (!explicitExit) removeTray();
			dialog.showErrorBox(title, failure);
		} finally { if (pending === request) pending = null; }
	}
	function close(event) {
		if (!active()) return;
		event.preventDefault();
		// A cancelled editor check can reveal a previously hidden window.
		if (tray && win.isVisible()) removeTray();
		if (!tray) void decide(false);
	}
	function querySessionEnd() {
		// Windows can cancel a shutdown query. Don't strand a hidden window
		// by destroying its only restore affordance until session-end.
		querying = true;
		pending?.controller.abort();
		pending = null;
		setImmediate(() => { querying = false; });
	}
	function beforeQuit(event) {
		if (!event?.defaultPrevented && !hasCloseChecks()) dispose();
	}
	function dispose() {
		if (disposed) return;
		disposed = true;
		pending?.controller.abort();
		pending = null;
		win.removeListener("close", close);
		win.removeListener("closed", dispose);
		win.removeListener("query-session-end", querySessionEnd);
		win.removeListener("session-end", dispose);
		app.removeListener("before-quit", beforeQuit);
		ipcMain.removeHandler("lh:main-close:get");
		ipcMain.removeHandler("lh:main-close:set");
		removeTray();
	}
	win.on("close", close);
	win.once("closed", dispose);
	win.on("query-session-end", querySessionEnd);
	win.once("session-end", dispose);
	app.on("before-quit", beforeQuit);
	return { restore, requestExit, dispose };
}

module.exports = { installMainTray };
