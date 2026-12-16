"use strict";

/**
 * Installed as server/tauri-service-bridge.cjs and invoked by the trusted
 * desktop host with its verified server/dsh/node executable. stdin and
 * stdout are private, versioned JSON-lines pipes, not renderer interfaces.
 * This layer owns one direct child; the desktop host owns the process tree.
 */
const { fork } = require("node:child_process");
const { lstatSync, realpathSync, statSync } = require("node:fs");
const { Socket } = require("node:net");
const path = require("node:path");
const { TextDecoder } = require("node:util");

const VERSION = 1;
const HOST = "127.0.0.1";
const CHILD_CHANNEL = "lh:tauri-service";
const DSH_CHANNEL = "lh:dsh";
const MAX_FRAME_BYTES = 8192; // No LF delimiter in the limit.
const SECRET_SHAPE = /^[a-f0-9]{64}$/;
const DSH_ID_SHAPE = /^[a-f0-9]{32}$/;
const DSH_OPEN_TIMEOUT_MS = 45_000;
const DSH_OPEN_LIMIT = 256;
const STARTUP_TIMEOUT_MS = 30_000;
const TERMINATE_GRACE_MS = 2_000;
const safeEnvironment = [
	"PATH", "HOME", "USERPROFILE", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG",
	"APPDATA", "LOCALAPPDATA", "SHELL", "ComSpec", "PATHEXT", "ProgramFiles", "PSModulePath",
	"DSH_AGENTS_HOME", "DSH_TELEMETRY_DISABLED", "OPENROUTER_API_KEY", "OPENCODE_API_KEY",
	"HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy",
];

