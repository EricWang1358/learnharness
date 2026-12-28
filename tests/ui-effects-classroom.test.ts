import assert from "node:assert/strict";
import test from "node:test";
import React, { createElement as e } from "react";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { COOL_UI_PROMPT_VERSION, resolveUiEffects, type UiEffectId } from "../src/core/ui-effects.ts";

test("the effects announcement defers to the classroom without silently updating first-run preferences", async t => {
	const saved = Object.getOwnPropertyDescriptor(globalThis, "React");
	let close: (() => Promise<void>) | undefined;
	t.after(async () => {
		try { await close?.(); }
		finally {
			if (saved) Object.defineProperty(globalThis, "React", saved);
			else Reflect.deleteProperty(globalThis, "React");
		}
	});
	Object.assign(globalThis, { React });
	const { mountPluginChrome } = await import("./helpers/plugin-chrome.tsx");
	const { CoolUiPrompt } = await import("../components/ui-effects/cool-ui-prompt.tsx");
	const { UiEffectsContext } = await import("../components/ui-effects/hooks.ts");
	const { LanguageProvider } = await import("../components/ui-language.tsx");
	const versions: (string | undefined)[] = [];
	const tree = (path: string, disabled = false) => e(PathnameContext.Provider, {
		value: path, children: e(LanguageProvider, { initial: "en", children: e(UiEffectsContext.Provider, {
			value: {
				resolved: resolveUiEffects(undefined), enabledSet: new Set<UiEffectId>(), setPreview() {},
				async saveUiEffects(update) { versions.push(update(undefined).promptVersion); return true; },
			},
			children: e(CoolUiPrompt, { disabled }),
		}) }),
	});
	const fixture = await mountPluginChrome({ activate() {} }, tree("/chat/restored-lesson"), {
		catalogFetch: async () => Response.json({ plugins: [], directory: "fixture:/empty" }),
	});
	close = fixture.close;
	const prompt = () => fixture.document.querySelector('[data-testid="cool-ui-prompt"]');
	assert.equal(Boolean(prompt()), false);
	await fixture.render(tree("/"));
	assert.ok(prompt());
	for (const path of ["/chat/new", "/chat", "/chat/current-lesson", "/chat/current-lesson/"]) {
		await fixture.render(tree(path));
		assert.equal(Boolean(prompt()), false);
	}
	await fixture.render(tree("/", true));
	assert.equal(Boolean(prompt()), false);
	assert.deepEqual(versions, []);
	await fixture.render(tree("/"));
	await fixture.click(fixture.document.querySelector<HTMLElement>('[data-testid="cool-ui-prompt-dismiss"]')!);
	assert.deepEqual(versions, [COOL_UI_PROMPT_VERSION]);
	assert.equal(Boolean(prompt()), false);
	await fixture.render(tree("/chat/again"));
	await fixture.render(tree("/"));
	assert.equal(Boolean(prompt()), false);
});
