"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, CalendarDays, Check, ListChecks, LoaderCircle, Search, WandSparkles, X } from "lucide-react";
import { retestKey, selectedRetests, type RetestBatch, type RetestDetail, type RetestPage, type RetestReason, type RetestRef, type RetestStatus } from "@/src/core";
import { HostDialog } from "../host-dialog";
import { useUiLanguage, useUiText } from "../ui-language";
import { DshPicker } from "./picker";
import { RetestCard, type RetestDraft } from "./retest-card";
import { RetestAdvisor, type Suggestion } from "./retest-advisor";
import { RetestLaunch, RetestPreview } from "./retest-selection";
import { MobileBeta, MobileExport } from "./retest-mobile";
import { RetestMobileReturn } from "./retest-mobile-return";
import { errorText, useWorkspace, workspaceRequest } from "./workspace";
import { Hint } from "@/components/ui/hint";

const statuses = { pending: "待复测", passed: "已通过", skipped: "已跳过" } satisfies Record<RetestStatus, string>;
const statusTabs = Object.keys(statuses) as RetestStatus[];
const reasons = {
	incorrect: "答错", dontKnow: "不会", surrendered: "看了解答", solvedWithHints: "借助提示",
	retest: "建议复测", skipped: "已跳过", weakEvidence: "选项有提示",
} satisfies Record<RetestReason, string>;
const limit = 30;

export function RetestDialog({ initialSpace, initialGoal, close }: { initialSpace: string; initialGoal?: string; close: () => void }) {
	const t = useUiText();
	const w = useWorkspace()!;
	const [space, setSpace] = useState(initialSpace);
	// A scope change resets the selection and filters, not unsent work.
	// Drafts are isolated by course, exercise and version for this dialog.
	const [drafts] = useState(() => new Map<string, RetestDraft>());
	let pending = 0, unavailable = 0;
	for (const [course, status] of Object.entries(w.retestSync)) {
		if (space && w.state?.courses[course]?.spaceId !== space) continue;
		if (status === "unavailable") unavailable++;
		else if (typeof status === "number") pending += status;
	}
	const [locked, setLocked] = useState(false);
	const [offline, setOffline] = useState(false);
	const [asking, setAsking] = useState(initialGoal !== undefined);
	const [goal, setGoal] = useState(initialGoal ?? "");
	// While the first problem is loading, focus the heading. Otherwise
	// the host picks the only mounted text field and answers become searches.
	const heading = useRef<HTMLHeadingElement>(null);
	return <HostDialog open initialFocusRef={heading} aria-label={t("错题复测")} onClose={() => {
		if (locked) return "blocked";
		close();
		return "closed";
	}} frame={<div className="ds ds-retest settings-dialog-pop" data-testid="dsh-retest-dialog" />} backdropProps={{ className: "ds-shade" }}>
		<header>
			<ListChecks size={20} /><h2 ref={heading} tabIndex={-1}>{t("错题复测")}</h2>
			{!offline && <button type="button" className="ds-button ds-retest-ask" data-testid="retest-ask" aria-expanded={asking}
				disabled={locked} onClick={() => setAsking(!asking)}><WandSparkles size={15} />{t(asking ? "收起选题建议" : "AI 帮我选")}</button>}
			<button type="button" className="ds-link ds-retest-offline" data-testid="retest-offline" aria-pressed={offline}
				disabled={locked} onClick={() => setOffline(!offline)}>{offline && <ArrowLeft size={14} />}{t(offline ? "返回选题" : "离线自测")}</button>
			<DshPicker variant="compact" label={t("复测工作区")} disabled={locked} value={space} onChange={setSpace} options={[
				{ value: "", label: t("全部工作区") },
				...(w.state?.spaces ?? []).map(s => ({ value: s.id, label: s.name, hint: s.root })),
			]} />
			<Hint label={t("关闭")} binding="escape" side="left">
				<button type="button" className="ds-icon" data-testid="retest-close" aria-label={t("关闭")} disabled={locked} onClick={close}><X size={18} /></button>
			</Hint>
		</header>
		{pending > 0 && <small className="px-4 py-2" role="status" data-testid="retest-pending-sync">
			{t("已保存到本机，{count} 条复测记录待同步。课堂会自动重试。").replace("{count}", String(pending))}
		</small>}
		{unavailable > 0 && <small className="ds-error px-4 py-2" role="status" data-testid="retest-unavailable-sync">
			{t("{count} 门课的本机复测记录无法核验。原文件已保留，请先备份并检查记录。").replace("{count}", String(unavailable))}
		</small>}
		<Board key={space} drafts={drafts} space={space || undefined} close={close} locked={locked} setLocked={setLocked} offline={offline}
			asking={asking} goal={goal} setGoal={setGoal} />
	</HostDialog>;
}

