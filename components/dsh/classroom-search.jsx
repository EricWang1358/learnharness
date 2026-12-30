"use client";
import React, { useEffect, useRef, useState } from "react";
import { BookOpen, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";

// Keep matching literal (C++, a[0], etc.) and render all learner text as text.
function Highlight({ text, query }) {
	const words = query.normalize().split(/\s+/u).sort((a, b) => b.length - a.length);
	const pattern = new RegExp("(" + words.map(w => w.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, "\\$&")).join("|") + ")", "iu");
	return text.split(pattern).map((s, i) => i % 2 ? <mark key={i}>{s}</mark> : s);
}

// Group adjacent hits only. Preserve time order, distinguish same-named
// courses, and keep the course visible when a page starts mid-conversation.
function groupResults(items, english) {
	const groups = [];
	const locale = english ? "en" : "zh-CN";
	for (const item of items) {
		const date = item.time && new Date(item.time);
		const day = date && Number.isFinite(+date) ? date.toLocaleDateString(locale, {
			year: "numeric", month: "short", day: "numeric",
		}) : "";
		const last = groups.at(-1);
		if (item.group && last?.id === item.group && last.day === day && last.channel === item.channel && last.space === item.space) {
			last.items.push(item);
		} else {
			groups.push({ id: item.group, title: item.title, space: item.space, channel: item.channel, day, items: [item] });
		}
	}
	return groups;
}

