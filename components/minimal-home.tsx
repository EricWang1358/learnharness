"use client";

/**
 * THE MINIMAL HOME (owner, 2026-10-06 — the no-graph home, take two):
 * when GRAPH RENDERING is off (graph.rendering in settings), the home's
 * main view is this — deliberately quiet, deliberately minimal. The
 * eventual plan is the DATA VIEW as home; until that is designed and
 * built, this is the placeholder that asks for nothing new: the SAME
 * composer blob home already floats (teach/practice switcher + pick
 * pill — untouched), the graph chrome's survivors in the SAME places
 * the graph view keeps them (top-right column: actions row, cost pill
 * BELOW it), and a centered, quiet summary of the knowledge base in
 * numbers. No recent sessions (the sidebar owns that), no canvas, no
 * list scrolling under the composer.
 *
 * The CHAIN TABLE stays behind its button exactly as on the graph view:
 * the standard overlay, unchanged — this component owns only the button.
 * The practice pick flow mirrors GraphView's contract verbatim (home
 * lifts the pick set; the chip opens the overlay in select mode).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ListTreeIcon } from "lucide-react";
import { ChainTableOverlay } from "@/components/chain-table.tsx";
import { GraphCostControl } from "@/components/graph-view.tsx";
import { NotesImportControl, useNotesImport } from "@/components/notes-import.tsx";
import { NotesImportFeedback } from "@/components/dsh/import-feedback";
import { Hint } from "@/components/ui/hint";
import type { ChatSummary, GraphCostSummary, GraphSnapshot } from "@/src/core";
import { useUiLanguage, useUiText } from "./ui-language";
import { useUiEffect } from "@/components/ui-effects/hooks";
import {
	BackgroundBeams,
	LetterSpread,
	MagneticPill,
	MarkerHighlighter,
	PerspectiveGridOverlay,
	ShiftCard,
	TextPressure,
	TiltCard,
	WordReel,
	trackGlowPointer,
} from "@/components/ui-effects/primitives";

/** The quiet centered summary — a pure body (props in, markup out) so
 * the render suite can pin it statically. Very quiet by owner ruling:
 * muted small text, no cards, no chrome. */
export function KnowledgeSummary({
	propositions,
	chains,
	teachSessions,
	practiceSessions,
	importedNotes,
}: {
	propositions: number;
	chains: number;
	teachSessions: number | null;
	practiceSessions: number | null;
	importedNotes: number;
}) {
	const empty =
		propositions === 0 && chains === 0 && teachSessions === 0 && practiceSessions === 0 && importedNotes === 0;
	return (
		<div data-testid="knowledge-summary" className="flex flex-col items-center text-center">
			{/* Own-line law (owner, 2026-10-06): every count sits on its own
			    row — no dot separators; the two blocks (graph, sessions)
			    part with one empty line; the notes COUNT (never the file
			    list) rides after the same parting. */}
			<div className="flex flex-col gap-1">
				<p className="font-ui text-sm text-muted-foreground">
					{propositions} {propositions === 1 ? "proposition" : "propositions"}
				</p>
				<p className="font-ui text-sm text-muted-foreground">
					{chains} {chains === 1 ? "chain" : "chains"}
				</p>
			</div>
			<div className="h-4" aria-hidden="true" />
			<div className="flex flex-col gap-1">
				<p className="font-ui text-sm text-muted-foreground">
					{teachSessions ?? "—"} {teachSessions === 1 ? "teaching session" : "teaching sessions"}
				</p>
				<p className="font-ui text-sm text-muted-foreground">
					{practiceSessions ?? "—"} {practiceSessions === 1 ? "practice session" : "practice sessions"}
				</p>
			</div>
			<div className="h-4" aria-hidden="true" />
			<p className="font-ui text-sm text-muted-foreground">
				{importedNotes} {importedNotes === 1 ? "imported note" : "imported notes"}
			</p>
			{empty && (
				<div className="pt-2 font-ui text-xs text-muted-foreground/70">
					<p>Start a session to begin learning.</p>
					<p className="mt-1">Attach your material with the paperclip or drag and drop.</p>
				</div>
			)}
		</div>
	);
}

