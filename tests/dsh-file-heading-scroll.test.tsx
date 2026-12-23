import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import { mergeNote } from "../src/core/dsh-merge.ts";
import type { AccessLevel, WorkspaceFile, WorkspaceView } from "../src/core/dsh-workspace.ts";
import { installModalDom } from "./modal-dom.ts";

const originalPrefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { WorkspaceProvider, useWorkspace } = await import("../components/dsh/workspace.tsx");
const { WorkspacePanel } = await import("../components/dsh/panel.tsx");
const { drafts } = await import("../components/dsh/file-drafts.ts");
if (originalPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = originalPrefix;

const notePath = "Fixture/guide.md";
const textPath = "Fixture/raw.txt";
const markdown = [
	"# 总览",
	"",
	"## 第一章 导论",
	"",
	"导论内容。",
	"",
	"## 1.1 基本概念",
	"",
	"概念说明。",
	"",
	"## 二、核心概念：梯度下降",
	"",
	"梯度说明。",
	"",
	"## Foo & Bar",
	"",
	"English punctuation heading.",
	"",
	"## 标题（一）",
	"",
	"中文括号标题。",
	"",
	"## C# 教程",
	"",
	"包含井号的标题。",
	"",
	"## `code` 标题",
	"",
	"行内代码标题。",
	"",
	"## 练习",
	"",
	"第一处练习。",
	"",
	"## 练习",
	"",
	"第二处练习。",
	"",
	"## 练习",
	"",
	"第三处练习。",
	"",
	"## 第三章 总结",
	"",
	"总结内容。",
	"",
].join("\n");

const duplicatePriorityMd = [
	"# 优先级",
	"",
	"## 练习",
	"",
	"第一处。",
	"",
	"## 练习",
	"",
	"第二处。",
	"",
	"## 练习 1",
	"",
	"字面标题练习 1。",
	"",
].join("\n");

function file(path: string, content: string): WorkspaceFile {
	return { path, text: content, exists: true, revision: createHash("sha256").update(content).digest("hex") };
}

type JumpPayload = { course: string; path?: string; heading?: string };

function Harness({ course, onReady }: { course: string; onReady: (open: (p: JumpPayload) => void, close: () => void) => void }) {
	const w = useWorkspace()!;
	React.useEffect(() => {
		onReady(
			p => w.show({ tab: "files", course: p.course, path: p.path, heading: p.heading }),
			() => w.show(),
		);
	}, [onReady, w]);
	return <WorkspacePanel />;
}

async function mount(t: TestContext, options: {
	course: string;
	content?: string;
	permission?: AccessLevel;
	initialError?: string;
}) {
	const { course, content = markdown, permission = "workspace-write" } = options;
	const dom = parseHTML('<!doctype html><html><body><div id="outer-page"><main id="root"></main></div></body></html>');
	const space = { id: "fixture-space", name: "Fixture", root: "/fixture-only", output: "/fixture-only/output" };
	const state: WorkspaceView = {
		spaces: [space],
		active: space.id,
		courses: { [course]: { spaceId: space.id, mode: "learn", permission, notes: false } },
		flavor: { mode: "learn", autoNotes: false },
		defaultPermission: permission,
		permissions: [],
		defaultPermissions: [],
		tasks: [],
		approvals: [],
		traces: {},
		creator: {},
		interludeRunning: [],
	};
	const disk = new Map<string, WorkspaceFile>([
		[notePath, file(notePath, content)],
		[textPath, file(textPath, "Plain text line 1\n# Not a markdown heading\n")],
	]);
	const reads: string[] = [];
	const saves: { base: WorkspaceFile; text: string }[] = [];
	let pendingError = options.initialError;
	let nextHold: PromiseWithResolvers<void> | undefined;
	const holds: PromiseWithResolvers<void>[] = [];
	const listeners = new Map<string, Set<(data: string) => void>>();
	const connect = (): NotifySource => ({
		close() {},
		onOpen() {},
		onEvent(name, cb) {
			let set = listeners.get(name);
			if (!set) { set = new Set(); listeners.set(name, set); }
			set.add(cb);
		},
	});

	let scrollIntoViewCalls = 0;
	let windowScrollToCalls = 0;
	const outer = dom.document.querySelector<HTMLElement>("#outer-page")!;
	outer.scrollTop = 0;

	const globals = {
		React,
		document: dom.document,
		window: dom.window,
		Element: dom.window.Element,
		HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event,
		IS_REACT_ACT_ENVIRONMENT: true,
		getSelection: () => ({ anchorNode: null, focusNode: null, anchorOffset: 0, focusOffset: 0 }),
		fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
			assert.equal(url, "/api/dsh-workspace", "all requests are synthetic");
			if (init?.method !== "POST") return Response.json(state);
			const body = JSON.parse(String(init.body)) as
				| { action: "read"; course: string; path: string }
				| { action: "save"; course: string; base: WorkspaceFile; text: string };
			assert.equal(body.course, course);
			if (body.action === "read") {
				reads.push(body.path);
				if (pendingError) {
					const err = pendingError;
					pendingError = undefined;
					return Response.json({ error: err }, { status: 503 });
				}
				const found = disk.get(body.path);
				assert.ok(found, "fixture file must exist");
				return Response.json(found);
			}
			assert.equal(body.action, "save");
			saves.push({ base: body.base, text: body.text });
			const current = disk.get(body.base.path)!;
			const merged = mergeNote(body.base.text, current.text, body.text);
			const hold = nextHold;
			nextHold = undefined;
			if (hold) await hold.promise;
			if (!merged.ok) return Response.json({ ok: false, current, incoming: body.text });
			const updated = file(current.path, merged.text);
			disk.set(current.path, updated);
			return Response.json({ ok: true, file: updated, merged: current.revision !== body.base.revision });
		},
	};
	const descriptors = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) {
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	const restoreDom = installModalDom(dom);

	// Track and forbid outer-page scrolling helpers; provide deterministic geometry
	// for headings and the panel's .ds-scroll container.
	const origRect = dom.window.HTMLElement.prototype.getBoundingClientRect;
	const origScrollIntoView = dom.window.HTMLElement.prototype.scrollIntoView;
	const origScrollTo = dom.window.scrollTo;
	dom.window.scrollTo = () => { windowScrollToCalls++; };
	dom.window.HTMLElement.prototype.scrollIntoView = () => { scrollIntoViewCalls++; };
	dom.window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
		if (this.classList.contains("ds-scroll")) {
			return { top: 100, bottom: 600, left: 0, right: 420, width: 420, height: 500, x: 0, y: 100, toJSON() { return this; } } as DOMRect;
		}
		const article = this.closest(".ds-markdown");
		if (article && /^H[1-6]$/u.test(this.tagName)) {
			const headings = Array.from(article.querySelectorAll("h1, h2, h3, h4, h5, h6"));
			const idx = headings.indexOf(this);
			const scroller = article.closest<HTMLElement>(".ds-scroll");
			const scrollTop = scroller?.scrollTop ?? 0;
			// Place each heading 240px apart starting at y=160 when scrollTop=0.
			const top = 160 + idx * 240 - scrollTop;
			return { top, bottom: top + 32, left: 0, right: 380, width: 380, height: 32, x: 0, y: top, toJSON() { return this; } } as DOMRect;
		}
		return origRect ? origRect.call(this) : ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON() { return this; } } as DOMRect);
	};

	const textarea = dom.window.HTMLTextAreaElement.prototype;
	const beforeDefault = Object.getOwnPropertyDescriptor(textarea, "defaultValue");
	Object.defineProperty(textarea, "defaultValue", {
		configurable: true,
		get() { return this.textContent; },
		set(value: string) { this.textContent = value; },
	});

	let openFn: (p: JumpPayload) => void = () => { throw new Error("harness not ready"); };
	let closeFn: () => void = () => {};
	const app = createRoot(dom.document.querySelector("#root")!);
	t.after(async () => {
		try {
			await act(async () => {
				app.unmount();
				for (const h of holds) h.resolve();
			});
		} finally {
			dom.window.HTMLElement.prototype.getBoundingClientRect = origRect;
			dom.window.HTMLElement.prototype.scrollIntoView = origScrollIntoView;
			dom.window.scrollTo = origScrollTo;
			if (beforeDefault) Object.defineProperty(textarea, "defaultValue", beforeDefault);
			else Reflect.deleteProperty(textarea, "defaultValue");
			drafts.delete(course + "/" + notePath);
			restoreDom();
			for (const [key, descriptor] of descriptors) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});

	await act(async () => app.render(
		<PathnameContext.Provider value={"/chat/" + course}><ServerEventsProvider connect={connect}>
			<InteractionLayersProvider><LanguageProvider initial="zh"><WorkspaceProvider>
				<Harness course={course} onReady={(o, c) => { openFn = o; closeFn = c; }} />
			</WorkspaceProvider></LanguageProvider></InteractionLayersProvider>
		</ServerEventsProvider></PathnameContext.Provider>,
	));

	const scroller = () => {
		const el = dom.document.querySelector<HTMLElement>(".ds-panel .ds-scroll");
		if (el) {
			if (el.scrollTop === undefined) el.scrollTop = 0;
			Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 4000 });
			Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 500 });
		}
		return el;
	};
	const headingIndex = (matcher: (text: string) => boolean) => {
		const headings = Array.from(dom.document.querySelectorAll<HTMLElement>(".ds-markdown h1, .ds-markdown h2, .ds-markdown h3, .ds-markdown h4, .ds-markdown h5, .ds-markdown h6"));
		return headings.findIndex(h => matcher(h.textContent ?? ""));
	};
	const expectedScrollTop = (idx: number) => Math.max(0, 160 + idx * 240 - 100 - 12);
	const query = <T extends HTMLElement = HTMLElement>(selector: string) => dom.document.querySelector<T>(selector);
	const click = (el: HTMLButtonElement | null | undefined) => act(async () => {
		assert.ok(el);
		el.click();
	});
	const type = (input: HTMLTextAreaElement | null | undefined, value: string) => act(async () => {
		assert.ok(input);
		const setter = Object.getOwnPropertyDescriptor(textarea, "value")?.set;
		assert.ok(setter);
		input.focus();
		setter.call(input, value);
		input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		input.dispatchEvent(new dom.window.Event("keyup", { bubbles: true }));
	});
	const emit = (event: string, data: unknown) => act(async () => {
		const payload = JSON.stringify(data);
		for (const listener of listeners.get(event) ?? []) listener(payload);
	});
	const open = (path: string, heading?: string) => act(async () => {
		openFn({ course, path, heading });
	});
	const close = () => act(async () => { closeFn(); });

	return {
		dom,
		disk,
		reads,
		saves,
		outer,
		open,
		close,
		emit,
		scroller,
		headingIndex,
		expectedScrollTop,
		query,
		click,
		type,
		outerScrollCalls: () => ({ scrollIntoViewCalls, windowScrollToCalls }),
		holdNextSave() {
			const h = Promise.withResolvers<void>();
			holds.push(h);
			nextHold = h;
			return () => act(async () => { h.resolve(); });
		},
	};
}

