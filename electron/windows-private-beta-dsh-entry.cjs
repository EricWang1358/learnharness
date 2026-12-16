"use strict";

const { randomBytes } = require("node:crypto");

const CHANNEL = "lh:dsh";
const VERSION = 1;
const REQUEST = "private-beta-entry-request";
const ABORT = "private-beta-entry-abort";
const RESULT = "private-beta-entry-result";
const REVOKED = "private-beta-entry-revoked";
const DEADLINE_MS = 8_000;
const MAX_LEASES_PER_OWNER = 64;
const KEY = /^[a-f0-9]{64}$/u;
const ENVELOPE = ["channel", "version", "op", "nonce", "id"];
const unavailable = () => new Error("The owned DSH window entry is unavailable.");

function hasOnlyDataKeys(value, keys) {
	if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
		Reflect.ownKeys(value).length !== keys.length) return false;
	return keys.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, "value"));
}

function verifiedNativeEntry(value, classroomPort) {
	if (!hasOnlyDataKeys(value, ["origin", "entryUrl"]) ||
		typeof value.origin !== "string" || typeof value.entryUrl !== "string") return;
	const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})$/u.exec(value.origin);
	if (!match) return;
	const port = Number(match[1]);
	if (port < 1024 || port > 65_535 || port === classroomPort) return;
	const prefix = value.origin + "/?token=";
	if (!value.entryUrl.startsWith(prefix)) return;
	const token = value.entryUrl.slice(prefix.length);
	if (!/^[A-Za-z0-9_-]{43}$/u.test(token) || Buffer.from(token, "base64url").toString("base64url") !== token) return;
	return value;
}

/**
 * Main-process only. Registered on the same owned-service ChildProcess as
 * its private ready handshake. No renderer IPC, URL, window, or navigation
 * is created here. The current classroom owner supplies both a native
 * predicate and its lifetime signal; neither is inferred from a URL.
 */
function createPrivateBetaDshEntryBroker({ nonce, classroomPort, write, serviceLive, pipeFailed }) {
	if (typeof nonce !== "string" || !KEY.test(nonce) || !Number.isInteger(classroomPort) ||
		classroomPort < 1024 || classroomPort > 65_535 || typeof write !== "function" ||
		typeof serviceLive !== "function" || typeof pipeFailed !== "function") throw unavailable();
	const issued = new Set();
	let current, stopped = false;
	function serviceIsLive() {
		try { return !stopped && serviceLive() === true; }
		catch { return false; }
	}
	function own(job) {
		try { return current === job && serviceIsLive() && !job.scope.signal.aborted && job.scope.isCurrent() === true; }
		catch { return false; }
	}
	function send(op, id) {
		const object = { channel: CHANNEL, version: VERSION, op, nonce, id };
		try { write(object, error => { if (error) pipeFailed(); }); }
		catch { pipeFailed(); }
	}
	function retire(job, notify) {
		if (current !== job) return;
		// Clear the authority before a signal listener can reenter.
		current = undefined;
		clearTimeout(job.timer);
		job.entryUrl = undefined;
		job.scope.signal.removeEventListener("abort", job.release);
		if (notify && serviceIsLive()) send(ABORT, job.id);
		if (!job.active) job.grant.reject(unavailable());
		job.loss.abort();
	}
	function acquire(signal, isCurrent) {
		try {
			if (current || !serviceIsLive() || !(signal instanceof AbortSignal) || signal.aborted ||
				typeof isCurrent !== "function" || isCurrent() !== true ||
				issued.size >= MAX_LEASES_PER_OWNER) throw unavailable();
			const id = randomBytes(32).toString("hex");
			if (issued.has(id)) throw unavailable();
			issued.add(id);
			const loss = new AbortController();
			const grant = Promise.withResolvers();
			const job = { id, scope: { signal, isCurrent }, loss, grant, active: false };
			job.release = () => retire(job, true);
			current = job;
			signal.addEventListener("abort", job.release, { once: true });
			job.timer = setTimeout(job.release, DEADLINE_MS);
			job.timer.unref?.();
			if (own(job)) send(REQUEST, id);
			else retire(job, false);
			return grant.promise;
		} catch { return Promise.reject(unavailable()); }
	}
	function receive(packet) {
		// Node's IPC supplies ordinary data. Reject every unknown shape,
		// including all of the stable desktop operations.
		try {
			const hasEntry = packet && typeof packet === "object" && Object.hasOwn(packet, "entry");
			if (!hasOnlyDataKeys(packet, hasEntry ? [...ENVELOPE, "entry"] : ENVELOPE) ||
				packet.channel !== CHANNEL || packet.version !== VERSION || packet.nonce !== nonce ||
				typeof packet.id !== "string" || !KEY.test(packet.id) || !issued.has(packet.id) ||
				(packet.op !== RESULT && (packet.op !== REVOKED || hasEntry))) return false;
			const entry = hasEntry && verifiedNativeEntry(packet.entry, classroomPort);
			if (hasEntry && !entry) return false;
			const job = current;
			// A reply may have crossed a release on the IPC wire. It cannot
			// mint another lease, or attach to another owner/request.
			if (!job || packet.id !== job.id) return true;
			if (!own(job)) { retire(job, true); return true; }
			if (packet.op === REVOKED) { retire(job, false); return true; }
			if (job.active) return false;
			if (!entry) { retire(job, false); return true; }
			clearTimeout(job.timer);
			job.active = true;
			job.entryUrl = entry.entryUrl;
			function isLive() {
				if (own(job)) return true;
				retire(job, true);
				return false;
			}
			job.grant.resolve(Object.freeze({
				origin: entry.origin,
				signal: job.loss.signal,
				isLive,
				takeEntryUrl() {
					if (!isLive() || typeof job.entryUrl !== "string") throw unavailable();
					const url = job.entryUrl;
					// Consume only this local receipt. The upstream process
					// token is not one-use and is never revoked by this.
					job.entryUrl = undefined;
					return url;
				},
				release: job.release,
			}));
			return true;
		} catch { return false; }
	}
	function close() {
		if (stopped) return;
		stopped = true;
		if (current) retire(current, false);
	}
	return Object.freeze({ acquire, receive, close });
}

module.exports = { createPrivateBetaDshEntryBroker };
