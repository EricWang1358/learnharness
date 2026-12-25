"use client";

import { useUiText } from "./ui-language";
import { Hint } from "@/components/ui/hint";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIcon, BotIcon, FileTextIcon, PenToolIcon, PlayIcon, SearchIcon, SquareIcon, WaypointsIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { CallUsage, JobKind, JobRecord } from "@/src/core";
import { isModelsRefusal, isProviderKeyRefusal, subscriptionLabel, subscriptionLabels } from "@/src/core";
import { formatTokens, planCostLabel } from "@/components/usage-format";
import { useServerEvent, useServerResync } from "@/components/server-events";

/**
 * THE BACKGROUND-AGENTS SECTION (owner, sidebar round — the successor of
 * the retired bottom-right floating dock): the bottom strip of the LEFT
 * SIDEBAR, one blob per running BACKGROUND process — session sub-agents
 * (research/demo/visual) and global extraction runs. Teaching turns are
 * deliberately NOT here: the section exists to give background processes
 * the observability the learner can't otherwise see; an in-flight teaching
 * turn is fully visible where it happens (user decision, 2026-09).
 *
 * Data: ONE feed of GET /api/activity (jobs across ALL chats, title-joined,
 * oldest-first + extraction runs), fetched when truth moves (events
 * channel, S5) and folded client-side with core/prices.ts.
 * Cost is INFERRED server-side through Pi; the context line is the LAST model call's
 * input+output against the model's limit (JobUsage.lastStep — pending
 * contract) — never a cumulative sum, which would be the wrong number.
 * Absent data renders "—", never zero (the doctrine).
 *
 * Quiet/ambient by design: no entry animations, stable keys, updates land
 * in place — refreshes never flicker. ALWAYS present (owner, sidebar round):
 * empty means EMPTY — the header sits alone, nothing hides; it populates and
 * GROWS when processes run (max-h + internal scroll so a pile never crowds
 * the session list). The sidebar's closed state means the learner opted
 * out — no ambient signal while closed (user decision: invisibility until
 * a clearer observability story wants building). Per blob: kind icon,
 * elapsed, cost, activity line, an explicit END button (POST
 * /api/activity/abort — the wave-4 backend is live): 404/409 mean the
 * process is already gone (refresh, no error); real failures degrade to
 * an inline "Abort failed", never a dead control. Detail (context, model,
 * steps, session link) EXPANDS INLINE — the section scrolls, so a
 * floating popover would clip at its bounds.
 */

// ─── Wire shapes (client-safe mirrors of server/observability.ts) ────────────

/** JobUsage extended by the pending lastStep contract (the context line). */
interface FeedUsage extends NonNullable<JobRecord["usage"]> {
	lastStep?: CallUsage;
}

export interface FeedJob extends JobRecord {
	/** Read-time server estimate; absent on older transport payloads. */
	costUsd?: number | null;
	title: string;
	usage?: FeedUsage;
	/** Server-joined live catalog limit (owner amendment 2026-09-23) —
	 *  null when the model is missing from pi's catalog (no context line). */
	contextLimit: number | null;
}

export interface FeedExtraction {
	/** Unique row id (source id, or "src#i" for chunk jobs). */
	id: string;
	chatId: string;
	sessionId?: string;
	part?: { i: number; n: number };
	title: string;
	phase: string;
	startedAt: number;
}

export interface FeedPluginWorker {
	id: string;
	taskId: string;
	pluginId: string;
	definitionId: string;
	status: "queued" | "running";
	title: string;
	createdAt: string;
	updatedAt: string;
	activity?: string;
	model: { provider: string; id: string };
	usage?: FeedUsage;
	costUsd: number | null;
	contextLimit: number | null;
}

export interface ActivityFeed {
	jobs: FeedJob[];
	/** Optional for older payloads and consumers; current server always sends it. */
	pluginWorkers?: FeedPluginWorker[];
	extractions: FeedExtraction[];
}

const EMPTY_FEED: ActivityFeed = { jobs: [], pluginWorkers: [], extractions: [] };

// ─── The activity feed (composition root: the root layout) ───────────────────

const ActivityContext = createContext<{ feed: ActivityFeed; refresh: () => void }>({
	feed: EMPTY_FEED,
	refresh: () => {},
});

