"use client";
import { useUiText } from "./ui-language";
import { useWorkspace } from "./dsh/workspace";
import { CourseActions, CourseToolbar } from "./dsh/course-controls";
import { ImportTopics, OpenImportTopics } from "./dsh/import-topics";

import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { SurfaceRegion, usePageSurfaceBoundary, useSurfaceChromeStyle } from "./plugin-surfaces";
import { RightPanelRegion, RightPanelRevealButton } from "./right-panel";
import { ArrowUpIcon, CornerDownLeftIcon, DumbbellIcon } from "lucide-react";
import { GraphView } from "@/components/graph-view";
import { MinimalHome } from "@/components/minimal-home";
import { NotesImportPolicy } from "@/components/notes-import";
import type { GraphContextPick, ImportConcurrency } from "@/src/core";
import { SetupDialog } from "@/components/setup-dialog";
import { Hint } from "@/components/ui/hint";
import { ComposerActions, NodePickerControl } from "@/components/composer-actions";
import { useModelSetup, selectedModelUnavailable, openModelPicker, ZeroKeysPill } from "@/components/setup-cta";
import { dictationStrip, joinDictation, useDictation } from "@/components/dictation";
import { useFieldCycle } from "@/components/field-cycle";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import { SidebarToggle, SidebarToggleSpacer } from "@/components/sidebar";
import { StatsBar } from "@/components/stats-bar";
import { OPENING_PROMPT_FAILURE } from "@/components/opening-prompt";
import { PathInput } from "@/components/path-input";
import { AttachFilesButton } from "@/components/attach-files-button";
import { SessionStarter } from "@/components/start-session";
import { useOpeningImages } from "./opening-images";
import { LearnerImageStrip } from "./learner-image-clipboard";
import type { TurnUsage } from "@/src/core";
import { useUiEffect } from "@/components/ui-effects/hooks";
import { BackgroundBeams, LiquidButton, PerspectiveGridOverlay, trackGlowPointer } from "@/components/ui-effects/primitives";

const TOP_ROW = "pointer-events-none absolute inset-x-0 top-0 flex items-center gap-2 px-3 py-2";

/**
 * Home — the knowledge graph is the main view, full-bleed edge to edge
 * (owner, graph-view round 1): the canvas owns the whole column, running
 * under the header and the new-session dock, both of which float over it
 * with no gradient scrims. Sessions live in the toggleable sidebar.
 */
