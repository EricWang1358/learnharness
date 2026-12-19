"use client";

import { useUiText } from "../ui-language";
import { useEffect, useId, useRef, useState } from "react";
import { DictationBar, useDictation } from "@/components/dictation";

/** Capture stays on the learning side. Give a transcript only to the DSH
 * editor selected before recording started, without sending a message. */
export function NativeDictation({ close }: { close: () => void }) {
	const uiText = useUiText();
	// Empty text is an edit within the recovery form, not a dismissal.
	const [draft, setDraft] = useState<string | null>(null);
	const [problem, setProblem] = useState("");
	const [busy, setBusy] = useState(false);
	const pending = useRef(false);
	const current = useRef(0);
	const statusId = useId();
	useEffect(() => () => { current.current++; }, []);
	const mic = useDictation({ destination: "explicit", append: setDraft });
	async function start(text?: string) {
		if (pending.current || mic.active || (text !== undefined && !text.trim())) return;
		pending.current = true;
		const attempt = ++current.current;
		setBusy(true);
		setProblem("");
		mic.clearError();
		try {
			const ticket = await window.lh?.pinDshDictation?.().catch(() => false);
			if (attempt !== current.current) return;
			if (typeof ticket !== "string" || !ticket) {
				setProblem(uiText("请先打开可输入的 DSH 对话"));
				return;
			}
			const append = async (value: string) => {
				if (attempt !== current.current) return;
				const ok = await window.lh?.appendDshDictation?.(ticket, value).catch(() => false);
				if (attempt !== current.current) return;
				setDraft(ok ? null : value);
				setProblem(ok ? "" : uiText("原对话已切换或不可输入，转写已保留"));
			};
			if (text === undefined) mic.toggleFor({ id: "native", append });
			else await append(text);
		} finally {
			if (attempt === current.current) {
				pending.current = false;
				setBusy(false);
			}
		}
	}
	function discard() {
		if (pending.current) return;
		setDraft(null);
		setProblem("");
	}
	const recovering = draft !== null;
	return <div className="ds-native-voice" data-testid="dsh-native-voice" data-recovering={recovering || undefined}>
		{recovering ? <div className="ds-native-voice-draft">
			<input value={draft} onChange={e => setDraft(e.target.value)} aria-label={uiText("未插入的语音草稿")}
				aria-describedby={statusId} title={problem} disabled={busy} />
			<button type="button" disabled={busy || !draft.trim()} onClick={() => void start(draft)}>{uiText("填入当前对话")}</button>
			<button type="button" disabled={busy} onClick={discard}>{uiText("取消")}</button>
		</div> : <DictationBar disabled={busy} beforeSettings={close} dictation={{
			...mic, toggle: mic.active ? mic.stop : () => void start(), error: problem || mic.error,
		}} />}
		<span id={statusId} className={recovering ? "ds-native-voice-feedback" : "sr-only"} role="status" aria-atomic="true">
			{recovering ? (busy ? uiText("处理中…") : problem) : ""}
		</span>
	</div>;
}
