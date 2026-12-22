/**
 * Unified tooltip / Hint mechanism pins:
 * - icon/pill/action controls ride the styled passive tooltip via Hint
 * - real shortcut renders inline in muted ink WITHOUT parentheses, off the LIVE
 *   registry (a rebind updates Hint live via lh:keymap-changed)
 * - complex actions may pass `description` for effect/boundary copy
 * - truncation-reveals and non-action semantics (e.g. iframe) keep native title=
 * - copy carries no internal vocabulary
 */

import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Hint, hintKey, hintText } from "../components/ui/hint.tsx";
import { TOOLTIP_DELAY_MS } from "../components/ui/tooltip.tsx";
import { AUTO_UPDATE_HINT } from "../components/settings/update-settings.tsx";
import { IS_MAC } from "../src/core/keyboard.ts";
import { BUILTIN_THEMES, shiftHex } from "../src/core/themes.ts";

describe("hintKey / hintText — inline composition without parentheses", () => {
	it("a registry action appends the LIVE binding inline with no parentheses", () => {
		assert.equal(hintKey("toggle-dictation"), IS_MAC ? "⌘D" : "Ctrl+D");
		assert.equal(hintText("Dictate", "toggle-dictation"), IS_MAC ? "Dictate ⌘D" : "Dictate Ctrl+D");
		assert.equal(hintText("Settings", "open-settings"), IS_MAC ? "Settings ⌘," : "Settings Ctrl+,");
		assert.equal(hintText("Search sessions", "sessions-search"), IS_MAC ? "Search sessions ⌘⇧F" : "Search sessions Ctrl+Shift+F");
	});

	it("surface-owned keys ride the binding prop without parentheses", () => {
		assert.equal(hintKey(undefined, "escape"), "Esc");
		assert.equal(hintText("Close", undefined, "escape"), "Close Esc");
		assert.equal(hintText("Send", undefined, "enter"), "Send ↵");
		assert.equal(hintText("Toggle Overview Panel", undefined, "mod+alt+o"), IS_MAC ? "Toggle Overview Panel ⌘⌥O" : "Toggle Overview Panel Ctrl+Alt+O");
	});

	it("no shortcut = the label alone, no dangling space or parentheses", () => {
		assert.equal(hintKey(), "");
		assert.equal(hintText("Home"), "Home");
		assert.equal(hintText("Stop dictation", undefined, "escape"), "Stop dictation Esc");
	});

	it("description appends trimmed effect/boundary detail on a new line", () => {
		assert.equal(
			hintText("Archive", undefined, undefined, "  Moves this course out of the sidebar.  "),
			"Archive\nMoves this course out of the sidebar.",
		);
		assert.equal(hintText("Archive", undefined, undefined, "   "), "Archive");
	});
});

describe("subtlety round pins (owner 2026-09-25)", () => {
	it("the rest delay is 500ms — tooltips appear on pause, never in passing", () => {
		assert.equal(TOOLTIP_DELAY_MS, 500);
	});
});

