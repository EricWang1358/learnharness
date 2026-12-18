import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessByStdio } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { resolve } from "node:path";
import type { Readable } from "node:stream";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { tutorFixture } from "./upstream.ts";
import { startClassroom } from "../../src/server/dsh-classroom.ts";
import { DSH_RUNTIME_FILES } from "../../scripts/dsh-runtime-files.mjs";

const require = createRequire(import.meta.url);
const serverRoot = resolve(process.env.LH_DSH_SMOKE_SERVER ?? resolve(import.meta.dirname, "../../.next"));
const electron = process.env.LH_DSH_SMOKE_ELECTRON ? resolve(process.env.LH_DSH_SMOKE_ELECTRON) : require("electron");
const { bundledDsh } = require("../../electron/dsh-runtime.cjs");
const bundled = bundledDsh(serverRoot);

test("H33–H34: the desktop worker loads native tools and exits on IPC disconnect", {
	timeout: 60_000,
}, async t => {
	const { home, env } = await tutorFixture(t, () => undefined);
	const { LH_DSH_NODE: node, LH_DSH_RUNTIME_DIR: cwd } = bundled;
	assert.equal(cwd, resolve(serverRoot, "dsh"));
	const entries = await readdir(cwd);
	for (const file of DSH_RUNTIME_FILES) assert.ok(entries.includes(file), `Bundled DSH runtime is missing ${file}`);
	assert.ok(entries.includes("LICENSE-node"));
	assert.ok(!entries.some(name => /fixture|test|example|^\.env/.test(name)));
	const manifest = JSON.parse(await readFile(resolve(cwd, "package.json"), "utf8"));
	// Windows loads the native ConPTY addon only when a terminal starts.
	const version = execFileSync(node, ["-e", `
		const terminal = require("node-pty").spawn(process.execPath, ["--version"]);
		let output = "";
		terminal.onData(text => { output += text; });
		terminal.onExit(({ exitCode }) => {
			if (exitCode || !output.includes(process.version)) process.exit(1);
			process.stdout.write(process.version, () => process.exit(0));
		});
	`], {
		cwd, env, encoding: "utf8", windowsHide: true, timeout: 15_000,
	});
	assert.ok(require("semver").satisfies(version.trim(), manifest.engines.node));
	const classroom = startClassroom({ node, cwd: home, entry: resolve(cwd, "worker.ts"), env });
	try {
		assert.ok((await classroom.catalog()).some(item => item.provider === "classroom"));
	} finally {
		await classroom.close();
	}
});

