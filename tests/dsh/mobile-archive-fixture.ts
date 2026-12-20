import assert from "node:assert/strict";
import { crc32, inflateRawSync } from "node:zlib";

// Independently read ZIP32 structures and verify both headers and member data.
export function openPhoneArchive(bytes: Buffer) {
	const files = new Map<string, Buffer>();
	const end = bytes.length - 22;
	assert.equal(bytes.readUInt32LE(end), 0x06054b50);
	assert.equal(bytes.readUInt16LE(end + 8), 4);
	assert.equal(bytes.readUInt16LE(end + 10), 4);
	let local = 0, record = bytes.readUInt32LE(end + 16);
	const start = record;
	assert.equal(record + bytes.readUInt32LE(end + 12), end);
	for (let n = 0; n < 4; n++) {
		assert.equal(bytes.readUInt32LE(record), 0x02014b50);
		assert.equal(bytes.readUInt32LE(record + 42), local);
		assert.equal(bytes.readUInt32LE(local), 0x04034b50);
		assert.deepEqual(bytes.subarray(local + 4, local + 30), bytes.subarray(record + 6, record + 32));
		const nameSize = bytes.readUInt16LE(record + 28);
		const name = bytes.toString("utf8", record + 46, record + 46 + nameSize);
		assert.match(name, /^[-A-Za-z0-9.]+$/);
		assert.equal(files.has(name), false);
		assert.equal(bytes.toString("utf8", local + 30, local + 30 + nameSize), name);
		const method = bytes.readUInt16LE(local + 8);
		assert.ok(method === 0 || method === 8);
		const offset = local + 30 + nameSize;
		local = offset + bytes.readUInt32LE(record + 20);
		const member = bytes.subarray(offset, local);
		const contents = method === 0 ? member : inflateRawSync(member, { maxOutputLength: 7 * 1024 * 1024 });
		assert.equal(contents.length, bytes.readUInt32LE(record + 24));
		assert.equal(crc32(contents), bytes.readUInt32LE(record + 16));
		files.set(name, contents);
		record += 46 + nameSize;
	}
	assert.equal(local, start);
	assert.equal(record, end);
	return files;
}
