import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

// This fake provider serves only an inert exercise to the isolated app. It
// neither dials an external service nor records/transmits provider bodies.
const address = "127.0.0.1";
const model = "tutor";
const prompt = "Write one Markdown note about two pairs and present it.";
const name = "addition-notes.md";
const markdown = "# Addition notes\n\nTwo pairs make four.\n";
const answer = "Two pairs make four. The notes are in the presented Markdown.";
const maxBody = 256 * 1024;
const schedule = [200, 429, 200, 200];
const allowedRoute = "/v1/chat/completions";

function userPromptIsPresent(messages) {
	return messages.some(message => message?.role === "user" && (message.content === prompt ||
		(Array.isArray(message.content) && message.content.some(part => part?.type === "text" && part.text === prompt))));
}

function modelToolsContain(tools, name) {
	return Array.isArray(tools) && tools.some(tool => tool?.type === "function" && tool.function?.name === name);
}

function successfulSse(index) {
	const isWrite = index === 0;
	const tool = isWrite ? "write" : "present";
	const args = isWrite ? { file_path: name, content: markdown } : { files: [{ path: name }] };
	const call = index !== 3 ? {
		tool_calls: [{ index: 0, id: "worksheet-" + tool, type: "function", function: { name: tool, arguments: JSON.stringify(args) } }],
	} : { content: answer };
	return "data: " + JSON.stringify({
		id: "synthetic-worksheet", object: "chat.completion.chunk", model,
		usage: { prompt_tokens: 32, completion_tokens: 9, total_tokens: 41 },
		choices: [{ index: 0, delta: { role: "assistant", ...call }, finish_reason: index === 3 ? "stop" : "tool_calls" }],
	}) + "\n\ndata: [DONE]\n\n";
}

/** Not a model account. Never print the ephemeral bearer, URL, inputs,
 * request digests, or request IDs in job output. The trusted supervisor
 * supplies the endpoint and fake value through the native DSH settings UI.
 * The transcript below is for in-process comparison, not a shareable log.
 */
export async function startPrivateBetaRunnerProvider() {
	const syntheticKey = "lh-local-" + randomBytes(18).toString("hex");
	const attempts = [];
	let busy = false, stopped = false, refused = 0, port;
	const server = createServer({ requestTimeout: 8_000, headersTimeout: 8_000, keepAliveTimeout: 3_000, maxHeaderSize: 8192 });
	server.maxRequestsPerSocket = 8;
	const stopRequest = (req, res, code = 422) => {
		refused = Math.min(refused + 1, Number.MAX_SAFE_INTEGER);
		if (!res.headersSent && !res.destroyed) res.writeHead(code, { Connection: "close", "Content-Type": "application/json" })
			.end('{"error":{"message":"Synthetic provider request refused"}}');
		// Do not keep consuming an unbounded request after refusal.
		req.socket.destroySoon();
	};
	server.on("clientError", (_error, socket) => {
		refused = Math.min(refused + 1, Number.MAX_SAFE_INTEGER);
		socket.destroy();
	});
	server.on("request", (req, res) => {
		if (stopped || busy || req.method !== "POST" || req.url !== allowedRoute || req.headers.host !== address + ":" + port ||
			req.socket.remoteAddress !== address || req.headers.authorization !== "Bearer " + syntheticKey ||
			!/^application\/json(?:\s*;.*)?$/iu.test(req.headers["content-type"] ?? "") || attempts.length === schedule.length) {
			stopRequest(req, res, 403);
			return;
		}
		busy = true;
		void (async () => {
			const chunks = [];
			let length = 0;
			for await (const chunk of req) {
				length += chunk.length;
				if (length > maxBody) { stopRequest(req, res, 413); return; }
				chunks.push(chunk);
			}
			const request = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length)));
			const index = attempts.length;
			const status = schedule[index];
			// A production session title/telemetry/helper request is not
			// inferred from order or hidden by this model. It fails the run
			// until its separate, authenticated event contract is reviewed.
			if (stopped || request?.model !== model || request.stream !== true || !Array.isArray(request.messages) ||
				!userPromptIsPresent(request.messages) || (index === 0 && !modelToolsContain(request.tools, "write")) ||
				(index > 0 && index < 3 && !modelToolsContain(request.tools, "present"))) {
				stopRequest(req, res);
				return;
			}
			const messagesDigest = createHash("sha256").update(JSON.stringify(request.messages)).digest("hex");
			if (index === 2 && attempts[1]?.messagesDigest !== messagesDigest) {
				stopRequest(req, res);
				return;
			}
			attempts.push(Object.freeze({ status, model, messagesDigest }));
			if (status === 429) {
				res.writeHead(429, { "Content-Type": "application/json" }).end('{"error":{"message":"Rate limited"}}');
			} else {
				res.writeHead(200, { "Content-Type": "text/event-stream" }).end(successfulSse(index));
			}
		})().catch(() => stopRequest(req, res)).finally(() => { busy = false; });
	});
	const ready = once(server, "listening");
	server.listen({ host: address, port: 0, exclusive: true });
	try { await ready; }
	catch { server.close(); throw new Error("STOP_SYNTHETIC_PROVIDER_UNAVAILABLE"); }
	const endpoint = server.address();
	if (typeof endpoint !== "object" || endpoint?.address !== address || endpoint.family !== "IPv4" || endpoint.port < 1024) {
		server.close();
		throw new Error("STOP_SYNTHETIC_PROVIDER_BINDING");
	}
	port = endpoint.port;
	return Object.freeze({
		baseURL: `http://${address}:${port}/v1`, syntheticKey, model,
		observations() { return Object.freeze([...attempts]); },
		assertOnlyScheduled() {
			if (busy || refused !== 0 || attempts.length !== schedule.length) throw new Error("STOP_SYNTHETIC_PROVIDER_UNPROVED");
		},
		async close() {
			if (stopped) return;
			stopped = true;
			await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
		},
	});
}
