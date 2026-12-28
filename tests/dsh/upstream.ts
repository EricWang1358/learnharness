import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

type Call = { name: string; input: object; id?: string };
type Delta = { reasoning_content?: string; content?: string; tool_calls?: { index: number; id?: string; type?: string; function: { name?: string; arguments: string } }[] };
type Response = 401 | 429 | { quota: true } | string | object[] | (Call & { text?: string; reasoning?: string }) | { calls: Call[]; text?: string } | { stream: AsyncIterable<Delta> } | undefined;

/** A DSH session reminder may follow the learner's answer on the provider wire. */
export function gradedMessage(messages: unknown[], expectedCount: number) {
	const grades = messages.map(message => JSON.stringify(message)).filter(text => text.includes("optionOrder"));
	assert.equal(grades.length, expectedCount);
	return grades.at(-1)!;
}

/** Direct DSH DeepSeek routes use the Messages protocol. Send thinking
 * and its signature on separate events, closing the block before any prose. */
async function serveMessages(res: ServerResponse, stream: AsyncIterable<Delta> | Delta[], calls: Call[] = []) {
	const send = (type: string, data = {}) => {
		if (!res.destroyed) res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
	};
	send("message_start", { message: { id: "fixture", type: "message", role: "assistant", model: "deepseek-flash",
		content: [], usage: { input_tokens: 32, output_tokens: 0 } } });
	send("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "" } });
	let prose = false;
	for await (const fragment of stream) {
		if (res.destroyed) return;
		if (fragment.reasoning_content) {
			send("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: fragment.reasoning_content } });
		}
		if (fragment.content === undefined) continue;
		if (!prose) {
			send("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "fixture-signature" } });
			send("content_block_stop", { index: 0 });
			send("content_block_start", { index: 1, content_block: { type: "text", text: "" } });
			prose = true;
		}
		if (fragment.content) send("content_block_delta", { index: 1, delta: { type: "text_delta", text: fragment.content } });
	}
	if (!prose) send("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "fixture-signature" } });
	send("content_block_stop", { index: prose ? 1 : 0 });
	for (const [i, call] of calls.entries()) {
		const index = i + (prose ? 2 : 1);
		send("content_block_start", { index, content_block: { type: "tool_use", id: call.id ?? `tool-${index}`, name: call.name, input: {} } });
		send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) } });
		send("content_block_stop", { index });
	}
	send("message_delta", { delta: { stop_reason: calls.length ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 15 } });
	send("message_stop");
	res.end();
}

export function localDeepSeekPatch(endpoint: string) {
	const base = new URL("/anthropic", endpoint);
	assert.equal(base.hostname, "127.0.0.1");
	return "- id: llm-deepseek\n  config:\n    baseURL: " + base.href + "\n";
}

