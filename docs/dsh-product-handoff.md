# LearnHarness → DSH Windows 私有产品候选记录

下文记录早期独立课堂的验收范围。当前本地 Main 的助教可以在上课时更新工作区里的笔记，右栏可以直接编辑原件。试用步骤见[第一节课与桌面验证](dsh-desktop-verification.md)，两个桌面入口的区别见[安装与更新](dsh-windows-installer.md)。

## 课堂功能与验收范围

本页说明 Windows 候选版的课堂流程、构建方法和验收边界。构建时须核对提交、源码树、EXE、ASAR、原生模块和整包清单。当前提供源码和离线试学材料。Windows 桌面包仍需独立验收，尚未发布。

### 上一节二叉树课

1. 在**本产品自己的空白资料目录**里打开新课，先写学习目标。打开 **Choose model**，在已配置的本地提供方中选择模型和受支持的 **Thinking** 档位，按 **Save model**。确认读回的三元组和草稿。无兼容配置时禁止建课。不会读取其他客户端的账号或发出试推理。详见[模型配置](dsh-product-model-settings.md)。
2. 发送学习目标。使用原题卡回答诊断，观察错题、解释、教学计划和下一题。通过原来的继续控件作答。两题应在同一课程。旧题、外部唤醒、重复请求和第二门新课不能产生额外推理或评分。
3. 在最新的完整回答后选择 **Save lesson note**。先取消并检查没有文件，再确认。确认只授权本课的一份新 Markdown，不能覆盖。遇到可恢复的模型故障，DSH 重试该步骤，界面显示等待状态。已完成的工具调用不会重放。
4. 选择 **View Markdown**，核对原文，可在继续上课或退出前复制。只有同课的原厂持久化回执和原生文件对象都仍有效才返回内容。关闭后文件保留，不提供跨进程重开旧课或从聊天快照恢复预览的功能。

### 接线与验证口径

- `runtime/dsh/windows-product.ts` 只在 Windows 私有产品工作进程内组合原厂设置、受托 JSONL 写入器和 [NTFS 文件所有者](../native/windows-private-beta-note/README.md)。诊断交接关闭旧写入器、复核持久化前缀后重开教师写入器。课程目录只创建一次。服务端复用学生的同一个请求和事件流。
- `tests/windows-private-beta-native-owner.test.ts` 在 Windows x64 临时 NTFS 上验证原生拒绝与原件读写。测试翻译单元只替代 Known Folder 和外部进程家族选择，实际生产模块拒绝普通 Node 进程。开发验证使用 LLVM-MinGW、Node-API v8。微软编译器和原生桌面家族仍需独立验证。
- `tests/dsh/protected-course-teaching-loop.test.ts` 与 `tests/dsh/windows-product-classroom.test.ts` 分别检查教学组件、原厂写入器及真实应用路由。回环模型会在保存后的一步故意返回一次 429。断言包括原始文件内容、重复提交、持久化回执、退出后文件以及选模期间零推理。
- `tests/dsh/windows-product-ui.test.ts` 用独立 Chromium 测试编译后的 Next 应用，桌面和窄窗都走真实菜单、答题和保存控件。它只作用于测试自己的临时服务与合成模型。它不启动产品 EXE，不访问个人配置，也不能填充原生桌面证据或证明公网推理可用。

### 复现构建与测试

使用干净的 Windows x64 检出，`core.autocrlf=false`，Node 26.15.0。两个锁文件须逐字节匹配 Git 与构建脚本的固定摘要。预置已审核的 `node-v26.15.0-win-x64.zip` 和 `electron-v44.9.3-win32-x64.zip` 到 `dist/windows-private-dsh-beta-inputs/`。在独立构建目录依次执行，任一步返回非零即停止。

```powershell
npm.cmd ci
npm.cmd run plugins:setup
npm.cmd ci --prefix runtime/dsh
npm.cmd run build
node scripts/build-server.mjs
npm.cmd run desktop:dsh
npm.cmd run typecheck
npm.cmd --prefix runtime/dsh run typecheck
```

`npm run build` 会先生成插件和 SDK。Next 可能只把 `next-env.d.ts` 中的 `.next/dev/types/` 改为 `.next/types/`。仅在专用构建副本中核对这一处生成差异并还原，检查 `git status --porcelain` 为空。不要更改锁文件、放宽哈希或忽略其他改动。

在已准备好的 Windows 测试环境中，把 `LH_TEST_WINDOWS_CC` 指向 `cl.exe` 或 LLVM-MinGW 的 `clang.exe` 绝对路径，把 `LH_TEST_NODE_SDK` 指向带 `include/node` 和 `x64/node.lib` 的 x64 Node SDK 根目录。浏览器测试还需 `LH_TEST_WINDOWS_CHROME` 为 Chrome 可执行文件的绝对路径，`LH_TEST_STANDALONE` 为上述 `.next/standalone`。如需核对随包服务器，另将 `LH_TEST_PRODUCT_SERVER_COPY` 指向从已核对成品复制到独立临时目录的 `resources/server` 副本，包含同包的 `standalone` 和 `dsh`。此时会核对工作进程源码与 Git 及原厂写入器摘要。不要指向真实成品目录。未提供这些测试输入的跳过项不计为通过。

```powershell
node --import tsx --test --test-concurrency=1 tests/windows-private-beta-native-owner.test.ts tests/dsh/protected-course-teaching-loop.test.ts tests/dsh/windows-product-classroom.test.ts tests/dsh/windows-product-ui.test.ts
```

独立产品构建只开放 `scripts/build-windows-private-beta.mjs` 的程序接口 `buildPrivateWindowsBetaForProductAcceptance({ reviewedCommit, reviewedTree, native: { compiler, nodeSdk } })`。评审固定的提交与树应分别等于 `git rev-parse HEAD` 和 `git rev-parse 'HEAD^{tree}'`。构建后从新的 Node 进程运行 `capturePrivateBetaPortableManifest`，独立对照包外的 `PRODUCT-ACCEPTANCE-NOT-FOR-DISTRIBUTION.json`。收据和试课证据均不得写进成品。

**剩余验收**　在[单独获准的隔离 Windows 桌面作业](../tests/fixtures/windows-private-beta-runner/README.md)中，对同一成品独立复核前后清单、进程家族、真实手势和关停，完成上面的一课。未执行这一步前不能宣布桌面私测通过或发布。不要在用户日常电脑运行桌面验收器。
