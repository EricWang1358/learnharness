"use client";

import { memo, useContext, useId, useRef, useState } from "react";
import { CircleAlert, CircleCheck, ListTree, RotateCw, ScanText, X } from "lucide-react";
import { IMAGE_RECOGNITION_MAX_PAGES } from "@/lib/notes-import-limits";
import { diagnosticDisplayId } from "@/src/core";
import { HostDialog } from "../host-dialog";
import { NotesImportErrors, NotesImportNotices, type useNotesImport } from "../notes-import";
import type { ImportReport, ImportWork } from "../notes-import-queue";
import { useSettingsDialog } from "../settings/settings-dialog";
import { useUiText } from "../ui-language";
import { DiagnosticCopy, safeDiagnosticText } from "./diagnostic-copy";
import { OpenImportTopics } from "./import-topics";
import { Hint } from "@/components/ui/hint";

type ImportState = ReturnType<typeof useNotesImport>;
type Feedback = NonNullable<ImportState["feedback"]>;

export function NotesImportFeedback({ state }: { state: ImportState }) {
	return state.feedback
		? <DshImportFeedback {...state.feedback} />
		: <><NotesImportErrors errors={state.errors} /><NotesImportNotices notices={state.notices} /></>;
}

function describe(report: ImportReport, t: (key: string) => string) {
	const { result: row, text } = report;
	const skipped = row?.skippedImagePages ?? 0;
	const scan = row?.code === "pdf_image_only" || row?.error === "OCR not supported yet.";
	const model = row?.imageModel;
	const provider = diagnosticDisplayId(row?.provider);
	const service = provider === "magpie" ? "Magpie" : provider;
	let message = safeDiagnosticText(text);
	let settings: "agent" | "keys" | undefined;
	if (row?.code === "extraction_local_refused") {
		message = row.localPort
			? t("Connection refused. Check that {service} is running locally and listening on port {port}.").replace("{port}", String(row.localPort))
			: t("Connection refused. Check that {service} is running locally and the port is correct.");
		message = message.replace("{service}", service ?? t("the model service"));
		settings = "keys";
	} else if (row?.code === "extraction_refused") {
		message = t("The connection was refused. Check the model service address and proxy settings.");
		settings = "keys";
	} else if (row?.code === "extraction_dns") {
		message = t("The model service address could not be resolved. Check its hostname and DNS settings.");
		settings = "keys";
	} else if (row?.code === "extraction_disconnected") {
		message = t("The connection to the model service was interrupted. Check your network or proxy.");
	} else if (row?.code === "extraction_timeout") {
		message = t("The model request timed out. Check your connection or try again when the service is less busy.");
	} else if (row?.code === "extraction_network") {
		message = t("Could not reach the model service. Check your connection and proxy settings.");
	} else if (row?.code === "extraction_model_unavailable" || row?.code === "models_not_configured" ||
		row?.error === "The selected extraction model is unavailable. Check your model settings.") {
		message = t("Check the extraction and review models, then import again.");
		settings = "agent";
	} else if (row?.code === "provider_key_missing") {
		message = [diagnosticDisplayId(row.provider), t("Configure the model provider, then import again.")].filter(Boolean).join(" · ");
		settings = "keys";
	} else if (scan) {
		message = t("DSH found only scanned images in this PDF and no extractable text.");
		if (skipped > IMAGE_RECOGNITION_MAX_PAGES) {
			message += " " + t("Up to {n} scanned pages per PDF.").replace("{n}", String(IMAGE_RECOGNITION_MAX_PAGES))
				+ " " + t("Split the PDF or convert it to Markdown with a tool like MinerU.");
		} else if (!model?.supportsImages) {
			message += " " + t("Choose a model with image input or convert the scan to Markdown first.");
			settings = "agent";
		}
	} else if (row?.code === "pdf_no_text") message = t("The PDF is blank or has no readable text.");
	else if (row?.code === "pdf_image_model_changed" || row?.code === "pdf_image_mismatch") message = t("The model or file changed. Select the file again to confirm.");
	else if (row?.code === "pdf_image_limit") message = t("Split the PDF or convert it to Markdown with a tool like MinerU.");
	else if (row?.code === "pdf_image_failed") message = t("Image recognition failed. Check the model and try again.");
	else if (row?.code === "pdf_image_unsupported") {
		message = t("The current extraction model cannot read images.");
		settings = "agent";
	} else if (row?.ok && row.stats) {
		message = t("Global graph · New topics: {nodes} · New reasoning chains: {chains}")
			.replace("{nodes}", String(row.stats.nodes)).replace("{chains}", String(row.stats.chains ?? 0));
		if (skipped) message += " " + t("Only the text was extracted.");
	} else if (text === "Too big. Max 25 MB.") message = t("File limit exceeded (25 MB).");
	else if (text === "Too long. Max 1,000 pages.") message = t("PDFs can have up to 1,000 pages.");
	else if (text === "Could not open this PDF.") message = t(text);

	if (row?.outcome === "aborted" && row.recognizedImagePages !== undefined) message = t("Image recognition stopped. Check the graph before retrying.");
	if (row?.outcome === "partial") message = t("Part of this file was imported. Check the graph before retrying.") + " " + message;
	const count = row?.recognizedImagePages ? [t("Pages recognized"), row.recognizedImagePages]
		: skipped ? [scan ? t("Scanned pages") : t("Image-only pages skipped"), skipped] : undefined;
	const capability = row?.stage ? [t(row.stage === "extractor" ? "Extraction model" : "Review model"), service].filter(Boolean).join(" · ")
		: model ? [diagnosticDisplayId(model.id), diagnosticDisplayId(model.provider),
		model.supportsImages ? t("Supports image input") : t("No image input")].filter(Boolean).join(" · ")
		: scan || skipped ? t("Image support could not be verified.") : undefined;
	const reason = [row?.outcome, diagnosticDisplayId(row?.code), ...(row?.slots ?? []).map(diagnosticDisplayId),
		...(row?.missing ?? []).map(diagnosticDisplayId)].filter(Boolean).join(" · ");
	return { message, count: count?.join(" "), capability, settings, reason };
}

