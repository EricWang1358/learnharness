import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { after, it } from "node:test";
import { parseHTML } from "linkedom";
import type { SourceDirectory } from "../src/core/index.ts";
const dom = parseHTML("<html><head></head><body></body></html>");
// Enable React's input-event path before loading react-dom, and make focus observable.
Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
// linkedom reports null rather than the browser's default input type.
const inputType = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "type")!;
Object.defineProperty(dom.window.HTMLInputElement.prototype, "type", {
	...inputType, get() { return inputType.get!.call(this) ?? "text"; },
});
let focused: Element | undefined, scrolled = 0;
dom.window.HTMLElement.prototype.focus = function () { focused = this; };
dom.window.HTMLElement.prototype.scrollIntoView = function () { scrolled++; };
dom.window.HTMLInputElement.prototype.select = function () {};
Object.defineProperty(dom.document, "activeElement", { configurable: true, get: () => focused ?? dom.document.body });
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { ChainTableOverlay } = await import("../components/chain-table.tsx");
const { ServerEventsProvider } = await import("../components/server-events.tsx");
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const originalFetch = globalThis.fetch;
after(() => { globalThis.fetch = originalFetch; });

function overlayDocument(onClose: () => void) {
	// eslint-disable-next-line @next/next/no-head-element -- document-root React fixture, not a Next page
	return <html><head /><body><InteractionLayersProvider><ServerEventsProvider connect={() => ({ close() {}, onOpen() {}, onEvent() {} })}>
		<ChainTableOverlay open nodes={[]} chains={[]} sessions={{}} fileSources={{}} onClose={onClose} />
	</ServerEventsProvider></InteractionLayersProvider></body></html>;
}

it("one Escape cancels inline source/folder editing without closing the overlay (document-root event delegation)", async () => {
	let closed = 0, writes = 0, windowEscapes = 0;
	globalThis.fetch = async (_url, init) => {
		if (init?.method === "POST") writes++;
		return Response.json({ organization: { version: 1, folders: [{ id: "parent", name: "Chemistry", parentId: null, createdAt: "2026-12-02" }], placements: {} }, sources: [{ id: "chat", kind: "chat", label: "Unextracted", createdAt: "2026-10-30" }] });
	};
	const root = createRoot(document);
	const onWindow = (event: KeyboardEvent) => { if (!event.defaultPrevented) windowEscapes++; };
	window.addEventListener("keydown", onWindow);
	try {
		await act(async () => { root.render(overlayDocument(() => { closed++; })); });
		for (const raw of ["null", "3", '"text"', "{"]) {
			const drop = new dom.window.Event("drop", { bubbles: true, cancelable: true });
			Object.defineProperty(drop, "dataTransfer", { value: { getData: () => raw } });
			await act(async () => { document.querySelector('[data-testid="source-root-drop"]')!.dispatchEvent(drop); });
		}
		assert.equal(writes, 0, "malformed drag payloads cannot mutate organization");
		const escape = async () => {
			const input = document.querySelector('[data-testid="source-name-input"]')!;
			assert.ok(input);
			const event = new dom.window.Event("keydown", { bubbles: true, cancelable: true }); Object.defineProperty(event, "key", { value: "Escape" });
			await act(async () => { input.dispatchEvent(event); });
			assert.equal(document.querySelector('[data-testid="source-name-input"]'), null);
			assert.equal(closed, 0); assert.equal(writes, 0); assert.equal(windowEscapes, 0);
		};
		await act(async () => { (document.querySelector('button[data-source-rename]') as HTMLElement).click(); });
		await escape();
		await act(async () => { (document.querySelector('[data-testid="add-source-folder"]') as HTMLElement).click(); });
		await escape();
		await act(async () => { (document.querySelector('[data-testid="folder-new-subfolder-parent"]') as HTMLElement).click(); });
		assert.ok(document.querySelector('[data-testid="new-subfolder-row-parent"]'));
		await escape();
		assert.equal(document.querySelector('[data-testid="new-subfolder-row-parent"]'), null);
		const event = new dom.window.Event("keydown", { bubbles: true, cancelable: true }); Object.defineProperty(event, "key", { value: "Escape" });
		await act(async () => { document.querySelector('[data-testid="chain-table"]')!.dispatchEvent(event); });
		assert.equal(closed, 1, "the next Escape closes the overlay normally"); assert.equal(windowEscapes, 0);
	} finally { await act(async () => { root.unmount(); }); window.removeEventListener("keydown", onWindow); }
});