test("matches Chinese, GFM, compact, loose, inline-code, C#, and duplicate headings inside .ds-scroll only", async t => {
	const v = await mount(t, { course: "fixture-heading-match" });
	const cases: [string, number][] = [
		["第一章 导论", 1],
		["第一章-导论", 1],
		["11-基本概念", 2],
		["1-1-基本概念", 2],
		["二核心概念梯度下降", 3],
		["二-核心概念-梯度下降", 3],
		["foo--bar", 4],
		["foo-bar", 4],
		["标题一", 5],
		["标题-一", 5],
		["C# 教程", 6],
		["code-标题", 7],
		["练习", 8],
		["练习-1", 9],
		["练习-2", 10],
		["第三章 总结", 11],
	];

	for (const [slug, idx] of cases) {
		await v.open(notePath, slug);
		const scroller = v.scroller();
		assert.ok(scroller, "panel scroll container is mounted");
		assert.equal(scroller.scrollTop, v.expectedScrollTop(idx), `heading "${slug}" should scroll to index ${idx}`);
	}

	// Passive preview remains passive: no interactive links or images rendered.
	assert.equal(v.query(".ds-markdown a"), null);
	assert.equal(v.query(".ds-markdown img"), null);
	// Outer page and scrollIntoView are never touched.
	assert.equal(v.outer.scrollTop, 0);
	assert.deepEqual(v.outerScrollCalls(), { scrollIntoViewCalls: 0, windowScrollToCalls: 0 });
	// Re-jumping within the same open file performs zero extra disk reads.
	assert.deepEqual(v.reads, [notePath]);
	assert.deepEqual(v.saves, []);
});

