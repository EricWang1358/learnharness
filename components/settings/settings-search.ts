import { localize, type UiLanguage } from "../ui-messages";
import { KEYBOARD_ACTIONS, type KeyAction, type TeachingPreference } from "@/src/core";
import { STUDY_PRESETS, TEACHING_COPY } from "./teaching-options";

type Link = readonly [label: string, target: string, keywords?: string];
const pageKeywords: Record<string, string> = {
	account: "订阅 额度 登录 充值 balance credits login",
	keys: "API Key apikey 密钥 供应商 服务商 端点 连接 DeepSeek Gemini OpenAI Provider",
	presets: "智能体 agent preset",
	skills: "skill 技能包",
	voice: "语音识别 听写 麦克风 录音 转写 dictation speech audio recording",
	flavor: "课堂模式 智能分工 主讲 助教 默认值",
	agent: "后台模型 工具 助手",
	teaching: "教学与练习 教学偏好 课堂 复习 course pedagogy practice settings",
	classroom: "阅读设置 答题 习惯 题卡 answer exercises",
	appearance: "主题 theme dark light 夜间 深色 浅色",
	graph: "知识点 learning graph",
	keyboard: "快捷键 组合键 按键绑定 键盘快捷键 重新绑定 hotkeys shortcuts rebind",
	defaults: "还原 重置 设置重置 恢复出厂 撤销 undo restore reset defaults",
	plugins: "插件市场 社区 扩展 extension",
	"core-plugins": "内置插件 core plugins",
};

// Action names are stable. Bindings are editable and deliberately not indexed.
const shortcutAliases: Partial<Record<KeyAction, string>> = {
	"toggle-dictation": "语音快捷键 录音快捷键 话筒快捷键 麦克风快捷键 麦克风 录音 voice microphone speech recording",
	"cycle-thinking": "推理强度快捷键 reasoning",
	"toggle-sidebar": "侧边栏快捷键 侧栏快捷键",
	"toggle-question-thread": "侧问快捷键 追问快捷键 题目提示",
	"sessions-search": "搜索课程快捷键 课程搜索",
	"open-settings": "设置快捷键",
	"open-model-picker": "切换模型快捷键 模型快捷键",
};

const teachingAliases: Partial<Record<TeachingPreference, string>> = {
	assessment: "动态摸底 跳过摸底 诊断 难度自适应 placement",
	pace: "讲课速度 节奏快慢 speed",
	difficulty: "题目难度 期末考试 quiz difficulty",
	feedback: "错题讲解 批改 解析 correction",
	finale: "综合题 期末大题 多小问 场景题 收尾 结课题 capstone final exam",
	materials: "题库 材料 原卷 原题 试题 练习 改编 变体 variant",
};

