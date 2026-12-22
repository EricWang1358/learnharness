"use client";
import { useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
import { MenuShell } from "../menu-shell";
import { ModelPickerPill } from "../model-picker-pill";
import { Hint } from "@/components/ui/hint";

type Choice = {
	value: string;
	label: string;
	icon?: ReactNode;
	group?: string;
	hint?: string;
	title?: string;
	disabled?: boolean;
	danger?: boolean;
};

type PickerProps = {
	label: string;
	options: Choice[];
	value?: string;
	onChange?: (value: string) => void;
	name?: string;
	disabled?: boolean;
	/** A transient save lock keeps the trigger in the keyboard tab order. */
	busy?: boolean;
	title?: string;
	description?: string;
	testId?: string;
	menuTestId?: string;
	optionPrefix?: string;
	side?: "up" | "down";
	variant?: "field" | "pill" | "compact";
	className?: string;
	children?: ReactNode;
};

/** All classroom choices use the app's menu layer, including inside dialogs.
 * Empty strings are real choices (automatic routing, inherited model, etc.). */
export function DshPicker({ label, options, value, onChange, name, disabled, busy, title, description, testId,
	menuTestId, optionPrefix, side = "down", variant = "field", className = "", children }: PickerProps) {
	const anchor = useRef<HTMLButtonElement>(null);
	const menuId = useId();
	const [open, setOpen] = useState(false);
	const [local, setLocal] = useState(options[0]?.value ?? "");
	const current = value ?? local;
	const selected = options.find(o => o.value === current);
	const locked = disabled || !options.some(o => !o.disabled);
	useEffect(() => {
		if (!open) return;
		const outside = (e: PointerEvent) => {
			if (e.target instanceof Node && !anchor.current?.contains(e.target) &&
				!document.getElementById(menuId)?.contains(e.target)) setOpen(false);
		};
		document.addEventListener("pointerdown", outside, true);
		return () => document.removeEventListener("pointerdown", outside, true);
	}, [open, menuId]);
	const close = () => {
		setOpen(false);
		anchor.current?.focus({ preventScroll: true });
		return "closed" as const;
	};
	const expanded = open && !locked && !busy;
	const trigger: ComponentProps<"button"> = {
		ref: anchor, type: "button", disabled: locked, value: current,
		"aria-disabled": busy || undefined,
		"aria-label": selected ? label + " · " + selected.label : label, "aria-haspopup": "menu",
		"aria-expanded": expanded, "aria-controls": expanded ? menuId : undefined,
		onClick: () => { if (!busy) setOpen(!open); },
		onKeyDown: e => {
			if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (!busy) setOpen(true); }
		},
	};
	const id = menuTestId ?? (testId ?? "dsh-picker") + "-menu";
	const triggerControl = variant === "pill"
		? <ModelPickerPill {...trigger} data-testid={testId}>{children ?? selected?.label}</ModelPickerPill>
		: <button {...trigger} data-testid={testId} className={"ds-picker ds-picker-" + variant + " " + className}>
			{children ?? <span className="truncate">{selected?.label ?? label}</span>}<ChevronDown size={13} aria-hidden/>
		</button>;
	return <>
		{name && <input type="hidden" name={name} value={current} disabled={disabled} />}
		<Hint label={title ?? label} description={description} side={side === "up" ? "top" : "bottom"}>
			{triggerControl}
		</Hint>
		{expanded && <MenuShell anchorRef={anchor} menuId={menuId} menuLabel={label} testid={id}
			preferredSide={side} align="left" fitViewport onClose={close} onTab={close}
			menuClass="ds-picker-menu flex flex-col rounded-xl border bg-card p-1.5 font-ui text-xs text-card-foreground shadow-xl">
			{options.map((o, i) => {
				const optionButton = <button type="button" role="menuitemradio" aria-checked={o.value === current}
					data-testid={optionPrefix ? optionPrefix + o.value : undefined} disabled={o.disabled}
					value={o.value}
					onClick={() => {
						close();
						if (o.value === current) return;
						if (value === undefined) setLocal(o.value);
						onChange?.(o.value);
					}}
					className={"flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:enabled:bg-muted focus-visible:bg-muted disabled:opacity-50 " +
						(o.value === current ? "bg-muted font-medium " : "") + (o.danger ? "text-destructive" : "")}>
					{o.icon}<span className="min-w-0 flex-1">{o.label}
						{o.hint && <span className="mt-0.5 block font-normal text-muted-foreground">{o.hint}</span>}
					</span>
					{o.value === current && <Check size={14} aria-hidden />}
				</button>;
				return <div key={o.value}>
					{o.group && o.group !== options[i - 1]?.group &&
						<div className="px-2.5 pt-2 pb-1 font-medium text-muted-foreground">{o.group}</div>}
					{o.title && o.title !== o.label
						? <Hint label={o.label} description={o.title} side="right">{optionButton}</Hint>
						: optionButton}
				</div>;
			})}
		</MenuShell>}
	</>;
}
