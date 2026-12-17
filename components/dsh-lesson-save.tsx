"use client";

import { useUiText } from "./ui-language";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { currentLessonReply, type LessonSave, type LhMessage } from "@/src/core";
import type { ManagedMarkdownSelection } from "./session-core";

export function ClassroomNoteAction({ courseId, replyId, messages, receipt, mode, onConfirm }: {
	courseId: string;
	replyId: string;
	messages: readonly LhMessage[];
	receipt?: ManagedMarkdownSelection;
	mode: "unavailable" | "confirm";
	onConfirm: (input: LessonSave) => Promise<boolean>;
}) {
	const uiText = useUiText();
	if (receipt?.replyId === replyId || !currentLessonReply(messages, replyId)) return null;
	if (mode === "unavailable") return (
		<p role="status" className="text-xs text-muted-foreground">{uiText("Saving Markdown notes is unavailable in this classroom.")}</p>
	);
	const requested = messages.some(message => message.role === "user" && message.dshSaveFor);
	if (requested) return receipt === null && messages.findLast(m => m.role === "user")?.dshSaveFor ?
		<p role="status" className="text-sm text-muted-foreground">{uiText("DSH hasn’t confirmed a saved note. No preview is available.")}</p> : null;
	return <div className="flex flex-wrap items-center gap-2">
		<ConfirmNote key={JSON.stringify([courseId, replyId])} courseId={courseId} replyId={replyId} onConfirm={onConfirm} />
	</div>;
}

function ConfirmNote({ courseId, replyId, onConfirm }: {
	courseId: string;
	replyId: string;
	onConfirm: (input: LessonSave) => Promise<boolean>;
}) {
	const uiText = useUiText();
	const [confirming, setConfirming] = useState(false);
	const [saving, setSaving] = useState(false);
	const [failed, setFailed] = useState(false);
	const pending = useRef(false);
	async function save() {
		if (pending.current) return;
		pending.current = true;
		setSaving(true);
		setFailed(false);
		try {
			const accepted = await onConfirm({ type: "save-markdown", courseId, replyId, requestId: crypto.randomUUID() });
			if (!accepted) setFailed(true);
		} catch { setFailed(true); }
		finally { pending.current = false; setSaving(false); setConfirming(false); }
	}
	if (saving) return <span role="status" className="text-sm text-muted-foreground">{uiText("Saving the lesson note…")}</span>;
	if (!confirming) return <>
		<Button type="button" size="xs" variant="outline" onClick={() => setConfirming(true)}>{uiText("Save lesson note")}</Button>
		{failed && <p role="alert" className="text-xs text-destructive">{uiText("Couldn’t confirm the save. Check the latest reply.")}</p>}
	</>;
	return <div role="group" aria-label={uiText("Save lesson note")} className="flex flex-wrap items-center gap-2 text-sm">
		<span>{uiText("Create one new Markdown note for this lesson? Existing notes won’t change.")}</span>
		<Button type="button" size="xs" variant="outline" onClick={() => setConfirming(false)}>{uiText("Cancel")}</Button>
		<Button type="button" size="xs" onClick={() => void save()}>{uiText("Confirm save")}</Button>
	</div>;
}
