"use strict";

const fs = require("node:fs");
const { randomBytes, randomUUID } = require("node:crypto");
const { ChildProcess, fork } = require("node:child_process");
const path = require("node:path");
const { createPrivateBetaDshEntryBroker } = require("./windows-private-beta-dsh-entry.cjs");
const { PRODUCT_BETA } = require("./windows-private-beta-product-build.cjs");

const BETA = Object.freeze({
	flavor: "windows-private-dsh-beta-v1",
	name: "learnharness-dsh-private-beta",
	productName: "LearnHarness DSH Beta",
	appId: "io.github.ericwang1358.learnharness.dsh.beta",
	executable: "LearnHarnessDshBeta.exe",
});
const BETA_REFUSAL = "Windows private beta is unavailable: the required DSH classroom has not been verified.";
const INVALID_BETA = "Windows private beta metadata or execution mode was refused.";
const markerName = ".learnharness-dsh-private-beta-v1";
const markerBytes = Buffer.from(BETA.flavor + "\n");
const unavailableProfile = () => new Error("The independent Windows private beta profile could not be verified.");

// Package metadata, not an environment setting or a command line override.
// A partial beta stamp may not silently fall back to the stable boot path.
function classifyBuild(metadata, { platform, arch, packaged, execPath }) {
	const flavor = metadata?.learnharnessDesktopFlavor;
	const executable = typeof execPath === "string" ? path.win32.basename(execPath).toLowerCase() : "";
	const hasExecutable = stamp => executable === stamp.executable.toLowerCase();
	const hint = flavor !== undefined || [BETA, PRODUCT_BETA].some(stamp =>
		hasExecutable(stamp) || metadata?.name === stamp.name || metadata?.productName === stamp.productName ||
		metadata?.learnharnessPrivateAppId === stamp.appId);
	if (!hint) return "stable";
	const matches = stamp => metadata?.name === stamp.name && metadata?.productName === stamp.productName &&
		metadata?.learnharnessPrivateAppId === stamp.appId && flavor === stamp.flavor && metadata?.main === "electron/main.cjs" &&
		hasExecutable(stamp) && packaged === true && platform === "win32" && arch === "x64";
	if (matches(PRODUCT_BETA)) return "private-beta-product";
	return matches(BETA) ? "private-beta" : "invalid-beta";
}

// Deliberately before any stable boot modules, profile lookup or Electron
// ready processing. This does not mint an admission/launcher proof. A later
// native DSH-required classroom admission must be wired independently.
function allowStableStart(app, metadata, { platform, arch, execPath }, note) {
	const build = classifyBuild(metadata, { platform, arch, execPath, packaged: app.isPackaged });
	if (build === "stable") return true;
	try { note(build === "invalid-beta" ? INVALID_BETA : BETA_REFUSAL); }
	finally { app.exit(2); }
	return false;
}

function samePath(left, right) {
	return path.relative(left, right) === "";
}

function realDirectory(dir) {
	const info = fs.lstatSync(dir, { throwIfNoEntry: false });
	if (!info?.isDirectory() || !samePath(dir, fs.realpathSync.native(dir))) throw unavailableProfile();
}

function ownedMarker(marker) {
	const info = fs.lstatSync(marker, { throwIfNoEntry: false });
	if (!info?.isFile() || info.nlink !== 1 || info.size !== markerBytes.length ||
		!samePath(marker, fs.realpathSync.native(marker))) throw unavailableProfile();
	const handle = fs.openSync(marker, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
	try {
		const opened = fs.fstatSync(handle);
		if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== info.dev || opened.ino !== info.ino ||
			!markerBytes.equals(fs.readFileSync(handle))) throw unavailableProfile();
	} finally { fs.closeSync(handle); }
}

function directoryIfAbsent(dir) {
	try { fs.mkdirSync(dir, { mode: 0o700 }); }
	catch (error) { if (error.code !== "EEXIST") throw error; }
	realDirectory(dir);
}

/**
 * Profile-selection contract for the independent beta entry. Only a new
 * fixed sibling can be initialized. Reusable beta profiles are not eligible
 * for the separate visible QA source, which requires a disposable Windows account.
 * No stable profile is opened, copied, modified or imported.
 */
function createBetaProfile(appData, freshOnly) {
	try {
		if (typeof appData !== "string" || !path.isAbsolute(appData) || appData !== path.normalize(appData) ||
			/^[\\/]{2}/u.test(appData) || appData === path.parse(appData).root) throw unavailableProfile();
		realDirectory(appData);
		const userData = path.join(appData, BETA.productName);
		const marker = path.join(userData, markerName);
		const sessionData = path.join(userData, "Chromium");
		let created = false;
		try {
			fs.mkdirSync(userData, { mode: 0o700 });
			created = true;
		} catch (error) { if (error.code !== "EEXIST" || freshOnly) throw error; }
		realDirectory(userData);
		if (created) fs.writeFileSync(marker, markerBytes, { flag: "wx", mode: 0o600 });
		ownedMarker(marker);
		// Preparing independent data/session roots must not legitimize a
		// pre-existing redirect into the stable install or a saved account.
		for (const name of ["auth.json", "chatgpt-credentials.json", "github-copilot-credentials.json", "xai-credentials.json"]) {
			if (fs.lstatSync(path.join(userData, name), { throwIfNoEntry: false })) throw unavailableProfile();
		}
		directoryIfAbsent(path.join(userData, "data"));
		directoryIfAbsent(sessionData);
		realDirectory(userData);
		ownedMarker(marker);
		return Object.freeze({ userData, sessionData });
	} catch {
		throw unavailableProfile();
	}
}

