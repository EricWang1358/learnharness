import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { ChatRecord } from "../../src/core/contracts.ts";
import type { LhMessage } from "../../src/core/native-messages.ts";

type ToolCall = { name: string; input: object };
type Reply = { text: string; hold?: Promise<void> } | { call: ToolCall } | { status: 429 | 401 };
type ModelRequest = { model: string; messages: unknown[]; tools: { function: { name: string } }[] };
type WireEvent = { type: string; message?: LhMessage };
type Classroom = ReturnType<typeof import("../../src/server/dsh-classroom.ts").startClassroom>;
type NativeEvent = {
	type: string;
	data: {
		turn?: number;
		step?: number;
		retryId?: string;
		retry?: number;
		maxRetries?: number;
		mode?: string;
		provider?: string;
		source?: { learnharnessInputId?: string };
		message?: { id?: string; content?: { type: string; text?: string }[] };
		failure?: { code: string };
		reason?: { kind: string; error?: { code: string } };
		name?: string;
		callId?: string;
	};
};

const model = "fixture-tutor";
const provider = "classroom";
const key = "synthetic-local-fixture";
const desktop = "f".repeat(64);
const requestId = (id: string) => "msg_dsh_" + id;
const delayLimit = 15_000;

async function until(check: () => boolean, signal: AbortSignal, note: string) {
	const deadline = Date.now() + delayLimit;
	while (!check()) {
		assert.ok(Date.now() < deadline, note);
		await wait(10, undefined, { signal });
	}
}

function text(message?: LhMessage) {
	if (!message) return "";
	return typeof message.content === "string" ? message.content
		: message.content.map(block => block.type === "text" ? block.text : "").join("");
}

function wireEvents(body: string): WireEvent[] {
	assert.ok(body.endsWith("data: [DONE]\n\n"), "the real stream must settle");
	return body.split("\n").filter(line => line.startsWith("data: {"))
		.map(line => JSON.parse(line.slice(6)) as WireEvent);
}

