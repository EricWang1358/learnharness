"use client";

import { useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { TEACHING_CHOICES, type AgentSettings, type TeachingPreference, type TeachingPreferences } from "@/src/core";
import { DshPicker } from "../dsh/picker";
import { useUiText } from "../ui-language";
import { PreferenceRow } from "./classroom-preferences";
import { TEACHING_COPY, type ChoiceCopy } from "./teaching-options";
import { PreferenceReset } from "./preference-reset";

export function TeachingPreferencesPanel({ agent, save, openMechanics }: {
	agent?: AgentSettings;
	save: (next: AgentSettings) => Promise<boolean>;
	openMechanics: () => void;
}) {
	const t = useUiText();
	const [saving, setSaving] = useState(false);
	const prefs = agent?.teaching ?? {};
	async function update(teaching: TeachingPreferences = {}) {
		if (saving) return false;
		setSaving(true);
		try {
			return await save({ ...agent, teaching: Object.keys(teaching).length ? teaching : undefined });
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
			<DshPicker label={label} value={value} options={options} disabled={saving} testId={"teaching-" + key}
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
			<strong>{t("教学与练习")}</strong>
			<PreferenceReset name={t("教学与练习")} page testId="teaching-reset" disabled={saving}
				value={agent?.teaching} change={update} />
		</div>
		<p className="ds-preferences-description">{t("用于带学和练习，下一轮起生效。主讲优先遵循你当次的要求。")}</p>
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
