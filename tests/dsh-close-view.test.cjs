"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { CLOSE_ACTION_URL, closeSize, closeHTML } = require("../electron/dsh-close-view.cjs");

const TINY_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

function parseVar(html, name) {
	const match = new RegExp(`--${name}:\\s*([^;]+);`).exec(html);
	assert.ok(match, `missing CSS variable --${name}`);
	return match[1].trim();
}

function luminance(hex) {
	const full = hex.length === 4
		? hex.slice(1).split("").map(c => c + c).join("")
		: hex.slice(1);
	return [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
		const c = parseInt(full.slice(i * 2, i * 2 + 2), 16) / 255;
		return sum + weight * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
	}, 0);
}

function contrast(a, b) {
	const la = luminance(a);
	const lb = luminance(b);
	return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function submitValues(html) {
	return [...html.matchAll(/<button\b[^>]*name="action"[^>]*value="([^"]+)"[^>]*>/g)].map(match => match[1]);
}

function autofocusValue(html) {
	const match = /<button\b[^>]*name="action"[^>]*value="([^"]+)"[^>]*\bautofocus\b/.exec(html)
		|| /<button\b[^>]*\bautofocus\b[^>]*name="action"[^>]*value="([^"]+)"/.exec(html);
	return match ? match[1] : null;
}

