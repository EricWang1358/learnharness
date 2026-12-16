import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { createPrivateDshBetaNavigation } = require("../electron/windows-private-beta-navigation.cjs") as {
	createPrivateDshBetaNavigation(options: {
		mainWindow: unknown;
		session: unknown;
		bootstrapFrame: unknown;
		origin: string;
		secret: string;
		lifetime: AbortSignal;
		isOwnerLive(): boolean;
		resolveFrame(pid: number, rid: number): unknown;
		ownedWindowFor(contents: unknown): unknown;
		allowApi(target: { url: string; method: string }): boolean;
		onRevoked(): void;
	}): {
		didStartNavigation(details: unknown): boolean;
		willFrameNavigate(details: unknown): boolean;
		didFrameNavigate(event: unknown, url: string, status: number, text: string, main: boolean, pid: number, rid: number): boolean;
		didFrameFinishLoad(event: unknown, main: boolean, pid: number, rid: number): boolean;
		didNavigateInPage(event: unknown, url: string, main: boolean, pid: number, rid: number): boolean;
		beforeRequest(details: unknown): { cancel: boolean };
		beforeSendHeaders(details: unknown): { cancel: boolean; requestHeaders: Record<string, string> };
		headersReceived(details: unknown): { cancel: boolean };
		completed(details: unknown): boolean;
		beforeRedirect(details: unknown): boolean;
		errorOccurred(details: unknown): boolean;
		revoke(): boolean;
		isActive(): boolean;
		whenActive(): Promise<boolean>;
	};
};

const origin = "http://127.0.0.1:48221";
const bootstrap = origin + "/__lh_beta_bootstrap";
const classroom = origin + "/chat/new";
const header = "x-learnharness-desktop";
const secret = "bc".repeat(32);
const frame = (url: string, routingId: number, frameToken: string) => ({
	url, origin, processId: 11, routingId, frameToken, frameTreeNodeId: 9,
	detached: false, parent: null, frames: [], isDestroyed: () => false,
});
const browserHeaders = {
	Host: "127.0.0.1:48221",
	"Sec-Fetch-Site": "same-origin",
	"Sec-Fetch-Mode": "navigate",
	"Sec-Fetch-Dest": "document",
	"Sec-Fetch-User": "?1",
};
const replyHeaders = {
	"Content-Type": ["text/html; charset=utf-8"], "Cache-Control": ["private, no-store"],
};

function fixture() {
	const lifetime = new AbortController();
	const session = { isPersistent: () => false, storagePath: null, getPreloadScripts: () => [] };
	const old = frame(bootstrap, 34, "bootstrap-frame"), next = frame(classroom, 35, "next-frame");
	const frameById = new Map([[old.routingId, old], [next.routingId, next]]);
	const contents = Object.assign(new EventEmitter(), {
		id: 5, mainFrame: old, session, getType: () => "window", isDestroyed: () => false,
		getURL() { return this.mainFrame.url; },
	});
	let alive = true, visible = true, focused = true, revoked = 0;
	const mainWindow = { webContents: contents, isDestroyed: () => false, isVisible: () => visible, isFocused: () => focused };
	const flow = createPrivateDshBetaNavigation({
		mainWindow, session, bootstrapFrame: old, origin, secret, lifetime: lifetime.signal,
		isOwnerLive: () => alive, resolveFrame: (pid, rid) => pid === old.processId ? frameById.get(rid) : undefined,
		ownedWindowFor: candidate => candidate === contents ? mainWindow : null,
		allowApi: ({ url, method }) => url === origin + "/api/chats" && method === "GET",
		onRevoked: () => { revoked++; },
	});
	const details = { url: classroom, frame: old, initiator: old, isMainFrame: true, isSameDocument: false };
	const wire = {
		id: 83, webContentsId: contents.id, webContents: contents, resourceType: "mainFrame",
		method: "GET", url: classroom, initiatorOrigin: origin, frame: old, requestHeaders: browserHeaders,
	};
	function arm() {
		assert.equal(flow.didStartNavigation(details), true);
		assert.equal(flow.willFrameNavigate(details), true);
		assert.deepEqual(flow.beforeRequest(wire), { cancel: false });
	}
	function transport() {
		arm();
		const send = flow.beforeSendHeaders(wire);
		assert.deepEqual(send, { cancel: false, requestHeaders: { ...browserHeaders, [header]: secret } });
		assert.deepEqual(flow.headersReceived({ ...wire, statusCode: 200, responseHeaders: replyHeaders }), { cancel: false });
	}
	function commit() {
		contents.mainFrame = next;
		old.detached = true;
		assert.equal(flow.didFrameNavigate(null, classroom, 200, "OK", true, next.processId, next.routingId), true);
	}
	function xhr(id = 92) {
		return {
			...wire, id, frame: next, url: origin + "/api/chats", resourceType: "xhr",
			requestHeaders: { "Sec-Fetch-Site": "same-origin", [header.toUpperCase()]: "never trust inherited authority" },
		};
	}
	async function attest(completionBeforeCommit = false) {
		transport();
		if (completionBeforeCommit) assert.equal(flow.completed({ ...wire, statusCode: 200, fromCache: false }), true);
		commit();
		assert.equal(flow.didFrameFinishLoad(null, true, next.processId, next.routingId), true);
		if (!completionBeforeCommit) assert.equal(flow.completed({ ...wire, frame: next, statusCode: 200, fromCache: false }), true);
		assert.equal(await flow.whenActive(), true);
		assert.equal(flow.isActive(), true);
	}
	return { flow, lifetime, old, next, contents, details, wire, arm, transport, commit, xhr, attest,
		revoked: () => revoked, lose: () => { alive = false; }, hide: () => { visible = false; }, blur: () => { focused = false; },
	};
}

