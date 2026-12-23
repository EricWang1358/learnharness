import React, { act } from "react";
import assert from "node:assert/strict";
import { it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { MessageResponse } from "../components/ai-elements/message.tsx";
import { fileTarget, type FileTarget } from "../components/md-file-links.tsx";

(globalThis as { React?: typeof React }).React = React;
const root = "E:\\班级";
const files = { root, open: () => assert.fail("render must not open files") };
const doc = (source: string, active = true) => parseHTML(`<html><body>${renderToStaticMarkup(
	<MessageResponse courseFiles={active ? files : undefined}>{source}</MessageResponse>,
)}</body></html>`).document;

it("maps only local members with one decoded fragment", () => {
	for (const prefix of ["", "./", "e:/班级/", "E:\\班级\\", "file:///E:/班级/", "file://localhost/E:/班级/"]) {
		assert.deepEqual(fileTarget(prefix + "笔记/课%201.md#%E9%A2%98", root), { path: "笔记/课 1.md", heading: "题" });
	}
	assert.deepEqual(fileTarget("file:///work/a.md", "/work"), { path: "a.md" });
	for (const href of ["/work/a.md", "E:/班级二/a.md", "file://host/E:/班级/a.md", "//host/x", "file:relative", "../a", "%2e%2e/a", "a/%252e%252e/b", "a%5c..%5cb", "a.md?course=B", "a.md#%xx", "a%00", "E:note", "NUL.txt", ".DSHLearn/a", "javascript:alert", "data:x",
		".git/config", "notes/%2Eenv.local", "a/.ssh/id", "NODE_MODULES/a", ".npmrc", "auth.json", "file:///E:/%E7%8F%AD%E7%BA%A7/a.key"]) {
		assert.equal(fileTarget(href, root), undefined, href);
	}
});

it("keeps labels and rejects raw HTML, unsafe paths and non-classroom actions", () => {
	for (const source of ["[标签](./.env)", '<a href="./课.md" data-source="课.md">标签</a>', '<course-file source="课.md">标签</course-file>',
		"[标签](../课.md)", "[标签](file:///F:/课.md)", "[标签](javascript:bad)", "[标签](//outside/x)"]) {
		const page = doc(source);
		assert.equal(page.body.textContent, "标签", source);
		assert.equal(page.querySelector("button,a"), null, source);
	}
	assert.equal(doc("[标签](./课.md)", false).querySelector("button,a"), null);
	assert.equal(doc("[**例题**](file:///E:/班级/课.md)").querySelector("button strong")?.textContent, "例题");
	assert.equal(doc("[例题](https://example.org)").querySelector('button[data-streamdown="link"]')?.textContent, "例题");
	assert.equal(doc("[![x](https://example.org/x)](a.md)").querySelector("img"), null);
});

it("turns a partial citation into a button only on completion, and revokes it on unbinding", async () => {
	const { window, document } = parseHTML("<html><body><div></div></body></html>");
	const previous = Object.getOwnPropertyDescriptors(globalThis);
	const globals = { window, document, IS_REACT_ACT_ENVIRONMENT: true };
	Object.assign(globalThis, globals);
	const host = document.querySelector("div")!;
	const app = createRoot(host);
	const opened: FileTarget[] = [];
	const bound = { root, open: (target: FileTarget) => opened.push(target) };
	const source = "[讲义](./第一章.md#练习%201";
	try {
		await act(async () => app.render(<MessageResponse streaming courseFiles={bound}>{source}</MessageResponse>));
		assert.equal(host.textContent, "讲义");
		assert.equal(host.querySelector("button"), null);
		await act(async () => app.render(<MessageResponse streaming courseFiles={bound}>{source + ")"}</MessageResponse>));
		assert.deepEqual(opened, []);
		host.querySelector("button")!.click();
		assert.deepEqual(opened, [{ path: "第一章.md", heading: "练习 1" }]);
		await act(async () => app.render(<MessageResponse streaming>{source + ")"}</MessageResponse>));
		assert.equal(host.querySelector("button"), null);
	} finally {
		await act(async () => app.unmount());
		for (const key of Object.keys(globals)) {
			if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
});
