import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { DSH_RUNTIME_FILES, DSH_WINDOWS_PRODUCT_FILES } from "../../scripts/dsh-runtime-files.mjs";

test("the packaged DSH runtime includes every relative TypeScript dependency", () => {
	const source = resolve(import.meta.dirname, "../../runtime/dsh");
	const files = new Set(DSH_RUNTIME_FILES);
	assert.ok(files.has("worker.ts"));
	assert.ok(files.has("native-workspace.patch.yml"));
	const lock = JSON.parse(readFileSync(resolve(source, "package-lock.json"), "utf8"));
	assert.ok(DSH_WINDOWS_PRODUCT_FILES.every(file => !files.has(file)));
	assert.ok(!files.has("lesson-owner.node"));
	const product = new Set([...files, ...DSH_WINDOWS_PRODUCT_FILES]);
	assert.ok(product.has("windows-product.patch.yml"));
	for (const file of Array.from(product).filter(name => name.endsWith(".ts"))) {
		const contents = readFileSync(resolve(source, file), "utf8");
		if (files.has(file)) {
			for (const match of contents.matchAll(/^import (?!type).*? from ["']((?:@[^/"']+\/)?[^/"']+)/gm)) {
				const name = match[1]!;
				if (name.startsWith(".") || name.startsWith("node:")) continue;
				const dependency = lock.packages["node_modules/" + name];
				assert.ok(dependency && !dependency.dev, `${file} needs a production dependency: ${name}`);
			}
		}
		for (const match of contents.matchAll(/(?:from|import)\s*\(?\s*["'](\.\/[^"']+)["']/g)) {
			const dependency = match[1]!.slice(2);
			if (file === "worker.ts" && dependency === "windows-product.ts") {
				assert.ok(match[0].startsWith("import(") && product.has(dependency));
				continue;
			}
			assert.ok((files.has(file) ? files : product).has(dependency), `${file} imports missing ${match[1]}`);
		}
	}
});
