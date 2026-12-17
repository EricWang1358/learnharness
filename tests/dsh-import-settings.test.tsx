import React from "react";
import assert from "node:assert/strict";
import { it } from "node:test";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";
import { DshSettings } from "../components/settings/dsh-panel.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";

(globalThis as Record<string, unknown>).React = React;

it("configured Desktop providers remain selectable and copying the key is opt-in", async () => {
	const panel = { rows: [], presets: [], skills: [] };
	const imports = [
		{ token: "a", kind: "provider", id: "local", label: "Local", update: true, keyRef: "LOCAL_KEY" },
		{ token: "b", kind: "provider", id: "unsafe", label: "Unsupported", unavailable: "不支持的配置" },
	];
	const submitted: unknown[] = [];
	const f = await mountPluginChrome({ activate() {} }, <LanguageProvider initial="zh"><DshSettings /></LanguageProvider>, {
		fetch: async (url, init) => {
			if (url === "/api/models") return Response.json({ models: [] });
			if (url !== "/api/dsh-providers") throw new Error("Unexpected request");
			if (!init?.body) return Response.json(panel);
			const body = JSON.parse(String(init.body));
			if (body.action === "import-preview") return Response.json({ ...panel, imports });
			submitted.push(body);
			return Response.json({ ...panel, importResult: { added: 0, updated: 1, keys: 0, skipped: 0 } });
		},
	});
	try {
		const button = (text: string) => [...f.document.querySelectorAll("button")].find(b => b.textContent?.includes(text))!;
		await f.click(button("从本机 DSH 导入/更新"));
		const checkboxes = () => f.document.querySelectorAll<HTMLInputElement>(".dsh-import-row input");
		assert.equal(checkboxes().length, 2);
		assert.ok(!checkboxes()[0]!.disabled);
		assert.ok(checkboxes()[1]!.disabled);
		const select = checkboxes()[0]!;
		select.checked = true;
		await f.click(select);
		assert.equal(checkboxes().length, 3);
		assert.ok(!checkboxes()[1]!.checked);
		await f.click(button("导入/更新所选"));
		assert.deepEqual(submitted, [{ action: "import-selected", rows: [{ token: "a", withKey: false }] }]);
		assert.match(f.document.body.textContent!, /更新 1/);
	} finally { await f.close(); }
});
