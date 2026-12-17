"use client";

import { useState } from "react";
import { workspaceRequest } from "./workspace";
import { useUiText } from "../ui-language";

export function LegacyCourseArchive({ archiveText, origin }: { archiveText: string; origin?: string }) {
	const uiText = useUiText();
	const [preview, setPreview] = useState<{ key: string; text: string }>();
	const [loading, setLoading] = useState(false);
	const [failed, setFailed] = useState(false);
	const text = preview && preview.key === origin ? preview.text : archiveText;
	const showOriginal = async (key: string) => {
		setLoading(true);
		setFailed(false);
		try {
			const row = await workspaceRequest<{ excerpt?: string }>({ action: "legacy-view", key });
			if (row.excerpt?.trim()) setPreview({ key, text: row.excerpt });
			else setFailed(true);
		} catch { setFailed(true); }
		finally { setLoading(false); }
	};
	return (
		<details open data-testid="legacy-course-archive" className="my-2 rounded-lg border border-border/70 p-4">
			<summary className="cursor-pointer text-sm font-medium text-muted-foreground">{uiText("Imported lesson history")}</summary>
			{origin && <button type="button" disabled={loading} className="mt-2 text-xs underline"
				onClick={() => preview ? setPreview(undefined) : void showOriginal(origin)}>
				{preview ? uiText("Back to imported copy") : uiText("Preview original lesson")}
			</button>}
			{failed && <p role="status" className="text-sm">{uiText("Original unavailable. Showing the saved copy.")}</p>}
			<div className="mt-3 whitespace-pre-wrap wrap-anywhere text-sm leading-relaxed">
				{text.trim() ? text : uiText("No visible dialogue was saved for this lesson.")}
			</div>
		</details>
	);
}
