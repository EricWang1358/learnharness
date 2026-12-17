import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DSH_RUNTIME_FILES } from "../scripts/dsh-runtime-files.mjs";
import packDshServer from "../scripts/pack-dsh-server.cjs";

test("Windows installer accepts only current DSH sources and refuses private modules or stale workers", t => {
	const fixtureDir = mkdtempSync(join(tmpdir(), "lh-windows-stage-"));
	t.after(() => rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 4 }));
	// A runner's temp path may be an alias. Start this fixture at its
	// canonical root; the packager must still reject redirected stages.
	const projectDir = realpathSync.native(fixtureDir);
	const staged = join(projectDir, ".next", "dsh");
	const source = join(projectDir, "runtime", "dsh");
	const server = join(projectDir, ".next", "standalone");
	const appOutDir = join(projectDir, "app");
	const pack = () => packDshServer({ appOutDir, packager: { info: { projectDir } } });
	for (const dir of [source, join(staged, "node_modules"), join(server, ".next")]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(server, "server.js"), "");
	writeFileSync(join(server, ".next", "BUILD_ID"), "test");
	for (const name of DSH_RUNTIME_FILES) {
		writeFileSync(join(source, name), name);
		writeFileSync(join(staged, name), name);
	}
	for (const name of ["node.exe", "LICENSE-node"]) writeFileSync(join(staged, name), "");
	writeFileSync(join(staged, "windows-product.ts"), "private");
	assert.throws(pack, /Unexpected DSH runtime file/);
	rmSync(join(staged, "windows-product.ts"));
	writeFileSync(join(staged, "worker.ts"), "stale");
	assert.throws(pack, /Outdated DSH runtime/);
	writeFileSync(join(staged, "worker.ts"), "worker.ts");
	rmSync(join(staged, "workspace.ts"));
	assert.throws(pack, /Incomplete DSH runtime/);
	writeFileSync(join(staged, "workspace.ts"), "workspace.ts");
	pack();
	for (const name of DSH_RUNTIME_FILES) {
		assert.equal(readFileSync(join(appOutDir, "resources", "server", "dsh", name), "utf8"), name);
	}
});
