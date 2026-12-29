/**
 * COOL UI EFFECTS SCHEMA & CATALOG (pure, browser-safe).
 *
 * Defines the exact 30 curated micro-interaction and ambient effects grouped
 * across 6 UI libraries (21 Batch-1 + 9 Batch-2). All 30 default ON at 1.0x
 * intensity until the user opts out via the Cool UI prompt or Settings → UI 特效.
 *
 * Stored inside `UserSettings.appearance.uiEffects` so existing
 * PUT /api/settings/appearance, SSR readThemeBoot(), write ordering, and
 * live CSS/DOM replay handle everything without new API endpoints.
 */

export const COOL_UI_PROMPT_VERSION = "cool-ui-v1" as const;

export const UI_EFFECT_INTENSITY_MIN = 0.4;
export const UI_EFFECT_INTENSITY_MAX = 1.8;
export const UI_EFFECT_INTENSITY_DEFAULT = 1.0;

export const UI_EFFECT_PRESET_KEYS = ["1", "2", "3"] as const;
export type UiEffectPresetKey = (typeof UI_EFFECT_PRESET_KEYS)[number];

export interface UiEffectDefinition {
	id: string;
	label: string;
	labelZh: string;
	descZh: string;
	descEn: string;
	batch?: 2;
}

export interface UiEffectGroup {
	id: string;
	label: string;
	labelZh: string;
	effects: readonly UiEffectDefinition[];
}

