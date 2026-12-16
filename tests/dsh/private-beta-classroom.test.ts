import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, readFile, rename as renameFile, symlink, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { createFauxCore, createProvider, fauxAssistantMessage, fauxText, type StreamFunction } from "@earendil-works/pi-ai";
import { DSH_RUNTIME_FILES } from "../../scripts/dsh-runtime-files.mjs";
import { gradedMessage, tutorFixture } from "./upstream.ts";

const childMode = "--private-beta-classroom-fixture";
const provider = "classroom";
const modelId = "tutor";

if (process.argv[2] === childMode) {
	await runChild();
	process.disconnect?.();
} else {
	test("private beta classroom only creates and runs its own ordinary DSH lesson", { timeout: 100_000 }, async t => {
		const { env, home, requests } = await tutorFixture(t, stage => {
			if (stage === 1) return 429;
			if (stage === 2) return [{
				question: "What is 2 + 2?", options: [{ value: "four", label: "Four" }, { value: "five", label: "Five" }],
				correctAnswer: "four", explanation: "Two pairs combine into four.",
			}];
			if (stage === 3) return "The first beta lesson is settled.";
			assert.fail("A duplicate or unsupported operation reached the model");
		});
		const profile = join(home, "LearnHarness DSH Beta");
		const data = join(profile, "data");
		const dsh = join(data, "dsh", "home");
		const runtime = join(home, "resources", "server", "dsh");
		const node = join(runtime, process.platform === "win32" ? "node.exe" : "node");
		for (const path of [dsh, runtime]) await mkdir(path, { recursive: true });
		await writeFile(join(profile, ".learnharness-dsh-private-beta-v1"), "windows-private-dsh-beta-v1\n", { flag: "wx", mode: 0o600 });
		const patch = await readFile(join(home, "cordis.patch.yml"), "utf-8");
		await writeFile(join(dsh, "cordis.patch.yml"), patch.replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY"));
		const source = resolve(import.meta.dirname, "../../runtime/dsh");
		for (const file of DSH_RUNTIME_FILES) await copyFile(join(source, file), join(runtime, file));
		await symlink(join(source, "node_modules"), join(runtime, "node_modules"), process.platform === "win32" ? "junction" : "dir");
		await copyFile(process.execPath, node);
		const origin = new URL("http://127.0.0.1:47653");
		const child = fork(import.meta.filename, [childMode], {
			cwd: home, execArgv: ["--import", new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url).href],
			env: {
				...env, NODE_ENV: "production", LH_WINDOWS_PRIVATE_DSH_BETA: "1",
				LH_DESKTOP_SERVER: "1", LH_DESKTOP_API_SECRET: randomBytes(32).toString("hex"),
				HOSTNAME: origin.hostname, PORT: origin.port, __NEXT_PRIVATE_ORIGIN: origin.origin,
				LH_DATA_DIR: data, LH_AUTH_FILE: join(profile, "auth.json"), TSX_TSCONFIG_PATH: resolve(import.meta.dirname, "../../tsconfig.json"),
				LH_DSH_RUNTIME_DIR: runtime, LH_DSH_NODE: node, OPENROUTER_API_KEY: "fixture-router",
				APPDATA: home, LOCALAPPDATA: home,
			},
			stdio: ["ignore", "ignore", "pipe", "ipc"], signal: t.signal,
		});
		let stderr = "";
		child.stderr!.on("data", chunk => { stderr += String(chunk).slice(0, Math.max(0, 8192 - stderr.length)); });
		let witness: unknown;
		child.on("message", message => { witness = message; });
		const [code] = await once(child, "close");
		assert.equal(code, 0, stderr);
		assert.deepEqual(witness, { beta: "owned-complete", piCalls: 0 });
		assert.equal(requests.length, 3);
		assert.ok(requests.every(request => request.model === modelId));
		assert.match(gradedMessage(requests[2]!.messages, 1), /four/i);
	});

	test("the proposed private beta route table has no retry-only, unscoped or plugin exception paths", async () => {
		const { privateDshBetaApiAllowed: allow } = await import("../../src/server/private-dsh-beta.ts");
		const base = "http://127.0.0.1:47653";
		const id = "chat_m1a_bbddeeff";
		for (const [method, path] of [
			["GET", "/api/chats"], ["POST", "/api/chats"], ["POST", "/api/chat"],
			["GET", "/api/chats/" + id], ["GET", "/api/chats/" + id + "?view=stats"], ["GET", "/api/chats/" + id + "/stream"],
		]) assert.equal(allow(new Request(base + path!, { method })), true, method + " " + path);
		for (const [method, path] of [
			["GET", "/api/chat"], ["POST", "/api/chats/" + id + "/stream"], ["HEAD", "/api/chats"],
			["GET", "/api/chats/" + id + "?view=stats&extra=1"], ["GET", "/api/chats/" + id + "/stream?extra"],
			["PUT", "/api/chats/" + id + "/settings"], ["DELETE", "/api/chats/" + id],
			["OPTIONS", "/api/plugins/pdf-reader/documents/markdown"], ["POST", "/api/plugins/pdf-reader/documents/markdown"],
			["GET", "/api/activity"], ["GET", "/api/jobs?chatId=" + id], ["GET", "/api/models"], ["GET", "/api/events"],
			["POST", "/api/chats/" + id + "/side-chats"], ["GET", "/api/legacy-archive"],
		]) assert.equal(allow(new Request(base + path!, { method })), false, method + " " + path);
	});
}

