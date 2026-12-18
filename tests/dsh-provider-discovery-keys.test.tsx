import React, { act } from "react";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { DshProviderModel } from "../src/core/index.ts";
import { installModalDom } from "./modal-dom.ts";
import { parseHTML } from "linkedom";
import { modelDraft, modelValues, ProviderModels } from "../components/settings/dsh-model-editor.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";

test("provider discovery search does not implicitly submit the settings form", async t => {
	const { document, window } = parseHTML("<html><body><main></main></body></html>");
	const globals = { React, document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	// Match a modern browser's input event support before loading the DOM renderer.
	Object.defineProperty(document, "oninput", { value: null, configurable: true });
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(document.querySelector("main")!);
	t.after(async () => {
		try {
			await act(async () => root.unmount());
		} finally {
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});

	await act(async () => root.render(
		<LanguageProvider initial="en"><form>
			<ProviderModels rows={[{ id: "old-fixture" }]} update={() => {}} gemini={false} scope="fixture"
				fetchModels={async () => [{ id: "old-fixture" }, { id: "new-fixture" }]} />
			<button type="submit">Save fixture</button>
		</form></LanguageProvider>,
	));
	const discover = document.querySelector<HTMLButtonElement>(".dsh-actions");
	assert.ok(discover);
	await act(async () => { discover.click(); });
	const search = document.querySelector<HTMLInputElement>('input[type="search"]');
	const modelId = document.querySelector<HTMLInputElement>('input[aria-label="Model ID 1"]');
	assert.ok(search && modelId);

	const press = (target: HTMLInputElement, key: string, extra: Record<string, unknown> = {}) => {
		const event = new window.Event("keydown", { bubbles: true, cancelable: true });
		Object.assign(event, { key, ...extra });
		target.dispatchEvent(event);
		return event.defaultPrevented;
	};
	assert.equal(press(search, "Enter"), true, "the browser's implicit form submit is canceled only here");
	assert.equal(press(search, "Enter", { isComposing: true }), false, "leave an IME commit native");
	assert.equal(press(search, "Enter", { keyCode: 229 }), false, "legacy IME commit is also native");
	assert.equal(press(search, "ArrowDown"), false);
	assert.equal(press(modelId, "Enter"), false, "other fields keep their original form behavior");
});


async function mountDiscovery(t: TestContext, fetchModels: () => Promise<DshProviderModel[]>, initial: DshProviderModel[] = [{ id: "old-fixture" }]) {
	const dom = parseHTML("<html><head></head><body><main></main></body></html>");
	const { document, window } = dom;
	const globals = { React, document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	Object.defineProperty(document, "oninput", { value: null, configurable: true });
	const restore = installModalDom(dom);
	const root = (await import("react-dom/client")).createRoot(document.querySelector("main")!);
	t.after(async () => {
		try { await act(async () => root.unmount()); }
		finally {
			restore();
			for (const [key, desc] of saved) {
				if (desc) Object.defineProperty(globalThis, key, desc);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	const drafts: string[][] = [];
	const details: DshProviderModel[][] = [];
	let saves = 0;
	await act(async () => root.render(
		<LanguageProvider initial="en"><form onSubmit={event => { event.preventDefault(); saves++; }}>
			<ProviderModels rows={initial.map(modelDraft)} update={rows => { drafts.push(rows.map(row => row.id)); details.push(modelValues(rows)); }}
				gemini={false} scope="fixture" fetchModels={fetchModels} />
			<button type="submit">Save fixture</button>
		</form></LanguageProvider>,
	));
	const get = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector);
	const named = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(btn => btn.textContent?.startsWith(text));
	const click = async (node: HTMLElement | null | undefined) => {
		assert.ok(node);
		await act(async () => { node.click(); });
	};
	return { get, named, click, focused: () => document.activeElement, drafts, details, saves: () => saves };
}

test("a form save never turns catalog guesses or native compatibility into manual settings", () => {
	const [value] = modelValues([modelDraft({ id: "example", reasoningDisabled: true,
		reasoningOffer: { source: "catalog", efforts: { high: "high" } } })]);
	assert.equal(value?.reasoningOffer, undefined);
	assert.equal(value?.reasoningDisabled, undefined);
	assert.equal(value?.reasoningEfforts, undefined);
});

test("an effort-only discovery refreshes existing models and retains disabled, manual and capacity fields", async t => {
	const offer = { source: "provider", efforts: { low: "low", high: "high" } } as const;
	const initial = [{ id: "one", contextWindow: 10000, reasoningEfforts: false as const }, { id: "two", reasoningEfforts: { medium: "custom" } }];
	const { named, click, details } = await mountDiscovery(t, async () => initial.map(m => ({ id: m.id, reasoningOffer: offer })), initial);
	await click(named("Fetch models"));
	const button = named("Update list");
	assert.equal(button?.disabled, false);
	await click(button);
	assert.deepEqual(details[0]?.map(m => m.reasoningOffer), [offer, offer]);
	assert.deepEqual(details[0]?.map(m => m.reasoningEfforts), [false, { medium: "custom" }]);
	assert.equal(details[0]?.[0]?.contextWindow, 10000);
});

test("provider model discovery keeps keyboard focus and announces fetch and draft changes", async t => {
	const response = Promise.withResolvers<DshProviderModel[]>();
	let calls = 0;
	const { get, named, click, focused, drafts, saves } = await mountDiscovery(t, async () => { calls++; return response.promise; });
	const fetchButton = named("Fetch models");
	assert.ok(fetchButton);
	const live = get('[role="status"]');
	fetchButton.focus();
	await click(fetchButton);
	await click(fetchButton);
	assert.equal(calls, 1, "a retained keyboard control still guards duplicate reads");
	assert.equal(fetchButton.hasAttribute("disabled"), false, "native disabled drops focus");
	assert.equal(fetchButton.getAttribute("aria-disabled"), "true");
	assert.equal(focused(), fetchButton);
	assert.equal(live?.textContent, "Fetching…");

	await act(async () => { response.resolve([{ id: "old-fixture" }, { id: "new-fixture" }, { id: "new-fixture" }]); });
	assert.equal(focused(), get('input[type="search"]'));
	assert.equal(get('[role="status"]'), live, "announce into the existing live node");
	assert.equal(live?.textContent, "Models fetched: 2.");
	await click(named("Select all results"));
	const update = named("Update list");
	assert.ok(update);
	update.focus();
	await click(update);
	assert.equal(get('input[type="search"]'), null);
	assert.equal(focused(), fetchButton);
	assert.deepEqual(drafts, [["old-fixture", "new-fixture"]]);
	assert.equal(saves(), 0, "updating this list only changes the draft");
	assert.equal(live?.textContent, "Model list updated. Save to apply.");
});

test("discovery does not take focus from another field and Cancel restores its own focus", async t => {
	const response = Promise.withResolvers<DshProviderModel[]>();
	const { get, named, click, focused, drafts, saves } = await mountDiscovery(t, async () => response.promise);
	const fetchButton = named("Fetch models");
	const model = get('input[aria-label="Model ID 1"]');
	assert.ok(fetchButton && model);
	fetchButton.focus();
	await click(fetchButton);
	model.focus();
	await act(async () => { response.resolve([]); });
	assert.equal(focused(), model, "a pending read does not steal the learner's new focus");
	assert.equal(get('[role="status"]')?.textContent, "No models available.");
	const cancel = named("Cancel");
	assert.ok(cancel);
	cancel.focus();
	await click(cancel);
	assert.equal(focused(), fetchButton);
	assert.equal(get('input[type="search"]'), null);
	assert.equal(get('[role="status"]')?.textContent, "");
	assert.deepEqual(drafts, []);
	assert.equal(saves(), 0);
});

test("a failed provider discovery retains the current alert and can be tried again", async t => {
	const failure = Promise.withResolvers<DshProviderModel[]>();
	let calls = 0;
	const { get, named, click, focused } = await mountDiscovery(t, async () =>
		++calls === 1 ? failure.promise : [{ id: "old-fixture" }]);
	const fetchButton = named("Fetch models");
	assert.ok(fetchButton);
	fetchButton.focus();
	await click(fetchButton);
	await act(async () => { failure.reject(new Error("synthetic provider refusal")); });
	assert.equal(focused(), fetchButton);
	assert.equal(fetchButton.getAttribute("aria-disabled"), null);
	assert.match(get('[role="alert"]')?.textContent ?? "", /check the endpoint/i);
	assert.equal(get('[role="status"]')?.textContent, "");
	await click(fetchButton);
	assert.equal(calls, 2);
	assert.equal(get('[role="alert"]'), null);
	assert.equal(focused(), get('input[type="search"]'));
	assert.equal(get('[role="status"]')?.textContent, "Models fetched: 1.");
});