function bindBetaProfile(app, freshOnly = false) {
	const selected = createBetaProfile(app.getPath("appData"), freshOnly);
	app.setName(BETA.productName);
	app.setAppUserModelId(BETA.appId);
	app.setPath("userData", selected.userData);
	app.setPath("sessionData", selected.sessionData);
	return selected;
}

const BETA_BOOTSTRAP_PATH = "/__lh_beta_bootstrap";
const BETA_BOOTSTRAP_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const bootstrapRefused = () => new Error("The private beta bootstrap document could not be verified.");
const refusedResponseHeaders = new Set([
	"set-cookie", "set-cookie2", "location", "refresh", "www-authenticate", "proxy-authenticate",
	"content-disposition", "clear-site-data", "link",
]);
const positiveId = value => Number.isSafeInteger(value) && value > 0;

function acceptsBootstrapHeaders(headers) {
	if (!headers || typeof headers !== "object") return false;
	const keys = Object.keys(headers);
	if (keys.length > 32) return false;
	const values = new Map();
	for (const key of keys) {
		const name = key.toLowerCase();
		if (values.has(name) || refusedResponseHeaders.has(name)) return false;
		values.set(name, headers[key]);
	}
	const exactly = (name, expected) => {
		const value = values.get(name);
		return Array.isArray(value) && value.length === 1 && value[0] === expected;
	};
	return exactly("content-type", "text/html; charset=utf-8") && exactly("cache-control", "no-store") &&
		exactly("content-security-policy", BETA_BOOTSTRAP_CSP);
}

/** Mirror the small server classroom API table, never a broad /api grant.
 * The server still verifies the actual request and owns course/record policy.
 */
function privateBetaClassroomApiAllowed(origin, target, ownProduct = false) {
	try {
		const fixedPort = typeof origin === "string" ? /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/u.exec(origin)?.[1] : undefined;
		if (!fixedPort || !betaServicePort(Number(fixedPort))) return false;
		const { url, method } = target;
		const parsed = new URL(url);
		if (parsed.href !== url || parsed.origin !== origin || parsed.username || parsed.password || parsed.hash) return false;
		if (parsed.pathname === "/api/chats" && !parsed.search) return method === "GET" || method === "POST";
		if (parsed.pathname === "/api/chat" && !parsed.search) return method === "POST";
		if (parsed.pathname === "/api/dsh-model") return ownProduct === true && url === origin + "/api/dsh-model" && method === "GET";
		if (parsed.pathname === "/api/dsh-model/selection") {
			return ownProduct === true && url === origin + parsed.pathname && method === "POST";
		}
		const course = /^\/api\/chats\/(chat_[0-9a-z]{1,16}_[0-9a-f]{8})(\/stream)?$/u.exec(parsed.pathname);
		return Boolean(method === "GET" && course && (!parsed.search || (!course[2] &&
			(parsed.search === "?view=stats" || (ownProduct === true && /^\?view=markdown&output=[a-f0-9]{64}$/u.test(parsed.search))))));
	} catch { return false; }
}

const desktopAuthorityHeader = "x-learnharness-desktop";
function scrubBootstrapHeaders(details) {
	const result = { ...details?.requestHeaders };
	for (const name of Object.keys(result)) {
		if ([desktopAuthorityHeader, "authorization", "proxy-authorization", "cookie"].includes(name.toLowerCase())) delete result[name];
	}
	return result;
}

/** Trusted main must supply its independently verified child/listener and a
 * window constructed with these unmodified options. The same private session
 * owns a single dispatcher even between documents. The initial proof is not
 * classroom authority. This isolated QA source can present it for one real click.
 */
