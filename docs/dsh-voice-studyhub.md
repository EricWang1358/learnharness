# LearnHarness × DSH 语音输入调研

2026-12-16 · 对照 StudyHub 5.7.3、LearnHarness 0.9.1 和内置 DSH 0.3.0-rc.1。此页记录了调研时的版本和最初方案。2026-12-17 的本地 Main 已接入短语音流程。Windows 稳定版从 0.9.2 起支持此流程。

## 已确认的首版行为

- [已确认的产品决策](dsh-product-decisions.md)要求保留 LearnHarness 原版语音配置方式、已有服务与用户已保存的选择。在原有配置上增加本机模型选项。新用户默认本机，推荐 SenseVoice，提供 Whisper 选择。应用协助下载、安装、检测和试录。用户无需了解模型目录、权重或词表。
- 云端由用户手动选择，显示服务名称和可能的费用。登录账号、保存模型密钥、遇到识别故障或本机缺少模型，都不能自动上传录音。
- 先支持答题、追问、普通对话的短语音。结果放回原输入框，允许修改，由用户自行发送或提交。保留原有教学流程和把握度选择。
- 长时间课堂实录、系统音频采集、自动翻译、转写后直接评分不在首版范围内。

## Main 的实现

在「设置 → 语音输入」或麦克风旁的入口可以选择设备、使用推荐的 SenseVoice Small、切到 Whisper large-v3-turbo 或沿用 Parakeet。安装卡显示大小、进度和路径，支持下载、取消、已有模型校验后复制、文件校验和移除学习版的副本。在设置中点「本机试录」，再点「停止并识别」即可查看结果。试录开始前会核对当前引擎，试录内容只显示在设置页。答题、普通输入与追问都有独立的录音目标和草稿。

原有的 Deepgram、Groq、OpenAI 和自定义转写仍保留，另可手选硅基流动和 Gemini。只有手选云服务才向它传输录音。流式服务在录音过程中即开始传输，取消无法撤回已发送的片段。用量和资费以服务商账户为准。

本地隔离测试用 Windows 合成的音频验证实际的 SenseVoice 模型。另见[桌面回归测试](dsh-desktop-verification.md)和[语音测试源码](../tests/dsh/voice.smoke.ts)。

## 迁移前的入口问题

[听写按钮](../components/dictation.tsx) 第 262、361 行在没有引擎时引导用户到 `openSettings("keys", row)`。[旧设置页](../components/settings/keys-section.tsx) 第 642 行才有听写分组。[DSH 版设置](../components/settings/settings-dialog.tsx) 第 536–539 行在该位置挂载了模型管理面板，原来的听写分组随之失去入口。在 DSH 模型面板配置聊天提供商也无法选择本机语音引擎。

现有 [LearnHarness 听写目录](../src/core/dictation.ts) 已定义 Deepgram、Parakeet、自定义转写服务器、OpenAI 和 Groq。它支持 Groq 的两个 Whisper 模型，批量模式使用 16 kHz 单声道 PCM，录音缓存上限十分钟。[本机 Parakeet](parakeet-model.md) 约 670 MB，已有显式下载、校验、取消、删除与空闲回收。保留这些能力时应修复入口，并把旧的 Deepgram 凭据推断和远程预热与本机选择隔开。

## StudyHub 怎么做

以下文件名均相对 StudyHub 5.7.3 的项目根目录。

