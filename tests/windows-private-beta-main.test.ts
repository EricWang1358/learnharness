import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { privateDshBetaApiAllowed } from "../src/server/private-dsh-beta-routes.ts";

const { privateBetaClassroomApiAllowed } = createRequire(import.meta.url)("../electron/windows-private-beta.cjs");

function sandbox(t: TestContext) {
	const root = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), "lh-beta-main-synthetic-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	function write(name: string, content: string | Buffer) {
		const file = path.join(root, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
		return file;
	}
	return {
		root, write,
		copy(name: string) { return write(name, fs.readFileSync(new URL(`../${name}`, import.meta.url))); },
		run(args: string[], supplied: Partial<NodeJS.ProcessEnv>) {
			return spawnSync(process.execPath, args, {
				cwd: root, windowsHide: true, encoding: "utf8", timeout: 10_000,
				env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
					APPDATA: root, LOCALAPPDATA: root, HOME: root, USERPROFILE: root, TMP: root, TEMP: root, TMPDIR: root, ...supplied, NODE_ENV: supplied.NODE_ENV ?? "test" },
			});
		},
	};
}

for (const previouslyMarked of [false, true]) test(previouslyMarked
	? "the separate main refuses even a correctly marked existing beta profile before requesting the private lock"
	: "the actual stamped main reaches only its independent new profile and exits on an unavailable private lock", t => {
	const f = sandbox(t);
	const executable = f.write("installed/LearnHarnessDshBeta.exe", "synthetic file, not executable");
	const resources = path.join(f.root, "installed/resources");
	const archive = f.write("installed/resources/app.asar", "synthetic metadata, not a real asar");
	const main = f.copy("electron/main.cjs");
	f.copy("electron/windows-private-beta.cjs");
	f.copy("electron/windows-private-beta-dsh-entry.cjs");
	f.copy("electron/windows-private-beta-product-build.cjs");
	f.write("package.json", JSON.stringify({
		main: "electron/main.cjs", name: "learnharness-dsh-private-beta", productName: "LearnHarness DSH Beta",
		learnharnessPrivateAppId: "io.github.ericwang1358.learnharness.dsh.beta", learnharnessDesktopFlavor: "windows-private-dsh-beta-v1",
	}));
	f.write("node_modules/original-fs/index.js", "module.exports = require('node:fs');");
	for (const entry of ["standalone/server.js", "dsh/worker.ts", "dsh/LICENSE-node", "dsh/node.exe", "dsh/node_modules/fake/index.cjs"]) {
		f.write("installed/resources/server/" + entry, "throw new Error('never execute a synthetic resource');");
	}
	const stable = f.write("AppData/LearnHarness/data/preserved", "synthetic existing stable profile");
	const appData = path.join(f.root, "AppData");
	const existingBeta = previouslyMarked && f.write("AppData/LearnHarness DSH Beta/data/preserved", "synthetic separate beta profile");
	if (previouslyMarked) f.write("AppData/LearnHarness DSH Beta/.learnharness-dsh-private-beta-v1", "windows-private-dsh-beta-v1\n");
	const log = path.join(f.root, "events");
	f.write("node_modules/electron/index.js", `
		const fs = require('node:fs');
		const trace = message => fs.appendFileSync(${JSON.stringify(log)}, message + '\\n');
		module.exports = { app: {
			isPackaged:true,
			getAppPath(){ trace('appPath'); return ${JSON.stringify(archive)}; },
			getPath(name){ if (name !== 'appData') throw new Error('stable app path touched'); return ${JSON.stringify(appData)}; },
			isReady(){ trace('before-ready'); return false; },
			setName(name){ trace('name:' + name); },
			setAppUserModelId(name){ trace('aumid:' + name); },
			setPath(which){ trace('set:' + which); },
			requestSingleInstanceLock(){ trace('private-lock-unavailable'); return false; },
			exit(code){ trace('exit:' + code); process.exitCode = code; },
		}, BrowserWindow: class { constructor(){ throw new Error('never start a window without an owner'); } } };
	`);
	const run = f.run(["-e", `
		require('node:path');
		for (const [key, value] of Object.entries({ platform: 'win32', arch: 'x64', execPath: ${JSON.stringify(executable)}, resourcesPath: ${JSON.stringify(resources)} }))
			Object.defineProperty(process, key, { value });
		process.argv.push('--browser-service');
		require(${JSON.stringify(main)});
	`], { NODE_ENV: "test", LH_DEV_URL: "http://127.0.0.1:1/", LH_TAURI_SERVICE_BRIDGE: "1" });
	assert.ifError(run.error);
	assert.equal(run.status, 2);
	assert.equal(run.stdout, "");
	assert.match(run.stderr, /^Windows private beta is unavailable/u);
	assert.equal(fs.readFileSync(stable, "utf8"), "synthetic existing stable profile");
	const events = fs.readFileSync(log, "utf8").trim().split("\n");
	if (existingBeta) {
		assert.deepEqual(events, ["appPath", "before-ready", "exit:2"]);
		assert.equal(fs.existsSync(path.join(appData, "LearnHarness DSH Beta", "Chromium")), false);
		assert.equal(fs.readFileSync(existingBeta, "utf8"), "synthetic separate beta profile");
	} else {
		assert.deepEqual(events, [
			"appPath", "before-ready", "name:LearnHarness DSH Beta", "aumid:io.github.ericwang1358.learnharness.dsh.beta",
			"set:userData", "set:sessionData", "private-lock-unavailable", "exit:2",
		]);
		assert.ok(fs.statSync(path.join(appData, "LearnHarness DSH Beta", "Chromium")).isDirectory());
	}
	assert.equal(fs.existsSync(path.join(appData, "LearnHarness DSH Beta", "auth.json")), false);
});

