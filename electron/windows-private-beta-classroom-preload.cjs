"use strict";

/**
 * Trusted, packaged, sandbox-only preload for the private *product* shell.
 * It exposes nothing to the page. A private main-process receiver must
 * independently bind the real window, top-level frame, and navigation
 * before accepting this isolated context witness. This module grants no
 * credentials and has no connection to the manual first-hop probe.
 */
(() => {
	if (process.isMainFrame !== true || process.contextIsolated !== true || process.sandboxed !== true) return;
	const contextId = process.contextId;
	if (typeof contextId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(contextId)) return;
	const { ipcRenderer } = require("electron");
	const channel = "lh:private-beta:classroom-context";
	const inert = "/__lh_beta_bootstrap";
	const classroom = "/chat/new";
	const key = /^[a-f0-9]{64}$/u;

	function exactLocation() {
		const url = new URL(window.location.href);
		if (url.hostname !== "127.0.0.1" || url.protocol !== "http:" || url.username || url.password ||
			!url.port || !/^[1-9][0-9]{3,4}$/u.test(url.port) || Number(url.port) < 1024 || Number(url.port) > 65_535 ||
			url.search || url.hash || url.href !== window.location.href || (url.pathname !== inert && url.pathname !== classroom)) return;
		return url;
	}

	function start() {
		const startUrl = exactLocation();
		if (!startUrl) return;
		const page = startUrl.pathname === inert ? "bootstrap" : "classroom";
		const { port1, port2 } = new MessageChannel();
		let nonce, closed = false;
		let timer;
		function close() {
			if (closed) return;
			closed = true;
			nonce = undefined;
			clearTimeout(timer);
			window.removeEventListener("pagehide", close);
			port1.onmessage = null;
			port1.close();
		}
		window.addEventListener("pagehide", close, { once: true });
		timer = setTimeout(close, 8_000);
		port1.onmessage = event => {
			try {
				const message = event.data;
				if (closed || !message || typeof message !== "object" || Array.isArray(message) ||
					Reflect.ownKeys(message).length !== 3 || !["version", "op", "nonce"].every(name => Object.hasOwn(Object.getOwnPropertyDescriptor(message, name) ?? {}, "value")) ||
					message.version !== 1 || typeof message.nonce !== "string" || !key.test(message.nonce) ||
					exactLocation()?.href !== startUrl.href) return close();
				if (nonce === undefined && message.op === "challenge") {
					nonce = message.nonce;
					clearTimeout(timer);
					port1.postMessage({ version: 1, op: "context", nonce, contextId });
					return;
				}
				if (page === "bootstrap" && nonce !== undefined && message.op === "enter" && nonce === message.nonce) {
					// Only the one admitted inert realm may receive the
					// main process's fixed navigation intent. No synthetic
					// user click; no authority or URL supplied by the page.
					close();
					window.location.replace(startUrl.origin + classroom);
					return;
				}
				close();
			} catch { close(); }
		};
		try { ipcRenderer.postMessage(channel, { version: 1, contextId, page }, [port2]); }
		catch { port2.close(); close(); }
	}

	if (document.readyState === "loading") {
		function ready(event) {
			if (event.isTrusted !== true || document.readyState === "loading") return;
			window.removeEventListener("DOMContentLoaded", ready);
			start();
		}
		window.addEventListener("DOMContentLoaded", ready);
	} else start();
})();
