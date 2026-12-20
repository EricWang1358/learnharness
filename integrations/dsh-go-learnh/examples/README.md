# 在电脑上备好题，到手机上练

在仓库根目录完成 `npm ci` 后运行 `npm run desktop:dsh:phone`。从 `dist/learnh-phone/` 取文件。第一次在 DSH Go 的本机引擎安装一次 `.tgz`，重启引擎后在「随身练习」中导入 JSON。以后换题只传 JSON 即可。

| 案例 | 题单 | 浏览器版 |
| --- | --- | --- |
| 一次改签、两封邮件。判断扣款证据、设计重试、合并工具结果、评估时延，15 题 | [Agent-Lab.zh-CN.json](Agent-Lab.zh-CN.json) | LearnH-practice.html |
| 排查丢失的第 108 帧。手算环形队列，写出反例，核对事件时间和峰值，12 题 | [Queue-Lab.zh-CN.json](Queue-Lab.zh-CN.json) | Queue-Lab.zh-CN.html |

每套题附两份讲义。可以在第二套的「挑题练习」输入 `#3,6,7,12` 练代码纠错和回归测试。浏览器版可离线打开，关页前请保存复习清单。把清单带回电脑，在 `LearnH-editor.html` 打开同一份原题单再筛题。

两个案例均为虚构。题单内含参考答案，发给他人前请核对内容。个人题单不应放入此示例目录。
