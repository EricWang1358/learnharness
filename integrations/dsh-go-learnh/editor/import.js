import { parsePracticeOptions } from '../../../src/core/practice-options.ts'
import { LIMITS } from '../lib/pack.js'

// The import format is deliberately explicit. Preserve unknown prose and
// fenced examples, including lines that look like separators or answer keys.
function divide(source) {
  const blocks = []
  let block = []
  let fence = null
  const flush = () => {
    if (block.some(row => row.line.trim())) blocks.push(block)
    block = []
  }
  for (const line of source.replace(/\r\n?/g, '\n').split('\n')) {
    const mark = line.match(/^ {0,3}([~\x60]{3,})/)
    if (fence) {
      block.push({ line, code: true })
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && line.trim() === mark[1]) fence = null
      continue
    }
    if (mark) fence = mark[1]
    if (!fence && /^-{3}\s*$/.test(line)) { flush(); continue }
    block.push({ line, code: !!fence })
  }
  flush()
  if (fence) throw new Error('代码块还没有闭合。补上结尾的围栏后再预览。')
  return blocks
}

const field = value => /^(?:\*\*)?(答案|参考答案|标准答案|解析|提示|Answer|Solution|Hint)(?:\*\*)?\s*[：:]\s*(.*)$/i.exec(value)
const clean = line => line.replace(/^[ \t]*\n+/, '').trimEnd()
export function stripLabel(choice, index) {
  const ch = String.fromCharCode(65 + index)
  const wide = String.fromCharCode(65313 + index)
  const tag = '[' + ch + wide + ']'
  const marker = new RegExp('^\\s*(?:[-+*]\\s+)?(?:\\*\\*|__)?(?:[（(]' + tag + '[）)]|' +
    tag + '(?:\\*\\*|__)?[、.．:：)）])(?:\\*\\*|__)?[ \\t]*')
  return choice.replace(marker, '')
}

function question(rows, index) {
  const text = { prompt: [], answer: [], hint: [], solution: [] }
  const seen = new Set()
  let active = 'prompt'
  for (const { line, code } of rows) {
    const match = !code && field(line)
    if (!match) { text[active].push(line); continue }
    const name = match[1].toLowerCase()
    active = ['提示', 'hint'].includes(name) ? 'hint' : ['解析', 'solution'].includes(name) ? 'solution' : 'answer'
    if (seen.has(active)) throw new Error('第 ' + (index + 1) + ' 题有重复字段。请用单独一行 --- 分隔每道题。')
    seen.add(active)
    text[active].push(match[2])
  }
  const source = clean(text.prompt.join('\n'))
  if (!source.trim()) throw new Error('第 ' + (index + 1) + ' 题缺少题干。')
  if (source.length > 14000) throw new Error('第 ' + (index + 1) + ' 题过长。可将大段材料移到阅读资料。')
  const parsed = parsePracticeOptions(source)
  /** @type {import('../lib/pack.js').StudyQuestion} */
  const q = { prompt: parsed?.prompt ?? source, kind: parsed?.kind ?? 'write' }
  const answer = clean(text.answer.join('\n'))
  const hint = clean(text.hint.join('\n'))
  const explanation = clean(text.solution.join('\n'))
  if (hint) q.hint = hint
  if (parsed) {
    q.choices = parsed.options.map((opt, i) => parsed.kind === 'bank' ? opt.label : stripLabel(opt.label, i))
    if (parsed.afterOptions) q.after = parsed.afterOptions
  }
  // Require a full letter sequence; free responses and prose like "B because"
  // are retained as references, never converted to a grading rule.
  const normalized = answer.trim().normalize('NFKC').toUpperCase()
  if (q.choices && q.kind !== 'bank' && /^[A-P](?:[ ,、，]*[A-P])*$/.test(normalized)) {
    const choices = [...normalized.replace(/[ ,、，]/g, '')].map(ch => ch.charCodeAt(0) - 65)
    if (choices.every(i => i < q.choices.length) && new Set(choices).size === choices.length &&
      (choices.length === 1 || q.kind === 'multiple')) q.key = choices
  }
  if (q.kind === 'bank' && q.choices.includes(answer)) q.key = [q.choices.indexOf(answer)]
  const reference = [!q.key && answer, explanation].filter(Boolean).join('\n\n')
  if (reference) q.solution = reference
  return q
}

export function parseBatch(source) {
  if (source.length > 200000) throw new Error('这段文字太长，请拆成几组导入。')
  const blocks = divide(source)
  if (!blocks.length) throw new Error('请粘贴至少一道题。')
  if (blocks.length > LIMITS.questions) throw new Error('一次最多导入 200 道题。')
  return blocks.map(question)
}
