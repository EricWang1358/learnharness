import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workspace = readFileSync("app/dsh-workspace.css", "utf8");
const settings = readFileSync("app/dsh-settings.css", "utf8");

function palette(css: string, selector: string) {
	const rule = css.split(selector + " {")[1]?.split("}")[0];
	assert.ok(rule, selector);
	const tokens = new Map([...rule.matchAll(/--([\w-]+):\s*#([\da-f]+)\s*;/gi)].map(([, key, hex]) => [key, hex]));
	return (name: string) => {
		const hex = tokens.get(name);
		assert.ok(hex, `Missing --${name} on ${selector}`);
		return hex;
	};
}

function luminance(hex: string) {
	assert.match(hex, /^(?:[\da-f]{3}|[\da-f]{6})$/i);
	const full = hex.length === 3 ? hex.replace(/./g, "$&$&") : hex;
	function channel(i: number) {
		const x = parseInt(full.slice(i, i + 2), 16) / 255;
		return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
	}
	return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}

// Disabled controls also carry information, such as the current export format.
// Keep the same internal readability target as other small labels.
for (const dark of [false, true]) {
	test(`Main ${dark ? "dark" : "light"} control inks stay readable on their interactive surfaces`, () => {
		const ds = palette(workspace, dark ? ".dark[data-dsh-desktop], [data-dsh-desktop] .dark" : "[data-dsh-desktop]");
		const panel = palette(settings, dark ? ".dark .dsh-frame, .dark .dsh-panel" : ".dsh-frame, .dsh-panel");
		function check(ink: string, surface: string) {
			const a = luminance(ink), b = luminance(surface);
			const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
			assert.ok(ratio >= 4.5, `#${ink} on #${surface} = ${ratio.toFixed(2)}`);
		}
		for (const surface of ["ds-surface", "ds-side", "ds-hover"]) {
			for (const ink of ["ds-ink", "ds-muted", "ds-warn", "ds-active"]) check(ds(ink), ds(surface));
		}
		check(ds("ds-ink"), ds("ds-chosen"));
		for (const surface of ["surface", "selected"]) {
			for (const ink of ["ink", "quiet", "warn"]) check(panel(ink), panel(surface));
		}
	});
}

test("Main disabled fields, captions and placeholder text use opaque theme colors", () => {
	for (const [css, token] of [[workspace, "ds-muted"], [settings, "quiet"]] as const) {
		const rules = css.replaceAll('"', "").replace(/\s/g, "");
		assert.ok(rules.includes(`:is(:disabled,[aria-disabled=true]){color:var(--${token});opacity:1;`));
		assert.ok(rules.includes(`::placeholder{color:var(--${token});`));
	}
	assert.match(settings, /\.dsh-editor [^{]*::placeholder\s*\{\s*color:\s*var\(--quiet\)/);
});
