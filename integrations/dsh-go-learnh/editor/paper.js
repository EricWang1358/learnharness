import { parseBatch } from './import.js'
import { FORMAT, VERSION, LIMITS, letter, normalizePack } from '../lib/pack.js'

const paperHeading = /^(?:.{0,80}试卷号\s*[：:]\s*\S+|.{0,64}(?:第[一二三四五六七八九十\d]+卷|[A-ZＡ-Ｚ]卷|(?:试卷|模拟卷|真题卷|练习卷|试题)(?:[　 \t\-（(]*(?:[A-ZＡ-Ｚ一二三四五六七八九十\d]+)[）)]?)?))$/u
const sectionHeading = /^(?:[一二三四五六七八九十]+[、.．]\s*)?(单项选择题|单选题|选择题|多项选择题|多选题|不定项选择题|判断题|填空题|简答题|问答题|计算题|编程题|解答题|综合题|应用题)(?:\s*[（(][^（）()\n]{1,70}[)）])?[：:]?\s*/u
const questionStart = /^(?:第\s*([0-9０-９]{1,3})\s*题|([0-9０-９]{1,3})(?:[、．]|[.](?![0-9])|[)）]))/u
const answerLine = /^(?:\*\*)?(?:参考答案|标准答案|答案|Answer)(?:\*\*)?\s*[：:]/i
const keyList = /^(?:参考答案|标准答案|答案)(?:汇总|列表|速查|一览|表)|^(?:参考答案|标准答案|答案)\s*[：:]\s*\d+[、.．]\s*[A-P]\s*[,，、 \t]+\d+[、.．]/u
const field = /^(?:\*\*)?(?:参考答案|标准答案|答案|解析|提示|Answer|Solution|Hint)(?:\*\*)?\s*[：:]/i

function codeIssue(source) {
  if (/#\s*include\s*(?:#|(?:void|int|main)\b)/.test(source)) return '请核对原文的 #include'
  for (const loop of source.matchAll(/\bfor\s*\(([^)\n]*)/g)) {
    if (!loop[1].includes(';')) continue
    if (loop[1].split(';').length !== 3 || source[loop.index + loop[0].length] !== ')') return '循环语句可能不完整'
  }
}

// Imported answers are evidence, not verified keys. Preserve them behind the
// answer reveal, including when an explicit key was parsed but not trusted.
export function paperQuestion(entry, useKeys = false) {
  const q = { ...entry.item }
  if (q.key && (!useKeys || entry.warnings.length)) {
    const key = q.key.map(i => q.kind === 'bank' ? q.choices[i] : letter(i)).join('、')
    q.solution = ['原卷答案（未核对）' + key, q.solution].filter(Boolean).join('\n\n')
    delete q.key
  }
  return q
}

function parseRow(row, number) {
  const raw = row.lines.join('\n').trim()
  const warnings = []
  const source = [row.section, raw].filter(Boolean).join('\n')
  const blocks = parseBatch(source)
  if (blocks.length !== 1) throw new Error('同一道题中出现了多段内容。')
  const item = blocks[0]
  if (row.context) item.context = row.context
  if (row.outOfOrder) warnings.push('题号不连续')
  if (row.section && /选择|选题|判断题/.test(row.section) && !item.choices) warnings.push('未能拆分选项，将按简答处理')
  if (item.choices && !item.key) warnings.push('没有可核对的选项答案')
  if (!item.choices && !item.solution) warnings.push('没有参考答案')
  const warning = codeIssue(raw)
  if (warning) warnings.push(warning)
  const section = row.section || ({ single: '选择题', multiple: '多选题', bank: '选词填空' }[item.kind] ?? '')
  const entry = { raw, item, warnings, section, number }
  // Validate both modes up front. Bad individual entries remain visible in
  // the preview and cannot silently make the entire import fail.
  normalizePack({ format: FORMAT, version: VERSION, title: '试卷', questions: [item, paperQuestion(entry)] })
  return entry
}

export function parsePapers(source, filename = '试卷') {
  if (source.length > LIMITS.text || source.includes('\0')) throw new Error('试卷正文过长或包含无效字符。请分卷另存为 UTF-8 文本。')
  const rows = source.replace(/\r\n?/g, '\n').split('\n')
  if (rows.length > 30000) throw new Error('试卷行数过多，请拆分后导入。')
  const papers = []
  let section = '', entry, current, pending = [], fence, prior, count = 0
  const start = title => {
    current = { title, entries: [] }
    papers.push(current)
    if (papers.length > 60) throw new Error('请一次导入不超过 60 份试卷。')
    section = ''
    prior = undefined
  }
  function finish() {
    if (!entry) return
    const position = current.entries.length + 1
    try { current.entries.push(parseRow(entry, position)) }
    catch (error) {
      current.entries.push({ number: position, section: entry.section, raw: entry.lines.join('\n'), warnings: [],
        error: error.explain?.() || error.message || '请先核对题目格式。' })
    }
    entry = undefined
  }
  for (const line of rows) {
    const mark = /^ {0,3}([\x60~]{3,})/.exec(line)
    if (mark || fence) {
      if (!entry) throw new Error('请把代码块放在题号之后。')
      entry.lines.push(line)
      if (fence) {
        if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && line.trim() === mark[1]) fence = undefined
      } else fence = mark[1]
      continue
    }
    let plain = line.trim()
    const stripped = plain.replace(/^#{1,5}\s+/, '')
    if (keyList.test(stripped)) throw new Error('目前只支持每题后单独列出答案。请把卷末的答案表移到对应题目下再导入。')
    if (!questionStart.test(stripped) && !field.test(stripped) && paperHeading.test(stripped)) {
      finish()
      if (current) {
        if (!current.entries.length) throw new Error('发现空白试卷，请检查卷名和题号。')
        pending = []
      }
      start(stripped)
      continue
    }
    const heading = sectionHeading.exec(stripped)
    if (heading) {
      const rest = stripped.slice(heading[0].length)
      if (!rest || questionStart.test(rest)) {
        finish()
        if (!current) start(filename)
        section = heading[1]
        prior = undefined
        plain = rest
        if (!rest) continue
      }
    }
    const match = questionStart.exec(plain.replace(/^#{1,5}\s+/, ''))
    if (match) {
      finish()
      if (++count > 1000) throw new Error('一次最多预览 1,000 道题，请先拆分文件。')
      if (!current) start(filename)
      const n = Number((match[1] ?? match[2]).normalize('NFKC'))
      entry = { lines: [plain], section, context: pending.join('\n').trim(), outOfOrder: prior !== undefined && n !== prior + 1 }
      prior = n
      continue
    }
    if (!entry && plain) {
      if (answerLine.test(plain)) throw new Error('发现没有题号的答案。请把答案放在对应题目之后。')
      pending.push(line)
      if (pending.length > 80 || pending.join('\n').length > 6000) throw new Error('题目前的说明过长，请将材料单独导入或检查题号。')
    } else if (entry) entry.lines.push(field.test(plain) ? plain : line)
  }
  if (fence) throw new Error('代码块还没有闭合。请先补全围栏。')
  finish()
  if (!count || papers.some(p => !p.entries.length)) throw new Error('找不到带题号的题目。请把「1、题干」或「第 1 题」写在行首，答案另起一行。')
  return papers
}