test("H21: standalone Next server routes a new course to the isolated DSH runtime", {
	timeout: 120_000,
}, async t => {
	let stop: (() => Promise<void>) | undefined;
	let sideQuestion = false;
	const { home, env, requests } = await tutorFixture(t, n => {
		if (sideQuestion) return "A pair means two.";
		if (n === 1) return "Arithmetic works.";
		if (n === 2) return [{
			question: "What is two plus two?", explanation: "Each pair has two items.",
			options: [{ label: "Four", value: "four" }, { label: "Five", value: "five" }],
			correctAnswer: "four",
		}];
		return "You chose four.";
	}, () => stop?.());
	const data = resolve(home, "app");
	const dsh = resolve(data, "dsh/home");
	await mkdir(dsh, { recursive: true });
	const patch = await readFile(resolve(home, "cordis.patch.yml"), "utf8");
	await writeFile(resolve(dsh, "cordis.patch.yml"), patch.replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY"));
	await writeFile(resolve(data, "settings.json"), JSON.stringify({
		models: { strong: { model: { provider: "classroom", id: "tutor" } } },
	}));
	const socket = createServer().listen(0, "127.0.0.1");
	await once(socket, "listening");
	const address = socket.address();
	assert.ok(address && typeof address === "object");
	socket.close();
	await once(socket, "close");
	const base = `http://127.0.0.1:${address.port}`;
	const server = spawn(electron, ["server.js"], {
		cwd: resolve(serverRoot, "standalone"), stdio: "ignore", windowsHide: true,
		env: {
			...env, NODE_ENV: "production", PORT: String(address.port), HOSTNAME: "127.0.0.1",
			NEXT_TELEMETRY_DISABLED: "1", OPENROUTER_API_KEY: "local-fixture",
			LH_DATA_DIR: data, LH_AUTH_FILE: resolve(home, "auth.json"), ELECTRON_RUN_AS_NODE: "1", ...bundled,
		},
	});
	const exited = once(server, "exit");
	stop = async () => {
		server.kill();
		await exited;
	};
	const post = (route: string, body: unknown) => fetch(base + route, {
		method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: t.signal,
	});
	for (let i = 0; i < 200; i++) {
		assert.equal(server.exitCode, null);
		if (await fetch(base + "/api/chats", { signal: t.signal }).then(r => r.ok, () => false)) break;
		await wait(100);
	}
	if (process.env.LH_BUILD_DSH_WINDOWS === "1") await t.test("the first desktop render and new course form both load", async () => {
		// A second request can hide a circular import in the cold SSR path.
		// Exercise the same order as Electron before sending any classroom input.
		for (const route of ["/", "/chat/new"]) {
			const page = await fetch(base + route, { signal: t.signal });
			assert.equal(page.status, 200, "First render failed for " + route);
			const html = await page.text();
			assert.ok(!html.includes('__next_error__') && html.includes('data-testid="dsh-native"'), "Missing desktop shell on " + route);
			if (route === "/chat/new") assert.ok(html.includes('data-testid="composer"'), "Missing new course form");
		}
	});
	const created = await post("/api/chats", { title: "Arithmetic" });
	assert.ok(created.ok);
	const { id } = await created.json();
	const ack = await post("/api/chat", { chatId: id, input: { type: "text", text: "Start" } });
	assert.equal(ack.status, 200, (await ack.text()).slice(0, 180));
	const wire = await fetch(base + `/api/chats/${id}/stream`, { signal: t.signal });
	assert.match(await wire.text(), /\[DONE\]/);
	const record = await (await fetch(base + `/api/chats/${id}`, { signal: t.signal })).json();
	assert.equal(record.turnError, undefined);
	assert.equal(record.messages.at(-1)?.api, "dsh");
	assert.equal(record.messages.at(-1)?.content[0]?.text, "Arithmetic works.");
	assert.equal(requests.length, 1);
	const available = new Set(requests[0]!.tools.map(tool => tool.function.name));
	for (const name of ["probe", "skill", "web_fetch", "plugin_manager", process.platform === "win32" ? "pwsh" : "bash"]) {
		assert.ok(available.has(name), `Missing desktop tool: ${name}`);
	}
	if (process.env.LH_DSH_BROWSER_TEST === "1") await t.test("H22: send, refresh, and answer from the original page", async () => {
		const { default: puppeteer } = await import("puppeteer-core");
		const browser = await puppeteer.launch({
			headless: true,
			args: process.platform === "linux" && process.env.CI ? ["--no-sandbox"] : [],
			...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
			defaultViewport: { width: 1360, height: 920 },
		});
		try {
			const page = await browser.newPage();
			page.setDefaultTimeout(20_000);
			const [catalogResponse] = await Promise.all([
				page.waitForResponse(r => new URL(r.url()).pathname === "/api/models" && r.request().method() === "GET"),
				page.goto(base + "/chat/" + id, { waitUntil: "load" }),
			]);
			// H31: the actual picker must know the DSH-only route before submission.
			assert.equal(catalogResponse.status(), 200);
			const catalog = await catalogResponse.json();
			assert.ok(catalog.models.some((m: { provider: string; id: string }) => m.provider === "classroom" && m.id === "tutor"));
			assert.ok(catalog.providers.some((p: { id: string; keyPresent: boolean }) => p.id === "classroom" && p.keyPresent));
			assert.ok(!/local-fixture|127\.0\.0\.1/.test(JSON.stringify(catalog)));
			assert.equal(requests.length, 1);
			// An editable composer can mount before the selected course has loaded.
			await page.waitForFunction(() => document.body.innerText.includes("Arithmetic works."));
			const editor = '[data-testid="composer"] [contenteditable="true"]';
			await page.waitForSelector(editor, { visible: true });
			await page.click(editor);
			await page.keyboard.type("Quiz me");
			await page.waitForSelector('[data-testid="composer"] button[aria-label="发送"]:enabled');
			const [sent] = await Promise.all([
				page.waitForResponse(r => r.url() === base + "/api/chat" && r.request().method() === "POST"),
				page.keyboard.press("Enter"),
			]);
			assert.equal(sent.status(), 200);
			const choices = '[data-testid="question-dock"] [role="radio"]';
			const labels = async () => {
				await page.waitForSelector(choices, { visible: true });
				return page.$$eval(choices, nodes => nodes.map(node => node.textContent ?? ""));
			};
			const original = await labels();
			assert.ok(original.length >= 2);
			await page.reload({ waitUntil: "load" });
			assert.deepEqual(await labels(), original);
			assert.doesNotMatch(await page.$eval("body", body => body.innerText), /Each pair has two items/);
			const correct = original.findIndex(label => label.includes("Four"));
			assert.ok(correct >= 0);
			await (await page.$$(choices))[correct]!.click();
			await page.click('[data-testid="question-dock"] button[type="submit"]');
			await page.waitForFunction(() => document.body.innerText.includes("You chose four."));
			const current = await (await fetch(base + `/api/chats/${id}`, { signal: t.signal })).json();
			const grades = current.messages.filter((m: { role: string }) => m.role === "toolResult");
			assert.equal(grades.length, 1);
			assert.equal(grades[0].details.correct, true);
			assert.equal(requests.length, 3);
		} finally {
			await browser.close();
		}
	});
	await t.test("H35: a desktop side question uses the same DSH provider without classroom tools", async () => {
		sideQuestion = true;
		const messageId = record.messages.at(-1).id;
		const answer = await post(`/api/chats/${id}/side-chats`, {
			text: "What is a pair?",
			anchor: { messageId, partId: messageId + "-t0", blockIndex: 0, blockText: "Arithmetic works." },
		});
		assert.equal(answer.status, 200);
		assert.match(await answer.text(), /A pair means two\./);
		assert.equal(requests.at(-1)?.model, "tutor");
		assert.ok(!requests.at(-1)?.tools?.length);
	});
});

const testElectron = process.env.LH_DSH_RELEASE_PROBE;
if (testElectron && process.platform === "win32") test("Release shell relinquishes a partial install, then opens the same profile", {
	timeout: 125_000,
}, async t => {
	const fixture = await tutorFixture(t, () => undefined);
	for (const partial of [true, false]) {
		const child: ChildProcessByStdio<null, Readable, Readable> = spawn(testElectron, [resolve("tests/dsh/release-startup.fixture.cjs"), ...(partial ? ["--partial"] : [])], {
			windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
			env: {
				...fixture.env, NODE_ENV: "production", APPDATA: fixture.home, LOCALAPPDATA: fixture.home,
				NEXT_TELEMETRY_DISABLED: "1", LH_DSH_SMOKE_SERVER: serverRoot,
			},
		});
		fixture.trackChild(child);
		let log = "";
		child.stdout.setEncoding("utf8").on("data", text => { log += text; });
		child.stderr.setEncoding("utf8").on("data", text => { log += text; });
		await once(child, "close", { signal: t.signal });
		assert.equal(child.exitCode, partial ? 1 : 0, log.slice(-1000));
		assert.ok(log.includes(partial ? "[release] incomplete, lock released" : "[release] classroom ready, updater idle"));
	}
	assert.equal(fixture.requests.length, 0);
});
