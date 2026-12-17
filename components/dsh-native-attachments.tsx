import { useUiText } from "./ui-language";
import type { LhViewMessage } from "@/src/core";

/** File names from the native receipt are plain text, never path/Markdown
 * tokens. DSH remains the only surface for accessing the actual objects. */
export function DshNativeAttachments({ files }: { files?: LhViewMessage["dshNativeFiles"] }) {
	const uiText = useUiText();
	if (!files?.length) return null;
	return (
		<ul aria-label={uiText("DSH attachments")} className="my-1 flex flex-wrap gap-1">
			{files.map(({ name, bytes }, index) => (
				<li key={index} className="inline-flex max-w-full items-center gap-1 rounded border bg-muted/50 px-1.5 py-0.5 text-sm">
					<span className="min-w-0 break-all">{name}</span>
					<span className="shrink-0 text-muted-foreground">{bytes} {bytes === 1 ? uiText("byte") : uiText("bytes")}</span>
				</li>
			))}
		</ul>
	);
}