export const UI_EFFECT_GROUPS = [
	{
		id: "reactbits",
		label: "React Bits",
		labelZh: "React Bits",
		effects: [
			{
				id: "rb-shiny",
				label: "Shiny Text",
				labelZh: "扫光流式文字",
				descZh: "思考中与流式状态标题的柔和金属扫光",
				descEn: "Subtle sheen sweeping across active status labels",
			},
			{
				id: "rb-blur-reveal",
				label: "Blur Text",
				labelZh: "柔焦清晰浮现",
				descZh: "新消息、标题与提示出现时从轻雾柔焦过渡到清晰",
				descEn: "Soft focus-in reveal for newly mounted headings and messages",
			},
			{
				id: "rb-text-pressure",
				label: "Text Pressure",
				labelZh: "字重呼吸",
				descZh: "标题文字随指针距离产生轻微缩放与上浮响应",
				descEn: "Subtle pointer-proximity lift and scale on display titles",
			},
			{
				id: "b2-rb-highlighter",
				label: "Marker Highlighter",
				labelZh: "荧光笔划线",
				descZh: "关键词底部彩色荧光笔扫过强调",
				descEn: "Skewed highlighter sweep emphasizing key phrases",
				batch: 2,
			},
		],
	},
	{
		id: "aceternity",
		label: "Aceternity UI",
		labelZh: "Aceternity UI",
		effects: [
			{
				id: "ac-beams",
				label: "Background Beams",
				labelZh: "流星光轨",
				descZh: "首页与空状态的低对比弧形流星光轨背景",
				descEn: "Low-contrast curved light trails behind empty and home views",
			},
			{
				id: "ac-glow-card",
				label: "Glowing Edge",
				labelZh: "边缘双色辉光环",
				descZh: "悬停卡片与输入框时边缘跟随指针的双色辉光",
				descEn: "Pointer-tracking dual-tone border glow on cards and inputs",
			},
			{
				id: "ac-tilt-card",
				label: "3D Tilt Card",
				labelZh: "视差倾斜卡",
				descZh: "卡片随指针位置产生轻微 3D 视差倾角",
				descEn: "Gentle spring-damped 3D perspective tilt following the pointer",
			},
			{
				id: "ac-tracing-beam",
				label: "Tracing Beam",
				labelZh: "左侧光轨",
				descZh: "会话与长列表滚动时左侧的渐变进度光轨",
				descEn: "Vertical gradient scroll-progress beam along transcripts",
			},
			{
				id: "b2-ac-perspective-grid",
				label: "Perspective Grid",
				labelZh: "透视地平网格",
				descZh: "向地平线延展滚动的景深工作室网格",
				descEn: "Scrolling perspective studio grid fading into the horizon",
				batch: 2,
			},
		],
	},
	{
		id: "motion-primitives",
		label: "Motion Primitives",
		labelZh: "Motion Primitives",
		effects: [
			{
				id: "mp-sliding-num",
				label: "Sliding Number",
				labelZh: "翻滚数字",
				descZh: "计数、进度与统计数字变化时的垂直翻滚过渡",
				descEn: "Spring vertical slot transition when numeric readouts change",
			},
			{
				id: "mp-progressive-blur",
				label: "Progressive Blur",
				labelZh: "滚动渐隐",
				descZh: "滚动容器上下边缘的渐进模糊遮罩",
				descEn: "Progressive backdrop-blur fades at scroll container edges",
			},
			{
				id: "mp-text-morph",
				label: "Text Morph",
				labelZh: "状态文字变形",
				descZh: "按钮与状态徽章切换文案时的轻柔位移动画",
				descEn: "Smooth cross-fade morph when status text changes",
			},
			{
				id: "mp-magnetic-pill",
				label: "Magnetic Pill",
				labelZh: "磁吸徽章",
				descZh: "徽章与小标签跟随指针的磁吸微移与高光",
				descEn: "Magnetic pointer pull with radial sheen on small pill badges",
			},
			{
				id: "b2-mp-word-reel",
				label: "Word Reel",
				labelZh: "垂直滚轮词条",
				descZh: "鼓励与学习状态词条垂直平滑滚换",
				descEn: "Vertical rolling reel cycling concise status phrases",
				batch: 2,
			},
			{
				id: "b2-mp-letter-spread",
				label: "Letter Spread",
				labelZh: "字距弹性呼吸",
				descZh: "悬停或聚焦标题时字距优雅舒展",
				descEn: "Graceful letter-spacing expansion on hover or focus",
				batch: 2,
			},
		],
	},
	{
		id: "cult-ui",
		label: "Cult UI",
		labelZh: "Cult UI",
		effects: [
			{
				id: "cu-texture-btn",
				label: "Texture Button",
				labelZh: "实体质感键",
				descZh: "主操作按钮的微立体高光边与按压反馈",
				descEn: "Tactile top-edge highlight and press depth on primary buttons",
			},
			{
				id: "cu-expandable-card",
				label: "Expandable Card",
				labelZh: "详情弹簧展开",
				descZh: "详情卡片与面板切换展开时的弹簧高度过渡",
				descEn: "Spring-driven height and opacity expansion for detail panels",
			},
			{
				id: "cu-shift-card",
				label: "Shift Card",
				labelZh: "悬停操作卡",
				descZh: "卡片悬停时轻微浮起并滑出快捷操作栏",
				descEn: "Subtle lift revealing an inline action bar on hover or focus",
			},
			{
				id: "b2-cu-corner-brackets",
				label: "Corner Brackets",
				labelZh: "取景器直角框",
				descZh: "HUD 四角 L 型取景框锁定当前活跃卡片",
				descEn: "Viewfinder L-shaped corner brackets framing active cards",
				batch: 2,
			},
			{
				id: "b2-cu-hold-confirm",
				label: "Hold-to-Confirm",
				labelZh: "长按蓄力确认",
				descZh: "关键操作长按蓄力填充进度条后确认",
				descEn: "Hold-to-fill progress confirmation for high-impact actions",
				batch: 2,
			},
		],
	},
	{
		id: "animate-ui",
		label: "Animate UI",
		labelZh: "Animate UI",
		effects: [
			{
				id: "au-ripple-choice",
				label: "Ripple & Feedback",
				labelZh: "涟漪勾选与判题反馈",
				descZh: "点击选项时扩散水波涟漪，判对扫光、判错轻抖",
				descEn: "Click ripple on choices with subtle sweep/shake grading feedback",
			},
			{
				id: "au-spring-collapse",
				label: "Spring Disclosure",
				labelZh: "弹性折叠",
				descZh: "思考过程、解析与折叠面板的弹性开合动画",
				descEn: "Spring disclosure transition for collapsible notes and reasoning",
			},
			{
				id: "au-animated-check",
				label: "Animated Check",
				labelZh: "路径描边打勾",
				descZh: "选中与完成状态时的 SVG 路径描边勾选动画",
				descEn: "Animated SVG stroke draw for checked and completed states",
			},
			{
				id: "au-flip-card",
				label: "Flip Card",
				labelZh: "3D 翻面解题卡",
				descZh: "题目与解答之间的 3D 弹簧翻面切换卡片",
				descEn: "Accessible 3D spring flip card between prompt and solution",
			},
			{
				id: "au-liquid-button",
				label: "Liquid Button",
				labelZh: "液态波浪键",
				descZh: "悬停主按钮时从底部漫起的液态双层波浪填充",
				descEn: "Rising dual-crest liquid wave fill on hover for key CTAs",
			},
			{
				id: "b2-au-reaction-pop",
				label: "Reaction Pop",
				labelZh: "浮动反馈气泡",
				descZh: "判对与判错时迸发轻盈浮起徽章反馈",
				descEn: "Floating badge burst celebrating grading feedback moments",
				batch: 2,
			},
		],
	},
	{
		id: "libraries-dev",
		label: "Libraries.dev",
		labelZh: "Libraries.dev",
		effects: [
			{
				id: "ld-glass-refract",
				label: "Liquid Glass",
				labelZh: "液态毛玻璃",
				descZh: "浮层、弹框与胶囊工具条的折射毛玻璃质感",
				descEn: "Refractive frosted glass surface on floating bars and dialogs",
			},
			{
				id: "ld-ambient-pulse",
				label: "Ambient Pulse",
				labelZh: "呼吸状态光边",
				descZh: "应用窗口边缘与运行态容器的柔和呼吸光边",
				descEn: "Gentle breathing edge glow signaling active ambient status",
			},
			{
				id: "b2-ld-mesh-drift",
				label: "Mesh Gradient",
				labelZh: "流体网格色斑",
				descZh: "背景叠加淡蓝与深蓝的静态渐变，强度可调",
				descEn: "A subtle, adjustable wash of pale and deep blue behind the classroom",
				batch: 2,
			},
			{
				id: "b2-ld-vignette-breath",
				label: "Breathing Vignette",
				labelZh: "呼吸暗角框",
				descZh: "电影感边缘暗角柔和呼吸聚焦视觉中心",
				descEn: "Subtle breathing viewport vignette framing the active focus",
				batch: 2,
			},
		],
	},
] as const satisfies readonly UiEffectGroup[];

