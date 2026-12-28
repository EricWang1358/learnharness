"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { useOptionalInteractionLayers } from "../interaction-layers";
import type { QuestionDraft } from "@/src/core";
import { Button } from "../ui/button";
import { useUiText } from "../ui-language";
import type { DraftReview } from "./drafts";

export type ResolveReview = (review: DraftReview, result: QuestionDraft) => void;

// The old positions are evidence, never live form controls. Rebuild the
// editable form only after an explicit decision. No action submits an answer.
function restore(review: DraftReview, apply: boolean): QuestionDraft {
	const { prior: { readingThinking, form }, current } = review;
	if (!form) return { readingThinking };
	const selecting = current.options.length > 0;
	const allowOther = selecting && current.tool === "ask_user_question";
	const parts = [form.text, form.thinking, !allowOther && form.other].filter(Boolean).join("\n");
	return { readingThinking, form: {
		selection: { selected: new Set(apply ? review.proposal : []), otherSelected: apply && allowOther && form.selection.otherSelected, dontKnow: false },
		confidenceIndex: form.confidenceIndex, text: selecting ? "" : parts, thinking: selecting ? parts : "", other: allowOther ? form.other : "",
	} };
}

export function DraftReviewPanel({ review, resolve, active }: { review: DraftReview; resolve: ResolveReview; active: boolean }) {
	const uiText = useUiText();
	const [confirm, setConfirm] = useState<DraftReview>();
	const panel = useRef<HTMLElement>(null);
	const controller = useOptionalInteractionLayers();
	const confirming = confirm === review;
	const returnToClear = useRef(false);
	useLayoutEffect(() => {
		const node = panel.current;
		if (!active || !node || (controller && !controller.isElementEligible(node))) return;
		const focus = node.ownerDocument.activeElement;
		// Do not take focus from another editor, overlay or question.
		if (focus && focus !== node.ownerDocument.body && focus.isConnected && !node.contains(focus)) return;
		const selector = confirming ? '[data-testid="draft-cancel"]' : returnToClear.current ? '[data-testid="draft-clear"]' : null;
		returnToClear.current = false;
		(selector && node.querySelector<HTMLElement>(selector) || node).focus();
		if (!selector) node.scrollTop = 0;
	}, [active, confirming, controller, review]);
	const cancel = () => { returnToClear.current = true; setConfirm(undefined); };
	const { previous, prior, current, proposal } = review;
	const selected = prior.form?.selection;
	const labels = [...(selected?.selected ?? [])].map(i => previous?.options[i]?.label ?? "#" + (i + 1));
	if (selected?.dontKnow) labels.push(uiText("我还不会"));
	const writing = [prior.readingThinking, prior.form?.text, prior.form?.thinking, prior.form?.other].filter(Boolean).join("\n");
	return (
		<section data-testid="draft-review" ref={panel} tabIndex={-1}
			onKeyDown={event => {
				if (!active || event.metaKey || event.altKey || event.ctrlKey || event.nativeEvent.isComposing ||
					(controller && !controller.isElementEligible(event.currentTarget))) return;
				if (event.key === "Escape" && confirming) {
					controller?.claimEscape(event);
					event.stopPropagation();
					event.preventDefault();
					cancel();
				} else if (event.key === "Tab") {
					// Native Tab is reserved by the host, including during review.
					event.preventDefault();
					event.stopPropagation();
					const root = event.currentTarget;
					const fields: HTMLElement[] = [root, ...root.querySelectorAll<HTMLButtonElement>("button:not([disabled])")];
					const index = fields.indexOf(event.target as HTMLElement);
					fields[(index + (event.shiftKey ? -1 : 1) + fields.length) % fields.length]?.focus();
				}
			}}
			aria-label={uiText("核对未提交的草稿")} className="max-h-[var(--dock-max-h,55dvh)] space-y-3 overflow-auto break-words p-4 text-sm">
			<h3 className="font-medium">{uiText("核对未提交的草稿")}</h3>
			<p role="status" className="text-muted-foreground">{review.damaged
				? uiText("草稿有异常字段。已保留可读内容，请核对后再作答。")
				: uiText("题目、选项或记录有变化。核对之前，原草稿会保留在此窗口。")}</p>
			{previous && <p><strong>{uiText("原题")}</strong> {previous.question}</p>}
			{labels.length > 0 && <p><strong>{uiText("原选择")}</strong> {labels.join("、")}</p>}
			{writing && <p className="whitespace-pre-wrap rounded-md bg-muted p-2">{writing}</p>}
			<p><strong>{uiText("当前题目")}</strong> {current.question}</p>
			{current.context && <p className="whitespace-pre-wrap">{current.context}</p>}
			{current.options.length > 0 && <ol className="list-inside list-decimal">
				{current.options.map(o => <li key={JSON.stringify([o.value, o.label])}>{o.label}{o.description && " · " + o.description}</li>)}
			</ol>}
			{proposal && <p><strong>{uiText("核对后的选项")}</strong> {proposal.map(i => (i + 1) + ". " + current.options[i]!.label).join("、")}</p>}
			<div className="flex flex-wrap gap-2">
				{confirming ? <>
					<Button type="button" variant="outline" data-testid="draft-cancel" onClick={cancel}>{uiText("Cancel")}</Button>
					<Button type="button" data-testid="draft-clear-confirm" onClick={() => resolve(review, {})}>{uiText("确认清除旧草稿")}</Button>
				</> : <>
					{proposal && <Button type="button" data-testid="draft-apply" onClick={() => resolve(review, restore(review, true))}>{uiText("恢复核对后的选择")}</Button>}
					{writing && <Button type="button" variant="outline" data-testid="draft-text" onClick={() => resolve(review, restore(review, false))}>{uiText("仅恢复文字")}</Button>}
					<Button type="button" variant="ghost" data-testid="draft-clear" onClick={() => setConfirm(review)}>{uiText("清除旧草稿")}</Button>
				</>}
			</div>
		</section>
	);
}
