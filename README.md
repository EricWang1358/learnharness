# LearnHarness × DSH · 1.0.11

在 DSH 工作区里上课。老师用题卡和复测带你理解一个知识点，助教可以同时把错题整理进工作区里的 Markdown 笔记。你可以接着答题，稍后再用右栏或 Obsidian 打开原件。

[**Windows x64 已发布版本与校验值**](https://github.com/EricWang1358/learnharness/releases)　·　[安装与更新](docs/dsh-windows-installer.md)　·　[第一节课](docs/dsh-desktop-verification.md)

**安装 1.0.11** 时，运行 `LearnHarness-DSH-1.0.11-x64-Setup.exe`。已安装的 Release 也可在「设置 → 通用」检查已发布的更新。若显示「下载并准备」，可以继续上课，等任务结束后再点「快速重启」。若提示常规更新，请在下载后点「重启安装」。从 1.0.2 升级时，请等安装窗口显示完成后再打开课堂。若 1.0.2 快捷方式没有反应，可按[恢复步骤](docs/dsh-windows-installer.md#102-更新后点快捷方式没有反应)重新启动。

安装器尚未签名。首次安装后可在设置中检查更新。已经装过临时版的同学请手动安装一次。桌面课堂需要配置模型，费用由所选服务决定。

## 1.0.11 更新

- **接着答题**　在同一台电脑上，用同一用户打开相同工作区和课程，在桌面课堂、DSH Web 和 DeepSeek Harness Desktop 之间续写答案。切课、退出会保护尚未保存的输入。遇到冲突可核对两版。[草稿与交卷](docs/dsh-answer-drafts.md)
- **查看学习热力图**　从左栏「学习图谱」下方进入，或从插件「学习课堂」打开。点击标题旁的工作区名即可选择「全部工作区」，查看月历、年览、立体视图以及每小时作答分布。[统计说明](docs/dsh-learning-heatmap.md)
- **找回讲解与复测进度**　从原会话核对批改解析，查看待批改题目，继续错题复测。历史记录存在歧义时保留原判，手动确认后才订正。

**DSH 插件 0.0.5**　[安装学习课堂](dsh-plugin/README.md)支持 DSH 0.4.0-rc.2，并保留 0.4.0-rc.1、0.4.0-alpha.1 和 0.3.0-rc.4。Web 和 Desktop 分别安装。桌面程序可单独使用，无需另装 DSH。桌面程序内置的 DSH 运行时与插件宿主独立。

## 1.0.10 更新

- **长课秒开与丝滑滚动。** 超长课程默认按需渐进加载末尾内容，历史代码块支持离屏回收并自动锁定已编辑内容，配合停滚挂载门禁与数学/Markdown 快路径大幅降低滚动与切课卡顿。
- **30 项 Cool UI 动效与预设。** 默认开启精选微交互与氛围特效，可在「设置 → UI 特效」一键全关/全开、调节强度或保存 3 套自定义预设；同时全面优化侧栏、右栏、弹窗、折叠与浮窗过渡。
- **语音转写续写更稳妥。** 提问、阅读思路与侧栏语音输入在失败或切焦点时妥善保留草稿，减少误发送和内容覆盖。

## 复习与练习

- **换模型后重试回复。** 课堂答题后若模型不可用，看到「答案已保存」和「重试回复」时，可在底部切换模型，再点一次「重试回复」。选择、简答和随答案提交的图片会保留。含图时请选择支持图片的模型。切换模型不会自动发起重试。
- **把画板钉在右栏。** 在「设置 → 核心插件」启用画板，可在课堂中保留笔迹，随答案一起提交。
- **缩短 Windows 安装等待。** 安装器并行还原课堂文件，继续执行文件校验和升级回滚检查。

- **选中 PDF 里的知识点，直接开练。** 在学习图谱导入和阅读资料时，可以直接从已选知识点开课或开练。
- **一键复制难题，带上你的答案和讲解。** 复习和追问时可以按轮次复制题干、作答与讲解。
- **已会的少讲，薄弱处多练。** 结合摸底与复习进度动态聚焦薄弱处，输入区与统计弹层也补齐了克制的微交互与减少动态效果支持。

- **把错题组一节练习。** 在「错题复测」按日期和多个关键词筛选，跨页勾选或全选。也可以在「新建练习」输入或口述「只练上周做错的递归题」，点「从错题里抽」→「AI 选题」，核对题目后再开练。默认按列表逐题练，批改后可以继续追问。
- **先自己想，再看选项。** 错题复测的离线自测支持先回忆答案，卡住时再展开选项。独立答对后移入「已通过」，原课记录保留。
- **直接粘贴截图。** 新建课程或练习时可以粘贴题目截图。发送前确认所选模型支持图片输入，并检查截图中有没有不想分享的内容。
- **按自己的习惯上课。** 搜索设置，预览题卡排版，调整讲解与练习偏好。「阅读思路」有独立麦克风。「语音输入」新增可选的本机 Qwen3-ASR 轻量和高精度两档，支持中英混说。[查看安装要求](docs/dsh-windows-installer.md#本机中英语音输入)

- 摸底会根据答题表现调整难度，学习路径优先覆盖薄弱环节。「教学与模型分工」中的测验方式可选「自动」，让主讲按需切换选择题和自由作答。
- 在「新建练习」中点选原题选项，回车提交，再按回车换题。题目字号和阅读字号可以在「设置 → 外观」分开调，题目字号留空时跟随阅读字号。
- 在学习图谱里导入 PDF。有文字层的页面直接提取文字。纯扫描件会先显示模型的读图能力，确认后才逐页发送图片，可能产生费用。大文件可以先用 MinerU 等工具转成 Markdown，选取需要的章节导入。
- 创造模式可以直接回答问题，也能按需出题或在可写工作区制作教学网页。在「文件」里先查看静态内容，只对你信任的网页点击「启动交互」。

## 花一分钟试一节课

[下载离线样课（ZIP，约 6 KB）](https://github.com/EricWang1358/learnharness/releases/download/dsh-1.0.7/try-binary-tree-source.zip)，解压后双击 `try-binary-tree.html`。有浏览器就能试，不用安装应用、注册账号或填写 API 密钥。

**A 连着 B 和 C，B 又连着 D。D 也算 A 的子节点吗？**

1. **先选再看。** 数一数 A 有几个子节点，选好答案，填上把握度，再写一句你是怎么数的。
2. **换道题检验一下。** 看完讲解，试试按边数计算树高。卡住时，沿着图中高亮的路径再数一次。
3. **带走复习笔记。** 点 **下载 Markdown**，保存这次的答案、把握度和思路。关掉网页会清空本次作答，想重新挑战可以点 **再练一次**。

离线样课使用两道固定题和预写讲解，断网也能做。桌面课堂还可以根据你的回答追问，持续更新工作区里的笔记。

## 在 Windows 上用自己的模型上课

打开 LearnHarness DSH，先点左上角文件夹选择一个工作区。在**设置 → 模型**中连接提供商并选择主模型，也可以勾选导入本机 DSH Desktop 的指定配置。模型调用的联网方式和费用由所选服务决定。

建一节课，试试「我会算直线的斜率，为什么曲线在一点也有斜率？」。在题卡里选答案、调整把握度，或用麦克风填入解题思路。语音输入默认本机识别，提交前可以编辑。学习记录保留每次答题的证据，未测的知识点单独标明。

| 此刻想做什么 | 选择的模式 | 课堂里会发生什么 |
| --- | --- | --- |
| 先把知识点学会 | 纯净带学 | 主讲负责提问、讲解、查资料和复测。请求改文件或做作品时，主讲可以派助教到后台处理 |
| 先做出一份作品 | 创造模式 | DSH 创造预设直接处理文件和项目，需要时仍可讲解和出题 |
| 在讲解和交付之间切换 | 智能模式 | 「顺便做个切线网页」可以交给助教。「暂停讲课，一起改网页」由主代理接手。顶部可手动指定下一轮分工 |

点**助教任务 → 开始记笔记**，或直接说「把刚才的错题记下来」。启用后，助教会在开课、摸底结束、答错、选「我还不会」和结课时增量更新同一份笔记。答对的题和讲解会在下次更新时一起写入。也可以随时点「更新笔记」，或在下课时点「结课整理」。默认文件在工作区下的 `DSHLearn/课程名/课堂笔记.md`，手写内容保留。需要写入权限或遇到编辑冲突时，可以在任务区处理。

答题时可以点「先问老师」，聊完再回原题继续，也可以确认跳过。**设置 → 风味**可开启新课自动笔记、调整笔记目录和新题的默认把握度。未设置时把握度为 50%，已手动调整的题目和历史作答保持原值。

从左侧进入 **DSH 工作区**可以使用内置 DSH 的普通对话、插件、文件和工具。点**返回课堂**回到刚才的进度。原生对话与课堂分别保存，已打开的原生对话保留自己的工作目录。

## 项目文档

[产品决策与后续验收](docs/dsh-product-decisions.md) · [本机语音配置](docs/dsh-voice-studyhub.md) · [上游合并记录](docs/dsh-upstream-0.9.1.md)

## 参与开发

[下载开发源码（main，ZIP）](https://github.com/EricWang1358/learnharness/archive/refs/heads/main.zip)　·　[反馈 DSH 问题](https://github.com/EricWang1358/learnharness/issues)　·　[贡献指南](CONTRIBUTING.md)　·　[查看合并记录](https://github.com/EricWang1358/learnharness/pull/1)　·　[查看 main 的 CI](https://github.com/EricWang1358/learnharness/actions/workflows/ci.yml)

在 Windows x64 上准备 Git 与 Node.js 26.15.0。贡献代码时，请用 Git 把 main 检出到独立目录，保留锁文件的原始换行。以下命令用于安装与检查，任一步失败就先停下排查。

```powershell
git clone -c core.autocrlf=false --branch main --single-branch https://github.com/EricWang1358/learnharness.git learnharness-dsh
Set-Location -LiteralPath .\learnharness-dsh
npm.cmd ci
npm.cmd run plugins:setup
npm.cmd ci --prefix runtime/dsh
npm.cmd run typecheck
npm.cmd --prefix runtime/dsh run typecheck
npm.cmd test --prefix runtime/dsh
$env:NODE_ENV = "test"
node --import tsx --test --test-concurrency=1 tests/dsh/*.test.ts
```

这些测试在 Windows 上按文件串行运行，减少多个模型进程同时冷启动造成的超时。普通 Web 开发模式没有 Windows 产品专属的选模和原件写入权限。最新桌面构建和隔离验证见[桌面验收记录](docs/dsh-desktop-verification.md)，早期受管 Windows 预览的限制见[归档说明](docs/dsh-product-handoff.md)。

[迁移设计](docs/dsh-runtime-migration.md)　·　[文档索引](docs/README.md)　·　[开发指南](docs/development.md)　·　[上游 0.9.1 说明](https://github.com/amosblomqvist/learnharness/blob/v0.9.1/README.md)

项目基于 [amosblomqvist/learnharness](https://github.com/amosblomqvist/learnharness)，沿用 [AGPL-3.0](LICENSE)。感谢 LearnHarness 和 DSH 的开发者。

## 一起出下一道题

有一道总让同学犯难的题？欢迎用虚构例题写下题干、常见误解和讲解，或帮忙改善小屏体验。请移除个人笔记、账号和密钥。打开[本仓库的 PR 比较页](https://github.com/EricWang1358/learnharness/compare/main...main?expand=1)，把 compare 改成你的改动分支，确认目标是 `EricWang1358/learnharness` 的 `main` 分支。

如果这节小课帮你弄懂了一个知识点，欢迎到[仓库首页](https://github.com/EricWang1358/learnharness)点一颗 **Star**。
