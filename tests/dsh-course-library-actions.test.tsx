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
const { WorkspaceProvider, useWorkspace } = await import("../components/dsh/workspace.tsx");
const { CourseLibrary, WorkspaceNav } = await import("../components/dsh/navigator.tsx");
if (previousPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
else process.env.LH_RELEASE_PREFIX = previousPrefix;

const lesson = { key: "old-fixture", title: "Legacy fixture", source: "archive fixture", updated: "2026-01-01" };
const target = { id: "target-fixture", root: "Workspace fixture", name: "Workspace fixture" };
const localLesson = { id: "local-course-fixture", title: "Local fixture", updatedAt: "2026-01-01" };
const dialog = '[data-testid="dsh-library-dialog"]';
const statusSelector = dialog + ' footer [role="status"]';

function deferredResponse() {
	let resolve!: (response: Response) => void;
	const promise = new Promise<Response>(done => { resolve = done; });
	return { promise, resolve };
}

function PresetOpener({ id = lesson.key }: { id?: string }) {
	const w = useWorkspace();
	return <>
		<button data-testid="fixture-opener" onClick={() => w?.manage(id)}>Choose fixture</button>
		<button data-testid="fixture-workspace-reload" onClick={() => void w?.reload()}>Reload fixture workspace</button>
	</>;
}

async function mount(t: TestContext, language: "en" | "zh", selected: boolean | string | null, post: (payload: { action: string }) => Promise<Response>, includeLocal = false,
	catalog?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined) {
	const dom = parseHTML('<html><head></head><body><main id="root"></main></body></html>');
	const globals = {
		React, window: dom.window, document: dom.document,
		Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, CustomEvent: dom.window.CustomEvent,
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const fixture = catalog?.(url, init);
			if (fixture) return fixture;
			if (url === "/api/chats") return Response.json({ chats: includeLocal ? [localLesson] : [] });
			assert.equal(url, "/api/dsh-workspace", "all workspace requests use synthetic replies");
			if (init?.method !== "POST") return Response.json({ active: target.id, spaces: [target], approvals: [], tasks: [],
				courses: includeLocal ? { [localLesson.id]: { spaceId: target.id } } : {},
			});
			const payload = JSON.parse(String(init.body)) as { action: string };
			if (payload.action === "legacy") return Response.json([lesson]);
			return post(payload);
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
	const router = { bfcacheId: "course-actions", back() {}, forward() {}, refresh() {}, push(href: string) { navigation.push(href); }, replace() {}, prefetch() {} };
	const connect = (): NotifySource => ({ close() {}, onOpen() {}, onEvent() {} });
	await act(async () => root.render(
		<InteractionLayersProvider><AppRouterContext.Provider value={router}>
			<PathnameContext.Provider value="/chat/new"><ServerEventsProvider connect={connect}><LanguageProvider initial={language}>
				<WorkspaceProvider><WorkspaceNav /><PresetOpener id={typeof selected === "string" ? selected : undefined} /><CourseLibrary /></WorkspaceProvider>
			</LanguageProvider></ServerEventsProvider></PathnameContext.Provider>
		</AppRouterContext.Provider></InteractionLayersProvider>,
	));
	const get = <E extends HTMLElement = HTMLElement>(selector: string) => dom.document.querySelector<E>(selector);
	await act(async () => {
		const open = get(selected === null ? '[data-testid="dsh-heatmap"]'
			: typeof selected === "string" ? '[data-testid="fixture-opener"]' : '[data-testid="dsh-library"]');
		assert.ok(open);
		open.click();
	});
	if (selected === true) {
		const legacy = get<HTMLInputElement>(dialog + ' .ds-course input[type="checkbox"]');
		assert.ok(legacy);
		await act(async () => {
			legacy.checked = true;
			legacy.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));
		});
	}
	return { get, navigation, focused: () => dom.document.activeElement, count: (selector: string) => dom.document.querySelectorAll(selector).length };
}

