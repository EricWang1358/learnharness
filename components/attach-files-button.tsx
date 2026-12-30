"use client";

import { useUiText } from "./ui-language";
import { cloneElement, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactElement, type RefObject } from "react";
import { createPortal } from "react-dom";
import { PaperclipIcon, PlusIcon } from "lucide-react";
import { directoryReferencePath, quoteFilePath } from "@/src/core";
import { Hint } from "@/components/ui/hint";
import { INSERT_FILE_PATHS_EVENT } from "@/components/path-input";
import { BROWSER_NOTICE } from "@/components/file-path-drop-zone";
import { useLargePdfAdvice } from "./large-pdf-advice";
import { InteractionLayerOwner, useInteractionLayer, useInteractionLayers, useOptionalInteractionLayers } from "./interaction-layers";
import { INTERACTION_LAYER_Z_BASE } from "./host-dialog";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import { useLearnerImagePicker, type AddImages } from "./learner-image-picker";

/** Picked files → the rooted paths an editor chips (issue #285), via the
 *  desktop bridge. Same validity rule as drops: a file without a usable
 *  path is skipped, never guessed. */
export function pathsForFiles(files: Iterable<File>, resolve: (file: File) => string, accepted?: File[]): { paths: string[]; skipped: number } {
	const paths: string[] = [];
	let skipped = 0;
	for (const file of files) {
		try {
			const path = resolve(file);
			quoteFilePath(path);
			paths.push(path);
			accepted?.push(file);
		} catch { skipped++; }
	}
	return { paths, skipped };
}

/** Center over the paperclip, but clear the whole visible composer, not just
 * its bottom-aligned button. Clamp horizontally and scroll above the dock. */
export function attachmentPopupPlacement(button: { left: number; right: number }, composer: { top: number }, popupWidth: number, viewport: { width: number; height: number }) {
	const edge = 8;
	const gap = 4;
	const maxWidth = Math.max(0, viewport.width - edge * 2);
	const width = Math.min(popupWidth, maxWidth);
	return {
		left: Math.max(edge, Math.min((button.left + button.right - width) / 2, viewport.width - edge - width)),
		bottom: viewport.height - composer.top + gap,
		maxWidth,
		maxHeight: Math.max(0, Math.min(viewport.height * 0.6, composer.top - gap - edge)),
	};
}

export function attachmentPopupWidth(popup: { offsetWidth: number; getBoundingClientRect(): Pick<DOMRect, "width"> }): number {
	return popup.offsetWidth || popup.getBoundingClientRect().width;
}

const noSubscribe = () => () => {};
/** The bridge is fixed for the window's life; the server render is always
 *  the browser case, so hydration never mismatches. */
function useDesktopPaths(): boolean {
	return useSyncExternalStore(noSubscribe, () => Boolean(window.lh?.getPathForFile), () => false);
}

/** The choice menu owns Escape with the same layer law as MenuShell, while
 * retaining its paperclip/composer-specific geometry. Mount separately so a
 * closed button remains safe in standalone/static renders. Notices are passive. */
function AttachmentPopup({ anchorRef, rootRef, open, close, children }: {
	anchorRef: RefObject<HTMLButtonElement | null>; rootRef: RefObject<HTMLDivElement | null>;
	open: boolean; close(): void; children: ReactElement<{ style?: CSSProperties }>;
}) {
	const controller = useInteractionLayers();
	const owner = controller.ownerOf(anchorRef.current);
	const layer = useInteractionLayer({ kind: "popup", enabled: open, rootRef, anchorRef, ownerId: owner?.id,
		onClose: reason => {
			close();
			if (reason === "escape" && controller.isPopupOrigin(anchorRef.current)) anchorRef.current?.focus();
			return "closed";
		},
	});
	const portal = controller.getPortalContainer(anchorRef.current, owner?.id);
	if (!portal) return null;
	return createPortal(<InteractionLayerOwner.Provider value={open ? layer.id : owner?.id ?? null}>
		{cloneElement(children, { style: { ...children.props.style, zIndex: INTERACTION_LAYER_Z_BASE + (open ? layer.order : owner?.order ?? 0) } })}
	</InteractionLayerOwner.Provider>, portal);
}

/**
 * The attach button (issue #285): the picker's twin of a file drop — files
 * stay where they are and only their quoted paths enter the draft, at the
 * caret of `editorRef` (a PathInput root). Any file type; the agent reads
 * what it can. Desktop only: a browser File has no local path, so there the
 * button explains instead (the drop zone's notice). The separate native
 * folder choice returns the directory itself, including an empty directory.
 * aria-disabled, not disabled, so the tooltip still shows.
 */
