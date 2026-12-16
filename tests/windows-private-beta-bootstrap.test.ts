import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { BETA_BOOTSTRAP_PATH, BETA_BOOTSTRAP_CSP, preparePrivateBetaBootstrap } = require("../electron/windows-private-beta.cjs");
const port = 43137;
const origin = `http://127.0.0.1:${port}`;
const expected = origin + "/__lh_beta_bootstrap";
const refused = /^Error: The private beta bootstrap document could not be verified\.$/u;
const approvedHeaders = Object.freeze({
	"Content-Type": ["text/html; charset=utf-8"],
	"Cache-Control": ["no-store"],
	"Content-Security-Policy": [BETA_BOOTSTRAP_CSP],
});

type Callback = (details: object, reply: ({ cancel }: { cancel: boolean }) => void) => void;

function fixture() {
	const signal = new AbortController();
	let resolveLoad: () => void = () => assert.fail("Load fixture was not armed");
	const load = new Promise<void>(resolve => { resolveLoad = resolve; });
	const partitionCalls: Array<{ name: string; options: object }> = [];
	const loadCalls: unknown[][] = [];
	const proxyCalls: Array<object | string> = [];
	const presentation: string[] = [];
	let visible = false;
	let beforeRequest: Callback | undefined, beforeSendHeaders: Callback | undefined, headersReceived: Callback | undefined;
	let completed: ((details: object) => void) | undefined;
	let popup: (() => object) | undefined;
	let checkPermission: (() => boolean) | undefined;
	const session = Object.assign(new EventEmitter(), {
		isPersistent: (): boolean => false,
		storagePath: null,
		getPreloadScripts: () => [],
		async setProxy(options: object) { proxyCalls.push(options); },
		async resolveProxy(target: string) { proxyCalls.push(target); return "DIRECT"; },
		setPermissionRequestHandler: () => {},
		setPermissionCheckHandler: (handler: () => boolean) => { checkPermission = handler; },
		webRequest: {
			onBeforeRequest(filter: object, listener: Callback) {
				assert.deepEqual(filter, { urls: ["<all_urls>"] });
				beforeRequest = listener;
			},
			onBeforeSendHeaders(filter: object, listener: Callback) {
				assert.deepEqual(filter, { urls: ["<all_urls>"] });
				beforeSendHeaders = listener;
			},
			onHeadersReceived(filter: object, listener: Callback) {
				assert.deepEqual(filter, { urls: ["<all_urls>"] });
				headersReceived = listener;
			},
			onBeforeRedirect() {},
			onErrorOccurred() {},
			onCompleted(filter: object, listener: (details: object) => void) {
				assert.deepEqual(filter, { urls: ["<all_urls>"] });
				completed = listener;
			},
		},
	});
	let url = "about:blank";
	const main = {
		isDestroyed: () => false, detached: false, parent: null, frames: [],
		url, origin: "null", processId: 31, routingId: 4, frameTreeNodeId: 79, frameToken: "synthetic-frame",
	};
	const contents = Object.assign(new EventEmitter(), {
		id: 71, session, mainFrame: main,
		isDestroyed: () => false, isLoadingMainFrame: () => false, getType: () => "window",
		getURL: () => url,
		loadURL(...args: unknown[]) {
			loadCalls.push(args);
			return load;
		},
		setWindowOpenHandler(handler: () => object) { popup = handler; },
	});
	const window = Object.assign(new EventEmitter(), {
		webContents: contents, isDestroyed: () => false, isVisible: () => visible, isFocused: () => visible,
		removeMenu() { presentation.push("menu-removed"); },
		show() { presentation.push("shown"); visible = true; },
	});
	const electronic = {
		session: {
			fromPartition(name: string, options: object) {
				partitionCalls.push({ name, options });
				return session;
			},
		},
		BrowserWindow: {
			fromWebContents(candidate: typeof contents) { return candidate === contents ? window : undefined; },
		},
		webFrameMain: {
			fromId(pid: number, rid: number) { return pid === main.processId && rid === main.routingId ? main : undefined; },
		},
	};
	const view = preparePrivateBetaBootstrap(electronic, port);
	const request = { id: 51, url: expected, method: "GET", resourceType: "mainFrame", webContents: contents, webContentsId: contents.id, referrer: "" };
	function reply(listener: Callback | undefined, details: object) {
		assert.ok(listener);
		const answers: boolean[] = [];
		listener(details, result => answers.push(result.cancel));
		assert.equal(answers.length, 1);
		return answers[0];
	}
	return {
		signal, resolveLoad, loadCalls, view, electronic, partitionCalls, window, contents, main, session, proxyCalls, presentation,
		popup: () => popup?.(), permission: () => checkPermission?.(),
		request: (extra?: object) => reply(beforeRequest, { ...request, ...extra }),
		send: () => reply(beforeSendHeaders, { ...request, requestHeaders: {} }),
		response: (extra?: object) => reply(headersReceived, { ...request, statusCode: 200, responseHeaders: approvedHeaders, ...extra }),
		completeNetwork(extra?: object) {
			assert.ok(completed);
			completed({ ...request, statusCode: 200, fromCache: false, ...extra });
		},
		start(extra?: object) {
			contents.emit("did-start-navigation", { url: expected, isMainFrame: true, isSameDocument: false, ...extra });
		},
		commit({ status = 200, pid = main.processId, mainFrame = true, href = expected } = {}) {
			url = href;
			Object.assign(main, { url: href, origin });
			contents.emit("did-frame-navigate", {}, href, status, "OK", mainFrame, pid, main.routingId);
		},
		finish() {
			contents.emit("did-frame-finish-load", {}, true, main.processId, main.routingId);
			contents.emit("did-finish-load");
		},
		go() { return view.observe(window, signal.signal) as Promise<{
			isCurrent(): boolean;
			takeBootstrapFrame(candidate: object): object | null;
			prepareNaturalClassroom(candidate: object, options: {
				desktopCapability: string; isOwnerLive(): boolean; onRevoked(): void;
			}): { presentForQa(): void; whenActive(): Promise<boolean>; isActive(): boolean };
		}>; },
	};
}

