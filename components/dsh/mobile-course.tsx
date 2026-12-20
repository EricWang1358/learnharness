"use client";

import { useEffect, useMemo, useState } from "react";
import { Search } from "lucide-react";
import { STUDY_PACK_LIMITS } from "@/src/core";
import { useUiText } from "../ui-language";
import { errorText, workspaceRequest } from "./workspace";

type Row = { id: string; preview: string; format: string };
export type MobileCourse = { id: string; title: string };

export function CoursePhonePicker({ course, space, selected, change, busy }: {
	course: MobileCourse; space?: string; selected: string[]; change: (ids: string[]) => void; busy: boolean;
}) {
	const t = useUiText();
	const [rows, setRows] = useState<Row[]>();
	const [error, fail] = useState("");
	const [query, search] = useState("");
	const [review, inspect] = useState(false);
	const picked = useMemo(() => new Set(selected), [selected]);
	const reviewing = review && picked.size > 0;
	const remaining = STUDY_PACK_LIMITS.questions - picked.size;

	useEffect(() => {
		const controller = new AbortController();
		void workspaceRequest<Row[]>({ action: "course-phone-list", course: course.id, space: space ?? null },
			AbortSignal.any([controller.signal, AbortSignal.timeout(30000)])).then(value => {
			if (!controller.signal.aborted) setRows(value);
		}).catch(e => {
			if (!controller.signal.aborted) fail(errorText(e));
		});
		return () => controller.abort();
	}, [course.id, space]);

	const matches = useMemo(() => {
		const terms = query.normalize("NFKC").toLowerCase().split(/\s+/u).filter(Boolean);
		return (rows ?? []).filter(({ id, format, preview }) => {
			if (reviewing) return picked.has(id);
			const description = [format, t(format), preview].join(" ").normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
			return terms.every(term => description.includes(term));
		});
	}, [query, rows, t, picked, reviewing]);
	if (error) return <p role="alert" className="ds-error">{t(error)}</p>;
	if (!rows) return <p role="status">{t("正在读取本课题目…")}</p>;
	if (!rows.length) return <p>{t("本课暂无已结束的题目。可以附上讲义，先带到手机阅读。")}</p>;
	const add = matches.filter(row => !picked.has(row.id));
	const limit = add.length > remaining;
	return <section className="ds-mobile-course" data-testid="mobile-course">
		<strong title={course.title}>{course.title}</strong>
		<small>{t("按上课顺序列出已结束的题目，含答对的题。不会附上你的作答或思路。")}</small>
		<div className="ds-mobile-find">
			<Search size={15} />
			<input type="search" maxLength={200} aria-label={t("搜索题干、题号或题型")} placeholder={t("搜索题干、题号或题型")}
				data-testid="mobile-search" disabled={busy} value={reviewing ? "" : query}
				onChange={e => { inspect(false); search(e.target.value); }} />
		</div>
		<div className="ds-mobile-select">
			<span role="status">{t("已选 {count} 题").replace("{count}", String(picked.size))}</span>
			<button type="button" className="ds-link" disabled={busy || !picked.size} data-testid="mobile-chosen"
				aria-pressed={reviewing} onClick={() => inspect(!reviewing)}>{t(reviewing ? "返回列表" : "查看已选")}</button>
			{!reviewing && <button type="button" className="ds-link" disabled={busy || !add.length || limit} data-testid="mobile-select"
				onClick={() => change([...selected, ...add.map(row => row.id)])}>
				{t(query.trim() ? "全选搜索结果" : "Select all")} ({matches.length})
			</button>}
			<button type="button" className="ds-link" disabled={busy || !picked.size} data-testid="mobile-clear"
				onClick={() => { inspect(false); change([]); }}>{t("清空选择")}</button>
		</div>
		{(limit || remaining === 0) && <small>{t("每个手机题单最多 200 题，请分批导出。")}</small>}
		{matches.length ? <div className="ds-mobile-choices">
			{matches.map(({ id, preview }) => <label key={id}>
				<input type="checkbox" data-testid="mobile-question" disabled={busy || (!remaining && !picked.has(id))}
					checked={picked.has(id)} onChange={e => {
						if (!e.target.checked && picked.size === 1) inspect(false);
						change(e.target.checked ? [...selected, id] : selected.filter(item => item !== id));
					}} />
				<span title={preview}>{preview}</span>
			</label>)}
		</div> : <small>{t("没有匹配的题目。试试更短的关键词。")}</small>}
	</section>;
}
