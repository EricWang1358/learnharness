import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { readPack } from '../lib/pack.js'
import { advance, assess, counts, current, fresh, isProgress, startOver, submit } from '../lib/practice.js'
import { readReview, reviewMarker, subset } from '../lib/review.js'

const file = 'Agent-Lab.zh-CN.json'
const pack = readPack(readFileSync(new URL('../examples/' + file, import.meta.url)), file)

test('case lab covers all response types, complete solutions and consistent numerical examples', () => {
  assert.equal(pack.materials.length, 2)
  assert.equal(pack.questions.length, 15)
  assert.deepEqual(new Set(pack.questions.map(q => q.kind)), new Set(['single', 'multiple', 'bank', 'write']))
  assert.ok(pack.questions.every(q => q.hint && q.solution && (q.kind === 'write') !== !!q.key))
  const critical = pack.questions[7]
  assert.equal(critical.choices[critical.key[0]], (Math.max(180, 460 + 220) + 310).toLocaleString('en') + ' ms')
  const budget = pack.questions[9]
  assert.equal(8192 - 2610 - 282 - 1600, 1950 + 1420 + 330)
  assert.equal(budget.choices[budget.key[0]], 'B、C、D')
})

test('a mixed case lab can round-trip a private review list and retry the right scenarios', () => {
  const p = fresh(pack)
  const privateText = 'my draft is not part of the review code'
  for (const [i, q] of pack.questions.entries()) {
    assert.equal(current(p), i)
    if (q.kind === 'single') p.run.shown = true
    if (i === 0) p.run.hinted = true
    if (i === 1) submit(p, pack, { selected: [0] })
    else if (i === 2) submit(p, pack, { skip: true })
    else if (q.key) submit(p, pack, { selected: [...q.key].reverse() })
    else {
      submit(p, pack, { text: privateText })
      if (i !== 14) assess(p, pack, true)
    }
    advance(p)
    assert.ok(isProgress(structuredClone(p), pack))
  }
  assert.equal(p.run.phase, 'done')
  assert.equal(counts(p).passed, 11)
  const digest = createHash('sha256').update(JSON.stringify(pack)).digest('hex')
  const code = reviewMarker(digest, p.results)
  assert.ok(!code.includes(privateText))
  const input = readReview(code, digest, 15)
  assert.deepEqual(input.slice(0, 3), ['helped', 'review', 'skipped'])
  const selected = subset(pack, input, new Set(['helped', 'review', 'skipped', 'unrated']))
  assert.deepEqual(selected.questions, [0, 1, 2, 14].map(i => pack.questions[i]))
  startOver(p, 'review')
  assert.deepEqual(p.run.list, [0, 1, 2, 14])
})

const queueFile = 'Queue-Lab.zh-CN.json'
const queue = readPack(readFileSync(new URL('../examples/' + queueFile, import.meta.url)), queueFile)

test('the frame lab distinguishes ring capacity, equal peaks and left-open time windows', () => {
  const questions = queue.questions
  assert.equal(questions.length, 12)
  assert.equal(queue.materials.length, 2)
  assert.ok(questions.every(q => q.hint && q.solution && (q.kind === 'write') !== !!q.key))
  const keyed = i => questions[i].key.map(index => questions[i].choices[index])
  const frames = [104, 105, 106]
  const write = frame => frames.length < 4 && Boolean(frames.push(frame))
  const accepted = [write(107), write(108)]
  const read = frames.shift()
  assert.equal(write(109), true)
  const log = accepted.map((ok, i) => String(107 + i) + (ok ? ' 成功' : ' 失败'))
  assert.deepEqual(keyed(0), [log.join('，') + '，读出 ' + read + '，剩 ' + frames.join('、') + '。'])
  const delays = [6, 2, 6, 5, 1, 5, 4]
  const winners = delays.slice(2).map((_, i) => {
    const window = delays.slice(i, i + 3)
    return i + window.lastIndexOf(Math.max(...window))
  })
  assert.deepEqual(keyed(4), [winners.join(', ')])
  const end = Math.min(50, 34)
  const samples = [[10, 8], [14, 11], [24, 5], [33, 7], [36, 16]]
  const inside = samples.filter(([t]) => end - 20 < t && t <= end)
  const peak = Math.max(...inside.map(([, delay]) => delay))
  assert.deepEqual(keyed(9), ['T=' + end + '，最大延迟 ' + peak])
})

test('a review list is bound to its original case even after another lab is imported', () => {
  const id = deck => createHash('sha256').update(JSON.stringify(deck)).digest('hex')
  const marker = 'LearnH-1 ' + id(queue) + ' PRRPPSHPPPPP'
  const states = readReview(marker, id(queue), queue.questions.length)
  const selected = subset(queue, states, new Set(['review', 'skipped', 'helped']))
  assert.deepEqual(selected.questions, [1, 2, 5, 6].map(i => queue.questions[i]))
  assert.deepEqual(selected.materials, queue.materials)
  const other = { ...pack, questions: pack.questions.slice(0, queue.questions.length) }
  assert.throws(() => readReview(marker, id(other), other.questions.length), /题单内容或顺序不一致/)
})
