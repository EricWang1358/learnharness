"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, Check, LoaderCircle, Plus, Smartphone } from "lucide-react";
import type { RetestBatch, RetestDetail, RetestRef } from "@/src/core";
import { HostMarkdown } from "../host-markdown";
import { selectedModelUnavailable, useModelSetup } from "../setup-cta";
import { SessionStarter } from "../start-session";
import { useUiText } from "../ui-language";
import { retestProblem } from "./retest-problem";
import { RetestMobile } from "./retest-mobile";
import { DshPicker } from "./picker";
import { errorText, useWorkspace } from "./workspace";

export function RetestPreview({ detail, selected, toggle, locked }: {
	detail: RetestDetail; selected: boolean; toggle: () => void; locked: boolean;
}) {
	const t = useUiText();
	const problem = retestProblem(detail);
	return <div className="ds-retest-scroll" data-testid="retest-preview">
		<div className="ds-retest-mode">
			<span>{t("原题预览")}</span>
			{detail.kind === "plugin" ? <small>{t("插件题仅支持预览，无法加入练习。")}</small> :
				<button type="button" className="ds-link" aria-pressed={selected} onClick={toggle} disabled={locked}>
					{selected ? <Check size={15} /> : <Plus size={15} />}{t(selected ? "已选此题" : "选中此题")}
				</button>}
		</div>
		{detail.context && <div className="ds-retest-context"><HostMarkdown text={detail.context} passiveLinks /></div>}
		<div className="lh-question-text ds-retest-question"><HostMarkdown text={problem.prompt} passiveLinks /></div>
		{problem.choices.length > 0 && <ol className="ds-retest-choices lh-question-text">
			{problem.choices.map((label, i) => <li key={i}><HostMarkdown text={label} passiveLinks /></li>)}
		</ol>}
		{problem.after && <div className="lh-question-text ds-retest-question"><HostMarkdown text={problem.after} passiveLinks /></div>}
	</div>;
}

export function RetestLaunch({ space, items, order, arrange, clear, locked, setLocked, close, confirm }: {
	order: RetestBatch["order"]; arrange: (order: RetestBatch["order"]) => void;
	space?: string; items: RetestRef[]; clear: () => void; locked: boolean; confirm: boolean;
	setLocked: (state: boolean) => void; close: () => void;
}) {
	const t = useUiText();
	const w = useWorkspace()!;
	const router = useRouter();
	const [starter] = useState(() => new SessionStarter());
	const running = useRef<AbortController | null>(null);
	const [starting, setStarting] = useState(false);
	const [mobile, setMobile] = useState(false);
	const [error, fail] = useState("");
	const { catalog, zeroKeys } = useModelSetup(false);
	const model = catalog?.slots.strong?.model;
	const blocked = !model || zeroKeys || selectedModelUnavailable(catalog, model.provider + ":" + model.id);
	const sorting = order === "ai" && items.length > 1;
	const count = t("共 {count} 题").replace("{count}", String(items.length));
	useEffect(() => () => running.current?.abort(), []);
	async function start() {
		if (locked || running.current || blocked || !items.length) return;
		const controller = new AbortController();
		running.current = controller;
		setStarting(true);
		fail("");
		setLocked(true);
		try {
			const target = await starter.start({
				title: t("错题复测") + " · " + count, kind: "practice", workspace: { mode: "learn", space: space ?? null },
				openingText: t("请按题单逐题考我，共 {count} 题。每题用原题，等我作答后批改并讲解。我可以继续追问，点下一题再继续。")
					.replace("{count}", String(items.length)),
				retestBatch: { order, items },
			}, fetch, JSON.stringify(catalog?.slots.strong), [], controller.signal);
			if (controller.signal.aborted) return;
			w.show();
			close();
			router.push(target);
		} catch (e) {
			if (!controller.signal.aborted) fail(errorText(e));
		} finally {
			if (running.current === controller) { running.current = null; setStarting(false); setLocked(false); }
		}
	}
	return <footer className="ds-retest-launch">
		<div className="ds-retest-info" role="status">
			{error ? <p className="ds-error">{t(error)}</p> : blocked ?
				<p>{t(catalog ? "请先在设置中选择可用的主讲模型。" : "正在读取模型设置…")}</p> :
				<p>{t("AI 逐题批改，可继续追问。独立答对后移入「已通过」。")}</p>}
			{!blocked && <small title={model.provider + " · " + model.id}>{model.id} · {t(sorting
				? "AI 排序会将题目摘要发给主讲，额外请求一次。" : "按列表顺序逐题发送给主讲。")}</small>}
		</div>
		<div className="ds-retest-count">
			<strong data-testid="retest-selected" aria-live="polite">{t("已选 {count} 题").replace("{count}", String(items.length))}</strong>
			<button type="button" className="ds-link" data-testid="retest-clear" disabled={!items.length || locked}
				onClick={() => { clear(); fail(""); }}>{t("清空选择")}</button>
			<button type="button" className="ds-link" data-testid="retest-mobile" disabled={!items.length || locked}
				aria-haspopup="dialog" onClick={() => setMobile(true)}><Smartphone size={14} />{t("带到手机")}</button>
		</div>
		<DshPicker label={t("练习顺序")} testId="retest-order" optionPrefix="retest-order-" side="up"
			className="ds-retest-order" value={order} disabled={locked}
			options={[{ value: "list", label: t("列表顺序") }, { value: "ai", label: t("AI 排序") }]}
			onChange={value => { arrange(value === "ai" ? "ai" : "list"); fail(""); }} />
		{starting && sorting ? <button type="button" className="ds-button" onClick={() => running.current?.abort()}>
			<LoaderCircle className="animate-spin" size={15} />{t("取消排序")}
		</button> :
			<button type="button" className="ds-button primary" data-testid="retest-start" disabled={locked || !items.length || blocked}
				onClick={() => void start()}>{t(confirm ? "确认并开练" : "开始练习")}{starting ? <LoaderCircle className="animate-spin" size={15} /> : <ArrowRight size={15} />}</button>}
		{mobile && <RetestMobile space={space} items={items} close={() => setMobile(false)} />}
	</footer>;
}
