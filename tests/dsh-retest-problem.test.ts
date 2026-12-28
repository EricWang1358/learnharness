import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { RetestDetail } from "../src/core/dsh-workspace.ts";
import { retestKey, selectedRetests } from "../src/core/retest-ref.ts";
import { checkRetest, retestProblem, retestResponse, retestSource, variantDraft } from "../components/dsh/retest-problem.ts";
import { matchPhoneReview, mobilePack, packFilename, phoneReview } from "../components/dsh/mobile-pack.ts";
import { unpackMobileTool } from "../components/dsh/mobile-tools.ts";
import { readPack } from "../integrations/dsh-go-learnh/lib/pack.js";

test("phone downloads keep exact bytes and reject stale, corrupted or misnamed assets", async () => {
	const bytes = Buffer.from([31, 139, 8, 0, 0, 127, 128, 255]);
	const asset = { data: bytes.toString("base64"), name: "dsh-go-learnh-0.1.0.tgz",
		sha256: createHash("sha256").update(bytes).digest("hex") };
	assert.deepEqual((await unpackMobileTool("plugin", asset)).bytes, new Uint8Array(bytes));
	await assert.rejects(unpackMobileTool("editor", asset));
	for (const change of [
		null, { data: "MTIz" }, { sha256: "." }, { data: "!" }, { data: "A".repeat(2_000_001) },
		{ name: "../" + asset.name }, { name: asset.name + ".exe" }, { name: "dsh-go-learnh-latest.tgz" },
	]) await assert.rejects(unpackMobileTool("plugin", change && { ...asset, ...change }));
});

test("reading-only packs work with a completely empty review history", () => {
	const materials = [{ title: "幂等", text: "同一请求的多次提交应产生与单次相同的效果。" }];
	const pack = mobilePack("复习资料", [], materials, false, false);
	const phone = readPack(Buffer.from(JSON.stringify(pack)), "资料.json");
	assert.deepEqual(phone.materials, materials);
	assert.deepEqual(phone.questions, []);
});

const sample: RetestDetail = {
	id: "source", course: "class-4", messageId: "msg #42", title: "C语言", kind: "quiz",
	time: null, status: "pending", reason: "incorrect", preview: "原题",
	question: "若 n=10，整数除法 n/3 的值是多少？",
	options: ["A、5", "B、6", "C、3", "D、4"], correct: [2],
};

test("a review marker only identifies questions in its original order and pack", async () => {
	const pack = mobilePack("单测", Array.from("123456", n => ({ ...sample, question: n })), [], true, true);
	const hash = createHash("sha256").update(JSON.stringify(pack)).digest("hex");
	const marker = "LearnH-1 " + hash + " PHURSN";
	assert.deepEqual(await phoneReview(pack, "复习清单\r\n" + marker + "\r\n"),
		["passed", "helped", "unrated", "review", "skipped", "remaining"]);
	await assert.rejects(() => phoneReview(pack, marker + "\n" + marker), /一份完整/);
	await assert.rejects(() => phoneReview(pack, marker + "X"), /完整/);
	await assert.rejects(() => phoneReview(pack, marker.slice(0, -1)), /顺序/);
	await assert.rejects(() => phoneReview(pack, "a".repeat(12000) + "\n" + marker), /完整/);
	await assert.rejects(() => phoneReview({ ...pack, questions: [...pack.questions].reverse() }, marker), /顺序/);
	await assert.rejects(() => phoneReview({ ...pack, title: "别的题单" }, marker), /顺序/);
	await assert.rejects(() => phoneReview({ ...pack, questions: [] }, marker), /只有资料/);
});