test("one natural exact document request is the only pre-commit bearer; the live new native frame gets only proved steady requests", async () => {
	const f = fixture();
	f.transport();
	assert.equal(f.flow.isActive(), false);
	f.commit();
	assert.equal(f.flow.isActive(), false);
	const api = f.xhr();
	assert.equal(f.flow.beforeRequest(api).cancel, true, "no ordinary API before both terminal observations");
	assert.deepEqual(f.flow.beforeSendHeaders(api), { cancel: true, requestHeaders: { "Sec-Fetch-Site": "same-origin" } });
	const asset = { ...api, id: 99, url: origin + "/_next/static/chunks/mock.js", resourceType: "script" };
	assert.deepEqual(f.flow.beforeRequest(asset), { cancel: false });
	assert.deepEqual(f.flow.beforeSendHeaders(asset), { cancel: false, requestHeaders: { "Sec-Fetch-Site": "same-origin" } });
	assert.equal(f.flow.headersReceived(asset).cancel, false);
	assert.equal(f.flow.didFrameFinishLoad(null, true, f.next.processId, f.next.routingId), true);
	assert.equal(f.flow.isActive(), false, "a finish callback does not attest HTTP completion");
	assert.equal(f.flow.completed({ ...f.wire, frame: f.next, statusCode: 200, fromCache: false }), true);
	assert.equal(await f.flow.whenActive(), true);
	assert.equal(f.contents.eventNames().length, 0, "no second event registration");
	assert.equal(f.flow.beforeRequest(api).cancel, false);
	assert.equal(f.flow.beforeSendHeaders(api).requestHeaders[header], secret);
	assert.equal(f.flow.beforeSendHeaders(api).cancel, true, "never repeat a capability after its send");
	const old = { ...f.xhr(101), frame: f.old };
	assert.equal(f.flow.beforeRequest(old).cancel, true);
	assert.equal(f.flow.beforeSendHeaders(old).requestHeaders[header], undefined);
	const unknown = { ...f.xhr(102), url: origin + "/api/settings" };
	f.flow.beforeRequest(unknown);
	assert.equal(f.flow.beforeSendHeaders(unknown).cancel, true);
	const page = origin + "/chat/chat_fixture_aabbccdd";
	assert.equal(f.flow.didStartNavigation({ url: page, frame: f.next, isMainFrame: true, isSameDocument: true }), true);
	f.next.url = page;
	assert.equal(f.flow.didNavigateInPage(null, page, true, f.next.processId, f.next.routingId), true);
	const flight = {
		...f.xhr(103), url: page + "?_rsc=abcd", requestHeaders: { RSC: "1", "Sec-Fetch-Site": "same-origin" },
	};
	assert.equal(f.flow.beforeRequest(flight).cancel, false);
	assert.equal(f.flow.beforeSendHeaders(flight).requestHeaders[header], secret);
	assert.equal(f.flow.didStartNavigation({ ...f.details, frame: f.next, initiator: f.next }), false, "no second native document");
	assert.equal(f.flow.isActive(), false);
	assert.equal(f.revoked(), 1);
});

test("duplicate, browser-started, hidden, unfocused and lookalike-frame navigations never request admission", async () => {
	const invalid = [
		{ initiator: null }, { initiator: undefined }, { frame: null }, { isSameDocument: true }, { isMainFrame: false },
		{ url: classroom + "?extra=value" }, { url: classroom.replace("127.0.0.1", "localhost") },
	];
	for (const changes of invalid) {
		const f = fixture();
		assert.equal(f.flow.didStartNavigation({ ...f.details, ...changes }), false);
		assert.equal(await f.flow.whenActive(), false);
		assert.equal(f.flow.beforeSendHeaders(f.wire).requestHeaders[header], undefined);
	}
	for (const condition of ["hide", "blur", "lose"] as const) {
		const f = fixture();
		f[condition]();
		assert.equal(f.flow.didStartNavigation(f.details), false, condition);
	}
	const lookalike = fixture();
	assert.equal(lookalike.flow.didStartNavigation(lookalike.details), true);
	assert.equal(lookalike.flow.willFrameNavigate({ ...lookalike.details, initiator: { ...lookalike.old } }), false);
	const duplicate = fixture();
	assert.equal(duplicate.flow.didStartNavigation(duplicate.details), true);
	assert.equal(duplicate.flow.didStartNavigation(duplicate.details), false);
	assert.equal(duplicate.revoked(), 1);
});