test("Main opens the registered workspace heatmap and returns to the lesson without a navigation", async t => {
	const calls: object[] = [];
	const { get, navigation, count } = await mount(t, "zh", null, async payload => {
		calls.push(payload);
		return Response.json({ today: "2024-03-01", zone: "Asia/Shanghai", ignored: 0,
			hours: [{ day: "2024-02-29", hour: 18, channel: "desktop", total: 4, correct: 3, ungraded: 0 }] });
	});
	assert.deepEqual(calls, [{ action: "learning-heatmap", space: target.id }]);
	assert.equal(get('[data-testid="heatmap-total"]')?.textContent, "4");
	assert.equal(count(".hm-month [data-date]"), 29);
	assert.equal(count(".hm-month > span:nth-child(-n+7)"), 7);
	assert.ok(get('.hm-month [data-date="2024-02-29"][aria-pressed="true"]'));
	assert.equal(get(".hm-hour-title span")?.textContent, "峰值 18:00 · 4 次");
	assert.equal(get(".hm-map"), null);
	const terrain = get<HTMLButtonElement>('.hm-tabs[aria-label="视图"] button:nth-child(2)');
	assert.ok(terrain);
	await act(async () => terrain.click());
	assert.equal(get(".hm-map")?.getAttribute("data-elevation"), "70");
	assert.ok(get('.hm-picked[data-day="2024-02-29"]'));
	assert.ok(get(".hm-picked .hm-glass-side"));
	assert.ok(get(".hm-picked .hm-glass-top"));
	assert.equal(count(".hm-rail"), 0);
	const empty = get('.hm-block[data-day="2024-02-06"]');
	assert.ok(empty);
	const point = (type: string) => act(async () => {
		empty.dispatchEvent(Object.assign(new window.Event(type, { bubbles: true }), {
			pointerType: "mouse", pointerId: 1, isPrimary: true, clientX: 50, clientY: 30,
		}));
	});
	await point("pointerover");
	await point("pointermove");
	assert.ok(get('.hm-details[data-preview="true"][data-date="2024-02-06"]'));
	assert.equal(get('[data-testid="heatmap-day-total"]')?.textContent, "0");
	assert.equal(count(".hm-grade .hm-bar i"), 0);
	await point("pointerout");
	assert.equal(get(".hm-details")?.dataset.date, "2024-02-29");
	assert.equal(get('[data-testid="heatmap-day-total"]')?.textContent, "4");
	assert.equal(get(".hm-hour-title span")?.textContent, "峰值 18:00 · 4 次");
	assert.equal(calls.length, 1);
	await act(async () => get('[aria-label="关闭学习热力图"]')!.click());
	assert.equal(get('[data-testid="learning-heatmap"]'), null);
	assert.deepEqual(navigation, []);
});

test("the Main heatmap keeps workspace scope local to its title control", async t => {
	const other = { id: "second", root: "Second fixture", name: target.name };
	const namedAll = { id: "third", root: "Third fixture", name: "全部工作区" };
	const calls: object[] = [];
	const { get, count, navigation } = await mount(t, "zh", null, async payload => {
		calls.push(payload);
		return Response.json({ today: "2024-03-01", zone: "Asia/Shanghai", ignored: 0, hours: [] });
	}, false, (url, init) => {
		if (url === "/api/dsh-workspace" && init?.method !== "POST")
			return Response.json({ active: target.id, spaces: [target, other, namedAll], approvals: [], tasks: [], courses: {} });
	});
	const picker = get<HTMLSelectElement>(".hm-space select");
	assert.ok(picker);
	assert.deepEqual(Array.from(picker.options, o => o.textContent), ["全部工作区", target.root, other.root, namedAll.root]);
	for (const id of ["", other.id]) {
		await act(async () => {
			const option = Array.from(picker.options).find(o => o.value === id);
			assert.ok(option);
			option.selected = true;
			assert.equal(picker.value, id);
			picker.dispatchEvent(new window.Event("change", { bubbles: true }));
		});
		assert.equal(count(".hm-month [data-date]"), 31);
		assert.equal(count(".hm-choose"), 0);
	}
	assert.deepEqual(calls, [{ action: "learning-heatmap", space: target.id },
		{ action: "learning-heatmap-all" }, { action: "learning-heatmap", space: other.id }]);
	await act(async () => get('[aria-label="关闭学习热力图"]')!.click());
	assert.deepEqual(navigation, []);
});