/**
 * THE ACTIVITY FEED, PUSH-DRIVEN (architecture S5, 2026-10-02): the
 * adaptive poll is RETIRED — the dock refetches exactly when truth moves.
 * Every cause is announced on the events channel: extraction phase
 * transitions (activity-changed), job writes
 * (jobs-changed — the running-jobs blobs), and channel resync (reconnect /
 * dev-restart catch-up) — plus the one client-local cause that predates
 * the channel: visibility, a tab becoming visible refetches at once.
 * Announced fetches ride a 250ms trailing debounce (extraction phase
 * bursts); resync and visibility are immediate. A failed
 * fetch keeps the last feed (the dock never flickers to empty on a blip).
 */
export function ActivityProvider({ children }: { children: React.ReactNode }) {
	const [feed, setFeed] = useState<ActivityFeed>(EMPTY_FEED);
	const [nonce, setNonce] = useState(0);
	const refresh = useCallback(() => setNonce((n) => n + 1), []);
	const refreshRef = useRef(refresh);
	refreshRef.current = refresh;
	const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

	useEffect(() => {
		let alive = true;
		void (async () => {
			try {
				const res = await fetch("/api/activity");
				if (res.ok) {
					const data = (await res.json()) as Partial<ActivityFeed>;
					if (alive)
						setFeed({ jobs: data.jobs ?? [], pluginWorkers: data.pluginWorkers ?? [], extractions: data.extractions ?? [] });
				}
			} catch {
				// transport blip: keep the last feed, announce again next event
			}
		})();
		return () => {
			alive = false;
		};
	}, [nonce]);

	// Announcements → one trailing fetch per burst (the S4 debounce law).
	const scheduleAnnouncedFetch = () => {
		if (debounceRef.current) clearTimeout(debounceRef.current);
		debounceRef.current = setTimeout(() => {
			debounceRef.current = undefined;
			refreshRef.current();
		}, 250);
	};
	useServerEvent("activity-changed", scheduleAnnouncedFetch);
	useServerEvent("jobs-changed", scheduleAnnouncedFetch);
	// Reconnect catch-up: events missed while the channel was down.
	useServerResync(() => refreshRef.current());

	// The visibility nudge: returning to the tab refetches immediately —
	// anything missed while hidden lands at once.
	useEffect(() => {
		const onVisibility = () => {
			if (document.visibilityState === "visible") setNonce((n) => n + 1);
		};
		document.addEventListener("visibilitychange", onVisibility);
		return () => document.removeEventListener("visibilitychange", onVisibility);
	}, []);

	// The debounce timer never outlives the provider.
	useEffect(
		() => () => {
			if (debounceRef.current) clearTimeout(debounceRef.current);
		},
		[],
	);

	const contextValue = useMemo(() => ({ feed, refresh }), [feed, refresh]);
	return <ActivityContext.Provider value={contextValue}>{children}</ActivityContext.Provider>;
}

/** The activity feed seam for the rest of the shell: the dock's data +
 *  its refresh nudge. The remaining nudgers are client-visible causes
 *  (the extract/import buttons — extraction-coverage, graph-view); every
 *  server-side cause announces itself on the events channel now. */
export function useActivity(): { feed: ActivityFeed; refresh: () => void } {
	return useContext(ActivityContext);
}

// ─── Pure presentation helpers (exported for tests) ──────────────────────────

/** One dock blob: the unified view of a job or an extraction run. */
export interface ActivityBlob {
	/** job.id, or the extraction job's row id (source id, or "src#i" for
	 *  chunk jobs — unique per row, per-chunk jobs owner 2026-09-28). */
	id: string;
	process: "job" | "plugin-worker" | "extraction";
	/** Sub-agent kind for jobs (extraction blobs have none). */
	jobKind?: JobKind;
	/** Extraction phase (extracting/auditing/merging/embedding); jobs carry none. */
	phase?: string;
	title: string;
	chatId?: string;
	/** Only a verified session has an Open session link. */
	sessionId?: string;
	/** ms epoch — blobs order oldest-first and elapsed counts from it. */
	startedAt: number;
	/** Inferred USD cost (jobCost) — null renders "—". */
	cost: number | null;
	/** Last model call's footprint vs the model's limit — null renders "—". */
	context: { used: number; limit: number } | null;
	/** Latest human-readable activity line (""). */
	activity: string;
	/** Sub-agent model id, when usage is reported. */
	model?: string;
	/** Model calls made so far, when usage is reported. */
	steps?: number;
}

