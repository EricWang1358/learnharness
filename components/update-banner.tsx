"use client";

// DSH separates the download offer, transfer and install prompt. Dismissing
// one stage hides only that stage. Settings remains available throughout.
import { useUiLanguage, useUiText } from "./ui-language";
import { useState } from "react";
import { Package, XIcon } from "lucide-react";
import { DshUpdateAction, UpdateProgress, updateStatusText, useUpdateState } from "@/components/settings/update-settings.tsx";

export default function UpdateBanner() {
	const uiText = useUiText();
	const zh = useUiLanguage() === "zh";
	const { state: ready } = useUpdateState();
	const [dismissedVersion, setDismissedVersion] = useState<string | null>();
	if (ready?.requiresConfirmation) {
		const { status, version } = ready;
		const key = status + "/" + version;
		if (!version || key === dismissedVersion || !["available", "downloading", "cancelling", "downloaded", "installing", "error"].includes(status)) return null;
		const pending = status === "downloading" || status === "cancelling";
		const failed = status === "error";
		return <section data-testid="update-banner" aria-label={zh ? "应用更新" : "App update"}
			className="fixed right-4 bottom-4 z-50 w-[min(23rem,calc(100vw-2rem))] rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-lg">
			<div className="flex items-center gap-2 text-sm font-medium">
				<Package size={16} aria-hidden />LearnHarness DSH {version}
			</div>
			<p className="mt-1.5 text-xs leading-relaxed text-muted-foreground" role={pending ? undefined : "status"}>
				{updateStatusText(ready, zh)}
			</p>
			{status === "available" && <p className="text-xs leading-relaxed text-muted-foreground">
				{zh ? "优先下载差分，实际流量可能更小。" : "Delta updates may use less data."}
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
			className="fixed right-4 bottom-4 z-50 flex items-center gap-3 rounded-lg border border-border bg-popover px-4 py-3 shadow-lg"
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
			<button
				type="button"
				aria-label={uiText("Dismiss update notification")}
				onClick={() => setDismissedVersion(ready.version)}
				className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
			>
				<XIcon className="size-4" aria-hidden="true" />
			</button>
		</div>
	);
}
