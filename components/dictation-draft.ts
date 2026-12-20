import type { DictationControls } from "@/src/core";

type Append = (draft: string) => string;

// A controlled field may still be editing a native IME composition when
// transcription finishes. The formatted text alone cannot identify a voice
// append (it can remove trailing whitespace, or use no delimiter at all).
// Associate the edit with one element and consume it on the next value echo.
const expected = new WeakMap<HTMLElement, { from: string; to: string; apply: Append }>();

export function appendDictation(current: string, final: string, separator?: DictationControls["separator"], field?: HTMLElement | null) {
	const apply = (draft: string) => !draft || separator === "none" ? draft + final
		: draft.trimEnd() + (separator === "newline" ? "\n" : " ") + final;
	const to = apply(current);
	if (field && to !== current) {
		const prior = expected.get(field);
		expected.set(field, prior?.to === current
			? { from: prior.from, to, apply: draft => apply(prior.apply(draft)) }
			: { from: current, to, apply });
	}
	return to;
}

export function takeDictationAppend(field: HTMLElement, from: string, to: string): Append | undefined {
	const edit = expected.get(field);
	if (!edit) return;
	expected.delete(field);
	return edit.from === from && edit.to === to ? edit.apply : undefined;
}
