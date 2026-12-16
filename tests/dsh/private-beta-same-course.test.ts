import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { DSH_RUNTIME_FILES } from "../../scripts/dsh-runtime-files.mjs";
import type { PrivateBetaDshDesktopEntry } from "../../src/core/contracts/dsh-classroom.ts";
import type { LhMessage } from "../../src/core/native-messages.ts";
import { tutorFixture } from "./upstream.ts";

const mode = "--private-beta-same-course-owned-child";
const channel = "lh:windows-private-beta-service";
const loopback = "127.0.0.1";
const requestId = "private-beta-same-course";
const inputId = "msg_dsh_" + requestId;
const model = { provider: "classroom", model: "tutor" };
const basename = "addition-notes.md";
const worksheet = "# Addition notes\n\nTwo pairs make four.\n";
const finalReply = "Two pairs make four. The notes are in the presented Markdown.";
const plan = [
	{ name: "write", id: "worksheet-write", input: { file_path: basename, content: worksheet } },
	429,
	{ name: "present", id: "worksheet-present", input: { files: [{ path: basename }] } },
	finalReply,
] as const;

if (process.argv[2] === mode) {
	await ownedChild();
} else {
	test("one owned private Beta course uses the native choice, retries once, and opens the same durable Markdown", {
		timeout: 65_000,
		skip: process.platform === "win32" && process.version !== "v26.15.0",
	}, async t => {
		const { env, home: fixture, requests, trackChild } = await tutorFixture(t, n => {
			const step = plan[n - 1];
			assert.ok(step !== undefined, "only the four scheduled synthetic provider requests are allowed");
			return step;
		});
		const home = await realpath(fixture);
		const profile = join(home, "LearnHarness DSH Beta");
		const data = join(profile, "data");
		const dshHome = join(data, "dsh", "home");
		const server = join(home, "resources", "server");
		const standalone = join(server, "standalone");
		const staged = join(server, "dsh");
		const node = join(staged, process.platform === "win32" ? "node.exe" : "node");
		const source = resolve(import.meta.dirname, "../../runtime/dsh");
		for (const dir of [standalone, staged, dshHome]) await mkdir(dir, { recursive: true });
		await writeFile(join(profile, ".learnharness-dsh-private-beta-v1"), "windows-private-dsh-beta-v1\n", { flag: "wx", mode: 0o600 });
		const fixtureProvider = await readFile(join(home, "cordis.patch.yml"), "utf8");
		await writeFile(join(dshHome, "cordis.patch.yml"), fixtureProvider.replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY").trimEnd()
			+ "\n        retryPolicy:\n          mode: normal\n          maxRetries: 1\n"
			+ "          backoff: { initialDelayMs: 10, maxDelayMs: 10, jitterRatio: 0 }\n"
			+ "- id: session-log-deepseek\n  disabled: true\n"
			+ "- id: session-telemetry-otel\n  disabled: true\n"
			+ "- id: llm-deepseek\n  disabled: true\n"
			+ "- id: llm-deepseek-account\n  disabled: true\n"
			+ "- id: session-persistence-jsonl\n  config:\n    root: "
			+ JSON.stringify(join(dshHome, "sessions")) + "\n    compression: none\n", { mode: 0o600 });
		for (const file of DSH_RUNTIME_FILES) await copyFile(join(source, file), join(staged, file));
		await symlink(await realpath(join(source, "node_modules")), join(staged, "node_modules"),
			process.platform === "win32" ? "junction" : "dir");
		await copyFile(process.execPath, node);
		// The fixed standalone stub binds the classroom origin for the real
		// Node owner handshake. App route functions are called directly.
		const script = join(standalone, "server.js");
		await writeFile(script, `void import(${JSON.stringify(pathToFileURL(import.meta.filename).href)});`);
		const child = fork(script, [mode], {
			execPath: node, cwd: standalone, signal: t.signal,
			execArgv: ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href],
			env: {
				...env, LH_DSH_DEBUG: undefined, NODE_ENV: "production", LH_WINDOWS_PRIVATE_DSH_BETA: "1",
				LH_DESKTOP_SERVER: "1", LH_DESKTOP_API_SECRET: randomBytes(32).toString("hex"), HOSTNAME: loopback,
				LH_DATA_DIR: data, LH_AUTH_FILE: join(profile, "auth.json"), LH_DSH_RUNTIME_DIR: staged, LH_DSH_NODE: node,
				TSX_TSCONFIG_PATH: resolve(import.meta.dirname, "../../tsconfig.json"), DSH_HOME: dshHome,
				OPENROUTER_API_KEY: "synthetic-classroom-provider", HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
			},
			stdio: ["ignore", "ignore", "ignore", "ipc"],
		});
		trackChild(child);
		let port: number | undefined;
		let checkpoint = "spawn";
		let verified = false;
		child.on("message", (message: { channel?: string; op?: string; fixture?: string; port?: number; checkpoint?: string }) => {
			if (message.fixture === "listener") port = message.port;
			else if (message.channel === channel && message.op === "hello" && Number.isInteger(port)) {
				child.send({ channel, version: 1, op: "start", nonce: randomBytes(32).toString("hex"), host: loopback, port });
			} else if (message.fixture === "checkpoint") checkpoint = message.checkpoint ?? "unknown";
			else if (message.fixture === "final") {
				checkpoint = message.checkpoint ?? "unknown";
				verified = checkpoint === "verified";
				if (verified && child.connected) child.disconnect();
				else if (!verified) child.kill();
			}
		});
		const [exit, signal] = await once(child, "exit", { signal: AbortSignal.timeout(57_000) });
		assert.equal(verified, true, "Owned synthetic course stopped at: " + checkpoint);
		assert.deepEqual([exit, signal], [2, null], "the real owner-loss path retires the child");
		assert.equal(requests.length, 4, "one write, one 429, one retry, one final reply; no replay or native-reader inference");
		assert.ok(requests.every(req => req.model === model.model));
		assert.ok(requests[0]?.tools.some(tool => tool.function.name === "write"));
		assert.ok(requests[2]?.tools.some(tool => tool.function.name === "present"));
		assert.deepEqual(requests[1]?.messages, requests[2]?.messages, "the retry resumes the failed native step");
	});
}

