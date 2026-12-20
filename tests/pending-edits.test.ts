import assert from "node:assert/strict";
import { it } from "node:test";
import { replaySettingsEdit } from "../components/settings/pending-edits.ts";

it("two DSH pages can change the same settings section before the first save finishes", () => {
	const before = { proseFontSize: 17, questionFontSize: 20 };
	const classUpdate = { ...before, classroom: { questionLineHeight: 2 } };
	const sizeUpdate = { ...before, proseFontSize: 32 };
	const expected = { ...classUpdate, proseFontSize: 32 };
	assert.deepEqual(replaySettingsEdit(before, sizeUpdate, classUpdate), expected);
	assert.deepEqual(replaySettingsEdit(before, classUpdate, sizeUpdate), expected);
	assert.deepEqual(replaySettingsEdit(undefined, { workerRequestConcurrency: 5 }, { teaching: { finale: "case" } }),
		{ workerRequestConcurrency: 5, teaching: { finale: "case" } });
	assert.deepEqual(replaySettingsEdit(before, before, expected, "proseFontSize"), classUpdate);
});

it("queued edits preserve separately changed preferences and honor scoped removals", () => {
	const before = { teaching: { materials: "original", pace: "brisk" }, tools: { explain: true } };
	const current = { ...before, teaching: { ...before.teaching, assessment: "quick" }, tools: { quiz: true } };
	assert.deepEqual(replaySettingsEdit(before, { ...before, teaching: { materials: "original" } }, current),
		{ teaching: { materials: "original", assessment: "quick" }, tools: { quiz: true } });
	assert.deepEqual(replaySettingsEdit(before, { ...before, teaching: undefined }, current), { tools: { quiz: true } });
	assert.deepEqual(replaySettingsEdit({ proseFontSize: 20 }, {}, { proseFontSize: 20, classroom: { usageSummary: "icon" } }),
		{ classroom: { usageSummary: "icon" } });
	assert.deepEqual(current.teaching, { materials: "original", pace: "brisk", assessment: "quick" });
});

it("replays individual disclosure or layout choices but never assembles a model or permission from separate requests", () => {
	const before = { expandByDefault: { user: true }, classroom: { submitShortcut: "enter" } };
	const next = { expandByDefault: { user: false }, classroom: { submitShortcut: "enter", answerFontSize: 18 } };
	const latest = { expandByDefault: { user: true, assistant: false }, classroom: { notesLimitRem: 16 } };
	assert.deepEqual(replaySettingsEdit(before, next, latest),
		{ expandByDefault: { user: false, assistant: false }, classroom: { notesLimitRem: 16, answerFontSize: 18 } });
	const replace = { model: { id: "new" }, permissions: { enabled: false } };
	assert.deepEqual(replaySettingsEdit(undefined, replace, { model: { provider: "old" }, permissions: { allowed: true } }), replace);
	assert.equal(replaySettingsEdit(before, next, before), next);
});
