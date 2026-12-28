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
  "Notes are still unsaved": "仍有笔记未保存",
  "Copy your drafts or retry saving. Cancel keeps the window open.": "请复制草稿或重试保存。取消后窗口会保持打开。",
  "Copy anything you want to keep. Discarding removes the drafts shown below.": "请先复制需要保留的内容。选择放弃后，下方草稿将被移除。",
  "The saved note changed. Retry checks the original version again.": "笔记文件已更改。重试时会再次核对原版本。",
  "Only the pending additions are shown.": "这里只显示尚未追加的内容。",
  "No reply from Notes. A save may already have reached the file.": "等待笔记响应超时。保存请求可能已写入文件。",
  "Clipboard access was unavailable. Select and copy the draft above.": "无法访问剪贴板，请手动选择并复制上方草稿。",
  "Cancel": "取消",
  "Discard drafts and disable": "放弃草稿并停用",
  "Retry load": "重新加载",
  "Retry save": "重新保存",
  "Copy draft": "复制草稿",
  "Load saved note": "加载已保存的笔记"
};
export function t(label: string): string {
  return globalThis.document?.documentElement?.lang?.startsWith("zh") && Object.hasOwn(zh, label) ? zh[label]! : label;
}
