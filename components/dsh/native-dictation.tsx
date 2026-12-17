"use client";

import { useUiText } from "../ui-language";
import { useEffect, useRef, useState } from "react";
import { DictationBar, useDictation } from "@/components/dictation";

/** Capture stays on the learning side. Give a transcript only to the DSH
 * editor selected before recording started, without sending a message. */
export function NativeDictation({ close }: { close: () => void }) {
	const uiText = useUiText();
	const [draft, setDraft] = useState("");
	const [problem, setProblem] = useState("");
	const [busy, setBusy] = useState(false);
	const current = useRef(0);
	useEffect(() => () => { current.current++; }, []);
	const mic = useDictation({ destination: "explicit", append: setDraft });
	async function start(text?: string) {
		if (busy || mic.active) return;
		const attempt = ++current.current;
		setBusy(true);
		setProblem("");
		mic.clearError();
		const ticket = await window.lh?.pinDshDictation?.().catch(() => false);
		if (attempt !== current.current) return;
		if (typeof ticket !== "string" || !ticket) {
			setBusy(false);
			setProblem(uiText("请先打开可输入的 DSH 对话"));
			return;
		}
		const append = async (value: string) => {
			if (attempt !== current.current) return;
			const ok = await window.lh?.appendDshDictation?.(ticket, value).catch(() => false);
			if (attempt !== current.current) return;
			setDraft(ok ? "" : value);
			setProblem(ok ? "" : uiText("原对话已切换或不可输入，转写已保留"));
		};
		if (text) await append(text);
		else mic.toggleFor({ id: "native", append });
		if (attempt === current.current) setBusy(false);
	}
	return <div className="ds-native-voice" data-testid="dsh-native-voice">
		{draft ? <>
			<input value={draft} onChange={e => setDraft(e.target.value)} aria-label={uiText("未插入的语音草稿")} title={problem} disabled={busy} />
			<button type="button" disabled={busy || !draft.trim()} onClick={() => void start(draft)}>{uiText("填入当前对话")}</button>
			<button type="button" disabled={busy} onClick={() => { setDraft(""); setProblem(""); }}>{uiText("取消")}</button>
			<span className="sr-only" role="status">{problem}</span>
		</> : <DictationBar disabled={busy} beforeSettings={close} dictation={{
			...mic, toggle: mic.active ? mic.stop : () => void start(), error: problem || mic.error,
		}} />}
	</div>;
}
