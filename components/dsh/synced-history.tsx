"use client";

import { useEffect, useState } from "react";
import { ChevronDown, History } from "lucide-react";
import { HostMarkdown } from "@/components/host-markdown";
import type { History as SharedClassroom } from "@/dsh-plugin/sync/schema.mjs";
import { noteRecoveryNotice } from "@/dsh-plugin/sync/notice.mjs";
import { useWorkspace, workspaceRequest } from "./workspace";

const status = { current: "当前", visited: "已学", upcoming: "待学" };
const channel = { desktop: "桌面课堂", plugin: "DSH 课堂", notes: "课程笔记" };

/** Read-only by design. Keep untrusted notes and previous messages out of
 * the live tool renderer, including images, links and embedded controls. */
export function SyncedHistory({ course, space, version, initial }: {
	course: string; space: string; version: string; initial: boolean;
}) {
	const [history, setHistory] = useState<SharedClassroom | null>();
	const [open, setOpen] = useState(initial);
	const [limit, setLimit] = useState(12);
	const workspace = useWorkspace();
	useEffect(() => {
		const controller = new AbortController();
		void workspaceRequest<SharedClassroom | null>({ action: "sync-history", course, space }, controller.signal)
			.then(value => { if (!controller.signal.aborted) setHistory(value); })
			.catch(() => { if (!controller.signal.aborted) setHistory(null); });
		return () => controller.abort();
	}, [course, space, version]);
	if (!history) return initial ? <p className="text-sm text-muted-foreground" role="status">
		{history === null ? "暂时无法读取本机同步记录，原会话仍可使用。" : "正在读取同步学习记录…"}
	</p> : null;
	const { rows, mastery, progress, attempts, plan } = history;
	const notice = noteRecoveryNotice(history.noteRecovery);
	const chat = rows.filter(row => row.tag !== "note");
	const missed = attempts.filter(a => !["correct", "skipped", "ungraded"].includes(a.grade) && a.review?.outcome !== "independent");
	const current = plan?.nodes.find(n => n.status === "current");
	return <section className="mb-2 min-w-0 border-y border-border py-3 text-sm" aria-label="同步学习记录">
		<button type="button" onClick={() => setOpen(v => !v)} aria-expanded={open}
			className="flex w-full items-center gap-2 text-left text-muted-foreground hover:text-foreground">
			<History className="size-4 shrink-0" aria-hidden />
			<span className="font-medium text-foreground">同步学习记录</span>
			<span className="min-w-0 flex-1 truncate">{rows.length} 条{current && " · " + current.title}</span>
			<ChevronDown aria-hidden className={open ? "size-4 rotate-180" : "size-4"} />
		</button>
		{notice && <p role="status" className="mt-2 text-muted-foreground">{notice}</p>}
		{open && <div className="mt-4 space-y-4 [overflow-wrap:anywhere]">
			{progress && <div><h3 className="mb-1 font-medium">学习进度</h3><HostMarkdown text={progress} passiveLinks /></div>}
			{plan && <details open={initial}>
				<summary className="cursor-pointer font-medium">学习计划 · {plan.nodes.length} 个节点</summary>
				<ol className="mt-2 space-y-2">{plan.nodes.map(n => <li key={n.id} className="flex gap-3">
					<span className="shrink-0 text-muted-foreground">{status[n.status]}</span>
					<div>{n.title}{n.summary && <p className="text-muted-foreground">{n.summary}</p>}</div>
				</li>)}</ol>
			</details>}
			{!!mastery.length && <details>
				<summary className="cursor-pointer font-medium">掌握证据 · {mastery.length} 条</summary>
				{mastery.slice().reverse().map((m, i) => <div className="my-3" key={i}>
					<p>{m.dontKnow ? "我还不会" : m.correct == null ? "记录" : m.weak ? "待巩固" : m.correct ? "答对" : "需复习"} · {m.name}
						{m.confidence != null && " · 把握度 " + m.confidence + "%"}</p>
					{m.detail && <p className="whitespace-pre-wrap text-muted-foreground">{m.detail}</p>}
				</div>)}
			</details>}
			{!!missed.length && <button type="button" className="rounded-md border border-border px-3 py-2 hover:bg-accent"
				onClick={() => workspace?.openRetest(space)}>打开工作区错题本 · 本课 {missed.length} 题待复测</button>}
			{rows.filter(row => row.tag === "note").map(row => <details key={row.id} open={!chat.length}>
				<summary className="cursor-pointer font-medium">课堂笔记</summary>
				<HostMarkdown text={row.text} passiveLinks className="mt-2" />
			</details>)}
			{chat.length > limit && <button type="button" className="text-muted-foreground hover:text-foreground"
				onClick={() => setLimit(n => n + 30)}>查看更早的 {Math.min(30, chat.length - limit)} 条</button>}
			{chat.slice(-limit).map(row => <article key={row.id} className="space-y-1">
				<p className="text-xs text-muted-foreground">{row.channel && channel[row.channel]} · {row.who === "user" ? "我" : "老师"}
					{row.time > 0 && " · " + new Date(row.time).toLocaleString()}</p>
				{row.who === "teacher" ? <HostMarkdown text={row.text} passiveLinks /> :
					<div className="rounded-xl bg-muted/50 px-3 py-2 whitespace-pre-wrap leading-relaxed">{row.text}</div>}
			</article>)}
			{initial && <p className="text-muted-foreground">在下方发消息即可接着学。原会话保留在 DSH 中。</p>}
		</div>}
	</section>;
}
