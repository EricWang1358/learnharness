"use strict";

const { randomBytes } = require("node:crypto");
const { performance } = require("node:perf_hooks");

const CHANNEL = "lh:private-beta:classroom-context";
const VERSION = 1;
const BOOTSTRAP_PATH = "/__lh_beta_bootstrap";
const CLASSROOM_PATH = "/chat/new";
const DEADLINE_MS = 8_000;
const LOOPBACK = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})$/u;
const CONTEXT = /^[A-Za-z0-9_.:-]{1,128}$/u;
const usedContents = new WeakSet();
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const blank = value => value === "" || value === "about:blank";

function dataPacket(value, keys) {
	if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
		Reflect.ownKeys(value).length !== keys.length) return;
	const descriptors = Object.getOwnPropertyDescriptors(value);
	if (!keys.every(key => Object.hasOwn(descriptors, key) && Object.hasOwn(descriptors[key], "value"))) return;
	return Object.fromEntries(keys.map(key => [key, descriptors[key].value]));
}

function closePort(port) {
	try { port?.close(); } catch { /* The isolated endpoint is already unreachable. */ }
}

/** Main-process only. The private native dispatcher calls the lifecycle
 * methods from its own callbacks (not from renderer IPC): requested after
 * accepting the native before-request, committed after the matching response,
 * finished only after both same-request uncached completion and native frame
 * finish. It also cancels other loads and calls revoke on redirects, failed
 * loads, or a lost lease. isOwnerLive binds that exact child and the privately
 * constructed window/preferences with the one approved packaged preload.
 *
 * This module opens no routes, sends no desktop credential, and installs no
 * WebRequest hooks. Proof is a main-only live receipt for the first classroom
 * document, not permission to reuse a frame/URL across browser documents.
 */
