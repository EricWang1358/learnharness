// Next standalone installs this before loading route modules.
import "next/dist/server/node-environment-baseline.js";
import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createServer, request as httpRequest, type OutgoingHttpHeaders } from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import {
	apiRequestRefusal, browserOnlyMode, desktopAPIAuthorized, PRIVATE_DSH_BETA_REFUSAL, privateDshBetaPageAllowed,
	privateDshBetaPageTransportAuthorized, privateDshBetaRequested, privateDshBetaRequestAuthorized,
} from "../src/server/desktop-access.ts";
import { config, proxy } from "../proxy.ts";

const require = createRequire(import.meta.url);
const { createPrivateDshBetaHeaderFilter, HEADER } = require("../electron/desktop-api.cjs") as {
	HEADER: string;
	createPrivateDshBetaHeaderFilter(config: {
		mainWindow: { webContents: FixtureContents; isDestroyed(): boolean };
		authenticatedMainFrame?: FixtureFrame;
		origin: string;
		secret: string;
		allowApi?(target: { url: string; method: string }): boolean;
	}): {
		beforeRequest(details: FixtureDetails): void;
		beforeRedirect(details: FixtureDetails): void;
		completed(details: FixtureDetails): void;
		headers(details: FixtureDetails): Record<string, string>;
		dispose(): void;
	};
};

const FIXTURE_SECRET = "ab".repeat(32);
const FIXTURE_IPC = "--private-beta-ipc-fixture";
const FIXTURE_NO_IPC = "--private-beta-no-ipc-fixture";
const COURSE = "/chat/chat_a1b2_1234abcd";
const DOCS = "/api/plugins/test-provider/documents/markdown";
const staticOrigin = "http://127.0.0.1:45678";

function fixtureEnvironment(): NodeJS.ProcessEnv {
	return {
		PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: "production",
		LH_WINDOWS_PRIVATE_DSH_BETA: "1", LH_DESKTOP_SERVER: "1",
		LH_DESKTOP_API_SECRET: FIXTURE_SECRET, HOSTNAME: "127.0.0.1", PORT: "45678",
	};
}

function report(request: NextRequest) {
	const exact = privateDshBetaRequestAuthorized(request);
	const response = proxy(request);
	return {
		exact, pageTransport: privateDshBetaPageTransportAuthorized(request.headers),
		passed: response.headers.get("x-middleware-next") === "1", status: response.status,
		cache: response.headers.get("cache-control"), internalHost: new URL(request.url).host,
		refusal: apiRequestRefusal(request),
		invalidEnvironment: [
			{ NODE_ENV: "development" }, { LH_DESKTOP_SERVER: "0" }, { LH_WINDOWS_PRIVATE_DSH_BETA: "true" },
			{ LH_TAURI_SERVICE_BRIDGE: "1" }, { HOSTNAME: "0.0.0.0" }, { HOSTNAME: "localhost" },
			{ PORT: "0" }, { PORT: "065535" }, { PORT: "65536" }, { LH_DESKTOP_API_SECRET: "?".repeat(64) },
		].every(overrides => !privateDshBetaRequestAuthorized(request, { ...process.env, ...overrides })),
	};
}