test("the inert handler has no state or script and only the exact local GET with a live listener is accepted", t => {
	const f = sandbox(t);
	const route = f.copy("app/__lh_beta_bootstrap/route.ts");
	f.write("package.json", '{"type":"module","private":true}');
	const main = f.write("probe.mjs", `
		import { pathToFileURL } from 'node:url';
		import assert from 'node:assert/strict';
		import { once } from 'node:events';
		import { createServer } from 'node:net';
		import { fork } from 'node:child_process';
		if (process.argv[2] !== 'fixture') {
			const child = fork(import.meta.filename, ['fixture'], { execArgv:[], stdio:['ignore','inherit','inherit','ipc'] });
			const [code] = await once(child, 'exit');
			process.exitCode = code;
		} else {
			const { GET, HEAD } = await import(pathToFileURL(${JSON.stringify(route)}).href);
			const own = createServer(socket => socket.destroy());
			own.listen(0, '127.0.0.1');
			await once(own, 'listening');
			const port = own.address().port;
			process.env.PORT = String(port);
			const host = '127.0.0.1:' + port;
			const route = '/__lh_beta_bootstrap';
			const req = (url, rawHost = host, method = 'GET') => new Request(url, { method, headers:{ host:rawHost } });
			const exact = 'http://' + host + route;
			assert.equal(GET(req(exact)).status, 404, 'an environment and physical IPC alone prove nothing');
			// Synthetic route-policy witness only. This does not prove native
			// ownership or a browser frame, or run the Next server/helper.
			let active = true;
			Object.defineProperty(globalThis, Symbol.for('learnharness.private-beta-owned-listener.v1'), { value: () => active ? port : undefined });
			const response = GET(req(exact));
			assert.equal(response.status, 200);
			assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
			assert.equal(response.headers.get('cache-control'), 'no-store');
			assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
			assert.equal(response.headers.get('set-cookie'), null);
			assert.equal(response.headers.get('location'), null);
			const html = await response.text();
			assert.doesNotMatch(html, /<(script|form|iframe)|auth\\.json|token/iu);
			assert.deepEqual(Array.from(html.matchAll(/<a href="([^"]+)">/gu), match => match[1]), ['/chat/new']);
			process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE = 'product-v1';
			const productBootstrap = GET(req(exact));
			assert.equal(productBootstrap.status, 200);
			assert.equal(productBootstrap.headers.get('content-security-policy'), response.headers.get('content-security-policy'));
			assert.equal(await productBootstrap.text(), '<!doctype html><html lang="en"><meta charset="utf-8"><title>LearnHarness DSH Beta</title><body></body></html>');
			delete process.env.LH_WINDOWS_PRIVATE_DSH_PROFILE;
			assert.equal(GET(req('http://localhost:' + port + route)).status, 200);
			assert.equal(GET(req(exact + '?anything=1')).status, 404);
			assert.equal(GET(req(exact, 'localhost:' + port)).status, 404);
			assert.equal(GET(req(exact, host, 'POST')).status, 404);
			assert.equal(HEAD().status, 404);
			active = false;
			assert.equal(GET(req(exact)).status, 404);
			await new Promise(resolve => own.close(resolve));
			process.disconnect();
			console.log('static fixture checked');
		}
	`);
	const run = f.run([main], {
		NODE_ENV: "production", LH_WINDOWS_PRIVATE_DSH_BETA: "1", LH_DESKTOP_SERVER: "1", HOSTNAME: "127.0.0.1",
	});
	assert.ifError(run.error);
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.stdout.trim(), "static fixture checked");
	assert.equal(run.stderr, "");
});


