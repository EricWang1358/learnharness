"use strict";

const { randomUUID } = require("node:crypto");

/** Only the app menu can request a handoff. No URL goes to the lesson renderer. */
function createDshWindow(server, { BrowserWindow, session, dialog, openExternalLink }) {
	let window;
	let pending;
	let isolated;
	let disposed = false;

	function retire() {
		pending?.controller.abort();
		pending = undefined;
		if (window && !window.isDestroyed()) window.destroy();
		window = undefined;
		isolated = undefined;
	}

	function receive(message) {
		if (message?.channel !== "lh:dsh") return;
		if (message.op === "closed") return retire();
		if (pending && message.op === "entry" && message.id === pending.id) pending.resolve(message.url);
	}

	function dispose() {
		disposed = true;
		server.off("message", receive);
		server.off("disconnect", dispose);
		server.off("exit", dispose);
		retire();
	}
	server.on("message", receive);
	server.once("disconnect", dispose);
	server.once("exit", dispose);

	async function launch(request) {
		const { id, controller } = request;
		const { signal } = controller;
		const timeout = setTimeout(() => controller.abort(), 45_000);
		try {
			signal.addEventListener("abort", () => request.reject(new Error("DSH unavailable")), { once: true });
			server.send({ channel: "lh:dsh", op: "open", id }, error => {
				if (error) request.reject(error);
			});
			const entry = new URL(await request.promise);
			if (entry.protocol !== "http:" || entry.hostname !== "127.0.0.1" || !entry.port ||
				entry.username || entry.password || entry.pathname !== "/") throw new Error("Invalid DSH entry");
			signal.throwIfAborted();
			// Let DSH perform its normal login redirect inside an isolated, in-memory session.
			// Only the clean origin is ever loaded in a BrowserWindow or added to its history.
			isolated ??= session.fromPartition("dsh-" + id);
			const response = await isolated.fetch(entry.href, { credentials: "include", signal });
			await response.body?.cancel();
			if (!response.ok) throw new Error("DSH unavailable");
			signal.throwIfAborted();
			const win = new BrowserWindow({
				title: "DSH", show: false,
				webPreferences: { session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false },
			});
			window = win;
			win.once("closed", () => { if (window === win) window = undefined; });
			const restrictNavigation = (event, url) => {
				if (!URL.canParse(url) || new URL(url).origin !== entry.origin) event.preventDefault();
			};
			win.webContents.on("will-navigate", restrictNavigation);
			win.webContents.on("will-redirect", restrictNavigation);
			win.webContents.setWindowOpenHandler(({ url }) => {
				const target = URL.parse(url);
				if (target && target.origin !== entry.origin && ["http:", "https:"].includes(target.protocol)) {
					openExternalLink(url);
				}
				return { action: "deny" };
			});
			await Promise.race([win.loadURL(entry.origin + "/"), new Promise((_, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			})]);
			if (window === win && !win.isDestroyed()) win.show();
		} catch {
			if (pending !== request) return;
			retire();
			dialog.showErrorBox("DSH", "Could not open DSH. Check the runtime and try again.");
		} finally {
			clearTimeout(timeout);
			if (pending === request) pending = undefined;
		}
	}

	function open() {
		if (disposed) return;
		if (pending) return pending.launch;
		if (window && !window.isDestroyed()) {
			if (window.isMinimized()) window.restore();
			window.focus();
			return;
		}
		const request = { id: randomUUID(), controller: new AbortController(), ...Promise.withResolvers() };
		pending = request;
		request.launch = launch(request);
		return request.launch;
	}

	return { open, dispose };
}

module.exports = { createDshWindow };