for (const edited of [false, true]) it(edited
	? "nested folder retry preserves same-name input after a search remount"
	: "creating a nested folder retries a failed write, reveals current ancestors, and focuses the returned child", async () => {
	const directory: SourceDirectory = {
		organization: { version: 1, folders: [
			{ id: "outer", name: "Chemistry", parentId: null, createdAt: "2026-12-02" },
			{ id: "inner", name: "Week One", parentId: "outer", createdAt: "2026-12-02" },
			{ id: "existing", name: "Exercises", parentId: null, createdAt: "2026-12-02" },
		], placements: {} }, sources: [],
	};
	const writes: unknown[] = [];
	let respond!: (response: Response) => void;
	globalThis.fetch = async (url, init) => {
		assert.equal(url, "/api/graph/sources");
		if (init?.method !== "POST") return Response.json(directory);
		writes.push(JSON.parse(String(init.body)));
		if (writes.length === 1) return Response.json({ error: "Try again" }, { status: 500 });
		return new Promise<Response>(resolve => { respond = resolve; });
	};
	const root = createRoot(document);
	const byTest = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
	const click = async (id: string) => { await act(async () => { byTest(id).click(); }); };
	const type = async (input: HTMLInputElement, value: string) => { await act(async () => {
		input.focus();
		Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	}); };
	const enter = (input: HTMLInputElement) => {
		const event = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(event, "key", { value: "Enter" });
		input.dispatchEvent(event);
	};
	try {
		await act(async () => { root.render(overlayDocument(() => assert.fail("Editor must not close overlay"))); });
		const search = byTest("chain-table-search") as HTMLInputElement;
		await type(search, "Week One");
		assert.ok(!byTest("folder-row-existing"), "search hides the unrelated root folder");
		await click("folder-new-subfolder-inner");
		const input = byTest("source-name-input") as HTMLInputElement;
		assert.ok(document.activeElement === input, "child editor receives focus");
		await type(input, " Exercises ");
		const action = { action: "create-folder", name: "Exercises", parentId: "inner" };
		await act(async () => { enter(input); input.dispatchEvent(new dom.window.Event("focusout", { bubbles: true })); });
		assert.deepEqual(writes, [action], "Enter followed by blur writes once");
		assert.ok(byTest("source-name-input") === input, "failed save retains editor");
		assert.equal(input.value, " Exercises ");
		assert.ok(document.activeElement === input, "failed save restores editor focus");
		assert.match(byTest("new-subfolder-row-inner").textContent ?? "", /Try again/);
		await act(async () => { enter(input); });
		assert.deepEqual(writes, [action, action], "retry submits the retained draft");

		// Search auto-expanded both folders at submit time, while their saved
		// expansion was collapsed. Open only the outer folder while the write
		// is pending: success must keep it open AND expand the inner one.
		await type(search, "");
		await click("folder-toggle-outer");
		await type(search, "Week One");
		assert.ok(!byTest("folder-row-existing"));
		const remounted = byTest("source-name-input") as HTMLInputElement;
		if (edited) {
			assert.ok(remounted && remounted !== input);
			await type(remounted, " Exercises ");
		}
		const child = { id: "server-child", name: "Exercises", parentId: "inner", createdAt: "2026-12-03" };
		scrolled = 0;
		await act(async () => { respond(Response.json({ ...directory, organization: { ...directory.organization,
			folders: [...directory.organization.folders, child] }, createdFolderId: child.id })); });
		if (edited) {
			assert.equal(search.value, "Week One");
			assert.ok(byTest("source-name-input") === remounted && document.activeElement === remounted);
			assert.equal(remounted.value, " Exercises ");
			assert.deepEqual(writes, [action, action]);
			return;
		}
		assert.equal(search.value, "");
		assert.ok(byTest("folder-row-existing"), "clearing search restores unrelated rows");
		for (const id of ["outer", "inner"]) assert.equal(byTest(`folder-row-${id}`).dataset.chainNavExpanded, "true");
		const row = byTest("folder-row-server-child");
		assert.ok(row, "returned child is visible");
		assert.ok(byTest("source-folder-inner").contains(row));
		assert.ok(document.querySelector("[data-chain-nav-active]") === row, "new child is highlighted");
		assert.ok(document.activeElement === row, "new child receives focus");
		assert.ok(scrolled > 0);
		assert.ok(!byTest("new-subfolder-row-inner"));
		assert.deepEqual(writes, [action, action]);
	} finally { await act(async () => { root.unmount(); }); }
});

