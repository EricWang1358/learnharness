import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { parseHTML } from "linkedom";
import { PluginFrontendManager } from "../components/plugin-manager.ts";
import type { PluginFrontendModule, PluginInfo, PluginSurfaceTarget, PluginUi } from "../src/core/index.ts";
import * as notes from "../plugins/session-notes/src/main.ts";

const turn = () => new Promise(resolve => setImmediate(resolve));

/** Real manager, plugin activation and recovery DOM. The editor can stay closed
 * throughout a failed Add to Notes. No plugin staging or live server required. */
async function fixture(t: TestContext, failure: "read" | "conflict" | "save") {
	const { window, document } = parseHTML("<html><body></body></html>");
	for (const [key, value] of Object.entries({ window, document })) {
		const saved = Object.getOwnPropertyDescriptor(globalThis, key);
		Object.defineProperty(globalThis, key, { value, configurable: true });
		t.after(() => {
			if (saved) Object.defineProperty(globalThis, key, saved);
			else Reflect.deleteProperty(globalThis, key);
		});
	}
	const state = { failure: failure as string, puts: 0, clipboard: "", denyCopy: false, saved: "original" };
	Object.defineProperty(document, "defaultView", { value: { navigator: { clipboard: {
		async writeText(text: string) { if (state.denyCopy) throw new Error("denied"); state.clipboard = text; },
	} } } });
	const buttons = new Map<string, () => void | Promise<void>>();
	let close: (() => void | Promise<void>) | undefined;
	const ui: Pick<PluginUi, "mountButton" | "openDialog"> = {
		mountButton(_container, props) {
			buttons.set(props.label, props.onClick);
			return { update() {}, dispose() {} };
		},
		openDialog(props) {
			assert.equal(typeof props.content, "function");
			const child = new AbortController();
			close = props.onClose;
			if (typeof props.content === "function") props.content(document.body, child.signal);
			return { update() {}, dispose() {
				child.abort(); buttons.clear(); document.body.replaceChildren(); close = undefined;
			} };
		},
	};
	const id = "session-notes";
	const plugin: PluginInfo = { id, origin: "core", enabled: true, revision: "1", status: "active",
		manifest: { id, apiVersion: 1, name: "Session Notes", version: "0.1.0", minAppVersion: "0.9.0", main: "main.js" } };
	let prepareClose: ((invalidate?: () => void) => Promise<boolean>) | undefined;
	const manager = new PluginFrontendManager({
		onPrepareClose(save, revocable) {
			assert.equal(revocable, true);
			prepareClose = save;
			return () => { prepareClose = undefined; };
		},
		pathname: () => "/chat/fake", navigate() {}, createUi: () => ui as PluginUi,
		importModule: async () => notes as unknown as PluginFrontendModule,
		async fetch(_url, init) {
			if (init?.method === "PUT") { state.puts++; return Response.json({}); }
			if (init?.method !== "POST") return Response.json({ plugins: [] });
			const { operation, input } = JSON.parse(String(init.body));
			if (operation === state.failure + "-note") return Response.json({ error: "offline" }, { status: 503 });
			if (operation === "read-note") return Response.json({ result: { text: state.saved, revision: "original-revision" } });
			assert.equal(input.expected, "original-revision");
			if (state.failure === "conflict") return Response.json({ result: { status: "conflict" } });
			state.saved = input.text;
			return Response.json({ result: { status: "saved", revision: "updated" } });
		},
	});
	manager.reconcile([plugin]); await turn();
	t.after(() => manager.dispose());
	const append = async (text: string) => {
		const action = manager.getSnapshot().plugins[0]!.selectionActions![0]!;
		assert.ok(manager.tryRunSelectionAction(id, action, {
			sessionId: "fake", text, kind: "teaching", surfaceTarget: {} as PluginSurfaceTarget, signal: new AbortController().signal,
			source: { kind: "message", messageId: "m" }, selector: { start: 0, end: text.length, prefix: "", suffix: "" },
		}));
		await turn();
	};
	const click = async (label: string) => { assert.ok(buttons.has(label), label); await buttons.get(label)!(); await turn(); };
	return { state, document, manager, append, click, close: () => close!(), disable: () => manager.setEnabled(id, false),
		prepareClose: (invalidate?: () => void) => prepareClose?.(invalidate), hasButton: (label: string) => buttons.has(label),
		warns: () => !window.dispatchEvent(new window.Event("beforeunload", { cancelable: true })) };
}