test("legacy preview failure is announced in the existing footer while focus stays on Open", async t => {
	const refused = deferredResponse();
	let reads = 0;
	const { get, focused, count } = await mount(t, "zh", false, async payload => {
		assert.deepEqual(payload, { action: "legacy-view", key: lesson.key });
		if (++reads === 1) return refused.promise;
		return Response.json({ ...lesson, excerpt: "Synthetic preview" });
	});
	const open = get<HTMLButtonElement>(dialog + ' .ds-course button.ds-icon');
	assert.ok(open);
	const status = get(statusSelector);
	assert.ok(status, "mount the action status before a request can start");
	assert.equal(status.textContent, "");
	assert.equal(status.getAttribute("aria-atomic"), "true");
	await act(async () => { open.focus(); open.click(); });
	assert.equal(get(statusSelector), status);
	assert.equal(status.textContent, "正在读取旧课预览…");
	assert.ok(status.classList.contains("sr-only"));
	assert.equal(focused(), open);
	await act(async () => { refused.resolve(Response.json({ error: "Fixture preview unavailable" }, { status: 503 })); });
	assert.equal(get(statusSelector) === status, true);
	assert.equal(count(statusSelector), 1);
	assert.equal(status.textContent, "无法预览这节旧课，请重试。 Fixture preview unavailable");
	assert.equal(focused() === open, true);
	assert.equal(get(dialog + " h2")?.textContent, "全局课程");
	await act(async () => { open.click(); });
	assert.equal(reads, 2);
	assert.equal(get(dialog + " pre")?.textContent, "Synthetic preview");
});

for (const selected of [false, true]) test("the workspace field shows " + (selected ? "the full destination before assignment" : "a short workspace name while browsing"), async t => {
	const space = { ...target, name: "Algebra", root: "D:/Learning/Exercises/Algebra" };
	const { get } = await mount(t, "en", selected, async () => assert.fail("no writes"), false,
		(url, init) => url === "/api/dsh-workspace" && init?.method !== "POST"
			? Response.json({ active: space.id, spaces: [space], approvals: [], tasks: [], courses: {} }) : undefined);
	assert.equal(get(dialog + " footer .ds-picker")?.textContent, selected ? space.root : space.name);
});

test("pending and failed assignment preserve the focused control and permit one explicit retry", async t => {
	const refused = deferredResponse(), succeeded = deferredResponse();
	const requests: unknown[] = [];
	const { get, focused, count } = await mount(t, "en", true, async payload => {
		assert.equal(payload.action, "import");
		requests.push(payload);
		return (requests.length === 1 ? refused : succeeded).promise;
	});
	const assign = get<HTMLButtonElement>(dialog + ' [data-testid="dsh-bind"]');
	assert.ok(assign);
	const status = get(statusSelector);
	const payload = { action: "import", keys: [lesson.key], space: target.id };
	assert.equal(assign.textContent, "Assign selected lessons (1)");
	await act(async () => {
		assign.focus();
		assign.click();
		assign.click(); // Even two activations before React commits may issue only one request.
	});
	assert.deepEqual(requests, [payload]);
	assert.equal(assign.hasAttribute("disabled"), false, "native disabled would drop keyboard focus");
	assert.equal(assign.getAttribute("aria-disabled"), "true");
	assert.equal(focused() === assign, true);
	assert.ok(status, "retain a mounted status for asynchronous updates");
	assert.equal(get(statusSelector) === status, true);
	assert.equal(count(statusSelector), 1);
	assert.equal(status.textContent, "Assigning selected lessons…");
	await act(async () => { assign.click(); });
	assert.deepEqual(requests, [payload]);
	await act(async () => { refused.resolve(Response.json({ error: "Fixture assignment unavailable" }, { status: 503 })); });
	assert.equal(assign.getAttribute("aria-disabled"), null);
	assert.equal(focused() === assign, true);
	assert.equal(assign.textContent, "Assign selected lessons (1)");
	assert.equal(get<HTMLInputElement>(dialog + ' input[type="checkbox"]')?.checked, true);
	assert.equal(status.textContent, "Could not finish assigning the selected lessons. Try again. Fixture assignment unavailable");
	await act(async () => { assign.click(); });
	assert.deepEqual(requests, [payload, payload]);
	assert.equal(status.textContent, "Assigning selected lessons…");
	await act(async () => { succeeded.resolve(Response.json({})); });
	assert.equal(get(dialog), null);
});