export function AttachFilesButton({ editorRef, onImages }: { editorRef: React.RefObject<HTMLDivElement | null>; onImages?: AddImages }) {
	const uiText = useUiText();
	const advise = useLargePdfAdvice();
	const controller = useOptionalInteractionLayers();
	const pickerRef = useRef<HTMLInputElement>(null);
	const desktop = useDesktopPaths();
	const dsh = process.env.LH_RELEASE_PREFIX === "dsh-";
	const imagePicker = useLearnerImagePicker(onImages);
	const hint = onImages ? uiText(desktop ? "Add images, files or a folder" : "Add images")
		: dsh ? uiText("添加文件或文件夹") : uiText("Attach files or a folder");
	const buttonRef = useRef<HTMLButtonElement>(null);
	const popupRef = useRef<HTMLDivElement>(null);
	const choosingFolder = useRef(false);
	const [open, setOpen] = useState(false);
	const [notice, setNotice] = useState("");
	const [placement, setPlacement] = useState<ReturnType<typeof attachmentPopupPlacement> | null>(null);
	const committedPlacement = useRef<typeof placement>(null);
	const positioned = placement !== null;
	// Like MenuShell, portal to body with viewport-capped, reanchored placement.
	// The production chat/new-session docks deliberately clip their children.
	// Keep notice focus passive; only the choice menu takes keyboard focus.
	useLayoutEffect(() => {
		if (!open && !notice) {
			if (committedPlacement.current) { committedPlacement.current = null; setPlacement(null); }
			return;
		}
		const button = buttonRef.current;
		const popup = popupRef.current;
		if (!button || !popup) return;
		const composer = button.closest<HTMLElement>("[data-attachment-composer]") ?? button;
		let frame: number | undefined;
		const place = () => {
			frame = undefined;
			const next = attachmentPopupPlacement(button.getBoundingClientRect(), composer.getBoundingClientRect(),
				attachmentPopupWidth(popup), { width: window.innerWidth, height: window.innerHeight });
			const old = committedPlacement.current;
			if (old && old.left === next.left && old.bottom === next.bottom &&
				old.maxWidth === next.maxWidth && old.maxHeight === next.maxHeight) return;
			committedPlacement.current = next;
			setPlacement(next);
		};
		const schedulePlace = () => {
			if (frame !== undefined) return;
			if (typeof requestAnimationFrame === "function") frame = requestAnimationFrame(place);
			else place();
		};
		place();
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedulePlace);
		observer?.observe(composer);
		observer?.observe(popup);
		window.addEventListener("scroll", schedulePlace, { capture: true, passive: true });
		window.addEventListener("resize", schedulePlace, { passive: true });
		return () => {
			observer?.disconnect();
			if (frame !== undefined) cancelAnimationFrame(frame);
			window.removeEventListener("scroll", schedulePlace, { capture: true });
			window.removeEventListener("resize", schedulePlace);
		};
	}, [open, notice]);
	useEffect(() => { if (open && positioned && isInteractionScopeEligible(popupRef.current, controller)) popupRef.current?.querySelector<HTMLButtonElement>("button")?.focus(); }, [open, positioned, controller]);
	useEffect(() => {
		if (!open && !notice) return;
		const dismissOutside = (event: PointerEvent) => {
			if (isInteractionScopeEligible(popupRef.current, controller) && event.target instanceof Node && !popupRef.current?.contains(event.target) && !buttonRef.current?.contains(event.target)) {
				setOpen(false); setNotice("");
			}
		};
		document.addEventListener("pointerdown", dismissOutside);
		return () => document.removeEventListener("pointerdown", dismissOutside);
	}, [open, notice, controller]);
	const chooseFolder = async () => {
		if (choosingFolder.current) return;
		const editor = editorRef.current;
		const choose = window.lh?.chooseAttachmentFolder;
		const origin = buttonRef.current;
		// The focused menu item goes away before the native chooser settles.
		// Hand focus back now; cancellation or refusal must not refocus it
		// later if the learner has since moved elsewhere.
		if (origin && popupRef.current?.contains(origin.ownerDocument.activeElement) && controller?.isPopupOrigin(origin)) {
			origin.focus();
		}
		setOpen(false);
		setNotice("");
		if (!choose) { setNotice(uiText(BROWSER_NOTICE)); return; }
		choosingFolder.current = true;
		try {
			const chosen = await choose();
			if (chosen === null) return; // Native cancellation leaves the draft intact.
			const path = directoryReferencePath(chosen);
			if (editor?.isConnected && editor === editorRef.current) editor.dispatchEvent(new CustomEvent(INSERT_FILE_PATHS_EVENT, { detail: [path] }));
		} catch { setNotice(dsh ? uiText("无法选择文件夹，请重试。") : uiText("Could not choose a folder. Try again.")); }
		finally { choosingFolder.current = false; }
	};
	return (
		<div className="relative shrink-0"
			onBlur={(event) => { if (isInteractionScopeEligible(popupRef.current ?? buttonRef.current, controller) && !event.currentTarget.contains(event.relatedTarget) && !popupRef.current?.contains(event.relatedTarget)) setOpen(false); }}>
			{imagePicker.input}
			<input
				ref={pickerRef}
				type="file"
				multiple
				hidden
				data-testid="attach-files-input"
				onChange={(e) => {
					const resolve = window.lh?.getPathForFile;
					const accepted: File[] = [];
					const { paths } = resolve ? pathsForFiles(Array.from(e.currentTarget.files ?? []), resolve, accepted) : { paths: [] };
					const editor = editorRef.current;
					if (paths.length && editor) advise(accepted, "attachment", () => {
						if (editor.isConnected && editor === editorRef.current) editor.dispatchEvent(new CustomEvent(INSERT_FILE_PATHS_EVENT, { detail: paths }));
					});
					e.currentTarget.value = ""; // allow re-picking the same file
				}}
			/>
			<Hint label={desktop || onImages ? hint : uiText("Attach files")} description={desktop || onImages ? undefined : uiText(BROWSER_NOTICE)}>
				<button
					ref={buttonRef}
					type="button"
					aria-label={onImages ? hint : uiText("Attach files")}
					aria-disabled={!desktop && !onImages}
					aria-haspopup={desktop ? "menu" : undefined}
					aria-expanded={desktop ? open : undefined}
					data-testid="attach-files"
					onClick={() => { if (desktop) { setNotice(""); setOpen(!open); } else if (onImages) imagePicker.open(); }}
					className="flex size-10 shrink-0 items-center justify-center rounded-[10px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground aria-disabled:cursor-default aria-disabled:opacity-40 aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted-foreground"
				>
					{dsh ? <PlusIcon className="size-5" /> : <PaperclipIcon className="size-4" />}
				</button>
			</Hint>
			{(open || notice) && <AttachmentPopup anchorRef={buttonRef} rootRef={popupRef} open={open} close={() => setOpen(false)}><div ref={popupRef} role={open ? "menu" : "status"}
				aria-label={open ? hint : undefined}
				data-testid="attachment-popup"
				data-side={open ? "up" : undefined}
				style={{ position: "fixed", zIndex: 60, ...(placement ?? { left: 0, top: 0, visibility: "hidden" }), overflowY: "auto" }}
				className={open ? "lh-menu-enter w-max rounded-lg border bg-card p-1 shadow-lg" : "w-64 rounded-lg border bg-card p-2 text-xs text-muted-foreground shadow-lg"}
				onKeyDown={(event) => {
					const buttons = Array.from(popupRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? []);
					const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
					const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : event.key === "ArrowDown" ? (index + 1) % buttons.length : event.key === "ArrowUp" ? (index - 1 + buttons.length) % buttons.length : -1;
					if (next >= 0) { event.preventDefault(); buttons[next]?.focus(); }
				}}>
				{open ? <>
					{onImages && <button type="button" role="menuitem" className="block w-full rounded px-2 py-1 text-left text-xs hover:bg-accent"
						data-testid="attach-images" onClick={() => { setOpen(false); imagePicker.open(); }}>{uiText("Images")}</button>}
					<button type="button" role="menuitem" className="block w-full rounded px-2 py-1 text-left text-xs hover:bg-accent"
						onClick={() => { setOpen(false); pickerRef.current?.click(); }}>{dsh ? uiText("文件") : uiText("Files")}</button>
					<button type="button" role="menuitem" className="block w-full rounded px-2 py-1 text-left text-xs hover:bg-accent"
						onClick={() => { void chooseFolder(); }}>{dsh ? uiText("文件夹") : uiText("Folder")}</button>
				</> : notice}
			</div></AttachmentPopup>}
		</div>
	);
}
