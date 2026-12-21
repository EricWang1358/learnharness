"use client";
import { DshPicker } from "./picker";
import { useUiText } from "../ui-language";
import { useState } from "react";
import type { AssistantModel, DshPanel } from "@/src/core";
import { useWorkspace } from "./workspace";

type Model = AssistantModel & { name: string };
export type AssistantCatalog = NonNullable<DshPanel["subagent"]> & { models: Model[]; catalog: Model[] };
type Props = { value: AssistantCatalog; update: (data: AssistantCatalog) => void };
const key = (model?: AssistantModel) => model ? JSON.stringify([model.provider, model.model]) : "";
const route = ({ provider, model }: AssistantModel) => ({ provider, model });
const limitsDraft = (limits: NonNullable<AssistantCatalog["limits"]>, revision: number) =>
	({ revision, depth: String(limits.maxDepth), cap: String(limits.maxActiveSubagents) });

function Limits({ value, update }: Props) {
	const uiText = useUiText();
	const w = useWorkspace()!;
	const revision = value.limitsRevision!;
	const [draft, setDraft] = useState(() => limitsDraft(value.limits!, revision));
	// A new revision without a local acknowledgement resets the form, as the
	// old keyed remount did. A local acknowledgement advances the draft below.
	if (draft.revision !== revision) setDraft(limitsDraft(value.limits!, revision));
	const { depth, cap } = draft;
	const edit = (field: "depth" | "cap", text: string) => setDraft(previous => ({ ...previous, [field]: text }));
	const [busy, wait] = useState(false);
	const valid = /^\d+$/.test(depth) && /^\d+$/.test(cap) && Number.isSafeInteger(+depth) && Number.isSafeInteger(+cap) && +cap >= 1;
	const changed = +depth !== value.limits!.maxDepth || +cap !== value.limits!.maxActiveSubagents;
	const save = async () => {
		if (!valid || busy || !changed) return;
		wait(true);
		const next = await w.act<AssistantCatalog>({ action:"assistant-limits", revision,
			maxDepth:+depth, maxActiveSubagents:+cap }, uiText("已更新 DSH 子代理运行限制"));
		if (next) {
			if (next.limits && next.limitsRevision !== undefined) {
				const accepted = limitsDraft(next.limits, next.limitsRevision);
				setDraft(latest => latest.revision !== revision ? latest : {
					revision: accepted.revision,
					depth: latest.depth === depth ? accepted.depth : latest.depth,
					cap: latest.cap === cap ? accepted.cap : latest.cap,
				});
			}
			update(next);
		}
		wait(false);
	};
	return <div className="ds-group" data-testid="dsh-delegation-limits">
		<strong>{uiText("运行限制")}</strong>
		<label className="ds-row">{uiText("委派深度")}<input type="number" min={0} step={1} value={depth} onChange={e => edit("depth", e.target.value)} /></label>
		<label className="ds-row">{uiText("每课并发上限")}<input type="number" min={1} step={1} value={cap} onChange={e => edit("cap", e.target.value)} /></label>
		<p>{!valid ? uiText("请填写整数，深度至少为 0，并发上限至少为 1。") : +depth === 0 ? uiText("深度为 0 时不能启动新助教。")
			: uiText("助教占用一层委派深度。超出并发上限的任务排队等候，调低上限不会中断正在运行的任务。")}</p>
		<button className="ds-button" disabled={busy || !valid || !changed} onClick={() => void save()}>{uiText("保存运行限制")}</button>
	</div>;
}

function Routes({ value, update }: Props) {
	const uiText = useUiText();
	const w = useWorkspace()!;
	const [defaultId, edit] = useState(key(value.defaultModel));
	const [restricted, restrict] = useState(!!value.allowedModels);
	const [selected, select] = useState(() => new Set(value.allowedModels?.map(key)));
	const [busy, wait] = useState(false);
	const allowed = value.catalog.filter(m => selected.has(key(m)));
	const missing = restricted && allowed.length !== selected.size;
	const current = value.catalog.find(m => key(m) === defaultId);
	const valid = (!defaultId || current) && (!restricted || !!allowed.length) && !missing;
	const save = async () => {
		if (!valid || busy) return;
		wait(true);
		const next = await w.act<AssistantCatalog>({ action:"assistant-routes", revision:value.routesRevision,
			defaultModel:current ? route(current) : null, allowedModels:restricted ? allowed.map(route) : null }, uiText("已保存 DSH 子代理模型设置"));
		if (next) update(next);
		wait(false);
	};
	return <div className="ds-group" data-testid="dsh-delegation-routes">
		<label className="ds-row"><span>{uiText("默认模型")}</span><DshPicker label={uiText("默认模型")} value={defaultId} onChange={edit} options={[
			{ value: "", label: uiText("沿用主模型") },
			...(defaultId && !current ? [{ value: defaultId, disabled: true, label: uiText("原模型不可用，请重新选择") }] : []),
			...value.catalog.map(m => ({ value: key(m), label: (m.name || m.model) + " · " + m.provider })),
		]} /></label>
		<label className="ds-check"><input type="checkbox" checked={restricted} onChange={e => restrict(e.target.checked)} />{uiText("允许代理在指定列表中选择子代理模型")}</label>
		{restricted && <div className="ds-allowed">{value.catalog.map(m => <label className="ds-check" key={key(m)}>
			<input type="checkbox" checked={selected.has(key(m))} onChange={e => {
				const next = new Set(selected);
				if (e.target.checked) next.add(key(m)); else next.delete(key(m));
				select(next);
			}} />{m.name || m.model} · {m.provider}
		</label>)}</div>}
		{missing && <button className="ds-button" onClick={() => select(new Set(allowed.map(key)))}>{uiText("从列表移除不可用的模型")}</button>}
		<p>{restricted && !allowed.length ? uiText("请至少勾选一个可用模型。") : uiText("代理没指定模型时使用默认模型。按角色指定的模型优先，启用列表后仅可从列表中指定。")}</p>
		<button className="ds-button" disabled={!valid || busy} onClick={() => void save()}>{uiText("保存子代理模型")}</button>
	</div>;
}

export function SubagentSettings({ value, update }: Props) {
	const uiText = useUiText();
	if (value.routesRevision === undefined && value.limitsRevision === undefined) return null;
	return <details className="ds-group ds-subagents">
		<summary>{uiText("DSH 子代理设置")}</summary>
		<p>{uiText("这些设置会应用于学习版内的 DSH 会话。当前助教的角色分工保留在上方。")}</p>
		{value.routesRevision !== undefined && <Routes key={"routes-" + value.routesRevision} value={value} update={update} />}
		{value.limits && value.limitsRevision !== undefined && <Limits value={value} update={update} />}
	</details>;
}
