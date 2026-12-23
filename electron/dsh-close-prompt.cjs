"use strict";
const { closeHTML, closeSize, CLOSE_ACTION_URL } = require("./dsh-close-view.cjs");

// Match only submissions the fixed form can generate, not general URL parameters.
function decision(url, ask) {
	for (const [response, action] of ["exit", "tray", "cancel"].entries()) {
		if (!ask && action === "tray") continue;
		const base = `${CLOSE_ACTION_URL}?`;
		if (url === `${base}action=${action}`) return { response, checkboxChecked: false };
		if (ask && (url === `${base}action=${action}&remember=1` || url === `${base}remember=1&action=${action}`)) {
			return { response, checkboxChecked: action !== "cancel" };
		}
	}
}

async function showClosePrompt({ BrowserWindow, parent, colors, ask, readWarning, logo, signal }) {
	const cancelled = { response: 2, checkboxChecked: false };
	if (signal.aborted) return cancelled;
	const html = closeHTML({ colors, ask, readWarning, logo });
	const page = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
	const win = new BrowserWindow({
		...closeSize({ ask, readWarning }), useContentSize: true, show: false, frame: false,
		resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
		...(parent && { parent, modal: true }), backgroundColor: colors.color,
		webPreferences: {
			partition: "lh-main-close", sandbox: true, contextIsolation: true,
			nodeIntegration: false, javascript: false, devTools: false,
		},
	});
	let timer, abort;
	try {
		win.removeMenu();
		const contents = win.webContents;
		// Dedicated in-memory session. Even if navigation interception fails,
		// the placeholder form destination must never receive a network request.
		contents.session.webRequest.onBeforeRequest((details, callback) => {
			callback({ cancel: !details.url.startsWith("data:") });
		});
		contents.setWindowOpenHandler(() => ({ action: "deny" }));
		return await new Promise((resolve, reject) => {
			let ready = false;
			abort = () => resolve(cancelled);
			const failed = () => reject(new Error("Close prompt unavailable."));
			signal.addEventListener("abort", abort, { once: true });
			win.once("closed", abort);
			contents.once("render-process-gone", failed);
			contents.on("before-input-event", (event, input) => {
				if (input.type === "keyDown" && input.key === "Escape") {
					event.preventDefault();
					abort();
				}
			});
			contents.on("will-frame-navigate", event => { if (!event.isMainFrame) event.preventDefault(); });
			contents.on("will-navigate", event => {
				event.preventDefault();
				if (!ready || !event.isMainFrame || event.frame !== contents.mainFrame ||
					event.initiator !== contents.mainFrame || contents.getURL() !== page) return;
				const result = decision(event.url, ask);
				if (result) resolve(result);
			});
			timer = setTimeout(failed, 5000);
			const painted = new Promise(done => win.once("ready-to-show", done));
			Promise.all([painted, win.loadURL(page)]).then(() => {
				if (signal.aborted || win.isDestroyed()) return abort();
				clearTimeout(timer);
				win.show();
				win.focus();
				ready = true;
			}).catch(failed);
		});
	} finally {
		clearTimeout(timer);
		if (abort) signal.removeEventListener("abort", abort);
		if (!win.isDestroyed()) win.destroy();
	}
}

module.exports = { showClosePrompt };
