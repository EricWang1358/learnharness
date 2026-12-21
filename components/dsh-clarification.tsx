"use client";

import { useUiText } from "./ui-language";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { DshClarification, DshReply } from "@/src/core";
import { useServerEvent, useServerResync } from "./server-events";
import { VoiceDraftButton } from "./dictation";

export function DshQuestionSlot({ chatId, children }: { chatId: string; children: ReactNode }) {
	const uiText = useUiText();
	const url = "/api/dsh-clarification?chatId=" + encodeURIComponent(chatId);
	const [card, setCard] = useState<DshClarification | null>(null);
	const settled = useRef<string | undefined>(undefined);
	const [offline, setOffline] = useState(false);
	const [revision, setRevision] = useState(0);
	const invalidate = () => setRevision(n => n + 1);
	useServerEvent("chats-changed", invalidate);
	useServerResync(invalidate);
	useEffect(() => {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout>;
		async function refresh() {
			try {
				const res = await fetch(url, { cache: "no-store", signal: controller.signal });
				if (!res.ok) throw Error();
				const next: DshClarification | null = await res.json();
				if (controller.signal.aborted) return;
				// A GET already underway can still return the accepted card.
				if (settled.current === undefined || settled.current !== next?.requestId) {
					settled.current = undefined;
					setCard(previous => previous?.requestId === next?.requestId ? previous : next);
				}
				setOffline(false);
			} catch {
				if (!controller.signal.aborted) {
					setOffline(true);
					timer = setTimeout(refresh, 1500);
				}
			}
		}
		void refresh();
		return () => { controller.abort(); clearTimeout(timer); };
	}, [url, revision]);
	if (card) return <Questions key={card.requestId} card={card} url={url} onAccepted={() => {
		// 204 confirms the server removed exactly this request. New requests
		// still come from the existing event-driven read, never the old ACK.
		settled.current = card.requestId;
		setCard(previous => previous?.requestId === card.requestId ? null : previous);
	}} />;
	if (offline) return <span role="status">{uiText("正在重新连接课堂…")}</span>;
	return children;
}

function Questions({ card, url, onAccepted }: { card: DshClarification; url: string; onAccepted: () => void }) {
	const uiText = useUiText();
	const [answers, setAnswers] = useState<DshReply>(() => card.questions.map(q => ({ id: q.id, selected: [] })));
	const [status, setStatus] = useState<"idle" | "sending" | "failed" | "expired">("idle");
	const busy = status === "sending" || status === "expired";
	const current = useRef(false);
	useLayoutEffect(() => {
		current.current = true;
		return () => { current.current = false; };
	}, []);
	function update(index: number, next: DshReply[number]) {
		setAnswers(current => current.map((a, i) => i === index ? next : a));
	}
	async function submit(skip: boolean) {
		if (busy) return;
		setStatus("sending");
		try {
			const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-LH-Clarification": "1" },
				body: JSON.stringify({ requestId: card.requestId, answers: answers.map(({ id, selected, custom }) => skip
					? { id, selected: [] } : { id, selected, custom: custom?.trim() || undefined }) }) });
			if (!current.current) return;
			if (res.status === 204) onAccepted();
			else if (!res.ok) setStatus(res.status === 409 ? "expired" : "failed");
		} catch { if (current.current) setStatus("failed"); }
	}
	return <section aria-label={uiText("课堂提问")} data-testid="dsh-clarification" className="my-3 space-y-4 rounded-2xl border border-border bg-card p-5 text-foreground">
		{card.questions.map((q, i) => {
			const answer = answers[i]!;
			return <fieldset key={q.id} disabled={busy} className="min-w-0 space-y-2">
				<legend className="mb-2 text-lg font-semibold">{q.question}</legend>
				{q.detail && <p className="whitespace-pre-wrap text-sm text-muted-foreground">{q.detail}</p>}
				{q.options?.map((o, j) => {
					const checked = answer.selected.includes(o.label);
					return <label key={j} className="flex cursor-pointer items-start gap-3 rounded-xl border border-border px-4 py-3 hover:bg-accent">
						<input className="mt-1" type={q.multiSelect ? "checkbox" : "radio"} name={card.requestId + i} checked={checked}
							onChange={() => update(i, q.multiSelect ? { ...answer, selected: checked
								? answer.selected.filter(s => s !== o.label) : [...answer.selected, o.label] } : { id: q.id, selected: [o.label] })} />
						<span>{o.label}{o.description && o.description !== o.label && <small className="block text-muted-foreground">{o.description}</small>}</span>
					</label>;
				})}
				<div className="flex items-center gap-2"><input aria-label={uiText("自行回答")} placeholder={uiText("也可以直接输入你的回答…")} className="min-w-0 flex-1 rounded-xl border border-border bg-background px-4 py-3"
					value={answer.custom ?? ""} maxLength={4096} onChange={event => update(i, { ...answer,
						selected: q.multiSelect ? answer.selected : [], custom: event.target.value })} />
					<VoiceDraftButton disabled={busy} onText={text => setAnswers(current => current.map((a, index) => index === i
						? { ...a, selected: q.multiSelect ? a.selected : [], custom: ((a.custom ?? "") + text).slice(0, 4096) } : a))} />
				</div>
			</fieldset>;
		})}
		<div className="flex items-center justify-end gap-4">
			{status === "failed" && <span role="alert">{uiText("提交失败，请重试。")}</span>}
			{status === "expired" && <span role="status">{uiText("这个问题已结束。")}</span>}
			<button type="button" disabled={busy} className="text-sm text-muted-foreground" onClick={() => void submit(true)}>{uiText("跳过")}</button>
			<button type="button" disabled={busy || answers.some(a => !a.selected.length && !a.custom?.trim())}
				className="rounded-lg bg-primary px-4 py-2 text-primary-foreground disabled:opacity-50"
				onClick={() => void submit(false)}>{status === "sending" ? uiText("已提交…") : uiText("提交回答")}</button>
		</div>
	</section>;
}