function prepareIsolatedPrivateBetaWindow(electron, port, productOwnerLive) {
	const product = typeof productOwnerLive === "function";
	if (!Number.isInteger(port) || port < 1024 || port > 65535) throw bootstrapRefused();
	const origin = `http://127.0.0.1:${port}`;
	const expected = origin + BETA_BOOTSTRAP_PATH;
	const isolated = electron.session.fromPartition("lh-private-beta-bootstrap-" + randomUUID(), { cache: false });
	if (isolated.isPersistent() !== false || isolated.storagePath !== null || isolated.getPreloadScripts().length !== 0) {
		throw bootstrapRefused();
	}
	const windowOptions = Object.freeze({
		show: false,
		webPreferences: Object.freeze({
			session: isolated, sandbox: true, contextIsolation: true, webSecurity: true,
			nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
			devTools: false, webviewTag: false, navigateOnDragDrop: false,
			...(product ? { preload: path.join(__dirname, "windows-private-beta-classroom-preload.cjs") } : {}),
		}),
	});
	let attempted = false;
	let proxyAttempted = false;
	let direct = false;
	async function prepareDirect(lifetime) {
		if (proxyAttempted || attempted || !(lifetime instanceof AbortSignal) || lifetime.aborted) throw bootstrapRefused();
		proxyAttempted = true;
		let cancel, timeout;
		try {
			const bounded = new Promise((_, reject) => {
				cancel = () => reject(bootstrapRefused());
				lifetime.addEventListener("abort", cancel, { once: true });
				timeout = setTimeout(cancel, 4_000);
			});
			const verify = async () => {
				// This is a new, unused, nonpersistent session. Never change
				// Chromium's default session or any OS/browser proxy setting.
				await isolated.setProxy({ mode: "direct" });
				for (const target of [expected, origin + "/chat/new"]) {
					if (lifetime.aborted || await isolated.resolveProxy(target) !== "DIRECT") throw bootstrapRefused();
				}
			};
			await Promise.race([bounded, verify()]);
			if (lifetime.aborted) throw bootstrapRefused();
			direct = true;
		} catch { throw bootstrapRefused(); }
		finally {
			clearTimeout(timeout);
			if (cancel) lifetime.removeEventListener("abort", cancel);
		}
	}

	async function observe(window, lifetime) {
		if (attempted || !(lifetime instanceof AbortSignal) || lifetime.aborted) throw bootstrapRefused();
		attempted = true;
		let contents, id;
		try { contents = window?.webContents; id = contents?.id; }
		catch { throw bootstrapRefused(); }
		const blank = value => value === "" || value === "about:blank";
		function ownsWindow() {
			try {
				return !lifetime.aborted && (!product || productOwnerLive() === true) &&
					positiveId(id) && contents.id === id && window.webContents === contents &&
					window.isDestroyed() === false && contents.isDestroyed() === false &&
					contents.getType() === "window" && contents.session === isolated &&
					electron.BrowserWindow.fromWebContents(contents) === window;
			} catch { return false; }
		}
		const ownsHiddenWindow = () => ownsWindow() && window.isVisible() === false;
		try {
			if (!ownsHiddenWindow() || contents.isLoadingMainFrame() !== false || !blank(contents.getURL()) ||
				!blank(contents.mainFrame?.url)) throw bootstrapRefused();
		} catch { throw bootstrapRefused(); }

		const outcome = Promise.withResolvers();
		const listeners = [];
		let deadline;
		let closed = false, nativeLoad = false, started = false, frameFinished = false, loadFinished = false, loadResolved = false;
		let requestId, bootstrapSent = false, responseAccepted = false, networkFinished = false, committed, finished = false, taken = false;
		let classroom, witness;
		let presented = false, awaitingBootstrapContext = false;
		function listen(emitter, event, listener) {
			emitter.on(event, listener);
			listeners.push([emitter, event, listener]);
		}
		function revoke() {
			if (closed) return;
			closed = true;
			clearTimeout(deadline);
			try { classroom?.revoke(); } catch { /* Authorization is already unavailable. */ }
			try { witness?.revoke(); } catch { /* The context ports no longer carry authority. */ }
			lifetime.removeEventListener("abort", revoke);
			for (const [emitter, event, listener] of listeners.splice(0)) {
				try { emitter.removeListener(event, listener); } catch { /* Native object already gone. */ }
			}
			// Leave the isolated, disposable WebRequest gates on deny-all;
			// never clear them and inadvertently resume an unknown document.
			if (!finished) outcome.reject(bootstrapRefused());
		}
		function block(event) {
			try { event?.preventDefault?.(); } catch { /* Revoke even when no cancellation API is available. */ }
			finally { revoke(); }
		}
		function snapshotFrame(requireHidden = true) {
			try {
				if (!(requireHidden ? ownsHiddenWindow() : ownsWindow()) || contents.getURL() !== expected) return undefined;
				const frame = contents.mainFrame;
				if (!frame || frame.isDestroyed() !== false || frame.detached !== false || frame.parent !== null ||
					frame.url !== expected || frame.origin !== origin || frame.frames.length !== 0 ||
					!positiveId(frame.processId) || !positiveId(frame.routingId) || !positiveId(frame.frameTreeNodeId) ||
					typeof frame.frameToken !== "string" || frame.frameToken.length < 1 || frame.frameToken.length > 128) return undefined;
				return { frame, pid: frame.processId, rid: frame.routingId, node: frame.frameTreeNodeId, token: frame.frameToken };
			} catch { return undefined; }
		}
		function sameFrame(requireHidden = true) {
			const current = snapshotFrame(requireHidden);
			return Boolean(committed && current && current.frame === committed.frame && current.pid === committed.pid &&
				current.rid === committed.rid && current.node === committed.node && current.token === committed.token);
		}
		function complete() {
			if (closed || finished || awaitingBootstrapContext || !networkFinished || !frameFinished || !loadFinished || !loadResolved) return;
			if (!sameFrame()) return revoke();
			if (!product) return publishBootstrap();
			awaitingBootstrapContext = true;
			if (witness.finished({
				requestId, main: true, processId: committed.pid, routingId: committed.rid,
			}) !== true) return revoke();
			void witness.whenBootstrapProved().then(ok => {
				if (ok === true && !closed && sameFrame()) publishBootstrap();
				else revoke();
			}, revoke);
		}
		function publishBootstrap() {
			if (closed || finished || !sameFrame()) return revoke();
			finished = true;
			clearTimeout(deadline);
			outcome.resolve(Object.freeze({
				isCurrent: () => !closed && sameFrame(),
				// This is the bootstrap frame ONLY; it is intentionally not an
				// authenticatedMainFrame consumable by the classroom header filter.
				takeBootstrapFrame(expectedWindow) {
					if (product || taken || closed || expectedWindow !== window || !sameFrame()) return null;
					taken = true;
					return committed.frame;
				},
				prepareNaturalClassroom(expectedWindow, { desktopCapability, isOwnerLive, onRevoked }) {
					if (product || !direct || taken || closed || expectedWindow !== window || !sameFrame() || typeof isOwnerLive !== "function" ||
						typeof onRevoked !== "function" || isOwnerLive() !== true) throw bootstrapRefused();
					taken = true;
					// Only the specific packaged controller is eligible. No
					// arbitrary factory, frame, URL or header enters this seam.
					const { createPrivateDshBetaNavigation } = require("./windows-private-beta-navigation.cjs");
					const controller = createPrivateDshBetaNavigation({
						mainWindow: window, session: isolated, bootstrapFrame: committed.frame, origin, secret: desktopCapability,
						lifetime, isOwnerLive: () => !closed && ownsWindow() && isOwnerLive() === true,
						resolveFrame: (pid, rid) => electron.webFrameMain.fromId(pid, rid),
						ownedWindowFor: candidate => electron.BrowserWindow.fromWebContents(candidate),
						allowApi: target => privateBetaClassroomApiAllowed(origin, target),
						onRevoked: () => { revoke(); onRevoked(); },
					});
					if (closed) throw bootstrapRefused();
					classroom = controller;
					return Object.freeze({
						isActive: controller.isActive,
						whenActive: controller.whenActive,
						presentForQa() {
							try {
								const current = () => !closed && isOwnerLive() === true && sameFrame();
								if (presented || !current()) throw bootstrapRefused();
								// An approved operator can click the inert document's
								// only link. No menu reload, scripted click or extra
								// authority is introduced by making it visible.
								presented = true;
								window.removeMenu();
								if (!current()) throw bootstrapRefused();
								window.show();
								if (closed || isOwnerLive() !== true || !sameFrame(false) ||
									window.isVisible() !== true) throw bootstrapRefused();
							} catch { revoke(); throw bootstrapRefused(); }
						},
					});
				},
				...(product ? { prepareProductClassroom(expectedWindow, { desktopCapability, onRevoked }) {
					if (!direct || taken || closed || expectedWindow !== window || !sameFrame() || productOwnerLive() !== true ||
						typeof onRevoked !== "function") throw bootstrapRefused();
					taken = true;
					const { createPrivateDshBetaProductNavigation } = require("./windows-private-beta-navigation.cjs");
					// One dispatcher continues to own every session callback;
					// the handoff is never a removal/reinstallation gap.
					const controller = createPrivateDshBetaProductNavigation({
						mainWindow: window, session: isolated, bootstrapFrame: committed.frame, origin, secret: desktopCapability,
						lifetime, isOwnerLive: () => !closed && ownsWindow(),
						resolveFrame: (pid, rid) => electron.webFrameMain.fromId(pid, rid),
						ownedWindowFor: candidate => electron.BrowserWindow.fromWebContents(candidate),
						allowApi: target => privateBetaClassroomApiAllowed(origin, target, true),
						onRevoked: () => { revoke(); onRevoked(); },
					}, witness);
					if (closed) throw bootstrapRefused();
					classroom = controller;
					return Object.freeze({
						origin,
						isActive: controller.isActive,
						whenActive: controller.whenActive,
						enterProductClassroom: controller.enterProductClassroom,
						revoke,
					});
				} } : {}),
			}));
		}
		function exactRequest(details) {
			return ownsHiddenWindow() && details?.webContentsId === id && details?.webContents === contents &&
				details.resourceType === "mainFrame" && details.method === "GET" && details.url === expected &&
				positiveId(details.id) && details.initiatorOrigin === undefined && details.referrer === "" &&
				(details.uploadData === undefined || (Array.isArray(details.uploadData) && details.uploadData.length === 0));
		}

		function nativeEvent(name, args) {
			try { if (!closed && classroom?.[name](...args) === true) return true; }
			catch { /* Missing or stale native facts cannot contribute. */ }
			revoke();
			return false;
		}
		const denied = () => ({ cancel: true });
		function respond(name, classroomMethod, bootstrap, sendsHeaders = false) {
			isolated.webRequest[name]({ urls: ["<all_urls>"] }, (details, reply) => {
				let decision;
				try { if (!closed) decision = classroom ? classroom[classroomMethod](details) : bootstrap(details); }
				catch { revoke(); }
				let allow = !closed && decision?.cancel === false;
				const headers = decision?.requestHeaders;
				if (allow && sendsHeaders && (!headers || typeof headers !== "object" || Array.isArray(headers))) {
					allow = false;
					revoke();
				}
				// Return only the documented cancel and request headers. No
				// alternate URL, response override, or catch-all allow.
				try {
					reply(sendsHeaders ? { cancel: !allow, requestHeaders: allow ? headers : scrubBootstrapHeaders(details) }
						: { cancel: !allow });
				} catch { revoke(); }
			});
		}
		function report(name, classroomMethod, bootstrap) {
			isolated.webRequest[name]({ urls: ["<all_urls>"] }, details => {
				if (closed) return;
				if (classroom) nativeEvent(classroomMethod, [details]);
				else bootstrap(details);
			});
		}
		const ownBootstrapRequest = details => details?.id === requestId && requestId !== undefined ||
			details?.webContentsId === id && details.resourceType === "mainFrame";
		try {
			if (product) {
				const { createPrivateBetaProductDocumentWitness } = require("./windows-private-beta-product-document-witness.cjs");
				witness = createPrivateBetaProductDocumentWitness({
					mainWindow: window, session: isolated, origin, lifetime,
					isOwnerLive: () => !closed && ownsWindow(),
					resolveFrame: (pid, rid) => electron.webFrameMain.fromId(pid, rid),
					ownedWindowFor: contents => electron.BrowserWindow.fromWebContents(contents),
					onRevoked: revoke,
				});
				if (closed) throw bootstrapRefused();
			}
			lifetime.addEventListener("abort", revoke, { once: true });
			listen(window, "closed", revoke);
			for (const event of ["destroyed", "render-process-gone", "did-fail-load", "did-fail-provisional-load",
				"did-redirect-navigation", "did-create-window"]) listen(contents, event, revoke);
			// Keep denial-only handlers even after revoke, so a failed phase
			// cannot give a disposable window an unknown navigation interval.
			for (const event of ["will-redirect", "will-attach-webview"]) contents.on(event, block);
			contents.on("will-frame-navigate", details => {
				// Electron emits this once for the whole frame hierarchy and
				// will-navigate again for the top frame. Do not spend twice.
				if (!classroom || !nativeEvent("willFrameNavigate", [details])) block(details);
			});
			contents.setWindowOpenHandler(() => ({ action: "deny" }));
			isolated.setPermissionCheckHandler(() => false);
			isolated.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
			listen(isolated, "will-download", block);
			listen(contents, "did-start-navigation", details => {
				if (classroom) return nativeEvent("didStartNavigation", [details]);
				if (closed || started || !nativeLoad || !ownsHiddenWindow() || details?.url !== expected ||
					details.isMainFrame !== true || details.isSameDocument !== false ||
					(product && witness.started(details) !== true)) return revoke();
				started = true;
			});
			listen(contents, "frame-created", (_event, details) => {
				// A native main-frame creation can precede commit. A child or
				// missing frame is never part of either private document.
				if (details?.frame?.parent !== null) revoke();
			});
			listen(contents, "did-frame-navigate", (event, url, status, text, main, pid, rid) => {
				if (classroom) return nativeEvent("didFrameNavigate", [event, url, status, text, main, pid, rid]);
				if (closed || !started || !responseAccepted || committed || url !== expected || status !== 200 || main !== true) return revoke();
				const observed = snapshotFrame();
				if (!observed || observed.pid !== pid || observed.rid !== rid ||
					(product && witness.committed({ requestId, url, status, main, processId: pid, routingId: rid }) !== true)) return revoke();
				committed = observed;
			});
			listen(contents, "did-frame-finish-load", (event, main, pid, rid) => {
				if (classroom) return nativeEvent("didFrameFinishLoad", [event, main, pid, rid]);
				if (closed || frameFinished || !committed || main !== true || committed.pid !== pid || committed.rid !== rid || !sameFrame()) return revoke();
				frameFinished = true;
				complete();
			});
			listen(contents, "did-navigate-in-page", (...details) => {
				if (classroom) return nativeEvent("didNavigateInPage", details);
				return revoke();
			});
			listen(contents, "did-finish-load", () => {
				if (classroom) return; // The controller requires the frame-specific callback instead.
				if (closed || loadFinished || !sameFrame()) return revoke();
				loadFinished = true;
				complete();
			});
			// One Last-Listener slot per kind for this entire Session. The
			// controller never owns hooks; the phase changes synchronously
			// behind the same persistent callbacks, leaving no gap.
			respond("onBeforeRequest", "beforeRequest", details => {
				const allowed = nativeLoad && requestId === undefined && exactRequest(details) &&
					(!product || witness.requested(details) === true);
				if (allowed) requestId = details.id;
				else if (ownBootstrapRequest(details)) revoke();
				return { cancel: !allowed };
			});
			respond("onBeforeSendHeaders", "beforeSendHeaders", details => {
				if (!bootstrapSent && requestId !== undefined && details?.id === requestId && exactRequest(details)) {
					bootstrapSent = true;
					return { cancel: false, requestHeaders: scrubBootstrapHeaders(details) };
				}
				if (ownBootstrapRequest(details)) revoke();
				return denied();
			}, true);
			respond("onHeadersReceived", "headersReceived", details => {
				const allowed = bootstrapSent && !responseAccepted && requestId !== undefined && details?.id === requestId &&
					exactRequest(details) && details.statusCode === 200 && acceptsBootstrapHeaders(details.responseHeaders);
				if (allowed) responseAccepted = true;
				else if (ownBootstrapRequest(details)) revoke();
				return { cancel: !allowed };
			});
			report("onBeforeRedirect", "beforeRedirect", details => { if (ownBootstrapRequest(details)) revoke(); });
			report("onErrorOccurred", "errorOccurred", details => { if (ownBootstrapRequest(details)) revoke(); });
			report("onCompleted", "completed", details => {
				if (!ownBootstrapRequest(details)) return;
				if (!responseAccepted || networkFinished || details.id !== requestId || !exactRequest(details) ||
					details.fromCache !== false || details.statusCode !== 200) return revoke();
				// Do not hand over with an old main request still live. Its
				// completion belongs to this phase, never the classroom.
				networkFinished = true;
				complete();
			});
			deadline = setTimeout(revoke, 8_000);
			if (!ownsHiddenWindow()) revoke();
			else {
				nativeLoad = true;
				// No post data, referrer, extra headers or credentials. Only
				// the product constructor has its fixed isolated preload.
				Promise.resolve(contents.loadURL(expected)).then(() => { loadResolved = true; complete(); }, revoke);
			}
		} catch { revoke(); }
		return outcome.promise;
	}
	return Object.freeze({ windowOptions, observe, ...(product ? { prepareDirectProduct: prepareDirect } : { prepareDirectQa: prepareDirect }) });
}