function FileQueue({ work, cancelWaiting }: { work: ImportWork; cancelWaiting: Feedback["cancelWaiting"] }) {
	const t = useUiText();
	const settings = useSettingsDialog();
	const [shown, setShown] = useState(20);
	const { active, waiting, finished, cancelled, limit } = work;
	const total = finished + active.length + waiting.length;
	const summary = t("Processed {done} of {total}").replace("{done}", String(finished)).replace("{total}", String(total));
	return (
		<details data-testid="import-queue" className="text-[13px]">
			<summary className="cursor-pointer px-3.5 py-2 hover:bg-accent">
				<span className="font-medium tabular-nums">{summary}</span>
				<span className="text-muted-foreground">
					{" · "}{t("{n} waiting").replace("{n}", String(waiting.length))}
					{cancelled > 0 && " · " + t("{n} removed").replace("{n}", String(cancelled))}
				</span>
				<progress aria-label={t("File queue")} className="mt-2 block h-1 w-full overflow-hidden rounded-full accent-(--ds-active)"
					value={finished} max={total} />
			</summary>
			<div className="px-3.5 pb-2 text-xs text-muted-foreground">
				<button type="button" onClick={() => settings.open("graph")}
					className="mb-1 font-medium underline underline-offset-2 hover:text-foreground">
					{t("Files processed at once")} · {limit}
				</button>
				<p>{t("Removing a waiting file leaves running jobs alone.")}</p>
			</div>
			<ul aria-label={t("File queue")} className="m-0 max-h-[min(19dvh,9rem)] list-none divide-y divide-(--ds-line) overflow-y-auto overscroll-contain p-0">
				{active.map(row => <li key={row.id} className="flex items-center gap-2 px-3.5 py-2">
					<span className="min-w-0 flex-1 truncate" title={row.filePath}>{row.filePath}</span>
					<span className="shrink-0 text-xs text-(--ds-active)">{t(row.recognizing ? "Reading images" : "Extracting text")}</span>
				</li>)}
				{waiting.slice(0, shown).map(row => <li key={row.id} className="flex items-center gap-2 py-1 pr-2 pl-3.5">
					<span className="min-w-0 flex-1 truncate text-muted-foreground" title={row.filePath}>{row.filePath}</span>
					<button type="button" aria-label={t("Remove from queue") + " · " + row.filePath}
						className="shrink-0 rounded-md px-1.5 py-1 text-xs hover:bg-accent"
						data-testid="cancel-import-waiting" onClick={() => cancelWaiting(row.id)}>{t("Remove")}</button>
				</li>)}
				{waiting.length > shown && <li><button type="button" onClick={() => setShown(n => n + 20)}
					className="w-full py-2 hover:bg-accent">{t("Show more files")}</button></li>}
			</ul>
		</details>
	);
}

