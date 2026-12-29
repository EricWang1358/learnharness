import { CONFIDENCE_STOPS, DEFAULT_CONFIDENCE_INDEX, parseQuestionInput, questionContext, questionDisplayOptions, toolQuestionKind,
	pendingQuestionOf, type LhMessage, type PendingQuestion, type QuestionDraft, type QuestionFormDraft } from "@/src/core";

// DSH separately serializes a window-local copy of the text, confidence
// and stable shuffled indices. No audio, images, grades or cloud persistence.
// A separate binding verifies the message, occurrence and displayed exercise.
export const desktopDraftsAvailable = () => process.env.LH_RELEASE_PREFIX === "dsh-" && typeof window !== "undefined";

// Unsent composer text is local to this window and course. Keep a reference
// so a late acceptance can clear the detached draft, but copy only its text
// on return. No attachment bytes or auto-submit state follow a navigation.
const parked = new Map<string, { current: string }>();
export function composerText(course: string) {
	return desktopDraftsAvailable() ? parked.get(course)?.current ?? "" : "";
}
export function parkComposer(course: string, draft: { current: string }) {
	if (!desktopDraftsAvailable()) return;
	parked.delete(course);
	if (draft.current) parked.set(course, draft);
	if (parked.size > 32) parked.delete(parked.keys().next().value!);
}

// Keep the v1 form and occurrence key for older clients. The optional card
// describes only what was displayed. Never persist grading data, solutions,
// clipboard bytes or arbitrary native tool arguments in the browser.
const slot = (course: string) => "lh.dsh.answer." + course;
// A v1 client only knows the latest slot. Before changing its owner, park
// the previous bytes under the exact occurrence for this window and course.
const displaced = (course: string, key: string) => "lh.dsh.displaced." + JSON.stringify([course, key]);
function owner(raw: string | null): string | undefined {
	if (raw === null) return;
	try {
		const key = JSON.parse(raw)?.key;
		return typeof key === "string" ? key : undefined;
	} catch { return; }
}
type Choice = { label: string; value: string; description?: string };
type Card = {
	message: string; part: number; call: string; tool: string;
	question: string; context?: string; type?: string; multi: boolean; options: Choice[];
};
export type DraftReview = {
	prior: QuestionDraft;
	previous?: Card;
	current: Card;
	damaged: boolean;
	invalidPicks: boolean;
	proposal?: number[];
};
export type ClassroomDraft = QuestionDraft & { card?: Card; review?: DraftReview; submittedAt?: string };
const savedBytes = new WeakMap<ClassroomDraft, string>();
// A review can be replaced several times without a single storage write.
// Retain its original revision even when the live question comes back.
export function inheritDraftRevision(next: ClassroomDraft, previous: ClassroomDraft) {
	const bytes = savedBytes.get(previous);
	if (bytes !== undefined) savedBytes.set(next, bytes);
}

export function draftCard(pending: PendingQuestion): Card | undefined {
	const input = parseQuestionInput(pending.tool, pending.input);
	if (!input) return;
	const kind = toolQuestionKind(pending.tool);
	const multi = "multiSelect" in input && input.multiSelect === true;
	const { options } = questionDisplayOptions("options" in input ? input.options : undefined, kind, multi, pending.toolCallId);
	return {
		message: pending.messageId, part: pending.contentIndex, call: pending.toolCallId, tool: pending.tool,
		question: input.question, context: questionContext(input, input.details),
		type: "type" in input ? input.type : undefined, multi,
		options: options.map(({ label, value, description }) => ({ label, value, description: kind === "ask" ? description : undefined })),
	};
}

function isCard(value: unknown): value is Card {
	if (!value || typeof value !== "object") return false;
	const c = value as Partial<Card>;
	return typeof c.message === "string" && Number.isSafeInteger(c.part) && c.part! >= 0 && typeof c.call === "string" &&
		(c.type === undefined || typeof c.type === "string") && (c.context === undefined || typeof c.context === "string") &&
		typeof c.tool === "string" && typeof c.question === "string" && typeof c.multi === "boolean" &&
		Array.isArray(c.options) && c.options.every(o => typeof o?.value === "string" && typeof o.label === "string" &&
			(o.description === undefined || typeof o.description === "string"));
}

