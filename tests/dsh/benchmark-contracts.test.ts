import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

// CI checks workload and correctness, never wall-clock speed on a shared
// runner. Exercise the same CLI and JSON reports used for release comparisons.
const root = resolve(import.meta.dirname, "../..");
async function benchmark(t: TestContext, script: string, ...args: string[]) {
	const dir = await mkdtemp(join(tmpdir(), "lh-bench-test-"));
	t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
	const output = join(dir, "report.json");
	if (script.startsWith("dsh-plugin/")) {
		const manifest = JSON.parse(await readFile(join(root, "dsh-plugin/package.json"), "utf8"));
		assert.ok(manifest.files.includes(script.slice("dsh-plugin/".length)), `missing from npm package: ${script}`);
	}
	const loader = script.startsWith("scripts/") ? ["--import", "tsx"] : [];
	await promisify(execFile)(process.execPath, [...loader, script, ...args, "--out", output], {
		cwd: root, windowsHide: true, signal: t.signal,
		env: { ...process.env, LH_DATA_DIR: join(dir, "data"), LH_AUTH_FILE: join(dir, "auth.json") },
	});
	return JSON.parse(await readFile(output, "utf8"));
}

test("the plugin refresh benchmark detects rewritten lessons without synchronous Markdown reads", async t => {
	const report = await benchmark(t, "dsh-plugin/bench/refresh.mjs");
	assert.equal(report.baseline, false);
	assert.equal(report.validationPassed, true);
	assert.equal(report.p01.notes.syncMarkdownReadsPerExtraPoll, 0);
	assert.equal(report.p02.cacheAvailable, true);
	assert.equal(report.p02.questions, 1000);
	assert.deepEqual(report.p02.changes.map((row: { matched: boolean }) => row.matched), [true, true, true]);
});

test("desktop refresh rechecks restored notes without rereading idle classroom bodies", async t => {
	const report = await benchmark(t, "scripts/bench-desktop-refresh.mjs", "--smoke");
	assert.ok(report.checks.length > 0);
	for (const item of report.checks) assert.equal(item.pass, true, item.name);
	for (const { syncReadsPerExtraPoll: reads } of [report.notes, report.control]) {
		assert.equal(reads.markdown, 0);
		assert.equal(reads.chats, 0);
		assert.ok(reads.index > 0, "the instrumented refresh must actually run");
	}
});

test("a desktop retry benchmark crosses a transaction boundary and verifies the delivered answers", async t => {
	const report = await benchmark(t, "scripts/bench-desktop-retests.mjs", "--smoke", "--check-reads", "--check-delivery");
	assert.equal(report.checked, 17);
	assert.equal(report.readCheck, true);
	assert.equal(report.deliveryCheck, true);
	assert.equal(report.probes.delivery.writeTransactions, 2);
	assert.equal(report.probes.delivery.bodyDecodes, 2);
});

test("the plugin benchmarks recover delayed reviews and detect equal-clock edits", async t => {
	const links = await benchmark(t, "dsh-plugin/bench/review-links.mjs", "--smoke");
	assert.equal(links.validationPassed, true);
	assert.equal(links.hot.retestsWhileWaiting.readsPerList, links.parameters.page);
	assert.equal(links.checks.length, 3);
	for (const check of links.checks) assert.equal(check.correct, check.expected, check.name);
	const versions = await benchmark(t, "dsh-plugin/bench/review-versions.mjs", "--smoke");
	assert.equal(versions.validationPassed, true);
	assert.ok(versions.scenarios.length > 0);
	for (const scenario of versions.scenarios) assert.equal(scenario.detectedChanges, versions.runs);
});

test("the shipped retry benchmark checks cache reuse and equivalent replay on both paths", async t => {
	const report = await benchmark(t, "dsh-plugin/bench/retry-projection.mjs", "--smoke", "--check-retention");
	assert.equal(report.retentionPassed, true);
	assert.deepEqual(report.scenarios.map((s: { mode: string }) => s.mode), ["retry", "direct"]);
	for (const sample of report.scenarios) assert.equal(sample.reused, report.runs);
});