// Only product-owned labels and search terms. Never index setting values,
// classroom text, paths, model configurations or editable prompt content.
const destinations: Record<string, readonly Link[]> = {
	general: [
		["界面语言", "ui-language", "中文 English language 切换中英文"],
		["新会话默认权限", "dsh-default-permission", "工作区 只读 sandbox approval permission 审批 沙箱"],
		["版本与更新", "row-version", "版本号 alpha Main Release 升级 更新进度 自动更新 安装 下载 检查更新 回退 upgrade download"],
	],
	keys: [["默认主模型", "dsh-default-model", "主讲 model primary"]],
	voice: [
		["选择语音识别服务", "voice-settings", "语音转文字 语音模型 语音来源 引擎 切换 本地模型 engine provider"],
		["麦克风", "voice-device", "设备 默认 输入源 话筒 microphone audio device mic"],
		["自动停止录音", "voice-duration", "秒 录音时长 录音时间 录音上限 时限 duration length seconds limits time timer"],
		["录音计时", "voice-clock", "倒计时 录音倒计时 语音倒计时 剩余时长 已录时长 计时器 countdown remaining elapsed time left clock"],
		["追加语音时", "voice-separator", "分隔符 换行 追加方式 空格 回车分隔 separator newline space"],
		["底栏语音按钮", "voice-toolbar", "底部 工具栏 图标 录音按钮 显示文字 compact toolbar icon"],
		["在阅读思路旁显示麦克风", "voice-reading-mic", "阅读思路语音 阅读思路录音 阅读思路麦克风 阅读笔记 按钮 话筒 mic reading thinking"],
		["本机识别", "voice-model-sensevoice", "SenseVoice 本机模型 本机语音 本地 离线 不上传 中文 on-device offline local"],
		["Qwen3-ASR", "voice-model-qwen3-asr", "Qwen Q4 Q4_K Q4K Q8 轻量 高精度 千问 通义 本机 离线 中英混说 显存 配置检测 预加载 NVIDIA GPU CUDA preload VRAM"],
		["Whisper", "voice-model-whisper-turbo", "本机 本地 离线 turbo"],
		["Parakeet", "voice-model-parakeet", "本机 本地 离线"],
		["云端服务", "voice-cloud", "上传 在线 OpenAI Deepgram Groq 硅基流动 Gemini ASR upload online"],
	],
	flavor: [
		["新课默认模式", "dsh-default-mode", "纯净带学 智能分工 创造模式 路由 smart creator"],
		["默认把握度", "dsh-default-confidence", "掌握度 自评 百分比 置信度 confidence"],
		["新课自动整理笔记", "dsh-auto-notes", "助教 自动笔记 总结 notes"],
		["笔记与讲义位置", "dsh-note-location", "文件夹 路径 目录 输出位置 folder output location path"],
	],
	agent: [
		["Model assignments", "group-models", "主讲 辅助 视觉 看图 推理强度 提取模型 缓存 vision thinking cache"],
		["Concurrent worker requests", "worker-request-concurrency-row", "后台任务 并发数 worker limit"],
		["Tools", "group-tools", "图谱工具 跨课程 会话工具 tools graph sessions"],
		["Quizzing mechanics", "quiz-mechanics-row", "题型 选择题 自由作答 自动 测验模式 单选 题目类型 多选 multiple choice free response quiz format"],
		["Context", "group-context", "上下文压缩 整理上下文 压缩阈值 compaction token threshold"],
		["System prompts", "group-prompts", "系统提示词 自定义 prompt override"],
	],
	teaching: [
		["常用组合", "teaching-presets", ["学习预设 期末复习 复习模式 exam prep", ...STUDY_PRESETS.flatMap(p => [p.name, localize(p.name, "en")])].join(" ")],
		...Object.entries(TEACHING_COPY).map(([key, copy]) => [
			copy.label, "teaching-" + key,
			[key, ...Object.values(copy.choices).flatMap(([label, hint]) => [label, hint, localize(label, "en"), localize(hint, "en")]),
				teachingAliases[key as TeachingPreference],
			].join(" "),
		] as const),
	],
	classroom: [
		["正文行距", "classroom-readingLineHeight", "对话行距 正文行高 聊天行距 line spacing"],
		["题目行距", "classroom-questionLineHeight", "题干行距 选项行高 题目行高 question line spacing"],
		["选项间距", "classroom-choiceSpacing", "选择题 选项间隙 选项距离 题目间距 紧凑 宽松 compact spacing"],
		["题卡宽度", "classroom-cardWidth", "题目宽度 练习宽度 题干宽度 加宽 宽屏 尽量铺满 question width wider card full width"],
		["作答字号", "classroom-answerFontSize", "输入框字号 回答框字号 作答框字号 答案字号 答题字号 思路字号 回答字体 输入字体 answer font"],
		["阅读思路高度", "classroom-notesLimitRem", "思路框 输入框 笔记高度 reading thinking notes limit"],
		["作答框高度", "classroom-answerHeight", "回答框高度 答案框高度 输入框高度 作答高度 答题框高度 answer input height tall short"],
		["提交按键", "classroom-submitShortcut", "回车 回车提交 回车换行 下一题 快捷键 提交快捷键 Ctrl+Enter Ctrl+回车 enter-to-submit next problem newline keyboard shortcut"],
		["底栏用量", "classroom-usageSummary", "统计 费用 价格 成本 余额 上下文 消耗 隐藏 图标 显示用量 token cost usage stats"],
	],
	appearance: [
		["Colors", "group-colors", "配色 主题色 自定义 colour palette"],
		["Reading font", "row-font", "字体 字型 对话字体 字体家族 font family"],
		["Reading font size", "row-prose-size", "对话字号 正文字号 调整字号 聊天字号 放大文字 chat text font size"],
		["Question font size", "row-question-size", "题干字号 选项字号 题目字体 题卡字号 选择题字体 字体大小 stem choices font size"],
		["Code ligatures", "row-code-ligatures", "代码字体 连字"],
		["Session names in serif", "row-session-serif", "课程标题 侧栏 字体 sidebar"],
		["Compact session list", "row-compact-session-list", "侧栏 课程列表 密度 sidebar compact lessons"],
		["Heading weight", "row-heading-weight", "标题粗细 加粗 bold"],
		["Transcript width", "row-transcript-width", "正文宽度 页面宽度 聊天宽度 chat width"],
		["Adapt question layout", "row-adaptive-questions", "题卡布局 自适应 分栏 column layout"],
		["Your thinking", "row-expand-userThinking", "自动展开思路 展开回答 折叠作答 start expanded collapse"],
		["Why explanations", "row-expand-why", "自动展开解析 自动展开答案 折叠解析 start expanded collapse"],
		["Agent thinking", "row-expand-agentThinking", "自动展开思考过程 折叠思考 显示推理 start expanded collapse reasoning"],
	],
	keyboard: KEYBOARD_ACTIONS.map(action => [action.label, "kbd-row-" + action.id, shortcutAliases[action.id]] as const),
	graph: [
		["Extraction", "graph-row-enabled", "抽取 知识图谱开关 提取文件 PDF"],
		["Graph rendering", "graph-row-rendering", "显示 渲染 关系图"],
		["Files processed at once", "graph-row-import-concurrency", "资料导入 并发 并行 文件数量 队列 限速 串行 PDF 同时 429 import concurrency queue rate limit"],
		["Extraction chunk budget", "graph-row-chunk-tokens", "分块 token PDF 提取预算"],
	],
	defaults: [
		["录音与底栏", "restore-voice", "语音 麦克风 voice toolbar"],
		["阅读与作答", "restore-classroom", "课堂 阅读 作答 reading answer"],
		["学习偏好", "restore-teaching", "练习 教学 teaching practice"],
		["对话与题目字号", "restore-size", "字体 字号 font size"],
		["对话布局", "restore-layout", "布局 layout"],
		["自动展开", "restore-expanded", "展开 expanded"],
	],
};

