import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QuestionDock } from "../../components/question-dock.tsx";
import { pendingQuestionOf, type LhMessage } from "../../src/core/native-messages.ts";
import type { QuestionAnswerData } from "../../src/core/question-core.ts";
import { parseQuizInput } from "../../src/core/tool-parts.ts";

export async function useProbeDock(message: LhMessage | LhMessage[], submit: boolean, tool: "probe" | "quiz" = "probe") {
	const pending = pendingQuestionOf(Array.isArray(message) ? message : [message]);
	assert.ok(pending);
	assert.equal(pending.tool, tool);
	const input = parseQuizInput(pending.input);
	assert.ok(input);
	const { window, document } = parseHTML("<html><body><div></div></body></html>");
	Object.assign(globalThis, { React, window, document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
	const host = document.querySelector("div")!;
	const root = createRoot(host);
	let answer: QuestionAnswerData | undefined;
	try {
		await act(async () => root.render(<QuestionDock key={pending.key}
			toolName={tool} toolCallId={pending.toolCallId} input={input} expanded
			onExpand={() => {}} onSubmit={value => { answer = value; }} dictationClaim={false} />));
		assert.match(host.textContent!, /2 \+ 2/);
		assert.doesNotMatch(host.textContent!, /Two pairs/);
		const options = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
		const labels = options.map(option => option.textContent);
		assert.ok(options.length >= 2);
		if (submit) {
			const correct = options.find(option => option.textContent?.includes("4"));
			assert.ok(correct);
			await act(async () => { correct.click(); });
			await act(async () => {
				host.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
			});
		}
		return { labels, answer, pending };
	} finally {
		await act(async () => root.unmount());
	}
}
