"use client";

import { useEffect, useRef, useState } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { blurAfterPointerClick } from "@/components/focus-hygiene";
import { Hint } from "@/components/ui/hint";
import { useOptionalInteractionLayers } from "@/components/interaction-layers";
import { isInteractionScopeEligible } from "@/components/plugin-input-focus";
import { useUiText } from "@/components/ui-language";

/** Clipboard write with a fallback: navigator.clipboard needs the
 *  `clipboard-sanitized-write` permission, which Electron's deny-by-default
 *  handler (electron/main.cjs) must grant from the loopback origin — and
 *  browsers with a stale/absent API reject too. The hidden-textarea
 *  execCommand path is the belt under that: a failed write would otherwise
 *  be a silent no-op, which is exactly what the owner saw. The fallback
 *  also reports whether removing its textarea displaced the keyboard origin. */
async function copyText(text: string, isCurrent: () => boolean, origin?: HTMLButtonElement): Promise<{ ok: boolean; lostOrigin: boolean }> {
	try {
		await navigator.clipboard.writeText(text);
		return { ok: true, lostOrigin: false };
	} catch {
		// A late refusal must not replace the clipboard after a newer copy,
		// or change focus after this component has unmounted.
		if (!isCurrent()) return { ok: false, lostOrigin: false };
	}
	try {
		const heldOrigin = origin?.ownerDocument === document && document.activeElement === origin;
		const ta = document.createElement("textarea");
		ta.value = text;
		ta.setAttribute("readonly", "");
		ta.style.position = "fixed";
		ta.style.opacity = "0";
		document.body.appendChild(ta);
		let ok = false;
		let tookOrigin = false;
		try {
			ta.select();
			ok = document.execCommand("copy");
		} catch {
			// A browser can refuse the legacy fallback as well.
		} finally {
			tookOrigin = heldOrigin && document.activeElement === ta;
			ta.remove();
		}
		return { ok, lostOrigin: tookOrigin && document.activeElement === document.body };
	} catch {
		return { ok: false, lostOrigin: false };
	}
}

/** A small muted copy icon for a block's top-right corner. The CONSUMER'S
 *  wrapper carries `group/md relative` (a NAMED group — the message container
 *  is also a `group`, and an unnamed group-hover would light EVERY corner in
 *  the message at once, the all-at-once the owner saw) and positions this
 *  via className; the icon self-hides until hover (opacity-0 →
 *  group-hover/md:opacity-100). Copies getText() on click; the icon flips
 *  to a check for a beat (the visible "Copied" pill was removed by owner
 *  ask, 2026-09-19). The live status announces the result, and only a
 *  failed copy gets visible text. */
export function MarkdownCopy({
	toolbar = false,
	turn = false,
	getText,
	label,
	className,
}: {
	getText: () => string | undefined;
	toolbar?: boolean;
	turn?: boolean;
	label: string;
	className?: string;
}) {
	const uiText = useUiText();
	const layers = useOptionalInteractionLayers();
	const [feedback, setFeedback] = useState<"idle" | "pending" | "copied" | "failed">("idle");
	const iconMotion = feedback === "pending" || feedback === "failed"
		? "transition-none"
		: "transition-[scale,opacity] duration-[160ms] ease-[var(--lh-ease-apple)] motion-reduce:transition-none";
	const attemptRef = useRef(0);
	const timerRef = useRef<number | undefined>(undefined);
	useEffect(() => () => {
		attemptRef.current++;
		window.clearTimeout(timerRef.current);
	}, []);
	return (
		<span className={cn("relative inline-flex", className)}>
			<Hint label={uiText(label)} side="top">
				<button
					type="button"
					aria-label={uiText(label)}
					data-testid={turn ? "copy-lesson-turn" : toolbar ? "copy-selection-markdown" : "md-copy"}
					onPointerDown={toolbar ? e => e.preventDefault() : undefined}
					className={toolbar
						? "inline-flex h-6 items-center gap-1 rounded-md border bg-popover px-2 text-xs font-medium shadow-md hover:bg-accent"
						: turn ? "flex size-6 items-center justify-center rounded-md text-muted-foreground/50 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
						: "flex size-6 items-center justify-center rounded-md text-muted-foreground/70 opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/md:opacity-100"}
					onClick={(e) => {
						blurAfterPointerClick(e);
						const button = e.currentTarget;
						const doc = button.ownerDocument;
						const origin = e.detail === 0 && doc.activeElement === button ? button : undefined;
						const owner = origin && layers?.ownerOf(origin);
						const foreground = origin && layers?.getTopLayerFor(origin);
						const attempt = ++attemptRef.current;
						const isCurrent = () => attempt === attemptRef.current;
						window.clearTimeout(timerRef.current);
						setFeedback("pending");
						const text = getText();
						if (text === undefined) { setFeedback("failed"); return; }
						void copyText(text, isCurrent, origin).then(({ ok, lostOrigin }) => {
							if (!isCurrent()) return;
							// Only undo focus displacement caused by this copy's own temporary selection.
							if (origin && lostOrigin && doc.activeElement === doc.body && doc.hasFocus?.() !== false &&
								owner === layers?.ownerOf(origin) && foreground === layers?.getTopLayerFor(origin) &&
								isInteractionScopeEligible(origin, layers)) origin.focus({ preventScroll: true });
							setFeedback(ok ? "copied" : "failed");
							if (ok) timerRef.current = window.setTimeout(() => {
								if (isCurrent()) setFeedback("idle");
							}, 1500);
						});
					}}
				>
					<span className="relative flex size-3.5 shrink-0 items-center justify-center">
						<CheckIcon aria-hidden="true" className={cn("absolute size-3.5", iconMotion,
							feedback === "copied" ? "scale-100 opacity-100" : "scale-75 opacity-0")} />
						<CopyIcon aria-hidden="true" className={cn("size-3.5", iconMotion,
							feedback === "copied" ? "scale-75 opacity-0" : "scale-100 opacity-100")} />
					</span>
					{toolbar && <span>{uiText(feedback === "failed" ? "Copy failed. Try again." : label)}</span>}
				</button>
			</Hint>
			<span role="status" aria-atomic="true" className={!toolbar && feedback === "failed"
				? "pointer-events-none absolute right-0 top-full z-20 mt-1 w-max max-w-40 rounded-md border border-destructive/30 bg-card px-2 py-1 text-xs text-destructive shadow-sm"
				: "sr-only"}>
				{feedback === "copied" ? uiText("Copied") : feedback === "failed" ? uiText("Copy failed. Try again.") : ""}
			</span>
		</span>
	);
}
