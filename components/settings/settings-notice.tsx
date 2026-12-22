"use client";

import { useLayoutEffect, useState } from "react";
import { Mic, AudioLines, TriangleAlert, X } from "lucide-react";
import { CopyTextButton, safeDiagnosticText } from "../dsh/diagnostic-copy";
import { useDictationLanguage } from "../dictation-preference";
import { useDictationActivity } from "../dictation-state";
import { useUiText } from "../ui-language";
import { Hint } from "@/components/ui/hint";

export type SettingsIssue =
	| { kind: "http"; message: string; status: number }
	| { kind: "unconfirmed"; message: string; section: string }
	| { kind: "warning"; message: string };

/** The header is outside the long panel's scroll area. Keep the field that
 * initiated the change in view when the available height shrinks. */
function useKeepFieldVisible(visible = true) {
	useLayoutEffect(() => {
		if (!visible) return;
		const el = document.activeElement;
		if (el?.closest("[data-testid=settings-content]")) el.scrollIntoView?.({ block: "nearest" });
	}, [visible]);
}

export function VoiceActivityNotice() {
	const phase = useDictationActivity();
	const t = useUiText();
	useKeepFieldVisible(!!phase);
	if (!phase) return null;
	const recording = phase === "recording" || phase === "trial";
	return <div role="status" data-testid="voice-active-status" data-phase={phase} className="ds-settings-notice ds-voice-activity">
		{recording ? <Mic size={15} aria-hidden /> : <AudioLines size={15} aria-hidden />}
		{phase === "trial" ? t("正在试录，结束后可更改语音设置。")
			: phase === "recording" ? t("正在录音，语音设置暂时锁定。关闭设置可返回录音处。")
			: phase === "connecting" ? t("正在准备录音，语音设置暂时锁定。")
			: t("正在转写，完成后可更改语音设置。")}
	</div>;
}

export function SettingsNotice({ issue, dismiss }: { issue: SettingsIssue; dismiss: () => void }) {
	const t = useUiText();
	useKeepFieldVisible();
	const heading = issue.kind === "warning" ? t("Settings saved")
		: issue.kind === "unconfirmed" ? t("未能确认保存。请重新打开设置，核对刚才的更改。")
			: t("未能保存，请重试。") + " · HTTP " + issue.status;
	// A transport exception can contain a local path or provider URL. For
	// an unconfirmed response only the section name is useful for support.
	const detail = issue.kind === "unconfirmed" ? issue.section
		: safeDiagnosticText(issue.kind === "warning" ? t(issue.message) : issue.message);
	return <div className="ds-settings-notice" data-testid="settings-error">
		<TriangleAlert size={16} aria-hidden />
		<div role="alert">
			<strong>{heading}</strong>
			<div className="ds-settings-detail" tabIndex={0}>{detail}</div>
		</div>
		<CopyTextButton text={heading + "\n" + detail} />
		<Hint label={t("关闭提示")}>
			<button type="button" className="ds-dismiss" onClick={dismiss} aria-label={t("关闭提示")}>
				<X size={15} aria-hidden />
			</button>
		</Hint>
	</div>;
}

/** Read the saved service selection again. Never replay a failed write,
 * request microphone access or start recording as part of recovery. */
export function VoiceSettingsNotice() {
	const pref = useDictationLanguage();
	const t = useUiText();
	const [reading, setReading] = useState(false);
	if (!pref.error) return null;
	return <div className="ds-settings-notice" data-testid="voice-settings-error">
		<TriangleAlert size={16} aria-hidden />
		<div role="alert">{t("未能同步语音设置，请重试。")}</div>
		<button type="button" disabled={reading || pref.saving} className="dsh-button" onClick={async () => {
			setReading(true);
			try { await pref.load(true); } catch { /* the store retains its error */ }
			finally { setReading(false); }
		}}>{t("重新读取设置")}</button>
	</div>;
}
