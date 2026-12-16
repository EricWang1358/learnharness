import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { request as nodeRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LegacyArchive, LegacyArchiveContent, type LegacyArchiveResponse } from "../../components/legacy-archive.tsx";
import { runLegacyFirstRunImport } from "../../src/server/legacy-first-run-import.ts";

const date = "2026-12-13T00:00:00.000Z";
const secret = "3a".repeat(32); // Never a real desktop credential.
const header = "x-learnharness-desktop";
const routeUrl = new URL("../../app/api/legacy-archive/route.ts", import.meta.url).href;
const nextServerModule = import.meta.resolve("next/server.js");
const lessonId = "chat_archived_00";
const markup = '<script>alert("text")</script><img src="https://example.invalid/tracker">';
const longText = "a".repeat(4_095) + "🧪" + "b".repeat(27_000);
const noDetail = /PRIVATE_|sourceKey|sourceFingerprint|archiveSha256|notes\/source|auth\.json/u;

async function fixture(t: TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "lh-archive-view-")));
	let closeBridge: (() => Promise<void>) | undefined;
	// Node runs after hooks in registration order. Windows keeps the
	// standalone service's working directory busy while it is running.
	t.after(async () => {
		try { await closeBridge?.(); }
		finally { await rm(root, { recursive: true, force: true }); }
	});
	const profile = join(root, "fork-profile");
	const source = join(root, "legacy-profile", "data");
	await Promise.all([
		mkdir(profile),
		mkdir(join(source, "chats"), { recursive: true }),
		mkdir(join(source, "graph"), { recursive: true }),
	]);
	const stamp = Date.parse(date);
	const path = join(source, "chats", lessonId + ".json");
	const notes = join(source, "graph", "sources.json");
	for (let i = 0; i < 14; i++) {
		const id = `chat_archived_${String(i).padStart(2, "0")}`;
		await writeFile(join(source, "chats", id + ".json"), JSON.stringify({
			id, title: `Lesson ${i}`, version: 2, createdAt: date, updatedAt: date,
			messages: i !== 0 ? [] : [
				{ id: "learner_01", role: "user", content: "Count together.", timestamp: stamp },
				{
					id: "teacher_01", role: "assistant", stopReason: "toolUse", timestamp: stamp,
					diagnostics: [{ raw: "PRIVATE_DIAGNOSTICS" }],
					content: [
						{ type: "text", text: markup },
						{ type: "text", text: longText },
						{ type: "toolCall", id: "check_call", name: "quiz", arguments: { correctAnswer: "PRIVATE_TEACHER_ANSWER" } },
					],
				},
				{
					id: "check_result", role: "toolResult", toolCallId: "check_call", toolName: "quiz", isError: false, timestamp: stamp,
					content: [{ type: "text", text: "PRIVATE_RAW_RESULT" }],
					details: { kind: "quiz", dontKnow: false, answers: [{ value: "example" }], answeredAt: date },
				},
			],
		}));
	}
	await writeFile(notes, JSON.stringify({
		src_a: { id: "src_a", filePath: "notes/source/PRIVATE_FILES/synthetic.md", importedAt: date },
	}));
	assert.equal((await runLegacyFirstRunImport({
		kind: "import", sourceDataDir: source, forkProfileDir: profile, verifySourceClosed: () => true,
	})).status, "imported");
	const archive = join(profile, "legacy-archive");
	const liveGraph = join(profile, "data", "graph");
	await mkdir(liveGraph, { recursive: true });
	const sentinel = join(liveGraph, "edges.jsonl");
	const auth = join(profile, "auth.json");
	await writeFile(sentinel, "PRIVATE_LIVE_GRAPH_MUST_NOT_BE_TOUCHED\n");
	await writeFile(auth, "PRIVATE_AUTH_FILE_NEVER_READ_OR_PARSED");
	const files = [archive, path, notes, sentinel, auth];
	const original = await Promise.all(files.map(file => readFile(file)));
	return { root, source, profile, archive, original, files,
		start: () => startBridge(root, profile, close => { closeBridge = close; }) };
}

async function port() {
	const socket = createServer();
	socket.listen(0, "127.0.0.1");
	await once(socket, "listening");
	const address = socket.address();
	assert.ok(address && typeof address === "object");
	await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
	return address.port;
}

