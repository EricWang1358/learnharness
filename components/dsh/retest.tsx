"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, ListChecks, LoaderCircle, Search, X } from "lucide-react";
import type { RetestDetail, RetestItem, RetestPage, RetestReason, RetestStatus } from "@/src/core";
import { HostDialog } from "../host-dialog";
import { useUiLanguage, useUiText } from "../ui-language";
import { DshPicker } from "./picker";
import { RetestCard, type RetestDraft } from "./retest-card";
import { errorText, useWorkspace, workspaceRequest } from "./workspace";

const statuses = { pending: "待复测", passed: "已通过", skipped: "已跳过" } satisfies Record<RetestStatus, string>;
const reasons = {
	incorrect: "答错", dontKnow: "不会", surrendered: "看了解答", solvedWithHints: "借助提示",
	retest: "建议复测", skipped: "已跳过", weakEvidence: "选项有提示",
} satisfies Record<RetestReason, string>;
const limit = 30;

export function RetestDialog({ initialSpace, close }: { initialSpace: string; close: () => void }) {
	const t = useUiText();
	const w = useWorkspace()!;
	const [space, setSpace] = useState(initialSpace);
	const [locked, setLocked] = useState(false);
	// While the first problem is loading, focus the heading. Otherwise
	// the host picks the only mounted text field and answers become searches.
	const heading = useRef<HTMLHeadingElement>(null);
	return <HostDialog open initialFocusRef={heading} aria-label={t("错题复测")} onClose={() => {
		if (locked) return "blocked";
		close();
		return "closed";
	}} frame={<div className="ds ds-retest" data-testid="dsh-retest-dialog" />} backdropProps={{ className: "ds-shade" }}>
		<header>
			<ListChecks size={20} /><h2 ref={heading} tabIndex={-1}>{t("错题复测")}</h2>
			<DshPicker variant="compact" label={t("复测工作区")} disabled={locked} value={space} onChange={setSpace} options={[
				{ value: "", label: t("全部工作区") },
				...(w.state?.spaces ?? []).map(s => ({ value: s.id, label: s.name, hint: s.root })),
			]} />
			<button type="button" className="ds-icon" data-testid="retest-close" aria-label={t("关闭")} disabled={locked} onClick={close}><X size={18} /></button>
		</header>
		<Board key={space} space={space || undefined} close={close} locked={locked} setLocked={setLocked} />
	</HostDialog>;
}

type Controls = { space?: string; close: () => void; locked: boolean; setLocked: (locked: boolean) => void };

