import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { tutorFixture } from "./upstream.ts";
import { startClassroom } from "../../src/server/dsh-classroom.ts";

async function library(t: TestContext, onCatalogChanged?: () => void) {
	let runtime: ReturnType<typeof startClassroom> | undefined;
	const { home, env, endpoint } = await tutorFixture(t, () => "done", () => runtime?.close());
	const original = resolve(home, "fake-desktop");
	await mkdir(resolve(original, "profiles/desktop"), { recursive: true });
	runtime = startClassroom({ node: process.execPath, entry: resolve("runtime/dsh/worker.ts"), cwd: home, onCatalogChanged,
		env: { ...env, LH_DSH_DESKTOP_PROVIDERS: "1", LH_DSH_IMPORT_HOME: original } });
	return { runtime, call: runtime.providers, home, original, endpoint };
}

test("the classroom sees edits made to the shared DSH profile while running", { timeout: 45000 }, async t => {
	let changes = 0;
	const { runtime, call, home, endpoint } = await library(t, () => { changes++; });
	const panel = await call({ action: "list" });
	await call({ action: "add", revision: panel.revision, name: "Live settings", baseURL: endpoint,
		provider: "native-test", models: ["before-test-change"], vision: false, api: "openai-completions", key: "local-fixture" });
	const path = resolve(home, "profiles/web/cordis.patch.yml");
	const original = await readFile(path, "utf8");
	assert.match(original, /before-test-change/);
	await wait(550);
	const before = changes;
	await writeFile(path, original.replace("before-test-change", "after-test-change"));
	for (let i = 0; i < 100 && changes === before; i++) await wait(100);
	assert.ok(changes > before, "no catalog invalidation after the DSH profile changed");
	const live = (await runtime.catalog()).filter(m => m.provider === "native-test");
	assert.deepEqual(live.map(m => m.id), ["after-test-change"]);
	const settled = changes;
	await wait(500);
	assert.equal(changes, settled, "reading the catalog should not retrigger discovery");
});

test("classroom assistants share native DSH delegation settings and cannot bypass depth zero", { timeout: 60000 }, async t => {
	const { runtime, call, home, endpoint } = await library(t);
	const panel = await call({ action: "list" });
	const route = { provider: "test-roles", model: "assistant" };
	const { subagent } = await call({ action: "add", revision: panel.revision, name: "Role test", baseURL: endpoint,
		provider: route.provider, models: ["main", route.model], vision: false, api: "openai-completions", key: "local-fixture" });
	assert.ok(subagent?.limits && typeof subagent.limitsRevision === "number" && typeof subagent.routesRevision === "number");
	assert.deepEqual((await runtime.permissions()).subagent, subagent.limits);
	await call({ action:"primary-model", choice:route });
	const path = resolve(home, "profiles/web/cordis.patch.yml");
	const previous = await readFile(path, "utf8");
	assert.match(previous,/agent-default-model/);
	await call({ action:"primary-model", choice:{ ...route, model:"main" }, initialize:true });
	assert.equal(await readFile(path, "utf8"),previous);
	const routes = await call({ action: "assistant-routes", revision: subagent.routesRevision, defaultModel: route, allowedModels: [route] });
	assert.deepEqual(routes.subagent?.defaultModel, route);
	assert.deepEqual(routes.subagent?.allowedModels, [route]);
	const limits = { maxActiveSubagents: 1, maxDepth: 0 };
	const change = await call({ action: "assistant-limits", revision: routes.subagent!.limitsRevision!, limits });
	assert.deepEqual((await runtime.permissions()).subagent, limits);
	const open = async (id: string) => runtime.open({ sessionId:id, instructions:"Test", model:route, tools:[],
		workspace: { cwd:home, mode:"create", permission:"read-only", role:"assistant" } });
	await assert.rejects(open("ta-limits-blocked"));
	await assert.rejects(call({ action: "assistant-limits", revision: routes.subagent!.limitsRevision!, limits: subagent.limits }));
	const reset = await call({ action: "assistant-limits", revision: change.subagent!.limitsRevision!, limits: subagent.limits });
	assert.deepEqual((await runtime.permissions()).subagent, subagent.limits);
	await open("ta-limits-allowed");
	await runtime.release("ta-limits-allowed");
	const cleared = await call({ action: "assistant-routes", revision: reset.subagent!.routesRevision! });
	assert.equal(cleared.subagent?.defaultModel, undefined);
	assert.equal(cleared.subagent?.allowedModels, undefined);
});

