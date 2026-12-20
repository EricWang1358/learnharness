import assert from "node:assert/strict";
import { it } from "node:test";
import { DEFAULT_THEME, resolveSettings, sanitizeUserSettings, type ClassroomPreferences } from "../src/core/index.ts";
import { parseAppearanceSettingsBody } from "../src/server/settings-body.ts";
import { appearanceVars, resolveAppearance, staleVarNames } from "../components/settings/appearance.tsx";
import { requestedCardWidth } from "../components/question-layout.ts";

const prefs: ClassroomPreferences = {
	readingLineHeight: 1.75, questionLineHeight: 2, answerFontSize: 26,
	cardWidth: "wide", answerHeight: "short",
	choiceSpacing: "roomy", notesLimitRem: 6, submitShortcut: "mod-enter", usageSummary: "icon",
};
const base = { theme: "default", proseFontSize: 18, questionFontSize: 23 };

it("old settings keep their shortcuts, inherited sizing and statistics with no classroom overrides", () => {
	const vars = appearanceVars(resolveAppearance(base), DEFAULT_THEME);
	assert.equal(vars["--lh-prose-size"], "18px");
	assert.equal(vars["--lh-question-size"], "23px");
	assert.equal(vars["--lh-answer-size"], undefined);
	assert.equal(vars["--lh-answer-limit"], undefined);
	assert.equal(vars["--lh-choice-spacing"], undefined);
	assert.equal(resolveSettings({ version: 1, appearance: base }).appearance.classroom, undefined);
	assert.deepEqual(parseAppearanceSettingsBody({ ...base, classroom: {} }), { ok: true, settings: base });
});

it("persists only the supported fields and applies typography without changing the theme or chat size", () => {
	const incoming = { ...base, classroom: { ...prefs, privateText: "never store" } };
	const parsed = parseAppearanceSettingsBody(incoming);
	assert.ok(parsed.ok);
	assert.deepEqual(parsed.settings, { ...base, classroom: prefs });
	const record = sanitizeUserSettings({ version: 1, appearance: incoming });
	assert.deepEqual(record?.appearance, parsed.settings);
	assert.deepEqual(resolveSettings(record).appearance.classroom, prefs);
	const next = appearanceVars(resolveAppearance(record?.appearance), DEFAULT_THEME);
	const initial = appearanceVars(resolveAppearance(base), DEFAULT_THEME);
	const changes = {
		"--lh-prose-leading": "1.75", "--lh-question-leading": "2", "--lh-answer-size": "26px",
		"--lh-notes-limit": "6rem", "--lh-choice-spacing": "12px",
		"--lh-answer-limit": "6rem",
	};
	assert.deepEqual(next, { ...initial, ...changes });
	assert.deepEqual(staleVarNames(Object.keys(next), initial).sort(), Object.keys(changes).sort());
});

it("respects the available transcript width and keeps answer scrolling separate from notes", () => {
	assert.equal(requestedCardWidth(undefined, 1200, 16), 0);
	assert.equal(requestedCardWidth("wide", 1200, 16), 960);
	assert.equal(requestedCardWidth("wide", 830, 16), 830);
	assert.equal(requestedCardWidth("full", 1200, 16), 1200);
	assert.equal(requestedCardWidth("full", -16, 16), 0);
	const vars = appearanceVars(resolveAppearance({ classroom: { answerHeight: "tall" } }), DEFAULT_THEME);
	assert.equal(vars["--lh-answer-limit"], "20rem");
	assert.equal(vars["--lh-notes-limit"], undefined);
});

it("accepts the answer font limits and sparse preferences, rejects invalid numbers, shortcuts and sizes", () => {
	for (const classroom of [{ answerFontSize: 12 }, { answerFontSize: 48 }, { choiceSpacing: "compact" },
		{ readingLineHeight: 1.35, submitShortcut: "enter" }, { usageSummary: "context" }]) {
		assert.deepEqual(parseAppearanceSettingsBody({ classroom }), { ok: true, settings: { classroom } });
	}
	for (const classroom of [null, [], false, "18", { answerFontSize: 11 }, { answerFontSize: 49 },
		{ answerFontSize: 12.5 }, { questionLineHeight: "1.5" }, { readingLineHeight: Infinity },
		{ cardWidth: 2000 }, { answerHeight: "12rem" }, { choiceSpacing: "2rem" }, { notesLimitRem: 1000 }, { submitShortcut: "send" }, { usageSummary: 0 }]) {
		assert.equal(parseAppearanceSettingsBody({ classroom }).ok, false, JSON.stringify(classroom));
		const record = sanitizeUserSettings({ version: 1, appearance: { ...base, classroom } });
		assert.deepEqual(record?.appearance, base);
	}
});
