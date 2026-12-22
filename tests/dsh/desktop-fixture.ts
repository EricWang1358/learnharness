import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { tutorFixture } from "./upstream.ts";
import type { WorkspaceView } from "../../src/core/dsh-workspace.ts";

// The toolbar can receive focus before React attaches the handler. Retry focus
// only until the hint opens, then wait for the workspace request to fill it.
export async function waitForCourseSpace(page: import("puppeteer-core").Page, root: string) {
	await page.waitForFunction(expected => {
		const button = document.querySelector<HTMLButtonElement>('[data-testid="dsh-course-space"]');
		if (!button) return false;
		const ids = (button.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
		const hint = ids.map(id => document.getElementById(id)).find(el => el?.getAttribute("role") === "tooltip");
		if (!hint) {
			if (document.activeElement === button) button.blur();
			button.focus();
			return false;
		}
		if (!hint.textContent?.includes(expected)) return false;
		button.blur();
		return true;
	}, { polling: 100 }, root);
}

export async function desktopFixture(t: TestContext, fixture: Awaited<ReturnType<typeof tutorFixture>>, profile = "LearnHarness DSH Main/data", patch = "") {
	const { home, env, trackChild } = fixture;
	const root = resolve(process.env.LH_DSH_SMOKE_SERVER ?? ".next");
	const data = resolve(home, profile);
	await mkdir(resolve(data, "dsh/home"), { recursive: true });
	await writeFile(resolve(data, "dsh/home/cordis.patch.yml"), "- id: session-title-llm\n  disabled: true\n" + patch);
	const socket = createServer().listen(0, "127.0.0.1");
	await once(socket, "listening");
	const address = socket.address();
	assert.ok(address && typeof address === "object");
	socket.close();
	await once(socket, "close");
	const port = address.port;
	const base = "http://127.0.0.1:" + port;
	const capability = randomBytes(32).toString("hex");
	const headers = { "x-learnharness-desktop": capability };
	const workspacePath = "/api/dsh-workspace";
	let server: ChildProcess;
	async function launch() {
		server = spawn(process.env.LH_DSH_SMOKE_ELECTRON ?? process.execPath, ["server.js"], {
			cwd: resolve(root, "standalone"), windowsHide: true, stdio: process.env.LH_TEST_HOST_LOG === "1" ? ["ignore", "pipe", "pipe"] : "ignore",
			env: {
				...env, NODE_ENV: "production", PORT: String(port), HOSTNAME: "127.0.0.1",
				APPDATA: home, LOCALAPPDATA: home, NEXT_TELEMETRY_DISABLED: "1", ELECTRON_RUN_AS_NODE: "1",
				LH_AUTH_FILE: resolve(home, "auth.json"), LH_DSH_RUNTIME_DIR: resolve(root, "dsh"), LH_DSH_NODE: resolve(root, "dsh/node.exe"),
				LH_DSH_DESKTOP_PROVIDERS: "1", LH_DESKTOP_SERVER: "1", LH_DESKTOP_API_SECRET: capability, LH_DATA_DIR: data,
			},
		});
		trackChild(server);
		server.stderr?.on("data", s => t.diagnostic(s.toString().slice(0,1200)));
		server.stdout?.resume();
		for (let i = 0; i < 240; i++) {
			assert.equal(server.exitCode, null);
			if (await fetch(base + "/api/chats", { headers, signal: t.signal }).then(r => r.ok, () => false)) return;
			await wait(100);
		}
		throw new Error("Desktop host did not start");
	}
	await launch();
	const restart = async () => {
		const stopped = once(server, "exit");
		server.kill();
		await stopped;
		await launch();
	};
	const send = async (path: string, body?: unknown, method = body ? "POST" : "GET", host = false) =>
		fetch(base + path, {
			method, headers: { ...headers, "Content-Type": "application/json", "X-LH-Provider-Edit": "1", "X-LH-Workspace": "1",
				...(host && { "x-lh-picker": capability }) },
			body: JSON.stringify(body), signal: t.signal,
		});
	const api = async (path: string, body?: unknown, method = body ? "POST" : "GET") => {
		const res = await send(path, body, method);
		if (!res.ok) throw new Error(method + " " + path + " returned " + res.status + " " + (await res.text()).slice(0,250));
		return res;
	};
	const workspace = async <T = WorkspaceView>(body?: unknown): Promise<T> => (await api(workspacePath,body)).json();
	const select = async (root: string) => {
		const response = await send(workspacePath, { action: "register", root }, "POST", true);
		if (!response.ok) throw new Error("Register " + response.status + ": " + await response.text());
		return (await response.json()).space as WorkspaceView["spaces"][number];
	};
	return { base, headers, api, send, workspacePath, workspace, select, restart, data };
}