if (process.argv[2] === FIXTURE_IPC) {
	const service = createServer((raw, response) => {
		const headers = new Headers();
		for (let i = 0; i < raw.rawHeaders.length; i += 2) headers.append(raw.rawHeaders[i]!, raw.rawHeaders[i + 1]!);
		const address = service.address();
		assert.ok(address && typeof address === "object");
		const received = new NextRequest("http://127.0.0.1:" + address.port + raw.url, { headers, method: raw.method });
		// HEAD suppresses response bodies. This diagnostic belongs only to
		// the loopback fixture and never includes a capability value.
		response.setHeader("x-fixture-result", Buffer.from(JSON.stringify(report(received))).toString("base64url"));
		response.end();
	});
	service.listen(0, "127.0.0.1");
	await once(service, "listening");
	const address = service.address();
	assert.ok(address && typeof address === "object");
	process.env.PORT = String(address.port);
	process.send?.({ port: address.port });
} else if (process.argv[2] === FIXTURE_NO_IPC) {
	assert.equal(typeof process.send, "undefined");
	console.log(JSON.stringify(report(new NextRequest(staticOrigin + "/", {
		headers: { host: "127.0.0.1:45678", [HEADER]: FIXTURE_SECRET },
	}))));
} else {
	test("only a live IPC child and an exact raw IPv4 Host, origin and capability authorize beta", { timeout: 20_000 }, async t => {
		const child = fork(fileURLToPath(import.meta.url), [FIXTURE_IPC], {
			execArgv: ["--import", "tsx"], env: fixtureEnvironment(), stdio: ["ignore", "ignore", "pipe", "ipc"],
		});
		t.after(() => { child.kill(); });
		const [{ port }] = await once(child, "message") as [{ port: number }];
		const boundHost = "127.0.0.1:" + port;
		const boundOrigin = "http://" + boundHost;
		const valid = { host: boundHost, [HEADER]: FIXTURE_SECRET };
		function receive(path: string, headers: OutgoingHttpHeaders = valid, method = "GET") {
			return new Promise<ReturnType<typeof report>>((resolve, reject) => {
				const request = httpRequest({ hostname: "127.0.0.1", port, method, path, headers, agent: false }, response => {
					response.resume();
					response.once("error", reject);
					response.once("end", () => {
						const value = response.headers["x-fixture-result"];
						try {
							if (typeof value !== "string") throw new Error();
							resolve(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
						} catch { reject(new Error("Invalid synthetic fixture report")); }
					});
				});
				request.once("error", reject);
				request.end();
			});
		}

		for (const path of ["/", "/chat/new", COURSE, COURSE + "?prompt=fixture", COURSE + "?_rsc=feed"]) {
			const result = await receive(path, { ...valid, Origin: boundOrigin, "Sec-Fetch-Site": "same-origin" });
			assert.equal(result.internalHost, "localhost:" + port, "locked Next exposes a normalized internal URL");
			assert.equal(result.exact, true);
			assert.equal(result.pageTransport, true);
			assert.equal(result.passed, true);
			assert.equal(result.cache, "private, no-store");
			assert.equal(result.invalidEnvironment, true);
		}
		assert.equal((await receive("/")).passed, true, "a same-origin read need not invent an Origin header");
		for (const headers of [
			{ host: boundHost }, { ...valid, host: "localhost:" + port },
			{ ...valid, host: "127.0.0.1:" + (port === 1 ? 2 : port - 1) },
			{ ...valid, host: "127.1:" + port }, { ...valid, origin: "http://localhost:" + port },
			{ ...valid, origin: "null" }, { ...valid, origin: "http://127.0.0.1:" + (port === 1 ? 2 : port - 1) },
			{ ...valid, "sec-fetch-site": "same-site" }, { ...valid, "sec-fetch-site": "none" },
			{ ...valid, [HEADER]: "ac".repeat(32) }, { ...valid, [HEADER]: FIXTURE_SECRET + ", " + FIXTURE_SECRET },
		]) {
			const result = await receive(COURSE, headers);
			assert.equal(result.exact, false);
			assert.equal(result.pageTransport, false);
			assert.equal(result.status, 403);
			assert.equal(result.cache, "no-store");
		}
		for (const path of ["/settings", "/plugins/test-provider/view", "/chat/unknown", "/chat/new?mode=practice",
			COURSE + "/other", COURSE + "?_rsc=one&_rsc=two", COURSE + "?next_url=/settings", "/?prompt=fixture"]) {
			assert.equal((await receive(path)).status, 403, path);
		}
		assert.equal((await receive(COURSE, valid, "POST")).status, 403);

		const courseApi = "/api/chats/" + COURSE.split("/").at(-1);
		// These are only admissions to the reviewed handlers, not course proof.
		for (const [method, path] of [
			["GET", "/api/chats"], ["POST", "/api/chats"], ["POST", "/api/chat"],
			["GET", courseApi], ["GET", courseApi + "?view=stats"], ["GET", courseApi + "/stream"],
		] as const) {
			const result = await receive(path, valid, method);
			assert.equal(result.exact, true);
			assert.equal(result.passed, true, method + " " + path);
			assert.equal(result.refusal, undefined);
			assert.equal((await receive(path, { host: boundHost }, method)).status, 403);
		}
		// No unreviewed API is opened. The document conversion exception
		// still runs the shared, all-method rule without Proxy.
		for (const [method, path] of [
			["GET", "/api/chat"], ["HEAD", "/api/chats"], ["GET", "/api/chats?extra=1"],
			["GET", courseApi + "?view=stats&extra=1"], ["GET", courseApi + "/stream?extra=1"],
			["PUT", courseApi], ["DELETE", courseApi], ["POST", courseApi + "/retry"],
			["GET", "/api/models"], ["GET", "/api/settings/models"], ["GET", "/api/jobs"],
			["GET", "/api/legacy-archive"], ["POST", DOCS], ["OPTIONS", DOCS],
		] as const) {
			const result = await receive(path, valid, method);
			assert.equal(result.exact, true);
			assert.equal(result.status, 403);
			assert.equal(result.refusal, PRIVATE_DSH_BETA_REFUSAL);
		}
		for (const method of ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]) {
			assert.equal(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url: boundOrigin + DOCS }), false);
			assert.equal((await receive(DOCS, valid, method)).refusal, PRIVATE_DSH_BETA_REFUSAL);
		}
		const disconnected = once(child, "disconnect");
		child.disconnect();
		await disconnected;
		assert.equal((await receive("/")).passed, false, "a child that loses its IPC channel closes access");
		assert.equal((await receive("/api/chats")).status, 403);
	});

	test("environment marker and a correct header alone do not authenticate a standalone process", async () => {
		const { stdout } = await promisify(execFile)(process.execPath, [
			"--import", "tsx", fileURLToPath(import.meta.url), FIXTURE_NO_IPC,
		], { env: fixtureEnvironment() });
		const result: ReturnType<typeof report> = JSON.parse(stdout);
		assert.equal(result.status, 403);
		assert.equal(result.exact, false);
		assert.equal(result.pageTransport, false);
		assert.equal(result.passed, false);
		assert.equal(privateDshBetaRequested(fixtureEnvironment()), true);
		assert.equal(browserOnlyMode({ LH_WINDOWS_PRIVATE_DSH_BETA: "1" }), false);
		assert.equal(desktopAPIAuthorized(new Headers({ [HEADER]: FIXTURE_SECRET }), fixtureEnvironment()), false);
	});

	test("beta matcher covers exact private pages and their same-path Flight URLs without protecting unknown assets", () => {
		for (const path of ["/", "/chat/new?_rsc=one", COURSE, COURSE + "?_rsc=two", "/settings", "/plugins/fixture/view"]) {
			assert.equal(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url: staticOrigin + path }), true, path);
		}
		for (const path of ["/_next/static/chunks/unit.js", "/favicon.ico", DOCS]) {
			assert.equal(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url: staticOrigin + path }), false, path);
		}
		assert.equal(privateDshBetaPageAllowed(new Request(staticOrigin + "/chat/new?mode=practice")), false);
	});
}