| 位置 | 具体行为 |
| --- | --- |
| `ui/AudioSettings.jsx`、`ui/voice/VoiceSetup.jsx` | 没有可用服务时直接给设置引导、服务申请链接和输入框。中文界面优先列硅基流动，英文界面优先列 Groq。卡片排列与实际请求顺序各自独立。 |
| `ui/LiveLocalCard.jsx`、`lib/live-local-models.js` | 提供速度档 SenseVoice Small int8，约 228 MiB，和质量档 Whisper large-v3-turbo int8，约 989 MiB。安装卡显示目录、下载量、安装占用、步骤、进度与故障。两款可分开安装、暂停、续装、修复和移除。 |
| `lib/live-local-install.js`、`lib/live-local-files.js`、`lib/tool-install.js` | 规划安装盘与空间，按平台准备预编译的 sherpa-onnx。用固定修订的 ModelScope 文件，Whisper 另有 Hugging Face 镜像。校验原生包、文件大小与摘要，下载支持断点恢复，安装后用短静音验证能加载和解码。 |
| `lib/live-local-worker.mjs`、`lib/contexts/audio/clip.js` | 本机识别在 Worker 内运行。短语音复用工作进程，串行处理，默认空闲三分钟释放。短语音无需移植实录中的实时字幕和翻译逻辑。 |
| `ui/voice/useVoiceInput.js`、`ui/voice/mic.js`、`ui/voice/wav.js` | 录音前检查服务和当前输入目标，展示电平、倒计时和取消。短语音最长 90 秒，按 16 kHz 单声道 PCM16 WAV 转写。换题时停止采集，迟到结果不会填进下一题。服务端移除临时音频。 |
| `ui/review/VoiceAnswer.jsx` | 练习答案与追问分别绑定，填空支持拆分。StudyHub 的自动练习选项可提交部分题型，学习版首版仅回填草稿。 |

### 两条录音路径的差别

StudyHub 的短语音由 `lib/contexts/audio/clip.js` 的 `transcribeClip` 选择服务。只要有符合配置的云端，先走云端。没有可用云端时再用已安装的本机引擎。云端候选顺序为 Gemini 免费项目、硅基流动、Groq、Gemini 付费项目，受配置、配额与错误类型影响。代码见 `lib/audio-providers.js`、`lib/audio-preflight.js`、`lib/gemini.js`。开启仅付费会排除免费候选。

课堂实录另由 `lib/live-local.js` 的 `resolveLiveProvider` 选择自动、本机或 Gemini。自动模式在配置 Gemini 时优先使用它。显式选择本机的实录设置不能保证短语音也留在本机。学习版需对短语音单独落实用户的本机默认值。

## 云端候选和费用提示

以下是 StudyHub 的代码默认值和调研日公开说明。是否具有免费额度仍取决于实际项目、地区、账号与服务政策，未调用真实账号。

