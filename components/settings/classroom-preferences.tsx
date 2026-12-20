"use client";

import { useState, type ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import { CLASSROOM_LINE_HEIGHTS, CLASSROOM_NOTES_LIMITS, PROSE_FONT_MIN, PROSE_FONT_MAX,
	clampProseFontSize, type AppearanceSettings, type ClassroomPreferences } from "@/src/core";
import { useUiText } from "../ui-language";
import { QC_OPTION_LIST, QC_OPTION_ROW, QuestionOptionMark } from "../question-option-presentation";
import { DshPicker } from "../dsh/picker";
import { CommitInput } from "./controls";
import { useAppearance } from "./appearance";
import { PreferenceReset } from "./preference-reset";

export function PreferenceRow({ label, hint, children }: { label: string; hint: string; children: ReactNode }) {
	return <div className="ds-preference-row">
		<div><div className="font-medium">{label}</div><p>{hint}</p></div>
		<div>{children}</div>
	</div>;
}

export function ClassroomPreferencesPanel({ appearance, save, openAppearance }: {
	appearance?: AppearanceSettings;
	save: (next: AppearanceSettings) => Promise<boolean>;
	openAppearance: () => void;
}) {
	const t = useUiText();
	const { appearance: resolved } = useAppearance();
	const [saving, setSaving] = useState(false);
	const prefs = appearance?.classroom ?? {};
	async function update(delta: ClassroomPreferences | null) {
		if (saving) return false;
		setSaving(true);
		try { return await save({ ...appearance, classroom: delta ? { ...prefs, ...delta } : undefined }); }
		finally { setSaving(false); }
	}
	const spacing = CLASSROOM_LINE_HEIGHTS.map(n => ({ setting: n, label: n + " ×" }));
	const row = <K extends keyof ClassroomPreferences,>(key: K, label: string, hint: string, fallback: ClassroomPreferences[K],
		options: { label: string; setting: ClassroomPreferences[K] }[]) =>
		<PreferenceRow label={label} hint={hint}>
			<DshPicker testId={"classroom-" + key} label={label} busy={saving}
				options={options.map(({ label, setting }) => ({ label, value: String(setting ?? "inherit") }))}
				value={String(prefs[key] ?? fallback ?? "inherit")} onChange={value => {
					const item = options.find(o => String(o.setting ?? "inherit") === value);
					if (item) void update({ [key]: item.setting });
				}} />
		</PreferenceRow>;
	return <section className="dsh-panel ds-preferences" data-testid="section-classroom" aria-busy={saving}>
		<div className="dsh-line">
			<strong>{t("阅读与作答")}</strong>
			<PreferenceReset name={t("阅读与作答")} page testId="classroom-reset" disabled={saving}
				value={appearance?.classroom} change={next => update(next ?? null)} />
		</div>
		<div className="dsh-card">
			<div className="dsh-line">
				<strong>{t("阅读排版")}</strong>
				<button className="ds-preference-link ml-auto" type="button" onClick={openAppearance} data-testid="classroom-open-appearance">
					{t("调整对话和题目字号")}<ArrowUpRight size={14} aria-hidden />
				</button>
			</div>
			{row("readingLineHeight", t("正文行距"), t("调整课堂消息的行距。"), 1.5, spacing)}
			{row("questionLineHeight", t("题目行距"), t("同时应用到题干和选项。"), undefined,
				[{ label: t("跟随正文"), setting: undefined }, ...spacing])}
			{row("choiceSpacing", t("选项间距"), t("调整选项之间的留白和点击区域。"), "regular", [
				{ label: t("紧凑"), setting: "compact" },
				{ label: t("标准"), setting: "regular" },
				{ label: t("宽松"), setting: "roomy" },
			])}
			{row("cardWidth", t("题卡宽度"), t("大字或长题可选加宽。可用空间取决于窗口和对话宽度。"), undefined, [
				{ label: t("默认"), setting: undefined },
				{ label: t("加宽"), setting: "wide" },
				{ label: t("尽量铺满"), setting: "full" },
			])}
			<div className="ds-classroom-sample" data-testid="classroom-preview" role="group" aria-label={t("预览")}>
				<div className="ds-sample-sizes">
					<span className="mr-auto">{t("预览")}</span>
					<span>{t("Chat")} {resolved.proseFontSize} px</span>
					<span>{t("题目")} {resolved.questionFontSize} px</span>
					<span>{t("Answer")} {prefs.answerFontSize ?? resolved.proseFontSize} px</span>
				</div>
				<div className="ds-sample-page">
					<p className="lh-prose">{t("从 1 开始，每次加 1。")}</p>
					<p className="lh-prose lh-question-text">{t("加了三次后，结果是多少？")}</p>
					<div className={QC_OPTION_LIST} data-testid="classroom-preview-options">
						{["A. 3", "B. 4"].map((option, i) => <div key={option} className={QC_OPTION_ROW}>
							<QuestionOptionMark multiple={false} selected={i === 1} />
							<span className="lh-prose lh-question-text">{option}</span>
						</div>)}
					</div>
					<div className="lh-input ds-sample-answer" data-testid="classroom-preview-answer">B. 1 + 3 = 4</div>
				</div>
			</div>
		</div>
		<div className="dsh-card">
			<strong>{t("作答习惯")}</strong>
			<PreferenceRow label={t("作答字号")} hint={t("阅读思路和作答框共用。留空跟随对话，范围 12–48 px。")}>
				<CommitInput type="number" min={PROSE_FONT_MIN} max={PROSE_FONT_MAX} disabled={saving}
					value={String(prefs.answerFontSize ?? "")} placeholder={String(resolved.proseFontSize)}
					ariaLabel={t("作答字号")} testid="classroom-answerFontSize"
					onCommit={v => update({ answerFontSize: v === "" ? undefined : clampProseFontSize(Number(v)) })}/>
			</PreferenceRow>
			{row("notesLimitRem", t("阅读思路高度"), t("内容较多时在框内滚动，保留更多题目空间。"), 10,
				CLASSROOM_NOTES_LIMITS.map((n, i) => ({ label: [t("较矮"), t("标准"), t("较高")][i]!, setting: n })))}
			{row("answerHeight", t("作答框高度"), t("限制长答案占用的高度。选较矮能多看几行题目。"), undefined, [
				{ label: t("较矮"), setting: "short" },
				{ label: t("标准"), setting: undefined },
				{ label: t("较高"), setting: "tall" },
			])}
			{row("submitShortcut", t("提交按键"), t("使用组合键提交内置题目时，回车用于换行。看到“下一题”后，仍可按回车继续。"), "enter", [
				{ label: "Enter", setting: "enter" },
				{ label: "Ctrl + Enter", setting: "mod-enter" },
			])}
			{row("usageSummary", t("底栏用量"), t("点击底栏用量，随时查看完整统计。"), "full", [
				{ label: t("用量和费用"), setting: "full" },
				{ label: t("仅显示用量"), setting: "context" },
				{ label: t("仅显示图标"), setting: "icon" },
			])}
		</div>
	</section>;
}
