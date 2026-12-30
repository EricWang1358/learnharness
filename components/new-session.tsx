"use client";

import { useUiText } from "./ui-language";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { ProductDshModelNotice } from "./dsh-product-model";
import { SurfaceRegion, usePageSurfaceBoundary, useSurfaceChromeStyle } from "./plugin-surfaces";
import { RightPanelRegion, RightPanelRevealButton } from "./right-panel";
import { Conversation, ConversationContent, ConversationEmptyState } from "@/components/ai-elements/conversation";
import { Composer } from "@/components/composer";
import { useSessionTextZoom } from "@/components/session-text-zoom";
import { dictationStrip, joinDictation, useDictation, type Dictation } from "@/components/dictation";
import { useFieldCycle } from "@/components/field-cycle";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import { SidebarToggle } from "@/components/sidebar";
import { SetupDialog } from "@/components/setup-dialog";
import { useModelSetup, selectedModelUnavailable, openModelPicker, ZeroKeysPill } from "@/components/setup-cta";
import { StatsBar } from "@/components/stats-bar";
import { ChainTableOverlay } from "@/components/chain-table.tsx";
import { ComposerActions, NodePickerControl } from "@/components/composer-actions";
import { OPENING_PROMPT_FAILURE } from "@/components/opening-prompt";
import { SessionStarter } from "@/components/start-session";
import { useOpeningImages } from "./opening-images";
import type { LearnerImageClipboard } from "./learner-image-clipboard";
import type { ClipboardImage } from "./clipboard-images";
import { useWorkspace, type Birth } from "./dsh/workspace";
import { CourseToolbar, CourseActions, DraftIntro } from "./dsh/course-controls";
import type { ChatSettings, GraphSnapshot } from "@/src/core";

/** The draft's pick set (owner round 10): the SAME shape the home pick
 *  bar lifts — resolved nodes as the learner SAW them at pick time. */
export type DraftPick = { id: string; name: string; statement: string };

/**
 * The sessionless draft view at /chat/new (owner, 2026-09-13): "+ New
 * session" opens THIS, never a created record — a session comes to exist
 * only when the learner sends the first message, and that message becomes
 * the session's title (the exact create-then-redirect contract the home
 * composer established). Visually identical to a fresh chat: same header
 * (title + probe chip), the same empty state, the same composer blob +
 * stats dock. The draft's model control binds the strong slot (the
 * new-session default); the created session is stamped from it
 * server-side (per-session models, owner 2026-09-28).
 */

const DOCK = "mx-auto w-full max-w-[46rem] px-4";
const DSH_NATIVE_SETTINGS_REQUIRED = "In this app’s DSH window, configure a compatible model in Settings, then select it in a DSH session. Your draft is still here. Send it again afterward.";

class NativeDshSettingsRequired extends Error {}
class ExistingDshLesson extends Error {}

const managedDshBetaFetch: typeof fetch = async (input, init) => {
	const response = await fetch(input, { ...init, redirect: "error" });
	if (response.status === 503 || response.status === 409) {
		const body: unknown = await response.clone().json().catch(() => null);
		if (body && typeof body === "object" && "code" in body) {
			if (response.status === 503 && body.code === "dsh_native_settings_required") throw new NativeDshSettingsRequired();
			if (response.status === 409 && body.code === "dsh_lesson_exists") throw new ExistingDshLesson();
		}
	}
	return response;
};

/**
 * Create, safely hand over the full opening draft, then return a short
 * /chat/<id> target. Storage/creation failures leave the caller's draft
 * intact. A per-composer starter reuses an already-created session on an
 * unchanged retry. The server stamps settings at birth; no settings PUT.
 */
