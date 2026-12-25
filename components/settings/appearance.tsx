"use client";
/**
 * THE APPEARANCE APPLICATION (thin settings wave, 2026-09-19; theme wave,
 * 2026-11-04): the settings record's appearance section — the active
 * theme, the color overrides, the type knobs — applied as RUNTIME CSS
 * variables on <html>, plus the `dark`/`light` class the theme declares.
 *
 * Why variables and not className swaps: every seam the settings touch was
 * built token-first (--background, --font-prose, --lh-ink-strong, …), so
 * application is setProperty and nothing re-renders. First paint is the
 * layout's job: app/layout.tsx server-renders the theme's class and color
 * variables on <html> from the record, so no frame ever shows the wrong
 * theme; this provider owns every live switch after that.
 *
 * The provider is mounted at the ROOT LAYOUT level (like ActivityProvider):
 * every page picks appearance up on load. The settings page writes a
 * section, hands the new appearance here, and the vars move immediately.
 *
 * (The open-settings keyboard chord lives in components/keyboard-shortcuts.tsx
 * with the other navigations — mod+, pushes /settings from anywhere.)
 */

import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useInsertionEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { TriangleAlert, X } from "lucide-react";
import {
	BUILTIN_THEMES,
	clampProseFontSize,
	DISCLOSURE_KINDS,
	effectiveColors,
	FACTORY_SETTINGS,
	resolveExpandByDefault,
	resolveTheme,
	resolveUiEffects,
	themeVars,
	uiEffectRootAttrs,
	type AppearanceSettings,
	type RenderedMode,
	type Theme,
	type ThemeColors,
	type UiEffectId,
	type UiEffectsSettings,
	type UserSettings,
} from "@/src/core";
import { applyExpandByDefault } from "@/components/disclosure-store";
import { notifySettingsSaved } from "@/components/settings-signal";
import { UiEffectsContext } from "@/components/ui-effects/hooks";
import {
	AmbientPulseFrame,
	BreathingVignetteOverlay,
	MeshGradientOverlay,
} from "@/components/ui-effects/primitives";
import { CoolUiPrompt } from "@/components/ui-effects/cool-ui-prompt";
import { useUiText } from "../ui-language";
import {
	isConfirmedSettingsSection,
	newWriteOrder,
	settingsCompletion,
	SettingsWriteOrderContext,
} from "./write-order.ts";

/** Trailing debounce window for coalescing Ctrl+wheel prose font size saves. */
export const PROSE_ZOOM_DEBOUNCE_MS = 300;

type ZoomSaveError =
	| { kind: "http"; status: number }
	| { kind: "unconfirmed" };

/** The resolved, fully-concrete appearance view (delta + factory merged). */
export function resolveAppearance(delta: AppearanceSettings | undefined) {
	const f = FACTORY_SETTINGS.appearance;
	return {
		theme: delta?.theme ?? f.theme,
		background: delta?.background ?? f.background,
		colors: delta?.colors ?? f.colors,
		fontFamily: delta?.fontFamily ?? f.fontFamily,
		proseFontSize: delta?.proseFontSize ?? f.proseFontSize,
		questionFontSize: delta?.questionFontSize ?? delta?.proseFontSize ?? f.proseFontSize,
		...(delta?.classroom && { classroom: delta.classroom }),
		codeLigatures: delta?.codeLigatures ?? f.codeLigatures,
		sessionNameSerif: delta?.sessionNameSerif ?? f.sessionNameSerif,
		compactSessionList: delta?.compactSessionList ?? f.compactSessionList,
		transcriptMaxWidth: delta?.transcriptMaxWidth ?? f.transcriptMaxWidth,
		adaptiveQuestions: delta?.adaptiveQuestions ?? f.adaptiveQuestions,
		mdRendering: {
			headingWeight: delta?.mdRendering?.headingWeight ?? f.mdRendering.headingWeight,
			boldColor: delta?.mdRendering?.boldColor ?? f.mdRendering.boldColor,
			italicColor: delta?.mdRendering?.italicColor ?? f.mdRendering.italicColor,
		},
		expandByDefault: resolveExpandByDefault(delta?.expandByDefault),
		uiEffects: resolveUiEffects(delta?.uiEffects),
	};
}

