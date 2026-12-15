/**
 * Packaged only at server/first-run/owned-worker.mjs. This is a private
 * Unix sidecar, not a command, network listener, or launcher proof. Its
 * native parent must own the real profile lease until this process exits.
 * fd 0 is one intent followed by EOF, fd 1 the redacted outcome, and fd 2
 * the inherited duplex owner channel, never a diagnostic stream.
 */
import { servePrivateFirstRunControl } from "./control.mjs";

const V1 = 1;
const HEADER_BYTES = 5;
const PROFILE_BYTES = 4096;
const MAX_CHECKS = 4;
const IO_GRACE = 1500;
const replies = new Set([
	'{"version":1,"op":"state","state":"undecided"}\n',
	'{"version":1,"op":"state","state":"skipped"}\n',
	'{"version":1,"op":"state","state":"imported"}\n',
	'{"version":1,"op":"skipped","changed":true}\n',
	'{"version":1,"op":"skipped","changed":false}\n',
	'{"version":1,"op":"error","code":"invalid-request"}\n',
	'{"version":1,"op":"error","code":"lease-unavailable"}\n',
	'{"version":1,"op":"error","code":"choice-conflict"}\n',
	'{"version":1,"op":"error","code":"state-unavailable"}\n',
]);

function within(wait, onTimeOut) {
	let timer;
	return Promise.race([wait, new Promise(resolve => {
		timer = setTimeout(() => resolve(onTimeOut), IO_GRACE);
	})]).finally(() => clearTimeout(timer));
}

function send(output, value) {
	return within(new Promise(resolve => {
		try { output.write(value, error => resolve(!error)); }
		catch { resolve(false); }
	}), false);
}

async function ownedRound() {
	// A regular file, terminal or ordinary inherited log cannot receive a
	// receipt. Descriptor shape is not proof that the parent holds a lock.
	if (process.platform !== "linux" && process.platform !== "darwin") return 2;
	const { fstatSync } = process.getBuiltinModule("node:fs");
	const { Socket } = process.getBuiltinModule("node:net");
	const pipe = stat => stat.isFIFO() || stat.isSocket();
	if (!pipe(fstatSync(0)) || !pipe(fstatSync(1)) || !fstatSync(2).isSocket()) return 2;
	const owner = new Socket({ fd: 2, readable: true, writable: true });
	if (owner.localAddress || owner.remoteAddress) {
		owner.destroy();
		return 2;
	}

	const shutdown = new AbortController();
	const epoch = Symbol();
	const inbox = Buffer.alloc(HEADER_BYTES + PROFILE_BYTES);
	const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const peerEof = Promise.withResolvers();
	let profile;
	let pending;
	let buffered = 0;
	let check = 0;
	let denied = false;
	let ending = false;
	let protocolFault = false;
	let retired = false;

	function retire(malformed = false) {
		protocolFault ||= malformed;
		if (retired) return;
		retired = true;
		shutdown.abort();
		const complete = pending;
		pending = undefined;
		complete?.(undefined);
		peerEof.resolve(false);
		// Node can retain an inherited fd 2 independently of the Socket
		// wrapper. Half-close explicitly on an invalid round, without a
		// success terminal frame, and never keep the worker alive for a
		// bad or vanished peer.
		owner.unref();
		if (!owner.destroyed && !owner.writableEnded) owner.end(() => owner.destroy());
		else owner.destroy();
	}

	function observeBytes(chunk) {
		if (ending || !pending || chunk.length > inbox.length - buffered) return retire(true);
		chunk.copy(inbox, buffered);
		buffered += chunk.length;
		if (buffered < HEADER_BYTES) return;
		const allowed = inbox[2];
		const length = inbox.readUInt16BE(3);
		const firstPositive = check === 1 && allowed === 1;
		if (inbox[0] !== V1 || inbox[1] !== check || (allowed !== 0 && allowed !== 1) ||
			length > PROFILE_BYTES || firstPositive !== (length > 0)) return retire(true);
		const frameEnd = HEADER_BYTES + length;
		if (buffered < frameEnd) return;
		if (buffered !== frameEnd) return retire(true);
		if (firstPositive) {
			try { profile = utf8.decode(inbox.subarray(HEADER_BYTES, frameEnd)); }
			catch { return retire(true); }
			if (!profile || profile.includes("\0")) return retire(true);
		}
		inbox.fill(0, 0, buffered);
		buffered = 0;
		const complete = pending;
		pending = undefined;
		denied ||= allowed === 0;
		complete(denied ? undefined : { profile, epoch });
	}

	function confirmProfile() {
		if (shutdown.signal.aborted || ending || denied) return Promise.resolve(undefined);
		if (pending || check === MAX_CHECKS) {
			retire(true);
			return Promise.resolve(undefined);
		}
		return new Promise(resolve => {
			pending = resolve;
			void send(owner, Buffer.from([V1, ++check])).then(sent => { if (!sent) retire(); });
		});
	}

	owner.on("data", observeBytes);
	owner.once("error", () => retire());
	owner.once("close", () => retire());
	owner.once("end", () => {
		if (ending && !pending && !protocolFault) peerEof.resolve(true);
		else retire();
	});
	const output = process.stdout;
	const outputLost = () => retire();
	output.on("error", outputLost);

	try {
		const reply = await servePrivateFirstRunControl(process.stdin, { closed: shutdown.signal, confirmProfile });
		if (shutdown.signal.aborted || pending) return protocolFault ? 2 : 0;
		if (reply !== undefined) {
			if (!replies.has(reply) || !await send(output, reply)) return 2;
		}
		if (shutdown.signal.aborted) return protocolFault ? 2 : 0;
		ending = true;
		if (!await send(owner, Buffer.from([V1, 0]))) return protocolFault ? 2 : 0;
		// The parent half-closes its write end on the terminal frame.
		// Until that happens we do not treat our send as a clean exchange.
		return await within(peerEof.promise, false) && !protocolFault ? 0 : 2;
	} finally {
		retire();
		inbox.fill(0);
		output.removeListener("error", outputLost);
	}
}

// Loading this module does not start anything. The native invocation has
// only the fixed absolute script argument and no command/path override.
if (process.argv[1] === import.meta.filename) {
	try {
		process.exitCode = process.argv.length === 2 && process.execArgv.length === 0
			? await ownedRound() : 2;
	} catch {
		process.exitCode = 2;
	}
}
