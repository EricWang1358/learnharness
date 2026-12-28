/**
 * LearnHarness — the Electron shell (wrapper milestone, 2026-09-17).
 *
 * What this process is and is not:
 *   IS:  a thin launcher + security guard around the app's real server —
 *        `next build`'s standalone server.js (Next 16), spawned as a child
 *        on 127.0.0.1 with the BYOK auth file and the LH_DATA_DIR seam.
 *   NOT: a host for any app logic. Everything — teacher turns, extraction,
 *        the graph — runs in the Next server, unchanged.
 *
 * Pattern (fact-checked 2026-09-17 against current Electron 44 / Next 16
 * docs — see .memory release-strategy + electron-wrapper notes):
 *   - spawn via process.execPath + ELECTRON_RUN_AS_NODE=1 (Electron's
 *     bundled Node 24; the runAsNode fuse must stay enabled);
 *   - the server dir ships UNPACKED via extraResources (asar archives are
 *     read-only and native .node/dylib can't dlopen from one);
 *   - all mutable state under userData (never inside the .app bundle —
 *     translocated apps are read-only);
 *   - keys ride the child's ENV, never argv; auth.json (BYOK) is a flat
 *     {VAR: value} JSON map, plaintext, mode 0600 — server-managed since
 *     the auth-keys wave (2026-09-19): the child reads/writes it DIRECTLY
 *     (LH_AUTH_FILE below) and reflects values into its own env. The old
 *     spawn-time env injection retired with that wave — a copy made here
 *     would shadow every settings-page key change until restart.
 */

const electron = require("electron");
const { app, BrowserWindow, Menu, ipcMain, nativeTheme, session, shell, dialog, screen } = electron;
const { BETA_REFUSAL, allowStableStart, classifyBuild, runPrivateBetaMain } = require("./windows-private-beta.cjs");
const packagedMetadata = require("../package.json");
// No private path falls into the stable shell, its profile or network
// services. The product and the historical QA executables have separate,
// noninterchangeable identities and startup paths.
const privateBuild = classifyBuild(packagedMetadata, {
	platform: process.platform, arch: process.arch, execPath: process.execPath, packaged: app.isPackaged,
});
if (privateBuild === "private-beta-product") {
	const { runPrivateBetaProductMain } = require("./windows-private-beta-product-main.cjs");
	void runPrivateBetaProductMain(electron).then(() => app.exit(0), () => {
		try { console.error(BETA_REFUSAL); } finally { app.exit(2); }
	});
	return;
}
if (privateBuild === "private-beta") {
	void runPrivateBetaMain(electron).then(() => {
		try { console.info("LH_BETA_WINDOW_QA/1 CLOSED"); } finally { app.exit(0); }
	}, () => {
		try {
			console.error(BETA_REFUSAL);
			console.error("LH_BETA_WINDOW_QA/1 REFUSED");
		} finally { app.exit(2); }
	});
	return;
}
if (!allowStableStart(app, packagedMetadata, process, message => console.error(message))) return;

const { expandAppWindow } = require("./window-expansion.cjs");
const { pickAttachmentPath } = require("./attachment-picker.cjs");
const { attachContextMenu } = require("./context-menu.cjs");
const { createChatGPT, fileStore } = require("./chatgpt.cjs");
const { attachChatGPTChild, trustedSender, chatGPTControl } = require("./chatgpt-ipc.cjs");
const { createSubscriptions, loadSubscriptionSDK } = require("./subscriptions.cjs");
const { attachSubscriptionChild, subscriptionControl } = require("./subscription-ipc.cjs");
const { desktopAPIHeaders } = require("./desktop-api.cjs");
const { repointDesktopEntries } = require("./desktop-entry.cjs");
const { registerUIPreferences } = require("./ui-preferences.cjs");
const { openWebSubscriptionBrowser } = require("./web-subscription-browser.cjs");
const { randomBytes } = require("node:crypto");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");

// Mirrors SIDEBAR_AUTOCLOSE in components/sidebar.tsx — keep in sync (the
// renderer owns the number; this is the IPC widen target).
const SIDEBAR_AUTOCLOSE = 928;
let stdoutMirror = "unused";

const dshMain = packagedMetadata.name === "learnharness-dsh-main" && process.platform === "win32";
const dshDesktop = dshMain || (packagedMetadata.name === "learnharness-dsh" && process.platform === "win32");
const packagedDsh = dshDesktop && app.isPackaged;
const dshRelease = packagedDsh && !dshMain;
let splash;
let mainTray;
let quitting = false;
let closeChecks;
let closingEditors = false;
const quickStart = dshRelease && /^\.dsh-quick-[a-zA-Z0-9]{6}$/.test(process.env.LH_DSH_QUICK_START) && process.env.LH_DSH_QUICK_START;
const rolledBack = dshRelease && /^\d+\.\d+\.\d+$/.test(process.env.LH_DSH_ROLLED_BACK) && process.env.LH_DSH_ROLLED_BACK;
delete process.env.LH_DSH_QUICK_START;
delete process.env.LH_DSH_ROLLED_BACK;
const PRODUCT_NAME = dshMain ? "LearnHarness DSH Main" : dshDesktop ? "LearnHarness DSH" : "LearnHarness";
if (dshDesktop) {
	const release = require("../dsh-windows.json");
	const profile = path.join(app.getPath("appData"), PRODUCT_NAME);
	fs.mkdirSync(profile, { recursive: true });
	app.setPath("userData", profile);
	app.setPath("sessionData", profile);
	app.setAppUserModelId(dshMain ? release.appId + ".main" : release.appId);
	process.env.LH_DSH_BUNDLED = "1";
	process.env.LH_DSH_DESKTOP_PROVIDERS = "1";
	delete process.env.LH_DEV_URL;
}

// APP NAME → userData (owner, 2026-10-10): the Application Support dir is
// exactly "LearnHarness" in dev AND packaged. Packaged Electron would
// otherwise derive it from package.json "name" (now lowercase
// "learnharness"), and productName metadata alone doesn't reach app.name.
// Must run before the LH_DEV_URL suffix below — dev becomes
// "LearnHarness-dev".
app.setName(PRODUCT_NAME);
const AUTH_FILE = () => path.join(app.getPath("userData"), "auth.json");
const DATA_DIR = () => path.join(app.getPath("userData"), "data");

// Resolve the saved palette before window creation; renderer reports keep
// it current after live saves. This helper needs no compiled server bundle.
const { normalizeAppearance, themeSourceFor, serverDataDir, readAppearance, chromeColors } = require("./appearance-chrome.cjs");
const { bundledDsh } = require("./dsh-runtime.cjs");
const { createDshWindow } = require("./dsh-window.cjs");
let appearance = normalizeAppearance(null);

