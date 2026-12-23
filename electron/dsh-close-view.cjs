"use strict";

const CLOSE_ACTION_URL = "https://close.invalid/";
const HEX_COLOR = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const PNG_DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;

const FALLBACK_COLORS = Object.freeze({ color: "#141414", symbolColor: "#e5e5e5" });
const DEFAULT_LIGHT_INK = "#1a1a1a";
const DEFAULT_DARK_INK = "#e5e5e5";

function bestTextFor(bg) {
	if (contrastRatio(DEFAULT_DARK_INK, bg) >= 4.5 || contrastRatio(DEFAULT_LIGHT_INK, bg) >= 4.5) {
		return contrastRatio(DEFAULT_DARK_INK, bg) >= contrastRatio(DEFAULT_LIGHT_INK, bg)
			? DEFAULT_DARK_INK
			: DEFAULT_LIGHT_INK;
	}
	return contrastRatio("#ffffff", bg) >= contrastRatio("#000000", bg) ? "#ffffff" : "#000000";
}

function normalizeHex(value, fallback) {
	if (typeof value !== "string") return fallback;
	const trimmed = value.trim();
	const match = HEX_COLOR.exec(trimmed);
	if (!match) return fallback;
	const raw = match[1].toLowerCase();
	if (raw.length === 3) {
		return "#" + raw[0] + raw[0] + raw[1] + raw[1] + raw[2] + raw[2];
	}
	return "#" + raw;
}

function hexToRgb(hex) {
	return [
		parseInt(hex.slice(1, 3), 16),
		parseInt(hex.slice(3, 5), 16),
		parseInt(hex.slice(5, 7), 16),
	];
}

function rgbToHex(rgb) {
	return "#" + rgb.map(channel =>
		Math.max(0, Math.min(255, Math.round(channel))).toString(16).padStart(2, "0"),
	).join("");
}

function mixHex(baseHex, targetHex, amount) {
	const a = hexToRgb(baseHex);
	const b = hexToRgb(targetHex);
	return rgbToHex([
		a[0] + (b[0] - a[0]) * amount,
		a[1] + (b[1] - a[1]) * amount,
		a[2] + (b[2] - a[2]) * amount,
	]);
}

