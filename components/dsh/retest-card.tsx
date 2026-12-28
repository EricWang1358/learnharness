"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, ArrowUpRight, CheckCircle2, Eye, Lightbulb, PencilLine, RotateCcw, Shuffle } from "lucide-react";
import type { RetestDetail, RetestItem, RetestOutcome } from "@/src/core";
import { DictationBar, joinDictation, useDictation } from "../dictation";
import { HostMarkdown } from "../host-markdown";
import { useQuestionSubmitBinding } from "../settings/appearance";
import { selectedModelUnavailable, useModelSetup } from "../setup-cta";
import { SessionStarter } from "../start-session";
import { useUiText } from "../ui-language";
import { checkRetest, retestProblem, retestResponse, retestSource, variantDraft, type RetestProblem } from "./retest-problem";
import { ProblemFigure } from "../problem-attachments";
import { errorText, useWorkspace, workspaceRequest } from "./workspace";

export type RetestDraft = {
	time?: number;
	answer: string;
	picks: number[];
	revealed?: boolean;
	hint?: boolean;
	helped?: boolean;
	stage: "write" | "revise" | "assess" | "done";
	previous?: string;
};
type CardProps = {
	detail: RetestDetail;
	space?: string;
	drafts: Map<string, RetestDraft>;
	close: () => void;
	locked: boolean;
	setLocked: (state: boolean) => void;
	reload: () => void;
	commit: (item: RetestItem) => void;
	next?: () => void;
	focusAnswer: number;
};

const cues: Record<string, string> = {
	cue: "题目里哪个条件决定了要用的知识点？先把它单独写出来。",
	discrimination: "先列出两个容易混淆的概念，再找出能把它们区分开的条件。",
	execution: "把解题过程拆成几步，逐步检查每一步的输入和输出。",
	careless: "再读一遍问题，检查否定词、单位和边界条件。",
	structural: "先写出已知条件和目标，再想想中间缺了哪一步。",
};
function fresh(detail: RetestDetail): RetestDraft {
	const passed = detail.status === "passed";
	return { time: detail.last?.time, answer: passed ? detail.last?.answer ?? "" : "", picks: [],
		stage: passed ? "done" : "write", previous: passed ? undefined : detail.last?.answer };
}