function preparePrivateBetaBootstrap(electron, port) {
	return prepareIsolatedPrivateBetaWindow(electron, port);
}

function preparePrivateBetaProductBootstrap(electron, port, productOwnerLive) {
	if (typeof productOwnerLive !== "function") throw bootstrapRefused();
	return prepareIsolatedPrivateBetaWindow(electron, port, productOwnerLive);
}

const betaServiceChannel = "lh:windows-private-beta-service";
const betaServiceHost = "127.0.0.1";
const betaServiceRefused = () => new Error("The private Windows DSH beta service ownership was not verified.");
const betaHex = /^[0-9a-f]{64}$/u;
const betaServicePort = port => Number.isInteger(port) && port >= 1024 && port <= 65535;

function matchesBetaPacket(packet, expected) {
	return packet && typeof packet === "object" && !Array.isArray(packet) &&
		Object.keys(packet).length === Object.keys(expected).length &&
		Object.entries(expected).every(([key, value]) => Object.hasOwn(packet, key) && packet[key] === value);
}

/** Observe only a process the native caller just created. This transport
 * receipt is not proof of packaging, installed files, or a renderer. The
 * sole packaged caller below verifies those local launch inputs separately.
 */
async function awaitPrivateBetaServiceReceipt(child, port, lifetime) {
	if (!(child instanceof ChildProcess) || !betaServicePort(port) || !(lifetime instanceof AbortSignal)) throw betaServiceRefused();
	const prefix = { channel: betaServiceChannel, version: 1 };
	const nonce = randomBytes(32).toString("hex");
	const request = { ...prefix, op: "start", nonce, host: betaServiceHost, port };
	const ready = { ...request, op: "owned-ready" };
	const didReady = Promise.withResolvers();
	const didExit = Promise.withResolvers();
	const lostOwner = Promise.withResolvers();
	let step = "hello";
	let stopped = false, exited = false;
	let deadline, terminate, entries;
	function isServiceLive() { return step === "ready" && !stopped && !exited && child.connected && !lifetime.aborted; }
	function stop() {
		if (stopped) return;
		stopped = true;
		entries?.close();
		lostOwner.resolve();
		clearTimeout(deadline);
		lifetime.removeEventListener("abort", stop);
		if (step !== "ready") didReady.reject(betaServiceRefused());
		if (!exited) {
			// Give only this child's existing private IPC a chance to shut
			// down its loader; never look for or kill another PID by port.
			try { if (child.connected) child.disconnect(); } catch { /* Receiver already gone. */ }
			terminate = setTimeout(() => {
				try { if (!exited) child.kill("SIGKILL"); } catch { /* Owner may have already exited. */ }
			}, 1_500);
		}
	}
	function onExit() {
		if (exited) return;
		exited = true;
		clearTimeout(terminate);
		stop();
		child.removeListener("message", onMessage);
		child.removeListener("disconnect", stop);
		didExit.resolve();
	}
	async function confirmExit() {
		let wait;
		try {
			return await Promise.race([
				didExit.promise.then(() => true), new Promise(resolve => { wait = setTimeout(() => resolve(false), 2_500); }),
			]);
		} finally { clearTimeout(wait); }
	}
	function onMessage(packet) {
		if (stopped || !child.connected || lifetime.aborted) return stop();
		if (step === "hello" && matchesBetaPacket(packet, { ...prefix, op: "hello" })) {
			step = "start";
			try { child.send(request, error => { if (error) stop(); }); } catch { stop(); }
			return;
		}
		if (step === "start" && matchesBetaPacket(packet, ready)) {
			step = "ready";
			clearTimeout(deadline);
			entries = createPrivateBetaDshEntryBroker({
				nonce, classroomPort: port, serviceLive: isServiceLive, pipeFailed: stop,
				write: (packet, callback) => child.send(packet, callback),
			});
			didReady.resolve(Object.freeze({
				isLive: isServiceLive,
				requestDshEntry: (signal, isCurrent) => entries.acquire(signal, isCurrent),
				whenLost: () => lostOwner.promise,
				async stop() { stop(); return confirmExit(); },
			}));
			return;
		}
		// There is no legacy opener or renderer channel.
		// A stale known reply is harmless; a malformed peer closes the owner.
		if (step !== "ready" || !entries?.receive(packet)) stop();
	}
	child.on("error", stop);
	child.once("exit", onExit);
	child.once("close", onExit);
	child.once("disconnect", stop);
	child.on("message", onMessage);
	lifetime.addEventListener("abort", stop, { once: true });
	deadline = setTimeout(stop, 30_000);
	if (!child.connected || lifetime.aborted) stop();
	try { return await didReady.promise; }
	catch {
		// The caller may exit the GUI after this rejects. Give the bounded
		// direct-child teardown a chance to complete before returning failure.
		await confirmExit();
		throw betaServiceRefused();
	}
}

