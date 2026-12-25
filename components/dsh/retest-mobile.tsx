"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ChevronRight, Download, FileText, Paperclip, Smartphone, X } from "lucide-react";
import {
	STUDY_PACK_LIMITS as LIMITS, StudyPackError, readStudyPack, type RetestQuestion, type RetestRef, type StudyMaterial,
} from "@/src/core";
import { paperText } from "../../integrations/dsh-go-learnh/editor/paper-file.js";
import { offlineDocument } from "../../integrations/dsh-go-learnh/player/document.js";
import { downloadFile } from "../artifacts/download";
import { HostDialog } from "../host-dialog";
import { useUiLanguage, useUiText } from "../ui-language";
import { CoursePhonePicker, type MobileCourse } from "./mobile-course";
import { mobilePack, packFilename } from "./mobile-pack";
import { readMobileTool, type MobileTool } from "./mobile-tools";
import { errorText, workspaceRequest } from "./workspace";
import { Hint } from "@/components/ui/hint";

export function MobileBeta({ full = false }: { full?: boolean }) {
	const t = useUiText();
	const label = t("Beta 测试版 · 可选");
	return <span className="ds-mobile-beta" title={full ? undefined : label}>{full ? label : "Beta"}</span>;
}

export function MobileExport({ space, items, locked }: { space?: string; items: RetestRef[]; locked: boolean }) {
	const t = useUiText();
	const [open, setOpen] = useState(false);
	return <>
		<button type="button" className="ds-link" data-testid="retest-mobile" disabled={locked}
			aria-haspopup="dialog" onClick={() => setOpen(true)}><Smartphone size={14} />{t("带到手机")}<MobileBeta /></button>
		{open && <RetestMobile space={space} items={items} close={() => setOpen(false)} />}
	</>;
}