export function RetestCard({ detail, space, drafts, close, locked, setLocked, commit, reload, next, focusAnswer }: CardProps) {
	const t = useUiText();
	const w = useWorkspace()!;
	const sync = w.retestSync[detail.course];
	const unavailable = sync === "unavailable" || sync === "removed";
	const router = useRouter();
	const binding = useQuestionSubmitBinding();
	const problem = useMemo(() => retestProblem(detail), [detail]);
	const { choices, thinkFirst } = problem;
	const draftKey = JSON.stringify([detail.course, detail.id, detail.questionVersion]);
	const [draft, set] = useState(() => {
		const cached = drafts.get(draftKey);
		return cached && cached.time === detail.last?.time ? cached : fresh(detail);
	});
	const [variant, edit] = useState<string>();
	const [error, fail] = useState("");
	const input = useRef<HTMLTextAreaElement>(null);
	const lengthWarningId = useId();
	const feedback = useRef<HTMLDivElement>(null);
	const panel = useRef<HTMLDivElement>(null);
	const saving = useRef(false);
	const { answer, picks, stage } = draft;
	const reading = stage === "assess" || stage === "done";
	const reviewing = variant !== undefined;
	const showChoices = !thinkFirst || draft.revealed;
	const selected = showChoices ? picks : [];
	const response = retestResponse(problem, selected, answer);
	const answerTooLong = response.length > 32000;
	const assisted = draft.helped || draft.hint;
	const voice = useDictation({
		destination: "explicit", enabled: !reading && !reviewing && detail.kind !== "plugin",
		append: (text, separator) => set(d => ({ ...d, answer: joinDictation(d.answer, text, separator, input.current) })),
	});
	useEffect(() => { drafts.set(draftKey, draft); }, [draftKey, drafts, draft]);
	useEffect(() => {
		const active = document.activeElement;
		const field = input.current;
		if (!focusAnswer || !field) return;
		// Removing Next returns focus to the containing dialog until the new
		// question loads. Never take focus back from search or another dialog.
		if (!active || active === document.body || active === field.closest('[role="dialog"]') ||
			active.matches(".ds-retest > header h2, .ds-retest-offline, [data-retest-id], [data-retest-status], .ds-retest-pages button")) {
			field.focus({ preventScroll: true });
		}
	}, [focusAnswer]);
	useEffect(() => {
		if (!voice.active) return;
		setLocked(true);
		return () => setLocked(false);
	}, [voice.active, setLocked]);
	useEffect(() => {
		if (reviewing || stage === "write") panel.current?.scrollTo(0, 0);
		else feedback.current?.scrollIntoView({ block: "nearest" });
	}, [reviewing, stage]);
	const patch = (change: Partial<RetestDraft>) => set(d => ({ ...d, ...change }));
	const guarded = async (task: () => Promise<void>) => {
		if (locked || saving.current || voice.active) return;
		fail(""); setLocked(true); saving.current = true;
		try { await task(); } catch (e) { fail(errorText(e)); }
		finally { setLocked(false); saving.current = false; }
	};
	const coordinates = { space, course: detail.course, id: detail.id };
	const source = () => guarded(async () => {
		await workspaceRequest({ ...coordinates, action: "retest-detail" });
		const sourceSpace = w.state?.courses[detail.course]?.spaceId ?? null;
		if (!await w.act({ action: "switch", space: sourceSpace })) throw new Error("无法打开原课，请重新读取。");
		w.show(); close(); router.push(retestSource(detail));
	});
	const record = (outcome: RetestOutcome, revise = false) => guarded(async () => {
		if (unavailable) return;
		const result = await workspaceRequest<RetestItem>({ ...coordinates, action: "retest-record", outcome, questionVersion: detail.questionVersion,
			answer: outcome === "skipped" ? undefined : response || undefined, expected: detail.last?.time ?? null });
		if (result.pendingRetests !== undefined) w.reportRetestSync(result.course, result.pendingRetests);
		commit(result);
		patch({ time: result.last?.time, stage: revise ? "revise" : "done", helped: !!assisted || revise });
	});
	const check = () => {
		if (unavailable || !response || response.length > 32000 || locked || voice.active || saving.current) return;
		switch (checkRetest(problem, selected, answer)) {
			case "compare": patch({ stage: "assess" }); break;
			case "retry": void record("incorrect", true); break;
			case "correct": void record(assisted ? "assisted" : "independent"); break;
		}
	};
	const again = () => {
		set(fresh(detail));
		requestAnimationFrame(() => input.current?.focus());
	};
	const hint = detail.hint ?? cues[detail.missClass ?? ""];
	const changeProblem = () => {
		fail("");
		const focus = cues[detail.missClass ?? ""];
		edit(variantDraft(detail, t("请围绕这道原题的考点换一个关键条件或情境，针对我之前的易错处出题考我。根据需要选择题型，先让我作答，再讲解。"),
			focus && reading ? t("复习重点") + " · " + t(focus) : undefined, !reading && !showChoices));
	};
	const done = stage === "done";
	const skipped = done && detail.status === "skipped";
	const passed = detail.status === "passed";
	const result = passed ? "独立答对，已通过" : detail.last?.outcome === "assisted" ? "借助提示或选项答对，保留在待复测" : "仍需复测";
	const showAnswer = reading && !skipped;
	const showDraft = !reading && detail.kind !== "plugin";
	return <section className="ds-retest-main lh-panel-enter" aria-label={t("原题重做")}>
		<header><span title={detail.title}>{detail.title}</span>
			<button type="button" className="ds-link" data-testid="retest-source" disabled={locked} onClick={source}>{t("回到原题")} <ArrowUpRight size={14} /></button>
		</header>
		<div className="ds-retest-scroll" ref={panel}>
			{reviewing ? <Variant text={variant} edit={edit} detail={detail} locked={locked} send={(starter, identity) => guarded(async () => {
				// An open dialog may outlive the source course or a workspace move.
				await workspaceRequest({ ...coordinates, action: "retest-detail" });
				const target = await starter.start({
					title: t("变式练习") + " · " + detail.preview, openingText: variant.trim(), kind: "practice",
					workspace: { mode: "learn", space: w.state?.courses[detail.course]?.spaceId ?? null },
				}, fetch, identity);
				w.show(); close(); router.push(target);
			})} /> : <>
				<div className="ds-retest-mode">
					<span>{t("原题重做")}</span>
					{detail.pendingRetests !== undefined && sync === 0 &&
						<span role="status" data-testid="retest-synced">{t("复测记录已同步")}</span>}
					{typeof sync === "number" && sync > 0 &&
						<span role="status" data-testid="retest-course-pending">{t("本课有 {count} 条复测记录待同步").replace("{count}", String(sync))}</span>}
					{detail.pendingRetests !== undefined && (sync === undefined || sync === "unknown") &&
						<span role="status" data-testid="retest-sync-unknown">{t("复测记录的同步状态尚未确认")}</span>}
					{!reading && thinkFirst && <span>{t("先思考后看选项")}</span>}
					{showDraft && <button className="ds-link" data-testid="retest-variant" disabled={locked} onClick={changeProblem}>
						<Shuffle size={14} />{t("换个条件")}</button>}
				</div>
				{!!detail.retained?.length && !showAnswer && (skipped || detail.kind === "plugin"
					? <RetainedRecords rows={detail.retained} />
					: <p className="ds-retest-context">{t("有未计分的本机记录。可在对照答案时查看。")}</p>)}
				{detail.context && <div className="ds-retest-context"><HostMarkdown text={detail.context} passiveLinks /></div>}
				<ProblemFigure statement={detail.question} caseMaterial={detail.context} attachments={detail.attachments} chatId={detail.course} />
				<div className="lh-question-text ds-retest-question"><HostMarkdown text={problem.prompt} passiveLinks /></div>
				{choices.length > 0 && (showChoices || showAnswer) && !skipped && <div className="ds-retest-options lh-question-text"
					role={problem.multiple ? "group" : "radiogroup"} aria-label={t(problem.multiple ? "多选" : "单选")}>
					{choices.map((label, i) => <label key={i} data-picked={selected.includes(i)} data-key={showAnswer && problem.key?.includes(i) || undefined}>
						<input type={problem.multiple ? "checkbox" : "radio"} name={detail.id} data-retest-option={i}
							checked={selected.includes(i)} disabled={reading || locked} onChange={e => {
								patch({ picks: !problem.multiple ? [i] : e.target.checked ? [...picks, i] : picks.filter(pick => pick !== i) });
							}} />
						<HostMarkdown text={label} passiveLinks />
						{showAnswer && problem.key?.includes(i) && <CheckCircle2 aria-label={t("参考答案")} size={18} />}
					</label>)}
				</div>}
				{problem.after && <div className="lh-question-text ds-retest-question"><HostMarkdown text={problem.after} passiveLinks /></div>}
				{detail.kind === "plugin" ? <p>{t("这道题需要原课的互动工具，请回到原题查看。")}</p>
					: showDraft && <>
						<div className="ds-retest-label">
							<label htmlFor="retest-answer">{t(selected.length ? "补充思路（可选）" : "先自己作答")}</label>
							{thinkFirst && <button className="ds-button" data-testid="retest-reveal" disabled={locked} onClick={() => {
								patch({ revealed: !showChoices, helped: true });
								if (showChoices) input.current?.focus();
							}}>{showChoices ? <PencilLine size={15} /> : <Eye size={15} />}{t(showChoices ? "自己写" : "看选项")}</button>}
							{hint && !draft.hint && <button className="ds-button" disabled={locked} onClick={() => patch({ hint: true })}>
								<Lightbulb size={15} />{t("看提示")}</button>}
						</div>
						{draft.hint && hint && stage !== "revise" && <p className="ds-retest-cue lh-panel-enter">{t(hint)}</p>}
						<div className="ds-retest-entry">
							<textarea ref={input} data-testid="retest-answer" id="retest-answer"
								aria-describedby={answerTooLong ? lengthWarningId : undefined}
								placeholder={t(selected.length ? "写下判断的依据…" : "写下你的答案或思路…")}
								rows={3} value={answer} disabled={locked && !voice.active}
								onChange={e => patch({ answer: e.target.value })} onKeyDown={e => {
									if (e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229 || e.repeat || e.shiftKey || e.altKey) return;
									if ((e.ctrlKey || e.metaKey) !== (binding === "mod+enter")) return;
									e.preventDefault(); e.stopPropagation(); check();
								}} />
							<DictationBar dictation={voice} disabled={locked && !voice.active} compact />
						</div>
						{answerTooLong && <p id={lengthWarningId} className="ds-error">{t("作答内容过长，请缩短后再核对。")}</p>}
						{stage === "revise" && <div className="ds-retest-cue lh-panel-enter" ref={feedback} data-testid="retest-revise" role="status">
							{t(hint ?? (problem.multiple ? "再核对每个选项是否都满足条件，留意漏选或多选。" : "还差一步。再看题目问的是什么，检查所选答案是否满足全部条件。"))}
						</div>}
						<p>{t(assisted || thinkFirst ? "看过选项、提示或订正后答对，会留在待复测里。独立答对后移入已通过。" : "独立答对后移入已通过。原课的作答记录会保留。")}</p>
					</>}
				{reading && <div ref={feedback} className="ds-retest-comparison lh-panel-enter" data-testid="retest-compare">
					<h3 role="status" data-passed={passed}>{passed && <CheckCircle2 size={18} />}
						{t(skipped ? "本次已跳过" : done ? result : "请对照原题，自评本次作答")}</h3>
					{showAnswer && <Comparison detail={detail} problem={problem} response={done ? detail.last?.answer : response} previous={draft.previous} />}
				</div>}
			</>}
		</div>
		{unavailable && <div className="ds-retest-notice" role="status" data-testid="retest-sync-unavailable">
			<p className="ds-error">{t(sync === "removed" ? "原课已删除，已停止保存和补传。请返回课程库确认。"
				: "本课暂停保存和同步，原文件已保留。请备份并检查本机复测记录，修复后返回课堂自动重试。")}</p>
		</div>}
		{error && <div className="ds-retest-notice" role="alert"><p className="ds-error">{t(error)}</p>
			{!reviewing && <button type="button" className="ds-button" disabled={locked} onClick={reload}>{t("重新读取")}</button>}</div>}
		{!reviewing && detail.kind !== "plugin" && <footer>
			{!reading && <>
				{detail.status !== "skipped" && <button className="ds-link" data-testid="retest-skip" disabled={locked || unavailable} onClick={() => void record("skipped")}>{t("跳过本题")}</button>}
				<span />
				{!unavailable && <small>{t(binding === "mod+enter" ? "Ctrl + 回车核对" : "回车核对")}</small>}
				<button className="ds-button" data-testid="retest-explanation" disabled={locked || unavailable} onClick={() => void record("incorrect")}>{t("查看解析")}</button>
				<button className="ds-button primary" data-testid="retest-check" disabled={unavailable || !response || response.length > 32000 || locked}
					onClick={check}>{t(stage === "revise" ? "再核对一次" : "核对答案")}</button>
			</>}
			{stage === "assess" && <>
				<span />
				<button className="ds-button" data-testid="retest-assess-fail" disabled={locked || unavailable} onClick={() => void record("incorrect")}>{t("仍需复测")}</button>
				<button className="ds-button primary" data-testid="retest-assess-pass" disabled={locked || unavailable}
					onClick={() => void record(assisted ? "assisted" : "independent")}>{t(assisted ? "在帮助下答对了" : "我独立答对了")}</button>
			</>}
			{done && <>
				{!passed && <button className="ds-button" data-testid="retest-retry" disabled={locked} onClick={again}><RotateCcw size={14} />{t("独立重做")}</button>}
				{!skipped && <button className="ds-button" data-testid="retest-variant" disabled={locked} onClick={changeProblem}><Shuffle size={14} />{t("换个条件")}</button>}
				<span />
				{next && <button className="ds-button primary" data-testid="retest-next" disabled={locked} onClick={next}>{t("下一题")}<ArrowRight size={16} /></button>}
			</>}
		</footer>}
	</section>;
}

