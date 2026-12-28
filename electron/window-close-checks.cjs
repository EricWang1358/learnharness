"use strict";

const { trustedSender } = require("./chatgpt-ipc.cjs");

// Only a window's current top frame can acknowledge its own save. A draft,
// path or session identifier never crosses this IPC boundary. The renderer
// remains responsible for recovery UI and for checking the current revision.
function registerWindowCloseChecks({ ipcMain, BrowserWindow, trustedAppWindows, origin, timeout = 30_000 }) {
	const owners = new Map();
	let next = 0, generation = 0, pending = false;
	function owner(event) {
		const win = BrowserWindow.fromWebContents(event.sender);
		return trustedAppWindows.has(win) && trustedSender(event, origin, BrowserWindow) ? win : null;
	}
	function forget(win, entry) {
		if (owners.get(win) !== entry) return;
		generation++;
		owners.delete(win);
		entry.finish?.(false);
		win.removeListener("closed", entry.remove);
		entry.contents.removeListener("did-navigate", entry.remove);
		entry.contents.removeListener("render-process-gone", entry.remove);
	}
	ipcMain.on("lh:close:watch", (event, watch) => {
		const win = owner(event);
		if (!win || typeof watch !== "boolean") return;
		const previous = owners.get(win);
		if (previous) forget(win, previous);
		if (!watch) return;
		const entry = { frame: event.senderFrame, contents: event.sender, remove: () => forget(win, entry) };
		generation++;
		owners.set(win, entry);
		win.once("closed", entry.remove);
		win.webContents.once("did-navigate", entry.remove);
		win.webContents.once("render-process-gone", entry.remove);
	});
	ipcMain.on("lh:close:result", (event, ticket, ready) => {
		const win = owner(event);
		const entry = win && owners.get(win);
		if (!entry || entry.frame !== event.senderFrame || entry.ticket !== ticket) return;
		if (entry.finish) entry.finish(ready === true);
		// A second answer can only revoke, never approve, a completed check.
		else if (ready === false) entry.approved = false;
	});

	function trusted(win, entry) {
		try {
			return trustedAppWindows.has(win) && win.webContents.mainFrame === entry.frame &&
				new URL(entry.frame.url).origin === origin;
		} catch { return false; }
	}
	function check(win, entry) {
		return new Promise(resolve => {
			const ticket = entry.ticket = ++next;
			entry.approved = false;
			const timer = setTimeout(() => entry.finish(false), timeout);
			entry.finish = value => {
				clearTimeout(timer);
				entry.finish = null;
				entry.approved = value;
				resolve(value);
			};
			try {
				if (!trusted(win, entry)) return entry.finish(false);
				// A hidden editor may need to show copy/retry/cancel controls.
				if (win.isMinimized()) win.restore();
				if (!win.isVisible()) win.show();
				win.focus();
				win.webContents.send("lh:close:prepare", ticket);
			} catch { entry.finish?.(false); }
		});
	}

	// null preserves the synchronous no-guard path. Do not queue a second
	// intent behind a pending decision (especially update vs ordinary quit).
	function prepare(only, update = false) {
		if (pending) return Promise.resolve(false);
		const batch = Array.from(owners).filter(([win]) => !only || win === only);
		if (!batch.length && !update) return null;
		// An update can spend time verifying an installer and reserving a
		// restart. Even an initially empty set can gain an editor meanwhile.
		const windows = Array.from(trustedAppWindows);
		const version = generation;
		let active = true;
		const current = () => active && (only || (version === generation &&
			windows.length === trustedAppWindows.size && windows.every(win => trustedAppWindows.has(win)))) &&
			batch.every(([win, entry]) => owners.get(win) === entry && entry.approved && trusted(win, entry));
		const release = () => {
			if (active && batch.length) pending = false;
			active = false;
		};
		if (!batch.length) return { current, release };
		pending = true;
		return Promise.all(batch.map(([win, entry]) => check(win, entry))).then(() => {
			const ready = current();
			if (update && ready) return { current, release };
			release();
			return ready;
		}, () => { release(); return false; });
	}
	function protect(event, action, only) {
		const approval = prepare(only);
		if (!approval) return false;
		event?.preventDefault();
		void approval.then(ready => { if (ready) action(); });
		return true;
	}
	return { prepare, prepareUpdate: () => prepare(undefined, true), protect, watching: () => owners.size > 0 };
}

module.exports = { registerWindowCloseChecks };
