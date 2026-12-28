import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act, useLayoutEffect } from "react";
import { parseHTML } from "linkedom";
import { ExpandablePanel, SpringDisclosure } from "../components/ui-effects/primitives.tsx";

// Inspect the commit that toggles the trigger. Waiting for act() to finish
// would also flush passive effects, hiding a one-frame focus leak on close.
for (const Panel of [ExpandablePanel, SpringDisclosure]) {
	test(Panel.name + " removes closing children from focus during the trigger commit", async t => {
		const dom = parseHTML("<html><body><div id=root></div></body></html>");
		const frames = new Map<number, FrameRequestCallback>();
		let next = 0;
		const globals = {
			React, window: dom.window, document: dom.document, Node: dom.window.Node, HTMLElement: dom.window.HTMLElement,
			IS_REACT_ACT_ENVIRONMENT: true,
			requestAnimationFrame: (fn: FrameRequestCallback) => { frames.set(++next, fn); return next; },
			cancelAnimationFrame: (id: number) => { frames.delete(id); },
		};
		for (const [key, value] of Object.entries(globals)) {
			const before = Object.getOwnPropertyDescriptor(globalThis, key);
			Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
			t.after(() => {
				if (before) Object.defineProperty(globalThis, key, before);
				else Reflect.deleteProperty(globalThis, key);
			});
		}
		const { createRoot } = await import("react-dom/client");
		const host = document.getElementById("root")!;
		const root = createRoot(host);
		const read = () => {
			const panel = host.querySelector(".panel");
			return [host.querySelector("button")?.getAttribute("aria-expanded"), panel?.hasAttribute("inert"), panel?.getAttribute("aria-hidden")];
		};
		let commit: ReturnType<typeof read> = [];
		function Example({ open }: { open: boolean }) {
			useLayoutEffect(() => { commit = read(); }, [open]);
			return <>
				<button aria-expanded={open}>Details</button>
				<Panel open={open} active className="panel"><button>Inside</button></Panel>
			</>;
		}
		const render = async (open: boolean) => { await act(async () => root.render(<Example open={open} />)); };
		const frame = async () => {
			const pending = [...frames.values()];
			frames.clear();
			await act(async () => { for (const fn of pending) fn(performance.now()); });
		};
		try {
			await render(true);
			await frame();
			assert.deepEqual(read(), ["true", false, null]);
			await render(false);
			assert.deepEqual(commit, ["false", true, "true"]);
			assert.ok(host.querySelector(".panel button"), "content remains mounted for the exit animation");
			await render(true);
			assert.deepEqual(read(), ["true", true, "true"]);
			await frame();
			assert.deepEqual(read(), ["true", false, null]);
			await render(false);
			await render(true);
			await render(false);
			await frame();
			assert.deepEqual(read(), ["false", true, "true"], "a cancelled opening cannot restore focus");
		} finally {
			await act(async () => root.unmount());
		}
	});
}
