"use client";

import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Check, CornerDownLeft, Folder, Layers, Search, X } from "lucide-react";
import { placementOf, type SourceFolder, type SourceOrganization } from "@/src/core";
import { HostDialog } from "./host-dialog";
import { useUiText } from "./ui-language";
import { Hint } from "@/components/ui/hint";

/** A flat index also exposes collapsed subfolders. Keep ids separate from
 * their names, which can be repeated in different branches or contain "/". */
export function sessionDestinations(folders: SourceFolder[], top: string) {
	const byId = new Map(folders.map(folder => [folder.id, folder]));
	const root = { id: null, name: top, parents: "", trail: [] as string[] };
	const rows = folders.map(folder => {
		const trail = [folder];
		for (let next = folder.parentId; next !== null;) {
			const parent = byId.get(next);
			if (!parent || trail.length >= folders.length) break;
			trail.unshift(parent);
			next = parent.parentId;
		}
		return {
			id: folder.id, name: folder.name,
			parents: trail.slice(0, -1).map(item => item.name).join(" / "),
			trail: trail.map(item => item.id),
		};
	});
	const path = (row: typeof rows[number]) => row.parents ? row.parents + " / " + row.name : row.name;
	return [root, ...rows.sort((a, b) => path(a).localeCompare(path(b), undefined, { numeric: true }))];
}

type Destination = ReturnType<typeof sessionDestinations>[number];

export function filterDestinations(rows: Destination[], query: string) {
	const terms = query.toLowerCase().trim().split(/[\s/]+/u).filter(Boolean);
	if (!terms.length) return rows;
	return rows.filter(row => {
		const text = (row.parents + " " + row.name).toLowerCase();
		return terms.every(term => text.includes(term));
	});
}

export function SessionDestinationDialog({ chat, organization, onMove, onClose }: {
	chat: { id: string; title: string };
	organization: SourceOrganization;
	onMove: (id: string | null, trail: string[]) => Promise<void>;
	onClose: () => void;
}) {
	const t = useUiText();
	const title = useId();
	const description = useId();
	const input = useRef<HTMLInputElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const [query, setQuery] = useState("");
	const [error, setError] = useState(false);
	const [busy, setBusy] = useState(false);
	const pending = useRef(false);
	const current = placementOf(organization, chat.id)?.folderId ?? null;
	const all = useMemo(() => sessionDestinations(organization.folders, t("Top level")), [organization.folders, t]);
	const rows = filterDestinations(all, query);
	async function move(row: Destination) {
		if (pending.current || row.id === current) return;
		pending.current = true;
		setBusy(true);
		setError(false);
		try {
			await onMove(row.id, row.trail);
			onClose();
		} catch {
			setError(true);
		} finally {
			pending.current = false;
			setBusy(false);
		}
	}
	function walk(e: KeyboardEvent<HTMLDivElement>) {
		if (e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey || e.metaKey || e.ctrlKey || busy) return;
		if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
		const targets = Array.from(list.current?.querySelectorAll<HTMLButtonElement>("button:enabled") ?? []);
		const position = targets.findIndex(item => item === e.target);
		if (position < 0 && e.target !== input.current) return;
		e.preventDefault();
		e.stopPropagation();
		const next = e.key === "ArrowDown" ? position + 1 : position < 0 ? targets.length - 1 : position - 1;
		(targets[next] ?? input.current)?.focus();
	}
	return <HostDialog open aria-labelledby={title} aria-describedby={description} initialFocusRef={input} onClose={() => {
		if (pending.current) return "blocked";
		onClose();
		return "closed";
	}} backdropProps={{ className: "fixed inset-0 flex items-center justify-center bg-background/75 p-4" }}
		frame={<div data-testid="move-session-dialog" className="settings-dialog-pop flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border bg-card text-sm shadow-xl" />}>
		<div className="flex min-h-0 flex-col" onKeyDown={walk}>
			<div className="flex shrink-0 items-start gap-4 px-5 pt-4">
				<div className="min-w-0 flex-1">
					<h2 id={title} className="font-semibold">{t("Move to folder")}</h2>
					<p className="mt-1 truncate text-xs text-muted-foreground" title={chat.title}>{chat.title}</p>
				</div>
				<Hint label={t("Cancel")} binding="escape" side="left"><button type="button" aria-label={t("Cancel")} disabled={busy} onClick={onClose} className="rounded-lg p-1.5 text-muted-foreground hover:bg-accent">
					<X aria-hidden size={16} />
				</button></Hint>
			</div>
			<div className="mx-5 my-3 flex shrink-0 items-center gap-2 rounded-lg border bg-background px-3 focus-within:border-primary">
				<Search aria-hidden size={15} className="shrink-0 text-muted-foreground" />
				<input ref={input} type="search" value={query} autoComplete="off" readOnly={busy} data-testid="move-session-search"
					aria-label={t("Search folders or paths")} placeholder={t("Search folders or paths")}
					className="min-w-0 flex-1 bg-transparent py-2 outline-none" onChange={event => setQuery(event.target.value)} />
			</div>
			<div ref={list} aria-busy={busy} className="mx-2 min-h-0 max-h-[45vh] overflow-y-auto overscroll-contain px-1 pb-2">
				{!rows.length && <p role="status" className="px-2 py-5 text-center text-muted-foreground">{t("No folders match.")}</p>}
				{rows.map(row => {
					const here = current === row.id;
					const Icon = row.id === null ? Layers : Folder;
					return <button type="button" key={row.id === null ? "root" : "folder:" + row.id} data-folder-target={row.id ?? ""}
						className="group flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left enabled:hover:bg-accent focus-visible:bg-accent disabled:text-muted-foreground"
						disabled={here} aria-disabled={busy || here} onClick={() => void move(row)}>
						<Icon className="shrink-0 text-muted-foreground" aria-hidden size={16} />
						<span className="min-w-0 flex-1 wrap-anywhere">{row.name}{row.parents && <span className="block text-xs text-muted-foreground">{row.parents}</span>}</span>
						{here ? <span className="flex items-center gap-1 text-xs"><Check aria-hidden size={14} />{t("Current location")}</span>
							: <CornerDownLeft size={14} aria-hidden className="shrink-0 opacity-0 group-hover:opacity-75 group-focus-visible:opacity-75" />}
					</button>;
				})}
			</div>
			<p id={description} role="status" className="shrink-0 border-t px-5 py-3 text-xs text-muted-foreground">
				{error ? t("Could not move the session. Check the folder and try again.") : busy ? t("Moving…") : t("Choose a folder to move the session. Files stay in place.")}
			</p>
		</div>
	</HostDialog>;
}