type Controls = { space?: string; close: () => void; locked: boolean; setLocked: (locked: boolean) => void };

function Board({ space, drafts, close, locked, setLocked, offline, asking, goal, setGoal }: Controls & {
	drafts: Map<string, RetestDraft>; offline: boolean; asking: boolean; goal: string; setGoal: (value: string) => void;
}) {
	const t = useUiText();
	const language = useUiLanguage();
	const { retestSync, state } = useWorkspace()!;
	const names = new Map(state?.spaces.map(s => [s.id, s.name]));
	const label = ({ course }: RetestRef, title: string) => {
		const source = state?.courses[course]?.spaceId;
		const name = !space && source && names.get(source);
		return name ? name + " · " + title : title;
	};
	const [status, select] = useState<RetestStatus>("pending");
	const [offset, paginate] = useState(0);
	const [query, filter] = useState("");
	const [dates, setDates] = useState(false);
	const dateToggle = useRef<HTMLButtonElement>(null);
	const [from, setFrom] = useState("");
	const [to, setTo] = useState("");
	const [selection, pick] = useState(() => new Set<string>());
	const [order, arrange] = useState<RetestBatch["order"]>("list");
	const [plan, setPlan] = useState<Suggestion>();
	const [returning, setReturning] = useState(false);
	const toggle = (item: RetestRef) => pick(previous => {
		const key = retestKey(item);
		const changed = new Set(previous);
		if (changed.has(key)) changed.delete(key); else changed.add(key);
		return changed;
	});
	const [page, setPage] = useState<RetestPage>();
	const [error, fail] = useState("");
	const [refresh, reload] = useState(0);
	const [current, open] = useState<RetestRef & { title?: string }>();
	const pane = useRef<HTMLDivElement>(null);
	const [focusAnswer, requestFocus] = useState(1);
	const refreshList = useCallback(() => { setPage(undefined); setPlan(undefined); reload(n => n + 1); }, []);
	const move = (position = 0, tab = status, searching = false) => {
		// Pagination retains checked rows. A new filter defines a new set,
		// so a hidden question can never be sent by accident.
		if (searching || tab !== status) { pick(new Set()); setPlan(undefined); }
		select(tab); paginate(position); open(undefined); requestFocus(n => searching ? 0 : n + 1); setPage(undefined); fail("");
	};
	const choose = (item: RetestRef) => {
		requestFocus(n => n + 1);
		open(item);
		// On narrow screens the suggestions and preview share one scroller.
		if (pane.current?.clientHeight) pane.current.querySelector("header")?.scrollIntoView({ block: "start" });
	};
	const suggest = (result?: Suggestion) => {
		setPlan(result);
		if (result?.items.length) {
			pick(new Set(result.items.map(retestKey)));
			open(result.items[0]);
		}
	};
	useEffect(() => {
		let alive = true;
		const timer = window.setTimeout(() => {
			void workspaceRequest<RetestPage>({ action: "retest-list", space, status, query, from, to, offset, limit }).then(result => {
				if (!alive) return;
				if (!result.items.length && offset && offset >= result.total) {
					paginate(Math.max(0, Math.floor((result.total - 1) / limit) * limit));
					return;
				}
				fail("");
				setPage(result);
				pick(previous => previous.size ? new Set(result.selectable.map(retestKey).filter(key => previous.has(key))) : previous);
				// Keep the comparison visible even after a pass removes the
				// current item from this filter. Never advance on a save.
				open(previous => {
					if (!previous) return result.items[0];
					// Explicit refresh can replace the same numbered exercise.
					// Keep the old draft under its original version.
					return result.items.find(row => row.course === previous.course && row.id === previous.id) ?? previous;
				});
			}).catch(e => { if (alive) fail(errorText(e)); });
		}, query ? 180 : 0);
		return () => { alive = false; window.clearTimeout(timer); };
	}, [space, status, query, from, to, offset, refresh]);
	const items = page?.items ?? [];
	const selectable = page?.selectable ?? [];
	const selected = selectedRetests(selectable, selection);
	const all = !!selected.length && selected.length === selectable.length;
	const filtered = !!(query || from || to);
	const active = current && retestKey(current);
	const index = items.findIndex(item => retestKey(item) === active);
	const next = items.slice(index + 1).find(item => retestKey(item) !== active);
	const more = !!page && offset + items.length < page.total;
	const after = next ?? (!more ? items.find(item => retestKey(item) !== active) : undefined);
	const title = current && label(current, current.title ?? items[index]?.title ?? t("推荐原题"));
	const empty = <div className="ds-retest-empty" role="status">
		{!page && !error ? <LoaderCircle className="animate-spin motion-reduce:animate-none" size={22} /> : <>
			<ListChecks size={32} /><h3>{t(error ? "题单暂时无法读取" : filtered ? "试试其他关键词或日期" : status === "pending" ? "暂时没有待复测的题" : "这一栏暂时没有题目。")}</h3>
			{!filtered && status === "pending" && !error && <p>{t("答错、不会或借助提示完成的题会出现在这里。跳过的题单独存放。")}</p>}
			{!offline && !error && <MobileExport space={space} items={[]} locked={locked} />}
		</>}
	</div>;
	return <div className="ds-retest-layout">
		<aside>
			<div className="ds-retest-tabs" role="group" aria-label={t("复测状态")}>
				<span className="ds-tab-pill" aria-hidden="true" style={{ transform: `translate3d(${statusTabs.indexOf(status) * 100}%, 0, 0)` }} />
				{statusTabs.map(s => <button key={s} data-retest-status={s}
					disabled={locked} aria-pressed={status === s} onClick={() => { if (status !== s) move(0, s); }}>
					{t(statuses[s])} <span>{page?.counts[s] ?? "–"}</span>
				</button>)}
			</div>
			<div className="ds-retest-filters"><label className="ds-retest-search"><Search size={15} />
				<input type="search" aria-label={t("搜索题目或课程")} placeholder={t("搜索题目或课程，如 中等 简答")}
					value={query} maxLength={500} disabled={locked} onChange={e => { filter(e.target.value); move(0, status, true); }} />
			</label>
				<Hint label={t("按作答日期筛选")} side="bottom">
					<button ref={dateToggle} className="ds-icon" data-testid="retest-dates" aria-label={t("按作答日期筛选")}
						aria-expanded={dates} disabled={locked} data-active={!!(from || to)} onClick={() => setDates(!dates)}><CalendarDays size={17} /></button>
				</Hint>
			</div>
			{dates && <div className="ds-retest-dates lh-panel-enter">
				<label>{t("开始日期")}<input type="date" data-testid="retest-from" value={from} max={to || undefined} disabled={locked}
					onChange={e => { setFrom(e.target.value); move(0, status, true); }} /></label>
				<label>{t("结束日期")}<input type="date" data-testid="retest-to" value={to} min={from || undefined} disabled={locked}
					onChange={e => { setTo(e.target.value); move(0, status, true); }} /></label>
			</div>}
			{(!offline || from || to) && <div className="ds-retest-bulk">
				{!offline && <label>
					<input type="checkbox" data-testid="retest-all" checked={all} disabled={locked || !selectable.length}
						ref={node => { if (node) node.indeterminate = !all && !!selected.length; }}
						onChange={e => pick(new Set(e.target.checked ? selectable.map(retestKey) : []))} />
					{t("全选搜索结果")} ({selectable.length})
				</label>}
				{!offline && <button type="button" className="ds-link" data-testid="retest-phone-return"
					disabled={locked || !selectable.length} onClick={() => setReturning(true)}>{t("从手机选题")}<MobileBeta /></button>}
				{(from || to) && <button type="button" className="ds-link" disabled={locked} onClick={event => {
					const button = event.currentTarget, toggle = dateToggle.current;
					if (!locked && button.ownerDocument.activeElement === button && toggle?.isConnected && !toggle.disabled) {
						toggle.focus({ preventScroll: true });
					}
					setFrom(""); setTo(""); move(0, status, true);
				}}>{t("清除日期")}</button>}
			</div>}
			<div className="ds-retest-list lh-panel-enter" key={status + offset}>
				{error ? <div className="ds-retest-notice"><p className="ds-error" role="alert">{t(error)}</p>
					<button className="ds-button" onClick={() => { fail(""); refreshList(); }}>{t("重试")}</button></div>
					: !page ? <p role="status">{t("读取中…")}</p> : !items.length ? <p>{t(filtered ? "没有匹配的题目。" : "这一栏暂时没有题目。")}</p>
						: items.map(item => <div className="ds-retest-row" key={retestKey(item)} data-selected={!offline && selection.has(retestKey(item))}>
							{!offline && <label><input type="checkbox" data-retest-select={item.id} aria-label={t("选择题目") + " " + label(item, item.preview)}
								checked={selection.has(retestKey(item))} disabled={locked || item.kind === "plugin"}
								onChange={() => { toggle(item); choose(item); }} /></label>}
							<button data-retest-id={item.id} aria-current={active === retestKey(item)}
							data-state={item.status} disabled={locked} onClick={() => choose(item)}>
							<small>{item.status === "passed" && <Check size={13} />}
								{t(item.last?.outcome === "assisted" ? "借助提示或订正" : item.last?.outcome === "incorrect" ? "仍需复测"
									: item.status === "pending" ? reasons[item.reason] : statuses[item.status])}
								{item.time != null && <time>{new Date(item.time).toLocaleDateString(language === "en" ? "en" : "zh-CN", { month: "short", day: "numeric" })}</time>}
							</small>
							<strong>{item.preview}</strong><span title={label(item, item.title)}>
								{retestSync[item.course] === "unavailable" ? t("本课需检查") + " · "
									: typeof retestSync[item.course] === "number" && retestSync[item.course] ? t("本课待同步") + " · " : ""}
								{label(item, item.title)}
							</span>
						</button></div>)}
			</div>
			{page && (offset > 0 || more) && <div className="ds-row ds-retest-pages">
				<Hint label={t("上一页")} side="top">
					<button className="ds-icon" aria-label={t("上一页")} disabled={!offset || locked} onClick={() => move(offset - limit)}><ArrowLeft size={16} /></button>
				</Hint>
				<small>{offset + 1}–{offset + items.length} / {page.total}</small>
				<Hint label={t("下一页")} side="top">
					<button className="ds-icon" aria-label={t("下一页")} disabled={!more || locked} onClick={() => move(offset + limit)}><ArrowRight size={16} /></button>
				</Hint>
			</div>}
		</aside>
		{!offline ? <section className="ds-retest-main">
			<div className="ds-retest-body" ref={pane}>
				{asking && <RetestAdvisor key={JSON.stringify([status, query, from, to])} filters={{ space, status, query, from, to }} selectable={selectable}
					goal={goal} setGoal={setGoal} plan={plan} suggest={suggest} locked={locked} setLocked={setLocked}
					selection={selection} toggle={toggle} current={active} label={label} preview={choose} refresh={refreshList} />}
				{current ? <>
					<header><span title={title}>{title}</span></header>
					<Detail key={active} item={current} space={space} close={close} drafts={drafts} saved={refreshList}
						locked={locked} setLocked={setLocked} focusAnswer={0} preview={{ selected: selection.has(retestKey(current)), toggle: () => toggle(current) }} />
				</> : empty}
			</div>
			{current && <RetestLaunch space={space} items={selected} order={order} arrange={arrange} clear={() => pick(new Set())}
				close={close} locked={locked} setLocked={setLocked} confirm={!!plan?.items.length} />}
		</section> : current ? <Detail key={active} item={current} space={space} close={close} drafts={drafts}
			locked={locked} setLocked={setLocked} saved={refreshList} focusAnswer={focusAnswer}
			next={after || more ? () => after ? choose(after) : move(offset + limit) : undefined} /> : empty}
		{returning && <RetestMobileReturn items={selectable} space={space} close={() => setReturning(false)}
			onPick={keys => {
				pick(keys);
				setPlan(undefined);
				open(selectable.find(item => keys.has(retestKey(item))));
				setReturning(false);
			}} />}
	</div>;
}