test("the wire step denies wrong IDs, frames, methods, redirects and missing or inconsistent browser metadata", async () => {
	for (const [name, value] of [
		["Sec-Fetch-Site", "none"], ["Sec-Fetch-Site", undefined], ["Sec-Fetch-Site", "cross-site"],
		["Sec-Fetch-Mode", "cors"], ["Sec-Fetch-Dest", "empty"], ["Sec-Fetch-User", undefined],
		["Host", "localhost:48221"], ["Origin", "http://localhost:48221"], ["sec-fetch-site", "same-origin"],
		[header, "unsolicited"],
	] as const) {
		const f = fixture();
		f.arm();
		const request = { ...browserHeaders, [name]: value };
		if (value === undefined) Reflect.deleteProperty(request, name);
		const denied = f.flow.beforeSendHeaders({ ...f.wire, requestHeaders: request });
		assert.equal(denied.cancel, true, name);
		assert.equal(denied.requestHeaders[header], undefined);
		assert.equal(await f.flow.whenActive(), false);
	}
	for (const changes of [
		{ frame: null }, { webContents: null }, { initiatorOrigin: null }, { id: 111 }, { method: "POST" },
	]) {
		const f = fixture();
		f.arm();
		assert.equal(f.flow.beforeSendHeaders({ ...f.wire, ...changes }).cancel, true);
	}
	const redirected = fixture();
	redirected.transport();
	redirected.flow.beforeRedirect({ ...redirected.wire, redirectURL: origin + "/" });
	assert.deepEqual(redirected.flow.beforeSendHeaders(redirected.wire), { cancel: true, requestHeaders: browserHeaders });
	assert.equal(await redirected.flow.whenActive(), false);
});

test("malformed response, unpaired or stale commit, cache, owner loss and late duplicates cannot create a steady filter", async () => {
	for (const response of [
		{ statusCode: 302, responseHeaders: replyHeaders }, { responseHeaders: { ...replyHeaders, Location: [classroom] } },
		{ responseHeaders: { ...replyHeaders, "Set-Cookie": ["unexpected=1"] } }, { statusCode: 403 }, { id: 999 },
	]) {
		const f = fixture();
		f.arm();
		assert.equal(f.flow.beforeSendHeaders(f.wire).cancel, false);
		assert.equal(f.flow.headersReceived({ ...f.wire, statusCode: 200, responseHeaders: replyHeaders, ...response }).cancel, true);
		assert.equal(await f.flow.whenActive(), false);
	}
	const stale = fixture();
	stale.transport();
	assert.equal(stale.flow.didFrameNavigate(null, classroom, 200, "OK", true, stale.old.processId, stale.old.routingId), false);
	assert.equal(await stale.flow.whenActive(), false);
	const cached = fixture();
	cached.transport();
	assert.equal(cached.flow.completed({ ...cached.wire, statusCode: 200, fromCache: true }), false);
	assert.equal(await cached.flow.whenActive(), false);
	const missing = fixture();
	missing.transport();
	missing.commit();
	assert.equal(missing.flow.completed({ ...missing.wire, frame: null, statusCode: 200, fromCache: false }), false);
	assert.equal(await missing.flow.whenActive(), false);
	const doneFirst = fixture();
	await doneFirst.attest(true);
	doneFirst.lifetime.abort();
	assert.equal(doneFirst.flow.beforeSendHeaders(doneFirst.xhr()).cancel, true);
	assert.equal(doneFirst.revoked(), 1);
	doneFirst.flow.revoke();
	assert.equal(doneFirst.revoked(), 1);
	const duplicate = fixture();
	await duplicate.attest();
	assert.equal(duplicate.flow.completed({ ...duplicate.wire, frame: duplicate.next, statusCode: 200, fromCache: false }), false);
	assert.equal(duplicate.flow.isActive(), false);
});

test("bounded first-hop timeouts and native errors tear the owned handoff down only once", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const late = fixture();
	late.arm();
	t.mock.timers.tick(8001);
	assert.equal(await late.flow.whenActive(), false);
	assert.equal(late.flow.beforeSendHeaders(late.wire).cancel, true);
	assert.equal(late.revoked(), 1);
	const error = fixture();
	error.transport();
	assert.equal(error.flow.errorOccurred({ ...error.wire, error: "ERR_ABORTED" }), false);
	assert.equal(await error.flow.whenActive(), false);
	assert.equal(error.flow.didFrameNavigate(null, classroom, 200, "OK", true, error.next.processId, error.next.routingId), false);
	assert.equal(error.revoked(), 1);
});
