"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Download, PanelRightClose, Search, X } from "lucide-react";
import { PluginIcon } from "@/components/plugin-icon";
import { HostDialog } from "@/components/host-dialog";
import { useInteractionLayers } from "@/components/interaction-layers";
import { isInteractionScopeEligible } from "@/components/plugin-input-focus";
import { composingQuestionKey } from "@/components/plugin-question-keys";
import { useUiText } from "@/components/ui-language";
import type { CatalogOperation, FrontendPlugin } from "@/components/plugin-manager";
import { usePlugins } from "@/components/plugins";
import { CatalogReadmeMarkdown } from "@/components/passive-markdown";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";
import { cn } from "@/lib/utils";
import { COMMUNITY_CREDIT_URL, COMMUNITY_SECURITY_URL, communityListingReport, communityReadmeBase, communityReadmeImagePath, communitySource, type CommunityOffer, type CommunityReadme } from "@/src/core";
import { ThinSelect } from "./controls";
import { PluginEnableControls } from "./plugin-enable-controls";

type CatalogSort = "name" | "downloads";
const DEFAULT_CATALOG_SORT: CatalogSort = "downloads";

function CatalogDownloads({ count, descriptionId }: { count: number | undefined; descriptionId?: string }) {
	if (count === undefined) return null;
	const formattedCount = count.toLocaleString();
	const label = `${formattedCount} ${count === 1 ? "download" : "downloads"}`;
	return <span className="inline-flex w-fit items-center text-xs text-muted-foreground">
		<span aria-hidden="true" className="inline-flex items-center gap-1" title={label}>
			<Download aria-hidden="true" focusable="false" className="size-[1em] shrink-0" />
			<span>{formattedCount}</span>
		</span>
		<span id={descriptionId} aria-hidden={descriptionId ? true : undefined} className="sr-only">{label}</span>
	</span>;
}