function commitClean(f: ReturnType<typeof fixture>, completeNetwork = true) {
	f.start();
	assert.equal(f.request(), false);
	assert.equal(f.send(), false);
	assert.equal(f.response(), false);
	f.commit();
	if (completeNetwork) f.completeNetwork();
}

test("only the exact hidden isolated bootstrap document yields a single live frame handoff", async () => {
	const f = fixture();
	assert.equal(BETA_BOOTSTRAP_PATH, "/__lh_beta_bootstrap");
	assert.match(f.partitionCalls[0]?.name ?? "", /^lh-private-beta-bootstrap-[0-9a-f-]{36}$/u);
	assert.deepEqual(f.partitionCalls[0]?.options, { cache: false });
	assert.deepEqual(f.view.windowOptions, {
		show: false, webPreferences: { session: f.session, sandbox: true, contextIsolation: true, webSecurity: true,
			nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
			devTools: false, webviewTag: false, navigateOnDragDrop: false },
	});
	assert.equal(Object.isFrozen(f.view.windowOptions.webPreferences), true);
	const observed = f.go();
	assert.deepEqual(f.loadCalls, [[expected]], "only the fixed URL; never headers or arguments");
	assert.deepEqual(f.popup(), { action: "deny" });
	assert.equal(f.permission(), false);
	assert.equal(f.request({ webContentsId: 72 }), true, "no other window");
	assert.equal(f.request({ url: origin + "/favicon.ico", resourceType: "image" }), true, "no resources during bootstrap");
	commitClean(f, false);
	let handed = false;
	void observed.then(() => { handed = true; });
	f.finish();
	await Promise.resolve();
	assert.equal(handed, false, "wait for the native load call to finish too");
	f.resolveLoad();
	await Promise.resolve();
	assert.equal(handed, false, "the old main HTTP request must finish before taking its frame");
	f.completeNetwork();
	const evidence = await observed;
	assert.equal(evidence.isCurrent(), true);
	assert.equal(evidence.takeBootstrapFrame({}), null);
	assert.strictEqual(evidence.takeBootstrapFrame(f.window), f.main);
	assert.equal(evidence.takeBootstrapFrame(f.window), null);
	await assert.rejects(f.go(), refused, "the observer cannot re-arm this partition");
	f.start({ url: origin + "/" });
	assert.equal(evidence.isCurrent(), false, "proof doesn't carry across same-origin native document changes");
	assert.equal(f.request({ url: origin + "/" }), true, "no automatic transition, even to the classroom origin");
});