function privateServiceFile(file) {
	const info = fs.lstatSync(file);
	if (!info.isFile() || info.nlink !== 1 || !samePath(file, fs.realpathSync.native(file))) throw betaServiceRefused();
}

const PRODUCT_PROFILE_MODE = "product-v1";

function bindNativeProductStorage(app, appData) {
	const { PRODUCT_PROFILE_LEAF, openPrivateBetaProductProfile } = require("./windows-private-beta-product-profile.cjs");
	const root = openPrivateBetaProductProfile(appData);
	const expected = path.join(appData, PRODUCT_PROFILE_LEAF);
	if (!samePath(root.userData, expected) || typeof root.revalidate !== "function" || app.isReady() !== false) throw betaServiceRefused();
	// Product identity and the normal beta's state slot cannot intersect.
	if (PRODUCT_BETA.productName !== PRODUCT_PROFILE_LEAF) throw betaServiceRefused();
	app.setName(PRODUCT_BETA.productName);
	app.setAppUserModelId(PRODUCT_BETA.appId);
	app.setPath("userData", expected);
	if (!app.requestSingleInstanceLock()) throw betaServiceRefused();

	function directoryIdentity(directory) {
		const stat = fs.lstatSync(directory, { bigint: true });
		if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev <= 0n || stat.ino <= 0n ||
			!samePath(directory, fs.realpathSync.native(directory))) throw betaServiceRefused();
		return { dev: stat.dev, ino: stat.ino };
	}
	function matchIdentity(left, right) {
		if (left.dev !== right.dev || left.ino !== right.ino) throw betaServiceRefused();
	}
	function refuseLegacyAccountFiles() {
		for (const name of ["auth.json", "chatgpt-credentials.json", "github-copilot-credentials.json", "xai-credentials.json"]) {
			if (fs.lstatSync(path.join(expected, name), { throwIfNoEntry: false })) throw betaServiceRefused();
		}
	}

	if (root.revalidate() !== true) throw betaServiceRefused();
	const rootIdentity = directoryIdentity(expected);
	refuseLegacyAccountFiles();
	const data = path.join(expected, "data");
	const sessionData = path.join(expected, "Chromium");
	const scratch = path.join(expected, "Temp");
	const anchors = [data, sessionData, scratch].map(directory => {
		matchIdentity(rootIdentity, directoryIdentity(expected));
		directoryIfAbsent(directory);
		const identity = directoryIdentity(directory);
		if (identity.dev !== rootIdentity.dev) throw betaServiceRefused();
		return [directory, identity];
	});
	app.setPath("sessionData", sessionData);
	return Object.freeze({
		userData: expected,
		scratch,
		revalidate() {
			if (root.revalidate() !== true || !samePath(app.getPath("userData"), expected) ||
				!samePath(app.getPath("sessionData"), sessionData)) throw betaServiceRefused();
			matchIdentity(rootIdentity, directoryIdentity(expected));
			refuseLegacyAccountFiles();
			for (const [directory, identity] of anchors) matchIdentity(identity, directoryIdentity(directory));
			return true;
		},
	});
}