type FixtureFrame = { url: string; parent: FixtureFrame | null; detached: boolean };
class FixtureContents extends EventEmitter {
	id = 5;
	mainFrame: FixtureFrame = { url: staticOrigin + "/", parent: null, detached: false };
	destroyed = false;
	isDestroyed() { return this.destroyed; }
	getURL() { return this.mainFrame.url; }
}

interface FixtureDetails {
	id: number;
	url: string;
	method: string;
	resourceType: string;
	webContentsId?: number;
	webContents?: FixtureContents;
	frame?: FixtureFrame | null;
	initiatorOrigin?: string;
	requestHeaders: Record<string, string>;
}

function syntheticWindow(t: TestContext, proved = true, url = staticOrigin + "/") {
	const contents = new FixtureContents();
	contents.mainFrame.url = url;
	const window = { webContents: contents, isDestroyed: () => false };
	const file = createPrivateDshBetaHeaderFilter({
		mainWindow: window, authenticatedMainFrame: proved ? contents.mainFrame : undefined,
		origin: staticOrigin, secret: FIXTURE_SECRET,
		allowApi: target => target.url === staticOrigin + "/api/chat" && target.method === "POST",
	});
	t.after(file.dispose);
	let id = 0;
	function shape(update: Partial<FixtureDetails> = {}): FixtureDetails {
		return {
			id: ++id, url: staticOrigin + "/api/chat", method: "POST", resourceType: "xhr",
			initiatorOrigin: staticOrigin, webContentsId: contents.id, webContents: contents,
			frame: contents.mainFrame, requestHeaders: { Accept: "application/json", "X-LearnHarness-Desktop": "untrusted" },
			...update,
		};
	}
	function outgoing(update: Partial<FixtureDetails> = {}) {
		const request = shape(update);
		file.beforeRequest(request);
		const headers = file.headers(request);
		file.completed(request);
		return headers;
	}
	return { contents, file, shape, outgoing };
}

