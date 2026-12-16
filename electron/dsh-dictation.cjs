"use strict";

// Sandboxed preload only in the docked DSH client. No page-facing bridge,
// microphone, system clipboard, or code evaluation. DSH owns this editor.
// Its Lexical element can stay mounted while the session changes.
const { ipcRenderer } = require("electron");
let target;
function currentEditor() {
	const inputs = Array.from(document.querySelectorAll(
		'[data-conversation-session] [data-composer-input][role="textbox"][contenteditable="true"]',
	)).filter(el => el.getClientRects().length && !el.closest('[inert],[aria-hidden="true"],[aria-disabled="true"]'));
	const editor = inputs.length === 1 ? inputs[0] : inputs.find(el => el === document.activeElement);
	if (!editor) return;
	const session = editor.closest("[data-conversation-session]")?.getAttribute("data-conversation-session");
	if (session) return { editor, session };
}

function accept({ id, ticket, text }) {
	const previous = target;
	target = undefined;
	const current = currentEditor();
	if (!current) return false;
	if (!ticket) {
		target = { ...current, ticket: id };
		return true;
	}
	if (!previous || previous.ticket !== ticket || previous.session !== current.session ||
		previous.editor !== current.editor || typeof text !== "string" || !text.trim()) return false;
	const { editor } = current;
	editor.focus();
	if (document.activeElement !== editor || currentEditor()?.session !== current.session) return false;
	const selection = window.getSelection();
	if (!selection) return false;
	const range = document.createRange();
	range.selectNodeContents(editor);
	range.collapse(false);
	selection.removeAllRanges();
	selection.addRange(range);
	const clipboardData = new DataTransfer();
	clipboardData.setData("text/plain", (editor.textContent?.trim() ? " " : "") + text.trim());
	// Only the editor can accept this plain-text paste. Never press Enter.
	return !editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
}

if (process.isMainFrame) ipcRenderer.on("lh:dsh:dictation", (_event, message) => {
	let accepted = false;
	try { accepted = accept(message); } catch { target = undefined; }
	ipcRenderer.send("lh:dsh:dictation:" + message.id, accepted);
});
