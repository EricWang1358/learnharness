"use strict";

const HEADER = "x-learnharness-desktop";

/** Called for EVERY outgoing request, so redirects cannot carry the secret
 * to another origin. Never expose this function or its secret to preload. */
function desktopAPIHeaders(details, origin, secret, windows) {
	const headers = { ...details.requestHeaders };
	for (const name of Object.keys(headers)) if (name.toLowerCase() === HEADER) delete headers[name];
	if (!secret) return headers;
	try {
		const target = new URL(details.url);
		if (target.origin !== origin || target.username || target.password || !(target.pathname === "/api" || target.pathname.startsWith("/api/"))) return headers;
		const win = windows.find((candidate) => !candidate.isDestroyed() && candidate.webContents.id === details.webContentsId);
		if (!win || win.webContents.isDestroyed()) return headers;
		const contents = win.webContents;
		if (details.webContents && details.webContents !== contents) return headers;
		if (!details.frame || details.frame !== contents.mainFrame) return headers;
		if (new URL(contents.mainFrame.url).origin !== origin) return headers;
		if (details.initiatorOrigin !== undefined && details.initiatorOrigin !== origin) return headers;
		headers[HEADER] = secret;
	} catch { /* Missing/destroyed/navigated frames fail closed. */ }
	return headers;
}

const BETA_ORIGIN = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/u;
const BETA_CHAT = /^\/chat\/chat_[0-9a-z]{1,16}_[0-9a-f]{8}$/u;
const MAX_TRACKED = 2048;

function betaTarget(value, origin) {
	if (typeof value !== "string") return;
	try {
		const url = new URL(value);
		if (url.href === value && url.origin === origin && !url.username && !url.password && !url.hash) return url;
	} catch { /* An unrecognized native callback URL is not authoritative. */ }
}

function betaPage(url) {
	if (!url) return false;
	const chat = BETA_CHAT.test(url.pathname);
	if (!chat && url.pathname !== "/" && url.pathname !== "/chat/new") return false;
	const seen = new Set();
	for (const [key, value] of url.searchParams) {
		if (seen.has(key) || (key === "_rsc" ? !/^[A-Za-z0-9_-]{1,128}$/u.test(value) : key !== "prompt" || !chat)) return false;
		seen.add(key);
	}
	return true;
}

function betaHeader(headers, name, expected, optional = false) {
	const values = Object.keys(headers).filter(key => key.toLowerCase() === name);
	return values.length === 0 ? optional : values.length === 1 && headers[values[0]] === expected;
}

const requestId = details => Number.isSafeInteger(details?.id) && details.id >= 0 ? details.id : undefined;

/**
 * Main process only. There is no bootstrap or ambient "same origin" grant.
 * The owning launcher must supply an already independently authenticated,
 * committed native main frame of the designated classroom window. Merely
 * reading mainWindow.webContents.mainFrame on load is NOT that proof.
 *
 * Hook the returned functions to this window's session WebRequest callbacks
 * for ALL URLs: onBeforeRequest, onBeforeRedirect, onCompleted/onErrorOccurred
 * and onBeforeSendHeaders, respectively. The last one must always call headers,
 * including on denied requests, to strip inherited or forged capabilities.
 * A unified private navigation observer can own lifecycle too, opting out
 * of these local subscriptions and disposing on any ownership loss itself.
 * This is not registered by the current private beta launcher.
 */
