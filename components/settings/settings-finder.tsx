"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Search, X } from "lucide-react";
import { useUiLanguage, useUiText } from "../ui-language";
import { Hint } from "@/components/ui/hint";
import { searchSettings, type SettingsMatch } from "./settings-search";

const focusable = "button:not(:disabled), input:not(:disabled), [tabindex='0']";
const preferenceGroup = ".ds-preferences, [data-testid=voice-controls]";
function isActionGroup(id: string | undefined) {
	return id === "row-version" || id?.startsWith("restore-") || id?.startsWith("voice-model-") || id?.startsWith("kbd-row-");
}

/** The input lives in the header and its list replaces only the navigation.
 *  A query never unmounts an editor or opens another page until selected. */
export function useSettingsFinder<K extends string>(
	sections: readonly { id: K; label: string }[],
	navigate: (section: K, target?: string) => void,
	navigationRequest: number | undefined,
) {
	const t = useUiText();
	const language = useUiLanguage() ?? "zh";
	const input = useRef<HTMLInputElement>(null);
	const results = useRef<HTMLDivElement>(null);
	const id = useId();
	const [query, setQuery] = useState("");
	const [index, setIndex] = useState(0);
	const expanded = !!query.trim();
	const matches = expanded ? searchSettings(query, sections, language) : [];
	const current = Math.min(index, matches.length - 1);
	const selected = matches[current];
	function edit(next: string) {
		setQuery(next);
		setIndex(0);
	}
	useEffect(() => { edit(""); }, [navigationRequest]);
	useLayoutEffect(() => {
		if (expanded) results.current?.querySelector<HTMLElement>("[aria-selected=true]")?.scrollIntoView?.({ block: "nearest" });
	}, [expanded, current, query]);
	function select(match: SettingsMatch<K>) {
		// A pointer selection unmounts the focused result. Anchor focus on the
		// persistent input so the dialog trap does not claim it while loading.
		input.current?.focus({ preventScroll: true });
		edit("");
		navigate(match.section, match.target);
	}
	function onKeyDown(event: KeyboardEvent<HTMLElement>) {
		if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
		// The shell cancels native Tab on capture. Keep traversal within the
		// preference group and search, leaving rebinding and menus alone.
		const landing = event.target;
		if (event.key === "Tab" && !event.metaKey && !event.altKey && !event.ctrlKey &&
			landing instanceof HTMLElement) {
			if (landing.tabIndex === -1 && isActionGroup(landing.dataset.testid)) {
				event.preventDefault();
				event.stopPropagation();
				const control = !event.shiftKey && landing.querySelector<HTMLElement>(focusable);
				(control || input.current)?.focus();
				return;
			}
			const group = landing === input.current && !expanded
				? event.currentTarget.querySelector(preferenceGroup)
				: landing.closest(preferenceGroup);
			if (group) {
				event.preventDefault();
				event.stopPropagation();
				const fields = Array.from(group.querySelectorAll<HTMLElement>(focusable + ", summary"))
					.filter(el => el.tabIndex >= 0 && el.getClientRects().length && !el.closest("[inert]"));
				const index = fields.indexOf(landing);
				const next = index < 0 ? (event.shiftKey ? fields.at(-1) : fields[0]) : fields[index + (event.shiftKey ? -1 : 1)];
				(next ?? input.current)?.focus();
				return;
			}
		}
		if (event.defaultPrevented) return;
		if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
			event.preventDefault();
			event.stopPropagation();
			input.current?.focus();
			input.current?.select();
		} else if (expanded && event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			edit("");
			input.current?.focus();
		}
	}
	return {
		onKeyDown,
		field: <div className="ds-settings-finder" role="search">
			<Search size={16} aria-hidden />
			<input ref={input} type="search" role="combobox" autoComplete="off" spellCheck={false} maxLength={120}
				placeholder={t("搜索设置")} aria-label={t("搜索设置")} data-testid="settings-search"
				aria-autocomplete="list" aria-expanded={expanded} aria-controls={expanded ? id : undefined}
				aria-describedby={id + "-help"} aria-activedescendant={selected && id + "-" + current}
				value={query} onChange={e => edit(e.currentTarget.value)}
				onKeyDown={e => {
					if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || e.altKey || e.metaKey || e.ctrlKey) return;
					if (e.key === "Enter") {
						e.preventDefault();
						e.stopPropagation();
						if (selected && !e.repeat) select(selected);
					} else if (expanded && matches.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
						e.preventDefault();
						e.stopPropagation();
						setIndex((current + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
					}
				}} />
			<span className="sr-only" id={id + "-help"}>{t("用上下键选择，回车打开。")}</span>
			{query ? <Hint label={t("清空搜索")}><button type="button" aria-label={t("清空搜索")} data-testid="settings-search-clear"
				onClick={() => { edit(""); input.current?.focus(); }}><X size={15} aria-hidden /></button></Hint>
				: <kbd aria-hidden>Ctrl F</kbd>}
		</div>,
		list: expanded ? <div className="ds-search-results" data-testid="settings-results">
			<div role="status" aria-live="polite">{matches.length ? t("搜索结果") + " · " + matches.length : t("没有匹配的设置")}</div>
			{!matches.length && <p>{t("试试“字号”“语音”或“难度”。")}</p>}
			<div role="listbox" id={id} ref={results} aria-label={t("搜索结果")}>
				{matches.map((match, i) => <button key={match.section + "/" + (match.target ?? "")}
					role="option" id={id + "-" + i} type="button" tabIndex={-1} aria-selected={i === current}
					data-section={match.section} data-target={match.target}
					onClick={() => select(match)}>
					<span>{match.label}</span>{match.target && <small>{match.group}</small>}
				</button>)}
			</div>
		</div> : null,
	};
}