/** Reading fonts the app ships itself (next/font in app/layout.tsx), by
 *  family name → the CSS variable carrying the bundled face. They work
 *  without being installed: an installed copy wins by name, the bundled
 *  one fills in otherwise. Exported for the font menu and tests. */
export const BUNDLED_READING_FONTS: Readonly<Record<string, string>> = {
	"JetBrains Mono": "var(--font-jetbrains)",
};

/** THE mapping: resolved appearance + active theme → the CSS variables to
 *  set on <html>. Colors: the theme with every override applied
 *  (core/themes.ts effectiveColors → themeVars). Type knobs: absent
 *  entries leave the stylesheet value in place. Pure — exported for tests. */
export function appearanceVars(
	a: ReturnType<typeof resolveAppearance>,
	theme: Theme,
): Record<string, string> {
	const vars: Record<string, string> = themeVars(effectiveColors(theme, a), theme.mode);
	if (a.fontFamily !== null) {
		const bundled = BUNDLED_READING_FONTS[a.fontFamily];
		vars["--font-prose"] = `"${a.fontFamily}", ${bundled ? `${bundled}, ` : ""}var(--font-sans3), ui-sans-serif, system-ui, sans-serif`;
	}
	// Question text may opt out of the reading size. Keep the original token
	// for prose, user drafts and feedback, even when they share a question card.
	vars["--lh-prose-size"] = `${a.proseFontSize}px`;
	vars["--lh-question-size"] = `${a.questionFontSize}px`;
	const classroom = a.classroom;
	if (classroom?.readingLineHeight) vars["--lh-prose-leading"] = String(classroom.readingLineHeight);
	if (classroom?.questionLineHeight) vars["--lh-question-leading"] = String(classroom.questionLineHeight);
	if (classroom?.answerFontSize) vars["--lh-answer-size"] = `${classroom.answerFontSize}px`;
	if (classroom?.answerHeight) vars["--lh-answer-limit"] = classroom.answerHeight === "short" ? "6rem" : "20rem";
	if (classroom?.notesLimitRem) vars["--lh-notes-limit"] = `${classroom.notesLimitRem}rem`;
	if (classroom?.choiceSpacing) {
		const spacing = { compact: 4, regular: 8, roomy: 12 }[classroom.choiceSpacing];
		vars["--lh-choice-spacing"] = `${spacing}px`;
	}
	// Code surfaces opt in to this token; never change prose or UI shaping.
	// "normal" permits the font's behavior rather than forcing glyph joining.
	vars["--lh-code-ligatures"] = a.codeLigatures ? "normal" : "none";
	// Session names: CMU Serif by default; the toggle swaps the title font
	// to the prose family — covers chat.tsx + new-session.tsx titles with
	// zero component edits (they use the .font-title utility).
	if (!a.sessionNameSerif) vars["--font-title"] = "var(--font-prose)";
	// The session transcript's maximum width (rem). Absent = Full: the
	// stylesheet's `none` returns, exactly today's full-width column.
	if (a.transcriptMaxWidth !== null) vars["--lh-transcript-max"] = `${a.transcriptMaxWidth}rem`;
	// Markdown heading weight (the emphasis inks ride the theme colors).
	vars["--lh-heading-weight"] = String(a.mdRendering.headingWeight);
	return vars;
}

/** Pure: the previously-applied names ABSENT from the next var set —
 *  these get removeProperty so the factory stylesheet value returns.
 *  (Owner repro, fix wave: resets and toggle-backs never reverted because
 *  application only ever SET properties — the removal half was missing.)
 *  Exported for tests. */
export function staleVarNames(
	prevNames: readonly string[],
	nextVars: Record<string, string>,
): string[] {
	return prevNames.filter((n) => !(n in nextVars));
}

interface AppearanceContextValue {
	/** Resolved appearance (the record's delta over the factory). */
	appearance: ReturnType<typeof resolveAppearance>;
	/** The raw record delta — what a section write composes onto. */
	delta: AppearanceSettings | undefined;
	/** The active theme's variant (the class on <html>). */
	resolvedMode: RenderedMode;
	/** The active theme (Default when the record's id is gone). */
	activeTheme: Theme;
	/** The active theme with every override applied — what is on screen. */
	colors: ThemeColors;
	/** Presets, then imported customs. */
	themes: Theme[];
	/** Re-read the catalog after an import or a removal. */
	refreshThemes: () => Promise<void>;
	/** Called by the settings page after a successful section PUT. */
	onAppearanceChange: (delta: AppearanceSettings | undefined) => void;
	/** Immediately preview a relative reading-font step change (positive zooms
	 *  in) and persist the coalesced target via the shared settings queue. */
	adjustProseFontSize: (steps: number) => void;
}

