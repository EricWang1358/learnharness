import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act } from "react";
import { Chat } from "../components/chat.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import { dismissAppends, parseDismissInput } from "../src/core/input-events.ts";
import { pendingQuestionOf, type LhMessage } from "../src/core/native-messages.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const course = "skip-reading-fixture";
const recordPath = "/api/chats/" + course;
const draft = "  A tentative explanation.\nKeep this second line.  ";
const assistant = {
	role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture", timestamp: 1, stopReason: "toolUse",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
} as const;
const lesson: LhMessage[] = [
	{ ...assistant, id: "probe", content: [{ type: "toolCall", id: "done", name: "probe_done", arguments: {} }] },
	{ id: "done-result", role: "toolResult", toolCallId: "done", toolName: "probe_done", content: [{ type: "text", text: "Done" }], details: { ok: true }, isError: false, timestamp: 2 },
	{ ...assistant, id: "question", content: [{ type: "text", text: "Synthetic lesson." }, { type: "toolCall", id: "pending", name: "explain",
		arguments: { type: "check", nodeId: "node", question: "Explain the result", correctAnswer: "Fixture" } }] },
];

async function mountDismissalLesson(handle: (url: string, init: RequestInit | undefined) => Response | Promise<Response> | undefined, language: "en" | "zh" = "en") {
	const path = "/chat/" + course;
	const f = await mountPluginChrome({ activate() {} }, <LanguageProvider initial={language}><Chat chatId={course} title="Synthetic skip" initialMessages={lesson} initialConfigured /></LanguageProvider>, {
		pathname: path,
		prepareDom(dom) {
			const values = new Map<string, string>();
			const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value),
				removeItem: (key: string) => values.delete(key) };
			const globals = {
				Event: dom.window.Event,
				ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
				DOMRect: class {
					constructor(public x = 0, public y = 0, public width = 0, public height = 0) {}
					get left() { return this.x; } get right() { return this.x + this.width; }
					get top() { return this.y; } get bottom() { return this.y + this.height; }
				},
				navigator: { userAgent: "", platform: "" }, location: new URL("http://fixture" + path),
				localStorage: storage, sessionStorage: storage,
			};
			const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
			for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
			Object.defineProperty(dom.window.HTMLElement.prototype, "getAnimations", { configurable: true, value: () => [] });
			Object.defineProperty(dom.window.HTMLElement.prototype, "animate", { configurable: true, value: () => ({ cancel() {}, finished: Promise.resolve() }) });
			return () => {
				for (const [key, descriptor] of previous) {
					if (descriptor) Object.defineProperty(globalThis, key, descriptor);
					else Reflect.deleteProperty(globalThis, key);
				}
			};
		},
		fetch: async (input, init) => {
			const url = String(input);
			const handled = handle(url, init);
			if (handled) return handled;
			if (url === recordPath + "?view=stats") return Response.json({ turns: [] });
			if (url === recordPath + "/side-chats") return Response.json({ threads: [], answering: {} });
			if (url === "/api/settings") return Response.json({ settings: { version: 1 } });
			if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
			if (url === "/api/jobs?chatId=" + course) return Response.json({ jobs: [], turnInFlight: false });
			if (url === "/api/chats") return Response.json({ chats: [] });
			if (url === "/api/graph") return Response.json({ propositions: [], chains: [], sessions: [] });
			if (url === "/api/graph/costs") return Response.json(null);
			throw new Error("Unexpected intercepted fixture request: " + url);
		},
	});
	const field = () => f.document.querySelector<HTMLElement>('[data-testid="reading-thinking-field"] [data-file-path-input]');
	async function confirmSkip() {
		// The global keyboard layer dispatches this event on Escape; the real
		// Chat confirmation owns the reading input, pending target and request.
		await act(async () => { window.dispatchEvent(new CustomEvent("lh:kbd-abort-turn")); });
		const confirm = f.document.querySelector<HTMLElement>('[data-testid="abort-turn-confirm"]');
		assert.ok(confirm);
		await f.click(confirm);
	}
	return { ...f, field, confirmSkip };
}