async function ownedChild() {
	const probe = createServer((_req, res) => res.writeHead(404).end());
	let checkpoint = "listener";
	const reach = (stage: string) => {
		checkpoint = stage;
		process.send!({ fixture: "checkpoint", checkpoint });
	};
	try {
		await new Promise<void>(ready => probe.listen(0, loopback, ready));
		const address = probe.address();
		assert.ok(address && typeof address === "object");
		const origin = new URL(`http://${loopback}:${address.port}`);
		process.env.PORT = String(address.port);
		process.env.__NEXT_PRIVATE_ORIGIN = origin.origin;
		process.send!({ fixture: "listener", port: address.port });

		reach("owned-child");
		const { registerOwnedPrivateBeta } = await import("../../src/server/private-dsh-beta-instrumentation.ts");
		await registerOwnedPrivateBeta();
		await proveCourse(origin, reach);
		checkpoint = "verified";
	} catch {
		// Internal exceptions may contain a synthetic token or file path.
		// Report only the fixed phase, never details or raw responses.
	} finally {
		probe.close();
		if (process.connected) process.send!({ fixture: "final", checkpoint });
	}
}

async function proveCourse(origin: URL, reach: (stage: string) => void) {
	const { POST: create } = await import("../../app/api/chats/route.ts");
	const { POST: send } = await import("../../app/api/chat/route.ts");
	const { GET: stream } = await import("../../app/api/chats/[id]/stream/route.ts");
	const { GET: load } = await import("../../app/api/chats/[id]/route.ts");
	const { stores: { chatStore, settingsStore } } = await import("../../src/server/stores.ts");
	const { readOwnedPrivateBetaDshDesktopEntry, readPrivateBetaDshDefault, shutdownDshRuntime } =
		await import("../../src/server/dsh-runtime.ts");
	function request(path: string, body?: unknown) {
		return new Request(new URL(path, origin), {
			...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
			headers: { host: origin.host, origin: origin.origin, "sec-fetch-site": "same-origin",
				"x-learnharness-desktop": process.env.LH_DESKTOP_API_SECRET! },
		});
	}
	const course = () => create(request("/api/chats", { title: "Synthetic addition lesson" }));
	try {
		reach("missing-native-model");
		assert.equal(settingsStore.readSettings(), null);
		const missing = await course();
		assert.equal(missing.status, 503);
		assert.equal((await missing.json() as { code?: string }).code, "dsh_native_settings_required");
		assert.equal(chatStore.listChats().length, 0, "configuration refusal is read-only");

		reach("native-bootstrap");
		const launch = await readOwnedPrivateBetaDshDesktopEntry(AbortSignal.timeout(5000));
		assert.ok(launch.origin !== origin.origin);
		const native = await nativeOwner(launch);
		reach("native-model-choice");
		// This is the same native command used by the Model Selection surface:
		// select an ordinary blank Session's model; the official controller
		// saves the default asynchronously. The setup Session never runs.
		const { sessionId: setupId } = await native.remote<{ sessionId: string }>("session/create", { request: {} });
		const { selected } = await native.remote<{ selected: typeof model }>("session/selectModel", { request: { sessionId: setupId, ...model } });
		assert.deepEqual(selected, model);
		const deadline = Date.now() + 4_000;
		for (;;) {
			const saved = await readPrivateBetaDshDefault();
			if (saved?.provider === model.provider && saved.model === model.model) break;
			assert.ok(Date.now() < deadline, "the official default must become durable without App Strong");
			await wait(20);
		}
		assert.equal(settingsStore.readSettings(), null);
		const created = await course();
		assert.equal(created.status, 200);
		const { id } = await created.json() as { id: string };
		assert.match(id, /^chat_[0-9a-z]+_[a-f0-9]{8}$/u);
		assert.notEqual(id, setupId);
		assert.deepEqual(chatStore.getChat(id)?.settings?.model, { provider: model.provider, id: model.model });
		const path = "/api/chats/" + id;
		const params = { params: Promise.resolve({ id }) };

		reach("one-classroom-turn");
		assert.equal((await send(request("/api/chat", {
			chatId: id, input: { type: "text", requestId, text: "Write one Markdown note about two pairs and present it." },
		}))).status, 200);
		const live = await stream(request(path + "/stream"), params);
		assert.equal(live.status, 200);
		const wire = await live.text();
		assert.ok(wire.endsWith("data: [DONE]\n\n") && !wire.includes('"type":"error"'));
		const record = chatStore.getChat(id);
		assert.ok(record);
		assert.equal(record.messages.filter(message => message.role === "user" && message.id === inputId).length, 1);
		assert.equal(record.messages.filter(message => message.role === "assistant" && text(message) === finalReply).length, 1);
		assert.equal(record.turns?.length, 1);
		const recordPath = join(process.env.LH_DATA_DIR!, "chats", id + ".json");
		const savedBytes = await readFile(recordPath);

		reach("owned-receipt");
		const loaded = await load(request(path), params);
		assert.equal(loaded.status, 200);
		const receipt = (await loaded.json() as { managedMarkdown: { id: string; name: string; view: string } | null }).managedMarkdown;
		assert.ok(receipt && /^[a-f0-9]{64}$/u.test(receipt.id));
		assert.deepEqual(Object.keys(receipt).sort(), ["id", "name", "view"]);
		assert.equal(receipt.name, basename);
		assert.equal(receipt.view, "managed-dsh");

		reach("native-session-list");
		const list = await native.remote<{ items: { sessionId: string }[] }>("session/list", { _request: {} });
		assert.equal(list.items.filter(row => row.sessionId === id).length, 1);
		reach("native-session-events");
		const history = await native.remote<{ records: { event: NativeEvent }[] }>("session/events", {
			request: { address: { kind: "session", sessionId: id }, maxMessages: 32 },
		});
		const events = history.records.map(record => record.event);
		const presentedPath = proveTurn(events, reach);
		reach("native-workspace-path");
		const expectedPath = join(process.env.LH_DATA_DIR!, "dsh", "workspace", basename);
		assert.equal(presentedPath === expectedPath, true);
		reach("official-sidebar-bytes");
		await native.preview(id, presentedPath);
		assert.ok((await readFile(recordPath)).equals(savedBytes), "observation does not rewrite the app turn");
		assert.equal(settingsStore.readSettings(), null);
		reach("native-cold-persistence");
		await shutdownDshRuntime();
		const durable = await storedNativeEvents(join(process.env.DSH_HOME!, "sessions"), id);
		assert.equal(proveTurn(durable, stage => reach("disk-" + stage)) === presentedPath, true);
	} finally {
		await shutdownDshRuntime();
	}
}

