"use client";

import type { KeyboardEvent } from "react";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import { composingQuestionKey } from "./plugin-question-keys";

/** Keep keyboard movement inside the focused group. The caller decides
 * whether moving also selects a value (as opposed to activating a button). */
export function useChoiceWalk(selector: string, options: {
	onMove?: (button: HTMLButtonElement) => void;
	loop?: boolean;
} = {}) {
	const controller = useOptionalInteractionLayers();
	const { onMove, loop } = options;
	return (event: KeyboardEvent<HTMLElement>) => {
		if (event.defaultPrevented || composingQuestionKey(event) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		if (!(onMove ? ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"] : ["ArrowUp", "ArrowDown"]).includes(event.key)) return;
		const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(selector)]
			.filter(button => !button.disabled && isInteractionScopeEligible(button, controller));
		const index = buttons.indexOf(event.target as HTMLButtonElement);
		if (index < 0) return;
		const step = index + (event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1);
		const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
			: loop ? (step + buttons.length) % buttons.length : Math.max(0, Math.min(buttons.length - 1, step));
		event.preventDefault();
		event.stopPropagation();
		buttons[next]!.focus();
		if (next !== index) onMove?.(buttons[next]!);
	};
}