test("ordinary Chat keeps the complete local reading draft after a refused confirmed Skip", async () => {
	let durable = [...lesson], accept = false, reads = 0;
	const submitted: (string | undefined)[] = [];
	const f = await mountDismissalLesson((url, init) => {
		if (url === recordPath + "/dismiss") {
			assert.equal(init?.method, "POST");
			const body = parseDismissInput(JSON.parse(String(init.body)).input);
			assert.equal(body.type, "dismiss");
			if (body.type !== "dismiss") assert.fail("expected a synthetic built-in question skip");
			assert.equal(body.toolCallId, "pending");
			assert.equal(body.answer.dismissed, true);
			submitted.push(body.answer.readingThinking);
			if (!accept) return Response.json({ error: "Synthetic refusal" }, { status: 503 });
			durable = [...durable, ...dismissAppends({ messages: durable }, body)];
			return Response.json({ ok: true });
		}
		assert.notEqual(init?.method, "POST", "no answer or teacher POST");
		if (url === recordPath) { reads++; return Response.json({ id: course, messages: durable, turnInFlight: false }); }
	});
	const { field, confirmSkip } = f;
	try {
		const input = field();
		assert.ok(input);
		await act(async () => {
			input.focus();
			input.textContent = draft;
			input.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		assert.equal(field()?.textContent, draft);
		const before = reads;
		await confirmSkip();
		assert.deepEqual(submitted, [draft.trim()], "wire text still follows its original trimmed contract");
		assert.equal(reads, before + 1);
		assert.equal(pendingQuestionOf(durable)?.toolCallId, "pending");
		assert.match(f.document.body.textContent ?? "", /The dismissal failed \(503\)/);
		assert.equal(field()?.textContent, draft, "only a confirmed skip may consume this question's raw reading draft");
		accept = true;
		await confirmSkip();
		assert.deepEqual(submitted, [draft.trim(), draft.trim()]);
		assert.equal(reads, before + 1, "the successful retry stays silent");
		assert.equal(pendingQuestionOf(durable), null);
		assert.equal(field(), null);
	} finally {
		await f.close();
	}
});

for (const [language, retryText, failureText, pendingText] of [
	["en", "Retry syncing", "Could not sync the saved session.", "Syncing the saved session…"],
	["zh", "重新同步", "已保存的会话同步失败。", "正在同步已保存的会话…"],
] as const) {
	test(`manual saved-lesson retry distinguishes pending, refused, and accepted reads (${language})`, async () => {
		let reads = 0, recoveryReads = 0, dismissals = 0;
		const saved = () => Response.json({ id: course, messages: lesson, turnInFlight: false });
		const refused = () => Response.json({ error: "Synthetic refusal" }, { status: 503 });
		const stages = Array.from({ length: 3 }, () => Promise.withResolvers<Response>());
		const f = await mountDismissalLesson((url, init) => {
			if (url === recordPath + "/dismiss") {
				assert.equal(init?.method, "POST");
				dismissals++;
				return refused();
			}
			assert.notEqual(init?.method, "POST", "no answer or teacher POST");
			if (url === recordPath) {
				reads++;
				return dismissals ? stages[recoveryReads++]?.promise ?? assert.fail("unexpected extra saved-session read") : saved();
			}
		}, language);
		const retry = () => [...f.document.querySelectorAll<HTMLButtonElement>("button")].find(el => el.textContent?.trim() === retryText);
		const message = (role: string, text: string) => [...f.document.querySelectorAll(`[role="${role}"]`)].find(el => el.textContent?.trim() === text);
		const settle = (index: number, response: Response) => act(async () => {
			const stage = stages[index];
			assert.ok(stage, "expected a staged saved-session read");
			stage.resolve(response);
		});
		try {
			const input = f.field();
			assert.ok(input);
			await act(async () => {
				input.focus();
				input.textContent = draft;
				input.dispatchEvent(new window.Event("input", { bubbles: true }));
			});
			const before = reads;
			await f.confirmSkip();
			assert.equal(reads, before + 1);
			assert.equal(dismissals, 1);
			assert.equal(message("status", pendingText), undefined, "automatic post-dismissal read is not a manual retry");
			assert.equal(retry(), undefined);

			await settle(0, refused());
			// The earlier alert included the button text in the same region.
			assert.ok([...f.document.querySelectorAll('[role="alert"]')].some(el => el.textContent?.includes(failureText)));
			const control = retry();
			assert.ok(control);
			const status = control.parentElement?.querySelector('[role="status"]');
			control.focus();
			await f.click(control);
			const during = message("status", pendingText);
			assert.ok(during, "a held explicit retry visibly indicates the read is pending");
			assert.equal(during, status, "the status region remains mounted across the retry");
			assert.equal(message("alert", failureText), undefined);
			assert.equal(retry(), control);
			assert.equal(f.document.activeElement, control);
			assert.equal(control.getAttribute("aria-disabled"), "true");
			await f.click(control);
			assert.equal(reads, before + 2, "repeat activation does not start another read");

			await settle(1, refused());
			assert.ok(message("alert", failureText));
			assert.equal(message("status", pendingText), undefined);
			assert.equal(retry(), control, "a second refusal keeps the same retry element");
			assert.notEqual(control.getAttribute("aria-disabled"), "true");
			assert.equal(f.field()?.textContent, draft);
			const current = f.field();
			assert.ok(current);
			current.focus();
			await f.click(control);
			assert.equal(f.document.activeElement, current, "does not move a different focus owner");
			assert.ok(message("status", pendingText));
			assert.equal(reads, before + 3);

			await settle(2, saved());
			assert.equal(retry(), undefined);
			assert.equal(message("status", pendingText), undefined);
			assert.equal(message("alert", failureText), undefined);
			assert.equal(f.field()?.textContent, draft);
			assert.equal(reads, before + 3);
			assert.equal(dismissals, 1, "retry never repeats the dismissal");
		} finally {
			stages.forEach(stage => stage.resolve(saved()));
			await f.close();
		}
	});
}