type NativeEvent = {
	type: string;
	seq: number;
	sourceEventSeqs?: number[];
	data: {
		turn?: number;
		step?: number;
		retryId?: string;
		retry?: number;
		mode?: string;
		provider?: string;
		failure?: { code?: string };
		source?: { learnharnessInputId?: string };
		reason?: { kind?: string };
		callId?: string;
		name?: string;
		files?: { path: string }[];
		meta?: { operation?: string; path?: string };
		message?: { isError?: boolean; content?: { type: string; text?: string }[] };
	};
};

/** Match only the exact fixture-owned course after its writer has closed. */
async function storedNativeEvents(root: string, id: string) {
	const candidates: string[] = [];
	for (const bucket of await readdir(root, { withFileTypes: true })) {
		if (!bucket.isDirectory()) continue;
		const directory = join(root, bucket.name, id);
		const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return [];
		});
		for (const entry of entries) if (entry.isFile() && /^session(?:\.v[1-9][0-9]*)?\.jsonl$/u.test(entry.name)) {
			candidates.push(join(directory, entry.name));
		}
	}
	assert.equal(candidates.length, 1);
	const [header, ...events] = (await readFile(candidates[0]!, "utf8")).trimEnd().split("\n")
		.map(line => JSON.parse(line) as NativeEvent & { id?: string });
	assert.ok(header?.type === "session" && header.id === id);
	return events;
}