async function startBridge(root: string, profile: string, onClose: (close: () => Promise<void>) => void) {
	const runtime = join(root, "staged-runtime");
	await Promise.all([mkdir(join(runtime, "standalone"), { recursive: true }), mkdir(join(runtime, "dsh"), { recursive: true })]);
	const bridge = join(runtime, "tauri-service-bridge.cjs");
	await writeFile(bridge, await readFile(new URL("../../scripts/tauri-service-bridge.cjs", import.meta.url)));
	await writeFile(join(runtime, "dsh", "worker.ts"), "throw new Error('Archive must not open DSH')");
	// Just the carrier is synthetic. The packaged bridge forks it with the
	// real private startup and environment; every HTTP call uses the actual
	// Next GET handler from the repository, with NextRequest URL
	// normalization, not a stubbed archive service.
	await writeFile(join(runtime, "standalone", "server.js"), `
		const { createServer } = require("node:http");
		(async () => {
			const { GET } = await import(${JSON.stringify(routeUrl)});
			const { NextRequest } = await import(${JSON.stringify(nextServerModule)});
			const host = "127.0.0.1";
			const port = Number(process.env.PORT);
			const server = createServer(async (req, res) => {
				const request = new NextRequest("http://" + host + ":" + port + req.url, {method: req.method, headers: req.headers});
				const response = await GET(request);
				res.writeHead(response.status, Object.fromEntries(response.headers));
				res.end(Buffer.from(await response.arrayBuffer()));
			});
			server.listen(port, host, () => process.send({channel:"lh:tauri-service",version:1,op:"ready",host,port}));
			const stop = () => server.close(() => process.exit(0));
			process.on("SIGTERM", stop);
			process.on("disconnect", stop);
		})().catch(error => { console.error(error); process.exitCode = 1; process.disconnect(); });
	`);
	const listen = await port();
	const child = spawn(process.execPath, [bridge], {
		stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
		env: { NODE_ENV: "test", PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root },
	});
	const exited = once(child, "exit");
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
	const frames = createInterface({ input: child.stdout });
	const first = once(frames, "line", { signal: AbortSignal.timeout(10_000) });
	onClose(async () => {
		if (child.exitCode === null) {
			child.stdin.end(JSON.stringify({ version: 1, op: "stop" }) + "\n");
			const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
			try { await exited; } finally { clearTimeout(timer); }
		}
		frames.close();
	});
	child.stdin.write(JSON.stringify({ version: 1, op: "start", port: listen, profileDir: profile, desktopApiSecret: secret }) + "\n");
	const ready = await Promise.race([first, exited.then(() => assert.fail("bridge stopped before ready: " + stderr))]);
	assert.deepEqual(JSON.parse(String(ready[0])), { version: 1, op: "ready", host: "127.0.0.1", port: listen });
	return `http://127.0.0.1:${listen}`;
}