function applyChrome(win) {
	if (win.isDestroyed()) return;
	const colors = chromeColors(appearance);
	win.setBackgroundColor(colors.color);
	if (process.platform !== "darwin") win.setTitleBarOverlay(colors);
}

/** The packaged standalone server (extraResources → Resources/server).
 *  In dev LH_DEV_URL short-circuits everything: no spawn, no packaging —
 *  the window points at the running `next dev` server (full HMR). */
function serverEntry() {
	// extraResources ships the whole .next payload under server/standalone/
	// (copied from .next with an explicit filter — see electron-builder.yml).
	return path.join(process.resourcesPath, "server", "standalone", "server.js");
}

// ─── Single instance: two instances would fight over the data dir ─────────
// ─── Browser-service helper (Wave E stage 3, owner 2026-10-10) ────────
// The render engines for agent jobs: PDFs and SVGs rasterize natively
// (pdfjs+Skia, resvg — no browser); DEMOS execute JS and need one. The
// app's own Chromium serves that via this helper — the server spawns
//   <this binary> --browser-service
// and connects over CDP (system Chrome stays the fallback). Handshake:
// the helper prints "BROWSER_SERVICE_CDP <port>" on stdout once the CDP
// endpoint listens. Lifetime: parent IPC disconnect/death = quit.
// MUST run before the single-instance lock — a helper is a second
// instance of this very binary, and before the LH_DEV_URL redirect — the
// helper owns no user data at all.
if (process.argv.includes("--browser-service")) {
	const { waitForBrowserService } = require("./browser-service-readiness.cjs");
	// Own the helper's entire startup lifetime, including the readiness wait.
	const lifetime = new AbortController();
	const parentClosed = () => {
		lifetime.abort(new Error("browser-service parent IPC disconnected"));
		app.quit();
	};
	(async () => {
		try {
			// Full Windows Electron replaces stdin with synthetic EOF. Use the
			// real Node IPC channel, and refuse to start an unowned helper.
			if (!process.channel || !process.connected) throw new Error("browser-service requires connected parent IPC");
			process.once("disconnect", parentClosed);
			app.dock?.hide();
			const port = await freePort();
			// Must land before app-ready for Chromium to pick it up.
			app.commandLine.appendSwitch("remote-debugging-port", String(port));
			await app.whenReady();
			// A hidden window keeps the app lifecycle ordinary on every
			// platform (no window-all-closed handler is installed here).
			const win = new BrowserWindow({ show: false });
			await win.loadURL("about:blank");
			// Window load is not a DevTools HTTP readiness barrier. Confirm the
			// endpoint before both production and smoke clients see the handshake.
			await waitForBrowserService(port, { signal: lifetime.signal });
			if (!lifetime.signal.aborted) console.log(`BROWSER_SERVICE_CDP ${port}`);
		} catch (err) {
			if (lifetime.signal.aborted) return; // Parent disconnect is normal.
			console.error("browser-service failed:", err);
			app.exit(1);
		}
	})();
} else {
	// Dev shell (LH_DEV_URL) runs BESIDE the packaged app, not instead of it:
	// its own userData so (a) the single-instance lock — checked below — doesn't
	// silently kill it, and (b) it never reads/writes the real app's
	// localStorage, auth.json, or logs. Must run before the lock check.
	if (process.env.LH_DEV_URL) {
		app.setPath("userData", `${app.getPath("userData")}-dev`);
	}

	// The whole normal boot — lock included — lives in this else: a helper is
	// a SECOND instance of this very binary on purpose (the running app owns
	// the lock), so it must never reach this check.
	if (!app.requestSingleInstanceLock()) {
		app.quit();
	} else {
		app.on("second-instance", () => {
			if (quitting || mainTray?.restore()) return;
			const win = splash?.window ?? trustedAppWindows.values().next().value ?? reopenWindow?.();
			if (win) {
				if (win.isMinimized()) win.restore();
				win.focus();
			}
		});
		main();
	}
}

let serverProcess = null;
let dshWindow = null;
let chatgpt = null;
let chatgptChild = null;
let subscriptions = null;
let subscriptionChild = null;
// Per-launch request capability, never OAuth tokens and never renderer state.
let desktopAPISecret = null;
let reopenWindow = null;
const trustedAppWindows = new Set();

// A GUI shell must never die to a stray exception (EPIPE dialogs, a race
// in an event handler): the window + child server are the product, and
// anything main-side is recoverable by logging it. Log-and-continue.
process.on("uncaughtException", (err) => {
	try {
		log(`uncaught: ${err?.stack ?? err}`);
	} catch {
		/* nothing left to write to */
	}
});

/** A free TCP port (listen(0) → the kernel assigns one). The close→spawn
 *  race is theoretical; localhost ports are rarely contended, and a failed
 *  spawn surfaces in the health check with the child's stderr in the log. */
function freePort() {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.listen(0, "127.0.0.1", () => {
			const { port } = srv.address();
			srv.close(() => resolve(port));
		});
		srv.on("error", reject);
	});
}

/** BYOK keys: auth.json in userData, flat {VAR: value} map, 0600 —
 *  SERVER-MANAGED since the auth-keys wave (2026-09-19). This shell no
 *  longer reads or injects it: the child gets LH_AUTH_FILE below and does
 *  its own read/reflect/write, so a key saved in the settings page takes
 *  effect on the next model call — no restart. Real environment variables
 *  still win over the file inside the child (its documented rule). */

function stopMirroring(err) {
	if (stdoutMirror === "broken") return;
	stdoutMirror = "broken";
	if (err?.code !== "EPIPE") appendMainLog(new Date().toISOString(), `stdout failed: ${err?.stack ?? err}`);
}

function log(line) {
	const stamp = new Date().toISOString();
	// A launcher may close its pipe long after startup. Async EPIPE must
	// not reach uncaughtException, which would log to the same pipe again.
	if (stdoutMirror !== "broken") {
		try {
			if (stdoutMirror === "unused") {
				process.stdout?.on?.("error", stopMirroring);
				stdoutMirror = "live";
			}
			console.log(`[lh ${stamp}] ${line}`);
		} catch (err) { stopMirroring(err); }
	}
	appendMainLog(stamp, line);
}

function appendMainLog(stamp, line) {
	// Belt and braces: also append to userData/logs so a misbehaving child
	// can be diagnosed after the window is gone. Best effort only.
	try {
		const dir = path.join(app.getPath("userData"), "logs");
		fs.mkdirSync(dir, { recursive: true });
		fs.appendFileSync(path.join(dir, "main.log"), `[${stamp}] ${line}\n`);
	} catch {
		/* best effort */
	}
}