test("contract constants, CSP, and script-free isolation", () => {
	assert.equal(CLOSE_ACTION_URL, "https://close.invalid/");
	const html = closeHTML({ colors: { color: "#141414", symbolColor: "#e5e5e5" }, ask: true, readWarning: false, logo: TINY_PNG });
	assert.match(html, /^<!doctype html>\s*<html lang="zh-CN">/i);
	assert.match(html, /content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action https:\/\/close\.invalid\/"/);
	assert.match(html, /<form method="get" action="https:\/\/close\.invalid\/">/);
	assert.doesNotMatch(html, /<script\b|\bon[a-z]+\s*=|url\(|<iframe\b|role="dialog"|aria-modal/i);
	assert.match(html, /<main aria-labelledby="close-title">/);
	assert.equal((html.match(/<h1\b/g) || []).length, 1);
	assert.match(html, /<img class="mark" src="data:image\/png;base64,/);
	assert.match(html, /alt=""/);
	assert.doesNotMatch(html, /https?:\/\/(?!close\.invalid\/)/i);
});

test("ask mode highlights tray, keeps safe default keyboard, and leaves remember unchecked", () => {
	const html = closeHTML({ colors: { color: "#141414", symbolColor: "#e5e5e5" }, ask: true, readWarning: false });
	assert.deepEqual(submitValues(html), ["tray", "exit", "cancel"]);
	assert.equal(autofocusValue(html), "tray");
	assert.match(html, /最小化到托盘/);
	assert.match(html, /任务继续运行，可从系统托盘恢复窗口/);
	assert.match(html, /彻底退出/);
	assert.match(html, /正在执行的任务可能会中断/);
	assert.match(html, /<input type="checkbox" id="remember" name="remember" value="1">/);
	assert.doesNotMatch(html, /name="remember"[^>]*\bchecked\b/i);
	assert.match(html, /<label class="remember" for="remember">/);
	assert.doesNotMatch(html, /无法读取关闭设置/);
	assert.doesNotMatch(html, /<img\b/);
	assert.deepEqual(closeSize({ ask: true, readWarning: false }), { width: 440, height: 262 });
});

test("ask mode renders accessible read warning when preference read fails", () => {
	const html = closeHTML({ colors: { color: "#faf9f5", symbolColor: "#1a1a1a" }, ask: true, readWarning: true, logo: TINY_PNG });
	assert.match(html, /role="alert"[^>]*>.*无法读取关闭设置，本次请重新选择。/s);
	assert.equal(autofocusValue(html), "tray");
	assert.deepEqual(closeSize({ ask: true, readWarning: true }), { width: 440, height: 310 });
});

test("exit-only mode omits remember checkbox and focuses cancel first", () => {
	const html = closeHTML({ colors: { color: "#eff1f5", symbolColor: "#1a1a1a" }, ask: false, readWarning: false, logo: TINY_PNG });
	assert.deepEqual(submitValues(html), ["cancel", "exit"]);
	assert.equal(autofocusValue(html), "cancel");
	assert.doesNotMatch(html, /type="checkbox"|记住我的选择|name="remember"/);
	assert.match(html, /正在执行的任务可能会中断。/);
	assert.match(html, /button:focus,\s*button:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus\);/s);
	assert.match(html, /彻底退出/);
	assert.deepEqual(closeSize({ ask: false, readWarning: false }), { width: 440, height: 160 });
	assert.deepEqual(closeSize({ ask: false, readWarning: true }), { width: 440, height: 208 });
});

test("sanitizes invalid HEX colors and untrusted logo URLs", () => {
	const html = closeHTML({
		colors: { color: "red; background:url(https://evil.example)", symbolColor: "\"><script>alert(1)</script>" },
		ask: true,
		readWarning: false,
		logo: "https://evil.example/logo.png\" onerror=\"alert(1)",
	});
	assert.equal(parseVar(html, "bg"), "#141414");
	assert.equal(parseVar(html, "fg"), "#e5e5e5");
	assert.doesNotMatch(html, /evil\.example|onerror|alert\(1\)|<script/i);
	assert.doesNotMatch(html, /<img\b/);

	const svgLogo = closeHTML({
		colors: { color: "#141414", symbolColor: "#e5e5e5" },
		ask: false,
		logo: "data:image/svg+xml;base64,PHN2Zz4=",
	});
	assert.doesNotMatch(svgLogo, /<img\b/);
});

test("maintains >=4.5:1 contrast across standard and edge HEX palettes", () => {
	const palettes = [
		{ color: "#141414", symbolColor: "#e5e5e5" },
		{ color: "#faf9f5", symbolColor: "#1a1a1a" },
		{ color: "#eff1f5", symbolColor: "#1a1a1a" },
		{ color: "#000", symbolColor: "#fff" },
		{ color: "#fff", symbolColor: "#000" },
		{ color: "#ff0000", symbolColor: "#ffffff" },
		{ color: "#0000ff", symbolColor: "#ffffff" },
		{ color: "#ffff00", symbolColor: "#000000" },
		{ color: "#777777", symbolColor: "#1a1a1a" },
		{ color: "#808080", symbolColor: "#808080" },
		{ color: "#151515", symbolColor: "#161616" },
		{ color: "#f2f0e8", symbolColor: "#e5e5e5" },
		{ color: "#303446", symbolColor: "#e5e5e5" },
	];
	for (const colors of palettes) {
		for (const ask of [true, false]) {
			const html = closeHTML({ colors, ask, readWarning: true, logo: TINY_PNG });
			const bg = parseVar(html, "bg");
			const fg = parseVar(html, "fg");
			const muted = parseVar(html, "muted");
			const surfaceHover = parseVar(html, "surface-hover");
			const primaryBg = parseVar(html, "primary-bg");
			const primaryFg = parseVar(html, "primary-fg");
			const primaryHover = parseVar(html, "primary-hover");
			const primaryActive = parseVar(html, "primary-active");
			const primaryMuted = parseVar(html, "primary-muted");
			const danger = parseVar(html, "danger");
			const dangerBg = parseVar(html, "danger-bg");
			const dangerBgHover = parseVar(html, "danger-bg-hover");
			const warn = parseVar(html, "warn");
			const warnBg = parseVar(html, "warn-bg");

			const label = `${colors.color}/${colors.symbolColor} ask=${ask}`;
			assert.ok(contrast(fg, bg) >= 4.5, `${label} fg/bg ${contrast(fg, bg).toFixed(2)}`);
			assert.ok(contrast(muted, bg) >= 4.5, `${label} muted/bg ${contrast(muted, bg).toFixed(2)}`);
			assert.ok(contrast(muted, surfaceHover) >= 4.5, `${label} muted/hover ${contrast(muted, surfaceHover).toFixed(2)}`);
			assert.ok(contrast(primaryFg, primaryBg) >= 4.5, `${label} primary ${contrast(primaryFg, primaryBg).toFixed(2)}`);
			assert.ok(contrast(primaryFg, primaryHover) >= 4.5, `${label} primaryHover ${contrast(primaryFg, primaryHover).toFixed(2)}`);
			assert.ok(contrast(primaryFg, primaryActive) >= 4.5, `${label} primaryActive ${contrast(primaryFg, primaryActive).toFixed(2)}`);
			assert.ok(contrast(primaryMuted, primaryBg) >= 4.5, `${label} primaryMuted ${contrast(primaryMuted, primaryBg).toFixed(2)}`);
			assert.ok(contrast(primaryMuted, primaryHover) >= 4.5, `${label} primaryMutedHover ${contrast(primaryMuted, primaryHover).toFixed(2)}`);
			assert.ok(contrast(primaryMuted, primaryActive) >= 4.5, `${label} primaryMutedActive ${contrast(primaryMuted, primaryActive).toFixed(2)}`);
			assert.ok(contrast(danger, dangerBg) >= 4.5, `${label} danger ${contrast(danger, dangerBg).toFixed(2)}`);
			assert.ok(contrast(danger, dangerBgHover) >= 4.5, `${label} dangerHover ${contrast(danger, dangerBgHover).toFixed(2)}`);
			assert.ok(contrast(warn, warnBg) >= 4.5, `${label} warn ${contrast(warn, warnBg).toFixed(2)}`);
		}
	}
});

test("defends against long text overflow and keeps keyboard/forced-colors affordances", () => {
	const html = closeHTML({ colors: { color: "#141414", symbolColor: "#e5e5e5" }, ask: true, readWarning: true });
	assert.match(html, /overflow-wrap:\s*anywhere/);
	assert.match(html, /text-wrap:\s*balance/);
	assert.match(html, /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus\);[^}]*outline-offset:\s*2px;/s);
	assert.match(html, /@media\s*\(prefers-reduced-motion:\s*no-preference\)/);
	assert.match(html, /@media\s*\(forced-colors:\s*active\)/);
	assert.doesNotMatch(html, /flex-direction:\s*row-reverse|flex-flow:[^;]*reverse|\border:\s*-?\d/i);
});