export async function startDraftSession(
	text: string,
	fetchLike: typeof fetch,
	mode?: "practice",
	picks?: readonly DraftPick[],
	starter = new SessionStarter(),
	settingsIdentity?: string,
	workspace?: Birth,
	files: readonly (File | ClipboardImage)[] = [],
	signal?: AbortSignal,
	imageTitle = "",
): Promise<string | null> {
	const t = text.trim();
	if (!t && !files.length) return null;
	// THE PICKS RIDE THE CREATE (owner round 10): a practice draft seeded
	// from the pick bar creates its session WITH the graph context — the
	// same contract as the home screen's practice send (the marker with
	// [id] name: statement lines, target validation's truth set).
	return starter.start(
		{ title: t || imageTitle, openingText: t, ...(mode === "practice" && {
			kind: "practice", ...(picks && picks.length > 0 ? { graphContext: { propositions: picks } } : {}),
		}), ...(workspace && { workspace }) },
		fetchLike,
		settingsIdentity,
		files,
		signal,
	);
}

/** The same draft surface with or without the stable dictation and model
 * controls. The managed text-only draft never mounts their legacy readers. */
type DraftShellProps = {
	busy: boolean;
	text: string;
	onChange: (v: string) => void;
	onSend: () => void;
	onReview?: () => void;
	clipboard?: LearnerImageClipboard;
	imageNotice?: ReactNode;
	startError?: boolean;
	nativeSettingsRequired?: boolean;
	onModelSaved?: () => void;
	existingLesson?: boolean;
	ownedProductDshProfile?: boolean;
	managedDshBeta?: boolean;
	/** The practice draft (owner, 2026-10-04): ?mode=practice — the
	 *  created session carries kind:"practice" and the copy changes
	 *  (the practice agent opens; no probing). */
	mode?: "teach" | "practice";
	/** The first-run CTA (fix wave chunk B): the same "Set up your models"
	 *  affordance home carries, rendered above the draft shell — passed by
	 *  NewSession, which owns the configured state and the SetupDialog. */
	setupCta?: ReactNode;
	/** THE PICK BAR (owner round 10): the SAME pill the home screen
	 *  carries above its composer — dashed "Pick nodes" when empty,
	 *  count + Clear when picked. The draft screen has
	 *  no graph behind it, so the picker opens the standalone chain-table
	 *  overlay over fetched snapshot data (owned by NewSession). */
	picks?: DraftPick[];
	onOpenPicker?: () => void;
	onClearPicks?: () => void;
	/** THE PICKER SLOT (owner round 10b): the chain-table overlay hosts
	 *  INSIDE the content column's relative container — the same law as
	 *  the graph view (the overlay fills its column, never the sidebar).
	 *  Passed as a node so the pick state stays in NewSession. */
	overlay?: ReactNode;
};

export function DraftShell(props: DraftShellProps) {
	return props.managedDshBeta ? <DraftSurface {...props} mode="teach" /> : <DictatingDraftSurface {...props} />;
}

/* Stable dictation still finishes before the existing composer sends. */
function DictatingDraftSurface(props: DraftShellProps) {
	const dictation = useDictation({ append: (t, separator) => props.onChange(joinDictation(props.text, t, separator)),
		disabled: props.busy && process.env.LH_RELEASE_PREFIX === "dsh-" });
	return <DraftSurface {...props} dictation={dictation} />;
}

