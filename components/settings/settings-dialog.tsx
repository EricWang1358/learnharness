"use client";
/**
 * THE SETTINGS DIALOG (settings-app wave, 2026-09-20): the thin settings
 * page graduated into the designed surface — a centered modal over
 * everything, left section nav + one scrolling content column.
 *
 * Owner decisions this wave:
 * - Dialog, not a page: opens over whatever screen you're on (the payoff:
 *   appearance edits restyle the chat LIVE behind the dialog). Escape,
 *   backdrop, and ✕ all close. Modal-only — /settings redirects, so
 *   nothing links into a dead surface.
 * - Left section nav in the app's mono chrome, with small decorative
 *   Lucide icons for the built-in sections; active = bg-accent. Icons
 *   inherit the row's color, without a separate palette.
 * - The dialog is surface-agnostic by construction: the sections talk to
 *   /api/settings* and localStorage only, so this shell can be re-mounted
 *   as a true OS window in the Electron round with near-zero churn.
 *
 * The record + the single `write` seam moved here from the thin page:
 * one record instance for the whole dialog, sections write through it,
 * switching sections never refetches.
 */

import { useUiText } from "../ui-language";
import {
	createContext,
	startTransition,
	useCallback,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type ReactElement,
	type ReactNode,
} from "react";
import { BotIcon, KeyIcon, KeyboardIcon, PaletteIcon, PlugIcon, PuzzleIcon, SettingsIcon, SparklesIcon, WaypointsIcon, type LucideIcon } from "lucide-react";
import { LanguagePicker, useChangeLanguage } from "../ui-language";
import { HostDialog } from "@/components/host-dialog";
import { PluginIdentityIcon } from "@/components/plugin-icon";
import { useInteractionLayers, useOptionalInteractionLayers, type CloseOutcome } from "@/components/interaction-layers";
import {
	CURRENT_SETTINGS_VERSION,
	resolveExpandByDefault,
	type AppearanceSettings,
	type CompactionSettings,
	type DisclosureKind,
	type GraphSettings,
	type PluginInfo,
	type UserSettings,
} from "@/src/core";
import { useAppearance } from "./appearance.tsx";
import {
	isConfirmedSettingsSection,
	newWriteOrder,
	settingsCompletion,
	SettingsWriteOrderContext,
} from "./write-order.ts";
import { SettingsSection } from "./controls.tsx";
import { UpdateSettings } from "./update-settings.tsx";
import { LegacyArchive } from "@/components/legacy-archive";
import { AgentSection, composePromptSwitch } from "./agent-section.tsx";
import type { ModelsSettings } from "@/src/core";
import { MENU_CLOSE_EVENT, MENU_OPEN_EVENT } from "@/components/menu-shell";
import { notifySettingsSaved } from "@/components/settings-signal";
import { KeysSection } from "./keys-section.tsx";
import { MicIcon } from "lucide-react";
import { DshVoiceSettings } from "./dsh-voice.tsx";
import { DshSettings, DshOpenFile, dshWindows, dshFrame } from "./dsh-panel.tsx";
import { MainCloseBehaviorSetting } from "./close-behavior-setting.tsx";
import { FlavorSettings, PermissionSetting } from "../dsh/flavor";
import { SlidersHorizontal } from "lucide-react";
import { UserRound, DatabaseZap, Workflow, FileCode, BookOpenText, GraduationCap, RotateCcw } from "lucide-react";
import { ClassroomPreferencesPanel } from "./classroom-preferences";
import { replaySettingsEdit } from "./pending-edits";
import { TeachingPreferencesPanel } from "./teaching-preferences";
import { useSettingDestination, useSettingsFinder } from "./settings-finder";
import { SettingsNotice, VoiceActivityNotice, VoiceSettingsNotice, type SettingsIssue } from "./settings-notice";
import { PreferenceDefaultsPanel } from "./preference-defaults";
import { Hint } from "@/components/ui/hint";
import { AppearanceSection, GraphSection, StartExpandedSwitches } from "./appearance-section.tsx";
import { UiEffectsSection } from "./ui-effects-section.tsx";
import { KeyboardSection } from "./keyboard-section.tsx";
import { PluginsSection } from "./plugins-section.tsx";
import { PluginSettingsPage } from "./plugin-settings-page.tsx";
import { usePlugins } from "@/components/plugins";
import { ChatGPTUIProvider } from "./chatgpt-connection.tsx";
import { NativeSubscriptionUIProvider } from "./subscription-connections.tsx";