test("the dormant native API mirror stays within the server's private classroom route table", () => {
	const owned = "http://127.0.0.1:43137";
	const course = "/api/chats/chat_abc_0123abcd";
	for (const [target, method, allowed] of [
		["/api/chat", "POST", true], ["/api/chats", "POST", true], ["/api/chats", "GET", true],
		[course, "GET", true], [course + "?view=stats", "GET", true], [course + "/stream", "GET", true],
		["/api/chat?ignored=1", "POST", false], ["/api/chats?ignored=1", "GET", false], [course, "DELETE", false],
		[course + "/stream?v=1", "GET", false], [course + "/dsh-markdown", "GET", false], [course + "?view=stats&x=1", "GET", false],
		["/api/settings", "GET", false], ["/api/keys", "GET", false], ["/api/models", "GET", false], ["/api/legacy-archive", "GET", false],
	] as const) {
		const request = { url: owned + target, method };
		assert.equal(privateDshBetaApiAllowed(request), allowed);
		assert.equal(privateBetaClassroomApiAllowed(owned, request), allowed);
	}
	assert.equal(privateBetaClassroomApiAllowed("https://example.invalid", { url: "https://example.invalid/api/chats", method: "GET" }), false);
	for (const url of ["http://localhost:43137/api/chats", "http://127.0.0.1:43138/api/chats", owned + "/api/chats#x"]) {
		assert.equal(privateBetaClassroomApiAllowed(owned, { url, method: "GET" }), false);
	}
});


test("only the separately verified product mirror permits one exact saved Markdown receipt from its course GET", () => {
	const owned = "http://127.0.0.1:43137";
	const course = "/api/chats/chat_abc_0123abcd";
	const key = "ac".repeat(32);
	const saved = "?view=markdown&output=" + key;
	const good = { url: owned + course + saved, method: "GET" };
	assert.equal(privateDshBetaApiAllowed(good), true);
	assert.equal(privateBetaClassroomApiAllowed(owned, good, true), true);
	assert.equal(privateBetaClassroomApiAllowed(owned, good), false, "historical QA doesn't mint a receipt read grant");
	for (const input of [
		{ url: owned + course + "/stream" + saved, method: "GET" },
		{ url: owned + course + "/dsh-markdown", method: "GET" },
		{ url: owned + course + saved, method: "POST" },
		{ url: owned + course + saved + "&output=" + key, method: "GET" },
		{ url: owned + course + "?output=" + key + "&view=markdown", method: "GET" },
		{ url: owned + course + "?view=markdown&output=%61" + key.slice(1), method: "GET" },
		{ url: owned + course + "?view=markdown&output=" + key.toUpperCase(), method: "GET" },
	]) {
		assert.equal(privateDshBetaApiAllowed(input), false);
		assert.equal(privateBetaClassroomApiAllowed(owned, input, true), false);
	}
});
