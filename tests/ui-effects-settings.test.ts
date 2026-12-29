import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
	ALL_UI_EFFECT_IDS,
	COOL_UI_PROMPT_VERSION,
	DEFAULT_UI_EFFECT_IDS,
	FACTORY_SETTINGS,
	parseUiEffects,
	resolveSettings,
	resolveUiEffects,
	sanitizeUserSettings,
	sanitizeUiEffects,
	UI_EFFECT_GROUPS,
	UI_EFFECT_INTENSITY_DEFAULT,
	UI_EFFECT_INTENSITY_MAX,
	UI_EFFECT_INTENSITY_MIN,
	uiEffectCssVars,
	uiEffectRootAttrs,
} from "../src/core/index.ts";
import { parseAppearanceSettingsBody } from "../src/server/settings-body.ts";
import { resolveAppearance } from "../components/settings/appearance.tsx";

const EXPECTED_B2_IDS = [
	"b2-rb-highlighter",
	"b2-ac-perspective-grid",
	"b2-mp-word-reel",
	"b2-mp-letter-spread",
	"b2-cu-corner-brackets",
	"b2-cu-hold-confirm",
	"b2-au-reaction-pop",
	"b2-ld-mesh-drift",
	"b2-ld-vignette-breath",
] as const;

const EXPECTED_30_IDS = [
	// reactbits (4)
	"rb-shiny",
	"rb-blur-reveal",
	"rb-text-pressure",
	"b2-rb-highlighter",
	// aceternity (5)
	"ac-beams",
	"ac-glow-card",
	"ac-tilt-card",
	"ac-tracing-beam",
	"b2-ac-perspective-grid",
	// motion-primitives (6)
	"mp-sliding-num",
	"mp-progressive-blur",
	"mp-text-morph",
	"mp-magnetic-pill",
	"b2-mp-word-reel",
	"b2-mp-letter-spread",
	// cult-ui (5)
	"cu-texture-btn",
	"cu-expandable-card",
	"cu-shift-card",
	"b2-cu-corner-brackets",
	"b2-cu-hold-confirm",
	// animate-ui (6)
	"au-ripple-choice",
	"au-spring-collapse",
	"au-animated-check",
	"au-flip-card",
	"au-liquid-button",
	"b2-au-reaction-pop",
	// libraries-dev (4)
	"ld-glass-refract",
	"ld-ambient-pulse",
	"b2-ld-mesh-drift",
	"b2-ld-vignette-breath",
] as const;

describe("UI effects catalog & defaults", () => {
	it("contains the exact 30 effect IDs across 6 groups (21 Batch-1 + 9 Batch-2) with zero omissions or extras", () => {
		assert.equal(UI_EFFECT_GROUPS.length, 6);
		assert.equal(ALL_UI_EFFECT_IDS.length, 30);
		assert.deepEqual([...ALL_UI_EFFECT_IDS], [...EXPECTED_30_IDS]);
		assert.equal(new Set(ALL_UI_EFFECT_IDS).size, 30);
		for (const id of EXPECTED_B2_IDS) {
			assert.ok(ALL_UI_EFFECT_IDS.includes(id), `missing Batch-2 effect id: ${id}`);
		}
	});

	it("defaults all 30 effects ON at 1.0x intensity before answering prompt", () => {
		assert.deepEqual([...DEFAULT_UI_EFFECT_IDS], [...EXPECTED_30_IDS]);
		assert.equal(UI_EFFECT_INTENSITY_DEFAULT, 1.0);
		assert.equal(COOL_UI_PROMPT_VERSION, "cool-ui-v1");

		const eff = resolveSettings(null);
		assert.deepEqual(eff.appearance.uiEffects.enabledIds, [...EXPECTED_30_IDS]);
		assert.equal(eff.appearance.uiEffects.intensity, 1.0);
		assert.deepEqual(eff.appearance.uiEffects.presets, {});
		assert.equal(eff.appearance.uiEffects.promptVersion, undefined);

		const app = resolveAppearance(undefined);
		assert.deepEqual(app.uiEffects.enabledIds, [...EXPECTED_30_IDS]);
		assert.equal(app.uiEffects.intensity, 1.0);
		assert.deepEqual(FACTORY_SETTINGS.appearance.uiEffects.enabledIds, [...EXPECTED_30_IDS]);
	});

	it("generates deterministic root attrs and CSS vars", () => {
		const allOn = resolveUiEffects(undefined);
		const onAttrs = uiEffectRootAttrs(allOn);
		assert.equal(onAttrs["data-ui-effects"], "on");
		for (const id of EXPECTED_30_IDS) {
			assert.equal(onAttrs[`data-fx-${id}`], "on");
		}
		assert.deepEqual(uiEffectCssVars(allOn), { "--fx-intensity": "1" });

		const allOff = resolveUiEffects({ enabledIds: [], intensity: 0.6 });
		const offAttrs = uiEffectRootAttrs(allOff);
		assert.equal(offAttrs["data-ui-effects"], "off");
		for (const id of EXPECTED_30_IDS) {
			assert.equal(offAttrs[`data-fx-${id}`], "off");
		}
		assert.deepEqual(uiEffectCssVars(allOff), { "--fx-intensity": "0.6" });
	});
});

