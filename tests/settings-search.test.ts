import assert from "node:assert/strict";
import { it } from "node:test";
import { searchSettings } from "../components/settings/settings-search.ts";

const sections = [
	{ id: "general", label: "通用设置" }, { id: "voice", label: "语音输入" },
	{ id: "classroom", label: "阅读与作答" }, { id: "appearance", label: "外观" },
	{ id: "teaching", label: "学习偏好" }, { id: "agent", label: "教学与模型分工" },
	{ id: "defaults", label: "恢复默认设置" }, { id: "keyboard", label: "快捷键" },
	{ id: "plugin:abc", label: "Flashcards" },
];

it("finds controls by exact name, bilingual synonyms and normalized keyboard chords", () => {
	for (const [query, target] of [
		["阅读思路 麦克风", "voice-reading-mic"], ["voice 录音时长", "voice-duration"],
		["倒计时", "voice-clock"], ["voice time left", "voice-clock"],
		["考前冲刺", "teaching-presets"], ["Build foundations", "teaching-presets"],
		["ＳｅｎｓｅＶｏｉｃｅ", "voice-model-sensevoice"], ["Ctrl + Enter", "classroom-submitShortcut"],
		["预加载", "voice-model-qwen3-asr"], ["VRAM", "voice-model-qwen3-asr"],
		["Q4_K", "voice-model-qwen3-asr"], ["Q8", "voice-model-qwen3-asr"],
		["输入框字号", "classroom-answerFontSize"], ["题干字号", "row-question-size"],
		["题目宽度", "classroom-cardWidth"], ["Full width", "classroom-cardWidth"],
		["输入框高度", "classroom-answerHeight"], ["Answer field height", "classroom-answerHeight"],
		["对话字号", "row-prose-size"], ["COMPACT session list", "row-compact-session-list"],
		["测验方式", "quiz-mechanics-row"], ["结课 综合题", "teaching-finale"],
		["先问我", "teaching-finale"], ["Exam level", "teaching-difficulty"],
		["题册", "teaching-materials"], ["回退", "row-version"], ["权限", "dsh-default-permission"],
		["阅读思路语音", "voice-reading-mic"], ["语音倒计时", "voice-clock"], ["回车换行", "classroom-submitShortcut"],
		["自动展开解析", "row-expand-why"], ["自动展开思考", "row-expand-agentThinking"],
		["语音快捷键", "kbd-row-toggle-dictation"], ["shortcut microphone", "kbd-row-toggle-dictation"],
		["Keyboard Question submit", "kbd-row-question-submit"], ["侧问快捷键", "kbd-row-toggle-question-thread"],
	] as const) {
		for (const language of ["zh", "en"] as const) {
			assert.equal(searchSettings(query, sections, language)[0]?.target, target, query);
		}
	}
	assert.equal(searchSettings("字号", sections, "en").some(hit => hit.label === "Question font size"), true);
	assert.equal(searchSettings("question font size", sections, "zh")[0]?.label, "题目字号");
	assert.equal(searchSettings("语音输入", sections, "zh")[0]?.target, undefined);
	assert.equal(searchSettings("flashcards", sections, "zh")[0]?.section, "plugin:abc");
});

it("finds common joined phrases but never combines unrelated controls", () => {
	for (const [term, target] of [
		["题目字体大小", "row-question-size"], ["题干文字大小", "row-question-size"],
		["聊天字体大小", "row-prose-size"], ["输入框字体大小", "classroom-answerFontSize"],
		["语音输入时长", "voice-duration"], ["麦克风设备", "voice-device"],
		["阅读思路按钮", "voice-reading-mic"], ["语音转文字", "voice-settings"],
		["回车", "classroom-submitShortcut"], ["作答快捷键", "classroom-submitShortcut"],
		["token消耗", "classroom-usageSummary"], ["更新Ｍａｉｎ", "row-version"],
		["alpha.2", "row-version"], ["版本更新", "row-version"],
		["讲解错题", "teaching-feedback"], ["原题练习", "teaching-materials"],
		["期末考试", "teaching-difficulty"], ["测验题型", "quiz-mechanics-row"],
		["recording length", "voice-duration"], ["Enter to submit", "classroom-submitShortcut"],
	] as const) {
		for (const lang of ["zh", "en"] as const) {
			assert.equal(searchSettings(term, sections, lang)[0]?.target, target, term);
		}
	}
	assert.deepEqual(searchSettings("麦克风题干", sections, "zh"), []);
	assert.deepEqual(searchSettings("录音考前冲刺", sections, "zh"), []);
});

it("keeps reset actions out of regular results and supports explicit reset queries", () => {
	for (const term of ["学习偏好", "字号", "录音", "reading", "layout", "语音输入", "voice"]) {
		assert.ok(searchSettings(term, sections, "zh").every(m => m.section !== "defaults"), term);
	}
	for (const [query, target] of [
		["重置语音", "restore-voice"], ["还原阅读", "restore-classroom"], ["恢复教学", "restore-teaching"],
		["恢复字号", "restore-size"], ["reset font size", "restore-size"], ["restore layout", "restore-layout"],
		["reset expanded", "restore-expanded"], ["还原 自动展开", "restore-expanded"],
	] as const) assert.equal(searchSettings(query, sections, "en")[0]?.target, target, query);
	assert.equal(searchSettings("重置", sections, "zh")[0]?.section, "defaults");
});

it("does not search live setting values or plugin content, nor return unavailable sections", () => {
	const privateValues = [{ id: "general", label: "通用设置", token: "unlisted-value" },
		{ id: "plugin:private-identifier", label: "Cards", content: "private-body" }];
	for (const query of ["", "  ", "*", ".*", "unlisted-value", "private-identifier", "private-body", "语音"]) {
		assert.deepEqual(searchSettings(query, privateValues, "zh"), []);
	}
	assert.deepEqual(searchSettings("alpha", [], "en"), []);
});