type DetailProps = Controls & {
	preview?: { selected: boolean; toggle: () => void };
	item: RetestRef; drafts: Map<string, RetestDraft>; saved: () => void; next?: () => void; focusAnswer: number;
};
function Detail({ item, space, drafts, saved, preview, ...controls }: DetailProps) {
	const t = useUiText();
	const [detail, show] = useState<RetestDetail>();
	const [error, fail] = useState("");
	const [request, refresh] = useState(0);
	useEffect(() => {
		let alive = true;
		void workspaceRequest<RetestDetail>({ action: "retest-detail", space, course: item.course, id: item.id, questionVersion: item.questionVersion })
			.then(d => { if (alive) show(d); })
			.catch(e => { if (alive) fail(errorText(e)); });
		return () => { alive = false; };
	}, [item.course, item.id, item.questionVersion, space, request]);
	const reload = () => { show(undefined); fail(""); refresh(n => n + 1); saved(); };
	if (!detail) return <div className="ds-retest-empty">
		{error ? <><p role="alert">{t(error)}</p><button className="ds-button" onClick={reload}>{t("重新读取")}</button></>
			: <p role="status">{t("读取中…")}</p>}
	</div>;
	if (preview) return <RetestPreview detail={detail} locked={controls.locked} {...preview} />;
	return <RetestCard key={retestKey(detail)} {...controls} space={space} detail={detail} drafts={drafts} reload={reload}
		commit={result => { show({ ...detail, status: result.status, last: result.last, pendingRetests: result.pendingRetests }); saved(); }} />;
}
