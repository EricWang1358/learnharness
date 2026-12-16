import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { buildWindowsLessonOwner } from "../scripts/build-windows-lesson-owner.mjs";
import { isolatedProfile } from "./fixtures/windows-private-beta-native-markdown/profile.mjs";
import { compileIsolated, nativeFixture } from "./fixtures/windows-private-beta-native-markdown/worker.mjs";

test("Windows x64 NTFS owner verifies the profile, retains the original and fails closed", {
	skip: !nativeFixture, timeout: 120_000,
}, async t => {
	const fixture = await isolatedProfile(t);
	const binary = compileIsolated(fixture.parent);
	const script = resolve(import.meta.dirname, "fixtures/windows-private-beta-native-markdown/exercise-owner.mjs");
	const run = (path: string, scenario: string, profile: typeof fixture) => {
		execFileSync(process.execPath, [script, path, scenario], {
			cwd: profile.workspace, windowsHide: true, stdio: "inherit", timeout: 15_000,
			env: { NODE_ENV: "test", SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, DSH_HOME: profile.home },
		});
	};
	await t.test("production binding denies a plain Node process without the packaged family", async () => {
		const folder = join(fixture.parent, "production");
		await mkdir(folder);
		const result = buildWindowsLessonOwner(folder, {
			compiler: process.env.LH_TEST_WINDOWS_CC, nodeSdk: process.env.LH_TEST_NODE_SDK,
		});
		assert.match(result.sha256, /^[0-9a-f]{64}$/u);
		run(join(folder, "lesson-owner.node"), "refuse", fixture);
	});
	for (const scenario of ["success", "existing", "invalid", "collision", "device", "traversal", "invalidUtf8", "nul", "tooLarge"]) {
		await t.test(scenario, async subtest => run(binary, scenario, await isolatedProfile(subtest)));
	}
	await t.test("a different marker cannot grant ownership", async () => {
		await writeFile(join(fixture.root, ".learnharness-dsh-private-beta-product-profile-v1"), "wrong\n");
		run(binary, "refuse", fixture);
	});
});
