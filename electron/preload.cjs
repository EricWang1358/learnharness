/*
 * Preload (2026-09-17, narrow-window wave): the ONLY bridge between the
 * sandboxed renderer and the main process. contextIsolation + sandbox are
 * on (electron/main.cjs), so this file is the renderer's entire access to
 * Electron — keep it a minimal, explicit API surface.
 *
 *   window.lh.platform — read-only OS identity for native window-control
 *   gutters (darwin: left traffic lights; win32/linux: right overlay).
 *
 *   window.lh.expandWindow() — widen to the sidebar auto-close threshold
 *   (928px); an optional minimumCssWidth instead requests a zoom-adjusted
 *   companion minimum, capped to the display. Neither form shrinks.
 *
 *   window.lh.onZoom(cb) / window.lh.getZoom() — the zoom truth (owner
 *   round 7, 2026-10-05): every ⌘±/⌘0 change arrives as "lh:zoom" with
 *   the new factor; getZoom covers the first-paint race. The renderer
 *   publishes it as --lh-zoom so physical-constant lengths (the traffic-
 *   light gutter) can divide by it.
 *
 *   window.lh.onUpdateStatus(cb) / window.lh.installUpdate() — the
 *   auto-update channel (Wave C, 2026-10-10): "lh:update-status" pushes
 *   {status, version, revision} on updater events; installUpdate asks main
 *   to kill the server and quit-and-install. getUpdateState retrieves the
 *   snapshot for a late subscriber; checkForUpdates requests a manual
 *   check. DSH requires separate, ticketed download and install requests.
 *
 *   window.lh.onOpenSettings(cb) — menu navigation, buffered until React
 *   subscribes after a window is reopened. Browser builds have no bridge.
 *
 *   window.lh.setAppearance(a) — the active theme's { mode, background }
 *   (theme wave, 2026-11-04): main sets nativeTheme.themeSource and
 *   repaints the native window background / control overlay to match.
 *
 * Channel names are mirrored in Electron main handlers — keep them in sync.
 */
const { contextBridge, ipcRenderer, webUtils } = require("electron");

let openSettingsListener = null;
let pendingOpenSettings = null;
const closeChecks = new Map();
let saving = false, approval = null;
ipcRenderer.on("lh:close:prepare", async (_event, ticket) => {
	if (!Number.isSafeInteger(ticket) || process.isMainFrame === false) return;
	if (saving || !closeChecks.size) return ipcRenderer.send("lh:close:result", ticket, false);
	saving = true;
	const current = [...closeChecks];
	// Pass an opaque, one-use revocation to participating editors. An edit
	// while another check is pending also makes this entire answer stale.
	const attempt = approval = {};
	const invalidate = () => {
		if (approval !== attempt) return;
		approval = null;
		if (!saving) ipcRenderer.send("lh:close:result", ticket, false);
	};
	let ready = false;
	try {
		const results = await Promise.all(current.map(([check, revocable]) => revocable ? check(invalidate) : check()));
		ready = approval === attempt && results.every(result => result === true);
	} catch { /* Failed checks keep the window and server available. */ }
	finally { saving = false; }
	if (!ready) approval = null;
	ipcRenderer.send("lh:close:result", ticket, ready);
});
ipcRenderer.on("lh:open-settings", (_event, section) => {
	if (openSettingsListener) openSettingsListener(section);
	else pendingOpenSettings = section;
});

