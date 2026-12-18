import React, { act } from "react";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { notifySettingsSaved } from "../components/settings-signal.ts";
import { LanguageProvider } from "../components/ui-language.tsx";
import type { ModelCatalogEntry } from "../src/core/contracts/models.ts";
import type { ModelsSettings } from "../src/core/index.ts";
import { installModalDom } from "./modal-dom.ts";

const previousPrefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { SetupDialog } = await import("../components/setup-dialog.tsx");
if (previousPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = previousPrefix;

const provider = { id: "openrouter", envVar: "FIXTURE_VARIABLE", label: "Fixture provider", keyPresent: true };
const alpha: ModelCatalogEntry = {
	id: "fixture-alpha", name: "Fixture Alpha", provider: provider.id,
	input: ["text"], reasoning: true, supportedLevels: ["off", "high", "xhigh"],
	cost: null, contextWindow: 8192, maxTokens: 1024,
};
const beta: ModelCatalogEntry = { ...alpha, id: "fixture-beta", name: "Fixture Beta" };

async function mount(t: TestContext, language: "zh" | "en", selected = true, io?: {
	fetch: typeof fetch;
	onDone: (models: ModelsSettings) => void;
}) {
	const dom = parseHTML('<html><body><main id="host"></main></body></html>');
	const globals = {
		React, window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
		fetch: io?.fetch ?? (async (input: RequestInfo | URL, init?: RequestInit) => {
			assert.equal(init?.method ?? "GET", "GET", "choosing a draft must not save");
			assert.equal(String(input), "/api/models");
			return Response.json({
				models: [alpha, beta], providers: [provider], defaults: null,
				slots: { strong: selected ? { model: { id: alpha.id, provider: alpha.provider }, thinkingLevel: "high" } : null, cheap: null, vision: null },
			});
		}),
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	const restoreDom = installModalDom(dom);
	const nativeScroll = dom.window.HTMLElement.prototype.scrollIntoView;
	dom.window.HTMLElement.prototype.scrollIntoView = () => {};
	const root = createRoot(dom.document.querySelector("#host")!);
	t.after(async () => {
		try {
			await act(async () => root.unmount());
			await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
		} finally {
			dom.window.HTMLElement.prototype.scrollIntoView = nativeScroll;
			restoreDom();
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	const render = (open: boolean) => act(async () => root.render(<InteractionLayersProvider><LanguageProvider initial={language}>
		<SetupDialog open={open} onClose={() => assert.fail("the fixture must remain open")}
			onDone={io?.onDone ?? (() => assert.fail("the fixture must not save"))} />
	</LanguageProvider></InteractionLayersProvider>));
	await render(true);
	const byId = (id: string) => {
		const node = dom.document.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]');
		assert.ok(node, id);
		return node;
	};
	return {
		byId,
		click: async (id: string) => act(async () => { byId(id).click(); }),
		focused: () => dom.document.activeElement,
		reopen: async () => { await render(false); await render(true); },
		escape: async () => act(async () => {
			const event = Object.assign(new dom.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
			// Match the existing interaction fixture: only the shared document router sees Escape here.
			dom.document.dispatchEvent(event);
		}),
		has: (id: string) => !!dom.document.querySelector('[data-testid="' + id + '"]'),
	};
}

const text = (button: HTMLButtonElement) => button.querySelector("span")?.textContent;

test("empty DSH primary setup labels the model prompt and the disabled thinking control", async t => {
	const { byId } = await mount(t, "zh", false);
	const model = byId("setup-trigger-strong"), thinking = byId("setup-thinking-strong");
	assert.equal(text(model), "选择模型…");
	assert.equal(model.getAttribute("aria-label"), "主模型: 选择模型…");
	assert.equal(thinking.disabled, true);
	assert.equal(text(thinking), "—");
	assert.equal(thinking.getAttribute("aria-label"), "思考强度");
});

for (const scenario of [
	{ language: "zh", modelLabel: "主模型", thinkingLabel: "思考强度", high: "高", extraHigh: "超高" },
	{ language: "en", modelLabel: "Primary model", thinkingLabel: "Thinking level", high: "high", extraHigh: "xhigh" },
] as const) {
	test("DSH model and thinking controls expose their current values in " + scenario.language, async t => {
		const { byId, click, focused } = await mount(t, scenario.language);
		const model = byId("setup-trigger-strong");
		const thinking = byId("setup-thinking-strong");
		const check = (id: string, level: string) => assert.deepEqual({
			model: text(model),
			modelName: model.getAttribute("aria-label"),
			thinking: text(thinking),
			thinkingName: thinking.getAttribute("aria-label"),
		}, {
			model: id, modelName: scenario.modelLabel + ": " + id,
			thinking: level, thinkingName: scenario.thinkingLabel + ": " + level,
		});
		check(alpha.id, scenario.high);
		await click("setup-thinking-strong");
		assert.ok(byId("setup-thinking-menu-strong").contains(focused()), "choice starts in the effort popup");
		assert.equal(byId("thinking-option-high").getAttribute("aria-pressed"), "true");
		assert.equal(text(byId("thinking-option-high")), scenario.high);
		assert.equal(text(byId("thinking-option-xhigh")), scenario.extraHigh);
		await click("thinking-option-xhigh");
		check(alpha.id, scenario.extraHigh);
		assert.ok(focused() === thinking, "successful effort choice restores its trigger");
		await click("setup-trigger-strong");
		assert.ok(byId("setup-menu-strong").contains(focused()), "choice starts in the model popup");
		await click("model-option-fixture-beta");
		check(beta.id, scenario.extraHigh);
		assert.equal(model.getAttribute("aria-expanded"), "false");
		assert.ok(focused() === model, "successful model choice restores its trigger");
	});
}

test("DSH Setup keeps Escape and a newer connected focus outside the closing popup", async t => {
	const { byId, click, focused, escape, has } = await mount(t, "en");
	const model = byId("setup-trigger-strong"), thinking = byId("setup-thinking-strong");
	await click("setup-trigger-strong");
	assert.ok(has("setup-menu-strong"));
	await escape();
	assert.ok(has("setup-dialog") && !has("setup-menu-strong"));
	assert.equal(model.getAttribute("aria-label"), "Primary model: fixture-alpha", "Escape must not choose a model");

	await click("setup-thinking-strong");
	const close = byId("setup-close");
	await act(async () => {
		byId("thinking-option-xhigh").click();
		assert.ok(has("setup-thinking-menu-strong"), "focus moves after the accepted pick but before the view commit");
		close.focus();
		assert.ok(focused() === close);
	});
	assert.ok(!has("setup-thinking-menu-strong"));
	assert.equal(thinking.getAttribute("aria-label"), "Thinking level: xhigh");
	assert.ok(focused() === close, "the choice must not steal another control's focus");
});

test("DSH Setup saves and reopens a localized effort using its unchanged raw key", async t => {
	// Mock the native catalog boundary. Provider discovery and its wire map live outside Setup.
	const custom = { ...alpha, id: "fixture-custom-override", provider: "fixture-custom" };
	const sibling = { ...beta, provider: custom.provider };
	let inferred: ModelCatalogEntry["supportedLevels"] = ["off", "medium"];
	let persisted: ModelsSettings = {
		strong: { model: { id: custom.id, provider: custom.provider }, thinkingLevel: "high", cacheRetention: "long" },
		cheap: { model: { id: sibling.id, provider: sibling.provider }, thinkingLevel: "off" },
	};
	const writes: ModelsSettings[] = [], completed: ModelsSettings[] = [];
	let reads = 0;
	const { byId, click, focused, reopen } = await mount(t, "zh", true, {
		fetch: async (input, init) => {
			const method = init?.method ?? "GET", path = String(input);
			if (method === "GET" && path === "/api/models") {
				reads++;
				return Response.json({
					models: [custom, { ...sibling, supportedLevels: inferred }],
					providers: [{ ...provider, id: custom.provider }], defaults: null,
					slots: { vision: null, ...persisted },
				});
			}
			assert.equal(path, "/api/settings/models");
			assert.equal(method, "PUT");
			persisted = JSON.parse(String(init?.body)) as ModelsSettings;
			writes.push(persisted);
			return Response.json({ settings: { models: persisted } });
		},
		onDone: models => completed.push(models),
	});
	const initialReads = reads;
	inferred = ["off", "high"];
	await act(async () => { notifySettingsSaved("keys"); });
	assert.ok(reads > initialReads, "Setup re-read the refreshed fake catalog");
	const trigger = byId("setup-thinking-strong");
	assert.equal(trigger.getAttribute("aria-label"), "思考强度: 高");
	await click("setup-thinking-strong");
	const key = (name: string) => Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: name });
	await act(async () => { byId("setup-thinking-menu-strong").dispatchEvent(key("End")); });
	const xhigh = byId("thinking-option-xhigh");
	assert.ok(focused() === xhigh);
	await act(async () => {
		const enter = key("Enter");
		xhigh.dispatchEvent(enter);
		if (!enter.defaultPrevented) xhigh.click(); // LinkeDOM does not synthesize native button activation.
	});
	assert.equal(trigger.getAttribute("aria-label"), "思考强度: 超高");
	assert.ok(focused() === trigger);
	assert.deepEqual(writes, [], "changing the draft cannot save");
	await click("setup-save");
	assert.deepEqual(writes, [{
		strong: { model: { id: custom.id, provider: custom.provider }, thinkingLevel: "xhigh", cacheRetention: "long" },
		cheap: { model: { id: sibling.id, provider: sibling.provider }, thinkingLevel: "off" },
	}]);
	assert.deepEqual(completed, writes);
	const preReopenReads = reads;
	await reopen();
	assert.ok(reads > preReopenReads);
	assert.equal(byId("setup-thinking-strong").getAttribute("aria-label"), "思考强度: 超高");
	await click("setup-thinking-strong");
	assert.equal(byId("thinking-option-xhigh").getAttribute("aria-pressed"), "true");
	assert.equal(writes.length, 1);
});