describe("unified tooltip CSS contract (dark, light, wrapping, contrast, reduced motion)", () => {
	it("defines shared hairline pill surface for both themes with narrow wrapping and reduced motion", () => {
		const css = fs.readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
		assert.match(css, /\.lh-tooltip-content\s*\{/);
		assert.match(css, /\.light\s+\.lh-tooltip-content\s*\{/);
		assert.match(css, /pointer-events:\s*none;/);
		assert.match(css, /\.lh-tooltip-content\[data-hoverable="true"\]\s*\{\s*pointer-events:\s*auto;/);
		assert.match(css, /overflow-wrap:\s*anywhere;/);
		assert.match(css, /--radix-tooltip-content-available-width,\s*var\(--radix-popper-available-width,/);
		assert.match(css, /max-width:\s*min\(20rem,/);
		const keyRule = css.match(/\.lh-tooltip-key\s*\{[^}]*\}/)?.[0] ?? "";
		assert.ok(keyRule, "missing .lh-tooltip-key rule");
		assert.ok(!keyRule.includes("white-space: nowrap"), "long shortcuts must wrap inside narrow viewports");
		assert.match(keyRule, /overflow-wrap:\s*anywhere;/);
		assert.match(css, /\.lh-tooltip-description\s*\{/);
		assert.match(css, /@media\s*\(prefers-reduced-motion:\s*no-preference\)[\s\S]*lh-tooltip-in/);
		assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.lh-tooltip-content[\s\S]*animation:\s*none;/);
		assert.match(css, /:is\(button, input, select, textarea\)\[data-slot="tooltip-trigger"\]:disabled\s*\{\s*pointer-events:\s*auto;\s*cursor:\s*not-allowed;/);
	});

	it("meets WCAG AA (>= 4.5:1) contrast for label, key, and description across all 11 built-in themes", () => {
		const css = fs.readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
		const darkBlock = css.match(/\.lh-tooltip-content\s*\{([^}]*)\}/)?.[1] ?? "";
		const lightBlock = css.match(/\.light\s+\.lh-tooltip-content\s*\{([^}]*)\}/)?.[1] ?? "";
		const pct = (block: string, token: string) => {
			const m = block.match(new RegExp(`${token}:\\s*color-mix\\(in oklab,[^,]+?(\\d+)%,`));
			assert.ok(m, `missing ${token} color-mix percentage`);
			return Number(m[1]) / 100;
		};
		const toLin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
		const toSrgb = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * (c ** (1 / 2.4)) - 0.055);
		const hex = (r: number, g: number, b: number) =>
			"#" + [r, g, b].map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, "0")).join("");
		const lum = (h: string) => {
			const [r, g, b] = [1, 3, 5].map((i) => toLin(parseInt(h.slice(i, i + 2), 16) / 255)) as [number, number, number];
			return 0.2126 * r + 0.7152 * g + 0.0722 * b;
		};
		const contrast = (a: string, b: string) => {
			const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
			return (l1 + 0.05) / (l2 + 0.05);
		};
		const toOklab = (h: string) => {
			const [r, g, b] = [1, 3, 5].map((i) => toLin(parseInt(h.slice(i, i + 2), 16) / 255)) as [number, number, number];
			const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
			const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
			const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
			return [
				0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
				1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
				0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
			] as const;
		};
		const fromOklab = ([L, a, b]: readonly [number, number, number]) => {
			const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
			const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
			const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
			return hex(
				toSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
				toSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
				toSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
			);
		};
		const mixOk = (a: string, b: string, t: number) => {
			const A = toOklab(a);
			const B = toOklab(b);
			return fromOklab([A[0] * t + B[0] * (1 - t), A[1] * t + B[1] * (1 - t), A[2] * t + B[2] * (1 - t)]);
		};

		const darkBgPct = pct(darkBlock, "--lh-tooltip-bg");
		const darkKeyPct = pct(darkBlock, "--lh-tooltip-key");
		const darkDescPct = pct(darkBlock, "--lh-tooltip-description");
		const lightBgPct = pct(lightBlock, "--lh-tooltip-bg");
		const lightKeyPct = pct(lightBlock, "--lh-tooltip-key");
		const lightDescPct = pct(lightBlock, "--lh-tooltip-description");

		for (const theme of BUILTIN_THEMES) {
			const isDark = theme.mode === "dark";
			const accent = shiftHex(theme.colors.surface, isDark ? 14 : -14);
			const bg = isDark
				? mixOk(accent, theme.colors.surface, darkBgPct)
				: mixOk(theme.colors.surface, "#ffffff", lightBgPct);
			const key = mixOk(theme.colors.text, bg, isDark ? darkKeyPct : lightKeyPct);
			const desc = mixOk(theme.colors.text, bg, isDark ? darkDescPct : lightDescPct);
			assert.ok(contrast(theme.colors.text, bg) >= 4.5, `${theme.name} fg contrast`);
			assert.ok(contrast(key, bg) >= 4.5, `${theme.name} key contrast (${contrast(key, bg).toFixed(2)})`);
			assert.ok(contrast(desc, bg) >= 4.5, `${theme.name} desc contrast (${contrast(desc, bg).toFixed(2)})`);
		}
	});
});

describe("spot-pins: the dev-speak cull (owner copy review at merge)", () => {
	it("the auto-update hint is honest user language — no stream jargon", () => {
		assert.equal(AUTO_UPDATE_HINT, "Check at startup and every 24 hours. Turning this off does not stop updates already in progress or ready to install.");
		assert.ok(!AUTO_UPDATE_HINT.includes("wave"), "no stream vocabulary");
	});
});

describe("Hint — the mechanism (SSR: the tooltip itself stays closed)", () => {
	it("asChild: no wrapper DOM — the control keeps its own testid, classes, and aria-describedby", () => {
		const html = renderToStaticMarkup(
			createElement(Hint, {
				label: "Dictate",
				description: "Starts voice input for the current draft.",
				action: "toggle-dictation",
				children: createElement(
					"button",
					{ "data-testid": "dictation-toggle", className: "the-quiet-chrome", "aria-describedby": "existing-desc" },
					"Dictate",
				),
			}),
		);
		assert.match(html, /^<button/, "the trigger IS the button — nothing wraps it");
		assert.ok(html.includes('data-testid="dictation-toggle"'));
		assert.ok(html.includes("the-quiet-chrome"));
		assert.ok(html.includes('aria-describedby="existing-desc"'), "child aria-describedby survives closed SSR");
		assert.ok(!html.includes("<span"), "no portal content renders while closed");
	});
});