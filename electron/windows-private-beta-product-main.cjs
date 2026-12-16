"use strict";

const { randomBytes } = require("node:crypto");
const { fstatSync } = require("node:fs");
const {
	preparePrivateBetaProductOwnedService, preparePrivateBetaProductBootstrap,
	selectPrivateBetaPort, privateBetaAppReady,
} = require("./windows-private-beta.cjs");

const refused = () => new Error("The owned Windows DSH classroom could not be opened.");

// Optional assertions for a supervisor with its own inherited pipe. On an
// ordinary desktop there is no pipe and no observer. Never send raw native
// events, paths, tokens or tool data. No receiver participates in admission.
function productObserver() {
	try {
		const stream = process.stdout;
		if (!stream || !Number.isInteger(stream.fd) || !fstatSync(stream.fd).isFIFO() || stream.destroyed) return;
		let failed = false;
		const fail = () => { failed = true; };
		stream.on("error", fail);
		return stage => {
			if (failed || stream.destroyed || (stage !== "CLASSROOM_READY" && stage !== "OWNER_CLOSED")) return;
			try { stream.write("LH_DSH_PRODUCT/1 " + stage + "\n", error => { if (error) fail(); }); }
			catch { fail(); }
		};
	} catch { return; }
}

/**
 * Main-only lifecycle, not a new source of permission. The stamped caller
 * exclusively supplies the independently verified packaged service and
 * the product bootstrap factory; only their positive observable readiness
 * can present the same classroom window. None of the old QA's visible
 * proof steps or timers are a product path.
 */
async function runOwnedPrivateBetaProductWindow(electron, prepared, reservePort, waitForReady, prepareBootstrap, report) {
	const { app, BrowserWindow } = electron;
	const owner = new AbortController();
	const { signal } = owner;
	const stopped = Promise.withResolvers();
	const wake = () => stopped.resolve(false);
	const abort = () => owner.abort();
	const beforeQuit = event => { event.preventDefault(); normalClose ||= presented && qualified(); abort(); };
	let receipt, window, classroom, presented = false, normalClose = false;
	const live = () => !signal.aborted && receipt?.isLive() === true;
	const qualified = () => live() && classroom?.isActive() === true;
	const note = stage => { try { report?.(stage); } catch { /* Reporting can never change the application's result. */ } };
	signal.addEventListener("abort", wake, { once: true });
	app.on("before-quit", beforeQuit);
	app.on("window-all-closed", abort);
	try {
		const port = await reservePort(signal);
		if (signal.aborted) throw refused();
		const desktopCapability = randomBytes(32).toString("hex");
		receipt = await prepared.start({ port, desktopCapability, lifetime: signal });
		void receipt.whenLost().then(abort, abort);
		await waitForReady(app, signal);
		if (app.isReady() !== true || !live()) throw refused();
		const plan = prepareBootstrap(electron, port, live);
		await plan.prepareDirectProduct(signal);
		if (!live() || app.isReady() !== true) throw refused();
		window = new BrowserWindow(plan.windowOptions);
		window.once("close", () => {
			normalClose ||= presented && qualified();
			abort();
		});
		const bootstrap = await plan.observe(window, signal);
		if (!live() || !bootstrap.isCurrent()) throw refused();
		classroom = bootstrap.prepareProductClassroom(window, { desktopCapability, onRevoked: abort });
		if (classroom.enterProductClassroom() !== true ||
			await Promise.race([classroom.whenActive(), stopped.promise]) !== true || !qualified()) throw refused();
		// Nothing is visible until the actually committed classroom context
		// is admitted. Menu removal is local and follows with a new check.
		window.removeMenu();
		if (!qualified() || window.isDestroyed() || window.isVisible()) throw refused();
		window.show();
		if (!qualified() || window.isDestroyed() || !window.isVisible()) throw refused();
		presented = true;
		note("CLASSROOM_READY");
		await stopped.promise;
		if (!normalClose) throw refused();
	} finally {
		abort();
		try { if (window && !window.isDestroyed()) window.destroy(); }
		finally {
			try {
				app.removeListener("before-quit", beforeQuit);
				app.removeListener("window-all-closed", abort);
			} finally {
				signal.removeEventListener("abort", wake);
				if (receipt && !await receipt.stop()) throw refused();
			}
		}
	}
	// A normal application close and the owned direct child's confirmed
	// exit are not a process-tree (Job Object) exit attestation.
	// Lack of observation affects acceptance only, never runtime exit.
	try { if (receipt && window?.isDestroyed() === true) note("OWNER_CLOSED"); }
	catch { /* The supervisor must treat the missing observation as unproved. */ }
}

async function runPrivateBetaProductMain(electron) {
	// Profile binding and the product-specific single-instance lock must
	// happen synchronously, before Chromium's ready-time storage access.
	const prepared = preparePrivateBetaProductOwnedService(electron.app);
	return await runOwnedPrivateBetaProductWindow(
		electron, prepared, selectPrivateBetaPort, privateBetaAppReady, preparePrivateBetaProductBootstrap, productObserver(),
	);
}

module.exports = { runPrivateBetaProductMain, runOwnedPrivateBetaProductWindow };
