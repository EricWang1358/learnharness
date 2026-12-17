import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renameCourseTool } from "../src/server/dsh-rename.ts";

const directory = mkdtempSync(join(tmpdir(), "lh-dsh-rename-"));
process.env.LH_DATA_DIR = directory;
const { chatStore } = await import("../src/store/chats.ts");
const { subscribe } = await import("../src/core/events.ts");
after(() => rmSync(directory, { recursive: true, force: true }));

test("a requested rename only changes the current title and announces the persisted value once", async () => {
	const lesson = chatStore.createChat("Example");
	const other = chatStore.createChat("Different course");
	const tool = renameCourseTool(lesson.id, chatStore, () => lesson.title);
	const before = chatStore.getChat(lesson.id)!;
	const events: unknown[] = [];
	const unsubscribe = subscribe(e => {
		if (e.type === "chats-changed") events.push(e.renamed);
	});
	try {
		const title = "Agent 入门 · 工具结果缓存";
		const result = await tool.execute("tool", { title: " " + title + " " });
		assert.deepEqual(result.details, { ok: true, title });
		await tool.execute("repeat", { title });
		assert.deepEqual(events, [{ id: lesson.id, title }]);
		assert.deepEqual(chatStore.getChat(lesson.id), { ...before, title });
		assert.equal(chatStore.getChat(other.id)?.title, other.title);
	} finally { unsubscribe(); }
});

test("invalid, cancelled, stale and cross-course requests cannot overwrite the title", async () => {
	const course = chatStore.createChat("练习", "practice");
	const other = chatStore.createChat("Other");
	const tool = renameCourseTool(course.id, chatStore, () => course.title);
	for (const input of [{ title: "   " }, { title: "One\nTwo" }, { title: "Oops", id: other.id }]) {
		await assert.rejects(tool.execute("invalid", input));
	}
	await assert.rejects(tool.execute("cancel", { title: "Cancelled" }, AbortSignal.abort()));
	assert.equal(chatStore.getChat(course.id)?.title, course.title);
	chatStore.renameChat(course.id, "手动标题");
	await assert.rejects(tool.execute("stale", { title: "Generated" }), /already changed/);
	assert.equal(chatStore.getChat(course.id)?.title, "手动标题");
	assert.equal(chatStore.getChat(other.id)?.title, other.title);
	chatStore.deleteChat(course.id);
	await assert.rejects(tool.execute("gone", { title: "Deleted" }), /unavailable/);
});
