import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { synthesizeWindowsSpeech } from "./speech-fixture.ts";
import { resolve } from "node:path";
import test from "node:test";
import { tutorFixture } from "./upstream.ts";

const electron = process.env.LH_DSH_TEST_ELECTRON;
const root = process.env.LH_DSH_SMOKE_SERVER;
test("Electron · native workspace in the classroom window, folder selection, drafts and isolation",
	{ timeout: process.env.LH_DSH_VOICE_MODEL ? 195000 : 125000, skip: !electron || !root || process.platform !== "win32" }, async t => {
	const fixture = await tutorFixture(t, () => "本机测试通过");
	const { home, env } = fixture;
	const data = resolve(home, process.env.LH_DSH_MAIN_BUILD ? "LearnHarness DSH Main/data" : "LearnHarness DSH/data");
	const profile = resolve(data, "dsh/home");
	await mkdir(profile, { recursive: true });
	await writeFile(resolve(profile, "cordis.patch.yml"), "- id: session-title-llm\n  disabled: true\n");
	const source = process.env.LH_DSH_VOICE_MODEL;
	const clip = resolve(home, "voice.wav");
	if (source) {
		synthesizeWindowsSpeech(clip);
		const model = resolve(data, "dictation/models/sensevoice");
		await mkdir(model, { recursive: true });
		for (const name of ["model.int8.onnx", "tokens.txt"]) await copyFile(resolve(source, name), resolve(model, name));
	}
	const child = spawn(electron!, [resolve("tests/dsh/embedded.fixture.cjs")], {
		windowsHide: true, stdio: ["ignore","pipe","pipe"],
		env: {
			...env, NODE_ENV: "production", DSH_HOME: profile, APPDATA: home, LOCALAPPDATA: home,
			NEXT_TELEMETRY_DISABLED: "1", LH_DSH_TEST_ENDPOINT: fixture.endpoint, LH_DSH_SMOKE_SERVER: root,
			LH_DSH_SCREENSHOTS: process.env.LH_DSH_SCREENSHOTS, LH_DSH_FAKE_WAV: source ? clip : undefined,
		},
	});
	fixture.trackChild(child);
	const reports: string[] = [];
	child.stdout.setEncoding("utf8").on("data", (text: string) => {
		for (const line of text.split("\n")) if (line.startsWith("[embedded]")) reports.push(line.trim());
	});
	child.stderr.resume();
	const [code] = await once(child, "exit", { signal: t.signal });
	t.diagnostic(reports.join("\n"));
	assert.equal(code, 0);
	assert.ok(reports.includes("[embedded] PASS"));
	if (source) assert.ok(reports.includes("[embedded] native voice draft and switching"));
	assert.equal(fixture.requests.length, 1, "only the explicit native prompt should cause inference");
	assert.equal(fixture.requests[0]?.model, "tutor");
	assert.match(JSON.stringify(fixture.requests[0]?.messages), /原生窗口测试消息/);
	assert.doesNotMatch(JSON.stringify(fixture.requests[0]?.messages), /保留课堂草稿/);
});