test("real private Tauri bridge invokes the guarded archive GET; it pages text and never mutates any store", { timeout: 25_000 }, async t => {
	const { root, source, profile, archive, original, files, start } = await fixture(t);
	const base = await start();
	const authority = new URL(base);
	const { NextRequest } = await import("next/server.js");
	const canonical = new NextRequest(`${base}/api/legacy-archive`, { headers: { host: authority.host } });
	assert.equal(new URL(canonical.url).host, `localhost:${authority.port}`);
	assert.equal(canonical.headers.get("host"), authority.host);
	async function get(search = "", init: RequestInit = {}) {
		// Native HTTP preserves the specified Host/Origin. Fetch supplies
		// its own Host, so using it would not test the explicit Host refusal.
		const response = await new Promise<{ status: number; headers: Headers; body: string }>((resolve, reject) => {
			const request = nodeRequest(base + "/api/legacy-archive" + search, {
				method: init.method, signal: t.signal, headers: Object.fromEntries(new Headers(init.headers ?? { [header]: secret })),
			}, incoming => {
				const parts: string[] = [];
				incoming.setEncoding("utf8").on("data", part => parts.push(part));
				incoming.on("error", reject);
				incoming.on("end", () => resolve({
					status: incoming.statusCode ?? 0,
					headers: new Headers(incoming.headers as Record<string, string>),
					body: parts.join(""),
				}));
			});
			request.on("error", reject);
			request.end();
		});
		assert.match(response.headers.get("cache-control") ?? "", /no-store/);
		assert.equal(response.headers.get("access-control-allow-origin"), null);
		const body = response.body;
		assert.doesNotMatch(body, noDetail);
		assert.ok(!body.includes(source) && !body.includes(profile));
		return { status: response.status, page: JSON.parse(body) };
	}

	const otherPort = authority.port === "49152" ? "49153" : "49152";
	const refusals: Array<Record<string, string>> = [
		{},
		{ [header]: "0".repeat(64) },
		{ [header]: secret, origin: "http://external.invalid" },
		{ [header]: secret, origin: `http://localhost:${authority.port}` },
		{ [header]: secret, origin: `http://127.0.0.1:${otherPort}` },
		{ [header]: secret, "sec-fetch-site": "cross-site" },
		{ [header]: secret, host: `localhost:${authority.port}` },
		{ [header]: secret, host: `127.0.0.1:${otherPort}` },
	];
	for (const headers of refusals) {
		assert.deepEqual(await get("", { headers }), { status: 403, page: { state: "unavailable" } }, Object.keys(headers).join(","));
	}
	assert.equal((await get("", { method: "POST" })).status, 405);
	const first = await get("", { headers: { [header]: secret, origin: base, "sec-fetch-site": "same-origin" } });
	assert.equal(first.status, 200, "Next's internal localhost URL does not broaden the wire authority");
	for (const search of [
		"?path=auth.json", "?profile=../../", "?view=notes&id=src_a", "?view=lessons&view=notes", "?offset=1.5",
		"?view=transcript&id=..%2F..%2Ffile", "?view=progress&id=__proto__", "?view=transcript",
	]) assert.equal((await get(search)).status, 400, search);
	assert.equal((await get("?view=transcript&id=unknown_archived_id")).status, 404);

	assert.equal(first.page.view, "lessons");
	assert.equal(first.page.rows.length, 12);
	assert.equal(first.page.next, 12);
	assert.deepEqual(first.page.rows[0], { id: lessonId, title: "Lesson 0", kind: "teach", updatedAt: date });
	const last = await get("?view=lessons&offset=" + first.page.next);
	assert.equal(last.page.rows.length, 2);
	assert.equal(last.page.next, null);
	const notes = await get("?view=notes");
	assert.deepEqual(notes.page.rows, [{ id: "src_a", label: "synthetic.md", importedAt: date, body: "unavailable" }]);
	const progress = await get("?view=progress&id=" + lessonId);
	assert.deepEqual(progress.page.rows, [{ kind: "question-answered", messageId: "teacher_01", contentIndex: 2 }]);

	const firstText = await get("?view=transcript&id=" + lessonId);
	assert.equal(firstText.status, 200);
	assert.equal(firstText.page.rows.length, 6);
	assert.equal(firstText.page.next, 6);
	const secondText = await get("?view=transcript&id=" + lessonId + "&offset=" + firstText.page.next);
	assert.equal(secondText.page.next, null);
	const chunks = [...firstText.page.rows, ...secondText.page.rows];
	assert.equal(chunks.filter(chunk => chunk.partId === "teacher_01-t1").map(chunk => chunk.text).join(""), longText);
	assert.ok(chunks.every(chunk => !/[\uD800-\uDBFF]$/u.test(chunk.text) && !/^[\uDC00-\uDFFF]/u.test(chunk.text)));

	const render = (result: LegacyArchiveResponse) => renderToStaticMarkup(createElement(LegacyArchiveContent, {
		result, select: () => {}, next: () => {},
	}));
	const view = render(firstText.page);
	assert.match(view, /Legacy learning archive/);
	assert.match(view, /&lt;script&gt;alert/);
	assert.match(view, /&lt;img src=/);
	assert.doesNotMatch(view, /<script|<img|<a\s|import old data/iu);
	assert.match(render(notes.page), /Note bodies aren’t included/);
	assert.match(render(progress.page), /Question answered/);
	assert.match(render(first.page), /Lesson 0/);
	await exerciseClient(base);

	for (const [i, file] of files.entries()) assert.deepEqual(await readFile(file), original[i]);
	assert.deepEqual((await readdir(profile)).sort(), ["auth.json", "data", "legacy-archive"]);
	assert.deepEqual(await readdir(join(profile, "data")), ["graph"]);
	await writeFile(archive, "private tampering fixture");
	assert.deepEqual(await get(), { status: 503, page: { state: "unavailable" } });
	await rm(archive);
	assert.deepEqual(await get(), { status: 200, page: { state: "missing" } });
});

