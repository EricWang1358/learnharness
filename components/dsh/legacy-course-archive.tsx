"use client";

import { useId, useRef, useState } from "react";
import { workspaceRequest } from "./workspace";
import { useUiText } from "../ui-language";

type OriginalRead = { phase: "idle" | "loading" | "failed" } | { phase: "preview"; text: string };

export function LegacyCourseArchive({ archiveText, origin }: { archiveText: string; origin?: string }) {
	const uiText = useUiText();
	return (
		<details open data-testid="legacy-course-archive" className="my-2 rounded-lg border border-border/70 p-4">
			<summary className="cursor-pointer text-sm font-medium text-muted-foreground">{uiText("Imported lesson history")}</summary>
			<ArchivePreview key={origin ?? ""} origin={origin} archiveText={archiveText} />
		</details>
	);
}

function ArchivePreview({ archiveText, origin }: { archiveText: string; origin?: string }) {
	const uiText = useUiText();
	const statusId = useId();
	const reading = useRef(false);
	const [read, setRead] = useState<OriginalRead>({ phase: "idle" });
	const previewing = read.phase === "preview";
	const loading = read.phase === "loading";
	const text = previewing ? read.text : archiveText;
	const togglePreview = async () => {
		if (!origin || reading.current || loading) return;
		if (previewing) {
			setRead({ phase: "idle" });
			return;
		}
		reading.current = true;
		setRead({ phase: "loading" });
		try {
			const row = await workspaceRequest<{ excerpt?: string }>({ action: "legacy-view", key: origin });
			if (row?.excerpt?.trim()) setRead({ phase: "preview", text: row.excerpt });
			else setRead({ phase: "failed" });
		} catch { setRead({ phase: "failed" }); }
		finally { reading.current = false; }
	};
	const status = loading ? uiText("Loading original lesson…")
		: read.phase === "failed" ? uiText("Original unavailable. Showing the saved copy.")
		: previewing ? uiText("Original lesson loaded.") : "";
	return <>
		{origin && <button type="button" aria-disabled={loading || undefined} aria-describedby={statusId}
			className="mt-2 text-xs underline aria-disabled:opacity-50" onClick={() => void togglePreview()}>
			{previewing ? uiText("Back to imported copy") : uiText("Preview original lesson")}
		</button>}
		<p id={statusId} role="status" aria-atomic="true" className={loading || read.phase === "failed" ? "text-sm" : "sr-only"}>
			{status}
		</p>
		<div className="mt-3 whitespace-pre-wrap wrap-anywhere text-sm leading-relaxed">
			{text.trim() ? text : uiText("No visible dialogue was saved for this lesson.")}
		</div>
	</>;
}
