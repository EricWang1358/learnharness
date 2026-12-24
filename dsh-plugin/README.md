# LearnHarness 学习课堂 · DSH 插件

版本 `0.0.2`，支持 DeepSeek Harness Web 和 Desktop 的 `0.3.0-rc.4`、`0.4.0-alpha.1`。课堂使用原来的 DSH 会话、模型和思考档位。无需另装 LearnHarness 桌面应用或给插件配置密钥。

## 安装

1. 在要使用的 DSH Web 或 Desktop 中打开「插件」→「添加插件」。两个客户端的插件配置独立，想两边都用就各安装一次。
2. 把下面整行链接粘贴到「包名或地址」，点击「安装」，按 DSH 提示刷新或重启。确认「LearnHarness 学习课堂」已启用。

```text
https://github.com/EricWang1358/learnharness/releases/download/dsh-learn-plugin-v0.0.2/dsh-learnharness-0.0.2.tgz
```

也可以通过命令行安装到 Web 配置，再启动或重启 DSH Web。

```sh
dsh plugin --profile web add "https://github.com/EricWang1358/learnharness/releases/download/dsh-learn-plugin-v0.0.2/dsh-learnharness-0.0.2.tgz"
dsh web
```

用 Desktop 自带的命令行安装时，先打开一次 Desktop 完成初始化，再完全退出（包括系统托盘）。在已接入 Desktop 命令的终端中执行以下命令，然后重新打开应用。

```sh
dsh plugin --profile desktop add "https://github.com/EricWang1358/learnharness/releases/download/dsh-learn-plugin-v0.0.2/dsh-learnharness-0.0.2.tgz"
```

