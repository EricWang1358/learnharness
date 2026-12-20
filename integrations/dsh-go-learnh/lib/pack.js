// This file is shared by the browser exporter, offline editor and DSH-go.
// Keep the format declarative. No URLs to fetch, file references or actions.
export const FORMAT = 'learnh.practice'
export const VERSION = 1
export const LIMITS = Object.freeze({
  bytes: 1024 * 1024, questions: 200, materials: 12, choices: 16,
  title: 96, text: 320000, questionBytes: 14000, response: 600,
})
const utf8 = new TextEncoder()
export const byteLength = value => utf8.encode(value).byteLength
const strings = {
  file: ['请选择 UTF-8 的 JSON 题单、Markdown 或 TXT 资料。', 'Choose a UTF-8 JSON study pack, Markdown or TXT file.'],
  size: ['题单超过 1 MiB，请按章节拆分。', 'Split the file into packs of up to 1 MiB.'],
  encoding: ['请把文件另存为 UTF-8 纯文本。', 'Save the file as UTF-8 text.'],
  json: ['题单内容不完整，请重新导出 JSON。', 'Export the JSON file again. It is incomplete.'],
  format: ['请选择由 LearnH 导出的第 1 版题单。', 'Choose a version 1 LearnH pack.'],
  extra: ['包含不支持的字段，请重新导出。', 'Unsupported fields. Export the pack again.'],
  title: ['标题不能为空，最长 96 个字符。', 'Use a title of 1 to 96 characters.'],
  empty: ['至少添加一道题或一份资料。', 'Add at least one question or reading.'],
  count: ['每份最多 200 题、12 份资料。', 'Limit each pack to 200 questions and 12 readings.'],
  reading: ['资料为空、内容过长或含特殊控制字符。', 'Reading is empty, too long or contains control characters.'],
  prompt: ['请检查题干、上下文、提示和解析的长度与格式。', 'Check the length and format of the prompt, context, hint and solution.'],
  choices: ['请检查选项和题型，选项须为 2 至 16 项。', 'Check the response type and provide 2 to 16 options.'],
  key: ['请检查标准答案是否对应原题的选项。', 'The answer key must refer to the options in this question.'],
  length: ['本题超出手机显示上限，请把长段落单独存为资料。', 'This question is too long. Move longer passages to a reading.'],
}
export class PackError extends Error {
  constructor(code, index) {
    super(strings[code][0])
    this.code = code
    this.index = index
  }

  explain(english = false) {
    const number = this.index === undefined ? '' : english ? 'Item ' + (this.index + 1) + ' · ' : '第 ' + (this.index + 1) + ' 项 · '
    return number + strings[this.code][english ? 1 : 0]
  }
}
const invalid = (reason, i) => { throw new PackError(reason, i) }
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
function fields(value, names, reason, i) {
  if (!object(value)) invalid(reason, i)
  if (Object.keys(value).some(k => !names.includes(k))) invalid('extra', i)
}

function content(value, limit, reason, index) {
  // Keep indentation and code fences intact. Reject malformed Unicode rather
  // than hashing a string different from what the student sees.
  if (typeof value !== 'string' || value.length > limit || !value.trim() ||
    !value.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) invalid(reason, index)
  return value.replace(/\r\n?/g, '\n')
}

function title(value, i) {
  return content(value, LIMITS.title, 'title', i).trim().replace(/\s+/g, ' ')
}

function reading(item, i) {
  fields(item, ['title', 'text'], 'reading', i)
  return { title: title(item.title, i), text: content(item.text, LIMITS.text, 'reading', i) }
}

