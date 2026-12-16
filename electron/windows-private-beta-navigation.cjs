"use strict";

const { HEADER, createPrivateDshBetaHeaderFilter } = require("./desktop-api.cjs");

const BOOTSTRAP = "/__lh_beta_bootstrap";
const CLASSROOM = "/chat/new";
const NAVIGATION_TIMEOUT_MS = 8_000;
const LOOPBACK = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/u;
const ASSET = /^\/_next\/static\/[A-Za-z0-9_./~-]+$/u;
const staticTypes = new Set(["script", "stylesheet", "font", "image"]);
const redirectOrState = new Set([
	"location", "refresh", "set-cookie", "set-cookie2", "www-authenticate", "proxy-authenticate",
	"clear-site-data", "content-disposition",
]);
const positive = (id) => Number.isSafeInteger(id) && id > 0;
const deny = () => ({ cancel: true });

function fields(headers) {
	if (!headers || typeof headers !== "object") return;
	const result = new Map();
	for (const [key, value] of Object.entries(headers)) {
		const name = key.toLowerCase();
		if (result.has(name)) return;
		result.set(name, value);
	}
	return result;
}

function classroomResponse(headers) {
	const parsed = fields(headers);
	if (!parsed || [...parsed.keys()].some(name => redirectOrState.has(name))) return false;
	const mime = parsed.get("content-type"), cache = parsed.get("cache-control");
	return Array.isArray(mime) && mime.length === 1 && mime[0] === "text/html; charset=utf-8" &&
		Array.isArray(cache) && cache.length === 1 && typeof cache[0] === "string" &&
		cache[0].split(",").some(part => part.trim().toLowerCase() === "no-store");
}

function strip(details) {
	const headers = { ...details?.requestHeaders };
	for (const key of Object.keys(headers)) if (key.toLowerCase() === HEADER) delete headers[key];
	return headers;
}

/** A dormant, constructor-owned, one-document bridge. Only the private main
 * process may supply the one consumed bootstrap receipt and the still-live
 * child/window/session. This object installs no WebRequest or frame listeners:
 * the owner must route ALL URLs, errors, redirects and lifecycle to the same
 * observer, with exactly one session listener per event. It never starts a
 * window, generates a click or changes any browser fetch metadata.
 *
 * Electron does not give did-frame-navigate a WebRequest ID. This gate requires
 * one single admitted navigation in that exclusive owner, the matching wire
 * receipt, then the new current native frame and its finish. Unavailable native
 * context/order is a hard denial, not inferred from URL or a 200.
 */
function stripProductCredentials(headers) {
	for (const key of Object.keys(headers)) {
		if (["cookie", "authorization", "proxy-authorization"].includes(key.toLowerCase())) delete headers[key];
	}
	return headers;
}