function validSelection(form: QuestionFormDraft, card: Card) {
	const { selected, otherSelected, dontKnow } = form.selection;
	const kind = toolQuestionKind(card.tool);
	return [...selected].every(index => !!card.options[index]) &&
		(!dontKnow || kind === "quiz" && !selected.size && !otherSelected) &&
		(!otherSelected || kind === "ask" && card.options.length > 0) &&
		(card.multi || selected.size + Number(otherSelected) <= 1);
}

// A changed display index is never an answer. A permutation is merely a
// suggestion, and only if the complete set has a one-to-one mapping.
function remap(previous: Card, current: Card, form: QuestionFormDraft) {
	if (!validSelection(form, previous) || !form.selection.selected.size ||
		JSON.stringify({ ...previous, options: current.options }) !== JSON.stringify(current) ||
		previous.options.length !== current.options.length) return;
	const unique = (options: Choice[]) => new Set(options.map(o => o.value)).size === options.length &&
		new Set(options.map(o => o.label)).size === options.length;
	if (!unique(previous.options) || !unique(current.options)) return;
	const positions = new Map(current.options.map((o, i) => [JSON.stringify(o), i]));
	const order = previous.options.map(o => positions.get(JSON.stringify(o)));
	if (order.some(i => i === undefined)) return;
	return [...form.selection.selected].map(i => order[i]!);
}

export function bindDraft(card: Card, draft: ClassroomDraft,
	{ damaged = false, invalidPicks = false, live = false }: { damaged?: boolean; invalidPicks?: boolean; live?: boolean } = {}): ClassroomDraft {
	const prior = draft.review?.prior ?? draft;
	// Rebinding a v1 draft repeatedly cannot establish its missing identity.
	const previous = draft.review ? draft.review.previous : draft.card;
	const { form, readingThinking } = prior;
	damaged ||= draft.review?.damaged ?? false;
	invalidPicks ||= draft.review?.invalidPicks ?? false;
	const comparable = live && previous?.message.startsWith("c_") && !card.message.startsWith("c_")
		? { ...previous, message: card.message } : previous;
	const same = JSON.stringify(comparable) === JSON.stringify(card);
	const valid = !invalidPicks && (!form || validSelection(form, previous ?? card));
	if (!damaged && same && valid) return { form, readingThinking, card };
	const proposal = valid && previous && form ? remap(previous, card, form) : undefined;
	return { card, review: { previous, current: card, damaged: damaged || !valid, invalidPicks: !valid, prior: { form, readingThinking }, proposal } };
}