test("primary heading slug takes precedence over duplicate-heading suffix", async t => {
	const v = await mount(t, { course: "fixture-heading-priority", content: duplicatePriorityMd });
	await v.open(notePath, "练习-1");
	const scroller = v.scroller();
	assert.ok(scroller);
	const literalIdx = v.headingIndex(text => text === "练习 1");
	assert.equal(literalIdx, 3);
	assert.equal(scroller.scrollTop, v.expectedScrollTop(literalIdx));
});

test("repeated jump to the exact same heading re-scrolls without refetching, while refresh and unrelated folder move do not", async t => {
	const course = "fixture-heading-repeat";
	const v = await mount(t, { course });
	await v.open(notePath, "第三章 总结");
	const scroller = v.scroller()!;
	const target = v.expectedScrollTop(11);
	assert.equal(scroller.scrollTop, target);

	// User scrolls away manually.
	scroller.scrollTop = 250;

	// Window focus reload does not yank scroll back.
	await act(async () => { v.dom.window.dispatchEvent(new v.dom.window.Event("focus")); });
	assert.equal(scroller.scrollTop, 250);

	// Manual refresh button does not yank scroll back.
	await v.click(v.query<HTMLButtonElement>('.ds-doc button[aria-label="重新读取原件"]'));
	assert.equal(scroller.scrollTop, 250);

	// Unrelated folder move does not replace the panel token or yank scroll back.
	await v.emit("workspace-changed", { folderChange: { course, from: "Unrelated", to: "Renamed" } });
	assert.equal(scroller.scrollTop, 250);

	// Clicking the exact same heading link again re-scrolls immediately without another read.
	const readsBefore = v.reads.length;
	await v.open(notePath, "第三章 总结");
	assert.equal(scroller.scrollTop, target);
	assert.equal(v.reads.length, readsBefore);
});