function compareOffers({ listing: a }: CommunityOffer, { listing: b }: CommunityOffer, sort: CatalogSort) {
	if (sort === "downloads" && a.downloadCount !== b.downloadCount) {
		if (a.downloadCount === undefined) return 1;
		if (b.downloadCount === undefined) return -1;
		return b.downloadCount - a.downloadCount;
	}
	return a.name.localeCompare(b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export const pluginLinkClass = "underline underline-offset-2 hover:text-foreground";
const date = (timestamp: string) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" }).format(new Date(timestamp));
const scrollPadding = { paddingRight: "max(0px, calc(1.25rem - var(--lh-scrollbar-width, 0px)))" };

// Classic scrollbars consume layout width; overlay scrollbars consume none.
// Keep both inside the existing right padding, without narrowing the cards
// or shifting the content when a filter adds/removes the scrollbar.
function useScrollbarPadding<T extends HTMLElement>() {
	const ref = useRef<T | null>(null);
	const attach = useCallback((element: T | null) => {
		ref.current = element;
		if (!element || typeof ResizeObserver === "undefined") return;
		const measure = () => {
			// Neither catalog scroller has a horizontal border.
			const width = Math.max(0, element.offsetWidth - element.clientWidth);
			const value = `${width}px`;
			if (element.style.getPropertyValue("--lh-scrollbar-width") !== value) element.style.setProperty("--lh-scrollbar-width", value);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => { observer.disconnect(); ref.current = null; };
	}, []);
	return [attach, ref] as const;
}
export function CatalogOperationStatus({ operation }: { operation?: CatalogOperation }) {
	return operation && operation.phase !== "success" && <p role={operation.phase === "error" ? "alert" : "status"} className={operation.phase === "error" ? "font-prose text-sm text-destructive" : "font-prose text-sm text-muted-foreground"}>{operation.message}</p>;
}

export function CommunityPluginBrowser({ onClose, onInstall, onUninstall, onOpenSettings, operation }: { onClose: () => void; onInstall: (offer: CommunityOffer) => void; onUninstall: (plugin: FrontendPlugin) => void; onOpenSettings: (id: string) => void; operation?: CatalogOperation }) {
	const { snapshot } = usePlugins();
	const layers = useInteractionLayers();
	const uiText = useUiText();
	const [catalog, setCatalog] = useState<{ offers: CommunityOffer[]; completed?: CatalogOperation; revision: string } | null>(null);
	const [query, setQuery] = useState("");
	const [sort, setSort] = useState<CatalogSort>(DEFAULT_CATALOG_SORT);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [problem, setProblem] = useState<string | null>(null);
	const [attempt, retry] = useState(0);
	const title = useId();
	const detailId = useId();
	const listHelpId = useId();
	const detailHelpId = useId();
	const searchRef = useRef<HTMLInputElement>(null);
	const selectedCardRef = useRef<HTMLButtonElement>(null);
	const detailSection = useRef<HTMLElement>(null);
	const detailHeading = useRef<HTMLHeadingElement>(null);
	const keyboardOpener = useRef<HTMLButtonElement | null>(null);
	const [listRef, listElement] = useScrollbarPadding<HTMLDivElement>();
	const [detailScrollRef, detailRef] = useScrollbarPadding<HTMLElement>();
	const completed = operation?.phase === "success" ? operation : undefined;
	// Enable/disable is now reachable in Browse itself. Refresh the server's
	// offer decisions when local package eligibility changes.
	const revision = JSON.stringify(snapshot.plugins.filter(plugin => plugin.info.origin === "community").map(({ info, busy }) => [info.id, info.revision, info.enabled, info.status, info.restartRequired, info.repository, busy]));
	useEffect(() => {
		const load = new AbortController();
		void fetch("/api/plugin-catalog", { signal: load.signal }).then(async response => {
			const body = await response.json();
			if (!response.ok) throw new Error(body.error || "Community catalog request failed.");
			if (!load.signal.aborted) { setProblem(null); setCatalog({ offers: body.offers, completed, revision }); }
		}).catch(error => { if (!load.signal.aborted) setProblem(error.message); });
		return () => load.abort();
	}, [attempt, completed, revision]);
	const match = query.trim().toLocaleLowerCase();
	const visible = catalog?.offers.filter(({ listing }) => [listing.name, listing.author, listing.description, listing.id].some(value => value.toLocaleLowerCase().includes(match)))
		.sort((a, b) => compareOffers(a, b, sort));
	const selected = catalog?.offers.find(offer => offer.listing.id === selectedId);
	const installed = selected && snapshot.plugins.find(plugin => plugin.info.origin === "community" && plugin.info.id === selected.listing.id);
	function back() {
		(selectedCardRef.current ?? searchRef.current)?.focus();
		setSelectedId(null);
	}
	useLayoutEffect(() => {
		const opener = keyboardOpener.current;
		keyboardOpener.current = null;
		const heading = detailHeading.current;
		if (opener && opener.ownerDocument.activeElement === opener && heading && layers.isElementEligible(heading)) {
			heading.focus({ preventScroll: true });
		}
	}, [selectedId, layers]);
	// Browse supplies its own arrow path rather than re-enabling application-wide Tab.
	// Focus changes alone never select a listing or activate any detail action.
	function browseKeys(event: KeyboardEvent<HTMLDivElement>) {
		const { key, target } = event;
		if (!["ArrowDown", "ArrowUp", "ArrowLeft", "Home", "End"].includes(key) ||
			event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
			composingQuestionKey(event) || !(target instanceof HTMLElement) ||
			!event.currentTarget.contains(target) || !isInteractionScopeEligible(target, layers)) return;
		const claim = () => { event.preventDefault(); event.stopPropagation(); };
		if (detailSection.current?.contains(target)) {
			if (target.closest("input,textarea,select,[contenteditable]")) return;
			const stops = [detailHeading.current,
				...detailSection.current.querySelectorAll<HTMLElement>('button:not(:disabled):not([aria-disabled="true"]), a[href]'),
			].filter((node): node is HTMLElement => !!node && layers.isElementEligible(node));
			const at = stops.indexOf(target);
			if (at < 0) return;
			if (key === "ArrowLeft") { claim(); back(); }
			else if (key === "ArrowDown" || key === "ArrowUp") {
				const next = stops[at + (key === "ArrowDown" ? 1 : -1)];
				if (next) { claim(); next.focus(); }
			}
			return;
		}
		const results = [...(listElement.current?.querySelectorAll<HTMLButtonElement>("[data-community-browse-result]") ?? [])];
		if (target === searchRef.current) {
			if ((key === "ArrowDown" || key === "ArrowUp") && results.length) {
				claim();
				results.at(key === "ArrowDown" ? 0 : -1)?.focus();
			}
			return;
		}
		const at = results.indexOf(target as HTMLButtonElement);
		if (at < 0 || key === "ArrowLeft") return;
		const next = key === "Home" ? results[0] : key === "End" ? results.at(-1)
			: key === "ArrowDown" ? results[at + 1] ?? results[at] : results[at - 1] ?? searchRef.current;
		if (next) { claim(); next.focus(); }
	}
	return <HostDialog open aria-labelledby={title} onClose={() => { onClose(); return "closed"; }}
		backdropProps={{ className: "fixed inset-0 flex items-center justify-center bg-background/80" }}
		frame={<div data-testid="community-plugin-browser" onKeyDown={browseKeys} className="settings-dialog-pop relative mx-4 flex h-[768px] max-h-[85vh] w-[1280px] max-w-[95vw] flex-col overflow-hidden rounded-md border border-border bg-card shadow-xl md:flex-row" />}>
		<h2 id={title} className="sr-only">Browse community plugins</h2>
		<div className={cn("@container/catalog-list flex min-h-0 min-w-0 flex-col", selected ? "max-h-[40%] md:max-h-none md:w-1/4 md:min-w-52 md:shrink-0 md:border-r border-border" : "flex-1")}>
			<div className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 border-b border-border px-5 py-3 @xs/catalog-list:h-14 @xs/catalog-list:grid-cols-[minmax(0,1fr)_auto_auto] @xs/catalog-list:py-0" data-testid="community-plugin-list-header">
				<div className="relative min-w-0">
					<Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
					<input ref={searchRef} type="search" aria-label="Search plugins" aria-describedby={visible?.length ? listHelpId : undefined}
						placeholder="Search plugins…" spellCheck={false} value={query} onChange={event => setQuery(event.target.value)}
						className="h-8 w-full rounded-lg border border-border bg-background pr-2 pl-8 text-xs outline-none placeholder:text-muted-foreground focus:border-ring" />
				</div>
				<ThinSelect ariaLabel="Sort plugins" value={sort} options={[{ value: "name", label: "A–Z" }, { value: "downloads", label: "Most downloaded" }]} onChange={setSort}
					className="order-last col-span-2 @xs/catalog-list:order-none @xs/catalog-list:col-span-1" />
				{selected ? <Hint label={uiText("Back to catalog")} side="bottom"><Button type="button" variant="ghost" size="icon-xs" aria-label="Back to catalog" className="size-7 shrink-0 rounded-sm text-muted-foreground hover:text-foreground" onClick={back}><PanelRightClose aria-hidden="true" className="size-4" /></Button></Hint> : <CloseBrowse onClose={onClose} />}
			</div>
			<div ref={listRef} style={scrollPadding} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4" data-testid="community-plugin-list">
				{problem && <div role="alert" className="space-y-2 text-sm text-destructive"><p>{problem}</p><Button type="button" variant="outline" size="sm" onClick={() => { setProblem(null); setCatalog(null); retry(n => n + 1); }}>Refresh Browse</Button></div>}
				{!selected && <CatalogOperationStatus operation={operation} />}
				{!catalog && !problem && <p role="status" className="text-sm text-muted-foreground">Loading community plugins…</p>}
				{visible?.length === 0 && <p role="status" className="text-sm text-muted-foreground">No plugins match.</p>}
				{!!visible?.length && <p id={listHelpId} className="text-xs text-muted-foreground">{uiText("Use ↑ and ↓ to choose a plugin. Press Enter to open its details.")}</p>}
				<div className={cn("grid shrink-0 gap-3", !selected && "sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4")}>
					{visible?.map(({ listing, release }) => {
						const active = selected?.listing.id === listing.id;
						const countId = listing.downloadCount === undefined ? undefined : `${title}-downloads-${listing.id}`;
						return <button key={listing.id} type="button" data-community-browse-result="" ref={active ? selectedCardRef : undefined} aria-expanded={active} aria-label={`Open ${listing.name}`} aria-describedby={countId} aria-current={active ? "true" : undefined} aria-controls={active ? detailId : undefined}
							className={cn("flex min-w-0 cursor-pointer flex-col gap-2 rounded-md border p-3 text-left text-sm transition-colors hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-ring", active ? "border-ring bg-accent/50" : "border-border")}
							onClick={event => {
								const card = event.currentTarget;
								const byKeyboard = event.detail === 0 && card.ownerDocument.activeElement === card;
								keyboardOpener.current = byKeyboard && !active ? card : null;
								setSelectedId(listing.id);
								if (detailRef.current) detailRef.current.scrollTop = 0;
								if (byKeyboard && active) detailHeading.current?.focus({ preventScroll: true });
							}}>
							<span className="min-w-0">
								<span className="flex items-start gap-2">
									{/* Center the icon on the first leading-5 line, even when the name wraps. */}
									<PluginIcon name={release?.icon} className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
									<span className="min-w-0 break-words leading-5 font-semibold">{listing.name}</span>
								</span>
								<span className="block break-words text-xs leading-4 text-muted-foreground">{listing.author}</span>
							</span>
							<CatalogDownloads count={listing.downloadCount} descriptionId={countId} />
							<span className="line-clamp-3 break-words font-prose text-muted-foreground">{listing.description}</span>
						</button>;
					})}
				</div>
				<p className="mt-auto shrink-0 text-xs text-muted-foreground" data-testid="community-plugin-credit">Seeded from <a className={pluginLinkClass} href={COMMUNITY_CREDIT_URL} target="_blank" rel="noreferrer">RA!DEN's awesome list</a>. Thanks to the plugin authors.</p>
			</div>
		</div>
		{selected && <section ref={detailSection} id={detailId} aria-label={`Details for ${selected.listing.name}`} data-testid="community-plugin-details" className="flex min-h-0 min-w-0 flex-1 flex-col border-t border-border md:border-t-0">
			<div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border px-5" data-testid="community-plugin-detail-header">
				<h3 ref={detailHeading} tabIndex={-1} aria-describedby={detailHelpId} className="min-w-0 truncate font-title text-2xl tracking-tight" title={selected.listing.name}>{selected.listing.name}</h3>
				<CloseBrowse onClose={onClose} />
			</div>
			<div ref={detailScrollRef} style={scrollPadding} className="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto p-5" data-testid="community-plugin-detail-scroll">
				<p id={detailHelpId} className="text-xs text-muted-foreground">{uiText("Use ↑ and ↓ to move through the details. Press ← to return to the list.")}</p>
				<PluginDetails offer={selected} plugin={installed} operation={operation} actionCurrent={catalog?.revision === revision && (catalog?.completed === completed || completed?.id !== selected.listing.id)} onInstall={onInstall} onUninstall={onUninstall} onOpenSettings={onOpenSettings} />
			</div>
		</section>}
	</HostDialog>;
}

function CloseBrowse({ onClose }: { onClose: () => void }) {
	const uiText = useUiText();
	return <Hint label={uiText("Close")} binding="escape" side="left"><Button type="button" size="icon-xs" variant="ghost" aria-label="Close Browse" className="size-7 shrink-0 rounded-sm text-muted-foreground hover:text-foreground" onClick={onClose}><X aria-hidden="true" className="size-3.5" /></Button></Hint>;
}

function PluginDetails({ offer, plugin, operation, actionCurrent, onInstall, onUninstall, onOpenSettings }: { offer: CommunityOffer; plugin?: FrontendPlugin; operation?: CatalogOperation; actionCurrent: boolean; onInstall: (offer: CommunityOffer) => void; onUninstall: (plugin: FrontendPlugin) => void; onOpenSettings: (id: string) => void }) {
	const { listing, release, action, uninstallable } = offer;
	const { snapshot } = usePlugins();
	const uiText = useUiText();
	const source = communitySource(listing.repository);
	const busy = operation?.phase === "pending";
	const uninstallDescription = plugin?.info.enabled
		? uiText("Disable the plugin before uninstalling")
		: !uninstallable || !snapshot.catalogUninstallableIds?.includes(listing.id)
			? uiText("This build cannot be uninstalled from the catalog")
			: uiText("Uninstall the build and keep its saved data");
	return <>
		<header className="space-y-3 border-b border-border pb-4">
			<div className="space-y-1">
				<p className="break-words text-sm text-muted-foreground">{listing.author}</p>
				<p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
					{release ? <><span>v{release.version}</span><time dateTime={release.publishedAt}>{date(release.publishedAt)}</time></> : <span>No compatible packaged release</span>}
					<CatalogDownloads count={listing.downloadCount} />
				</p>
			</div>
			<p className="break-words font-prose text-base text-muted-foreground">{listing.description}</p>
			<div className="flex flex-wrap items-center gap-3">
				{action && actionCurrent && <Button type="button" aria-label={`${action} ${listing.name}`} disabled={busy || plugin?.busy} onClick={() => onInstall(offer)}>{busy && operation.id === listing.id ? `${action === "Update" ? "Updating" : "Installing"}…` : action}</Button>}
				{plugin?.info.repository === listing.repository && <Hint label={uiText("Uninstall")} description={uninstallDescription}><Button type="button" variant="outline" aria-label={`Uninstall ${listing.name}`}
					disabled={!actionCurrent || !uninstallable || !snapshot.catalogUninstallableIds?.includes(listing.id) || busy || plugin.busy || plugin.info.enabled || plugin.info.status !== "disabled"}
					onClick={() => onUninstall(plugin)}>Uninstall</Button></Hint>}
				{plugin && <div className="flex flex-wrap items-center gap-2">
					<span className="font-prose text-sm text-muted-foreground">Installed{plugin.info.manifest ? ` v${plugin.info.manifest.version}` : ""}{plugin.info.repository !== listing.repository ? " (not from this catalog source)" : ""}</span>
					<span className="font-prose text-sm text-muted-foreground">{plugin.busy ? "Saving…" : plugin.info.enabled ? "Enabled" : "Disabled"}</span>
					<PluginEnableControls plugin={plugin} onSettings={() => onOpenSettings(plugin.info.id)} />
				</div>}
			</div>
			<CatalogOperationStatus operation={operation} />
			{plugin?.error && <p role="alert" className="break-words font-prose text-sm text-destructive">{plugin.error}</p>}
			<div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
				<a className={pluginLinkClass} href={source} target="_blank" rel="noreferrer">Source</a>
				<a className={pluginLinkClass} href={`${source}/issues`} target="_blank" rel="noreferrer">Plugin bugs</a>
				<a className={pluginLinkClass} href={communityListingReport(listing)} target="_blank" rel="noreferrer">Listing problem</a>
				<a className={pluginLinkClass} href={COMMUNITY_SECURITY_URL} target="_blank" rel="noreferrer">Report security issue</a>
			</div>
		</header>
		{release && <PluginReadme key={`${listing.id}/${listing.repository}/${release.sha256}/${release.readme?.commit ?? "snapshot"}/${release.readme?.path ?? ""}`} id={listing.id} sha256={release.sha256} />}
	</>;
}

function PluginReadme({ id, sha256 }: { id: string; sha256: string }) {
	const [snapshot, setSnapshot] = useState<CommunityReadme | null>(null);
	const [problem, setProblem] = useState<string | null>(null);
	const [attempt, retry] = useState(0);
	useEffect(() => {
		const load = new AbortController();
		void fetch(`/api/plugin-catalog/${encodeURIComponent(id)}?sha256=${sha256}`, { signal: load.signal }).then(async response => {
			const body = await response.json();
			if (!response.ok) throw new Error(body.error || "Could not load the plugin README.");
			if (!load.signal.aborted) setSnapshot(body);
		}).catch(error => { if (!load.signal.aborted) setProblem(error.message); });
		return () => load.abort();
	}, [id, sha256, attempt]);
	if (problem) return <div className="space-y-2"><p role="alert" className="text-sm text-muted-foreground">{problem}</p><Button variant="outline" size="sm" onClick={() => { setProblem(null); retry(n => n + 1); }}>Retry README</Button></div>;
	if (!snapshot) return <p role="status" className="text-sm text-muted-foreground">Loading README…</p>;
	if (snapshot.markdown === null) return <p className="text-sm text-muted-foreground">No README snapshot available. See the plugin source.</p>;
	const source = { commit: snapshot.commit, path: snapshot.path };
	const baseHref = communityReadmeBase(snapshot.repository, source);
	const pinnedGithub = snapshot.images !== undefined;
	return <div data-testid="community-plugin-readme" className="min-w-0 break-words space-y-4">
		<CatalogReadmeMarkdown markdown={snapshot.markdown} baseHref={baseHref} imageHref={value => {
			const path = communityReadmeImagePath(snapshot.repository, source, value);
			if (path && snapshot.images?.includes(path)) return `/api/plugin-catalog/${encodeURIComponent(id)}/image?${new URLSearchParams({ sha256, repository: snapshot.repository, commit: source.commit, readmePath: source.path, path })}`;
		}} />
		<p className="text-xs text-muted-foreground"><a className={pluginLinkClass} href={baseHref} target="_blank" rel="noreferrer">README source</a>{!pinnedGithub && <> · <a className={pluginLinkClass} href="https://learnharness.ai/community-plugins/README-LICENSES.txt" target="_blank" rel="noreferrer">README licenses</a></>}</p>
	</div>;
}