for (const late of ["success", "failure"] as const) {
	test(`an earlier preview ${late} cannot displace the assignment error or its retry button`, async t => {
		const preview = deferredResponse();
		let attempts = 0;
		const { get, focused } = await mount(t, "en", true, async payload => {
			if (payload.action === "legacy-view") return preview.promise;
			assert.deepEqual(payload, { action: "import", keys: [lesson.key], space: target.id });
			return ++attempts === 1 ? Response.json({ error: "Assignment unavailable" }, { status: 503 }) : Response.json({});
		});
		const open = get<HTMLButtonElement>(dialog + ' .ds-course button.ds-icon');
		const assign = get<HTMLButtonElement>(dialog + ' [data-testid="dsh-bind"]');
		assert.ok(open && assign);
		await act(async () => { open.click(); });
		await act(async () => { assign.focus(); assign.click(); });
		const message = "Could not finish assigning the selected lessons. Try again. Assignment unavailable";
		assert.equal(get(statusSelector)?.textContent, message);
		await act(async () => { preview.resolve(late === "success"
			? Response.json({ ...lesson, excerpt: "Earlier preview" })
			: Response.json({ error: "Earlier preview unavailable" }, { status: 503 })); });
		assert.equal(get(statusSelector)?.textContent, message);
		assert.equal(focused() === assign, true);
		await act(async () => { assign.click(); });
		assert.equal(attempts, 2);
		assert.equal(get(dialog), null);
	});
}

