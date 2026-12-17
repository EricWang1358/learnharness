// Translate only UI literals. Never pass answers, notes or tool output here.
const zh: Record<string, string> = {
  "Drawing pad": "画板",
  "Drawing sheet": "绘图区域",
  "Frozen question reference": "题目快照",
  "Draw with a mouse or pen; pan with Hand or a right mouse drag": "使用鼠标或触控笔绘制，使用抓手或按住鼠标右键拖动画布",
  "Could not create the drawing canvas.": "无法创建画布。",
  "Preparing drawing sheet…": "正在准备画板…",
  "Could not read the drawing canvas.": "无法读取画布。",
  "The drawing sheet is not visible.": "绘图区域不可见。",
  "Drawing is unavailable in this browser.": "此浏览器不支持绘图。",
  "The question reference is not visible.": "题目快照不可见。",
  "Could not capture the complete question reference.": "无法截取完整题目。",
  "No visible ink could be captured. Your drawing has been kept.": "未检测到可见笔迹，已保留绘图。",
  "No visible ink could be captured at the export resolution. Your drawing has been kept.": "当前导出分辨率下未检测到可见笔迹，已保留绘图。",
  "Could not export your drawing. Your drawing has been kept.": "无法导出，已保留绘图。",
  "Could not encode your drawing. Your drawing has been kept.": "无法编码，已保留绘图。",
  "Could not confirm the current practice problem. Your drawing has been kept.": "无法确认当前练习题，已保留绘图。",
  "The captured drawing sheet was reset. Review the current input and submit again.": "画板已重置，请检查当前输入后重新提交。",
  "Pen": "画笔",
  "Hand": "抓手",
  "Undo": "撤销",
  "Clear": "清空",
  "Eraser": "橡皮擦",
  "Prediction": "预测",
  "Check": "测验",
  "Problem": "练习题",
  "Probe": "摸底",
  "Recall": "回忆",
  "Explain": "解释",
  "Question": "问题",
  "I don't know": "我不会",
  "Other…": "其他…",
  " · select all that apply": " · 多选"
};
export function t(label: string): string {
  return globalThis.document?.documentElement?.lang?.startsWith("zh") && Object.hasOwn(zh, label) ? zh[label]! : label;
}