async function exerciseClient(base: string) {
	const { window, document } = parseHTML("<html><body><div id='archive-root'></div></body></html>");
	const previousWindow = globalThis.window;
	const previousDocument = globalThis.document;
	const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
	const previousAct = globals.IS_REACT_ACT_ENVIRONMENT;
	const nativeFetch = globalThis.fetch;
	Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
	// A fixture supplies the shell-owned test header, not the component;
	// its same-origin fetch still reaches the real guarded HTTP handler.
	globalThis.fetch = async (input, init) => {
		assert.ok(typeof input === "string" && input.startsWith("/api/legacy-archive?"));
		assert.equal(init?.cache, "no-store");
		assert.equal(new Headers(init?.headers).has(header), false);
		return nativeFetch(base + input, { ...init, headers: { [header]: secret } });
	};
	const element = document.getElementById("archive-root")!;
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(element);
	async function appears(label: string) {
		for (let attempt = 0; attempt < 60; attempt++) {
			if (element.textContent?.includes(label)) return;
			await act(async () => { await delay(20); });
		}
		assert.fail(`The archived view never displayed ${label}`);
	}
	async function click(label: string) {
		const node = [...element.querySelectorAll("button")].find(button => button.textContent === label);
		assert.ok(node, `Missing archive control: ${label}`);
		await act(async () => { node.click(); });
	}
	try {
		await act(async () => { root.render(createElement(LegacyArchive)); });
		await appears("Lesson 0");
		await click("Lesson 0");
		await appears(markup);
		assert.equal(element.querySelector("script, img"), null);
		await click("Next page");
		await appears("Previous page");
		await click("Previous page");
		await appears(markup);
		await click("Completed progress");
		await appears("Question answered");
		await click("Notes index");
		await appears("Note bodies aren’t included");
		await appears("synthetic.md");
	} finally {
		await act(async () => { root.unmount(); });
		Object.assign(globalThis, { window: previousWindow, document: previousDocument, IS_REACT_ACT_ENVIRONMENT: previousAct, fetch: nativeFetch });
	}
}

test("an ordinary or mislabeled process never reaches the archive, even with a synthetic correct secret", async t => {
	const { root, profile } = await fixture(t);
	const entry = join(root, "wrong-mode.mjs");
	await writeFile(entry, `
		import { GET } from ${JSON.stringify(routeUrl)};
		const request = () => new Request("http://127.0.0.1:8421/api/legacy-archive", {headers: {
			host:"127.0.0.1:8421", "x-learnharness-desktop": process.env.LH_DESKTOP_API_SECRET
		}});
		const mode = process.argv[2];
		if(mode==="development") process.env.NODE_ENV="development";
		if(mode==="electron") delete process.env.LH_TAURI_SERVICE_BRIDGE;
		if(mode==="wrong-marker") process.env.LH_TAURI_SERVICE_BRIDGE="true";
		if(mode==="moved-auth") process.env.LH_AUTH_FILE="not-the-fixed-sibling";
		const response = GET(request());
		console.log(response.status, await response.text());
		if(process.connected) process.disconnect();
	`);
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
		NODE_ENV: "production", HOSTNAME: "127.0.0.1", PORT: "8421",
		LH_TAURI_SERVICE_BRIDGE: "1", LH_DESKTOP_SERVER: "1", LH_DESKTOP_API_SECRET: secret,
		LH_DATA_DIR: join(profile, "data"), LH_AUTH_FILE: join(profile, "auth.json"),
	};
	const run = promisify(execFile);
	const unowned = await run(process.execPath, [entry], { env, timeout: 8_000 });
	assert.equal(unowned.stdout.trim(), '403 {"state":"unavailable"}');
	for (const mode of ["development", "electron", "wrong-marker", "moved-auth"]) {
		const child = spawn(process.execPath, [entry, mode], { env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
		const code = once(child, "close", { signal: AbortSignal.timeout(8_000) });
		let output = "";
		child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
		assert.equal((await code)[0], 0, mode);
		assert.equal(output.trim(), '403 {"state":"unavailable"}', mode);
	}
});
