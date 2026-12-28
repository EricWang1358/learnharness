import React, { act } from "react";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";
import { LanguageProvider } from "../components/ui-language.tsx";
import { installModalDom } from "./modal-dom.ts";

const previousPrefix = process.env.LH_RELEASE_PREFIX;
process.env.LH_RELEASE_PREFIX = "dsh-";
const { WorkspaceProvider } = await import("../components/dsh/workspace.tsx");
const { CourseLibrary, WorkspaceNav } = await import("../components/dsh/navigator.tsx");
if (previousPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = previousPrefix;

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(done => { resolve = done; });
	return { promise, resolve };
}

async function mount(t: TestContext, language: "zh" | "en", replies: (url: string) => Promise<Response>, fixture: {
	snapshot?: object;
	post?: (body: Record<string, unknown>) => Promise<Response>;
} = {}) {
	const dom = parseHTML('<html><head></head><body><main id="root"></main></body></html>');
	const globals = {
		React, window: dom.window, document: dom.document,
		Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, CustomEvent: dom.window.CustomEvent,
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/chats") return replies("chats");
			assert.equal(url, "/api/dsh-workspace", "no real or unrelated endpoints");
			if (init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as Record<string, unknown>;
				if (body.action === "legacy") {
					assert.deepEqual(body, { action: "legacy" });
					return replies("legacy");
				}
				assert.ok(fixture.post, "no unexpected live workspace actions");
				return fixture.post(body);
			}
			return Response.json(fixture.snapshot ?? { spaces: [], approvals: [], tasks: [], courses: {} });
		},
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	const restoreDom = installModalDom(dom);
	const root = createRoot(dom.document.querySelector("#root")!);
	t.after(async () => {
		try {
			await act(async () => root.unmount());
			await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
		} finally {
			restoreDom();
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	const navigation: string[] = [];
	const router = { bfcacheId: "course-library", back() {}, forward() {}, refresh() {}, push(href: string) { navigation.push(href); }, replace() {}, prefetch() {} };
	const connect = (): NotifySource => ({ close() {}, onOpen() {}, onEvent() {} });
	await act(async () => root.render(
		<InteractionLayersProvider><AppRouterContext.Provider value={router}>
			<PathnameContext.Provider value="/chat/new"><ServerEventsProvider connect={connect}><LanguageProvider initial={language}>
				<WorkspaceProvider><WorkspaceNav /><CourseLibrary /></WorkspaceProvider>
			</LanguageProvider></ServerEventsProvider></PathnameContext.Provider>
		</AppRouterContext.Provider></InteractionLayersProvider>,
	));
	const get = (selector: string) => dom.document.querySelector<HTMLElement>(selector);
	const click = async (selector: string) => act(async () => {
		const node = get(selector);
		assert.ok(node, selector);
		node.click();
	});
	await click('[data-testid="dsh-library"]');
	return { get, click, navigation, focused: () => dom.document.activeElement };
}

const cases = [
	{ label: "HTTP error in current lessons", key: "chats", response: () => Response.json({ chats: [] }, { status: 503 }), language: "en" },
	{ label: "unexpected course payload", key: "chats", response: () => Response.json({}), language: "zh" },
	{ label: "invalid current lesson row", key: "chats", response: () => Response.json({ chats: [null] }), language: "en" },
	{ label: "invalid legacy lesson row", key: "legacy", response: () => Response.json([{}]), language: "zh" },
	{ label: "HTTP error in legacy lessons", key: "legacy", response: () => Response.json({ error: "internal fixture detail" }, { status: 503 }), language: "en" },
] as const;

for (const scenario of cases) {
	test(`course library recovers from ${scenario.label} without pretending the list is empty`, async t => {
		const attempted = deferred<Response>(), retried = deferred<Response>();
		let requests = 0;
		const { get, click, focused } = await mount(t, scenario.language, async kind => {
			if (kind === scenario.key) return (++requests === 1 ? attempted : retried).promise;
			return Response.json(kind === "chats" ? { chats: [] } : []);
		});
		const copy = scenario.language === "zh" ? {
			loading: "正在读取课程…", error: "无法读取课程。", retry: "重试", empty: "没有匹配的课程",
		} : { loading: "Loading lessons…", error: "Could not load lessons.", retry: "Retry", empty: "No matching lessons" };
		const box = '[data-testid="dsh-library-dialog"] .ds-scroll';
		const status = get(box + ' [role="status"]');
		assert.equal(status?.textContent, copy.loading);
		await act(async () => { attempted.resolve(scenario.response()); });
		assert.equal(get(box + ' [role="alert"]')?.textContent, copy.error);
		assert.equal(status?.textContent, "");
		const retry = get(box + " button");
		assert.equal(retry?.textContent, copy.retry);
		retry?.focus();
		assert.ok(!get(box)?.textContent?.includes("internal fixture detail"));

		await click(box + " button");
		assert.equal(focused(), get('[data-testid="dsh-library-dialog"] input[type="text"], [data-testid="dsh-library-dialog"] .ds-search input'));
		assert.equal(status?.textContent, copy.loading);
		await act(async () => { retried.resolve(Response.json(scenario.key === "chats" ? { chats: [] } : [])); });
		assert.equal(get(box + ' [role="status"]'), status);
		assert.equal(status?.textContent, copy.empty);
		assert.equal(get(box + ' [role="alert"]'), null);
		assert.equal(requests, 2);
	});
}


const initialDate = "2026-12-17T10:00:00.000Z";
const earlier = { key: "fixture-earlier", title: "Earlier fixture", source: "Synthetic archive", updated: initialDate };
const latest = { key: "fixture-latest", title: "Latest fixture", source: "Synthetic archive", updated: initialDate };
const preview = (course: typeof earlier, excerpt: string) => Response.json({ ...course, excerpt });
const previewBody = '[data-testid="dsh-library-dialog"] .ds-scroll pre';
const libraryDialog = '[data-testid="dsh-library-dialog"]';
const libraryBack = libraryDialog + " header .ds-button";
const libraryClose = libraryDialog + " header .ds-icon";
const librarySearch = libraryDialog + " .ds-search input";

for (const [language, locale] of [["en", "en"], ["zh", "zh-CN"]] as const) {
	test("course library formats current and archived dates in the selected UI language: " + language, async t => {
		const currentDate = "2026-11-23T12:00:00.000Z";
		const { get } = await mount(t, language, async kind => Response.json(kind === "chats"
			? { chats: [{ id: "fixture-current", title: "Current lesson", updatedAt: currentDate }] }
			: [earlier]));
		const scroll = get('[data-testid="dsh-library-dialog"] .ds-scroll');
		const times = [...(scroll?.querySelectorAll("time") ?? [])].map(node => node.textContent);
		const format = new Intl.DateTimeFormat(locale);
		assert.deepEqual(times, [currentDate, initialDate].map(value => format.format(new Date(value))));
	});
}

for (const responseOrder of ["replace", "back-success", "back-failure", "older-first"] as const) {
	test("ignores an older legacy preview after a later choice (" + responseOrder + ")", async t => {
		const a = deferred<Response>(), b = deferred<Response>();
		const { get, click, focused } = await mount(t, "en", async kind =>
			Response.json(kind === "chats" ? { chats: [] } : [earlier, latest]), {
			post: async data => {
				assert.equal(data.action, "legacy-view");
				assert.ok(data.key === earlier.key || data.key === latest.key);
				return data.key === earlier.key ? a.promise : b.promise;
			},
		});
		const statusSelector = '[data-testid="dsh-library-dialog"] footer [role="status"]';
		const status = get(statusSelector);
		assert.ok(status);
		assert.equal(status.textContent, "");
		await click('[aria-label="Open Earlier fixture"]');
		const lastControl = '[aria-label="Open Latest fixture"]';
		get(lastControl)?.focus();
		await click(lastControl);
		assert.equal(get(statusSelector), status);
		assert.equal(status.textContent, "Loading legacy lesson preview…");
		assert.ok(status.classList.contains("sr-only"), "preview pending must not change the footer layout");
		assert.equal(focused(), get(lastControl));
		if (responseOrder === "older-first") {
			await act(async () => { a.resolve(Response.json({ error: "older refusal" }, { status: 503 })); });
			assert.equal(get(statusSelector), status);
			assert.equal(status.textContent, "Loading legacy lesson preview…", "retired read cannot clear the active read's status");
			assert.equal(focused(), get(lastControl));
		}
		await act(async () => { b.resolve(preview(latest, "latest excerpt")); });
		assert.equal(get(previewBody)?.textContent, "latest excerpt");
		assert.ok(focused() === get(libraryBack), "only the current preview transfers focus");

		if (responseOrder !== "replace") {
			await click(libraryBack);
			assert.equal(Boolean(get(previewBody)), false);
			assert.ok(focused() === get(lastControl), "Back restores the winning opener");
			assert.equal(get(statusSelector)?.textContent, "", "returning to the list does not resurrect the pending read");
		}
		if (responseOrder === "older-first") return;
		const focusBeforeStaleReply = focused();
		await act(async () => {
			a.resolve(responseOrder === "back-failure"
				? Response.json({ error: "stale fixture refusal" }, { status: 503 })
				: preview(earlier, "older excerpt"));
		});
		assert.ok(focused() === focusBeforeStaleReply, "a discarded reply cannot move focus");
		if (responseOrder === "replace") assert.equal(get(previewBody)?.textContent, "latest excerpt");
		else {
			assert.equal(Boolean(get(previewBody)), false, "Back must not reopen an old preview");
			assert.ok(get('[aria-label="Open Latest fixture"]'));
			assert.equal(Boolean(get('[data-testid="dsh-library-dialog"] footer .ds-error')), false, "do not show a stale refusal");
		}
	});
}

test("still reports the newest preview error and lets the learner retry", async t => {
	let calls = 0;
	const { get, click } = await mount(t, "en", async kind =>
		Response.json(kind === "chats" ? { chats: [] } : [latest]), {
		post: async data => {
			assert.deepEqual(data, { action: "legacy-view", key: latest.key });
			return ++calls === 1
				? Response.json({ error: "latest fixture refusal" }, { status: 503 })
				: preview(latest, "retried excerpt");
		},
	});
	const control = '[aria-label="Open Latest fixture"]';
	await click(control);
	assert.match(get('[data-testid="dsh-library-dialog"] footer .ds-error')?.textContent ?? "", /latest fixture refusal/);
	await click(control);
	assert.equal(get(previewBody)?.textContent, "retried excerpt");
	assert.equal(calls, 2);
});

test("a pending legacy preview cannot replace the library during an explicit course switch", async t => {
	const plan = deferred<Response>(), oldPreview = deferred<Response>();
	const local = { id: "current-fixture", title: "Current fixture", updatedAt: initialDate };
	const space = { id: "fixture-space", name: "Fixture folder", root: "C:/fixture" };
	const actions: unknown[] = [];
	const { get, click, navigation } = await mount(t, "en", async kind =>
		Response.json(kind === "chats" ? { chats: [local] } : [earlier]), {
		snapshot: { active: null, spaces: [space], approvals: [], tasks: [], courses: { [local.id]: { spaceId: space.id } } },
		post: async data => {
			actions.push(data);
			if (data.action === "legacy-view") return oldPreview.promise;
			assert.deepEqual(data, { action: "switch", space: space.id });
			return plan.promise;
		},
	});
	await click('[aria-label="Open Earlier fixture"]');
	await click('[aria-label="Open Current fixture"]');
	await act(async () => { oldPreview.resolve(preview(earlier, "older excerpt")); });
	assert.equal(Boolean(get(previewBody)), false);
	assert.deepEqual(navigation, []);
	await act(async () => { plan.resolve(Response.json({ ok: true })); });
	assert.deepEqual(actions, [{ action: "legacy-view", key: earlier.key }, { action: "switch", space: space.id }]);
	assert.deepEqual(navigation, ["/chat/current-fixture"]);
	assert.equal(Boolean(get('[data-testid="dsh-library-dialog"]')), false);
});

for (const opener of [
	{ kind: "title", selector: libraryDialog + " .ds-course > button:not(.ds-icon)" },
	{ kind: "Open icon", selector: '[aria-label="Open Latest fixture"]' },
]) {
	test("legacy preview moves focus to Back and restores the same " + opener.kind, async t => {
		const pending = deferred<Response>();
		const { get, click, focused, navigation } = await mount(t, "en", async kind =>
			Response.json(kind === "chats" ? { chats: [] } : [latest]), {
				post: async data => {
					assert.deepEqual(data, { action: "legacy-view", key: latest.key });
					return pending.promise;
				},
			});
		const original = get(opener.selector);
		assert.ok(original);
		original.focus();
		await click(opener.selector);
		assert.ok(focused() === original, "the opener stays focused until preview arrives");

		await act(async () => { pending.resolve(preview(latest, "preview contents")); });
		assert.equal(get(previewBody)?.textContent, "preview contents");
		const back = get(libraryBack);
		assert.ok(back);
		assert.ok(focused() === back, "a committed preview focuses its Back button");

		await click(libraryBack);
		assert.equal(Boolean(get(previewBody)), false);
		const restored = get(opener.selector);
		assert.ok(restored && restored !== original && focused() === restored, "the same row control is restored");
		assert.deepEqual(navigation, [], "legacy preview never navigates");
	});
}

test("legacy preview Back focuses Search if a newer filter removed the original row", async t => {
	const pending = deferred<Response>();
	const space = { id: "preview-filter-fixture", name: "Fixture folder", root: "C:/fixture" };
	const { get, click, focused } = await mount(t, "en", async kind =>
		Response.json(kind === "chats" ? { chats: [] } : [latest]), {
			snapshot: { active: null, spaces: [space], approvals: [], tasks: [], courses: {} },
			post: async data => {
				assert.deepEqual(data, { action: "legacy-view", key: latest.key });
				return pending.promise;
			},
		});
	const opener = '[aria-label="Open Latest fixture"]';
	await click(opener);
	await click('button[aria-label^="Filter lessons"]');
	await click('button[role="menuitemradio"][value="preview-filter-fixture"]');
	assert.equal(Boolean(get(opener)), false, "the new filter narrows away the preview's source row");
	get(librarySearch)?.focus();

	await act(async () => { pending.resolve(preview(latest, "preview contents")); });
	assert.equal(get(previewBody)?.textContent, "preview contents");
	const back = get(libraryBack);
	assert.ok(back && focused() === back, "a disappearing list field falls back to the preview's control");
	await click(libraryBack);
	const search = get(librarySearch);
	assert.ok(search && focused() === search, "focus falls back to Search when the original control is gone");
	assert.equal(Boolean(get(opener)), false, "Back keeps the selected filter");
});

test("a legacy preview does not steal focus from the retained Close control", async t => {
	const pending = deferred<Response>();
	const { get, click, focused } = await mount(t, "en", async kind =>
		Response.json(kind === "chats" ? { chats: [] } : [latest]), {
			post: async data => {
				assert.deepEqual(data, { action: "legacy-view", key: latest.key });
				return pending.promise;
			},
		});
	await click('[aria-label="Open Latest fixture"]');
	const close = get(libraryClose);
	assert.ok(close);
	close.focus();
	await act(async () => { pending.resolve(preview(latest, "preview contents")); });
	assert.equal(get(previewBody)?.textContent, "preview contents");
	assert.ok(get(libraryClose) === close && focused() === close);
	await click(libraryBack);
	assert.equal(Boolean(get(previewBody)), false);
	assert.ok(get(libraryClose) === close && focused() === close);
});

for (const control of ["title", "icon"] as const) test(`legacy preview Back from its ${control} ignores a current lesson with the same ID`, async t => {
	const pending = deferred<Response>();
	const space = { id: "same-id-space", name: "Current lesson workspace", root: "C:/fixture" };
	const current = { id: latest.key, title: "Unrelated current lesson", updatedAt: initialDate };
	const previewReads: string[] = [];
	const { get, click, focused, navigation } = await mount(t, "en", async kind =>
		Response.json(kind === "chats" ? { chats: [current] } : [latest]), {
			snapshot: { active: null, spaces: [space], approvals: [], tasks: [], courses: { [current.id]: { spaceId: space.id } } },
			post: async data => {
				assert.deepEqual(data, { action: "legacy-view", key: latest.key });
				previewReads.push(String(data.key));
				return pending.promise;
			},
		});
	const titleSelector = libraryDialog + " .ds-course > button:not(.ds-icon)";
	const legacyControl = control === "icon" ? get('[aria-label="Open Latest fixture"]')
		: Array.from(document.querySelectorAll<HTMLElement>(titleSelector)).find(node => node.querySelector("strong")?.textContent === latest.title);
	assert(legacyControl);
	legacyControl.focus();
	await act(async () => legacyControl.click());
	await click('button[aria-label^="Filter lessons"]');
	await click('button[role="menuitemradio"][value="same-id-space"]');
	assert.equal(get('[aria-label="Open Latest fixture"]'), null);
	assert(get('[aria-label="Open Unrelated current lesson"]'));
	get(librarySearch)?.focus();
	await act(async () => pending.resolve(preview(latest, "archived excerpt only")));
	assert.equal(get(previewBody)?.textContent, "archived excerpt only");
	const back = get(libraryBack);
	assert(back && focused() === back);
	await click(libraryBack);
	assert.equal(get(previewBody), null);
	assert.equal(get('[aria-label="Open Latest fixture"]'), null);
	assert(get('[aria-label="Open Unrelated current lesson"]'));
	assert.equal(focused() === get(librarySearch), true, "Back must not misfocus a current course whose raw ID matches the hidden archive row");
	assert.deepEqual(previewReads, [latest.key]);
	assert.deepEqual(navigation, []);
});

for (const language of ["zh", "en"] as const)
	test("manual classroom verification follows a pending poll and can retry incomplete files in " + language, async t => {
		const poll = deferred<Response>();
		const full = deferred<Response>();
		const calls: Record<string, unknown>[] = [];
		const initial = { id: "ws", name: "Demo", root: "fixture:/demo", output: "DSHLearn" };
		const snapshot = { spaces: [initial], active: initial.id, courses: {}, approvals: [], tasks: [], classroomSync: true };
		const result = { added: 0, versions: {}, unavailable: 0 };
		const { get, click, navigation } = await mount(t, language,
			async kind => Response.json(kind === "chats" ? { chats: [] } : []), {
				snapshot, post: async body => {
					calls.push(body);
					if (calls.length === 1) return poll.promise;
					if (calls.length === 2) return full.promise;
					if (calls.length === 3) return Response.json({ error: "private data" }, { status: 503 });
					return Response.json(result);
				},
			});
		const verify = '[data-testid="dsh-verify-files"]';
		const text = () => get(libraryDialog)?.textContent ?? "";
		assert.deepEqual(calls, [{ action: "sync-courses" }]);
		assert.equal(get(verify)?.textContent, language === "zh" ? "核对文件" : "Check files");
		const tab = async (shiftKey: boolean, ctrlKey = false) => act(async () => {
			const event = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Tab", shiftKey, ctrlKey });
			document.activeElement?.dispatchEvent(event);
		});
		get(librarySearch)?.focus();
		await tab(true, true);
		assert.equal(document.activeElement, get(librarySearch));
		await tab(true);
		assert.equal(document.activeElement, get(libraryClose));
		await tab(true);
		assert.equal(document.activeElement, get(verify));
		await tab(false);
		assert.equal(document.activeElement, get(libraryClose));
		await tab(true);
		assert.equal(document.activeElement, get(verify));
		await click(verify);
		assert.equal(get(verify)?.hasAttribute("disabled"), false);
		assert.equal(get(verify)?.getAttribute("aria-disabled"), "true");
		assert.equal(document.activeElement, get(verify));
		await click(verify);
		await click(libraryClose);
		await click('[data-testid="dsh-library"]');
		assert.equal(get(verify)?.getAttribute("aria-disabled"), "true");
		assert.equal(calls.length, 1);
		await act(async () => { poll.resolve(Response.json(result)); });
		assert.equal(calls.length, 2);
		await act(async () => { full.resolve(Response.json({ ...result, unavailable: 1 })); });
		assert.match(text(), /部分课程资料暂时无法同步|Some course materials could not sync/u);
		assert.ok(get(libraryDialog + ' > p[role="alert"]'));
		assert.equal(get(verify)?.hasAttribute("aria-disabled"), false);
		await click(verify);
		assert.match(text(), /暂时无法核对文件|Unable to check files/u);
		assert.ok(!text().includes("private data"));
		await click(verify);
		assert.match(text(), /已核对课堂记录和笔记|Classroom records and notes checked/u);
		assert.deepEqual(calls.slice(1), Array.from({ length: 3 }, () => ({ action: "sync-courses", verifyFiles: true })));
		assert.deepEqual(navigation, []);
	});

test("workspaces that do not sync have no manual verification action", async t => {
	const { get } = await mount(t, "zh", async kind => Response.json(kind === "chats" ? { chats: [] } : []));
	assert.equal(get('[data-testid="dsh-verify-files"]'), null);
});