/** Some pages fetch their controls on mount. Wait for that specific row,
 *  without stealing focus after the user moves on or navigates elsewhere. */
export function useSettingDestination(content: RefObject<HTMLDivElement | null>, location: { target?: string }, enabled: boolean) {
	useLayoutEffect(() => {
		const root = content.current;
		if (!enabled || !root) return;
		root.scrollTop = 0;
		const nav = root.parentElement?.querySelector<HTMLElement>("nav [aria-current=true]");
		nav?.scrollIntoView?.({ block: "nearest" });
		const { target } = location;
		if (!target) return;
		const initial = document.activeElement;
		let highlighted: HTMLElement | null = null;
		let temporaryFocus: HTMLElement | undefined;
		function reveal() {
			if (initial !== document.activeElement && document.activeElement !== document.body) return true;
			if (initial instanceof HTMLInputElement && initial.type === "search" && initial.value) return true;
			const row = root!.querySelector<HTMLElement>(`[data-testid="${target}"]`);
			if (!row) return false;
			highlighted = row.closest<HTMLElement>(".ds-preference-row, .lh-settings-row, label") ?? row;
			highlighted.dataset.settingFound = "";
			highlighted.scrollIntoView?.({ block: "center", inline: "nearest" });
			// Holding Enter to jump to a result must never reset preferences,
			// download an update or restart the app. Tab reaches the action.
			if (isActionGroup(target)) {
				if (!row.hasAttribute("tabindex")) {
					row.tabIndex = -1;
					temporaryFocus = row;
				}
				row.focus({ preventScroll: true });
				return true;
			}
			const control = row.matches(focusable) ? row : row.querySelector<HTMLElement>(focusable);
			(control ?? nav)?.focus({ preventScroll: true });
			return true;
		}
		const observer = new MutationObserver(() => { if (reveal()) observer.disconnect(); });
		if (!reveal()) observer.observe(root, { childList: true, subtree: true });
		const clear = () => {
			observer.disconnect();
			highlighted?.removeAttribute("data-setting-found");
		};
		const timeout = setTimeout(clear, 3000);
		return () => { clearTimeout(timeout); clear(); temporaryFocus?.removeAttribute("tabindex"); };
	}, [content, location, enabled]);
}