export function MinimalHome({
	chainSelectOpen = false,
	practiceSelection,
	onPracticeSelectionChange,
	onChainSelectClose,
}: {
	/** The lifted pick set drives the overlay's select mode (Done instead
	 * of the delete fence); the chip in home's composer reflects it. */
	chainSelectOpen?: boolean;
	practiceSelection?: ReadonlySet<string>;
	onPracticeSelectionChange?: (nodes: { id: string; name: string; statement: string }[]) => void;
	onChainSelectClose?: () => void;
}) {
	const [snapshot, setSnapshot] = useState<GraphSnapshot | null>(null);
	const [costs, setCosts] = useState<GraphCostSummary | null>(null);
	const [chats, setChats] = useState<Record<string, unknown>[] | null>(null);
	const [chainsOpen, setChainsOpen] = useState(false);
	const graphRead = useRef(0);

	const readState = useCallback(() => {
		const request = ++graphRead.current;
		fetch("/api/graph")
			.then((res) => res.json() as Promise<GraphSnapshot>)
			.then((next) => {
				// An earlier read may finish after a deletion-driven refresh.
				if (request === graphRead.current) setSnapshot(next);
			})
			.catch(() => {});
		fetch("/api/graph/costs")
			.then((res) => res.json() as Promise<GraphCostSummary>)
			.then(setCosts)
			.catch(() => {});
		fetch("/api/chats")
			.then(async (res) => {
				if (!res.ok) return;
				const body: unknown = await res.json();
				if (typeof body !== "object" || body === null || !("chats" in body) || !Array.isArray(body.chats)) return;
				const rows: unknown[] = body.chats;
				// A failed or malformed list is not evidence of an empty library.
				if (rows.every((row): row is Record<string, unknown> => typeof row === "object" && row !== null && !Array.isArray(row))) {
					setChats(rows);
				}
			})
			.catch(() => {});
	}, []);
	useEffect(() => {
		readState();
		window.addEventListener("lh:graph-revision", readState);
		return () => {
			graphRead.current++;
			window.removeEventListener("lh:graph-revision", readState);
		};
	}, [readState]);

	// The practice chip opens the table in select mode (GraphView's law):
	// the pick intent raises the overlay; Done/close reports back down.
	useEffect(() => {
		if (chainSelectOpen) setChainsOpen(true);
	}, [chainSelectOpen]);

	// Refetch even after incomplete imports: earlier writes and spend remain.
	const notesImport = useNotesImport({ onFinish: readState });
	const { importing, onImportFiles } = notesImport;

	const uiText = useUiText();
	const language = useUiLanguage();
	const pressureEnabled = useUiEffect("rb-text-pressure");
	const highlighterEnabled = useUiEffect("b2-rb-highlighter");
	const wordReelEnabled = useUiEffect("b2-mp-word-reel");
	const glowEnabled = useUiEffect("ac-glow-card");
	const tiltEnabled = useUiEffect("ac-tilt-card");
	const magneticEnabled = useUiEffect("mp-magnetic-pill");
	const shiftCardEnabled = useUiEffect("cu-shift-card");
	const glassEnabled = useUiEffect("ld-glass-refract");
	const reelWords = (language ?? (process.env.LH_RELEASE_PREFIX === "dsh-" ? "zh" : "en")) === "zh"
		? ["先测再学", "以问促思", "连接概念", "长久记忆"]
		: ["Probe first", "Learn deeply", "Connect ideas", "Retain longer"];

	const teachSessions = chats?.filter((c) => c.kind === "teach").length ?? null;
	const practiceSessions = chats?.filter((c) => c.kind === "practice").length ?? null;
	const propCount = snapshot?.propositions.length ?? 0;
	const chainCount = snapshot?.chains.length ?? 0;
	const noteCount = Object.keys(snapshot?.fileSources ?? {}).length;
	const cardShell = tiltEnabled || glowEnabled || glassEnabled;

	const summaryNode = (
		<KnowledgeSummary
			propositions={propCount}
			chains={chainCount}
			teachSessions={teachSessions}
			practiceSessions={practiceSessions}
			importedNotes={noteCount}
		/>
	);

	return (
		<div className="relative h-full">
			<BackgroundBeams idPrefix="minimal-home" className="opacity-70" />
			<PerspectiveGridOverlay className="opacity-60" />
			{/* The quiet summary — centered, biased up off the composer. */}
			<div className="pointer-events-none flex h-full flex-col items-center justify-center pb-40">
				{pressureEnabled && (
					<TextPressure
						text={uiText("LearnHarness")}
						shiny
						className="pointer-events-auto mb-3 justify-center font-title text-4xl tracking-tight text-foreground"
					/>
				)}
				{(highlighterEnabled || wordReelEnabled) && (
					<div className="mb-4 flex items-center gap-2 text-xs text-muted-foreground">
						{highlighterEnabled && (
							<MarkerHighlighter>
								{uiText(language === "zh" || (!language && process.env.LH_RELEASE_PREFIX === "dsh-") ? "知识图谱" : "Knowledge base")}
							</MarkerHighlighter>
						)}
						{wordReelEnabled && (
							<>
								{highlighterEnabled && <span aria-hidden="true">·</span>}
								<WordReel words={reelWords} className="font-medium text-foreground/80" />
							</>
						)}
					</div>
				)}
				{cardShell ? (
					<TiltCard
						className={`pointer-events-auto rounded-2xl border border-border/60 bg-card/65 px-7 py-5${glowEnabled ? " lh-fx-glow-edge" : ""}${glassEnabled ? " lh-fx-glass" : ""}`}
					>
						{summaryNode}
					</TiltCard>
				) : (
					summaryNode
				)}
				{magneticEnabled && (
					<div className="pointer-events-auto mt-4 flex items-center gap-2">
						<MagneticPill onClick={() => setChainsOpen(true)}>
							<ListTreeIcon className="size-3" aria-hidden="true" />
							{uiText("Chains")} · {chainCount}
						</MagneticPill>
					</div>
				)}
				{shiftCardEnabled && (
					<div className="pointer-events-auto mt-4 grid w-full max-w-md grid-cols-2 gap-3 px-4">
						<ShiftCard
							onPointerMove={glowEnabled ? trackGlowPointer : undefined}
							className={glowEnabled ? "lh-fx-glow-edge" : undefined}
							actionHint={uiText("查看推理链")}
							actions={
								<button
									type="button"
									onClick={() => setChainsOpen(true)}
									className="cursor-pointer rounded-md border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-foreground transition-[color,background-color,transform] duration-100 hover:bg-accent active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100"
								>
									{uiText("打开")}
								</button>
							}
						>
							<div className="px-3.5 py-2.5 text-left">
								<div className="text-xs font-medium text-foreground"><LetterSpread>{uiText("Chains")}</LetterSpread></div>
								<div className="text-[11px] text-muted-foreground">
									{propCount} · {chainCount}
								</div>
							</div>
						</ShiftCard>
						<ShiftCard
							onPointerMove={glowEnabled ? trackGlowPointer : undefined}
							className={glowEnabled ? "lh-fx-glow-edge" : undefined}
							actionHint={uiText("浏览已导入")}
							actions={
								<button
									type="button"
									onClick={() => setChainsOpen(true)}
									className="cursor-pointer rounded-md border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-foreground transition-[color,background-color,transform] duration-100 hover:bg-accent active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100"
								>
									{uiText("查看")}
								</button>
							}
						>
							<div className="px-3.5 py-2.5 text-left">
								<div className="text-xs font-medium text-foreground"><LetterSpread>{uiText("Notes")}</LetterSpread></div>
								<div className="text-[11px] text-muted-foreground">
									{noteCount}
								</div>
							</div>
						</ShiftCard>
					</div>
				)}
			</div>

			{/* The chrome survivors in the graph view's own places (owner,
			    2026-10-06): the top-right column — actions row (Chains +
			    Import, the same 36px band pills), the cost pill BELOW it.
			    The column carries lh-no-drag EXACTLY like the graph
			    chrome's (the DOM-order mask law): without it the drag band
			    swallows the clicks in Electron — the buttons dragged the
			    window instead. Node search and the render-settings gear are
			    canvas things and stay gone; Import ALWAYS renders (the
			    entry law). */}
			<div data-graph-right-chrome="" className="lh-no-drag lh-wco-floating absolute top-2 z-10 flex flex-col items-end gap-2">
				<div className="flex min-w-0 items-start gap-2">
					<div
						onPointerMove={glowEnabled ? trackGlowPointer : undefined}
						className={`graph-chrome-fade-in shrink-0 rounded-xl border bg-card/85 px-1 py-[3px] shadow-lg backdrop-blur${glowEnabled ? " lh-fx-glow-edge" : ""}`}
					>
						<Hint label="Every reasoning chain" side="bottom">
							<button
								type="button"
								onClick={() => setChainsOpen(true)}
								data-testid="open-chain-table"
								className="flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs text-muted-foreground transition-[color,background-color,transform] duration-100 hover:bg-accent active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100"
							>
								<ListTreeIcon className="size-3" />
								Chains
							</button>
						</Hint>
					</div>
					<NotesImportControl importing={importing} onImportFiles={onImportFiles} />
				</div>
				<NotesImportFeedback state={notesImport} />
				{costs && costs.runs.length > 0 && <GraphCostControl costs={costs} />}
			</div>

			{/* The chain table — the STANDARD overlay, unchanged, behind its
			    button. LAST CHILD OF THE ROOT, DELIBERATELY (the graph view's
			    DOM-order drag law): app-region subtraction resolves by DOM
			    order, so a full-bleed surface covering the drag band must
			    paint after everything it covers. */}
			<ChainTableOverlay
				open={chainsOpen}
				nodes={snapshot?.propositions ?? []}
				chains={snapshot?.chains ?? []}
				sessions={snapshot?.sessions ?? {}}
				fileSources={snapshot?.fileSources ?? {}}
				onClose={() => {
					setChainsOpen(false);
					onChainSelectClose?.();
				}}
				selectMode={chainSelectOpen}
				controlledSelection={practiceSelection}
				onSelectionChange={(ids) => {
					// Resolve ids → nodes against the live snapshot; the
					// caller holds the pick set (count + seed).
					const props = snapshot?.propositions ?? [];
					const picked: { id: string; name: string; statement: string }[] = [];
					for (const id of ids) {
						const n = props.find((node) => node.id === id);
						if (n) picked.push({ id: n.id, name: n.name, statement: n.statement });
					}
					onPracticeSelectionChange?.(picked);
				}}
			/>
		</div>
	);
}
