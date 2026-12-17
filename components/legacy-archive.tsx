"use client";

import { useUiText } from "./ui-language";
import { useEffect, useState, type ReactNode } from "react";

type Selection = { view: "lessons" | "notes" } | { view: "transcript" | "progress"; id: string };
type Lesson = { id: string; title: string; kind: "teach" | "practice"; updatedAt: string };
type Note = { id: string; label: string; importedAt: string; body: "unavailable" };
type Transcript = { messageId: string; partId: string; role: "user" | "assistant"; start: number; text: string };
type Progress = { messageId: string; contentIndex: number } & (
	{ kind: "probe-completed" | "question-answered" } |
	{ kind: "practice-concluded"; outcome: "solved" | "solvedWithHints" | "movedOn" | "surrendered" }
);
type Ready = { state: "ready"; next: number | null } & (
	{ view: "lessons"; rows: Lesson[] } |
	{ view: "notes"; rows: Note[] } |
	{ view: "transcript"; lesson: Lesson; rows: Transcript[] } |
	{ view: "progress"; lesson: Lesson; rows: Progress[] }
);
export type LegacyArchiveResponse = Ready | { state: "missing" | "unavailable" };

const buttonStyle = "rounded-sm border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:opacity-50";
function Action({ onClick, children, active }: { onClick: () => void; children: ReactNode; active?: boolean }) {
	return <button type="button" className={buttonStyle} onClick={onClick} aria-pressed={active}>{children}</button>;
}

function progressLabel(row: Progress) {
	if (row.kind === "probe-completed") return "Starting assessment completed";
	if (row.kind === "question-answered") return "Question answered";
	if (row.kind !== "practice-concluded") return "Completed practice";
	switch (row.outcome) {
		case "solved": return "Practice solved";
		case "solvedWithHints": return "Practice solved with hints";
		case "movedOn": return "Practice ended: moved on";
		case "surrendered": return "Practice ended: solution requested";
	}
}

/** The same small view is rendered from the authorized GET response and in the
 * synthetic fixture. User-authored text is never interpreted as HTML/Markdown. */
export function LegacyArchiveContent({
	result, select, previous, next,
}: {
	result: LegacyArchiveResponse;
	select: (selection: Selection) => void;
	previous?: () => void;
	next?: () => void;
}) {
	const uiText = useUiText();
	return <section aria-label={uiText("Legacy learning archive")} className="space-y-3 border-t border-border pt-4">
		<h3 className="text-sm font-medium">{uiText("Legacy learning archive")}</h3>
		{result.state === "missing" ? (
			<p className="text-xs text-muted-foreground">{uiText("No archive is available in this profile. This view does not import old data.")}</p>
		) : result.state !== "ready" ? (
			<p role="status" className="text-xs text-muted-foreground">{uiText("The archive couldn’t be opened. No changes were made.")}</p>
		) : <>
			<p className="text-xs text-muted-foreground">{uiText("Read only. Archived lessons don’t continue in DSH.")}</p>
			<nav aria-label={uiText("Archive views")} className="flex flex-wrap gap-2">
				<Action active={result.view === "lessons"} onClick={() => select({ view: "lessons" })}>{uiText("Lessons")}</Action>
				<Action active={result.view === "notes"} onClick={() => select({ view: "notes" })}>{uiText("Notes index")}</Action>
				{"lesson" in result && <>
					<Action active={result.view === "transcript"} onClick={() => select({ view: "transcript", id: result.lesson.id })}>{uiText("Transcript")}</Action>
					<Action active={result.view === "progress"} onClick={() => select({ view: "progress", id: result.lesson.id })}>{uiText("Completed progress")}</Action>
				</>}
			</nav>
			{"lesson" in result && <h4 className="break-words text-sm font-medium">{result.lesson.title}</h4>}
			{result.view === "notes" && <p className="text-xs text-muted-foreground">{uiText("The old app kept note names and import dates, not the original text. Note bodies aren’t included.")}</p>}
			{result.rows.length === 0 && <p className="text-xs text-muted-foreground">{uiText("No entries in this view.")}</p>}
			{result.view === "lessons" && <ul className="space-y-2">{result.rows.map(row => <li key={row.id}>
				<Action onClick={() => select({ view: "transcript", id: row.id })}><span className="break-words">{row.title}</span></Action>
			</li>)}</ul>}
			{result.view === "notes" && <ul className="space-y-2">{result.rows.map(row => <li key={row.id} className="break-words text-sm">
				{row.label} <span className="text-xs text-muted-foreground">{row.importedAt.slice(0, 10)}</span>
			</li>)}</ul>}
			{result.view === "transcript" && <ol className="space-y-2">{result.rows.map(row => (
				<li key={`${row.messageId}:${row.partId}:${row.start}`} className="rounded-sm border border-border p-2">
					<p className="text-xs text-muted-foreground">{row.role === "user" ? uiText("Learner") : uiText("Tutor")}{row.start > 0 ? " " + uiText("(continued)") : ""}</p>
					<p dir="auto" className="whitespace-pre-wrap break-words text-sm">{row.text}</p>
				</li>
			))}</ol>}
			{result.view === "progress" && <ul className="space-y-2 text-sm">{result.rows.map(row => (
				<li key={`${row.messageId}:${row.contentIndex}`}>{progressLabel(row)}</li>
			))}</ul>}
			{(previous || next) && <nav aria-label={uiText("Archive pages")} className="flex gap-2">
				{previous && <Action onClick={previous}>{uiText("Previous page")}</Action>}
				{next && <Action onClick={next}>{uiText("Next page")}</Action>}
			</nav>}
		</>}
	</section>;
}

export function LegacyArchive() {
	const uiText = useUiText();
	const [selection, setSelection] = useState<Selection>({ view: "lessons" });
	const [pages, setPages] = useState([0]);
	const [loaded, setLoaded] = useState<{ key: string; result: LegacyArchiveResponse | null }>();
	const search = new URLSearchParams({ view: selection.view, offset: String(pages.at(-1) ?? 0) });
	if ("id" in selection) search.set("id", selection.id);
	const key = search.toString();

	useEffect(() => {
		const abort = new AbortController();
		async function read() {
			try {
				const response = await fetch(`/api/legacy-archive?${key}`, { cache: "no-store", credentials: "same-origin", signal: abort.signal });
				// Don't advertise a private desktop surface to browser/dev users.
				const result: LegacyArchiveResponse | null = response.status === 403 ? null : response.ok
					? await response.json() as LegacyArchiveResponse
					: { state: "unavailable" };
				if (!abort.signal.aborted) setLoaded({ key, result });
			} catch {
				if (!abort.signal.aborted) setLoaded({ key, result: { state: "unavailable" } });
			}
		}
		void read();
		return () => abort.abort();
	}, [key]);

	if (loaded?.key !== key) return loaded?.result ? <p role="status" className="text-xs text-muted-foreground">{uiText("Loading archive…")}</p> : null;
	const result = loaded.result;
	if (!result) return null;
	const nextOffset = result.state === "ready" ? result.next : null;
	return <LegacyArchiveContent
		result={result}
		select={view => { setSelection(view); setPages([0]); }}
		previous={pages.length > 1 ? () => setPages(current => current.slice(0, -1)) : undefined}
		next={nextOffset === null ? undefined : () => setPages(current => [...current, nextOffset])}
	/>;
}