/** Merge the feed into one oldest-first blob list (the stable blob order). */
export function toBlobs(feed: ActivityFeed): ActivityBlob[] {
	const blobs: ActivityBlob[] = feed.jobs.map((job) => {
		const usage = job.usage;
		let context: ActivityBlob["context"] = null;
		const lastStep = usage?.lastStep;
		// Context-meter amendment (owner 2026-09-23): the limit comes off
		// the FEED (server-joined from pi's live catalog) — no client-side
		// table. Null limit = no context line (usage-only render is the
		// blob shape's call — here the line simply hides).
		const limit = job.contextLimit;
		if (usage && lastStep && limit !== null && lastStep.inputTokens !== undefined) {
			// Same metric as the session meter (four normalized buckets — the
			// context-meter audit, owner 2026-09-23): all four directions.
			// Provider "input" EXCLUDES cacheRead/cacheWrite, so input+output
			// alone reads wildly low on cache-heavy jobs.
			context = {
				used:
					lastStep.inputTokens +
					(lastStep.outputTokens ?? 0) +
					(lastStep.cacheReadTokens ?? 0) +
					(lastStep.cacheWriteTokens ?? 0),
				limit,
			};
		}
		return {
			id: job.id,
			process: "job",
			jobKind: job.kind,
			title: job.kind === "plugin" ? job.plugin?.label || job.plugin?.toolName || "Plugin worker" : job.title,
			chatId: job.chatId,
			sessionId: job.chatId,
			startedAt: Date.parse(job.createdAt) || 0,
			cost: job.costUsd ?? null,
			context,
			// BYOK (owner, 2026-09-22): a refusal is info, not failure —
			// the honest line the runner left ("failed") reads as setup
			// needed, matching the dispatch card's quiet tone. The
			// provider-key refusal twin (zero-keys wave, Platform's
			// 66dbea9): a pinned model whose key is gone reads as the key
			// being needed, same quiet tone.
			activity: isModelsRefusal(job.error)
				? "needs model setup"
				: isProviderKeyRefusal(job.error)
					? "needs a provider key"
					: (job.activity ?? ""),
			model: usage?.model,
			steps: usage?.steps,
		};
	});
	for (const task of feed.pluginWorkers ?? []) {
		const last = task.usage?.lastStep;
		blobs.push({
			id: task.id, process: "plugin-worker", jobKind: "plugin", title: task.title,
			startedAt: Date.parse(task.createdAt) || 0,
			cost: task.costUsd ?? null,
			context: task.contextLimit !== null && last?.inputTokens !== undefined
				? { used: last.inputTokens + (last.outputTokens ?? 0) + (last.cacheReadTokens ?? 0) + (last.cacheWriteTokens ?? 0), limit: task.contextLimit }
				: null,
			activity: task.activity ?? task.status,
			model: task.usage?.model ?? `${task.model.provider}:${task.model.id}`,
			steps: task.usage?.steps,
		});
	}
	for (const run of feed.extractions) {
		blobs.push({
			id: run.id,
			process: "extraction",
			phase: run.phase,
			title: run.title,
			chatId: run.chatId,
			sessionId: run.sessionId,
			startedAt: run.startedAt,
			cost: null, // extraction runs don't ride the money channel (v1)
			context: null,
			activity: "",
		});
	}
	blobs.sort((a, b) => a.startedAt - b.startedAt);
	return blobs;
}

