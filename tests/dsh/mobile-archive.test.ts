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
		assert.ok(files.get("01-Start.txt")!.includes(english ? "optional beta" : "Beta 测试版 · 可选"));
		assert.ok(files.get("01-Start.txt")!.includes(english ? "does not sync automatically" : "不会自动同步"));
		assert.ok(files.get("01-Start.txt")!.includes(english ? "local engine" : "从本地导入"));
		assert.ok(files.get("01-Start.txt")!.includes(english ? "Downloads" : "下载"));
		assert.ok(files.get("01-Start.txt")!.includes("2.2.0"));
		assert.deepEqual(files.get(name), Buffer.from(bytes));
		assert.ok(zip.length < Buffer.byteLength(json) / 4);
	}
});

test("Android ZIP entries share the local export day without disclosing the time", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: new Date(2028, 1, 29, 23, 45, 30) });
	const zip = Buffer.from(await phoneArchive("[]", "study", { name: "dsh-go-learnh-0.1.1.tgz", bytes: new Uint8Array([1]) }, true));
	assert.equal(openPhoneArchive(zip).size, 4); // also checks matching local and central headers
	let start = 0;
	for (let i = 0; i < 4; i++) {
		assert.equal(zip.readUInt16LE(start + 10), 0);
		const dosDay = zip.readUInt16LE(start + 12);
		assert.deepEqual([1980 + (dosDay >>> 9), (dosDay >>> 5) & 15, dosDay & 31], [2028, 2, 29]);
		start += 30 + zip.readUInt16LE(start + 26) + zip.readUInt32LE(start + 18);
	}
});

test("webviews without raw DEFLATE can still export an uncompressed phone kit", async () => {
	const original = globalThis.CompressionStream;
	try {
		globalThis.CompressionStream = class extends original {
			constructor(format: CompressionFormat) {
				if (format === "deflate-raw") throw new TypeError("Unsupported compression");
				super(format);
			}
		};
		const html = "<p>课程</p>".repeat(800);
		const zip = Buffer.from(await phoneArchive("[]", html, { name: "dsh-go-learnh-0.1.1.tgz", bytes: new Uint8Array([1]) }, false));
		assert.equal(zip.readUInt16LE(8), 0);
		assert.equal(openPhoneArchive(zip).get("LearnH.html")!.toString(), html);
	} finally {
		globalThis.CompressionStream = original;
	}
});

test("phone ZIP rejects arbitrary entry names and missing plugin bytes", async () => {
	for (const name of ["../study.tgz", "LearnH.json", "dsh-go-learnh-1.0.1.tgz\n", "x/../dsh-go-learnh-1.0.1.tgz"]) {
		await assert.rejects(phoneArchive("{}", "", { name, bytes: new Uint8Array([1]) }, false), /Invalid/);
	}
	await assert.rejects(phoneArchive("{}", "", { name: "dsh-go-learnh-1.0.1.tgz", bytes: new Uint8Array() }, true), /Invalid/);
});
