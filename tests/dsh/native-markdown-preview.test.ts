import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, realpath, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { DSH_RUNTIME_FILES } from "../../scripts/dsh-runtime-files.mjs";
import { tutorFixture } from "./upstream.ts";

test("the native DSH Web owner previews its own committed Markdown via the official sidebar RPC", { timeout: 75_000 }, async t => {
	const { home, env, requests } = await tutorFixture(t, n => {
		if (n === 1) return { name: "write", input: { file_path: "preview-worksheet.md", content: "# Preview worksheet\n\nTwo plus two.\n合计：四。\n" } };
		if (n === 2) return { name: "present", input: { files: [{ path: "preview-worksheet.md" }] } };
		return "The worksheet is ready, but this reply is not its contents.";
	});
	const source = resolve(import.meta.dirname, "../../runtime/dsh");
	const staged = join(home, "server", "dsh");
	const workspace = join(home, "workspace");
	await mkdir(staged, { recursive: true });
	await mkdir(workspace);
	// The exact shipped source allowlist, with the already installed matching
	// lock's dependencies shared read-only. This is not a native installer run.
	for (const file of DSH_RUNTIME_FILES) await copyFile(join(source, file), join(staged, file));
	await symlink(await realpath(join(source, "node_modules")), join(staged, "node_modules"), process.platform === "win32" ? "junction" : "dir");
	const fixture = "native-markdown-preview.fixture.ts";
	await copyFile(join(source, fixture), join(staged, fixture));
	// Copy the official, CSS-free leaf byte-for-byte out of node_modules,
	// where Node's built-in TypeScript loader cannot run. Keep the host on
	// the same native loader as the shipped worker. In particular, the RPC
	// that resolves every plugin's display metadata has a five-second limit.
	const official = createRequire(join(source, "package.json")).resolve(
		"@deepseek-ai/dsh-client-ui-sidebar-documentpreview/src/client/rpc.ts");
	await copyFile(official, join(staged, "sidebar-rpc.fixture.ts"));
	let receipt: string | undefined;
	try {
		const { stdout } = await promisify(execFile)(process.execPath, [join(staged, fixture)], {
			cwd: workspace, env, timeout: 60_000, windowsHide: true, signal: t.signal, maxBuffer: 256 * 1024,
		});
		receipt = stdout.split(/\r?\n/).find(line => line === "native-markdown-preview=verified");
	} catch (error) {
		// Report only the fixture's fixed phase, never the child's stdout, raw
		// errors, private URLs, session identifiers, cookies or paths.
		const stderr = (error as { stderr?: string })?.stderr ?? "";
		const phase = /(?:^|\r?\n)native-markdown-preview=failed:(host|committed-file|browser-owner|compiled-profile(?:-host|-deliverables|-documentpreview|-workspace-files|-timeout|-transport|-refused)?|native-session-receipt|native-preview-page|native-file-bytes)(?:\r?\n|$)/.exec(stderr)?.[1];
		// Node's fixed loader codes are safe context if the child never entered the fixture.
		const loader = /\b(ERR_(?:MODULE_NOT_FOUND|UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING|PACKAGE_PATH_NOT_EXPORTED|UNSUPPORTED_TYPESCRIPT_SYNTAX)|SyntaxError)\b/.exec(stderr)?.[1];
		assert.fail("Native preview fixture did not complete: " + (phase ?? loader ?? "child-unavailable"));
	}
	assert.ok(receipt);
	assert.equal(requests.length, 3, "official view and file reads never call the synthetic provider");
	assert.ok(requests[0]?.tools.some(tool => tool.function.name === "write"));
	assert.ok(requests[1]?.tools.some(tool => tool.function.name === "present"));
});
