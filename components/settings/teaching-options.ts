import type { TeachingPreference, TeachingPreferences } from "@/src/core";

export type ChoiceCopy = readonly [label: string, hint: string];
/** Shortcuts only. The stored settings still contain individual choices.
 * A supplied exercise bank must never be switched to variations by a preset. */
export const STUDY_PRESETS = [
	{ id: "exam", name: "考前冲刺", choices: {
		assessment: "challenge", path: "core", pace: "brisk", finale: "case", difficulty: "exam", emphasis: "mixed",
	} },
	{ id: "gaps", name: "查漏补缺", choices: {
		assessment: "quick", path: "core", finale: "recap", emphasis: "diagnose", feedback: "reasoning",
	} },
	{ id: "basics", name: "打好基础", choices: {
		assessment: "quick", pace: "guided", finale: "offer", difficulty: "foundation", emphasis: "apply", feedback: "hints",
	} },
] as const satisfies readonly { id: string; name: string; choices: Omit<TeachingPreferences, "materials"> }[];

type PreferenceCopy = {
	[K in TeachingPreference]: {
		label: string;
		automatic: string;
		choices: Record<NonNullable<TeachingPreferences[K]>, ChoiceCopy>;
	};
};

export const TEACHING_COPY: PreferenceCopy = {
	assessment: {
		label: "入门摸底", automatic: "根据作答调整难度，找到合适的起点。",
		choices: {
			quick: ["快速定位", "已有足够证据时直接开讲，减少重复提问。"],
			challenge: ["逐级挑战", "从较难的应用题开始。答对就加难，遇到卡点后换个角度确认。"],
			skip: ["直接开讲", "目标清楚后跳过摸底，不把没测过的内容记为已掌握。"],
		},
	},
	path: {
		label: "学习路径", automatic: "根据目标和已掌握的内容安排后续学习。",
		choices: {
			core: ["只补缺口", "优先补齐当前任务需要的内容，略过可选拓展。"],
			transfer: ["跨场景迁移", "用不同场景练习同一个原理，不离开本课目标。"],
		},
	},
	pace: {
		label: "讲解节奏", automatic: "主讲根据你的回答决定讲解的详略。",
		choices: {
			brisk: ["先讲要点", "先说关键步骤和理由，遇到难点再展开。"],
			guided: ["分步讲解", "把陌生推理拆开，说明每一步的目的。"],
			example: ["先看例子", "先完整走一遍例子，再提炼规律和适用范围。"],
		},
	},
	finale: {
		label: "结课方式", automatic: "主讲根据学习进展决定如何收尾。",
		choices: {
			recap: ["简短回顾", "回顾收获和薄弱点，默认不追加结课题。"],
			offer: ["先问我", "结课前询问是否要做一道带多个小问的综合场景题。"],
			case: ["综合场景题", "共用一段材料，结合前面的知识设置相互关联的小问。"],
		},
	},
	difficulty: {
		label: "出题难度", automatic: "随表现调整难度，不限制题量。",
		choices: {
			foundation: ["巩固基础", "从核心知识的简单应用起步，再逐步加深。"],
			stretch: ["适度挑战", "在已掌握的基础上减少提示，或把熟悉的步骤组合起来。"],
			exam: ["期末难度", "偏向真实情境、关联推理和有迷惑性的备选项。"],
		},
	},
	emphasis: {
		label: "考查角度", automatic: "根据知识点灵活选用合适的考查方式。",
		choices: {
			mixed: ["多角度轮换", "灵活切换预测、纠错、比较、解释和设计等任务。"],
			apply: ["场景应用", "给出具体情境和限制，要求做出判断并说明理由。"],
			diagnose: ["找错与反例", "定位容易忽略的错误，分析影响并提出修正。"],
		},
	},
	materials: {
		label: "题册使用方式", automatic: "有题册时，根据你当次的要求决定是否改编。",
		choices: {
			original: ["保留原题", "保留题干、数据、选项和顺序，辨认不清的地方会标明。"],
			variations: ["同考点变式", "优先改变关键条件，保留原考点，并标明是变式题。"],
		},
	},
	feedback: {
		label: "讲评方式", automatic: "根据答题情况决定给提示还是展开讲解。",
		choices: {
			brief: ["简明讲评", "优先告诉你结果、关键原因和需要改正的地方。"],
			reasoning: ["分析思路", "找到推理中第一个缺少依据的步骤，示范如何验证。"],
			hints: ["先给提示", "卡住时先提供小提示。你仍可以直接要求完整解答。"],
		},
	},
};
