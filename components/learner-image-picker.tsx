"use client";

import { useRef } from "react";
import { ImagePlusIcon } from "lucide-react";
import { Hint } from "@/components/ui/hint";
import { useUiText } from "./ui-language";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";

export type AddImages = (files: File[]) => void;

/** The input stays mounted while an attachment choice popup closes. Only
 * this explicit image action reads bytes. Files and folders remain paths. */
export function useLearnerImagePicker(onImages?: AddImages) {
	const ref = useRef<HTMLInputElement>(null);
	const controller = useOptionalInteractionLayers();
	return {
		open: () => ref.current?.click(),
		input: onImages && <input ref={ref} type="file" multiple hidden data-testid="attach-images-input"
			accept="image/png,image/jpeg,image/webp,image/gif" onChange={event => {
				const files = Array.from(event.currentTarget.files ?? []);
				event.currentTarget.value = "";
				if (files.length && isInteractionScopeEligible(event.currentTarget.parentElement, controller)) onImages(files);
			}} />,
	};
}

export function LearnerImageButton({ onImages, disabled }: { onImages?: AddImages; disabled?: boolean }) {
	const t = useUiText();
	const picker = useLearnerImagePicker(onImages);
	if (!onImages) return null;
	return <>
		{picker.input}
		<Hint label={t("Add images")} side="top">
			<button type="button" className="grid size-9 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
				disabled={disabled} aria-label={t("Add images")} data-testid="attach-images" onClick={picker.open}>
				<ImagePlusIcon size={17} aria-hidden />
			</button>
		</Hint>
	</>;
}
