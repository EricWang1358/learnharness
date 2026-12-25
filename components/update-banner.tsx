"use client";

// DSH separates the download offer, transfer and install prompt. Dismissing
// one stage hides only that stage. Settings remains available throughout.
import { useUiLanguage, useUiText } from "./ui-language";
import { useEffect, useRef, useState } from "react";
import { Package, Sparkles, XIcon } from "lucide-react";
import { DshUpdateAction, ReleaseHighlights, UpdateProgress, offerHint, updateStatusText, useUpdateState, type UpdateHighlights } from "@/components/settings/update-settings.tsx";
import { Hint } from "@/components/ui/hint";

const panel = "lh-panel-enter fixed right-4 bottom-4 z-50 w-[min(23rem,calc(100vw-2rem))] rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-lg";

function InstalledNotice({ zh }: { zh: boolean }) {
	const request = useRef<Promise<UpdateHighlights | null> | null>(null);
	const [notes, setNotes] = useState<UpdateHighlights | null>(null);
	useEffect(() => {
		if (!window.lh?.takeUpdateHighlights) return;
		let active = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		// Reuse the one-shot IPC response across Strict Mode's effect replay.
		request.current ??= window.lh.takeUpdateHighlights().catch(() => null);
		void request.current.then(result => {
			if (!active || !result) return;
			setNotes(result);
			timer = setTimeout(() => setNotes(null), 10000);
		});
		return () => { active = false; clearTimeout(timer); };
	}, []);
	if (!notes) return null;
	return <section className={panel} data-testid="installed-highlights" aria-live="polite">
		<div className="flex items-center gap-2 text-sm font-medium">
			<Sparkles size={16} aria-hidden />
			{zh ? "已更新至 " : "Updated to "}{notes.version}
			<Hint label={zh ? "关闭更新亮点" : "Dismiss highlights"} side="left"><button type="button" aria-label={zh ? "关闭更新亮点" : "Dismiss highlights"} onClick={() => setNotes(null)}
				className="ml-auto cursor-pointer rounded-md p-1 text-muted-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
				<XIcon size={15} aria-hidden />
			</button></Hint>
		</div>
		<ReleaseHighlights notes={notes} version={notes.version} zh={zh} />
	</section>;
}

export default function UpdateBanner() {
	const uiText = useUiText();
	const zh = useUiLanguage() === "zh";
	const { state: ready } = useUpdateState();
	const [dismissedVersion, setDismissedVersion] = useState<string | null>();
	if (ready && !ready.version && ready.status !== "downloaded") return <InstalledNotice zh={zh} />;
	if (ready?.requiresConfirmation) {
		const { status, version } = ready;
		const key = status + "/" + version;
		if (!version || key === dismissedVersion || !["available", "downloading", "cancelling", "downloaded", "installing", "error"].includes(status)) return null;
		const pending = status === "downloading" || status === "cancelling";
		const failed = status === "error";
		const preview = status === "available" && ready.highlights?.version === version;
		return <section data-testid="update-banner" aria-label={zh ? "应用更新" : "App update"}
			className={panel}>
			<div className="flex items-center gap-2 text-sm font-medium" role={preview ? "status" : undefined}>
				<Package size={16} className="shrink-0" aria-hidden />{preview ? updateStatusText(ready, zh) : "LearnHarness DSH " + version}
			</div>
			{preview ? <ReleaseHighlights notes={ready.highlights} version={version} zh={zh} /> :
				<p className="mt-1.5 text-xs leading-relaxed text-muted-foreground" role={pending ? undefined : "status"}>
					{updateStatusText(ready, zh)}
				</p>}
			{status === "available" && <p className="text-xs leading-relaxed text-muted-foreground">
				{offerHint(ready, zh)}
			</p>}
			<UpdateProgress state={ready} />
			{status !== "installing" && <div className="mt-3 flex items-center justify-end gap-2">
				<button type="button" data-testid="update-later" onClick={() => setDismissedVersion(key)}
					className="cursor-pointer rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
					{pending ? (zh ? "隐藏进度" : "Hide progress") : (zh ? "稍后" : "Later")}
				</button>
				{failed ? <button type="button" className="cursor-pointer rounded-md bg-accent px-3 py-1 text-xs"
					onClick={() => void window.lh?.checkForUpdates?.().catch(() => {})}>{zh ? "重新检查" : "Check again"}</button> :
					<DshUpdateAction state={ready} />}
			</div>}
		</section>;
	}
	if (ready?.status !== "downloaded" || ready.version === dismissedVersion) return null;
	return (
		<div
			data-testid="update-banner"
			className="lh-panel-enter fixed right-4 bottom-4 z-50 flex items-center gap-3 rounded-lg border border-border bg-popover px-4 py-3 shadow-lg"
		>
			<div className="text-sm">
				<span className="font-medium">LearnHarness {ready.version ?? uiText("update")} {uiText("is ready")}</span>
				<span className="text-muted-foreground"> {uiText("— restart to finish installing.")}</span>
			</div>
			<button
				type="button"
				onClick={() => window.lh?.installUpdate?.()}
				className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium transition-colors hover:bg-accent/80"
			>
				{uiText("Restart")}
			</button>
			<Hint label={uiText("Dismiss update notification")} side="left"><button
				type="button"
				aria-label={uiText("Dismiss update notification")}
				onClick={() => setDismissedVersion(ready.version)}
				className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
			>
				<XIcon className="size-4" aria-hidden="true" />
			</button></Hint>
		</div>
	);
}