/** Owner (2026-09-20): hints earn their place — mechanics-explaining
 *  prose is out; only the keyboard note stays (storage location is a
 *  real question users ask). */
const SECTIONS = [
	{ id: "keys", label: "Providers", icon: KeyIcon },
	{ id: "agent", label: "Agent", icon: BotIcon },
	{ id: "appearance", label: "Appearance", icon: PaletteIcon },
	{ id: "ui-effects", label: "UI Effects", icon: SparklesIcon },
	{ id: "graph", label: "Graph", icon: WaypointsIcon },
	{ id: "keyboard", label: "Keyboard", icon: KeyboardIcon, hint: "Stored on this device" },
	{ id: "general", label: "General", icon: SettingsIcon },
] as const;
type SectionId = (typeof SECTIONS)[number]["id"] | "flavor" | "voice" | "classroom" | "teaching" | "defaults" | "account" | "presets" | "skills" | "plugins" | "core-plugins" | `plugin:${string}`;
const dshSections = [
	{ id: "account", label: "账号与余额", icon: UserRound },
	{ id: "general", label: "通用设置", icon: SettingsIcon },
	{ id: "keys", label: "模型", icon: DatabaseZap },
	{ id: "presets", label: "Agent 预设", icon: Workflow },
	{ id: "skills", label: "技能", icon: FileCode },
	{ id: "voice", label: "语音输入", icon: MicIcon },
	{ id: "flavor", label: "风味", icon: SlidersHorizontal },
	{ id: "agent", label: "教学与模型分工", icon: BotIcon },
	{ id: "teaching", label: "学习偏好", icon: GraduationCap },
	{ id: "classroom", label: "阅读与作答", icon: BookOpenText },
	{ id: "appearance", label: "外观", icon: PaletteIcon },
	{ id: "ui-effects", label: "UI 特效", icon: SparklesIcon },
	{ id: "graph", label: "知识图谱", icon: WaypointsIcon },
	{ id: "keyboard", label: "快捷键", icon: KeyboardIcon },
	{ id: "defaults", label: "恢复默认设置", icon: RotateCcw },
] as const;

/** `open(section?, row?)` — the optional ROW deep-links into the Keys
 *  section with that row unfolded (zero-keys wave: the dictation error's
 *  click lands on the Deepgram row). `row` is the KEY ID (the env-var
 *  name, e.g. DEEPGRAM_API_KEY — KeysSection's openRow state), not the
 *  row's testid. */
const DialogContext = createContext<{ open: (section?: string, row?: string) => void }>({ open: () => {} });
const WriteOrderContext = SettingsWriteOrderContext;

/** AppShell-level mount: the sidebar row and the mod+, chord call this.
 *  `open(section)` lands the dialog on a specific section (the first-run
 *  setup flow deep-links to Keys when no provider key exists yet). */
export function SettingsDialogProvider({
	children,
}: {
	children: React.ReactNode;
}) {
	const interactions = useInteractionLayers();
	const layerId = useId();
	const parentWriteOrder = useContext(WriteOrderContext);
	const localWriteOrder = useRef(newWriteOrder());
	const writeOrder = parentWriteOrder ?? localWriteOrder;
	const [show, setShow] = useState(false);
	const [landOn, setLandOn] = useState<SectionId>("keys");
	const [landOnRow, setLandOnRow] = useState<string | null>(null);
	const [navigationRequest, setNavigationRequest] = useState(0);
	const open = useCallback((section?: string, row?: string) => {
		// Returning to this singleton is a bounded request, not a forced pop.
		// Controlled layers may accept closure before React commits it.
		if (interactions.getLayer(layerId) && interactions.popTo(layerId) !== "closed") return;
		interactions.invalidateOpening();
		setNavigationRequest(request => request + 1);
		setLandOn(section ? section as SectionId : "keys");
		setLandOnRow(row ?? null);
		setShow(true);
	}, [interactions, layerId]);
	const close = useCallback((): CloseOutcome => { setShow(false); return "closed"; }, []);
	useEffect(() => window.lh?.onOpenSettings?.((section) => open(section)), [open]);
	useEffect(() => {
		const onPluginSettings = (event: Event) => {
			const pluginId: unknown = (event as CustomEvent<unknown>).detail;
			if (typeof pluginId === "string") open(`plugin:${pluginId}`);
		};
		const onOpenSection = (event: Event) => {
			const section: unknown = (event as CustomEvent<unknown>).detail;
			if (typeof section === "string") open(section);
		};
		window.addEventListener("lh:open-plugin-settings", onPluginSettings);
		window.addEventListener("lh:open-settings", onOpenSection);
		return () => {
			window.removeEventListener("lh:open-plugin-settings", onPluginSettings);
			window.removeEventListener("lh:open-settings", onOpenSection);
		};
	}, [open]);
	const dialogContextValue = useMemo(() => ({ open }), [open]);
	return (
		<ChatGPTUIProvider><NativeSubscriptionUIProvider><WriteOrderContext.Provider value={writeOrder}><DialogContext.Provider value={dialogContextValue}>
			{children}
			{show && (
				<SettingsDialog onClose={close} initialSection={landOn} initialRow={landOnRow} navigationRequest={navigationRequest} layerId={layerId} />
			)}
		</DialogContext.Provider></WriteOrderContext.Provider></NativeSubscriptionUIProvider></ChatGPTUIProvider>
	);
}

