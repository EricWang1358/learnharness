import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { MessageChannel, type MessagePort } from "node:worker_threads";

const require = createRequire(import.meta.url);
const { BETA_BOOTSTRAP_CSP, preparePrivateBetaProductBootstrap } = require("../electron/windows-private-beta.cjs");
const preload = readFileSync(new URL("../electron/windows-private-beta-classroom-preload.cjs", import.meta.url), "utf8");
const port = 45678;
const origin = "http://127.0.0.1:" + port;
const boot = origin + "/__lh_beta_bootstrap";
const classroom = origin + "/chat/new";
const capability = "bd".repeat(32);
const header = "x-learnharness-desktop";

type Wire = Record<string, unknown>;
type Reply = { cancel: boolean; requestHeaders?: Record<string, string> };
type RequestHook = (details: Wire, reply: (result: Reply) => void) => void;
type ReportHook = (details: Wire) => void;
type ProductGate = {
	origin: string;
	isActive(): boolean;
	whenActive(): Promise<boolean>;
	enterProductClassroom(): boolean;
	revoke(): void;
};

function syntheticNativeWindow(t: TestContext) {
	const owner = new AbortController();
	const intents = new EventEmitter();
	const requestHooks = new Map<string, RequestHook>();
	const reportHooks = new Map<string, ReportHook>();
	const shown: string[] = [];
	const surfaces: EventTarget[] = [];
	const ports: MessagePort[] = [];
	let visible = false;
	let rawLoad: (() => void) | undefined;
	const session = Object.assign(new EventEmitter(), {
		isPersistent: () => false, getPreloadScripts: () => [], storagePath: null,
		async setProxy() {}, async resolveProxy() { return "DIRECT"; },
		setPermissionCheckHandler() {}, setPermissionRequestHandler() {},
		webRequest: {},
	});
	Object.assign(session.webRequest, Object.fromEntries(
		["onBeforeRequest", "onBeforeSendHeaders", "onHeadersReceived"].map(name => [name,
			(filter: object, callback: RequestHook) => {
				assert.deepEqual(filter, { urls: ["<all_urls>"] });
				assert.ok(!requestHooks.has(name));
				requestHooks.set(name, callback);
			},
		]),
	));
	Object.assign(session.webRequest, Object.fromEntries(
		["onBeforeRedirect", "onErrorOccurred", "onCompleted"].map(name => [name,
			(filter: object, callback: ReportHook) => {
				assert.deepEqual(filter, { urls: ["<all_urls>"] });
				assert.ok(!reportHooks.has(name));
				reportHooks.set(name, callback);
			},
		]),
	));
	// The real platform may reuse a RenderFrameHost. The transport alone
	// gives no new document authority: the separate preload realm must prove it.
	const frame = {
		url: "about:blank", origin: "null", parent: null, detached: false, frames: [],
		processId: 15, routingId: 24, frameTreeNodeId: 5, frameToken: "synthetic-one-host", isDestroyed: () => false,
	};
	const ipc = new EventEmitter();
	const contents = Object.assign(new EventEmitter(), {
		ipc, id: 1, session, mainFrame: frame, getURL: () => frame.url,
		getType: () => "window", isDestroyed: () => false, isLoadingMainFrame: () => false,
		setWindowOpenHandler() {},
		loadURL(...args: unknown[]) {
			assert.deepEqual(args, [boot]);
			return new Promise<void>(resolve => { rawLoad = resolve; });
		},
	});
	const mainWindow = Object.assign(new EventEmitter(), {
		webContents: contents, isDestroyed: () => false, isVisible: () => visible, isFocused: () => false,
		show() { shown.push("shown"); visible = true; },
	});
	const electron = {
		session: { fromPartition: () => session },
		BrowserWindow: { fromWebContents: (owner: unknown) => owner === contents ? mainWindow : null },
		webFrameMain: { fromId: (pid: number, rid: number) => pid === frame.processId && rid === frame.routingId ? frame : null },
	};
	t.after(() => {
		owner.abort();
		for (const surface of surfaces) surface.dispatchEvent(new Event("pagehide"));
		for (const messagingPort of ports) messagingPort.close();
	});

	function connectPreload(url: string, contextId: string) {
		const surface = Object.assign(new EventTarget(), {
			location: { href: url, replace: (destination: string) => intents.emit("navigate", destination) },
		});
		surfaces.push(surface);
		runInNewContext(preload, {
			process: { isMainFrame: true, contextIsolated: true, sandboxed: true, contextId },
			window: surface, document: { readyState: "complete" }, URL, MessageChannel, setTimeout, clearTimeout,
			require: (name: string) => {
				assert.equal(name, "electron");
				return { ipcRenderer: { postMessage(event: string, payload: object, transfer: MessagePort[]) {
					const native = transfer[0];
					assert.ok(native && transfer.length === 1);
					ports.push(native);
					const adapter = Object.assign(new EventEmitter(), {
						start: () => native.start(), close: () => native.close(),
						postMessage: (value: object) => native.postMessage(value),
					});
					native.on("message", data => adapter.emit("message", { data, ports: [] }));
					native.on("close", () => adapter.emit("close"));
					ipc.emit(event, {
						type: "frame", sender: contents, senderFrame: frame, processId: frame.processId,
						frameId: frame.routingId, ports: [adapter],
					}, structuredClone(payload));
				} } };
			},
		});
	}

	function browserHook(name: string, details: Wire) {
		const hook = requestHooks.get(name);
		assert.ok(hook);
		const replies: Reply[] = [];
		hook(details, reply => replies.push(reply));
		assert.equal(replies.length, 1);
		return replies[0]!;
	}
	function documentWire(first: boolean) {
		const url = first ? boot : classroom;
		const start = { url, frame, isMainFrame: true, isSameDocument: false, initiator: first ? null : frame };
		contents.emit("did-start-navigation", start);
		if (!first) contents.emit("will-frame-navigate", start);
		const wire = {
			id: first ? 71 : 72, method: "GET", url, resourceType: "mainFrame", frame,
			webContents: contents, webContentsId: contents.id, referrer: "", initiatorOrigin: first ? undefined : origin,
		};
		assert.deepEqual(browserHook("onBeforeRequest", wire), { cancel: false });
		const eligible = first ? {} : {
			Host: "127.0.0.1:" + port, "Sec-Fetch-Site": "same-origin",
			"Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", Cookie: "never forwarded",
		};
		assert.deepEqual(browserHook("onBeforeSendHeaders", { ...wire, requestHeaders: eligible }), first ?
			{ cancel: false, requestHeaders: {} } : {
				cancel: false,
				requestHeaders: {
					Host: "127.0.0.1:" + port, "Sec-Fetch-Site": "same-origin",
					"Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", [header]: capability,
				},
			});
		const response = {
			"Content-Type": ["text/html; charset=utf-8"], "Cache-Control": ["no-store"],
			...(first ? { "Content-Security-Policy": [BETA_BOOTSTRAP_CSP] } : {}),
		};
		assert.deepEqual(browserHook("onHeadersReceived", { ...wire, statusCode: 200, responseHeaders: response }), { cancel: false });
		frame.url = url;
		frame.origin = origin;
		contents.emit("did-frame-navigate", {}, url, 200, "OK", true, frame.processId, frame.routingId);
		reportHooks.get("onCompleted")?.({ ...wire, statusCode: 200, fromCache: false });
		contents.emit("did-frame-finish-load", {}, true, frame.processId, frame.routingId);
		if (first) {
			contents.emit("did-finish-load");
			rawLoad?.();
		}
	}
	async function bootOwned() {
		const view = preparePrivateBetaProductBootstrap(electron, port, () => !owner.signal.aborted);
		assert.equal(view.windowOptions.show, false);
		assert.equal(view.windowOptions.webPreferences.sandbox, true);
		assert.equal(view.windowOptions.webPreferences.contextIsolation, true);
		assert.match(view.windowOptions.webPreferences.preload, /windows-private-beta-classroom-preload\.cjs$/u);
		await view.prepareDirectProduct(owner.signal);
		const result = view.observe(mainWindow, owner.signal) as Promise<{
			prepareProductClassroom(expected: object, options: { desktopCapability: string; onRevoked(): void }): ProductGate;
		}>;
		documentWire(true);
		connectPreload(boot, "attached-inert-realm");
		const bound = await result;
		const gate = bound.prepareProductClassroom(mainWindow, { desktopCapability: capability, onRevoked() {} });
		assert.equal(gate.isActive(), false);
		const navigation = once(intents, "navigate", { signal: AbortSignal.timeout(2_000) });
		assert.equal(gate.enterProductClassroom(), true);
		assert.deepEqual(await navigation, [classroom]);
		return gate;
	}
	function classroomApi(id: number) {
		const request = {
			id, url: origin + "/api/chats", method: "GET", resourceType: "xhr",
			webContents: contents, webContentsId: contents.id, initiatorOrigin: origin, frame,
			requestHeaders: {
				"Sec-Fetch-Site": "same-origin", "X-LearnHarness-Desktop": "untrusted placeholder",
				cOoKiE: "untrusted", Authorization: "untrusted", "PROXY-AUTHORIZATION": "untrusted",
			},
		};
		return { before: browserHook("onBeforeRequest", request), send: browserHook("onBeforeSendHeaders", request) };
	}
	return { owner, contents, frame, shown, bootOwned, connectPreload, documentWire, classroomApi };
}

