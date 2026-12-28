import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { MessageResponse } from "../components/ai-elements/message.tsx";
import { MathDisplay } from "../components/md-blocks.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import { installModalDom } from "./modal-dom.ts";

(globalThis as { React?: typeof React }).React = React;
const dom = parseHTML("<html><body></body></html>");
const { window, document } = dom;
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });

type CopyFixture = {
	host: HTMLElement;
	render: (node: React.ReactNode) => Promise<void>;
	copy: (label: string) => Promise<string>;
	setWrite: (next: (text: string) => Promise<void>) => void;
	setFallback: (allowed: boolean) => void;
	setLegacyFocus: (takesFocus: boolean) => void;
	duringFallback: (callback: () => void) => void;
	writes: string[];
	fallbackWrites: string[];
};

async function withCopy(run: (fixture: CopyFixture) => Promise<void>) {
	const writes: string[] = [], fallbackWrites: string[] = [], unexpected: string[] = [];
	let modernWrite: (text: string) => Promise<void> = async () => {};
	let fallbackAllowed = false;
	let legacyTakesFocus = false;
	let afterSelection = () => {};
	const textarea = window.HTMLTextAreaElement.prototype;
	const mocks = [
		[globalThis, "navigator", { userAgent: "Synthetic markdown document", clipboard: { writeText: async (text: string) => {
			writes.push(text);
			await modernWrite(text);
		} } }],
		[globalThis, "fetch", async (input: RequestInfo | URL) => {
			unexpected.push(String(input));
			throw new Error("Synthetic markdown must not use the network");
		}],
		[textarea, "select", function (this: HTMLTextAreaElement) { if (legacyTakesFocus) this.focus(); }],
		[document, "execCommand", (command: string) => {
			assert.equal(command, "copy");
			const temporary = document.querySelector("textarea");
			assert.ok(temporary);
			fallbackWrites.push(temporary.value);
			afterSelection();
			return fallbackAllowed;
		}],
	] as const;
	const saved = mocks.map(([obj, key]) => [obj, key, Object.getOwnPropertyDescriptor(obj, key)] as const);
	for (const [obj, key, value] of mocks) Object.defineProperty(obj, key, { configurable: true, writable: true, value });
	const restore = installModalDom(dom);
	const syntheticActive = Object.getOwnPropertyDescriptor(document, "activeElement")!.get!;
	Object.defineProperty(document, "activeElement", { configurable: true, get: () => {
		const active = syntheticActive.call(document) as Element | null;
		return active?.isConnected ? active : document.body;
	} });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await run({ host, writes, fallbackWrites,
			render: node => act(async () => root.render(node)),
			setWrite: next => { modernWrite = next; },
			setFallback: allowed => { fallbackAllowed = allowed; },
			setLegacyFocus: takesFocus => { legacyTakesFocus = takesFocus; },
			duringFallback: callback => { afterSelection = callback; },
			async copy(label) {
				const button = Array.from(host.querySelectorAll("button")).find(b => b.getAttribute("aria-label") === label);
				assert.ok(button);
				const count = writes.length;
				await act(async () => button.click());
				assert.equal(writes.length, count + 1);
				return writes[count]!;
			},
		});
	} finally {
		try {
			await act(async () => root.unmount());
			host.remove();
		} finally {
			restore();
			for (const [obj, key, old] of saved) {
				if (old) Object.defineProperty(obj, key, old);
				else Reflect.deleteProperty(obj, key);
			}
		}
		assert.deepEqual(unexpected, []);
	}
}

test("display equation copies pasteable display Markdown, including from legacy MathML", async () => {
	await withCopy(async ({ host, render, copy }) => {
		const tex = String.raw`\int_0^1 x^2\,dx = \frac{1}{3}`;
		const markdown = `$$\n${tex}\n$$`;
		await render(<MessageResponse>{markdown}</MessageResponse>);
		assert.equal(host.querySelector("annotation"), null, "the current renderer does not need MathML");
		const copied = await copy("Copy equation source");
		assert.equal(copied, markdown);
		await render(<MessageResponse>{copied}</MessageResponse>);
		assert.ok(host.querySelector(".katex-display"));

		await render(<MathDisplay className="katex-display">
			<span className="katex" dangerouslySetInnerHTML={{ __html: '<math><semantics><annotation encoding="application/x-tex">legacy TeX</annotation></semantics></math>' }} />
		</MathDisplay>);
		assert.equal(await copy("Copy equation source"), "$$\nlegacy TeX\n$$");
	});
});