function DraftSurface({
	busy,
	text,
	onChange,
	onSend,
	onReview,
	clipboard,
	imageNotice,
	startError = false,
	nativeSettingsRequired = false,
	onModelSaved,
	existingLesson,
	ownedProductDshProfile = false,
	managedDshBeta = false,
	setupCta,
	mode = "teach",
	picks = [],
	onOpenPicker,
	onClearPicks,
	overlay,
	dictation,
}: DraftShellProps & { dictation?: Dictation }) {
	const uiText = useUiText();
	const desktopDraft = !managedDshBeta && process.env.LH_RELEASE_PREFIX === "dsh-";
	const starting = desktopDraft && busy;
	const statusId = useId();
	const controller = useOptionalInteractionLayers();
	const pathname = usePathname();
	const bodyRef = useRef<HTMLDivElement>(null);
	const frameRef = useRef<HTMLDivElement>(null);
	const panelRef = useRef<HTMLElement>(null);
	const surfaceTarget = usePageSurfaceBoundary({ active: pathname === "/chat/new", viewKey: `/chat/new:${mode === "practice" ? "practice" : "teach"}`, bodyRef, frameRef, panelRef, panelView: ["draft", mode === "practice" ? "practice" : "teaching"] });
	const chromeStyle = useSurfaceChromeStyle(surfaceTarget);
	// Voice dictation (STT wave, 2026-09-17): finals append at the end of the
	// draft text (via the parent's onChange — the truth lives there); the
	// strip lives in the stats bar's middle slot.
	// Tab navigates INTO the composer (owner, keyboard round 2026-10-06):
	// the only text field on this surface — the cycle's whole chain.
	const cycleComposer = useCallback((): readonly HTMLElement[] =>
		Array.from(document.querySelectorAll<HTMLElement>(managedDshBeta
			? '[data-dsh-model] button:not(:disabled), [data-testid="composer"] [role="textbox"]' : '[data-testid="composer"] [data-file-path-input]')),
		[managedDshBeta]);
	useFieldCycle(cycleComposer);
	// A LIVE dictation keeps the composer sendable ("nothing gets lost"
	// round, owner 2026-10-01): the spoken text is deferred in the run's
	// buffer — Enter must reach the finish-first send, not be gated out by
	// an empty textarea. Nothing said → the send no-ops.
	const canSend = text.trim().length > 0 || !!dictation?.active || !!clipboard?.images.length;
	/* FINISH DICTATION FIRST (owner, 2026-10-01): stop the run, let the
	 * last finals land through onChange, THEN call the parent's send —
	 * which reads its REF mirror, so the post-await timing of React's
	 * re-render cannot eat the dictated tail. */
	const afterDictation = (action: () => void) => {
		if (starting) return;
		if (dictation?.active) {
			// Failed transcription stays visible in the dictation bar, with the draft intact.
			void dictation.finish().then(action, () => {});
			return;
		}
		action();
	};
	const handleSend = () => afterDictation(onSend);
	/* Run end focuses the composer (owner, 2026-10-01): the hands are on
	 * the keyboard from the stop — falling edge of `active` only. */
	const composerInputRef = useRef<HTMLDivElement>(null);
	const composerShellRef = useRef<HTMLDivElement>(null);
	useSessionTextZoom({ rootRef: composerShellRef });
	const dictationWasActiveRef = useRef(false);
	useEffect(() => {
		if (dictation?.active) {
			dictationWasActiveRef.current = true;
		} else if (dictationWasActiveRef.current) {
			dictationWasActiveRef.current = false;
			if (isInteractionScopeEligible(composerInputRef.current, controller)) composerInputRef.current!.focus();
		}
	}, [dictation?.active, controller]);
	const intro = process.env.LH_RELEASE_PREFIX === "dsh-" ? <DraftIntro practice={mode === "practice"}
		onReview={onReview && (() => afterDictation(onReview))} busy={starting} /> : (
		<ConversationEmptyState
			title={mode === "practice" ? uiText("New practice session") : uiText("New session")}
			description={mode === "practice"
				? uiText("Pick nodes from your knowledge graph, describe what you want to practice, or bring your own problem.")
				: uiText("The teacher will open by probing what you already know.")}
		/>
	);
	return (
		/* CHROME-LESS CREATION SURFACE (owner round 11, 2026-10-05): the
		 * drafts join home's register — no TopBar, no title (the serif title
		 * always names a session; a draft has none). Home's proven pattern
		 * verbatim: a drag mask first in the DOM, a floating reopen toggle
		 * (the only pointer-events-auto spot), the empty state carrying the
		 * orientation. The chain picker then owns the column top exactly
		 * like the graph view's — no stacked bars. */
		<div ref={frameRef} data-page-frame="" className="flex h-dvh min-w-0">
			<div className="relative flex min-w-0 flex-1">
			{/* Window-drag strip — deliberately FIRST in the DOM (the mask
			    law: no-drag subtraction resolves by DOM order, so every
			    carved control later in the tree subtracts correctly). */}
			<div className="lh-drag absolute inset-x-0 top-0 h-13" aria-hidden="true" />
			<div className="flex min-w-0 flex-1 flex-col">
				{!managedDshBeta && <CourseToolbar practice={mode === "practice"} />}
				<div ref={bodyRef} data-page-main-body="" className="relative flex min-h-0 flex-1">
					<div className={desktopDraft ? "ds-draft-stage" : "pointer-events-none sticky bottom-0 mt-auto min-w-0 flex-1"}>
						{desktopDraft ? intro : <>
							<Conversation className="h-full min-w-0 flex-1" initial="instant">
								<ConversationContent className="min-h-full gap-0 p-0">{intro}</ConversationContent>
							</Conversation>
							<div className="h-24 bg-gradient-to-t from-background via-background/85 to-transparent" />
						</>}
						<div className={desktopDraft ? "ds-draft-input" : "bg-background pb-4"}>
							<div className={DOCK}>
								<ComposerActions
									picker={(picks.length > 0 || mode === "practice") && (
										<NodePickerControl count={picks.length} onOpen={onOpenPicker} onClear={onClearPicks} />
									)}
									setup={setupCta}
								/>
								{managedDshBeta && ownedProductDshProfile && <ProductDshModelNotice
									disabled={busy} required={nativeSettingsRequired} onSaved={onModelSaved} />}
								{existingLesson && <p role="alert" className="pointer-events-auto mb-2 text-sm text-muted-foreground">
									{uiText("This private beta supports one lesson. Open it from the sidebar. Your draft is still here.")}
								</p>}
								{managedDshBeta && !ownedProductDshProfile && nativeSettingsRequired && <p role="alert" data-testid="dsh-native-settings-required" className="pointer-events-auto mb-2 text-sm text-destructive">{DSH_NATIVE_SETTINGS_REQUIRED}</p>}
								{startError && <p role="alert" className="pointer-events-auto mb-2 text-sm text-destructive">{uiText(OPENING_PROMPT_FAILURE)}</p>}
								{imageNotice}
								{desktopDraft && <p id={statusId} role="status" aria-atomic="true" data-testid="dsh-starting-lesson"
									className={starting ? "mb-2 text-sm text-muted-foreground" : "sr-only"}>{starting ? uiText("正在创建课程…") : ""}</p>}
								<div ref={composerShellRef} data-attachment-composer="" data-working={busy || undefined} className="pointer-events-auto overflow-hidden rounded-2xl border bg-card shadow-lg">
									<Composer
										busy={busy}
										clipboard={clipboard}
										starting={starting}
										startingStatusId={statusId}
										value={text}
										onChange={onChange}
										onSend={handleSend}
										onStop={() => {}}
										canSend={canSend}
										inputRef={composerInputRef}
										autoFocus
										onEscape={dictation?.active ? dictation.cancel : undefined}
										defaultDropTarget={!managedDshBeta}
										fileInsertion={!managedDshBeta}
										allowAttachments={!managedDshBeta}
										// The opening question, same as the graph view's new-session
										// input (owner refinement round, 2026-09-24) — no lesson has
										// started yet, so the composer must not read like one is in
										// flight.
										placeholder={clipboard ? mode === "practice" ? uiText("Describe a problem or paste a screenshot…") : uiText("Enter a topic or paste a screenshot…") : mode === "practice" ? uiText("What do you want to practice?") : uiText("What do you want to learn?")}
									/>
								</div>
								{dictation && <StatsBar dictationSlot={dictationStrip(<CourseActions />, dictation, starting)} turns={[]} />}
							</div>
						</div>
					</div>
					<SurfaceRegion target={surfaceTarget}>{overlay}</SurfaceRegion>
				</div>
			</div>
			{/* The floating reopen toggle — pointer-events-none except the
			    toggle itself (home's pattern), painted AFTER the overlay's
			    column so nothing of it blocks the canvas area. */}
			<header style={chromeStyle} className="pointer-events-none absolute inset-x-0 top-0 flex items-center gap-2 px-3 py-2">
				<div className="pointer-events-auto">
					<SidebarToggle />
				</div>
				<RightPanelRevealButton target={surfaceTarget} floating />
			</header>
			</div>
			<RightPanelRegion regionRef={panelRef} />
		</div>
	);
}

