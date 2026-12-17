"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Languages } from "lucide-react";
import { localize, type UiLanguage } from "./ui-messages";

// Only application-owned labels go through this catalog. Conversation text,
// file names, model identifiers and plugin content must keep their original text.
const Language = createContext<UiLanguage | undefined>(undefined);
const Change = createContext<(value: UiLanguage) => void>(() => {});

export function LanguageProvider({ initial, children }: { initial: UiLanguage; children: ReactNode }) {
	const [language, setLanguage] = useState(initial);
	useEffect(() => {
		document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
	}, [language]);
	return <Change.Provider value={setLanguage}><Language.Provider value={language}>{children}</Language.Provider></Change.Provider>;
}

export const useUiLanguage = () => useContext(Language);
export const useChangeLanguage = () => useContext(Change);
const original = (value: string) => value;
const chinese = (value: string) => localize(value, "zh");
const english = (value: string) => localize(value, "en");
export function useUiText() {
	const language = useContext(Language);
	return language === "zh" ? chinese : language === "en" ? english : original;
}

export function LanguagePicker({ save }: { save: (language: UiLanguage) => Promise<boolean> }) {
	const language = useContext(Language) ?? "zh";
	const [busy, setBusy] = useState(false);
	const label = language === "zh" ? "界面语言" : "Interface language";
	return <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4" data-testid="ui-language">
		<span className="dsh-setting-label text-sm font-medium"><Languages size={17} aria-hidden />{label}</span>
		<div role="group" aria-label={label} className="inline-flex rounded-lg border border-border p-1">
			{(["zh", "en"] as const).map(id => <button key={id} type="button" lang={id === "zh" ? "zh-CN" : id}
				data-testid={"ui-language-" + id} disabled={busy} aria-pressed={language === id}
				className="cursor-pointer rounded-md px-4 py-1.5 text-sm text-muted-foreground hover:text-foreground aria-pressed:bg-accent aria-pressed:font-medium aria-pressed:text-foreground"
				onClick={async () => {
					if (language === id || busy) return;
					setBusy(true);
					try { await save(id); } finally { setBusy(false); }
				}}>{id === "zh" ? "中文" : "English"}</button>)}
		</div>
	</div>;
}