// A settlement replaces only its report. Reuse prior file controls without
// hiding collapsed rows or changing their keyboard and find-in-page surface.
const ReportFileRow = memo(function ReportFileRow({ report, retry, reviewScan }: {
	report: ImportReport;
	retry: Feedback["retry"];
	reviewScan: (report: ImportReport) => void;
}) {
	const t = useUiText();
	const openTopics = useContext(OpenImportTopics);
	return (
		<div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5">
			<span className="min-w-0 flex-1 basis-40 text-muted-foreground [overflow-wrap:anywhere]">{report.filePath}</span>
			{report.retryable && <button type="button" data-testid="retry-import" onClick={() => retry(report)}
				aria-label={t("Retry") + " · " + report.filePath}
				className="flex shrink-0 items-center gap-1.5 rounded-md border bg-background px-2.5 py-1.5 font-medium hover:bg-accent">
				<RotateCw className="size-3.5" aria-hidden />{t("Retry")}
			</button>}
			{openTopics && report.filePath && (report.result?.ok || report.result?.outcome === "partial") &&
				<button type="button" data-testid="view-import-topics" onClick={() => openTopics(report.filePath!)}
					aria-label={t("View topics") + " · " + report.filePath}
					className="flex shrink-0 items-center gap-1.5 rounded-md border bg-background px-2.5 py-1.5 font-medium hover:bg-accent">
					<ListTree className="size-3.5" aria-hidden />{t("View topics")}
				</button>}
			{report.recognition && <button type="button" data-testid="review-image-import" onClick={() => reviewScan(report)}
				className="flex items-center gap-1.5 rounded-md border bg-background px-2.5 py-1.5 font-medium hover:bg-accent">
				<ScanText className="size-3.5" aria-hidden />{t("Recognize images")}
			</button>}
		</div>
	);
});