export function NewSession({ initialConfigured, mode = "teach", managedDshBeta = false, ownedProductDshProfile = false }: {
	initialConfigured: boolean;
	mode?: "teach" | "practice";
	managedDshBeta?: boolean;
	ownedProductDshProfile?: boolean;
}) {
	const uiText = useUiText();
	const router = useRouter();
	const practice = !managedDshBeta && mode === "practice";
	const [text, setText] = useState("");
	/* The draft MIRROR ("nothing gets lost" round, 2026-10-01): the shell's
	 * finish-first send calls THIS send after the dictation flush — which
	 * landed via setState and may not have re-rendered yet. The send reads
	 * the mirror; every write keeps it current. */
	const textRef = useRef("");
	const startingRef = useRef<AbortController | null>(null);
	useLayoutEffect(() => () => startingRef.current?.abort(), []);
	const applyText = (v: string) => {
		if (!managedDshBeta && process.env.LH_RELEASE_PREFIX === "dsh-" && startingRef.current) return;
		textRef.current = v;
		setText(v);
	};
	const [busy, setBusy] = useState(false);
	const starterRef = useRef(new SessionStarter());
	const [startError, setStartError] = useState<"start" | "dsh-settings" | "existing" | null>(null);
	// THE PICK BAR (owner round 10): the draft's lifted pick set + the
	// snapshot the standalone chain-table picker reads. Lazy — the graph
	// is fetched on every opening so a newly saved lesson plan appears.
	const [picks, setPicks] = useState<DraftPick[]>([]);
	const picksRef = useRef<DraftPick[]>([]);
	const applyPicks = (next: DraftPick[]) => {
		picksRef.current = next;
		setPicks(next);
	};
	const [pickerOpen, setPickerOpen] = useState(false);
	const [snapshot, setSnapshot] = useState<Pick<GraphSnapshot, "propositions" | "chains" | "sessions" | "fileSources"> | null>(null);
	const [pickerError, setPickerError] = useState(false);
	const [pickerAttempt, setPickerAttempt] = useState(0);
	const openPicker = () => {
		if (managedDshBeta) return;
		setSnapshot(null);
		setPickerError(false);
		setPickerOpen(true);
	};
	useEffect(() => {
		if (!pickerOpen) return;
		const controller = new AbortController();
		void fetch(process.env.LH_RELEASE_PREFIX === "dsh-" ? "/api/graph?practice=1" : "/api/graph",
			{ cache: "no-store", signal: controller.signal })
			.then(async response => {
				if (!response.ok) throw new Error();
				const next = await response.json();
				if (!controller.signal.aborted) setSnapshot(next);
			})
			.catch(() => { if (!controller.signal.aborted) setPickerError(true); });
		return () => controller.abort();
	}, [pickerOpen, pickerAttempt]);

	// First-run gate (model-slots wave, owner 2026-09-20): the send
	// INTERCEPTS into the setup flow while unconfigured — no defaults for
	// 33 providers, chats cannot start. The draft stays in the textarea;
	// Save stores the slots and never sends (owner ruling 2026-10-09) —
	// the learner sends the draft themselves.
	const { catalog, configured, zeroKeys } = useModelSetup(initialConfigured, !managedDshBeta);
	const { clipboard, notice, overlay, imageSlot } = useOpeningImages(catalog, busy, !managedDshBeta);
	const workspace = useWorkspace();
	const [setupOpen, setSetupOpen] = useState(false);

	const send = useCallback(async () => {
		const draft = textRef.current.trim();
		const files = clipboard?.images ?? [];
		if ((!draft && !files.length) || startingRef.current) return;
		if (!managedDshBeta && !files.length && workspace?.permissionCommand(draft)) { applyText(""); return; }
		if (!managedDshBeta) {
			// Stable keeps the existing setup, key and model picker checks.
			if (!configured || zeroKeys) {
				setSetupOpen(true);
				return;
			}
			const strong = catalog?.slots.strong?.model;
			if (selectedModelUnavailable(catalog, strong ? `${strong.provider}:${strong.id}` : undefined)) {
				openModelPicker();
				return;
			}
		}
		const controller = new AbortController();
		startingRef.current = controller;
		setBusy(true);
		setStartError(null);
		try {
			const slot = files.length ? await imageSlot(controller.signal) : catalog?.slots.strong;
			if (controller.signal.aborted) return;
			if (files.length && !slot) {
				startingRef.current = null;
				setBusy(false);
				openModelPicker();
				return;
			}
			const target = await startDraftSession(
				draft, managedDshBeta ? managedDshBetaFetch : fetch,
				practice ? "practice" : undefined, practice ? picksRef.current : undefined,
				starterRef.current, managedDshBeta ? undefined : JSON.stringify(slot),
				workspace?.state ? { ...workspace.draft, space: workspace.state.active ?? null } : undefined,
				files, controller.signal,
				uiText(practice ? "Practice from a screenshot" : "Learn from a screenshot"),
			);
			if (controller.signal.aborted) return;
			if (target) router.push(target);
			else { startingRef.current = null; setBusy(false); }
		} catch (error) {
			if (controller.signal.aborted) return;
			startingRef.current = null;
			setBusy(false);
			setStartError(error instanceof NativeDshSettingsRequired ? "dsh-settings" : error instanceof ExistingDshLesson ? "existing" : "start");
		}
	}, [router, configured, zeroKeys, catalog, managedDshBeta, practice, workspace, clipboard, imageSlot, uiText]);

	return (
		<>
			<DraftShell
				busy={busy}
				clipboard={clipboard}
				imageNotice={notice}
				startError={startError === "start"}
				nativeSettingsRequired={startError === "dsh-settings"}
				existingLesson={startError === "existing"}
				onModelSaved={() => setStartError(previous => previous === "dsh-settings" ? null : previous)}
				ownedProductDshProfile={ownedProductDshProfile}
				managedDshBeta={managedDshBeta}
				text={text}
				onChange={applyText}
				onSend={send}
				onReview={practice && workspace?.state ? () => {
					if (!startingRef.current) workspace.openRetest(workspace.state?.active ?? "", textRef.current.trim());
				} : undefined}
				mode={practice ? "practice" : "teach"}
				picks={managedDshBeta ? [] : picks}
				onOpenPicker={openPicker}
				onClearPicks={() => applyPicks([])}
				overlay={
					!managedDshBeta && <>
					{overlay}
					{/* The picker and image focus share the same content column. */}
					<ChainTableOverlay
						open={pickerOpen}
						loadingTopics={!snapshot}
						retryTopics={pickerError ? () => { setPickerError(false); setPickerAttempt(n => n + 1); } : undefined}
						nodes={snapshot?.propositions ?? []}
						chains={snapshot?.chains ?? []}
						sessions={snapshot?.sessions ?? {}}
						fileSources={snapshot?.fileSources ?? {}}
						onClose={() => setPickerOpen(false)}
						selectMode
						controlledSelection={new Set(picks.map((p) => p.id))}
						onSelectionChange={(ids) => {
							const byId = new Map((snapshot?.propositions ?? []).map((n) => [n.id, n]));
							const next: DraftPick[] = [];
							for (const id of ids) {
								const n = byId.get(id);
								if (n) next.push({ id: n.id, name: n.name, statement: n.statement });
							}
							applyPicks(next);
						}}
					/>
					</>
				}
				setupCta={
					!managedDshBeta && (zeroKeys ? (
						<ZeroKeysPill inline onOpen={() => setSetupOpen(true)} />
					) : (
						!configured && (
							<button
								type="button"
								data-testid="setup-cta"
								onClick={() => setSetupOpen(true)}
								className="rounded-sm border border-border bg-card px-3 py-1.5 font-ui text-xs text-foreground transition-colors hover:border-muted-foreground/50 hover:bg-accent cursor-pointer"
							>
								{workspace ? uiText("选择主模型") : uiText("Set up your models")}
							</button>
						)
					))
				}
			/>
			{/* First-run setup: the send interception's landing surface — stage
			    1 is the self-contained first-key screen (zero-keys wave). */}
			{!managedDshBeta && <SetupDialog
				open={setupOpen}
				onClose={() => setSetupOpen(false)}
				onDone={() => {
					setSetupOpen(false);
					// Save only saves (owner ruling 2026-10-09): the draft
					// waits in the composer; the learner sends it.
				}}
				/>}
		</>
	);
}
