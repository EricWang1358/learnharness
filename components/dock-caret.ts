import { PATH_CARET_ATTRIBUTE } from "./path-input-dom";

// In a short window both the editable field and the entire question can
// scroll. A paste or a reflow can move the caret behind either boundary
// after Chromium has already scrolled it. Never move the transcript.
function revealCaret(field: HTMLElement, viewport: HTMLElement) {
	const doc = field.ownerDocument;
	if (doc.activeElement !== field || !viewport.contains(field)) return;
	const selection = doc.getSelection();
	if (!selection?.rangeCount || !selection.isCollapsed) return;
	const range = selection.getRangeAt(0);
	if (!field.contains(range.startContainer)) return;
	// PathInput keeps an explicit BR at the end of a trailing blank line.
	const next = range.startContainer === field ? field.childNodes[range.startOffset] : undefined;
	const anchor = next instanceof Element && next.hasAttribute(PATH_CARET_ATTRIBUTE) ? next : range;
	for (const scroller of [field, viewport]) {
		if (scroller.scrollHeight <= scroller.clientHeight || !scroller.clientHeight) continue;
		const caret = anchor.getBoundingClientRect();
		if (!caret.height) return;
		const top = scroller.getBoundingClientRect().top + scroller.clientTop;
		const bottom = top + scroller.clientHeight;
		// On a short screen the whole card can scroll. If the current line
		// and the submit row fit together, don't leave the button just below
		// the toolbar. A tall answer or a wrapped footer never beats the caret.
		const response = scroller === viewport ? field.closest<HTMLElement>("[data-dock-answer]") : null;
		const footer = response ? response.getBoundingClientRect().bottom + 6 : 0;
		const target = footer > caret.bottom && footer - caret.top <= scroller.clientHeight - 6 ? footer : caret.bottom;
		if (target > bottom + 1) scroller.scrollTop += Math.ceil(target - bottom);
		else if (caret.top < top - 1) scroller.scrollTop -= Math.ceil(top - caret.top);
	}
}

/** Follow edits only. Opening a question or automatically focusing its
 * answer must leave the stem visible. Scrolling up to read always wins. */
export function trackDockCaret(viewport: HTMLElement) {
	let field: HTMLElement | undefined;
	let frame = 0;
	function schedule() {
		if (!field || frame) return;
		frame = requestAnimationFrame(() => {
			frame = 0;
			if (field) revealCaret(field, viewport);
		});
	}
	const observer = new ResizeObserver(schedule);
	function release() {
		field = undefined;
		observer.disconnect();
		if (frame) cancelAnimationFrame(frame);
		frame = 0;
	}
	function edit(event: Event) {
		const target = event.target;
		if (!(target instanceof HTMLElement) || !target.matches('[contenteditable="true"].lh-input')) return;
		if ("isComposing" in event && event.isComposing) return;
		if (field !== target) {
			release();
			field = target;
			observer.observe(viewport);
			observer.observe(target);
		}
		schedule();
	}
	const edits = ["input", "beforeinput", "paste", "compositionend"];
	const stops = ["compositionstart", "focusout", "pointerdown", "wheel"];
	for (const type of edits) viewport.addEventListener(type, edit, true);
	for (const type of stops) viewport.addEventListener(type, release, { capture: true, passive: true });
	return () => {
		release();
		for (const type of edits) viewport.removeEventListener(type, edit, true);
		for (const type of stops) viewport.removeEventListener(type, release, true);
	};
}