test("a phone review picks only exact local originals, even when filters, answers or order change", () => {
	const short = { ...sample, kind: "practice" as const, question: "### 第 1 题\n\n解释**并发**。", solution: "参考解" };
	const multi = { ...sample, context: "还有一个限制", correct: [1, 2], multiple: true };
	const pack = mobilePack("练习", [short, sample, multi], [], true, true);
	const refs = [{ course: "s", id: "f" }, { course: "s", id: "g" }, { course: "b", id: "h" }];
	const rows = [multi, short, sample];
	const stable = JSON.stringify([pack, refs, rows]);
	const result = matchPhoneReview(pack, ["helped", "passed", "remaining"], refs, rows);
	assert.equal(result[0]?.prompt, "第 1 题 解释并发。");
	assert.deepEqual(result.map(r => [r.id, r.position, r.label, r.remaining]),
		[["g", 1, "借助提示", false], ["f", 3, "未作答", true]]);
	assert.equal(JSON.stringify([pack, refs, rows]), stable);
	assert.deepEqual(matchPhoneReview(pack, ["passed", "passed", "passed"], refs, rows), []);
	assert.throws(() => matchPhoneReview(pack, ["review"], refs, rows), /数量/);
	assert.throws(() => matchPhoneReview(pack, ["review", "review", "review"], refs, []), /数量/);
	const all = ["review", "unrated", "skipped"] as const;
	assert.deepEqual(matchPhoneReview(pack, [...all], refs, [
		{ ...multi, correct: [0, 1] }, { ...short, solution: "更正" }, { ...sample, options: [...sample.options!].reverse() },
	]), []);
	assert.deepEqual(matchPhoneReview(pack, [...all], refs, [
		{ ...multi, context: "另一道题" }, { ...short, question: "过长".repeat(30000) }, { ...sample, question: "已改" },
	]), []);
	assert.deepEqual(matchPhoneReview(pack, [...all], refs, [sample, sample, short]).map(r => r.id), ["h"]);
	const ambiguous = mobilePack("练习", [sample, sample, short], [], false, false);
	assert.deepEqual(matchPhoneReview(ambiguous, [...all], refs, rows).map(r => r.id), ["g"]);
	const copies = [{ course: "a", id: "same" }, { course: "b", id: "same", questionVersion: "v2" }];
	const portable = mobilePack("two courses", [short], [], true, true);
	const picked = matchPhoneReview(portable, ["review"], copies, [multi, short]);
	const selection = new Set(picked.map(retestKey));
	assert.deepEqual(selectedRetests(copies, selection), [copies[1]]);
	assert.deepEqual(selectedRetests([{ ...copies[1]!, questionVersion: "v3" }], selection), []);
	assert.deepEqual(matchPhoneReview(portable, ["review"], copies, [short, short]), []);
	const blind = mobilePack("不带参考", [multi], [], false, false);
	assert.deepEqual(matchPhoneReview(blind, ["review"], refs.slice(0, 1), [multi]).map(r => r.id), ["f"]);
});