for (const kind of ["legacy preview", "current lesson"] as const) {
	test("new " + kind + " Opens stay disabled only while assigning", async t => {
		const held = deferredResponse();
		const calls: unknown[] = [];
		const isLegacy = kind === "legacy preview";
		const { get, focused, navigation } = await mount(t, "en", true, async payload => {
			calls.push(payload);
			if (payload.action === "legacy-view") return Response.json({ ...lesson, excerpt: "Synthetic preview after refusal" });
			assert.deepEqual(payload, { action: "import", keys: [lesson.key], space: target.id });
			return held.promise;
		}, !isLegacy);

		if (!isLegacy) {
			const filter = get<HTMLButtonElement>('button[aria-label^="Filter lessons"]');
			assert.ok(filter);
			await act(async () => { filter.click(); });
			const all = get<HTMLButtonElement>('button[role="menuitemradio"][value="all"]');
			assert.ok(all);
			await act(async () => { all.click(); });
		}

		const iconSelector = 'button[aria-label="Open ' + (isLegacy ? lesson.title : localLesson.title) + '"]';
		const icon = get<HTMLButtonElement>(iconSelector);
		const title = icon?.closest(".ds-course")?.querySelector<HTMLButtonElement>("button:not(.ds-icon)");
		const assign = get<HTMLButtonElement>(dialog + ' [data-testid="dsh-bind"]');
		const status = get(statusSelector);
		assert.ok(icon && title && assign && status);
		const assignment = { action: "import", keys: [lesson.key], space: target.id };

		await act(async () => {
			assign.focus();
			assign.click();
			title.click();
			icon.click(); // React has not committed busy yet.
		});
		assert.deepEqual(calls, [assignment], "no new preview can start in the same commit");
		assert.deepEqual(navigation, [], "a same-folder course cannot navigate behind the assigning modal");
		assert.ok(focused() === assign);
		assert.ok(get(statusSelector) === status);
		assert.equal(status.textContent, "Assigning selected lessons…");

		for (const control of [title, icon]) {
			assert.equal(control.getAttribute("aria-disabled"), "true");
			assert.equal(control.disabled, false, "the disabled state must not remove keyboard focus");
			assert.ok(status.id && control.getAttribute("aria-describedby") === status.id);
		}
		await act(async () => {
			icon.focus();
			icon.click();
			const escape = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
			icon.dispatchEvent(escape);
		});
		assert.ok(focused() === icon);
		assert.ok(get(dialog) && get(statusSelector) === status, "Escape remains blocked during Assign");
		assert.deepEqual(calls, [assignment]);
		assert.deepEqual(navigation, []);

		await act(async () => { held.resolve(Response.json({ error: "Synthetic refusal" }, { status: 503 })); });
		assert.match(status.textContent ?? "", /Synthetic refusal/);
		assert.ok(get(iconSelector) === icon && focused() === icon, "the refusal does not change focus");
		for (const control of [title, icon]) {
			assert.equal(control.getAttribute("aria-disabled"), null);
			assert.equal(control.getAttribute("aria-describedby"), null);
		}
		await act(async () => { icon.click(); });
		if (isLegacy) {
			assert.deepEqual(calls, [assignment, { action: "legacy-view", key: lesson.key }]);
			assert.equal(get(dialog + " pre")?.textContent, "Synthetic preview after refusal");
			const back = get<HTMLButtonElement>(dialog + " header .ds-button");
			assert.ok(back && focused() === back, "the merged preview focus policy still works");
			await act(async () => { back.click(); });
			assert.ok(focused() === get(iconSelector), "Back restores the original row Open affordance");
			assert.deepEqual(navigation, []);
		} else {
			assert.deepEqual(calls, [assignment], "a same-folder Open is still only navigation");
			assert.deepEqual(navigation, ["/chat/" + localLesson.id]);
			assert.equal(get(dialog), null);
		}
	});
}

test("a lost legacy import acknowledgement cannot retry the old key as a current lesson", async t => {
	const refresh = deferredResponse();
	const requests: unknown[] = [];
	let committed = false;
	const importedId = "imported-fixture";
	const { get, focused } = await mount(t, "en", true, async payload => {
		requests.push(payload);
		if (payload.action === "import") {
			committed = true;
			throw new TypeError("Synthetic lost acknowledgement after assignment committed");
		}
		return Response.json({ error: "Course not found" }, { status: 404 });
	}, false, (url, init) => {
		if (url === "/api/chats") return Response.json({ chats: committed ? [{ ...localLesson, id: importedId }] : [] });
		if (init?.method === "POST" && JSON.parse(String(init.body)).action === "legacy" && committed) return refresh.promise;
	});
	const assign = get<HTMLButtonElement>(dialog + ' [data-testid="dsh-bind"]');
	const status = get(statusSelector);
	assert.ok(assign && status);
	await act(async () => { assign.focus(); assign.click(); });
	const waiting = assign.getAttribute("aria-disabled");
	await act(async () => { refresh.resolve(Response.json([{ ...lesson, importedId }])); });
	assert.equal(get('button[aria-label="Open Legacy fixture"]'), null, "authoritative refresh removes the completed legacy row");
	await act(async () => { assign.click(); });
	assert.deepEqual(requests, [{ action: "import", keys: [lesson.key], space: target.id }], "never bind or resend the legacy key");
	assert.equal(waiting, "true", "block retry while the authoritative lists reload");
	assert.equal(assign.textContent, "Assign selected lessons");
	assert.equal(focused(), assign);
	assert.equal(status.textContent, "The selected lessons are no longer available to assign.");
	assert.ok(get(dialog), "do not silently report success or close the dialog");
});

