import test from "node:test";
import assert from "node:assert/strict";
import { phoneArchive } from "../../components/dsh/mobile-archive.ts";
import { openPhoneArchive } from "./mobile-archive-fixture.ts";

test("phone ZIP preserves the plugin, Unicode study content and localized offline guide with portable fixed filenames", async () => {
	const name = "dsh-go-learnh-0.1.1.tgz";
	const bytes = new Uint8Array([0x1f, 0x8b, 8, 0, 255, 41]);
	const json = JSON.stringify({ title: "../目录/\u202e.exe", materials: [{ text: "未测 · 📚\r\n".repeat(32_000) }] });
	const html = "<html>多样的中文题目 &amp; study</html>";
	for (const english of [true, false]) {
		const zip = Buffer.from(await phoneArchive(json, html, { name, bytes }, english));
		const files = openPhoneArchive(zip);
		assert.deepEqual([...files.keys()], ["01-Start.txt", "LearnH.json", "LearnH.html", name]);
		assert.equal(files.get("LearnH.json")!.toString(), json);
		assert.equal(files.get("LearnH.html")!.toString(), html);
		assert.ok(files.get("01-Start.txt")!.includes(name));
		assert.ok(files.get("01-Start.txt")!.includes(english ? "local engine" : "从本地导入"));
		assert.deepEqual(files.get(name), Buffer.from(bytes));
		assert.ok(zip.length < Buffer.byteLength(json) / 4);
	}
});

test("phone ZIP rejects arbitrary entry names and missing plugin bytes", async () => {
	for (const name of ["../study.tgz", "LearnH.json", "dsh-go-learnh-1.0.1.tgz\n", "x/../dsh-go-learnh-1.0.1.tgz"]) {
		await assert.rejects(phoneArchive("{}", "", { name, bytes: new Uint8Array([1]) }, false), /Invalid/);
	}
	await assert.rejects(phoneArchive("{}", "", { name: "dsh-go-learnh-1.0.1.tgz", bytes: new Uint8Array() }, true), /Invalid/);
});