function createPrivateDshBetaHeaderFilter({ mainWindow, authenticatedMainFrame, origin, secret, allowApi, registerLifecycle = true } = {}) {
	const tracked = new Map();
	const removal = [];
	let contents;
	let enabled = false;
	const revoke = () => { enabled = false; tracked.clear(); };
	const port = typeof origin === "string" ? BETA_ORIGIN.exec(origin)?.[1] : undefined;

	function realCommittedOwner() {
		try {
			return !!authenticatedMainFrame && !!contents && mainWindow.isDestroyed() === false &&
				mainWindow.webContents === contents && contents.isDestroyed() === false &&
				contents.mainFrame === authenticatedMainFrame && authenticatedMainFrame.detached === false &&
				authenticatedMainFrame.parent === null && betaPage(betaTarget(authenticatedMainFrame.url, origin)) &&
				betaPage(betaTarget(contents.getURL(), origin));
		} catch { return false; }
	}

	function live() {
		if (enabled && !realCommittedOwner()) revoke();
		return enabled;
	}

	try {
		if (port && Number(port) <= 65_535 && typeof secret === "string" && /^[0-9a-f]{64}$/u.test(secret)) {
			contents = mainWindow?.webContents;
			if (realCommittedOwner()) {
				const navigation = details => {
					if (details?.isMainFrame !== false && details?.isSameDocument !== true) revoke();
				};
				if (registerLifecycle) {
					for (const [event, handler] of [["did-start-navigation", navigation], ["render-process-gone", revoke], ["destroyed", revoke]]) {
						contents.on(event, handler);
						removal.push(() => contents.removeListener(event, handler));
					}
				}
				enabled = true;
			}
		}
	} catch { revoke(); }

	function candidate(details) {
		if (!live() || details.resourceType !== "xhr" || details.webContentsId !== contents.id ||
			details.webContents !== contents || details.frame !== authenticatedMainFrame || details.initiatorOrigin !== origin) return;
		const target = betaTarget(details.url, origin);
		if (!target) return;
		if (target.pathname === "/api" || target.pathname.startsWith("/api/")) {
			if (typeof details.method !== "string" || !/^[A-Z]+$/u.test(details.method) ||
				typeof allowApi !== "function" || allowApi({ url: target.href, method: details.method }) !== true) return;
			return "api";
		}
		if (details.method === "GET" && betaPage(target)) return "flight";
	}

	function remember(id, value) {
		if (!tracked.has(id) && tracked.size >= MAX_TRACKED) return revoke();
		tracked.set(id, value);
	}

	function beforeRequest(details) {
		const id = requestId(details);
		try {
			if (!live() || id === undefined) return;
			if (details.resourceType === "mainFrame" && (details.webContentsId === contents.id || details.webContents === contents)) {
				return revoke();
			}
			const kind = tracked.has(id) ? undefined : candidate(details);
			remember(id, kind && { kind, url: details.url, method: details.method });
		} catch { if (id !== undefined && live()) remember(id, undefined); }
	}

	function beforeRedirect(details) {
		const id = requestId(details);
		if (live() && id !== undefined) remember(id, undefined);
	}

	function completed(details) {
		const id = requestId(details);
		if (id !== undefined) tracked.delete(id);
	}

	function headers(details) {
		const next = { ...details?.requestHeaders };
		for (const name of Object.keys(next)) if (name.toLowerCase() === HEADER) delete next[name];
		const id = requestId(details);
		if (id === undefined) return next;
		const entry = tracked.get(id);
		if (tracked.has(id)) tracked.set(id, undefined); // One send, never another hop or retry.
		try {
			if (!entry || entry.url !== details.url || entry.method !== details.method ||
				entry.kind !== candidate(details) || !betaHeader(next, "host", "127.0.0.1:" + port, true) ||
				!betaHeader(next, "origin", origin, true) || !betaHeader(next, "sec-fetch-site", "same-origin", true) ||
				(entry.kind === "flight" && !betaHeader(next, "rsc", "1"))) return next;
			next[HEADER] = secret;
		} catch { /* Unrecognized or removed native request context stays scrubbed. */ }
		return next;
	}

	function dispose() {
		revoke();
		for (const remove of removal.splice(0)) {
			try { remove(); } catch { /* Already destroyed. */ }
		}
	}
	return Object.freeze({ beforeRequest, beforeRedirect, completed, headers, dispose });
}

module.exports = { desktopAPIHeaders, createPrivateDshBetaHeaderFilter, HEADER };