async function nativeLog(home: string, id: string): Promise<NativeEvent[]> {
	assert.match(id, /^[a-zA-Z0-9_-]+$/);
	const root = join(home, "sessions");
	const matches: string[] = [];
	for (const item of await readdir(root, { withFileTypes: true })) {
		if (!item.isDirectory()) continue;
		const path = join(root, item.name, id);
		const leaves = await readdir(path, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		});
		for (const leaf of leaves) {
			if (leaf.isFile() && /^session(?:\.v[1-9][0-9]*)?\.jsonl$/.test(leaf.name)) matches.push(join(path, leaf.name));
		}
	}
	assert.equal(matches.length, 1, "one native log for this synthetic classroom");
	const [header, ...events] = (await readFile(matches[0]!, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
	assert.equal(header.type, "session");
	assert.equal(header.id, id);
	return events;
}

test("the locked DSH retry owner resumes a failed classroom step without replaying a committed plan or learner input", {
	timeout: 60_000,
}, async t => {
	const require = createRequire(new URL("../../runtime/dsh/package.json", import.meta.url));
	assert.equal(require("@deepseek-ai/dsh-llm-retry/package.json").version, "0.3.0-rc.1");
	const temp = await mkdtemp(join(tmpdir(), "lh-dsh-managed-retry-"));
	const data = join(temp, "app");
	const home = join(data, "dsh", "home");
	const auth = join(temp, "auth.json");
	const requests: ModelRequest[] = [];
	const unexpected: string[] = [];
	const replies: Reply[] = [];
	let shutdown: (() => Promise<void>) | undefined;
	const upstream = createServer(async (req, res) => {
		try {
			assert.equal(req.method, "POST");
			assert.equal(req.url, "/v1/chat/completions");
			assert.ok(req.headers.authorization === "Bearer " + key);
			const chunks: Buffer[] = [];
			let size = 0;
			for await (const chunk of req) {
				size += chunk.length;
				assert.ok(size <= 1_048_576);
				chunks.push(chunk);
			}
			requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as ModelRequest);
			const reply = replies.shift();
			assert.ok(reply, "unexpected extra model request");
			if ("status" in reply) {
				res.writeHead(reply.status, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: reply.status === 429 ? "Rate limited" : "Invalid API key" } }));
				return;
			}
			if ("hold" in reply) await reply.hold;
			const delta = "call" in reply ? {
				role: "assistant",
				tool_calls: [{
					index: 0, id: reply.call.name + "-fixture-call", type: "function",
					function: { name: reply.call.name, arguments: JSON.stringify(reply.call.input) },
				}],
			} : { role: "assistant", content: reply.text };
			const event = {
				id: "synthetic-completion", object: "chat.completion.chunk", model,
				usage: { prompt_tokens: 32, completion_tokens: 9, total_tokens: 41 },
				choices: [{ index: 0, delta, finish_reason: "call" in reply ? "tool_calls" : "stop" }],
			};
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
		} catch (error) {
			unexpected.push(error instanceof Error ? error.message : "invalid synthetic provider request");
			if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
			res.end('{"error":{"message":"Invalid synthetic request"}}');
		}
	});
	const previous = new Map<string, string | undefined>();
	t.after(async () => {
		try {
			await shutdown?.();
		} finally {
			upstream.close();
			upstream.closeAllConnections();
			for (const [name, old] of previous) {
				if (old === undefined) delete process.env[name];
				else process.env[name] = old;
			}
			await rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
		}
	});
	upstream.listen(0, "127.0.0.1");
	await once(upstream, "listening");
	const address = upstream.address();
	assert.ok(address && typeof address === "object");
	await mkdir(home, { recursive: true, mode: 0o700 });
	await writeFile(auth, "{}", { mode: 0o600 });
	// Only this synthetic home is read. Leave the official executor mounted;
	// its provider policy controls the native retry, not this fixture or the app.
	await writeFile(join(home, "cordis.patch.yml"), `
- id: session-title-llm
  disabled: true
- id: session-log-deepseek
  disabled: true
- id: session-telemetry-otel
  disabled: true
- id: llm-deepseek
  disabled: true
- id: llm-deepseek-account
  disabled: true
- id: session-persistence-jsonl
  config:
    root: ${JSON.stringify(join(home, "sessions"))}
    compression: none
- insert:
    - id: local-retry-fixture
      name: '@deepseek-ai/dsh-llm-pi-ai/provider'
      config:
        provider: ${provider}
        api: openai-completions
        apiKeyEnv: OPENROUTER_API_KEY
        baseURL: http://127.0.0.1:${address.port}/v1
        models:
          - id: ${model}
        retryPolicy:
          mode: normal
          maxRetries: 1
          backoff: { initialDelayMs: 10, maxDelayMs: 10, jitterRatio: 0 }
`, { mode: 0o600 });
	for (const [name, value] of Object.entries({
		LH_DATA_DIR: data, LH_AUTH_FILE: auth, LH_DESKTOP_API_SECRET: desktop,
		LH_DSH_RUNTIME_DIR: resolve(import.meta.dirname, "../../runtime/dsh"), LH_DSH_NODE: process.execPath,
		LH_DESKTOP_SERVER: "1", LH_TAURI_SERVICE_BRIDGE: "1", NODE_ENV: "test",
		HOME: temp, USERPROFILE: temp, APPDATA: temp, LOCALAPPDATA: temp,
		DSH_AGENTS_HOME: undefined, DSH_TELEMETRY_DISABLED: "1",
		OPENROUTER_API_KEY: key, OPENCODE_API_KEY: undefined, LH_DSH_DEBUG: undefined,
	})) {
		previous.set(name, process.env[name]);
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}

	const { POST: create } = await import("../../app/api/chats/route.ts");
	const { POST } = await import("../../app/api/chat/route.ts");
	const { GET: getStream } = await import("../../app/api/chats/[id]/stream/route.ts");
	const { stores: { chatStore, settingsStore } } = await import("../../src/server/stores.ts");
	const { isTurnRunning } = await import("../../src/server/turn-liveness.ts");
	const { pendingQuestionOf, hasProbeDone } = await import("../../src/core/native-messages.ts");
	shutdown = (await import("../../src/server/dsh-runtime.ts")).shutdownDshRuntime;
	settingsStore.writeSettings({ version: 1, models: { strong: { model: { provider, id: model }, thinkingLevel: "off" } } });

	function request(path: string, body?: unknown, view = "first-view") {
		return new Request("http://localhost" + path, {
			...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
			headers: { "x-learnharness-desktop": desktop, "x-lh-view": view },
		});
	}
	async function newCourse() {
		const response = await create(request("/api/chats", { title: "Synthetic arithmetic lesson" }));
		assert.equal(response.status, 200, await response.clone().text());
		return (await response.json() as { id: string }).id;
	}
	const saved = (id: string): ChatRecord => chatStore.getChat(id)!;
	const post = (id: string, text: string, requestId: string, view?: string) =>
		POST(request("/api/chat", { chatId: id, input: { type: "text", text, requestId } }, view));
	const stream = (id: string, view?: string) =>
		getStream(request("/api/chats/" + id + "/stream", undefined, view), { params: Promise.resolve({ id }) });
	async function acknowledged(response: Response) {
		assert.equal(response.status, 200, await response.clone().text());
		assert.equal(response.headers.get("x-lh-fork"), null);
		assert.deepEqual(await response.json(), { ok: true });
	}
	async function attach(id: string, view?: string) {
		return wireEvents(await (await stream(id, view)).text());
	}
	const requested = (events: NativeEvent[], id: string) => events.filter(event =>
		event.type === "user/message" && event.data.source?.learnharnessInputId === requestId(id));
	const retries = (events: NativeEvent[]) => events.filter(event =>
		event.type === "llm/retry" || event.type === "llm/retry-started");

	await t.test("recover a 429 in native DSH, without repeating a completed teaching-tool step", async t => {
		const id = await newCourse();
		const setupReply = "Ready for the next arithmetic question.";
		replies.push(
			{ call: { name: "probe_done", input: { assessment: { strands: [{ strand: "Counting", assessment: "Ready for addition." }] } } } },
			{ text: setupReply },
		);
		await acknowledged(await post(id, "Start the arithmetic lesson.", "seed-teacher"));
		await until(() => !isTurnRunning(id) && saved(id).messages.some(message => text(message) === setupReply),
			t.signal, "the normal probe-to-teacher delivery must complete");
		assert.ok(hasProbeDone(saved(id).messages));
		assert.equal(requests.length, 2);
		assert.equal(replies.length, 0);
		const before = saved(id);
		const previousLog = await nativeLog(home, id);
		const writes = t.mock.method(chatStore, "saveTree");
		// Observe the real IPC call and receipt without substituting an owner
		// or introducing an application-level retry.
		const runtime = (globalThis as typeof globalThis & {
			__lhDshRuntime?: { classroom: Classroom };
		}).__lhDshRuntime;
		assert.ok(runtime);
		const prompts = t.mock.method(runtime.classroom, "prompt");
		const finalReply = "Our new plan starts with counting and then addition.";
		const body = "Put counting before addition.";
		const operation = "plan-with-transient-provider-failure";
		let release!: () => void;
		const hold = new Promise<void>(resolve => { release = resolve; });
		replies.push(
			{ call: { name: "plan_init", input: { mermaid: "graph TD\ncount[Counting] --> add[Addition]" } } },
			{ status: 429 },
			{ text: finalReply, hold },
		);
		try {
			await acknowledged(await post(id, body, operation));
			const original = await stream(id);
			assert.ok(original.body);
			await until(() => requests.length >= 5, t.signal, "native retry did not reach the provider");
			assert.ok(isTurnRunning(id));
			assert.equal(writes.mock.callCount(), 1, "the plan was already durable before the retry");
			assert.deepEqual(saved(id).tree?.nodes.map(node => node.id), ["count", "add"]);
			assert.deepEqual(requests[3]!.messages, requests[4]!.messages, "retry reconstructs the failed step's same history");
			await original.body.cancel();
			await acknowledged(await post(id, body, operation, "reattached-view"));
			const reattached = await stream(id, "reattached-view");
			release();
			const events = wireEvents(await reattached.text());
			assert.equal(events.filter(event => event.type === "error").length, 0);
			assert.equal(events.filter(event => event.type === "agent_end").length, 1);
			assert.deepEqual(events.filter(event => event.type === "message_end")
				.map(event => text(event.message)).filter(Boolean), [finalReply]);
		} finally {
			release();
		}
		const after = saved(id);
		assert.equal(writes.mock.callCount(), 1);
		assert.equal(prompts.mock.callCount(), 1, "only one classroom prompt crossed IPC");
		const result = await prompts.mock.calls[0]?.result;
		assert.deepEqual(result?.receipt, { inputId: requestId(operation) });
		assert.equal(result?.text, finalReply);
		assert.ok(requests[2]?.tools.some(tool => tool.function.name === "plan_init"));
		assert.equal(after.messages.filter(message => message.id === requestId(operation)).length, 1);
		assert.equal(after.messages.filter(message => message.role === "toolResult" && message.toolName === "plan_init").length, 1);
		assert.equal(after.messages.filter(message => message.role === "assistant" && text(message) === finalReply).length, 1);
		assert.equal((after.turns?.length ?? 0) - (before.turns?.length ?? 0), 1);
		const native = (await nativeLog(home, id)).slice(previousLog.length);
		assert.equal(requested(native, operation).length, 1);
		const [scheduled, started] = retries(native);
		assert.equal(retries(native).length, 2);
		assert.equal(scheduled?.type, "llm/retry");
		assert.equal(started?.type, "llm/retry-started");
		assert.equal(scheduled.data.provider, provider);
		assert.equal(scheduled.data.mode, "normal");
		assert.equal(scheduled.data.failure?.code, "RATE_LIMIT");
		assert.equal(scheduled.data.retry, 1);
		assert.equal(scheduled.data.maxRetries, 1);
		assert.ok(scheduled.data.retryId);
		assert.deepEqual([started.data.retryId, started.data.turn, started.data.step, started.data.retry],
			[scheduled.data.retryId, scheduled.data.turn, scheduled.data.step, 1]);
		const ends = native.filter(event => event.type === "turn/end");
		assert.deepEqual(ends.map(event => [event.data.turn, event.data.reason?.kind]), [[scheduled.data.turn, "completed"]]);
		const commits = native.filter(event => event.type === "tool/call" && event.data.name === "plan_init");
		assert.equal(commits.length, 1);
		assert.ok(native.indexOf(commits[0]!) < native.indexOf(scheduled));
		assert.equal(native.filter(event => event.type === "assistant/message" &&
			event.data.message?.content?.some(block => block.type === "text" && block.text === finalReply)).length, 1);

		await acknowledged(await post(id, body, operation, "late-view"));
		assert.deepEqual((await attach(id, "late-view")).map(event => event.type), ["turn-settled"]);
		assert.deepEqual(saved(id), after);
		assert.equal(requests.length, 5, "three provider attempts for this turn, no new app replay");
		assert.equal(prompts.mock.callCount(), 1);
		assert.equal(replies.length, 0);
	});

	await t.test("a learner-owned pending question is not recovery work", async t => {
		const id = await newCourse();
		const body = "Ask me about counting.";
		const operation = "pending-probe";
		const before = requests.length;
		replies.push({ call: { name: "probe", input: {
			question: "How many in a pair?", explanation: "A pair contains two items.",
			options: JSON.stringify([{ value: "one", label: "1" }, { value: "two", label: "2" }]), correctAnswer: "two",
		} } });
		await acknowledged(await post(id, body, operation));
		await until(() => !isTurnRunning(id), t.signal, "pending question turn did not settle");
		const record = saved(id);
		assert.equal(pendingQuestionOf(record.messages)?.tool, "probe");
		await acknowledged(await post(id, body, operation, "question-reattach"));
		assert.deepEqual((await attach(id, "question-reattach")).map(event => event.type), ["turn-settled"]);
		assert.equal((await post(id, "Skip the approval.", "new-input-while-pending")).status, 409);
		assert.deepEqual(saved(id), record);
		assert.equal(requests.length - before, 1);
		const native = await nativeLog(home, id);
		assert.equal(requested(native, operation).length, 1);
		assert.deepEqual(retries(native), []);
	});

	await t.test("permanent authentication failure settles once and does not retry", async t => {
		const id = await newCourse();
		const body = "Explain a number.";
		const operation = "permanent-auth-error";
		const before = requests.length;
		replies.push({ status: 401 });
		await acknowledged(await post(id, body, operation));
		await until(() => !isTurnRunning(id), t.signal, "permanent provider error did not settle");
		assert.deepEqual((await attach(id)).map(event => event.type), ["error", "turn-settled"]);
		const record = saved(id);
		assert.ok(!record.messages.some(message => message.role === "assistant"));
		await acknowledged(await post(id, body, operation, "error-reattach"));
		assert.deepEqual(saved(id), record);
		assert.equal(requests.length - before, 1);
		const native = await nativeLog(home, id);
		assert.equal(requested(native, operation).length, 1);
		assert.deepEqual(native.filter(event => event.type === "turn/end").map(event =>
			[event.data.reason?.kind, event.data.reason?.error?.code]), [["error", "AUTH"]]);
		assert.deepEqual(retries(native), []);
	});

	assert.ok(requests.every(request => request.model === model));
	assert.deepEqual(replies, []);
	assert.deepEqual(unexpected, []);
});