describe("sanitizeUiEffects (lenient disk read side)", () => {
	it("returns undefined for non-objects", () => {
		assert.equal(sanitizeUiEffects(null), undefined);
		assert.equal(sanitizeUiEffects("on"), undefined);
		assert.equal(sanitizeUiEffects([]), undefined);
	});

	it("dedupes valid IDs, drops unknown IDs, preserves explicit empty array", () => {
		const cleaned = sanitizeUiEffects({
			enabledIds: ["rb-shiny", "bogus-id", "rb-shiny", "ld-glass-refract", 42],
		});
		assert.deepEqual(cleaned?.enabledIds, ["rb-shiny", "ld-glass-refract"]);

		const empty = sanitizeUiEffects({ enabledIds: [] });
		assert.deepEqual(empty?.enabledIds, []);
	});

	it("clamps intensity to [0.4, 1.8] and drops non-finite values", () => {
		assert.equal(sanitizeUiEffects({ intensity: 0.1 })?.intensity, UI_EFFECT_INTENSITY_MIN);
		assert.equal(sanitizeUiEffects({ intensity: 3.5 })?.intensity, UI_EFFECT_INTENSITY_MAX);
		assert.equal(sanitizeUiEffects({ intensity: 1.256 })?.intensity, 1.26);
		assert.equal(sanitizeUiEffects({ intensity: Number.NaN })?.intensity, undefined);
		assert.equal(sanitizeUiEffects({ intensity: Number.POSITIVE_INFINITY })?.intensity, undefined);
		assert.equal(sanitizeUiEffects({ intensity: "high" })?.intensity, undefined);
	});

	it("sanitizes preset slots 1/2/3 and drops invalid slots", () => {
		const cleaned = sanitizeUiEffects({
			presets: {
				"1": { enabledIds: ["rb-shiny", "bad", "rb-shiny"], intensity: 0.2 },
				"2": { enabledIds: [], intensity: 2.9 },
				"4": { enabledIds: ["rb-shiny"], intensity: 1.0 },
				"3": { enabledIds: "bad", intensity: 1.0 },
			},
			promptVersion: " cool-ui-v1 ",
		});
		assert.deepEqual(cleaned?.presets, {
			"1": { enabledIds: ["rb-shiny"], intensity: 0.4 },
			"2": { enabledIds: [], intensity: 1.8 },
		});
		assert.equal(cleaned?.promptVersion, "cool-ui-v1");
	});

	it("integrates cleanly through sanitizeUserSettings", () => {
		const record = sanitizeUserSettings({
			version: 1,
			appearance: {
				theme: "default",
				uiEffects: { enabledIds: ["ac-beams", "invalid"], intensity: 5 },
			},
		});
		assert.deepEqual(record?.appearance?.uiEffects, {
			enabledIds: ["ac-beams"],
			intensity: 1.8,
		});
	});
});

