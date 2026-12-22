import React, { act } from "react";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";
import { NewSession } from "../components/new-session.tsx";
import { OPENING_PROMPT_FAILURE, readOpeningPromptEntry } from "../components/opening-prompt.ts";
import { useModelCatalog } from "../components/model-catalog.ts";
import { LanguageProvider } from "../components/ui-language.tsx";
import { useModelSetup } from "../components/setup-cta.tsx";
import { notifySettingsSaved } from "../components/settings-signal.ts";
import { installModalDom } from "./modal-dom.ts";

const lesson = "A draft about standard deviation";
const created = "chat_fixture_aabbccdd";
const settingsCode = "dsh_native_settings_required";

async function mount(t: TestContext, beta: boolean, reply: (request: number) => Response | Promise<Response> = () => Response.json({ id: created }), ownedProductDshProfile = false,
	readModel: () => Response = () => Response.json({ status: "not-configured" }),
	editModel?: (body: unknown) => Response | Promise<Response>, catalog: unknown = { slots: {}, providers: [], models: [] }, language?: "en" | "zh") {
	const dom = parseHTML('<html><head></head><body><main id="root"></main></body></html>');
	const location = new URL("http://127.0.0.1:48123/chat/new");
	const paths: string[] = [];
	const calls: { url: string; method: string; redirect?: RequestRedirect; body: unknown }[] = [];
	const values = new Map<string, string>();
	const storage = {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => { values.set(key, value); },
		removeItem: (key: string) => { values.delete(key); },
	};
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		calls.push({ url, method, redirect: init?.redirect, body: init?.body ? JSON.parse(String(init.body)) : null });
		if (url === "/api/chats" && method === "POST") return reply(calls.filter(call => call.method === "POST").length);
		if (url === "/api/dsh-model" && method === "GET") return readModel();
		if (url === "/api/dsh-model/selection" && method === "POST" && editModel) return editModel(calls.at(-1)!.body);
		if (url === "/api/models") return Response.json(catalog);
		if (url === "/api/settings") return Response.json({ settings: { version: 1, dictation: { engine: "parakeet" } } });
		return Response.json({ error: "Unexpected synthetic request" }, { status: 503 });
	};
	const globals = {
		React, window: dom.window, self: dom.window, document: dom.document,
		Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, CustomEvent: dom.window.CustomEvent,
		location, fetch, localStorage: storage, sessionStorage: storage, IS_REACT_ACT_ENVIRONMENT: true,
		ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	const restoreDom = installModalDom(dom);
	const router = { bfcacheId: "fixture", back() {}, forward() {}, refresh() {}, hmrRefresh() {},
		push(path: string) { paths.push(path); }, replace() {}, async prefetch() {},
	};
	const root = createRoot(dom.document.querySelector("#root")!);
	t.after(async () => {
		try {
			await act(async () => root.unmount());
			// Radix FocusScope defers its unmount event by one timer turn.
			// Keep the Linkedom event constructors installed until it has fired.
			await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
		} finally {
			restoreDom();
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	const connect = (): NotifySource => ({ close() {}, onOpen() {}, onEvent() {} });
	const render = async (child: React.ReactNode) => act(async () => {
		root.render(<InteractionLayersProvider><AppRouterContext.Provider value={router}>
			<PathnameContext.Provider value={location.pathname}><ServerEventsProvider connect={connect}>
				{language ? <LanguageProvider initial={language}>{child}</LanguageProvider> : child}
			</ServerEventsProvider></PathnameContext.Provider>
		</AppRouterContext.Provider></InteractionLayersProvider>);
	});
	await render(<NewSession initialConfigured={false} managedDshBeta={beta} ownedProductDshProfile={ownedProductDshProfile} mode={beta ? "practice" : "teach"} />);
	const query = <T extends HTMLElement = HTMLElement,>(selector: string) => dom.document.querySelector<T>(selector);
	const click = async (selector: string) => act(async () => {
		const button = query(selector);
		assert.ok(button, selector);
		button.click();
	});
	const editor = () => query('[data-testid="composer"] [role="textbox"]')!;
	const type = async (value: string) => act(async () => {
		editor().textContent = value;
		editor().dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	});
	const submit = async () => act(async () => {
		query('[data-testid="composer"]')!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
	});
	const settingsSaved = async () => act(async () => {
		for (const signal of ["keys", "models", "dictation"] as const) notifySettingsSaved(signal);
		dom.window.dispatchEvent(new dom.window.CustomEvent("lh:kbd-open-model-picker"));
		dom.window.dispatchEvent(new dom.window.CustomEvent("lh:kbd-toggle-dictation"));
	});

	return { render, calls, paths, query, click, editor, type, submit, settingsSaved };
}

test("the original picker selects one offered model and effort without submitting or losing a draft", async t => {
	const choice = { provider: "classroom", model: "tutor", effort: "high" };
	const low = { ...choice, effort: "low" };
	const f = await mount(t, true, () => Response.json({ code: settingsCode }, { status: 503 }), true, undefined,
		body => Response.json((body as { action: string }).action === "list"
			? { choices: [choice, low], current: { status: "not-configured" } }
			: { status: "configured", selection: low }));
	await f.type(lesson);
	await f.submit();
	assert.ok(f.query('[data-testid="dsh-native-settings-required"]'));
	await f.click('[aria-label="DSH model"]');
	await f.click('[data-testid="model-option-tutor"]');
	await f.click('[data-testid="thinking-option-low"]');
	assert.equal(f.calls.length, 3);
	await f.click('[data-testid="dsh-model-menu"] button[data-variant="default"]');
	assert.deepEqual(f.calls.map(call => call.body), [null, { title: lesson }, { action: "list" }, { action: "select", selection: low }]);
	assert.equal(f.query('[data-testid="dsh-native-settings-required"]'), null);
	assert.match(f.query("[data-dsh-model]")!.textContent!, /classroom \/ tutor \(low\)/);
	assert.equal(f.query('[data-testid="dsh-model-menu"]'), null);
	assert.equal(f.editor().textContent, lesson);
	assert.deepEqual(f.paths, []);
});

test("a mismatched selection readback never reports success or starts a lesson", async t => {
	const choice = { provider: "classroom", model: "tutor" };
	const f = await mount(t, true, undefined, true, undefined, body => Response.json(
		(body as { action: string }).action === "list"
			? { choices: [choice], current: { status: "not-configured" } }
			: { status: "configured", selection: { ...choice, model: "other" } }));
	await f.type(lesson);
	await f.click('[aria-label="DSH model"]');
	await f.click('[data-testid="model-option-tutor"]');
	assert.equal(f.query("fieldset"), null);
	await f.click('[data-testid="dsh-model-menu"] button[data-variant="default"]');
	assert.match(f.query('[role="alert"]')!.textContent!, /Couldn’t confirm/);
	assert.doesNotMatch(f.query("[data-dsh-model]")!.textContent!, /other|tutor/);
	assert.equal(f.editor().textContent, lesson);
	assert.deepEqual(f.paths, []);
});

test("managed Beta draft only sends explicit text, preserves it on exact native setup refusal, and uses the existing short navigation", async t => {
	const f = await mount(t, true, count => count === 1
		? Response.json({ error: "Fixture setup is missing", code: settingsCode }, { status: 503 })
		: Response.json({ id: created, title: lesson }));
	assert.match(f.editor().getAttribute("aria-label") ?? "", /want to learn/);
	assert.equal(f.editor().hasAttribute("data-file-path-input"), false);
	for (const selector of ['[data-testid="stats-model"]', '[data-testid="dictation-toggle"]', '[data-testid="attach-files"]',
		'[data-testid="setup-cta"]', '[data-testid="setup-cta-keys"]', '[role="dialog"]']) assert.equal(f.query(selector), null, selector);
	await f.settingsSaved();
	await f.submit(); // Empty, still no background reads or creation.
	assert.deepEqual(f.calls, []);
	await f.type(lesson);
	await f.submit();
	assert.deepEqual(f.calls, [{ url: "/api/chats", method: "POST", redirect: "error", body: { title: lesson } }]);
	assert.deepEqual(f.paths, []);
	assert.equal(f.editor().textContent, lesson);
	assert.equal(readOpeningPromptEntry(created), undefined);
	const notice = f.query('[data-testid="dsh-native-settings-required"][role="alert"]');
	assert.match(notice?.textContent ?? "", /configure a compatible model in Settings, then select it in a DSH session/);
	assert.equal(notice?.querySelector("a, button"), null);
	assert.equal(f.query('[role="dialog"]'), null);
	await f.settingsSaved();
	assert.equal(f.calls.length, 1, "settings events do not read legacy data or resend the draft");
	await f.submit();
	assert.equal(f.calls.length, 2);
	assert.deepEqual(f.calls[1], f.calls[0]);
	assert.deepEqual(f.paths, ["/chat/" + created]);
	assert.deepEqual(readOpeningPromptEntry(created), { text: lesson, attempted: false });
	assert.equal(f.query('[data-testid="dsh-native-settings-required"]'), null);
});

test("generic failures and the code on a non-503 response never masquerade as native setup", async t => {
	const f = await mount(t, true, count => {
		const response = [
			Response.json({ error: "internal detail" }, { status: 503 }),
			Response.json({ code: settingsCode }, { status: 403 }),
			new Response("not a JSON setup refusal", { status: 503 }),
		][count - 1];
		assert.ok(response);
		return response;
	});
	await f.type(lesson);
	for (let i = 0; i < 3; i++) {
		await f.submit();
		assert.equal(f.editor().textContent, lesson);
		assert.match(f.query('[role="alert"]')?.textContent ?? "", /Your message is still here/);
		assert.equal(f.query('[role="alert"]')?.textContent, OPENING_PROMPT_FAILURE);
		assert.equal(f.query('[data-testid="dsh-native-settings-required"]'), null);
		assert.deepEqual(f.paths, []);
	}
	assert.equal(f.calls.length, 3);
});

test("stable draft still reads model setup and stops an unconfigured send; disabled hooks do not reuse its warmed cache", async t => {
	const f = await mount(t, false);
	assert.ok(f.calls.some(call => call.url === "/api/models"));
	assert.ok(f.query('[data-testid="stats-model"]'));
	assert.ok(f.query('[data-testid="attach-files"]'));
	await f.type(lesson);
	// We only need the setup interception; the preexisting setup dialog's
	// independent effect tests cover the stable connection wizard itself.
	const beforeSend = f.calls.filter(call => call.method === "POST").length;
	await f.submit();
	assert.equal(f.calls.filter(call => call.method === "POST").length, beforeSend);
	assert.deepEqual(f.paths, []);
	assert.equal(f.editor().textContent, lesson);
	assert.equal(f.query('[data-testid="dsh-native-settings-required"]'), null);
	let snapshot: ReturnType<typeof useModelSetup> | undefined;
	let refresh: (() => void) | undefined;
	function Disabled() {
		snapshot = useModelSetup(true, false);
		refresh = useModelCatalog(false).refresh;
		return null;
	}
	await f.render(<Disabled />);
	const afterUnmount = f.calls.length;
	await act(async () => refresh?.());
	await f.settingsSaved();
	assert.deepEqual(snapshot, { catalog: undefined, configured: false, zeroKeys: false });
	assert.equal(f.calls.length, afterUnmount);
});

test("a missing default in the separately owned product does not advertise an unavailable setup window", async t => {
	const f = await mount(t, true, () => Response.json({ code: settingsCode }, { status: 503 }), true);
	await f.type(lesson);
	await f.submit();
	const notice = f.query('[data-testid="dsh-native-settings-required"]');
	assert.equal(notice?.getAttribute("role"), "alert");
	assert.match(notice?.textContent ?? "", /No compatible default model is saved in this DSH profile\. Your draft is still here\./);
	assert.equal(f.query('section[aria-label="DSH model for new lessons"] [role="status"]'), null);
	assert.doesNotMatch(notice?.textContent ?? "", /window|Settings|API key/iu);
	assert.match(f.query('section[aria-label="DSH model for new lessons"]')?.textContent ?? "", /No compatible default model/);
	assert.equal(f.query('section[aria-label="DSH model for new lessons"] input'), null);
	assert.equal(notice?.querySelector("a, button, input"), null);
	assert.equal(f.editor().textContent, lesson);
	assert.deepEqual(f.calls.map(({ url, method }) => [url, method]), [
		["/api/dsh-model", "GET"], ["/api/chats", "POST"],
	]);
	assert.deepEqual(f.paths, []);
});

test("product status shows the saved DSH model, discards stale status on refresh, and does not send the draft", async t => {
	const responses = [
		Response.json({ status: "configured", selection: { provider: "fixture", model: "acme/tutorial-2", effort: "high" } }),
		Response.json({ status: "configured", selection: { provider: "fixture", model: "acme/tutorial-2", secret: "not-a-model-field" } }),
		Response.json({ status: "not-configured" }),
	];
	const f = await mount(t, true, undefined, true, () => responses.shift()!);
	const modelPanel = () => f.query('section[aria-label="DSH model for new lessons"]')!;
	assert.match(modelPanel().textContent!, /fixture \/ acme\/tutorial-2 \(high\).*Connection not checked/);
	await f.type(lesson);
	const refresh = async () => act(async () => (modelPanel().querySelector("button") as HTMLButtonElement).click());
	await refresh();
	assert.match(modelPanel().textContent!, /Can’t check the DSH profile/);
	assert.doesNotMatch(modelPanel().textContent!, /tutorial-2|not-a-model-field/);
	await refresh();
	assert.match(modelPanel().textContent!, /No compatible default/);
	assert.equal(f.editor().textContent, lesson);
	assert.deepEqual(f.paths, []);
	assert.deepEqual(f.calls, Array.from({ length: 3 }, () => ({ url: "/api/dsh-model", method: "GET", redirect: "error", body: null })));
});


for (const language of ["en", "zh"] as const) test("stable DSH New Session freezes the submitted draft until create settles and retries only explicitly: " + language, async t => {
	const previous = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	t.after(() => { if (previous === undefined) delete process.env.LH_RELEASE_PREFIX; else process.env.LH_RELEASE_PREFIX = previous; });
	const model = { provider: "fixture", id: "fixture-model" };
	const slot = { model, thinkingLevel: "medium" };
	const catalog = { models: [{ ...model, name: "Fixture model", thinkingLevels: ["medium"] }],
		slots: { strong: slot, cheap: slot, vision: slot }, providers: [{ id: model.provider, name: "Fixture", keyPresent: true }] };
	const replies: ((response: Response) => void)[] = [];
	const f = await mount(t, false, () => new Promise<Response>(resolve => { replies.push(resolve); }), false, undefined, undefined, catalog, language);
	const status = f.query('[data-testid="dsh-starting-lesson"]');
	assert.ok(status, "the starting status must exist before creation can update it");
	const submitted = "Teach me a new synthetic lesson.";
	const retry = "Teach me a revised synthetic lesson.";
	await f.type(submitted);
	const editor = f.editor(), send = f.query<HTMLButtonElement>('[data-testid="composer"] button[type="submit"]')!;
	const origin = language === "en" ? send : editor;
	await act(async () => {
		origin.focus();
		// LinkeDOM does not enact a submit button's native default action.
		f.query('[data-testid="composer"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		// A native input can be delivered in the same callback batch
		// before the lock's DOM attributes are committed.
		editor.textContent = "A late synthetic native input.";
		editor.dispatchEvent(new Event("input", { bubbles: true }));
	});
	const requests = () => f.calls.filter(call => call.url === "/api/chats" && call.method === "POST");
	assert.deepEqual(requests().map(call => call.body), [{ title: submitted }]);
	assert.deepEqual(f.paths, []);
	assert.equal(f.query('[data-testid="dsh-starting-lesson"]'), status);
	assert.equal(status.getAttribute("role"), "status");
	assert.equal(status.getAttribute("aria-atomic"), "true");
	assert.equal(status.textContent, language === "en" ? "Starting lesson…" : "正在创建课程…");
	assert.equal(f.editor(), editor);
	assert.equal(editor.ownerDocument.activeElement, origin);
	assert.equal(editor.getAttribute("contenteditable"), "false");
	assert.equal(editor.getAttribute("aria-readonly"), "true");
	assert.equal(editor.textContent, submitted, "pre-commit events cannot make a shadow draft");
	assert.equal(editor.getAttribute("aria-describedby"), status.id);
	assert.equal(send.getAttribute("aria-disabled"), "true");
	const sendDescriptions = () => (send.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
	assert.ok(status.id && sendDescriptions().includes(status.id));
	assert.equal(send.getAttribute("aria-label"), language === "en" ? "Send" : "发送");
	assert.equal(send.disabled, false, "the initiating button is still focusable");
	assert.equal(f.query('[data-testid="attach-files"]'), null);
	assert.ok(f.query<HTMLButtonElement>('[data-testid="dictation-toggle"]')?.disabled);
	await f.type("A synthetic input that would otherwise be lost.");
	await act(async () => {
		const EventCtor = editor.ownerDocument.defaultView!.CustomEvent;
		editor.dispatchEvent(new EventCtor("lh:insert-file-paths", { detail: ["not-a-real-note.md"] }));
		send.click(); // The button is still focusable; the event must be guarded.
	});
	await f.submit();
	assert.equal(editor.textContent, submitted);
	assert.equal(requests().length, 1);
	await act(async () => { replies.shift()!(Response.json({ error: "synthetic refusal" }, { status: 503 })); });
	assert.equal(status.textContent, "");
	assert.equal(f.editor(), editor);
	assert.equal(editor.ownerDocument.activeElement, origin);
	assert.equal(editor.getAttribute("contenteditable"), "true");
	assert.equal(editor.getAttribute("aria-readonly"), null);
	assert.equal(editor.getAttribute("aria-describedby"), null);
	assert.equal(send.getAttribute("aria-disabled"), null);
	assert.ok(!sendDescriptions().includes(status.id));
	assert.ok(f.query('[data-testid="attach-files"]'));
	assert.equal(editor.textContent, submitted);
	assert.equal(f.query('[role="alert"]')?.textContent, language === "en"
		? "Couldn’t open the session. Your message is still here. Try sending again."
		: "课程未能打开，草稿已保留，请重新发送。");
	assert.equal(readOpeningPromptEntry(created), undefined);

	await f.type(retry);
	assert.equal(requests().length, 1);
	await f.submit();
	assert.deepEqual(requests().map(call => call.body), [{ title: submitted }, { title: retry }]);
	assert.equal(status.textContent, language === "en" ? "Starting lesson…" : "正在创建课程…");
	assert.equal(f.query('[role="alert"]'), null);
	await act(async () => { replies.shift()!(Response.json({ id: created })); });
	assert.deepEqual(f.paths, ["/chat/" + created]);
	assert.deepEqual(readOpeningPromptEntry(created), { text: retry, attempted: false });
	assert.equal(requests().length, 2);
});