function relativeLuminance(hex) {
	const [r, g, b] = hexToRgb(hex).map(channel => {
		const s = channel / 255;
		return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA, hexB) {
	const lumA = relativeLuminance(hexA);
	const lumB = relativeLuminance(hexB);
	return (Math.max(lumA, lumB) + 0.05) / (Math.min(lumA, lumB) + 0.05);
}

function ensureContrast(candidate, bg, minRatio, fallback) {
	if (contrastRatio(candidate, bg) >= minRatio) return candidate;
	if (fallback && contrastRatio(fallback, bg) >= minRatio) return fallback;
	const preferred = bestTextFor(bg);
	if (contrastRatio(preferred, bg) >= minRatio) return preferred;
	return contrastRatio("#ffffff", bg) >= contrastRatio("#000000", bg) ? "#ffffff" : "#000000";
}

function resolvePalette(colors) {
	const bg = normalizeHex(colors?.color, FALLBACK_COLORS.color);
	const rawFg = normalizeHex(colors?.symbolColor, bestTextFor(bg));
	const fg = ensureContrast(rawFg, bg, 4.5, bestTextFor(bg));
	const isDark = relativeLuminance(bg) < 0.36;

	// Tint surfaces strictly from bg/fg so colored themes stay harmonious.
	// On mid-luminance saturated backgrounds (e.g. #ff0000 with #000000 fg),
	// shifting toward fg shrinks contrast below 4.5:1 — shift away instead.
	const surfaceToward = contrastRatio(fg, mixHex(bg, fg, isDark ? 0.15 : 0.125)) >= 4.5
		? fg
		: (relativeLuminance(fg) > relativeLuminance(bg) ? "#000000" : "#ffffff");
	const surface = mixHex(bg, surfaceToward, isDark ? 0.055 : 0.04);
	const surfaceHover = mixHex(bg, surfaceToward, isDark ? 0.11 : 0.085);
	const surfaceActive = mixHex(bg, surfaceToward, isDark ? 0.15 : 0.125);
	const border = mixHex(bg, fg, isDark ? 0.20 : 0.18);
	const borderStrong = mixHex(bg, fg, isDark ? 0.34 : 0.30);

	// Secondary text stays tinted from the foreground and meets 4.5:1 on both bg and hover surface.
	let muted = mixHex(fg, bg, isDark ? 0.26 : 0.28);
	if (contrastRatio(muted, bg) < 4.5 || contrastRatio(muted, surfaceHover) < 4.5) {
		muted = mixHex(fg, bg, 0.14);
	}
	if (contrastRatio(muted, bg) < 4.5 || contrastRatio(muted, surfaceHover) < 4.5) {
		muted = fg;
	}

	// Primary action ("最小化到托盘") uses inverted chrome polarity like the app's --primary button.
	const primaryBg = fg;
	const primaryFg = ensureContrast(bg, primaryBg, 4.5, bestTextFor(primaryBg));
	const candidateHover = mixHex(primaryBg, bg, 0.10);
	const candidateActive = mixHex(primaryBg, bg, 0.16);
	const primaryHover = contrastRatio(primaryFg, candidateHover) >= 4.5 ? candidateHover : primaryBg;
	const primaryActive = contrastRatio(primaryFg, candidateActive) >= 4.5 ? candidateActive : primaryBg;
	let primaryMuted = mixHex(primaryFg, primaryBg, 0.22);
	if (
		contrastRatio(primaryMuted, primaryBg) < 4.5
		|| contrastRatio(primaryMuted, primaryHover) < 4.5
		|| contrastRatio(primaryMuted, primaryActive) < 4.5
	) {
		primaryMuted = primaryFg;
	}

	// Destructive red matches the app's established destructive pair, degrading cleanly on red themes.
	const rawDanger = isDark ? "#ff7b7b" : "#b91c1c";
	const dangerTint = mixHex(bg, rawDanger, isDark ? 0.11 : 0.07);
	const dangerTintHover = mixHex(bg, rawDanger, isDark ? 0.18 : 0.13);
	const dangerTintActive = mixHex(bg, rawDanger, isDark ? 0.24 : 0.18);
	const dangerUsable = contrastRatio(rawDanger, dangerTint) >= 4.5 && contrastRatio(rawDanger, dangerTintHover) >= 4.5;
	const danger = dangerUsable ? rawDanger : fg;
	const dangerBg = dangerUsable ? dangerTint : surface;
	const dangerBgHover = dangerUsable ? dangerTintHover : surfaceHover;
	const dangerBgActive = dangerUsable ? dangerTintActive : surfaceActive;
	const dangerBorder = dangerUsable ? mixHex(bg, rawDanger, isDark ? 0.42 : 0.36) : borderStrong;
	const dangerBorderHover = dangerUsable ? mixHex(bg, rawDanger, isDark ? 0.62 : 0.56) : fg;
	let dangerMuted = dangerUsable ? mixHex(fg, bg, isDark ? 0.22 : 0.24) : muted;
	if (contrastRatio(dangerMuted, dangerBg) < 4.5 || contrastRatio(dangerMuted, dangerBgHover) < 4.5) {
		dangerMuted = dangerUsable ? ensureContrast(fg, dangerBgHover, 4.5, danger) : fg;
	}

	// Warning banner for preference read failure uses full thin border + soft tint (no side bar).
	const rawWarn = isDark ? "#f6c15c" : "#8a4b00";
	const warnTint = mixHex(bg, rawWarn, isDark ? 0.11 : 0.08);
	const warnUsable = contrastRatio(rawWarn, warnTint) >= 4.5;
	const warn = warnUsable ? rawWarn : fg;
	const warnBg = warnUsable ? warnTint : surface;
	const warnBorder = warnUsable ? mixHex(bg, rawWarn, isDark ? 0.38 : 0.32) : borderStrong;

	return {
		colorScheme: isDark ? "dark" : "light",
		bg,
		fg,
		surface,
		surfaceHover,
		surfaceActive,
		border,
		borderStrong,
		muted,
		primaryBg,
		primaryFg,
		primaryHover,
		primaryActive,
		primaryMuted,
		danger,
		dangerBg,
		dangerBgHover,
		dangerBgActive,
		dangerBorder,
		dangerBorderHover,
		dangerMuted,
		warn,
		warnBg,
		warnBorder,
		focus: fg,
	};
}

function sanitizeLogo(logo) {
	if (typeof logo !== "string") return null;
	return PNG_DATA_URL.test(logo) ? logo : null;
}

function closeSize({ ask = true, readWarning = false } = {}) {
	if (ask) {
		return { width: 440, height: readWarning ? 310 : 262 };
	}
	return { width: 440, height: readWarning ? 208 : 160 };
}

const ICON_TRAY = `<svg class="icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.75v8.5"/><path d="M6.5 9.25 10 12.75l3.5-3.5"/><path d="M3.75 13.75v1a1.5 1.5 0 0 0 1.5 1.5h9.5a1.5 1.5 0 0 0 1.5-1.5v-1"/></svg>`;
const ICON_EXIT = `<svg class="icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.25v6"/><path d="M6.2 5.65a5.5 5.5 0 1 0 7.6 0"/></svg>`;
const ICON_WARN = `<svg class="warn-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M8 5v3.5"/><path d="M8 11h.01"/></svg>`;

function closeHTML({ colors, ask = true, readWarning = false, logo } = {}) {
	const p = resolvePalette(colors);
	const isAsk = Boolean(ask);
	const hasWarning = Boolean(readWarning);
	const safeLogo = sanitizeLogo(logo);
	const title = isAsk ? "关闭主窗口后要做什么？" : "彻底退出？";
	const logoHtml = safeLogo
		? `<img class="mark" src="${safeLogo}" alt="" width="24" height="24" decoding="sync" draggable="false">`
		: "";
	const warningHtml = hasWarning
		? `<div class="warning" role="alert">${ICON_WARN}<span>无法读取关闭设置，本次请重新选择。</span></div>`
		: "";

	const askCss = isAsk ? `
.choices {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.choice {
  appearance: none;
  width: 100%;
  min-block-size: 56px;
  margin: 0;
  padding: 10px 12px;
  display: flex;
  align-items: center;
  gap: 12px;
  border-radius: 9px;
  border: 1px solid transparent;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.choice-icon {
  width: 30px;
  height: 30px;
  flex: 0 0 30px;
  display: grid;
  place-items: center;
  border-radius: 7px;
}
.choice-copy {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.choice-title {
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.3;
  overflow-wrap: anywhere;
}
.choice-desc {
  font-size: 12px;
  line-height: 1.38;
  overflow-wrap: anywhere;
}
.choice-primary {
  background: var(--primary-bg);
  color: var(--primary-fg);
  border-color: var(--primary-bg);
}
.choice-primary .choice-icon {
  background: color-mix(in srgb, var(--primary-fg) 12%, transparent);
}
.choice-primary .choice-desc {
  color: var(--primary-muted);
}
.choice-primary:hover {
  background: var(--primary-hover);
  border-color: var(--primary-hover);
}
.choice-primary:active {
  background: var(--primary-active);
  border-color: var(--primary-active);
}
.choice-danger {
  background: var(--danger-bg);
  color: var(--danger);
  border-color: var(--danger-border);
}
.choice-danger .choice-icon {
  background: color-mix(in srgb, var(--danger) 12%, transparent);
}
.choice-danger .choice-desc {
  color: var(--danger-muted);
}
.choice-danger:hover {
  background: var(--danger-bg-hover);
  border-color: var(--danger-border-hover);
}
.choice-danger:active {
  background: var(--danger-bg-active);
  border-color: var(--danger-border-hover);
}
.footer-ask {
  justify-content: space-between;
  margin-top: 16px;
}
.remember {
  min-block-size: 28px;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 2px 4px 2px 0;
  font-size: 12.5px;
  line-height: 1.4;
  color: var(--muted);
  cursor: pointer;
}
.remember:hover {
  color: var(--fg);
}
.remember input[type="checkbox"] {
  width: 15px;
  height: 15px;
  margin: 0;
  flex: 0 0 15px;
  accent-color: var(--fg);
  cursor: pointer;
}` : `
.exit-desc {
  margin: 0 0 18px;
  font-size: 13px;
  line-height: 1.55;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.footer-exit {
  justify-content: flex-end;
  margin-top: 4px;
}
.btn-danger {
  background: var(--danger-bg);
  color: var(--danger);
  border-color: var(--danger-border);
}
.btn-danger:hover {
  background: var(--danger-bg-hover);
  border-color: var(--danger-border-hover);
}
.btn-danger:active {
  background: var(--danger-bg-active);
}`;
	const focusSelector = isAsk
		? "button:focus-visible,\n.remember input[type=\"checkbox\"]:focus-visible"
		: "button:focus,\nbutton:focus-visible";
	const transitionSelector = isAsk ? ".choice, .btn, .remember" : ".btn";

	// DOM order matches visual order and enforces safe implicit form submission:
	// first submit button + autofocus is "tray" when asking, "cancel" when exiting.
	const bodyHtml = isAsk
		? `${warningHtml}
<div class="choices">
  <button type="submit" name="action" value="tray" class="choice choice-primary" autofocus>
    <span class="choice-icon">${ICON_TRAY}</span>
    <span class="choice-copy">
      <span class="choice-title">最小化到托盘</span>
      <span class="choice-desc">任务继续运行，可从系统托盘恢复窗口</span>
    </span>
  </button>
  <button type="submit" name="action" value="exit" class="choice choice-danger">
    <span class="choice-icon">${ICON_EXIT}</span>
    <span class="choice-copy">
      <span class="choice-title">彻底退出</span>
      <span class="choice-desc">正在执行的任务可能会中断</span>
    </span>
  </button>
</div>
<div class="footer footer-ask">
  <label class="remember" for="remember">
    <input type="checkbox" id="remember" name="remember" value="1">
    <span>记住我的选择</span>
  </label>
  <button type="submit" name="action" value="cancel" class="btn btn-cancel">取消</button>
</div>`
		: `${warningHtml}
<p class="exit-desc">正在执行的任务可能会中断。</p>
<div class="footer footer-exit">
  <button type="submit" name="action" value="cancel" class="btn btn-cancel" autofocus>取消</button>
  <button type="submit" name="action" value="exit" class="btn btn-danger">${ICON_EXIT}<span>彻底退出</span></button>
</div>`;

	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action https://close.invalid/">
<title>${title}</title>
<style>
:root {
  color-scheme: ${p.colorScheme};
  --bg: ${p.bg};
  --fg: ${p.fg};
  --surface: ${p.surface};
  --surface-hover: ${p.surfaceHover};
  --surface-active: ${p.surfaceActive};
  --border: ${p.border};
  --border-strong: ${p.borderStrong};
  --muted: ${p.muted};
  --primary-bg: ${p.primaryBg};
  --primary-fg: ${p.primaryFg};
  --primary-hover: ${p.primaryHover};
  --primary-active: ${p.primaryActive};
  --primary-muted: ${p.primaryMuted};
  --danger: ${p.danger};
  --danger-bg: ${p.dangerBg};
  --danger-bg-hover: ${p.dangerBgHover};
  --danger-bg-active: ${p.dangerBgActive};
  --danger-border: ${p.dangerBorder};
  --danger-border-hover: ${p.dangerBorderHover};
  --danger-muted: ${p.dangerMuted};
  --warn: ${p.warn};
  --warn-bg: ${p.warnBg};
  --warn-border: ${p.warnBorder};
  --focus: ${p.focus};
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  background: var(--bg);
  color: var(--fg);
  font: 400 13px/1.5 "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
  -webkit-font-smoothing: antialiased;
  user-select: none;
}
body {
  display: flex;
  flex-direction: column;
  justify-content: center;
}
main {
  padding: 18px 22px;
}
form {
  margin: 0;
  display: flex;
  flex-direction: column;
}
.header {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
}
.mark {
  display: block;
  width: 24px;
  height: 24px;
  flex: 0 0 24px;
  object-fit: contain;
}
h1 {
  margin: 0;
  min-width: 0;
  font-size: 15.5px;
  font-weight: 600;
  line-height: 1.35;
  letter-spacing: -0.01em;
  color: var(--fg);
  text-wrap: balance;
  overflow-wrap: anywhere;
}
.warning {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 12px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--warn-border);
  background: var(--warn-bg);
  color: var(--warn);
  font-size: 12px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.warn-icon {
  width: 15px;
  height: 15px;
  flex: 0 0 15px;
  margin-top: 1px;
}
.icon {
  width: 16px;
  height: 16px;
  flex: 0 0 16px;
}${askCss}
.footer {
  display: flex;
  align-items: center;
  gap: 10px;
}
.btn {
  appearance: none;
  min-block-size: 32px;
  min-inline-size: 72px;
  padding: 6px 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-radius: 7px;
  border: 1px solid var(--border);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.3;
  cursor: pointer;
  white-space: nowrap;
}
.btn-cancel {
  background: var(--surface);
  color: var(--fg);
  border-color: var(--border);
}
.btn-cancel:hover {
  background: var(--surface-hover);
  border-color: var(--border-strong);
}
.btn-cancel:active {
  background: var(--surface-active);
}
${focusSelector} {
  outline: 2px solid var(--focus);
  outline-offset: 2px;
}
@media (prefers-reduced-motion: no-preference) {
  ${transitionSelector} {
    transition: background-color 110ms ease, border-color 110ms ease, color 110ms ease;
  }
}
@media (forced-colors: active) {
  .choice, .btn, .warning { border-color: ButtonText; }
  ${focusSelector} { outline: 2px solid Highlight; }
}
</style>
</head>
<body>
<main aria-labelledby="close-title">
<form method="get" action="${CLOSE_ACTION_URL}">
  <div class="header">${logoHtml}<h1 id="close-title">${title}</h1></div>
  ${bodyHtml}
</form>
</main>
</body>
</html>`;
}

module.exports = { CLOSE_ACTION_URL, closeSize, closeHTML };
