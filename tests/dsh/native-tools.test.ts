import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { tutorFixture } from "./upstream.ts";

test("H37: a classroom discovers shared skills and DSH executes native tools alongside teaching tools", {
	timeout: 60_000,
}, async t => {
	let shutdown: (() => Promise<void>) | undefined;
	const { home, requests } = await tutorFixture(t, attempt => {
		if (attempt === 1) return { name: "skill", input: { name: "lesson-lookup" } };
		if (attempt === 2) return { name: "read", input: { file_path: "lesson.txt" } };
		return "We found the requested example.";
	}, () => shutdown?.());
	const data = process.env.LH_DATA_DIR = resolve(home, "app");
	process.env.LH_DSH_RUNTIME_DIR = resolve(import.meta.dirname, "../../runtime/dsh");
	process.env.DSH_AGENTS_HOME = resolve(home, "shared agents");
	process.env.OPENROUTER_API_KEY = "local-fixture";
	const skill = resolve(process.env.DSH_AGENTS_HOME, "skills/lesson-lookup");
	const dsh = resolve(data, "dsh/home");
	const workspace = resolve(data, "dsh/workspace");
	for (const dir of [skill, dsh, workspace]) await mkdir(dir, { recursive: true });
	await writeFile(resolve(skill, "SKILL.md"), "---\nname: lesson-lookup\ndescription: Lookup lesson evidence.\n---\nRead lesson.txt for a worked example.");
	await writeFile(resolve(workspace, "lesson.txt"), "Example 37 uses three squares.");
	const patch = await readFile(resolve(home, "cordis.patch.yml"), "utf8");
	await writeFile(resolve(dsh, "cordis.patch.yml"), patch.replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY"));
	const { shutdownDshRuntime } = await import("../../src/server/dsh-runtime.ts");
	shutdown = shutdownDshRuntime;
	const { chatStore } = await import("../../src/store/chats.ts");
	const { writeSettings } = await import("../../src/store/settings.ts");
	const { POST } = await import("../../app/api/chat/route.ts");
	const { runningTurn, turnFailure } = await import("../../src/server/turn-runs.ts");
	writeSettings({ models: { strong: { model: { provider: "classroom", id: "tutor" } } } });
	const { id } = chatStore.createChat("Lookup");
	const response = await POST(new Request("http://localhost/api/chat", {
		method: "POST", body: JSON.stringify({ chatId: id, input: { type: "text", text: "Find my example" } }),
	}));
	assert.equal(response.status, 200, await response.text());
	await new Response(runningTurn(id)?.subscribe()).text();
	assert.equal(turnFailure(id), undefined);
	const tools = requests[0]!.tools.map(tool => tool.function.name);
	for (const name of ["probe", "skill", "web_fetch", "plugin_manager", "subagent", "workflow", process.platform === "win32" ? "pwsh" : "bash"]) {
		assert.ok(tools.includes(name), name);
	}
	const contains = (step: number, text: string) => JSON.stringify(requests[step]?.messages ?? []).includes(text);
	assert.ok(contains(0, "lesson-lookup"), "shared skill missing from DSH catalog");
	assert.ok(contains(1, "Read lesson.txt for a worked example."), "skill body missing");
	assert.ok(contains(2, "Example 37 uses three squares."), "native file result missing");
	assert.match(JSON.stringify(chatStore.getChat(id)!.messages.at(-1)), /We found the requested example/);
});
