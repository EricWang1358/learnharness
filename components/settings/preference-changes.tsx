"use client";

import { ArrowRight } from "lucide-react";
import {
	DISCLOSURES, DISCLOSURE_KINDS, DSH_CLIP_SECONDS, FACTORY_SETTINGS,
	type AppearanceSettings, type DictationControls, type TeachingPreference, type TeachingPreferences,
} from "@/src/core";
import { useUiText } from "../ui-language";
import { TEACHING_COPY, type ChoiceCopy } from "./teaching-options";

type Change = { label: string; from: string; to: string };

export function PreferenceChanges({ changes }: { changes: Change[] }) {
	const t = useUiText();
	return <dl className="ds-preference-changes">{changes.map(({ label, from, to }) => <div className="dsh-line" key={label}>
		<dt>{t(label)}</dt>
		<dd>{from === to ? <>{t(from)}<span>({t("默认")})</span></> : <>
			<span>{t(from)}</span><ArrowRight size={13} aria-hidden /><span className="sr-only">{t("改为")}</span>{t(to)}
		</>}</dd>
	</div>)}</dl>;
}

/** Only named preference values can be shown here. Never enumerate a
 * settings section: it can contain credentials or local paths. */
export function resetPreviews(appearance: AppearanceSettings = {}, voice: DictationControls = {}, teaching: TeachingPreferences = {}) {
	const defaults = FACTORY_SETTINGS.appearance;
	const classroom = appearance.classroom ?? {};
	const toggle = (on: boolean) => on ? "Enabled" : "Disabled";
	const group = () => {
		const rows: Change[] = [];
		const add = <T,>(label: string, value: T | undefined, to: string, format: (v: T) => string) => {
			if (value !== undefined) rows.push({ label, from: format(value), to });
		};
		return { add, rows };
	};
	const audio = group();
	audio.add("自动停止录音", voice.clipSeconds, DSH_CLIP_SECONDS + " s", n => n + " s");
	audio.add("录音计时", voice.clock, "已录时长", v => v === "remaining" ? "剩余时长" : "已录时长");
	audio.add("追加语音时", voice.separator, "空一格", v => ({ space: "空一格", newline: "另起一行", none: "紧接原文" })[v]);
	audio.add("底栏语音按钮", voice.toolbar, "图标和来源", v => ({ compact: "图标和来源", labeled: "宽屏显示文字", minimal: "隐藏设置图标" })[v]);
	audio.add("在阅读思路旁显示麦克风", voice.readingMic, toggle(true), toggle);
	const reading = group();
	reading.add("正文行距", classroom.readingLineHeight, "1.5 ×", n => n + " ×");
	reading.add("题目行距", classroom.questionLineHeight, "跟随正文", n => n + " ×");
	reading.add("选项间距", classroom.choiceSpacing, "标准", v => ({ compact: "紧凑", regular: "标准", roomy: "宽松" })[v]);
	reading.add("题卡宽度", classroom.cardWidth, "默认", v => v === "full" ? "尽量铺满" : "加宽");
	reading.add("作答字号", classroom.answerFontSize, "跟随正文", n => n + " px");
	reading.add("阅读思路高度", classroom.notesLimitRem, "标准", v => ({ 6: "较矮", 10: "标准", 16: "较高" })[v]);
	reading.add("作答框高度", classroom.answerHeight, "标准", v => v === "short" ? "较矮" : "较高");
	reading.add("提交按键", classroom.submitShortcut, "Enter", v => v === "mod-enter" ? "Ctrl + Enter" : "Enter");
	reading.add("底栏用量", classroom.usageSummary, "用量和费用", v => ({ full: "用量和费用", context: "仅显示用量", icon: "仅显示图标" })[v]);
	const lesson = group();
	for (const key of Object.keys(TEACHING_COPY) as TeachingPreference[]) {
		const copy = TEACHING_COPY[key];
		const names: Record<string, ChoiceCopy> = copy.choices;
		const chosen = teaching[key];
		if (chosen && Object.hasOwn(names, chosen)) lesson.add(copy.label, chosen, "自动", v => names[v]![0]);
	}
	const size = group();
	size.add("Reading font size", appearance.proseFontSize, defaults.proseFontSize + " px", n => n + " px");
	size.add("Question font size", appearance.questionFontSize, "跟随正文", n => n + " px");
	const layout = group();
	layout.add("Transcript width", appearance.transcriptMaxWidth, "Full", n => n + " rem");
	layout.add("Adapt question layout", appearance.adaptiveQuestions, toggle(defaults.adaptiveQuestions), toggle);
	layout.add("Compact session list", appearance.compactSessionList, toggle(defaults.compactSessionList), toggle);
	layout.add("Session names in serif", appearance.sessionNameSerif, toggle(defaults.sessionNameSerif), toggle);
	layout.add("Code ligatures", appearance.codeLigatures, toggle(defaults.codeLigatures), toggle);
	const expanded = group();
	for (const kind of DISCLOSURE_KINDS) {
		expanded.add(DISCLOSURES[kind].label, appearance.expandByDefault?.[kind], toggle(defaults.expandByDefault[kind]), toggle);
	}
	return {
		voice: audio.rows, classroom: reading.rows, teaching: lesson.rows,
		size: size.rows, layout: layout.rows, expanded: expanded.rows,
	};
}