export function useSettingsDialog() {
	return useContext(DialogContext);
}

function SettingsDialog({
	onClose,
	initialSection,
	initialRow,
	navigationRequest,
	layerId,
}: {
	onClose: () => CloseOutcome;
	initialSection: SectionId;
	navigationRequest: number;
	layerId: string;
	/** The keys-section row to unfold (see DialogContext above). */
	initialRow: string | null;
}) {
	const uiText = useUiText();
	// Keep the backdrop separate from the animated visual frame. The shared
	// untransformed boundary also contains this modal's portaled menus.
	return <SettingsDialogBody onClose={onClose} initialSection={initialSection}
		initialRow={initialRow} navigationRequest={navigationRequest}
		renderFrame={frame => <HostDialog open layerId={layerId} ownerId={null}
			onClose={onClose} frame={frame} aria-label={uiText("Settings")}
			backdropProps={{
				className: "fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-[2px]",
				"data-testid": "settings-backdrop",
			}}>{frame.props.children}</HostDialog>} />;
}

/** The dialog without the portal/backdrop — the SSR-testable frame
 *  (portals render nothing under renderToStaticMarkup). */
export function SettingsDialogBody({
	onClose,
	initialSection = "keys",
	initialRow = null,
	navigationRequest = 0,
	renderFrame,
}: {
	onClose: () => void;
	/** The runtime supplies the shared modal shell; standalone SSR retains the frame. */
	renderFrame?: (frame: ReactElement<{ children: ReactNode }>) => ReactNode;
	initialSection?: SectionId;
	/** Repeated opens must retarget even when the requested section is unchanged. */
	navigationRequest?: number;
	/** The keys row to unfold on arrival (null = none). While-open
	 *  retargets follow it exactly like initialSection below. */
	initialRow?: string | null;
}) {
	const uiText = useUiText();
	const { onAppearanceChange } = useAppearance();
	const changeLanguage = useChangeLanguage();
	const inheritedWriteOrder = useContext(WriteOrderContext);
	const standaloneWriteOrder = useRef(newWriteOrder());
	const writeOrder = inheritedWriteOrder ?? standaloneWriteOrder;
	const { snapshot } = usePlugins();
	const [record, setRecord] = useState<UserSettings | null | undefined>(
		undefined,
	);
	const [error, setError] = useState<SettingsIssue | null>(null);
	const [readAttempt, setReadAttempt] = useState(0);
	const [appReadPending, setAppReadPending] = useState(false);
	const appRetryOwner = useRef<HTMLButtonElement | null>(null);
	const settingsFrame = useRef<HTMLDivElement>(null);
	const interactions = useOptionalInteractionLayers();
	const finishAppRead = useCallback((owner: HTMLButtonElement) => {
		if (appRetryOwner.current !== owner) return;
		appRetryOwner.current = null;
		setAppReadPending(false);
	}, []);
	useLayoutEffect(() => {
		if (!appReadPending || !record) return;
		const retry = appRetryOwner.current;
		if (!retry) return;
		const frame = settingsFrame.current;
		// Keep the retry rendered through acceptance so that the active owner
		// can hand off before its button is removed, without stealing focus.
		if (retry.ownerDocument.activeElement === retry && frame?.contains(retry) && interactions?.isElementEligible(frame))
			frame.focus({ preventScroll: true });
		finishAppRead(retry);
	}, [appReadPending, record, interactions, finishAppRead]);
	const [fileAccessError, setFileAccessError] = useState<string | null>(null);
	// MenuShell open-count — drives the content column's scroll lock.
	const [openMenus, setOpenMenus] = useState(0);
	const contentRef = useRef<HTMLDivElement | null>(null);
	// Scroll-lock (fix wave, owner ruling: the scrollbar MAY stay,
	// scrolling must NOT happen, nothing may move): the content column
	// keeps overflow-y-auto — the scrollbar and every width stay exactly
	// as they are — and while any MenuShell is open, non-passive wheel +
	// touchmove listeners on the column preventDefault. React attaches
	// synthetic wheel/touch passively at the root, so this needs the
	// native-listener ref seam.
	useEffect(() => {
		const el = contentRef.current;
		if (!el || openMenus === 0) return;
		const block = (e: Event) => e.preventDefault();
		el.addEventListener("wheel", block, { passive: false });
		el.addEventListener("touchmove", block, { passive: false });
		return () => {
			el.removeEventListener("wheel", block);
			el.removeEventListener("touchmove", block);
		};
	}, [openMenus]);

	useEffect(() => {
		const onOpen = () => setOpenMenus((n) => n + 1);
		const onClose = () => setOpenMenus((n) => Math.max(0, n - 1));
		window.addEventListener(MENU_OPEN_EVENT, onOpen);
		window.addEventListener(MENU_CLOSE_EVENT, onClose);
		return () => {
			window.removeEventListener(MENU_OPEN_EVENT, onOpen);
			window.removeEventListener(MENU_CLOSE_EVENT, onClose);
		};
	}, []);
	const [location, setLocation] = useState<{ section: SectionId; target?: string }>({ section: initialSection });
	const active = location.section;
	const setActive = useCallback((section: SectionId, target?: string) => {
		startTransition(() => setLocation({ section, target }));
	}, []);
	useSettingDestination(contentRef, location, dshWindows);
	// A deep-link fired while the dialog is ALREADY open (first exercised by
	// the wave-6 embedding picker's "Add a provider key first…" link — the
	// picker itself died with wave 7, the mechanism is general) changes
	// initialSection under our feet — follow it, or the link silently does
	// nothing.
	useEffect(() => {
		setActive(initialSection);
	}, [initialSection, navigationRequest, setActive]);

	const enabledPlugins = useMemo(
		() => snapshot.plugins.filter(plugin => plugin.info.enabled && (plugin.info.origin === "core" || snapshot.communityEnabled)),
		[snapshot.plugins, snapshot.communityEnabled],
	);
	const activePluginId = active.startsWith("plugin:") ? active.slice("plugin:".length) : null;
	const installedPlugin = snapshot.plugins.find(plugin => plugin.info.id === activePluginId);
	const restrictedPlugin = installedPlugin?.info.origin === "community" && !snapshot.communityEnabled;
	const activePlugin = restrictedPlugin ? undefined : installedPlugin;
	// Keep a deep link pending while discovery loads. Restricted and uninstalled
	// destinations return to management without retaining the previous page.
	const missingPlugin = activePluginId !== null && (restrictedPlugin || (!activePlugin && !snapshot.loading));
	const management = installedPlugin?.info.origin === "core" ? "core-plugins" : "plugins";
	useEffect(() => {
		if (missingPlugin) setActive(management);
	}, [missingPlugin, management, setActive]);
	const selected = missingPlugin ? management : active;
	const visibleError = !activePluginId && selected !== "plugins" && selected !== "core-plugins" ? error : null;
	const navSections: ({ id: SectionId; label: string } & ({ icon: LucideIcon } | { plugin: PluginInfo }))[] = useMemo(
		() => [
			...(dshWindows ? dshSections : SECTIONS),
			{ id: "core-plugins", label: dshWindows ? uiText("核心插件") : uiText("Core plugins"), icon: PlugIcon },
			{ id: "plugins", label: dshWindows ? uiText("社区插件") : uiText("Community plugins"), icon: PuzzleIcon },
			...enabledPlugins.map(({ info }) => ({ id: `plugin:${info.id}` as const, label: info.manifest?.name ?? info.id, plugin: info })),
		],
		[enabledPlugins, uiText],
	);
	const finder = useSettingsFinder(navSections, setActive, navigationRequest);

	// A save may finish after its original dialog closes. Publish its
	// acknowledged snapshot to whichever Settings instance is mounted now.
	useEffect(() => {
		const authority = writeOrder.current;
		const apply = (record: UserSettings, fileAccessError: string | null) => {
			setRecord(record);
			setFileAccessError(fileAccessError);
		};
		authority.listeners.add(apply);
		return () => { authority.listeners.delete(apply); };
	}, [writeOrder]);

	// Fetch once per dialog mount. 200 {settings: null} is FIRST BOOT.
	// A GET started before a newer acknowledged save cannot roll it back.
	useEffect(() => {
		const authority = writeOrder.current;
		const acknowledgedAtRead = authority.acknowledged;
		const retry = appRetryOwner.current;
		let alive = true;
		const applyLoaded = (loaded: UserSettings | null, fileAccessError: string | null = null) => {
			if (!alive) return;
			const unchanged = authority.acknowledged === acknowledgedAtRead;
			if (unchanged && loaded) {
				authority.record = loaded;
				authority.fileAccessError = fileAccessError;
			}
			const effective = unchanged ? loaded : authority.record ?? loaded;
			setRecord(effective);
			setFileAccessError(unchanged ? fileAccessError : authority.fileAccessError ?? null);
			if (!effective && retry) finishAppRead(retry);
		};
		fetch("/api/settings")
			.then((r) =>
				r.ok ? r.json() : Promise.reject(new Error(`status ${r.status}`)),
			)
			.then((body: { settings: UserSettings | null; fileAccessError?: string }) => {
				// A missing record is different from an explicit first-launch null.
				if (dshWindows && body.settings !== null && body.settings?.version !== CURRENT_SETTINGS_VERSION) {
					applyLoaded(null);
					return;
				}
				applyLoaded(body.settings ?? { version: CURRENT_SETTINGS_VERSION }, body.fileAccessError ?? null);
			})
			.catch(() => applyLoaded(null));
		return () => { alive = false; };
	}, [writeOrder, readAttempt, finishAppRead]);

	/** ONE writer for the whole dialog: PUT the whole section, keep the
	 *  record mirror in sync, surface route errors inline (a 400 is a
	 *  schema mistake caught by the validation surface). */
	const write = useCallback(
		async (
			section: "general" | "agent" | "models" | "appearance" | "graph" | "compaction",
			body: object,
			confirms?: (stored: UserSettings) => boolean,
			explicitField?: keyof AppearanceSettings,
		): Promise<boolean> => {
			const authority = writeOrder.current;
			const seen = authority.record?.[section];
			if (section === "appearance" && (
				explicitField === "proseFontSize" ||
				!Object.is((seen as AppearanceSettings | undefined)?.proseFontSize, (body as AppearanceSettings).proseFontSize)
			)) {
				authority.cancelPendingZoom?.();
			}
			while (authority.promptDeletion) await authority.promptDeletion;
			// Classroom and Appearance (also Learning and Agent) share
			// whole-section PUTs. Order the requests across page changes
			// and dialog reopen, not just their visible acknowledgements.
			// In DSH every write shares one FIFO queue. In non-DSH, keep
			// existing concurrent ticket ordering unless a zoom queue is
			// active — then serialize every Settings write behind the tail.
			const queued = dshWindows || authority.dshSave !== undefined;
			const previous = queued ? authority.dshSave : undefined;
			const done = settingsCompletion();
			if (queued) authority.dshSave = done.promise;
			else authority.inFlight.add(done.promise);
			const ticket = ++authority.issued;
			authority.pendingWrites++;
			setError(null);
			try {
				if (previous) await previous;
				// A DSH Graph control supplies only the field it edited. Keep
				// every other key from the canonical record that just settled.
				const payload = dshWindows && section === "graph"
					? replaySettingsEdit(undefined, body, authority.record?.graph)
					: (dshWindows && section === "agent") || section === "appearance"
						? replaySettingsEdit(seen, body, authority.record?.[section], explicitField)
						: body;
				const res = await fetch(`/api/settings/${section}`, {
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(payload),
				});
				if (!res.ok) {
					const detail = (await res.json().catch(() => ({}))) as {
						error?: string;
					};
					if (ticket === writeOrder.current.issued) setError({
						kind: "http", status: res.status, message: `${section}: ${detail?.error ?? res.status}`,
					});
					return false;
				}
				// Only the acknowledged record is canonical: never substitute the
				// request body, including when normalization leaves the old value.
				const reply = (await res.json().catch(() => null)) as { settings?: UserSettings; fileAccessError?: string; primaryWarning?: string } | null;
				if (!isConfirmedSettingsSection(reply, section)) {
					if (ticket === writeOrder.current.issued) setError({
						kind: "unconfirmed", section, message: `${section}: Could not confirm saved settings. Your input has been kept.`,
					});
					return false;
				}
				const stored = reply.settings;
				if (ticket >= writeOrder.current.acknowledged) {
					writeOrder.current.acknowledged = ticket;
					writeOrder.current.record = stored;
					writeOrder.current.fileAccessError = reply?.fileAccessError ?? null;
					for (const apply of writeOrder.current.listeners) apply(stored, writeOrder.current.fileAccessError);
					// Every accepted response is a full canonical record, including
					// appearance saved by an earlier, still-pending section request.
					onAppearanceChange(stored.appearance);
					changeLanguage(stored.general?.uiLanguage ?? "zh");
				}
				if (ticket === writeOrder.current.issued && reply?.primaryWarning) setError({ kind: "warning", message: reply.primaryWarning });
				notifySettingsSaved(section);
				return confirms?.(stored) ?? true;
			} catch (error) {
				if (ticket === writeOrder.current.issued) setError({
					kind: "unconfirmed", section, message: `${section}: ${error instanceof Error ? error.message : String(error)}`,
				});
				return false;
			} finally {
				authority.pendingWrites--;
				if (authority.dshSave === done.promise) authority.dshSave = undefined;
				authority.inFlight.delete(done.promise);
				done.resolve();
			}
		},
		[changeLanguage, onAppearanceChange, writeOrder],
	);

	async function deletePromptOverride(path: string, remove: () => Promise<boolean>) {
		const authority = writeOrder.current;
		// DELETE only acknowledges a key removal. Don't patch a mirror that
		// hasn't seen preceding full-record ACKs, and never queue a delete.
		if (authority.promptDeletion || authority.pendingWrites) return "settings-busy" as const;
		const settled = settingsCompletion();
		authority.promptDeletion = settled.promise;
		try {
			if (!await remove()) return "delete-failed" as const;
			const stored = authority.record;
			if (stored?.agent?.prompts?.[path] !== undefined) {
				const patched = { ...stored, agent: composePromptSwitch(stored.agent, path, false) };
				authority.acknowledged = ++authority.issued;
				authority.record = patched;
				for (const apply of authority.listeners) apply(patched, authority.fileAccessError ?? null);
			}
			return "deleted" as const;
		} finally {
			authority.promptDeletion = undefined;
			settled.resolve();
		}
	}

	// Each click flips the last acknowledged value. Keep the queue on the
	// Settings host so closing and reopening the dialog cannot reorder saves.
	function toggleDisclosure(kind: DisclosureKind) {
		const authority = writeOrder.current;
		const save = async () => {
			const appearance = authority.record?.appearance;
			const open = resolveExpandByDefault(appearance?.expandByDefault)[kind];
			await write("appearance", { ...appearance, expandByDefault: { ...appearance?.expandByDefault, [kind]: !open } });
		};
		authority.disclosureSave = (authority.disclosureSave ?? Promise.resolve()).then(save);
	}

	const frame = (
		<div
			ref={settingsFrame}
			tabIndex={-1}
			role="dialog"
			aria-modal="true"
			aria-label={uiText("Settings")}
			data-testid="settings-dialog"
			onKeyDown={dshWindows && !openMenus ? finder.onKeyDown : undefined}
			className={dshWindows ? `settings-dialog-pop flex flex-col overflow-hidden shadow-xl ${dshFrame}` : "settings-dialog-pop flex h-[620px] max-h-[85vh] w-[920px] max-w-[90vw] flex-col overflow-hidden rounded-md border border-border bg-card shadow-xl"}
			onClick={(e) => e.stopPropagation()}
		>
			{/* Header — the app's quiet CMU title language. */}
			<header className="flex h-15 shrink-0 items-center gap-3 border-b border-border px-5">
				<h2 className="font-title text-2xl tracking-tight">{dshWindows ? uiText("设置") : uiText("Settings")}</h2>
				{dshWindows && finder.field}
				{dshWindows && <DshOpenFile />}
				<Hint
						// Esc closes through the shared interaction owner.
						label={uiText("Close")}
						binding="escape"
						side="left"
					>
						<button
					type="button"
					aria-label={uiText("Close settings")}
					data-testid="settings-close"
					className="ml-auto size-7 rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					onClick={onClose}
				>
					<svg
						viewBox="0 0 16 16"
						className="mx-auto size-3.5"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.5"
					>
						<path d="M4 4l8 8M12 4l-8 8" />
					</svg>
				</button>
					</Hint>
			</header>
			{dshWindows && <VoiceActivityNotice />}
			{dshWindows && visibleError && <SettingsNotice issue={visibleError} dismiss={() => setError(null)} />}
			{dshWindows && record && active === "voice" && <VoiceSettingsNotice />}

			<div className="flex min-h-0 flex-1">
				{/* Left nav — mono labels and theme-inherited decorative icons,
					    active = bg-accent. */}
				<nav
					aria-label={uiText("Settings sections")}
					data-testid="settings-nav"
					className="flex min-h-0 w-48 shrink-0 flex-col gap-1 overflow-y-auto overscroll-contain border-r border-border p-2"
				>
					{finder.list ?? navSections.map((s, index) => (
						<div key={s.id} className="shrink-0">
							{index === (dshWindows ? 5 : SECTIONS.length) && <hr className="my-2 border-border" />}
							<button
								type="button"
								data-testid={`settings-nav-${s.id}`}
								aria-current={selected === s.id ? "true" : undefined}
								className={`flex w-full items-center gap-2 break-words rounded-sm px-3 py-1.5 text-left font-ui text-sm transition-[color,background-color,transform] duration-100 active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100 ${
									selected === s.id
										? "bg-accent text-foreground"
										: "text-muted-foreground hover:bg-accent hover:text-foreground"
								}`}
								onClick={() => setActive(s.id)}
							>
								{"icon" in s ? <s.icon aria-hidden="true" focusable="false" className="size-3.5 shrink-0" />
									: <PluginIdentityIcon info={s.plugin} className="size-3.5 shrink-0" />}
								<span className="min-w-0">{"icon" in s || s.plugin.origin === "core" ? uiText(s.label) : s.label}</span>
							</button>
							{s.id === "plugins" && <hr className="my-2 border-border" />}
						</div>
					))}
				</nav>

				{/* Content column — one section at a time, this scrolls — and
				    LOCKS while any MenuShell is open (owner ruling: no
				    scrolling with a dropdown down; MenuShell announces
				    open/close, the count keeps overlap honest). The lock
				    intercepts wheel/touch instead of hiding the scrollbar —
				    nothing may shift when the lock engages. */}
				<div
					ref={contentRef}
					className="min-w-0 flex-1 overflow-y-auto overscroll-contain"
					data-testid="settings-content"
				>
					{!dshWindows && visibleError && (
						<p
							role="alert"
							className="m-4 rounded-sm border border-error/40 px-3 py-2 text-xs text-error"
							data-testid="settings-error"
						>
							{visibleError.message}
						</p>
					)}
					{selected === "plugins" || selected === "core-plugins" ? <PluginsSection origin={selected === "core-plugins" ? "core" : "community"} onOpenSettings={pluginId => setActive(`plugin:${pluginId}`)} />
						: activePlugin ? <PluginSettingsPage key={`${activePlugin.info.id}/${activePlugin.info.revision}`} plugin={activePlugin} />
							: activePluginId !== null ? <p role="status" className="px-6 py-5 text-xs text-muted-foreground">{uiText("Loading plugins…")}</p>
								: record === undefined ? (
						<p className="px-6 py-5 text-xs text-muted-foreground/70">
							{uiText("Loading settings…")}
						</p>
					) : record === null && dshWindows ? (
						<div className="dsh-panel dsh-line" role="alert">
							{uiText("未能读取设置。请重新加载后再修改。")}
							<button type="button" data-testid="settings-reload" className="dsh-button"
								onClick={() => { setRecord(undefined); setReadAttempt(n => n + 1); }}>{uiText("重新读取设置")}</button>
						</div>
					) : record === null || (!dshWindows && appReadPending) ? (
						<div className="space-y-2 px-6 py-5 text-xs text-muted-foreground">
							<p role="status" aria-atomic="true" data-testid="settings-load-status">
								{uiText(appReadPending ? "Loading settings…" : "Settings could not be loaded.")}
							</p>
							<button type="button" data-testid="settings-reload" aria-disabled={appReadPending || undefined}
								className="rounded-sm border bg-background px-2 py-1 hover:bg-accent aria-disabled:opacity-50"
								onClick={e => {
									if (appRetryOwner.current) return;
									appRetryOwner.current = e.currentTarget;
									setAppReadPending(true);
									setReadAttempt(n => n + 1);
								}}>{uiText("Retry")}</button>
						</div>
					) : (
						<div key={selected} className="lh-panel-enter">
							{active === "general" && (
								<SettingsSection
									title={dshWindows ? uiText("通用设置") : uiText("General")}
									testid="section-general"
								>
									<LanguagePicker save={uiLanguage => write("general", { ...record.general, uiLanguage },
										stored => stored.general?.uiLanguage === uiLanguage)} />
									{dshWindows && <PermissionSetting />}
									{dshWindows && <MainCloseBehaviorSetting />}
									<UpdateSettings
										autoUpdate={record.general?.autoUpdate ?? true}
										onAutoUpdateChange={(on) =>
											void write("general", { ...record.general, autoUpdate: on })
										}
									/>
									<LegacyArchive />
								</SettingsSection>
							)}
							{dshWindows && (active === "keys" || active === "account" || active === "skills" || active === "presets") && <DshSettings key={active} area={active}
								defaults={record.models} onDefault={next => write("models", next)} />}
							{dshWindows && active === "voice" && <DshVoiceSettings />}
							{dshWindows && active === "defaults" && <PreferenceDefaultsPanel record={record} save={write} />}
							{dshWindows && active === "teaching" && <TeachingPreferencesPanel
								agent={record.agent} save={next => write("agent", next)}
								openMechanics={() => setActive("agent", "quiz-mechanics-row")} />}
							{dshWindows && active === "classroom" && <ClassroomPreferencesPanel
								appearance={record.appearance} save={next => write("appearance", next)}
								openAppearance={() => setActive("appearance", "row-prose-size")} />}
							{dshWindows && active === "flavor" && <FlavorSettings />}
							{!dshWindows && active === "keys" && (
								<SettingsSection title={uiText("Providers")} testid="section-keys">
									<KeysSection initialRow={initialRow ?? undefined} />
								</SettingsSection>
							)}
							{active === "agent" && (
								<SettingsSection
									title={dshWindows ? uiText("教学与模型分工") : uiText("Agent")}
									testid="section-agent"
								>
									<AgentSection
										agent={record.agent}
										allowAutoQuiz={dshWindows}
										fileAccessError={fileAccessError}
										models={record.models}
										graph={record.graph}
										compaction={record.compaction}
										onModelsChange={(next: ModelsSettings) =>
											void write("models", next)
										}
										onSectionChange={(next, confirms) =>
											write("agent", next, confirms && (stored => confirms(stored.agent ?? {})))
										}
										onDeletePromptOverride={deletePromptOverride}
										onCompactionChange={(next: CompactionSettings) =>
											write("compaction", next)
										}
									/>
								</SettingsSection>
							)}
							{active === "appearance" && (
								<SettingsSection
									title={uiText("Appearance")}
									testid="section-appearance"
								>
									<AppearanceSection
										appearance={record.appearance}
										onSectionChange={(next: AppearanceSettings, field) =>
											write("appearance", next, undefined, field)
										}
									/>
									<StartExpandedSwitches onToggle={toggleDisclosure} />
								</SettingsSection>
							)}
							{active === "ui-effects" && (
								<SettingsSection
									title={dshWindows ? uiText("UI 特效") : uiText("UI Effects")}
									testid="section-ui-effects"
								>
									<UiEffectsSection
										appearance={record.appearance}
										onSectionChange={(next: AppearanceSettings, field) =>
											write("appearance", next, undefined, field)
										}
									/>
								</SettingsSection>
							)}
							{active === "graph" && (
								<SettingsSection
									title={uiText("Graph")}
									testid="section-graph"
								>
									<GraphSection
										graph={record.graph}
										onSectionChange={(next, field) =>
											write("graph", dshWindows ? { [field]: next[field] } : next)
										}
									/>
								</SettingsSection>
							)}
							{active === "keyboard" && (
								<SettingsSection
									title={uiText("Keyboard")}
									hint={uiText("Stored on this device")}
									testid="section-keyboard"
								>
									<KeyboardSection openSubmitPreference={dshWindows ? () => setActive("classroom", "classroom-submitShortcut") : undefined} />
								</SettingsSection>
							)}
						</div>
					)}
				</div>
			</div>
		</div>
	);
	return renderFrame ? renderFrame(frame) : frame;
}
