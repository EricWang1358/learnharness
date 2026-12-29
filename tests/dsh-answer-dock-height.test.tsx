import React, { act } from "react";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { StickToBottom } from "use-stick-to-bottom";
import { DockOverlay } from "../components/chat.tsx";
import { answerForm } from "../components/dsh/answer-fields.ts";
import type { DraftCommand, DraftRow } from "../dsh-plugin/sync/answer-drafts.mjs";
import { AppearanceProvider } from "../components/settings/appearance.tsx";
import { DEFAULT_THEME, type PendingQuestion } from "../src/core/index.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const noop = () => {};
const refuse = async () => false;
const pending: PendingQuestion = {
	messageId: "local", contentIndex: 1, tool: "probe", toolCallId: "first", key: "first",
	input: { question: "4 + 2?", options: [{ label: "five" }, { label: "six" }], correctAnswer: "six", explanation: "six" },
};
const peer = {
	id: "foreign", rev: "v1", channel: "plugin", state: "editing",
	value: { text: "five", thinking: "", picks: [], dontKnow: false, confidence: 50, followup: "" },
	card: { stem: "2 + 3?", options: [], multi: false, canSkip: true, confidence: true },
};

async function mountDock(t: TestContext, local: boolean, props: Partial<React.ComponentProps<typeof DockOverlay>> = {},
	request: (command: DraftCommand) => unknown = () => ({ items: [peer] })) {
	const saved = Object.getOwnPropertyDescriptors(globalThis);
	Object.assign(globalThis, { React, ResizeObserver: class { observe() {} disconnect() {} } });
	t.after(() => {
		for (const key of ["React", "ResizeObserver"]) {
			const previous = saved[key];
			if (previous) Object.defineProperty(globalThis, key, previous);
			else Reflect.deleteProperty(globalThis, key);
		}
	});
	const dock = <DockOverlay pending={local ? pending : null} practice={null}
		answerHandoff={{ space: "class", owner: true, read: () => undefined, clear: noop, prepare: refuse }}
		chatId="course" pluginAvailable={false} pluginReady unreadablePlugin={false} reconciliation="ready"
		onPluginMicAvailable={noop} onPluginSend={refuse} onPluginDismiss={async () => {}} onRetrySync={refuse}
		onPrepareBuiltin={refuse} onBuiltinPendingInput={() => false} onPrepareThinking={refuse} onPreparePluginQuestion={refuse}
		pendingThinkingInput={false} preparing={false} preparationStatus={null} onSaveQuestionDraft={noop} compactionRunning={false}
		onSubmitThinking={noop} requiresReveal={false} readingThinking="" readingThinkingRevision={0} onReadingThinking={noop}
		phase="probe" turns={[]} contextTokens={null} cliContextWindow={null} composer={<form><textarea /><button type="submit" /></form>}
		onSubmitAnswer={noop} onModelChange={noop} onReserve={noop} onOpenPlan={noop} queuedSteers={[]} {...props} />;
	const app = await mountPluginChrome({ activate: noop },
		<AppearanceProvider initialTheme={DEFAULT_THEME} initialAppearance={{ adaptiveQuestions: false }}>
			<StickToBottom initial={false}><StickToBottom.Content>{null}</StickToBottom.Content>{dock}</StickToBottom>
		</AppearanceProvider>, {
			fetch: async (url, init) => Response.json(String(url) === "/api/dsh-workspace"
				? request(JSON.parse(String(init?.body)).command) : { providers: [], models: [], slots: {} }),
			prepareDom({ window, document }) {
				// LinkeDOM has no layout. A 435px column leaves 353px after the
				// toolbar and breathing space; the fixed local controls take 200.
				const proto = window.HTMLElement.prototype;
				Object.defineProperty(proto, "offsetWidth", { configurable: true, get() { return this.clientWidth; } });
				Object.defineProperty(proto, "clientHeight", { configurable: true, value: 435 });
				proto.getAnimations = () => [];
				const rect = proto.getBoundingClientRect;
				proto.getBoundingClientRect = function () {
					const viewport = document.querySelector("[data-dock-viewport]");
					const shell = viewport?.querySelector("[data-attachment-composer]");
					const content = local ? 550 : 200;
					const panel = viewport?.querySelector("[data-testid=shared-answer]");
					const extra = panel ? panel.hasAttribute("open") ? 180 : 38 : 0;
					const height = this === viewport ? 353 : this === viewport?.parentElement?.parentElement ? 403
						: this === viewport?.firstElementChild ? content + extra : this === shell || this === shell?.lastElementChild ? content
						: this.hasAttribute("data-dock-scroll-area") ? 350 : 36;
					return { ...rect.call(this), height, bottom: height };
				};
			},
		});
	t.after(() => app.close());
	return app;
}

