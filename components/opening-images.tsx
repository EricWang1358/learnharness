"use client";

import type { ModelCatalogHttpResponse } from "@/src/core";
import { useState } from "react";
import { MermaidOverlay, type SessionImage } from "./session-overlay";
import { useLearnerImageClipboard } from "./learner-image-clipboard";
import { openModelPicker } from "./setup-cta";
import { useUiText } from "./ui-language";

/** New lessons inherit the Strong pin. Never guess vision from a model
 * name, or silently send only the text if its catalog entry is missing. */
export function openingImageModel(catalog?: Pick<ModelCatalogHttpResponse, "models" | "slots">) {
	const pin = catalog?.slots.strong?.model;
	const model = pin && catalog?.models.find(row => row.provider === pin.provider && row.id === pin.id);
	// Older catalogs may list a valid text model without input metadata.
	return { name: pin?.id, supported: Array.isArray(model?.input) ? model.input.includes("image") : undefined };
}

/** Both source surfaces retain the pasted files until navigation succeeds.
 * Choosing a compatible model only removes the warning, never auto-sends. */
export function useOpeningImages(catalog: ModelCatalogHttpResponse | undefined, busy: boolean, enabled = true) {
	const uiText = useUiText();
	const desktop = enabled && process.env.LH_RELEASE_PREFIX === "dsh-";
	const clipboard = useLearnerImageClipboard(desktop && !busy);
	const [preview, setPreview] = useState<SessionImage>();
	const overlay = preview && <MermaidOverlay image={preview} onClose={() => setPreview(undefined)} />;
	const model = openingImageModel(catalog);
	const blocked = desktop && clipboard.images.length > 0 && !model.supported;
	const notice = blocked && <div role="alert" data-testid="opening-image-model"
		className="pointer-events-auto mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
		<span className="min-w-0 break-words">
			{model.name && <strong className="mr-1 text-foreground">{model.name}</strong>}
			{model.supported === false
				? uiText("This model cannot read images. Your draft is still here.")
				: uiText("Image support is unconfirmed. Your draft is still here.")}
		</span>
		<button type="button" onClick={openModelPicker} className="underline underline-offset-2 hover:text-foreground">
			{uiText("Choose an image model and resend")}
		</button>
	</div>;
	return { clipboard: desktop ? { ...clipboard, preview: setPreview } : undefined, notice, overlay, supported: model.supported };
}
