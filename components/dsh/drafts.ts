import { CONFIDENCE_STOPS, type QuestionDraft } from "@/src/core";

// DSH separately serializes a window-local copy of the text, confidence
// and stable shuffled indices. No audio, images, grades or cloud persistence.
// The key includes the native message and call occurrence, not just a tool id.
const available = () => process.env.LH_RELEASE_PREFIX === "dsh-" && typeof window !== "undefined";

// Unsent composer text is local to this window and course. Keep a reference
// so a late acceptance can clear the detached draft, but copy only its text
// on return. No attachment bytes or auto-submit state follow a navigation.
const parked = new Map<string, { current: string }>();
export function composerText(course: string) {
	return available() ? parked.get(course)?.current ?? "" : "";
}
export function parkComposer(course: string, draft: { current: string }) {
	if (!available()) return;
	parked.delete(course);
	if (draft.current) parked.set(course, draft);
	if (parked.size > 32) parked.delete(parked.keys().next().value!);
}

const slot = (course: string) => "lh.dsh.answer." + course;
export function restoreDraft(course: string, key: string): QuestionDraft | undefined {
	if (!available()) return;
	try {
		const data = JSON.parse(window.sessionStorage.getItem(slot(course)) ?? "null");
		if (!data || data.key !== key) return;
		const { readingThinking, form: f } = data;
		if (readingThinking !== undefined && typeof readingThinking !== "string") return;
		if (!f) return { readingThinking };
		const { selected, otherSelected, dontKnow, thinking, text, other, confidenceIndex } = f;
		if (![thinking, text, other].every(v => typeof v === "string") ||
			typeof dontKnow !== "boolean" || typeof otherSelected !== "boolean" ||
			!Number.isInteger(confidenceIndex) || CONFIDENCE_STOPS[confidenceIndex] === undefined ||
			!Array.isArray(selected) || !selected.every(i => Number.isSafeInteger(i) && i >= 0)) return;
		return { readingThinking, form: { selection: { selected: new Set<number>(selected), otherSelected, dontKnow },
			thinking, text, other, confidenceIndex } };
	} catch { return; }
}
export function rememberDraft(course: string, key: string, draft?: QuestionDraft) {
	if (!available()) return;
	try {
		if (!draft) {
			if (JSON.parse(window.sessionStorage.getItem(slot(course)) ?? "null")?.key === key) window.sessionStorage.removeItem(slot(course));
			return;
		}
		const { form, readingThinking } = draft;
		window.sessionStorage.setItem(slot(course), JSON.stringify({ key, readingThinking,
			form: form && { ...form.selection, selected: [...form.selection.selected], other: form.other,
				thinking: form.thinking, text: form.text, confidenceIndex: form.confidenceIndex } }));
	} catch { /* In-memory answers continue to work if browser storage is unavailable. */ }
}