let privateServiceAttempted = false;

/** Prepare the exact native profile and startup inputs synchronously,
 * before Electron establishes ready-time Chromium storage paths. The
 * separate transport receipt is not proof of an authenticated document.
 */
function preparePrivateBetaOwnedService(app, freshOnly = false, nativeProduct = false) {
	if (privateServiceAttempted) throw betaServiceRefused();
	try {
		const metadata = require("../package.json");
		if (classifyBuild(metadata, {
			platform: process.platform, arch: process.arch, execPath: process.execPath, packaged: app.isPackaged,
		}) !== (nativeProduct ? "private-beta-product" : "private-beta")) throw betaServiceRefused();
		const install = path.dirname(process.execPath);
		const resources = path.join(install, "resources");
		const archive = path.join(resources, "app.asar");
		if (typeof process.resourcesPath !== "string" || !samePath(process.resourcesPath, resources) ||
			!samePath(app.getAppPath(), archive) || app.isReady() !== false) throw betaServiceRefused();
		// Electron's asar-aware fs treats app.asar as a virtual directory;
		// verify its plain on-disk archive, not a path inside that archive.
		const originalFs = require("original-fs");
		const asar = originalFs.lstatSync(archive);
		if (!asar.isFile() || asar.nlink !== 1 || !samePath(archive, originalFs.realpathSync.native(archive))) throw betaServiceRefused();
		privateServiceFile(process.execPath);
		const server = path.join(resources, "server");
		const standalone = path.join(server, "standalone");
		const dsh = path.join(server, "dsh");
		const node = path.join(dsh, "node.exe");
		const entry = path.join(standalone, "server.js");
		for (const directory of [resources, server, standalone, dsh, path.join(dsh, "node_modules")]) realDirectory(directory);
		for (const file of [node, entry, path.join(dsh, "worker.ts"), path.join(dsh, "LICENSE-node")]) privateServiceFile(file);

		const appData = app.getPath("appData");
		const expected = path.join(appData, nativeProduct
			? require("./windows-private-beta-product-profile.cjs").PRODUCT_PROFILE_LEAF : BETA.productName);
		const within = (root, entryPath) => {
			const relative = path.relative(root, entryPath);
			return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
		};
		if (within(install, expected) || within(expected, install)) throw betaServiceRefused();
		privateServiceAttempted = true;
		const profile = nativeProduct ? bindNativeProductStorage(app, appData) : bindBetaProfile(app, freshOnly);
		if (!samePath(profile.userData, expected) || (!nativeProduct && !app.requestSingleInstanceLock())) throw betaServiceRefused();
		const scratch = nativeProduct ? profile.scratch : path.join(profile.userData, "Temp");
		if (!nativeProduct) directoryIfAbsent(scratch);
		let launched = false;
		return Object.freeze({
			async start({ port, desktopCapability, lifetime }) {
				if (launched || !betaServicePort(port) || typeof desktopCapability !== "string" ||
					!betaHex.test(desktopCapability) || !(lifetime instanceof AbortSignal) || lifetime.aborted) throw betaServiceRefused();
				launched = true;
				if (nativeProduct) {
					if (profile.revalidate() !== true) throw betaServiceRefused();
				} else {
					realDirectory(profile.userData);
					ownedMarker(path.join(profile.userData, markerName));
					realDirectory(path.join(profile.userData, "data"));
				}
				for (const file of [node, entry, path.join(dsh, "worker.ts")]) privateServiceFile(file);
				const env = {
					// No ambient startup flags, HOME, model keys, proxies, or upstream
					// account defaults. Even generic fallback state stays in this root.
					NODE_ENV: "production", LH_WINDOWS_PRIVATE_DSH_BETA: "1", LH_DESKTOP_SERVER: "1",
					...(nativeProduct ? { LH_WINDOWS_PRIVATE_DSH_PROFILE: PRODUCT_PROFILE_MODE } : {}),
					HOSTNAME: betaServiceHost, PORT: String(port), LH_DESKTOP_API_SECRET: desktopCapability,
					LH_DSH_RUNTIME_DIR: dsh, LH_DSH_NODE: node, LH_DATA_DIR: path.join(profile.userData, "data"),
					LH_AUTH_FILE: path.join(profile.userData, "auth.json"), NEXT_TELEMETRY_DISABLED: "1", DSH_TELEMETRY_DISABLED: "1",
					HOME: profile.userData, USERPROFILE: profile.userData, APPDATA: profile.userData, LOCALAPPDATA: profile.userData,
					TEMP: scratch, TMP: scratch, TMPDIR: scratch,
				};
				for (const variable of ["SystemRoot", "WINDIR"]) if (process.env[variable]) env[variable] = process.env[variable];
				const child = fork(entry, [], {
					execPath: node, execArgv: [], cwd: standalone, env, stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
				});
				return await awaitPrivateBetaServiceReceipt(child, port, lifetime);
			},
		});
	} catch { throw betaServiceRefused(); }
}

