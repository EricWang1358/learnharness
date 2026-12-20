import test from 'node:test'
import assert from 'node:assert/strict'
import { changeSelection, orderSelection, selectQuestions } from '../lib/selection.js'
import { normalizePack, FORMAT, VERSION } from '../lib/pack.js'
import { fresh, isProgress, submit, startRound, advance, assess } from '../lib/practice.js'

const pack = normalizePack({
  format: FORMAT, version: VERSION, title: '题号查找',
  questions: Array.from({ length: 200 }, (_, i) => ({
    prompt: (i % 2 ? 'C++' : 'State') + ' 任务 ' + (i + 1),
    context: i < 10 ? '后端' : '系统', after: '说明理由', kind: 'write',
    hint: '未披露的提示', solution: '不会查到内文里的标准答案',
  })),
})

test('search stems only, using literal NFKC terms, with no hints, corrections or learner data', () => {
  const p = fresh(pack)
  submit(p, pack, { selected: [], text: '我的作答' })
  p.results[0].feedback = '独有的评语'
  assert.deepEqual(selectQuestions(pack, p, '  后端  ｃ＋＋ ').matches, [1, 3, 5, 7, 9])
  assert.deepEqual(selectQuestions(pack, p, 'State　后端 理由').matches, [0, 2, 4, 6, 8])
  for (const needle of ['未披露', '标准答案', '我的作答', '独有的评语', '\\S+']) {
    assert.deepEqual(selectQuestions(pack, p, needle).matches, [])
  }
  for (const invalid of ['a'.repeat(65), 'x\u0000y', '\uD800', '\n', [], {}]) {
    assert.throws(() => selectQuestions(pack, p, invalid))
  }
})

test('question numbers are one-based, bounded, sorted, deduplicated and independent of wording', () => {
  const p = fresh(pack)
  assert.deepEqual(selectQuestions(pack, p, '＃２００， #1、３ – ５，４').matches, [0, 2, 3, 4, 199])
  assert.deepEqual(selectQuestions(pack, p, '# 2 至 4，#9').matches, [1, 2, 3, 8])
  for (const invalid of ['#', '#0', '#201', '#3-2', '#1,', '#1-a', '#4-', '#1000000']) {
    assert.throws(() => selectQuestions(pack, p, invalid), /题号/)
  }
  const s = selectQuestions(pack, p)
  assert.throws(() => changeSelection(s, 'toggleItem', 199))
  changeSelection(s, 'pickNone')
  changeSelection(s, 'toggleItem', 4)
  changeSelection(s, 'toggleItem', 1)
  changeSelection(s, 'pickNext')
  changeSelection(s, 'toggleItem', 8)
  assert.throws(() => changeSelection(s, 'toggleItem', 4))
  changeSelection(s, 'pickPrev')
  changeSelection(s, 'toggleItem', 4)
  assert.deepEqual(orderSelection(s), [1, 8])
  changeSelection(s, 'pickAll')
  assert.equal(orderSelection(s).length, 200)
  assert.equal(p.results.some(Boolean), false)
})

test('short rounds survive serialization, keep other attempts and restrict review to missed items', () => {
  let p = fresh(pack)
  startRound(p, [0, 15, 199])
  submit(p, pack, { selected: [], text: '保存第一题' })
  assess(p, pack, true)
  advance(p)
  submit(p, pack, { skip: true })
  advance(p)
  assert.equal(p.run.position, 2)
  p = JSON.parse(JSON.stringify(p))
  assert.ok(isProgress(p, pack))
  assert.deepEqual(selectQuestions(pack, p, '#1-18', 'review').matches, [15])
  assert.deepEqual(selectQuestions(pack, p, '#15-18', 'remaining').matches, [14, 16, 17])
  const active = [15]
  startRound(p, active, true)
  active.push(19)
  submit(p, pack, { selected: [], text: '第二次' })
  advance(p)
  assert.equal(p.run.phase, 'done')
  assert.equal(p.results[15].tries, 2)
  assert.equal(p.results[0].text, '保存第一题')
  for (const invalid of [[], [-1], [1, 1], [2, 1], [200], [1, '2'], [1, null], Array(3)]) {
    assert.throws(() => startRound(p, invalid))
  }
  assert.ok(isProgress(p, pack))
})