describe("parseUiEffects & parseAppearanceSettingsBody (strict PUT write side)", () => {
	it("accepts valid full payloads including presets 1/2/3 and promptVersion", () => {
		const payload = {
			enabledIds: ["rb-shiny", "rb-shiny", "au-flip-card"],
			intensity: 1.3,
			presets: {
				"1": { enabledIds: ["rb-shiny"], intensity: 0.8 },
				"2": { enabledIds: [], intensity: 0.4 },
				"3": { enabledIds: [...EXPECTED_30_IDS], intensity: 1.8 },
			},
			promptVersion: COOL_UI_PROMPT_VERSION,
		};
		const parsed = parseUiEffects(payload);
		assert.ok(parsed.ok);
		assert.deepEqual(parsed.value.enabledIds, ["rb-shiny", "au-flip-card"]);
		assert.equal(parsed.value.intensity, 1.3);
		assert.equal(parsed.value.promptVersion, COOL_UI_PROMPT_VERSION);

		const body = parseAppearanceSettingsBody({ uiEffects: payload });
		assert.ok(body.ok);
		assert.deepEqual(body.settings.uiEffects?.enabledIds, ["rb-shiny", "au-flip-card"]);
	});

	it("accepts explicit empty enabledIds (all off / plain mode)", () => {
		const body = parseAppearanceSettingsBody({
			uiEffects: { enabledIds: [], promptVersion: COOL_UI_PROMPT_VERSION },
		});
		assert.ok(body.ok);
		assert.deepEqual(body.settings.uiEffects, {
			enabledIds: [],
			promptVersion: COOL_UI_PROMPT_VERSION,
		});
	});

	it("rejects invalid IDs, out-of-range intensity, bad preset keys/values, and malformed promptVersion", () => {
		const badCases: unknown[] = [
			"on",
			null,
			[],
			{ enabledIds: "rb-shiny" },
			{ enabledIds: ["not-a-real-effect"] },
			{ intensity: 0.39 },
			{ intensity: 1.81 },
			{ intensity: Number.NaN },
			{ intensity: "1.0" },
			{ presets: [] },
			{ presets: { "4": { enabledIds: [], intensity: 1.0 } } },
			{ presets: { "1": { enabledIds: ["bad"], intensity: 1.0 } } },
			{ presets: { "2": { enabledIds: [], intensity: 2.0 } } },
			{ presets: { "3": "invalid" } },
			{ promptVersion: "" },
			{ promptVersion: 123 },
			{ promptVersion: "x".repeat(65) },
		];
		for (const bad of badCases) {
			assert.equal(parseUiEffects(bad).ok, false, JSON.stringify(bad));
			assert.equal(parseAppearanceSettingsBody({ uiEffects: bad }).ok, false, JSON.stringify(bad));
		}
	});

	it("never throws when enabledIds contains objects without callable toString", () => {
		const nullProto = Object.create(null) as Record<string, unknown>;
		const badToString = { toString: 42 };
		for (const weird of [nullProto, badToString]) {
			const parsed = parseUiEffects({ enabledIds: [weird] });
			assert.equal(parsed.ok, false);
			if (!parsed.ok) assert.match(parsed.error, /unknown uiEffects id object/);

			const presetParsed = parseUiEffects({
				presets: { "1": { enabledIds: [weird], intensity: 1.0 } },
			});
			assert.equal(presetParsed.ok, false);
			if (!presetParsed.ok) assert.match(presetParsed.error, /unknown uiEffects id object in presets\.1/);

			assert.deepEqual(sanitizeUiEffects({ enabledIds: [weird, "rb-shiny"] }), {
				enabledIds: ["rb-shiny"],
			});
		}
	});
});

describe("ui-effects.css idle GPU & renderer animation guardrails", () => {
	it("uses a restrained two-blue mesh independent of grading colors and honors intensity", () => {
		const css = readFileSync(resolve(import.meta.dirname, "../app/ui-effects.css"), "utf8");
		const mesh = css.slice(css.indexOf("/* 14. Mesh Gradient"), css.indexOf("/* 15. Breathing"));
		assert.match(mesh, /--mesh-ice:\s*#98c8ff/);
		assert.match(mesh, /--mesh-deep:\s*#2859ac/);
		assert.doesNotMatch(mesh, /--lh-(?:accent|warning|success)/);
		assert.equal(mesh.match(/radial-gradient\(/g)?.length, 2);
		assert.equal(mesh.match(/var\(--fx-intensity, 1\)/g)?.length, 2);
		assert.match(mesh, /0\.055 \* var/);
		assert.match(mesh, /0\.035 \* var/);
	});

	it("never attaches unguarded infinite idle animations to ambient layers or resting chrome", () => {
		const css = readFileSync(resolve(import.meta.dirname, "../app/ui-effects.css"), "utf8");
		// Strip comments so prose references cannot trigger false positives.
		const uncommented = css.replace(/\/\*[\s\S]*?\*\//g, "");
		const rules = uncommented.match(/[^{}]+\{[^{}]*\}/g) ?? [];
		const infiniteSelectors = rules
			.filter((block) => /\binfinite\b/.test(block))
			.flatMap((block) =>
				block
					.slice(0, block.indexOf("{"))
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean),
			);

		const forbiddenAtRest = [
			/\.lh-fx-mesh-/,
			/\.lh-fx-vignette\b/,
			/\.lh-fx-ambient-pulse\b/,
			/\.lh-fx-beam\b/,
			/\.lh-fx-perspective-floor\b/,
		];
		for (const selector of infiniteSelectors) {
			for (const pattern of forbiddenAtRest) {
				assert.equal(
					pattern.test(selector),
					false,
					`idle infinite animation forbidden for selector: ${selector}`,
				);
			}
			if (selector.includes(".lh-fx-shiny")) {
				assert.match(
					selector,
					/data-lh-shiny-live="true"|:hover/,
					`resting .lh-fx-shiny must stay static: ${selector}`,
				);
			}
		}

		// Top bar frosted glass must never trigger backdrop-filter readbacks.
		const glassBarMatch = uncommented.match(/\.lh-fx-glass-bar\s*\{[^}]*\}/);
		assert.ok(glassBarMatch, "expected .lh-fx-glass-bar rule");
		assert.doesNotMatch(glassBarMatch[0], /backdrop-filter/);
	});
});
