import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const [, , binary, scenario] = process.argv;
const owner = createRequire(import.meta.url)(binary);
const name = "lesson-1.md";
const id = "chat_1234_abcdef10";
const bytes = Buffer.from("# 二叉树\n\n沿 A → B → D 有两条边。\n", "utf8");
const path = join(process.cwd(), id, name);
assert.equal(owner("read"), false);
if (scenario === "refuse") {
	assert.equal(owner("start"), false);
	assert.equal(owner("live"), false);
	assert.equal(owner("stop"), true);
} else {
	assert.equal(owner("start"), true);
	assert.equal(owner("live"), true);
	assert.equal(owner("settings"), true);
	assert.equal(owner("read"), false);
	assert.equal(owner("publish", name, bytes), false);
	if (scenario === "existing") mkdirSync(id);
	if (scenario === "invalid" || scenario === "existing") {
		assert.equal(owner("course", scenario === "existing" ? id : "../" + id), false);
		assert.equal(owner("live"), false);
		assert.equal(owner("course", id), false);
	} else {
		assert.equal(owner("course", id), true);
		assert.equal(owner("course", "chat_another_1234abcd"), false);
		if (scenario === "success") {
			execFileSync(process.execPath, [import.meta.filename, binary, "refuse"], { windowsHide: true });
			assert.equal(owner("settings"), true);
			const result = owner("publish", name, bytes);
			assert.deepEqual(Object.keys(result).sort(), ["fileId", "sha256", "size", "volume"]);
			assert.match(result.fileId, /^[a-f0-9]{32}$/u);
			assert.match(result.volume, /^[a-f0-9]{16}$/u);
			assert.equal(result.size, bytes.byteLength);
			assert.equal(result.sha256, createHash("sha256").update(bytes).digest("hex"));
			assert.throws(() => readFileSync(path));
			assert.throws(() => renameSync(path, path + ".replaced"));
			assert.equal(owner("publish", "another.md", bytes), false);
			assert.equal(owner("read", path), false);
			const first = owner("read");
			assert.deepEqual(first, bytes);
			first.fill(0);
			assert.deepEqual(owner("read"), bytes, "the consumer cannot modify subsequent reads");
			assert.equal(owner("settings"), true);
			assert.deepEqual(readdirSync(id), [name]);
		} else {
			if (scenario === "collision") writeFileSync(path, "unchanged", { flag: "wx" });
			const [target, content] = {
				collision: [name, bytes], device: ["CON.md", bytes], traversal: ["../outside.md", bytes],
				invalidUtf8: [name, Buffer.from([0xc0, 0x80])], nul: [name, Buffer.from("a\0b")],
				tooLarge: [name, Buffer.alloc(32 * 1024 + 1, 65)],
			}[scenario];
			assert.equal(owner("publish", target, content), false);
			assert.equal(owner("live"), false);
			assert.equal(owner("read"), false);
			assert.equal(owner("publish", name, bytes), false);
			if (scenario === "collision") assert.equal(readFileSync(path, "utf8"), "unchanged");
			else assert.equal(existsSync(path), false);
			assert.equal(existsSync("outside.md"), false);
		}
	}
	assert.equal(owner("stop"), true);
	assert.equal(owner("stop"), true);
	assert.equal(owner("live"), false);
	assert.equal(owner("read"), false);
	assert.equal(owner("start"), false);
	if (scenario === "success") assert.deepEqual(readFileSync(path), bytes);
}
