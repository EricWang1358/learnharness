/** Three-way line merge for a shared note. Edits are compared against the
 * same snapshot, never against a generated copy in the transcript. */
export interface NoteEdit { start: number; end: number; lines: string[] }
export type NoteMerge = { ok: true; text: string } | { ok: false; theirs: NoteEdit[]; ours: NoteEdit[] };
const linesOf = (s: string) => s.replaceAll("\r\n", "\n").split("\n");

function edits(base: string[], next: string[]): NoteEdit[] {
	let p = 0, a = base.length, b = next.length;
	while (p < a && p < b && base[p] === next[p]) p++;
	while (p < a && p < b && base[a - 1] === next[b - 1]) { a--; b--; }
	if (p === a && p === b) return [];
	// Bound memory and work even for a paste containing thousands of lines.
	// Large rewrites become one conservative change, never a blind overwrite.
	if (p === a || p === b || (a - p) * (b - p) > 2_000_000)
		return [{ start: p, end: a, lines: next.slice(p, b) }];
	const rows: Uint32Array[] = Array.from({ length: a - p + 1 }, () => new Uint32Array(b - p + 1));
	for (let i = a - 1; i >= p; i--) {
		const row = rows[i - p]!, below = rows[i - p + 1]!;
		for (let j = b - 1; j >= p; j--) {
			const k = j - p;
			row[k] = base[i] === next[j] ? below[k + 1]! + 1 : Math.max(below[k]!, row[k + 1]!);
		}
	}
	const result: NoteEdit[] = [];
	let i = p, j = p;
	while (i < a || j < b) {
		if (i < a && j < b && base[i] === next[j]) { i++; j++; continue; }
		const start = i, from = j;
		do {
			if (j === b || (i < a && rows[i - p + 1]![j - p]! >= rows[i - p]![j - p + 1]!)) i++;
			else j++;
		} while ((i < a || j < b) && !(i < a && j < b && base[i] === next[j]));
		result.push({ start, end: i, lines: next.slice(from, j) });
	}
	return result;
}
export function mergeNote(base: string, disk: string, incoming: string): NoteMerge {
	if (base === disk) return { ok: true, text: incoming };
	if (incoming === base || incoming === disk) return { ok: true, text: disk };
	const original = linesOf(base);
	const theirs = edits(original, linesOf(disk)), ours = edits(original, linesOf(incoming));
	const all = [...theirs];
	next: for (const edit of ours) {
		for (const old of theirs) {
			if (edit.start === old.start && edit.end === old.end && JSON.stringify(edit.lines) === JSON.stringify(old.lines)) continue next;
			const bothInsert = edit.start === old.start && edit.start === edit.end && old.start === old.end;
			if (bothInsert || (edit.start < old.end && old.start < edit.end)) return { ok: false, theirs, ours };
		}
		all.push(edit);
	}
	const output: string[] = [];
	let cursor = 0;
	for (const edit of all.sort((a,b) => a.start - b.start || a.end - b.end)) {
		for (; cursor < edit.start; cursor++) output.push(original[cursor]!);
		for (const line of edit.lines) output.push(line);
		cursor = edit.end;
	}
	for (; cursor < original.length; cursor++) output.push(original[cursor]!);
	return { ok: true, text: output.join(disk.includes("\r\n") ? "\r\n" : "\n") };
}