function startServer(port, waitForReady) {
	return new Promise((resolve, reject) => {
		const child = spawn(
			process.execPath,
			// Only the macOS backend needs this: Next's native title setter
			// otherwise checks this Node-mode process in as a foreground app.
			process.platform === "darwin"
				? ["--require", path.join(process.resourcesPath, "server-title-guard.cjs"), serverEntry()]
				: [serverEntry()],
			{
				cwd: path.dirname(serverEntry()),
				env: {
					...process.env,
					...(process.env.LH_DSH_BUNDLED === "1" ? bundledDsh(path.join(process.resourcesPath, "server")) : {}),
					ELECTRON_RUN_AS_NODE: "1",
					NODE_ENV: "production",
					PORT: String(port),
					HOSTNAME: "127.0.0.1", // the server defaults to 0.0.0.0 — never
					LH_DATA_DIR: DATA_DIR(),
					// The auth/keys store — the child reads AND writes this file itself
					// (no env injection anymore: a spawn-time copy would shadow every
					// settings-page key change until restart; env wins over file).
					LH_AUTH_FILE: AUTH_FILE(),
					LH_DESKTOP_SERVER: "1",
					LH_DESKTOP_API_SECRET: desktopAPISecret,
				},
				stdio: ["ignore", "pipe", "pipe", "ipc"],
			},
		);
		serverProcess = child;
		if (process.env.LH_DSH_BUNDLED === "1" || process.env.LH_DSH_RUNTIME_DIR) {
			dshWindow = createDshWindow(child, { BrowserWindow, WebContentsView: electron.WebContentsView, session, dialog, openExternalLink });
		}
		chatgptChild = attachChatGPTChild(child, chatgpt);
		subscriptionChild = attachSubscriptionChild(child, subscriptions);
		const fwd = (buf) => buf.toString().trimEnd().split("\n").forEach((l) => l && log(`server: ${l}`));
		child.stdout.on("data", fwd);
		child.stderr.on("data", fwd);
		child.on("exit", (code, signal) => {
			log(`server exited (code=${code} signal=${signal})`);
			serverProcess = null;
			chatgptChild?.dispose();
			chatgptChild = null;
			subscriptionChild?.dispose();
			subscriptionChild = null;
			chatgpt?.close();
			subscriptions?.close();
		});
		resolve(waitForReady ? waitForReady(child) : child);
	});
}

/** No "ready" event exists — poll until the server answers (docs-confirmed). */
function waitUntilUp(url, tries = 150) {
	return new Promise((resolve, reject) => {
		const attempt = (n) => {
			const req = http.get(url, (res) => {
				res.resume();
				resolve(res.statusCode !== undefined);
			});
			req.on("error", () => {
				if (n <= 0) reject(new Error(`server never answered on ${url}`));
				else setTimeout(() => attempt(n - 1), 200);
			});
		};
		attempt(tries);
	});
}

function killServer() {
	dshWindow?.dispose();
	dshWindow = null;
	chatgpt?.close();
	subscriptions?.close();
	if (!serverProcess) return;
	const child = serverProcess;
	serverProcess = null;
	child.kill("SIGTERM");
	setTimeout(() => {
		try {
			child.kill("SIGKILL");
		} catch {
			/* already gone */
		}
	}, 3000);
}

/** Links leaving the app window may open only in a browser or mail client:
 *  the same schemes chat markdown makes clickable. Other schemes (smb:,
 *  file:, search-ms:, any app's custom handler) are dropped, and only the
 *  scheme is logged. */
const EXTERNAL_LINK_SCHEMES = new Set(["http:", "https:", "mailto:"]);
function openExternalLink(target) {
	let scheme = "unparseable";
	try {
		scheme = new URL(target).protocol;
	} catch { /* logged below */ }
	if (EXTERNAL_LINK_SCHEMES.has(scheme)) {
		void shell.openExternal(target);
		return;
	}
	log(`external link blocked (scheme ${scheme.slice(0, 40)})`);
}

/** Security posture (all defaults asserted explicitly; the guards are the
 *  checklist's own recommendations for localhost-app shells):
 *  - deny-by-default permission handler allowing only our loopback origin
 *    (groundwork for the mic/STT milestone — Electron auto-approves by
 *    default, we do not);
 *  - will-navigate pinned to the app origin; window.open always denied —
 *    external links go to the real browser via shell.openExternal, for
 *    http, https and mailto only (openExternalLink). */