test("DSH Desktop configuration import is explicit, selective and independent", { timeout: 60000 }, async t => {
	const { call, runtime, original, endpoint } = await library(t);
	const configPath = resolve(original, "profiles/desktop/cordis.patch.yml");
	const originalConfig = `- id: llm-pi-ai
  config:
    providers:
      old-tutor:
        apiKeyEnv: OLD_TUTOR_API_KEY
        api: openai-completions
        baseURL: ${endpoint}
        displayName: Imported tutor
        models:
          - id: tutor
            name: My classroom model
            input: [text, image]
            contextWindow: 64000
            maxTokens: 3072
          - id: reader
            input: [text]
            contextWindow: 32000
      other-tutor:
        apiKeyEnv: OTHER_TUTOR_API_KEY
        api: openai-responses
        baseURL: ${endpoint}
        models: [{id: assistant}]
      dynamic:
        api: openai-responses
        baseURL: !!js unsupported_expression
        models: [{id: disabled}]
      skip-me:
        api: openai-responses
        apiKey: never-copy-inline
        baseURL: ${endpoint}
        models: [{id: assistant}]
- insert:
    - id: preset-socratic
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: socratic
        name: Socratic tutor
        plugins:
          - name: '@deepseek-ai/dsh-persona'
            config: { prefix: Ask one question at a time }
    - id: preset-unknown
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: unknown
        plugins: [{ name: untrusted-external-module }]
`;
	const credentialsPath = resolve(original, ".credentials.yaml");
	const originalCredentials = "version: 1\nrefs:\n  OLD_TUTOR_API_KEY: fixture-only-secret\n  OTHER_TUTOR_API_KEY: fixture-ignore\n";
	await writeFile(configPath, originalConfig);
	await writeFile(credentialsPath, originalCredentials, { mode: 0o600 });
	const untouched = await call({ action: "list" });
	assert.equal(untouched.imports, undefined);
	assert.ok(!untouched.rows.some(p => p.id === "old-tutor"));
	const preview = await call({ action: "import-preview" });
	assert.doesNotMatch(JSON.stringify(preview), /fixture-only-secret|never-copy-inline/);
	const item = (id: string) => preview.imports!.find(p => p.id === id)!;
	assert.ok(item("skip-me").unavailable);
	assert.ok(item("dynamic").unavailable);
	assert.ok(item("unknown").unavailable);
	const rows = ["old-tutor", "socratic"].map(id => ({ token: item(id).token, withKey: id === "old-tutor" }));
	const imported = await call({ action: "import-selected", rows });
	assert.deepEqual(imported.importResult, { added: 2, skipped: 0, keys: 1 });
	const row = imported.rows.find(p => p.id === "old-tutor")!;
	assert.equal(row.configured, true);
	assert.equal(row.vision, true);
	assert.ok(imported.presets.some(p => p.id === "socratic" && p.editable));
	assert.ok(!imported.rows.some(p => p.id === "other-tutor"));
	assert.doesNotMatch(JSON.stringify(imported), /fixture-only-secret/);
	const repeat = await call({ action: "import-selected", rows });
	assert.deepEqual(repeat.importResult, { added: 0, skipped: 2, keys: 0 });
	const withoutKey = await call({ action: "import-selected", rows: [{ token: item("other-tutor").token, withKey: false }] });
	assert.deepEqual(withoutKey.importResult, { added: 1, skipped: 0, keys: 0 });
	assert.equal(withoutKey.rows.find(p => p.id === "other-tutor")?.configured, false);
	assert.doesNotMatch(JSON.stringify(withoutKey), /fixture-ignore/);
	const edit = { action: "edit" as const, name: "Updated name", api: row.api!, baseURL: row.baseURL!, provider: row.id,
		revision: withoutKey.rows.find(p => p.id === row.id)!.revision, models: ["reader", "tutor", "another"], vision: true, key: "" };
	await assert.rejects(call({ ...edit, baseURL: endpoint + "/other" }));
	const renamed = await call(edit);
	const projection = renamed.rows.find(p => p.id === row.id)!;
	assert.equal(projection.name, "Updated name");
	assert.equal(projection.configured, true);
	assert.doesNotMatch(JSON.stringify(projection), /fixture-only-secret|apiKeyEnv/);
	const models = (await runtime.catalog()).filter(m => m.provider === row.id);
	assert.equal(models.find(m => m.id === "tutor")?.contextWindow, 64000);
	assert.equal(models.find(m => m.id === "tutor")?.name, "My classroom model");
	assert.equal(models.find(m => m.id === "reader")?.contextWindow, 32000);
	assert.deepEqual(models.find(m => m.id === "reader")?.input, ["text"]);
	assert.deepEqual(models.find(m => m.id === "another")?.input, ["text", "image"]);
	await call({ action: "clear", provider: row.id, revision: projection.revision });
	assert.equal(await readFile(configPath, "utf8"), originalConfig);
	assert.equal(await readFile(credentialsPath, "utf8"), originalCredentials);
});

