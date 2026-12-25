"use client";

import { createContext, useContext, useMemo } from "react";
import {
	DEFAULT_UI_EFFECT_IDS,
	resolveUiEffects,
	UI_EFFECT_INTENSITY_DEFAULT,
	type ResolvedUiEffects,
	type UiEffectId,
	type UiEffectsSettings,
} from "@/src/core";

export interface UiEffectsContextValue {
	resolved: ResolvedUiEffects;
	enabledSet: ReadonlySet<UiEffectId>;
	/** Immediately preview a live intensity or enabled-ID change without waiting for PUT. */
	setPreview: (next: UiEffectsSettings | null) => void;
	/** Serialize & persist a partial update onto `appearance.uiEffects` via PUT /api/settings/appearance. */
	saveUiEffects: (
		updater: (current: UiEffectsSettings | undefined) => UiEffectsSettings,
	) => Promise<boolean>;
}

const DEFAULT_RESOLVED = resolveUiEffects(undefined);
const DEFAULT_ENABLED_SET: ReadonlySet<UiEffectId> = new Set<UiEffectId>(DEFAULT_UI_EFFECT_IDS);

export const UiEffectsContext = createContext<UiEffectsContextValue>({
	resolved: DEFAULT_RESOLVED,
	enabledSet: DEFAULT_ENABLED_SET,
	setPreview: () => {},
	saveUiEffects: async () => false,
});

export function useUiEffects() {
	const ctx = useContext(UiEffectsContext);
	return useMemo(
		() => ({
			...ctx.resolved,
			enabledSet: ctx.enabledSet,
			isEnabled: (id: UiEffectId) => ctx.enabledSet.has(id),
			setPreview: ctx.setPreview,
			saveUiEffects: ctx.saveUiEffects,
		}),
		[ctx],
	);
}

export function useUiEffect(id: UiEffectId): boolean {
	const ctx = useContext(UiEffectsContext);
	return ctx.enabledSet.has(id);
}

export function useUiEffectIntensity(): number {
	const ctx = useContext(UiEffectsContext);
	return ctx.resolved.intensity ?? UI_EFFECT_INTENSITY_DEFAULT;
}