/** A private model endpoint. Undefined holds a request open for cancellation tests. */
export async function tutorFixture(t: TestContext, reply: (attempt: number, messages: unknown[]) => Response, stop?: () => Promise<void> | undefined) {
	const home = await mkdtemp(join(tmpdir(), "lh-dsh-"));
	const requests: {
		model: string;
		stream?: boolean;
		thinking?: { type: string };
		output_config?: { effort: string };
		reasoning_effort?: string;
		reasoning?: { effort?: string };
		messages: unknown[];
		tools: { function: { name: string; parameters: unknown } }[];
	}[] = [];
	const auth: string[] = [];
	const upstream = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req.setEncoding("utf8")) body += chunk;
		const request: typeof requests[number] = JSON.parse(body);
		requests.push(request);
		const bearer = req.headers.authorization;
		auth.push(bearer === "Bearer fixture-router" ? "router" : bearer === "Bearer fixture-go" ? "go" : "other");
		const response = reply(requests.length, request.messages);
		if (response === undefined) return;
		if (typeof response === "object" && "stream" in response) {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			if (req.url?.startsWith("/anthropic/v1/messages")) return serveMessages(res, response.stream);
			const chunk = (delta: object, finish_reason: string | null = null) => res.write("data: " + JSON.stringify({
				id: "test-stream", object: "chat.completion.chunk", model: "tutor",
				choices: [{ index: 0, delta, finish_reason }],
			}) + "\n\n");
			chunk({ role: "assistant" });
			let tools = false;
			for await (const fragment of response.stream) {
				if (res.destroyed) return;
				if (fragment.tool_calls?.length) tools = true;
				chunk(fragment);
			}
			chunk({}, tools ? "tool_calls" : "stop");
			res.end("data: [DONE]\n\n");
			return;
		}
		if (response === 401) {
			res.writeHead(401, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: "Invalid API key. private-provider-fixture sk-fake-sensitive", code: "invalid_api_key" } }));
			return;
		}
		if (response === 429) {
			res.writeHead(429, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: "Rate limited" } }));
			return;
		}
		if (typeof response === "object" && "quota" in response) {
			res.writeHead(429, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: "Quota exhausted", code: "insufficient_quota" } }));
			return;
		}
		const calls: Call[] = typeof response === "string" ? [] : Array.isArray(response)
			? response.map(input => ({ name: "probe", input })) : "calls" in response ? response.calls : [response];
		if (req.url?.startsWith("/anthropic/v1/messages")) {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			return serveMessages(res, [{ reasoning_content: "Local test", content: typeof response === "string" ? response : undefined }], calls);
		}
		const delta = typeof response === "string" ? { role: "assistant", content: response } : {
			role: "assistant", content: typeof response === "object" && !Array.isArray(response) ? response.text : undefined,
			reasoning_content: "reasoning" in response ? response.reasoning : undefined,
			tool_calls: calls.map(({ name, input, id }, index) => ({
				index, id: id ?? `${name}-${index + 1}`, type: "function",
				function: { name, arguments: JSON.stringify(input) },
			})),
		};
		const event = {
			id: "test", object: "chat.completion.chunk", model: "tutor",
			usage: { prompt_tokens: 32, completion_tokens: 9, total_tokens: 41 },
			choices: [{ index: 0, delta, finish_reason: calls.length ? "tool_calls" : "stop" }],
		};
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
	});
	const children = new Set<ChildProcess>();
	function trackChild(child: ChildProcess) {
		children.add(child);
		child.once("exit", () => children.delete(child));
	}
	t.after(async () => {
		try {
			await stop?.();
		} finally {
			upstream.close();
			upstream.closeAllConnections();
			// A later t.after hook runs too late to release a Windows cwd.
			// Retire only this fixture's own children before removing its tree.
			for (const child of children) {
				if (child.exitCode !== null || child.signalCode !== null || !child.pid) continue;
				const closed = once(child, "exit");
				const timer = setTimeout(() => child.kill(), 3000);
				try {
					if (child.connected) child.disconnect();
					else child.kill();
					await closed;
				} finally { clearTimeout(timer); }
			}
			await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
		}
	});
	upstream.listen(0, "127.0.0.1");
	await once(upstream, "listening");
	const address = upstream.address();
	assert.ok(address && typeof address === "object");
	await writeFile(join(home, "cordis.patch.yml"), `
- id: session-title-llm
  disabled: true
- insert:
    - id: tutor-test
      name: '@deepseek-ai/dsh-llm-pi-ai/provider'
      config:
        provider: classroom
        api: openai-completions
        apiKeyEnv: TEST_MODEL_KEY
        baseURL: http://127.0.0.1:${address.port}/v1
        models:
          - id: tutor
`);
	const env: NodeJS.ProcessEnv = {
		LH_DSH_DEBUG: process.env.LH_DSH_DEBUG, NODE_ENV: "test", DSH_HOME: home, DSH_TELEMETRY_DISABLED: "1", TEST_MODEL_KEY: "local-fixture",
		HOME: home, USERPROFILE: home, PATH: process.env.PATH,
		SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir(),
	};
	return { home, env, requests, auth, trackChild, endpoint: `http://127.0.0.1:${address.port}/v1` };
}