function proveTurn(events: NativeEvent[], reach: (stage: string) => void) {
	reach("native-single-input");
	assert.equal(events.filter(event => event.type === "user/message" && event.data.source?.learnharnessInputId === inputId).length, 1);
	reach("native-single-retry");
	const retry = events.filter(event => event.type === "llm/retry" || event.type === "llm/retry-started");
	assert.equal(retry.length, 2);
	const [scheduled, picked] = retry;
	assert.ok(scheduled?.type === "llm/retry" && picked?.type === "llm/retry-started");
	assert.ok(scheduled.data.retryId && scheduled.data.turn !== undefined && scheduled.data.step !== undefined);
	assert.deepEqual([scheduled.data.provider, scheduled.data.mode, scheduled.data.failure?.code, scheduled.data.retry],
		[model.provider, "normal", "RATE_LIMIT", 1]);
	assert.deepEqual([picked.data.retryId, picked.data.turn, picked.data.step, picked.data.retry],
		[scheduled.data.retryId, scheduled.data.turn, scheduled.data.step, 1]);
	const turn = scheduled.data.turn;
	const one = (kind: string, predicate: (event: NativeEvent) => boolean) => {
		const hits = events.filter(event => event.type === kind && event.data.turn === turn && predicate(event));
		assert.equal(hits.length, 1, "one durable " + kind + " in the retried native turn");
		return hits[0]!;
	};
	reach("native-single-write-present");
	const write = one("tool/call", event => event.data.name === "write");
	const written = one("tool/result", event => event.sourceEventSeqs?.includes(write.seq) === true);
	const present = one("tool/call", event => event.data.name === "present");
	const published = one("deliverables/presented", event => event.data.callId === present.data.callId);
	const presented = one("tool/result", event => event.sourceEventSeqs?.includes(present.seq) === true);
	const completed = one("turn/end", event => event.data.reason?.kind === "completed");
	one("assistant/message", event => event.data.message?.content?.some(block => block.type === "text" && block.text === finalReply) === true);
	assert.equal(events.filter(event => event.type === "turn/end").length, 1);
	assert.ok(written.data.message?.isError !== true && presented.data.message?.isError !== true);
	assert.ok(written.data.meta?.operation === "create" && write.seq < written.seq && written.seq < scheduled.seq &&
		picked.seq < present.seq && present.seq < published.seq && presented.seq < completed.seq && published.seq < completed.seq);
	const files = published.data.files;
	assert.ok(files?.length === 1 && typeof files[0]?.path === "string" && files[0].path === written.data.meta.path);
	return files[0].path;
}