test("a persistent session, unsupported port, visible window or missing native window mapping stays closed", async () => {
	const f = fixture();
	for (const bad of [0, 80, 65536, Number.NaN]) assert.throws(() => preparePrivateBetaBootstrap(f.electronic, bad), refused);
	f.session.isPersistent = () => true;
	assert.throws(() => preparePrivateBetaBootstrap(f.electronic, port), refused);
	f.window.isVisible = () => true;
	await assert.rejects(f.go(), refused);
	assert.deepEqual(f.loadCalls, []);
	const g = fixture();
	g.electronic.BrowserWindow.fromWebContents = () => undefined;
	await assert.rejects(g.go(), refused);
	assert.deepEqual(g.loadCalls, []);
});

test("an unowned or noncanonical network request cannot issue the first-hop witness", async () => {
	for (const wrong of [
		{ url: origin + "/__lh_beta_bootstrap?fixture=1" },
		{ url: origin + "/" }, { method: "POST" }, { webContents: undefined },
		{ initiatorOrigin: origin }, { referrer: origin }, { uploadData: [{}] }, { id: undefined },
	]) {
		const f = fixture();
		const denied = assert.rejects(f.go(), refused);
		f.start();
		assert.equal(f.request(wrong), true);
		await denied;
	}
});

test("redirect, state-bearing responses and wrong response correlation are refused", async () => {
	for (const wrong of [
		{ statusCode: 302 }, { id: 52 },
		{ responseHeaders: { ...approvedHeaders, "Set-Cookie": ["synthetic=1"] } },
		{ responseHeaders: { ...approvedHeaders, "Content-Security-Policy": [] } },
	]) {
		const f = fixture();
		const denied = assert.rejects(f.go(), refused);
		f.start();
		assert.equal(f.request(), false);
		assert.equal(f.send(), false);
		assert.equal(f.response(wrong), true);
		await denied;
	}
	const f = fixture();
	const denied = assert.rejects(f.go(), refused);
	let prevented = 0;
	f.contents.emit("will-redirect", { url: expected, preventDefault: () => { prevented += 1; } });
	await denied;
	assert.equal(prevented, 1);
	f.contents.emit("will-frame-navigate", { preventDefault: () => { prevented += 1; } });
	assert.equal(prevented, 2, "an inert failed window still denies other navigation");
});

test("lost owner, mismatched frame and bare finish-load never establish provenance", async () => {
	const blank = fixture();
	const blankDenied = assert.rejects(blank.go(), refused);
	blank.contents.emit("did-finish-load");
	await blankDenied;
	const wrong = fixture();
	const wrongDenied = assert.rejects(wrong.go(), refused);
	wrong.start();
	assert.equal(wrong.request(), false);
	assert.equal(wrong.send(), false);
	assert.equal(wrong.response(), false);
	wrong.commit({ pid: 32 });
	await wrongDenied;
	const lost = fixture();
	const lostDenied = assert.rejects(lost.go(), refused);
	commitClean(lost);
	lost.signal.abort();
	lost.finish();
	lost.resolveLoad();
	await lostDenied;
	assert.equal(lost.request(), true);
});

test("a stalled native load cannot retain an indefinite pending handoff", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = fixture();
	const denied = assert.rejects(f.go(), refused);
	f.start();
	assert.equal(f.request(), false);
	t.mock.timers.tick(8_000);
	await denied;
	assert.equal(f.response(), true);
});

const waitForInert = async (f: ReturnType<typeof fixture>) => {
	const pending = f.go();
	commitClean(f);
	f.finish();
	f.resolveLoad();
	return pending;
};