const DEFAULT_CONTEXT_THEME = resolveTheme(undefined);

const AppearanceContext = createContext<AppearanceContextValue>({
	appearance: resolveAppearance(undefined),
	delta: undefined,
	resolvedMode: DEFAULT_CONTEXT_THEME.mode,
	activeTheme: DEFAULT_CONTEXT_THEME,
	colors: DEFAULT_CONTEXT_THEME.colors,
	themes: [...BUILTIN_THEMES],
	refreshThemes: async () => {},
	onAppearanceChange: () => {},
	adjustProseFontSize: () => {},
});

export function useAppearance() {
	return useContext(AppearanceContext);
}

/** Built-in classroom questions own this key. The keyboard reference
 * must follow the same preference without registering a global shortcut. */
export function useQuestionSubmitBinding() {
	const shortcut = useAppearance().appearance.classroom?.submitShortcut;
	if (process.env.LH_RELEASE_PREFIX !== "dsh-") return undefined;
	return shortcut === "mod-enter" ? "mod+enter" : "enter";
}

export function AppearanceProvider({
	children,
	initialAppearance,
	initialTheme,
	skipCatalog,
}: {
	children: React.ReactNode;
	skipCatalog?: boolean;
	/** The record's appearance delta, read server-side by the layout. */
	initialAppearance: AppearanceSettings | undefined;
	/** The active theme the layout resolved (a custom one included). */
	initialTheme: Theme;
}) {
	const uiText = useUiText();
	const [delta, setDelta] = useState<AppearanceSettings | undefined>(initialAppearance);
	const [previewProseSize, setPreviewProseSize] = useState<number | null>(null);
	const [previewUiEffects, setPreviewUiEffects] = useState<UiEffectsSettings | null>(null);
	const [zoomError, setZoomError] = useState<ZoomSaveError | null>(null);
	const [themes, setThemes] = useState<Theme[]>(() =>
		initialTheme.builtin ? [...BUILTIN_THEMES] : [...BUILTIN_THEMES, initialTheme],
	);
	const writeOrder = useRef(newWriteOrder());
	const canonicalAppearanceRef = useRef<AppearanceSettings | undefined>(initialAppearance);
	const previewSizeRef = useRef<number | null>(null);
	const zoomTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const zoomIntentRef = useRef(0);
	const zoomInFlightRef = useRef(0);
	const mountedRef = useRef(true);
	const appliedRef = useRef<string>("");
	const effectiveDelta = useMemo(() => {
		let next = delta;
		if (previewProseSize !== null) next = { ...next, proseFontSize: previewProseSize };
		if (previewUiEffects !== null) next = { ...next, uiEffects: previewUiEffects };
		return next;
	}, [delta, previewProseSize, previewUiEffects]);
	const appearance = useMemo(() => resolveAppearance(effectiveDelta), [effectiveDelta]);
	const resolvedUiEffects = appearance.uiEffects;
	const enabledUiEffectSet = useMemo<ReadonlySet<UiEffectId>>(
		() => new Set<UiEffectId>(resolvedUiEffects.enabledIds),
		[resolvedUiEffects.enabledIds],
	);
	const activeTheme = useMemo(
		() => resolveTheme(appearance.theme, themes.filter((t) => !t.builtin)),
		[appearance.theme, themes],
	);
	const mode = activeTheme.mode;
	const colors = useMemo(() => effectiveColors(activeTheme, appearance), [activeTheme, appearance]);

	// The mode lives on <html> as a class, for every `.dark`/`.light` rule
	// and variant. A LAYOUT effect (the vars below apply earlier): descendants'
	// passive effects run after it, so anything reading computed tokens
	// (the graph canvas) sees the new mode, and the swap lands before paint.
	useLayoutEffect(() => {
		const root = document.documentElement;
		root.classList.toggle("dark", mode === "dark");
		root.classList.toggle("light", mode === "light");
	}, [mode, initialTheme.mode]);

	// The vars apply on every change — stringified as the change signal.
	const vars = useMemo(() => appearanceVars(appearance, activeTheme), [appearance, activeTheme]);
	// A refreshed server layout can rewrite <html>'s class/style while the
	// mounted provider retains a newer local save. Reapply that live state
	// when the server-rendered palette changes, even within the same mode.
	const serverKey = useMemo(
		() => JSON.stringify(themeVars(effectiveColors(initialTheme, initialAppearance), initialTheme.mode)),
		[initialTheme, initialAppearance],
	);
	const key = useMemo(() => JSON.stringify([vars, serverKey]), [vars, serverKey]);
	// REMOVAL is half the job (owner repro, fix wave): a later write that
	// OMITS a var (empty font = factory, serif toggle back on) must clear
	// the previously-set inline value or the stale one wins forever. Every
	// name this effect has ever set is tracked; names absent from the new
	// set are removed so the stylesheet value returns.
	// An INSERTION effect: it runs before every layout effect of the
	// commit, descendants' included, so a descendant measuring text in a
	// layout effect (the adaptive question layout) already sees the new
	// font and sizes rather than the previous ones.
	const appliedNamesRef = useRef<Set<string>>(new Set());
	useInsertionEffect(() => {
		if (appliedRef.current === key) return;
		appliedRef.current = key;
		const root = document.documentElement;
		for (const name of staleVarNames([...appliedNamesRef.current], vars)) {
			root.style.removeProperty(name);
			appliedNamesRef.current.delete(name);
		}
		for (const [name, value] of Object.entries(vars)) {
			root.style.setProperty(name, value);
			appliedNamesRef.current.add(name);
		}
	}, [key, vars]);

	// Sync Cool UI attributes and intensity var onto <html> immediately so
	// CSS selectors and live slider previews react on the very next frame.
	useInsertionEffect(() => {
		const root = document.documentElement;
		const attrs = uiEffectRootAttrs(resolvedUiEffects);
		for (const [attr, value] of Object.entries(attrs)) {
			root.setAttribute(attr, value);
		}
		root.style.setProperty("--fx-intensity", String(resolvedUiEffects.intensity));
	}, [resolvedUiEffects]);

	// A changed Start expanded switch becomes the state of every block of
	// its kind, replacing any keyboard toggle of that kind.
	const expandByDefault = appearance.expandByDefault;
	const appliedExpandRef = useRef(expandByDefault);
	useEffect(() => {
		for (const kind of DISCLOSURE_KINDS) {
			if (expandByDefault[kind] !== appliedExpandRef.current[kind]) applyExpandByDefault(kind, expandByDefault[kind]);
		}
		appliedExpandRef.current = expandByDefault;
	}, [expandByDefault]);

	// The desktop shell's native chrome (window background, Windows/Linux
	// control overlay) follows the theme — absent in a browser.
	const background = colors.background;
	useEffect(() => {
		window.lh?.setAppearance?.({ mode, background });
	}, [mode, background]);

	const refreshThemes = useCallback(async () => {
		try {
			const res = await fetch("/api/themes");
			if (!res.ok) return;
			const body = (await res.json()) as { themes?: Theme[] };
			if (Array.isArray(body.themes)) setThemes(body.themes);
		} catch {
			/* the presets stay — not worth a crash */
		}
	}, []);

	// One catalog read per app load (the imported customs).
	useEffect(() => {
		if (!skipCatalog) void refreshThemes();
	}, [refreshThemes, skipCatalog]);

	const cancelPendingZoom = useCallback(() => {
		if (zoomTimerRef.current !== null) {
			clearTimeout(zoomTimerRef.current);
			zoomTimerRef.current = null;
		}
		zoomIntentRef.current++;
		previewSizeRef.current = null;
		if (mountedRef.current) {
			setPreviewProseSize(null);
			setZoomError(null);
		}
	}, []);

	useEffect(() => {
		mountedRef.current = true;
		const authority = writeOrder.current;
		authority.cancelPendingZoom = cancelPendingZoom;
		return () => {
			mountedRef.current = false;
			if (zoomTimerRef.current !== null) {
				clearTimeout(zoomTimerRef.current);
				zoomTimerRef.current = null;
			}
			zoomIntentRef.current++;
			if (authority.cancelPendingZoom === cancelPendingZoom) {
				authority.cancelPendingZoom = undefined;
			}
		};
	}, [cancelPendingZoom]);

	const flushZoom = useCallback(async (targetSize: number, intentSeq: number) => {
		const authority = writeOrder.current;
		while (authority.promptDeletion) await authority.promptDeletion;
		const previousTail = authority.dshSave;
		const priorInFlight = [...authority.inFlight];
		const done = settingsCompletion();
		authority.dshSave = done.promise;
		const ticket = ++authority.issued;
		authority.pendingWrites++;
		zoomInFlightRef.current++;
		try {
			if (previousTail) await previousTail;
			if (priorInFlight.length) await Promise.allSettled(priorInFlight);
			if (!mountedRef.current || zoomIntentRef.current !== intentSeq) return;
			const base = authority.record ? authority.record.appearance : canonicalAppearanceRef.current;
			const payload: AppearanceSettings = { ...base, proseFontSize: targetSize };
			const res = await fetch("/api/settings/appearance", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(payload),
			});
			if (!res.ok) {
				if (mountedRef.current && zoomIntentRef.current === intentSeq) {
					previewSizeRef.current = null;
					setPreviewProseSize(null);
					setZoomError({ kind: "http", status: res.status });
				}
				return;
			}
			const reply = (await res.json().catch(() => null)) as {
				settings?: UserSettings;
				fileAccessError?: string;
			} | null;
			if (!isConfirmedSettingsSection(reply, "appearance")) {
				if (mountedRef.current && zoomIntentRef.current === intentSeq) {
					previewSizeRef.current = null;
					setPreviewProseSize(null);
					setZoomError({ kind: "unconfirmed" });
				}
				return;
			}
			const stored = reply.settings;
			if (ticket >= authority.acknowledged) {
				authority.acknowledged = ticket;
				authority.record = stored;
				if (reply.fileAccessError !== undefined) authority.fileAccessError = reply.fileAccessError;
				for (const apply of authority.listeners) apply(stored, authority.fileAccessError ?? null);
				canonicalAppearanceRef.current = stored.appearance;
				if (mountedRef.current) setDelta(stored.appearance);
				if (typeof window !== "undefined") notifySettingsSaved("appearance");
			}
			if (mountedRef.current && zoomIntentRef.current === intentSeq) {
				previewSizeRef.current = null;
				setPreviewProseSize(null);
				setZoomError(null);
			}
		} catch {
			if (mountedRef.current && zoomIntentRef.current === intentSeq) {
				previewSizeRef.current = null;
				setPreviewProseSize(null);
				setZoomError({ kind: "unconfirmed" });
			}
		} finally {
			zoomInFlightRef.current--;
			authority.pendingWrites--;
			if (authority.dshSave === done.promise) authority.dshSave = undefined;
			done.resolve();
		}
	}, []);

	const adjustProseFontSize = useCallback((steps: number) => {
		if (!Number.isFinite(steps) || steps === 0) return;
		const confirmedBase = writeOrder.current.record
			? writeOrder.current.record.appearance
			: canonicalAppearanceRef.current;
		const confirmedSize = confirmedBase?.proseFontSize ?? FACTORY_SETTINGS.appearance.proseFontSize;
		const currentSize = previewSizeRef.current ?? confirmedSize;
		const nextSize = clampProseFontSize(currentSize + steps);
		if (nextSize === currentSize) return;
		if (zoomTimerRef.current !== null) {
			clearTimeout(zoomTimerRef.current);
			zoomTimerRef.current = null;
		}
		setZoomError(null);
		if (nextSize === confirmedSize && zoomInFlightRef.current === 0) {
			zoomIntentRef.current++;
			previewSizeRef.current = null;
			setPreviewProseSize(null);
			return;
		}
		const intentSeq = ++zoomIntentRef.current;
		previewSizeRef.current = nextSize;
		setPreviewProseSize(nextSize);
		zoomTimerRef.current = setTimeout(() => {
			zoomTimerRef.current = null;
			void flushZoom(nextSize, intentSeq);
		}, PROSE_ZOOM_DEBOUNCE_MS);
	}, [flushZoom]);

	const onAppearanceChange = useCallback((next: AppearanceSettings | undefined) => {
		// There is no startup settings GET to race this save: the layout
		// seeds the record synchronously into the provider's initial state.
		canonicalAppearanceRef.current = next;
		setPreviewUiEffects(null);
		setDelta(next);
	}, []);

	const saveUiEffects = useCallback(
		async (updater: (current: UiEffectsSettings | undefined) => UiEffectsSettings): Promise<boolean> => {
			const authority = writeOrder.current;
			while (authority.promptDeletion) await authority.promptDeletion;
			const previousTail = authority.dshSave;
			const priorInFlight = [...authority.inFlight];
			const done = settingsCompletion();
			authority.dshSave = done.promise;
			const ticket = ++authority.issued;
			authority.pendingWrites++;
			try {
				if (previousTail) await previousTail;
				if (priorInFlight.length) await Promise.allSettled(priorInFlight);
				const base = authority.record ? authority.record.appearance : canonicalAppearanceRef.current;
				const nextUiEffects = updater(base?.uiEffects);
				const payload: AppearanceSettings = { ...base, uiEffects: nextUiEffects };
				const res = await fetch("/api/settings/appearance", {
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(payload),
				});
				if (!res.ok) return false;
				const reply = (await res.json().catch(() => null)) as {
					settings?: UserSettings;
					fileAccessError?: string;
				} | null;
				if (!isConfirmedSettingsSection(reply, "appearance")) return false;
				const stored = reply.settings;
				if (ticket >= authority.acknowledged) {
					authority.acknowledged = ticket;
					authority.record = stored;
					if (reply.fileAccessError !== undefined) authority.fileAccessError = reply.fileAccessError;
					for (const apply of authority.listeners) apply(stored, authority.fileAccessError ?? null);
					canonicalAppearanceRef.current = stored.appearance;
					if (mountedRef.current) {
						setPreviewUiEffects(null);
						setDelta(stored.appearance);
					}
					if (typeof window !== "undefined") notifySettingsSaved("appearance");
				}
				return true;
			} catch {
				return false;
			} finally {
				authority.pendingWrites--;
				if (authority.dshSave === done.promise) authority.dshSave = undefined;
				done.resolve();
			}
		},
		[],
	);

	const uiEffectsContextValue = useMemo(
		() => ({
			resolved: resolvedUiEffects,
			enabledSet: enabledUiEffectSet,
			setPreview: setPreviewUiEffects,
			saveUiEffects,
		}),
		[resolvedUiEffects, enabledUiEffectSet, saveUiEffects],
	);

	const value = useMemo(
		() => ({
			appearance,
			delta: effectiveDelta,
			resolvedMode: mode,
			activeTheme,
			colors,
			themes,
			refreshThemes,
			onAppearanceChange,
			adjustProseFontSize,
		}),
		[appearance, effectiveDelta, mode, activeTheme, colors, themes, refreshThemes, onAppearanceChange, adjustProseFontSize],
	);
	const zoomErrorText = zoomError
		? `${uiText("Reading font size")} · ${zoomError.kind === "http" ? uiText("未能保存，请重试。") : uiText("未能确认保存。请重新打开设置，核对刚才的更改。")}`
		: null;
	return (
		<SettingsWriteOrderContext.Provider value={writeOrder}>
			<AppearanceContext.Provider value={value}>
				<UiEffectsContext.Provider value={uiEffectsContextValue}>
					{children}
					<AmbientPulseFrame />
					{enabledUiEffectSet.has("b2-ld-mesh-drift") && <MeshGradientOverlay active />}
					{enabledUiEffectSet.has("b2-ld-vignette-breath") && <BreathingVignetteOverlay active />}
					{!skipCatalog && <CoolUiPrompt />}
					{zoomError && zoomErrorText && (
						<div
							role="alert"
							data-testid="appearance-zoom-error"
							className="fixed right-4 bottom-4 z-50 flex w-[min(23rem,calc(100vw-2rem))] items-start gap-2.5 rounded-xl border border-border bg-popover p-3 text-xs text-popover-foreground shadow-lg"
						>
							<TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
							<div className="min-w-0 flex-1 space-y-0.5">
								<p className="font-medium leading-snug">{zoomErrorText}</p>
								{zoomError.kind === "http" && (
									<p className="text-muted-foreground">HTTP {zoomError.status}</p>
								)}
							</div>
							<button
								type="button"
								aria-label={uiText("关闭提示")}
								data-testid="appearance-zoom-error-dismiss"
								onClick={() => setZoomError(null)}
								className="shrink-0 cursor-pointer rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
							>
								<X aria-hidden="true" className="size-3.5" />
							</button>
						</div>
					)}
				</UiEffectsContext.Provider>
			</AppearanceContext.Provider>
		</SettingsWriteOrderContext.Provider>
	);
}