test("configured providers can refresh models and explicitly replace a key without trusting stale previews", { timeout: 60000 }, async t => {
	const { call, home, original, endpoint } = await library(t);
	const patch = resolve(original, "profiles/desktop/cordis.patch.yml");
	const source = (url: string, model: string) => JSON.stringify([{ id: "llm-pi-ai", config: { providers: {
		"repeat-tutor": { baseURL: url, api: "openai-completions", apiKeyEnv: "REPEAT_KEY", models: [{ id: model }] },
	} } }]);
	const preview = async (id = "repeat-tutor") => (await call({ action: "import-preview" })).imports!.find(r => r.id === id)!;
	const apply = (token: string, withKey = false) => call({ action: "import-selected", rows: [{ token, withKey }] });
	const keys = () => readFile(resolve(home, ".credentials.yaml"), "utf8");
	await writeFile(patch, source(endpoint, "before"));
	await writeFile(resolve(original, ".credentials.yaml"), "version: 1\nrefs:\n  REPEAT_KEY: fixture-replacement\n  DEEPSEEK_API_KEY: fixture-official\n", { mode: 0o600 });
	const stale = await preview();
	const panel = await call({ action: "list" });
	await call({ action: "add", revision: panel.revision, name: "Existing", provider: stale.id, models: ["local"],
		baseURL: endpoint, api: "openai-completions", vision: false, key: "fixture-local" });
	assert.equal((await apply(stale.token)).importResult?.skipped, 1);
	const old = await preview();
	assert.equal(old.update, true);
	assert.equal(old.unavailable, undefined);
	await writeFile(patch, source(endpoint, "after"));
	assert.equal((await apply(old.token)).importResult?.skipped, 1);
	const saved = await keys();
	const refreshed = await apply((await preview()).token);
	assert.equal(refreshed.importResult?.updated, 1);
	assert.deepEqual(refreshed.rows.find(p => p.id === stale.id)?.models, ["after"]);
	assert.equal(await keys(), saved);
	const replaced = await apply((await preview()).token, true);
	assert.equal(replaced.importResult?.keys, 1);
	assert.match(await keys(), /fixture-replacement/);
	assert.doesNotMatch(JSON.stringify(replaced), /fixture-replacement|fixture-local/);
	await writeFile(patch, source(endpoint + "/changed", "changed"));
	const changed = await preview();
	assert.ok(changed.unavailable);
	assert.equal((await apply(changed.token)).importResult?.skipped, 1);
	const official = await preview("deepseek-official");
	assert.equal((await apply(official.token, true)).importResult?.keys, 1);
	const again = await preview("deepseek-official");
	assert.equal(again.update, true);
	assert.equal((await apply(again.token)).importResult?.skipped, 1);
	assert.equal((await apply(again.token, true)).importResult?.updated, 1);
});

test("native presets and app-managed skills can be added, edited and retired", { timeout: 60000 }, async t => {
	const { call } = await library(t);
	const id = "new-teacher";
	const created = await call({ action: "preset-save", id, base: "standard", name: "Teacher", prompt: "Help students" });
	assert.ok(created.presets.some(p => p.id === id && p.editable));
	const { preset } = await call({ action: "preset-view", id });
	assert.equal(preset?.prompt, "Help students");
	await call({ action: "preset-save", id, name: "Professor", prompt: "Ask questions", version: preset!.version });
	const { preset: newer } = await call({ action: "preset-view", id });
	assert.equal(newer?.prompt, "Ask questions");
	assert.ok((await call({ action: "preset-default", id })).presets.some(p => p.id === id && p.isDefault));
	await assert.rejects(call({ action: "preset-delete", id, version: newer!.version }));
	await call({ action: "preset-default", id: "standard" });
	await assert.rejects(call({ action: "preset-delete", id, version: preset!.version }));
	assert.ok(!(await call({ action: "preset-delete", id, version: newer!.version })).presets.some(p => p.id === id));
	const name = "study-check";
	const hasSkill = async (present: boolean) => {
		for (let i = 0; i < 25; i++) {
			if ((await call({ action: "list" })).skills.some(s => s.name === name) === present) return;
			await wait(120);
		}
		throw new Error("DSH skill list did not refresh");
	};
	await call({ action: "skill-save", name, description: "Check", content: "Test the concept" });
	await hasSkill(true);
	const first = (await call({ action: "skill-view", name })).skill!;
	assert.match(first.content, /Test the concept/);
	assert.ok(first.version);
	await call({ action: "skill-save", name, description: "Review", content: "Review it", version: first.version });
	await assert.rejects(call({ action: "skill-archive", name, version: first.version }));
	const second = (await call({ action: "skill-view", name })).skill!;
	assert.notEqual(second.version, first.version);
	await call({ action: "skill-archive", name, version: second.version });
	await hasSkill(false);
});
