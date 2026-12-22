import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { StudyLinkPreview } from "../components/dsh/study-link-preview.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import type { KnowledgeLinkProposal } from "../src/core/knowledge-links.ts";
import { installModalDom } from "./modal-dom.ts";

type Operation = "status" | "save" | "undo";
const course = "fixture-course";
const proposal: KnowledgeLinkProposal = {
	kind: "knowledge-link-preview", id: "00000000-0000-0000-0000-000000000001", scope: "workspace", spaceId: "fixture-space",
	links: [{ from: "fixture-a", to: "fixture-b", fromTitle: "Fixture A", toTitle: "Fixture B", reason: "Synthetic link only" }],
};
const refused = () => Response.json({ error: "Fixture refusal" }, { status: 503 });

async function mount(t: TestContext, lang: "en" | "zh", expected: Operation[]) {
	const dom = parseHTML('<!doctype html><html><body><main></main></body></html>');
	const pending: PromiseWithResolvers<Response>[] = [];
	const unexpected: unknown[] = [];
	const globals = {
		React, window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element,
		Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
			try {
				assert.equal(url, "/api/dsh-workspace");
				assert.equal(init?.method, "POST");
				assert.ok(expected[pending.length], "unexpected extra request");
				assert.deepEqual(JSON.parse(String(init?.body)), {
					action: "study-links", course, batch: proposal.id, operation: expected[pending.length],
				});
			} catch (error) {
				unexpected.push(error);
				throw error;
			}
			const response = Promise.withResolvers<Response>();
			pending.push(response);
			return response.promise;
		},
	};
	const original = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	const restoreModalDom = installModalDom(dom);
	const host = dom.document.querySelector("main");
	assert.ok(host);
	const root = createRoot(host);
	t.after(async () => {
		try {
			await act(async () => { root.unmount(); for (const request of pending) request.resolve(refused()); });
		} finally {
			restoreModalDom();
			for (const [key, descriptor] of original) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
		assert.deepEqual(unexpected, []);
	});
	await act(async () => root.render(<LanguageProvider initial={lang}>
		<button type="button" id="elsewhere">Other fixture control</button>
		<StudyLinkPreview course={course} proposal={proposal} />
	</LanguageProvider>));
	const action = host.querySelector<HTMLButtonElement>('[data-testid="study-links-action"]');
	const status = host.querySelector('[role="status"]');
	const elsewhere = host.querySelector<HTMLButtonElement>("#elsewhere");
	assert.ok(action && status && elsewhere);
	const settle = (index: number, response: Response) => act(async () => {
		const next = pending[index];
		assert.ok(next, "expected a held synthetic request");
		next.resolve(response);
	});
	return { dom, host, status, action, elsewhere, pending, settle };
}

for (const [lang, labels] of [
	["en", { save: "Saving links…", undo: "Undoing links…", saved: /^Saved\./, undone: /^This batch of links has been removed\./, preview: /^Preview only\./, saveButton: "Confirm save", undoButton: "Undo this batch" }],
	["zh", { save: "正在保存串联…", undo: "正在撤销串联…", saved: /^已保存。/, undone: /^已撤销本批虚线。/, preview: /^仅供预览。/, saveButton: "确认保存", undoButton: "撤销本批虚线" }],
] as const) {
	for (const operation of ["save", "undo"] as const) {
		test("manual Study Links " + operation + " reports actual pending and refusal (" + lang + ")", async t => {
			const saved = operation === "undo";
			const f = await mount(t, lang, ["status", operation, operation]);
			assert.equal(f.pending.length, 1);
			await f.settle(0, Response.json({ saved }));
			assert.match(f.status.textContent ?? "", saved ? labels.saved : labels.preview);
			assert.equal(f.action.textContent, saved ? labels.undoButton : labels.saveButton);
			await act(async () => { f.action.focus(); f.action.click(); });
			assert.equal(f.action.disabled, true);
			const firstPending = f.status.textContent;
			assert.equal(f.host.querySelector('[role="status"]'), f.status);
			assert.equal(f.host.querySelectorAll('[role="status"]').length, 1);
			await act(async () => { f.elsewhere.focus(); f.action.click(); });
			assert.equal(f.pending.length, 2, "cannot duplicate a held write");
			await f.settle(1, refused());
			assert.equal(f.status.textContent, "Fixture refusal");
			assert.equal(f.action.disabled, false);
			assert.equal(f.action.textContent, saved ? labels.undoButton : labels.saveButton, "refusal does not change accepted state");
			assert.equal(f.dom.document.activeElement, f.elsewhere);
			await act(async () => { f.action.click(); });
			const retryPending = f.status.textContent;
			await f.settle(2, Response.json({ saved: !saved }));
			assert.match(f.status.textContent ?? "", saved ? labels.undone : labels.saved);
			assert.equal(f.action.textContent, saved ? labels.saveButton : labels.undoButton);
			assert.equal(f.action.disabled, false);
			assert.equal(f.dom.document.activeElement, f.elsewhere, "settlement does not programmatically move focus");
			assert.equal(f.pending.length, 3);
			assert.equal(firstPending, labels[operation]);
			assert.equal(retryPending, labels[operation]);
		});
	}
}

test("retrying unknown Study Links status is not a save or undo", async t => {
	const f = await mount(t, "en", ["status", "status"]);
	assert.equal(f.status.textContent, "Checking saved links…");
	assert.equal(f.action.disabled, true);
	await f.settle(0, refused());
	assert.equal(f.status.textContent, "Fixture refusal");
	assert.equal(f.action.textContent, "Retry");
	await act(async () => f.action.click());
	assert.equal(f.status.textContent, "Checking saved links…");
	assert.equal(f.action.disabled, true);
	await f.settle(1, Response.json({ saved: false }));
	assert.match(f.status.textContent ?? "", /^Preview only\./);
	assert.equal(f.pending.length, 2);
});
