"use strict";

const { createHash } = require("node:crypto");
const { lstatSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { waitForDevServer } = require("./dev-server-readiness.cjs");

// NSIS copies the executable before extracting the classroom. A ready
// marker from another build does not make a partially replaced tree ready.
function checkDshInstallation(root) {
	try {
		for (const relative of ["standalone/server.js", "standalone/.next/BUILD_ID", "dsh/worker.ts", "dsh/node.exe", ".lh-ready"]) {
			const file = lstatSync(join(root, relative));
			if (!file.isFile() || file.size === 0) throw new Error("Missing " + relative);
		}
		const expected = createHash("sha256").update(readFileSync(join(root, "standalone/.next/BUILD_ID"))).digest("hex");
		const marker = readFileSync(join(root, ".lh-ready"), "utf8").trim().toLowerCase();
		if (marker !== expected) throw new Error("Installation marker does not match BUILD_ID");
	} catch (cause) {
		throw Object.assign(new Error("Incomplete DSH installation: " + cause.message, { cause }), { code: "LH_DSH_INCOMPLETE" });
	}
}

// Observe the child synchronously in the spawn turn. Reuse the existing
// bounded HTTP probe, including its cancellation of outstanding requests.
// Once the classroom is ready, these listeners no longer own its lifetime.
async function waitForDshServer(app, child, url, { timeoutMs = 30000 } = {}) {
	const startup = new AbortController();
	let quitting = false;
	const quit = () => {
		quitting = true;
		startup.abort();
	};
	const exited = (code, signal) => startup.abort(new Error("Classroom server exited before startup: " + (signal || code)));
	const failed = error => startup.abort(error);
	app.once("before-quit", quit);
	child.once("exit", exited);
	child.once("error", failed);
	try {
		if (child.exitCode != null || child.signalCode != null) exited(child.exitCode, child.signalCode);
		await waitForDevServer(url, { signal: startup.signal, timeoutMs, requireSuccess: true });
		startup.signal.throwIfAborted();
		return true;
	} catch (error) {
		if (quitting) return false;
		if (startup.signal.aborted) throw startup.signal.reason;
		throw new Error("Classroom server did not respond within " + timeoutMs + "ms", { cause: error });
	} finally {
		child.removeListener("exit", exited);
		child.removeListener("error", failed);
		app.removeListener("before-quit", quit);
	}
}

// The service probe can pass even though the first classroom navigation
// fails. Watch only that initial load; leave ordinary navigation alone.
async function loadDshInitialWindow(app, win, url) {
	let cancelled = false, resolveCancel;
	const closed = new Promise(resolve => { resolveCancel = resolve; });
	const cancel = () => { cancelled = true; resolveCancel(false); };
	// Latch intentional quit before the desktop's server cleanup runs.
	app.prependOnceListener("before-quit", cancel);
	win.once("closed", cancel);
	try {
		if (win.isDestroyed?.()) return false;
		const loaded = Promise.resolve(win.loadURL(url)).then(() => true);
		return await Promise.race([loaded, closed]) && !cancelled && !win.isDestroyed?.();
	} catch (error) {
		if (cancelled || win.isDestroyed?.() || error?.code === "ERR_ABORTED" || error?.errno === -3) return false;
		throw Object.assign(new Error("Classroom window did not load: " + (error?.message ?? error), { cause: error }),
			{ code: "LH_DSH_FIRST_WINDOW" });
	} finally {
		app.removeListener("before-quit", cancel);
		win.removeListener("closed", cancel);
	}
}

module.exports = { checkDshInstallation, waitForDshServer, loadDshInitialWindow };