如果宿主无法访问 GitHub，在 [独立 Release](https://github.com/EricWang1358/learnharness/releases/tag/dsh-learn-plugin-v0.0.2) 下载 `dsh-learnharness-0.0.2.tgz`，把上述命令里的 URL 换成下载文件的绝对路径。安装包和校验文件在同一个 Release 中。GitHub 自动生成的 Source code 压缩包供开发使用。升级时关闭课堂，装入新链接后重启宿主。原有会话和课程文件继续保留。

## 第一次上课

- 从侧栏点「学习课堂」，选择普通学习工作区，点「开新课」。输入课名，比如“导数和切线”。可以在「本次主题」写“我会算斜率，但不懂导数”，再点「开始上课」。
- 若首次启动时只看到「未分组」，请先点「添加工作区」，选一个本机学习文件夹。已有工作区时可直接选择。
- Web 默认打开第二个窗口，需要保持原 DSH 页面开启。浏览器拦截弹窗时会改用当前页，也可在选课时取消勾选「独立课堂窗口」。
- Desktop 禁止插件弹出浏览器窗口，课堂在应用内全屏打开。点「原会话」或右上角的关闭按钮即可回到 DSH。老师需要操作授权时，点「去 DSH 确认」核对命令和目标目录。处理后可从「最近上课」重新进入。
- 新课使用 DSH 的标准会话。模型和思考档位在课堂和原会话之间双向更新。DSH 还可能把上次选择带到新会话。没配模型时，先去 DSH 的「设置」→「模型」完成配置，再在课堂中选择。课程使用原有模型额度。授权、查看工具执行和处理连接问题都在 DSH。
- 在同一个工作区里有多节同名课时，「最近上课」会显示时间。DSH 提供模型记录时也会显示上一次使用的模型。提交期间如果 DSH 切换了模型或思考档位，请核对后再发送，草稿会保留。
- 课堂会显示单选、多选、自由作答和六档把握度。点「我还不会」可以撤销，提交后才计入待复测。数字键按屏幕次序选项，上下键移动，空格选中，左右键调整把握度。在输入框按 Enter 提交，Shift + Enter 换行。
- 「先问老师」保留题目、选择和思路，右栏可以连续追问。点「继续答题」再交卷。「跳过本题」需确认，跳过不计对错。
- 「错题复测」可以针对本次会话已判为需复习的题换题再考，也可以请老师从已有学习进度中复测。老师已经出了下一题时，点「暂存当前题，先复测」。复测批改后回到原题，保留这个客户端里的选项、把握度和草稿。「学习记录」保留各次作答、把握度和批改。
- 点「原会话」可回 DSH 阅读或继续聊天。关闭课堂窗口后，从「学习课堂」首页的「最近上课」回到原会话。重开原课本身不会调用模型。课程改过标题时，也可以先开原会话，再从右侧栏「学习课堂」找回带开课记录的课程。

## 记录与文件

| 内容 | 保存位置和恢复方式 |
| --- | --- |
| 课堂对话 | DSH 原会话。题目、追问、作答和笔记都是可读消息。重开时按可见消息恢复。插件不接管会话存储。 |
| 未交卷的草稿 | 当前客户端的本地存储，按工作区、会话和题目区分。草稿不跨客户端同步，换浏览器、站点地址或清理站点数据后可能无法恢复。 |
| Markdown | 默认在工作区的 `DSHLearn/课程名/课堂笔记.md` 和 `学习进度.md`。文件保存依赖宿主权限和可执行的 Node。 |
| 手动导出 | 「课堂笔记」→「本次会话」→「导出 Markdown」，下载本次会话里的笔记和答题记录，不需要模型调用。 |

「整理并保存」会请老师根据本课记录整理笔记，经 DSH 授权写入并读回。对话里出现笔记不代表文件已保存。点「笔记原件」或「学习进度」查看工作区实际内容。没有授权或文件助手不可用时，仍可在会话内学习并手动导出。

「全局课程」按工作区查找最近会话和已有课程文件。默认搜索 `DSHLearn` 下的一级目录，需要同时有两份 Markdown，且进度文件首行为 `<!-- learnharness:course:v1 -->`。用其他目录时点击「目录」填写工作区内的相对路径。每批检查 40 个候选目录，更多课程可继续加载。搜索受 DSH 的文件权限、返回上限和可用会话限制。

已有文件但没有可核对的 DSH 会话时，首次续学会创建标准会话，按文件恢复。若原课程未接入，先核对工作区和目录，按提示确认是否补建进度文件。插件不会自动导入桌面端私有历史。

## 使用边界

- 题卡和批改依靠 `/learnharness` 技能约定的中文 Markdown 标题。不同模型遵循格式的程度会有差异。普通文字提问可以点「把这条当作题目」，缺少明确判定时可点「补充批改」。DSH 原文仍可查看。
- 课程窗口为中文界面。LearnHarness 独立版的知识图谱、语音、复杂组卷与后台助教暂未移植。
- 同一工作区里，若两个客户端能看到同一条 DSH 会话，就能沿用它的对话历史。若只共享课程目录，只能按 Markdown 文件续学。安装插件不会复制其他客户端的模型配置。
- 若存在同名的用户或工作区技能，请核对后再启动课堂。插件会检查当前会话解析到的 LearnHarness 技能，避免误发。
- 在 DSH 卸载插件或执行 `dsh plugin --profile web remove dsh-learnharness`。插件不会删除 DSH 会话或课程文件。浏览器草稿保留在原站点，清理站点数据也会影响该站点的其他本地设置。

## 从源码构建

从[插件标签](https://github.com/EricWang1358/learnharness/tree/dsh-learn-plugin-v0.0.2)检出完整仓库，使用 Node.js 26.15.1 或兼容版本。只需在 `dsh-plugin` 目录执行以下命令。

```sh
npm ci
npm test
npm run build
npm pack
```

`build.mjs` 从仓库桌面源码直接复用 `components/lh-mark.tsx`、`components/confidence-rail.tsx` 和 `components/question-option-presentation.tsx`，产出自包含的 `client.js`。安装时由 DSH 提供 React 和 React DOM。开发时修改源码后先运行 `npm run build`，再运行 `npm test` 检查生成文件和功能。第三方许可见 [NOTICE.md](./NOTICE.md)。