function RetainedRecords({ rows }: { rows: RetestDetail["retained"] }) {
	const t = useUiText();
	if (!rows?.length) return null;
	return <details data-testid="retest-retained">
		<summary>{t("查看未计分的本机记录")}</summary>
		<p>{t("这些旧记录可能已订正，或属于同一题号下的其他题目。仅供核对，不影响本次成绩。")}</p>
		{rows.map(({ time, outcome, answer }, i) =>
			<section key={time + "-" + i}>
				<h4>{t(({ independent: "独立答对", assisted: "借助提示答对", skipped: "已跳过", incorrect: "仍需复测" } as const)[outcome])}</h4>
				{answer && <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{answer}</div>}
			</section>)}
	</details>;
}

function Comparison({ detail, problem, response, previous }: {
	detail: RetestDetail; problem: RetestProblem; response?: string; previous?: string;
}) {
	const t = useUiText();
	const key = problem.key?.map(i => problem.choices[i]).join("\n\n");
	const rows = [
		["本次作答", response], ["参考答案", response === key ? undefined : key], ["参考解答", detail.solution],
		["原课反馈", detail.verdict], ["原课作答", detail.previous], ["阅读思路", detail.readingThinking],
		["上次的思路", detail.thinking], ["上次复测", previous],
	] as const;
	return <>
		{!key && !detail.solution && !detail.verdict && <p>{t("原课没有保存参考解答。可回到原题核实，或保留到下次复测。")}</p>}
		<RetainedRecords rows={detail.retained} />
		{rows.map(([title, body]) => body && <section key={title}>
			<h4>{t(title)}</h4>
			<div><HostMarkdown text={body} passiveLinks /></div>
		</section>)}
	</>;
}

