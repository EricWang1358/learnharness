"use client";

import { useEffect, useId, useRef, useState } from "react";
import { FileJson, Smartphone, X } from "lucide-react";
import {
	STUDY_PACK_LIMITS as LIMITS, StudyPackError, readStudyPack, type RetestQuestion, type RetestRef,
} from "@/src/core";
import { HostDialog } from "../host-dialog";
import { useUiLanguage, useUiText } from "../ui-language";
import { matchPhoneReview, phoneReview, type ReviewMatch } from "./mobile-pack";
import { errorText, workspaceRequest } from "./workspace";

type Preview = { title: string; matches: ReviewMatch[]; missing: number };

export function RetestMobileReturn({ space, items, close, onPick }: {
	space?: string; items: RetestRef[]; close: () => void; onPick: (ids: Set<string>) => void;
}) {
	const t = useUiText();
	const english = useUiLanguage() === "en";
	const id = useId();
	const heading = useRef<HTMLHeadingElement>(null);
	const picker = useRef<HTMLInputElement>(null);
	const pending = useRef<AbortController | null>(null);
	const [file, setFile] = useState<File>();
	const [text, paste] = useState("");
	const [busy, working] = useState(false);
	const [error, fail] = useState("");
	const [preview, show] = useState<Preview>();
	const [unanswered, include] = useState(false);
	useEffect(() => () => pending.current?.abort(), []);
	const selected = preview?.matches.filter(row => unanswered || !row.remaining) ?? [];
	const left = preview?.matches.filter(row => row.remaining).length ?? 0;

	async function match() {
		if (!file || pending.current) return;
		const controller = new AbortController();
		const signal = controller.signal;
		pending.current = controller;
		working(true);
		fail("");
		try {
			if (!/\.json$/i.test(file.name) || file.size > LIMITS.bytes)
				throw new Error("请选择不超过 1 MiB 的 JSON 题单。");
			const pack = readStudyPack(new Uint8Array(await file.arrayBuffer()), file.name);
			const statuses = await phoneReview(pack, text);
			const count = statuses.filter(s => s !== "passed").length;
			const source: RetestQuestion[] = [];
			// Only ask the local host for in-scope originals. No file or clipboard
			// contents cross this boundary, and no review record is written.
			for (let start = 0; count && start < items.length; start += LIMITS.questions) {
				signal.throwIfAborted();
				const chunk = items.slice(start, start + LIMITS.questions).map(({ id, course }) => ({ id, course }));
				const batch = await workspaceRequest<RetestQuestion[]>({
					action: "retest-export", space, items: chunk,
				}, AbortSignal.any([signal, AbortSignal.timeout(30000)]));
				if (batch.length !== chunk.length) throw new Error("题目数量有变化，请重新选择。");
				source.push(...batch);
			}
			signal.throwIfAborted();
			const matches = count ? matchPhoneReview(pack, statuses, items, source) : [];
			show({ title: pack.title, matches, missing: count - matches.length });
			include(false);
			heading.current?.focus();
		} catch (e) {
			if (!signal.aborted) fail(e instanceof StudyPackError ? e.explain(english) : t(errorText(e)));
		} finally {
			pending.current = null;
			if (!signal.aborted) working(false);
		}
	}

	return <HostDialog open initialFocusRef={heading} aria-labelledby={id}
		onClose={() => { pending.current?.abort(); close(); return "closed"; }}
		frame={<div className="ds ds-mobile-export ds-mobile-return" data-testid="mobile-return-dialog" />}
		backdropProps={{ className: "ds-shade" }}>
		<header>
			<Smartphone size={20} /><h2 ref={heading} id={id} tabIndex={-1}>{t("按手机清单选题")}</h2>
			<button type="button" className="ds-icon" aria-label={t("关闭")} onClick={close}><X size={17} /></button>
		</header>
		{preview ? <div className="ds-mobile-content" data-testid="mobile-preview">
			<div role="status"><strong>{preview.title}</strong>
				<small>{t("匹配到 {count} 道原题，已排除手机上通过的题。").replace("{count}", String(preview.matches.length))}</small>
			</div>
			{preview.missing > 0 && <p className="ds-mobile-tip">{t("另有 {count} 题不在当前范围、内容有变或重复，已略过。可放宽筛选后重试。")
				.replace("{count}", String(preview.missing))}</p>}
			{left > 0 && <label><input type="checkbox" checked={unanswered} onChange={e => include(e.target.checked)}
				data-testid="mobile-unanswered" /><span>{t("也选中未作答的 {count} 题").replace("{count}", String(left))}</span></label>}
			{!!selected.length && <>
				<ul className="ds-mobile-matches" tabIndex={0}>{selected.map(row =>
					<li key={row.id}><small>#{row.position} · {t(row.label)}</small><span>{row.prompt}</span></li>)}</ul>
				<p>{t("将替换当前勾选，可再调整。不会改写复测记录。")}</p>
			</>}
		</div> : <div className="ds-mobile-content">
			<div>
				<p>{t("选择当时传到手机的 JSON 题单。")}</p>
				<small>{t("仅在当前筛选范围内匹配，文件和清单留在本机。")}</small>
			</div>
			<div className="ds-mobile-files">
				<input hidden type="file" ref={picker} accept=".json" data-testid="mobile-original"
					onChange={e => { if (e.target.files?.[0]) setFile(e.target.files[0]); e.target.value = ""; fail(""); }} />
				<button type="button" className="ds-button" disabled={busy} onClick={() => picker.current?.click()}>
					<FileJson size={15} />{t("选择题单")}</button>
				{file && <small>{file.name}</small>}
			</div>
			<label className="ds-mobile-title">{t("粘贴手机复习清单")}
				<textarea spellCheck={false} data-testid="mobile-marker" rows={4} value={text} disabled={busy}
					placeholder={t("在手机的「查看练习记录」中点「复制复习清单」，将整段文字粘贴到这里。")}
					onChange={e => { paste(e.target.value); fail(""); }} maxLength={12000} />
			</label>
			{error && <p role="alert" className="ds-error">{error}</p>}
		</div>}
		<footer>
			<button type="button" className="ds-button" onClick={close} data-testid="mobile-cancel">{t("取消")}</button>
			{preview ? <>
				<button type="button" className="ds-button" onClick={() => show(undefined)}>{t("修改清单")}</button>
				<button type="button" className="ds-button primary" data-testid="mobile-pick" disabled={!selected.length}
					onClick={() => onPick(new Set(selected.map(row => row.id)))}>
					{t("确认选中 {count} 题").replace("{count}", String(selected.length))}
				</button>
			</> : <button type="button" className="ds-button primary" data-testid="mobile-match"
				disabled={busy || !file || !text.trim()} onClick={() => void match()}>{t(busy ? "正在匹配…" : "匹配原题")}</button>}
		</footer>
	</HostDialog>;
}
