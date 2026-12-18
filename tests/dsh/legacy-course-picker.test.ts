import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("legacy import keeps visible history offline and makes validated lesson plans selectable", async t => {
	const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lh-picker-")));
	t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
	process.env.LH_DATA_DIR = path.join(home, "LearnHarness DSH Main", "data");
	const { courses } = await import("../../src/server/dsh-workspaces.ts");
	const { oldCourses, importCourses } = await import("../../src/server/dsh-legacy-courses.ts");
	const { initialGraphContext } = await import("../../src/server/dsh-legacy-history.ts");
	const { projectView } = await import("../../src/core/view.ts");
	const { classroomGraph, pickerGraph, practicePicker } = await import("../../src/server/graph.ts");
	const { classroomTopics } = await import("../../src/server/dsh-evidence.ts");
	const { stores } = await import("../../src/server/stores.ts");
	const { createPluginLearningData } = await import("../../src/server/plugin-learning.ts");
	const dir = path.join(home, "LearnHarness", "data", "chats");
	fs.mkdirSync(dir, { recursive: true });
	const lessons = path.join(home, "lessons");
	fs.mkdirSync(lessons);
	const space = courses.register(lessons);
	const source = path.join(dir, "chat_old.json");
	const original = JSON.stringify({ id: "chat_old", title: "旧课", messages: [
		{ id: "a", role: "user", content: "第一句" + "文".repeat(33000) },
		{ id: "b", role: "assistant", content: [{ type: "thinking", thinking: "do-not-copy" }, { type: "text", text: "最后一句" }] },
	], tree: { nodes: [{ id: "add", title: "加法", summary: "累加", extra: "do-not-copy" }], edges: [], version: 4 } });
	fs.writeFileSync(source, original);
	const key = oldCourses()[0]!.key;
	const id = importCourses([key], space.id, "read-only")[0]!;
	assert.equal(fs.readFileSync(source, "utf8"), original);
	assert.throws(() => importCourses([key], space.id, "read-only"));
	fs.unlinkSync(source);
	const saved = stores.chatStore.getChat(id)!;
	assert.doesNotMatch(JSON.stringify(saved), /do-not-copy/);
	const text = (projectView(saved.messages)[0]!.parts[0]!.data as { archiveText: string }).archiveText;
	assert.ok(text.startsWith("学生 第一句") && text.endsWith("教师 最后一句"));
	const context = initialGraphContext(saved)!;
	assert.ok(context.endsWith(text.slice(-32000)));
	assert.doesNotMatch(context, /第一句/);
	const target = "plan:" + id + ":add";
	const picker = practicePicker(new Set([id]));
	assert.deepEqual(picker.propositions.map(n => n.id), [target]);
	assert.equal(picker.propositions[0]?.statement, "累加");
	assert.equal(picker.sessions[id], "旧课");
	assert.deepEqual(practicePicker(new Set()).propositions, []);
	assert.deepEqual(classroomGraph().propositions, []);
	const deps = { directory: home, chatStore: stores.chatStore, graphStore: stores.graphStore,
		isBusy: () => false, isCompacting: () => false, readMetadata: () => null };
	const plugin = createPluginLearningData({ ...deps, pickerGraph });
	assert.deepEqual(plugin.graph().propositions, picker.propositions);
	assert.deepEqual(plugin.readGraphFile("nodes.jsonl"), []);
	assert.deepEqual(createPluginLearningData(deps).graph().propositions, []);

	fs.writeFileSync(path.join(dir, "chat_bad.json"), JSON.stringify({ id: "chat_bad", title: "缺损计划",
		messages: [{ role: "user", content: "仍有文字" }], tree: { nodes: [{ id: "x", title: "X" }], edges: [{ from: "x", to: "x" }] } }));
	const bad = importCourses([oldCourses()[0]!.key], space.id, "read-only")[0]!;
	assert.equal(stores.chatStore.getChat(bad)?.tree, undefined);
	assert.match(JSON.stringify(projectView(stores.chatStore.getChat(bad)!.messages)), /仍有文字/);
	assert.deepEqual(practicePicker(new Set([bad])).propositions, []);

	await t.test("a graded but unplanned course is one selectable read-only topic until the plan arrives", () => {
		const course = stores.chatStore.createChat("MCP", undefined);
		const topics = () => practicePicker(new Set([course.id])).propositions;
		const results = [true, false, true, true].flatMap((correct, i) => [
			{ role: "assistant", id: "ask" + i, content: [{ type: "toolCall", name: "probe", id: "q" + i,
				arguments: { question: "test", correctAnswer: "do-not-project" } }] },
			{ role: "toolResult", id: "grade" + i, toolName: "probe", toolCallId: "q" + i, isError: false, timestamp: i + 1,
				content: [{ type: "text", text: "{}" }], details: { kind: "quiz", correct, confidence: 70 } },
		]) as unknown as typeof course.messages;
		const skipped = structuredClone(results.slice(0, 2));
		Object.assign(skipped[1]!, { details: { kind: "quiz", dismissed: true } });
		stores.chatStore.saveMessages(course.id, skipped);
		assert.deepEqual(topics(), []);
		Object.assign(skipped[1]!, { isError: true, details: { correct: false } });
		stores.chatStore.saveMessages(course.id, skipped);
		assert.deepEqual(topics(), []);
		stores.chatStore.saveMessages(course.id, results);
		const prior = stores.chatStore.getChat(course.id);
		const key = "course/" + course.id + "/quiz";
		const graph = classroomGraph(new Set([course.id]));
		assert.deepEqual(topics().map(n => n.id), [key]);
		assert.deepEqual(graph.propositions, []);
		assert.deepEqual(graph.edges, []);
		assert.deepEqual(graph.nodeSessions[key], [course.id]);
		assert.deepEqual(graph.courseTopics?.[key]?.map(a => a.correct), [true, true, false, true]);
		assert.doesNotMatch(JSON.stringify(graph), /do-not-project/);
		assert.ok(!practicePicker(new Set([id])).propositions.some(n => n.id === key));
		assert.deepEqual(stores.chatStore.getChat(course.id), prior);
		assert.deepEqual(classroomTopics([prior!], [{ ...topics()[0]!, id: "extracted" }]), []);
		assert.deepEqual(classroomTopics([{ ...prior!, tree: saved.tree }], []).map(n => n.id), ["plan:" + course.id + ":add"]);
	});
});
