/** Literal, case-insensitive session Find (owner, 2026-10-13). The DOM seam
 * supplies only displayed text; no transcript/Markdown/TeX indexing lives here. */
export interface SessionTextMatch {
	start: number;
	end: number;
}

function literalMatches(text: string, query: string): SessionTextMatch[] {
	// Escape the user's string, never expose regex semantics. Use the regex's
	// Unicode case matching instead of lowercasing and changing offsets (İ).
	const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pattern = new RegExp(literal, "giu");
	return Array.from(text.matchAll(pattern), (m) => ({ start: m.index, end: m.index + m[0].length }));
}

let graphemes: Intl.Segmenter | undefined;

export function findSessionTextMatches(text: string, query: string): SessionTextMatch[] {
	if (!query) return [];
	if (typeof Intl.Segmenter !== "function") return literalMatches(text, query);

	// Use canonical decomposition before case matching. J + caron and ǰ
	// would still differ if their case-sensitive NFC forms were compared.
	const decomposed = text.normalize("NFD");
	const matches = literalMatches(decomposed, query.normalize("NFD"));
	if (!matches.length || (decomposed === text && text.normalize("NFC") === text)) return matches;

	// Remember only the clusters with canonically different representations.
	// A glyph's decomposition must not create a match for just its base
	// letter (e.g. "Cafe" inside "Café") or a partial DOM highlight.
	const spans: Array<SessionTextMatch & { sourceEnd: number }> = [];
	let start = 0;
	for (const { index, segment } of (graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" })).segment(text)) {
		const canonical = segment.normalize("NFD");
		const end = start + canonical.length;
		if (canonical !== segment || canonical !== segment.normalize("NFC")) {
			spans.push({ start, end, sourceEnd: index + segment.length });
		}
		start = end;
	}

	// Regex matches are in ascending order. Carry the most recent offset
	// difference forward and decline boundaries within a decomposed glyph.
	let next = 0, delta = 0;
	const originalBoundary = (offset: number): number | undefined => {
		let span = spans[next];
		while (span && span.end <= offset) {
			delta = span.sourceEnd - span.end;
			span = spans[++next];
		}
		return span && span.start < offset ? undefined : offset + delta;
	};
	const original: SessionTextMatch[] = [];
	for (const match of matches) {
		const from = originalBoundary(match.start);
		const to = originalBoundary(match.end);
		if (from !== undefined && to !== undefined) original.push({ start: from, end: to });
	}
	return original;
}

export function stepSessionMatch(index: number, count: number, direction: 1 | -1): number {
	if (!count) return -1;
	return ((index + direction) % count + count) % count;
}