function Results({ query, kind, load, open, disabled, english, spaceName }) {
	// Keep just the current boundary. Both adjacent pages can be read from
	// this response, without storing earlier result lists or cursor trails.
	const [position, setPosition] = useState({ page: 0 });
	const { page, cursor } = position;
	const [focus, setFocus] = useState();
	const [results, setResults] = useState();
	const [expanded, setExpanded] = useState();
	const call = useRef(load);
	useEffect(() => { call.current = load; }, [load]);
	useEffect(() => {
		const controller = new AbortController();
		const { signal } = controller;
		const timer = setTimeout(async () => {
			try {
				const data = await call.current({ action: "classroom-search", query, kind, ...(cursor ? { cursor } : { page }) }, signal);
				if (!signal.aborted) setResults(Array.isArray(data?.items) ? data : { failed: true });
			} catch { if (!signal.aborted) setResults({ failed: true }); }
		}, cursor || page ? 0 : 240);
		return () => { clearTimeout(timer); controller.abort(); };
	}, [query, kind, position]);
	useEffect(() => {
		if (!focus) return;
		const controller = new AbortController();
		const { signal } = controller;
		(async () => {
			try {
				const data = await call.current({ action: "classroom-search", query, kind, focus }, signal);
				if (!signal.aborted) setExpanded(data?.detail ?? { missing: true });
			} catch { if (!signal.aborted) setExpanded({ failed: true }); }
		})();
		return () => controller.abort();
	}, [query, kind, focus]);
	const t = (zh, en) => english ? en : zh;
	const label = row => ({ question: t("题目", "Question"), answer: t("回答", "Answer"), feedback: t("批改", "Feedback"),
		side: t("追问", "Follow-up") })[row.tag] || (row.who === "user" ? t("我", "Me") : t("老师", "Teacher"));
	function reset(page, cursor) {
		setFocus(undefined);
		setExpanded(undefined);
		setResults(undefined);
		setPosition({ page, cursor });
	}
	const pageCount = results?.total ? Math.ceil(results.total / 10) : null;
	return <section className="lh-find" aria-label={t("课堂内容", "Lesson content")}>
		<div className="lh-find-heading">
			<strong>{t("课堂内容", "Lesson content")}</strong>
			<span aria-live="polite">{!results ? t("正在查找…", "Searching…") : results.failed ? t("暂时无法读取课堂记录", "Lesson records unavailable")
				: results.changed ? t("课堂记录已更新，请从第一页重新查找。", "Lesson records changed. Search again from the first page.")
				: t("找到 " + results.total + " 条", results.total + " results")}</span>
			{(results?.failed || results?.changed) && <button type="button" disabled={disabled} onClick={() => reset(0)}>
				{results.failed ? t("重试", "Retry") : t("重新搜索", "Search again")}
			</button>}
			{!results?.failed && !results?.changed && (page > 0 || results?.more) && <div className="lh-find-pages">
				<button type="button" aria-label={t("上一页", "Previous")} title={t("上一页", "Previous")} disabled={!results || !page || disabled}
					onClick={() => reset(page - 1, results.previousCursor)}><ChevronLeft aria-hidden="true" size={16}/><b>{t("上一页", "Previous")}</b></button>
				<div aria-live="polite"><span>{page + 1}</span>{pageCount && <em> / {pageCount}</em>}</div>
				<button type="button" aria-label={t("下一页", "Next")} title={t("下一页", "Next")} disabled={!results?.more || disabled}
					onClick={() => reset(page + 1, results.nextCursor)}><b>{t("下一页", "Next")}</b><ChevronRight aria-hidden="true" size={16}/></button>
			</div>}
		</div>
		{results?.newer > 0 && <div className="lh-find-update" role="status">
			<span>{t("有 " + results.newer + " 条新结果，刷新后从第一页查看。", "New results available. Refresh to view them from the first page.")}</span>
			<button type="button" disabled={disabled} onClick={() => reset(0)}>{t("刷新", "Refresh")}</button>
		</div>}
		{results?.unavailable > 0 && <div role="status">{t("部分工作区或记录暂不可用", "Some workspaces or records are unavailable")}</div>}
		{groupResults(results?.items ?? [], english).map(group => {
			const source = group.channel === "desktop" ? "Main" : "DSH";
			const first = group.items[0];
			const commonRole = group.items.length > 1 && group.items.every(item => label(item) === label(first));
			const meta = [spaceName?.(group.space), commonRole && label(first), source, group.day].filter(Boolean).join(" · ");
			return <div className="lh-find-group" role="group" data-shared-role={commonRole || undefined}
				aria-label={group.title + " · " + meta} key={first.key}>
				<div className="lh-find-meta">
					<BookOpen size={16} aria-hidden="true"/><b title={group.title}>{group.title}</b>
					<span>{meta}</span>
				</div>
				{group.items.map(item => {
					const selected = item.key === focus;
					return <div className="lh-find-entry" key={item.key}>
						<button type="button" className="lh-find-hit" aria-expanded={selected} disabled={disabled}
							onClick={() => { setExpanded(undefined); setFocus(selected ? undefined : item.key); }}>
							{!commonRole && <span className="lh-find-role">{label(item)}</span>}
							<span className="lh-find-excerpt"><Highlight text={item.snippet} query={query} /></span>
							<ChevronDown size={15} aria-hidden="true" />
						</button>
						{selected && <div className="lh-find-detail">
							{!expanded ? <span role="status">{t("正在读取上下文…", "Loading context…")}</span>
								: expanded.failed || expanded.missing ? <span role="status">{t("记录暂不可用或已更新，请重新搜索。", "Record unavailable or changed. Search again.")}</span>
								: <>
									<div className="lh-find-context">{expanded.lines.map((line, index) =>
										<div key={index} data-hit={line.selected || undefined}>
											<b>{label(line)}</b><span><Highlight text={line.text} query={query} /></span>
										</div>)}</div>
									{expanded.target ? <button type="button" disabled={disabled} onClick={event => open(expanded.target, event)}>
										{t("回到原课", "Open lesson")}</button>
										: <span>{t("已保存的记录 · 原课请在 " + source + " 中查看", "Saved excerpt · Original lesson in " + source)}</span>}
								</>}
						</div>}
					</div>;
				})}
			</div>;
		})}
	</section>;
}

export function ClassroomSearch({ scope, query, kind = "all", ...props }) {
	const text = query.trim();
	if (!text) return null;
	if (text.length > 128) return <div role="status">{props.english ? "Use up to 128 characters for lesson content." : "搜索课堂内容请使用 128 个字符以内的关键词。"}</div>;
	// Remount even before debounce so another workspace's results are never actionable.
	return <Results key={JSON.stringify([scope, text, kind])} query={text} kind={kind} {...props} />;
}
