"use strict";

const TITLE = "LearnHarness × DSH";
const SWEEP_MS = 1400;
const HOLD_MS = 200;
const LETTER_MS = 500;

// Only trusted boot palette values from chromeColors, no renderer or network.
function splashURL({ color, symbolColor }) {
	// Preserve reading order and spacing; only the reveal runs backwards.
	const intervals = TITLE.replaceAll(" ", "").length - 1;
	const stagger = (SWEEP_MS - LETTER_MS) / intervals;
	let step = intervals;
	const letters = Array.from(TITLE, letter => letter === " " ? letter :
		`<span style="--step:${step--}">${letter}</span>`).join("");
	const html = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${TITLE}</title>
<style>
body { margin: 0; height: 100vh; display: grid; place-items: center; overflow: hidden;
  background: ${color}; color: ${symbolColor}; user-select: none; -webkit-app-region: drag; }
h1 { margin: 0; font: 600 min(7vw, 36px)/1.25 "Segoe UI Variable Display", "Segoe UI", sans-serif;
  letter-spacing: -.035em; white-space: nowrap; }
span { display: inline-block; }
@media (prefers-reduced-motion: no-preference) {
  span { animation: reveal ${LETTER_MS}ms ease-in-out calc(var(--step) * ${stagger}ms) backwards; }
  @keyframes reveal { from { opacity: .52; } }
}
</style><h1 aria-label="${TITLE}">${letters}</h1></html>`;
	return "data:text/html;charset=utf-8," + encodeURIComponent(html);
}

// Hydration normally reports within moments of first paint. A painted page that
// never mounts (for example a root error page) is shown after this short grace.
const PAINT_GRACE_MS = 3000;
const READY_LIMIT_MS = 30000;

// This is deliberately not a trusted app window. It never loads the classroom,
// has no preload and cannot request an external navigation or a popup.
function openSplash({ app, BrowserWindow, colors, log, reducedMotion = false }) {
	const splash = new BrowserWindow({
		width: 480, height: 240, center: true, frame: false, resizable: false,
		show: false, backgroundColor: colors.color, title: TITLE,
		webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false },
	});
	let classroom, timer, motionTimer;
	let motionDone = reducedMotion;
	let finished = false, painted = false, mounted = false, unavailable = false;
	function finish() {
		if (finished) return;
		finished = true;
		clearTimeout(timer);
		clearTimeout(motionTimer);
		app.removeListener("before-quit", finish);
		if (!splash.isDestroyed()) splash.destroy();
		classroom = null;
	}
	function reveal() {
		if (finished) return;
		if (classroom && !classroom.isDestroyed()) classroom.show();
		finish();
	}
	// The normal handoff waits for both windows. Crash and timeout paths
	// deliberately call reveal directly, never waiting on the animation.
	function completeMotion() {
		motionDone = true;
		if (painted && mounted) reveal();
	}
	function failed() {
		if (finished) return;
		unavailable = true;
		log("DSH splash unavailable");
		// Destroying the only window before the server starts would quit the app.
		if (!splash.isDestroyed()) splash.hide();
		clearTimeout(motionTimer);
		completeMotion();
	}
	app.prependOnceListener("before-quit", finish);
	splash.once("closed", () => { if (!finished) app.quit(); });
	splash.once("ready-to-show", () => {
		if (finished || unavailable) return;
		splash.show();
		if (!motionDone) {
			motionTimer = setTimeout(completeMotion, SWEEP_MS + HOLD_MS);
			motionTimer.unref?.();
		}
	});
	splash.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
	splash.webContents.on("will-navigate", event => event.preventDefault());
	splash.webContents.once("render-process-gone", failed);
	void splash.loadURL(splashURL(colors)).catch(failed);
	const revealAfter = ms => {
		clearTimeout(timer);
		timer = setTimeout(reveal, ms);
		timer.unref?.();
	};
	return {
		finish,
		reveal,
		get window() { return finished || unavailable ? null : splash; },
		attach(win) {
			classroom = win;
			win.once("closed", finish);
			win.once("ready-to-show", () => {
				painted = true;
				if (mounted && motionDone) reveal();
				else revealAfter(PAINT_GRACE_MS);
			});
			// A crashed or never-painting classroom must not stay behind the splash.
			win.webContents.once("render-process-gone", reveal);
			revealAfter(READY_LIMIT_MS);
		},
		// The first trusted appearance report comes from React's mount effect.
		onAppearance(sender) {
			if (finished || sender !== classroom?.webContents) return;
			mounted = true;
			if (painted && motionDone) reveal();
		},
	};
}

module.exports = { openSplash, splashURL, PAINT_GRACE_MS, READY_LIMIT_MS };