for (const local of [true, false]) test(`DSH shared draft and Main ${local ? "question" : "composer"} fit the same short viewport`, async t => {
	const app = await mountDock(t, local);
	const viewport = app.document.querySelector<HTMLElement>("[data-dock-viewport]")!;
	const shell = viewport.querySelector<HTMLElement>("[data-attachment-composer]")!;
	const submit = shell.querySelector("button[type=submit]");
	assert.ok(submit);
	const summary = viewport.querySelector<HTMLElement>("[data-testid=shared-answer] summary")!;
	assert.ok(summary && !shell.contains(summary));
	assert.equal(viewport.style.overflowY, "visible");
	await app.click(summary);
	assert.equal(viewport.style.overflowY, "auto");
	assert.equal(shell.style.maxHeight, "none");
	assert.equal(shell.querySelector("button[type=submit]"), submit);
	await app.click(summary);
	assert.equal(viewport.style.overflowY, "visible");
	assert.equal(shell.querySelector("button[type=submit]"), submit);
});

for (const state of ["editing", "queued", "sending"] as const) test(`Main renders a single DSH disclosure in the ${state} state`, async t => {
	const stem = "只写这一个 `print` 的输出（注意字典保持键第一次插入的先后顺序）：\n" +
		"😀".repeat(64) + "<img src='test'> [text](file:///untouched) `not-closed";
	const row = { ...peer, state, card: { ...peer.card, stem } };
	const app = await mountDock(t, false, {}, () => ({ items: [row] }));
	const host = app.document.querySelector(".handoff-host")!;
	const summary = host.querySelector<HTMLElement>(".peer-card summary")!;
	assert.equal(summary.querySelector(".peer-source")?.textContent, "DSH");
	assert.equal(summary.querySelector(".peer-title")?.textContent, stem.replace("`print`", "print"));
	assert.equal(summary.querySelector("code")?.textContent, "print");
	assert.equal(summary.querySelector("img,a,button"), null);
	assert.equal(summary.querySelector(".peer-status")?.textContent, { editing: "继续答题", queued: "等待交卷", sending: "交卷中" }[state]);
	assert.equal(summary.querySelectorAll(".peer-chevron").length, 1);
	await app.click(summary);
	assert.equal(host.querySelector(".peer-stem code")?.textContent, "print");
	assert.equal(summary.querySelector(".peer-title"), null);
	if (state !== "editing") assert.equal(summary.querySelector(".peer-status"), null);
	await app.click(summary);
	assert.equal(host.querySelector("summary"), summary);
	assert.equal(row.card.stem, stem);
});

for (const canSkip of [false, true]) test(`a shared short answer uses its visible label and only groups real choices (canSkip=${canSkip})`, async t => {
	const row = { ...peer, card: { ...peer.card, canSkip } };
	const app = await mountDock(t, false, {}, () => ({ items: [row] }));
	const card = app.document.querySelector<HTMLElement>("[data-testid=shared-answer]")!;
	await app.click(card.querySelector("summary")!);
	const field = card.querySelector("textarea")!;
	assert.equal(card.querySelector(`label[for="${field.id}"]`)?.textContent, "你的回答");
	assert.equal(field.hasAttribute("aria-label"), false);
	assert.equal(field.hasAttribute("aria-labelledby"), false);
	assert.equal(field.value, row.value.text);
	const choices = card.querySelector('[role=group][aria-label="选项"]');
	if (canSkip) assert.equal(choices?.querySelector("button")?.textContent?.trim(), "我还不会");
	else assert.equal(choices, null);
});