export function Home({
	initialConfigured,
	rendering = true,
	importConcurrency,
}: {
	initialConfigured: boolean;
	importConcurrency?: ImportConcurrency;
	/** GRAPH RENDERING off (owner, 2026-10-06): the home's main view is
	 * the chains view, not the canvas. Read server-side per navigation —
	 * changing the setting applies on the next visit home. */
	rendering?: boolean;
}) {
	const uiText = useUiText();
	const controller = useOptionalInteractionLayers();
	const router = useRouter();
	const pathname = usePathname();
	const bodyRef = useRef<HTMLDivElement>(null);
	const frameRef = useRef<HTMLDivElement>(null);
	const panelRef = useRef<HTMLElement>(null);
	const surfaceTarget = usePageSurfaceBoundary({ active: pathname === "/", viewKey: "/", bodyRef, frameRef, panelRef, panelView: ["home"] });
	const chromeStyle = useSurfaceChromeStyle(surfaceTarget);
	const [folderFilterSlot, setFolderFilterSlot] = useState<HTMLElement | null>(null);
	const [topic, setTopic] = useState("");
	/* The topic MIRROR ("nothing gets lost" round, 2026-10-01 — same
	 * mechanics as the chat composer, owner's consistency ruling): a
	 * dictation flush lands via setState, invisible to a closure that
	 * waited through `await finish()`. Kept current at every write. */
	const topicRef = useRef("");
	// First-run gate (model-slots wave, owner 2026-09-20): chats cannot
	// start until the user has picked all three slots — no defaults for
	// 33 providers. The dock shows the CTA while unconfigured; submitting
	// a topic opens the setup dialog WITH THE DRAFT PRESERVED (Save
	// stores slots only; the learner sends the message themselves).
	const { catalog, configured, zeroKeys } = useModelSetup(initialConfigured);
	const workspace = useWorkspace();
	const [setupOpen, setSetupOpen] = useState(false);
	const topicInputRef = useRef<HTMLDivElement>(null);
	const [busy, setBusy] = useState(false);
	const glowEnabled = useUiEffect("ac-glow-card");
	const textureEnabled = useUiEffect("cu-texture-btn");
	const liquidEnabled = useUiEffect("au-liquid-button");
	const glassEnabled = useUiEffect("ld-glass-refract");
	const startingRef = useRef<AbortController | null>(null);
	useLayoutEffect(() => () => startingRef.current?.abort(), []);
	const { clipboard, notice, overlay, imageSlot } = useOpeningImages(catalog, busy);
	// Voice dictation (STT wave, 2026-09-17): finals append at the end of the
	// topic draft; the strip lives in the stats bar's middle slot.
	const dictation = useDictation({
		disabled: busy,
		// Ref-first: the join reads the mirror so the send resuming after
		// `await finish()` sees the dictated tail.
		append: (t, separator) => {
			const v = joinDictation(topicRef.current, t, separator, topicInputRef.current);
			topicRef.current = v;
			setTopic(v);
		},
	});
	const starterRef = useRef(new SessionStarter());
	const [startError, setStartError] = useState(false);
	/* Run end focuses the topic input (owner, 2026-10-01): the hands are on
	 * the keyboard from the stop. Falling edge only; this surface's only
	 * dictation target IS this textarea, so no case-split is needed. */
	// Tab navigates INTO the topic composer (owner, keyboard round
	// 2026-10-06): the only text field on this surface — and home's
	// composer is its OWN textarea, not the shared Composer component,
	// so the chain is the ref itself (the smoke caught a selector that
	// matched nothing here).
	const cycleTopicField = useCallback(
		(): readonly HTMLElement[] => (topicInputRef.current ? [topicInputRef.current] : []),
		[],
	);
	useFieldCycle(cycleTopicField);
	const dictationWasActiveRef = useRef(false);
	useEffect(() => {
		if (dictation.active) {
			dictationWasActiveRef.current = true;
		} else if (dictationWasActiveRef.current) {
			dictationWasActiveRef.current = false;
			if (isInteractionScopeEligible(topicInputRef.current, controller)) topicInputRef.current!.focus();
		}
	}, [dictation.active, controller]);

	/* PRACTICE MODE (owner, 2026-10-04): the graph composer's teach |
	 *  practice switch — practice creates a kind:"practice" session and
	 *  may carry proposition picks from the chain table (the chip above
	 *  the composer opens the picker; the picks seed the opening prompt).
	 *  Not enforcing any input format — the picks are a convenience. */
	const [mode, setMode] = useState<"teach" | "practice">("teach");
	const [practiceProps, setPracticeProps] = useState<GraphContextPick[]>([]);
	const [chainSelectOpen, setChainSelectOpen] = useState(false);
	// The chain table is CONTROLLED off this id set (the lifted pick).
	const pickedIds = useMemo(() => new Set(practiceProps.map((p) => p.id)), [practiceProps]);
	const [reviewFile, setReviewFile] = useState<string | null>();
	const [pickedFile, setPickedFile] = useState<string>();
	const generatedDraft = useRef("");
	const changePicks = useCallback((picks: GraphContextPick[]) => {
		setPickedFile(undefined);
		setPracticeProps(picks);
		if (!picks.length && generatedDraft.current && topicRef.current === generatedDraft.current) {
			generatedDraft.current = topicRef.current = "";
			setTopic("");
		}
	}, []);
	function chooseMode(next: "teach" | "practice", fromFile = false) {
		setMode(next);
		// Mode changes can replace our own starter but never the learner's text.
		const draft = topicRef.current;
		if ((fromFile && !draft.trim() && !dictation.active) || (generatedDraft.current && draft === generatedDraft.current)) {
			const text = next === "teach" ? uiText("Start with the selected topics. Fill in prerequisites as needed, show an application, then check my understanding in a different situation.")
				: uiText("Quiz me on the selected topics, one question at a time.");
			generatedDraft.current = text;
			topicRef.current = text;
			setTopic(text);
		}
	}
	function studyFile(next: "teach" | "practice", picks: GraphContextPick[], source: string) {
		if (!workspace || !source || startingRef.current) return;
		setPracticeProps(picks);
		setPickedFile(source);
		workspace.setDraft({ ...workspace.draft, mode: "learn" });
		chooseMode(next, true);
		setReviewFile(undefined);
		requestAnimationFrame(() => {
			if (isInteractionScopeEligible(topicInputRef.current, controller)) topicInputRef.current?.focus({ preventScroll: true });
		});
	}

	/* FINISH DICTATION FIRST (owner, 2026-10-01): Enter may arrive while a
	 * run is live with the topic still deferred in the run's buffer — stop
	 * the run, let the last finals land, THEN read the REF mirror (not the
	 * state closure) and run. Applies before the setup/key guards too, so
	 * an intercepted draft is the complete one. */
	const start = () => {
		if (startingRef.current) return;
		if (!dictation.active) {
			void begin();
			return;
		}
		// The recorder displays its error; do not start a session with a partial draft.
		void dictation.finish().then(() => begin(), () => {});
	};
	const begin = async () => {
		const t = topicRef.current.trim();
		const files = clipboard?.images ?? [];
		if ((!t && !files.length) || startingRef.current) return;
		// Unconfigured: the send INTERCEPTS into the setup flow (the draft
		// stays in the textarea; the learner sends it after Save).
		if (!configured) {
			setSetupOpen(true);
			return;
		}
		// The pre-send KEY guards (owner interlude, no-orphan-chats): the
		// models case guards BEFORE creation; the key cases must too — a
		// refused first send would otherwise leave an orphan error-shell
		// chat in the sidebar (the 503 lands only after POST /api/chats
		// already created the record). Zero providers opens connection setup;
		// an unavailable selection with another provider opens its ordinary
		// picker. The server's admission gate remains the belt.
		if (zeroKeys) {
			setSetupOpen(true);
			return;
		}
		const strong = catalog?.slots.strong?.model;
		if (selectedModelUnavailable(catalog, strong ? `${strong.provider}:${strong.id}` : undefined)) {
			openModelPicker();
			return; // Preserve the draft and never create an orphan session.
		}
		const request = new AbortController();
		startingRef.current = request;
		setBusy(true);
		setStartError(false);
		try {
			const slot = files.length ? await imageSlot(request.signal) : catalog?.slots.strong;
			if (request.signal.aborted) return;
			if (files.length && !slot) {
				startingRef.current = null;
				setBusy(false);
				openModelPicker();
				return;
			}
			// The map context (owner, 2026-10-04): picks in EITHER mode ride
			// the CREATION as graphContext — the server writes a
			// graph-context marker as message[0] (a separate custom message
			// before the learner's first user message, propositions + the
			// chains among them); the prompt stays the learner's own words.
			const target = await starterRef.current.start({
				title: t || uiText(mode === "practice" ? "Practice from a screenshot" : "Learn from a screenshot"),
				openingText: t,
				...(workspace?.state && { workspace: { ...workspace.draft, space: workspace.state.active ?? null } }),
				...(mode === "practice" ? { kind: "practice" } : {}),
				...(practiceProps.length > 0 ? { graphContext: { propositions: practiceProps } } : {}),
			}, fetch, JSON.stringify(slot), files, request.signal);
			if (request.signal.aborted) return;
			startTransition(() => {
				router.push(target);
			});
		} catch {
			if (request.signal.aborted) return;
			startingRef.current = null;
			setBusy(false);
			setStartError(true);
		}
	};

	return (
		<div ref={frameRef} data-page-frame="" className="flex h-dvh min-w-0">
			<div className="relative min-w-0 flex-1">
			{/* Window-drag strip (merged chrome, owner 2026-09-17): a dedicated
			    mask element, deliberately FIRST in the DOM. Electron's app-region
			    mask resolves by DOM order — a no-drag element subtracts only drag
			    regions that came EARLIER in the tree — not by z-index, so the
			    header's old inline drag region (after <main>) re-added itself over
			    the graph chrome row's carve-out and the buttons dragged the window.
			    Placed first, every carved control (chrome row, node detail card,
			    the toggle) comes later and subtracts correctly. Pure mask: it
			    never needs to receive events — the mask routes the pixels. */}
			<div className="lh-drag absolute inset-x-0 top-0 h-13" aria-hidden="true" />

			{/* The main view — full-bleed (owner, graph-view round 1): no
			    padding on any side; it runs from the sidebar to the right edge
			    and from the bottom to the top, under everything else. With
			    rendering OFF (graph.rendering, owner 2026-10-06) it is the
			    MINIMAL HOME — a quiet knowledge-base summary + the graph
			    chrome's survivors; data, extraction, and the pick flow are
			    untouched, and the chain table stays behind its button. */}
			<div ref={bodyRef} data-page-main-body="" className="absolute inset-0 flex">
			<div className="relative min-w-0 flex-1">
			{rendering && (
				<>
					<BackgroundBeams idPrefix="home" className="opacity-50" />
					<PerspectiveGridOverlay className="opacity-45" />
				</>
			)}
			<main className="absolute inset-0">
				<NotesImportPolicy initial={importConcurrency}>
				<OpenImportTopics.Provider value={workspace ? setReviewFile : null}>
				{rendering ? (
					<GraphView
						folderFilterSlot={folderFilterSlot}
						chainSelectOpen={chainSelectOpen}
						practiceSelection={pickedIds}
						onPracticeSelectionChange={changePicks}
						onChainSelectClose={() => setChainSelectOpen(false)}
					/>
				) : (
					<MinimalHome
						chainSelectOpen={chainSelectOpen}
						practiceSelection={pickedIds}
						onPracticeSelectionChange={changePicks}
						onChainSelectClose={() => setChainSelectOpen(false)}
					/>
				)}
				</OpenImportTopics.Provider>
				</NotesImportPolicy>
			</main>

			{/* New session — same floating blob as the chat composer, docked
			    OVER the graph (no gradient: the graph runs clean under it to the
			    bottom edge). Matches chat.tsx's DOCK geometry (max-w-[46rem]
			    px-4) so nothing shifts when a session starts (owner). */}
			<div data-graph-dock="" className="pointer-events-none absolute inset-x-0 bottom-0 pb-5">
				<div className="pointer-events-auto mx-auto w-full max-w-[46rem] px-4">
					{workspace && <div className="ds-home"><CourseToolbar practice={mode === "practice"} /></div>}
					{/* The pick bar (owner vision, 2026-10-04): the chain
					    table's selection is PERSISTENT — picked
					    propositions show here as a count + Clear in EITHER
					    mode (it survives mode switches; only a practice
					    send consumes it). Practice mode with nothing picked
					    shows the pick HINT so the affordance is discoverable;
					    teaching mode with nothing picked renders nothing. */}
					<ComposerActions
						picker={(practiceProps.length > 0 || mode === "practice") && (
							<NodePickerControl
								count={practiceProps.length}
								onOpen={() => pickedFile ? setReviewFile(pickedFile) : setChainSelectOpen(true)}
								onClear={() => changePicks([])}
							/>
						)}
						setup={zeroKeys ? (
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
						)}
					/>
					{startError && <p role="alert" className="mb-2 text-sm text-destructive">{uiText(OPENING_PROMPT_FAILURE)}</p>}
					{notice}
					<form
						data-attachment-composer=""
						data-working={busy || undefined}
						onPointerMove={glowEnabled ? trackGlowPointer : undefined}
						className={`flex items-end gap-1.5 rounded-2xl border bg-card p-1.5 shadow-lg${glowEnabled ? " lh-fx-glow-edge" : ""}${glassEnabled ? " lh-fx-glass" : ""}`}
					onSubmit={(e) => {
						e.preventDefault();
						void start();
					}}
				>
					{clipboard && (clipboard.images.length > 0 || clipboard.notice) && <div className="min-w-0 basis-full" inert={busy}>
						<LearnerImageStrip clipboard={clipboard} />
					</div>}
					<PathInput
						ref={topicInputRef}
						readOnly={busy}
						onPasteImages={clipboard?.onPasteImages}
						fileInsertion={!busy}
						value={topic}
						onValueChange={(value) => {
							generatedDraft.current = "";
							topicRef.current = value;
							setTopic(value);
						}}
						defaultDropTarget
						onKeyDown={(e) => {
							if (!isInteractionScopeEligible(e.currentTarget, controller)) return;
							// Esc ends dictation (the dictate decisions: click-again or
							// Esc) — stopPropagation claims it (keyboard wave A) so
							// the window chain doesn't also abort a turn.
							if (e.key === "Escape" && dictation.active) {
								controller?.claimEscape(e);
								e.preventDefault();
								e.stopPropagation();
								dictation.cancel();
								return;
							}
							if (e.key === "Enter" && !e.shiftKey) {
								e.preventDefault();
								void start();
							}
						}}
						placeholder={clipboard ? mode === "practice" ? uiText("Describe a problem or paste a screenshot…") : uiText("Enter a topic or paste a screenshot…") :
							mode === "practice" ? uiText("What do you want to practice?") : uiText("What do you want to learn?")}
						autoFocus
						className="field-sizing-content lh-input max-h-48 min-h-10 flex-1 resize-none bg-transparent px-2.5 py-2 outline-none placeholder:text-muted-foreground"
					/>
					{!busy && <AttachFilesButton editorRef={topicInputRef} onImages={clipboard?.addFiles} />}
					<Hint label={uiText("Start session")} binding="enter" side="top">
						{liquidEnabled ? (
							<LiquidButton
								type="submit"
								ariaLabel={uiText("Start session")}
								disabled={(!topic.trim() && !dictation.active && !clipboard?.images.length) || busy}
								className={`lh-composer-send size-10 shrink-0 !rounded-[10px] !p-0${textureEnabled ? " lh-fx-texture-btn" : ""}`}
							>
								{workspace ? <ArrowUpIcon className="size-5" /> : <CornerDownLeftIcon className="size-5" />}
							</LiquidButton>
						) : (
							<button
								type="submit"
								aria-label={uiText("Start session")}
								disabled={(!topic.trim() && !dictation.active && !clipboard?.images.length) || busy}
								className={`lh-composer-send flex size-10 shrink-0 items-center justify-center rounded-[10px] bg-primary text-primary-foreground transition-colors hover:opacity-90 disabled:opacity-40${textureEnabled ? " lh-fx-texture-btn" : ""}`}
							>
								{workspace ? <ArrowUpIcon className="size-5" /> : <CornerDownLeftIcon className="size-5" />}
							</button>
						)}
					</Hint>
					</form>
					{/* Same as the chat view's under-composer stats bar (owner) — no
					    session yet, so the LEFT side renders nothing (wave 7 sweep)
					    while the RIGHT keeps the strong-slot control (fix wave: the
					    pills write /api/settings/models). */}
					<StatsBar
						dictationSlot={dictationStrip(<CourseActions />, dictation, busy)}
						turns={[] as TurnUsage[]}
						leadingSlot={
							<div className="flex items-center gap-0.5 rounded-md border border-border/60 bg-background p-0.5" data-testid="home-mode-switch">
								{(["teach", "practice"] as const).map((m) => (
									<button
										key={m}
										type="button"
										data-testid={`home-mode-${m}`}
										disabled={busy}
										onClick={() => chooseMode(m)}
										className={
											"flex items-center gap-1 rounded-sm px-2 py-0.5 text-[11px] uppercase tracking-wider transition-[color,background-color,transform] duration-100 active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100 " +
											(mode === m
												? "bg-accent text-foreground"
												: "text-muted-foreground hover:text-foreground")
										}
									>
										{m === "practice" ? <DumbbellIcon aria-hidden="true" className="size-3" /> : null}
										{workspace ? m === "teach" ? uiText("教学") : uiText("练习") : m === "teach" ? uiText("Teach") : uiText("Practice")}
									</button>
								))}
							</div>
						}
					/>
				</div>
			</div>

			{/* Match the header's geometry and paint order over the composer,
			    without raising the trigger above native graph overlays. */}
			{rendering && (
				<div className={TOP_ROW}>
					<SidebarToggleSpacer />
					<div ref={setFolderFilterSlot} data-testid="graph-folder-filter-slot" className="pointer-events-auto empty:hidden" />
				</div>
			)}
			</div>
			<SurfaceRegion target={surfaceTarget}>{overlay}</SurfaceRegion>
			</div>
			{/* Floating host chrome stays outside page-content coverage, after
			    the region at the same owned-surface rank. The drag mask remains
			    first so later controls retain their Electron no-drag carve-outs. */}
			<header style={chromeStyle} className={TOP_ROW}>
				<div className="pointer-events-auto contents">
					<SidebarToggle />
				</div>
				<RightPanelRevealButton target={surfaceTarget} floating />
			</header>
			</div>
			<RightPanelRegion regionRef={panelRef} />
			{reviewFile !== undefined && <ImportTopics key={reviewFile} filePath={reviewFile} initialSelection={pickedIds}
				onClose={() => setReviewFile(undefined)} onStudy={studyFile} busy={busy} />}

			{/* First-run setup (unconfigured): the CTA's target and the send
			    interception's landing surface — stage 1 is the self-contained
			    first-key screen (zero-keys wave); Save never sends — the
			    draft stays for the learner to send (owner 2026-10-09). */}
			<SetupDialog
				open={setupOpen}
				onClose={() => setSetupOpen(false)}
				onDone={() => {
					setSetupOpen(false);
					// Save only saves: the draft waits in the composer.
				}}
				/>
		</div>
	);
}