function text(message: LhMessage): string {
	return typeof message.content === "string" ? message.content
		: message.content.map(block => block.type === "text" ? block.text : "").join("");
}

async function nativeOwner(entry: PrivateBetaDshDesktopEntry) {
	const origin = new URL(entry.origin);
	assert.ok(origin.origin === entry.origin && origin.protocol === "http:" && origin.hostname === loopback && !!origin.port);
	const login = await fetch(entry.entryUrl, { redirect: "manual", signal: AbortSignal.timeout(5000) });
	assert.equal(login.status, 303);
	assert.equal(login.headers.get("location") === "./", true);
	assert.equal(login.headers.get("referrer-policy") === "no-referrer", true);
	const issued = login.headers.getSetCookie();
	assert.ok(issued.length === 1 && issued[0]?.startsWith("dsh-auth-"));
	const cookie = issued[0]!.split(";", 1)[0]!;
	await login.body?.cancel();
	const root = await fetch(new URL("/", origin), { redirect: "error", headers: { Cookie: cookie }, signal: AbortSignal.timeout(5000) });
	assert.ok(root.ok && root.headers.get("content-type")?.startsWith("text/html"));
	await root.body?.cancel();
	const require = createRequire(new URL("../../runtime/dsh/package.json", import.meta.url));
	const load = async (name: string) => import(pathToFileURL(require.resolve(name)).href);
	const { Context } = await load("@deepseek-ai/cordis");
	const { installConnection } = await load("@deepseek-ai/dsh-client-connection/client");
	const client = new Context();
	const permitted = new Set([
		"/api/session/create", "/api/session/selectModel", "/api/session/list", "/api/session/events",
		"/api/workspaceFiles/read", "/api/workspaceFiles/readBytes",
	]);
	installConnection(client, {
		location: { hostname: loopback }, interactions: "none",
		transport: {
			fetch(input: string, init: RequestInit) {
				const url = new URL(input, origin);
				assert.ok(init.method === "POST" && url.origin === origin.origin && permitted.has(url.pathname) &&
					!url.username && !url.password && !url.search && !url.hash);
				const headers = new Headers(init.headers);
				headers.set("Cookie", cookie);
				headers.set("Origin", origin.origin);
				return fetch(url, { ...init, headers, redirect: "error" });
			},
		},
	});
	const connection = Reflect.get(client, "connection");
	async function remote<T>(endpoint: string, args: object, signal = AbortSignal.timeout(5000)): Promise<T> {
		const result = await connection.rpc.call("/api", endpoint, { args }, signal);
		assert.ok(result.ok, "the locked official RPC must accept this synthetic owner's action");
		return result.value as T;
	}
	async function preview(sessionId: string, path: string) {
		const { fileAddressFor } = await load("@deepseek-ai/dsh-util-workspace-path");
		const { createReadPage, hostFileOf } = await load("@deepseek-ai/dsh-client-ui-sidebar-documentpreview/src/client/rpc.ts");
		const file = hostFileOf(fileAddressFor(sessionId, undefined, path));
		// The official resource address spells drive paths with URL slashes.
		const addressed = process.platform === "win32" ? path.replaceAll("\\", "/") : path;
		assert.ok(file.sessionId === sessionId && file.path === addressed);
		const readPage = createReadPage({
			workspaceFiles: {
				async read(workspaceFileScopeId: string, path: string, range: object, signal: AbortSignal) {
					return { ok: true, value: await remote("workspaceFiles/read", { workspaceFileScopeId, path, range }, signal) };
				},
			},
		});
		const page = await readPage(file.sessionId, file.path, 1, AbortSignal.timeout(5000));
		assert.ok(page.ok && page.value.eof && page.value.offset === 1 && page.value.text === worksheet.trimEnd()
			&& page.value.bytes === Buffer.byteLength(worksheet));
		const bytes = await remote<{ eof: boolean; offset: number; data: Uint8Array }>("workspaceFiles/readBytes", {
			workspaceFileScopeId: file.sessionId, path: file.path, options: { range: { length: 256 } },
		});
		assert.ok(bytes.eof && bytes.offset === 0 && bytes.data instanceof Uint8Array
			&& Buffer.from(bytes.data).equals(Buffer.from(worksheet)));
	}
	return { remote, preview };
}
