# LearnHarness 0.9.1 合并记录与 DSH 升级说明

本分支已合入上游 **LearnHarness 0.9.1**。使用普通合并，保留了公开 PR 的提交历史。模型运行时继续固定在 **DSH 0.3.0-rc.1**。下文列出两条版本线各自需要检查的项目。

## 上游有哪些值得带回来的改进

截至 2026-12-16，上游已发布 [v0.9.1](https://github.com/amosblomqvist/learnharness/releases/tag/v0.9.1)。从原共同基线 0.8.0 到 0.9.1，学生能用到的一项改进是 [Session Notes](https://github.com/amosblomqvist/learnharness/blob/v0.9.1/plugins/session-notes/README.md)。启用后可以在右侧写 Markdown，也可以把选中的讲解加进去，摘录动作不调用模型。上游还调整了右侧面板快捷键、会话检索、题目导出和上下文压缩。

受管 Windows 课堂保留了独立的复习方式，未开放侧栏插件。学生确认 **Save lesson note** 后，DSH 依据本课内容生成一份新 Markdown，能在课堂内再次读回。如果两者一起提供，建议把「我自己写的摘录」和「我确认生成的复习稿」分开命名、存放和测试。手写区的草稿不能被整课整理覆盖，也不能因笔记面板打开就自动送给模型。

## 比较的是哪两份代码

| 快照 | 版本与范围 |
| --- | --- |
| 共同基线 | [LearnHarness 0.8.0 · 91ebc9ff](https://github.com/amosblomqvist/learnharness/commit/91ebc9ff1aadf5cef6881384fb18c98a513d0a2f) |
| DSH 产品源码 | [8115c228](https://github.com/EricWang1358/learnharness/commit/8115c2289449d0800ad310c8a9c9b7b7b372ace0)，相对基线有 43 个提交，早于本页、视频和样课 |
| 上游发行版 | [v0.9.1 · d283aa11](https://github.com/amosblomqvist/learnharness/commit/d283aa114ce106b5f3b3c4875fb599abb28e8340)，相对基线有 31 个提交，改动 216 个文件 |

这两份源码在 17 个路径上都有改动。用 Git 三方合并预览得到 **8 个文件、13 段文本冲突**。这些数字针对表中两次提交，后续 README 等变动可能改变合并结果。逐个重放 43 个提交会改变公开提交 ID，还可能反复遇到同一段冲突。

最终用[合并前的 52abf7fd](https://github.com/EricWang1358/learnharness/commit/52abf7fdf111dd174d6cc818ede8b615276c3631) 复核。此时 DSH 分支有 46 个提交，有 18 个文件被双方修改，其中 **9 个文件出现 14 段冲突**。多出的一段来自根 README。合并时保留分支的试学入口和 Windows 说明，上游的插件指南可从[原版 README](https://github.com/amosblomqvist/learnharness/blob/v0.9.1/README.md) 查看。

| 文件 | 冲突段数 | 整合时要保住的行为 |
| --- | ---: | --- |
| `components/chat.tsx` | 4 | 同时保留选模、分课导航、题卡、重试状态和原件回执。接入新渲染函数时，继续限制受管课堂的手动重试。 |
| `components/keyboard-shortcuts.tsx` | 1 | 兼容输入法、右侧面板快捷键和产品窗口的快捷键范围。 |
| `components/session.ts` | 1 | 会话读到当前模型，换课回调和受管课堂标识仍能传到原会话。 |
| `docs/plugin-api/README.md` | 1 | 从整合后的 SDK 复核公开类型，避免直接套用某一侧的计数。 |
| `src/agent/plugin-agents.ts` | 1 | 分清 DSH 托管任务和原生任务，保持取消与写入顺序。 |
| `src/core/ports.ts` | 1 | 聊天写入选项同时表达 DSH 原子写入和原生会话结算。 |
| `src/server/side-chat.ts` | 2 | 区分 DSH 与原生侧问的恢复和用量记录，最终写入传递正确选项。 |
| `src/store/chats.ts` | 2 | 保留侧问恢复信息的普通消息遵循上游 Windows 保存机制。DSH 要求原子写入或原生会话结算时，禁止降级为直接覆写。 |

## 没有冲突标记也要检查的两处

1. 根 `package-lock.json` 只有两个版本字段发生变化，文件摘要也会随之改变。逐字节核对后，检查 [Windows 构建](../scripts/build-windows-private-beta.mjs)、[JSONL 写入器](../scripts/dsh-jsonl-writer-stage.mjs)、[Markdown 预览](../scripts/dsh-markdown-preview/build.mjs) 和 [Next 别名](../scripts/private-beta-next-aliases.mjs) 四处固定值。保留校验，使用 LF 检出。
2. [Tauri 首启资源清单](../scripts/tauri-first-run-resources.mjs) 中的 `citations.ts`、`compaction.ts`、`context-usage.ts`、`pending.ts` 均被上游修改。隔离试合并时，原清单如预期拒绝了变更。重新核对 787 个实际加载的模块和 25 个应用文件，模块路径集合不变，4 个文件均与上游逐字节相同。更新隔离副本的清单后，再次采集通过。

## 合并前的隔离验证

先在临时目录中处理冲突，再用通过检查的源码合并。安装根项目、插件和 DSH 的各自依赖后，两套类型检查均通过。抽取会话、侧问、键盘、右栏、压缩和插件代理等测试，541 项通过。上游 Session Notes 的测试通过 21 项，Windows 跳过 1 项符号链接用例。

插件 API 的原始计数在整合后都不适用。按新 SDK 重新生成 22 页文档，核对得到 175 个公开类型、57 个支持声明和 1,064 个成员签名或变体。使用同一份整合源码在 Linux 复测，插件参考与打包 11 项、Tauri 资源暂存 12 项全部通过。

这次还修复了本地模拟模型按网络分块读取中文时的乱码。长文本和 emoji 跨块的 429 重试用例保留在[回归测试](../tests/dsh/upstream.test.ts)中。修复后，隔离副本在 Linux 上通过 153 项 DSH 集成测试，另跳过两项 Windows 专用用例，运行时 46 项全部通过。

上游调整过 Windows 文件被占用时的普通保存逻辑。最初的合并在[已有侧问记录时保存主消息](../tests/antigravity-resume-store.test.ts)这一项失败。修正后，普通保存按上游约定处理，DSH 检查点和原生结算仍要求原子写入。添加了有、无侧问记录两种 DSH 回归，覆盖写入失败时原文件未变。该组 14 项测试在 Windows 和 Linux 均已通过。

在 Windows 并发跑 DSH 测试时出现过超时。建议按文件串行复测，保留原有断言与时限。桌面发行仍需针对同一成品独立完成原生验收。回归时重点检查以下行为。

- 新建课时选择模型与思考档位，返回后保留草稿。答错第一题，检查同课第二题仍可作答。
- 在启用插件的普通课堂测试手写摘录。在受管 Windows 课堂分别测试确认生成新笔记和取消保存。制造一次临时限流，检查未重放已经完成的写入，核对原文和文件数量。
- 在支持侧栏插件的课堂用窄窗口和中文输入法打开右侧面板、答题、关闭面板。验证快捷键不会误提交或丢失输入。

### 在完整克隆中复核

下面的 PowerShell 命令只取指定版本、计算差异和预览合并。它们不切换分支，不改索引或工作区。请在已包含上述 DSH 提交的完整克隆里运行。若使用浅克隆，请先补齐共同历史。把第一行的提交替换成 `52abf7fdf111dd174d6cc818ede8b615276c3631` 可以复核最终合并前的结果。

```powershell
$branchTip = "8115c2289449d0800ad310c8a9c9b7b7b372ace0"
$release = "d283aa114ce106b5f3b3c4875fb599abb28e8340"
git fetch --no-tags https://github.com/amosblomqvist/learnharness.git refs/tags/v0.9.1
if ($LASTEXITCODE -ne 0) { throw "fetch failed" }
if ((git rev-parse 'FETCH_HEAD^{commit}') -ne $release) { throw "unexpected upstream commit" }
$common = git merge-base $branchTip $release
if ($common -ne "91ebc9ff1aadf5cef6881384fb18c98a513d0a2f") { throw "unexpected merge base" }
$ours = @(git diff --name-only $common $branchTip)
$theirs = @(git diff --name-only $common $release)
$theirs | Where-Object { $_ -cin $ours }
$preview = @(git merge-tree --write-tree --name-only --no-messages $branchTip $release)
if ($LASTEXITCODE -ne 1) { throw "expected a merge preview with conflicts" }
$preview | Select-Object -Skip 1 | ForEach-Object {
    $markers = @(git show "$($preview[0]):$_" | Select-String '^<<<<<<< ')
    [PSCustomObject]@{ File = $_; Conflicts = $markers.Count }
}
```

## DSH 升级到 0.3.0-rc.2 的工作量

这里有两条独立的版本线。LearnHarness 负责课堂，DSH 由 [独立运行时清单](../runtime/dsh/package.json) 和 [独立锁文件](../runtime/dsh/package-lock.json) 固定。升级全局命令行不会更新这个产品。

在单独副本中试过将 14 个直接依赖一起换为 `0.3.0-rc.2`，重建后的锁文件含 379 个该版本条目。审过的 JSONL 写入器实现和许可文件没有改变，包元数据与锁摘要要跟着更新。Markdown 预览构建和运行时类型检查通过，运行时测试 31 项通过，15 项 Linux 限定用例在 Windows 跳过。

另一次试升保留了常规重算时会连带升级的 22 个其他依赖。精简后的锁文件在 Linux 上实际安装通过，DSH 运行时 46 项、服务桥接 19 项、DSH 集成 153 项通过，另跳过 2 项 Windows 专用测试。两版同时试合并时，Windows 构建、JSONL 写入器和预览脚本各有一处相邻摘要需要分别核对。

后续可将 DSH 版本调整单独评审。先核对依赖变化和写入器，再重建预览与桌面资源，复测选模、同课续答、限流重试和笔记原件。本分支随源码交付的版本仍是 `0.3.0-rc.1`。
