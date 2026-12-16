import assert from "node:assert/strict";
import test from "node:test";
import { decodeOfficialMarkdownPreview, MAX_OFFICIAL_MARKDOWN_PREVIEW_BYTES } from "../../components/dsh-preview/official-markdown-input.ts";

test("decodes only the supplied current byte view, including Unicode and the exact ceiling", () => {
	const view = new TextEncoder().encode("bad 笔记 ✓ suffix");
	assert.equal(decodeOfficialMarkdownPreview(view.subarray(4, view.length - 7)), "笔记 ✓");
	assert.equal(decodeOfficialMarkdownPreview(new Uint8Array(MAX_OFFICIAL_MARKDOWN_PREVIEW_BYTES).fill(0x61))?.length,
		MAX_OFFICIAL_MARKDOWN_PREVIEW_BYTES);
	assert.equal(decodeOfficialMarkdownPreview(new Uint8Array()), "");
});

test("rejects oversize, malformed UTF-8, embedded NUL, detached or shared bytes", () => {
	const detached = new Uint8Array([0x41]);
	structuredClone(detached, { transfer: [detached.buffer] });
	for (const bytes of [
		new Uint8Array(MAX_OFFICIAL_MARKDOWN_PREVIEW_BYTES + 1), new Uint8Array([0xc0, 0x80]),
		new Uint8Array([0x41, 0, 0x42]), detached, new Uint8Array(new SharedArrayBuffer(4)),
	]) assert.equal(decodeOfficialMarkdownPreview(bytes), null);
});