test("a phone pack keeps original wording and explicit keys, never old attempts or source identifiers", () => {
	const rich = { ...sample, solution: "整数除法舍去小数。", previous: "旧答案", thinking: "不导出",
		readingThinking: "个人笔记", verdict: "批改", missClass: "猜测" };
	const pack = mobilePack("复习", [rich, {
		kind: "practice", question: "下列哪一项成立？\n\nA. 原文\nB. 另一个\n\n请说明理由。", solution: "A",
	}, { kind: "practice", question: "填空题：返回 ___。\n候选词：甲、乙" }], [{ title: "资料", text: "a\nb" }], true, true);
	const json = JSON.stringify(pack);
	assert.deepEqual(readPack(Buffer.from(json), "study.json"), pack);
	assert.doesNotMatch(json, /旧答案|不导出|个人笔记|批改|猜测|source|class-4|msg #42/);
	assert.deepEqual(pack.questions[0]!.choices, rich.options);
	assert.deepEqual(pack.questions[0]!.key, [2]);
	assert.equal(pack.questions[0]!.recallFirst, true);
	assert.equal(pack.questions[1]!.key, undefined);
	assert.equal(pack.questions[1]!.after, "请说明理由。");
	assert.equal(pack.questions[1]!.recallFirst, undefined);
	assert.equal(pack.questions[2]!.kind, "bank");
	assert.deepEqual(pack.questions[2]!.choices, ["甲", "乙"]);
	const hidden = mobilePack("小测", [rich], [], false, false);
	assert.equal(hidden.questions[0]!.recallFirst, undefined);
	assert.equal(hidden.questions[0]!.key, undefined);
	assert.equal(hidden.questions[0]!.solution, undefined);
	assert.equal(packFilename("C:\\tmp/编程?*"), "LearnH-C-tmp-编程.json");
});

test("a self-contained retry starts blind, preserves original order and can check a unique exact answer", () => {
	const q = retestProblem(sample);
	assert.equal(q.thinkFirst, true);
	assert.deepEqual(q.choices, sample.options);
	assert.equal(checkRetest(q, [], "3"), "correct");
	assert.equal(checkRetest(q, [], "C"), "compare", "cannot assume an answer letter before showing the choices");
	assert.equal(checkRetest(q, [], "3，因为取整数部分"), "compare");
	assert.equal(checkRetest(q, [], "4"), "compare", "never judge reasoning by keyword");
	assert.equal(checkRetest(q, [3], ""), "retry");
	assert.equal(checkRetest(q, [2], "因为是整数除法"), "correct");
	assert.equal(retestResponse(q, [2], "因为是整数除法"), "C、3\n因为是整数除法");
});

test("option-dependent questions and word banks remain visible, including trailing directions", () => {
	for (const question of [
		"下列代码中哪段会触发异常？", "错误的是（ ）", "请选择以下符合条件的答案。", "哪一个值符合条件？",
		"Which explanation is accurate?", "Choose a result.", "Read the following snippets.", "判断题：整数除法会四舍五入。",
	]) assert.equal(retestProblem({ ...sample, question }).thinkFirst, false, question);
	assert.equal(retestProblem({ ...sample, multiple: true }).thinkFirst, false);
	const practice = { ...sample, kind: "practice" as const, options: undefined, correct: undefined };
	const bank = retestProblem({ ...practice, question: "填空题：北京是中国的___。\n词库：城市、首都、乡镇" });
	assert.deepEqual(bank.choices, ["城市", "首都", "乡镇"]);
	assert.equal(bank.thinkFirst, false);
	const embedded = retestProblem({ ...practice, question: sample.question + "\n\nA、5\nB、6\nC、3\nD、4\n\n请简要说明理由。" });
	assert.deepEqual(embedded.choices, sample.options);
	assert.equal(embedded.thinkFirst, true);
	assert.equal(embedded.after, "请简要说明理由。");
	assert.equal(checkRetest(embedded, [2], ""), "compare", "no answer key is inferred from prose");
	assert.equal(retestProblem({ ...practice, question: "请说说你的理解。" }).thinkFirst, false);
});

test("multi-select uses exact sets and rejects malformed or missing answer keys", () => {
	const q = retestProblem({ ...sample, multiple: true, correct: [2, 3] });
	assert.equal(checkRetest(q, [3, 2], ""), "correct");
	assert.equal(retestResponse(q, [3, 2], ""), "C、3\nD、4");
	for (const wrong of [[2], [2, 3, 0], [3, 3]]) assert.equal(checkRetest(q, wrong, ""), "retry");
	for (const correct of [undefined, [], [0, 0], [1, 3], [-1], [5], [0.5]]) {
		assert.equal(checkRetest(retestProblem({ ...sample, correct }), [0], ""), "compare");
	}
	const duplicate = retestProblem({ ...sample, options: ["new", "same", "same"] });
	assert.equal(checkRetest(duplicate, [], "same"), "compare");
});

test("source links preserve the question anchor and a variation excludes prior answers, reasoning, verdicts and solutions", () => {
	assert.equal(retestSource(sample), "/chat/class-4#message-msg%20%2342");
	assert.equal(retestSource({ ...sample, messageId: "" }), "/chat/class-4");
	const text = variantDraft({ ...sample, context: "n 为整数", missClass: "execution", verdict: "评价",
		previous: "原课作答", last: { time: 100, answer: "新作答", outcome: "incorrect" }, thinking: "思路", solution: "旧解析" }, "换个条件", "重点检查步骤");
	assert.equal(text, "换个条件\n\n重点检查步骤\n\nn 为整数\n\n" + sample.question + "\n\n" + sample.options!.join("\n"));
	assert.equal(variantDraft(sample, "换个条件", undefined, true), "换个条件\n\n" + sample.question);
	assert.match(variantDraft({ ...sample, question: "哪一项成立？" }, "换个条件", undefined, true), /A、5/);
});

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

for (const ownsFocus of [true, false]) test(`Retest Clear dates ${ownsFocus ? "keeps keyboard focus in the calendar controls" : "leaves another owner alone"} through a failed reload`, async () => {
	const React = await import("react");
	const { act, createElement: e } = React;
	const { parseHTML } = await import("linkedom");
	const { installModalDom } = await import("./modal-dom.ts");
	const dom = parseHTML('<html><body><main></main></body></html>');
	const doc = dom.document;
	Object.defineProperty(doc, "oninput", { value: null, configurable: true });
	Object.defineProperty(doc, "compatMode", { value: "CSS1Compat", configurable: true });
	Object.assign(dom.window, { getSelection: () => ({ anchorNode: null, focusNode: null, anchorOffset: 0, focusOffset: 0 }) });
	const empty = { items: [], selectable: [], counts: { pending: 0, passed: 0, skipped: 0 }, total: 0, offset: 0 };
	const held = deferred<Response>(), started = deferred<void>();
	const requests: Record<string, unknown>[] = [];
	let workspaceReads = 0;
	const globals = { React, window: dom.window, document: doc, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			assert.equal(String(input), "/api/dsh-workspace", "only synthetic workspace/list reads");
			if ((init?.method ?? "GET") === "GET") {
				workspaceReads++;
				return Response.json({ active: "fixture-space", spaces: [{ id: "fixture-space", name: "Synthetic", root: "/fixture", output: "notes" }],
					courses: {}, flavor: { mode: "learn", autoNotes: false }, permissions: [], tasks: [], approvals: [], traces: {}, creator: {}, interludeRunning: [] });
			}
			assert.equal(init?.method, "POST");
			const body = JSON.parse(String(init?.body));
			assert.equal(body.action, "retest-list", "transport is POST but fixture allows read action only");
			requests.push(body);
			if (requests.length === 3) { started.resolve(); return held.promise; }
			return Response.json(empty);
		} };
	const savedGlobals = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const restore = installModalDom(dom);
	const { createRoot } = await import("react-dom/client");
	const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
	const { ServerEventsProvider } = await import("../components/server-events.tsx");
	const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
	const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
	const { LanguageProvider } = await import("../components/ui-language.tsx");
	// WorkspaceProvider selects the desktop implementation at module load.
	const previousPrefix = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	const { WorkspaceProvider, useWorkspace } = await import("../components/dsh/workspace.tsx").finally(() => {
		if (previousPrefix === undefined) delete process.env.LH_RELEASE_PREFIX;
		else process.env.LH_RELEASE_PREFIX = previousPrefix;
	});
	const { RetestDialog } = await import("../components/dsh/retest.tsx");
	const router = { bfcacheId: "only-calendar-qa", back() {}, forward() {}, refresh() {}, hmrRefresh() {}, replace() {}, async prefetch() {},
		push() { assert.fail("calendar-only QA must not navigate"); } };
	function Dialog() {
		return useWorkspace()?.state ? e(RetestDialog, { initialSpace: "fixture-space", close: () => assert.fail("not closing the dialog") }) : null;
	}
	const root = createRoot(doc.querySelector("main")!);
	const find = <T extends HTMLElement = HTMLElement>(selector: string) => doc.querySelector<T>(selector)!;
	const click = (node: HTMLElement) => act(async () => { node.click(); });
	const tick = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });
	try {
		await act(async () => root.render(e(InteractionLayersProvider, {
			children: e(AppRouterContext.Provider, { value: router },
				e(PathnameContext.Provider, { value: "/chat/new" },
					e(ServerEventsProvider, { connect: () => ({ close() {}, onOpen() {}, onEvent() {} }),
						children: e(LanguageProvider, { initial: "en",
							children: e(WorkspaceProvider, { children: e(Dialog) }),
						}),
					}))),
		})));
		await tick();
		const calendar = find<HTMLButtonElement>('[data-testid="retest-dates"]');
		assert.equal(calendar.getAttribute("aria-label"), "Filter by answer date");
		assert.equal(calendar.disabled, false);
		await click(calendar);
		assert.equal(calendar.getAttribute("aria-expanded"), "true");
		const from = find<HTMLInputElement>('[data-testid="retest-from"]');
		const to = find<HTMLInputElement>('[data-testid="retest-to"]');
		from.focus();
		await act(async () => {
			Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(from, "2026-12-20");
			from.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		await tick();
		assert.equal(to.getAttribute("min"), "2026-12-20");
		assert.equal(calendar.getAttribute("data-active"), "true");
		const clear = [...doc.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === "Clear dates")!;
		assert(clear);
		const search = find<HTMLInputElement>('.ds-retest-search input');
		const before = ownsFocus ? clear : search;
		before.focus();
		assert.equal(doc.activeElement, before);
		await click(clear);
		await act(async () => { await started.promise; });
		const handoff = doc.activeElement;
		assert.equal(clear.isConnected, false);
		assert.equal(calendar.isConnected, true);
		assert.equal(calendar.getAttribute("aria-expanded"), "true");
		assert.equal(calendar.getAttribute("data-active"), "false");
		assert.equal(from.value, "");
		assert.equal(to.hasAttribute("min"), false);
		assert.match(find('.ds-retest-list [role="status"]').textContent ?? "", /Loading/);
		await act(async () => held.resolve(Response.json({ error: "Fixture list unavailable." }, { status: 503 })));
		assert.equal(find('.ds-retest-list [role="alert"]').textContent, "Fixture list unavailable.");
		assert.equal(workspaceReads, 1);
		assert.deepEqual(requests, ["", "2026-12-20", ""].map(from => ({
			action: "retest-list", space: "fixture-space", status: "pending", query: "", from, to: "", offset: 0, limit: 30,
		})));
		const expected = ownsFocus ? calendar : search;
		assert.equal(handoff === expected && doc.activeElement === expected, true,
			"the disappearing owned Clear must transfer to the connected Calendar, without moving other focus on completion");
	} finally {
		held.resolve(Response.json(empty));
		try {
			await act(async () => root.unmount());
			await new Promise(resolve => setTimeout(resolve, 5));
		} finally {
			restore();
			for (const [key, descriptor] of savedGlobals) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	}
});

test("Retest long answer describes the same textarea only while checking is unavailable", async t => {
	const React = await import("react");
	const { act, createElement: e } = React;
	const { parseHTML } = await import("linkedom");
	const bootstrap = parseHTML("<!doctype html><html><body></body></html>");
	Object.defineProperty(bootstrap.document, "oninput", { value: null, configurable: true });
	Object.defineProperty(bootstrap.document, "compatMode", { value: "CSS1Compat", configurable: true });
	const priorGlobals = new Map(["window", "document", "React", "getSelection"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: bootstrap.window });
	Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: bootstrap.document });
	// React detects textarea input support when its renderer first loads.
	const { mountPluginChrome } = await import("./helpers/plugin-chrome.tsx");
	const prefix = process.env.LH_RELEASE_PREFIX;
	process.env.LH_RELEASE_PREFIX = "dsh-";
	Object.defineProperty(globalThis, "React", { configurable: true, value: React.default });
	let closeFixture: (() => Promise<void>) | undefined;
	t.after(async () => {
		try { await closeFixture?.(); }
		finally {
			if (prefix === undefined) delete process.env.LH_RELEASE_PREFIX;
			else process.env.LH_RELEASE_PREFIX = prefix;
			for (const [key, descriptor] of priorGlobals) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
	const { RetestCard } = await import("../components/dsh/retest-card.tsx");
	const { WorkspaceProvider } = await import("../components/dsh/workspace.tsx");
	const { LanguageProvider } = await import("../components/ui-language.tsx");
	const detail: RetestDetail = { ...sample, kind: "practice", question: "Explain this result.", options: undefined, correct: undefined };
	const unexpected: string[] = [];
	const f = await mountPluginChrome({ activate() {} }, e(LanguageProvider, { initial: "en", children:
		e(WorkspaceProvider, { children: e(RetestCard, {
			detail, drafts: new Map(), locked: false, focusAnswer: 0,
			setLocked() { assert.fail("An overlong answer does not start an action"); },
			close() { assert.fail("The reader stays open"); }, reload() { assert.fail("Do not reload"); },
			commit() { assert.fail("The existing length guard does not record an answer"); },
		}) }),
	}), {
		pathname: "/",
		prepareDom(dom) {
			Object.defineProperty(dom.document, "oninput", { value: null, configurable: true });
			Object.defineProperty(dom.window.HTMLElement.prototype, "scrollTo", { value() {}, configurable: true });
			Object.assign(dom.window, { getSelection: () => ({ anchorNode: null, focusNode: null, anchorOffset: 0, focusOffset: 0 }) });
		},
		catalogFetch: async () => Response.json({ plugins: [], directory: "fixture:/empty" }),
		async fetch(input, init) {
			const url = String(input), method = init?.method ?? "GET";
			if (url === "/api/settings" && method === "GET") return Response.json({ settings: { version: 1 } });
			if (url === "/api/dsh-workspace" && method === "GET") return Response.json({
				spaces: [], active: null, courses: {}, flavor: { mode: "learn", autoNotes: false },
				tasks: [], approvals: [], permissions: [], defaultPermissions: [], traces: {}, creator: {},
			});
			unexpected.push(method + " " + url);
			throw new Error("Unexpected fixture request");
		},
	});
	closeFixture = f.close;
	const field = f.document.querySelector<HTMLTextAreaElement>('[data-testid="retest-answer"]')!;
	const check = f.document.querySelector<HTMLButtonElement>('[data-testid="retest-check"]')!;
	const warning = () => f.document.querySelector(".ds-retest-main .ds-error");
	const set = (value: string) => act(async () => {
		Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
		field.dispatchEvent(new window.Event("input", { bubbles: true }));
		assert.equal(field.value, value);
	});
	await act(async () => field.focus());
	const boundary = "a".repeat(32000);
	await set(boundary);
	assert.equal(field.getAttribute("aria-describedby"), null);
	assert.equal(warning(), null);
	assert.equal(check.disabled, false);
	await set(boundary + "b");
	assert.equal(check.disabled, true);
	assert.equal(warning()?.textContent, "Shorten your answer before checking it.");
	const description = field.getAttribute("aria-describedby");
	assert.ok(description, "the visible length warning describes the exact focused answer textarea");
	assert.equal(f.document.getElementById(description), warning());
	assert.equal(warning()?.hasAttribute("aria-live"), false);
	assert.equal(warning()?.hasAttribute("role"), false);
	assert.equal(f.document.activeElement, field);
	await act(async () => {
		const key = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), {
			key: "Enter", keyCode: 13, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, repeat: false, isComposing: false,
		});
		field.dispatchEvent(key);
		assert.equal(key.defaultPrevented, true);
	});
	assert.deepEqual(unexpected, []);
	await set(boundary);
	assert.equal(check.disabled, false);
	assert.equal(field.getAttribute("aria-describedby"), null);
	assert.equal(warning(), null);
	assert.equal(f.document.activeElement, field);
	await set(boundary + "b");
	assert.equal(field.getAttribute("aria-describedby"), description, "shortening and later exceeding the limit use the same local warning ID");
});