test("the fixed product programmatic path supplies no normal API capability without a new isolated context", { timeout: 6_000 }, async t => {
	const f = syntheticNativeWindow(t);
	const gate = await f.bootOwned();
	assert.deepEqual(f.shown, []);
	f.documentWire(false);
	assert.equal(gate.isActive(), false, "the true adapter still needs native proof beyond 200 and matching HTTP/finish facts");
	assert.deepEqual(f.classroomApi(201), {
		before: { cancel: true }, send: { cancel: true, requestHeaders: { "Sec-Fetch-Site": "same-origin" } },
	});
	f.connectPreload(classroom, "attached-new-classroom-realm");
	assert.equal(await gate.whenActive(), true);
	assert.deepEqual(f.classroomApi(202), {
		before: { cancel: false }, send: { cancel: false, requestHeaders: { "Sec-Fetch-Site": "same-origin", [header]: capability } },
	});
	f.owner.abort();
	assert.equal(gate.isActive(), false);
	assert.equal(f.classroomApi(203).send.requestHeaders?.[header], undefined);
	assert.deepEqual(f.shown, [], "fixture has no user action or native window");
});

test("a reused context after a matching transport and committed frame never becomes a product owner", { timeout: 6_000 }, async t => {
	const f = syntheticNativeWindow(t);
	const gate = await f.bootOwned();
	f.documentWire(false);
	f.connectPreload(classroom, "attached-inert-realm");
	assert.equal(await gate.whenActive(), false);
	assert.equal(f.classroomApi(204).send.requestHeaders?.[header], undefined);
});