for (const { outcome, reopen } of [
	{ outcome: "accepted", reopen: false },
	{ outcome: "accepted", reopen: true },
	{ outcome: "refused", reopen: false },
	{ outcome: "refused", reopen: true },
]) it(`a ${outcome} reference rename respects its ${reopen ? "reopened" : "original"} editor`, async () => {
	const reference = { id: "ref-note", kind: "notes" as const, label: "Reference notes",
		filePath: "Synthetic/reference.txt", createdAt: "2026-10-29" };
	const directory: SourceDirectory = {
		organization: { version: 1, folders: [], placements: {} }, sources: [reference],
	};
	const requests: { method: string; body?: unknown }[] = [];
	const first = Promise.withResolvers<Response>();
	const acknowledged = (label: string) => Response.json({ ...directory, sources: [{ ...reference, label }] });
	globalThis.fetch = async (url, init) => {
		assert.equal(url, "/api/graph/sources", "no non-fixture routes");
		const method = init?.method ?? "GET";
		if (method === "GET") { requests.push({ method }); return Response.json(directory); }
		assert.equal(method, "POST");
		requests.push({ method, body: JSON.parse(String(init?.body)) });
		if (requests.length === 2) return first.promise;
		assert.equal(requests.length, 3, "only one explicit retry may follow");
		const last = requests.at(-1)?.body as { name?: string };
		assert.ok(last.name);
		return acknowledged(last.name);
	};
	const root = createRoot(document);
	const row = () => document.querySelector('[data-testid="cluster-group-ref-note"]');
	const editor = () => row()?.querySelector<HTMLInputElement>('[data-testid="source-name-input"]') ?? null;
	const rename = () => row()?.querySelector<HTMLButtonElement>('button[data-source-rename]') ?? null;
	const open = async () => {
		const button = rename(); assert.ok(button);
		await act(async () => { button.click(); });
		const input = editor(); assert.ok(input); return input;
	};
	const type = async (input: HTMLInputElement, value: string) => act(async () => {
		input.focus();
		Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		assert.equal(input.value, value);
	});
	const key = async (input: HTMLInputElement, key: string) => act(async () => {
		const event = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(event, "key", { value: key });
		input.dispatchEvent(event);
		assert.equal(event.defaultPrevented, true);
	});
	const expected = [{ method: "GET" }, {
		method: "POST", body: { action: "rename-source", id: reference.id, name: "Reference revised" },
	}];
	try {
		await act(async () => root.render(overlayDocument(() => assert.fail("Reference editing must leave Chains open"))));
		const search = document.querySelector<HTMLInputElement>('[data-testid="chain-table-search"]')!;
		await type(search, "Reference");
		assert.equal(rename()?.textContent, "Reference notes");
		const a = await open();
		await type(a, "Reference revised");
		await key(a, "Enter");
		assert.deepEqual(requests, expected);
		let b: HTMLInputElement | null = null;
		if (reopen) {
			await key(a, "Escape");
			assert.equal(editor() === null, true, "Escape leaves that editing occurrence");
			assert.equal(rename()?.textContent, "Reference notes", "no early optimistic label required");
			b = await open();
			assert.equal(a !== b, true, "new editing occurrence");
			await type(b, "New unsent label");
			assert.equal(b.value, "New unsent label");
		}
		if (outcome === "refused") {
			await act(async () => {
				search.focus();
				(b ?? a).dispatchEvent(new dom.window.Event("focusout", { bubbles: true }));
			});
			assert.deepEqual(requests, expected, "blur during an existing submission does not start a new save");
		}
		await act(async () => {
			first.resolve(outcome === "accepted" ? acknowledged("Reference revised")
				: Response.json({ error: "Synthetic rename refusal" }, { status: 503 }));
		});
		assert.deepEqual(requests, expected, "only the submitted edit is sent; Escape does not undo it");
		assert.equal(search.value, "Reference", "unrelated active search remains");
		if (outcome === "accepted") {
			if (!b) {
				assert.equal(editor() === null, true);
				assert.equal(rename()?.textContent, "Reference revised", "normal ack uses canonical parent snapshot");
			} else {
				assert.equal(editor() === b, true, "older acceptance must not close the newer unsent draft");
				assert.equal(b.value, "New unsent label");
				await key(b, "Escape");
				assert.equal(rename()?.textContent, "Reference revised", "older acceptance is still canonical");
				assert.deepEqual(requests, expected, "discarding the unsent draft starts no write");
			}
		} else {
			const ownInput = b ?? a;
			assert.equal(editor() === ownInput, true);
			assert.equal(ownInput.value, b ? "New unsent label" : "Reference revised");
			assert.match(document.querySelector('[data-testid="chain-table-overlay"]')?.textContent ?? "", /Synthetic rename refusal/,
				"the host still reports the refusal that actually occurred");
			assert.equal(document.activeElement === (b ? search : a), true, "only the original still-current edit is refocused");
			assert.equal(row()?.querySelector('[role="alert"]')?.textContent ?? "", b ? "" : "Synthetic rename refusal",
				"expired inline failure must not appear beside a new draft");
			const finalLabel = b ? "New unsent label" : "Reference revised";
			await act(async () => { ownInput.focus(); });
			await key(ownInput, "Enter");
			assert.deepEqual(requests, [...expected, { method: "POST", body: {
				action: "rename-source", id: reference.id, name: finalLabel,
			} }]);
			assert.equal(editor() === null, true);
			// The new draft doesn't match current search; removing the query reveals the accepted label.
			await type(search, "");
			assert.equal(rename()?.textContent, finalLabel);
		}
	} finally { await act(async () => { root.unmount(); }); }
});