test("a failed refresh after a lost import response requires a successful read before another write", async t => {
	const writes: unknown[] = [];
	let reads = 0;
	const { get, focused } = await mount(t, "en", true, async payload => {
		writes.push(payload);
		throw new TypeError("Disconnected after import");
	}, false, (url, init) => {
		if (url !== "/api/dsh-workspace" || init?.method !== "POST" || JSON.parse(String(init.body)).action !== "legacy") return;
		if (++reads === 2) return Response.json({ error: "Offline" }, { status: 503 });
		if (reads > 2) return Response.json([{ ...lesson, importedId: "imported-fixture" }]);
	});
	const assign = get<HTMLButtonElement>(dialog + ' [data-testid="dsh-bind"]')!;
	await act(async () => { assign.focus(); assign.click(); });
	assert.equal(reads, 2);
	assert.equal(assign.getAttribute("aria-disabled"), "true");
	assert.equal(focused(), assign);
	assert.match(get(statusSelector)!.textContent!, /reload/i);
	await act(async () => { assign.click(); });
	assert.equal(writes.length, 1);
	const retry = get<HTMLButtonElement>(dialog + " .ds-error button")!;
	await act(async () => { retry.focus(); retry.click(); });
	assert.equal(reads, 3);
	assert.equal(get(dialog + " .ds-course input"), null);
	assert.equal(assign.getAttribute("aria-disabled"), "true");
	assert.match(get(statusSelector)!.textContent!, /no longer available/);
	assert.deepEqual(writes, [{ action: "import", keys: [lesson.key], space: target.id }]);
});

test("a stale legacy selection cannot become a same-ID current selection or displace remaining choices", async t => {
	const another = { ...lesson, key: "another-old-fixture", title: "Another legacy fixture" };
	const elsewhereId = "elsewhere-imported-fixture";
	const requests: unknown[] = [];
	let changed = false;
	const { get } = await mount(t, "en", localLesson.id, async payload => {
		requests.push(payload);
		if (requests.length === 1) {
			changed = true;
			return Response.json({ error: "Synthetic assignment unavailable" }, { status: 503 });
		}
		return Response.json({});
	}, false, (url, init) => {
		if (url === "/api/chats") return Response.json({ chats: changed ? [
			localLesson,
			{ ...localLesson, id: lesson.key, title: "Unrelated current lesson" },
			{ ...localLesson, id: elsewhereId, title: "Imported elsewhere" },
		] : [localLesson] });
		if (init?.method === "POST" && JSON.parse(String(init.body)).action === "legacy") {
			return Response.json([changed ? { ...lesson, importedId: elsewhereId } : lesson, another]);
		}
		if (url === "/api/dsh-workspace" && init?.method !== "POST") {
			return Response.json({ active: target.id, spaces: [target, { ...target, id: "other-space" }], approvals: [], tasks: [],
				courses: { [elsewhereId]: { spaceId: "other-space" } } });
		}
	});
	const choose = (title: string) => {
		const input = get<HTMLInputElement>(dialog + ' input[aria-label="Select ' + title + '"]');
		assert.ok(input);
		input.checked = true;
		input.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));
	};
	assert.equal(get<HTMLInputElement>(dialog + ' input[aria-label="Select Local fixture"]')?.checked, true, "a current lesson preset stays selected");
	await act(async () => { choose(lesson.title); });
	await act(async () => { choose(another.title); });
	const assign = get<HTMLButtonElement>(dialog + ' [data-testid="dsh-bind"]');
	assert.ok(assign);
	assert.equal(assign.textContent, "Assign selected lessons (3)");
	await act(async () => { assign.click(); });
	const collision = get<HTMLInputElement>(dialog + ' input[aria-label="Select Unrelated current lesson"]');
	assert.ok(collision);
	const wasCollisionPicked = collision.checked;
	const remainingLabel = assign.textContent;
	const filter = get<HTMLButtonElement>('button[aria-label^="Filter lessons"]');
	assert.ok(filter);
	await act(async () => { filter.click(); });
	const other = get<HTMLButtonElement>('button[role="menuitemradio"][value="other-space"]');
	assert.ok(other);
	await act(async () => { other.click(); });
	assert.equal(get(dialog + ' input[aria-label="Select Another legacy fixture"]'), null);
	assert.equal(assign.textContent, remainingLabel, "switching the visible filter keeps valid choices");
	await act(async () => { assign.click(); });
	assert.deepEqual(requests, [
		{ action: "bind", ids: [localLesson.id], space: target.id },
		{ action: "bind", ids: [localLesson.id], space: target.id },
		{ action: "import", keys: [another.key], space: target.id },
	]);
	assert.equal(wasCollisionPicked, false, "only explicitly picked identities should stay selected");
	assert.equal(remainingLabel, "Assign selected lessons (2)");
	assert.equal(get(dialog), null, "valid remaining choices still submit normally");
});

