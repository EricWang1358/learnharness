"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Treat feed copy as optional plain text, never HTML, Markdown, or navigation.
// Do not pass unrecognized metadata to the renderer or reject an update over copy.
const stable = version => typeof version === "string" && /^\d{1,10}\.\d{1,10}\.\d{1,10}$/.test(version);
function readHighlights(value, version) {
	if (!stable(version) || value?.version !== version) return;
	function lines(input, max) {
		if (!Array.isArray(input) || !input.length || input.length > 3) return;
		const result = [];
		for (const line of input) {
			if (typeof line !== "string" || line.length > max || !line.trim() ||
				/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069<>]/u.test(line) || /(?:https?:\/\/|www\.)/i.test(line)) return;
			result.push(line.trim());
		}
		if (new Set(result).size === result.length) return result;
	}
	const zh = lines(value.zh, 32);
	const en = lines(value.en, 96);
	if (zh && en && zh.length === en.length) return { version, zh, en };
}

// The web origin changes on every launch. Claim once in the Release profile
// when the first trusted window mounts, including on a fresh install (silent).
function takeHighlights(profile, highlights, upgraded) {
	if (!stable(highlights?.version)) return null;
	try {
		const file = path.join(profile, ".seen-release-" + highlights.version);
		fs.writeFileSync(file, "", { flag: "wx", mode: 0o600 });
		return upgraded ? highlights : null;
	} catch {
		// Includes an existing receipt and a read-only profile. Never block startup.
		return null;
	}
}

module.exports = { readHighlights, takeHighlights };
