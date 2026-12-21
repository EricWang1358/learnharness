import assert from "node:assert/strict";
import test from "node:test";
import { lessonExcerpt } from "../src/core/lesson-excerpt.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { assistedPractice, cuedCheck, legacyRecall } from "./helpers/session-query-fixtures.ts";

function copy(messages: LhMessage[], anchor: string, revealed = true, open = false) {
	return lessonExcerpt(messages, anchor, s => s, {
		revealed: () => revealed,
		explanationOpen: (id, index) => open && id === "msg_teach_pose" && index === 0,
	});
}
function prose(id: string, text: string): LhMessage {
	return { ...legacyRecall.messages.at(-1)!, id, content: [{ type: "text", text }] } as LhMessage;
}

test("an unanswered exercise contains only the visible problem, including authored options", () => {
	const posed = structuredClone(assistedPractice.messages.slice(0, 2));
	const message = posed[0]!;
	if (message.role !== "assistant" || message.content[0]?.type !== "toolCall") assert.fail();
	const statement = "**原题**\n\n求值\n\nA. 5\nB. 6\nC. 4\nD. 3\n\n请说明原因。";
	message.content[0].arguments.statement = statement;
	assert.equal(copy(posed, message.id), "## Question\n\n" + statement);
});

test("a pending quiz hides its commitment, and the whole card until it is revealed", () => {
	const messages = cuedCheck.messages.slice(0, 4);
	const hidden = copy(messages, "msg_teach_prose", false)!;
	assert.doesNotMatch(hidden, /chain rule|rates are independent|units cancel|scratchpad/);
	const posed = copy(messages, "msg_teach_prose")!;
	assert.match(posed, /both derivatives are nonzero/);
	assert.match(posed, /The units convert in sequence/);
	assert.doesNotMatch(posed, /units cancel|scratchpad|My answer|product|correctAnswer/);
});

test("uses saved display order and only an opened explanation, even for reused call IDs", () => {
	const rows = [...legacyRecall.messages, ...cuedCheck.messages];
	const copied = copy(rows, "msg_teach_prose")!;
	assert.match(copied, /- A\. The rates are independent\n- B\. The units convert in sequence/);
	assert.match(copied, /## My answer\n\nB\. The units convert in sequence/);
	assert.doesNotMatch(copied, /independently|common|For my own|scratchpad|cancel|cue|multiplying|zero\?|confidence|rate_question/);
	assert.match(copy(rows, "msg_teach_prose", true, true)!, /intermediate units cancel/);
	const earlier = copy(rows, "msg_recall_explanation")!;
	assert.match(earlier, /I remember multiplying/);
	assert.doesNotMatch(earlier, /nonzero|Adding seems more natural/);
});

test("a retry copies one submission with its own feedback, never adjacent attempts or the next exercise", () => {
	const messages = assistedPractice.messages;
	const hint = copy(messages, "msg_practice_hint")!;
	assert.match(hint, /I get 10/);
	assert.match(hint, /inner expression by itself/);
	assert.doesNotMatch(hint, /30|Combined/);
	const later = copy(messages, "msg_problem")!;
	assert.match(later, /The inner rate is 3/);
	assert.match(later, /Combined the two rates/);
	assert.doesNotMatch(later, /by itself|I get 10/);
	assert.equal(copy(messages, "msg_conclude"), later);
	const between = [...messages, { id: "next", role: "custom", customType: "practice-next", timestamp: 1000, display: false, content: "" } as LhMessage, prose("bridge", "下一题暂时还没开始。")];
	assert.equal(copy(between, "bridge"), "下一题暂时还没开始。");
	assert.equal(copy(between, "msg_conclude"), later);
});

test("a plain reply copies its Markdown only, without the question before a follow-up", () => {
	const text = "好问题。\n\n```js\nconst x = 2\n```";
	const messages = [...cuedCheck.messages, prose("reply", text)];
	assert.equal(copy(messages, "reply"), text);
	assert.equal(copy(messages, "unknown"), undefined);
});
