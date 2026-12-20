import React from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { AnsweredCard } from "../components/answered-card.tsx";
import { QuestionDock } from "../components/question-dock.tsx";
import { PracticeAnswer } from "../components/practice-answer.tsx";
import { QuestionOptionRow } from "../components/question-option-presentation.tsx";
import { buildAnswer, normalizeOptions, resolveCorrect, type QuizToolInput, type QuestionData } from "../src/core/question-core.ts";

const longCode = "resources | where type =~ 'microsoft.storage/storageaccounts' | where properties.allowSharedKeyAccess != false";
const input: QuizToolInput = {
	question: "Which query?", type: "check", nodeId: "query",
	options: [{ label: `\`${longCode}\``, value: "query" }, { label: "no", value: "no" }],
	correctAnswer: "query", explanation: "The first query.",
};

// A structural check, not a browser layout test: the flex item containing
// markdown must be allowed to shrink, so a too-wide span can wrap inside
// the option rather than widening its enclosing card.
for (const toolName of ["quiz", "ask_user_question"] as const) {
	test(`${toolName}: the option containing long inline code can shrink`, () => {
		const html = renderToStaticMarkup(<QuestionDock toolName={toolName} toolCallId="q" input={input} expanded onExpand={() => {}} onSubmit={() => {}} />);
		const { document } = parseHTML(html);
		const row = [...document.querySelectorAll("button[data-kbdrow]")].find((el) => el.textContent?.includes(longCode));
		assert.ok(row);
		const label = row.lastElementChild!;
		assert.ok(label.classList.contains("min-w-0"));
		assert.equal(label.querySelector('[data-streamdown="inline-code"]')?.textContent, longCode);
	});
}

const program = ["```js", "const retained = 42;", "```"].join("\n");
const linked = "[A label](https://example.org/docs)";
const interactive = "button, a[href], [role=button], input, textarea, summary, details, select";

for (const toolName of ["quiz", "ask_user_question"] as const) {
	test(toolName + " options display code, descriptions and links without nesting controls", () => {
		const question = {
			...input, question: "Pick the right expression.\n\n" + program,
			options: [
				{ label: program, value: "query", description: program },
				{ label: linked, value: "next", description: linked },
				{ label: "- [x] Marked", value: "third", description: linked },
			],
		};
		const html = renderToStaticMarkup(<QuestionDock toolName={toolName} toolCallId="q" input={question}
			expanded onExpand={() => {}} onSubmit={() => {}} />);
		const { document } = parseHTML(html);
		const rows = [...document.querySelectorAll("button[data-kbdrow]")];
		assert.ok(rows.length >= 3); // A quiz can append its own "I don't know" row.
		assert.ok(rows.some(row => row.querySelector('[data-testid="md-code"]')?.textContent?.includes("retained")));
		assert.ok(rows.some(row => row.textContent?.includes("A label")));
		assert.ok(rows.some(row => row.textContent?.includes("Marked")));
		for (const row of rows) assert.equal(row.querySelector(interactive)?.outerHTML, undefined);
		assert.equal(document.querySelectorAll('[data-testid="md-code"] button').length, 1, "only the stem keeps its copy control");
	});
}

test("practice has one interactive target per choice, even with an auto-linked address", () => {
	const { document } = parseHTML(renderToStaticMarkup(
		<PracticeAnswer statement={"选一项\nA. user@example.org\nB. 未提供"} value="" onChange={() => {}} focusInput={() => {}} />,
	));
	const options = [...document.querySelectorAll("button[data-practice-option]")];
	assert.equal(options.length, 2);
	assert.ok(options.some(row => row.textContent?.includes("user@example.org")));
	for (const row of options) assert.equal(row.querySelector(interactive)?.outerHTML, undefined);
});

test("answered quiz: the same long code label can shrink after submission", () => {
	const options = normalizeOptions(input.options);
	const question: QuestionData = {
		id: "q", kind: "quiz", mode: "single-select", question: input.question, options,
		correctIndices: resolveCorrect(input.correctAnswer, options).indices,
		explanation: input.explanation, createdAt: new Date().toISOString(),
	};
	const answer = buildAnswer(question, { values: ["query"] });
	const { document } = parseHTML(renderToStaticMarkup(<AnsweredCard answer={answer} input={input} />));
	const label = [...document.querySelectorAll("[data-answered-option-label]")].find((el) => el.textContent?.includes(longCode));
	assert.ok(label);
	assert.ok(label.classList.contains("min-w-0"));
	assert.equal(label.querySelector('[data-streamdown="inline-code"]')?.textContent, longCode);
});

test("the decorative fallback tick does not join the checkbox's option name", () => {
	for (const selected of [false, true]) {
		const html = renderToStaticMarkup(<QuestionOptionRow multiple selected={selected}>A. Alpha</QuestionOptionRow>);
		const { document } = parseHTML(html);
		const checkbox = document.querySelector('[role="checkbox"]')!;
		assert.equal(checkbox.getAttribute("aria-checked"), String(selected));
		assert.equal(checkbox.lastElementChild?.textContent, "A. Alpha");
		const mark = checkbox.firstElementChild!;
		assert.equal(mark.textContent, selected ? "✓" : "", "the tick remains visible when selected");
		if (selected) assert.equal(mark.querySelector('[aria-hidden="true"]')?.textContent, "✓");
	}
	const lettered = parseHTML(renderToStaticMarkup(<QuestionOptionRow multiple selected letter="A">Alpha</QuestionOptionRow>));
	const letter = lettered.document.querySelector("[data-option-letter]")!;
	assert.equal(letter.textContent, "A");
	assert.equal(letter.closest('[aria-hidden="true"]'), null, "actual option letters are not hidden");
});