function exactKeys(value, fields) {
	return value !== null && typeof value === "object" && !Array.isArray(value) &&
		Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function validPort(value) {
	return Number.isInteger(value) && value >= 1 && value <= 65_535;
}

/** Locked DSH 0.3.0-rc.1 token authentication emits exactly this root URL.
 * Check its literal spelling before extraction; URL parsing would normalize
 * an alternate authority, port, path or trailing characters. The token is a
 * reusable host-lifetime capability, not a one-time ticket. */
function privateDshEntry(url, classroomPort) {
	if (typeof url !== "string" || url.length > 80) return;
	const parsed = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/\?token=([A-Za-z0-9_-]{43})$/.exec(url);
	if (!parsed || parsed[0] !== url) return;
	const [, rawPort, launchToken] = parsed;
	const port = Number(rawPort);
	if (!validPort(port) || port === 80 || port === classroomPort) return;
	if (Buffer.from(launchToken, "base64url").toString("base64url") !== launchToken) return;
	return { port, launchToken };
}

function relativePath(root, entry) {
	// Rust canonical paths on Windows may use the namespaced spelling.
	// Compare equivalent namespace forms without relaxing realpath checks.
	return path.relative(path.toNamespacedPath(root), path.toNamespacedPath(entry));
}

function isWithin(root, entry) {
	const relative = relativePath(root, entry);
	return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

function checkedResource(root, relative, directory = false) {
	const expected = path.join(root, relative);
	const actual = realpathSync(expected);
	// No redirection, even within the installation: the binder uses one
	// fixed, validated runtime layout, not a caller-supplied executable.
	if (relativePath(expected, actual) !== "") throw new Error("Redirected resource");
	const metadata = statSync(actual);
	if (directory ? !metadata.isDirectory() : !metadata.isFile()) throw new Error("Unexpected resource type");
	return actual;
}

function profileEntry(profile, name, directory) {
	const entry = path.join(profile, name);
	// First lstat observes even a dangling symlink: that is not an empty
	// profile slot. A linked auth file can alias the upstream profile too.
	const metadata = lstatSync(entry, { throwIfNoEntry: false });
	if (metadata && (
		metadata.isSymbolicLink() ||
		(directory ? !metadata.isDirectory() : !metadata.isFile() || metadata.nlink > 1) ||
		relativePath(entry, realpathSync(entry)) !== ""
	)) throw new Error("Unsafe profile entry");
	return entry;
}

function resolveLaunch(profile) {
	const root = realpathSync(__dirname);
	checkedResource(root, "standalone", true);
	const entry = checkedResource(root, "standalone/server.js");
	const dsh = checkedResource(root, "dsh", true);
	checkedResource(root, "dsh/worker.ts");
	const expectedProfile = path.resolve(profile);
	const profileDir = realpathSync(expectedProfile);
	if (relativePath(expectedProfile, profileDir) !== "" || !statSync(profileDir).isDirectory() ||
		profileDir === path.parse(profileDir).root || isWithin(root, profileDir) || isWithin(profileDir, root)) {
		throw new Error("Profile must be a separate canonical directory");
	}
	const data = profileEntry(profileDir, "data", true);
	const auth = profileEntry(profileDir, "auth.json", false);
	return { entry, dsh, data, auth };
}

function childEnvironment(launch, command) {
	const env = {};
	for (const name of safeEnvironment) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	return Object.assign(env, {
		NODE_ENV: "production",
		NEXT_TELEMETRY_DISABLED: "1",
		HOSTNAME: HOST,
		PORT: String(command.port),
		LH_DESKTOP_SERVER: "1",
		LH_DESKTOP_API_SECRET: command.desktopApiSecret,
		LH_DATA_DIR: launch.data,
		LH_AUTH_FILE: launch.auth,
		LH_DSH_RUNTIME_DIR: launch.dsh,
		LH_DSH_NODE: process.execPath,
		LH_TAURI_SERVICE_BRIDGE: "1",
	});
}

// Only test fixtures use explicit shorter deadlines. The executable's
// callers cannot change lifetimes or the launch target via stdin, argv or env.
function runBridge({
	startupMs = STARTUP_TIMEOUT_MS,
	terminateMs = TERMINATE_GRACE_MS,
	dshOpenMs = DSH_OPEN_TIMEOUT_MS,
} = {}) {
	const input = process.stdin;
	const output = process.stdout;
	// A regular redirected log or TCP transport is not the native host's
	// private pipe. The caller is still solely responsible for its peer.
	const privatePipes = input instanceof Socket && output instanceof Socket &&
		input.remoteAddress === undefined && output.remoteAddress === undefined;
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let frame = Buffer.alloc(0);
	let state = "waiting";
	let child;
	let terminal;
	let killTimer;
	let reapTimer;
	let outputFailed = false;
	let dshPending;
	let lastHandoffId;
	// Retain accepted IDs for this bridge lifetime. Evicting IDs would
	// make a delayed child reply able to match a recycled request.
	const openedDshIds = new Set();
	const startupTimer = setTimeout(() => fail("startup_timeout"), startupMs);

	function write(event) {
		if (outputFailed || output.destroyed) return;
		if (output.writableLength >= MAX_FRAME_BYTES * 2) {
			outputFailed = true;
			fail("service_lost");
			return;
		}
		output.write(JSON.stringify({ version: VERSION, ...event }) + "\n");
	}

	function finish() {
		if (state === "finished") return;
		state = "finished";
		clearTimeout(startupTimer);
		clearTimeout(killTimer);
		clearTimeout(reapTimer);
		input.off("data", onData);
		input.destroy();
		process.off("SIGTERM", stop);
		process.off("SIGINT", stop);
		process.exitCode = terminal.op === "error" ? 1 : 0;
		write(terminal);
	}

	function signalOwnedChild(signal) {
		if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
			try { child.kill(signal); } catch { /* wait for close or report a cleanup failure */ }
		}
	}

	function close(event) {
		if (state === "stopping" || state === "finished") return;
		state = "stopping";
		terminal = event;
		frame = Buffer.alloc(0);
		clearDshPending();
		lastHandoffId = undefined;
		clearTimeout(startupTimer);
		input.pause();
		if (child?.pid === undefined) return finish();
		signalOwnedChild("SIGTERM");
		killTimer = setTimeout(() => {
			signalOwnedChild("SIGKILL");
			reapTimer = setTimeout(() => {
				// No false "stopped" receipt if the process could not be
				// observed exiting. The Rust owner must reap its process tree.
				if (child?.connected) {
					try { child.disconnect(); } catch { /* IPC already closed */ }
				}
				child?.unref();
				terminal = { op: "error", code: "cleanup_failed" };
				finish();
			}, terminateMs);
		}, terminateMs);
	}

	function fail(code) {
		close({ op: "error", code });
	}

	function stop() {
		close({ op: "stopped" });
	}

	function disconnectedInput() {
		if (frame.length) fail("invalid_frame");
		else stop();
	}

	function clearDshPending() {
		const request = dshPending;
		dshPending = undefined;
		if (request) clearTimeout(request.timer);
		return request;
	}

	function dshError(id, code) {
		write({ op: "dsh-error", id, code });
	}

	function openDsh(id) {
		if (state !== "ready") return dshError(id, "not_ready");
		if (!privatePipes || !child?.connected) return dshError(id, "unavailable");
		if (dshPending?.id === id && !dshPending.expired) return;
		if (openedDshIds.has(id)) return dshError(id, "duplicate");
		if (dshPending) return dshError(id, "busy");
		if (openedDshIds.size >= DSH_OPEN_LIMIT) return dshError(id, "quota");

		const request = { id, expired: false, timer: undefined };
		openedDshIds.add(id);
		dshPending = request;
		request.timer = setTimeout(() => {
			if (dshPending !== request) return;
			// Keep the slot quarantined until the child actually answers or
			// its DSH host closes. Never overlap two real child commands.
			request.expired = true;
			dshError(id, "timeout");
		}, dshOpenMs);
		const unavailable = () => {
			if (dshPending !== request) return;
			clearTimeout(request.timer);
			if (!request.expired) {
				request.expired = true;
				dshError(id, "unavailable");
			}
		};
		try {
			child.send({ channel: DSH_CHANNEL, op: "open", id }, error => {
				if (error) unavailable();
			});
		} catch { unavailable(); }
	}

	function receiveDsh(message, classroomPort) {
		if (state !== "ready") return;
		if (message.op === "closed" && exactKeys(message, ["channel", "op"])) {
			const request = clearDshPending();
			const closedId = lastHandoffId;
			lastHandoffId = undefined;
			if (request && !request.expired) dshError(request.id, "closed");
			if (closedId) write({ op: "dsh-closed", id: closedId });
			return;
		}
		if (message.op !== "entry" || !dshPending || message.id !== dshPending.id) return;
		const request = clearDshPending();
		if (request.expired) return;
		// JSON IPC omits an undefined URL when Next cannot open the host.
		if (exactKeys(message, ["channel", "op", "id"])) return dshError(request.id, "unavailable");
		const entry = exactKeys(message, ["channel", "op", "id", "url"]) && privateDshEntry(message.url, classroomPort);
		if (!entry) return dshError(request.id, "invalid_entry");

		lastHandoffId = request.id;
		// The separate port and capability are for Rust's isolated bootstrap
		// handshake only. Do not log, fetch, follow redirects or navigate here.
		write({ op: "dsh-entry", id: request.id, ...entry });
	}

	function start(command) {
		let launch;
		try { launch = resolveLaunch(command.profileDir); }
		catch { return fail("invalid_layout"); }

		state = "starting";
		const expectedPort = command.port;
		let local;
		try {
			local = fork(launch.entry, [], {
				cwd: path.dirname(launch.entry),
				execPath: process.execPath,
				execArgv: [],
				env: childEnvironment(launch, command),
				// Only ready/control IPC, never raw server, plugin or model logs.
				stdio: ["ignore", "ignore", "ignore", "ipc"],
				windowsHide: true,
			});
		} catch { return fail("startup_failed"); }
		child = local;
		local.on("error", () => {
			if (child !== local) return;
			if (local.pid === undefined) {
				child = undefined;
				if (state === "stopping") finish();
				else fail("startup_failed");
			} else fail("service_lost");
		});
		local.on("exit", () => {
			if (child !== local) return;
			child = undefined;
			if (state === "stopping") finish();
			else fail("service_lost");
		});
		local.on("disconnect", () => fail("service_lost"));
		local.on("message", message => {
			if (child !== local || state === "stopping" || state === "finished") return;
			if (message?.channel === DSH_CHANNEL) return receiveDsh(message, expectedPort);
			if (message?.channel !== CHILD_CHANNEL) return;
			if (state !== "starting" || !exactKeys(message, ["channel", "version", "op", "host", "port"]) ||
				message.version !== VERSION || message.op !== "ready" || message.host !== HOST ||
				message.port !== expectedPort) return fail("readiness_mismatch");
			clearTimeout(startupTimer);
			state = "ready";
			write({ op: "ready", host: HOST, port: expectedPort });
		});
	}

	function dispatch(bytes) {
		let data;
		try { data = JSON.parse(decoder.decode(bytes)); }
		catch { return fail("invalid_frame"); }
		if (exactKeys(data, ["version", "op"]) && data.version === VERSION && data.op === "stop") {
			stop();
		} else if (
			exactKeys(data, ["version", "op", "id"]) && data.version === VERSION && data.op === "dsh-open" &&
			typeof data.id === "string" && data.id.length === 32 && DSH_ID_SHAPE.test(data.id)
		) {
			openDsh(data.id);
		} else if (
			state === "waiting" && exactKeys(data, ["version", "op", "port", "profileDir", "desktopApiSecret"]) &&
			data.version === VERSION && data.op === "start" && validPort(data.port) &&
			typeof data.profileDir === "string" && path.isAbsolute(data.profileDir) && !/[\x00-\x1f\x7f]/.test(data.profileDir) &&
			typeof data.desktopApiSecret === "string" && SECRET_SHAPE.test(data.desktopApiSecret)
		) {
			start(data);
		} else fail("invalid_frame");
	}

	function onData(chunk) {
		for (let offset = 0; offset < chunk.length && state !== "stopping" && state !== "finished";) {
			const newline = chunk.indexOf(0x0a, offset);
			const end = newline === -1 ? chunk.length : newline;
			if (frame.length + end - offset > MAX_FRAME_BYTES) return fail("invalid_frame");
			frame = Buffer.concat([frame, chunk.subarray(offset, end)]);
			if (newline === -1) return;
			const bytes = frame;
			frame = Buffer.alloc(0);
			dispatch(bytes);
			offset = newline + 1;
		}
	}

	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
	output.on("error", () => {
		outputFailed = true;
		fail("service_lost");
	});
	input.on("error", () => fail("service_lost"));
	input.on("end", disconnectedInput);
	input.on("close", disconnectedInput);
	if (input.isTTY || output.isTTY) fail("invalid_frame");
	else input.on("data", onData);
}

if (require.main === module) runBridge();
module.exports = { runBridge };