test("an actual Add to Notes after approval revokes it once, keeps the draft editable and permits a clean retry", async t => {
	const f = await fixture(t, "save");
	let revoked = 0;
	assert.equal(await f.prepareClose(() => revoked++), true);
	await f.append("late");
	await f.append("second");
	assert.equal(revoked, 1);
	assert.equal(f.warns(), true);
	const failed = f.prepareClose(() => revoked++); await turn();
	await f.click("Cancel");
	assert.equal(await failed, false);
	await f.append("after cancellation");
	assert.equal(revoked, 1);
	assert.equal(f.state.saved, "original");
	f.state.failure = "";
	assert.equal(await f.prepareClose(() => revoked++), true);
	assert.equal(f.state.saved, "original\n\nlate\n\nsecond\n\nafter cancellation");
	assert.equal(f.warns(), false);
	await f.append("saved while verifying");
	assert.equal(revoked, 2, "an intervening automatic save cannot renew prior consent");
	assert.equal(f.state.saved, "original\n\nlate\n\nsecond\n\nafter cancellation\n\nsaved while verifying");
	assert.equal(f.state.puts, 0);
	assert.equal(await f.prepareClose(), true, "old hosts can omit the revocation");
});

test("desktop close cancels safely, then saves unread additions without disabling the plugin", async t => {
	const f = await fixture(t, "read");
	await f.append("selected");
	const first = f.prepareClose(); await turn();
	assert.equal(f.hasButton("Discard drafts and disable"), false);
	await f.click("Copy draft"); assert.equal(f.state.clipboard, "selected");
	await f.click("Cancel"); assert.equal(await first, false);
	assert.equal(f.warns(), true);
	const retry = f.prepareClose(); await turn();
	f.state.failure = "";
	await f.click("Retry save");
	assert.equal(await retry, true);
	assert.equal(f.state.saved, "original\n\nselected");
	assert.equal(f.warns(), false);
	assert.equal(f.state.puts, 0);
	assert.equal(f.manager.getSnapshot().plugins[0]!.phase, "active");
	f.manager.reconcile([]);
	assert.equal(f.prepareClose(), undefined);
});

test("desktop close cannot bypass a conflicting note or a concurrent disable", async t => {
	const f = await fixture(t, "conflict");
	await f.append("retained");
	const disable = f.disable(); await turn();
	assert.equal(await f.prepareClose(), false);
	await f.click("Cancel"); await disable;
	const close = f.prepareClose(); await turn();
	await f.disable();
	assert.equal(f.hasButton("Discard drafts and disable"), false);
	assert.equal(await f.prepareClose(), false);
	await f.click("Retry save");
	assert.equal(f.document.querySelector("textarea")!.value, "original\n\nretained");
	f.manager.reconcile([]);
	assert.equal(await close, false);
	assert.equal(f.state.puts, 0);
	assert.equal(f.state.saved, "original");
});

test("unread additions can be copied, cancelled and retried before Core disable", async t => {
	const f = await fixture(t, "read");
	await f.append("selected");
	const first = f.disable(); await turn();
	assert.match(f.document.body.textContent!, /Only the pending additions/);
	await f.click("Copy draft"); assert.equal(f.state.clipboard, "selected");
	await f.click("Cancel"); await first;
	assert.equal(f.state.puts, 0);
	assert.equal(f.warns(), true);
	const second = f.disable(); await turn();
	f.state.failure = "";
	await f.click("Retry save"); await second;
	assert.equal(f.state.saved, "original\n\nselected");
	assert.equal(f.state.puts, 1);
	assert.equal(f.warns(), false);
});

test("conflict retry cannot overwrite a file and discard only covers the drafts actually shown", async t => {
	const f = await fixture(t, "conflict");
	await f.append("one");
	const first = f.disable(); await turn();
	await f.click("Retry save");
	assert.match(f.document.body.textContent!, /saved note changed/);
	f.state.denyCopy = true;
	const source = f.document.querySelector("textarea")!;
	let selected = false;
	source.select = () => { selected = true; };
	await f.click("Copy draft"); assert.equal(selected, true);
	assert.equal(source.value, "original\n\none");
	await f.append("two");
	await f.click("Discard drafts and disable"); await first;
	assert.equal(f.state.puts, 0);
	const second = f.disable(); await turn();
	assert.equal(f.document.querySelector("textarea")!.value, "original\n\none\n\ntwo");
	await f.click("Discard drafts and disable"); await second;
	assert.equal(f.state.puts, 1);
	assert.equal(f.state.saved, "original");
});

test("closing recovery cancels disable, and a forced teardown releases a pending decision", async t => {
	const f = await fixture(t, "save");
	await f.append("retained");
	const first = f.disable(); await turn();
	await f.close(); await first;
	assert.equal(f.manager.getSnapshot().plugins[0]!.busy, false);
	const again = f.disable(); await turn();
	assert.equal(f.document.querySelector("textarea")!.value, "original\n\nretained");
	f.manager.reconcile([]); await again; await turn();
	assert.equal(f.document.body.childElementCount, 0);
	assert.equal(f.state.puts, 0);
});
