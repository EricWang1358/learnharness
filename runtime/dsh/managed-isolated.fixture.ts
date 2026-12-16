import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import type { ManagedAgentToolResult } from "../../src/core/contracts/dsh-classroom.ts";
import { startHost } from "./host.ts";

await writeFile("document.txt", "native preset fixture");
const host = await startHost();
try {
	const route = { provider: "classroom", model: "tutor" };
	const events: string[] = [];
	const waiting = new Map<string, PromiseWithResolvers<ManagedAgentToolResult>>();
	const run = {
		signal: new AbortController().signal,
		waiting,
		async emit(event: Parameters<Parameters<typeof host.managedAgent>[2]["emit"]>[0]) {
			events.push(event.kind);
			if (event.kind !== "tool-start") return;
			const reply = waiting.get(event.callId);
			assert.ok(reply, "tool-start has a waiting reply");
			reply.resolve({ content: [{ type: "text", text: "isolated read result" }] });
		},
	};
	const usage = await host.managedAgent({
		...route,
		instructions: "Isolated subagent instructions",
		isolated: true,
		messages: [{ role: "user", content: "Read the needle", timestamp: Date.now() }],
		tools: [{
			name: "read",
			description: "Isolated fixture read",
			parameters: {
				type: "object",
				properties: { query: { type: "string" } },
				required: ["query"],
				additionalProperties: false,
			},
		}],
	}, route, run);
	assert.deepEqual(events, ["assistant", "tool-start", "tool-result", "assistant"]);
	assert.equal(usage.totalTokens, 82);
} finally {
	await host.close();
}
