"use client";

import { useUiText } from "./ui-language";
import { useEffect, useRef, useState } from "react";
import { Check, ChevronLeft, LoaderCircle, RefreshCw } from "lucide-react";
import {
	parseProductDshChoices, parseProductDshModelStatus, sameProductDshChoice, THINKING_LEVELS, type ProductDshChoice, type ProductDshModelStatus,
} from "@/src/core";
import { MenuShell } from "./menu-shell";
import { ModelPickerPill } from "./model-picker-pill";
import { usePluginMenuDismiss } from "./plugin-model-picker";
import { ThinkingMenuList } from "./settings/model-menu";
import { SearchMenuList } from "./settings/search-menu-list";
import { Button } from "./ui/button";
import { Hint } from "@/components/ui/hint";

type Status = ProductDshModelStatus | { status: "checking" | "unavailable" | "cold" };
type Picker = { choices: ProductDshChoice[]; choice?: ProductDshChoice };
const sameModel = (a: ProductDshChoice, b: ProductDshChoice) => a.model === b.model && a.provider === b.provider;
const local = { credentials: "same-origin", redirect: "error", cache: "no-store" } as const;

async function post(body: { action: "list" } | { action: "select"; selection: ProductDshChoice }, signal: AbortSignal) {
	const response = await fetch("/api/dsh-model/selection", {
		...local, method: "POST", signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
	});
	if (!response.ok) throw new Error("DSH profile unavailable");
	return response.json() as Promise<unknown>;
}