function scrubbed(headers: Record<string, string>) {
	assert.equal(Object.keys(headers).some(key => key.toLowerCase() === HEADER), false);
}

if (process.argv[2] !== FIXTURE_IPC && process.argv[2] !== FIXTURE_NO_IPC) {
	test("synthetic Electron callback shape supplies one header only for the committed owner's exact API or Flight", t => {
		const { contents, file, shape, outgoing } = syntheticWindow(t);
		assert.equal(outgoing()[HEADER], FIXTURE_SECRET);
		for (const path of ["/", "/chat/new", COURSE, COURSE + "?_rsc=one"]) {
			assert.equal(outgoing({
				url: staticOrigin + path, method: "GET", requestHeaders: { "rSc": "1" },
			})[HEADER], FIXTURE_SECRET, path);
		}
		const sent = shape();
		file.beforeRequest(sent);
		assert.equal(file.headers(sent)[HEADER], FIXTURE_SECRET);
		scrubbed(file.headers(sent));

		const foreign = new FixtureContents();
		for (const variant of [
			{ url: "http://127.0.0.1:45679/api/chat" }, { url: "http://localhost:45678/api/chat" },
			{ url: "https://different.invalid/api/chat" }, { url: staticOrigin + "/api/not-reviewed" },
			{ resourceType: "subFrame" }, { resourceType: "other" }, { resourceType: undefined },
			{ frame: null }, { frame: { ...contents.mainFrame } },
			{ webContentsId: contents.id + 1 }, { webContents: undefined }, { webContents: foreign },
			{ initiatorOrigin: undefined }, { initiatorOrigin: "null" },
			{ requestHeaders: { origin: "http://localhost:45678", "X-LearnHarness-Desktop": "forged" } },
			{ requestHeaders: { "sec-fetch-site": "same-site", "X-LearnHarness-Desktop": "forged" } },
			{ url: staticOrigin + "/chat/new", method: "GET" }, // no Flight marker
			{ url: staticOrigin + "/chat/new?mode=practice", method: "GET", requestHeaders: { rsc: "1", [HEADER]: "forged" } },
		]) scrubbed(outgoing(variant as Partial<FixtureDetails>));
	});

	test("synthetic Electron callback rejects unknown IDs, redirects, replacement and any main-frame navigation", t => {
		const { contents, file, shape, outgoing } = syntheticWindow(t);
		scrubbed(file.headers(shape()));
		const redirected = shape();
		file.beforeRequest(redirected);
		file.beforeRedirect(redirected);
		file.beforeRequest(redirected);
		scrubbed(file.headers(redirected));
		file.completed(redirected);
		const incomingRedirect = shape({ url: "https://different.invalid/api/chat" });
		file.beforeRequest(incomingRedirect);
		file.beforeRedirect(incomingRedirect);
		const toOwnedOrigin = { ...incomingRedirect, url: staticOrigin + "/api/chat" };
		file.beforeRequest(toOwnedOrigin);
		scrubbed(file.headers(toOwnedOrigin));
		file.completed(toOwnedOrigin);
		const otherHop = shape();
		file.beforeRequest(otherHop);
		scrubbed(file.headers({ ...otherHop, url: "https://different.invalid/api/chat" }));
		const frame = contents.mainFrame;
		contents.mainFrame = { ...frame };
		scrubbed(outgoing());
		contents.mainFrame = frame;
		scrubbed(outgoing());

		const another = syntheticWindow(t);
		scrubbed(another.outgoing({ resourceType: "mainFrame", url: staticOrigin + "/", method: "GET" }));
		scrubbed(another.outgoing());
		const last = syntheticWindow(t);
		last.contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
		scrubbed(last.outgoing());
	});

	test("about:blank, an absent authenticated frame, or a later same-origin URL never starts a beta session", t => {
		for (const [proved, url] of [[true, "about:blank"], [false, staticOrigin + "/"]] as const) {
			const { contents, outgoing } = syntheticWindow(t, proved, url);
			scrubbed(outgoing({ resourceType: "mainFrame", url: staticOrigin + "/", method: "GET" }));
			contents.mainFrame.url = staticOrigin + "/";
			scrubbed(outgoing());
		}
	});
}
