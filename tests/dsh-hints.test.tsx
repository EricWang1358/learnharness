import React, { act } from "react";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ServerEventsProvider } from "../components/server-events.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import type { WorkspaceView } from "../src/core/dsh-workspace.ts";
import { installModalDom } from "./modal-dom.ts";

// Radix primitives choose their isomorphic layout effect at import time.
const bootstrap = parseHTML("<!doctype html><html><body></body></html>");
const bootstrapGlobals = new Map(["window", "document"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
Object.assign(globalThis, { window: bootstrap.window, document: bootstrap.document });
const prefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { WorkspaceProvider } = await import("../components/dsh/workspace.tsx");
const { CourseActions, CourseToolbar, GraphScope } = await import("../components/dsh/course-controls.tsx");
const { CopyTextButton } = await import("../components/dsh/diagnostic-copy.tsx");
const { DshPicker } = await import("../components/dsh/picker.tsx");
const { WorkspacePanel } = await import("../components/dsh/panel.tsx");
const { Tasks } = await import("../components/dsh/task-list.tsx");
const { ProductDshModelNotice } = await import("../components/dsh-product-model.tsx");
if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = prefix;
for (const [key, descriptor] of bootstrapGlobals) {
	if (descriptor) Object.defineProperty(globalThis, key, descriptor);
	else Reflect.deleteProperty(globalThis, key);
}

async function mount(t: TestContext, locale: "en" | "zh", node: React.ReactElement, stateOverride?: Partial<WorkspaceView>) {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="root"></main></body></html>');
	const space = { id: "s1", name: "Math", root: "/synthetic/math", output: "/synthetic/math/DSHLearn" };
	const state: WorkspaceView = {
		spaces: [space],
		active: space.id,
		courses: { A: { spaceId: space.id, mode: "smart", permission: "workspace-write", notes: false } },
		tasks: [{
			id: "t1", course: "A", kind: "work", title: "Draft summary", status: "completed",
			stage: "已完成", permission: "workspace-write", file: "DSHLearn/summary.md", created: 1, updated: 1,
		}],
		approvals: [],
		traces: { A: [] },
		creator: {},
		permissions: [{ value: "workspace-write", name: "Workspace write", sandbox: "workspace", approval: "auto", description: "Edit workspace files" }],
		defaultPermissions: [{ value: "read-only", name: "Read only", sandbox: "read-only", approval: "auto", description: "View only" }],
		defaultPermission: "read-only",
		flavor: { mode: "learn", autoNotes: false },
		...stateOverride,
	};
	const style = (element: HTMLElement) => ({
		display: element.style.display || "block", visibility: element.style.visibility || "visible", position: element.style.position || "static",
		overflow: "visible", overflowX: "visible", overflowY: "visible", transform: element.style.transform || "none", perspective: "none", filter: "none", backdropFilter: "none",
		contain: "none", willChange: "auto", direction: "ltr", width: "80px", height: "24px", boxSizing: "border-box", animationName: "none",
		paddingLeft: "0px", paddingRight: "0px", marginLeft: "0px", marginRight: "0px", borderLeftWidth: "0px", borderRightWidth: "0px",
		zIndex: element.style.zIndex || (element.classList.contains("z-50") ? "50" : "auto"), getPropertyValue: (key: string) => element.style.getPropertyValue(key),
	});
	const globals = {
		React,
		window: dom.window,
		document: dom.document,
		HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element,
		SVGElement: dom.window.SVGElement,
		ShadowRoot: dom.window.ShadowRoot,
		Event: dom.window.Event,
		Node: dom.window.Node,
		CustomEvent: dom.window.CustomEvent,
		KeyboardEvent: dom.window.KeyboardEvent,
		getComputedStyle: style,
		ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
		IS_REACT_ACT_ENVIRONMENT: true,
		localStorage: { getItem: () => null, setItem() {} },
		fetch: async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "/api/dsh-workspace") return Response.json(state);
			if (url === "/api/dsh-model") return Response.json({ status: "not-configured" });
			return Response.json([]);
		},
	};
	const saved = Object.keys(globals).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
	for (const [k, v] of Object.entries(globals)) {
		Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
	}
	Object.assign(dom.window, { getComputedStyle: style });
	const proto = dom.window.HTMLElement.prototype;
	const savedBlur = Object.getOwnPropertyDescriptor(proto, "blur");
	Object.defineProperty(proto, "blur", {
		configurable: true,
		writable: true,
		value(this: HTMLElement) { this.dispatchEvent(new dom.window.Event("focusout", { bubbles: true })); dom.document.body.focus(); },
	});
	const restore = installModalDom(dom);
	const { createRoot } = await import("react-dom/client");
	const host = dom.document.querySelector("#root")!;
	const root = createRoot(host);
	t.after(async () => {
		try { await act(async () => root.unmount()); }
		finally {
			if (savedBlur) Object.defineProperty(proto, "blur", savedBlur);
			else Reflect.deleteProperty(proto, "blur");
			restore();
			for (const [k, value] of saved) {
				if (value) Object.defineProperty(globalThis, k, value);
				else Reflect.deleteProperty(globalThis, k);
			}
		}
	});
	const router = { bfcacheId: "dsh-hints", back() {}, forward() {}, refresh() {}, replace() {}, prefetch() {}, push() {} };
	const connect = () => ({ close() {}, onOpen() {}, onEvent() {} });
	await act(async () => root.render(
		<InteractionLayersProvider>
			<AppRouterContext.Provider value={router}>
				<PathnameContext.Provider value="/chat/A">
					<ServerEventsProvider connect={connect}>
						<LanguageProvider initial={locale}>
							<WorkspaceProvider>{node}</WorkspaceProvider>
						</LanguageProvider>
					</ServerEventsProvider>
				</PathnameContext.Provider>
			</AppRouterContext.Provider>
		</InteractionLayersProvider>,
	));
	const focusHint = async (el: HTMLElement) => {
		await act(async () => { el.focus(); });
		const described = (el.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
		const texts = described.map(id => dom.document.getElementById(id)?.textContent ?? "").filter(Boolean);
		const tooltip = dom.document.querySelector('[data-slot="tooltip-content"]')?.textContent ?? "";
		await act(async () => { el.blur(); });
		return { described, texts, tooltip };
	};
	return { dom, host, focusHint };
}

test("completed task output shows the localized open action and full file path", async t => {
	const f = await mount(t, "zh", <Tasks />);
	const output = f.host.querySelector<HTMLButtonElement>('[data-testid="dsh-task-output"]');
	assert.ok(output);
	assert.equal(output.textContent, "summary.md");
	const hint = await f.focusHint(output);
	assert.match(hint.tooltip, /打开\s*DSHLearn\/summary\.md/);
});

test("CourseToolbar and CourseActions replace native action titles with Hint tooltips and keep aria-labels", async t => {
	const f = await mount(t, "zh", <>
		<CourseToolbar course="A" parked />
		<CourseActions course="A" />
		<GraphScope />
		<WorkspacePanel />
	</>);
	for (const selector of [
		'[data-testid="dsh-course-space"]',
		'[data-testid="dsh-mode-learn"]',
		'[data-testid="dsh-mode-create"]',
		'[data-testid="dsh-mode-smart"]',
		'[data-testid="dsh-lane"]',
		'[data-testid="dsh-park"]',
		'[data-testid="dsh-result"]',
		'[data-testid="dsh-tools"]',
		'[data-testid="dsh-tasks"]',
		'[data-testid="dsh-files"]',
		'[data-testid="dsh-ask-assistant"]',
		'[data-testid="dsh-access"]',
	]) {
		const el = f.host.querySelector<HTMLButtonElement>(selector);
		assert.ok(el, `missing control ${selector}`);
		assert.equal(el.getAttribute("title"), null, `${selector} should not have native title`);
	}
	assert.equal(f.host.querySelector('[data-testid="dsh-tools"]')?.getAttribute("aria-label"), "工具调用与权限");
	assert.equal(f.host.querySelector('[data-testid="dsh-ask-assistant"]')?.getAttribute("aria-label"), "派发助教任务");

	const spaceHint = await f.focusHint(f.host.querySelector<HTMLButtonElement>('[data-testid="dsh-course-space"]')!);
	assert.ok(spaceHint.tooltip.includes("打开工作区"), `expected tooltip on dsh-course-space, got: ${spaceHint.tooltip}`);

	const assistantHint = await f.focusHint(f.host.querySelector<HTMLButtonElement>('[data-testid="dsh-ask-assistant"]')!);
	assert.ok(assistantHint.tooltip.includes("派发助教任务"), `expected tooltip on dsh-ask-assistant, got: ${assistantHint.tooltip}`);

	const toolsHint = await f.focusHint(f.host.querySelector<HTMLButtonElement>('[data-testid="dsh-tools"]')!);
	assert.ok(toolsHint.tooltip.includes("工具调用与权限"), `expected tooltip on dsh-tools, got: ${toolsHint.tooltip}`);
});

test("DshPicker removes native titles on trigger and menu items while keeping menu open/selection working", async t => {
	let chosen = "";
	const f = await mount(t, "en", (
		<DshPicker
			testId="fixture-picker"
			label="Access"
			title="Current access"
			description="Choose scope"
			value="ro"
			onChange={v => { chosen = v; }}
			options={[
				{ value: "ro", label: "Read only", title: "Cannot write files" },
				{ value: "rw", label: "Workspace write" },
			]}
		/>
	));
	const trigger = f.host.querySelector<HTMLButtonElement>('[data-testid="fixture-picker"]')!;
	assert.equal(trigger.getAttribute("title"), null);
	assert.equal(trigger.getAttribute("aria-label"), "Access · Read only");
	const hint = await f.focusHint(trigger);
	assert.ok(hint.tooltip.includes("Current access"), `expected picker tooltip, got: ${hint.tooltip}`);
	await act(async () => { trigger.click(); });
	assert.equal(trigger.getAttribute("aria-expanded"), "true");
	const items = Array.from(f.dom.document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'));
	assert.equal(items.length, 2);
	for (const item of items) assert.equal(item.getAttribute("title"), null);
	await act(async () => { items[1]!.click(); });
	assert.equal(chosen, "rw");
});

test("CopyTextButton uses Hint instead of native title when title prop is provided", async t => {
	const f = await mount(t, "en", <CopyTextButton text="diagnostic payload" title="Copy diagnostic prompt" />);
	const button = f.host.querySelector<HTMLButtonElement>('[data-testid="copy-diagnostic"]')!;
	assert.equal(button.getAttribute("title"), null);
	const hint = await f.focusHint(button);
	assert.ok(hint.tooltip.includes("Copy diagnostic prompt"), `expected copy tooltip, got: ${hint.tooltip}`);
});

test("ProductDshModelNotice refresh icon button uses Hint and preserves aria-label", async t => {
	const f = await mount(t, "en", <ProductDshModelNotice />);
	const refresh = f.host.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
	assert.ok(refresh);
	assert.equal(refresh.getAttribute("title"), null);
	const hint = await f.focusHint(refresh);
	assert.ok(hint.tooltip.includes("Refresh saved model"), `expected refresh tooltip, got: ${hint.tooltip}`);
});

test("owned DSH source files keep native title only for allowed truncation/iframe/user-data cases", () => {
	const roots = [
		path.resolve("components/dsh"),
		...fs.readdirSync("components").filter(name => name.startsWith("dsh-") && name.endsWith(".tsx")).map(name => path.resolve("components", name)),
	];
	const files: string[] = [];
	const collect = (target: string) => {
		const stat = fs.statSync(target);
		if (stat.isDirectory()) {
			for (const entry of fs.readdirSync(target)) collect(path.join(target, entry));
		} else if (target.endsWith(".tsx")) {
			files.push(target);
		}
	};
	for (const root of roots) collect(root);

	const allowedTitleFiles = new Map<string, string[]>([
		["components/dsh/course-controls.tsx", ["title={uiText(ACCESS_NAMES[level])}", 'title={uiText("纠正下一轮分工")}']],
		["components/dsh/navigator.tsx", ['title={uiText("切换工作区")}']],
		["components/dsh/files.tsx", ["title={path}", "title={f.path}"]],
		["components/dsh/html-preview.tsx", ['title={t("静态网页预览")}', "title={filename}", 'title={t("交互预览")}']],
		["components/dsh/import-feedback.tsx", ["title={row.filePath}"]],
		["components/dsh/import-topics.tsx", ["title={s.title}", "title={source}"]],
		["components/dsh/mobile-course.tsx", ["title={course.title}", "title={preview}"]],
		["components/dsh/native-dictation.tsx", ["title={problem}"]],
		["components/dsh/retest-advisor.tsx", ["title={label(item, item.preview)}"]],
		["components/dsh/retest-card.tsx", ["title={detail.title}"]],
		["components/dsh/retest-mobile.tsx", ["title={full ? undefined : label}"]],
		["components/dsh/retest-selection.tsx", ['title={model.provider + " · " + model.id}']],
		["components/dsh/retest.tsx", ["title={label(item, item.title)}", "title={title}"]],
		["components/dsh/task-list.tsx", ["title={title}"]],
	]);

	const unexpected: string[] = [];
	for (const file of files) {
		const rel = path.relative(process.cwd(), file).replaceAll("\\", "/");
		const allowed = allowedTitleFiles.get(rel) ?? [];
		const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i]!;
			if (!/\btitle=/.test(line)) continue;
			if (allowed.some(snippet => line.includes(snippet))) continue;
			unexpected.push(`${rel}:${i + 1}: ${line.trim()}`);
		}
	}
	assert.deepEqual(unexpected, []);
});
