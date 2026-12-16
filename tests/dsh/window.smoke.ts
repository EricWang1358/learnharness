import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { tutorFixture } from "./upstream.ts";

test("H40–H44, H47–H48, H51–H52: native approvals, concurrent courses, history and plugin management", { timeout: 135_000 }, async t => {
	const windows = process.platform === "win32";
	const { home, env, requests } = await tutorFixture(t, attempt => {
		if (attempt === 1) return "Shared classroom answer";
		if (attempt === 2 || attempt === 4 || attempt === 6) return {
			id: `arithmetic-${attempt}`,
			name: windows ? "pwsh" : "bash",
			input: {
				command: windows ? "Write-Output (237 * 183)" : "echo $((237 * 183))",
				description: "Calculate a test product",
				sandbox_permissions: "danger-full-access",
				justification: "Test the local arithmetic approval card",
			},
		};
		if (attempt === 7) return "Independent reply";
		if (attempt === 8) return "Native finished";
		if (attempt === 9) return [{
			question: "2 + 2?", explanation: "Two pairs.",
			options: [{ value: "four", label: "4" }, { value: "five", label: "5" }], correctAnswer: "four",
		}];
		if (attempt === 10) return "Topic switched";
		return attempt === 3 ? "Rejected example" : "Approved example";
	});
	const dsh = join(home, "data/dsh/home");
	await mkdir(dsh, { recursive: true });
	const patch = await readFile(join(home, "cordis.patch.yml"), "utf8");
	await writeFile(join(dsh, "cordis.patch.yml"), patch.replace("TEST_MODEL_KEY", "OPENROUTER_API_KEY"));
	await writeFile(join(home, "data/settings.json"), JSON.stringify({
		models: { strong: { model: { provider: "classroom", id: "tutor" } } },
	}));
	if (process.platform === "darwin") await copyFile("electron/server-title-guard.cjs", join(home, "server-title-guard.cjs"));
	const electron = process.env.LH_DSH_SMOKE_ELECTRON || createRequire(import.meta.url)("electron");
	const server = join(home, "server");
	await symlink(resolve(".next"), server, process.platform === "win32" ? "junction" : "dir");
	try {
		const child = spawn(electron, [resolve("tests/dsh/desktop.smoke.cjs")], {
			env: {
				...env, DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY,
				APPDATA: home, LOCALAPPDATA: home, LH_DSH_TEST_HOME: home, OPENROUTER_API_KEY: "local-fixture",
			},
			windowsHide: true, signal: t.signal, stdio: ["ignore", "pipe", "ignore"],
		});
		let verified = false;
		createInterface({ input: child.stdout }).on("line", line => {
			if (line === "DSH smoke: passed") verified = true;
			else if (/^DSH smoke: [a-z ]+$/.test(line)) t.diagnostic(line);
		});
		const [code] = await once(child, "close");
		assert.equal(code, 0);
		assert.ok(verified);
		assert.equal(requests.length, 10);
		assert.match(JSON.stringify(requests[9]!.messages), /Ask a quiz.*Switch topic/);
		const branch = JSON.stringify(requests[6]!.messages);
		assert.match(branch, /Shared classroom answer.*Approved example.*Independent input/);
		assert.doesNotMatch(branch, /Native pending/);
		assert.doesNotMatch(JSON.stringify(requests[7]!.messages), /Independent input/);
		const result = (index: number) => JSON.stringify(requests[index]!.messages.filter(message =>
			(message as { role: string }).role === "tool"));
		assert.doesNotMatch(result(2), /43371/);
		assert.match(result(4), /43371/);
	} finally {
		await unlink(server);
	}
});