test("the separate source presents the proven inert document only, then waits for a natural native transition", async () => {
	const f = fixture();
	await f.view.prepareDirectQa(f.signal.signal);
	assert.deepEqual(f.proxyCalls, [{ mode: "direct" }, expected, origin + "/chat/new"]);
	assert.deepEqual(f.loadCalls, [], "proxy checks cannot navigate");
	await assert.rejects(f.view.prepareDirectQa(f.signal.signal), refused);
	const inert = await waitForInert(f);
	let revocations = 0;
	const proof = inert.prepareNaturalClassroom(f.window, {
		desktopCapability: "a".repeat(64), isOwnerLive: () => true, onRevoked: () => { revocations++; },
	});
	assert.equal(proof.isActive(), false, "the old frame is never a classroom admission");
	proof.presentForQa();
	assert.deepEqual(f.presentation, ["menu-removed", "shown"]);
	assert.deepEqual(f.loadCalls, [[expected]], "no synthetic click, new document or credentials at show time");
	assert.equal(proof.isActive(), false);
	assert.equal(f.request({ url: origin + "/api/chats", resourceType: "xhr" }), true, "no classroom requests while dormant");
	f.signal.abort();
	assert.equal(await proof.whenActive(), false);
	assert.equal(proof.isActive(), false);
	assert.equal(revocations, 1);
	assert.equal(f.request({ url: origin + "/chat/new" }), true, "closed session stays deny all");
	assert.throws(() => proof.presentForQa(), refused);
	assert.deepEqual(f.presentation, ["menu-removed", "shown"]);
});

test("loss of the live owner during native menu removal cannot present the window", async () => {
	const f = fixture();
	await f.view.prepareDirectQa(f.signal.signal);
	const inert = await waitForInert(f);
	let live = true;
	f.window.removeMenu = () => { live = false; };
	const proof = inert.prepareNaturalClassroom(f.window, {
		desktopCapability: "a".repeat(64), isOwnerLive: () => live, onRevoked: () => {},
	});
	assert.throws(() => proof.presentForQa(), refused);
	assert.deepEqual(f.presentation, []);
	assert.equal(await proof.whenActive(), false);
	assert.equal(f.request(), true);
});

test("stale inert frames and incomplete direct transport cannot request presentation", async () => {
	const missing = fixture();
	const noTransport = await waitForInert(missing);
	const options = { desktopCapability: "a".repeat(64), isOwnerLive: () => true, onRevoked: () => {} };
	assert.throws(() => noTransport.prepareNaturalClassroom(missing.window, options), refused);
	assert.deepEqual(missing.presentation, []);

	const f = fixture();
	await f.view.prepareDirectQa(f.signal.signal);
	const inert = await waitForInert(f);
	const proof = inert.prepareNaturalClassroom(f.window, options);
	f.main.detached = true;
	assert.throws(() => proof.presentForQa(), refused);
	assert.deepEqual(f.presentation, []);
	assert.equal(await proof.whenActive(), false);
});

test("a non-DIRECT second destination, unavailable proxy controls, and a stopped owner are refused before loading", async () => {
	const proxied = fixture();
	proxied.session.resolveProxy = async target => target === expected ? "DIRECT" : "UNAVAILABLE";
	await assert.rejects(proxied.view.prepareDirectQa(proxied.signal.signal), refused);
	assert.deepEqual(proxied.loadCalls, []);
	assert.deepEqual(proxied.presentation, []);
	const unsupported = fixture();
	unsupported.session.setProxy = async () => { throw new Error("synthetic proxy configuration failure"); };
	await assert.rejects(unsupported.view.prepareDirectQa(unsupported.signal.signal), refused);
	assert.deepEqual(unsupported.loadCalls, []);
	const stopped = fixture();
	stopped.session.resolveProxy = () => new Promise(() => {});
	const checking = assert.rejects(stopped.view.prepareDirectQa(stopped.signal.signal), refused);
	stopped.signal.abort();
	await checking;
	assert.deepEqual(stopped.loadCalls, []);
});

test("a procedure with no direct transport receipt stops at the fixed deadline", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = fixture();
	f.session.setProxy = () => new Promise(() => {});
	const checking = assert.rejects(f.view.prepareDirectQa(f.signal.signal), refused);
	t.mock.timers.tick(4_000);
	await checking;
	assert.deepEqual(f.loadCalls, []);
	assert.deepEqual(f.presentation, []);
});
