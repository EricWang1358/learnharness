# LearnHarness DSH for Windows x64

[下载 Windows x64 安装器](https://github.com/EricWang1358/learnharness/releases/download/dsh-1.0.7/LearnHarness-DSH-1.0.7-x64-Setup.exe)，运行 EXE，选择安装目录。安装器使用 NSIS，为当前用户创建桌面和开始菜单快捷方式，并在 Windows 的「已安装的应用」中提供卸载入口。构建产物目前没有代码签名。

从 1.0.2 升级时，旧版仍可能自动下载并在退出时安装。请等安装窗口显示完成后再启动课堂。自 1.0.3 起，检查更新只读取版本信息并核对本地缓存。下载和重启分别需要确认。若界面显示「下载并准备」，等准备就绪后点「快速重启」；若提示常规更新，点「下载更新」或「下载常规更新」，下载完成后再点「重启安装」。

## 1.0.2 更新后点快捷方式没有反应

安装窗口还在时，请等它显示完成后再打开应用。旧快捷方式在安装过程中仍然可用，过早打开会让桌面进程先于课堂组件启动。

如果安装已结束、没有课堂窗口，先完全退出 LearnHarness DSH Release，再从原来的 Release 快捷方式重新打开。如果只剩无窗口的后台进程，可以在任务管理器确认程序路径和名称后，结束卡住的 `LearnHarness DSH.exe` 进程。保留正在运行的课堂和独立的 `LearnHarness DSH Main.exe`。若仍然失败，请检查 `%APPDATA%\LearnHarness DSH\logs\main.log` 中的启动错误。安装文件持续缺失时可重新运行正式安装包，不必删除课程、笔记或应用资料。

自 1.0.3 起，启动时会核对安装完成标记和关键文件。安装未完成或课堂服务启动失败时，应用会提示原因并释放单实例锁，方便你在安装结束后重新打开。

## 数据和模型

### 本机双版本

| 入口 | 用途 | 更新与资料 |
| --- | --- | --- |
| LearnHarness DSH Main | 测试本机 main 分支的最新成功构建。侧栏显示 MAIN，通用设置显示提交和构建时间 | 运行 `npm.cmd run desktop:dsh:main`，打包并完成隔离测试后切换桌面和开始菜单入口。资料放在 `%APPDATA%\LearnHarness DSH Main`。不访问 Release 更新源 |
| LearnHarness DSH Release | 与公开的 Windows 稳定版同步 | 由 NSIS 安装。启动和定期检查下方的 Windows 专用清单，也可从通用设置主动检查。资料放在 `%APPDATA%\LearnHarness DSH` |

Main 的每次构建使用独立目录。整包测试通过并核验桌面和开始菜单两个快捷方式后，脚本会清理旧的 Main 程序包。最新构建、运行中的版本和仍被快捷方式引用的版本会保留。旧进程退出后，下次成功构建时会再检查。缺少打包清单、存在链接、目录或文件信息已变化的版本会跳过。首次启动生成的应用图标缓存只有在路径、图标内容和元数据均与包内原件匹配时才视为正常。多出其他文件或缓存被修改时会保留整个目录。清理只检查当前 Main 根目录的 `builds` 子目录。

完全退出后从快捷方式再次打开即可使用新构建。默认根目录为 `%LOCALAPPDATA%\Programs\LearnHarness DSH Main`，可用 `LH_DSH_MAIN_ROOT` 指定另一块磁盘。构建或测试失败时，现有快捷方式保持原样。设置 `LH_MAIN_STAGE_ONLY=1` 时只构建和验证，激活时才切换和清理。

Main 默认对打包后的模型适配器及课程请求做隔离测试。构建前设置 `LH_DSH_BROWSER_TEST=1` 可要求浏览器通过首次开课、流式显示、工作区和并行助教等测试才更新快捷方式。设置 `LH_DSH_VOICE_MODEL` 指向已校验的 SenseVoice 模型目录可同时验证本机语音。设置 `LH_DSH_TEST_ELECTRON` 指向同版本独立的 `electron.exe` 可同时测试原生 DSH 窗口。这两项可选检查也需要启用浏览器测试。具体路径示例见[桌面验证](dsh-desktop-verification.md#隔离回归测试)。

### 首次使用

启动后直接进入新课页，点左上角的文件夹选择工作区。左侧「学习图谱」保留图谱和原有的开课入口。在「设置 → 模型」中添加提供商并选一个主模型。首次设置也能从本机 DSH Desktop 勾选导入，导入后独立保存。左侧「DSH 工作区」在本窗口载入随包的 DSH 原生客户端。可在原生视图的窗口顶部用同一个麦克风转写，确认文字后手动发送。点击「返回课堂」保留另一视图的草稿和工作进度。

课堂上方有创造模式、纯净带学、智能模式。输入栏旁可切换本课权限，或在普通输入框键入 `/permission`。在「设置 → 风味」选择新课默认模式、自动笔记开关、工作区内笔记目录和助教模型。在「设置 → 语音输入」可下载安装、导入、校验本机模型和试录。详见[第一节课与桌面验证](dsh-desktop-verification.md)。

### 本机中英语音输入

在「设置 → 语音输入」找到 Qwen3-ASR 1.7B。Windows x64 需要支持 CUDA 13 的 NVIDIA 显卡和驱动。展开「我的电脑能跑吗？」可复制配置检测提示词，交给能检查本机的 Agent。没有合适的显卡时，可以继续用 SenseVoice Small。

| 档位 | 模型下载量 | 首次下载合计 |
| --- | ---: | ---: |
| Q4_K 轻量 | 1.61 GB | 2.22 GB |
| Q8 高精度 | 2.51 GB | 3.12 GB |

两档均按需下载，共用约 615 MB 的 CUDA 运行包。只加载选中的一档，移除最后一档时才移除共用运行库。用「从已有目录导入」时，第一次需要所选 GGUF 和运行包，已有完整运行库时只需另一档的 GGUF。安装后点「选用」，再用「本机试录」检查语速和术语。

「启动时预加载」默认关闭，点麦克风时开始加载。开启后，应用会在启动时后台加载模型。空闲 10 分钟后自动释放显存。选用本机模型时录音在本机识别，提交后的文字由所选课堂模型处理。

### 从旧版升级

0.9.2 是首个公开 Windows 安装包。0.9.1 的离线样课没有更新程序，需要单独安装桌面版。文件较多，安装和覆盖更新可能持续几分钟。请等安装器完成，避免重复启动。若之前用过临时 Electron 版本，请从新的 Release 快捷方式打开，先前启动的临时窗口不会自动升级。

应用数据保存在 `%APPDATA%\LearnHarness DSH`，卸载时保留。原版 LearnHarness 和临时测试版有独立资料目录。本版不会自动复制其他版本的课程和密钥。

在「设置 → 模型」中选择 DeepSeek API 或添加其他模型提供商。自定义提供商支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 和 Google Gemini。填写 API 地址、模型 ID 和所需密钥，按实际能力勾选图片输入。远程服务使用 HTTPS，本机回环地址也支持 HTTP。更换保存过密钥的服务地址时需重新输入密钥。绿点说明运行时已列出可选模型，实际请求结果仍取决于账号和服务状态。

旧版设置中的教学、轻量、视觉三项无需逐个配置。选一个主模型即可开课。助教默认沿用 DSH 子代理设置，也可以单独选择模型。

在课堂输入简短问候后，老师可能需要先确认学习目标。此时侧栏显示 **Waiting for input**，主区出现问题卡。可以选现有选项、输入自己的想法或跳过。题卡绑定当前课程和本次请求。只要工作进程仍在，刷新页面会重新读取待答卡。旧版本退出时已经中断的提问不会自动重发。

## Alpha 预发布

编号示例为 `1.0.1-alpha.1`，标签为 `dsh-1.0.1-alpha.1`。在 GitHub 勾选 Pre-release，保留原稳定版为 Latest。上传安装器、同名 .blockmap、轻量包、`learnharness-dsh-win-x64-alpha.yml` 和本次校验文件。稳定更新器拒绝 Alpha 清单。

Alpha 需要手动安装，与正式版共用安装位置、课程和设置，安装前请备份。Main 仍使用独立目录。Alpha 也只自动检查后续更高的稳定版。

## 构建与验证

在 Windows x64 使用官方 Node.js 26.15.0 压缩包或兼容版本，保留 node.exe 旁的 LICENSE。使用干净的仓库副本，确保磁盘空间足够。PowerShell 命令如下。

```powershell
npm.cmd ci
npm.cmd run plugins:setup
npm.cmd --prefix runtime/dsh ci
npm.cmd run desktop:dsh:windows
```

脚本依次构建 Next.js、整理独立服务、安装隔离的 DSH 运行时、打包 Electron 并校验安装器摘要。Windows 打包只过滤依赖副本里已核对的调试映射与类型声明，保留课堂插件开发包、语音和离线 Office。原生文件和大文件仍使用内嵌的非固实 7z。小型 UTF-8 依赖和网页资源按路径分成稳定的独立 Brotli 块，安装时由包内校验过的 Node 还原。自 1.0.6 起，进度条和百分比显示全程累计进度，另列当前步骤和已用时间。准备完成为 10%，解压完成为 60%，部署完成为 95%，最终校验成功后到达 100%。

构建会在新的隔离目录中执行正式安装器的组件部署与完成步骤，不写注册表或创建快捷方式。只有文件计数、四个关键文件的 SHA-256、文本块校验都通过后，安装器才可在完成步骤写入与本次 `BUILD_ID` 对应的 `.lh-ready`。正式版启动时检查这个标记，安装不完整、服务提前退出或就绪超时会提示并释放单实例锁。中断后重试时，已经部署且内容逐字节相同的文本文件可以复用。遇到链接或内容不同的文件时会停止，避免覆盖。

打包脚本使用刚解压的目录作为 `win-unpacked`，验证首页首次请求和新课输入框，执行启动、更新和独立课堂回归后才生成校验清单。如果本地安装了开发用的 Electron，构建还会在同一个临时资料目录里加载包内的 `app.asar` 两次，第一次模拟缺少课堂文件，第二次验证能打开课堂且更新器空闲。可用 `LH_DSH_TEST_ELECTRON` 指定独立的 `electron.exe`。这一步不会启动已安装的桌面版。Main 的独立目录直接包含运行时，不依赖安装标记。仅修改安装器时可以在已有相同版本 DSH 构建的前提下使用 `npm.cmd run desktop:dsh:package`。

在已安装 Chrome 的 Windows 上可运行以下命令。测试使用临时资料目录和本地模型替身。官方 DeepSeek 适配器的测试使用本机模拟的 Messages 服务，覆盖加载、思考片段、正文和重连。

```powershell
node --test tests/dsh-windows-installer.test.mjs tests/dsh-windows-staging.test.mjs tests/dsh-update-flow.test.cjs
node --import tsx --test tests/dsh-startup.test.ts tests/dsh/clarification.test.ts
$app = Resolve-Path dist/dsh-windows/win-unpacked
$env:LH_DSH_SMOKE_SERVER = Join-Path $app 'resources\server'
$env:LH_DSH_SMOKE_ELECTRON = Join-Path $app 'LearnHarness DSH.exe'
$env:LH_DSH_BROWSER_TEST = '1'
node --import tsx --test --test-concurrency=1 tests/dsh/providers.smoke.ts tests/dsh/standalone.smoke.ts
```

### 开课卡住时的回归检查

Main 和 Release 都要验证首轮加载。新课发送 `hi`，在首个片段抵达前刷新，确认等待标识保持可见。模拟服务随后分段返回思考文字和正文。当前的思考区会自动展开，手动折叠后，新片段不会强行打开它。正文开始前后均可检查内容，结束后历史里只保留一份。模型没有返回思考内容时，界面只展示等待状态。

使用上面的本地模拟服务执行 `providers.smoke.ts`，可设置 `LH_DSH_CARD_SCREENSHOT` 为截图的绝对路径（以 `.png` 结尾）。先让老师直接回复一轮，再从输入框发送 `hi`。第二轮返回 DSH 的 `ask_user_question`，侧栏应从 Working 切到 Waiting for input。刷新页面后应仍有三项可选。提交其中一项后，教师继续回复，提问卡消失。测试会检查模拟服务收到的请求数，避免刷新或提交导致重复调用。

另用 `node --import tsx --test tests/dsh/clarification.test.ts` 检查答复与课程和请求的绑定。上述测试均不需要把真实课程发送给外部服务。仅验证模型返回一段文本无法覆盖等待学生回答的分支。

## 发布和更新

发布前在 [dsh-release-highlights.json](../scripts/dsh-release-highlights.json) 里按完整稳定版号填写 1–3 条亮点。中英文条数相同，每条中文最多 32 个字符、英文最多 96 个字符，只写纯文本。先说用户能做什么，把这几句也放到 GitHub 发行说明开头。打包时同一份文案会写入安装包和更新清单。未配置亮点的版本沿用原提示，不会显示上个版本的文案。

支持亮点的正式版在下载前的右下角提示和「设置 → 通用」里显示新版本亮点，保留完整发行说明链接。1.0.6 及更早的客户端在下载前只能看到原来的提示。升级到含亮点的版本后，首次打开会轻提示一次，也可在设置里回看。首次全新安装不弹提示。此功能不新增网络请求，不影响 Main。

在 `dsh-windows.json` 中递增稳定版版本号，然后重新完整构建。构建命令不会发布。经审核后，在 EricWang1358/learnharness 的 `dsh-<version>` 稳定版 Release 上传 `dist/dsh-windows` 中的五个文件。核对同一构建产出的四项 SHA-256 后再设为 Latest。

- `LearnHarness-DSH-<version>-x64-Setup.exe`
- `LearnHarness-DSH-<version>-x64-Setup.exe.blockmap`
- `LearnHarness-DSH-<version>-x64-Update.lhp`
- `learnharness-dsh-win-x64.yml`
- `SHA256SUMS-windows.txt`

Windows DSH 的新构建默认在启动及每 24 小时检查一次版本。在「设置 → 通用」可关闭自动检查，手动检查仍然可用。两种检查只读取版本信息和核实已有缓存。下载和重启均需单独确认。Main 和其他平台的更新方式保持原样。

### 轻量更新和快速重启

1.0.4 及更早的已发布版本仍会使用常规安装。首次装入支持轻量更新的客户端后，后续兼容版本才能走快速重启。新安装或修复时运行完整安装器，`.lhp` 由客户端使用，无需手动解压。

1. 检查版本时，应用会比对本机清单和新版运行环境标识。两者匹配时显示预计的轻量下载量。点「下载并准备」后仍可使用课堂，也可取消或隐藏进度。
2. 应用按需下载变动的分组，在后台核对本机文件，复用原有 Node、DSH 和课堂依赖。下载源不支持分段时，可能会取回整份轻量包。若底层有变、校验失败或空间不足，应用会说明原因。选择常规更新需要再次点击。
3. 准备就绪后请保存当前内容，方便时点「快速重启」。课堂生成、批改或助教仍在工作，或无法确认任务状态时，应用会暂停重启。任务结束后请再次点击。直接退出不会安装，下次需要重新准备轻量更新。
4. 新版服务和首个课堂窗口成功打开后，更新程序会清理备份。如果新版提前退出，会尝试还原旧文件并重开旧版。旧版恢复后，重新检查同一版本可选常规安装。如新版仍运行但未确认就绪，更新程序保留备份，不会强行覆盖使用中的文件。

轻量更新的临时空间包括压缩分组、变化的应用文件和桌面主程序的本地副本。旧文件在同一磁盘上改名保留，便于启动失败时还原。个人课程和设置位于程序目录之外。保留安装目录中的 `resources/dsh-app.br` 和 `resources/server/.lh-ready`，以便校验。

### 常规更新

点「下载更新」或「下载常规更新」后才会请求安装包或差分块。完整包大小和实际下载量分开显示。下载后选择「重启安装」才会退出安装，点「稍后」或正常退出会保留安装器缓存。重新检查发现已验证的同版本缓存，可直接重启安装。

更新器请求 [DSH 专用清单](https://github.com/EricWang1358/learnharness/releases/latest/download/learnharness-dsh-win-x64.yml)，只接受版本更高且安装器名称匹配的 Windows x64 稳定版。Latest 缺少该清单时检查会失败，应用不会转到上游 LearnHarness 更新源。

检查版本使用 Latest，安装器、差分文件和轻量包按确认过的版本从 `releases/download/dsh-<version>/` 获取。清单的 `files` 仍只列出原有安装器，轻量包的分组长度、摘要和底层标识单独列在 `dshQuick` 中，便于旧客户端继续使用。新旧两个版本各自的 `.blockmap` 需要保留在对应的 Release 中。常规更新优先复用本地安装包能匹配的部分。缺少旧差分文件或本地缓存时，可能要下载完整安装包。

### 更新失败时如何排查

在包含诊断功能的 Windows Release 中，打开「设置 → 通用 → 版本」，查看失败阶段、错误码和对应的建议。点「复制排查提示词」可把版本、失败阶段、可识别的错误码和公开地址复制给支持人员或 AI 助手。应用不会自动发送内容。剪贴板不可用时可在文本框内手动选择复制。安装阶段的提示覆盖应用退出前的校验和启动安装器时能收到的错误，退出后请以安装器的提示为准。

1. 旧版只显示「无法检查更新」时，先分别访问[发行页](https://github.com/EricWang1358/learnharness/releases/latest)和[版本清单](https://github.com/EricWang1358/learnharness/releases/latest/download/learnharness-dsh-win-x64.yml)。清单是很小的文本文件，无需运行安装包。
2. 若能打开发行页却拿不到清单，请检查 GitHub 跳转后的下载域名（如 `release-assets.githubusercontent.com`）是否可达。使用代理时比较两个域名的分流规则。若浏览器两项都正常，请对比应用的网络环境并重新检查。
3. 对外反馈只需要版本、阶段、错误码和上述检查的结果。请勿发送完整日志、带签名的临时下载地址或代理凭据。安装包校验失败时请重新检查并下载，保留校验。

### 判断更新慢在哪一步

Windows 常规更新使用 [NSIS 差分下载](https://www.electron.build/docs/api/electron-updater.class.nsisupdater/#disabledifferentialdownload)。在 `%APPDATA%\LearnHarness DSH\logs\main.log` 中查找 `Full:` 和 `To download:`，分别对应完整安装包大小和差分计划下载量。再检查同次更新有无 `fallback to full download`。设置中的进度来自当前下载，不包含退出后的安装时间。

例如，0.9.2 → 1.0.0 的两个公开版本按现有更新器计算，1,088 个变化块合并成 54 个下载区间，共 22,355,014 字节，约占完整包的 5.8%。当前 GitHub 源逐段请求，网络往返、从磁盘复制未变化的数据、校验都会耗时。一次本机记录从差分开始到下载完成约 134 秒。评估提速时分别记录下载和退出安装时间，避免把区间数当成变化块数。

重启安装时，旧版卸载器逐个迁移课堂程序文件可能占用数分钟。新版安装器在同一用户、同一目录的 Release 升级中，核对注册信息、旧版组件和就绪标记后，尝试在同一卷上整体暂存 `resources/server`。条件不符或无法移动时沿用原流程。旧版卸载失败时会尝试还原暂存目录，遇到目标被占用等情况会保留原件并提示路径。新组件仍须解压和校验。测量时请分别记录新组件就绪和安装器退出时间，临时文件清理可能在就绪后继续。

### 缓存与安装空间

- `%LOCALAPPDATA%\learnharness-dsh-updater\installer.exe` 与同目录的 `current.blockmap` 用于下次差分。清空缓存会失去本地基包。
- 新版在 `pending` 里重建完整安装器，确认重启后由 NSIS 安装。更新时仍要给重建和解包留足空间。正式版启动后异步核对当前版本的待安装 EXE，仅在它与基包大小和 SHA-512 一致时删除该副本。其他版本、个人下载目录和 Main 构建不受影响。
- 支持轻量更新的版本会在后台准备变动的应用文件，临时占用见「轻量更新和快速重启」。运行环境不兼容时仍需为常规安装预留空间。
