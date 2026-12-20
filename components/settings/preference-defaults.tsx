"use client";

import { useState } from "react";
import type { AgentSettings, AppearanceSettings, UserSettings } from "@/src/core";
import { useDictationActive } from "../dictation-state";
import { useDictationLanguage } from "../dictation-preference";
import { useUiText } from "../ui-language";
import { PreferenceReset } from "./preference-reset";
import { PreferenceChanges, resetPreviews } from "./preference-changes";

const displayGroups = [
	{ id: "size", name: "对话与题目字号", keys: ["proseFontSize", "questionFontSize"],
		description: "对话恢复为 16 px，题目跟随对话。单独设置的作答字号会保留。" },
	{ id: "layout", name: "对话布局", keys: ["adaptiveQuestions", "transcriptMaxWidth", "compactSessionList", "sessionNameSerif", "codeLigatures"],
		description: "恢复对话宽度、题卡布局、课程列表样式和代码连字。" },
	{ id: "expanded", name: "自动展开", keys: ["expandByDefault"],
		description: "恢复思路、解析和模型思考过程的初始展开状态。" },
] as const satisfies readonly { id: string; name: string; keys: readonly (keyof AppearanceSettings)[]; description: string }[];

/** Restore only listed display fields. A second reset or an undo in another
 *  group may have changed the rest of the record since this snapshot. */
export function displayPreferenceGroup(appearance: AppearanceSettings = {}, keys: (typeof displayGroups)[number]["keys"]) {
	const value: AppearanceSettings = {};
	for (const key of keys) if (appearance[key] !== undefined) Object.assign(value, { [key]: appearance[key] });
	function replace(saved?: AppearanceSettings) {
		const next = { ...appearance };
		for (const key of keys) {
			delete next[key];
			if (saved?.[key] !== undefined) Object.assign(next, { [key]: saved[key] });
		}
		return next;
	}
	return { value, replace };
}

export function PreferenceDefaultsPanel({ record, save }: {
	record: UserSettings;
	save: (section: "agent" | "appearance", next: AgentSettings | AppearanceSettings) => Promise<boolean>;
}) {
	const t = useUiText();
	const voice = useDictationLanguage();
	const recording = useDictationActive();
	const [saving, setSaving] = useState(false);
	const previews = resetPreviews(record.appearance, voice.section?.controls, record.agent?.teaching);
	function group<T extends object>(id: keyof typeof previews, name: string, description: string, value: T | undefined,
		apply: (saved?: T) => Promise<boolean>, locked = false) {
		const label = t(name);
		return <div className="dsh-card ds-restore-row" key={id} data-testid={"restore-" + id}>
			<div>
				<strong>{label}</strong>
				<p className="ds-preferences-description">{t(description)}</p>
			</div>
			<PreferenceReset name={label} value={value} testId={"reset-" + id} disabled={saving || locked}
				change={async next => {
					setSaving(true);
					try { return await apply(next); } finally { setSaving(false); }
				}} />
			{previews[id].length > 0 && <details data-testid={"restore-preview-" + id}>
				<summary>{t("查看恢复内容")} · {previews[id].length}</summary>
				<PreferenceChanges changes={previews[id]} />
			</details>}
		</div>;
	}
	return <section className="dsh-panel ds-preferences" data-testid="section-defaults" aria-busy={saving}>
		<strong>{t("恢复默认设置")}</strong>
		<p className="ds-preferences-description">{t("按组恢复，离开本页前可以撤销。账号、密钥、模型、权限、主题和课程都会保留。")}</p>
		{group("voice", "录音与底栏", "恢复录音时长、追加方式和语音按钮，保留麦克风和识别服务。",
			voice.section?.controls, controls => voice.savePatch({ controls }), recording || voice.saving || !voice.section)}
		{group("classroom", "阅读与作答", "恢复行距、选项间距、题卡宽度、作答字号、输入框高度、提交按键和用量显示。",
			record.appearance?.classroom, classroom => save("appearance", { ...record.appearance, classroom }))}
		{group("teaching", "学习偏好", "恢复主讲自动安排摸底、教学和练习。你指定的测验方式会保留。",
			record.agent?.teaching, teaching => save("agent", { ...record.agent, teaching }))}
		{displayGroups.map(({ id, name, keys, description }) => {
			const { value, replace } = displayPreferenceGroup(record.appearance, keys);
			return group(id, name, description, value, saved => save("appearance", replace(saved)));
		})}
	</section>;
}
