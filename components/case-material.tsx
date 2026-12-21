"use client";

import { useId, useState } from "react";
import { BookOpenIcon, ChevronDownIcon } from "lucide-react";
import { caseMaterialOf } from "@/src/core";
import { ToolContentResponse } from "./ai-elements/message";
import { useUiText } from "./ui-language";

/** A sibling of the measured question scroller. The passage stays at the
 * top while the learner scrolls the options. Long code scrolls independently.
 * History keeps one small disclosure per part instead of repeating pages. */
export function CaseMaterial({ input, history = false }: { input: unknown; history?: boolean }) {
	const material = caseMaterialOf(input);
	const [open, setOpen] = useState(!history);
	const region = useId();
	const uiText = useUiText();
	if (!material) return null;
	return <div data-case-material="" data-session-find-root=""
		className={history ? "mb-3 overflow-hidden rounded-lg border border-border/60" : "border-b border-border/60"}
		onKeyDown={event => {
			// Reading code or opening the disclosure must not select an option,
			// adjust confidence or submit a half-written answer.
			if (event.key === "Enter" || event.key === " " || event.key.startsWith("Arrow")) event.stopPropagation();
		}}>
		<button type="button" aria-controls={region} aria-expanded={open} onClick={() => setOpen(value => !value)}
			className="flex w-full cursor-pointer items-center gap-2 px-4 py-2 text-xs font-medium text-muted-foreground hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-inset">
			<BookOpenIcon aria-hidden className="size-3.5" />
			{uiText("共用材料")}
			<ChevronDownIcon aria-hidden className={open ? "ml-auto size-4 rotate-180" : "ml-auto size-4"} />
		</button>
		{/* On short screens leave room for the prompt, editor and toolbar.
		    On taller screens show more of the source before it needs to scroll.
		    Avoid --dock-max-h here: it is measured *after* this sibling. */}
		<div id={region} hidden={!open} className="overflow-auto px-4 pb-3"
			style={{ maxHeight: history ? "40dvh" : "clamp(5rem, 90dvh - 32rem, 40dvh)", scrollbarColor: "var(--color-muted-foreground) transparent" }}>
			{open && <ToolContentResponse className="lh-question-text">{material}</ToolContentResponse>}
		</div>
	</div>;
}
