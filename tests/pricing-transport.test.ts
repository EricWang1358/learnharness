import assert from "node:assert/strict";
import test, { after } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChatRecord, TurnUsage } from "../src/core/contracts.ts";
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-pricing-transport-"));
process.env.LH_DATA_DIR = scratch;
process.env.LH_AUTH_FILE = path.join(scratch, "empty-auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}", { mode: 0o600 });
const { chatStore } = await import("../src/store/chats.ts");
const { GET } = await import("../app/api/chats/[id]/route.ts");
const { sessionCost } = await import("../src/server/pricing.ts");
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

test("chat GET supplies derived Pi costs without persisting dollars or changing native history", async () => {
	const record = chatStore.createChat("price projection fixture");
	chatStore.saveMessages(record.id, [{ id: "fixture-input", role: "user", content: "synthetic", timestamp: 1 }]);
	const step = { inputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 70_000, cacheWriteTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 500 };
	for (const [id, model] of [["api", "openrouter:openai/gpt-6.1-sol"], ["plan", "chatgpt:fixture"], ["unknown", "missing:fixture"]]) {
		chatStore.appendTurnUsage(record.id, { id: id!, model: model!, messageId: "fixture-input", at: "fixture", steps: [step] });
	}
	const file = path.join(scratch, "chats", `${record.id}.json`);
	const before = fs.readFileSync(file, "utf8");
	const response = await GET(new Request(`http://localhost/api/chats/${record.id}`), { params: Promise.resolve({ id: record.id }) });
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.deepEqual(body.messages, chatStore.getChat(record.id)!.messages);
	assert.deepEqual(body.pricing, sessionCost(chatStore.getChat(record.id)!));
	assert.equal(body.pricing.cost, 0.037);
	assert.equal(body.pricing.subscription, 1);
	assert.equal(body.pricing.unpriced, 1);
	assert.deepEqual(body.pricing.turnCosts, { api: 0.037, plan: null, unknown: null });

	const stats = await GET(new Request(`http://localhost/api/chats/${record.id}?view=stats`), { params: Promise.resolve({ id: record.id }) });
	assert.equal(stats.status, 200);
	assert.deepEqual(await stats.json(), { turns: body.turns, pricing: body.pricing }, "the stats-only response must not contain transcript data");
	assert.equal(fs.readFileSync(file, "utf8"), before, "read-time estimates must never rewrite the usage log");
});

test("historical DSH turns use one unambiguous tariff per call; missing, conflicting and non-DSH routes stay unpriced", () => {
	const turns: TurnUsage[] = ["gpt-6.3-astra", "gpt-4o", "gpt-6.3-astra-unlisted", "gpt-6.3-astra", "gpt-6.3-astra"].map((id, i) =>
		({ id: "turn" + i, messageId: "m" + i, model: "custom-route:" + id, at: "fixture", steps: [
			{ inputTokens: 1000, outputTokens: 500, cacheReadTokens: 10000, cacheWriteTokens: undefined, reasoningTokens: undefined },
			{ inputTokens: 300000, outputTokens: 1000, cacheReadTokens: 1000, cacheWriteTokens: undefined, reasoningTokens: undefined },
		] }));
	turns[4]!.steps[0]!.inputTokens = undefined;
	const messages = turns.map((t, i) => ({ id: t.messageId, role: "assistant", api: i === 3 ? "other" : "dsh" })) as ChatRecord["messages"];
	const before = JSON.stringify({ turns, messages });
	const projected = sessionCost({ turns, messages });
	assert.deepEqual(projected.referenceTurns, ["turn0"]);
	assert.equal(projected.unpriced, 4);
	assert.ok(Math.abs(projected.cost - (0.008 + 0.02 + 0.004 + 4.8 + 0.06 + 0.0008)) < 1e-9);
	assert.equal(projected.turnCosts.turn0, projected.cost);
	assert.deepEqual(Object.values(projected.turnCosts).slice(1), [null, null, null, null]);
	assert.equal(sessionCost({ turns }).unpriced, turns.length);
	assert.equal(JSON.stringify({ turns, messages }), before);
});

test("a stats-only read preserves the missing-session contract", async () => {
	const id = "missing-session";
	const response = await GET(new Request(`http://localhost/api/chats/${id}?view=stats`), { params: Promise.resolve({ id }) });
	assert.equal(response.status, 404);
	assert.deepEqual(await response.json(), { error: "Not found" });
});