function createWindow(url, beforeLoad, { deferLoad = false } = {}) {
	const win = new BrowserWindow({
		width: 1440,
		height: 900,
		title: PRODUCT_NAME,
		// Merged chrome (owner, 2026-09-17): the system title bar is gone;
		// the app's own 60px header bands ARE the title bar. The traffic
		// lights float over the sidebar's LH wordmark band, vertically
		// Aligned to the PHASE PILL's drawn box, not the band's geometric
		// center (owner ask, 2026-09-17): macOS centers each 12px circle at
		// y+6.75, and the pill box center measures 29.25 in the running app
		// (band 0–59.5, pill box 19–39.5) — y 22.5 lands the circles at
		// 29.25, exactly on the pill. Wordmark gutter: components/sidebar.tsx.
		// Dragging comes from the renderer's .lh-drag bands (app/globals.css).
		...(process.platform === "darwin"
			? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 22.5 } }
			: {
				titleBarStyle: "hidden",
				// Native min/max/close on the right, at the OS's compact default
				// height. Do not force the zoom-invariant native overlay to match
				// the renderer's 60 CSS px bar: zooming out would cover its border.
				// The renderer reserves the actual width via env(titlebar-area-*).
				titleBarOverlay: chromeColors(appearance),
				// Keep the custom bar alone; Alt reveals the native menu.
				autoHideMenuBar: true,
			}),
		webPreferences: {
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			...(process.env.LH_DEV_URL ? { additionalArguments: ["--lh-web-subscriptions"] } :
				dshDesktop && desktopAPISecret ? { additionalArguments: ["--lh-dsh-workspace",
					...(!dshMain ? ["--lh-dsh-release-updates"] : []),
					...(packagedDsh && dshMain && deferLoad ? ["--lh-dsh-main-tray"] : [])] } : {}),
			preload: path.join(__dirname, "preload.cjs"),
		},
		// Live-resize + first-paint flash (owner, 2026-09-17): during a resize
		// the native window surface changes size before Chromium's compositor
		// has a frame at the new size, and the gap shows the window's NATIVE
		// background — Electron's default is white, glaring on a dark app.
		// The app's background for the rendered mode fills the lag instead
		// (chromeColors). `show: false` + ready-to-show is the same treatment
		// for first paint: the window appears only once the page has
		// actually rendered.
		backgroundColor: chromeColors(appearance).color,
		show: false,
		// Narrow-window behavior (owner, 2026-09-17): 640px is the floor —
		// below it even a wrapped chrome row gets cramped and the chat header
		// (lights gutter 92 + toggle + title) runs out of room. The sidebar
		// auto-closes below 928 = 640 + 288 (sidebar) in the renderer
		// (components/sidebar.tsx, SIDEBAR_AUTOCLOSE); its "lh:expand-window"
		// IPC widens the window back to that threshold.
		minWidth: 640,
		minHeight: 600,
	});

	trustedAppWindows.add(win);
	win.once("closed", () => trustedAppWindows.delete(win));
	const allowedOrigin = () => new URL(url).origin;
	// Deny-by-default; the ONLY grants are media (mic/STT groundwork) and
	// clipboard-sanitized-write — the copy affordances in the transcript
	// (md-blocks copy corners) call navigator.clipboard.writeText(), which
	// Chromium only honors with that permission (chrome-melt tweaks wave,
	// 2026-09-19; before this grant every copy silently rejected). Still
	// loopback-origin only — Electron's default is auto-approve-everything,
	// and we do not ship that.
	// "local-fonts": the appearance section's reading-font picker (2026-09-26).
	const allowedPermissions = new Set(["media", "clipboard-sanitized-write", "local-fonts"]);
	const fromOwnOrigin = (origin, permission) =>
		origin === allowedOrigin() && allowedPermissions.has(permission);
	session.defaultSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
		const requestOrigin = details.requestingUrl ? new URL(details.requestingUrl).origin : null;
		callback(fromOwnOrigin(requestOrigin, permission));
	});
	session.defaultSession.setPermissionCheckHandler((_wc, permission, origin) => {
		return fromOwnOrigin(origin, permission);
	});

	win.webContents.on("will-navigate", (event, target) => {
		if (new URL(target).origin !== allowedOrigin()) {
			event.preventDefault();
			openExternalLink(target);
		}
	});
	win.webContents.setWindowOpenHandler(({ url: target }) => {
		openExternalLink(target);
		return { action: "deny" };
	});
	attachContextMenu(win, { Menu });

	beforeLoad?.(win);
	win.webContents.on("will-prevent-unload", () => {
		// A last edit may have arrived after another window confirmed.
		// Let the native veto stand and keep the server alive for a retry.
		if (closingEditors) { quitting = false; closingEditors = false; }
	});
	let approvedClose = false;
	win.on?.("close", event => {
		// Main tray owns its hide/exit choice. Only a real exit needs our
		// all-window check. Plain window closes check this document alone.
		if (mainTray || quitting || approvedClose || event.defaultPrevented) return;
		closeChecks?.protect(event, () => {
			if (win.isDestroyed()) return;
			approvedClose = true;
			try { win.close(); } finally { approvedClose = false; }
		}, win);
	});
	if (!deferLoad) void win.loadURL(url);
	// Zoom truth reaches the renderer for EVERY load (reload, nav): the
	// renderer's --lh-zoom must never go stale. The fallback catcher below
	// covers ⌘= / layout variants the menu's ⌘Plus may not claim — menu-
	// claimed keys never reach before-input-event, so exactly one of the
	// two applies any given zoom keypress.
	win.webContents.on("did-finish-load", () => {
		win.webContents.send("lh:zoom", win.webContents.getZoomFactor());
	});
	win.webContents.on("before-input-event", (event, input) => {
		if (input.type !== "keyDown" || !(input.meta || input.control)) return;
		if (input.key === "=" || input.key === "+") zoomStep(win, +1);
		else if (input.key === "-") zoomStep(win, -1);
		else if (input.key === "0") applyZoom(win, 1);
		else return;
		event.preventDefault();
	});

	if (deferLoad && splash) splash.attach(win);
	else win.once("ready-to-show", () => win.show());
	return win;
}

/* ── Zoom (owner round 7, 2026-10-05): ⌘±/⌘0 as an OWNED ladder ──────────
 * The stock zoomIn/zoomOut roles change zoomLevel silently — the renderer
 * never learns the factor, and the native traffic lights (physical-fixed,
 * hiddenInset) drift out of relation to the scaled chrome: the graph
 * button rides away from them zoomed in, content slides under them
 * zoomed out. Here zoom is explicit: a factor ladder, applied through
 * setZoomFactor, and broadcast to the renderer ("lh:zoom" — it publishes
 * --lh-zoom so gutter lengths can divide by it and stay PHYSICAL-
 * constant). The traffic lights themselves stay at their construction
 * position ({x:16, y:22.5} — Electron 44 has NO runtime setter, only
 * the BrowserWindow option), which is HIG-correct anyway: native lights
 * hug the window corner while the web chrome compensates around them.
 * Vertical note: at large factors the taller bands' content centers
 * drift below the fixed lights — accepted (the alternative, moving the
 * lights, is impossible without rebuilding the window). */
