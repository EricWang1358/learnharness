# LearnHarness × DSH · 0.9.1

一个会先出题、再讲解的 AI 自习室。告诉它你想学什么，做一道诊断题，再用下一题检查自己是不是真的懂了。下课时，把错因和思路存成一页 Markdown 笔记。

[**下载完整试学包 · 7.9 MiB**](https://github.com/EricWang1358/learnharness/releases/download/dsh-0.9.1/LearnHarness-DSH-student.zip)　·　[看 65 秒演示](https://github.com/EricWang1358/learnharness/releases/download/dsh-0.9.1/learnharness-dsh-demo.mp4)　·　[只做两道题 · 6 KB](https://github.com/EricWang1358/learnharness/releases/download/dsh-0.9.1/try-binary-tree-source.zip)　·　[发行说明](https://github.com/EricWang1358/learnharness/releases/tag/dsh-0.9.1)

把 ZIP **完整解压**，双击 `index.html`。有浏览器就能试，不用安装应用、注册账号或填写 API 密钥。

[![点击下载课堂演示。A 连着 B 和 C，B 又连着 D。D 算 A 的直接孩子吗？](docs/assets/learnharness-dsh-cover.jpg)](https://github.com/EricWang1358/learnharness/releases/download/dsh-0.9.1/learnharness-dsh-demo.mp4)

## 花一分钟试一节课

**A 连着 B 和 C，B 又连着 D。D 也算 A 的直接孩子吗？**

1. **先选再看。** 数一数 A 有几个直接孩子，选好答案，填上把握度，再写一句你是怎么数的。
2. **换道题检验一下。** 看完讲解，试试按边数计算树高。卡住时，点击视频章节或文字稿里的一句话就能跳回对应片段。
3. **带走复习笔记。** 点 **下载 Markdown**，保存这次的答案、把握度和思路。关掉网页会清空本次作答，想重新挑战可以点 **再练一次**。

离线样课使用两道固定题和预写讲解，断网也能做。只下载了 6 KB 题包的同学，解压后打开 `try-binary-tree.html`。另有[中文字幕](https://github.com/EricWang1358/learnharness/releases/download/dsh-0.9.1/learnharness-dsh.zh-Hans.srt)和[文件校验值](https://github.com/EricWang1358/learnharness/releases/download/dsh-0.9.1/SHA256SUMS.txt)。

## 在 Windows 上用自己的模型上课

这是 [EricWang1358 维护的 LearnHarness × DSH](https://github.com/EricWang1358/learnharness)，基于 LearnHarness **0.9.1**，课堂运行时固定为 DSH `0.3.0-rc.1`。你可以把「教我二叉树」换成自己的学习目标，让模型先出题诊断，再根据回答继续讲。

**本次发布包含源码和离线试学包。** Windows 桌面程序尚待独立验收，下载区没有安装包。视频录于合入 0.9.1 前，使用真实课堂界面、本地模拟模型、普通话合成旁白和原创配乐。

| 视频位置 | 你可以这样做 |
| --- | --- |
| 00:07　新建课 | 先写「教我二叉树，先问我一道容易错的题」。点 **Choose model**，选一个配置好的模型和它支持的 **Thinking** 档位。点 **Save model**，草稿还在，确认后发送。 |
| 00:18　找错因 | 在熟悉的题卡上作答，填把握度和思路。答错时先看解释，找出自己多算了哪一步。 |
| 00:29　马上再试 | 在同一节课继续答下一题。诊断和讲解连在一起，学习目标不用重写。 |
| 00:39　整理笔记 | 等这轮回答结束，点 **Save lesson note**。想好再点 **Confirm save**，模型会整理本课要点，另存一份 Markdown。取消就不写入，已有笔记保留。 |
| 00:47　遇到限流 | 可恢复的临时故障会显示 **DSH IS RETRYING…**。稍等即可，已完成的工具步骤不会重复执行。 |
| 00:51　带走原文 | 点 **View Markdown** 读回刚写入的原文件，点 **Copy Markdown** 复制。请在继续或退出前复制，当前版本尚不支持重开旧课恢复预览。 |

完整课堂需要在独立的 Windows 产品环境里先配好模型连接。选模型时不会发起试推理，正式上课的联网方式和费用取决于提供方。[模型与思考档位说明](docs/dsh-product-model-settings.md)

## 和上游有什么不同

原版的题卡、把握度、思路输入和逐步教学都值得保留。这个版本接入了 DSH。课前能选模型，诊断后能接着答题，临时限流时能从中断的步骤重试。

| 复习时的需求 | 可以选择 |
| --- | --- |
| 想自己划重点，随时增删几行 | 上游 [LearnHarness v0.9.1](https://github.com/amosblomqvist/learnharness/releases/tag/v0.9.1) 的 [Session Notes](https://github.com/amosblomqvist/learnharness/blob/v0.9.1/plugins/session-notes/README.md) 可按需启用。在右栏编辑或将选中的讲解摘进笔记，摘录操作不发给模型。 |
| 做完题后想让模型梳理这一课，再把文件带走 | 本版的 **Save lesson note** 在你确认后生成一份新文件，可读回原文。遇到可恢复的限流，DSH 从中断的步骤继续。 |
| 明天就考试，先花一分钟试一试 | 下载上面的离线样课，两道固定题直接在浏览器里练。 |

本次更新保留了上游的 Session Notes 插件源码。受管 Windows 课堂目前使用确认后生成笔记的流程，未开放右侧手写插件。[查看 0.9.1 合并记录与 DSH 升级说明](docs/dsh-upstream-0.9.1.md)

## 参与开发

[下载源码](https://github.com/EricWang1358/learnharness/archive/refs/tags/dsh-0.9.1.zip)　·　[查看合并记录](https://github.com/EricWang1358/learnharness/pull/1)　·　[查看 main 的 CI](https://github.com/EricWang1358/learnharness/actions/workflows/ci.yml)

在 Windows x64 上准备 Git 与 Node.js 26.15.0。新建独立目录检出，保留锁文件的原始换行。以下命令用于安装与检查，任一步失败就先停下排查。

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

这些测试在 Windows 上按文件串行运行，减少多个模型进程同时冷启动造成的超时。普通 Web 开发模式没有 Windows 产品专属的选模和原件写入权限。完整的桌面构建、隔离验证和仍待完成的实机检查见 [Windows 产品说明](docs/dsh-product-handoff.md)。

[迁移设计](docs/dsh-runtime-migration.md)　·　[文档索引](docs/README.md)　·　[开发指南](docs/development.md)　·　[上游 0.9.1 说明](https://github.com/amosblomqvist/learnharness/blob/v0.9.1/README.md)

项目基于 [amosblomqvist/learnharness](https://github.com/amosblomqvist/learnharness)，沿用 [AGPL-3.0](LICENSE)。感谢 LearnHarness 和 DSH 的开发者。

## 一起出下一道题

有一道总让同学犯难的题？欢迎用虚构例题写下题干、常见误解和讲解，或帮忙改善小屏体验。请移除个人笔记、账号和密钥，向 [`EricWang1358/learnharness` 的 `main` 分支提 PR](https://github.com/EricWang1358/learnharness/compare)。

如果这节小课帮你弄懂了一个知识点，欢迎到[仓库首页](https://github.com/EricWang1358/learnharness)点一颗 **Star**。
