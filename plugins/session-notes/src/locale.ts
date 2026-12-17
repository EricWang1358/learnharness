// Translate only UI literals. Never pass answers, notes or tool output here.
const zh: Record<string, string> = {
  "Session notes": "会话笔记",
  "Notes": "笔记",
  "Add to Notes": "添加到笔记",
  "Load saved note?": "加载已保存的笔记？",
  "Copy unsaved draft": "复制未保存的草稿",
  "Copy anything you want to keep. Loading the saved note replaces only this unsaved draft; it does not write to the file.": "请先复制需要保留的内容。加载已保存的笔记只会替换当前草稿，不会写入文件。",
  "Clipboard access was unavailable. Select and copy the draft below.": "无法访问剪贴板，请手动选择并复制下方草稿。",
  "Unsaved Markdown draft": "未保存的 Markdown 草稿",
  "Replace draft with saved note": "用已保存的笔记替换草稿",
  "Could not open notes.": "无法打开笔记。",
  "Could not save notes.": "无法保存笔记。",
  "Draft copied.": "草稿已复制。",
  "Retry load": "重新加载",
  "Retry save": "重新保存",
  "Copy draft": "复制草稿",
  "Load saved note": "加载已保存的笔记"
};
export function t(label: string): string {
  return globalThis.document?.documentElement?.lang?.startsWith("zh") && Object.hasOwn(zh, label) ? zh[label]! : label;
}
