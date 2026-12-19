"use strict";

const { randomUUID } = require("node:crypto");
const { join } = require("node:path");

// Keep the web client alive behind the course while its view is detached.
// The lesson renderer can ask to show/hide it, but never sees an entry URL.
function createDshWindow(server, deps) {
	const standalone = createSurface(server, deps);
	const docks = new Map();
	return {
		open: standalone.open,
		openInline(parent, space) {
			if (parent.isDestroyed()) return false;
			if (!docks.has(parent)) {
				const dock = createSurface(server, deps, parent);
				docks.set(parent, dock);
				parent.once("closed", () => { dock.dispose(); docks.delete(parent); });
			}
			return docks.get(parent).open(space);
		},
		hideInline(parent) { docks.get(parent)?.hide(); },
		dictate(parent, ticket, text) { return docks.get(parent)?.dictate(ticket, text) ?? false; },
		layout(parent) { docks.get(parent)?.layout(); },
		dispose() {
			standalone.dispose();
			for (const dock of docks.values()) dock.dispose();
			docks.clear();
		},
	};
}

function createSurface(server, { BrowserWindow, WebContentsView, session, dialog, openExternalLink }, parent) {
	let window;
	let pending;
	let isolated;
	let disposed = false;
	let visible = false;
	let registered;
	let loadedOrigin;
	let draftTicket;
	// Only this window's active, isolated view can acknowledge its own draft.
	// The classroom receives an opaque one-shot handle, never a session or text.
	async function dictate(ticket, text) {
		const view = window?.webContents;
		if (!visible || !parent || !loadedOrigin || !view || view.isDestroyed() ||
			URL.parse(view.getURL())?.origin !== loadedOrigin) return false;
		if (ticket !== undefined && (!ticket || ticket !== draftTicket || typeof text !== "string" ||
			!text.trim() || text.length > 16384 || text.includes("\0"))) return false;
		const id = randomUUID();
		draftTicket = ticket ? undefined : id;
		const channel = "lh:dsh:dictation:" + id;
		const ipc = view.ipc;
		const accepted = await new Promise(resolve => {
			const done = ok => {
				clearTimeout(timer);
				ipc.removeListener(channel, reply);
				view.removeListener("destroyed", lost);
				resolve(ok);
			};
			const lost = () => done(false);
			const reply = (event, ok) => done(ok === true && event.senderFrame === view.mainFrame);
			const timer = setTimeout(lost, 2500);
			view.once("destroyed", lost);
			ipc.once(channel, reply);
			try { view.send("lh:dsh:dictation", { id, ticket, text }); } catch { lost(); }
		});
		if (!accepted || !visible || view !== window?.webContents || view.isDestroyed()) return false;
		if (!ticket) return draftTicket === id && id;
		view.focus();
		return true;
	}

	function layout() {
		if (!parent || parent.isDestroyed() || !window || !visible) return;
		const [width, height] = parent.getContentSize();
		const top = Math.max(50, Math.ceil(52 * parent.webContents.getZoomFactor()));
		window.setBounds({ x: 0, y: top, width, height: Math.max(0, height - top) });
	}
	function show() {
		if (!parent) { window.show(); return; }
		if (parent.isDestroyed()) return;
		if (!visible) parent.contentView.addChildView(window);
		visible = true;
		layout();
		window.webContents.focus();
	}
	function hide() {
		// Only fully loaded views are kept warm. A canceled first load
		// may already own a renderer even though it was never attached.
		const abandoned = parent && pending && !loadedOrigin ? window : undefined;
		draftTicket = undefined;
		pending?.controller.abort();
		pending = undefined;
		if (parent && !parent.isDestroyed() && visible && window) {
			parent.contentView.removeChildView(window);
			parent.webContents.focus();
		}
		visible = false;
		if (abandoned) {
			window = undefined;
			if (!abandoned.webContents.isDestroyed()) abandoned.webContents.close();
		}
	}
	function onNavigation(_event, _url, isInPlace, isMainFrame) {
		if (isMainFrame && !isInPlace) hide();
	}
	const parentContents = parent?.webContents;
	parent?.on("resize", layout);
	parentContents?.on("did-start-navigation", onNavigation);

	function retire() {
		const notify = parent && (pending || visible) && !parent.isDestroyed();
		hide();
		const old = window;
		window = undefined;
		isolated = registered = loadedOrigin = undefined;
		if (parent && old && !old.webContents.isDestroyed()) old.webContents.close();
		if (!parent && old && !old.isDestroyed()) old.destroy();
		if (notify) parent.webContents.send("lh:workspace:closed");
	}

	function receive(message) {
		if (message?.channel !== "lh:dsh") return;
		if (message.op === "closed") return retire();
		if (pending && message.op === "entry" && message.id === pending.id) pending.resolve(message.url);
	}

	function dispose() {
		if (disposed) return;
		disposed = true;
		parent?.off("resize", layout);
		// "closed" is emitted after Electron marks the BrowserWindow destroyed.
		parentContents?.off("did-start-navigation", onNavigation);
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
			server.send({ channel: "lh:dsh", op: "open", id, ...(request.space && { space: request.space }) }, error => {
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
			if (parent && window && loadedOrigin === entry.origin) {
				registered = request.space;
				show();
				return true;
			}
			const webPreferences = { session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false };
			const win = parent ? new WebContentsView({ webPreferences: { ...webPreferences, preload: join(__dirname, "dsh-dictation.cjs") } })
				: new BrowserWindow({ title: "DSH", show: false, webPreferences });
			const prior = window;
			window = win;
			if (parent) {
				// Loaded/attached state belongs to the retired renderer, not
				// to its still-loading replacement.
				if (prior && visible && !parent.isDestroyed()) parent.contentView.removeChildView(prior);
				visible = false;
				registered = loadedOrigin = draftTicket = undefined;
				if (prior && !prior.webContents.isDestroyed()) prior.webContents.close();
				const lost = () => { if (window === win) retire(); };
				win.webContents.once("destroyed", lost);
				win.webContents.once("render-process-gone", lost);
			} else win.once("closed", () => { if (window === win) window = undefined; });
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
			await Promise.race([(parent ? win.webContents : win).loadURL(entry.origin + "/"), new Promise((_, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			})]);
			if (pending !== request || window !== win) return false;
			loadedOrigin = entry.origin;
			registered = request.space;
			show();
			return true;
		} catch {
			if (pending !== request) return false;
			if (!parent || !loadedOrigin) retire();
			if (!parent) dialog.showErrorBox("DSH", "Could not open DSH. Check the runtime and try again.");
			return false;
		} finally {
			clearTimeout(timeout);
			if (pending === request) pending = undefined;
		}
	}

	function open(space) {
		if (disposed) return false;
		if (pending) return pending.launch;
		if (parent && window && loadedOrigin && (!space || registered === space)) {
			show();
			return true;
		}
		if (!parent && window && !window.isDestroyed()) {
			if (window.isMinimized()) window.restore();
			window.focus();
			return;
		}
		const request = { id: randomUUID(), space, controller: new AbortController(), ...Promise.withResolvers() };
		pending = request;
		request.launch = launch(request);
		return request.launch;
	}

	return { open, hide, layout, dispose, dictate };
}

module.exports = { createDshWindow };