export interface SettingsMatch<K extends string> {
	section: K;
	label: string;
	group: string;
	target?: string;
}

const normalize = (v: string) => v.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

// A Chinese query may join a section or topic and a setting without
// spaces (e.g. 语音输入时长). Split at most once, only within one result.
function compoundMatch(term: string, contains: (part: string) => boolean) {
	if (term.length < 4 || term.length > 24 || !/\p{Script=Han}/u.test(term)) return false;
	for (let i = 2; i <= term.length - 2; i++) {
		if (contains(term.slice(0, i)) && contains(term.slice(i))) return true;
	}
	return false;
}

export function searchSettings<K extends string>(
	query: string, sections: readonly { id: K; label: string }[], language: UiLanguage,
): SettingsMatch<K>[] {
	const terms = query.trim().normalize("NFKC").replace(/(?:文字|字体)大小/gu, "字号")
		.replace(/^alpha\.\d+$/iu, "alpha").split(/\s+/u).map(normalize).filter(Boolean);
	if (!terms.length) return [];
	const compact = terms.join("");
	const hits: { rank: number; match: SettingsMatch<K> }[] = [];
	for (const { id, label } of sections) {
		const plugin = id.startsWith("plugin:");
		const group = plugin ? label : localize(label, language);
		const groupNames = [label, localize(label, "zh"), localize(label, "en")].map(normalize);
		function consider(title: string, target?: string, aliases = "") {
			const names = [title, localize(title, "zh"), localize(title, "en")].map(normalize);
			const keywords = aliases.split(/\s+/u).map(normalize);
			const tokens = [...names, ...keywords, ...groupNames];
			const contains = (term: string) => tokens.some(token => token.includes(term));
			const direct = terms.every(contains);
			if (!direct && !terms.every(term => contains(term) || compoundMatch(term, contains))) return;
			const rank = !direct ? 5 : names.includes(compact) ? 0 : names.some(n => n.startsWith(compact)) ? 1 :
				names.some(n => n.includes(compact)) || keywords.includes(compact) ? 2 :
				terms.every(term => groupNames.some(name => name.includes(term))) ? 4 : 3;
			hits.push({ rank, match: { section: id, label: target ? localize(title, language) : group, group, target } });
		}
		consider(label, undefined, pageKeywords[id]);
		// Keep reset actions out of everyday searches for a preference. Chinese
		// queries often join the action and the group into a single word.
		if (id === "defaults" && !/(恢复|还原|重置|撤销|reset|restore|undo|defaults)/.test(compact)) continue;
		for (const [title, target, synonyms] of destinations[id] ?? []) {
			if (id !== "defaults") { consider(title, target, synonyms); continue; }
			const words = [title, ...(synonyms ?? "").split(" ")];
			consider(title, target, [synonyms, "reset restore undo defaults",
				...["恢复", "还原", "重置"].flatMap(verb => words.map(word => verb + word))].join(" "));
		}
	}
	return hits.sort((a, b) => a.rank - b.rank).map(h => h.match);
}
