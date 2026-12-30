"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import { XIcon } from "lucide-react";
import { LONG_IMAGE_MAX_PARTS, planLongImage, splitLongImage } from "@/dsh-plugin/src/long-image.js";
import { IMAGE_COUNT_NOTICE, imageCount, type ClipboardImage } from "./clipboard-images";
import { HostDialog } from "./host-dialog";
import { Hint } from "./ui/hint";
import { useUiText } from "./ui-language";

export function useLocalImageUrl(file: File) {
	const [url, setUrl] = useState("");
	useLayoutEffect(() => {
		const next = URL.createObjectURL(file);
		setUrl(next);
		return () => URL.revokeObjectURL(next);
	}, [file]);
	return url;
}

function Part({ file, label }: { file: File; label: string }) {
	const url = useLocalImageUrl(file);
	return <figure>
		<figcaption className="py-1.5 text-center text-xs tabular-nums text-muted-foreground">{label}</figcaption>
		{/* eslint-disable-next-line @next/next/no-img-element -- Unsent local File. */}
		{url && <img src={url} alt={label} className="mx-auto block h-auto" draggable={false} />}
	</figure>;
}

/** The preview owns its pending conversion. Only Apply changes the draft.
 * Escape, closing the underlying editor and failed encodes retain its source. */
export function LongImagePreview({ image, label, url, size, images, apply, close }: {
	image: ClipboardImage; label: string; url: string; size: { width: number; height: number };
	images: readonly ClipboardImage[];
	apply(parts?: readonly File[]): string | undefined;
	close(): void;
}) {
	const t = useUiText();
	const title = useId();
	const [parts, setParts] = useState(image.parts);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [actualSize, setActualSize] = useState(false);
	const task = useRef<AbortController | null>(null);
	useLayoutEffect(() => () => task.current?.abort(), []);
	const remaining = LONG_IMAGE_MAX_PARTS - imageCount(images) + (image.parts?.length ?? 1);
	const count = planLongImage(size.width, size.height, { maxParts: remaining }).length;
	const original = () => {
		task.current?.abort();
		setBusy(false);
		setParts(undefined);
		setError(undefined);
	};
	const split = async () => {
		if (parts || busy || !count) return;
		setError(undefined);
		if (image.parts) { setParts(image.parts); return; }
		const controller = task.current = new AbortController();
		setBusy(true);
		try {
			const next = await splitLongImage(image.file, { maxParts: remaining, signal: controller.signal });
			if (!controller.signal.aborted) setParts(next);
		} catch {
			if (!controller.signal.aborted) setError("Could not split this image. The original is still available.");
		} finally {
			if (!controller.signal.aborted) setBusy(false);
		}
	};
	const confirm = () => {
		if (busy) return;
		const notice = apply(parts);
		if (notice) setError(notice);
		else close();
	};
	return <HostDialog open onClose={close} aria-labelledby={title}
		backdropProps={{ className: "ds-access-backdrop" }}
		frame={<div data-testid="long-image-preview" className="settings-dialog-pop ds flex h-[min(86dvh,56rem)] max-h-[calc(100dvh-56px)] w-full max-w-[52rem] flex-col overflow-hidden rounded-[18px] border border-(--ds-line) bg-(--ds-surface) shadow-(--ds-shadow)" />}>
		<header className="shrink-0 border-b border-(--ds-line) px-4 py-3">
			<div className="flex items-center gap-2">
				<h2 id={title} className="min-w-0 flex-1 truncate">{label}</h2>
				<small className="shrink-0 tabular-nums">{size.width} × {size.height}</small>
				<Hint label={t("Close")} binding="escape" side="left">
					<button type="button" className="ds-icon" aria-label={t("Close")} onClick={close}><XIcon size={17} aria-hidden /></button>
				</Hint>
			</div>
			<div className="mt-2 flex flex-wrap items-center gap-2">
				<div role="group" aria-label={t("Image format for sending")} className="ds-segment">
					<button type="button" data-testid="long-image-original" aria-pressed={!parts && !busy} onClick={original}>{t("Original image")}</button>
					{count > 0 && <button type="button" data-testid="long-image-split" aria-pressed={!!parts || busy} onClick={() => void split()}>
						{t("Split into {n} parts").replace("{n}", String(parts?.length ?? count))}
					</button>}
				</div>
				<button type="button" className="ds-button ml-auto" onClick={() => setActualSize(!actualSize)}>
					{actualSize ? t("Fit width") : t("Actual size")}
				</button>
			</div>
		</header>
		<div key={parts ? "parts" : "original"} className={`min-h-0 flex-1 overflow-auto overscroll-contain bg-(--ds-side) p-3 ${actualSize ? "[&_img]:max-w-none" : "[&_img]:max-w-full"}`}
			tabIndex={0} data-testid="long-image-scroll" aria-busy={busy}>
			{parts ? parts.map((file, index) => <Part key={index} file={file} label={`${index + 1} / ${parts.length}`} />) :
				// eslint-disable-next-line @next/next/no-img-element -- Unsent local File.
				<img src={url} alt={label} className="mx-auto block h-auto" draggable={false} />}
		</div>
		<footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-(--ds-line) px-4 py-3">
			<div role="status" className="mr-auto min-w-0 flex-1 basis-52 text-xs">
				{error ? <span className="text-destructive">{t(error)}</span> :
					busy ? t("Preparing parts on this device…") :
					!count ? t(remaining < 2 ? IMAGE_COUNT_NOTICE : "Could not split this image. The original is still available.") :
					parts ? t("Parts overlap slightly and will be sent from top to bottom.") :
					t("Preview only. Apply your choice, then send from the editor.")}
			</div>
			<div className="flex gap-2">
				<button type="button" className="ds-button" onClick={close} data-testid="long-image-cancel">{t("Cancel")}</button>
				<button type="button" className="ds-button primary" disabled={busy} onClick={confirm} data-testid="long-image-apply">
					{parts || busy ? t("Use parts") : t("Use original")}
				</button>
			</div>
		</footer>
	</HostDialog>;
}
