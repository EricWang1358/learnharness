import assert from "node:assert/strict";
import { it } from "node:test";
import { resolveSettings, sanitizeUserSettings, TEACHING_CHOICES, type TeachingPreferences } from "../../src/core/index.ts";
import { parseAgentSettingsBody } from "../../src/server/settings-body.ts";
import { teachingPreferenceSection as suffix } from "../../src/server/dsh-teaching-preferences.ts";

const lesson = { mode: "learn", role: "teacher", permission: "read-only" } as const;
const prefs: TeachingPreferences = {
	assessment: "challenge", path: "core", pace: "example", difficulty: "exam", emphasis: "mixed",
	feedback: "hints", materials: "original", finale: "offer",
};

it("all teaching preferences round-trip without resetting agent or quiz settings", () => {
	const existing = { workerRequestConcurrency: 3, tools: { explain: false }, graphTools: { enabled: false } };
	for (const [k, choices] of Object.entries(TEACHING_CHOICES)) for (const choice of choices) {
		const teaching = { [k]: choice };
		const agent = { ...existing, teaching };
		const parsed = parseAgentSettingsBody(agent);
		assert.deepEqual(parsed, { ok: true, settings: agent });
		const record = sanitizeUserSettings({ version: 1, agent });
		assert.deepEqual(record?.agent, agent);
		assert.deepEqual(resolveSettings(record).agent.teaching, teaching);
		assert.ok(["teacher", "prober", "practice"].some(phase => suffix(teaching, phase as "teacher" | "prober" | "practice", lesson)));
	}
	assert.deepEqual(parseAgentSettingsBody({ ...existing, teaching: {} }), { ok: true, settings: existing });
});

it("rejects unknown fields and free text; on disk drops only invalid choices", () => {
	for (const teaching of [false, [], null, "skip", { path: false }, { pace: "reveal answer" },
		{ difficulty: "constructor" }, { inject: "text" }, { feedback: ["hints"] }, JSON.parse('{"__proto__": "skip"}')]) {
		assert.equal(parseAgentSettingsBody({ teaching }).ok, false);
	}
	const record = sanitizeUserSettings({ version: 1, agent: { teaching: { path: "core", other: "custom", difficulty: [] } } });
	assert.deepEqual(record?.agent?.teaching, { path: "core" });
	assert.equal(suffix({ path: "constructor" } as unknown as TeachingPreferences, "teacher", lesson), "");
});

it("defaults, private courses, creation and assistant work keep their instructions unchanged", () => {
	for (const phase of ["teacher", "practice", "prober"] as const) {
		assert.equal(suffix(undefined, phase, lesson), "");
		assert.equal(suffix({}, phase, lesson), "");
		assert.equal(suffix(prefs, phase), "");
		assert.equal(suffix(prefs, phase, { ...lesson, role: "assistant" }), "");
		assert.equal(suffix(prefs, phase, { ...lesson, mode: "create" }), "");
	}
});

it("sends just the settings relevant to the active phase in a stable order", () => {
	const probe = suffix(prefs, "prober", lesson);
	assert.match(probe, /Raise difficulty after success/);
	assert.doesNotMatch(probe, /Before closing|shortest path|exam-level/);
	assert.match(suffix({ assessment: "skip" }, "prober", lesson), /untested without assuming mastery/);
	const main = suffix(prefs, "teacher", lesson);
	assert.match(main, /shortest path/);
	assert.match(main, /exam-level/);
	assert.match(main, /Wait for consent/);
	assert.doesNotMatch(main, /Raise difficulty after success/);
	assert.equal(main, suffix(Object.fromEntries(Object.entries(prefs).reverse()), "teacher", lesson));
	const practice = suffix(prefs, "practice", lesson);
	assert.match(practice, /preserve the original/);
	assert.match(practice, /useful hint/);
	assert.doesNotMatch(practice, /Before closing|shortest path|Raise difficulty/);
	assert.equal(suffix({ finale: "recap", path: "core" }, "practice", lesson), "");
});
