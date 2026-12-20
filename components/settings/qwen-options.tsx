"use client";

import { CopyTextButton } from "../dsh/diagnostic-copy";
import { useUiLanguage } from "../ui-language";
import { useDictationLanguage } from "../dictation-preference";
import type { LocalSttRuntimeState } from "@/src/core";

const checks = {
	zh: [
		"请只读检查这台电脑能否流畅运行 DSH Learn 本机中英语音输入，比较 Qwen3-ASR 1.7B 的 Q4_K 轻量和 Q8 高精度两档。它们共用 CrispASR Windows x64 CUDA 13 运行库，一次只加载一档。",
		"请检查系统和处理器架构、NVIDIA 显卡型号与驱动对 CUDA 13 的支持、显存总量和当前可用显存、可用内存以及用户数据盘的剩余空间。可用 nvidia-smi 查询，不需要另装 CUDA Toolkit。",
		"Q4_K 权重 1.61 GB，Q8 权重 2.51 GB。首次安装还要下载约 615 MB 的共用运行库，安装两档建议预留 6 GB 磁盘空间。Q8 建议留出约 4–5 GiB 可用显存，Q4_K 的需求较低，文件大小不能直接当作显存占用。",
		"请建议选 Q4_K、Q8 或 SenseVoice Small，列出依据、未知项及是否建议开启预加载。开启后随应用启动加载，空闲 10 分钟释放。给出如何用本机试录验证速度的方法。",
		"不要下载、安装、修改设置、关闭进程、读取个人文件、录音或上传数据。无法检查的项目请明确说明。",
	].join("\n"),
	en: [
		"Use read-only checks to compare Qwen3-ASR 1.7B Q4_K and Q8 for local Chinese and English dictation in DSH Learn. They share CrispASR for Windows x64 and CUDA 13. Only one model runs at a time.",
		"Check the OS, CPU architecture, NVIDIA GPU and driver support for CUDA 13, total and free VRAM, available RAM and free space on the user data drive. Use nvidia-smi if available. The CUDA Toolkit is not required.",
		"Allow 1.61 GB for the Q4_K weights or 2.51 GB for Q8 plus a shared 615 MB runtime download. Allow 6 GB of free disk space to install both. Around 4–5 GiB of free VRAM is a guideline for Q8. Q4_K uses less. Model size alone cannot predict VRAM use.",
		"Recommend Q4_K, Q8 or SenseVoice Small. Explain your findings, uncertainties and whether to preload at startup. Both tiers unload after 10 idle minutes. Suggest how to test actual speed with a local trial.",
		"Do not install, download, modify settings, terminate processes, access personal files, record audio or upload data. Say what you could not verify.",
	].join("\n"),
};

export function QwenOptions({ enabled, preload, locked, runtime, unsupported }: {
	enabled: boolean; preload: boolean; locked: boolean; runtime?: LocalSttRuntimeState; unsupported?: boolean;
}) {
	const zh = useUiLanguage() === "zh";
	const { savePatch } = useDictationLanguage();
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
			<p>{zh ? "Windows x64 · 需要支持 CUDA 13 的 NVIDIA 显卡及驱动" :
				"Windows x64 · Requires an NVIDIA GPU and driver that support CUDA 13"}</p>
		</div>
		<details>
			<summary>{zh ? "我的电脑能跑吗？" : "Can my computer run this?"}</summary>
			<p>{zh ? "首次安装含运行库，Q4_K 共约 2.22 GB，Q8 共约 3.12 GB。两档都装建议预留 6 GB 磁盘空间。使用时只加载选中的一档。" :
				"The first download includes CUDA, about 2.22 GB for Q4_K or 3.12 GB for Q8. Allow 6 GB of disk space for both. Only the selected tier loads."}</p>
			<p>{zh ? "显存紧张可先试 Q4_K。Q8 建议留出 4–5 GiB 可用显存，RTX 4060 笔记本显卡（8 GB）一次短句测试额外占用约 3.6 GiB。请试录确认实际速度。" :
				"Try Q4_K if VRAM is limited. For Q8, allow 4–5 GiB of free VRAM. One short Q8 test used about 3.6 GiB extra on an RTX 4060 Laptop GPU (8 GB). Try a recording to check speed."}</p>
			<p>{zh ? "把提示词粘贴给能操作这台电脑的 Agent，请它只读检查配置。复制时不会读取设备信息。" :
				"Paste the prompt into an agent on this computer for a read-only check. Copying does not inspect your device."}</p>
			<CopyTextButton text={zh ? checks.zh : checks.en} label={zh ? "复制配置检测提示词" : "Copy compatibility prompt"} />
		</details>
	</div>;
}