async function runChild() {
	assert.equal(process.connected, true);
	const { GET: list, POST: create } = await import("../../app/api/chats/route.ts");
	const { GET: load, PUT: rename } = await import("../../app/api/chats/[id]/route.ts");
	const { GET: stream } = await import("../../app/api/chats/[id]/stream/route.ts");
	const { POST: send } = await import("../../app/api/chat/route.ts");
	const { handleChatInput } = await import("../../src/server/chat-handler.ts");
	const { stores: { chatStore, settingsStore } } = await import("../../src/server/stores.ts");
	const { piModels } = await import("../../src/agent/models.ts");
	const { shutdownDshRuntime } = await import("../../src/server/dsh-runtime.ts");
	const { privateDshBetaOwnsCourse } = await import("../../src/server/private-dsh-beta.ts");
	const { privateDshBetaRequestAuthorized } = await import("../../src/server/desktop-access.ts");
	const { pendingQuestionOf } = await import("../../src/core/native-messages.ts");
	const { buildAnswer, questionDisplayOptions, resolveCorrect } = await import("../../src/core/question-core.ts");
	const { parseQuizInput } = await import("../../src/core/tool-parts.ts");

	const faux = createFauxCore({});
	const model = { ...faux.getModel(), provider, id: modelId };
	faux.setResponses([fauxAssistantMessage([fauxText("Only the Pi sentinel would say this.")])]);
	let piCalls = 0;
	const sentinel: StreamFunction = (route, context, options) => {
		piCalls++;
		return faux.streamSimple(route, context, options);
	};
	piModels().setProvider(createProvider({
		id: model.provider, models: [model],
		auth: { apiKey: { name: "offline sentinel", resolve: async () => ({ auth: {} }) } },
		api: { stream: sentinel, streamSimple: sentinel },
	}));
	settingsStore.writeSettings({ version: 1, models: { strong: { model: { provider, id: modelId } } } });
	const base = new URL(process.env.__NEXT_PRIVATE_ORIGIN!);
	const request = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST", trusted = true) =>
		new Request(new URL(path, base), {
			method,
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			headers: {
				"host": base.host, "origin": base.origin, "sec-fetch-site": "same-origin",
				"x-learnharness-desktop": trusted ? process.env.LH_DESKTOP_API_SECRET! : "0".repeat(64),
				"x-lh-view": "renderer-hint-is-not-fork-authority",
			},
		});
	const params = (id: string) => ({ params: Promise.resolve({ id }) });
	const text = { type: "text", text: "Show me a two-pair question", requestId: "beta-classroom-ordinary-1" } as const;
	const sendInput = (id: string, input: unknown = text) => send(request("/api/chat", { chatId: id, input }));
	const readRecord = (id: string) => load(request("/api/chats/" + id), params(id));
	const readStream = (id: string) => stream(request("/api/chats/" + id + "/stream"), params(id));
	const drain = async (id: string) => {
		const response = await readStream(id);
		assert.equal(response.status, 200);
		const wire = await response.text();
		assert.match(wire, /\[DONE\]/);
		assert.doesNotMatch(wire, /"type":"error"/);
	};
	try {
		assert.equal(privateDshBetaRequestAuthorized(request("/api/chats")), true, "real fork IPC and synthetic desktop HTTP capability");
		assert.equal((await create(request("/api/chats", { title: "Unauthenticated" }, "POST", false))).status, 403);
		assert.equal((await create(request("/api/chats", { title: "Practice", kind: "practice" }))).status, 400);
		assert.equal((await create(request("/api/chats", { title: "Seeded", graphContext: { propositions: [] } }))).status, 400);
		const legacy = chatStore.createChat("Unowned synthetic legacy");
		chatStore.saveMessages(legacy.id, [{ role: "user", id: "old-projection", timestamp: 1, content: "Old fixture", dshInput: true }]);
		const oldPath = join(process.env.LH_DATA_DIR!, "chats", legacy.id + ".json");
		const oldBytes = await readFile(oldPath);
		assert.equal((await sendInput(legacy.id)).status, 404);
		assert.equal((await readRecord(legacy.id)).status, 404);
		assert.equal((await readStream(legacy.id)).status, 404);
		assert.deepEqual((await list(request("/api/chats")).then(result => result.json())).chats, []);
		const created = await create(request("/api/chats", { title: "Private teaching" }));
		assert.equal(created.status, 200, await created.clone().text());
		const { id } = await created.json();
		const owned = chatStore.getChat(id)!;
		assert.equal(privateDshBetaOwnsCourse(owned), true);
		assert.equal(privateDshBetaOwnsCourse({ ...owned, createdAt: "2000-01-01T00:00:00.000Z" }), false);
		assert.deepEqual((await list(request("/api/chats")).then(result => result.json())).chats.map(({ id }: { id: string }) => id), [id]);
		assert.equal((await rename(request("/api/chats/" + id, { title: "Unsupported" }, "PUT"), params(id))).status, 403);
		assert.equal((await readRecord(id)).status, 200);
		assert.equal((await readStream(id)).status, 200);
		assert.equal((await sendInput(id, { type: "retry" })).status, 409);
		assert.equal((await sendInput(id, { type: "text", text: "No request identity" })).status, 400);
		assert.equal((await handleChatInput(id, text)).status, 403, "the internal path has no authenticated Beta request");
		const runtime = process.env.LH_DSH_RUNTIME_DIR!;
		const dataRoot = process.env.LH_DATA_DIR!;
		try {
			delete process.env.LH_DSH_RUNTIME_DIR;
			assert.equal((await sendInput(id)).status, 503);
			assert.equal((await create(request("/api/chats", { title: "Missing bundle" }))).status, 503);
			assert.deepEqual(chatStore.getChat(id), owned);
			process.env.LH_DSH_RUNTIME_DIR = runtime;
			const worker = join(runtime, "worker.ts");
			await renameFile(worker, worker + ".unavailable");
			try { assert.equal((await sendInput(id)).status, 503); }
			finally { await renameFile(worker + ".unavailable", worker); }
			const marker = resolve(dataRoot, "..", ".learnharness-dsh-private-beta-v1");
			await renameFile(marker, marker + ".unavailable");
			try {
				assert.equal((await sendInput(id)).status, 404);
				assert.equal((await create(request("/api/chats", { title: "Unverified profile" }))).status, 503);
			} finally { await renameFile(marker + ".unavailable", marker); }
			const chats = join(dataRoot, "chats");
			const stash = chats + ".held";
			await renameFile(chats, stash);
			try {
				await symlink(stash, chats, process.platform === "win32" ? "junction" : "dir");
				assert.equal((await readRecord(id)).status, 404);
				assert.equal((await create(request("/api/chats", { title: "Redirected store" }))).status, 503);
			} finally {
				await unlink(chats);
				await renameFile(stash, chats);
			}
			delete process.env.LH_DATA_DIR;
			assert.equal((await sendInput(id)).status, 404);
			assert.equal((await readStream(id)).status, 404);
		} finally {
			process.env.LH_DSH_RUNTIME_DIR = runtime;
			process.env.LH_DATA_DIR = dataRoot;
		}
		const accepted = await sendInput(id);
		assert.equal(accepted.status, 200, await accepted.clone().text());
		assert.equal(accepted.headers.get("x-lh-fork"), null);
		await drain(id);
		const before = chatStore.getChat(id)!.messages;
		const pending = pendingQuestionOf(before);
		assert.ok(pending && pending.tool === "probe");
		const quiz = parseQuizInput(pending.input);
		assert.ok(quiz);
		const { options, optionOrder } = questionDisplayOptions(quiz.options, "quiz", false, pending.toolCallId);
		const answer = buildAnswer({
			id: pending.toolCallId, kind: "quiz", mode: "single-select", options, optionOrder,
			question: quiz.question, createdAt: new Date().toISOString(),
			correctIndices: resolveCorrect(quiz.correctAnswer, options).indices,
		}, { values: ["four"] }, "probe");
		assert.ok(answer.correct);
		assert.equal((await sendInput(id)).status, 200, "same text request id is an acknowledgement, not a second native turn");
		assert.deepEqual(chatStore.getChat(id)!.messages, before);
		assert.equal((await sendInput(id, { ...text, text: "Changed payload" })).status, 400);
		const exact = {
			type: "answer", toolCallId: pending.toolCallId, answer,
			occurrence: { messageId: pending.messageId, contentIndex: pending.contentIndex, toolCallId: pending.toolCallId, toolName: pending.tool },
		};
		assert.equal((await sendInput(id, { ...exact, occurrence: { ...exact.occurrence, messageId: "another-course" } })).status, 409);
		const replied = await sendInput(id, exact);
		assert.equal(replied.status, 200, await replied.clone().text());
		await drain(id);
		assert.equal((await sendInput(id, exact)).status, 409);
		assert.equal((await sendInput(id, { type: "retry" })).status, 409);
		const after = await (await readRecord(id)).json();
		assert.equal(after.messages.filter((message: { role: string }) => message.role === "user").length, 1);
		assert.equal(after.messages.filter((message: { role: string }) => message.role === "toolResult").length, 1);
		assert.match(JSON.stringify(after.messages), /The first beta lesson is settled/);
		assert.equal(after.messages.at(-1)?.api, "dsh");
		assert.equal(piCalls, 0);
		assert.deepEqual(await readFile(oldPath), oldBytes);
		process.send!({ beta: "owned-complete", piCalls });
	} finally {
		piModels().deleteProvider(provider);
		await shutdownDshRuntime();
	}
}
