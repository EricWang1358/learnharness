"use client";

import { useLayoutEffect, useReducer, useState } from "react";
import { XIcon } from "lucide-react";
import { claimClipboardImages, ClipboardImageDraft, type ClipboardImage } from "./clipboard-images";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import { useSessionMermaid, type SessionImage } from "./session-overlay";
import { useUiText } from "./ui-language";
import { Hint } from "@/components/ui/hint";
import { LongImagePreview, useLocalImageUrl } from "./long-image-preview";

/** Native field owners choose the draft lifetime; the hook only binds the
 * eligible editor, rendering and acknowledgment to that draft. */
export function useLearnerImageClipboard(enabled: boolean, owner?: ClipboardImageDraft, onRemove?: () => void) {
	const controller = useOptionalInteractionLayers();
	const [local] = useState(() => new ClipboardImageDraft());
	const draft = owner ?? local;
	const [, refresh] = useReducer(n => n + 1, 0);
	const add = (files: File[]) => { draft.add(files); refresh(); };
	return {
		images: draft.images,
		notice: draft.notice,
		capture: () => draft.capture(refresh),
		addFiles: enabled && process.env.LH_RELEASE_PREFIX === "dsh-" ? add : undefined,
		selectParts: (image: ClipboardImage, parts?: readonly File[]) => {
			const error = draft.selectParts(image, parts);
			if (!error) refresh();
			return error;
		},
		remove: (id: number) => { draft.remove(new Set([id])); onRemove?.(); refresh(); },
		onPasteImages(event: ClipboardEvent) {
			if (enabled && isInteractionScopeEligible(event.currentTarget as HTMLElement, controller)) {
				claimClipboardImages(event, add);
			}
		},
	};
}

function ClipboardThumbnail({ image, label, clipboard }: { image: ClipboardImage; label: string; clipboard: LearnerImageClipboard }) {
	const preview = useSessionMermaid()?.openImage ?? clipboard.preview;
	const uiText = useUiText();
	const url = useLocalImageUrl(image.file);
	const [size, setSize] = useState<{ width: number; height: number }>();
	const [opened, setOpened] = useState(false);
	useLayoutEffect(() => { setSize(undefined); setOpened(false); }, [image.file]);
	const long = clipboard.addFiles && size && size.height >= 2 * size.width && image.file.type !== "image/gif";
	const badge = image.parts ? uiText("{n} parts selected").replace("{n}", String(image.parts.length)) : uiText("Preview and split");
	// eslint-disable-next-line @next/next/no-img-element -- An unsent local object URL is only available in this browser.
	const thumbnail = url && <img src={url} alt={label} className={long ? "size-full object-cover object-top" : "size-full object-contain"} draggable={false}
		onLoad={({ currentTarget }) => setSize({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })} />;
	return <li className={`relative h-16 shrink-0 overflow-hidden rounded-lg border bg-background ${long ? "w-32" : "w-20"}`}>
		{preview || long ? <Hint label={long ? uiText("Preview and split") : uiText("Preview")} side={long ? "top" : "bottom"}>
			<button type="button" className="block size-full cursor-zoom-in" aria-label={`${uiText("Preview")} ${label}`}
				onClick={() => {
					if (long) setOpened(true);
					else if (size?.width && size.height) preview?.({ src: url, ...size });
				}}>
				{thumbnail}
				{long && <span className="absolute inset-x-0 bottom-0 bg-card/95 py-0.5 text-xs font-medium text-primary" data-testid="long-image-badge">
					{badge}
				</span>}
			</button>
		</Hint> : thumbnail}
		<Hint label={uiText("Remove")} side="bottom"><button type="button" aria-label={`${uiText("Remove")} ${label}`} onClick={() => clipboard.remove(image.id)}
			className="absolute top-0.5 right-0.5 grid size-6 place-items-center rounded-md border bg-card hover:bg-accent">
			<XIcon className="size-3.5" aria-hidden="true" />
		</button></Hint>
		{opened && long && <LongImagePreview image={image} label={label} url={url} size={size} images={clipboard.images}
			apply={parts => clipboard.selectParts(image, parts)} close={() => setOpened(false)} />}
	</li>;
}

export type LearnerImageClipboard = ReturnType<typeof useLearnerImageClipboard> & { preview?: (image: SessionImage) => void };

export function LearnerImageStrip({ clipboard, locked }: { clipboard: LearnerImageClipboard; locked?: boolean }) {
	const uiText = useUiText();
	return <>
		{clipboard.images.length > 0 && <ul inert={locked} aria-label={uiText("Images to send")} data-testid="pending-images" className="flex min-w-0 gap-2 overflow-x-auto px-2 pt-2">
			{clipboard.images.map((image, index) => <ClipboardThumbnail key={image.id} image={image} clipboard={clipboard} label={image.file.name || `${uiText("pasted image")} ${index + 1}`} />)}
		</ul>}
		{clipboard.notice && <p role="status" className="px-2 pt-1 text-xs text-muted-foreground">{clipboard.notice.split("\n").map(uiText).join(" ")}</p>}
	</>;
}
