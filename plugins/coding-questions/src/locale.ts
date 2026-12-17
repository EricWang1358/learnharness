// Translate only UI literals. Never pass answers, notes or tool output here.
const zh: Record<string, string> = {
  "Code answer": "代码答案",
  "Submitted code": "已提交的代码",
  "Plain text": "纯文本",
  "Loading highlighting…": "正在加载语法高亮…",
  "Saved test result is unavailable.": "无法读取已保存的测试结果。",
  "Tests passed": "测试通过",
  "Tests failed": "测试未通过",
  "Could not run tests": "无法运行测试",
  "Test output": "测试输出",
  "Stdout": "标准输出",
  "Stderr": "标准错误",
  "Model solution": "参考答案",
  "Hide": "收起"
};
export function t(label: string): string {
  return globalThis.document?.documentElement?.lang?.startsWith("zh") && Object.hasOwn(zh, label) ? zh[label]! : label;
}
