import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { DSH_RUNTIME_FILES } from "../../scripts/dsh-runtime-files.mjs";

test("the packaged DSH runtime includes every relative TypeScript dependency", () => {
	const source = resolve(import.meta.dirname, "../../runtime/dsh");
	const files = new Set(DSH_RUNTIME_FILES);
	assert.ok(files.has("worker.ts"));
	for (const file of DSH_RUNTIME_FILES.filter(name => name.endsWith(".ts"))) {
		const contents = readFileSync(resolve(source, file), "utf8");
		for (const match of contents.matchAll(/(?:from|import)\s*\(?\s*["'](\.\/[^"']+)["']/g)) {
			const dependency = match[1]!.slice(2);
			assert.ok(files.has(dependency), `${file} imports ${match[1]}, which is missing from DSH_RUNTIME_FILES`);
		}
	}
});