function createPrivateBetaProductDocumentWitness({
	mainWindow, session, origin, lifetime, isOwnerLive, resolveFrame, ownedWindowFor, onRevoked,
} = {}) {
	const bootstrapProof = Promise.withResolvers();
	const classroomProof = Promise.withResolvers();
	const prefix = typeof origin === "string" ? origin : "";
	const boot = { name: "bootstrap", url: prefix + BOOTSTRAP_PATH };
	const classroom = { name: "classroom", url: prefix + CLASSROOM_PATH };
	const removal = [];
	let epoch = boot, state = "boot", contents, contentsId, ipc, deadline, expiresAt, frameTaken = false;

	function revoke() {
		if (state === "closed") return false;
		// Revoke before closing native endpoints or calling an external observer.
		state = "closed";
		clearTimeout(deadline);
		const pairs = [boot.endpoint, classroom.endpoint];
		for (const doc of [boot, classroom]) {
			doc.endpoint = doc.snapshot = undefined;
		}
		for (const drop of removal.splice(0)) {
			try { drop(); } catch { /* Native listener already gone. */ }
		}
		for (const pair of pairs) {
			if (!pair) continue;
			pair.contextId = pair.nonce = undefined;
			closePort(pair.port);
		}
		bootstrapProof.resolve(false);
		classroomProof.resolve(null);
		try { onRevoked?.(); } catch { /* An observer cannot undo revocation. */ }
		return false;
	}

	function listen(emitter, event, fn) {
		emitter.on(event, fn);
		removal.push(() => emitter.removeListener(event, fn));
	}

	function renewDeadline() {
		clearTimeout(deadline);
		expiresAt = performance.now() + DEADLINE_MS;
		deadline = setTimeout(revoke, DEADLINE_MS);
		deadline.unref?.();
	}

	function owns() {
		try {
			return state !== "closed" && (expiresAt === undefined || performance.now() < expiresAt) &&
				lifetime?.aborted === false && isOwnerLive() === true &&
				mainWindow.isDestroyed() === false && mainWindow.webContents === contents &&
				(state === "proved" || mainWindow.isVisible() === false) && positiveId(contentsId) &&
				contents.id === contentsId && contents.isDestroyed() === false && contents.getType() === "window" &&
				contents.ipc === ipc && contents.session === session && ownedWindowFor(contents) === mainWindow &&
				session.isPersistent() === false && session.storagePath === null && session.getPreloadScripts().length === 0;
		} catch { return false; }
	}

	function snapshot(url) {
		try {
			if (!owns() || contents.getURL() !== url) return;
			const frame = contents.mainFrame;
			if (!frame || frame.isDestroyed() !== false || frame.detached !== false || frame.parent !== null ||
				frame.frames.length !== 0 || frame.url !== url || frame.origin !== origin) return;
			const { processId: pid, routingId: rid, frameTreeNodeId: node, frameToken: token } = frame;
			if (!positiveId(pid) || !positiveId(rid) || !positiveId(node) ||
				typeof token !== "string" || token.length < 1 || token.length > 128 || resolveFrame(pid, rid) !== frame) return;
			return { frame, pid, rid, node, token };
		} catch { return undefined; }
	}

	function still(doc) {
		const current = snapshot(doc.url);
		const fixed = doc.snapshot;
		return !!fixed && !!current && current.frame === fixed.frame && current.pid === fixed.pid &&
			current.rid === fixed.rid && current.node === fixed.node && current.token === fixed.token;
	}

	function isCurrent() {
		if (state !== "proved") return false;
		return !classroom.endpoint.closed && still(classroom) ? true : revoke();
	}

	const receipt = Object.freeze({
		isCurrent,
		takeFrame(expectedWindow) {
			if (frameTaken || expectedWindow !== mainWindow || !isCurrent()) return null;
			frameTaken = true;
			return classroom.snapshot.frame;
		},
	});

	function maybeChallenge(doc) {
		if (state === "closed" || doc !== epoch || !doc.finished || !doc.endpoint ||
			(doc === classroom && !boot.endpoint?.closed)) return state !== "closed";
		const p = doc.endpoint;
		if (p.nonce !== undefined || p.acked) return true;
		if (p.closed || !still(doc)) return revoke();
		try {
			p.nonce = randomBytes(32).toString("hex");
			p.port.postMessage({ version: VERSION, op: "challenge", nonce: p.nonce });
			return state !== "closed";
		} catch { return revoke(); }
	}

	function onPortMessage(doc, p, event) {
		try {
			const packet = dataPacket(event?.data, ["version", "op", "nonce", "contextId"]);
			if (state === "closed") return;
			if (doc !== epoch || doc.endpoint !== p || p.closed || p.acked || !doc.finished || !p.nonce ||
				!Array.isArray(event?.ports) || event.ports.length !== 0 || !packet ||
				packet.version !== VERSION || packet.op !== "context" || packet.nonce !== p.nonce ||
				packet.contextId !== p.contextId || !still(doc)) return revoke();
			p.acked = true;
			if (doc === boot) {
				state = "boot-proved";
				bootstrapProof.resolve(true);
			} else {
				if (!boot.endpoint?.closed || boot.endpoint.contextId === p.contextId) return revoke();
				p.nonce = p.contextId = boot.endpoint.contextId = undefined;
				state = "proved";
				expiresAt = undefined;
				clearTimeout(deadline);
				classroomProof.resolve(receipt);
			}
			return true;
		} catch { return revoke(); }
	}

	function onPortClose(doc, p) {
		if (state === "closed" || p.closed) return;
		p.closed = true;
		// Only the already-spent bootstrap endpoint may close during admission.
		if (doc !== boot || state !== "classroom" || !p.spent || !owns()) return revoke();
		return maybeChallenge(classroom);
	}

	function onHello(event, payload) {
		let first;
		try {
			const ports = event?.ports;
			first = Array.isArray(ports) ? ports[0] : undefined;
			if (!Array.isArray(ports) || ports.length !== 1) {
				if (Array.isArray(ports)) for (const port of ports.slice(1, 4)) closePort(port);
				return revoke();
			}
			const expected = epoch;
			const fixed = expected.snapshot;
			const packet = dataPacket(payload, ["version", "contextId", "page"]);
			// senderFrame is read synchronously, once. Never use its later value.
			const sender = event.senderFrame;
			if ((state !== "boot" && state !== "classroom") || !fixed || expected.endpoint ||
				event.type !== "frame" || event.sender !== contents || sender !== fixed.frame ||
				event.processId !== fixed.pid || event.frameId !== fixed.rid || !still(expected) || !packet ||
				packet.version !== VERSION || packet.page !== expected.name ||
				typeof packet.contextId !== "string" || !CONTEXT.test(packet.contextId) ||
				(expected === classroom && (packet.contextId === boot.endpoint?.contextId || first === boot.endpoint?.port)) ||
				!first || typeof first.on !== "function" || typeof first.close !== "function" ||
				typeof first.start !== "function" || typeof first.postMessage !== "function") return revoke();
			const p = { port: first, contextId: packet.contextId, closed: false, acked: false };
			expected.endpoint = p;
			first = undefined; // revoke owns this port from now on.
			listen(p.port, "message", data => onPortMessage(expected, p, data));
			listen(p.port, "close", () => onPortClose(expected, p));
			p.port.start();
			return maybeChallenge(expected);
		} catch { return revoke(); }
		finally { if (first) closePort(first); }
	}

	function started(details) {
		try {
			if ((state !== "boot" && state !== "classroom") || epoch.started || !owns() ||
				details?.isMainFrame !== true || details.isSameDocument !== false || details.url !== epoch.url) return revoke();
			if (epoch === boot) {
				if (details.initiator != null || !blank(contents.getURL()) || !blank(contents.mainFrame?.url)) return revoke();
			} else if (!boot.endpoint?.spent || !still(boot) || details.frame !== boot.snapshot.frame ||
				details.initiator !== boot.snapshot.frame) return revoke();
			epoch.started = true;
			return true;
		} catch { return revoke(); }
	}

	function requested(details) {
		try {
			if ((state !== "boot" && state !== "classroom") || !epoch.started || epoch.requestId !== undefined || !owns() ||
				details?.webContents !== contents || details.webContentsId !== contentsId || details.resourceType !== "mainFrame" ||
				details.method !== "GET" || details.url !== epoch.url || !positiveId(details.id) ||
				(details.uploadData !== undefined && !(Array.isArray(details.uploadData) && details.uploadData.length === 0))) return revoke();
			if (epoch === boot) {
				if (details.initiatorOrigin !== undefined) return revoke();
			} else if (details.initiatorOrigin !== origin || details.id === boot.requestId ||
				details.frame !== boot.snapshot.frame || !still(boot)) return revoke();
			epoch.requestId = details.id;
			return true;
		} catch { return revoke(); }
	}

	function committed(event) {
		try {
			if ((state !== "boot" && state !== "classroom") || !epoch.started || epoch.requestId === undefined ||
				epoch.snapshot || event?.requestId !== epoch.requestId || event.main !== true ||
				event.url !== epoch.url || event.status !== 200) return revoke();
			const current = snapshot(epoch.url);
			if (!current || current.pid !== event.processId || current.rid !== event.routingId ||
				(epoch === classroom && current.node !== boot.snapshot.node)) return revoke();
			// A frame object may be reused; the distinct new isolated context is
			// proved separately and is mandatory even when all native IDs agree.
			epoch.snapshot = current;
			return true;
		} catch { return revoke(); }
	}

	function finished(event) {
		try {
			const frame = epoch.snapshot;
			if ((state !== "boot" && state !== "classroom") || !frame || epoch.finished ||
				event?.requestId !== epoch.requestId || event.main !== true ||
				event.processId !== frame.pid || event.routingId !== frame.rid || !still(epoch)) return revoke();
			epoch.finished = true;
			return maybeChallenge(epoch);
		} catch { return revoke(); }
	}

	function enterClassroom() {
		const p = boot.endpoint;
		if (state !== "boot-proved" || !p?.acked || p.closed || !p.nonce || !still(boot)) return revoke();
		const nonce = p.nonce;
		try {
			// Spin up a single known transition only. The old endpoint may close
			// asynchronously but cannot answer another challenge or send again.
			p.nonce = undefined;
			p.spent = true;
			epoch = classroom;
			state = "classroom";
			renewDeadline();
			p.port.postMessage({ version: VERSION, op: "enter", nonce });
			return state !== "closed";
		} catch { return revoke(); }
	}

	try {
		const port = typeof origin === "string" ? LOOPBACK.exec(origin)?.[1] : undefined;
		contents = mainWindow?.webContents;
		contentsId = contents?.id;
		ipc = contents?.ipc;
		if (!port || Number(port) < 1024 || Number(port) > 65_535 || !(lifetime instanceof AbortSignal) ||
			!owns() || usedContents.has(contents) || ipc.listenerCount(CHANNEL) !== 0 || contents.isLoadingMainFrame() !== false ||
			!blank(contents.getURL()) || !blank(contents.mainFrame?.url)) revoke();
		else {
			usedContents.add(contents);
			listen(ipc, CHANNEL, onHello);
			listen(mainWindow, "closed", revoke);
			for (const name of ["destroyed", "render-process-gone"]) listen(contents, name, revoke);
			lifetime.addEventListener("abort", revoke, { once: true });
			removal.push(() => lifetime.removeEventListener("abort", revoke));
			renewDeadline();
		}
	} catch { revoke(); }

	return Object.freeze({
		started, requested, committed, finished, enterClassroom, revoke,
		whenBootstrapProved: () => bootstrapProof.promise,
		whenClassroomProved: () => classroomProof.promise,
	});
}

module.exports = { createPrivateBetaProductDocumentWitness };
