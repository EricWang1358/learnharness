import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

test("H1–H4: the real DSH host isolates lessons, retries a step and resumes after process exit", {
	timeout: 120_000,
}, async t => {
	const home = await mkdtemp(join(tmpdir(), "lh-dsh-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const requests: { messages: unknown[]; tools: { function: { name: string } }[] }[] = [];
	const upstream = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		requests.push(JSON.parse(body));
		if (requests.length === 1) {
			res.writeHead(429, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: "Rate limited" } }));
			return;
		}
		const reply = requests.length === 2 ? "first reply" : "next reply";
		const event = {
			id: "test", object: "chat.completion.chunk", model: "tutor",
			choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: "stop" }],
		};
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
	});
	upstream.listen(0, "127.0.0.1");
	await once(upstream, "listening");
	t.after(() => upstream.close());
	const address = upstream.address();
	assert.ok(address && typeof address === "object");
	await writeFile(join(home, "cordis.patch.yml"), `
- id: session-title-llm
  disabled: true
- insert:
    - id: tutor-test
      name: '@deepseek-ai/dsh-llm-pi-ai/provider'
      config:
        provider: classroom
        api: openai-completions
        apiKeyEnv: TEST_MODEL_KEY
        baseURL: http://127.0.0.1:${address.port}/v1
        models:
          - id: tutor
`);
	const run = async (phase: string) => {
		const env: NodeJS.ProcessEnv = {
			DSH_HOME: home, DSH_TELEMETRY_DISABLED: "1", TEST_MODEL_KEY: "local-fixture",
			HOME: home, USERPROFILE: home, PATH: process.env.PATH,
			SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir(),
		};
		await promisify(execFile)(process.execPath, [join(import.meta.dirname, "lesson.fixture.ts"), phase], {
			cwd: home, env, timeout: 50_000, windowsHide: true, signal: t.signal,
		});
	};

	await run("new");
	assert.equal(requests.length, 3);
	assert.match(JSON.stringify(requests[1]!.messages), /algebra {{literal}}/);
	assert.doesNotMatch(JSON.stringify(requests[1]!.messages), /biology/);
	assert.match(JSON.stringify(requests[2]!.messages), /biology/);
	assert.doesNotMatch(JSON.stringify(requests[2]!.messages), /algebra/);
	assert.ok(requests[1]!.tools.some(tool => tool.function.name === "read"));
	await run("resume");
	assert.equal(requests.length, 4);
	const history = JSON.stringify(requests[3]!.messages);
	for (const phrase of ["first question", "first reply", "next question"]) {
		assert.equal(history.split(phrase).length - 1, 1, phrase);
	}
});