for (const scenario of ["reopen", "edit", "retype"]) it(`nested folder acceptance preserves a newer draft: ${scenario}`, async () => {
	const folder = { id: "parent", name: "Parent", parentId: null, createdAt: "2026-12-02" };
	const directory: SourceDirectory = {
		organization: { version: 1, folders: [folder], placements: {} }, sources: [],
	};
	const child = { id: "old-child", name: "First folder", parentId: folder.id, createdAt: "2026-12-03" };
	const requests: Array<{ method: string; body?: unknown }> = [];
	const first = Promise.withResolvers<Response>();
	globalThis.fetch = async (url, init) => {
		assert.equal(url, "/api/graph/sources");
		const method = init?.method ?? "GET";
		requests.push({ method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
		if (method === "GET") return Response.json(directory);
		assert.equal(method, "POST");
		assert.equal(requests.length, 2, "opening the replacement must not submit");
		return first.promise;
	};
	const root = createRoot(document);
	const open = () => act(async () => {
		const button = document.querySelector<HTMLButtonElement>('[data-testid="folder-new-subfolder-parent"]');
		assert.ok(button);
		button.click();
	});
	const field = () => document.querySelector<HTMLInputElement>('[data-testid="new-subfolder-row-parent"] input');
	const type = async (input: HTMLInputElement, text: string) => act(async () => {
		input.focus();
		const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
		assert.ok(setter);
		setter.call(input, text);
		input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	});
	const key = async (input: HTMLInputElement, value: string) => act(async () => {
		const event = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(event, "key", { value });
		input.dispatchEvent(event);
	});
	try {
		await act(async () => root.render(overlayDocument(() => assert.fail("Escape only cancels the inline editor"))));
		await open();
		const original = field();
		assert.ok(original);
		await type(original, "First folder");
		await key(original, "Enter");
		assert.deepEqual(requests, [{ method: "GET" }, { method: "POST", body: { action: "create-folder", name: "First folder", parentId: "parent" } }]);
		if (scenario === "reopen") {
			await key(original, "Escape");
			assert.equal(field(), null);
			await open();
		}
		const replacement = field();
		assert.ok(replacement);
		assert.equal(replacement !== original, scenario === "reopen");
		await type(replacement, "Second folder");
		if (scenario === "retype") await type(replacement, "First folder");
		const expected = scenario === "retype" ? "First folder" : "Second folder";
		assert.equal(replacement.value, expected);
		await act(async () => first.resolve(Response.json({ ...directory, organization: { ...directory.organization, folders: [folder, child] }, createdFolderId: child.id })));
		assert.ok(document.querySelector('[data-testid="folder-row-old-child"]'), "the first accepted folder still appears");
		assert.equal(field()?.value, expected, "an old accepted create cannot clear a newer unsent editor in the same parent");
		assert.equal(field(), replacement);
		assert.equal(document.activeElement, replacement);
		assert.equal(requests.length, 2);
	} finally { await act(async () => { root.unmount(); }); }
});