function createNavigation({
	mainWindow, session, bootstrapFrame, origin, secret, lifetime, isOwnerLive,
	resolveFrame, ownedWindowFor, allowApi, onRevoked,
} = {}, productWitness) {
	const product = productWitness !== undefined;
	const outcome = Promise.withResolvers();
	const port = typeof origin === "string" ? LOOPBACK.exec(origin)?.[1] : undefined;
	const expectedBootstrap = port ? origin + BOOTSTRAP : undefined;
	const expectedClassroom = port ? origin + CLASSROOM : undefined;
	let phase = "dormant", contents, contentsId, old, committed, steady, requestId, timer, inPageUrl;
	let receivedEnd = false, frameFinished = false, productIntent = false, finishingProduct = false;

	function revoke() {
		if (phase === "closed") return false;
		phase = "closed";
		clearTimeout(timer);
		if (lifetime instanceof AbortSignal) lifetime.removeEventListener("abort", revoke);
		steady?.dispose();
		try { productWitness?.revoke(); } catch { /* All authority is already cut. */ }
		outcome.resolve(false);
		try { onRevoked?.(); } catch { /* The authority is already retired. */ }
		return false;
	}

	function liveOwner() {
		try {
			return phase !== "closed" && lifetime?.aborted === false && isOwnerLive() === true &&
				mainWindow.isDestroyed() === false && mainWindow.webContents === contents &&
				(product ? phase === "active" || mainWindow.isVisible() === false :
					phase === "dormant" || mainWindow.isVisible() === true) &&
				contents.getType() === "window" && contents.isDestroyed() === false && positive(contentsId) && contents.id === contentsId &&
				contents.session === session && ownedWindowFor(contents) === mainWindow &&
				session.isPersistent() === false && session.storagePath === null &&
				session.getPreloadScripts().length === 0;
		} catch { return false; }
	}

	function snapshot(expected) {
		try {
			if (!liveOwner() || contents.getURL() !== expected) return;
			const frame = contents.mainFrame;
			if (!frame || frame.isDestroyed() !== false || frame.detached !== false || frame.parent !== null ||
				frame.frames.length !== 0 || frame.url !== expected || frame.origin !== origin ||
				!positive(frame.processId) || !positive(frame.routingId) || !positive(frame.frameTreeNodeId) ||
				typeof frame.frameToken !== "string" || frame.frameToken.length === 0 || frame.frameToken.length > 128 ||
				resolveFrame(frame.processId, frame.routingId) !== frame) return;
			return { frame, pid: frame.processId, rid: frame.routingId, node: frame.frameTreeNodeId, token: frame.frameToken };
		} catch { return; }
	}

	function still(record, url) {
		const current = snapshot(url);
		return Boolean(record && current && current.frame === record.frame && current.pid === record.pid &&
			current.rid === record.rid && current.node === record.node && current.token === record.token);
	}

	try {
		contents = mainWindow?.webContents;
		contentsId = contents?.id;
		if (port && Number(port) >= 1024 && Number(port) <= 65535 && typeof secret === "string" &&
			/^[0-9a-f]{64}$/u.test(secret) && lifetime instanceof AbortSignal && typeof allowApi === "function" &&
			(!product || ["enterClassroom", "started", "requested", "committed", "finished", "whenClassroomProved", "revoke"]
				.every(name => typeof productWitness?.[name] === "function"))) {
			old = snapshot(expectedBootstrap);
		}
		if (!old || old.frame !== bootstrapFrame) revoke();
		else lifetime.addEventListener("abort", revoke, { once: true });
	} catch { revoke(); }

	function exactOldNavigation(details) {
		try {
			return still(old, expectedBootstrap) &&
				(product ? productIntent && mainWindow.isVisible() === false : mainWindow.isVisible() === true && mainWindow.isFocused() === true) &&
				details?.url === expectedClassroom && details.isMainFrame === true && details.isSameDocument === false &&
				details.frame === old.frame && details.initiator === old.frame;
		} catch { return false; }
	}

	function enterProductClassroom() {
		try {
			if (!product || productIntent || phase !== "dormant" || !still(old, expectedBootstrap)) return revoke();
			productIntent = true;
			if (productWitness.enterClassroom() !== true) return revoke();
			return true;
		} catch { return revoke(); }
	}

	function activeFrame() {
		try { return phase === "active" && still(committed, contents.getURL()); }
		catch { return false; }
	}

	function sameOrigin(value) {
		try {
			const url = new URL(value);
			if (url.href === value && url.origin === origin && !url.username && !url.password && !url.hash) return url;
		} catch { /* Unrecognized native callback URL. */ }
	}

	function didStartNavigation(details) {
		if (phase === "active") {
			// After admission the same document uses Next Flight; there is
			// no reusable second cross-document allowance.
			if (!activeFrame() || inPageUrl !== undefined || details?.isMainFrame !== true ||
				details.isSameDocument !== true || details.frame !== committed.frame || !sameOrigin(details.url) ||
				(product && details.url !== expectedClassroom &&
					!/^\/chat\/chat_[0-9a-z]{1,16}_[0-9a-f]{8}$/u.test(sameOrigin(details.url)?.pathname ?? ""))) return revoke();
			inPageUrl = details.url;
			return true;
		}
		if (phase !== "dormant" || !exactOldNavigation(details) || (product && productWitness.started(details) !== true)) return revoke();
		phase = "started";
		timer = setTimeout(revoke, NAVIGATION_TIMEOUT_MS);
		timer.unref?.();
		return true;
	}

	function willFrameNavigate(details) {
		if (phase !== "started" || !exactOldNavigation(details)) return revoke();
		phase = "armed";
		return true;
	}

	function sameRequestOwner(details, frame) {
		return liveOwner() && details?.webContentsId === contentsId && details?.webContents === contents &&
			frame !== undefined && details.frame === frame && details.initiatorOrigin === origin;
	}

	function mainRequest(details, frame) {
		return sameRequestOwner(details, frame) && details.resourceType === "mainFrame" &&
			details.url === expectedClassroom && details.method === "GET" &&
			(!product || details.referrer === "") &&
			(details.uploadData === undefined || (Array.isArray(details.uploadData) && details.uploadData.length === 0));
	}

	function publicAsset(details) {
		if (!(phase === "committed" ? still(committed, expectedClassroom) : activeFrame()) ||
			!sameRequestOwner(details, committed.frame) || details.method !== "GET" ||
			!staticTypes.has(details.resourceType)) return false;
		const url = sameOrigin(details.url);
		return !!url && !url.search && ASSET.test(url.pathname);
	}

	function ownedXHR(details) {
		return activeFrame() && sameRequestOwner(details, committed.frame) &&
			details.resourceType === "xhr" && !!sameOrigin(details.url);
	}

	function beforeRequest(details) {
		if (!liveOwner()) { revoke(); return deny(); }
		if (details?.resourceType === "mainFrame") {
			if (phase !== "armed" || !positive(details.id) || !still(old, expectedBootstrap) ||
				!mainRequest(details, old.frame) ||
				(product && productWitness.requested(details) !== true)) { revoke(); return deny(); }
			requestId = details.id;
			phase = "requested";
			return { cancel: false };
		}
		if (publicAsset(details)) return { cancel: false };
		if (ownedXHR(details)) { steady.beforeRequest(details); return { cancel: false }; }
		if (phase !== "dormant" && !sameOrigin(details?.url)) revoke();
		return deny();
	}

	function beforeSendHeaders(details) {
		const clean = product ? stripProductCredentials(strip(details)) : strip(details);
		if (!liveOwner()) { revoke(); return { cancel: true, requestHeaders: clean }; }
		if (details?.resourceType === "mainFrame" || (requestId !== undefined && details?.id === requestId)) {
			const browser = fields(details?.requestHeaders);
			if (phase === "requested" && details?.id === requestId && still(old, expectedBootstrap) &&
				mainRequest(details, old.frame) && browser && !browser.has(HEADER) &&
				(!browser.has("host") || browser.get("host") === "127.0.0.1:" + port) &&
				(!browser.has("origin") || browser.get("origin") === origin) &&
				browser.get("sec-fetch-site") === "same-origin" && browser.get("sec-fetch-mode") === "navigate" &&
				browser.get("sec-fetch-dest") === "document" &&
				(product ? productIntent && !browser.has("sec-fetch-user") : browser.get("sec-fetch-user") === "?1")) {
				phase = "sent";
				return { cancel: false, requestHeaders: { ...clean, [HEADER]: secret } };
			}
			revoke();
		} else if (publicAsset(details)) {
			return { cancel: false, requestHeaders: clean };
		} else if (ownedXHR(details)) {
			const headers = steady.headers(details);
			return { cancel: headers[HEADER] !== secret, requestHeaders: product ? stripProductCredentials(headers) : headers };
		}
		return { cancel: true, requestHeaders: clean };
	}

	function headersReceived(details) {
		if (!liveOwner()) { revoke(); return deny(); }
		if (details?.resourceType === "mainFrame" || (requestId !== undefined && details?.id === requestId)) {
			if (phase !== "sent" || details?.id !== requestId || !still(old, expectedBootstrap) ||
				!mainRequest(details, old.frame) || details.statusCode !== 200 ||
				!classroomResponse(details.responseHeaders)) { revoke(); return deny(); }
			phase = "accepted";
			return { cancel: false };
		}
		return { cancel: !(publicAsset(details) || ownedXHR(details)) };
	}

	function admit() {
		if (phase !== "committed" || !still(committed, expectedClassroom)) return revoke();
		steady = createPrivateDshBetaHeaderFilter({
			mainWindow, authenticatedMainFrame: committed.frame, origin, secret, allowApi, registerLifecycle: false,
		});
		phase = "active";
		clearTimeout(timer);
		outcome.resolve(true);
		return true;
	}

	function admitIfSettled() {
		if (phase !== "committed" || !receivedEnd || !frameFinished) return true;
		if (!still(committed, expectedClassroom)) return revoke();
		if (!product) return admit();
		if (finishingProduct) return revoke();
		finishingProduct = true;
		if (productWitness.finished({
			requestId, main: true, processId: committed.pid, routingId: committed.rid,
		}) !== true) return revoke();
		void productWitness.whenClassroomProved().then(proof => {
			if (phase === "closed") return;
			// The prior HTTP response and even a reusable FrameHost are
			// not proof. The independently authenticated isolated preload
			// must attest a new document of this same committed owner.
			if (!proof || !still(committed, expectedClassroom) || !proof.isCurrent() ||
				proof.takeFrame(mainWindow) !== committed.frame) return revoke();
			return admit();
		}, revoke);
		return true;
	}

	function completed(details) {
		if (!liveOwner()) return revoke();
		if (details?.resourceType === "mainFrame" || (requestId !== undefined && details?.id === requestId)) {
			const current = phase === "accepted" ? old : committed;
			if ((phase !== "accepted" && phase !== "committed") || receivedEnd || details?.id !== requestId ||
				!still(current, phase === "accepted" ? expectedBootstrap : expectedClassroom) ||
				!(mainRequest(details, current?.frame) || (product && phase === "committed" && mainRequest(details, old.frame))) ||
				details.fromCache !== false ||
				details.statusCode !== 200) return revoke();
			receivedEnd = true;
			return admitIfSettled();
		}
		steady?.completed(details);
		return true;
	}

	function didFrameNavigate(_event, url, status, _text, main, pid, rid) {
		if (phase !== "accepted" || url !== expectedClassroom || status !== 200 || main !== true) return revoke();
		const next = snapshot(expectedClassroom);
		if (!next || next.pid !== pid || next.rid !== rid || next.node !== old.node ||
			(product ? productWitness.committed({ requestId, url, status, main, processId: pid, routingId: rid }) !== true :
				next.frame === old.frame || (next.pid === old.pid && next.rid === old.rid) ||
				(next.pid === old.pid && next.token === old.token))) return revoke();
		committed = next;
		phase = "committed";
		return true;
	}

	function didFrameFinishLoad(_event, main, pid, rid) {
		if (phase !== "committed" || frameFinished || main !== true || pid !== committed.pid || rid !== committed.rid ||
			!still(committed, expectedClassroom)) return revoke();
		frameFinished = true;
		return admitIfSettled();
	}

	function didNavigateInPage(_event, url, main, pid, rid) {
		if (phase !== "active" || inPageUrl === undefined || inPageUrl !== url || main !== true ||
			pid !== committed.pid || rid !== committed.rid || !still(committed, url)) return revoke();
		inPageUrl = undefined;
		return true;
	}

	function errorOccurred(details) {
		if (details?.resourceType === "mainFrame" || (requestId !== undefined && details?.id === requestId)) return revoke();
		steady?.completed(details);
		return phase !== "closed";
	}

	return Object.freeze({
		didStartNavigation, willFrameNavigate, didFrameNavigate, didFrameFinishLoad, didNavigateInPage,
		beforeRequest, beforeSendHeaders, headersReceived, completed,
		beforeRedirect: revoke, errorOccurred, revoke,
		isActive: () => phase === "active" && (activeFrame() || revoke()),
		whenActive: () => outcome.promise,
		...(product ? { enterProductClassroom } : {}),
	});
}

function createPrivateDshBetaNavigation(options) {
	return createNavigation(options);
}

function createPrivateDshBetaProductNavigation(options, witness) {
	if (!witness) throw new Error("The private product document witness is unavailable.");
	return createNavigation(options, witness);
}

module.exports = { createPrivateDshBetaNavigation, createPrivateDshBetaProductNavigation };
