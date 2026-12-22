import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import React, { act, StrictMode, useLayoutEffect, useState } from "react";
import { parseHTML } from "linkedom";
import {
	DEFAULT_THEME,
	FACTORY_SETTINGS,
	PROSE_FONT_MAX,
	PROSE_FONT_MIN,
	type AppearanceSettings,
	type UserSettings,
} from "../src/core/index.ts";
import type { UiLanguage } from "../components/ui-messages.ts";
import { installModalDom } from "./modal-dom.ts";

interface PendingRequest {
	method: string;
	url: string;
	body: unknown;
	resolve: (response: Response) => void;
	reject: (error: unknown) => void;
}

interface MountOptions {
	initialAppearance?: AppearanceSettings;
	language?: UiLanguage;
	dsh?: boolean;
	strict?: boolean;
	initialSettingsRecord?: UserSettings;
	onSettingsGet?: () => Promise<Response>;
}

async function mountHarness(t: TestContext, options: MountOptions = {}) {
	const dom = parseHTML('<!doctype html><html><head></head><body><main id="host"></main></body></html>');
	Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
	const puts: PendingRequest[] = [];
	let settingsReads = 0;
	const cssSizesSeenInLayout: Array<{ prose: string; question: string; answer: string }> = [];
	const globals = {
		React,
		window: dom.window,
		self: dom.window,
		document: dom.document,
		Element: dom.window.Element,
		HTMLElement: dom.window.HTMLElement,
		Node: dom.window.Node,
		Event: dom.window.Event,
		CustomEvent: dom.window.CustomEvent,
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			const target = String(url);
			if (method === "PUT") {
				const body = JSON.parse(String(init?.body ?? "null")) as unknown;
				return new Promise<Response>((resolve, reject) => {
					puts.push({ method, url: target, body, resolve, reject });
				});
			}
			if (target === "/api/settings") {
				settingsReads++;
				if (options.onSettingsGet) return options.onSettingsGet();
				const record: UserSettings = options.initialSettingsRecord ?? {
					version: 1,
					...(options.initialAppearance ? { appearance: options.initialAppearance } : {}),
					general: { uiLanguage: options.language ?? "zh" },
				};
				return Response.json({ settings: record });
			}
			return Response.json({});
		},
	};
	const savedGlobals = new Map(Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
	Object.assign(globalThis, globals);
	const restoreModal = installModalDom(dom);
	const previousPrefix = process.env.LH_RELEASE_PREFIX;
	if (options.dsh) process.env.LH_RELEASE_PREFIX = "dsh-";
	else delete process.env.LH_RELEASE_PREFIX;

	const { createRoot } = await import("react-dom/client");
	const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
	const { AppearanceProvider, PROSE_ZOOM_DEBOUNCE_MS, useAppearance } = await import("../components/settings/appearance.tsx");
	const { SettingsDialogProvider, useSettingsDialog } = await import("../components/settings/settings-dialog.tsx");
	const { LanguageProvider } = await import("../components/ui-language.tsx");

	if (previousPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
	else process.env.LH_RELEASE_PREFIX = previousPrefix;

	let appearanceApi!: ReturnType<typeof useAppearance>;
	let settingsApi!: ReturnType<typeof useSettingsDialog>;
	let setSessionId!: (id: string) => void;
	const savedEvents: string[] = [];
	const onSavedEvent = (e: Event) => {
		const section = (e as CustomEvent<{ section?: string }>).detail?.section;
		if (section) savedEvents.push(section);
	};
	dom.window.addEventListener("lh:settings-saved", onSavedEvent);

	function SessionView({ id }: { id: string }) {
		appearanceApi = useAppearance();
		settingsApi = useSettingsDialog();
		useLayoutEffect(() => {
			cssSizesSeenInLayout.push({
				prose: dom.document.documentElement.style.getPropertyValue("--lh-prose-size"),
				question: dom.document.documentElement.style.getPropertyValue("--lh-question-size"),
				answer: dom.document.documentElement.style.getPropertyValue("--lh-answer-size"),
			});
		}, [appearanceApi.appearance.proseFontSize, id]);
		return <section data-testid="session-view" data-session={id}>{id}</section>;
	}

	function Host() {
		const [sessionId, updateSession] = useState("session-a");
		setSessionId = updateSession;
		return <SessionView key={sessionId} id={sessionId} />;
	}

	const tree = (
		<LanguageProvider initial={options.language ?? "zh"}>
			<InteractionLayersProvider>
				<AppearanceProvider
					skipCatalog
					initialAppearance={options.initialAppearance}
					initialTheme={DEFAULT_THEME}
				>
					<SettingsDialogProvider>
						<Host />
					</SettingsDialogProvider>
				</AppearanceProvider>
			</InteractionLayersProvider>
		</LanguageProvider>
	);

	const root = createRoot(dom.document.getElementById("host")!);
	t.after(async () => {
		try {
			await act(async () => root.unmount());
			await new Promise<void>(done => setTimeout(done, 10));
		} finally {
			dom.window.removeEventListener("lh:settings-saved", onSavedEvent);
			restoreModal();
			for (const [name, descriptor] of savedGlobals) {
				if (descriptor) Object.defineProperty(globalThis, name, descriptor);
				else Reflect.deleteProperty(globalThis, name);
			}
		}
	});

	await act(async () => {
		root.render(options.strict ? <StrictMode>{tree}</StrictMode> : tree);
	});

	const flushTimers = async (extraMs = 40) => {
		await act(async () => {
			await new Promise<void>(done => setTimeout(done, PROSE_ZOOM_DEBOUNCE_MS + extraMs));
		});
	};
	const settleMicrotasks = async () => {
		await act(async () => {
			await new Promise<void>(done => setTimeout(done, 15));
		});
	};
	const ackAppearance = async (index: number, appearance: AppearanceSettings, extra: Partial<UserSettings> = {}) => {
		await act(async () => {
			puts[index]!.resolve(Response.json({
				settings: { version: 1, ...extra, appearance },
			}));
			await new Promise<void>(done => setTimeout(done, 15));
		});
	};
	const ackRecord = async (index: number, settings: UserSettings) => {
		await act(async () => {
			puts[index]!.resolve(Response.json({ settings }));
			await new Promise<void>(done => setTimeout(done, 15));
		});
	};
	const failHttp = async (index: number, status = 500, error = "Synthetic failure") => {
		await act(async () => {
			puts[index]!.resolve(Response.json({ error }, { status }));
			await new Promise<void>(done => setTimeout(done, 15));
		});
	};
	const failNetwork = async (index: number, message = "network down") => {
		await act(async () => {
			puts[index]!.reject(new Error(message));
			await new Promise<void>(done => setTimeout(done, 15));
		});
	};
	const $ = <E extends HTMLElement>(selector: string) => dom.document.querySelector<E>(selector);

	return {
		dom,
		puts,
		savedEvents,
		cssSizesSeenInLayout,
		settingsReads: () => settingsReads,
		api: () => appearanceApi,
		settings: () => settingsApi,
		proseCss: () => dom.document.documentElement.style.getPropertyValue("--lh-prose-size"),
		questionCss: () => dom.document.documentElement.style.getPropertyValue("--lh-question-size"),
		answerCss: () => dom.document.documentElement.style.getPropertyValue("--lh-answer-size"),
		alert: () => $<HTMLElement>('[data-testid="appearance-zoom-error"]'),
		dismissAlert: () => act(async () => {
			const button = $<HTMLButtonElement>('[data-testid="appearance-zoom-error-dismiss"]');
			assert.ok(button, "missing dismiss button");
			button.click();
		}),
		adjust: (...steps: number[]) => act(async () => {
			for (const step of steps) appearanceApi.adjustProseFontSize(step);
		}),
		switchSession: (id: string) => act(async () => setSessionId(id)),
		openSettings: (section = "appearance") => act(async () => settingsApi.open(section)),
		click: (selector: string) => act(async () => {
			const el = $<HTMLButtonElement>(selector);
			assert.ok(el, `missing ${selector}`);
			el.click();
		}),
		setInput: (selector: string, value: string) => act(async () => {
			const input = $<HTMLInputElement>(selector);
			assert.ok(input, `missing ${selector}`);
			input.focus();
			Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
			input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
			input.dispatchEvent(new dom.window.Event("focusout", { bubbles: true }));
		}),
		flushTimers,
		settleMicrotasks,
		ackAppearance,
		ackRecord,
		failHttp,
		failNetwork,
		$,
		debounceMs: PROSE_ZOOM_DEBOUNCE_MS,
	};
}

test("immediate preview updates CSS vars in insertion effect before layout effect and clamps to bounds", async t => {
	const f = await mountHarness(t, { initialAppearance: { proseFontSize: 16 } });
	assert.equal(f.proseCss(), "16px");
	assert.equal(f.questionCss(), "16px");

	// Synchronous accumulation inside one React batch
	await f.adjust(1, 2, -1);
	assert.equal(f.proseCss(), "18px");
	assert.equal(f.questionCss(), "18px");
	assert.deepEqual(f.cssSizesSeenInLayout.at(-1), { prose: "18px", question: "18px", answer: "" });
	assert.equal(f.puts.length, 0, "preview is immediate without writing on every tick");

	// Zero / NaN / Infinity are ignored
	await f.adjust(0, Number.NaN, Number.POSITIVE_INFINITY);
	assert.equal(f.proseCss(), "18px");

	// Clamp to PROSE_FONT_MAX
	await f.adjust(100);
	assert.equal(f.proseCss(), `${PROSE_FONT_MAX}px`);
	await f.flushTimers();
	assert.equal(f.puts.length, 1);
	assert.deepEqual(f.puts[0]!.body, { proseFontSize: PROSE_FONT_MAX });
	await f.ackAppearance(0, { proseFontSize: PROSE_FONT_MAX });

	// At boundary, extra zoom-in is a no-op (no PUT)
	await f.adjust(1, 5);
	await f.flushTimers();
	assert.equal(f.puts.length, 1);

	// Clamp to PROSE_FONT_MIN
	await f.adjust(-100);
	assert.equal(f.proseCss(), `${PROSE_FONT_MIN}px`);
	await f.flushTimers();
	assert.equal(f.puts.length, 2);
	assert.deepEqual(f.puts[1]!.body, { proseFontSize: PROSE_FONT_MIN });
	await f.ackAppearance(1, { proseFontSize: PROSE_FONT_MIN });

	// At floor, extra zoom-out is a no-op
	await f.adjust(-1);
	await f.flushTimers();
	assert.equal(f.puts.length, 2);
	assert.equal(f.alert(), null, "no success alert or banner");
});

test("preserves inheritance when questionFontSize and answerFontSize are omitted", async t => {
	const inherited = await mountHarness(t, {
		initialAppearance: {
			theme: "default",
			fontFamily: "Georgia",
			classroom: { readingLineHeight: 1.75 },
		},
	});
	await inherited.adjust(3);
	assert.equal(inherited.proseCss(), `${FACTORY_SETTINGS.appearance.proseFontSize + 3}px`);
	assert.equal(inherited.questionCss(), `${FACTORY_SETTINGS.appearance.proseFontSize + 3}px`);
	assert.equal(inherited.answerCss(), "");
	await inherited.flushTimers();
	assert.equal(inherited.puts.length, 1);
	assert.deepEqual(inherited.puts[0]!.body, {
		theme: "default",
		fontFamily: "Georgia",
		classroom: { readingLineHeight: 1.75 },
		proseFontSize: 19,
	});
	assert.equal("questionFontSize" in (inherited.puts[0]!.body as object), false);
	assert.equal("answerFontSize" in ((inherited.puts[0]!.body as AppearanceSettings).classroom ?? {}), false);
	await inherited.ackAppearance(0, inherited.puts[0]!.body as AppearanceSettings);
	assert.deepEqual(inherited.savedEvents, ["appearance"]);
	assert.equal(inherited.alert(), null);
});

test("preserves explicit questionFontSize and answerFontSize when set", async t => {
	const explicit = await mountHarness(t, {
		initialAppearance: {
			proseFontSize: 16,
			questionFontSize: 22,
			classroom: { answerFontSize: 14, readingLineHeight: 1.5 },
		},
	});
	await explicit.adjust(4);
	assert.equal(explicit.proseCss(), "20px");
	assert.equal(explicit.questionCss(), "22px");
	assert.equal(explicit.answerCss(), "14px");
	await explicit.flushTimers();
	assert.deepEqual(explicit.puts[0]!.body, {
		proseFontSize: 20,
		questionFontSize: 22,
		classroom: { answerFontSize: 14, readingLineHeight: 1.5 },
	});
});

test("coalesces bursts, skips net-zero debounce, and persists across session switches", async t => {
	const f = await mountHarness(t, { initialAppearance: { proseFontSize: 16 } });

	// Scroll +2 then -2 before debounce fires -> 0 PUTs
	await f.adjust(2);
	assert.equal(f.proseCss(), "18px");
	await f.adjust(-2);
	assert.equal(f.proseCss(), "16px");
	await f.flushTimers();
	assert.equal(f.puts.length, 0);

	// Rapid burst across session switch -> single coalesced PUT
	await f.adjust(1);
	await f.switchSession("session-b");
	assert.equal(f.$('[data-testid="session-view"]')?.getAttribute("data-session"), "session-b");
	assert.equal(f.proseCss(), "17px", "preview survives session switch");
	await f.adjust(2);
	assert.equal(f.proseCss(), "19px");
	await f.flushTimers();
	assert.equal(f.puts.length, 1);
	assert.deepEqual(f.puts[0]!.body, { proseFontSize: 19 });

	// Scroll back to 16 while PUT for 19 is in flight -> MUST send follow-up 16
	await f.adjust(-3);
	assert.equal(f.proseCss(), "16px");
	await f.ackAppearance(0, { proseFontSize: 19 });
	assert.equal(f.proseCss(), "16px", "older ACK does not jump preview back to 19");
	await f.flushTimers();
	assert.equal(f.puts.length, 2);
	assert.deepEqual(f.puts[1]!.body, { proseFontSize: 16 });
	await f.ackAppearance(1, { proseFontSize: 16 });
	assert.equal(f.proseCss(), "16px");
	assert.equal(f.alert(), null);
});

test("rolls back and shows localized dismissible alert on Chinese HTTP 500", async t => {
	const zh = await mountHarness(t, { initialAppearance: { proseFontSize: 18 }, language: "zh" });
	await zh.adjust(4);
	assert.equal(zh.proseCss(), "22px");
	await zh.flushTimers();
	await zh.failHttp(0, 500, "disk full");
	assert.equal(zh.proseCss(), "18px");
	assert.match(zh.alert()?.textContent ?? "", /阅读字号.*未能保存，请重试。/);
	assert.match(zh.alert()?.textContent ?? "", /HTTP 500/);
	await zh.dismissAlert();
	assert.equal(zh.alert(), null);
});

test("rolls back and shows localized dismissible alert on English network error", async t => {
	const en = await mountHarness(t, { initialAppearance: { proseFontSize: 17 }, language: "en" });
	await en.adjust(3);
	await en.flushTimers();
	await en.failNetwork(0, "offline");
	assert.equal(en.proseCss(), "17px");
	assert.match(en.alert()?.textContent ?? "", /Reading font size.*Could not confirm the save/);
	assert.equal(en.$('[data-testid="appearance-zoom-error-dismiss"]')?.getAttribute("aria-label"), "Dismiss");
});

test("rolls back and alerts on malformed unconfirmed response envelope", async t => {
	const bad = await mountHarness(t, { initialAppearance: { proseFontSize: 16 }, language: "zh" });
	await bad.adjust(2);
	await bad.flushTimers();
	await act(async () => {
		bad.puts[0]!.resolve(Response.json({ ok: true }));
		await new Promise<void>(done => setTimeout(done, 15));
	});
	assert.equal(bad.proseCss(), "16px");
	assert.match(bad.alert()?.textContent ?? "", /未能确认保存/);
});

test("rolls back and shows alert even after switching sessions", async t => {
	const switched = await mountHarness(t, { initialAppearance: { proseFontSize: 16 }, language: "zh" });
	await switched.adjust(5);
	await switched.flushTimers();
	await switched.switchSession("session-b");
	await switched.failHttp(0, 503);
	assert.equal(switched.proseCss(), "16px");
	assert.ok(switched.alert(), "alert appears in new session");
});

test("superseded zoom failure does not clobber newer intent; later failure rolls back to last confirmed", async t => {
	const f = await mountHarness(t, { initialAppearance: { proseFontSize: 16 }, language: "zh" });

	// PUT #1 (18) in flight while user scrolls to 22
	await f.adjust(2);
	await f.flushTimers();
	assert.equal(f.puts.length, 1);
	assert.deepEqual(f.puts[0]!.body, { proseFontSize: 18 });

	await f.adjust(4);
	assert.equal(f.proseCss(), "22px");
	await f.failHttp(0, 500);
	assert.equal(f.proseCss(), "22px", "stale failure must not roll back newer intent");
	assert.equal(f.alert(), null, "stale failure must not flash an error");

	await f.flushTimers();
	assert.equal(f.puts.length, 2);
	assert.deepEqual(f.puts[1]!.body, { proseFontSize: 22 });
	await f.ackAppearance(1, { proseFontSize: 22 });
	assert.equal(f.proseCss(), "22px");

	// PUT #3 (24) succeeds while user scrolls to 27; PUT #4 (27) fails -> roll back to 24 (NOT 16)
	await f.adjust(2);
	await f.flushTimers();
	assert.equal(f.puts.length, 3);
	await f.adjust(3);
	assert.equal(f.proseCss(), "27px");
	await f.ackAppearance(2, { proseFontSize: 24 });
	assert.equal(f.proseCss(), "27px");
	await f.flushTimers();
	assert.equal(f.puts.length, 4);
	await f.failHttp(3, 500);
	assert.equal(f.proseCss(), "24px", "rolls back to latest confirmed server size");
	assert.ok(f.alert());
});

test("serializes with Settings dialog sibling edits without losing theme or zoom (including non-DSH)", async t => {
	const initial: AppearanceSettings = { theme: "default", proseFontSize: 16, codeLigatures: false };
	const f = await mountHarness(t, { initialAppearance: initial, dsh: false, language: "en" });

	// Zoom PUT #1 in flight, then Settings toggles codeLigatures
	await f.openSettings("appearance");
	assert.equal(f.settingsReads(), 1);
	await f.adjust(4);
	assert.equal(f.proseCss(), "20px");
	await f.flushTimers();
	assert.equal(f.puts.length, 1);
	assert.deepEqual(f.puts[0]!.body, { theme: "default", proseFontSize: 20, codeLigatures: false });

	await f.click('[data-testid="row-code-ligatures"] [role="switch"]');
	assert.equal(f.puts.length, 1, "Settings appearance write waits in shared queue");

	await f.ackAppearance(0, { theme: "default", proseFontSize: 20, codeLigatures: false }, { general: { uiLanguage: "en" } });
	assert.equal(f.puts.length, 2, "Settings write launches after zoom ACK");
	assert.deepEqual(
		f.puts[1]!.body,
		{ theme: "default", proseFontSize: 20, codeLigatures: true },
		"Settings replayed only codeLigatures over zoom ACK",
	);
	await f.ackAppearance(1, { theme: "default", proseFontSize: 20, codeLigatures: true }, { general: { uiLanguage: "en" } });
	assert.equal(f.proseCss(), "20px");
	assert.equal(f.$('[data-testid="row-code-ligatures"] [role="switch"]')?.getAttribute("aria-checked"), "true");
	assert.equal(f.$<HTMLInputElement>('[data-testid="input-prose-size"]')?.value, "20");

	// Reverse: Settings toggles codeLigatures while zoom debounce is pending
	await f.adjust(2);
	assert.equal(f.proseCss(), "22px");
	await f.click('[data-testid="row-code-ligatures"] [role="switch"]');
	assert.equal(f.puts.length, 3);
	await f.ackAppearance(2, { theme: "default", proseFontSize: 20, codeLigatures: false }, { general: { uiLanguage: "en" } });
	assert.equal(f.proseCss(), "22px", "sibling ACK does not clear active zoom preview");
	await f.flushTimers();
	assert.equal(f.puts.length, 4);
	assert.deepEqual(f.puts[3]!.body, { theme: "default", proseFontSize: 22, codeLigatures: false });
	await f.ackAppearance(3, { theme: "default", proseFontSize: 22, codeLigatures: false }, { general: { uiLanguage: "en" } });
	assert.equal(f.proseCss(), "22px");
	assert.equal(f.$('[data-testid="row-code-ligatures"] [role="switch"]')?.getAttribute("aria-checked"), "false");

	// Non-DSH Settings appearance in flight while zoom debounce fires -> zoom waits for Settings ACK
	await f.click('[data-testid="row-code-ligatures"] [role="switch"]');
	assert.equal(f.puts.length, 5);
	await f.adjust(2);
	assert.equal(f.proseCss(), "24px");
	await f.flushTimers();
	assert.equal(f.puts.length, 5, "zoom waits for in-flight non-DSH appearance write");
	await f.ackAppearance(4, { theme: "default", proseFontSize: 22, codeLigatures: true }, { general: { uiLanguage: "en" } });
	assert.equal(f.puts.length, 6);
	assert.deepEqual(f.puts[5]!.body, { theme: "default", proseFontSize: 24, codeLigatures: true });
	await f.ackAppearance(5, { theme: "default", proseFontSize: 24, codeLigatures: true }, { general: { uiLanguage: "en" } });
	assert.equal(f.proseCss(), "24px");
	assert.equal(f.$('[data-testid="row-code-ligatures"] [role="switch"]')?.getAttribute("aria-checked"), "true");
});

test("explicit Settings proseFontSize edit cancels pending/in-flight zoom and wins cleanly", async t => {
	const initial: AppearanceSettings = { theme: "default", proseFontSize: 16 };
	const f = await mountHarness(t, { initialAppearance: initial, dsh: false, language: "zh" });

	// Explicit edit to 24 while zoom PUT for 20 is in flight cancels zoom and wins
	await f.openSettings("appearance");
	await f.adjust(4);
	await f.flushTimers();
	assert.equal(f.puts.length, 1);
	assert.deepEqual(f.puts[0]!.body, { theme: "default", proseFontSize: 20 });
	await f.setInput('[data-testid="input-prose-size"]', "24");
	assert.equal(f.puts.length, 1, "explicit Settings write awaits in-flight zoom PUT");
	await f.ackAppearance(0, { theme: "default", proseFontSize: 20 }, { general: { uiLanguage: "zh" } });
	assert.equal(f.puts.length, 2);
	assert.deepEqual(f.puts[1]!.body, { theme: "default", proseFontSize: 24 });
	await f.ackAppearance(1, { theme: "default", proseFontSize: 24 }, { general: { uiLanguage: "zh" } });
	assert.equal(f.proseCss(), "24px");
	assert.equal(f.alert(), null);

	// Failure of superseded zoom PUT does not flash alert after explicit edit took over
	await f.adjust(4);
	await f.flushTimers();
	assert.equal(f.puts.length, 3);
	await f.setInput('[data-testid="input-prose-size"]', "16");
	await f.failHttp(2, 500);
	assert.equal(f.alert(), null, "superseded zoom failure stays silent");
	assert.equal(f.puts.length, 4);
	assert.deepEqual(f.puts[3]!.body, { theme: "default", proseFontSize: 16 });
	await f.ackAppearance(3, { theme: "default", proseFontSize: 16 }, { general: { uiLanguage: "zh" } });
	assert.equal(f.proseCss(), "16px");
});

test("two appearance controls queued behind an in-flight zoom serialize and keep both fields", async t => {
	const initial: AppearanceSettings = { theme: "default", proseFontSize: 16, codeLigatures: false, sessionNameSerif: true };
	const f = await mountHarness(t, { initialAppearance: initial, dsh: false, language: "en" });

	await f.openSettings("appearance");
	await f.adjust(4);
	await f.flushTimers();
	assert.equal(f.puts.length, 1);
	assert.deepEqual(f.puts[0]!.body, { ...initial, proseFontSize: 20 });

	// Queue TWO distinct appearance edits while zoom PUT #1 is still in flight
	await f.click('[data-testid="row-code-ligatures"] [role="switch"]');
	await f.click('[data-testid="row-session-serif"] [role="switch"]');
	assert.equal(f.puts.length, 1, "both appearance edits wait behind zoom");

	await f.ackAppearance(0, { ...initial, proseFontSize: 20 }, { general: { uiLanguage: "en" } });
	assert.equal(f.puts.length, 2, "only the first queued edit releases after zoom ACK");
	assert.deepEqual(f.puts[1]!.body, { theme: "default", proseFontSize: 20, codeLigatures: true, sessionNameSerif: true });

	await f.ackAppearance(1, { theme: "default", proseFontSize: 20, codeLigatures: true, sessionNameSerif: true }, { general: { uiLanguage: "en" } });
	assert.equal(f.puts.length, 3, "second edit releases after first edit ACK");
	assert.deepEqual(
		f.puts[2]!.body,
		{ theme: "default", proseFontSize: 20, codeLigatures: true, sessionNameSerif: false },
		"second edit replays over first edit ACK without clobbering codeLigatures or zoom",
	);

	await f.ackAppearance(2, { theme: "default", proseFontSize: 20, codeLigatures: true, sessionNameSerif: false }, { general: { uiLanguage: "en" } });
	assert.equal(f.proseCss(), "20px");
	assert.equal(f.$('[data-testid="row-code-ligatures"] [role="switch"]')?.getAttribute("aria-checked"), "true");
	assert.equal(f.$('[data-testid="row-session-serif"] [role="switch"]')?.getAttribute("aria-checked"), "false");
});

test("non-DSH general save then zoom preserves both uiLanguage and proseFontSize", async t => {
	const initial: AppearanceSettings = { proseFontSize: 16 };
	const f = await mountHarness(t, { initialAppearance: initial, dsh: false, language: "en" });

	await f.openSettings("general");
	await f.click('[data-testid="ui-language-zh"]');
	assert.equal(f.puts.length, 1);
	assert.equal(f.puts[0]!.url, "/api/settings/general");

	await f.adjust(4);
	await f.flushTimers();
	assert.equal(f.puts.length, 1, "zoom waits for in-flight general write before composing its PUT");

	await f.ackRecord(0, { version: 1, general: { uiLanguage: "zh" }, appearance: { proseFontSize: 16 } });
	assert.equal(f.dom.document.documentElement.lang, "zh-CN", "language switch was applied");
	assert.equal(f.proseCss(), "20px", "active zoom preview survived general ACK");
	assert.equal(f.puts.length, 2, "zoom fires after general ACK");
	assert.equal(f.puts[1]!.url, "/api/settings/appearance");
	assert.deepEqual(f.puts[1]!.body, { proseFontSize: 20 });

	await f.ackAppearance(1, { proseFontSize: 20 }, { general: { uiLanguage: "zh" } });
	assert.equal(f.dom.document.documentElement.lang, "zh-CN");
	assert.equal(f.proseCss(), "20px");
	assert.equal(f.alert(), null);
});

test("non-DSH zoom then general save preserves both proseFontSize and uiLanguage", async t => {
	const initial: AppearanceSettings = { proseFontSize: 16 };
	const f = await mountHarness(t, { initialAppearance: initial, dsh: false, language: "en" });

	await f.openSettings("general");
	await f.adjust(4);
	await f.flushTimers();
	assert.equal(f.puts.length, 1);
	assert.equal(f.puts[0]!.url, "/api/settings/appearance");

	await f.click('[data-testid="ui-language-zh"]');
	assert.equal(f.puts.length, 1, "general write waits behind in-flight zoom");

	await f.ackAppearance(0, { proseFontSize: 20 }, { general: { uiLanguage: "en" } });
	assert.equal(f.proseCss(), "20px");
	assert.equal(f.puts.length, 2, "general write releases after zoom ACK");
	assert.equal(f.puts[1]!.url, "/api/settings/general");

	await f.ackRecord(1, { version: 1, general: { uiLanguage: "zh" }, appearance: { proseFontSize: 20 } });
	assert.equal(f.dom.document.documentElement.lang, "zh-CN");
	assert.equal(f.proseCss(), "20px");
	assert.equal(f.alert(), null);
});

test("works safely under React StrictMode double mount", async t => {
	const f = await mountHarness(t, { initialAppearance: { proseFontSize: 16 }, strict: true });
	await f.adjust(2);
	assert.equal(f.proseCss(), "18px");
	await f.flushTimers();
	assert.equal(f.puts.length, 1);
	assert.deepEqual(f.puts[0]!.body, { proseFontSize: 18 });
	await f.ackAppearance(0, { proseFontSize: 18 });
	assert.equal(f.proseCss(), "18px");
	assert.equal(f.alert(), null);
});