| 服务 | StudyHub 适配 | 录音前应说明 |
| --- | --- | --- |
| 硅基流动 | `lib/siliconflow.js`，`FunAudioLLM/SenseVoiceSmall` | [定价页](https://www.siliconflow.cn/pricing)列为免费模型。[转写接口](https://docs.siliconflow.cn/docs/api/audio-transcriptions-post)需要 API Key，音频发送至该服务。 |
| Groq | `lib/groq.js`，`whisper-large-v3` | [免费方案有请求和音频时长上限](https://console.groq.com/docs/rate-limits)。可复用 LearnHarness 的 [Groq 请求适配](../src/server/batch-stt.ts)，支持 [Whisper V3 和 Turbo](https://console.groq.com/docs/speech-to-text)。 |
| Google Gemini | `lib/gemini.js`，`gemini-3.5-transcribe` | [官方价格表](https://aistudio.google.com/docs/pricing#gemini-3.5-transcribe)列出免费和付费两档，免费档数据可用于改进产品，Google 已推荐更新的转写型号。保留模型选择并按项目提示。 |
| DeepSeek | DSH 的 `dsh-speech-to-text-deepseek` | 该版本随包说明标明按时长计费，优先使用已登录账号，其次 API Key。仅在用户明确选它时提交录音。 |

## 建议的接入方式

1. 恢复原配置的听写分组和从麦克风进入该分组的路径。沿用原有引擎与语言选择，增加本机模型管理。选中推荐模型后展示大小及存放位置，一键下载并安装，自动检查文件与试运行，再让用户试录。配置完成回到原草稿。手选现有目录只作为可选的快捷方式。云端显示接收方和费用说明，登录状态与识别选择分开。
2. 复用 DSH 麦克风、设备选择、录音状态、取消和草稿插入。锁定版本的实验性语音输入包默认禁用，启用后 `@deepseek-ai/dsh-experimental-voice-input-bundle/cordis.patch.yml` 中的 `autoOrder` 先选 `deepseek-asr`，再选 `sensevoice-local`。学习版要显式选择本机服务，在宿主和前端共同约束，避免任何未授权的云端回退。仅调换顺序仍可能在本地未就绪时选中云端。
3. 通过 `ctx.speechToText.register` 增加识别服务，沿用 DSH 的准备、取消、状态与转写接口。参考 `dsh-experimental-speech-to-text-sensevoice/src/index.ts`、`dsh-experimental-api-speech-to-text/src/index.ts`。云端由宿主使用对应服务的凭据和地址，界面只展示配置状态。切换服务等当前选择生效后再录音，在开始时记录服务、语言、会话、题目和插入位置。录音中切换设置不得让当次录音改投其他服务。
4. `dsh-experimental-client-ui-voice-input/src/client/VoiceInput.tsx` 已有捕获插入位置、冲突暂存和重试插入。普通对话可沿用其行为。答题框和侧问接入 [LearnHarness 的输入目标](../components/dictation.tsx)，套用 StudyHub 的题目身份检查。整个窗口共享一个录音所有者。输入目标已变时保留待确认文字或明确提示取消，绝不写进别的题目。
5. DSH Remote 默认上限为 120 秒、4 MiB。StudyHub 短答上限为 90 秒。建议在界面显示实际生效的上限，按运行时和服务限制取较小值。具体时长尚未决定。长录音文件导入保留为独立需求。

### 本机模型可复用到什么程度

检查了 Windows 安装包对应的 `win-unpacked/resources/server`。其中 `dsh/node_modules` 含 sherpa-onnx-node 和 win-x64 1.13.8，与 StudyHub SenseVoice 配套。另一个 `standalone/node_modules` 含 2.0.1，与 StudyHub Whisper 配套。优先沿用现有版本和各自的进程边界，避免重新下载两套原生依赖。Whisper 仍需单独适配和验证。

比对 StudyHub 的 `lib/live-local-install.js` 和 DSH 的 `dsh-experimental-speech-to-text-sensevoice/runtime/assets.json`，结果如下。这是清单比较，没有检查用户已安装的模型内容。

| 文件 | StudyHub 与 DSH | 建议 |
| --- | --- | --- |
| `model.int8.onnx` | 同为 239,233,841 字节，SHA-256 相同 | 可让用户选择已有目录，校验后通过 DSH 的 `modelDirectory` 使用 |
| `tokens.txt` | 同为 315,894 字节，SHA-256 相同 | 和权重一起核验 |
| `silero_vad.onnx` | 两者分别为 2,327,524 与 1,807,522 字节，摘要不同 | 单独准备 DSH 版本的语音活动检测文件，不覆盖 StudyHub 文件 |

外部模型目录只引用，不随学习版移除操作删除。用 DSH 的本机准备功能提供下载、校验与取消。StudyHub 的断点续装、改盘、修复和移除交互可作为补充。现有依赖与清单一致无法证明实际推理已通过。

## 最小验收清单

- 已登录 DeepSeek 且同时配有其他云服务时，首次录音、离线识别、本机缺模型和校验失败四种情况均不向云服务发送音频。下载模型和发出转写请求分开统计。
- 在 Windows 选择已有 StudyHub 模型目录，核对只补缺少的文件。暂停、恢复、修复和移除后，StudyHub 的原件仍能使用。
- 在答题、追问和普通对话各录一次合成语音。确认可编辑、无自动提交、无意外评分。换题、切换工作区、修改草稿、断开麦克风、取消和超时均不会串写或丢失原文。
- 使用本地模拟服务验证逐项切换。凭据失效、限流、余额不足时显示具体原因，不跨服务重发。每次录音最多提交给一个用户选定的服务。
- 用 StudyHub 的 `tests/live-local-install.test.mjs`、`tests/voice-answer-browser.test.mjs` 和 LearnHarness 的 [本机运行时测试](../tests/local-stt-runtime.test.ts)、[听写流程测试](../tests/dictation-flow.test.tsx)设计回归场景。以上清单记录调研阶段的测试计划，已实测部分见上方 Main 的实现。
