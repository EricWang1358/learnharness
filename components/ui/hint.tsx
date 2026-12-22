"use client"

import * as React from "react"
import { Tooltip, TooltipProvider, TooltipTrigger, TooltipContent, useHasTooltipProvider } from "@/components/ui/tooltip"
import {
	KEYBOARD_ACTIONS,
	KEYMAP_CHANGED_EVENT,
	bindingForAction,
	formatBinding,
	type KeyAction,
} from "@/src/core"

/**
 * The canonical tooltip composition for application actions and controls.
 *
 * Future controls should follow this contract (no second tooltip skin):
 * - Wrap a single ref-capable element directly in `<Hint>` (uses `asChild`:
 *   no wrapper DOM, no layout shift, preserves child `aria-describedby` tokens).
 * - Keep `label` concise for simple actions; add `description` for complex
 *   actions to explain effects, scope, or boundaries.
 * - Pass `action` for registry shortcuts (live rebind-aware via
 *   `lh:keymap-changed`), or `binding` for surface-owned keys ("escape",
 *   "enter"). Shortcuts render inline in muted ink with no parentheses.
 * - Never hand-format or parenthesize shortcuts inside `label`, and never
 *   duplicate action `title` attributes on the child. Keep `aria-label` on
 *   icon-only controls and keep native `title` strictly for non-action
 *   semantics (e.g. `iframe`, truncated file paths/labels, ellipsis reveals).
 * - Reuse `<Tooltip>` / `<TooltipContent>` directly only for non-`Hint`
 *   passive tooltips (e.g. worker outcomes); they share the same pill skin.
 */

export interface HintProps {
	label: string
	/** Optional concise detail describing effects or boundaries for complex actions. */
	description?: string
	/** Registry action whose LIVE binding is shown (override-aware). */
	action?: KeyAction
	/** Surface-owned binding ("escape", "enter") — keys the registry
	 *  deliberately doesn't dispatch (Esc closes the dialog itself; Enter
	 *  submits the form the button belongs to). */
	binding?: string
	side?: "top" | "bottom" | "left" | "right"
	children: React.ReactElement
}

const noSubscribe = () => () => {}

function subscribeKeymap(listener: () => void): () => void {
	if (typeof window === "undefined") return () => {}
	window.addEventListener(KEYMAP_CHANGED_EVENT, listener)
	window.addEventListener("storage", listener)
	return () => {
		window.removeEventListener(KEYMAP_CHANGED_EVENT, listener)
		window.removeEventListener("storage", listener)
	}
}

function defaultBindingForAction(action?: KeyAction, binding?: string): string {
	if (action) return formatBinding(KEYBOARD_ACTIONS.find((a) => a.id === action)?.binding ?? "")
	if (binding) return formatBinding(binding)
	return ""
}

/** Formatted shortcut key only, pure (override-aware when `action` is passed). */
export function hintKey(action?: KeyAction, binding?: string): string {
	if (action) return formatBinding(bindingForAction(action))
	if (binding) return formatBinding(binding)
	return ""
}

/** Plain-text hint composition without parentheses —
 *  "Dictate" + ⌘D → "Dictate ⌘D" (or "Dictate Ctrl+D" off macOS).
 *  Exported for mechanism pins (tests/tooltip-mechanism.test.tsx). */
export function hintText(label: string, action?: KeyAction, binding?: string, description?: string): string {
	const live = hintKey(action, binding)
	const head = live ? `${label} ${live}` : label
	const detail = description?.trim()
	return detail ? `${head}\n${detail}` : head
}

export function Hint({ label, description, action, binding, side = "top", children }: HintProps) {
	const hasProvider = useHasTooltipProvider()
	const key = React.useSyncExternalStore(
		action ? subscribeKeymap : noSubscribe,
		() => hintKey(action, binding),
		() => defaultBindingForAction(action, binding),
	)
	const detail = description?.trim()
	const heading = (
		<span className="min-w-0">
			<span>{label}</span>
			{key && (
				<>
					{" "}
					<span data-slot="tooltip-key" className="lh-tooltip-key">
						{key}
					</span>
				</>
			)}
		</span>
	)

	const tooltip = (
		<Tooltip>
			<TooltipTrigger asChild>{children}</TooltipTrigger>
			<TooltipContent
				side={side}
				data-hint-layout={detail ? "detailed" : undefined}
				className={detail ? "rounded-lg px-3 py-1.5 text-left" : undefined}
			>
				{detail ? (
					<span className="flex flex-col gap-0.5">
						{heading}
						{" "}
						<span data-slot="tooltip-description" className="lh-tooltip-description">
							{detail}
						</span>
					</span>
				) : (
					heading
				)}
			</TooltipContent>
		</Tooltip>
	)

	return hasProvider ? tooltip : <TooltipProvider>{tooltip}</TooltipProvider>
}