/** Elapsed as a compact ticking string: 45s / 3m 04s / 1h 12m. */
export function formatElapsed(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
	return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

// ─── The section (the sidebar's bottom strip) ─────────────────────────────────

/** A 1s heartbeat while the section is populated — elapsed lines tick. */
function useNow(active: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	// An empty section has no heartbeat. Refresh its clock before the first row paints.
	useLayoutEffect(() => {
		if (active) setNow(Date.now());
	}, [active]);
	useEffect(() => {
		if (!active) return;
		const t = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(t);
	}, [active]);
	return now;
}

const ActivityClockContext = createContext(0);

function ActivityClock({ active, children }: { active: boolean; children: React.ReactNode }) {
	const now = useNow(active);
	return <ActivityClockContext.Provider value={now}>{children}</ActivityClockContext.Provider>;
}

function ActivityElapsed({ startedAt }: { startedAt: number }) {
	return formatElapsed(useContext(ActivityClockContext) - startedAt);
}

const KIND_ICON: Record<JobKind, typeof SearchIcon> = {
	research: SearchIcon,
	demo: PlayIcon,
	visual: PenToolIcon,
	pdf: FileTextIcon, // sources v0 — type-forced entry (JobKind grew "pdf")
	plugin: BotIcon,
};

type AbortState = {
	phase: "request" | "acknowledged" | "failed";
	initiator: string;
	runs: readonly string[];
};
type AbortFeedback = "pending" | "failed";
const abortId = (blob: ActivityBlob) => blob.process === "extraction" ? blob.chatId : blob.id;
const abortTargetKey = (blob: ActivityBlob) => JSON.stringify([blob.process, abortId(blob)]);
// Preparation hands its first chunk the same controller and start time.
// Normalize only that row rename; different chunks may share a start time.
const abortRunKey = (blob: ActivityBlob) => {
	const row = blob.process === "extraction" && blob.id === blob.chatId ? blob.id + "#1" : blob.id;
	return JSON.stringify([blob.process, row, blob.startedAt]);
};

function visibleAbort(state: AbortState | undefined, runs: ReadonlySet<string>): AbortState | undefined {
	if (!state || state.phase === "request") return state;
	if (state.phase === "failed") return runs.has(state.initiator) ? state : undefined;
	return state.runs.some(run => runs.has(run)) ? state : undefined;
}

export function ActivitySection({ feed: feedProp }: { feed?: ActivityFeed }) {
	const uiText = useUiText();
	const ctx = useContext(ActivityContext);
	const feed = feedProp ?? ctx.feed;
	const refresh = ctx.refresh;
	const blobs = useMemo(() => toBlobs(feed), [feed]);
	const [openBlob, setOpenBlob] = useState<string | null>(null); // detail, inline-expanded
	const [abortStates, setAbortStates] = useState<Record<string, AbortState>>({});
	const abortsInFlight = useRef(new Set<string>());
	const currentRuns = useMemo(() => new Set(blobs.map(abortRunKey)), [blobs]);
	useEffect(() => {
		setAbortStates(previous => {
			const entries = Object.entries(previous);
			const remaining = entries.filter(([, state]) => visibleAbort(state, currentRuns));
			return entries.length === remaining.length ? previous : Object.fromEntries(remaining);
		});
	}, [currentRuns]);
	// Refs for stable abort handlers (no re-created closures per tick).
	const abortRef = useRef({ blobs, refresh, abortStates, currentRuns });
	abortRef.current = { blobs, refresh, abortStates, currentRuns };

	const { totalCost, partialCost } = useMemo(() => {
		const priced = blobs.map((b) => b.cost).filter((c): c is number => c !== null);
		return {
			totalCost: priced.length === 0 ? null : priced.reduce((a, c) => a + c, 0),
			// Extraction is outside this meter; subscriptions already have their own labels.
			partialCost: priced.length > 0 && blobs.some(blob =>
				blob.process !== "extraction" && blob.cost === null && !subscriptionLabel(blob.model)),
		};
	}, [blobs]);

	const abort = useCallback(async (blob: ActivityBlob) => {
		// Extractions stop by source; remember the currently affected runs
		// so an acknowledgement guards every chunk until those runs disappear.
		const target = abortTargetKey(blob);
		const { blobs: shown, abortStates: states, currentRuns: runs } = abortRef.current;
		const initiator = abortRunKey(blob);
		const active = visibleAbort(states[target], runs);
		if (!runs.has(initiator) || abortsInFlight.current.has(target) || (active && active.phase !== "failed")) return;
		const pending: AbortState = {
			phase: "request",
			initiator,
			runs: shown.filter(row => abortTargetKey(row) === target).map(abortRunKey),
		};
		abortsInFlight.current.add(target);
		setAbortStates(current => ({ ...current, [target]: pending }));
		const finish = (phase: "acknowledged" | "failed" | null) => {
			const next = phase && visibleAbort({ ...pending, phase }, abortRef.current.currentRuns);
			setAbortStates(current => {
				if (current[target] !== pending) return current;
				if (next) return { ...current, [target]: next };
				const { [target]: _drop, ...rest } = current;
				return rest;
			});
		};
		try {
			const res = await fetch("/api/activity/abort", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ kind: blob.process, id: abortId(blob) }),
			});
			if (!res.ok) {
				// Already gone: refresh and clear; nothing to report.
				if (res.status === 404 || res.status === 409) {
					finish(null);
					abortRef.current.refresh();
					return;
				}
				throw new Error(String(res.status));
			}
			finish("acknowledged");
			abortRef.current.refresh();
		} catch {
			finish("failed");
		} finally {
			abortsInFlight.current.delete(target);
		}
	}, []);

	// Sidebar-native skin (owner, sidebar round): part of the sidebar's
	// surface, not a floating card — the border-t separator matches the
	// sidebar's own edge line, the header matches the "Sessions" label, the
	// rows match the session rows' hover. Empty means empty: the header sits
	// alone (the cost span is population, not decoration).
	const content = (
		<section data-testid="activity-section" className="border-t border-border px-3 pb-3 pt-2">
			<div className="mb-1 flex items-center gap-1.5 text-xs uppercase tracking-widest text-muted-foreground/70">
				<ActivityIcon className="size-3" />
				{process.env.LH_RELEASE_PREFIX === "dsh-" ? uiText("教学后台任务") : uiText("Background agents")}
				{blobs.length > 0 && (
					<span className="ml-auto tabular-nums" data-testid="activity-total-cost"
						title={uiText(partialCost ? "Estimated cost (partial)" : "Total running cost (inferred)")}>
						{planCostLabel(totalCost, subscriptionLabels(blobs.map((blob) => blob.model)))}
						{partialCost && <>{" "}<span className="normal-case">{uiText("(partial)")}</span></>}
					</span>
				)}
			</div>
			{blobs.length > 0 && (
				<div className="flex max-h-[40dvh] flex-col gap-1 overflow-y-auto">
					{blobs.map((blob) => {
						const run = abortRunKey(blob);
						const stop = visibleAbort(abortStates[abortTargetKey(blob)], currentRuns);
						const blocked = !!stop && stop.phase !== "failed";
						// One announcement per action, rather than one per chunk.
						const feedback = stop?.initiator === run
							? blocked ? "pending" : "failed" : undefined;
						return (
							<ActivityBlobRow
								key={run}
								blob={blob}
								detailOpen={openBlob === run}
								onToggleDetail={() => setOpenBlob((id) => (id === run ? null : run))}
								abortFeedback={feedback}
								abortBlocked={blocked}
								onAbort={() => void abort(blob)}
							/>
						);
					})}
			</div>
			)}
		</section>
	);
	// Clock ticks update elapsed text without rebuilding the controls or rows.
	return <ActivityClock active={blobs.length > 0}>{content}</ActivityClock>;
}

