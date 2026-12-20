"use client";

import { CopyTextButton } from "../dsh/diagnostic-copy";
import { useUiLanguage } from "../ui-language";
import { useDictationLanguage } from "../dictation-preference";
import type { LocalSttRuntimeState } from "@/src/core";

const checks = {
	zh: [
		"请只读检查这台电脑能否流畅运行 DSH Learn 本机中英语音输入，模型为 Qwen3-ASR 1.7B Q8，使用 CrispASR Windows x64 CUDA 13 运行包。",
		"请检查系统和处理器架构、NVIDIA 显卡型号与驱动对 CUDA 13 的支持、显存总量和当前可用显存、可用内存以及用户数据盘的剩余空间。可用 nvidia-smi 查询，不需要另装 CUDA Toolkit。",
		"下载约 3.12 GB，安装建议预留 5 GB。RTX 4060 Laptop 8 GB 的一次短句实测额外用到约 3.6 GiB 显存，建议留出约 4–5 GiB。该数据仅供参考。",
		"请给出适合使用、建议先释放资源或建议改用 SenseVoice Small 的判断，列出依据、未知项及是否建议开启预加载。硬件检查无法保证真实速度，给出如何用本机试录验证的方法。",
		"不要下载、安装、修改设置、关闭进程、读取个人文件、录音或上传数据。无法检查的项目请明确说明。",
	].join("\n"),
	en: [
		"Check whether this computer can comfortably run local Chinese and English dictation in DSH Learn with Qwen3-ASR 1.7B Q8 using CrispASR for Windows x64 and CUDA 13. Read-only checks only.",
		"Check the OS, CPU architecture, NVIDIA GPU and driver support for CUDA 13, total and free VRAM, available RAM and free space on the user data drive. Use nvidia-smi if available. The CUDA Toolkit is not required.",
		"Allow 5 GB for installation and a 3.12 GB download. One short-clip test on an RTX 4060 Laptop 8 GB used about 3.6 GiB of additional VRAM. Around 4–5 GiB free is a guideline.",
		"Explain your findings, uncertainties and whether to preload, free resources first or use SenseVoice Small. Suggest how to test actual speed with a local trial.",
		"Do not install, download, modify settings, terminate processes, access personal files, record audio or upload data. Say what you could not verify.",
	].join("\n"),
};

export function QwenOptions({ enabled, locked, runtime, unsupported }: {
	enabled: boolean; locked: boolean; runtime?: LocalSttRuntimeState; unsupported?: boolean;
}) {
	const zh = useUiLanguage() === "zh";
	const { section, savePatch } = useDictationLanguage();
	const preload = section?.qwenPreload === true;
	const state = {
		idle: zh ? "未占用显存" : "Unloaded",
		loading: zh ? "正在加载模型…" : "Loading model…",
		ready: zh ? "模型已就绪" : "Ready",
		failed: zh ? "加载失败，请检查驱动、可用显存和模型文件。" : "Could not load. Check the driver, free VRAM and model files.",
	};
	return <div className="ds-qwen-options">
		{enabled && <>
			<div className="dsh-line">
				<label className="inline-flex cursor-pointer items-center gap-2 font-medium">
					<input type="checkbox" data-testid="voice-qwen-preload" checked={preload} disabled={locked}
						onChange={e => void savePatch({ qwenPreload: e.currentTarget.checked })} />
					{zh ? "启动时预加载" : "Preload at startup"}
				</label>
				{runtime && <span role="status" className="ds-qwen-state" data-state={runtime} data-testid="voice-qwen-state">{state[runtime]}</span>}
			</div>
			<p>{zh ? "开启后，打开应用时后台加载。关闭时，点麦克风才加载。空闲 10 分钟后自动释放显存。" :
				"Load in the background at startup, or on microphone click when off. GPU memory is released after 10 idle minutes."}</p>
		</>}
		{unsupported && <p>{zh ? "仅支持 Windows x64 桌面版。" : "Available on Windows x64 desktop only."}</p>}
		<div className="dsh-line">
			<p>{zh ? "Windows x64 · NVIDIA 显卡支持 CUDA 13 · 建议可用显存 4–5 GiB" :
				"Windows x64 · NVIDIA GPU with CUDA 13 support · 4–5 GiB free VRAM recommended"}</p>
		</div>
		<details>
			<summary>{zh ? "我的电脑能跑吗？" : "Can my computer run this?"}</summary>
			<p>{zh ? "下载约 3.12 GB，安装时建议预留 5 GB 磁盘空间。已含 CUDA 运行库，需兼容的 NVIDIA 驱动。" :
				"3.12 GB download. Allow 5 GB of disk space during installation. CUDA libraries are included. A compatible NVIDIA driver is required."}</p>
			<p>{zh ? "RTX 4060 笔记本显卡（8 GB）一次短句实测额外占用约 3.6 GiB 显存。实际速度请用本机试录确认。" :
				"One short test used about 3.6 GiB more VRAM on an RTX 4060 Laptop GPU (8 GB). Try a recording to check speed on your computer."}</p>
			<p>{zh ? "把提示词粘贴给能操作这台电脑的 Agent，请它只读检查配置。复制时不会读取设备信息。" :
				"Paste the prompt into an agent on this computer for a read-only check. Copying does not inspect your device."}</p>
			<CopyTextButton text={zh ? checks.zh : checks.en} label={zh ? "复制配置检测提示词" : "Copy compatibility prompt"} />
		</details>
	</div>;
}