test("Mermaid copies its whole fence, including info-string meta", async () => {
	await withCopy(async ({ host, render, copy }) => {
		const markdown = '```mermaid title="Proof chart"\nflowchart LR\nAlpha --> Beta\n```';
		await render(<MessageResponse>{markdown}</MessageResponse>);
		const copied = await copy("Copy diagram source");
		assert.equal(copied, markdown);
		await render(<MessageResponse>{copied}</MessageResponse>);
		assert.ok(host.querySelector('[data-testid="md-mermaid"] svg.pele'));
	});
});

test("table copy writes GFM, while ordinary code copy still writes just the code", async () => {
	await withCopy(async ({ render, copy }) => {
		const table = "| A | B |\n| :--- | ---: |\n| `f()` | **bold** and $x^2$ |";
		await render(<MessageResponse>{`${table}\n\n\`\`\`js startLine=3\nconst n = 1;\n\`\`\``}</MessageResponse>);
		assert.equal(await copy("Copy table"), table);
		assert.equal(await copy("Copy code"), "const n = 1;\n");
	});
});

const codeFence = String.fromCharCode(96).repeat(3);
function renderCode(f: CopyFixture, value: string, language: "en" | "zh") {
	return f.render(<LanguageProvider initial={language}>
		<MessageResponse>{codeFence + "text\n" + value + codeFence}</MessageResponse>
	</LanguageProvider>);
}

function codeButton(f: CopyFixture, label = "Copy code") {
	const control = f.host.querySelector<HTMLButtonElement>('[data-testid="md-copy"]');
	assert.ok(control);
	assert.equal(control.getAttribute("aria-label"), label);
	return control;
}

// Both SVGs stay mounted for the crossfade. Check the two opposing visual
// states, including that an unsuccessful attempt cannot fade out an old check.
function assertCopyState(control: HTMLButtonElement, state: "idle" | "pending" | "copied" | "failed") {
	for (const name of ["copy", "check"]) {
		const icon = control.querySelector(".lucide-" + name);
		assert.ok(icon);
		const shown = (name === "check") === (state === "copied");
		assert.equal(icon.classList.contains("opacity-100"), shown, name + " during " + state);
		assert.equal(icon.classList.contains("opacity-0"), !shown, name + " during " + state);
		if (state === "pending" || state === "failed") assert.ok(icon.classList.contains("transition-none"), state);
	}
}

// LinkeDOM has no native keyboard default action. Deliver the zero-detail click
// Chromium dispatches for Enter/Space; the component still uses its native button.
async function activateByKeyboard(control: HTMLButtonElement) {
	const click = new window.Event("click", { bubbles: true, cancelable: true });
	Object.defineProperty(click, "detail", { value: 0 });
	await act(async () => { control.dispatchEvent(click); });
}

function heldWrite() {
	let resolve!: () => void, reject!: (reason: Error) => void;
	const promise = new Promise<void>((accept, refuse) => { resolve = accept; reject = refuse; });
	return { promise, resolve, reject };
}

