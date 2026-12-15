import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { startHost } from "./host.ts";

await writeFile("document.txt", "durable fixture");
const marker = process.env.LH_MANAGED_MARKER;
assert.ok(marker, "managed fixture requires a request marker");
const host = await startHost();
try {
	const route = { provider: "classroom", model: "tutor" };
	const request = (content: string) => ({
		...route, instructions: "Use the document", tools: [], maxTurns: 5,
		messages: [{ role: "user" as const, content, timestamp: Date.now() }],
	});
	let executions = 0;
	host.ctx.on("tools/execute", async (exec, next) => {
		if (exec.name === "read") executions++;
		return next();
	});
	const managed = (
		content: string,
		emit: Parameters<typeof host.managedAgent>[2]["emit"],
		signal = new AbortController().signal,
	) => host.managedAgent(request(content), route, { signal, waiting: new Map(), emit });
	function waitForAbort(signal: AbortSignal) {
		return new Promise<never>((_, reject) => {
			const abort = () => reject(signal.reason ?? new Error("Managed agent cancelled"));
			if (signal.aborted) return abort();
			signal.addEventListener("abort", abort, { once: true });
		});
	}
	function gate(release: Promise<void>, signal: AbortSignal) {
		return new Promise<void>((resolve, reject) => {
			const settle = (error?: unknown) => {
				signal.removeEventListener("abort", abort);
				if (error === undefined) resolve();
				else reject(error);
			};
			const abort = () => settle(signal.reason ?? new Error("Managed agent cancelled"));
			if (signal.aborted) return abort();
			signal.addEventListener("abort", abort, { once: true });
			void release.then(() => settle(), error => settle(error));
		});
	}

	await assert.rejects(managed("Fail assistant", async event => {
		if (event.kind !== "assistant") return;
		// Force a scheduling boundary between publication and failed persistence.
		await new Promise(resolve => setImmediate(resolve));
		throw new Error("Persistence refused");
	}), /Persistence refused/);
	assert.equal(executions, 0, "no native tool may run before the assistant is committed");

	let failedResults = 0;
	await assert.rejects(managed("Fail tool result", async event => {
		if (event.kind !== "tool-result") return;
		failedResults++;
		throw new Error("Tool result persistence refused");
	}), /Tool result persistence refused/);
	assert.equal(executions, 1);
	assert.equal(failedResults, 1);

	const assistantRelease = Promise.withResolvers<void>();
	const assistantHeld = Promise.withResolvers<void>();
	const resultRelease = Promise.withResolvers<void>();
	const resultHeld = Promise.withResolvers<void>();
	const events: string[] = [];
	let firstAssistant = true;
	let firstResult = true;
	const ordered = managed("Wait for acknowledgements", async event => {
		events.push(event.kind);
		if (event.kind === "assistant" && firstAssistant) {
			firstAssistant = false;
			assistantHeld.resolve();
			await gate(assistantRelease.promise, new AbortController().signal);
		} else if (event.kind === "tool-result" && firstResult) {
			firstResult = false;
			assert.equal(event.message.toolName, "read");
			resultHeld.resolve();
			await gate(resultRelease.promise, new AbortController().signal);
		}
	});
	await assistantHeld.promise;
	await delay(250);
	assert.equal(executions, 1, "the native tool must wait for the assistant acknowledgement");
	assert.equal(existsSync(marker), false, "the next model step must wait for the assistant acknowledgement");
	assistantRelease.resolve();
	await resultHeld.promise;
	assert.equal(executions, 2);
	await delay(250);
	assert.equal(existsSync(marker), false, "the next model step must wait for the tool-result acknowledgement");
	resultRelease.resolve();
	await ordered;
	assert.equal(executions, 3);
	assert.equal(existsSync(marker), true);
	assert.deepEqual(events, ["assistant", "tool-result", "assistant", "tool-result", "assistant"]);

	const cancelAssistant = new AbortController();
	const assistantHeldAgain = Promise.withResolvers<void>();
	const cancelledAssistant = managed("Cancel assistant acknowledgement", async event => {
		if (event.kind !== "assistant") return;
		assistantHeldAgain.resolve();
		await waitForAbort(cancelAssistant.signal);
	}, cancelAssistant.signal);
	await assistantHeldAgain.promise;
	assert.equal(executions, 3);
	cancelAssistant.abort();
	await assert.rejects(cancelledAssistant, /abort|cancel/i);
	await delay(100);
	assert.equal(executions, 3, "cancellation must not release a waiting native tool");

	const cancelResult = new AbortController();
	const resultHeldAgain = Promise.withResolvers<void>();
	const cancelledResult = managed("Cancel tool result acknowledgement", async event => {
		if (event.kind === "tool-result") {
			resultHeldAgain.resolve();
			await waitForAbort(cancelResult.signal);
		}
	}, cancelResult.signal);
	await resultHeldAgain.promise;
	assert.equal(executions, 4);
	cancelResult.abort();
	await assert.rejects(cancelledResult, /abort|cancel/i);
	await delay(100);
	assert.equal(executions, 4);
} finally {
	await host.close();
}