async function startPrivateBetaOwnedService(app, launch) {
	return preparePrivateBetaOwnedService(app).start(launch);
}

// Only the distinctly stamped product owner can select this path. The
// prior QA shell and stable startup cannot bind to this profile.
function preparePrivateBetaProductOwnedService(app) {
	return preparePrivateBetaOwnedService(app, false, true);
}

async function selectPrivateBetaPort(lifetime) {
	const { createServer } = require("node:net");
	const reservation = createServer(socket => socket.destroy());
	let timeout;
	let cancel;
	try {
		const port = await new Promise((resolve, reject) => {
			cancel = () => reject(betaServiceRefused());
			if (lifetime.aborted) return cancel();
			lifetime.addEventListener("abort", cancel, { once: true });
			timeout = setTimeout(cancel, 4_000);
			reservation.once("error", cancel);
			reservation.listen({ host: betaServiceHost, port: 0, exclusive: true, signal: lifetime }, () => {
				const bound = reservation.address();
				if (!bound || bound.address !== betaServiceHost || !betaServicePort(bound.port)) return cancel();
				resolve(bound.port);
			});
		});
		return port;
	} finally {
		clearTimeout(timeout);
		if (cancel) lifetime.removeEventListener("abort", cancel);
		// Only release our temporary reservation. If another process wins
		// the port subsequently, the owned Next child must fail, not retry.
		await new Promise(resolve => reservation.close(() => resolve()));
	}
}

