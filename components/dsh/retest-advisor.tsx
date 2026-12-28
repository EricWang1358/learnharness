"use client";

import { useEffect, useRef, useState } from "react";
import { LoaderCircle, PencilLine, WandSparkles } from "lucide-react";
import { retestKey, type RetestCandidate, type RetestRef, type RetestStatus } from "@/src/core";
import { selectedModelUnavailable, useModelSetup } from "../setup-cta";
import { useUiLanguage, useUiText } from "../ui-language";
import { errorText, workspaceRequest } from "./workspace";

export type Suggestion = { scope: string; items: RetestCandidate[] };
type Props = {
	filters: { space?: string; status: RetestStatus; query: string; from: string; to: string };
	selectable: RetestRef[];
	goal: string; setGoal: (text: string) => void;
	plan?: Suggestion; suggest: (plan?: Suggestion) => void;
	locked: boolean; setLocked: (state: boolean) => void;
	selection: Set<string>; toggle: (item: RetestRef) => void;
	label: (item: RetestRef, title: string) => string;
	current?: string; preview: (item: RetestCandidate) => void;
	refresh: () => void;
};

export function RetestAdvisor({ filters, goal, setGoal, selectable, plan, suggest, locked, setLocked, selection, toggle, current, label, preview, refresh }: Props) {
	const t = useUiText();
	const language = useUiLanguage() === "en" ? "en" : "zh";
	const { catalog, zeroKeys } = useModelSetup(false);
	const model = catalog?.slots.strong?.model;
	const blocked = !model || zeroKeys || selectedModelUnavailable(catalog, model.provider + ":" + model.id);
	const running = useRef<AbortController | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, fail] = useState("");
	const tooLong = goal.trim().length > 500;
	const ready = !blocked && selectable.length > 0 && goal.trim() && !tooLong;
	useEffect(() => () => running.current?.abort(), []);
	async function ask() {
		if (!ready || locked || running.current) return;
		const controller = new AbortController();
		running.current = controller;
		setLocked(true);
		setBusy(true);
		fail("");
		suggest(undefined);
		try {
			const result = await workspaceRequest<Suggestion>({
				action: "retest-suggest", ...filters, goal: goal.trim(), language, expected: selectable,
			}, AbortSignal.any([controller.signal, AbortSignal.timeout(95_000)]));
			if (!controller.signal.aborted) suggest(result);
		} catch (e) {
			if (!controller.signal.aborted) fail(e instanceof DOMException && e.name === "TimeoutError"
				? "AI 选题超时，请重试或手动选题。" : errorText(e));
		} finally {
			running.current = null;
			setBusy(false);
			setLocked(false);
		}
	}
	if (plan?.items.length) return <div key="plan" className="ds-retest-advisor lh-panel-enter">
		<div className="ds-retest-advice-title">
			<strong><WandSparkles size={15} />{t("AI 建议 · {count} 题").replace("{count}", String(plan.items.length))}</strong>
			<button type="button" className="ds-link" data-testid="retest-revise" disabled={locked}
				onClick={() => suggest(undefined)}><PencilLine size={14} />{t("调整要求")}</button>
		</div>
		<p data-testid="retest-scope" role="status">{plan.scope}</p>
		<div className="ds-retest-suggestions" aria-label={t("推荐原题")} role="group">
			{plan.items.map(item => <div key={retestKey(item)}>
				<input type="checkbox" aria-label={t("选择题目") + " " + label(item, item.preview)}
					checked={selection.has(retestKey(item))} disabled={locked} onChange={() => toggle(item)} />
				<button type="button" aria-current={current === retestKey(item)} title={label(item, item.preview)}
					onClick={() => preview(item)} disabled={locked}>{label(item, item.preview)}</button>
			</div>)}
		</div>
		<small>{t("点题目预览原题。可取消勾选或补选其他题，按最终勾选开练。")}</small>
	</div>;
	return <div key="form" className="ds-retest-advisor lh-panel-enter">
		<label htmlFor="retest-goal">{t("这次想复习什么？")}</label>
		<textarea id="retest-goal" data-testid="retest-goal" rows={2} value={goal} disabled={locked}
			placeholder={t("最近一周，挑 5 道中等难度的 Agent 简答题，优先练工具调用。")}
			onChange={e => { setGoal(e.target.value); fail(""); if (plan) suggest(undefined); }} />
		<div className="ds-retest-advice-actions">
			<small>{!selectable.length ? t("当前范围内没有可选的题目。") : blocked
				? t(catalog ? "请先在设置中选择可用的主讲模型。" : "正在读取模型设置…")
				: <>{model.id} · {t("仅发送复习要求和 {count} 道题的摘要、题型和日期，不含旧答案。").replace("{count}", String(selectable.length))}
					{!!selection.size && " " + t("有匹配时替换当前勾选。")}</>}</small>
			{busy ? <button type="button" className="ds-button" data-testid="retest-cancel-suggest" onClick={() => running.current?.abort()}>
				<LoaderCircle className="animate-spin motion-reduce:animate-none" size={15} />{t("取消选题")}</button> :
				<button type="button" className="ds-button" data-testid="retest-suggest" disabled={locked || !ready}
					onClick={() => void ask()}><WandSparkles size={15} />{t("AI 选题")}</button>}
		</div>
		{(error || tooLong) && <p className="ds-error" data-testid="retest-suggest-error" role="alert">
			{t(tooLong ? "请用 500 字以内描述想练的题目。" : error)}
			{error === "题单已变化，请刷新后再选题。" && <button type="button" className="ds-link"
				onClick={() => { fail(""); refresh(); }}>{t("重新读取")}</button>}
		</p>}
		{plan && <p data-testid="retest-scope" role="status">{plan.scope} {t("未更改你的选择。")}</p>}
	</div>;
}
