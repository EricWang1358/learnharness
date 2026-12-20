// A review list is an index into one specific ordered question pack. Only
// pass its code on to consumers, never arbitrary notes from a selected file.
const bad = () => new Error('请粘贴一份完整清单，保留最后的 LearnH-1 匹配码。')

export function reviewLine(raw) {
  if (typeof raw !== 'string' || raw.length > 12_000) throw bad()
  const lines = raw.trim().split(/\r\n?|\n/u)
  const tail = lines.pop()
  if (!tail || !/^LearnH-1 [a-f0-9]{64} [PRHUSN]{1,200}$/.test(tail) ||
      lines.some(line => /^LearnH-1(?:\s|$)/.test(line.trimStart()))) throw bad()
  return tail
}

export async function readReviewFile(file) {
  if (!/\.txt$/i.test(file.name) || !file.size || file.size > 12 * 1024) {
    throw new Error('请选择从练习页保存的 TXT 清单，最大 12 KiB。')
  }
  let text
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()) }
  catch { throw new Error('无法读取清单。请重新保存为 UTF-8 文本，或直接粘贴。') }
  return reviewLine(text)
}
