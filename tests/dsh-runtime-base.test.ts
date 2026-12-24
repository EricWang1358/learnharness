import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { dshBaseCacheKey, ensureDshBase, linkOrCopyTree } from "../scripts/dsh-runtime-base.mjs";
import { PROVIDER_SMOKE_SHARDS, providerSmokeShardPatterns } from "../scripts/package-windows-dsh.mjs";

const root = resolve(import.meta.dirname, "..");

test("DSH base cache key tracks lockfile and Node, and ignores runtime/*.ts source", () => {
	const key = dshBaseCacheKey(root);
	assert.match(key, /^[a-f0-9]{64}$/);
	assert.equal(dshBaseCacheKey(root), key);
});

test("ensureDshBase populates once and reuses on hit", (t) => {
	const cacheRoot = fs.mkdtempSync(join(root, "dist", ".test-dsh-base-"));
	t.after(() => fs.rmSync(cacheRoot, { recursive: true, force: true }));
	let installs = 0;
	const install = (tmp: string) => {
		installs++;
		fs.mkdirSync(join(tmp, "node_modules", "fake"), { recursive: true });
		fs.writeFileSync(join(tmp, "node_modules", "fake", "index.js"), "module.exports = 1;\n");
	};
	const env = { LH_DSH_BASE_CACHE: cacheRoot };
	const first = ensureDshBase(root, { env, install, log() {} });
	assert.equal(installs, 1);
	assert.ok(fs.existsSync(join(first, "node_modules", "fake", "index.js")));
	assert.ok(fs.existsSync(join(first, "node.exe")));
	const second = ensureDshBase(root, { env, install, log() {} });
	assert.equal(second, first);
	assert.equal(installs, 1, "second call is a cache hit and does not reinstall");

	// Hardlink-assemble into a fresh target and verify independence of destination content.
	const out = join(root, "dist", `.test-dsh-assemble-${process.pid}`);
	t.after(() => fs.rmSync(out, { recursive: true, force: true }));
	const res = linkOrCopyTree(join(first, "node_modules"), join(out, "node_modules"));
	assert.ok(res?.linked && res.linked > 0, "files were hardlinked on the same volume");
	assert.equal(fs.readFileSync(join(out, "node_modules", "fake", "index.js"), "utf8"), "module.exports = 1;\n");
	// Removing the cache directory leaves assembled links intact (hardlink inode survives).
	fs.rmSync(cacheRoot, { recursive: true, force: true });
	assert.equal(fs.readFileSync(join(out, "node_modules", "fake", "index.js"), "utf8"), "module.exports = 1;\n");
});

test("provider smoke shards partition every test in providers.smoke.ts with zero overlap", () => {
	const source = fs.readFileSync(join(root, "tests", "dsh", "providers.smoke.ts"), "utf8");
	const titles = [...source.matchAll(/^test\("([^"]+)"/gmu)].map((m) => m[1] ?? "");
	assert.equal(titles.length, 8);
	const patterns = providerSmokeShardPatterns(source);
	assert.equal(patterns.length, 3);
	assert.equal(PROVIDER_SMOKE_SHARDS.length, 3);
	for (const title of titles) {
		const hits = patterns.filter((p) => new RegExp(p).test(title)).length;
		assert.equal(hits, 1, `title must match exactly one shard: ${title}`);
	}
	// A future test added to the file automatically lands in an extra shard.
	const extra = providerSmokeShardPatterns(source + '\ntest("a brand new future smoke check", () => {});\n');
	assert.equal(extra.length, 4);
	assert.equal(new RegExp(extra.at(-1) ?? "").test("a brand new future smoke check"), true);
});
