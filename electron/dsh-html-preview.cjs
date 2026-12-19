"use strict";

const { randomUUID } = require("node:crypto");

const SCHEME = "lh-preview";
const DOCUMENT = SCHEME + "://offline/index.html";
const MAX_BYTES = 2 * 1024 * 1024; // workspaceFile's UTF-8 text limit
const TICKET = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const NAME = /^[^\\/:*?"<>|\p{Cc}\p{Bidi_Control}]+\.html?$/iu;
const POLICY = [
	"sandbox allow-scripts", "default-src 'none'", "base-uri 'none'", "form-action 'none'",
	"frame-ancestors 'none'", "frame-src 'none'", "worker-src 'none'", "connect-src 'none'",
	"script-src 'unsafe-inline'", "style-src 'unsafe-inline'", "img-src data:",
].join("; ");
const block = event => event.preventDefault();

// Each session serves one in-memory response. No filesystem lookup, preload,
// application cookies or desktop API header are available to the document.
function offlineSession(session, snapshot) {
	const isolated = session.fromPartition("lh-preview-" + randomUUID(), { cache: false });
	if (isolated.isPersistent() || isolated.storagePath !== null || isolated.getPreloadScripts().length) {
		throw new Error("Expected an isolated preview session.");
	}
	isolated.enableNetworkEmulation({ offline: true });
	isolated.setPermissionCheckHandler(() => false);
	isolated.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
	isolated.setDevicePermissionHandler(() => false);
	isolated.setDisplayMediaRequestHandler((_request, reply) => reply(null));
	isolated.on("will-download", block);
	isolated.webRequest.onBeforeRequest({ urls: ["<all_urls>"] }, (details, reply) => {
		reply({ cancel: details.url !== DOCUMENT || details.resourceType !== "mainFrame" || details.method !== "GET" });
	});
	isolated.protocol.handle(SCHEME, request => {
		if (request.url !== DOCUMENT || request.method !== "GET" || snapshot.html === null) {
			return new Response(null, { status: 403 });
		}
		const html = snapshot.html;
		snapshot.html = null;
		return new Response(html, { headers: {
			"Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": POLICY,
			"Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
			"X-Content-Type-Options": "nosniff", "X-DNS-Prefetch-Control": "off",
		} });
	});
	return isolated;
}

function createHtmlPreviews({ BrowserWindow, session }) {
	const active = new WeakMap();

	// Opening a different document revokes the old one. A late unmount from
	// the old editor must never close a newer preview.
	function close(owner, ticket) {
		const current = active.get(owner);
		if (current && current.ticket === ticket) current.close();
	}

	function open(owner, ticket, filename, html) {
		return new Promise((resolve, reject) => {
			const previous = active.get(owner);
			if (owner.isDestroyed() || typeof ticket !== "string" || !TICKET.test(ticket) || previous?.ticket === ticket ||
				typeof filename !== "string" || filename.length > 255 || !NAME.test(filename) ||
				typeof html !== "string" || Buffer.byteLength(html) > MAX_BYTES) {
				throw new Error("Invalid HTML preview request.");
			}
			previous?.close();
			const host = owner.webContents;
			const snapshot = { html };
			const title = "DSH 交互预览 · " + filename;
			let isolated, preview;
			let closed = false, failed = false;
			const onNavigation = details => { if (details.isMainFrame) stop(); };
			function finish() {
				if (closed) return;
				closed = true;
				snapshot.html = null;
				if (active.get(owner)?.ticket === ticket) active.delete(owner);
				owner.off("closed", stop);
				host.off("destroyed", stop);
				host.off("render-process-gone", stop);
				host.off("did-start-navigation", onNavigation);
				isolated?.protocol.unhandle(SCHEME);
				if (failed) reject(new Error("The offline HTML preview could not be displayed."));
				else resolve();
			}
			function stop() {
				if (closed) return;
				if (preview && !preview.isDestroyed()) preview.destroy();
				else finish();
			}
			function fail() {
				failed = true;
				stop();
			}
			try {
				isolated = offlineSession(session, snapshot);
				preview = new BrowserWindow({
					parent: owner, title, show: false, width: 1040, height: 760,
					webPreferences: {
						session: isolated, sandbox: true, contextIsolation: true, webSecurity: true,
						nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
						webviewTag: false, devTools: false, navigateOnDragDrop: false, disableDialogs: true,
					},
				});
				preview.once("closed", finish);
				active.set(owner, { ticket, close: stop });
				owner.once("closed", stop);
				host.once("destroyed", stop);
				host.once("render-process-gone", stop);
				host.on("did-start-navigation", onNavigation);
				preview.setMenu(null);
				preview.on("page-title-updated", block);
				preview.once("unresponsive", fail);
				const contents = preview.webContents;
				contents.setWindowOpenHandler(() => ({ action: "deny" }));
				contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
				contents.once("render-process-gone", fail);
				for (const event of ["will-frame-navigate", "will-navigate", "will-redirect", "will-attach-webview", "will-prevent-unload"]) {
					contents.on(event, block);
				}
				void preview.loadURL(DOCUMENT).then(() => {
					if (closed) return;
					if (snapshot.html !== null || contents.getURL() !== DOCUMENT) return fail();
					preview.show();
				}).catch(fail);
			} catch { fail(); }
		});
	}
	return { open, close };
}

module.exports = { createHtmlPreviews };
