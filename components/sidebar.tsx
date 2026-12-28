"use client";

import { useUiLanguage, useUiText } from "./ui-language";
import { createContext, memo, startTransition, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useOptimistic, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { MenuShell } from "@/components/menu-shell";
import { DeleteFolderDialog, DeleteSessionDialog, folderDeleteCopy, type DeleteDialogCopy } from "@/components/delete-session-dialog";
import { clearOpeningPrompt } from "@/components/opening-prompt";
import type { ChatDeleteMode, ThemeMode } from "@/src/core";
import { DumbbellIcon, FolderPlusIcon, PanelLeftCloseIcon, PanelLeftOpenIcon, PlusIcon, SearchIcon, SettingsIcon } from "lucide-react";
import { ActivitySection } from "@/components/activity-dock";
import { CoverageMenuBlock } from "@/components/extraction-coverage";
import { LhMark } from "@/components/lh-mark";
import { BrailleSpinner } from "@/components/braille-spinner";
import { KeyboardShortcuts } from "@/components/keyboard-shortcuts";
import { SettingsDialogProvider, useSettingsDialog } from "@/components/settings/settings-dialog.tsx";
import { Hint } from "@/components/ui/hint";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { buildSessionTree, flattenSessionTree, folderDeletionScope, placementOf, type FolderDeletionScope, type SessionTreeNode } from "@/src/core";
import { useSourceDirectory } from "@/components/source-directory";
import { SessionDestinationDialog } from "@/components/session-destination-dialog";
import { NewFolderRow, SidebarFolderContents, SidebarFolderRow, SidebarFolderRule, SIDEBAR_COMPACT_ROW, sidebarNameFont, sidebarRail, sidebarRowBox, useOpenFolders, useSidebarDrop } from "@/components/sidebar-folders";
import { useAppearance } from "@/components/settings/appearance";
import { SourceDragRow } from "@/components/source-folder-tree";
import { OverlayScrollArea } from "@/components/overlay-scroll";
import { useServerEvent, useServerResync } from "@/components/server-events";
import { NativeWorkspaceLayer, WorkspaceProvider, useWorkspace, isDsh } from "./dsh/workspace";
import { WorkspaceNav, WorkspaceFooter, CourseLibrary } from "./dsh/navigator";
import { WorkspacePanel } from "./dsh/panel";
import { MobileBeta, RetestMobile } from "./dsh/retest-mobile";
import type { ChatListItem } from "@/src/core";
import { kbdEventForAction } from "@/src/core";
import { notifySettingsSaved } from "@/components/settings-signal";
import { PluginWidgets } from "@/components/plugins";
import { PluginSidebarActions } from "@/components/plugin-chrome";
import { HostContentRootContext, HostRouteLifetimeProvider } from "@/components/host-content-root";
import { isInteractionScopeEligible } from "@/components/plugin-input-focus";
import { composingQuestionKey } from "@/components/plugin-question-keys";
import { InteractionLayersProvider, useInteractionLayers, useOptionalInteractionLayers } from "@/components/interaction-layers";
import { StartupMessage, type StartupMessageOffer } from "@/components/startup-message";

/**
 * Toggleable sidebar — NOT a modal drawer: no backdrop, no focus theft. It
 * sits inline next to the content and can stay open while working in a
 * session. Open state persists across pages (provider lives in the root
 * layout) and across reloads (localStorage).
 */

const STORAGE_KEY = "lh:sidebar-open";

/*
 * Narrow-window behavior (owner, 2026-09-17): below SIDEBAR_AUTOCLOSE the
 * sidebar would squeeze the page below the 640px window floor (the two
 * numbers compose: 640 + 288 sidebar = 928), so it auto-closes — and
 * auto-RESTORES when the window widens again (owner choice: the sidebar
 * pops back, not a manual re-open). The whole behavior is one expression:
 * rendered = pref && !narrow, where pref is the persisted user choice.
 * Manual closes persist and stay closed; auto-close does not touch the
 * preference. Opening the sidebar while narrow asks the Electron shell to
 * widen the window to the threshold (window.lh.expandWindow, IPC in
 * electron/main.cjs) — the resize listener flips `narrow` and the sidebar
 * appears. In the plain browser there is no window to widen and no
 * suppression — a narrow tab opens the sidebar if the user says so.
 *
 * Mirrors SIDEBAR_AUTOCLOSE in electron/main.cjs — keep in sync.
 */
import type { ChatGPTControlBridge, NativeSubscriptionControlBridge } from "@/src/core";
import type { MainUpdateState, UpdateState } from "@/components/settings/update-settings.tsx";
import type { MainCloseBehaviorBridge } from "@/components/settings/close-behavior-setting.tsx";
import { FilePathDropZone } from "@/components/file-path-drop-zone";
import { LargePdfAdviceProvider } from "@/components/large-pdf-advice";
import type { DesktopUIPreferences } from "@/components/ui-preferences";
export const SIDEBAR_AUTOCLOSE = 928;

// Module scope, guarded for SSR (the server has no navigator).
const IS_ELECTRON = typeof navigator !== "undefined" && navigator.userAgent.includes("Electron");

declare global {
	interface Window {
		/** Preload bridge (electron/preload.cjs) — Electron only, absent in the browser. */
		lh?: {
			/** Read-only host OS; determines the native-control gutter. */
			platform?: string;
			/** Resolve an OS-backed File without copying/uploading its contents. */
			getPathForFile?: (file: File) => string;
			/** Choose one original directory path, without reading its contents. */
			chooseAttachmentFolder?: () => Promise<string | null>;
			/** Open only the app-owned community plugins directory. */
			openPluginsFolder?: () => Promise<void>;
			onPrepareClose?: (save: (invalidate?: () => void) => Promise<boolean>, revocable?: boolean) => () => void;
			selectWorkspace?: () => Promise<string | null>;
			openWorkspaceFolder?: (space: string, at?: string) => Promise<void>;
			openHtmlPreview?: (ticket: string, filename: string, html: string) => Promise<void>;
			closeHtmlPreview?: (ticket: string) => Promise<void>;
			openDshNative?: (space?: string) => Promise<boolean>;
			hideDshNative?: () => Promise<void>;
			pinDshDictation?: () => Promise<string | false>;
			appendDshDictation?: (ticket: string, text: string) => Promise<boolean>;
			onDshNativeClosed?: (callback: () => void) => () => void;
			/** Host-owned device UI preferences. Not a plugin API. */
			uiPreferences?: DesktopUIPreferences;
			/** External Next desktop-dev uses the server's web connections. */
			subscriptionTransport?: "desktop" | "web";
			openSubscriptionBrowser?: (action: string) => Promise<void>;
			chatgpt?: ChatGPTControlBridge;
			subscriptions?: NativeSubscriptionControlBridge;
			/** Optional minimum viewport width in CSS pixels; no argument keeps the sidebar behavior. */
			expandWindow: (minimumCssWidth?: number) => void;
			/** Native chrome follows the active theme (theme wave): main sets
			 *  themeSource and repaints the window background / overlay. */
			setAppearance?: (a: { mode: ThemeMode; background: string }) => void;
			/** The zoom truth (owner round 7): subscribes to "lh:zoom" pushes; returns unsubscribe. */
			onZoom?: (cb: (factor: number) => void) => () => void;
			getZoom?: () => Promise<number>;
			/** Observational update events and a snapshot for late subscribers. */
			onUpdateStatus?: (cb: (status: UpdateState) => void) => () => void;
			mainUpdate?: (op: string) => Promise<MainUpdateState>;
			getUpdateState?: () => Promise<UpdateState>;
			takeUpdateHighlights?: () => Promise<NonNullable<UpdateState["installedHighlights"]> | null>;
			/** Windows DSH checks metadata only. The main process owns the active ticket. */
			checkForUpdates?: () => Promise<void>;
			downloadUpdate?: (ticket: number) => Promise<void>;
			cancelUpdate?: (ticket: number) => Promise<void>;
			installUpdate?: (ticket?: number) => void;
			onOpenSettings?: (cb: (section: string) => void) => () => void;
			takeStartupMessage?: () => Promise<StartupMessageOffer | null>;
			dismissStartupMessage?: (id: string) => Promise<boolean>;
			/** Windows Main close-window preference bridge (Main tray enabled only). */
			mainCloseBehavior?: MainCloseBehaviorBridge;
		};
	}
}

const SidebarContext = createContext<{ open: boolean; requestedOpen: boolean; toggle: () => void }>({
	open: false,
	requestedOpen: false,
	toggle: () => {},
});

export function useSidebar() {
	return useContext(SidebarContext);
}

export function SidebarProvider({ children, product = false }: { children: React.ReactNode; product?: boolean }) {
	useEffect(() => {
		const bridge = window.lh?.chatgpt;
		if (!bridge) return;
		const off = bridge.onChange((notifyCatalogReaders) => {
			if (notifyCatalogReaders !== false) notifySettingsSaved("keys");
		});
		notifySettingsSaved("keys"); // cover changes missed before this root-lifetime subscription
		return off;
	}, []);
	// Start closed so server and client first-render agree (no hydration
	// mismatch); the stored value is applied after mount.
	const [open, setOpen] = useState(false);
	const [narrow, setNarrow] = useState(false);
	const [mounted, setMounted] = useState(false);

	useEffect(() => {
		// Electron shell detection (merged chrome, 2026-09-17): keys the
		// .lh-electron CSS (app/globals.css) that turns the header bands
		// into the window's drag surface. Post-mount only — server HTML
		// and first client render must agree (no hydration mismatch),
		// and in the plain browser the class never appears.
		if (IS_ELECTRON) {
			document.documentElement.classList.add("lh-electron");
			document.documentElement.dataset.lhPlatform = window.lh?.platform ?? "";
		}

		// THE ZOOM TRUTH (owner round 7, 2026-10-05): ⌘±/⌘0 zoom the UI
		// (Electron zoomFactor) while the native traffic lights stay
		// physical-fixed — the CSS gutter lengths divide by this factor so
		// their RENDERED size never moves. getZoom covers the first-paint
		// race; every later change arrives as an lh:zoom push.
		const setZoomVar = (factor: number) =>
			document.documentElement.style.setProperty("--lh-zoom", String(factor));
		const off = window.lh?.onZoom?.(setZoomVar);
		void window.lh?.getZoom?.().then(setZoomVar);

		const stored = localStorage.getItem(STORAGE_KEY);
		// Default: open (first run introduces the sidebar).
		setOpen(stored === null ? true : stored === "1");
		if (typeof requestAnimationFrame !== "function" || typeof cancelAnimationFrame !== "function") {
			setMounted(true);
			return () => off?.();
		}
		const frame = requestAnimationFrame(() => setMounted(true));
		return () => { cancelAnimationFrame(frame); off?.(); };
	}, []);

	// Narrow-window auto-close/auto-restore (see SIDEBAR_AUTOCLOSE note):
	// fires only on actual resizes — a boolean compare, no layout work.
	// Both this and the mount effect land before the first paint, so a
	// narrow window never flashes the open sidebar on load.
	useEffect(() => {
		if (!IS_ELECTRON && !product) return; // plain-browser tabs open freely
		const onResize = () => setNarrow(window.innerWidth < SIDEBAR_AUTOCLOSE);
		onResize();
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, [product]);

	const [peek, setPeek] = useState(false);
	const toggle = useCallback(() => {
		if (product && narrow) { setPeek(value => !value); return; }
		// Opening while narrow (auto-closed, or the user's own closed-at-
		// narrow): ask the shell to widen to the threshold — the resize
		// listener flips `narrow` and the sidebar appears. The preference
		// persists like any other open, so a restart at a narrow width
		// still auto-restores when widened.
		if (narrow && !open) {
			localStorage.setItem(STORAGE_KEY, "0");
			setOpen(true);
			window.lh?.expandWindow();
			return;
		}
		setOpen((v) => {
			localStorage.setItem(STORAGE_KEY, v ? "0" : "1");
			return !v;
		});
	}, [narrow, open, product]);

	// ⌘B: the global shortcut dispatches kbdEventForAction("toggle-sidebar")
	// and the context answers on exactly that name — the shared spelling
	// is the fix for the interlude bug (the listener sat on the pre-
	// convention name "lh:toggle-sidebar" while the dispatcher sent
	// "lh:kbd-toggle-sidebar", so ⌘B silently did nothing; owner
	// 2026-09-25).
	useEffect(() => {
		const event = kbdEventForAction("toggle-sidebar");
		const onToggle = () => toggle();
		window.addEventListener(event, onToggle);
		return () => window.removeEventListener(event, onToggle);
	}, [toggle]);

	const sidebarContextValue = useMemo(
		() => ({ open: narrow ? product && peek : open, requestedOpen: open, toggle }),
		[narrow, product, peek, open, toggle],
	);

	return (
		<SidebarContext.Provider value={sidebarContextValue}>
			{/* transitions gated on mount: no slide-in flash on page load */}
			<div className={cn("flex h-dvh overflow-hidden", mounted
				? "motion-safe:[&_.sidebar-slide]:transition-[transform,opacity] motion-reduce:[&_.sidebar-motion]:transition-none [&_.sidebar-motion]:ease-[var(--lh-ease-apple)]"
				: "[&_.sidebar-motion]:transition-none")}>{children}</div>
		</SidebarContext.Provider>
	);
}

const sidebarToggleFootprint = (open: boolean) => cn("sidebar-motion h-9 shrink-0 transition-[width,margin] duration-[240ms] ease-[var(--lh-ease-apple)] motion-reduce:transition-none",
	open ? "w-0 -mr-3" : "w-9 mr-0 lh-closed-toggle");

/** Reserve the toggle's width and native traffic-light gutter
 * in a separate paint layer without adding a second control or drag mask. */
export function SidebarToggleSpacer() {
	const { open } = useSidebar();
	return <span aria-hidden="true" className={sidebarToggleFootprint(open)} />;
}

/** Hamburger for page headers — only visible when the sidebar is closed.
 *
 *  Keep both toggle footprints in sync with the sidebar width, including
 *  the macOS traffic-light gutter. The negative
 *  margin still cancels the header gap when open. */
export function SidebarToggle() {
	const uiText = useUiText();
	const { open, toggle } = useSidebar();
	return (
		<span className={cn(sidebarToggleFootprint(open), "lh-no-drag relative flex overflow-hidden")}>
			<Hint label={uiText("Open sidebar")} action="toggle-sidebar">
			<Button
				variant="ghost"
				size="icon"
				aria-label={uiText("Open sidebar")}
				aria-hidden={open}
				tabIndex={open ? -1 : 0}
				onClick={toggle}
				className={cn("sidebar-motion sidebar-slide duration-[240ms] motion-reduce:transition-none", open ? "pointer-events-none opacity-0" : "opacity-100")}
			>
				{/* Owner, round 6: size-4, SAME as the close glyph — the toggle
				    must not grow when the sidebar is closed (it did: size-5 here).
				    The small look is the standard, both directions. */}
				<PanelLeftOpenIcon className="size-4" />
			</Button>
			</Hint>
		</span>
	);
}

/**
 * The row's status indicator (owner, minimal-color round): the braille
 * spinner, ONLY while a teach turn is in flight — monochrome motion, the
 * terminal's own glyph, existing exactly as long as the work does and
 * vanishing the moment it ends. Every other state renders NOTHING:
 * phases only advance (all sessions end in Teaching — phase-as-signal was
 * decoration, now retired app-wide), and question-pending is the dominant
 * RESTING state of real sessions — a resting state has no scan value, so
 * the meta line's "Waiting for input" text carries it. Idle is the
 * absence of a signal, by design.
 */
function SessionStatus({ busy }: { busy: boolean }) {
	if (!busy) return null;
	return <BrailleSpinner />;
}

/** Compact "how long ago": "just now", "5m ago", "3h ago", "2d ago",
 *  then a plain date. How long a session has been WAITING matters more
 *  than an absolute timestamp. Beyond a week the date renders ISO
 *  (YYYY-MM-DD, zero-padded) — the international standard: unambiguous
 *  in any locale and it sorts (owner, typography round 5; the old
 *  M/D/YYYY was the US convention. A user-locale setting can come later
 *  — trivial, a format function swap). Pure — exported for tests. */
export function timeAgo(iso: string, now = new Date(), chinese = isDsh): string {
	const ms = now.getTime() - new Date(iso).getTime();
	if (ms < 60_000) return chinese ? "刚刚" : "just now";
	const min = Math.floor(ms / 60_000);
	if (min < 60) return chinese ? `${min} 分钟前` : `${min}m ago`;
	const h = Math.floor(min / 60);
	if (h < 24) return chinese ? `${h} 小时前` : `${h}h ago`;
	const d = Math.floor(h / 24);
	if (d < 7) return chinese ? `${d} 天前` : `${d}d ago`;
	const date = new Date(iso);
	const mm = String(date.getMonth() + 1).padStart(2, "0");
	const dd = String(date.getDate()).padStart(2, "0");
	return `${date.getFullYear()}-${mm}-${dd}`;
}

/** The row's second line: the state when a state exists (waiting/working),
 *  otherwise just how long ago. The message count is DROPPED (owner,
 *  typography round 5): it informed no decision — clutter. messageCount
 *  still rides the API payload, so this is a one-line flip back if it's
 *  ever wanted. */
function sessionMeta(chat: ChatListItem, uiText: (label: string) => string, chinese: boolean, now?: Date): string {
	const ago = timeAgo(chat.updatedAt, now, chinese);
	if (chat.compacting) return `${uiText("Compacting context")} · ${ago}`;
	if (chat.pendingQuestion) return `${uiText("Waiting for input")} · ${ago}`;
	if ((chat.kind ?? "teach") === "practice" && chat.pendingProblem) {
		return `${uiText("Problem waiting")} · ${ago}`;
	}
	if (chat.busy) return uiText("Working…");
	return ago;
}

/**
 * One session row: the status spinner (only while working), then title +
 * state-aware meta. Exported for render tests — pure function of the
 * list item.
 */
export const SessionRow = memo(function SessionRow({
	chat,
	active,
	opening = false,
	onOpen,
	onPrefetch,
	now,
	meta,
	kbdSelected = false,
	onContextMenu,
	depth = 0,
	compact = false,
}: {
	chat: ChatListItem;
	compact?: boolean;
	active: boolean;
	opening?: boolean;
	onOpen: () => void;
	/** Prefetch session route on hover/focus (optional so pure render tests stay router-free). */
	onPrefetch?: () => void;
	now?: Date;
	/** The list passes the formatted label, not a new Date on every refresh. */
	meta?: string;
	/** Folder depth in the sidebar tree (0 = unfiled). */
	depth?: number;
	/** Keyboard-cycle highlight (shortcut wave A: Alt+↑/↓ + Alt+Enter) —
	 *  visually distinct from the active session, which stays filled. */
	kbdSelected?: boolean;
	/** Right-click opens the context menu (wave 6: Rename / Delete). */
	onContextMenu?: (e: React.MouseEvent<HTMLButtonElement>) => void;
}) {
	const chinese = (useUiLanguage() ?? (isDsh ? "zh" : "en")) === "zh";
	const uiText = useUiText();
	return (
		<button
			type="button"
			onClick={onOpen}
			onPointerEnter={onPrefetch}
			onFocus={onPrefetch}
			onContextMenu={onContextMenu}
			data-testid={kbdSelected ? "session-row-kbd" : "session-row"}
			data-session-id={chat.id}
			data-opening={opening || undefined}
			aria-busy={opening || undefined}
			aria-current={active ? "page" : undefined}
			className={cn(
				"relative flex w-full items-center gap-2 pr-3 text-left hover:bg-accent active:scale-[0.98]",
				compact ? SIDEBAR_COMPACT_ROW : "py-2",
				(active || opening) && "bg-accent",
				kbdSelected && !active && "bg-accent/60 ring-1 ring-inset ring-border",
			)}
			style={{ paddingLeft: sidebarRowBox(depth).paddingLeft - (isDsh ? 6 : 0) }}
		>
			<SessionStatus busy={(chat.busy && (compact || !chat.pendingQuestion)) || chat.compacting} />
			<span className={cn("min-w-0 flex-1", opening && "lh-opening-pulse")}>
				<span className={cn("block truncate", sidebarNameFont(compact))}>{chat.title}</span>
				{!compact && <span className="block text-xs text-muted-foreground">{meta ?? sessionMeta(chat, uiText, chinese, now)}</span>}
			</span>
			{/* The dumbbell rides the FAR RIGHT (owner round 6, 2026-10-05) —
			    was left of the name; right-aligned keeps the titles flush with
			    the teaching rows and reads cleaner. */}
			{(chat.kind ?? "teach") === "practice" && (
				<DumbbellIcon className="size-3.5 shrink-0 text-muted-foreground/70" aria-label={uiText("Practice session")} />
			)}
		</button>
	);
});

/** Keeps SessionRow memoization effective inside SessionsSidebar without
 *  changing SessionRow's exported prop contract. */
const SidebarSessionRow = memo(function SidebarSessionRow({
	chat,
	depth,
	compact,
	active,
	opening,
	kbdSelected,
	meta,
	onOpenChat,
	onPrefetchChat,
	onContextMenuChat,
}: {
	chat: ChatListItem;
	depth: number;
	compact: boolean;
	active: boolean;
	opening: boolean;
	kbdSelected: boolean;
	meta: string | undefined;
	onOpenChat: (id: string) => void;
	onPrefetchChat: (id: string) => void;
	onContextMenuChat: (e: React.MouseEvent<HTMLButtonElement>, chat: ChatListItem) => void;
}) {
	const onOpen = useCallback(() => onOpenChat(chat.id), [onOpenChat, chat.id]);
	const onPrefetch = useCallback(() => onPrefetchChat(chat.id), [onPrefetchChat, chat.id]);
	const onContextMenu = useCallback(
		(e: React.MouseEvent<HTMLButtonElement>) => onContextMenuChat(e, chat),
		[onContextMenuChat, chat],
	);
	return (
		<SessionRow
			chat={chat}
			depth={depth}
			compact={compact}
			active={active}
			opening={opening}
			kbdSelected={kbdSelected}
			meta={meta}
			onOpen={onOpen}
			onPrefetch={onPrefetch}
			onContextMenu={onContextMenu}
		/>
	);
});

type RenamePhase = "editing" | "saving" | "failed";
type SidebarRename = { id: string; phase: RenamePhase; draft?: string };

/** Select all on entry, then Enter/blur commits and Esc discards.
 *  After a refused write, only a fresh Enter retries the retained draft. */
export function RenameRow({ chat, onCommit, onCancel, phase = "editing", retainedDraft, depth = 0, compact = false }: {
	chat: ChatListItem; onCommit: (next: string) => void; onCancel: () => void;
	phase?: RenamePhase; retainedDraft?: string; depth?: number; compact?: boolean;
}) {
	const chinese = (useUiLanguage() ?? (isDsh ? "zh" : "en")) === "zh";
	const uiText = useUiText();
	const [draft, setDraft] = useState(retainedDraft ?? chat.title);
	const feedbackId = useId();
	const feedback = phase === "saving" ? uiText("Saving title…")
		: phase === "failed" ? uiText("Rename failed. Press Enter to try again.") : "";
	const interactions = useOptionalInteractionLayers();
	const inputRef = useRef<HTMLInputElement | null>(null);
	const focusOnMount = useRef(phase === "editing");
	useEffect(() => {
		const el = inputRef.current;
		if (el && focusOnMount.current) {
			el.focus();
			el.select();
		}
	}, []);
	return (
		<div
			data-testid="session-rename-row"
			className={cn("relative flex w-full items-center bg-accent pr-3", compact ? (feedback ? "min-h-8 py-1" : SIDEBAR_COMPACT_ROW) : "py-2")}
			style={{ paddingLeft: sidebarRowBox(depth).paddingLeft - (isDsh ? 6 : 0) }}
		>
			{/* NOTHING MOVES (owner, polish round): an idle row renders no
			    status spacer (SessionStatus is null when not busy), so the
			    title starts at the row's own px-3 — 12px in. The old rename
			    row always carried a 14px spacer + gap + the input's border
			    and padding, landing the text ~41px in (and the meta with
			    it). The input here is borderless and padding-free at the
			    exact title x; the underline is the only editing cue. */}
			<span className="flex min-w-0 w-full flex-col">
				<input
					ref={inputRef}
					value={draft}
					spellCheck={false}
					readOnly={phase === "saving"}
					onChange={(e) => { if (phase !== "saving") setDraft(e.target.value); }}
					onBlur={() => { if (phase === "editing") onCommit(draft); }}
					onKeyDown={(e) => {
						if (e.key === "Enter" && phase === "editing") e.currentTarget.blur();
						if (e.key === "Enter" && phase === "failed") {
							// Retrying is a new explicit activation, not leaving the failed field.
							if (e.nativeEvent.isComposing || e.keyCode === 229 ||
								(interactions && !interactions.isElementEligible(e.currentTarget))) return;
							e.preventDefault();
							onCommit(draft);
						}
						if (e.key === "Escape") {
							if (interactions && !interactions.isElementEligible(e.currentTarget)) return;
							interactions?.claimEscape(e);
							e.stopPropagation(); // discard, not also the sidebar/chat chains
							if (phase !== "saving") onCancel();
						}
					}}
					aria-label={uiText("Rename session")}
					aria-describedby={feedback ? feedbackId : undefined}
					data-testid="session-rename-input"
					className={cn("w-full min-w-0 truncate border-0 border-b border-border bg-transparent px-0 text-foreground outline-none", compact ? sidebarNameFont(true) : "lh-input")}
				/>
				{!feedback && !compact && <span className="block truncate text-xs text-muted-foreground">{sessionMeta(chat, uiText, chinese)}</span>}
				<span id={feedbackId} data-testid="sidebar-rename-status" role="status" aria-atomic="true" className={cn(
					feedback ? "block text-xs" : "sr-only", phase === "failed" ? "text-destructive" : "text-muted-foreground",
				)}>{feedback}</span>
			</span>
		</div>
	);
}

/** The three-way kind filter (practice sessions, owner 2026-10-04):
 *  Teaching / All / Practice — a client-side filter over the same
 *  snapshot, persisted in localStorage, defaulting to All. */
export type SessionKindFilter = "teach" | "all" | "practice";
const KIND_FILTER_KEY = "lh:session-kind-filter";

function readSessionRows(body: unknown): ChatListItem[] {
	const rows = (body as { chats?: unknown } | null)?.chats;
	if (!Array.isArray(rows)) throw new Error("Missing session list");
	const ids = new Set<string>();
	for (const row of rows as unknown[]) {
		if (!row || typeof row !== "object") throw new Error("Invalid session row");
		const { id, title, updatedAt } = row as Partial<ChatListItem>;
		if (typeof id !== "string" || !id || ids.has(id) || typeof title !== "string" || typeof updatedAt !== "string") {
			throw new Error("Invalid session row");
		}
		ids.add(id);
	}
	return rows as ChatListItem[];
}

export function SessionKindFilterGroup({ kindFilter, setFilter, workspace }: {
	kindFilter: SessionKindFilter;
	setFilter: (filter: SessionKindFilter) => void;
	workspace: boolean;
}) {
	const uiText = useUiText();
	return (
		<div className="relative mx-3 flex items-center rounded-md border border-border/60 bg-background p-0.5" data-testid="session-kind-filter" role="group" aria-label={uiText("Filter sessions")}>
			<span
				aria-hidden="true"
				className="pointer-events-none absolute inset-y-0.5 left-0.5 w-[calc((100%-4px)/3)] rounded-sm bg-accent transition-transform duration-150 ease-[var(--lh-ease-apple)] motion-reduce:transition-none"
				style={{ transform: `translate3d(${(["teach", "practice", "all"] as const).indexOf(kindFilter) * 100}%, 0, 0)` }}
			/>
			{(["teach", "practice", "all"] as const).map((f) => (
				<button
					key={f}
					type="button"
					data-testid={`kind-filter-${f}`}
					aria-pressed={kindFilter === f}
					onClick={() => setFilter(f)}
					className={cn(
						"relative z-10 flex-1 rounded-sm px-2 py-1 text-[11px] uppercase tracking-wider transition-[color,transform] duration-100 active:scale-[0.98] focus-visible:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none motion-reduce:active:scale-100",
						kindFilter === f
							? "text-foreground"
							: "text-muted-foreground hover:text-foreground",
					)}
				>
					{workspace ? f === "teach" ? uiText("教学") : f === "all" ? uiText("全部") : uiText("练习") : f === "teach" ? uiText("Teaching") : f === "all" ? uiText("All") : uiText("Practice")}
				</button>
			))}
		</div>
	);
}

// The list also feeds dialogs, so keep nonvisual summary fields current.
// JSON recreates even unchanged per-session settings/model objects.
function reconcileSessionRows(previous: ChatListItem[] | null, rows: ChatListItem[]) {
	if (!previous) return rows;
	const byId = new Map(previous.map(row => [row.id, row]));
	const next = rows.map(row => {
		const old = byId.get(row.id);
		if (!old || old.title !== row.title || old.updatedAt !== row.updatedAt || old.kind !== row.kind
			|| old.busy !== row.busy || old.compacting !== row.compacting || old.pendingQuestion !== row.pendingQuestion
			|| old.pendingProblem !== row.pendingProblem || old.messageCount !== row.messageCount || old.phase !== row.phase
			|| old.createdAt !== row.createdAt || !!old.settings !== !!row.settings
			|| old.settings?.thinkingLevel !== row.settings?.thinkingLevel
			|| old.settings?.model?.provider !== row.settings?.model?.provider
			|| old.settings?.model?.id !== row.settings?.model?.id) return row;
		return old;
	});
	return previous.length === next.length && next.every((row, i) => row === previous[i]) ? previous : next;
}

function SessionsSidebar() {
	const uiText = useUiText();
	const chinese = (useUiLanguage() ?? (isDsh ? "zh" : "en")) === "zh";
	const w = useWorkspace();
	const { appearance: { compactSessionList } } = useAppearance();
	const interactions = useInteractionLayers();
	const { open, toggle } = useSidebar();
	const [chats, setChats] = useState<ChatListItem[] | null>(null);
	const [now, setNow] = useState<Date>(() => new Date());
	const [query, setQuery] = useState("");
	const [kindFilter, setKindFilter] = useState<SessionKindFilter>("all");
	const [kbdId, setKbdId] = useState<string | null>(null);
	const [announceWalk, setAnnounceWalk] = useState(false);
	const [showWalkRecovery, setShowWalkRecovery] = useState(false);
	const [movingId, setMovingId] = useState<string | null>(null);
	const moving = movingId ? chats?.find(c => c.id === movingId) : null;
	const [mobileId, setMobileId] = useState<string | null>(null);
	const mobileCourse = mobileId ? chats?.find(c => c.id === mobileId) : null;
	const workspaceScope = w?.state ? w.state.active ?? null : undefined;
	const [walkScope, setWalkScope] = useState(workspaceScope);
	if (walkScope !== workspaceScope) {
		// A new workspace starts a new search walk, even if the query stays.
		setWalkScope(workspaceScope);
		setKbdId(null);
		setMovingId(null);
		setMobileId(null);
	}
	useEffect(() => {
		const stored = window.localStorage.getItem(KIND_FILTER_KEY);
		if (stored === "teach" || stored === "all" || stored === "practice") setKindFilter(stored);
	}, []);
	const setFilter = useCallback((f: SessionKindFilter) => {
		if (f !== kindFilter) setKbdId(null);
		setKindFilter(f);
		window.localStorage.setItem(KIND_FILTER_KEY, f);
	}, [kindFilter]);
	const pathname = usePathname();
	const router = useRouter();
	const { open: openSettings } = useSettingsDialog();

	/* New session (owner, 2026-09-13): NO POST — the button opens the
	   sessionless draft view; the session is created only when the first
	   message is sent (and that message becomes its title). Search: a
	   client-side filter over the poll snapshot — no server round trip. */
	const newSession = useCallback(() => {
		router.push("/chat/new");
	}, [router]);

	/* FUZZY (owner round 8, 2026-10-05): subsequence match ranked by
	 * fuzzyScore — prefix beats word-boundary beats scattered. FOLDERS
	 * (approved plan): the list is the shared source organization's tree;
	 * the type filter still narrows sessions first, search keeps matching
	 * titles only, and each tree level ranks by match while searching.
	 * Outside search every level orders by recent activity. Any active
	 * filter or search hides folders without matches. */
	const { directory, failure: folderFailure, clearFailure: clearFolderFailure, reportFailure: reportFolderFailure, change: changeFolders } = useSourceDirectory(open);
	const organization = directory?.organization;
	const { openFolders, setOpen: setFolderOpen } = useOpenFolders();
	const searching = query.trim() !== "";
	// Search shows every folder open; collapsing one there affects only that
	// search, never the remembered open/closed state.
	const [searchFolds, setSearchFolds] = useState<{ query: string; ids: ReadonlySet<string> }>({ query: "", ids: new Set() });
	const searchFolded = useCallback((id: string) => searchFolds.query === query && searchFolds.ids.has(id), [searchFolds, query]);
	const isFolderOpen = useCallback((id: string) => searching ? !searchFolded(id) : openFolders.has(id), [searching, searchFolded, openFolders]);
	const toggleFolder = useCallback((id: string) => {
		if (searching) {
			setSearchFolds((previous) => {
				const ids = new Set(previous.query === query ? previous.ids : []);
				if (ids.has(id)) ids.delete(id); else ids.add(id);
				return { query, ids };
			});
			return;
		}
		setFolderOpen(id, !openFolders.has(id));
	}, [searching, query, openFolders, setFolderOpen]);
	const inWorkspace = Boolean(w?.state);
	const workspaceCourses = w?.state?.courses;
	const workspaceActive = w?.state?.active;
	const tree = useMemo(() => {
		if (!chats) return null;
		const include = kindFilter === "all" ? undefined : (c: ChatListItem) => (c.kind ?? "teach") === kindFilter;
		const inSpace = inWorkspace && workspaceCourses ? chats.filter(c => workspaceCourses[c.id]?.spaceId === workspaceActive) : chats;
		return buildSessionTree(inSpace, organization, { query, include });
	}, [chats, kindFilter, organization, query, inWorkspace, workspaceCourses, workspaceActive]);
	const rows = useMemo(() => tree && flattenSessionTree(tree, isFolderOpen), [tree, isFolderOpen]);
	// The keyboard walk follows the visible session rows in tree order.
	const shown = useMemo(() => rows?.flatMap((r) => r.type === "session" ? [r.session] : []) ?? null, [rows]);

	const rowMeta = useMemo(() => {
		if (!shown || compactSessionList) return null;
		return new Map(shown.map(chat => [chat.id, sessionMeta(chat, uiText, chinese, now)]));
	}, [shown, compactSessionList, uiText, chinese, now]);

	const [listRead, setListRead] = useState<"loading" | "ready" | "failed" | "retrying" | "recovered">("loading");
	const listReadId = useId();
	const retryButton = useRef<HTMLButtonElement>(null);
	const retryFocusFrom = useRef<HTMLButtonElement | null>(null);
	const refreshInFlightRef = useRef<Set<string> | null>(null);
	const refresh = useCallback(async () => {
		// In-flight coalesce (S6): event bursts may land several refresh
		// calls at once — one fetch serves them all; anything newer arrives
		// with the next event's fetch.
		if (refreshInFlightRef.current) return;
		const removedDuringRead = refreshInFlightRef.current = new Set<string>();
		setListRead(previous => previous === "failed" ? "retrying" : previous);
		try {
			const res = await fetch("/api/chats", { cache: "no-store" });
			if (!res.ok) throw new Error("Session list request refused");
			const rows = readSessionRows(await res.json());
			const focused = retryButton.current;
			if (focused && document.activeElement === focused) retryFocusFrom.current = focused;
			setNow(new Date());
			const fetched = removedDuringRead.size ? rows.filter(row => !removedDuringRead.has(row.id)) : rows;
			setChats(previous => reconcileSessionRows(previous, fetched));
			setListRead(previous => previous === "retrying" ? "recovered" : "ready");
		} catch {
			// A failure is not an empty list. Keep any last valid snapshot.
			setListRead("failed");
		} finally {
			refreshInFlightRef.current = null;
		}
	}, []);

	/* Instant rename propagation (2026-09-17): the chat header's rename
	   commits dispatch lh:chat-renamed; patch the snapshot in place instead
	   of waiting for the 2.5s poll. */
	useEffect(() => {
		const onRenamed = (e: Event) => {
			const { id, title } = (e as CustomEvent<{ id: string; title: string }>).detail;
			setChats((prev) => (prev ? prev.map((c) => (c.id === id && c.title !== title ? { ...c, title } : c)) : prev));
		};
		window.addEventListener("lh:chat-renamed", onRenamed);
		return () => window.removeEventListener("lh:chat-renamed", onRenamed);
	}, []);

	/* INSTANT TURN-STATE (owner, sidebar round 2026-10-02): the open
	   session broadcasts lh:turn-state the instant its turn starts
	   (submitted — the optimistic machine's own flip) and at settle —
	   busy mirrors the server's own definition (isTurnRunning), so the
	   patch is exact: spinner up the moment the action happens, cleared
	   and refetched once at settle (title/order move with turns). The
	   events channel is the backstop for everything only the server
	   knows: other windows, wake turns in unopened sessions. A start on
	   a chat not yet in the snapshot (a brand-new session) = one
	   immediate refresh instead of a patch. */
	const chatsRef = useRef(chats);
	chatsRef.current = chats;
	useEffect(() => {
		const onTurnState = (e: Event) => {
			const { id, running } = (e as CustomEvent<{ id: string; running: boolean }>).detail;
			if (running) {
				if (chatsRef.current?.some((c) => c.id === id)) {
					setNow(new Date());
					setChats((prev) => (prev ? prev.map((c) => (c.id === id && !c.busy ? { ...c, busy: true } : c)) : prev));
				} else {
					void refresh(); // the brand-new session: it isn't in the snapshot yet
				}
				return;
			}
			setNow(new Date());
			setChats((prev) => (prev ? prev.map((c) => (c.id === id && c.busy ? { ...c, busy: false } : c)) : prev));
			void refresh(); // settle: the server snapshot is now truthful — land it now
		};
		window.addEventListener("lh:turn-state", onTurnState);
		return () => window.removeEventListener("lh:turn-state", onTurnState);
	}, [refresh]);

	/* PUSH (architecture S6, 2026-10-02): the 2.5s poll is RETIRED — the
	   last standing network poll in the app. List truth arrives as
	   events: chats-changed (create/rename/delete — the list-SHAPE
	   writes), and turn-started/turn-settled for EVERY chat (unfiltered:
	   any chat's turn flips busy/order/phase in this list). Announced
	   fetches ride the 250ms trailing debounce (the S4/S5 law); resync
	   (reconnect / dev-restart) is immediate. lh:turn-state +
	   lh:chat-renamed stay for same-tab INSTANTS — local beats any
	   round-trip. */
	const refreshRef = useRef(refresh);
	refreshRef.current = refresh;
	const eventDebounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const scheduleEventRefresh = () => {
		if (eventDebounceRef.current) clearTimeout(eventDebounceRef.current);
		eventDebounceRef.current = setTimeout(() => {
			eventDebounceRef.current = undefined;
			void refreshRef.current();
		}, 250);
	};
	useServerEvent("chats-changed", scheduleEventRefresh);
	useServerEvent("turn-started", scheduleEventRefresh);
	useServerEvent("turn-settled", scheduleEventRefresh);
	useServerEvent("compaction-changed", scheduleEventRefresh);
	useServerResync(() => void refreshRef.current());
	useEffect(
		() => () => {
			if (eventDebounceRef.current) clearTimeout(eventDebounceRef.current);
		},
		[],
	);

	/* ── Keyboard seams (shortcut wave A, 2026-09-17; search-walk round
	   2026-10-10) ── ⌘⇧F focuses the search field — and THE SEARCH OWNS THE
	   WALK: ↑/↓ cycle the filtered list (wrap — "cycle"), Enter opens the
	   walked row, or the FIRST match when nothing is walked (owner,
	   2026-10-10 — the quick-open pattern: ⌘⇧F, type, Enter, done). The
	   Alt+↑/↓/↵ global cycle was RETIRED the same round: barely used,
	   felt laggy. The selected lesson ID survives reordering from live
	   updates; its current index is used only to walk the visible rows.
	   Hovering doesn't claim; a click or an open clears the selection. */
	const kbdIndex = kbdId === null ? -1 : (shown?.findIndex(row => row.id === kbdId) ?? -1);
	// Keep the existing visual pick and navigation rules. Retire only the
	// spoken feedback if the picked row goes away until the next arrow key.
	if (announceWalk && kbdIndex < 0) setAnnounceWalk(false);
	const announcedTitle = announceWalk ? shown?.[kbdIndex]?.title : undefined;
	const canRecoverWalk = open && kbdId !== null && kbdIndex < 0 && Boolean(shown?.length);
	if (showWalkRecovery && !canRecoverWalk) setShowWalkRecovery(false);
	const walkRecovery = showWalkRecovery && canRecoverWalk;
	// Mark a click immediately. Next owns cancellation and the real active
	// course, so an interrupted transition cannot leave a stale selection.
	const [opening, setOpening] = useOptimistic<string | null>(null);
	// Keep row callbacks stable without exposing an abandoned render to clicks.
	const navigation = useRef({ opening, pathname, router, setOpening });
	useLayoutEffect(() => {
		navigation.current = { opening, pathname, router, setOpening };
	}, [opening, pathname, router, setOpening]);
	const prefetchCourse = useCallback((id: string) => {
		navigation.current.router?.prefetch?.(`/chat/${id}`);
	}, []);
	const openCourse = useCallback((id: string) => {
		const { opening, pathname, router, setOpening } = navigation.current;
		setKbdId(null);
		const href = `/chat/${id}`;
		if (opening === id || (!opening && pathname === href)) return;
		startTransition(() => {
			setOpening(id);
			router.push(href);
		});
	}, []);
	const searchRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);

	// The context menu measures the right-clicked row on its first hidden pass.
	const [ctxChatId, setCtxChatId] = useState<string | null>(null);
	const ctxAnchorRef = useRef<HTMLElement | null>(null);
	const [renameEdit, setRenameEdit] = useState<SidebarRename | null>(null);
	const renameRef = useRef<SidebarRename | null>(null);
	const replaceRenameEdit = useCallback((next: SidebarRename | null) => {
		renameRef.current = next;
		setRenameEdit(next);
	}, []);
	const [deleting, setDeleting] = useState<ChatListItem | null>(null);

	const openContext = useCallback((e: React.MouseEvent<HTMLButtonElement>, chat: ChatListItem) => {
		e.preventDefault(); // suppress the native menu
		ctxAnchorRef.current = e.currentTarget;
		setCtxFolderId(null);
		setCtxChatId(chat.id);
	}, []);

	// The menu contract (agent-section's): any pointerdown outside the menu
	// or its row closes it; Esc is CLAIMED so it never also aborts a turn
	// or folds the sidebar. Right-clicking another row re-anchors: its
	// pointerdown closes this menu, its contextmenu opens the next.
	useEffect(() => {
		if (ctxChatId === null) return;
		const onPointerDown = (e: PointerEvent) => {
			if (!interactions.isElementEligible(document.querySelector<HTMLElement>('[data-testid="session-context-menu"]'))) return;
			const target = e.target as Node;
			if (target instanceof Element && target.closest("[data-lh-menu]")) return;
			if (ctxAnchorRef.current?.contains(target)) return;
			setCtxChatId(null);
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [ctxChatId, interactions]);

	// Keep the ordinary title PUT and announce only accepted titles. Refusal
	// belongs to this edit, not a session the user has since started renaming.
	const commitRename = useCallback(async (edit: SidebarRename, next: string) => {
		if (renameRef.current !== edit || edit.phase === "saving") return;
		const t = next.trim();
		if (t === "") { replaceRenameEdit(null); return; }
		const { id } = edit;
		const attempt: SidebarRename = { id, phase: "saving", draft: next };
		replaceRenameEdit(attempt);
		try {
			const res = await fetch(`/api/chats/${id}`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: t }),
			});
			if (!res.ok) throw new Error(`rename failed: ${res.status}`);
			if (renameRef.current === attempt) replaceRenameEdit(null);
			window.dispatchEvent(new CustomEvent("lh:chat-renamed", { detail: { id, title: t } }));
		} catch (err) {
			console.error("rename failed:", err); // keep the old saved title
			if (renameRef.current === attempt) replaceRenameEdit({ ...attempt, phase: "failed" });
		}
	}, [replaceRenameEdit]);

	// Delete success: patch the list instantly (the poll is the backstop),
	// navigate home if the open session died (the chat view unmounts —
	// drafts die with it, no orphan bubbles), and announce the graph
	// revision so the graph view refetches (deletion is the one writer
	// the status poll can't see — no run ever transitions some→none).
	const onDeleted = useCallback(
		(id: string, _mode: ChatDeleteMode, graphRevision: number) => {
			clearOpeningPrompt(id);
			setDeleting(null);
			// This already-running read may still contain the acknowledged deletion.
			refreshInFlightRef.current?.add(id);
			setChats((prev) => (prev ? prev.filter((c) => c.id !== id) : prev));
			if (pathname === `/chat/${id}`) router.push("/");
			window.dispatchEvent(new CustomEvent("lh:graph-revision", { detail: { revision: graphRevision } }));
		},
		[pathname, router],
	);

	useEffect(() => {
		const onFocusSearch = () => {
			if (interactions.getActiveModal() || interactions.getTopLayer()?.kind === "popup") return;
			if (!open) toggle();
			// A clipped (overflow-hidden) input still focuses — the sidebar's
			// slide-in doesn't gate the keystroke.
			requestAnimationFrame(() => { if (isInteractionScopeEligible(searchRef.current, interactions)) searchRef.current?.focus(); });
		};
		window.addEventListener("lh:kbd-sessions-search", onFocusSearch);
		return () => window.removeEventListener("lh:kbd-sessions-search", onFocusSearch);
	}, [open, toggle, interactions]);

	// Follow the chosen row if a refresh moves it within the visible list.
	useEffect(() => {
		if (kbdId === null || kbdIndex < 0) return;
		listRef.current?.querySelector(`[data-session-id="${CSS.escape(kbdId)}"]`)?.scrollIntoView({ block: "nearest" });
	}, [kbdId, kbdIndex]);

	useEffect(() => {
		if (!open) return;
		void refresh();
		// Opening + navigation refetch; while open, the events channel owns
		// freshness (S6) — no interval, nothing standing.
	}, [open, pathname, refresh]);

	useLayoutEffect(() => {
		const from = retryFocusFrom.current;
		if (!from || (listRead !== "recovered" && listRead !== "ready")) return;
		retryFocusFrom.current = null;
		const active = document.activeElement;
		const search = searchRef.current;
		if (open && (active === document.body || active === from) && search && isInteractionScopeEligible(search, interactions)) {
			search.focus({ preventScroll: true });
		}
	}, [listRead, open, interactions]);

	const showListRetry = listRead === "failed" || listRead === "retrying";
	const listReadText = listRead === "loading" ? (w ? uiText("正在加载…") : uiText("Loading…"))
		: listRead === "failed" ? uiText(chats === null
			? "Could not load the session list."
			: "Could not refresh the session list. Showing the last loaded list.")
		: listRead === "retrying" ? uiText("Retrying…")
		: listRead === "recovered" ? uiText("Session list loaded.") : "";

	/* ── Folders (approved plan): drag to move, right-click a folder for
	   Rename / New subfolder / Delete. ── */
	const folderDrop = useSidebarDrop(organization, changeFolders);
	const [creatingFolder, setCreatingFolder] = useState<{ parentId: string | null } | null>(null);
	const beginFolderCreation = (parentId: string | null) => setCreatingFolder(current =>
		current?.parentId === parentId ? current : { parentId });
	const finishFolderCreation = () => setCreatingFolder(current => current === creatingFolder ? null : current);
	// A collapsed branch can unmount its input without retiring the creation.
	// Invalidate the pending acknowledgement only on an actual draft edit.
	const folderDraftRevision = useRef(0);
	const editFolderDraft = () => { folderDraftRevision.current++; };
	const createFolder = async (name: string) => {
		if (!creatingFolder) return;
		const revision = folderDraftRevision.current;
		await changeFolders({ action: "create-folder", name, parentId: creatingFolder.parentId });
		if (folderDraftRevision.current === revision) finishFolderCreation();
	};
	const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
	const [ctxFolderId, setCtxFolderId] = useState<string | null>(null);
	const [deletingFolder, setDeletingFolder] = useState<{ id: string; name: string; copy: DeleteDialogCopy; scope: FolderDeletionScope } | null>(null);
	const folderAnchorRef = useRef<HTMLElement | null>(null);
	const openFolderContext = (e: React.MouseEvent<HTMLButtonElement>, id: string) => {
		e.preventDefault();
		folderAnchorRef.current = e.currentTarget;
		setCtxChatId(null);
		setCtxFolderId(id);
	};
	useEffect(() => {
		if (ctxFolderId === null) return;
		const onPointerDown = (e: PointerEvent) => {
			if (!interactions.isElementEligible(document.querySelector<HTMLElement>('[data-testid="folder-context-menu"]'))) return;
			const target = e.target as Node;
			if (target instanceof Element && target.closest("[data-lh-menu]")) return;
			if (folderAnchorRef.current?.contains(target)) return;
			setCtxFolderId(null);
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [ctxFolderId, interactions]);
	// A folder deletion's success: the session Delete's, for every session
	// that went (list patch, home if the open one died, graph refetch).
	const onFolderDeleted = useCallback(({ deletedChatIds, graphRevision }: { deletedChatIds: string[]; graphRevision: number }) => {
		setDeletingFolder(null);
		const gone = new Set(deletedChatIds);
		for (const id of gone) clearOpeningPrompt(id);
		setChats((prev) => (prev ? prev.filter((c) => !gone.has(c.id)) : prev));
		const openId = pathname.startsWith("/chat/") ? pathname.slice("/chat/".length) : null;
		if (openId !== null && gone.has(openId)) router.push("/");
		window.dispatchEvent(new CustomEvent("lh:graph-revision", { detail: { revision: graphRevision } }));
	}, [pathname, router]);
	// The folder Delete (owner, 2026-11-18): the folder, its subfolders and
	// every session inside go — practice sessions hidden by the type filter
	// included — after the session dialog's confirmation; imported notes
	// inside move to the parent. A folder without sessions goes at once.
	const deleteFolder = (id: string) => {
		if (!directory) return;
		const organization = directory.organization;
		const folder = organization.folders.find((f) => f.id === id);
		const scope = folderDeletionScope(directory, id);
		if (!folder || !scope) return;
		setCtxFolderId(null);
		clearFolderFailure();
		if (scope.chatIds.length === 0) {
			void fetch(`/api/graph/sources/folders/${encodeURIComponent(id)}?mode=preserve-graph`, {
				method: "DELETE",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(scope),
			})
				.then(async (res) => { if (!res.ok) reportFolderFailure(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `Could not delete the folder (${res.status}).`); })
				.catch(() => reportFolderFailure("Could not delete the folder — network error."));
			return;
		}
		const copy = folderDeleteCopy({
			sessions: scope.chatIds.length,
			subfolders: scope.folderIds.length - 1,
			notes: scope.noteIds.length,
			parentName: folder.parentId === null ? null : organization.folders.find((f) => f.id === folder.parentId)?.name ?? null,
		});
		setDeletingFolder({ id, name: folder.name, copy, scope });
	};

	const renderTree = (nodes: SessionTreeNode<ChatListItem>[], depth: number): React.ReactNode => nodes.map((node, index) => {
		if (node.type === "session") {
			const c = node.session;
			const placedIn = organization ? placementOf(organization, c.id)?.folderId ?? null : null;
			const edit = renameEdit?.id === c.id ? renameEdit : null;
			return (
				<SourceDragRow key={c.id} kind="source" id={c.id} name={c.title} enabled={Boolean(organization) && !edit}
					className="relative" style={{ marginLeft: sidebarRowBox(depth).marginLeft }} {...folderDrop.dropProps(placedIn)}>
					{edit ? (
						<RenameRow
							chat={c}
							depth={depth}
							compact={compactSessionList}
							phase={edit.phase}
							retainedDraft={edit.draft}
							onCommit={(next) => void commitRename(edit, next)}
							onCancel={() => { if (renameRef.current === edit && edit.phase !== "saving") replaceRenameEdit(null); }}
						/>
					) : (
						<SidebarSessionRow
							chat={c}
							depth={depth}
							compact={compactSessionList}
							active={pathname === `/chat/${c.id}`}
							opening={opening === c.id}
							kbdSelected={kbdId === c.id}
							meta={rowMeta?.get(c.id)}
							onOpenChat={openCourse}
							onPrefetchChat={prefetchCourse}
							onContextMenuChat={openContext}
						/>
					)}
				</SourceDragRow>
			);
		}
		const folder = node.folder;
		const folderOpen = isFolderOpen(folder.id);
		const creatingHere = creatingFolder?.parentId === folder.id;
		const contentsShown = folderOpen && (node.children.length > 0 || creatingHere);
		return (
			<div key={folder.id} data-testid={`sidebar-folder-branch-${folder.id}`} className="relative" {...folderDrop.dropProps(folder.id)}>
				{/* Adjacent folders share one rule. Expanded folders use the
				    same outer rules, with no line under the folder heading. */}
				{nodes[index - 1]?.type !== "folder" && <SidebarFolderRule depth={depth} edge="top" />}
				{/* Keep the guide joined to the bottom rule below the last item. */}
				{contentsShown && (
					<div aria-hidden="true" data-testid={`sidebar-folder-thread-${folder.id}`} className="pointer-events-none absolute top-[23px] bottom-0 w-px bg-border/50"
						style={{ left: sidebarRail(depth) }} />
				)}
				<SidebarFolderRow
					folder={folder}
					depth={depth}
					open={folderOpen}
					compact={compactSessionList}
					draggable={Boolean(organization)}
					dropActive={folderDrop.dropTarget === folder.id}
					renaming={renamingFolderId === folder.id}
					onToggle={() => toggleFolder(folder.id)}
					onContextMenu={(e) => openFolderContext(e, folder.id)}
					onRename={(name) => changeFolders({ action: "rename-folder", id: folder.id, name })}
					onRenameDone={() => setRenamingFolderId(null)}
				/>
				<SidebarFolderContents open={contentsShown}>{() => <>
					{folderOpen && creatingHere && (
						<NewFolderRow depth={depth + 1} compact={compactSessionList} onDone={finishFolderCreation}
							onDraftChange={editFolderDraft} onCreate={createFolder} />
					)}
					{renderTree(node.children, depth + 1)}
				</>}</SidebarFolderContents>
				<SidebarFolderRule depth={depth} edge="bottom" />
			</div>
		);
	});

	return <>
		{opening !== null && <div aria-hidden="true" data-testid="route-progress" className="lh-route-progress" />}
		<aside
			className={cn("sidebar-motion relative shrink-0 overflow-hidden transition-[width] duration-[240ms] ease-[var(--lh-ease-apple)] motion-reduce:transition-none",
				open ? "w-72 bg-background" : "pointer-events-none z-20 w-0")}
			aria-hidden={!open}
			inert={!open}
		>
			<div className={cn("sidebar-motion sidebar-slide flex h-full w-72 shrink-0 flex-col border-r bg-background duration-[240ms] ease-[var(--lh-ease-apple)] motion-reduce:transition-none",
				open ? "opacity-100" : "pointer-events-none opacity-0")}
				style={{ transform: open ? "none" : "translate3d(-100%, 0, 0)" }}>
				{/* LH wordmark — the owner's header; close toggle sits at the edge.
				    Merged chrome (2026-09-17): in Electron this band is the
				    window's drag surface and starts after the traffic lights
				    (.lh-lights-gutter); in the browser those classes are inert. */}
				<div className="lh-drag lh-lights-gutter flex items-center justify-between px-4 py-3">
					{/* The owner's mark (2026-09-17) replaces the "LH" text — still the
					    home link, still vertically centered by the band's items-center.
					    The 92px .lh-lights-gutter keeps it clear of the traffic lights
					    with the lights' own edge-inset as the gap. */}
					{/* Hover mirrors the ghost toggle buttons (owner ask, 2026-09-17):
					    same size-9 chip geometry, same hover:bg-accent treatment. */}
					<Hint
						// Kept (owner, subtlety round 2026-09-25) but to the RIGHT
						// of the logo, carrying its real shortcut: ⌘G jumps to
						// the graph view (keyboard-shortcuts routes it to "/",
						// the same destination as this logo).
						label={uiText("Home")}
						action="jump-graph"
						side="right"
					>
						<Link
							href="/"
							aria-label={uiText("Home")}
							className="lh-no-drag flex size-9 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50"
						>
							<LhMark className="size-6" />
						</Link>
					</Hint>
					{w && <span className="ds ds-brand">DSH <b>{uiText("Learn")}</b></span>}
					<Hint label={uiText("Close sidebar")} action="toggle-sidebar">
						<Button
							variant="ghost"
							size="icon"
							aria-label={uiText("Close sidebar")}
							onClick={toggle}
							className="lh-no-drag"
						>
							<PanelLeftCloseIcon className="size-4" />
						</Button>
					</Hint>
				</div>

				<WorkspaceNav />
				{/* Core doors always lead explicit plugin sidebar placements. */}
				<PluginSidebarActions>
					<Hint label={w ? uiText("新建课程") : uiText("Teaching")} action="new-session" side="right">
					<button
						type="button"
						data-testid="new-session"
						onClick={() => void newSession()}
						className="flex min-w-0 w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-xs uppercase tracking-wider text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					>
						<PlusIcon className="size-3 shrink-0" />
						<span className="min-w-0 truncate">{w ? uiText("新建课程") : uiText("Teaching")}</span>
						<span className="sr-only">{uiText("create a new teaching session")}</span>
					</button>
					</Hint>
					<Hint label={w ? uiText("新建练习") : uiText("Practice")} side="right">
					<button
						type="button"
						data-testid="new-session-practice"
						onClick={() => router.push("/chat/new?mode=practice")}
						className="flex min-w-0 w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-xs uppercase tracking-wider text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					>
						<DumbbellIcon className="size-3 shrink-0" />
						<span className="min-w-0 truncate">{w ? uiText("新建练习") : uiText("Practice")}</span>
						<span className="sr-only">{uiText("create a new practice session")}</span>
					</button>
					</Hint>
				</PluginSidebarActions>

				<div className="mx-3 mb-2 flex items-center gap-2">
					<span className="text-xs uppercase tracking-widest text-muted-foreground/70">{w ? uiText("课程") : uiText("Sessions")}</span>
					<Hint label={uiText("Search sessions")} action="sessions-search" side="bottom">
					<span className="relative flex-1">
						<Input
							ref={searchRef}
							data-testid="session-search"
							value={query}
							onBlur={() => { setAnnounceWalk(false); setShowWalkRecovery(false); }}
							onChange={(e) => {
								setQuery(e.target.value);
								// A changed query starts a new walk, not a retained pick.
								setKbdId(null);
							}}
							// THE SEARCH OWNS THE WALK (owner, 2026-10-10 — the
							// retired Alt+↑/↓/↵ cycle's successor): ↑/↓ cycle the
							// filtered rows (wrap), Enter opens the walked row —
							// or the FIRST match when nothing is walked (the
							// quick-open pattern) — then blurs (focus returns to
							// the app per the Enter law; the query stays for
							// re-searching). Esc leaves the search (owner,
							// keyboard wave): blur back to normal, and claim the
							// key so the window Esc chain (dictation / abort)
							// doesn't also fire.
							onKeyDown={(e) => {
								if (composingQuestionKey(e)) return;
								if (e.key === "Escape") {
									if (!interactions.isElementEligible(e.currentTarget)) return;
									interactions.claimEscape(e);
									e.stopPropagation();
									setShowWalkRecovery(false);
									e.currentTarget.blur();
									return;
								}
								// Modified keys belong to the surface (⇧↵ etc.).
								if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
								if (!shown?.length) return;
								if (e.key === "ArrowDown" || e.key === "ArrowUp") {
									// The rows move, not the caret.
									e.preventDefault();
									const dir = e.key === "ArrowDown" ? 1 : -1;
									setAnnounceWalk(true);
									setKbdId(previous => {
										const i = shown.findIndex(row => row.id === previous);
										const n = shown.length;
										const next = i < 0 ? (dir === 1 ? 0 : n - 1) : (i + dir + n) % n;
										return shown[next]!.id;
									});
									return;
								}
								if (e.key === "Enter") {
									e.preventDefault();
									// A disappeared selection is not consent to open the
									// first match. Keep focus so a new arrow can reselect.
									const target = shown[kbdId === null ? 0 : kbdIndex];
									if (!target) {
										if (canRecoverWalk && e.currentTarget.ownerDocument.activeElement === e.currentTarget)
											setShowWalkRecovery(true);
										return;
									}
									openCourse(target.id);
									e.currentTarget.blur();
								}
							}}
							placeholder={w ? uiText("搜索课程…") : uiText("Search…")}
							aria-label={uiText("Search sessions")}
							className="h-6 rounded-sm border-border bg-background pl-6 text-xs placeholder:text-muted-foreground/60"
						/>
						<SearchIcon className="pointer-events-none absolute left-1.5 top-1/2 size-3 -translate-y-1/2 text-muted-foreground/70" />
					</span>
					</Hint>
					{organization && (
						<Hint label={uiText("Add folder")} side="bottom">
							<button
								type="button"
								aria-label={uiText("Add folder")}
								data-testid="sidebar-add-folder"
								onClick={() => beginFolderCreation(null)}
								className="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
							>
								<FolderPlusIcon className="size-3.5" />
							</button>
						</Hint>
					)}
				</div>

				{/* The three-way filter, HEADING THE LIST (owner round 8b,
				    2026-10-05 — moved below the search): it scopes what the
				    list shows, so it sits directly above it as a caption row;
				    search stays the top muscle-memory target. Order: Teaching /
				    Practice / All — the real modes first, "All" as the escape
				    hatch on the right, mirroring the create-buttons above.
				    Persisted client-side. */}
				<div data-testid="session-kind-filter-band" className="pb-2">
					<SessionKindFilterGroup kindFilter={kindFilter} setFilter={setFilter} workspace={!!w} />
				</div>

				{folderFailure && (
					<div role="alert" data-testid="sidebar-folder-error" className="mx-3 mt-2 flex items-start gap-2 text-xs text-error">
						<span className="min-w-0 flex-1">{folderFailure}</span>
						<button type="button" onClick={clearFolderFailure} className="shrink-0 text-muted-foreground hover:text-foreground">{uiText("Dismiss")}</button>
					</div>
				)}

				<p role="status" aria-atomic="true" data-testid="session-search-selection"
					className={walkRecovery ? "mx-3 mb-2 text-xs text-muted-foreground" : "sr-only"}>
					{walkRecovery ? uiText("Selection unavailable. Use ↑/↓.")
						: announcedTitle ? uiText("Keyboard selection: {title}").replace("{title}", () => announcedTitle) : ""}
				</p>

				<OverlayScrollArea scrollRef={listRef} edgeOnly={isDsh} data-testid="session-list" className="flex flex-col overscroll-contain" {...folderDrop.containerProps}>
					<div className={showListRetry ? "mx-3 mb-2 rounded-md border bg-card p-2 text-xs"
						: listRead === "loading" ? "px-4 py-4 text-xs text-muted-foreground" : "sr-only"}>
						<p id={listReadId} role="status" aria-atomic="true" data-testid="sidebar-list-status">{listReadText}</p>
						{showListRetry && <button ref={retryButton} type="button" data-testid="sidebar-list-retry"
							aria-label={uiText("Retry loading the session list")} aria-describedby={listReadId}
							aria-disabled={listRead === "retrying" || undefined}
							onClick={() => { if (listRead === "failed") void refresh(); }}
							className="mt-2 rounded-sm border bg-background px-2 py-1 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 aria-disabled:opacity-50">
							{uiText("Retry")}
						</button>}
					</div>
					{(creatingFolder?.parentId === null || (rows !== null && rows.length > 0)) && (
						// isolate: the folder rules sit at z-10 above the rows; keep that
						// inside this list so they don't paint over a floating side question
						// dragged over the sidebar.
						<div data-testid="session-rows" className="isolate">
							{creatingFolder?.parentId === null && (
								<NewFolderRow depth={0} compact={compactSessionList}
									onDone={finishFolderCreation}
									onDraftChange={editFolderDraft} onCreate={createFolder} />
							)}
							{renderTree(tree ?? [], 0)}
						</div>
					)}
					{rows && rows.length === 0 && !showListRetry && (
						<div className="px-4 py-4 text-xs text-muted-foreground">
							{w ? query.trim() ? uiText("没有匹配的课程") : uiText("还没有课程") : query.trim() ? uiText("No sessions match.") : uiText("No sessions yet.")}
						</div>
					)}
					{/* Empty space below the list: drop here to move out of all folders. */}
					{organization && (
						<div data-testid="sidebar-root-drop" aria-label={uiText("Move outside folders")} data-drop-active={folderDrop.dropTarget === null}
							className={cn("min-h-16 flex-1 transition-colors", folderDrop.dropTarget === null && "bg-accent/30")}
							{...folderDrop.dropProps(null)} />
					)}
				</OverlayScrollArea>

					{/* Background agents (owner, sidebar round): the section is
					    ALWAYS here — empty means empty (the header sits alone); it
					    populates and grows when processes run. The session list is
					    flex-1, so this pins to the bottom. Sidebar closed = the
					    learner opted out (no ambient signal, user decision). */}
					<ActivitySection />
					<WorkspaceFooter />

					{/* Settings entry (settings-app wave): same row language as
					    New session — quiet, bottom-pinned, opens the centered
					    dialog (also mod+, in the keyboard registry). */}
					<div className={w ? "px-[11px] pb-3" : "px-3 pb-3 pt-1"}>
						<Hint label={w ? uiText("设置") : uiText("Settings")} action="open-settings" side="right">
							<button
								type="button"
								onClick={() => openSettings()}
								data-testid="settings-entry"
								className="flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs uppercase tracking-wider text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
							>
								<SettingsIcon className="size-3" />
								{w ? uiText("设置") : uiText("Settings")}
								{process.env.LH_DSH_MAIN_BUILD && <span title={process.env.LH_DSH_MAIN_BUILD}
									className="ml-2 rounded border border-current px-1.5 py-0.5 text-[10px] font-semibold text-primary">MAIN</span>}
							</button>
						</Hint>
					</div>
				</div>

				{/* MenuShell owns placement, focus and arrow navigation. */}
				{ctxChatId !== null && (
					<MenuShell onClose={() => { setCtxChatId(null); return "closed"; }}
						anchorRef={ctxAnchorRef}
						testid="session-context-menu"
						preferredSide="down"
						menuClass="flex w-52 flex-col gap-0.5 rounded-xl border bg-card p-2 text-xs shadow-xl"
					>
						{/* Management actions first, then extraction coverage. */}
						<button
							type="button"
							data-testid="ctx-rename"
							onClick={() => {
								replaceRenameEdit({ id: ctxChatId, phase: "editing" });
								setCtxChatId(null);
							}}
							className="flex items-center rounded-lg px-2.5 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
						>
							{uiText("Rename")}
						</button>
						{organization && organization.folders.length > 0 && (
							<button type="button" data-testid="ctx-move" onClick={() => {
								setMovingId(ctxChatId);
								setCtxChatId(null);
							}} className="flex items-center rounded-lg px-2.5 py-1.5 text-left text-foreground transition-colors hover:bg-accent">
								{uiText("Move to folder…")}
							</button>
						)}
						{/* Export as Markdown (owner, release polish 2026-10-06): the
					    session-markdown engine's user-facing debut — same-origin
						    anchor download; the route's Content-Disposition names the
						    file. Sits with the management actions, above Delete (the
						    destructive action stays last — the danger-fence law). */}
						<button
							type="button"
							data-testid="ctx-export-md"
							onClick={() => {
								const chatId = ctxChatId;
								setCtxChatId(null);
								const a = document.createElement("a");
								a.href = `/api/chats/${chatId}/markdown`;
								a.download = ""; // the route's filename wins
								document.body.appendChild(a);
								a.click();
								a.remove();
							}}
							className="flex items-center rounded-lg px-2.5 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
						>
							{uiText("Export as Markdown…")}
						</button>
						{w?.state && <button type="button" data-testid="ctx-to-phone" aria-haspopup="dialog"
							onClick={() => { setMobileId(ctxChatId); setCtxChatId(null); }}
							className="flex items-center rounded-lg px-2.5 py-1.5 text-left text-foreground transition-colors hover:bg-accent">
							{uiText("带到手机")}…<MobileBeta />
						</button>}
						<button
							type="button"
							data-testid="ctx-delete"
							onClick={() => {
								const target = chats?.find((c) => c.id === ctxChatId);
								if (target) setDeleting(target);
								setCtxChatId(null);
							}}
							className="flex items-center rounded-lg px-2.5 py-1.5 text-left text-muted-foreground/80 transition-colors hover:bg-accent hover:text-foreground"
						>
							{uiText("Delete…")}
						</button>
						{chats?.some((c) => c.id === ctxChatId && c.kind !== "practice") && (
							<>
								<div className="my-0.5 border-t border-border/60" aria-hidden="true" />
								<CoverageMenuBlock chatId={ctxChatId} />
							</>
						)}
					</MenuShell>
				)}

				{/* The folder menu (approved plan): Rename, New subfolder, Delete.
				    Delete only removes folders that are empty everywhere and
				    otherwise explains why, keeping the menu open. */}
				{ctxFolderId !== null && (
					<MenuShell onClose={() => { setCtxFolderId(null); return "closed"; }}
						anchorRef={folderAnchorRef}
						testid="folder-context-menu"
						preferredSide="down"
						menuClass="flex w-52 flex-col gap-0.5 rounded-xl border bg-card p-2 text-xs shadow-xl"
					>
						<button
							type="button"
							data-testid="folder-ctx-rename"
							onClick={() => { setRenamingFolderId(ctxFolderId); setCtxFolderId(null); }}
							className="flex items-center rounded-lg px-2.5 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
						>
							{uiText("Rename")}
						</button>
						<button
							type="button"
							data-testid="folder-ctx-new-subfolder"
							onClick={() => {
								const id = ctxFolderId;
								setCtxFolderId(null);
								if (searching) setSearchFolds((previous) => ({ query, ids: new Set([...(previous.query === query ? previous.ids : [])].filter((f) => f !== id)) }));
								else setFolderOpen(id, true);
								beginFolderCreation(id);
							}}
							className="flex items-center rounded-lg px-2.5 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
						>
							{uiText("New subfolder")}
						</button>
						<button
							type="button"
							data-testid="folder-ctx-delete"
							onClick={() => deleteFolder(ctxFolderId)}
							className="flex items-center rounded-lg px-2.5 py-1.5 text-left text-muted-foreground/80 transition-colors hover:bg-accent hover:text-foreground"
						>
							{uiText("Delete")}
						</button>
					</MenuShell>
				)}

				{mobileCourse && w?.state && <RetestMobile key={mobileCourse.id} course={mobileCourse}
					space={w.state.active} close={() => setMobileId(null)} />}
				{moving && organization && <SessionDestinationDialog key={moving.id} chat={moving} organization={organization}
					onClose={() => setMovingId(null)}
					onMove={async (parentId, trail) => {
						await changeFolders({ action: "move", kind: "source", id: moving.id, parentId });
						for (const id of trail) setFolderOpen(id, true);
						if (searching) setSearchFolds(previous => ({
							query: previous.query, ids: new Set([...previous.ids].filter(id => !trail.includes(id))),
						}));
					}} />}

				{/* The two-option delete dialog (wave 6) — portaled to body
				    by the component itself, lives here for state locality. */}
				<DeleteSessionDialog
					chat={deleting}
					onClose={() => setDeleting(null)}
					onDeleted={onDeleted}
				/>
				<DeleteFolderDialog
					folder={deletingFolder}
					onClose={() => setDeletingFolder(null)}
					onStale={(message) => {
						setDeletingFolder(null);
						reportFolderFailure(message);
					}}
					onDeleted={onFolderDeleted}
				/>
		</aside>
	</>;
}

/** The app frame: sidebar inline + content. Rendered once in the root layout. */
/** The product owns a single lesson. Its sidebar reads that lesson only,
 * with the same row, turn-state notifications and toggle as the full app. */
function ProductSidebar({ pathname }: { pathname: string }) {
	const uiText = useUiText();
	const { open, toggle } = useSidebar();
	const router = useRouter();
	const [chat, setChat] = useState<ChatListItem>();
	const [failed, setFailed] = useState(false);
	const [revision, setRevision] = useState(0);
	useEffect(() => {
		const current = new AbortController();
		void fetch("/api/chats", { cache: "no-store", signal: current.signal, redirect: "error" })
			.then(async response => {
				if (!response.ok) throw new Error("Lesson unavailable");
				const { chats } = await response.json() as { chats: ChatListItem[] };
				if (!current.signal.aborted) { setChat(chats[0]); setFailed(false); }
			}).catch(() => { if (!current.signal.aborted) setFailed(true); });
		const update = () => setRevision(value => value + 1);
		window.addEventListener("lh:turn-state", update);
		return () => { current.abort(); window.removeEventListener("lh:turn-state", update); };
	}, [pathname, revision]);
	const url = chat ? "/chat/" + encodeURIComponent(chat.id) : "/chat/new";
	const active = pathname === url;
	const onOpen = () => {
		if (!active) router.push(url);
		if (window.innerWidth < SIDEBAR_AUTOCLOSE) toggle();
	};
	return <>
		{open && <button type="button" aria-label={uiText("Dismiss sidebar")} onClick={toggle}
			className="fixed inset-0 z-30 bg-foreground/10 min-[928px]:hidden" />}
		<aside className={cn("sidebar-motion relative shrink-0 overflow-hidden transition-[width] duration-[240ms] ease-[var(--lh-ease-apple)] motion-reduce:transition-none max-[928px]:fixed max-[928px]:inset-y-0 max-[928px]:z-40",
			open ? "w-72 bg-background" : "pointer-events-none z-20 w-0")} aria-hidden={!open} inert={!open}>
			<div className={cn("sidebar-motion sidebar-slide flex h-full w-72 shrink-0 flex-col border-r bg-background duration-[240ms] ease-[var(--lh-ease-apple)] motion-reduce:transition-none",
				open ? "opacity-100" : "pointer-events-none opacity-0")}
				style={{ transform: open ? "none" : "translate3d(-100%, 0, 0)" }}>
				<div className="lh-drag lh-lights-gutter flex items-center justify-between px-4 py-3">
					<span className="grid size-9 place-items-center"><LhMark className="size-6" /></span>
					<Hint label={uiText("Close sidebar")} action="toggle-sidebar">
						<Button variant="ghost" size="icon" aria-label={uiText("Close sidebar")} onClick={toggle} className="lh-no-drag">
							<PanelLeftCloseIcon className="size-4" />
						</Button>
					</Hint>
				</div>
				<div className="px-5 py-2 text-xs uppercase tracking-widest text-muted-foreground/70">{uiText("Teaching")}</div>
				{chat ? <SessionRow chat={chat} active={active} onOpen={onOpen} onPrefetch={() => router?.prefetch?.(url)} /> :
					!failed && <button type="button" onClick={onOpen}
						className={cn("flex items-center gap-2 px-5 py-3 text-sm hover:bg-accent", active && "bg-accent")}>
						<PlusIcon className="size-3.5" />{uiText("New session")}
					</button>}
				{failed && <Button type="button" variant="ghost" onClick={() => setRevision(value => value + 1)}>{uiText("Reload lesson")}</Button>}
				<div className="mt-auto p-5 text-xs text-muted-foreground">{uiText("DSH · Private Beta")}</div>
			</div>
		</aside>
	</>;
}

export function AppShell({ children, product = false }: { children: React.ReactNode; product?: boolean }) {
	const [contentRoot, setContentRoot] = useState<HTMLElement | null>(null);
	const pathname = usePathname();
	return (
		<HostRouteLifetimeProvider pathname={pathname}>
		<HostContentRootContext.Provider value={contentRoot}>
			<InteractionLayersProvider>{product ? <>
				<ProductSidebar pathname={pathname} />
				<div className="relative isolate min-w-0 flex-1" ref={setContentRoot}>{children}</div>
				<KeyboardShortcuts product />
			</> : <WorkspaceProvider><SettingsDialogProvider>
				<LargePdfAdviceProvider>
					<SessionsSidebar />
					<FilePathDropZone className="relative isolate min-w-0 flex-1" onContentRoot={setContentRoot}>{children}</FilePathDropZone>
					<WorkspacePanel />
				</LargePdfAdviceProvider>
				<CourseLibrary />
				<NativeWorkspaceLayer />
				{/* The single document-level keydown listener (keyboard wave A) —
				    after the content in the tree, but it's window-level so order only
				    matters for the events it dispatches, never for DOM priority. */}
				<KeyboardShortcuts />
				<PluginWidgets />
				<StartupMessage />
			</SettingsDialogProvider></WorkspaceProvider>}</InteractionLayersProvider>
		</HostContentRootContext.Provider>
		</HostRouteLifetimeProvider>
	);
}
