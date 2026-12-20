"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Download, FileText, Paperclip, Smartphone, X } from "lucide-react";
import {
	STUDY_PACK_LIMITS as LIMITS, StudyPackError, readStudyPack, type RetestQuestion, type RetestRef, type StudyMaterial,
} from "@/src/core";
import { downloadFile } from "../artifacts/download";
import { HostDialog } from "../host-dialog";
import { useUiLanguage, useUiText } from "../ui-language";
import { mobilePack, packFilename } from "./mobile-pack";
import { errorText, workspaceRequest } from "./workspace";

export function RetestMobile({ space, items, close }: { space?: string; items: RetestRef[]; close: () => void }) {
	const t = useUiText();
	const english = useUiLanguage() === "en";
	const id = useId();
	const heading = useRef<HTMLHeadingElement>(null);
	const picker = useRef<HTMLInputElement>(null);
	const pending = useRef<AbortController | null>(null);
	const [title, setTitle] = useState(() => t("错题复测") + " " + new Date().toLocaleDateString("sv-SE"));
	const [references, include] = useState(true);
	const [recall, think] = useState(true);
	const [materials, attach] = useState<StudyMaterial[]>([]);
	const [busy, working] = useState(false);
	const [error, fail] = useState("");
	const [saved, show] = useState("");
	const reset = () => { fail(""); show(""); };
	useEffect(() => () => pending.current?.abort(), []);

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
			if (materials.length + files.length > LIMITS.materials || files.reduce((n, f) => n + f.size, 0) > LIMITS.bytes) {
				throw new Error(t("最多附 12 份资料，整份题单不能超过 1 MiB。"));
			}
			const next: StudyMaterial[] = [];
			for (const file of files) {
				if (!/\.(md|markdown|txt)$/i.test(file.name)) throw new Error(t("仅可附加 Markdown 或 TXT 资料。"));
				const data = new Uint8Array(await file.arrayBuffer());
				signal.throwIfAborted();
				next.push(...readStudyPack(data, file.name).materials);
			}
			attach([...materials, ...next]);
		});
	}

	function save() {
		void run(async signal => {
			const source = await workspaceRequest<RetestQuestion[]>({
				action: "retest-export", space, items: items.map(({ id, course }) => ({ id, course })),
			}, AbortSignal.any([signal, AbortSignal.timeout(30000)]));
			signal.throwIfAborted();
			if (source.length !== items.length) throw new Error(t("题目数量有变化，请重新选择。"));
			const pack = mobilePack(title, source, materials, references, recall);
			const filename = packFilename(pack.title);
			downloadFile(filename, JSON.stringify(pack), "application/json");
			show(filename);
		});
	}

	return <HostDialog open initialFocusRef={heading} aria-labelledby={id}
		onClose={() => { pending.current?.abort(); close(); return "closed"; }}
		frame={<div className="ds ds-mobile-export" data-testid="retest-mobile-dialog" />} backdropProps={{ className: "ds-shade" }}>
		<header>
			<Smartphone size={20} /><h2 ref={heading} id={id} tabIndex={-1}>{t("带到手机")}</h2>
			<button type="button" className="ds-icon" aria-label={t("关闭")} onClick={close}><X size={17} /></button>
		</header>
		<div className="ds-mobile-content">
			<p>{t("按列表顺序导出 {count} 道原题。只在本机生成文件，复测进度保持不变。").replace("{count}", String(items.length))}</p>
			<label className="ds-mobile-title">{t("题单名称")}
				<input data-testid="mobile-title" maxLength={LIMITS.title} value={title} disabled={busy}
					onChange={e => { setTitle(e.target.value); reset(); }} />
			</label>
			<label><input type="checkbox" data-testid="mobile-reference" checked={references} disabled={busy}
				onChange={e => { include(e.target.checked); reset(); }} />
				<span>{t("附上已有的标准答案和解析")}{references && <small>{t("文件中可直接看到答案，请只传给自己的设备。")}</small>}</span>
			</label>
			<label><input type="checkbox" checked={recall} disabled={busy} data-testid="mobile-recall"
				onChange={e => { think(e.target.checked); reset(); }} />
				<span>{t("适合回想的单选题先隐藏选项")}</span>
			</label>
			<div className="ds-mobile-files">
				<input hidden type="file" ref={picker} accept=".txt,.md,.markdown" multiple data-testid="mobile-attachments"
					onChange={e => { add(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
				<button type="button" className="ds-button" disabled={busy || materials.length >= LIMITS.materials}
					onClick={() => picker.current?.click()}><Paperclip size={15} />{t("附加资料")}</button>
				<small>{t("Markdown 或 TXT，题单总计不超过 1 MiB")}</small>
			</div>
			{!!materials.length && <ul>{materials.map((m, i) =>
				<li key={i}><FileText size={15} /><span>{m.title}</span>
					<button type="button" className="ds-icon" aria-label={t("移除") + " " + m.title}
						onClick={() => { attach(materials.filter((_, j) => j !== i)); reset(); }} disabled={busy}><X size={15} /></button>
				</li>)}</ul>}
			<div className="ds-mobile-tip">
				{saved && <strong role="status" data-testid="mobile-saved">{t("已请求保存")} · {saved}</strong>}
				<p>{t("把 JSON 文件传到手机，打开 DSH-go 的「LearnH 随身练习」，选择「导入题单或资料」。")}</p>
			</div>
			{error && <p role="alert" className="ds-error">{error}</p>}
		</div>
		<footer>
			<button type="button" className="ds-button" data-testid="mobile-back" onClick={close}>{t("返回选题")}</button>
			<button type="button" className="ds-button primary" data-testid="mobile-save" disabled={busy || !title.trim()} onClick={save}>
				<Download size={16} />{t(busy ? "正在准备…" : saved ? "再次保存" : "保存题单")}
			</button>
		</footer>
	</HostDialog>;
}
