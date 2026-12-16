import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { notifySettingsSaved } from "../components/settings-signal.ts";
import { Chat } from "../components/chat.tsx";
import { modelsNotConfigured } from "../src/core/index.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";


test("the real owned-mode Chat leaves model selection to DSH and retains a refused text draft", async () => {
	const savedReact = Object.getOwnPropertyDescriptor(globalThis, "React");
	Object.assign(globalThis, { React });
	const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
	Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
	async function mount(managedDshBeta: boolean) {
		const requests: string[] = [];
		let posts = 0;
		const mounted = await mountPluginChrome({ activate() {} }, <Chat
			chatId="one" title="Addition course" initialMessages={[]} managedDshBeta={managedDshBeta}
		/>, {
			pathname: "/chat/one",
			prepareDom(dom) {
				const prototype = dom.window.HTMLElement.prototype;
				const restore: (() => void)[] = [];
				function put(target: object, key: string, descriptor: PropertyDescriptor) {
					const before = Object.getOwnPropertyDescriptor(target, key);
					Object.defineProperty(target, key, { ...descriptor, configurable: true });
					restore.push(() => { if (before) Object.defineProperty(target, key, before); else Reflect.deleteProperty(target, key); });
				}
				const values = new Map<string, string>();
				const storage = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => values.set(k, v), removeItem: (k: string) => values.delete(k) };
				put(dom.window, "location", { value: new URL("http://127.0.0.1/chat/one") });
				put(dom.window, "localStorage", { value: storage });
				put(dom.window, "sessionStorage", { value: storage });
				put(prototype, "getAnimations", { value: () => [] });
				put(prototype, "offsetWidth", { get(this: HTMLElement) { return this.clientWidth; } });
				put(prototype, "animate", { value: () => ({ cancel() {}, finished: Promise.resolve() }) });
				return () => { for (const cleanup of restore.reverse()) cleanup(); };
			},
			fetch: async (input, init) => {
				const url = String(input);
				requests.push(url);
				if (url === "/api/settings") return managedDshBeta ? new Response(null, { status: 403 })
					: Response.json({ settings: { version: 1, dictation: { engine: "deepgram" } }, dictationEngine: "deepgram" });
				if (url === "/api/stt/token") return Response.json({ message: "Offline fixture: token unavailable." }, { status: 403 });
				if (url.startsWith("/api/models")) return Response.json({ providers: [], models: [], slots: {} });
				if (url === "/api/chats/one" || url === "/api/chats/one?view=stats") return Response.json({ messages: [], turns: [] });
				if (url === "/api/chat" && init?.method === "POST") {
					posts++;
					const body = JSON.parse(String(init.body));
					assert.equal(body.input.text, "Keep this addition question");
					return Response.json(modelsNotConfigured(["strong"]), { status: 503 });
				}
				return new Response(null, { status: 403 });
			},
		});
		return { ...mounted, requests, posts: () => posts };
	}
	try {
		const stable = await mount(false);
		try {
			assert.ok(stable.document.querySelector('[data-testid="model-control"]'));
			assert.ok(stable.requests.some(path => path === "/api/models"), "ordinary model control continues to read the legacy catalog");
			assert.ok(stable.requests.includes("/api/settings"), "ordinary mode still loads its existing voice preference");
			assert.ok(stable.requests.includes("/api/stt/token"), "the warmed stable voice proves the cached-provider contrast");
		} finally { await stable.close(); }
		const beta = await mount(true);
		try {
			assert.equal(beta.document.querySelector('[data-testid="model-control"], [data-testid="setup-cta"], [data-testid="setup-cta-keys"], [data-testid="dictation-toggle"]'), null);
			assert.equal(beta.requests.some(path => path.startsWith("/api/models")), false);
			await act(async () => {
				notifySettingsSaved("dictation");
				window.dispatchEvent(new window.Event("lh:kbd-toggle-dictation"));
			});
			assert.equal(beta.requests.includes("/api/settings"), false, "no legacy voice/graph preference or cache refresh");
			assert.equal(beta.requests.some(path => path.startsWith("/api/stt/")), false, "no warm token or audio request");
			assert.equal(beta.document.querySelector('[data-testid="composer"] [data-file-path-input]'), null);
			assert.equal(beta.requests.some(path => path.startsWith("/api/jobs") || path.endsWith("/side-chats")), false);
			const field = beta.document.querySelector<HTMLElement>('[data-testid="composer"] [role="textbox"]');
			assert.ok(field);
			const form = field.closest("form");
			assert.ok(form);
			await act(async () => {
				field.textContent = "Keep this addition question";
				field.dispatchEvent(new window.Event("input", { bubbles: true }));
			});
			await act(async () => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
			assert.equal(beta.posts(), 1, "a real composer send reaches the constructor's POST boundary");
			assert.equal(field.textContent, "Keep this addition question");
			assert.equal(beta.document.querySelector('[data-testid="setup-dialog"]'), null);
			assert.match(beta.document.body.textContent ?? "", /Something went wrong/);
			assert.equal(beta.requests.some(path => path.startsWith("/api/models")), false, "refusal neither opens a legacy dialog nor reads the catalog");
			assert.equal(beta.requests.includes("/api/settings"), false);
			assert.equal(beta.requests.some(path => path.startsWith("/api/stt/")), false);
		} finally { await beta.close(); }
	} finally {
		if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver); else Reflect.deleteProperty(globalThis, "ResizeObserver");
		if (savedReact) Object.defineProperty(globalThis, "React", savedReact); else Reflect.deleteProperty(globalThis, "React");
	}
});
