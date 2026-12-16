"use client";
import { ChevronDown, Settings2 } from "lucide-react";
import { LOCAL_DICTATION_ENGINES, isDictationEngineId, isLocalDictationEngine, type DictationEngineId } from "@/src/core";
import { useDictationActive } from "@/components/dictation-state";
import { useDictationLanguage } from "@/components/dictation-preference";

export const sources: Record<DictationEngineId, { label: string; hint: string; docs?: string }> = {
	sensevoice: { label: "SenseVoice Small", hint: "默认 · 快速识别普通话、粤语、英语、日语、韩语" },
	"whisper-turbo": { label: "Whisper large-v3-turbo", hint: "多语言 · 对内存和处理器要求较高" },
	parakeet: { label: "Parakeet v3", hint: "支持 25 种欧洲语言" },
	siliconflow: { label: "硅基流动", hint: "SenseVoiceSmall · 提供免费档，额度以服务商为准", docs: "https://cloud.siliconflow.cn/account/ak" },
	groq: { label: "Groq", hint: "Whisper · 免费档有时长和请求次数限制", docs: "https://console.groq.com/keys" },
	"gemini-asr": { label: "Gemini", hint: "Gemini 3.5 Transcribe · 免费档内容可用于改进 Google 产品", docs: "https://aistudio.google.com/apikey" },
	openai: { label: "OpenAI", hint: "gpt-transcribe · 使用 API 账户额度", docs: "https://platform.openai.com/api-keys" },
	deepgram: { label: "Deepgram", hint: "边录边上传 · 停止后插入文字，取消无法收回已发送的录音", docs: "https://console.deepgram.com/" },
	custom: { label: "自定义转写服务", hint: "兼容 OpenAI /audio/transcriptions 接口。音频会发送到填写的地址。" },
};
export const CLOUD = (Object.keys(sources) as DictationEngineId[]).filter(id => !isLocalDictationEngine(id));
export const micKey = "dsh.voice.inputDevice";
export function selectedMic() {
	try { return localStorage.getItem(micKey) || ""; } catch { return ""; }
}

export function VoiceSourcePicker({ openSettings, compact = false }: { openSettings?: () => void; compact?: boolean }) {
	const { selectedEngine, savePatch, saving, error } = useDictationLanguage();
	const active = useDictationActive();
	const selected = selectedEngine && sources[selectedEngine];
	return <span className="inline-flex min-w-0 items-center gap-1">
		<label className="relative flex min-w-0 cursor-pointer items-center gap-1 text-xs" title={selected ? selected.label + " · " + selected.hint : "选择语音服务"}>
			<span className="truncate">{selectedEngine ? (isLocalDictationEngine(selectedEngine) ? "本机" : "上传") : "语音"}
				{!compact && selected && <span className="ds-voice-model"> · {selected.label}</span>}</span>
			<ChevronDown size={12}/>
			<select className="absolute inset-0 h-full w-full cursor-pointer opacity-0" aria-label="选择语音识别服务" value={selectedEngine ?? ""}
				disabled={!selectedEngine || active || saving} onChange={e => {
					const engine = e.target.value;
					if (isDictationEngineId(engine)) void savePatch({ engine });
				}}>
				<optgroup label="本机识别 · 不上传">{LOCAL_DICTATION_ENGINES.map(id => <option key={id} value={id}>{sources[id].label}</option>)}</optgroup>
				<optgroup label="手动上传录音 · 可能产生费用">{CLOUD.map(id => <option key={id} value={id}>{sources[id].label} · {sources[id].hint}</option>)}</optgroup>
			</select>
		</label>
		{openSettings && <button type="button" className="rounded p-1 hover:bg-accent" aria-label="语音输入设置" title="语音输入设置" onClick={openSettings}><Settings2 size={14}/></button>}
		{error && <small role="alert">请检查语音设置</small>}
	</span>;
}