export function ProductDshModelNotice({ disabled, required, onSaved }: {
	disabled?: boolean;
	required?: boolean;
	onSaved?: () => void;
}) {
	const uiText = useUiText();
	const [status, setStatus] = useState<Status>({ status: "checking" });
	const [revision, setRevision] = useState(0);
	const [picker, setPicker] = useState<Picker>();
	const [busy, setBusy] = useState<"listing" | "saving">();
	const [error, setError] = useState<string>();
	const anchor = useRef<HTMLDivElement>(null);
	const operation = useRef<AbortController | undefined>(undefined);
	const selected = status.status === "configured" ? status.selection : undefined;
	const close = () => {
		if (busy === "saving") return "blocked" as const;
		operation.current?.abort();
		operation.current = undefined;
		setPicker(undefined);
		setBusy(undefined);
		setError(undefined);
		return "closed" as const;
	};
	const open = !!picker || busy === "listing";
	usePluginMenuDismiss(open, anchor, close);
	useEffect(() => () => operation.current?.abort(), []);
	useEffect(() => {
		const owner = new AbortController();
		const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(15_500)]);
		void (async () => {
			try {
				const reply = await fetch("/api/dsh-model", { ...local, method: "GET", signal });
				if (!signal.aborted && reply.status === 503) return setStatus({ status: "cold" });
				const result = reply.ok && parseProductDshModelStatus(await reply.json());
				if (result && !signal.aborted) return setStatus(result);
			} catch { /* Never show profile or provider errors. */ }
			if (!owner.signal.aborted) setStatus({ status: "unavailable" });
		})();
		return () => owner.abort();
	}, [revision]);

	async function edit(choice?: ProductDshChoice) {
		if (operation.current || disabled) return;
		const owner = new AbortController();
		operation.current = owner;
		const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(21_000)]);
		setBusy(choice ? "saving" : "listing");
		setError(undefined);
		try {
			const result = await post(choice ? { action: "select", selection: choice } : { action: "list" }, signal);
			signal.throwIfAborted();
			if (choice) {
				const saved = parseProductDshModelStatus(result);
				if (saved?.status !== "configured" || !sameProductDshChoice(saved.selection, choice)) throw new Error();
				setStatus(saved);
				setPicker(undefined);
				onSaved?.();
			} else {
				if (!result || typeof result !== "object" || Object.keys(result).length !== 2 ||
					!("choices" in result) || !("current" in result)) throw new Error();
				const choices = parseProductDshChoices(result.choices);
				const current = parseProductDshModelStatus(result.current);
				if (!choices || !current) throw new Error();
				setStatus(current);
				setPicker({ choices });
			}
		} catch {
			if (owner.signal.aborted) return;
			if (choice) setStatus({ status: "unavailable" });
			setError(choice ? uiText("Couldn’t confirm the saved model. Refresh to check your selection.") :
				uiText("Couldn’t load models from this DSH profile. Try again."));
			setPicker(undefined);
		} finally {
			if (operation.current === owner) {
				operation.current = undefined;
				setBusy(undefined);
			}
		}
	}

	const choice = picker?.choice;
	const models = picker?.choices.filter((item, i, all) => all.findIndex(other => sameModel(other, item)) === i);
	const efforts = choice ? picker!.choices.filter(item => sameModel(item, choice)) : [];
	const needsModel = required && !open && !selected && !error && status.status !== "checking";
	return <section aria-label={uiText("DSH model for new lessons")} data-dsh-model="" className="pointer-events-auto mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
		<p role={needsModel ? "alert" : "status"} data-testid={needsModel ? "dsh-native-settings-required" : undefined}
			className={`min-w-0 flex-1 basis-52 break-words ${needsModel ? "text-foreground" : "text-muted-foreground"}`}>
			{needsModel ? uiText("No compatible default model is saved in this DSH profile. Your draft is still here.") :
				status.status === "checking" ? uiText("Checking the beta’s DSH profile…") :
				status.status === "cold" ? uiText("Choose a model from this DSH profile, or start with your saved default.") :
				status.status === "unavailable" ? uiText("Can’t check the DSH profile right now.") :
				status.status === "not-configured" ? uiText("No compatible default model is saved in this DSH profile.") :
				selected && <><span className="text-foreground">{selected.provider} / {selected.model}
					{selected.effort !== undefined && <> ({selected.effort})</>}</span> {uiText("· Connection not checked.")}</>}
		</p>
		<div className="flex items-center gap-1">
			<Hint label={uiText("Refresh saved model")} side="top">
				<Button type="button" size="icon-sm" variant="ghost" aria-label={uiText("Refresh")}
					disabled={disabled || status.status === "checking" || open} onClick={() => {
						setError(undefined);
						setStatus({ status: "checking" });
						setRevision(revision + 1);
					}}><RefreshCw className="size-3.5" aria-hidden /></Button>
			</Hint>
			<div ref={anchor} className="relative inline-flex">
				<ModelPickerPill aria-label={uiText("DSH model")} aria-expanded={open} disabled={disabled || status.status === "checking" || busy === "saving"}
					onClick={() => open ? close() : void edit()}>{selected ? uiText("Change model") : uiText("Choose model")}</ModelPickerPill>
				{open && <MenuShell key={choice ? "effort" : "model"} testid="dsh-model-menu" anchorRef={anchor}
					preferredSide="up" fitViewport onClose={close}
					menuClass="flex w-[22rem] max-w-[calc(100vw-2rem)] flex-col gap-0.5 rounded-xl border bg-card p-2 text-xs shadow-xl">
					{choice ? <>
						<Button type="button" variant="ghost" size="sm" className="justify-start" disabled={!!busy}
							onClick={() => setPicker({ choices: picker!.choices })}>
							<ChevronLeft aria-hidden /><span className="truncate">{choice.model}</span>
						</Button>
						<p className="break-all px-2 pb-1 text-muted-foreground">{choice.provider}</p>
						{choice.effort !== undefined && <fieldset disabled={!!busy} className="flex flex-col gap-0.5 border-t pt-1">
							<legend className="px-2 pt-1 text-muted-foreground">{uiText("Thinking")}</legend>
							<ThinkingMenuList levels={THINKING_LEVELS.filter(level => efforts.some(item => item.effort === level))} effectiveLevel={choice.effort}
								onPick={level => setPicker({ choices: picker!.choices, choice: efforts.find(item => item.effort === level) })} />
						</fieldset>}
						<div className="mt-1 flex justify-end gap-2 border-t pt-2">
							<Button type="button" variant="ghost" size="sm" disabled={!!busy} onClick={close}>{uiText("Cancel")}</Button>
							<Button type="button" size="sm" disabled={!!busy || disabled} onClick={() => void edit(choice)}>
								{busy === "saving" ? <><LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden />{uiText("Saving…")}</> : uiText("Save model")}
							</Button>
						</div>
					</> : <>
						<SearchMenuList items={models} itemKey={item => item.provider + "/" + item.model}
							searchTerms={item => [item.provider, item.model]} isSelected={item => !!selected && sameModel(item, selected)}
							searchTestid="model-search" listTestid="model-list" optionTestid={item => "model-option-" + item.model}
							ariaLabel="Search DSH models" placeholder={uiText("Search models…")} loading={status.status === "cold" ? "Starting DSH and loading models…" : "Loading DSH models…"}
							empty={models?.length === 0 ? uiText("No compatible models in this DSH profile.") : uiText("No models match.")}
							onPick={item => {
								const current = selected && picker?.choices.find(c => sameModel(c, item) && sameProductDshChoice(c, selected));
								setPicker({ choices: picker!.choices, choice: current ?? item });
							}} renderItem={item => <span className="flex items-center justify-between gap-2">
								<span className="min-w-0"><span className="block truncate text-card-foreground">{item.model}</span>
									<span className="block truncate text-muted-foreground">{item.provider}</span></span>
								{selected && sameModel(item, selected) && <Check aria-hidden className="size-4" />}
							</span>} />
						<div className="mt-1 border-t px-2 pt-1.5 text-muted-foreground">{uiText("Applies to new lessons. Saving keeps your draft here.")}</div>
					</>}
				</MenuShell>}
			</div>
		</div>
		{error && <p role="alert" className="basis-full text-destructive">{error}</p>}
	</section>;
}
