import { performance } from "node:perf_hooks";
import type { PrivateBetaDshDesktopEntry } from "../core/contracts/dsh-classroom.ts";

const channel = "lh:dsh";
const version = 1;
const hex = /^[a-f0-9]{64}$/u;
const budget = 8_000;
const maxRequests = 64;

type Envelope = {
	channel: typeof channel;
	version: typeof version;
	nonce: string;
	id: string;
};
type Response = Envelope & (
	| { op: "private-beta-entry-result"; entry?: PrivateBetaDshDesktopEntry }
	| { op: "private-beta-entry-revoked" }
);
type Request = Envelope & {
	op: "private-beta-entry-request" | "private-beta-entry-abort";
};
type Attempt = {
	id: string;
	controller: AbortController;
	deadline: number;
	timer?: ReturnType<typeof setTimeout>;
	removeWatcher?: () => void;
};

function request(packet: unknown, nonce: string): Request | undefined {
	if (!packet || typeof packet !== "object" || Object.getPrototypeOf(packet) !== Object.prototype ||
		Object.keys(packet).length !== 5 ||
		!["channel", "version", "op", "nonce", "id"].every(key => Object.hasOwn(packet, key))) return;
	const value = packet as Record<string, unknown>;
	if (value.channel === channel && value.version === version && value.nonce === nonce &&
		typeof value.id === "string" && hex.test(value.id) &&
		(value.op === "private-beta-entry-request" || value.op === "private-beta-entry-abort")) {
		return { channel, version, nonce, id: value.id, op: value.op };
	}
}

/** Held only by the admitted Node child's inherited parent pipe. Neither
 * this lease nor its abort invalidates upstream's process-scoped token.
 */
export function createPrivateBetaNativeEntryIpc(options: {
	nonce: string;
	live: () => boolean;
	send: (response: Response) => void;
	read: (signal: AbortSignal) => Promise<{ entry: PrivateBetaDshDesktopEntry; peerLost: AbortSignal }>;
}) {
	if (!hex.test(options.nonce)) throw new Error("Native DSH entry unavailable");
	const seen = new Set<string>();
	let closed = false;
	let active: Attempt | undefined;

	function release(attempt: Attempt) {
		if (active !== attempt) return false;
		active = undefined;
		clearTimeout(attempt.timer);
		attempt.removeWatcher?.();
		attempt.controller.abort();
		return true;
	}

	function dispose() {
		if (closed) return;
		closed = true;
		if (active) release(active);
		seen.clear();
	}

	function stillOwned() {
		if (closed) return false;
		try { if (options.live()) return true; } catch { /* Treat a missing owner as closed. */ }
		dispose();
		return false;
	}

	function send(op: Response["op"], id: string, next?: {
		attempt: Attempt; entry: PrivateBetaDshDesktopEntry; peerLost: AbortSignal;
	}) {
		if (!stillOwned()) return;
		const envelope = { channel, version, nonce: options.nonce, id } as const;
		try {
			if (op === "private-beta-entry-result" && next) {
				if (active !== next.attempt) return;
				if (next.peerLost.aborted || performance.now() >= next.attempt.deadline) return refuse(next.attempt);
				const { origin, entryUrl } = next.entry;
				options.send({ ...envelope, op, entry: { origin, entryUrl } });
			} else options.send({ ...envelope, op });
		} catch { dispose(); }
	}

	function refuse(attempt: Attempt) {
		if (release(attempt)) send("private-beta-entry-result", attempt.id);
	}

	async function issue(attempt: Attempt) {
		try {
			const { entry, peerLost } = await options.read(attempt.controller.signal);
			if (active !== attempt || !stillOwned()) return;
			if (performance.now() >= attempt.deadline || peerLost.aborted) return refuse(attempt);
			const revoke = () => {
				if (release(attempt)) send("private-beta-entry-revoked", attempt.id);
			};
			peerLost.addEventListener("abort", revoke, { once: true });
			attempt.removeWatcher = () => peerLost.removeEventListener("abort", revoke);
			clearTimeout(attempt.timer);
			// The same peer and owner must still qualify at publication, not
			// merely when the request started or the worker answered.
			send("private-beta-entry-result", attempt.id, { attempt, entry, peerLost });
		} catch {
			// Never return an SDK exception, address or credential on failure.
			refuse(attempt);
		}
	}

	function accept(packet: unknown) {
		const deadline = performance.now() + budget;
		if (!stillOwned()) return;
		const message = request(packet, options.nonce);
		if (!message) return;
		const { op, id } = message;
		if (op === "private-beta-entry-abort") {
			if (active?.id === id) release(active);
			return;
		}
		if (seen.has(id)) return;
		if (seen.size >= maxRequests) {
			// Do not evict old IDs and accidentally reopen a replay.
			send("private-beta-entry-result", id);
			return;
		}
		seen.add(id);
		const remaining = deadline - performance.now();
		if (active || remaining <= 0) {
			send("private-beta-entry-result", id);
			return;
		}
		const attempt: Attempt = { id, controller: new AbortController(), deadline };
		active = attempt;
		attempt.timer = setTimeout(() => refuse(attempt), remaining);
		attempt.timer.unref();
		void issue(attempt);
	}

	return { accept, dispose };
}