function Board({ space, close, locked, setLocked }: Controls) {
	const t = useUiText();
	const language = useUiLanguage();
	const [status, select] = useState<RetestStatus>("pending");
	const [offset, paginate] = useState(0);
	const [query, filter] = useState("");
	const [page, setPage] = useState<RetestPage>();
	const [error, fail] = useState("");
	const [refresh, reload] = useState(0);
	const [current, open] = useState<RetestItem>();
	const [focusAnswer, requestFocus] = useState(1);
	const [drafts] = useState(() => new Map<string, RetestDraft>());
	const refreshList = useCallback(() => { setPage(undefined); reload(n => n + 1); }, []);
	const move = (position = 0, tab = status, searching = false) => {
		select(tab); paginate(position); open(undefined); requestFocus(n => searching ? 0 : n + 1); setPage(undefined); fail("");
	};
	const choose = (item: RetestItem) => { requestFocus(n => n + 1); open(item); };
	useEffect(() => {
		let alive = true;
		const timer = window.setTimeout(() => {
			void workspaceRequest<RetestPage>({ action: "retest-list", space, status, query, offset, limit }).then(result => {
				if (!alive) return;
				if (!result.items.length && offset && offset >= result.total) {
					paginate(Math.max(0, Math.floor((result.total - 1) / limit) * limit));
					return;
				}
				fail("");
				setPage(result);
				// Keep the comparison visible even after a pass removes the
				// current item from this filter. Never advance on a save.
				open(previous => previous ?? result.items[0]);
			}).catch(e => { if (alive) fail(errorText(e)); });
		}, query ? 180 : 0);
		return () => { alive = false; window.clearTimeout(timer); };
	}, [space, status, query, offset, refresh]);
	const items = page?.items ?? [];
	const index = items.findIndex(item => item.id === current?.id);
	const next = items.slice(index + 1).find(item => item.id !== current?.id);
	const more = !!page && offset + items.length < page.total;
	const after = next ?? (!more ? items.find(item => item.id !== current?.id) : undefined);
	return <div className="ds-retest-layout">
		<aside>
			<div className="ds-retest-tabs" role="group" aria-label={t("复测状态")}>
				{(Object.keys(statuses) as RetestStatus[]).map(s => <button key={s} data-retest-status={s}
					disabled={locked} aria-pressed={status === s} onClick={() => { if (status !== s) move(0, s); }}>
					{t(statuses[s])} <span>{page?.counts[s] ?? "–"}</span>
				</button>)}
			</div>
			<label className="ds-retest-search"><Search size={15} />
				<input type="search" aria-label={t("搜索题目或课程")} placeholder={t("搜索题目或课程")}
					value={query} maxLength={500} disabled={locked} onChange={e => { filter(e.target.value); move(0, status, true); }} />
			</label>
			<div className="ds-retest-list" key={status + offset}>
				{error ? <div className="ds-retest-notice"><p className="ds-error" role="alert">{t(error)}</p>
					<button className="ds-button" onClick={() => { fail(""); refreshList(); }}>{t("重试")}</button></div>
					: !page ? <p role="status">{t("读取中…")}</p> : !items.length ? <p>{t(query ? "没有匹配的题目。" : "这一栏暂时没有题目。")}</p>
						: items.map(item => <button key={item.id} data-retest-id={item.id} aria-current={current?.id === item.id}
							data-state={item.status} disabled={locked} onClick={() => choose(item)}>
							<small>{item.status === "passed" && <Check size={13} />}
								{t(item.last?.outcome === "assisted" ? "借助提示或订正" : item.last?.outcome === "incorrect" ? "仍需复测"
									: item.status === "pending" ? reasons[item.reason] : statuses[item.status])}
								{item.time != null && <time>{new Date(item.time).toLocaleDateString(language === "en" ? "en" : "zh-CN", { month: "short", day: "numeric" })}</time>}
							</small>
							<strong>{item.preview}</strong><span title={item.title}>{item.title}</span>
						</button>)}
			</div>
			{page && (offset > 0 || more) && <div className="ds-row ds-retest-pages">
				<button className="ds-icon" aria-label={t("上一页")} disabled={!offset || locked} onClick={() => move(offset - limit)}><ArrowLeft size={16} /></button>
				<small>{offset + 1}–{offset + items.length} / {page.total}</small>
				<button className="ds-icon" aria-label={t("下一页")} disabled={!more || locked} onClick={() => move(offset + limit)}><ArrowRight size={16} /></button>
			</div>}
		</aside>
		{current ? <Detail key={current.id} item={current} space={space} close={close} drafts={drafts}
			locked={locked} setLocked={setLocked} saved={refreshList} focusAnswer={focusAnswer}
			next={after || more ? () => after ? choose(after) : move(offset + limit) : undefined} />
			: <div className="ds-retest-empty" role="status">
				{!page && !error ? <LoaderCircle className="animate-spin" size={22} /> : <>
					<ListChecks size={32} /><h3>{t(error ? "题单暂时无法读取" : query ? "试试其他关键词" : status === "pending" ? "暂时没有待复测的题" : "这一栏暂时没有题目。")}</h3>
					{!query && status === "pending" && !error && <p>{t("答错、不会或借助提示完成的题会出现在这里。跳过的题单独存放。")}</p>}
				</>}
			</div>}
	</div>;
}

type DetailProps = Controls & {
	item: RetestItem; drafts: Map<string, RetestDraft>; saved: () => void; next?: () => void; focusAnswer: number;
};
function Detail({ item, space, drafts, saved, ...controls }: DetailProps) {
	const t = useUiText();
	const [detail, show] = useState<RetestDetail>();
	const [error, fail] = useState("");
	const [request, refresh] = useState(0);
	useEffect(() => {
		let alive = true;
		void workspaceRequest<RetestDetail>({ action: "retest-detail", space, course: item.course, id: item.id })
			.then(d => { if (alive) show(d); })
			.catch(e => { if (alive) fail(errorText(e)); });
		return () => { alive = false; };
	}, [item.course, item.id, space, request]);
	const reload = () => { show(undefined); fail(""); refresh(n => n + 1); saved(); };
	if (!detail) return <div className="ds-retest-empty">
		{error ? <><p role="alert">{t(error)}</p><button className="ds-button" onClick={reload}>{t("重新读取")}</button></>
			: <p role="status">{t("读取中…")}</p>}
	</div>;
	return <RetestCard {...controls} space={space} detail={detail} drafts={drafts} reload={reload}
		commit={result => { show({ ...detail, status: result.status, last: result.last }); saved(); }} />;
}
