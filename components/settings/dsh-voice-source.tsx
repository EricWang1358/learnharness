"use client";
import { useUiText } from "../ui-language";
import { Hint } from "@/components/ui/hint";
import { DshPicker } from "../dsh/picker";
import { AlertCircle, Settings2 } from "lucide-react";
import { LOCAL_DICTATION_ENGINES, isDictationEngineId, isLocalDictationEngine, type DictationEngineId } from "@/src/core";
import { useDictationActive } from "@/components/dictation-state";
import { useDictationLanguage } from "@/components/dictation-preference";

export const sources: Record<DictationEngineId, { label: string; hint: string; docs?: string }> = {
	sensevoice: { label: "SenseVoice Small", hint: "默认 · 快速识别普通话、粤语、英语、日语、韩语" },
	"qwen3-asr": { label: "Qwen3-ASR 1.7B Q8", hint: "适合中英混说和专业术语，使用 NVIDIA 显卡识别。" },
	"qwen3-asr-q4": { label: "Qwen3-ASR 1.7B Q4_K", hint: "本机中英混说，显存占用更低。" },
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
	const uiText = useUiText();
	const { selectedEngine, availableEngines = [], savePatch, saving, error } = useDictationLanguage();
	const active = useDictationActive();
	const local = LOCAL_DICTATION_ENGINES.filter(id => availableEngines.includes(id));
	const cloud = CLOUD.filter(id => availableEngines.includes(id));
	if (!local.length && !cloud.length) {
		if (!openSettings) return null;
		const label = error ? uiText("请检查语音设置") : uiText("配置语音输入");
		return <Hint label={label}><button type="button" data-testid="dsh-voice-setup" className="inline-flex h-[30px] shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-xs hover:bg-accent"
			aria-label={label} onClick={openSettings}>
			{error && <AlertCircle className="size-3.5 text-destructive" aria-hidden />}
			{uiText("设置语音")}
		</button></Hint>;
	}
	const selected = selectedEngine && availableEngines.includes(selectedEngine) ? sources[selectedEngine] : null;
	return <span className="inline-flex min-w-0 items-center gap-1">
		<DshPicker variant="compact" className="text-xs" side="up" testId="dsh-voice-picker" label={uiText("选择语音识别服务")}
			title={selected ? uiText(selected.label) + " · " + uiText(selected.hint) : uiText("选择语音服务")}
			value={selected && selectedEngine ? selectedEngine : ""} disabled={active || saving} onChange={engine => {
				if (isDictationEngineId(engine) && availableEngines.includes(engine)) void savePatch({ engine });
			}} options={[
				...local.map(value => ({ value, group: uiText("本机识别 · 不上传"), label: uiText(sources[value].label) })),
				...cloud.map(value => ({ value, group: uiText("手动上传录音 · 可能产生费用"), label: uiText(sources[value].label), hint: uiText(sources[value].hint) })),
			]}>
			<span className="truncate">{selected && selectedEngine ? (isLocalDictationEngine(selectedEngine) ? uiText("本机") : uiText("上传")) : uiText("语音")}
				{!compact && selected && <span className="ds-voice-model"> · {uiText(selected.label)}</span>}</span>
		</DshPicker>
		{openSettings && <Hint label={uiText("语音输入设置")}><button type="button" className="ds-voice-settings inline-flex items-center justify-center rounded p-1 hover:bg-accent" aria-label={uiText("语音输入设置")} onClick={openSettings}><Settings2 size={14}/></button></Hint>}
		{error && openSettings && <span role="alert" title={uiText("请检查语音设置")}>
			<AlertCircle className="size-3.5 text-destructive" aria-hidden /><span className="sr-only">{uiText("请检查语音设置")}</span>
		</span>}
	</span>;
}