function Variant({ text, edit, locked, send, detail }: {
	text: string; edit: (text?: string) => void; locked: boolean; detail: RetestDetail;
	send: (starter: SessionStarter, identity: string) => Promise<void>;
}) {
	const t = useUiText();
	const w = useWorkspace()!;
	const [starter] = useState(() => new SessionStarter());
	const { catalog, zeroKeys } = useModelSetup(false);
	const model = catalog?.slots.strong?.model;
	const space = w.state?.courses[detail.course]?.spaceId;
	const name = w.state?.spaces.find(s => s.id === space)?.name;
	const blocked = !model || zeroKeys || selectedModelUnavailable(catalog, model.provider + ":" + model.id);
	return <div className="ds-retest-variant lh-panel-enter">
		<h3>{t("换个条件")}</h3>
		<p>{t("确认后会将下方内容发给主讲并新建练习，可能产生模型费用。原题记录不变。")}</p>
		<small>{name ?? t("待归入工作区")}{model && " · " + model.provider + " · " + model.id}</small>
		<textarea value={text} disabled={locked} aria-label={t("变式练习要求")} onChange={e => edit(e.target.value)} rows={9} />
		{blocked && <p role="status">{t(catalog ? "请先在设置中选择可用的主讲模型。" : "正在读取模型设置…")}</p>}
		<div className="ds-row">
			<button className="ds-button" data-testid="retest-cancel-variant" disabled={locked} onClick={() => edit()}>{t("取消")}</button>
			<button className="ds-button primary" data-testid="retest-send" disabled={locked || blocked || !text.trim()}
				onClick={() => void send(starter, JSON.stringify(catalog?.slots.strong))}>{t("发送并新建练习")}</button>
		</div>
	</div>;
}