export type UiEffectId = (typeof UI_EFFECT_GROUPS)[number]["effects"][number]["id"];

export const ALL_UI_EFFECT_IDS: readonly UiEffectId[] = UI_EFFECT_GROUPS.flatMap((g) =>
	g.effects.map((e) => e.id),
) as readonly UiEffectId[];

export const DEFAULT_UI_EFFECT_IDS: readonly UiEffectId[] = [...ALL_UI_EFFECT_IDS];

const UI_EFFECT_ID_SET: ReadonlySet<string> = new Set<string>(ALL_UI_EFFECT_IDS);

export function isUiEffectId(value: unknown): value is UiEffectId {
	return typeof value === "string" && UI_EFFECT_ID_SET.has(value);
}

export interface UiEffectPresetSlot {
	enabledIds: UiEffectId[];
	intensity: number;
}

export interface UiEffectsSettings {
	/** Absent = all 30 DEFAULT_UI_EFFECT_IDS ON. Explicit [] = all OFF. */
	enabledIds?: UiEffectId[];
	/** 0.4–1.8, absent = 1.0. */
	intensity?: number;
	/** User-saved preset slots 1/2/3. */
	presets?: Partial<Record<UiEffectPresetKey, UiEffectPresetSlot>>;
	/** Set to COOL_UI_PROMPT_VERSION once the user answers the opt-in prompt. */
	promptVersion?: string;
}

