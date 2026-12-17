import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ChatRecord } from "../src/core/contracts/chat.ts";

// Even initial store initialization must not inspect a real learner profile.
// All route cleanup operations below use only in-memory stand-ins.
process.env.LH_DATA_DIR = mkdtempSync(join(tmpdir(), "lh-session-delete-result-"));
const { stores } = await import("../src/server/stores.ts");
const { DELETE } = await import("../app/api/chats/[id]/route.ts");

for (const mode of ["preserve-graph", "delete-nodes"] as const) {
	test(`session deletion reports an unremoved transcript and supports retry (${mode})`, async t => {
		const id = "chat_delete_result_fixture";
		const room: ChatRecord = {
			id, title: "Synthetic session", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", messages: [],
		};
		let present = true;
		let removable = false;
		const calls: string[] = [];
		t.mock.method(stores.chatStore, "getChat", (chatId: string) => chatId === id && present ? room : null);
		t.mock.method(stores.chatStore, "deleteChat", (chatId: string) => {
			assert.equal(chatId, id);
			calls.push("record");
			if (!removable) return false;
			present = false;
			return true;
		});
		t.mock.method(stores.jobStore, "listJobs", () => []);
		t.mock.method(stores.jobStore, "deleteJobsForChat", (chatId: string) => {
			assert.equal(chatId, id);
			calls.push("jobs");
			return 0;
		});
		t.mock.method(stores.graphStore, "readCoverage", () => { calls.push("graph"); return []; });
		t.mock.method(stores.graphStore, "readCheckpoints", () => []);
		t.mock.method(stores.graphStore, "readNodes", () => []);
		t.mock.method(stores.graphStore, "readChains", () => []);
		t.mock.method(stores.graphStore, "rewriteLedgers", () => assert.fail("No physical ledgers"));

		const remove = () => DELETE(new Request(`http://fixture.test/api/chats/${id}?mode=${mode}`, { method: "DELETE" }), { params: Promise.resolve({ id }) });
		const failed = await remove();
		assert.equal(failed.status, 503);
		const error = await failed.json();
		assert.equal(error.code, "record_not_removed");
		assert.match(error.error, /cleanup may already have occurred/i);
		assert.equal(present, true);
		assert.deepEqual(calls, ["graph", "graph", "jobs", "record"]);

		removable = true;
		const retried = await remove();
		assert.equal(retried.status, 200);
		assert.equal((await retried.json()).ok, true);
		assert.equal(present, false);
		assert.equal((await remove()).status, 404);
	});
}