/** One blob: icon + elapsed + cost on the face; click → detail popover. */
function ActivityBlobRow({
	blob,
	detailOpen,
	onToggleDetail,
	abortFeedback,
	abortBlocked,
	onAbort,
}: {
	blob: ActivityBlob;
	detailOpen: boolean;
	onToggleDetail: () => void;
	abortFeedback: AbortFeedback | undefined;
	abortBlocked: boolean;
	onAbort: () => void;
}) {
	const uiText = useUiText();
	const Icon = blob.process === "extraction" ? WaypointsIcon : (blob.jobKind && KIND_ICON[blob.jobKind]) || BotIcon;
	const label =
		blob.process === "extraction"
			? `Extraction — ${blob.phase ?? "running"}`
			: blob.jobKind === "research"
				? "Researcher"
				: blob.jobKind === "demo"
					? "Demo builder"
					: blob.jobKind === "visual"
						? "Figure maker"
						: blob.jobKind === "pdf"
							? "PDF reader"
							: blob.jobKind === "plugin"
								? "Plugin worker"
								: "Sub-agent";
	const feedback = abortFeedback === "failed" ? uiText("Abort failed — try again") : abortFeedback === "pending" ? uiText("Stopping…") : "";
	const actionLabel = uiText(abortFeedback === "failed" ? "Retry stopping this background process" : "End this background process");
	const kind = blob.process === "extraction"
		? uiText("Extraction") + " — " + uiText(blob.phase ?? "running") : uiText(label);
	const actionName = uiText(abortFeedback === "failed" ? "Retry stopping {kind} in {title}" : "End {kind} in {title}")
		.replace(/\{(kind|title)\}/g, (_match, field) => field === "kind" ? kind : blob.title);
	return (
		<div
			data-testid={`activity-blob-${blob.process}`}
			data-activity-id={blob.id}
			className="rounded-lg px-2 py-1.5 text-xs transition-colors hover:bg-accent"
		>
			<div className="relative">
				<button
					type="button"
					onClick={onToggleDetail}
					aria-expanded={detailOpen}
					className="flex w-full items-center gap-2 pr-7 text-left"
				>
					<Icon className="size-3.5 shrink-0 text-muted-foreground" />
					<span className="min-w-0 flex-1">
						<span className="block truncate font-medium text-card-foreground" title={blob.title}>
							{blob.title}
						</span>
						{blob.activity ? (
							<span className="block truncate text-muted-foreground" title={blob.activity}>
								{blob.activity}
							</span>
						) : (
							<span className="block truncate text-muted-foreground/80">{label}</span>
						)}
					</span>
					<span className="flex shrink-0 items-center gap-2 tabular-nums text-muted-foreground">
						<span data-testid="activity-blob-cost">{planCostLabel(blob.cost, subscriptionLabel(blob.model))}</span>
						<span data-testid="activity-blob-elapsed"><ActivityElapsed startedAt={blob.startedAt} /></span>
					</span>
				</button>
				{/* Keep the control focused during a request, but guard activation.
				    Failure is retryable; success still waits for the feed. */}
				<Hint label={feedback || (abortBlocked ? uiText('Stopping…') : actionLabel)} side="left">
					<button
						type="button"
						data-testid="activity-abort"
						onClick={abortBlocked ? undefined : onAbort}
						aria-disabled={abortBlocked || undefined}
						aria-label={actionName}
						className="absolute right-1 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted-foreground/70 transition-colors hover:bg-destructive/10 hover:text-destructive aria-disabled:opacity-50"
					>
						<SquareIcon className="size-3" />
					</button>
				</Hint>
			</div>
			<p role="status" aria-atomic="true" className={feedback ? "mt-1 text-muted-foreground" : "sr-only"}>{feedback}</p>

			{detailOpen && (
				<div
					data-testid="activity-blob-detail"
					className="lh-panel-enter mt-1 flex flex-col gap-1 rounded-lg bg-accent/40 p-2 text-muted-foreground"
				>
					<div className="mb-1.5 flex items-center gap-2">
						<Icon className="size-3.5 text-muted-foreground" />
						<span className="font-medium">{label}</span>
						<span className="ml-auto tabular-nums text-muted-foreground">
							<ActivityElapsed startedAt={blob.startedAt} />
						</span>
					</div>
					<div className="flex flex-col gap-1 text-muted-foreground">
						{blob.activity && <div className="break-words">{blob.activity}</div>}
						<div className="flex justify-between gap-2">
							<span>{uiText("Cost")}</span>
							<span className="tabular-nums text-card-foreground">
								{planCostLabel(blob.cost, subscriptionLabel(blob.model))}
							</span>
						</div>
						<div className="flex justify-between gap-2">
							<span>{uiText("Context")}</span>
							<span className="tabular-nums text-card-foreground" data-testid="activity-blob-context">
								{blob.context === null
									? "—"
									: `${formatTokens(blob.context.used)} / ${formatTokens(blob.context.limit)}`}
							</span>
						</div>
						{blob.model && (
							<div className="flex justify-between gap-2">
								<span>{uiText("Model")}</span>
								<span className="truncate text-card-foreground">{blob.model}</span>
							</div>
						)}
						{blob.steps !== undefined && (
							<div className="flex justify-between gap-2">
								<span>{uiText("Steps")}</span>
								<span className="tabular-nums text-card-foreground">{blob.steps}</span>
							</div>
						)}
						{blob.sessionId && (
							<a href={`/chat/${encodeURIComponent(blob.sessionId)}`} className="text-primary hover:underline">
								{uiText("Open session →")}
							</a>
						)}
					</div>
				</div>
			)}
		</div>
	);
}