test("a new keyboard copy clears the old check and reports failure without moving focus; explicit retry can succeed", async () => {
	await withCopy(async f => {
		const first = "const sample = 1;\n", second = "const sample = 2;\n";
		await renderCode(f, first, "zh");
		const control = codeButton(f, "复制代码"), feedback = control.parentElement?.querySelector('[role="status"]');
		assertCopyState(control, "idle");
		await act(async () => control.focus());
		await activateByKeyboard(control);
		const successText = feedback?.textContent;
		assertCopyState(control, "copied");
		assert.equal(document.activeElement, control);
		await renderCode(f, second, "zh");
		assert.equal(codeButton(f, "复制代码"), control);
		assert.deepEqual(f.writes, [first], "a code update does not copy anything");

		const pending = heldWrite();
		f.setWrite(() => pending.promise);
		await activateByKeyboard(control);
		assertCopyState(control, "pending");
		const pendingText = feedback?.textContent;
		await act(async () => { pending.reject(new Error("Synthetic clipboard refusal")); });
		assertCopyState(control, "failed");
		assert.equal(successText, "已复制");
		assert.equal(pendingText, "");
		assert.equal(control.parentElement?.querySelector('[role="status"]'), feedback);
		assert.ok(feedback);
		assert.equal(feedback.getAttribute("aria-atomic"), "true");
		assert.equal(feedback.textContent, "复制失败，请重试。");
		assert.equal(feedback.classList.contains("sr-only"), false);
		assert.equal(document.activeElement, control);
		assert.deepEqual(f.writes, [first, second]);
		assert.deepEqual(f.fallbackWrites, [second]);
		assert.equal(document.querySelector("textarea"), null);

		f.setWrite(async () => { throw new Error("Synthetic modern write unavailable"); });
		f.setFallback(true);
		await activateByKeyboard(control);
		assert.deepEqual(f.writes, [first, second, second]);
		assert.deepEqual(f.fallbackWrites, [second, second]);
		assertCopyState(control, "copied");
		assert.equal(feedback.textContent, "已复制");
		assert.equal(feedback.classList.contains("sr-only"), true);
		assert.equal(document.activeElement, control);
	});
});

test("a throwing legacy clipboard cannot leave copied lesson text in the document", async () => {
	await withCopy(async f => {
		await renderCode(f, "const example = true;\n", "en");
		f.setWrite(async () => { throw new Error("Synthetic modern write unavailable"); });
		f.duringFallback(() => { throw new Error("Synthetic legacy copy refusal"); });
		const control = codeButton(f);
		await activateByKeyboard(control);
		assert.equal(document.querySelector("textarea"), null);
		assert.equal(control.parentElement?.querySelector('[role="status"]')?.textContent, "Copy failed. Try again.");
	});
});

test("a delayed earlier success cannot replace newer Copy feedback after the newer write failed", async () => {
	await withCopy(async f => {
		const first = "const sample = 3;\n", second = "const sample = 4;\n";
		await renderCode(f, first, "en");
		const control = codeButton(f), feedback = control.parentElement?.querySelector('[role="status"]');
		const older = heldWrite();
		f.setWrite(() => older.promise);
		await activateByKeyboard(control);
		await renderCode(f, second, "en");
		assert.equal(codeButton(f), control);
		f.setWrite(async () => { throw new Error("Synthetic latest write refused"); });
		await activateByKeyboard(control);
		const newestStatus = feedback?.textContent;
		assertCopyState(control, "failed");
		await act(async () => { older.resolve(); });
		assertCopyState(control, "failed");
		assert.equal(newestStatus, "Copy failed. Try again.");
		assert.equal(feedback?.textContent, newestStatus);
		assert.deepEqual(f.writes, [first, second]);
		assert.deepEqual(f.fallbackWrites, [second]);
	});
});

test("an earlier refusal cannot fall back to copying old text after a newer success", async () => {
	await withCopy(async f => {
		const older = heldWrite();
		await renderCode(f, "older\n", "en");
		const control = codeButton(f);
		f.setWrite(() => older.promise);
		await activateByKeyboard(control);
		await renderCode(f, "newer\n", "en");
		assert.equal(codeButton(f), control);
		f.setWrite(async () => {});
		f.setFallback(true);
		await activateByKeyboard(control);
		assertCopyState(control, "copied");
		await act(async () => { older.reject(new Error("Late refusal")); });
		assert.deepEqual(f.writes, ["older\n", "newer\n"]);
		assert.deepEqual(f.fallbackWrites, [], "a stale fallback would replace the newer clipboard contents");
		assertCopyState(control, "copied");
		assert.equal(control.parentElement?.querySelector('[role="status"]')?.textContent, "Copied");
	});
});

