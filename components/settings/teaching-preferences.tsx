"use client";

import { useRef, useState } from "react";
import { ArrowUpRight, Undo2 } from "lucide-react";
import { TEACHING_CHOICES, type AgentSettings, type TeachingPreference, type TeachingPreferences } from "@/src/core";
import { DshPicker } from "../dsh/picker";
import { useUiText } from "../ui-language";
import { PreferenceRow } from "./classroom-preferences";
import { STUDY_PRESETS, TEACHING_COPY, type ChoiceCopy } from "./teaching-options";
import { PreferenceReset } from "./preference-reset";
import { PreferenceChanges } from "./preference-changes";

type StudyPreset = (typeof STUDY_PRESETS)[number];

export function TeachingPreferencesPanel({ agent, save, openMechanics }: {
	agent?: AgentSettings;
	save: (next: AgentSettings) => Promise<boolean>;
	openMechanics: () => void;
}) {
	const t = useUiText();
	const [saving, setSaving] = useState(false);
	const prefs = agent?.teaching ?? {};
	const [preview, setPreview] = useState<StudyPreset>();
	const presetTrigger = useRef<HTMLButtonElement | null>(null);
	const [undo, setUndo] = useState<{ name: string; before: TeachingPreferences; after: TeachingPreferences }>();
	const canUndo = undo && (Object.keys(TEACHING_COPY) as TeachingPreference[]).every(key => prefs[key] === undo.after[key]);
	const changes = preview ? Object.entries(preview.choices).flatMap(([field, next]) => {
		const key = field as TeachingPreference;
		const current = prefs[key];
		const { label, choices } = TEACHING_COPY[key];
		const names: Record<string, ChoiceCopy> = choices;
		return current === next ? [] : [{ label, from: current ? names[current]![0] : "自动", to: names[next]![0] }];
	}) : [];
	async function update(teaching: TeachingPreferences = {}, applied?: StudyPreset) {
		if (saving) return false;
		setSaving(true);
		try {
			const ok = await save({ ...agent, teaching: Object.keys(teaching).length ? teaching : undefined });
			if (ok) {
				setPreview(undefined);
				setUndo(applied ? { name: applied.name, before: prefs, after: teaching } : undefined);
			}
			return ok;
		} finally { setSaving(false); }
	}
	function row(key: TeachingPreference) {
		const copy = TEACHING_COPY[key];
		const choices: Record<string, ChoiceCopy> = copy.choices;
		const value = prefs[key] ?? "auto";
		const label = t(copy.label);
		const options = [{ value: "auto", label: t("自动"), hint: t(copy.automatic) },
			...TEACHING_CHOICES[key].map(id => ({
				value: id, label: t(choices[id]![0]), hint: t(choices[id]![1]),
			}))];
		const selected = options.find(o => o.value === value) ?? options[0]!;
		return <PreferenceRow label={label} hint={selected.hint}>
			<DshPicker label={label} value={value} options={options} busy={saving} testId={"teaching-" + key}
				onChange={next => {
					const updated = { ...prefs };
					delete updated[key];
					if (next !== "auto") Object.assign(updated, { [key]: next });
					void update(updated);
				}} />
		</PreferenceRow>;
	}
	return <section className="dsh-panel ds-preferences" data-testid="section-teaching" aria-busy={saving}>
		<div className="dsh-line">
			<strong>{t("学习偏好")}</strong>
			<PreferenceReset name={t("学习偏好")} page testId="teaching-reset" disabled={saving}
				value={agent?.teaching} change={update} />
		</div>
		<p className="ds-preferences-description">{t("下一轮起，主讲带学和出题时会参考这些偏好，优先按你当次的要求来。创造模式和助教任务不受影响。")}</p>
		<div className="ds-study-presets" data-testid="teaching-presets" role="group" aria-label={t("常用组合")}>
			<div className="dsh-line">
				<span className="ds-preferences-description">{t("常用组合")}</span>
				{STUDY_PRESETS.map(p => <button type="button" key={p.id} data-testid={"teaching-preset-" + p.id}
					ref={(preview?.name ?? undo?.name) === p.name ? presetTrigger : undefined}
					className="dsh-button" aria-disabled={saving || undefined} aria-pressed={preview === p}
					onClick={() => { if (!saving) setPreview(preview === p ? undefined : p); }}>{t(p.name)}</button>)}
			</div>
			{preview ? <div className="dsh-card" data-testid="teaching-preset-preview">
				<p className="ds-preferences-description" role="status">{changes.length
					? t("仅更改下列偏好，保留题册、题型和模型设置。应用后仍可逐项调整。")
					: t("已符合这个组合，无需更改。")}</p>
				{changes.length > 0 && <PreferenceChanges changes={changes} />}
				<div className="dsh-actions">
					<button type="button" className="dsh-button" data-testid="teaching-preset-close" disabled={saving}
						onClick={() => { presetTrigger.current?.focus(); setPreview(undefined); }}>{t("取消")}</button>
					{changes.length > 0 && <button type="button" className="dsh-primary" data-testid="teaching-preset-apply"
						disabled={saving} onClick={() => {
							presetTrigger.current?.focus();
							void update({ ...prefs, ...preview.choices }, preview);
						}}>{t("应用组合")}</button>}
				</div>
			</div> : canUndo && <div className="dsh-line">
				<span className="ds-preferences-description" role="status">{t("已应用")} · {t(undo.name)}</span>
				<button type="button" className="ds-preference-link" data-testid="teaching-preset-undo" disabled={saving}
					onClick={() => { presetTrigger.current?.focus(); void update(undo.before); }}>
					<Undo2 size={14} aria-hidden />{t("撤销应用")}
				</button>
			</div>}
		</div>
		<div className="dsh-card">
			<strong>{t("开课与讲解")}</strong>
			{row("assessment")}
			{row("path")}
			{row("pace")}
			{row("finale")}
		</div>
		<div className="dsh-card">
			<div className="dsh-line">
				<strong>{t("出题与讲评")}</strong>
				<button type="button" className="ds-preference-link ml-auto" onClick={openMechanics} data-testid="teaching-open-mechanics">
					{t("选择题或自由作答")}<ArrowUpRight size={14} aria-hidden />
				</button>
			</div>
			{row("difficulty")}
			{row("emphasis")}
			{row("materials")}
			{prefs.materials === "original" && <p className="ds-preferences-description" role="note">{t("保留原题时，出题偏好只用于新编题。")}</p>}
			{row("feedback")}
		</div>
	</section>;
}