test("a missing current preset does not turn into a same-ID legacy pick", async t => {
	const requests: unknown[] = [];
	const { get } = await mount(t, "en", lesson.key, async payload => {
		requests.push(payload);
		return Response.json({});
	});
	const assign = get<HTMLButtonElement>(dialog + ' [data-testid="dsh-bind"]');
	const legacy = get<HTMLInputElement>(dialog + ' input[aria-label="Select Legacy fixture"]');
	assert.ok(assign && legacy);
	const initiallyChecked = legacy.checked;
	await act(async () => { assign.click(); });
	assert.deepEqual(requests, [], "an absent current preset must not write to the archive");
	assert.equal(initiallyChecked, false);
	await act(async () => {
		legacy.checked = true;
		legacy.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));
	});
	await act(async () => { assign.click(); });
	assert.deepEqual(requests, [{ action: "import", keys: [lesson.key], space: target.id }]);
});

test("Global Courses preserves first matching workspace and refreshes the workspace lookup", async t => {
	const chats = [
		{ ...localLesson, id: "associated", title: "Associated" },
		{ ...localLesson, id: "missing", title: "Missing" },
		{ ...localLesson, id: "blank", title: "Blank-root workspace" },
	];
	let reads = 0;
	const { get } = await mount(t, "en", false, async payload => {
		assert.fail("reading the workspace index never writes: " + payload.action);
	}, false, (url, init) => {
		if (url === "/api/chats") return Response.json({ chats });
		if (init?.method === "POST") return;
		const updated = ++reads > 1;
		return Response.json({
			active: null, approvals: [], tasks: [],
			spaces: [
				{ id: "duplicate", name: "First", root: updated ? "Updated root" : "First root" },
				{ id: "duplicate", name: "Second", root: "Second root" },
				{ id: "blank", name: "Blank first", root: "" },
				{ id: "blank", name: "Blank second", root: "Should not display" },
			],
			courses: { associated: { spaceId: "duplicate" }, missing: { spaceId: "absent" }, blank: { spaceId: "blank" } },
		});
	});
	const row = (name: string) => get('button[aria-label="Open ' + name + '"]')?.closest(".ds-course");
	assert.equal(row("Associated")?.querySelector("small")?.textContent, "First root");
	assert.equal(row("Missing")?.querySelector("small")?.textContent, "Unassigned");
	assert.ok(row("Missing")?.querySelector('input[type="checkbox"]'));
	assert.equal(row("Blank-root workspace")?.querySelector("small")?.textContent, "Unassigned");
	assert.equal(row("Blank-root workspace")?.querySelector('input[type="checkbox"]'), null, "a found blank-root workspace is still assigned");
	const beforeReads = reads;
	await act(async () => { get('[data-testid="fixture-workspace-reload"]')?.click(); });
	assert.equal(reads, beforeReads + 1);
	assert.equal(row("Associated")?.querySelector("small")?.textContent, "Updated root");
});
