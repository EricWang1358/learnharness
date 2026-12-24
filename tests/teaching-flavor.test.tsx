import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { parseTeachingFlavor, resolveSettings, sanitizeUserSettings } from "../src/core/index.ts";
import { parseAgentSettingsBody } from "../src/server/settings-body.ts";
import { masteryFlavorSection } from "../src/server/dsh-teaching-preferences.ts";
import { LanguageProvider } from "../components/ui-language.tsx";
import { TeachingPreferencesPanel } from "../components/settings/teaching-preferences.tsx";

(globalThis as Record<string, unknown>).React = React;

test("teachingFlavor: both switches default ON when omitted, round-trip booleans, reject invalid", () => {
	assert.deepEqual(parseTeachingFlavor(undefined), undefined);
	assert.deepEqual(parseTeachingFlavor({ crossContextMastery: false, guessCalibrate: true }), { crossContextMastery: false, guessCalibrate: true });
	for (const bad of [false, "on", { crossContextMastery: "yes" }, { unknown: true }]) {
		assert.equal(parseAgentSettingsBody({ teachingFlavor: bad }).ok, false);
	}
	const agent = { teachingFlavor: { crossContextMastery: false } };
	assert.deepEqual(parseAgentSettingsBody(agent), { ok: true, settings: agent });
	const record = sanitizeUserSettings({ version: 1, agent });
	assert.deepEqual(record?.agent?.teachingFlavor, { crossContextMastery: false });
	assert.deepEqual(resolveSettings(record).agent.teachingFlavor, { crossContextMastery: false });
});

test("masteryFlavorSection: default ON in learn + practice, off withdraws only that block, create/assistant excluded", () => {
	const learn = { mode: "learn", role: "teacher", permission: "read-only" } as const;
	// Default (undefined) -> BOTH rules present
	const def = masteryFlavorSection(undefined, "practice", learn);
	assert.match(def, /2 distinct scenarios/);
	assert.match(def, /predict how likely/);
	assert.equal(def, masteryFlavorSection({}, "teacher", learn));
	// Turning off one keeps only the other
	const onlyCross = masteryFlavorSection({ crossContextMastery: true, guessCalibrate: false }, "practice", learn);
	assert.match(onlyCross, /2 distinct scenarios/);
	assert.doesNotMatch(onlyCross, /predict how likely/);
	const onlyGuess = masteryFlavorSection({ crossContextMastery: false, guessCalibrate: true }, "practice", undefined);
	assert.doesNotMatch(onlyGuess, /2 distinct scenarios/);
	assert.match(onlyGuess, /predict how likely/);
	// Both off -> empty string withdraws the section
	assert.equal(masteryFlavorSection({ crossContextMastery: false, guessCalibrate: false }, "teacher", learn), "");
	// Private practice without desktop workspace still applies when phase === practice
	assert.match(masteryFlavorSection(undefined, "practice", undefined), /2 distinct scenarios/);
	// Create mode and assistant tasks never get it
	assert.equal(masteryFlavorSection(undefined, "practice", { ...learn, mode: "create" }), "");
	assert.equal(masteryFlavorSection(undefined, "teacher", { ...learn, role: "assistant" }), "");
});

test("settings UI renders both flavor switches default On in zh and en, without leaking Chinese in English mode", () => {
	for (const lang of ["zh", "en"] as const) {
		const html = renderToStaticMarkup(<LanguageProvider initial={lang}>
			<TeachingPreferencesPanel agent={{}} save={async () => false} openMechanics={() => {}} />
		</LanguageProvider>);
		const { document } = parseHTML(html);
		for (const key of ["crossContextMastery", "guessCalibrate"]) {
			const el = document.querySelector(`[data-testid="teaching-flavor-${key}"]`);
			assert.ok(el, `${lang}:${key} exists`);
			assert.match(el.textContent ?? "", lang === "zh" ? /开启/ : /On/);
		}
	}
});