// Group by what the user needs to act on. Keep the exact File approval
// separate even if two picks have the same path and the same failure.
export function DshImportFeedback({ reports, dismiss, recognize, retry, work, cancelWaiting }: Feedback) {
	const t = useUiText();
	const settings = useSettingsDialog();
	const [target, setTarget] = useState<ImportReport>();
	const cancel = useRef<HTMLButtonElement>(null);
	const title = useId(), detail = useId();
	if (!reports.length && !work) return null;
	const groups = new Map<string, { info: ReturnType<typeof describe>; items: ImportReport[] }>();
	for (const report of reports) {
		const info = describe(report, t);
		const key = JSON.stringify([info, !!report.notice, !!report.recognition, !!report.retryable]);
		const group = groups.get(key);
		if (group) group.items.push(report);
		else groups.set(key, { info, items: [report] });
	}
	// One reason per group and all affected names, even when the list is
	// folded. Omit ordinary successes, request bodies and document content.
	const diagnostics = Array.from(groups.values()).filter(({ items }) => !items[0]!.notice || items[0]!.result?.skippedImagePages)
		.map(({ info, items }) => [
			info.reason, info.message, info.count, info.capability,
			...items.map(item => item.filePath && "  • " + item.filePath),
		].filter(Boolean).join("\n"));
	const copyText = ["DSH Learn · " + t("File extraction"), ...diagnostics].join("\n\n");
	const confirmation = target && reports.includes(target) ? target.recognition : undefined;
	return (
		<section data-testid="notes-import-feedback" aria-label={t("File extraction")}
			className="ds ds-import-feedback w-[24rem] max-w-full overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl border border-(--ds-line) bg-(--ds-surface) shadow-lg">
			<div className="ds-row flex-wrap justify-end border-b border-(--ds-line) py-1 pr-1.5 pl-3.5">
				<strong className="text-[13px]">{t("File extraction")}</strong>
				{diagnostics.length > 0 && <DiagnosticCopy text={copyText} />}
				{reports.length > 0 && <Hint label={t("Close")} side="bottom">
					<button type="button" aria-label={t("Close")} data-testid="dismiss-import-feedback" onClick={dismiss}
						className="ds-icon">
						<X className="size-4" aria-hidden />
					</button>
				</Hint>}
			</div>
			{work && <FileQueue work={work} cancelWaiting={cancelWaiting} />}
			{reports.length > 0 && <div data-testid="import-report-list" tabIndex={0} role="region" aria-label={t("Error details")}
				className="max-h-[min(24dvh,10rem)] divide-y divide-(--ds-line) overflow-y-auto overscroll-contain text-[13px] select-text [overflow-wrap:anywhere]">
				{Array.from(groups, ([key, { info, items }]) => {
					const first = items[0]!;
					const Icon = first.notice ? CircleCheck : first.recognition ? ScanText : CircleAlert;
					const verbose = info.message.length > 140 || info.message.split("\n").length > 3;
					return <div key={key} className="flex gap-2.5 px-3.5 py-2.5">
						<Icon aria-hidden className={first.notice || first.recognition ? "mt-0.5 size-4 text-(--ds-active)" : "mt-0.5 size-4 text-(--ds-warn)"} />
						<div className="min-w-0 flex-1">
							<div role={first.notice || first.recognition ? "status" : "alert"}>
								{verbose ? <details>
									<summary className="cursor-pointer">{info.message.split("\n")[0]?.slice(0, 72)}…</summary>
									<div className="mt-2 whitespace-pre-wrap font-mono text-xs">{info.message}</div>
								</details> : info.message}
							</div>
							{info.count && <p className="mt-1 text-muted-foreground">{info.count}</p>}
							{info.capability && <div className="mt-1 font-medium">{info.capability}</div>}
							{info.settings && <button type="button" className="mt-1.5 font-medium underline underline-offset-4 hover:text-muted-foreground"
								onClick={() => settings.open(info.settings)}>{info.settings === "keys" ? t("Model settings") : t("Model assignments")}</button>}
							{items.length === 1 ? first.filePath && <ReportFileRow report={first} retry={retry} reviewScan={setTarget} /> : <details className="mt-1.5">
								<summary className="cursor-pointer text-muted-foreground">{t("Files")} · {items.length}</summary>
								{items.map((report, i) => <ReportFileRow key={i} report={report} retry={retry} reviewScan={setTarget} />)}
							</details>}
						</div>
					</div>;
				})}
			</div>}
			{target && confirmation && <HostDialog open onClose={() => setTarget(undefined)} initialFocusRef={cancel}
				aria-labelledby={title} aria-describedby={detail}
				backdropProps={{ className: "ds-access-backdrop" }}
				frame={<div data-testid="image-import-confirm" className="settings-dialog-pop ds flex max-h-[calc(100dvh-60px)] w-full min-w-0 max-w-[450px] flex-col overflow-y-auto rounded-[18px] border border-(--ds-line) bg-(--ds-surface) p-5 shadow-(--ds-shadow) max-[400px]:p-4" />}>
				<h2 id={title} className="shrink-0">{t("Send scanned pages for recognition?")}</h2>
				<div id={detail} tabIndex={0} className="mt-3 min-h-12 space-y-3 overflow-y-auto overscroll-contain leading-relaxed [overflow-wrap:anywhere]">
					<div>{t("DSH extracts text directly from PDFs with a text layer. In this PDF, DSH found only scanned images and no extractable text.")}</div>
					<div className="rounded-xl bg-(--ds-side) px-3.5 py-3">
						<strong>{target.filePath}</strong>
						<p className="mt-1">{t("Scanned pages")} {confirmation.pages}</p>
						<p className="mt-1 text-xs">{t("Extraction model")} · {confirmation.id} · {confirmation.provider}</p>
					</div>
					<div>{t("If you confirm, DSH will send each scanned page to the selected model as an image. Charges may apply. Make sure you have permission to share this document.")}</div>
					<p>{t("You can cancel and import a text-based PDF, or use an OCR tool such as MinerU to convert the scan to Markdown before importing it.")}</p>
				</div>
				<div className="mt-5 flex shrink-0 flex-wrap justify-end gap-2">
					<button type="button" ref={cancel} onClick={() => setTarget(undefined)} className="ds-button">{t("Cancel")}</button>
					<button type="button" data-testid="confirm-image-import" onClick={() => { setTarget(undefined); recognize(target); }}
						className="ds-button primary">{t("Send and recognize")}</button>
				</div>
			</HostDialog>}
		</section>
	);
}
