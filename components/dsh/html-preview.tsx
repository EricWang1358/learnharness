"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Play, Square, X } from "lucide-react";
import { HostDialog } from "../host-dialog";
import { useUiText } from "../ui-language";
import { Hint } from "@/components/ui/hint";

// The web client has no desktop bridge. Use an opaque-origin frame with no
// parent messaging API. Neither document loads remote scripts or styles.
function previewDocument(html: string, interactive: boolean) {
	const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'; " +
		"frame-src 'none'; worker-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; " +
		(interactive ? "script-src 'unsafe-inline';" : "script-src 'none';");
	return '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">' +
		'<meta http-equiv="Content-Security-Policy" content="' + policy + '">' + html;
}

/** The parent keys this view to a single course, file and revision. Never
 * transfer a decision to run scripts to a later version of the file. */
export function HtmlPreview({ filename, html }: { filename: string; html: string }) {
	const t = useUiText();
	const title = useId();
	const close = useRef<HTMLButtonElement>(null);
	const active = useRef<string | null>(null);
	const [running, setRunning] = useState<"desktop" | "web">();
	const [failed, setFailed] = useState(false);
	useEffect(() => () => {
		const ticket = active.current;
		active.current = null;
		if (ticket) void window.lh?.closeHtmlPreview?.(ticket).catch(() => {});
	}, []);
	const start = async () => {
		if (active.current || running) return;
		setFailed(false);
		const bridge = window.lh;
		if (!bridge?.openHtmlPreview || !bridge.closeHtmlPreview) {
			// Older desktop hosts must never silently downgrade after a denial.
			if (bridge?.platform) setFailed(true);
			else setRunning("web");
			return;
		}
		const ticket = crypto.randomUUID();
		active.current = ticket;
		setRunning("desktop");
		try {
			// Resolves when the isolated native window is closed.
			await bridge.openHtmlPreview(ticket, filename, html);
		} catch {
			if (active.current === ticket) setFailed(true);
		} finally {
			if (active.current === ticket) {
				active.current = null;
				setRunning(undefined);
			}
		}
	};
	const stop = () => {
		const ticket = active.current;
		if (ticket) void window.lh?.closeHtmlPreview?.(ticket).catch(() => {
			if (active.current === ticket) setFailed(true);
		});
		else setRunning(undefined);
	};
	return <>
		<div className="ds-row flex-wrap justify-between">
			<small className="min-w-0 flex-[1_1_150px]" role="status">
				{running === "desktop" ? t("交互预览已在独立窗口中打开。") : t("当前为静态预览。请只运行你信任的网页。")}
			</small>
			{running === "desktop"
				? <button type="button" className="ds-button" data-testid="stop-html-preview" onClick={stop}>
					<Square size={14} />{t("停止交互")}
				</button>
				: <button type="button" className="ds-button primary" data-testid="start-html-preview" onClick={() => void start()}>
					<Play size={14} />{t("启动交互")}
				</button>}
		</div>
		{failed && <p role="alert" className="ds-error">{t("无法控制交互预览，请重新打开文件或更新桌面应用。")}</p>}
		<iframe title={t("静态网页预览")} sandbox="" referrerPolicy="no-referrer" srcDoc={previewDocument(html, false)} />
		<details><summary>{t("查看源码")}</summary><pre>{html}</pre></details>
		{running === "web" && <HostDialog open onClose={stop} initialFocusRef={close} aria-labelledby={title}
			backdropProps={{ className: "ds-access-backdrop" }}
			frame={<div className="settings-dialog-pop ds flex h-full max-h-[900px] w-full max-w-[1200px] flex-col overflow-hidden rounded-2xl border border-(--ds-line) bg-(--ds-surface) shadow-(--ds-shadow)" />}>
			<div className="ds-row shrink-0 border-b border-(--ds-line) px-4 py-2">
				<strong className="shrink-0">{t("交互预览")}</strong>
				<span id={title} className="flex-1 truncate" title={filename}>{filename}</span>
				<Hint label={t("停止交互")} binding="escape" side="left">
					<button type="button" ref={close} className="ds-icon" data-testid="stop-html-preview" onClick={stop} aria-label={t("停止交互")}><X size={17} /></button>
				</Hint>
			</div>
			<iframe title={t("交互预览")} className="min-h-0 w-full flex-1 bg-white" sandbox="allow-scripts"
				allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"
				referrerPolicy="no-referrer" srcDoc={previewDocument(html, true)} />
		</HostDialog>}
	</>;
}