test("a paused Main discussion shows the stored hand-in and preserves the dormant editor", async t => {
	const value = { text: "", thinking: "six is even", picks: [1], confidence: 0, followup: "", dontKnow: false };
	let own: DraftRow = { id: "main", rev: "v1", channel: "desktop", state: "queued", value,
		card: { stem: "4 + 2?", options: ["five", "six"], multi: false, canSkip: true, confidence: true } };
	let resumed = 0;
	const writes: string[] = [];
	const app = await mountDock(t, true, {
		classroomActions: { busy: false, paused: true, ask: () => { resumed++; }, skip: noop },
	}, command => {
		if (command.op === "list") return { items: [], own };
		writes.push(command.op);
		assert.equal(command.base, "v1");
		own = { ...own, state: "editing", rev: "v2" };
		return { ok: true, row: own };
	});
	const shell = app.document.querySelector("[data-attachment-composer]")!;
	const editor = shell.querySelector('[data-testid="question-dock"]');
	assert.ok(editor && editor.closest("[hidden]"));
	const panel = app.document.querySelector(".answer-exchange")!;
	assert.equal(panel.querySelector(".handoff-receipt strong")?.textContent, "B");
	assert.equal(panel.querySelector(".handoff-confidence b")?.textContent, "0%");
	assert.ok(panel.textContent?.includes(value.thinking));
	const resume = [...shell.querySelectorAll("button")].find(el => el.textContent === "继续答题" && !el.closest("[hidden]"));
	assert.ok(resume);
	await app.click(resume);
	assert.equal(resumed, 1);
	await app.click(panel.querySelector<HTMLButtonElement>(".handoff-wait button")!);
	assert.deepEqual(writes, ["cancel"]);
	assert.equal(shell.querySelector('[data-testid="question-dock"]'), editor);
	assert.equal(editor.closest("[hidden]"), null);
	assert.ok(panel.querySelector(".handoff-deferred")?.textContent?.includes(value.thinking));
	assert.ok(!panel.textContent?.includes("已同步"));
});

for (const conflict of [false, true]) test(`a live Main recording with the reading mic hidden protects the shared queue (conflict ${conflict})`, async t => {
	const answer = { text: "", thinking: "shared", picks: [1], confidence: 70, followup: "", dontKnow: false };
	let row: DraftRow = { id: "main", rev: "v1", channel: "desktop", state: "queued", value: answer,
		card: { stem: "4 + 2?", options: ["five", "six"], multi: false, canSkip: true, confidence: true } };
	let form = answerForm({ ...answer, thinking: conflict ? "private" : "shared" }, pending, 2, false);
	const writes: string[] = [];
	const app = await mountDock(t, true, {
		dictationActive: true,
		renderDictationSlot: frozen => ({ controls: <button data-mic="" disabled={frozen} />, notice: null }),
		answerHandoff: { space: "class", owner: true, read: () => ({ form }), clear: noop, prepare: refuse },
		onSaveQuestionDraft: next => { form = next; },
	}, command => {
		if (command.op === "list") return { items: [], own: row };
		writes.push(command.op);
		if (command.base !== row.rev) return { ok: false, row };
		row = { ...row, state: "editing", rev: "v" + (writes.length + 1), value: command.value ?? row.value };
		return { ok: true, row };
	});
	const button = (name: string) => [...app.document.querySelectorAll("button")].find(el => el.textContent === name);
	const field = () => app.document.querySelector('[data-testid="thinking-field"] [role="textbox"]')!;
	const until = async (ready: () => boolean) => {
		const deadline = Date.now() + 3000;
		while (!ready() && Date.now() < deadline) await act(async () => { await new Promise<void>(r => setImmediate(r)); });
		assert.ok(ready());
	};
	await until(() => !!button("撤回交卷"));
	const editor = field();
	assert.equal(editor.getAttribute("aria-readonly"), "true");
	assert.ok(app.document.querySelector("[data-mic]")?.hasAttribute("disabled"));
	assert.deepEqual(writes, []);
	await app.click(button("撤回交卷")!);
	if (conflict) {
		await until(() => !!button("用本端覆盖共享版本"));
		assert.equal(editor.getAttribute("aria-readonly"), "true");
		assert.equal(form?.thinking, "private");
		await app.click(button("用本端覆盖共享版本")!);
	}
	await until(() => field().getAttribute("aria-readonly") !== "true");
	assert.equal(field(), editor);
	assert.equal(app.document.querySelector("[data-mic]")?.hasAttribute("disabled"), false);
	assert.deepEqual(writes, conflict ? ["cancel", "save"] : ["cancel"]);
	assert.equal(row.value?.thinking, conflict ? "private" : "shared");
});