test("a refusal after unmount cannot use the old clipboard fallback", async () => {
	await withCopy(async f => {
		const older = heldWrite();
		await renderCode(f, "older\n", "en");
		f.setWrite(() => older.promise);
		f.setFallback(true);
		await activateByKeyboard(codeButton(f));
		await f.render(null);
		await act(async () => { older.reject(new Error("Late refusal")); });
		assert.deepEqual(f.writes, ["older\n"]);
		assert.deepEqual(f.fallbackWrites, []);
	});
});

test("a keyboard fallback refusal restores focus from its own temporary selection for an immediate retry", async () => {
	await withCopy(async f => {
		const content = "const sample = 5;\n";
		await renderCode(f, content, "en");
		const control = codeButton(f);
		f.setWrite(async () => { throw new Error("Synthetic modern copy unavailable"); });
		f.setLegacyFocus(true);
		f.duringFallback(() => assert.ok(document.activeElement?.matches("textarea")));
		await act(async () => control.focus());
		await activateByKeyboard(control);
		assert.equal(document.activeElement === control, true, "loss to our removed temporary selection should return to the keyboard origin");
		assert.equal(control.parentElement?.querySelector('[role="status"]')?.textContent, "Copy failed. Try again.");
		assert.equal(document.querySelector("textarea"), null);
		assert.deepEqual(f.writes, [content]);
		assert.deepEqual(f.fallbackWrites, [content]);

		f.setFallback(true);
		await activateByKeyboard(control);
		assert.equal(document.activeElement === control, true);
		assert.equal(control.parentElement?.querySelector('[role="status"]')?.textContent, "Copied");
		assert.deepEqual(f.writes, [content, content]);
		assert.deepEqual(f.fallbackWrites, [content, content]);
	});
});

test("fallback focus repair never overrides another focused control or a covered origin", async () => {
	await withCopy(async f => {
		const content = "const sample = 6;\n";
		await renderCode(f, content, "en");
		const control = codeButton(f);
		const elsewhere = document.createElement("button");
		elsewhere.textContent = "Synthetic other control";
		const overlay = document.createElement("aside");
		overlay.setAttribute("role", "dialog");
		document.body.append(elsewhere);
		try {
			f.setLegacyFocus(true);
			f.setWrite(async () => { throw new Error("Synthetic clipboard refusal"); });
			f.duringFallback(() => elsewhere.focus());
			await act(async () => control.focus());
			await activateByKeyboard(control);
			assert.equal(document.activeElement === elsewhere, true, "a different focus during the fallback wins");

			f.duringFallback(() => {});
			const pending = heldWrite();
			f.setWrite(() => pending.promise);
			await act(async () => control.focus());
			await activateByKeyboard(control);
			document.body.append(overlay);
			await act(async () => { pending.reject(new Error("Synthetic late refusal")); });
			assert.equal(document.activeElement === control, false, "a newer foreground must not refocus the covered Copy button");
			assert.deepEqual(f.writes, [content, content]);
			assert.deepEqual(f.fallbackWrites, [content, content]);
		} finally {
			elsewhere.remove();
			overlay.remove();
		}
	});
});

test("pointer copy and a keyboard origin already left before fallback do not restore the old button", async () => {
	await withCopy(async f => {
		const content = "const sample = 7;\n";
		await renderCode(f, content, "en");
		const control = codeButton(f);
		f.setLegacyFocus(true);
		f.setWrite(async () => { throw new Error("Synthetic clipboard refusal"); });
		await act(async () => control.focus());
		const pointerClick = new window.Event("click", { bubbles: true, cancelable: true });
		Object.defineProperty(pointerClick, "detail", { value: 1 });
		await act(async () => { control.dispatchEvent(pointerClick); });
		assert.equal(document.activeElement === control, false);

		const pending = heldWrite();
		f.setWrite(() => pending.promise);
		await act(async () => control.focus());
		await activateByKeyboard(control);
		const other = document.createElement("button");
		document.body.append(other);
		try {
			await act(async () => other.focus());
			await act(async () => { pending.reject(new Error("Synthetic delayed refusal")); });
			assert.equal(document.activeElement === control, false);
		} finally { other.remove(); }
		assert.deepEqual(f.writes, [content, content]);
		assert.deepEqual(f.fallbackWrites, [content, content]);
	});
});