export function restoreDraft(course: string, pending: PendingQuestion): ClassroomDraft | undefined {
	if (!desktopDraftsAvailable()) return;
	let raw;
	try {
		raw = window.sessionStorage.getItem(slot(course));
		const key = owner(raw);
		if (raw === null || (key !== undefined && key !== pending.key)) raw = window.sessionStorage.getItem(displaced(course, pending.key));
	} catch { return; }
	if (raw === null) return;
	const card = draftCard(pending);
	if (!card) return;
	let data;
	try { data = JSON.parse(raw); } catch { /* preserve the unreadable bytes until an explicit decision */ }
	if (!data || typeof data.key !== "string") {
		const damaged = bindDraft(card, {}, { damaged: true });
		savedBytes.set(damaged, raw);
		return damaged;
	}
	if (data.key !== pending.key) return;
	let damaged = false, invalidPicks = false;
	const field = (value: unknown) => { if (typeof value === "string") return value; damaged = true; return ""; };
	const flag = (value: unknown) => { if (typeof value === "boolean") return value; invalidPicks = true; return false; };
	const draft: ClassroomDraft = {};
	if (isCard(data.card)) draft.card = data.card;
	else if (data.card !== undefined) damaged = true;
	if (data.readingThinking !== undefined) draft.readingThinking = field(data.readingThinking);
	if (data.form !== undefined) {
		const f = data.form ?? {};
		const selected = new Set<number>();
		if (Array.isArray(f.selected)) for (const i of f.selected) {
			if (!Number.isSafeInteger(i) || i < 0 || selected.has(i)) invalidPicks = true;
			else selected.add(i);
		} else invalidPicks = true;
		const confidence = Number.isInteger(f.confidenceIndex) && CONFIDENCE_STOPS[f.confidenceIndex] !== undefined;
		if (!confidence) damaged = true;
		draft.form = {
			selection: { selected, otherSelected: flag(f.otherSelected), dontKnow: flag(f.dontKnow) },
			thinking: field(f.thinking), text: field(f.text), other: field(f.other),
			confidenceIndex: confidence ? f.confidenceIndex : DEFAULT_CONFIDENCE_INDEX,
		};
	}
	const result = bindDraft(card, draft, { damaged, invalidPicks });
	if (!result.review && typeof data.submittedAt === "string") result.submittedAt = data.submittedAt;
	savedBytes.set(result, raw);
	return result;
}

export function rememberDraft(course: string, key: string, draft: ClassroomDraft, previous: ClassroomDraft = draft) {
	if (!desktopDraftsAvailable() || draft.review) return;
	try {
		const { form, readingThinking, card, submittedAt } = draft;
		const raw = JSON.stringify({ key, card, submittedAt, readingThinking,
			form: form && { ...form.selection, selected: [...form.selection.selected], other: form.other,
				thinking: form.thinking, text: form.text, confidenceIndex: form.confidenceIndex } });
		const storage = window.sessionStorage;
		const active = storage.getItem(slot(course));
		const current = owner(active);
		const other = current !== undefined && current !== key;
		const expected = savedBytes.get(previous);
		const prior = other || active === null ? storage.getItem(displaced(course, key)) : active;
		// A detached model may still complete a submission. It cannot
		// overwrite a newer model's changes or recreate a cleared draft.
		if (prior !== (expected ?? null)) return;
		if (other && active !== null) storage.setItem(displaced(course, current), active);
		storage.setItem(slot(course), raw);
		savedBytes.set(draft, raw);
		storage.removeItem(displaced(course, key));
	} catch { /* In-memory answers continue to work if browser storage is unavailable. */ }
}

/** A verified shared receipt retires only the local bytes that were read.
 * Keep newer edits, unverified v1 snapshots and displaced questions intact. */
export function forgetSharedDraft(course: string, key: string, draft: ClassroomDraft) {
	if (!desktopDraftsAvailable() || !draft.card || draft.review) return;
	const expected = savedBytes.get(draft);
	if (!expected) return;
	try {
		for (const name of [slot(course), displaced(course, key)]) {
			if (window.sessionStorage.getItem(name) === expected) window.sessionStorage.removeItem(name);
		}
	} catch { /* Canonical history will retry retirement when storage becomes available. */ }
}

// A transiently absent question is not a receipt. Verify the exact submitted
// occurrence in canonical history before clearing anything. A superseded
// window or delayed request must not remove a different saved revision.
export function confirmDraft(course: string, draft: ClassroomDraft, record: readonly LhMessage[]): boolean {
	if (!draft.card || !draft.submittedAt || draft.review) return false;
	const at = record.findIndex(row => row.role === "toolResult" && !row.isError &&
		row.toolCallId === draft.card!.call && row.toolName === draft.card!.tool &&
		(row.details as { answeredAt?: unknown } | null)?.answeredAt === draft.submittedAt);
	if (at < 1) return false;
	const original = pendingQuestionOf(record.slice(0, at));
	const card = original && draftCard(original);
	if (!card || bindDraft(card, draft, { live: true }).review) return false;
	if (original) forgetSharedDraft(course, original.key, draft);
	return true;
}
