"use client";

import { createContext, useCallback, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { FileTextIcon, XIcon } from "lucide-react";
import { IMPORT_EXTENSIONS, MAX_IMPORT_BYTES, validNotesPath } from "@/lib/notes-import-limits";
import { HostRouteLifetimeContext } from "./host-content-root";
import { HostDialog } from "./host-dialog";
import { hiddenInFolder, notesPath } from "./notes-import-queue";
import { useUiLanguage } from "./ui-language";
import { LARGE_PDF_ADVICE_KEY, uiPreference } from "./ui-preferences";
import { Hint } from "@/components/ui/hint";

const MIB = 1024 * 1024;
const ADVICE_THRESHOLD = 8 * MIB;
type Source = "graph" | "attachment";
type FileInfo = { name: string; size: number; webkitRelativePath?: string };
type Advise = (files: readonly FileInfo[], source: Source, proceed: () => void) => void;
const AdviceContext = createContext<Advise>((_files, _source, proceed) => proceed());
export const useLargePdfAdvice = () => useContext(AdviceContext);

/** Only inspect the metadata already supplied by the picker or drop. Never open
 * a PDF or enumerate a folder in order to decide whether to offer advice. */
export function largePdfSummary(files: readonly FileInfo[], source: Source) {
	let count = 0, tooLarge = 0, canImport = false;
	let largest: { name: string; size: number } | undefined;
	for (const file of files) {
		if (source === "graph") {
			if (hiddenInFolder(file) || !IMPORT_EXTENSIONS.test(file.name) ||
				!validNotesPath(notesPath(file), file.name)) continue;
			if (file.size <= MAX_IMPORT_BYTES) canImport = true;
		}
		if (!/\.pdf$/i.test(file.name) || file.size <= ADVICE_THRESHOLD) continue;
		count++;
		if (source === "graph" && file.size > MAX_IMPORT_BYTES) tooLarge++;
		if (!largest || file.size > largest.size) largest = { name: file.name, size: file.size };
	}
	return largest && { source, count, largest, tooLarge, canProceed: source === "attachment" || canImport };
}
type Request = NonNullable<ReturnType<typeof largePdfSummary>> & { proceed: () => void };

export function LargePdfAdviceProvider({ children }: { children: ReactNode }) {
	const [request, setRequest] = useState<Request | null>(null);
	const suppressed = useRef(false);
	const route = useContext(HostRouteLifetimeContext);
	// A selection belongs to its original page, even if Next keeps it mounted.
	useLayoutEffect(() => { setRequest(null); }, [route]);
	const advise = useCallback<Advise>((files, source, proceed) => {
		if (suppressed.current) return proceed();
		const summary = largePdfSummary(files, source);
		if (!summary) return proceed();
		let hidden = false;
		try { hidden = uiPreference(document, LARGE_PDF_ADVICE_KEY).read() === "true"; }
		catch { /* Preference storage unavailable. Still offer the choice. */ }
		if (hidden) return proceed();
		setRequest({ ...summary, proceed });
	}, []);
	if (process.env.LH_RELEASE_PREFIX !== "dsh-") return children;
	return <AdviceContext.Provider value={advise}>
		{children}
		{request && <LargePdfAdvice request={request} finish={(proceed, remember) => {
			if (remember) {
				suppressed.current = true;
				try { void Promise.resolve(uiPreference(document, LARGE_PDF_ADVICE_KEY).write("true")).catch(() => {}); }
				catch { /* Keep the choice for this window even if storage is unavailable. */ }
			}
			setRequest(null);
			// Let the modal release its focus trap before restoring the saved caret.
			if (proceed) queueMicrotask(() => { if (!route?.signal.aborted) request.proceed(); });
		}} />}
	</AdviceContext.Provider>;
}

function LargePdfAdvice({ request, finish }: { request: Request; finish: (proceed: boolean, remember: boolean) => void }) {
	const zh = useUiLanguage() !== "en";
	const heading = useId(), description = useId();
	const remember = useRef<HTMLInputElement>(null);
	const closing = useRef(false);
	const close = (proceed = false) => {
		if (closing.current) return;
		closing.current = true;
		finish(proceed, remember.current?.checked === true);
	};
	const { source, count, largest, tooLarge, canProceed } = request;
	const limit = MAX_IMPORT_BYTES / MIB;
	const action = source === "attachment" ? (zh ? "继续添加" : "Add anyway")
		: tooLarge ? (zh ? "提取其余文件" : "Extract other files") : (zh ? "继续提取" : "Extract anyway");
	return <HostDialog open aria-labelledby={heading} aria-describedby={description} onClose={() => close()}
		backdropProps={{ className: "ds-access-backdrop" }}
		frame={<section data-testid="large-pdf-advice" className="settings-dialog-pop ds flex max-h-[calc(100dvh-60px)] w-full max-w-[450px] flex-col overflow-y-auto overscroll-contain rounded-[18px] border border-(--ds-line) bg-(--ds-surface) p-5 shadow-(--ds-shadow) max-[400px]:p-4" />}>
		<header className="ds-row shrink-0">
			<h2 id={heading} className="flex-1">{zh ? "PDF 文件较大" : count === 1 ? "Large PDF selected" : "Large PDFs selected"}</h2>
			<Hint label={zh ? "本次关闭" : "Close for now"} binding="escape" side="left"><button type="button" className="ds-icon" aria-label={zh ? "本次关闭" : "Close for now"} onClick={() => close()}><XIcon size={17} aria-hidden /></button></Hint>
		</header>
		<div id={description} className="min-h-12 overflow-y-auto overscroll-contain">
			<div className="ds-row my-3 rounded-xl bg-(--ds-side) px-3 py-2.5">
				<FileTextIcon size={19} className="text-(--ds-active)" aria-hidden />
				<span className="min-w-0 flex-1 truncate" title={largest.name}>{count === 1 ? largest.name : zh ? `共 ${count} 份大 PDF` : `${count} large PDFs`}</span>
				<small className="shrink-0 tabular-nums">{count > 1 && (zh ? "最大 " : "Largest ")}{(largest.size / MIB).toFixed(1)} MB</small>
			</div>
			<div className="leading-relaxed">{zh ? <>建议先用 <strong>MinerU</strong> 等工具将 PDF 转为 <strong>Markdown</strong>，再导入需要的章节，减少 token 消耗。</>
				: <>Use a tool like <strong>MinerU</strong> to convert PDFs to <strong>Markdown</strong>. Import only the chapters you need to save tokens.</>}</div>
			{tooLarge > 0 && <p className="ds-error mt-2">{zh ? `图谱导入上限为每个文件 ${limit} MB。${tooLarge} 份 PDF 超出上限，无法提取。`
				: `Graph imports are limited to ${limit} MB per file. ${tooLarge} PDF${tooLarge === 1 ? " exceeds" : "s exceed"} this limit.`}</p>}
			<p className="mt-2">{zh ? "DSH 不会将文件发送给 MinerU。" : "DSH won’t send your files to MinerU."}</p>
		</div>
		<footer className="mt-5 flex shrink-0 flex-wrap items-center justify-end gap-3 max-[400px]:mt-3 max-[400px]:gap-2">
			<label className="ds-check mr-auto py-1 text-[13px] text-(--ds-muted)">
				<input ref={remember} type="checkbox" />{zh ? "以后不再提示" : "Don’t show again"}
			</label>
			<div className="ds-row flex-wrap justify-end">
				{canProceed && <button type="button" className="ds-button" onClick={() => close()}>{zh ? "返回" : "Go back"}</button>}
				<button type="button" data-testid="large-pdf-action" className="ds-button primary" onClick={() => close(canProceed)}>{canProceed ? action : zh ? "知道了" : "Got it"}</button>
			</div>
		</footer>
	</HostDialog>;
}
