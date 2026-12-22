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
import type { AssistantInfo, FileEntry, WorkspaceFile, WorkspaceView } from "../src/core/dsh-workspace.ts";
import { installModalDom } from "./modal-dom.ts";

const originalPrefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { WorkspaceProvider, useWorkspace } = await import("../components/dsh/workspace.tsx");
const { WorkspacePanel } = await import("../components/dsh/panel.tsx");
const { drafts } = await import("../components/dsh/file-drafts.ts");
if (originalPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = originalPrefix;

const main = "Fixture/lesson.md";
const other = "Fixture/other.md";
const text = (line: string) => "# Fixture\r\n\r\n" + line + "\r\nEnd.\r\n";
const base = text("Original lesson.");
const ours = text("First learner draft.");
const diskA = text("External revision A.");
const diskB = text("External revision B.");
const reviewed = text("  My manual reconciliation.  ");
const newer = text("I edited the next reconciliation explicitly.");
const neighbor = text("Unrelated file.");
const neighborDraft = text("My draft for the unrelated file.");
type Save = { action: "save"; course: string; base: WorkspaceFile; text: string };
type Resolve = { action: "resolve"; task: string; next: "merge"; revision: string; text: string };
type FileRequest = Save | Resolve | { action: "read"; course: string; path: string } | { action: "task"; task: string };

function file(path: string, content: string): WorkspaceFile {
	return { path, text: content, exists: true, revision: createHash("sha256").update(content).digest("hex") };
}

function OpenFiles({ course }: { course: string }) {
	const w = useWorkspace()!;
	return <>
		<button data-testid="fixture-directory" onClick={() => w.show({ tab: "files", course })}>Fixture directory</button>
		<button data-testid="fixture-workspace-reload" onClick={() => void w.reload()}>Reload workspace metadata</button>
		<button data-testid="fixture-main" onClick={() => w.show({ tab: "files", course, path: main })}>Fixture main</button>
		<button data-testid="fixture-other" onClick={() => w.show({ tab: "files", course, path: other })}>Fixture other</button>
		<button data-testid="fixture-assistant" onClick={() => w.show({ tab: "tasks", course })}>Fixture assistant</button>
		<button data-testid="fixture-close" onClick={() => w.show()}>Fixture close</button>
	</>;
}

async function mount(t: TestContext, course: string, assistant = false, locale: "zh" | "en" = "zh", directory?: Map<string, FileEntry[]>) {
	const dom = parseHTML('<!doctype html><html><body><main id="root"></main></body></html>');
	const space = { id: "fixture-space", name: "Fixture", root: "/fixture-only", output: "/fixture-only/output" };
	const task: AssistantInfo = {
		id: "fixture-assistant-merge", course, title: "Assistant fixture", kind: "work", status: "conflict",
		stage: "修改冲突", created: 1, updated: 1, permission: "workspace-write",
	};
	const state: WorkspaceView = {
		spaces: [space], active: space.id, courses: { [course]: { spaceId: space.id, mode: "learn", permission: "workspace-write", notes: false } },
		flavor: { mode: "learn", autoNotes: false }, defaultPermission: "workspace-write",
		permissions: [], defaultPermissions: [], tasks: assistant ? [task] : [], approvals: [], traces: {}, creator: {}, interludeRunning: [],
	};
	const disk = new Map([[main, file(main, base)], [other, file(other, neighbor)]]);
	const saves: Save[] = [], resolutions: Resolve[] = [];
	const directoryReads: string[] = [];
	let directoryFailure: string | undefined;
	const holds: PromiseWithResolvers<void>[] = [];
	let next: PromiseWithResolvers<void> | undefined;
	const loadedFile = (path: string) => {
		const found = disk.get(path);
		assert.ok(found, "fixture paths only");
		return found;
	};
	const afterHeld = async (response: Response) => {
		const hold = next;
		next = undefined;
		if (hold) await hold.promise;
		return response;
	};
	const globals = {
		React, document: dom.document, window: dom.window, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true,
		getSelection: () => ({ anchorNode: null, focusNode: null, anchorOffset: 0, focusOffset: 0 }),
		fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
			assert.equal(url, "/api/dsh-workspace", "all course traffic is synthetic");
			if (init?.method !== "POST") return Response.json(state);
			const request = JSON.parse(String(init.body)) as FileRequest | { action: "list"; course: string; at: string };
			if (request.action === "task" || request.action === "resolve") {
				assert.equal(assistant, true);
				assert.equal(request.task, task.id);
				if (request.action === "task") return Response.json({ request: task.title, current: file(main, diskA), incoming: ours, tools: [] });
				resolutions.push(request);
				return afterHeld(Response.json({ ok: true }));
			}
			assert.equal(request.course, course);
			if (request.action === "read") return Response.json(loadedFile(request.path));
			if (request.action === "list") {
				assert.ok(directory, "directory listing is enabled only for its fixture");
				directoryReads.push(request.at);
				const failure = directoryFailure;
				directoryFailure = undefined;
				return afterHeld(failure ? Response.json({ error: failure }, { status: 503 }) : Response.json(directory.get(request.at) ?? []));
			}
			assert.equal(request.action, "save", "typing, preview and reopening cannot autosave");
			saves.push(request);
			const current = loadedFile(request.base.path);
			assert.deepEqual(request.base, file(current.path, request.base.text), "snapshot includes the exact revision and contents");
			const result = mergeNote(request.base.text, current.text, request.text);
			const response = result.ok
				? { ok: true, file: file(current.path, result.text), merged: current.revision !== request.base.revision }
				: { ok: false, current, incoming: request.text };
			if (response.ok) disk.set(current.path, response.file!);
			return afterHeld(Response.json(response));
		},
	};
	const descriptors = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	const restoreDom = installModalDom(dom);
	const textarea = dom.window.HTMLTextAreaElement.prototype;
	const beforeDefault = Object.getOwnPropertyDescriptor(textarea, "defaultValue");
	Object.defineProperty(textarea, "defaultValue", {
		configurable: true, get() { return this.textContent; }, set(value: string) { this.textContent = value; },
	});
	const app = createRoot(dom.document.querySelector("#root")!);
	t.after(async () => {
		try {
			await act(async () => { app.unmount(); for (const h of holds) h.resolve(); });
		} finally {
			if (beforeDefault) Object.defineProperty(textarea, "defaultValue", beforeDefault);
			else Reflect.deleteProperty(textarea, "defaultValue");
			drafts.delete(course + "/" + main);
			drafts.delete(course + "/" + other);
			restoreDom();
			for (const [key, descriptor] of descriptors) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	const connect = (): NotifySource => ({ close() {}, onOpen() {}, onEvent() {} });
	await act(async () => app.render(
		<PathnameContext.Provider value={"/chat/" + course}><ServerEventsProvider connect={connect}>
			<InteractionLayersProvider><LanguageProvider initial={locale}><WorkspaceProvider>
				<OpenFiles course={course} /><WorkspacePanel />
			</WorkspaceProvider></LanguageProvider></InteractionLayersProvider>
		</ServerEventsProvider></PathnameContext.Provider>,
	));
	const query = <T extends HTMLElement = HTMLElement,>(selector: string) => dom.document.querySelector<T>(selector);
	const id = (name: string) => query<HTMLButtonElement>('[data-testid="' + name + '"]');
	const editor = () => query<HTMLTextAreaElement>('[data-testid="dsh-note-editor"]');
	const conflict = () => query('[data-testid="dsh-conflict"]');
	const resolution = () => conflict()?.querySelector<HTMLTextAreaElement>("textarea");
	const conflictButton = (name: string) => [...(conflict()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(b => b.textContent === name);
	const click = (button: HTMLButtonElement | null | undefined) => act(async () => {
		assert.ok(button);
		assert.equal(button.disabled, false);
		button.click();
	});
	const type = (input: HTMLTextAreaElement | null | undefined, value: string) => act(async () => {
		assert.ok(input);
		const native = Object.getOwnPropertyDescriptor(textarea, "value")?.set;
		assert.ok(native);
		input.focus();
		native.call(input, value);
		input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		input.dispatchEvent(new dom.window.Event("keyup", { bubbles: true }));
	});
	const begin = async () => {
		await click(id("fixture-main"));
		await click(id("dsh-edit"));
		await type(editor(), ours);
		disk.set(main, file(main, diskA));
		await click(id("dsh-save"));
		assert.ok(conflict(), "the fixture produces a real overlapping merge");
		assert.deepEqual(saves[0], { action: "save", course, base: file(main, base), text: ours });
		await type(resolution(), reviewed);
		assert.equal(resolution()?.value, reviewed);
	};
	return { begin, saves, resolutions, disk, directoryReads, id, query, editor, conflict, resolution, conflictButton, type, click,
		failDirectory(message: string) { directoryFailure = message; },
		hold() {
			assert.equal(next, undefined);
			const held = Promise.withResolvers<void>();
			holds.push(held);
			next = held;
			return () => act(async () => { held.resolve(); });
		},
	};
}

test("successive file conflicts keep the submitted reconciliation and its chosen base until explicit save", async t => {
	const v = await mount(t, "fixture-double-conflict");
	await v.begin();
	v.disk.set(main, file(main, diskB));
	const field = v.resolution();
	const status = v.conflict()?.querySelector('[role="status"]');
	assert.ok(field);
	assert.equal(field.hasAttribute("readonly"), false);
	assert.ok(status, "saving status is available before the submission begins");
	assert.equal(status.textContent, "");
	const settle = v.hold();
	await v.click(v.conflictButton("保存合并结果"));
	assert.equal(v.resolution(), field, "the pending textarea stays mounted and selectable");
	assert.equal(field.hasAttribute("readonly"), true);
	assert.equal(field.disabled, false);
	assert.equal(v.conflictButton("从原件编辑")?.disabled, true);
	assert.equal(v.conflictButton("从新版本编辑")?.disabled, true);
	assert.equal(status.textContent, "保存中…");
	assert.equal(v.conflict()?.querySelector('[role="status"]') === status, true);
	await settle();
	assert.equal(v.resolution()?.hasAttribute("readonly"), false);
	assert.equal(v.conflict()?.querySelector('[role="status"]')?.textContent, "");
	assert.deepEqual(v.saves[1], { action: "save", course: "fixture-double-conflict", base: file(main, diskA), text: reviewed });
	assert.equal(v.disk.get(main)?.text, diskB);
	assert.equal(v.resolution()?.value, diskB, "review still begins from the current original");
	await v.click(v.conflictButton("从新版本编辑"));
	assert.equal(v.resolution()?.value, reviewed, "newest submitted reconciliation is still available verbatim");
	assert.deepEqual(drafts.get("fixture-double-conflict/" + main), { base: file(main, diskA), text: reviewed });
	await v.type(v.resolution(), newer);
	assert.equal(v.saves.length, 2, "reading and editing never resend");
	await v.click(v.conflictButton("保存合并结果"));
	assert.deepEqual(v.saves[2], { action: "save", course: "fixture-double-conflict", base: file(main, diskB), text: newer });
	assert.equal(v.disk.get(main)?.text, newer);
	assert.equal(v.disk.get(other)?.text, neighbor);
	assert.equal(v.conflict(), null);
});

test("switching Files views during a refusal preserves separate drafts and the exact reconciliation base", async t => {
	const v = await mount(t, "fixture-refused-after-switch");
	await v.begin();
	v.disk.set(main, file(main, diskB));
	const settle = v.hold();
	await v.click(v.conflictButton("保存合并结果"));
	await v.click(v.id("fixture-other"));
	await v.click(v.id("dsh-edit"));
	await v.type(v.editor(), neighborDraft);
	await settle();
	assert.equal(v.editor()?.value, neighborDraft, "late refusal does not replace the other file view");
	assert.equal(v.disk.get(other)?.text, neighbor);
	await v.click(v.id("fixture-main"));
	await v.click(v.conflictButton("从新版本编辑"));
	assert.equal(v.resolution()?.value, reviewed, "reopen keeps the sent draft despite the intervening view");
	assert.equal(v.saves.length, 2);
	await v.click(v.id("fixture-other"));
	assert.equal(v.editor()?.value, neighborDraft);
});

test("an accepted reconciliation cannot clear a newer edit from a reopened Files view", async t => {
	const v = await mount(t, "fixture-accepted-after-reopen");
	await v.begin();
	const settle = v.hold();
	await v.click(v.conflictButton("保存合并结果"));
	assert.equal(v.disk.get(main)?.text, reviewed, "the original accepted attempt is not canceled");
	await v.click(v.id("fixture-close"));
	await v.click(v.id("fixture-main"));
	assert.equal(v.conflict(), null, "an accepted reconciliation is not reopened against the original pre-conflict draft");
	if (!v.editor()) await v.click(v.id("dsh-edit"));
	await v.type(v.editor(), newer);
	await settle();
	assert.equal(v.editor()?.value, newer);
	await v.click(v.id("fixture-close"));
	await v.click(v.id("fixture-main"));
	assert.equal(v.editor()?.value, newer, "an old acknowledgment cannot clear a newer cached edit");
	assert.equal(v.disk.get(main)?.text, reviewed, "the newer draft is not submitted automatically");
	assert.equal(v.saves.length, 2);
});

test("assistant conflict keeps its existing editing options and resolution request", async t => {
	const v = await mount(t, "fixture-assistant-conflict", true);
	await v.click(v.id("fixture-assistant"));
	assert.ok(v.conflict());
	await v.type(v.resolution(), reviewed);
	const settle = v.hold();
	await v.click(v.conflictButton("保存合并结果"));
	assert.deepEqual(v.resolutions, [{ action: "resolve", task: "fixture-assistant-merge", next: "merge", revision: file(main, diskA).revision, text: reviewed }]);
	assert.equal(v.conflictButton("保存合并结果")?.disabled, true);
	assert.equal(v.resolution()?.hasAttribute("readonly"), false);
	assert.equal(v.conflictButton("从原件编辑")?.disabled, false);
	assert.equal(v.conflictButton("从新版本编辑")?.disabled, false);
	assert.equal(v.conflict()?.querySelector('[role="status"]'), null);
	assert.equal(v.saves.length, 0, "assistant resolution never uses the manual-file save endpoint");
	await settle();
});

test("an unsaved manual reconciliation survives switching away and reopening the file", async t => {
	const v = await mount(t, "fixture-unsaved-reconciliation-reopen");
	await v.begin();
	assert.equal(v.resolution()?.value, reviewed);
	await v.click(v.id("fixture-other"));
	await v.click(v.id("fixture-main"));
	assert.ok(v.conflict());
	assert.equal(v.resolution()?.value, reviewed);
	assert.equal(v.disk.get(main)?.text, diskA);
	assert.equal(v.saves.length, 1, "switching back does not submit the reconciliation");
	await v.click(v.conflictButton("保存合并结果"));
	assert.deepEqual(v.saves[1], { action: "save", course: "fixture-unsaved-reconciliation-reopen", base: file(main, diskA), text: reviewed });
	assert.equal(v.disk.get(main)?.text, reviewed);
	assert.equal(drafts.has("fixture-unsaved-reconciliation-reopen/" + main), false);
});

test("a different disk revision does not reuse remembered reconciliation text", async t => {
	const course = "fixture-unsaved-reconciliation-changed";
	const v = await mount(t, course);
	await v.begin();
	await v.click(v.id("fixture-other"));
	v.disk.set(main, file(main, diskB));
	await v.click(v.id("fixture-main"));
	assert.equal(v.resolution()?.value, diskB, "a different conflict still starts from the new original");
	await v.type(v.resolution(), newer);
	await v.click(v.conflictButton("保留原件"));
	assert.equal(drafts.has(course + "/" + main), false);
	await v.click(v.id("fixture-other"));
	await v.click(v.id("fixture-main"));
	assert.equal(v.conflict(), null);
	assert.equal(v.disk.get(main)?.text, diskB);
	assert.equal(v.saves.length, 1, "discarding the reconciliation does not write");
});

for (const [locale, reload, synced, stale, missing] of [
	["zh", "重新读取原件", "已与磁盘同步", "显示上次读取的内容", "文件已移动或删除。"],
	["en", "Reload from disk", "Synced with disk", "Showing the last read version", "File moved or deleted."],
] as const) {
	test(`the file editor reports a stale read honestly in ${locale}`, async t => {
		const v = await mount(t, "fixture-stale-" + locale, false, locale);
		const status = () => v.query(".ds-editor + small")?.textContent;
		const reread = () => v.click(v.query<HTMLButtonElement>('.ds-doc button[aria-label="' + reload + '"]'));
		await v.click(v.id("fixture-main"));
		await v.click(v.id("dsh-edit"));
		assert.equal(v.editor()?.value, base);
		assert.equal(status(), synced);
		v.disk.set(main, { ...file(main, ""), exists: false });
		await reread();
		assert.equal(v.query(".ds-doc .ds-error")?.textContent, missing);
		assert.equal(v.editor()?.value, base, "last read contents are not discarded");
		assert.equal(status(), stale);
		v.disk.set(main, file(main, diskA));
		await reread();
		assert.equal(v.query(".ds-doc .ds-error"), null);
		assert.equal(v.editor()?.value, diskA);
		assert.equal(status(), synced);
		await v.click(v.id("fixture-other"));
		await v.click(v.id("dsh-edit"));
		assert.equal(v.editor()?.value, neighbor);
		assert.equal(status(), synced);
		assert.deepEqual(v.saves, [], "read recovery never saves");
	});
}

test("directory rows stay current across unrelated shared workspace updates and folder navigation", async t => {
	const initial = { path: "course-0.md", name: "Course 0", folder: false, bytes: 1025 };
	const refreshed = { path: "course-new.md", name: "Course new", folder: false, bytes: 2049 };
	const folder = { path: "Fixture", name: "Fixture folder", folder: true, bytes: 0 };
	const selected = { path: main, name: "Lesson", folder: false, bytes: 3072 };
	const directory = new Map([["", [folder, initial]], ["Fixture", [selected]]]);
	const v = await mount(t, "fixture-directory-presentation", false, "zh", directory);
	await v.click(v.id("fixture-directory"));
	const row = v.query<HTMLButtonElement>('button.ds-file[title="Fixture"]');
	assert.ok(row);
	assert.equal(v.query('button.ds-file[title="course-0.md"] small')?.textContent, "2 KB");
	await v.click(v.id("fixture-workspace-reload"));
	assert.equal(v.query('button.ds-file[title="Fixture"]'), row);
	assert.deepEqual(v.directoryReads, [""], "unrelated metadata refresh does not refetch the displayed directory");
	directory.set("", [folder, refreshed]);
	await v.click(v.query<HTMLButtonElement>('button[aria-label="刷新目录"]'));
	assert.equal(v.query('button.ds-file[title="course-0.md"]'), null);
	assert.equal(v.query('button.ds-file[title="course-new.md"] small')?.textContent, "3 KB");
	assert.deepEqual(v.directoryReads, ["", ""]);

	await v.click(v.query<HTMLButtonElement>('button.ds-file[title="Fixture"]'));
	assert.equal(v.query('button.ds-file[title="course-new.md"]'), null);
	assert.equal(v.query('button.ds-file[title="' + main + '"] small')?.textContent, "3 KB");
	await v.click(v.query<HTMLButtonElement>('button.ds-file[title="' + main + '"]'));
	assert.ok(v.id("dsh-edit"), "the current folder file still opens the correct editor");
});

test("folder refresh announces loading, read failure and empty recovery without moving focus", async t => {
	const savedFile = { path: main, name: "Lesson", folder: false, bytes: 3072 };
	const directory = new Map([["", [savedFile]]]);
	const v = await mount(t, "fixture-directory-announcement", false, "en", directory);
	await v.click(v.id("fixture-directory"));
	assert.ok(v.query('button.ds-file[title="' + main + '"]'));
	const refresh = v.query<HTMLButtonElement>('button[aria-label="Refresh folder"]');
	assert.ok(refresh);
	const status = () => v.query(".ds-filebar + [role=status]");
	const live = status();
	assert.ok(live, "a persistent folder status exists even with a populated directory");
	assert.equal(live.getAttribute("aria-atomic"), "true");
	assert.equal(live.textContent, "");
	assert.equal(live.classList.contains("sr-only"), true);

	refresh.focus();
	v.failDirectory("Could not read this folder.");
	const settleFailure = v.hold();
	await v.click(refresh);
	assert.equal(status(), live);
	assert.equal(live.textContent, "Loading…");
	assert.equal(refresh.ownerDocument.activeElement, refresh);
	await settleFailure();
	assert.equal(status(), live);
	assert.equal(live.textContent, "Could not read this folder.");
	assert.equal(live.classList.contains("ds-error"), true);
	assert.equal(refresh.ownerDocument.activeElement, refresh);

	directory.set("", []);
	const settleRetry = v.hold();
	await v.click(refresh);
	assert.equal(status(), live);
	assert.equal(live.textContent, "Loading…");
	await settleRetry();
	assert.equal(status(), live);
	assert.equal(live.textContent, "This folder is empty.");
	assert.equal(live.classList.contains("ds-error"), false);
	assert.equal(refresh.ownerDocument.activeElement, refresh);
	assert.deepEqual(v.directoryReads, ["", "", ""], "no extra reads or automatic retry");
	assert.deepEqual(v.saves, []);
});
