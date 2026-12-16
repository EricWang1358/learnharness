# LearnHarness × DSH · 0.9.1

**先做一道题，再决定从哪儿学起。** 选答案，报把握度，写下思路，再用第二题检验自己。下课时，带走一页复习笔记。

[**下载离线样课**](https://github.com/EricWang1358/learnharness/raw/refs/heads/migration/dsh-runtime/docs/assets/try-binary-tree-source.zip)　·　[**下载视频**](https://github.com/EricWang1358/learnharness/raw/refs/heads/migration/dsh-runtime/docs/assets/learnharness-dsh-demo.mp4)　·　[项目源码](https://github.com/EricWang1358/learnharness/archive/refs/heads/migration/dsh-runtime.zip)　·　[PR #1](https://github.com/EricWang1358/learnharness/pull/1)

[![播放 LearnHarness × DSH 课堂演示。图中 A 连着 B 和 C，B 又连着 D。D 也算 A 的直接孩子吗？](docs/assets/learnharness-dsh-cover.jpg)](https://github.com/EricWang1358/learnharness/raw/refs/heads/migration/dsh-runtime/docs/assets/learnharness-dsh-demo.mp4)

普通话合成旁白 · 1080p · 7.7 MiB · [中文字幕](docs/assets/learnharness-dsh.zh-Hans.srt)

想把视频和题目一起带走？在[发行页](https://github.com/EricWang1358/learnharness/releases)下载 `LearnHarness-DSH-student.zip`，解压整个文件夹后双击 `index.html`。点击章节或文字稿中的一句话，就能跳到视频里的那一步。

## 现在就能试的两道题

1. [下载样课 ZIP](https://github.com/EricWang1358/learnharness/raw/refs/heads/migration/dsh-runtime/docs/assets/try-binary-tree-source.zip)（约 6 KB），解压后双击 `try-binary-tree.html`。也可以右键点击 [单个 HTML 文件](https://github.com/EricWang1358/learnharness/raw/refs/heads/migration/dsh-runtime/docs/try-binary-tree.html)，选「链接另存为」，保留 `.html` 后缀。
2. 看图选答案，调一下把握度。哪怕只写一句「我把图里的字母都数了一遍」，也能帮你回想当时是怎么想的。
3. 做完第二题，检查笔记，点 **下载 Markdown**。关闭页面会清空这次作答，想再挑战可以点 **再练一次**。

样课压缩包里只有这一份 HTML 源码，两题和讲解都写在里面。断网能用，无需安装、账号或密钥，答题内容留在浏览器里。

## Windows 版怎样上一节自己的课

这是 [EricWang1358 维护的独立分支](https://github.com/EricWang1358/learnharness/tree/migration/dsh-runtime)，已合入 LearnHarness **0.9.1**，课堂使用 DSH `0.3.0-rc.1`。**本次预览提供源码和离线试学材料，尚未发布 Windows 安装包。** 视频录于合入 0.9.1 之前，使用本分支的真实课堂界面和本地模拟模型，演示答题、笔记和一次临时限流。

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

原版的题卡、把握度、思路输入和逐步教学都值得保留。这个分支把 DSH 的模型设置、诊断交接、分步重试和笔记保存接到了这套课堂里。

| 复习时的需求 | 可以选择 |
| --- | --- |
| 想自己划重点，随时增删几行 | 上游 [LearnHarness v0.9.1](https://github.com/amosblomqvist/learnharness/releases/tag/v0.9.1) 的 [Session Notes](https://github.com/amosblomqvist/learnharness/blob/v0.9.1/plugins/session-notes/README.md) 可按需启用。在右栏编辑或将选中的讲解摘进笔记，摘录操作不发给模型。 |
| 做完题后想让模型梳理这一课，再把文件带走 | 这个分支的 **Save lesson note** 在你确认后生成一份新文件，可读回原文。遇到可恢复的限流，DSH 从中断的步骤继续。 |
| 明天就考试，先花一分钟试一试 | 下载上面的离线样课，两道固定题直接在浏览器里练。 |

本次更新保留了上游的 Session Notes 插件源码。受管 Windows 课堂目前使用确认后生成笔记的流程，未开放右侧手写插件。[查看 0.9.1 合并记录与 DSH 升级说明](docs/dsh-upstream-0.9.1.md)

## 参与开发

在 Windows x64 上准备 Git 与 Node.js 26.15.0。新建独立目录检出，保留锁文件的原始换行。以下命令用于安装与检查，任一步失败就先停下排查。

```powershell
git clone -c core.autocrlf=false --branch migration/dsh-runtime --single-branch https://github.com/EricWang1358/learnharness.git learnharness-dsh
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

**欢迎提 PR，也欢迎点个 Star。** 想补一题、改一句难懂的讲解，或改善小屏体验？[提交 PR](https://github.com/EricWang1358/learnharness/compare) 时把目标仓库选为 `EricWang1358/learnharness`，目标分支选为 `migration/dsh-runtime`。请用虚构例题复现，别带上个人笔记、账号或密钥。如果这节小课帮到了你，欢迎给 [这个项目](https://github.com/EricWang1358/learnharness) 点一颗 **Star**。
