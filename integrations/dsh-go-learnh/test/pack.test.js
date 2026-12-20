import test from 'node:test'
import assert from 'node:assert/strict'
import { FORMAT, LIMITS, VERSION, normalizePack, PackError, readPack, readingPages, optionText } from '../lib/pack.js'
import { sample } from '../lib/sample.js'
import { questionParts } from '../lib/heading.js'

test('show source headings separately, without changing the pack, code or later lines', () => {
  const prompt = '### **第 15 题 · 单选题**\n\n怎样避免重复扣款？\n\n### 看日志'
  const q = normalizePack({ format: FORMAT, version: VERSION, title: '试题', questions: [{ kind: 'write', prompt }] }).questions[0]
  assert.deepEqual(questionParts(q.prompt), { heading: '第 15 题 · 单选题', stem: '怎样避免重复扣款？\n\n### 看日志' })
  assert.equal(q.prompt, prompt)
  for (const raw of ['# include <stdio.h>\n\nint main(){}', '### foo\nbar', '## 提问', '## 说明\n\n    code', '~~~py\n### x\n\nprint(x)\n~~~']) {
    assert.deepEqual(questionParts(raw), { heading: '', stem: raw })
  }
})

const file = (value, filename = 'practice.json') => readPack(Buffer.from(value), filename)
const pack = (q, extra = {}) => ({ format: FORMAT, version: VERSION, title: 'TCP', questions: [q], ...extra })
const invalid = (value, code) => assert.throws(() => normalizePack(value), error =>
  error instanceof PackError && error.code === code && !error.explain().includes('password'))

test('sample is self-contained and stable through export and re-import', () => {
  const json = JSON.stringify(sample)
  assert.deepEqual(file('\uFEFF' + json, '随身练习.JSON'), sample)
  assert.deepEqual(JSON.parse(json).questions.map(q => q.kind), ['single', 'multiple', 'bank', 'write', 'write'])
})

test('materials keep indentation, normalize newlines and never import a parent directory', () => {
  const p = file('  if (ok) {\r\n    send()\r\n  }\r', 'personal/path/案例.md')
  assert.equal(p.title, '案例')
  assert.deepEqual(p.materials, [{ title: '案例', text: '  if (ok) {\n    send()\n  }\n' }])
  assert.deepEqual(p.questions, [])
  assert.equal(file('abc', 'E:\\private\\文件.txt').title, '文件')
  assert.equal(file('Hello\nWorld', 'a.Markdown').materials[0].text, 'Hello\nWorld')
})

test('rejects binary, malformed unicode, too-large, non-pack and unsupported files', () => {
  for (const [input, name, code] of [
    [Buffer.alloc(LIMITS.bytes + 1), 'huge.json', 'size'],
    [Buffer.from([0xff, 0xfe]), 'one.md', 'encoding'],
    ['\0example', 'raw.txt', 'reading'], ['{', 'bad.json', 'json'],
    ['abc', 'book.pdf', 'file'], ['{}', 'settings.json', 'format'],
    ['   ', 'empty.txt', 'reading'],
  ]) assert.throws(() => file(input, name), { code })
  invalid({ ...sample, version: 2 }, 'format')
  invalid({ ...sample, title: '\uD83D' }, 'title')
  invalid({ ...sample, questions: [], materials: [] }, 'empty')
  invalid({ ...sample, materials: Array(13).fill({}) }, 'count')
  invalid({ ...sample, questions: Array(201).fill({}) }, 'count')
})

test('unknown data and action-like fields are rejected, not merged into native views', () => {
  invalid({ ...sample, password: 'private' }, 'extra')
  invalid(pack({ prompt: 'Q', previous: 'private' }), 'extra')
  invalid(pack({ prompt: 'Q', action: { op: 'remove' } }), 'extra')
  invalid(pack({ prompt: { $: 'data.form' } }), 'prompt')
  invalid(JSON.parse('{"__proto__":{"key":"x"}}'), 'extra')
  assert.equal(Object.hasOwn({}, 'key'), false)
  assert.equal(normalizePack(pack({ prompt: 'Read <b>text</b> {{user}}' })).questions[0].prompt, 'Read <b>text</b> {{user}}')
})

test('validates local answer keys and types without parsing invented answer letters', () => {
  const item = { prompt: 'Q', choices: ['X', 'Y'] }
  for (const key of [[], [-1], [0.5], [2], [0, 0], [0, 1], 'A', [null]]) invalid(pack({ ...item, key }), 'key')
  invalid(pack({ prompt: 'Q', key: [0] }), 'key')
  invalid(pack({ prompt: 'Q', kind: 'multiple' }), 'choices')
  invalid(pack({ prompt: 'Q', recallFirst: true }), 'choices')
  invalid(pack({ ...item, choices: ['X'] }), 'choices')
  invalid(pack({ ...item, choices: ['X', ''] }), 'choices')
  invalid(pack({ ...item, kind: 'write' }), 'choices')
  invalid(pack({ ...item, prompt: '文'.repeat(4900) }), 'length')
  const raw = { ...item, kind: 'multiple', key: [1, 0] }
  assert.deepEqual(normalizePack(pack(raw)).questions[0].key, [0, 1])
  assert.deepEqual(raw.key, [1, 0])
  assert.equal(normalizePack(pack({ ...item, solution: 'B' })).questions[0].key, undefined)
  assert.equal(optionText('A. one', 0), 'A. one')
  assert.equal(optionText('two', 1), 'B. two')
})

test('reading pagination is lossless for long CJK text, code and surrogate pairs', () => {
  for (const text of [
    '题'.repeat(1119) + '💡'.repeat(2500),
    '这是一段话。\n\n'.repeat(23000),
    '  x += y;\n'.repeat(20000),
    'a'.repeat(LIMITS.text),
  ]) {
    const pages = readingPages(text)
    assert.ok(pages.every(p => p.length > 0 && p.length <= 1120 && p.isWellFormed()))
    assert.equal(pages.join(''), text)
  }
})
