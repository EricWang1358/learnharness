"use client";

import { useEffect, useRef, useState } from "react";
import { CheckIcon, NetworkIcon, Undo2Icon } from "lucide-react";
import type { KnowledgeLinkProposal } from "@/src/core";
import { useUiText } from "@/components/ui-language";
import { Button } from "@/components/ui/button";
import { errorText, workspaceRequest } from "./workspace";

export function StudyLinkPreview({ course, proposal }: { course: string; proposal: KnowledgeLinkProposal }) {
	const t = useUiText();
	const [saved, setSaved] = useState<boolean>();
	const [pending, setPending] = useState<"status" | "save" | "undo" | null>(null);
	const [error, setError] = useState("");
	const [undone, setUndone] = useState(false);
	const statusRequest = useRef<AbortController | null>(null);
	const writing = useRef(false);
	const batch = proposal.id;
	useEffect(() => {
		const refresh = () => {
			if (writing.current) return;
			statusRequest.current?.abort();
			const controller = statusRequest.current = new AbortController();
			void workspaceRequest<{ saved: boolean }>({ action: "study-links", course, batch, operation: "status" }, controller.signal)
				.then(result => {
					if (controller.signal.aborted) return;
					setSaved(result.saved);
					setError("");
				}).catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
		};
		refresh();
		window.addEventListener("focus", refresh);
		return () => { window.removeEventListener("focus", refresh); statusRequest.current?.abort(); };
	}, [course, batch]);

	async function update() {
		// A status read started on window focus can return after a save or undo.
		// Never let it switch the button back to the previous operation.
		if (writing.current) return;
		writing.current = true;
		statusRequest.current?.abort();
		const operation = saved === undefined ? "status" : saved ? "undo" : "save";
		setPending(operation);
		setError("");
		try {
			const result = await workspaceRequest<{ saved: boolean }>({ action: "study-links", course, batch, operation });
			setSaved(result.saved);
			setUndone(operation === "undo");
		} catch (e) { setError(errorText(e)); }
		finally { writing.current = false; setPending(null); }
	}
	return <section data-testid="study-links-preview" className="my-3 max-w-2xl overflow-hidden rounded-xl border bg-card text-sm">
		<div className="flex flex-wrap items-center gap-2 px-4 py-3">
			<NetworkIcon aria-hidden className="size-4 text-muted-foreground" />
			<strong>{t("知识点串联")}</strong>
			<span className="text-xs text-muted-foreground">{t(proposal.scope === "global" ? "全局图谱" : "本课工作区")} · {t("串联虚线")} {proposal.links.length}</span>
		</div>
		<ol className="max-h-[min(40vh,22rem)] divide-y overflow-y-auto overscroll-contain border-y">
			{proposal.links.map(link => <li key={JSON.stringify([link.from, link.to])} className="px-4 py-3 [overflow-wrap:anywhere]">
				<div className="font-medium">{link.fromTitle}<span aria-hidden className="mx-2 inline-block w-7 align-middle border-t border-dashed border-muted-foreground" /><span className="sr-only"> · </span>{link.toTitle}</div>
				<div className="mt-1 text-sm leading-relaxed text-muted-foreground">{link.reason}</div>
			</li>)}
		</ol>
		<div className="flex flex-wrap items-center gap-3 px-4 py-3">
			<div role="status" aria-live="polite" className="min-w-0 flex-1 basis-52 text-xs leading-relaxed text-muted-foreground">
				{error ? <span className="text-destructive">{t(error)}</span>
					: pending === "save" ? t("正在保存串联…") : pending === "undo" ? t("正在撤销串联…")
					: saved === undefined ? t("正在核对串联状态…")
					: saved ? <><CheckIcon aria-hidden className="mr-1 inline size-3.5" />{t("已保存。可在学习图谱中点开节点查看理由。")}</>
					: undone ? t("已撤销本批虚线。") : t("仅供预览。保存后不改变先修关系、推理链或掌握度。")}
			</div>
			<Button type="button" size="sm" disabled={pending !== null || (saved === undefined && !error)} onClick={update}
				data-testid="study-links-action" variant={saved ? "outline" : "default"}>
				{saved && <Undo2Icon aria-hidden className="size-3.5" />}
				{t(saved === undefined ? "Retry" : saved ? "撤销本批虚线" : "Confirm save")}
			</Button>
		</div>
	</section>;
}