test("missing heading and punctuation-only fragment still open the file without scrolling or errors", async t => {
	const v = await mount(t, { course: "fixture-heading-missing" });
	await v.open(notePath, "不存在的章节");
	assert.ok(v.query(".ds-markdown"), "markdown preview still opens");
	assert.equal(v.query(".ds-doc .ds-error"), null);
	assert.equal(v.scroller()?.scrollTop, 0);

	await v.open(notePath, "???");
	assert.ok(v.query(".ds-markdown"));
	assert.equal(v.query(".ds-doc .ds-error"), null);
	assert.equal(v.scroller()?.scrollTop, 0);
	// Plain text file ignores heading safely.
	await v.open(textPath, "Not a markdown heading");
	assert.ok(v.query(".ds-doc > pre"));
	assert.equal(v.query(".ds-doc .ds-error"), null);
});

test("heading jumps preserve unsaved drafts, edit mode, conflicts, and busy saves", async t => {
	const course = "fixture-heading-draft";
	const v = await mount(t, { course });
	const draftText = markdown + "\n我的未保存草稿。\n";
	await v.open(notePath);
	await v.click(v.query<HTMLButtonElement>('[data-testid="dsh-edit"]'));
	await v.type(v.query<HTMLTextAreaElement>('[data-testid="dsh-note-editor"]'), draftText);

	// Jump while actively editing keeps edit mode and exact draft.
	await v.open(notePath, "第三章 总结");
	assert.equal(v.query<HTMLTextAreaElement>('[data-testid="dsh-note-editor"]')?.value, draftText);
	assert.equal(v.query(".ds-markdown"), null);
	assert.deepEqual(v.saves, []);

	// Toggling back to preview does not fire a stale heading jump.
	await v.click(v.query<HTMLButtonElement>('[data-testid="dsh-edit"]'));
	assert.ok(v.query(".ds-markdown"));
	assert.equal(v.scroller()?.scrollTop, 0);

	// Jumping while dirty in preview scrolls without altering the draft.
	await v.open(notePath, "第三章 总结");
	assert.equal(v.scroller()?.scrollTop, v.expectedScrollTop(11));
	assert.equal(drafts.get(course + "/" + notePath)?.text, draftText);
	assert.equal(v.query<HTMLButtonElement>('[data-testid="dsh-save"]')?.disabled, false);

	// Reopening the file with a cached draft and a heading still lands in edit mode with the draft intact.
	await v.close();
	await v.open(notePath, "第一章 导论");
	assert.equal(v.query<HTMLTextAreaElement>('[data-testid="dsh-note-editor"]')?.value, draftText);
	assert.equal(v.query(".ds-markdown"), null);

	// Trigger a real merge conflict, hold a save busy, and verify heading jump disturbs nothing.
	const diskConflict = markdown.replace("总结内容。", "外部冲突版本。");
	const editedConflict = markdown.replace("总结内容。", "本地冲突草稿。");
	v.disk.set(notePath, file(notePath, diskConflict));
	await v.type(v.query<HTMLTextAreaElement>('[data-testid="dsh-note-editor"]'), editedConflict);
	await v.click(v.query<HTMLButtonElement>('[data-testid="dsh-save"]'));
	assert.ok(v.query('[data-testid="dsh-conflict"]'));
	const release = v.holdNextSave();
	await v.click(Array.from(v.dom.document.querySelectorAll<HTMLButtonElement>('[data-testid="dsh-conflict"] button')).find(b => b.textContent === "保存合并结果"));
	await v.open(notePath, "第一章 导论");
	assert.ok(v.query('[data-testid="dsh-conflict"]'), "conflict view stays mounted");
	assert.equal(v.query('[data-testid="dsh-conflict"] [role="status"]')?.textContent, "保存中…");
	await release();
});

test("read-only course still jumps to headings and retries after initial read failure", async t => {
	const v = await mount(t, { course: "fixture-heading-readonly", permission: "read-only", initialError: "暂时无法读取文件。" });
	await v.open(notePath, "第三章 总结");
	assert.equal(v.query(".ds-doc .ds-error")?.textContent, "暂时无法读取文件。");
	assert.equal(v.query(".ds-markdown"), null);

	// Manual retry loads the file and finishes the pending heading jump.
	await v.click(v.query<HTMLButtonElement>('.ds-doc button[aria-label="重新读取原件"]'));
	assert.equal(v.query(".ds-doc .ds-error"), null);
	assert.equal(v.scroller()?.scrollTop, v.expectedScrollTop(11));

	// Read-only restriction remains enforced.
	await v.click(v.query<HTMLButtonElement>('[data-testid="dsh-edit"]'));
	assert.equal(v.query<HTMLTextAreaElement>('[data-testid="dsh-note-editor"]')?.hasAttribute("readonly"), true);
	assert.equal(v.query<HTMLButtonElement>('[data-testid="dsh-save"]')?.disabled, true);
});