contextBridge.exposeInMainWorld("lh", {
	platform: process.platform,
	takeStartupMessage: () => ipcRenderer.invoke("lh:startup-message:take"),
	dismissStartupMessage: (id) => ipcRenderer.invoke("lh:startup-message:dismiss", id),
	// Resolve only a renderer-supplied, OS-backed File. No filesystem API,
	// uploads, copies, or DOM File IPC to main; sandbox/isolation stay on.
	getPathForFile: (file) => webUtils.getPathForFile(file),
	chooseAttachmentFolder: () => ipcRenderer.invoke("lh:attachment:pick", "folder"),
	openPluginsFolder: () => ipcRenderer.invoke("lh:plugins:open-folder"),
	onPrepareClose: (callback, revocable) => {
		if (process.isMainFrame === false || typeof callback !== "function") return () => {};
		approval = null;
		closeChecks.set(callback, revocable === true);
		ipcRenderer.send("lh:close:watch", true);
		return () => {
			if (!closeChecks.delete(callback)) return;
			approval = null;
			ipcRenderer.send("lh:close:watch", closeChecks.size > 0);
		};
	},
	// Only the DSH classroom host registers this set of IPC handlers.
	...(process.argv?.includes("--lh-dsh-workspace") ? {
		selectWorkspace: () => ipcRenderer.invoke("lh:workspace:select"),
		openWorkspaceFolder: (space, at = "") => ipcRenderer.invoke("lh:workspace:open", space, at),
		openHtmlPreview: (ticket, filename, html) => ipcRenderer.invoke("lh:workspace:preview-html", ticket, filename, html),
		closeHtmlPreview: ticket => ipcRenderer.invoke("lh:workspace:close-html", ticket),
		openDshNative: space => ipcRenderer.invoke("lh:workspace:dsh", space),
		hideDshNative: () => ipcRenderer.invoke("lh:workspace:hide"),
		pinDshDictation: () => ipcRenderer.invoke("lh:workspace:voice-start"),
		appendDshDictation: (ticket, text) => ipcRenderer.invoke("lh:workspace:voice-append", ticket, text),
		onDshNativeClosed: callback => {
			const listener = () => callback();
			ipcRenderer.on("lh:workspace:closed", listener);
			return () => ipcRenderer.removeListener("lh:workspace:closed", listener);
		},
	} : {}),
	// Host-owned preferences only. Main checks the exact sender and key/codec.
	uiPreferences: {
		// One cached snapshot per renderer document, before any layout action.
		read: key => {
			const result = ipcRenderer.sendSync("lh:ui-preferences:read", key);
			if (result?.ok !== true) throw new Error("UI preference profile unavailable.");
			return result.value;
		},
		write: (key, raw) => ipcRenderer.invoke("lh:ui-preferences:write", key, raw),
	},
	...(process.argv?.includes("--lh-web-subscriptions") ? {
		subscriptionTransport: "web",
		openSubscriptionBrowser: (action) => ipcRenderer.invoke("lh:subscriptions:web-browser", action),
	} : {}),
	chatgpt: {
		status: () => ipcRenderer.invoke("lh:chatgpt:control", { op: "status" }),
		login: (id) => ipcRenderer.invoke("lh:chatgpt:control", { op: "login", id }),
		cancel: () => ipcRenderer.invoke("lh:chatgpt:control", { op: "cancel" }),
		select: (id) => ipcRenderer.invoke("lh:chatgpt:control", { op: "select", id }),
		disconnect: (id) => ipcRenderer.invoke("lh:chatgpt:control", { op: "disconnect", id }),
		logout: (id) => ipcRenderer.invoke("lh:chatgpt:control", { op: "logout", id }),
		consent: (enabled) => ipcRenderer.invoke("lh:chatgpt:control", { op: "consent", enabled }),
		onChange: (cb) => {
			const listener = (_event, notifyCatalogReaders) => cb(notifyCatalogReaders);
			ipcRenderer.on("lh:chatgpt:changed", listener);
			return () => ipcRenderer.removeListener("lh:chatgpt:changed", listener);
		},
	},
	subscriptions: {
		status: () => ipcRenderer.invoke("lh:subscriptions:control", { op: "status" }),
		login: (providerId, enabled) => ipcRenderer.invoke("lh:subscriptions:control", { op: "login", providerId, enabled }),
		cancel: (providerId) => ipcRenderer.invoke("lh:subscriptions:control", { op: "cancel", providerId }),
		respond: (providerId, attemptId, promptId, value) => ipcRenderer.invoke("lh:subscriptions:control", { op: "respond", providerId, attemptId, promptId, value }),
		open: (providerId, attemptId, actionId) => ipcRenderer.invoke("lh:subscriptions:control", { op: "open", providerId, attemptId, actionId }),
		retry: (providerId) => ipcRenderer.invoke("lh:subscriptions:control", { op: "retry", providerId }),
		disconnect: (providerId) => ipcRenderer.invoke("lh:subscriptions:control", { op: "disconnect", providerId }),
		consent: (providerId, enabled) => ipcRenderer.invoke("lh:subscriptions:control", { op: "consent", providerId, enabled }),
		onChange: (cb) => {
			const listener = () => cb();
			ipcRenderer.on("lh:subscriptions:changed", listener);
			return () => ipcRenderer.removeListener("lh:subscriptions:changed", listener);
		},
	},
	expandWindow: (minimumCssWidth) => minimumCssWidth === undefined ? ipcRenderer.send("lh:expand-window") : ipcRenderer.send("lh:expand-window", minimumCssWidth),
	setAppearance: (a) => ipcRenderer.send("lh:appearance", a),
	onZoom: (cb) => {
		const listener = (_event, factor) => cb(factor);
		ipcRenderer.on("lh:zoom", listener);
		return () => ipcRenderer.removeListener("lh:zoom", listener);
	},
	getZoom: () => ipcRenderer.invoke("lh:zoom:get"),
	onUpdateStatus: (cb) => {
		const listener = (_event, status) => cb(status);
		ipcRenderer.on("lh:update-status", listener);
		return () => ipcRenderer.removeListener("lh:update-status", listener);
	},
	...(process.argv?.includes("--lh-dsh-release-updates") ? {
		takeUpdateHighlights: () => ipcRenderer.invoke("lh:update:highlights"),
		downloadUpdate: ticket => ipcRenderer.invoke("lh:update:download", ticket),
		cancelUpdate: ticket => ipcRenderer.invoke("lh:update:cancel", ticket),
		installUpdate: ticket => ipcRenderer.send("lh:update-install", ticket),
	} : { installUpdate: () => ipcRenderer.send("lh:update-install") }),
	...(process.argv?.includes("--lh-dsh-main-tray") ? {
		mainCloseBehavior: {
			get: () => ipcRenderer.invoke("lh:main-close:get"),
			set: value => ipcRenderer.invoke("lh:main-close:set", value),
		},
	} : {}),
	mainUpdate: op => ipcRenderer.invoke("lh:main:update", op),
	getUpdateState: () => ipcRenderer.invoke("lh:update:get"),
	checkForUpdates: () => ipcRenderer.invoke("lh:update:check"),
	onOpenSettings: (cb) => {
		openSettingsListener = cb;
		if (pendingOpenSettings !== null) {
			const section = pendingOpenSettings;
			pendingOpenSettings = null;
			cb(section);
		}
		return () => {
			if (openSettingsListener === cb) openSettingsListener = null;
		};
	},
});
