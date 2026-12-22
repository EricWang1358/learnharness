import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installModalDom } from "./modal-dom.ts";
import { DEFAULT_THEME } from "../src/core/themes.ts";

// Popper selects its browser layout effect at import time.
const bootstrap = parseHTML("<html><body></body></html>");
const bootstrapSaved = new Map(["window", "document"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
Object.assign(globalThis, { window: bootstrap.window, document: bootstrap.document });
const { Hint } = await import("../components/ui/hint.tsx");
const { Toggle } = await import("../components/settings/controls.tsx");
const { PreferenceReset } = await import("../components/settings/preference-reset.tsx");
const { PromptSegmentRow } = await import("../components/settings/prompt-segment-row.tsx");
const { SettingsNotice } = await import("../components/settings/settings-notice.tsx");
const { ThemeCards } = await import("../components/settings/theme-cards.tsx");
const { LanguageProvider } = await import("../components/ui-language.tsx");
for (const [key, descriptor] of bootstrapSaved) {
	if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
}

async function withDom(run: (f: {
	render: (children: React.ReactNode) => Promise<void>;
	focus: (el: HTMLElement) => Promise<void>;
	blur: (el: HTMLElement) => Promise<void>;
	click: (el: HTMLElement) => Promise<void>;
	tooltipText: () => string | null;
}) => Promise<void>) {
	const dom = parseHTML("<!doctype html><html><head></head><body><div id='root'></div></body></html>");
	const globals = {
		window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element,
		SVGElement: dom.window.SVGElement, ShadowRoot: dom.window.ShadowRoot, Node: dom.window.Node,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const restoreModal = installModalDom(dom);
	const proto = dom.window.HTMLElement.prototype;
	const geometry = Object.getOwnPropertyDescriptor(proto, "getBoundingClientRect");
	Object.defineProperty(proto, "getBoundingClientRect", { configurable: true, value() {
		return { left: 100, top: 100, right: 180, bottom: 124, width: 80, height: 24, x: 100, y: 100, toJSON() {} };
	} });
	const style = (element: HTMLElement) => ({
		display: "block", visibility: "visible", position: "static", direction: "ltr", width: "80px", height: "24px",
		overflow: "visible", overflowX: "visible", overflowY: "visible", transform: "none", perspective: "none", filter: "none",
		backdropFilter: "none", contain: "none", willChange: "auto", boxSizing: "border-box", animationName: "none",
		paddingLeft: "0px", paddingRight: "0px", marginLeft: "0px", marginRight: "0px", borderLeftWidth: "0px", borderRightWidth: "0px",
		getPropertyValue: (key: string) => element.style.getPropertyValue(key),
	});
	const extra = {
		getComputedStyle: style, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
		ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
	};
	const savedExtra = new Map(Object.keys(extra).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, extra); Object.assign(dom.window, { getComputedStyle: style });
	const root = createRoot(document.querySelector("#root")!);
	try {
		await run({
			render: async children => { await act(async () => { root.render(children); }); },
			focus: async el => {
				await act(async () => {
					el.focus();
					el.dispatchEvent(new dom.window.Event("focusin", { bubbles: true }));
					el.dispatchEvent(new dom.window.Event("focus", { bubbles: false }));
				});
			},
			blur: async el => {
				await act(async () => {
					el.dispatchEvent(new dom.window.Event("focusout", { bubbles: true }));
					el.dispatchEvent(new dom.window.Event("blur", { bubbles: false }));
				});
			},
			click: async el => {
				await act(async () => { el.click(); });
			},
			tooltipText: () => document.querySelector('[data-slot="tooltip-content"]')?.textContent ?? null,
		});
	} finally {
		await act(async () => { root.unmount(); });
		restoreModal();
		if (geometry) Object.defineProperty(proto, "getBoundingClientRect", geometry);
		for (const [key, descriptor] of savedExtra) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
		}
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
		}
	}
}

describe("settings, setup, and plugin action hints", () => {
	it("Toggle forwards ref and extra props so Hint wraps it cleanly without blocking toggle clicks", () => withDom(async f => {
		let seenNode: HTMLButtonElement | null = null;
		let toggled: boolean | undefined;
		await f.render(
			<Hint label="Invert colors">
				<Toggle ref={(node) => { seenNode = node; }} label="Invert colors" checked={false} onChange={(next) => { toggled = next; }} />
			</Hint>,
		);
		const button = document.querySelector<HTMLButtonElement>('button[role="switch"]')!;
		assert.equal(seenNode, button);
		assert.equal(button.getAttribute("aria-label"), "Invert colors");
		assert.equal(button.getAttribute("title"), null);
		assert.equal(button.dataset.slot, "tooltip-trigger");
		await f.focus(button);
		assert.equal(f.tooltipText(), "Invert colors");
		await f.click(button);
		assert.equal(toggled, true);
		assert.equal(f.tooltipText(), null, "click dismisses passive tooltip");
	}));

	it("PreferenceReset renders Hint instead of native title while preserving accessible name and reset action", () => withDom(async f => {
		let resets = 0;
		await f.render(
			<LanguageProvider initial="en">
				<PreferenceReset name="Voice controls" testId="voice-reset" value={{ clipSeconds: 30 }} title="Reset only this group."
					change={async () => { resets++; return true; }} />
			</LanguageProvider>,
		);
		const button = document.querySelector<HTMLButtonElement>('[data-testid="voice-reset"]')!;
		assert.equal(button.getAttribute("title"), null);
		assert.match(button.getAttribute("aria-label") ?? "", /Voice controls/);
		await f.focus(button);
		assert.equal(f.tooltipText(), "Reset only this group.");
		await f.click(button);
		assert.equal(resets, 1);
	}));

	it("PromptSegmentRow wraps Toggle in Hint with no native title", () => withDom(async f => {
		let toggled: boolean | undefined;
		await f.render(
			<LanguageProvider initial="en">
				<PromptSegmentRow path="teacher/01-style.md" hasOverride enabled={false} busy={false} switching={false}
					onView={() => {}} onEdit={() => {}} onToggle={(next) => { toggled = next; }} />
			</LanguageProvider>,
		);
		const toggle = document.querySelector<HTMLButtonElement>('button[role="switch"]')!;
		assert.equal(toggle.getAttribute("title"), null);
		assert.equal(toggle.getAttribute("aria-label"), "Use your override for Style");
		await f.focus(toggle);
		assert.equal(f.tooltipText(), "Use your override instead of the default");
		await f.click(toggle);
		assert.equal(toggled, true);
	}));

	it("SettingsNotice dismiss icon button exposes Hint with no native title", () => withDom(async f => {
		let dismissed = 0;
		await f.render(
			<LanguageProvider initial="zh">
				<SettingsNotice issue={{ kind: "http", status: 500, message: "boom" }} dismiss={() => { dismissed++; }} />
			</LanguageProvider>,
		);
		const button = document.querySelector<HTMLButtonElement>("button.ds-dismiss")!;
		assert.equal(button.getAttribute("title"), null);
		assert.equal(button.getAttribute("aria-label"), "关闭提示");
		await f.focus(button);
		assert.equal(f.tooltipText(), "关闭提示");
		await f.click(button);
		assert.equal(dismissed, 1);
	}));

	it("ThemeCards removes native title from card button, preserves truncation title on name span, and hints custom remove icon", () => withDom(async f => {
		const custom = {
			...DEFAULT_THEME, id: "my-custom", name: "My Custom Theme", builtin: false,
		};
		await f.render(
			<LanguageProvider initial="en">
				<ThemeCards themes={[custom]} active={custom} appearance={{ theme: "my-custom" }} onSelect={() => {}} onRemoved={() => {}} onImported={() => {}} />
			</LanguageProvider>,
		);
		const card = document.querySelector<HTMLButtonElement>('[data-testid="theme-card-my-custom"]')!;
		assert.equal(card.getAttribute("title"), null);
		assert.equal(card.querySelector(".truncate")?.getAttribute("title"), "My Custom Theme");
		const remove = document.querySelector<HTMLButtonElement>('[data-testid="theme-remove-my-custom"]')!;
		assert.equal(remove.getAttribute("title"), null);
		assert.equal(remove.getAttribute("aria-label"), "Remove My Custom Theme");
		await f.focus(remove);
		assert.equal(f.tooltipText(), "Remove");
	}));

	it("no owned button/Button/a action element retains a native title attribute", () => {
		const root = path.resolve(import.meta.dirname, "..");
		const walk = (dir: string, out: string[] = []): string[] => {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) walk(full, out);
				else if (/\.tsx$/.test(entry.name)) out.push(full);
			}
			return out;
		};
		const files = [
			...walk(path.join(root, "components/settings")),
			...fs.readdirSync(path.join(root, "components"))
				.filter(name => /^(setup|plugin).*\.tsx$/.test(name))
				.map(name => path.join(root, "components", name)),
		];
		const offenders: string[] = [];
		for (const file of files) {
			const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
			for (let i = 0; i < lines.length; i++) {
				if (/<(button|Button|a)\b/.test(lines[i]!)) {
					let tag = "";
					for (let j = i; j < Math.min(lines.length, i + 8); j++) {
						tag += " " + lines[j]!;
						if (lines[j]!.includes(">")) break;
					}
					const openTag = tag.slice(0, tag.indexOf(">") + 1);
					if (/\btitle\s*=/.test(openTag)) {
						offenders.push(`${path.relative(root, file)}:${i + 1}: ${openTag.trim()}`);
					}
				}
			}
		}
		assert.deepEqual(offenders, []);
	});

	it("dsh-panel primary model and plugin uninstall controls use label+description with no native label title", () => {
		const root = path.resolve(import.meta.dirname, "..");
		const panel = fs.readFileSync(path.join(root, "components/settings/dsh-panel.tsx"), "utf8");
		assert.doesNotMatch(panel, /<label className="dsh-primary-model"[^>]*title=/);
		assert.match(panel, /<DshPicker label=\{uiText\("默认主模型"\)\} description=\{uiText\("用于新课程和 DSH 新会话。不会切换正在使用的模型。"\)\}/);
		for (const file of ["components/settings/community-plugin-browser.tsx", "components/settings/plugins-section.tsx"]) {
			const src = fs.readFileSync(path.join(root, file), "utf8");
			assert.match(src, /<Hint label=\{uiText\("Uninstall"\)\} description=/);
			assert.match(src, /Disable the plugin before uninstalling/);
			assert.match(src, /This build cannot be uninstalled from the catalog/);
			assert.match(src, /Uninstall the build and keep its saved data/);
		}
	});
});
