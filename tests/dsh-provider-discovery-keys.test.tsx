import React, { act } from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { ProviderModels } from "../components/settings/dsh-model-editor.tsx";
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