async function privateBetaAppReady(app, lifetime) {
	let timer, cancel;
	try {
		if (lifetime.aborted) throw betaServiceRefused();
		await Promise.race([app.whenReady(), new Promise((_, reject) => {
			cancel = () => reject(betaServiceRefused());
			lifetime.addEventListener("abort", cancel, { once: true });
			timer = setTimeout(cancel, 8_000);
		})]);
	} finally {
		clearTimeout(timer);
		if (cancel) lifetime.removeEventListener("abort", cancel);
	}
}

/** Isolated exact-source, non-distributable Windows QA. Its fixed stage
 * messages report observations only, never window ids, errors or credentials.
 * The closed build has no invocation path to this source.
 */
async function runPrivateBetaMain(electron) {
	const { app, BrowserWindow } = electron;
	// A previous beta profile must not even be opened by this one-run QA.
	const prepared = preparePrivateBetaOwnedService(app, true);
	const owner = new AbortController();
	const abandon = () => owner.abort();
	const end = Promise.withResolvers();
	const wake = () => end.resolve(false);
	const beforeQuit = event => { event.preventDefault(); abandon(); };
	let receipt, window, limit, closedWhileQualified = false;
	owner.signal.addEventListener("abort", wake, { once: true });
	app.on("before-quit", beforeQuit);
	// Suppress Electron's default immediate app quit; close the child first.
	app.on("window-all-closed", abandon);
	try {
		const port = await selectPrivateBetaPort(owner.signal);
		const desktopCapability = randomBytes(32).toString("hex");
		receipt = await prepared.start({ port, desktopCapability, lifetime: owner.signal });
		void receipt.whenLost().then(abandon);
		await privateBetaAppReady(app, owner.signal);
		if (app.isReady() !== true || owner.signal.aborted || !receipt.isLive()) throw betaServiceRefused();
		const plan = preparePrivateBetaBootstrap(electron, port);
		await plan.prepareDirectQa(owner.signal);
		if (owner.signal.aborted || !receipt.isLive()) throw betaServiceRefused();
		window = new BrowserWindow(plan.windowOptions);
		const bootstrap = await plan.observe(window, owner.signal);
		if (owner.signal.aborted || !receipt.isLive() || !bootstrap.isCurrent()) throw bootstrapRefused();
		const classroom = bootstrap.prepareNaturalClassroom(window, {
			desktopCapability, isOwnerLive: receipt.isLive, onRevoked: abandon,
		});
		const stillQualified = () => !owner.signal.aborted && receipt.isLive() && classroom.isActive();
		window.once("close", () => {
			closedWhileQualified = stillQualified();
			abandon();
		});
		classroom.presentForQa();
		console.info("LH_BETA_WINDOW_QA/1 BOOTSTRAP_VISIBLE");
		limit = setTimeout(abandon, 60_000);
		if (await Promise.race([classroom.whenActive(), end.promise]) !== true || !stillQualified()) throw bootstrapRefused();
		clearTimeout(limit);
		console.info("LH_BETA_WINDOW_QA/1 CLASSROOM_NATIVE_ADMITTED");
		limit = setTimeout(abandon, 300_000);
		await end.promise;
		if (!closedWhileQualified) throw bootstrapRefused();
	} finally {
		clearTimeout(limit);
		abandon();
		try { if (window && !window.isDestroyed()) window.destroy(); }
		finally {
			try {
				app.removeListener("before-quit", beforeQuit);
				app.removeListener("window-all-closed", abandon);
			} finally {
				owner.signal.removeEventListener("abort", wake);
				if (receipt && !await receipt.stop()) throw betaServiceRefused();
			}
		}
	}
}

module.exports = {
	BETA, BETA_REFUSAL, classifyBuild, allowStableStart, bindBetaProfile,
	BETA_BOOTSTRAP_PATH, BETA_BOOTSTRAP_CSP, preparePrivateBetaBootstrap, preparePrivateBetaProductBootstrap, privateBetaClassroomApiAllowed,
	awaitPrivateBetaServiceReceipt, startPrivateBetaOwnedService, preparePrivateBetaProductOwnedService, runPrivateBetaMain,
	selectPrivateBetaPort, privateBetaAppReady,
};
