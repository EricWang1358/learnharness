"use client";

import { useEffect, useRef, useState } from "react";
import {
	ALL_UI_EFFECT_IDS,
	clampUiEffectIntensity,
	resolveUiEffects,
	UI_EFFECT_GROUPS,
	UI_EFFECT_INTENSITY_MAX,
	UI_EFFECT_INTENSITY_MIN,
	UI_EFFECT_PRESET_KEYS,
	type AppearanceSettings,
	type UiEffectId,
	type UiEffectPresetKey,
	type UiEffectsSettings,
} from "@/src/core";
import { useUiLanguage } from "@/components/ui-language";
import { useUiEffects } from "@/components/ui-effects/hooks";
import { SettingsGroup, SettingsRow, Toggle } from "./controls.tsx";

export function UiEffectsSection({
	appearance,
	onSectionChange,
}: {
	appearance: AppearanceSettings | undefined;
	onSectionChange: (next: AppearanceSettings, field?: keyof AppearanceSettings) => boolean | Promise<boolean>;
}) {
	const language = useUiLanguage() ?? "zh";
	const isZh = language === "zh";
	const { setPreview } = useUiEffects();

	const resolved = resolveUiEffects(appearance?.uiEffects);
	const enabledSet = new Set<UiEffectId>(resolved.enabledIds);
	const [draftIntensity, setDraftIntensity] = useState(resolved.intensity);
	const intensityRef = useRef<HTMLInputElement>(null);
	const draggingRef = useRef(false);
	const previewRafRef = useRef<number | null>(null);
	const pendingPreviewRef = useRef<UiEffectsSettings | null>(null);

	useEffect(() => {
		if (!draggingRef.current) {
			setDraftIntensity(resolved.intensity);
		}
	}, [resolved.intensity]);

	useEffect(() => {
		return () => {
			if (previewRafRef.current !== null) {
				cancelAnimationFrame(previewRafRef.current);
				previewRafRef.current = null;
			}
			pendingPreviewRef.current = null;
			if (draggingRef.current) {
				draggingRef.current = false;
				setPreview(null);
			}
		};
	}, [setPreview]);

	const commitUiEffects = (next: UiEffectsSettings) => {
		if (previewRafRef.current !== null) {
			cancelAnimationFrame(previewRafRef.current);
			previewRafRef.current = null;
		}
		pendingPreviewRef.current = null;
		setPreview(null);
		return onSectionChange({ ...appearance, uiEffects: next }, "uiEffects");
	};

	const base = (): UiEffectsSettings => ({
		...appearance?.uiEffects,
		enabledIds: resolved.enabledIds,
		intensity: resolved.intensity,
		presets: resolved.presets,
	});

	const handleToggleAllOn = () => {
		void commitUiEffects({ ...base(), enabledIds: [...ALL_UI_EFFECT_IDS] });
	};

	const handleToggleAllOff = () => {
		void commitUiEffects({ ...base(), enabledIds: [] });
	};

	const handleToggleOne = (id: UiEffectId, on: boolean) => {
		const nextIds = on
			? [...new Set<UiEffectId>([...resolved.enabledIds, id])]
			: resolved.enabledIds.filter((item) => item !== id);
		void commitUiEffects({ ...base(), enabledIds: nextIds });
	};

	const handleIntensityPreview = (raw: number) => {
		const clamped = clampUiEffectIntensity(raw);
		draggingRef.current = true;
		setDraftIntensity(clamped);
		pendingPreviewRef.current = { ...base(), intensity: clamped };
		if (previewRafRef.current === null) {
			previewRafRef.current = requestAnimationFrame(() => {
				previewRafRef.current = null;
				const pending = pendingPreviewRef.current;
				pendingPreviewRef.current = null;
				if (pending && draggingRef.current) {
					setPreview(pending);
				}
			});
		}
	};

	const handleIntensityCommit = (raw: number) => {
		const clamped = clampUiEffectIntensity(raw);
		draggingRef.current = false;
		setDraftIntensity(clamped);
		void commitUiEffects({ ...base(), intensity: clamped });
	};

	const handleSavePreset = (slot: UiEffectPresetKey) => {
		const nextPresets = {
			...resolved.presets,
			[slot]: { enabledIds: [...resolved.enabledIds], intensity: resolved.intensity },
		};
		void commitUiEffects({ ...base(), presets: nextPresets });
	};

	const handleApplyPreset = (slot: UiEffectPresetKey) => {
		const preset = resolved.presets[slot];
		if (!preset) return;
		setDraftIntensity(preset.intensity);
		void commitUiEffects({
			...base(),
			enabledIds: [...preset.enabledIds],
			intensity: preset.intensity,
		});
	};

	const handleClearPreset = (slot: UiEffectPresetKey) => {
		const nextPresets = { ...resolved.presets };
		delete nextPresets[slot];
		void commitUiEffects({ ...base(), presets: nextPresets });
	};

	return (
		<div className="flex flex-col gap-4" data-testid="ui-effects-section">
			{/* Top bar: quick toggles + intensity */}
			<div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-background/50 p-3">
				<div className="flex flex-wrap items-center gap-2">
					<button
						type="button"
						data-testid="ui-effects-all-on"
						onClick={handleToggleAllOn}
						className="lh-fx-texture-btn cursor-pointer rounded-md border border-border bg-card px-3 py-1.5 font-ui text-xs text-foreground transition-colors hover:bg-accent"
					>
						{isZh ? `一键全开（${ALL_UI_EFFECT_IDS.length} 项）` : `Enable all (${ALL_UI_EFFECT_IDS.length})`}
					</button>
					<button
						type="button"
						data-testid="ui-effects-all-off"
						onClick={handleToggleAllOff}
						className="cursor-pointer rounded-md border border-border bg-background px-3 py-1.5 font-ui text-xs text-foreground/85 transition-colors hover:bg-accent hover:text-foreground"
					>
						{isZh ? "一键全关（素颜）" : "Disable all (plain)"}
					</button>
				</div>
				<span className="font-ui text-xs tabular-nums text-foreground/85" data-testid="ui-effects-count">
					{resolved.enabledIds.length} / {ALL_UI_EFFECT_IDS.length}
				</span>
			</div>

			{/* Intensity slider */}
			<SettingsRow
				label={isZh ? "特效强度" : "Effect intensity"}
				hint={isZh ? "拖动实时预览，松手自动保存（0.4×–1.8×）" : "Live preview while dragging; saves on release (0.4×–1.8×)"}
				testid="row-ui-effects-intensity"
			>
				<span className="flex items-center gap-2">
					<input
						ref={intensityRef}
						type="range"
						aria-label={isZh ? "特效强度" : "Effect intensity"}
						aria-valuetext={`${draftIntensity.toFixed(1)}×`}
						data-testid="input-ui-effects-intensity"
						min={UI_EFFECT_INTENSITY_MIN}
						max={UI_EFFECT_INTENSITY_MAX}
						step={0.1}
						value={draftIntensity}
						onChange={(e) => handleIntensityPreview(Number(e.target.value))}
						onPointerUp={(e) => handleIntensityCommit(Number(e.currentTarget.value))}
						onPointerCancel={() => {
							if (previewRafRef.current !== null) {
								cancelAnimationFrame(previewRafRef.current);
								previewRafRef.current = null;
							}
							pendingPreviewRef.current = null;
							draggingRef.current = false;
							setDraftIntensity(resolved.intensity);
							setPreview(null);
						}}
						onKeyUp={(e) => {
							if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End" || e.key === "PageUp" || e.key === "PageDown") {
								handleIntensityCommit(Number(e.currentTarget.value));
							}
						}}
						onBlur={(e) => {
							if (draggingRef.current) handleIntensityCommit(Number(e.currentTarget.value));
						}}
						className="h-1.5 w-36 accent-primary"
					/>
					<span
						data-testid="ui-effects-intensity-value"
						className="w-10 text-right font-ui text-xs tabular-nums text-foreground/85"
					>
						{draftIntensity.toFixed(1)}×
					</span>
				</span>
			</SettingsRow>

			{/* 3 Custom preset slots */}
			<SettingsGroup label={isZh ? "自定义配置槽位" : "Custom Presets"} testid="group-ui-effects-presets">
				<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
					{UI_EFFECT_PRESET_KEYS.map((slot) => {
						const preset = resolved.presets[slot];
						const summary = preset
							? `${preset.enabledIds.length} / ${ALL_UI_EFFECT_IDS.length} ${isZh ? "项" : ""} · ${preset.intensity.toFixed(1)}×`
							: isZh
								? "未保存"
								: "Empty";
						return (
							<div
								key={slot}
								data-testid={`ui-effects-preset-${slot}`}
								className="flex flex-col gap-2 rounded-lg border border-border bg-background/40 p-3"
							>
								<div className="flex items-center justify-between gap-2">
									<span className="font-ui text-xs font-medium text-foreground">
										{isZh ? `配置 ${slot}` : `Preset ${slot}`}
									</span>
									<span className="font-ui text-[11px] tabular-nums text-foreground/85">{summary}</span>
								</div>
								<div className="flex flex-wrap items-center gap-1.5">
									<button
										type="button"
										data-testid={`ui-effects-preset-${slot}-apply`}
										disabled={!preset}
										onClick={() => handleApplyPreset(slot)}
										className="cursor-pointer rounded-sm border border-border bg-card px-2 py-1 font-ui text-[11px] text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
									>
										{isZh ? "套用" : "Apply"}
									</button>
									<button
										type="button"
										data-testid={`ui-effects-preset-${slot}-save`}
										onClick={() => handleSavePreset(slot)}
										className="cursor-pointer rounded-sm border border-border bg-background px-2 py-1 font-ui text-[11px] text-foreground transition-colors hover:bg-accent"
									>
										{isZh ? "保存当前" : "Save current"}
									</button>
									<button
										type="button"
										data-testid={`ui-effects-preset-${slot}-clear`}
										disabled={!preset}
										onClick={() => handleClearPreset(slot)}
										className="cursor-pointer rounded-sm px-2 py-1 font-ui text-[11px] text-foreground/85 transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
									>
										{isZh ? "清空" : "Clear"}
									</button>
								</div>
							</div>
						);
					})}
				</div>
			</SettingsGroup>

			{/* 6 Library Groups (30 individual toggles) */}
			{UI_EFFECT_GROUPS.map((group) => (
				<SettingsGroup key={group.id} label={isZh ? group.labelZh : group.label} testid={`group-fx-${group.id}`}>
					{group.effects.map((fx) => {
						const checked = enabledSet.has(fx.id);
						const labelText = isZh ? `${fx.label} · ${fx.labelZh}` : fx.label;
						const labelNode =
							"batch" in fx && fx.batch === 2 ? (
								<span className="inline-flex flex-wrap items-center gap-1.5">
									<span>{labelText}</span>
									<span className="rounded-sm border border-border bg-muted px-1 py-px font-ui text-[10px] leading-tight text-foreground/85">
										{isZh ? "第二批" : "Batch 2"}
									</span>
								</span>
							) : (
								labelText
							);
						return (
							<SettingsRow
								key={fx.id}
								label={labelNode}
								hint={isZh ? fx.descZh : fx.descEn}
								testid={`row-fx-${fx.id}`}
							>
								<Toggle
									checked={checked}
									label={isZh ? fx.labelZh : fx.label}
									onChange={(next) => handleToggleOne(fx.id, next)}
								/>
							</SettingsRow>
						);
					})}
				</SettingsGroup>
			))}
		</div>
	);
}