function question(item, i) {
  fields(item, ['prompt', 'context', 'choices', 'kind', 'after', 'key', 'hint', 'solution', 'recallFirst'], 'prompt', i)
  const q = { prompt: content(item.prompt, 6000, 'prompt', i) }
  for (const [field, max] of [['context', 6000], ['after', 1400], ['hint', 1800], ['solution', 6000]]) {
    if (item[field] !== undefined) q[field] = content(item[field], max, 'prompt', i)
  }
  if (item.choices !== undefined) {
    if (!Array.isArray(item.choices) || item.choices.length < 2 || item.choices.length > LIMITS.choices) invalid('choices', i)
    q.choices = item.choices.map(choice => content(choice, 1500, 'choices', i))
  }
  q.kind = item.kind === undefined ? (q.choices ? 'single' : 'write') : item.kind
  if (q.choices ? !['single', 'multiple', 'bank'].includes(q.kind) : q.kind !== 'write') invalid('choices', i)
  if (item.recallFirst !== undefined) {
    if (typeof item.recallFirst !== 'boolean' || (item.recallFirst && q.kind !== 'single')) invalid('choices', i)
    if (item.recallFirst) q.recallFirst = true
  }
  if (item.key !== undefined) {
    const key = item.key
    // Only an explicit verified, zero-based answer key enables local grading.
    if (!q.choices || !Array.isArray(key) || !key.length || key.length > q.choices.length ||
      (q.kind !== 'multiple' && key.length !== 1) || new Set(key).size !== key.length ||
      key.some(k => !Number.isInteger(k) || k < 0 || k >= q.choices.length)) invalid('key', i)
    q.key = [...key].sort((a, b) => a - b)
  }
  if (byteLength(JSON.stringify(q)) > LIMITS.questionBytes) invalid('length', i)
  return q
}

/** Canonical projection makes duplicate imports idempotent and removes no
 * user-visible part of the question. No implicit parsing of natural language. */
export function normalizePack(source) {
  fields(source, ['format', 'version', 'title', 'questions', 'materials'], 'format')
  if (source.format !== FORMAT || source.version !== VERSION) invalid('format')
  const { questions = [], materials = [] } = source
  if (!Array.isArray(questions) || !Array.isArray(materials) ||
    questions.length > LIMITS.questions || materials.length > LIMITS.materials) invalid('count')
  if (!questions.length && !materials.length) invalid('empty')
  const pack = {
    format: FORMAT, version: VERSION, title: title(source.title),
    questions: Array.from(questions, question), materials: Array.from(materials, reading),
  }
  if (byteLength(JSON.stringify(pack)) > LIMITS.bytes) invalid('size')
  return pack
}

export function readPack(bytes, filename) {
  if (!(bytes instanceof Uint8Array) || typeof filename !== 'string') invalid('file')
  if (bytes.byteLength > LIMITS.bytes) invalid('size')
  const basename = filename.split(/[/\\]/).at(-1)
  const ext = basename.match(/\.(json|txt|md|markdown)$/i)?.[1].toLowerCase()
  if (!ext) invalid('file')
  let text
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { invalid('encoding') }
  if (ext !== 'json') {
    const title = basename.slice(0, -1 - ext.length).trim() || 'LearnH'
    return normalizePack({ format: FORMAT, version: VERSION, title, materials: [{ title, text }] })
  }
  let source
  try { source = JSON.parse(text) } catch { invalid('json') }
  return normalizePack(source)
}

/** Paragraphs first, then sentence breaks. Even a long unbroken string can
 * be read safely. Joining the pages exactly reproduces the source text. */
export function readingPages(text) {
  const pages = []
  let start = 0
  const width = 1120
  while (text.length - start > width) {
    let end = start + width
    const piece = text.slice(start, end)
    for (const breaks of [['\n\n'], ['\n'], ['。', '！', '？', '. ', ' ']]) {
      const cut = Math.max(...breaks.map(br => piece.lastIndexOf(br) + br.length))
      if (cut > width / 2) { end = start + cut; break }
    }
    if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--
    pages.push(text.slice(start, end))
    start = end
  }
  pages.push(text.slice(start))
  return pages
}

export const letter = index => String.fromCharCode(65 + index)
export function optionText(choice, i) {
  const tag = letter(i)
  return new RegExp('^\\s*(?:\\*\\*)?' + tag + '[.、．:：)）]').test(choice) ? choice : tag + '. ' + choice
}
