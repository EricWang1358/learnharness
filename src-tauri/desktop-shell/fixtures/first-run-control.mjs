// Test-only Unix bootstrap. Never install or invoke from the production shell.
// fd 2 is an inherited anonymous duplex control channel, not a log sink.
// stdin ends after one intent; stdout is the separate exact reply pipe.
import { Socket } from "node:net";
import { servePrivateFirstRunControl } from "../../../src/server/legacy-first-run-control.ts";

const VERSION = 1;
const LIMIT = 4096;
const HEADER = 5;
const socket = new Socket({ fd: 2, readable: true, writable: true });
const closed = new AbortController();
const epoch = Symbol();
const packet = Buffer.alloc(HEADER + LIMIT);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
let profile;
let waiting;
let count = 0;
let size = 0;

function revoke() {
	closed.abort();
	const request = waiting;
	waiting = undefined;
	request?.(undefined);
	socket.destroy();
}

socket.once("error", revoke);
socket.once("close", revoke);
socket.once("end", revoke);
socket.on("data", chunk => {
	if (!waiting || chunk.length > packet.length - size) return revoke();
	chunk.copy(packet, size);
	size += chunk.length;
	if (size < HEADER) return;
	const [version, number, allowed] = packet;
	const length = packet.readUInt16BE(3);
	if (version !== VERSION || number !== count || length > LIMIT ||
		(allowed !== 0 && allowed !== 1) ||
		(allowed === 1 ? (count === 1) !== (length > 0) : length !== 0)) {
		return revoke();
	}
	if (size < HEADER + length) return;
	if (size !== HEADER + length) return revoke();
	try {
		if (allowed === 1 && count === 1) profile = utf8.decode(packet.subarray(HEADER, size));
	} catch {
		return revoke();
	}
	const response = waiting;
	waiting = undefined;
	size = 0;
	response(allowed === 1 && profile ? { profile, epoch } : undefined);
});

function confirmProfile() {
	if (closed.signal.aborted || waiting || count >= 4) return Promise.resolve(undefined);
	return new Promise(resolve => {
		waiting = resolve;
		socket.write(Buffer.from([VERSION, ++count]), error => { if (error) revoke(); });
	});
}

try {
	const reply = await servePrivateFirstRunControl(process.stdin, { closed: closed.signal, confirmProfile });
	if (reply !== undefined) {
		await new Promise((resolve, reject) => process.stdout.write(reply, error => error ? reject(error) : resolve()));
	}
	// fd 2 can remain open until its peer gives up the inherited
	// descriptor. Use an explicit, versioned terminal control frame.
	if (!closed.signal.aborted) {
		await new Promise((resolve, reject) => socket.write(
			Buffer.from([VERSION, 0]), error => error ? reject(error) : resolve(),
		));
	}
} catch {
	process.exitCode = 2;
} finally {
	revoke();
}