export function RetestMobile({ space, items, course, close }: { space?: string; close: () => void } & (
	{ items: RetestRef[]; course?: never } | { items?: never; course: MobileCourse }
)) {
	const t = useUiText();
	const english = useUiLanguage() === "en";
	const id = useId();
	const heading = useRef<HTMLHeadingElement>(null);
	const notice = useRef<HTMLParagraphElement>(null);
	const picker = useRef<HTMLInputElement>(null);
	const pending = useRef<AbortController | null>(null);
	const [picked, choose] = useState<string[]>([]);
	const count = items?.length ?? picked.length;
	const hasQuestions = count > 0;
	const [title, setTitle] = useState(() => t(course ? "课程复习" : hasQuestions ? "错题复测" : "阅读资料") + " " + new Date().toLocaleDateString("sv-SE"));
	const [references, include] = useState(true);
	const [format, setFormat] = useState<"json" | "html" | "zip">("json");
	const [recall, think] = useState(true);
	const [materials, attach] = useState<StudyMaterial[]>([]);
	const [busy, working] = useState(false);
	const [error, fail] = useState("");
	const [saved, show] = useState("");
	const [tool, setTool] = useState("");
	const reset = () => { fail(""); show(""); setTool(""); };
	useEffect(() => () => pending.current?.abort(), []);
	useEffect(() => {
		if (error || saved) notice.current?.scrollIntoView({ block: "nearest" });
	}, [error, saved]);

	async function run(task: (signal: AbortSignal) => Promise<void>) {
		if (pending.current) return;
		const controller = new AbortController();
		pending.current = controller;
		working(true);
		reset();
		try {
			await task(controller.signal);
		} catch (e) {
			if (!controller.signal.aborted) fail(e instanceof StudyPackError ? e.explain(english) : t(errorText(e)));
		} finally {
			if (pending.current === controller) {
				pending.current = null;
				working(false);
			}
		}
	}

	function add(files: File[]) {
		if (!files.length) return;
		void run(async signal => {
			if (materials.length + files.length > LIMITS.materials) {
				throw new Error(t("最多附 12 份资料，整份题单不能超过 1 MiB。"));
			}
			const next: StudyMaterial[] = [];
			const encoder = new TextEncoder();
			let size = encoder.encode(JSON.stringify(materials)).length;
			for (const file of files) {
				if (!/\.(md|markdown|txt|docx)$/i.test(file.name)) throw new Error(t("请选择纯文字 Word、Markdown 或 TXT 资料。"));
				const data = encoder.encode(await paperText(file));
				signal.throwIfAborted();
				size += data.length;
				if (size > LIMITS.bytes) throw new Error(t("最多附 12 份资料，整份题单不能超过 1 MiB。"));
				next.push(...readStudyPack(data, file.name.replace(/\.docx$/i, ".txt")).materials);
			}
			attach([...materials, ...next]);
		});
	}

	async function fromKit(kind: MobileTool, signal: AbortSignal) {
		try {
			const asset = await readMobileTool(kind, AbortSignal.any([signal, AbortSignal.timeout(15000)]));
			signal.throwIfAborted();
			return asset;
		} catch {
			throw new Error(t("无法读取随附文件。请使用完整的 DSH 桌面版，仍可保存 JSON 题单。"));
		}
	}

	function save() {
		void run(async signal => {
			const source = hasQuestions ? await workspaceRequest<RetestQuestion[]>(course ? {
				action: "course-phone-export", course: course.id, space: space ?? null, ids: picked, references,
			} : {
				action: "retest-export", space, items: items.map(({ id, course }) => ({ id, course })),
			}, AbortSignal.any([signal, AbortSignal.timeout(30000)])) : [];
			signal.throwIfAborted();
			if (source.length !== count) throw new Error(t("题目数量有变化，请重新选择。"));
			const pack = mobilePack(title, source, materials, references, recall);
			const filename = packFilename(pack.title).replace(/\.json$/, "." + format);
			if (format !== "json") {
				const { bytes } = await fromKit("player", signal);
				signal.throwIfAborted();
				const shell = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
				const html = offlineDocument(shell, pack);
				if (format === "zip") {
					const [plugin, { phoneArchive }] = await Promise.all([fromKit("plugin", signal), import("./mobile-archive")]);
					signal.throwIfAborted();
					const zip = await phoneArchive(JSON.stringify(pack), html, plugin, english);
					signal.throwIfAborted();
					downloadFile(filename, zip, "application/zip");
				} else downloadFile(filename, html, "text/html;charset=utf-8");
			} else {
				downloadFile(filename, JSON.stringify(pack), "application/json");
			}
			show(filename);
		});
	}

	function getTool(kind: "plugin" | "editor") {
		void run(async signal => {
			const asset = await fromKit(kind, signal);
			signal.throwIfAborted();
			downloadFile(asset.name, asset.bytes, "application/octet-stream");
			setTool(asset.name);
		});
	}

	return <HostDialog open initialFocusRef={heading} aria-labelledby={id}
		onClose={() => { pending.current?.abort(); close(); return "closed"; }}
		frame={<div className="settings-dialog-pop ds ds-mobile-export" data-testid="retest-mobile-dialog" />} backdropProps={{ className: "ds-shade" }}>
		<header>
			<Smartphone size={20} /><h2 ref={heading} id={id} tabIndex={-1}>{t("带到手机")}<MobileBeta full /></h2>
			<Hint label={t("关闭")} binding="escape" side="left">
				<button type="button" className="ds-icon" aria-label={t("关闭")} onClick={close}><X size={17} /></button>
			</Hint>
		</header>
		<div className="ds-mobile-content">
			{course ? <CoursePhonePicker course={course} space={space} selected={picked} busy={busy}
				change={ids => { choose(ids); reset(); }} /> :
				<p>{hasQuestions ? t("按列表顺序导出 {count} 道原题。只在本机生成文件，复测进度保持不变。").replace("{count}", String(count))
					: t("还没有选题。可以直接附上阅读资料，或返回列表勾选错题。")}</p>}
			<label className="ds-mobile-title">{t("题单名称")}
				<input data-testid="mobile-title" maxLength={LIMITS.title} value={title} disabled={busy}
					onChange={e => { setTitle(e.target.value); reset(); }} />
			</label>
			<fieldset className="ds-mobile-format" disabled={busy}>
				<legend className="sr-only">{t("导出格式")}</legend>
				<label><input type="radio" name={id} data-testid="mobile-format-json" checked={format === "json"}
					onChange={() => { setFormat("json"); reset(); }} />{t("DSH Go 题单")}</label>
				<label><input type="radio" name={id} data-testid="mobile-format-html" checked={format === "html"}
					onChange={() => { setFormat("html"); reset(); }} />{t("离线网页")}</label>
				<label><input type="radio" name={id} data-testid="mobile-format-zip" checked={format === "zip"}
					onChange={() => { setFormat("zip"); reset(); }} />{t("打包 ZIP")}</label>
			</fieldset>
			{hasQuestions && <>
				<label><input type="checkbox" data-testid="mobile-reference" checked={references} disabled={busy}
					onChange={e => { include(e.target.checked); reset(); }} />
					<span>{t("附上已有的标准答案和解析")}{references && <small>{t("文件中可直接看到答案，请只传给自己的设备。")}</small>}</span>
				</label>
				<label><input type="checkbox" checked={recall} disabled={busy} data-testid="mobile-recall"
					onChange={e => { think(e.target.checked); reset(); }} />
					<span>{t("适合回想的单选题先隐藏选项")}</span>
				</label>
			</>}
			<div className="ds-mobile-files">
				<input hidden type="file" ref={picker} accept=".txt,.md,.markdown,.docx" multiple data-testid="mobile-attachments"
					onChange={e => { add(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
				<button type="button" className="ds-button" disabled={busy || materials.length >= LIMITS.materials}
					onClick={() => picker.current?.click()}><Paperclip size={15} />{t("附加资料")}</button>
				<small>{t("纯文字 DOCX、Markdown 或 TXT，题单总计不超过 1 MiB")}</small>
			</div>
			{!!materials.length && <ul>{materials.map((m, i) =>
				<li key={i}><FileText size={15} /><span>{m.title}</span>
					<Hint label={t("移除")} side="left">
						<button type="button" className="ds-icon" aria-label={t("移除") + " " + m.title}
							onClick={() => { attach(materials.filter((_, j) => j !== i)); reset(); }} disabled={busy}><X size={15} /></button>
					</Hint>
				</li>)}</ul>}
			<div className="ds-mobile-tip">
				{saved && <p ref={notice} role="status" data-testid="mobile-saved"><strong>{t("已请求保存")} · {saved}</strong></p>}
				<p>{format === "zip" ? t("一次带走题单、离线网页、安卓插件和安装说明。手机上只解压外层 ZIP。")
					: format === "html" ? t("把 HTML 文件传到手机，用浏览器打开即可离线使用。保留原文件，之后可以按复习清单选题。")
					: t("把 JSON 文件传到手机，在 DSH Go 的「全部功能 → 随身练习」里点「导入题单或资料」。")}</p>
				{hasQuestions && <small>{t("练习进度不会自动同步。请保留原题单，回到电脑后可按手机复习清单选题。")}</small>}
				<details className="ds-mobile-help" open={format === "json" && !course && !hasQuestions}>
					<summary data-testid="mobile-help"><ChevronRight size={15} />{t("首次使用？安装插件或自己编题")}</summary>
					<p>{t("把 .tgz 原样传到安卓手机。在 DSH Go 启动本机引擎，进入「设置 → 插件 → 已安装 → 从本地导入」。按提示重启引擎。")}</p>
					<button type="button" className="ds-button" data-testid="mobile-plugin" disabled={busy}
						onClick={() => getTool("plugin")}><Download size={14} />{t("保存安卓插件")}</button>
					<p>{t("也可以在电脑浏览器打开制题页，自编题单或把 JSON 转成能直接练习的离线网页。")}</p>
					<button type="button" className="ds-button" data-testid="mobile-editor" disabled={busy}
						onClick={() => getTool("editor")}><Download size={14} />{t("保存离线制题页")}</button>
					{tool && <strong data-testid="mobile-tool-saved" role="status">{t("已请求保存")} · {tool}</strong>}
				</details>
			</div>
			{error && <p ref={notice} role="alert" className="ds-error">{error}</p>}
		</div>
		<footer>
			{hasQuestions && <small data-testid="mobile-summary">
				{t("已选 {count} 题").replace("{count}", String(count))} · {t(references ? "附已有答案" : "不附答案")}
			</small>}
			<button type="button" className="ds-button" data-testid="mobile-back" onClick={close}>{t(course ? "关闭" : "返回选题")}</button>
			<button type="button" className="ds-button primary" data-testid="mobile-save"
				disabled={busy || !title.trim() || (!hasQuestions && !materials.length)} onClick={save}>
				<Download size={16} />{t(busy ? "正在准备…" : saved ? "再次保存" : format === "zip" ? "保存 ZIP"
					: format === "html" ? "保存离线网页" : hasQuestions ? "保存题单" : "保存资料")}
			</button>
		</footer>
	</HostDialog>;
}