export interface ResolvedUiEffects {
	enabledIds: UiEffectId[];
	intensity: number;
	presets: Partial<Record<UiEffectPresetKey, UiEffectPresetSlot>>;
	promptVersion?: string;
}

function roundIntensity(value: number): number {
	return Math.round(value * 100) / 100;
}

export function clampUiEffectIntensity(value: number): number {
	return roundIntensity(Math.min(UI_EFFECT_INTENSITY_MAX, Math.max(UI_EFFECT_INTENSITY_MIN, value)));
}

function dedupeValidIds(list: unknown[]): UiEffectId[] {
	const seen = new Set<UiEffectId>();
	for (const item of list) {
		if (isUiEffectId(item)) seen.add(item);
	}
	return [...seen];
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
	return value as Record<string, unknown>;
}

function safeFormatInvalidId(item: unknown): string {
	if (typeof item === "string") return JSON.stringify(item);
	if (item === null) return "null";
	return typeof item;
}

/** Lenient read-side sanitizer (disk / legacy records): dedupes valid IDs,
 *  clamps intensity to [0.4, 1.8], drops invalid preset slots or fields.
 *  Never throws. */
export function sanitizeUiEffects(raw: unknown): UiEffectsSettings | undefined {
	const obj = asPlainObject(raw);
	if (!obj) return undefined;
	const out: UiEffectsSettings = {};
	if (Array.isArray(obj.enabledIds)) {
		out.enabledIds = dedupeValidIds(obj.enabledIds);
	}
	if (typeof obj.intensity === "number" && Number.isFinite(obj.intensity)) {
		out.intensity = clampUiEffectIntensity(obj.intensity);
	}
	const rawPresets = asPlainObject(obj.presets);
	if (rawPresets) {
		const presets: Partial<Record<UiEffectPresetKey, UiEffectPresetSlot>> = {};
		for (const key of UI_EFFECT_PRESET_KEYS) {
			const slot = asPlainObject(rawPresets[key]);
			if (!slot) continue;
			if (!Array.isArray(slot.enabledIds)) continue;
			if (typeof slot.intensity !== "number" || !Number.isFinite(slot.intensity)) continue;
			presets[key] = {
				enabledIds: dedupeValidIds(slot.enabledIds),
				intensity: clampUiEffectIntensity(slot.intensity),
			};
		}
		if (Object.keys(presets).length > 0) out.presets = presets;
	}
	if (typeof obj.promptVersion === "string" && obj.promptVersion.trim()) {
		out.promptVersion = obj.promptVersion.trim().slice(0, 64);
	}
	return out;
}

/** Strict write-side parser (PUT /api/settings/appearance): rejects unknown
 *  IDs, out-of-range intensity, bad preset keys/slots, or malformed types. */
