import React from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { StickToBottom } from "use-stick-to-bottom";
import { DockOverlay } from "../components/chat.tsx";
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

for (const local of [true, false]) test(`DSH shared draft and Main ${local ? "question" : "composer"} fit the same short viewport`, async t => {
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
		onSubmitAnswer={noop} onModelChange={noop} onReserve={noop} onOpenPlan={noop} queuedSteers={[]} />;
	const app = await mountPluginChrome({ activate: noop },
		<AppearanceProvider initialTheme={DEFAULT_THEME} initialAppearance={{ adaptiveQuestions: false }}>
			<StickToBottom initial={false}><StickToBottom.Content>{null}</StickToBottom.Content>{dock}</StickToBottom>
		</AppearanceProvider>, {
			fetch: async url => Response.json(String(url) === "/api/dsh-workspace" ? { items: [peer] } : { providers: [], models: [], slots: {} }),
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