const ZOOM_LADDER = [0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

/* ── Auto-update (Wave C, owner 2026-10-10: silent download + restart ─────
 * banner; checks at startup + every 24h) ─────────────────────────────────
 *
 * Feed: GitHub Releases (electron-builder.yml publish → app-update.yml,
 * baked + signed into the bundle). macOS needs the app signed (it is —
 * Developer ID) and updates ride the zip target (Squirrel.Mac); blockmaps
 * give differential downloads for free. Windows uses NSIS; Linux uses
 * AppImage or DebUpdater (6.8.9 supports deb; installation can request
 * administrator permission via the package manager — owner 2026-10-11).
 *
 * Hard rules:
 *  - DEV NEVER UPDATES: !app.isPackaged skips the updater entirely — the
 *    dev world runs `next dev` and has no signed bundle.
 *  - THE UPDATER CAN NEVER TAKE THE APP DOWN: every event and check is
 *    caught and logged (feed down, disk full, bad signature — all just
 *    log lines; the app keeps working, update or no update).
 *  - LH_UPDATE_FEED (env): overrides the baked GitHub feed with a generic
 *    local server — the pre-release verification drill (serve
 *    latest-mac.yml + zip + blockmap from any localhost HTTP dir and
 *    watch a real installed copy find/download/restart). Test-only seam.
 *
 * Windows DSH has its own explicit download and install flow. Other
 * targets apply downloaded updates on quit (autoInstallOnAppQuit
 * — Squirrel.Mac stages natively and swaps on relaunch). The renderer
 * banner asks for an immediate restart via "lh:update-install"; we kill
 * the child server FIRST — deterministic ordering: the server lives
 * inside the .app bundle Squirrel is about to replace (extraResources),
 * and before-quit alone would race the swap. */
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
let autoUpdater = null; // electron-updater's, packaged builds only
let dshUpdateFlow = null;
// This snapshot is observational. Only the main process holds update tickets.
// The revision lets late subscribers reject an older in-flight IPC snapshot.
const installedHighlights = dshRelease && packagedMetadata.dshHighlights
	? require("./dsh-highlights.cjs").readHighlights(packagedMetadata.dshHighlights, packagedMetadata.version)
	: undefined;
let updateState = { status: "idle", version: null, revision: 0 };

function reportUpdateStatus(status, version = null, progress = null, details = {}) {
	try {
		// A later check/error must not hide an update already staged for quit.
		if (!dshDesktop && updateState.status === "downloaded" && status !== "downloaded") return;
		updateState = {
			...details, status, version: typeof version === "string" ? version : null, revision: updateState.revision + 1,
			...(progress ? { progress } : {}), ...(installedHighlights && { installedHighlights }),
		};
		for (const win of trustedAppWindows) {
			try {
				win.webContents.send("lh:update-status", updateState);
			} catch {
				/* window mid-teardown — snapshot retrieval covers a later load */
			}
		}
	} catch {
		/* Status reporting must never interrupt the updater. */
	}
}

/** Read the SAME data directory passed to the packaged server. Only an
 * explicit false opts out; absent/corrupt/unreadable settings keep updates ON.
 * Re-read for each automatic check so saving the toggle needs no restart. */
function automaticUpdatesEnabled() {
	try {
		const settings = JSON.parse(fs.readFileSync(path.join(DATA_DIR(), "settings.json"), "utf8"));
		return settings?.general?.autoUpdate !== false;
	} catch {
		return true;
	}
}

function checkForUpdates({ manual = false } = {}) {
	if (!autoUpdater) return;
	if (!manual && !automaticUpdatesEnabled()) {
		log("auto-update: automatic check skipped (turned off in Settings)");
		return;
	}
	if (dshUpdateFlow) {
		void dshUpdateFlow.check();
		return;
	}
	// Do not gate on display state: a stale spinner/error must never disable
	// future background checks. electron-updater owns its in-flight work.
	autoUpdater
		.checkForUpdates()
		.then((result) => {
			// A declined check (e.g. an unsupported package) establishes no
			// latest-version claim. Real results arrive through updater events.
			if (!result) reportUpdateStatus("idle");
		})
		.catch((err) => {
			log(`update check failed: ${err?.message ?? err}`);
			reportUpdateStatus("error");
		});
}

function installUpdateNow() {
	if (!autoUpdater) return;
	// quitAndInstall can send window close events before app.before-quit.
	// Those windows already acknowledged the save before the installer was
	// verified. Never request a second save against a terminated server.
	const approved = closeChecks?.watching();
	if (approved) quitting = true;
	// Kill the server BEFORE the quit-and-install (see block comment).
	try {
		killServer();
	} catch {
		/* already dead */
	}
	try { autoUpdater.quitAndInstall(); }
	catch (error) {
		if (approved) quitting = false;
		throw error;
	}
}

function setupAutoUpdater(origin) {
	if (dshMain) {
		log("Main follows local builds only");
		reportUpdateStatus("disabled");
		return;
	}
	if (!app.isPackaged) {
		log("auto-update: dev build — updater disabled");
		reportUpdateStatus("disabled");
		return;
	}
	try {
		autoUpdater = dshDesktop
			? require("./dsh-windows-updates.cjs").createUpdater()
			: require("electron-updater").autoUpdater;
	} catch (err) {
		log(`auto-update: electron-updater unavailable (${err?.message ?? err}) — updates disabled`);
		reportUpdateStatus("disabled");
		return;
	}
	if (dshDesktop) {
		void require("./dsh-windows-updates.cjs").cleanInstalledCopy(app.getVersion())
			.then(bytes => { if (bytes) log("auto-update: removed duplicate installed setup, bytes: " + bytes); })
			.catch(error => log("auto-update: cache cleanup skipped: " + error.message));
	}
	const feed = !dshDesktop && process.env.LH_UPDATE_FEED;
	if (feed) {
		autoUpdater.setFeedURL({ provider: "generic", url: feed });
		log(`auto-update: LH_UPDATE_FEED override → ${feed}`);
	}
	if (!dshDesktop) {
		autoUpdater.autoDownload = true;
		autoUpdater.autoInstallOnAppQuit = true;
	}
	// Route every updater log line through the shell's own log (userData/
	// logs/main.log) — feed failures must be diagnosable after the fact.
	autoUpdater.logger = {
		info: (m) => log(`updater: ${m}`),
		warn: (m) => log(`updater warn: ${m}`),
		debug: (m) => {}, // too chatty for the persistent log
		error: (m) => log(`updater error: ${m}`),
	};
	if (dshDesktop) {
		autoUpdater.on("error", err => log("DSH updater error: " + (err?.message ?? err)));
		const quick = require("./dsh-quick-update.cjs").createQuickUpdater({
			local: packagedMetadata.dshQuick, exe: process.execPath, rolledBack,
			request: (url, init) => electron.net.fetch(url, init),
			idle: async () => {
				const response = await fetch(origin + "/api/dsh-workspace", {
					method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
					headers: { "content-type": "application/json", "x-lh-workspace": "1",
						"x-learnharness-desktop": desktopAPISecret, "x-lh-picker": desktopAPISecret },
					body: JSON.stringify({ action: "reserve-restart" }),
				});
				if (!response.ok) throw new Error("Cannot confirm classroom state");
				return (await response.json()).idle === true;
			},
			quit: () => {
				// The helper is already armed. If a final native unload veto
				// delays exit, keep the editor and server usable until will-quit.
				closingEditors = !!closeChecks?.watching();
				quitting = true;
				app.quit();
			},
		});
		dshUpdateFlow = require("./dsh-update-flow.cjs").createDshUpdateFlow(autoUpdater, reportUpdateStatus, log, installUpdateNow, quick,
			undefined, () => closeChecks?.prepareUpdate() ?? true);
		if (rolledBack) reportUpdateStatus("error", rolledBack, null, { requiresConfirmation: true, failed: "install", errorCode: "DSH_QUICK_ROLLBACK" });
		else reportUpdateStatus("idle", null, null, { requiresConfirmation: true });
		return;
	}
	autoUpdater.on("checking-for-update", () => reportUpdateStatus("checking"));
	autoUpdater.on("update-available", (info) => reportUpdateStatus("downloading", info?.version));
	autoUpdater.on("download-progress", (info) => {
		if (updateState.status !== "downloading" || !Number.isFinite(info?.transferred) || info.transferred < 0) return;
		const total = Number.isFinite(info.total) && info.total > 0 ? info.total : null;
		reportUpdateStatus("downloading", updateState.version, { transferred: info.transferred, total });
	});
	autoUpdater.on("update-not-available", () => reportUpdateStatus("up-to-date"));
	autoUpdater.on("update-downloaded", (info) => {
		log(`update downloaded: ${info?.version} — banner shown`);
		reportUpdateStatus("downloaded", info?.version);
	});
	autoUpdater.on("error", (err) => {
		log(`updater error: ${err?.message ?? err}`);
		reportUpdateStatus("error");
	});
	// The old AppImage process receives the destination after installation,
	// before relaunch. No migration or repair is attempted during startup.
	if (process.platform === "linux") {
		autoUpdater.on("appimage-filename-updated", (newPath) => {
			try {
				const xdgDataHome = process.env.XDG_DATA_HOME;
				const dataHome = xdgDataHome && path.isAbsolute(xdgDataHome) ? xdgDataHome : path.join(app.getPath("home"), ".local", "share");
				const dir = path.join(dataHome, "applications");
				const { rewritten, failed } = repointDesktopEntries({ dir, oldPath: process.env.APPIMAGE, newPath });
				log(`auto-update: AppImage renamed to ${newPath}; menu entries repointed: ${rewritten.join(", ") || "none"}`);
				if (failed.length) log(`auto-update: menu entries skipped: ${failed.join(", ")}`);
			} catch (err) {
				log(`auto-update: menu entry repoint failed (${err?.message ?? err})`);
			}
		});
	}
}

/** One result surface for manual checks. Preload buffers the navigation
 * request until React subscribes, including when all macOS windows closed. */
function checkForUpdatesFromMenu() {
	try {
		mainTray?.restore();
		const win = trustedAppWindows.values().next().value ?? reopenWindow?.();
		if (win) {
			if (win.isMinimized()) win.restore();
			win.focus();
			const openSettings = () => {
				try { win.webContents.send("lh:open-settings", "general"); } catch { /* window closed */ }
			};
			if (win.webContents.isLoadingMainFrame()) win.webContents.once("did-finish-load", openSettings);
			else openSettings();
		}
	} catch {
		/* Navigation failure must not prevent the manual check. */
	}
	checkForUpdates({ manual: true });
}

function zoomStep(win, dir) {
	if (!win) return;
	const current = win.webContents.getZoomFactor();
	const next =
		dir > 0
			? ZOOM_LADDER.find((f) => f > current + 0.001) ?? ZOOM_LADDER[ZOOM_LADDER.length - 1]
			: [...ZOOM_LADDER].reverse().find((f) => f < current - 0.001) ?? ZOOM_LADDER[0];
	applyZoom(win, next);
}

function applyZoom(win, factor) {
	if (!win) return;
	factor = Math.min(2, Math.max(0.75, factor)); // ladder clamps; ⌘0 = 1
	win.webContents.setZoomFactor(factor);
	dshWindow?.layout(win);
	if (trustedAppWindows.has(win)) win.webContents.send("lh:zoom", factor);
}

/** macOS needs an application menu with the Edit roles — without one,
 *  Cmd+C/V/A do nothing in the renderer. Everything else stays minimal. */
function installMenu() {
	const template = [
		{
			label: app.name,
			submenu: [
				{ role: "about" },
				// Manual checks report their result in Settings → General.
				{ label: "Check for Updates…", click: () => checkForUpdatesFromMenu() },
				{ type: "separator" },
				{ role: "hide" },
				{ role: "hideOthers" },
				{ type: "separator" },
				packagedDsh && dshMain ? { label: "彻底退出", click: () => { void mainTray?.requestExit(); } } : { role: "quit" },
			],
		},
		{ label: "Edit", submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }] },
		{
			label: "View",
			submenu: [
				...(dshWindow ? [{ label: "Open DSH", click: () => dshWindow?.open() }, { type: "separator" }] : []),
				{ role: "reload" },
				{ role: "toggleDevTools" },
				{ type: "separator" },
				// OWNED zoom (see applyZoom): the roles change zoomLevel
				// silently; these broadcast the factor and re-seat the
				// traffic lights. The renderer's --lh-zoom depends on
				// hearing every change.
				{
					label: "Actual Size",
					accelerator: "CommandOrControl+0",
					click: (_, win) => applyZoom(win, 1),
				},
				{
					label: "Zoom In",
					accelerator: "CommandOrControl+Plus",
					click: (_, win) => zoomStep(win, +1),
				},
				{
					label: "Zoom Out",
					accelerator: "CommandOrControl+-",
					click: (_, win) => zoomStep(win, -1),
				},
				{ type: "separator" },
				{ role: "togglefullscreen" },
			],
		},
		{ role: "windowMenu" },
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function main() {
	if (!packagedDsh) return startDesktop();
	try {
		await startDesktop();
	} catch (error) {
		if (quitting) return;
		log("DSH startup failed: " + (error?.message ?? error));
		// A startup failure can leave the single-instance lock with no window
		// to focus. Never shut down a classroom that has already opened.
		if (trustedAppWindows.size) return void splash?.reveal();
		// Remove the splash before the error, without an ordinary quit
		// racing the dialog when it was the only window.
		quitting = true;
		mainTray?.dispose();
		splash?.finish();
		try {
			try { killServer(); } catch (cleanup) { log("DSH startup cleanup failed: " + cleanup.message); }
			app.releaseSingleInstanceLock();
			const message = error?.code === "LH_DSH_INCOMPLETE"
				? "课堂组件尚未安装完整。请等待安装结束后重新打开。如果安装已经结束，请重新安装 LearnHarness DSH。"
				: error?.code === "LH_DSH_FIRST_WINDOW"
					? "课堂窗口未能打开。请重新打开 LearnHarness DSH。若问题持续，请查看启动日志。"
					: "课堂服务启动失败。请重新打开 LearnHarness DSH。如果问题持续，请检查安装是否完成或重新安装。";
			// A failed fast restart is restored by the waiting update helper.
			if (!quickStart) dialog.showErrorBox("LearnHarness DSH 暂时无法启动", message);
		} finally {
			app.exit(1);
		}
	}
}

async function startDesktop() {
	app.on("window-all-closed", () => {
		chatgpt?.pause();
		subscriptions?.pause();
		// macOS convention: the app stays resident, reactivated from the Dock.
		if (!quitting && process.platform !== "darwin") app.quit();
	});

	// The child must not outlive us — cover every quit path.
	app.on("before-quit", event => {
		if (!quitting && closeChecks?.protect(event, () => { closingEditors = true; quitting = true; app.quit(); })) return;
		quitting = true;
		if (!closingEditors) killServer();
	});
	app.on("will-quit", () => { if (closingEditors) killServer(); });
	process.on("exit", killServer);
	process.on("SIGHUP", killServer);

	await app.whenReady();
	if (quitting) return;
	if (dshRelease) require("./dsh-startup.cjs").checkDshInstallation(path.join(process.resourcesPath, "server"));
	// A manual upgrade from an older Release has no updater flag. Check the
	// Release profile before the classroom server creates data on first run.
	const upgraded = !!installedHighlights && !rolledBack &&
		(!!quickStart || process.argv.includes("--updated") || fs.existsSync(DATA_DIR()));

	// Read the same record/custom theme the server uses before constructing
	// any native window, including the external development shell.
	const dataDir = serverDataDir({
		devUrl: process.env.LH_DEV_URL, env: process.env,
		packagedDataDir: DATA_DIR(), repoRoot: path.join(__dirname, ".."),
	});
	appearance = readAppearance(dataDir);
	nativeTheme.themeSource = themeSourceFor(appearance.mode);
	if (packagedDsh) {
		splash = require("./dsh-splash.cjs").openSplash({
			app, BrowserWindow, colors: chromeColors(appearance), log,
			reducedMotion: electron.systemPreferences.getAnimationSettings().prefersReducedMotion,
		});
	}

	// Dev mode: point at a running `next dev` server (LH_DEV_URL) — no
	// spawn, no packaging, full HMR. The rest of this shell still applies
	// (guards, menu, single instance).
	const devUrl = process.env.LH_DEV_URL;
	const url = devUrl ?? `http://127.0.0.1:${await freePort()}`;
	if (quitting) return;
	if (!devUrl) {
		desktopAPISecret = randomBytes(32).toString("hex");
		const ownedOrigin = new URL(url).origin;
		// All URLs, not only /api: remove the header again on external redirects.
		session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ["<all_urls>"] }, (details, callback) => {
			callback({ requestHeaders: desktopAPIHeaders(details, ownedOrigin, desktopAPISecret, [...trustedAppWindows]) });
		});
		chatgpt = createChatGPT({
			store: fileStore(path.join(app.getPath("userData"), "chatgpt-credentials.json")),
			openExternal: (target) => shell.openExternal(target),
			onChange: (value) => {
				chatgptChild?.send(value);
				for (const win of trustedAppWindows) win.webContents.send("lh:chatgpt:changed", value.notifyCatalogReaders);
			},
		});
		subscriptions = createSubscriptions({
			directory: app.getPath("userData"),
			loadSDK: () => loadSubscriptionSDK(path.dirname(serverEntry())),
			openExternal: (target) => shell.openExternal(target),
			onChange: (snapshot) => {
				subscriptionChild?.send(snapshot);
				for (const win of trustedAppWindows) win.webContents.send("lh:subscriptions:changed");
			},
		});
		await subscriptions.ready;
		if (quitting) return;
		log(`starting server: ${serverEntry()}`);
		log(`data dir: ${DATA_DIR()}${fs.existsSync(AUTH_FILE()) ? " · auth.json: present" : " · auth.json: ABSENT (no BYOK keys yet)"}`);
		const port = new URL(url).port;
		if (packagedDsh) {
			const { waitForDshServer } = require("./dsh-startup.cjs");
			if (!await startServer(port, child => waitForDshServer(app, child, url))) return;
		} else {
			await startServer(port);
			await waitUntilUp(url);
		}
		if (quitting) return;
		log(`server up: ${url}`);
	} else {
		log(`dev mode: ${devUrl} — waiting for server`);
		const { waitForDevServer } = require("./dev-server-readiness.cjs");
		const startup = new AbortController();
		const cancelStartup = () => startup.abort(new Error("Development startup cancelled by application quit"));
		app.once("before-quit", cancelStartup);
		try {
			await waitForDevServer(devUrl, { signal: startup.signal });
			if (startup.signal.aborted) return;
			log(`dev server ready: ${devUrl}`);
		} catch (error) {
			if (!startup.signal.aborted) {
				log(`dev server startup failed: ${error?.message ?? error}`);
				app.exit(1);
			}
			return;
		} finally {
			app.removeListener("before-quit", cancelStartup);
		}
	}

	registerUIPreferences({ ipcMain, BrowserWindow, trustedAppWindows, origin: new URL(url).origin, profile: app.getPath("userData") });
	closeChecks = require("./window-close-checks.cjs").registerWindowCloseChecks({
		ipcMain, BrowserWindow, trustedAppWindows, origin: new URL(url).origin,
	});

	if (dshDesktop && desktopAPISecret && !devUrl) {
		const workspace = require("./dsh-workspace.cjs");
		workspace.registerWorkspace({
			ipcMain, BrowserWindow, session, trustedAppWindows, trustedSender, dialog, shell,
			origin: new URL(url).origin, secret: desktopAPISecret,
			openDsh: (win, space) => dshWindow?.openInline(win, space) ?? false,
			hideDsh: win => dshWindow?.hideInline(win),
			dictate: (win, ticket, text) => dshWindow?.dictate(win, ticket, text) ?? false,
		});
	}

	// Renderer controls contain no token/URL/code operation. The separate server
	// child is the only recipient of credential leases over inherited IPC.
	ipcMain.handle("lh:chatgpt:control", async (event, command) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) return { error: "Untrusted desktop request." };
		if (!chatgpt || !serverProcess?.connected) return { available: false, pending: false, activeId: null, accounts: [], error: "ChatGPT sign-in requires the desktop app's private server connection. Browser-only and externally launched development servers keep API-key connections." };
		return chatGPTControl(command, chatgpt);
	});

	ipcMain.handle("lh:subscriptions:control", async (event, command) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		if (!subscriptions || !serverProcess?.connected) {
			if (command?.op === "status") return [];
			throw new Error("Subscription sign-in requires the desktop app's private server connection.");
		}
		return subscriptionControl(command, subscriptions);
	});

	// The dev shell has no browser tabs. Only a one-use action on its own
	// Next server may be resolved here; never accept an arbitrary external URL.
	ipcMain.handle("lh:subscriptions:web-browser", async (event, action) => {
		if (!devUrl || !trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted development request.");
		await openWebSubscriptionBrowser(action, new URL(url).origin, { openExternal: (target) => shell.openExternal(target) });
	});

	ipcMain.handle("lh:attachment:pick", (event, mode) => pickAttachmentPath(event, mode, {
		BrowserWindow, dialog, trustedAppWindows, origin: new URL(url).origin,
	}));

	// Only the trusted app window can open this fixed directory. The
	// renderer supplies no path (and this channel cannot open a file).
	ipcMain.handle("lh:plugins:open-folder", async (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		const folder = path.join(dataDir, "plugins");
		if (!(await fs.promises.lstat(folder)).isDirectory() || await shell.openPath(folder)) throw new Error("Could not open the plugins folder.");
	});

	installMenu();

	// Auto-update (Wave C): wire the updater before the window so the
	// banner channel is live from first paint; the first check and the 24h
	// interval fire after it below. setupAutoUpdater's contract: failures
	// are log lines — this can never block boot.
	setupAutoUpdater(new URL(url).origin);
	// Same sender rule as lh:update:get/check. ipcMain.on has no reply channel,
	// so an untrusted request is dropped and logged.
	if (dshUpdateFlow) {
		for (const action of ["download", "cancel"]) {
			ipcMain.handle("lh:update:" + action, (event, ticket) => {
				if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
				void dshUpdateFlow[action](ticket);
			});
		}
	}
	ipcMain.on("lh:update-install", (event, ticket) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) {
			log("auto-update: ignored install request from an untrusted sender");
			return;
		}
		if (dshDesktop) void dshUpdateFlow?.installReady(ticket);
		else if (!closeChecks.protect(null, installUpdateNow)) installUpdateNow();
	});
	if (dshMain && app.isPackaged) {
		try {
			const updater = require("./main-updater.cjs").createMainUpdater({
				exe: process.execPath, shell, version: app.getVersion(), commit: packagedMetadata.dshMainCommit,
				links: [app.getPath("desktop"), path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs")]
					.map(folder => path.join(folder, PRODUCT_NAME + ".lnk")),
			});
			void updater.action("clean");
			ipcMain.handle("lh:main:update", (event, op) => {
				if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
				if (!["get", "update", "keep", "discard", "rollback"].includes(op)) throw new Error("Invalid Main operation");
				if (op !== "get") void updater.action(op);
				return updater.state();
			});
		} catch { log("Main updater unavailable outside a managed installation"); }
	}
	ipcMain.handle("lh:update:get", (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		return updateState;
	});
	ipcMain.handle("lh:update:check", (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		checkForUpdates({ manual: true });
	});

	// Sidebar-at-narrow-window (owner, 2026-09-17): the renderer auto-closes
	// the sidebar below SIDEBAR_AUTOCLOSE (928px); opening it again at that
	// width asks the window to widen instead — the layout never has to
	// accommodate a narrow window + open sidebar. Top-left stays fixed, the
	// window grows right. No-op when already wide.
	// The renderer's first paint can race did-finish-load — it asks for
	// the current factor itself (mirrors "lh:zoom" pushes).
	ipcMain.handle("lh:zoom:get", (event) => BrowserWindow.fromWebContents(event.sender)?.webContents.getZoomFactor() ?? 1);
	ipcMain.on("lh:expand-window", (event, minimumCssWidth) => expandAppWindow(event, minimumCssWidth, {
		BrowserWindow, screen, trustedAppWindows, origin: new URL(url).origin, sidebarThreshold: SIDEBAR_AUTOCLOSE,
	}));
	// The renderer reports every appearance write (and the record on load):
	// the chrome follows without a restart.
	ipcMain.on("lh:appearance", (event, next) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) return;
		appearance = normalizeAppearance(next);
		nativeTheme.themeSource = themeSourceFor(appearance.mode);
		for (const win of trustedAppWindows) applyChrome(win);
		splash?.onAppearance(event.sender);
	});
	// Open in the current DSH workspace. The graph remains at / and
	// switching to it must not create an empty course on disk.
	const startPage = dshDesktop && !devUrl ? new URL("/chat/new", url).href : url;
	reopenWindow = () => { chatgpt?.resume(); subscriptions?.resume(); return createWindow(startPage); };
	app.on("activate", () => {
		if (!trustedAppWindows.size) reopenWindow();
	});
	const initialWindow = createWindow(startPage, firstWindow => {
		if (packagedDsh && dshMain) {
			try {
				mainTray = require("./dsh-main-tray.cjs").installMainTray({
					electron, win: firstWindow, origin: new URL(url).origin,
					getIcons: () => require("./dsh-tray-icons.cjs").trayIcons(electron),
					getColors: () => chromeColors(appearance), isQuitting: () => quitting,
					hasCloseChecks: () => closeChecks.watching(),
				});
			} catch (error) {
				// An unavailable tray must never leave startup with an invisible window.
				log("Main tray unavailable: " + error.message);
				// Even if the tray module cannot load, X and the menu must not
				// silently interrupt an active class. Never hide without a tray.
				let confirming = false;
				const requestExit = async () => {
					if (confirming || quitting || firstWindow.isDestroyed()) return;
					confirming = true;
					try {
						const { response } = await dialog.showMessageBox(firstWindow, {
							title: PRODUCT_NAME, type: "warning", message: `彻底退出 ${PRODUCT_NAME}？`,
							detail: "托盘暂不可用。彻底退出可能会中断正在执行的任务。",
							buttons: ["彻底退出", "取消"], cancelId: 1, defaultId: 1,
						});
						if (response === 0 && !quitting && !firstWindow.isDestroyed()) app.quit();
					} catch {
						if (!quitting && !firstWindow.isDestroyed()) dialog.showErrorBox(PRODUCT_NAME, "无法显示关闭提示。");
					} finally { confirming = false; }
				};
				const onClose = event => {
					if (quitting) return;
					event.preventDefault();
					void requestExit();
				};
				const dispose = () => firstWindow.removeListener("close", onClose);
				firstWindow.on("close", onClose);
				firstWindow.once("session-end", dispose);
				mainTray = { requestExit, dispose, restore: () => false };
			}
		}
		const fromFirstWindow = event => !firstWindow.isDestroyed() && event.sender === firstWindow.webContents &&
			trustedSender(event, new URL(url).origin, BrowserWindow);
		if (dshRelease) ipcMain.handle("lh:update:highlights", event => {
			if (!installedHighlights || rolledBack || !fromFirstWindow(event)) return null;
			return require("./dsh-highlights.cjs").takeHighlights(app.getPath("userData"), installedHighlights, upgraded);
		});
		let messages;
		if (app.isPackaged && !devUrl && !dshDesktop) {
			const { dismissalStore, startMessages } = require("./startup-messages.cjs");
			messages = startMessages(firstWindow, dismissalStore(app.getPath("userData")));
		}
		ipcMain.handle("lh:startup-message:take", event => messages && fromFirstWindow(event) ? messages.take() : null);
		ipcMain.handle("lh:startup-message:dismiss", (event, id) => !!messages && fromFirstWindow(event) && messages.dismiss(id));
	}, { deferLoad: packagedDsh });
	const dshInitialLoad = packagedDsh
		? require("./dsh-startup.cjs").loadDshInitialWindow(app, initialWindow, startPage)
		: null;
	if (!dshInitialLoad) log(`window open: ${url}`);
	// Startup + 24h checks stay main-owned and read the current preference.
	// Keep their scheduling independent of first-window navigation.
	if (autoUpdater) {
		if (!rolledBack) checkForUpdates();
		setInterval(() => checkForUpdates(), UPDATE_CHECK_INTERVAL_MS);
	}
	if (dshInitialLoad) {
		try {
			if (await dshInitialLoad) {
				log(`window open: ${url}`);
				if (quickStart) {
					const { directory, member } = require("./dsh-quick-files.cjs");
					const stage = directory(path.join(process.resourcesPath, quickStart));
					fs.writeFileSync(member(stage, "ready"), app.getVersion(), { flag: "wx" });
				}
			}
		} catch (error) {
			// A failed initial handle is not an already-open classroom.
			trustedAppWindows.delete(initialWindow);
			throw error;
		}
	}
}