export function parseUiEffects(
	raw: unknown,
): { ok: true; value: UiEffectsSettings } | { ok: false; error: string } {
	const obj = asPlainObject(raw);
	if (!obj) return { ok: false, error: "uiEffects must be an object" };
	const out: UiEffectsSettings = {};
	if (obj.enabledIds !== undefined) {
		if (!Array.isArray(obj.enabledIds)) {
			return { ok: false, error: "uiEffects.enabledIds must be an array of effect ids" };
		}
		const seen = new Set<UiEffectId>();
		for (const item of obj.enabledIds) {
			if (!isUiEffectId(item)) {
				return { ok: false, error: `unknown uiEffects id ${safeFormatInvalidId(item)}` };
			}
			seen.add(item);
		}
		out.enabledIds = [...seen];
	}
	if (obj.intensity !== undefined) {
		if (
			typeof obj.intensity !== "number" ||
			!Number.isFinite(obj.intensity) ||
			obj.intensity < UI_EFFECT_INTENSITY_MIN ||
			obj.intensity > UI_EFFECT_INTENSITY_MAX
		) {
			return {
				ok: false,
				error: `uiEffects.intensity must be a number between ${UI_EFFECT_INTENSITY_MIN} and ${UI_EFFECT_INTENSITY_MAX}`,
			};
		}
		out.intensity = roundIntensity(obj.intensity);
	}
	if (obj.presets !== undefined) {
		const rawPresets = asPlainObject(obj.presets);
		if (!rawPresets) {
			return { ok: false, error: "uiEffects.presets must be an object keyed by 1, 2, or 3" };
		}
		const presets: Partial<Record<UiEffectPresetKey, UiEffectPresetSlot>> = {};
		const allowedKeys = UI_EFFECT_PRESET_KEYS as readonly string[];
		for (const [key, value] of Object.entries(rawPresets)) {
			if (!allowedKeys.includes(key)) {
				return { ok: false, error: `unknown uiEffects preset slot "${key}" (supported: 1, 2, 3)` };
			}
			const slot = asPlainObject(value);
			if (!slot) {
				return { ok: false, error: `uiEffects.presets.${key} must be an object` };
			}
			if (!Array.isArray(slot.enabledIds)) {
				return { ok: false, error: `uiEffects.presets.${key}.enabledIds must be an array` };
			}
			const seen = new Set<UiEffectId>();
			for (const item of slot.enabledIds) {
				if (!isUiEffectId(item)) {
					return { ok: false, error: `unknown uiEffects id ${safeFormatInvalidId(item)} in presets.${key}` };
				}
				seen.add(item);
			}
			if (
				typeof slot.intensity !== "number" ||
				!Number.isFinite(slot.intensity) ||
				slot.intensity < UI_EFFECT_INTENSITY_MIN ||
				slot.intensity > UI_EFFECT_INTENSITY_MAX
			) {
				return {
					ok: false,
					error: `uiEffects.presets.${key}.intensity must be a number between ${UI_EFFECT_INTENSITY_MIN} and ${UI_EFFECT_INTENSITY_MAX}`,
				};
			}
			presets[key as UiEffectPresetKey] = {
				enabledIds: [...seen],
				intensity: roundIntensity(slot.intensity),
			};
		}
		out.presets = presets;
	}
	if (obj.promptVersion !== undefined) {
		if (typeof obj.promptVersion !== "string" || !obj.promptVersion.trim() || obj.promptVersion.trim().length > 64) {
			return { ok: false, error: "uiEffects.promptVersion must be a non-empty string (<= 64 chars)" };
		}
		out.promptVersion = obj.promptVersion.trim();
	}
	return { ok: true, value: out };
}

/** Concrete resolved view: absent enabledIds → all 30 ON, absent intensity → 1.0. */
export function resolveUiEffects(stored: UiEffectsSettings | undefined): ResolvedUiEffects {
	const clean = stored ? sanitizeUiEffects(stored) : undefined;
	return {
		enabledIds: clean?.enabledIds ? [...clean.enabledIds] : [...DEFAULT_UI_EFFECT_IDS],
		intensity: clean?.intensity ?? UI_EFFECT_INTENSITY_DEFAULT,
		presets: clean?.presets ? { ...clean.presets } : {},
		...(clean?.promptVersion ? { promptVersion: clean.promptVersion } : {}),
	};
}

/** Data attributes synced onto <html> (SSR first paint + live client updates). */
export function uiEffectRootAttrs(resolved: ResolvedUiEffects): Record<string, string> {
	const enabled = new Set<string>(resolved.enabledIds);
	const attrs: Record<string, string> = {
		"data-ui-effects": resolved.enabledIds.length > 0 ? "on" : "off",
	};
	for (const id of ALL_UI_EFFECT_IDS) {
		attrs[`data-fx-${id}`] = enabled.has(id) ? "on" : "off";
	}
	return attrs;
}

export function uiEffectCssVars(resolved: ResolvedUiEffects): Record<string, string> {
	return {
		"--fx-intensity": String(resolved.intensity),
	};
}

export function getUiEffectDefinition(id: UiEffectId): UiEffectDefinition | undefined {
	for (const group of UI_EFFECT_GROUPS) {
		for (const effect of group.effects) {
			if (effect.id === id) return effect;
		}
	}
	return undefined;
}
