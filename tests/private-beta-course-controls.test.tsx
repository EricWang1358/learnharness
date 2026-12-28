import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { notifySettingsSaved } from "../components/settings-signal.ts";
import { Chat } from "../components/chat.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import { modelsNotConfigured, type LhMessage } from "../src/core/index.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";


test("the real owned-mode Chat leaves model selection to DSH and retains a refused text draft", async t => {
	const savedReact = Object.getOwnPropertyDescriptor(globalThis, "React");
	Object.assign(globalThis, { React });
	const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
	Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
	async function mount(managedDshBeta: boolean, { initiallyInFlight = false, initialMessages = [], language }: {
		initiallyInFlight?: boolean; initialMessages?: LhMessage[]; language?: "zh" | "en";
	} = {}) {
		const requests: string[] = [];
		let posts = 0;
		const chat = <Chat
			chatId="one" title="Addition course" initialMessages={initialMessages} managedDshBeta={managedDshBeta} initiallyInFlight={initiallyInFlight}
		/>;
		const view = language ? <LanguageProvider initial={language}>{chat}</LanguageProvider> : chat;
		const mounted = await mountPluginChrome({ activate() {} }, view, {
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
				if (url === "/api/dsh-clarification?chatId=one") return Response.json(null);
				if (url === "/api/settings") return managedDshBeta ? new Response(null, { status: 403 })
					: Response.json({ settings: { version: 1, dictation: { engine: "deepgram" } }, dictationEngine: "deepgram" });
				if (url === "/api/stt/token") return Response.json({ message: "Offline fixture: token unavailable." }, { status: 403 });
				if (url.startsWith("/api/models")) return Response.json({ providers: [], models: [], slots: {} });
				if (url === "/api/chats/one" || url === "/api/chats/one?view=stats") return Response.json({ messages: initialMessages, turns: [] });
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
		await t.test("only ordinary DSH checks for pending clarifications and suggests side questions", async () => {
			const prefix = process.env.LH_RELEASE_PREFIX;
			process.env.LH_RELEASE_PREFIX = "dsh-";
			const assistant = {
				role: "assistant", api: "dsh", provider: "fixture", model: "fixture", timestamp: 1, stopReason: "toolUse",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			} as const;
			const lesson: LhMessage[] = [
				{ ...assistant, id: "probe", content: [{ type: "toolCall", id: "done", name: "probe_done", arguments: {} }] },
				{ id: "done-result", role: "toolResult", toolCallId: "done", toolName: "probe_done", content: [], details: { ok: true }, isError: false, timestamp: 2 },
				{ ...assistant, id: "question", content: [{ type: "toolCall", id: "pending", name: "explain",
					arguments: { type: "check", nodeId: "node", question: "Explain the result", correctAnswer: "Fixture" } }] },
			];
			try {
				for (const managed of [false, true]) {
					const session = await mount(managed, { initiallyInFlight: true });
					try {
						assert.equal(session.requests.some(path => path.startsWith("/api/dsh-clarification")), !managed);
					} finally { await session.close(); }
					for (const language of ["zh", "en"] as const) {
						const pending = await mount(managed, { initialMessages: lesson, language });
						try {
							const hint = pending.document.querySelector('[data-testid="missing-passage"]');
							assert.ok(hint);
							assert.match(hint.textContent ?? "", language === "zh" ? /可以直接作答/ : /answer directly/);
							assert.equal(/侧问|side question/.test(hint.textContent ?? ""), !managed);
							assert.ok(pending.document.querySelector('[data-testid="question-dock"]'));
						} finally { await pending.close(); }
					}
				}
			} finally {
				if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
				else process.env.LH_RELEASE_PREFIX = prefix;
			}
		});
	} finally {
		if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver); else Reflect.deleteProperty(globalThis, "ResizeObserver");
		if (savedReact) Object.defineProperty(globalThis, "React", savedReact); else Reflect.deleteProperty(globalThis, "React");
	}
});
