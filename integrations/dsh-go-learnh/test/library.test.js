import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Library } from '../lib/library.js'
import { sample } from '../lib/sample.js'
import { advance, assess, counts, current, fresh, startOver, StudyError, submit } from '../lib/practice.js'

function temporary(t) {
  const home = mkdtempSync(join(tmpdir(), 'learnh-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

test('opening the home page does not touch disk, and fresh starts with a demo', t => {
  const root = temporary(t)
  const lib = new Library(root)
  assert.equal(lib.list().decks.length, 1)
  assert.equal(lib.open('demo').progress.run.position, 0)
  assert.deepEqual(readdirSync(root), [])
  for (const name of ['../demo', 'demo.json', '%2E%2E', 'foo', {}, []]) assert.throws(() => lib.open(name), StudyError)
})

test('one submission per turn, explicit next, helped answers return in a retry', () => {
  const p = fresh(sample)
  assert.throws(() => submit(p, sample, { selected: [0, 1] }), StudyError)
  assert.throws(() => submit(p, sample, { selected: [-1] }), StudyError)
  assert.throws(() => submit(p, sample, { text: 'B' }), StudyError)
  submit(p, sample, { selected: [1] })
  assert.throws(() => submit(p, sample, { selected: [0] }), StudyError)
  assert.throws(() => assess(p, sample, false), StudyError)
  assert.equal(current(p), 0)
  advance(p)
  assert.throws(() => advance(p), StudyError)
  submit(p, sample, { selected: [2, 0] })
  advance(p)
  p.run.hinted = true
  submit(p, sample, { selected: [1] })
  advance(p)
  assert.throws(() => submit(p, sample, { text: '   ' }), StudyError)
  assert.throws(() => submit(p, sample, { text: '💡'.repeat(601) }), StudyError)
  submit(p, sample, { text: '💡'.repeat(600) })
  assert.equal(p.results[3].outcome, 'unrated')
  assess(p, sample, false)
  advance(p)
  submit(p, sample, { skip: true })
  assert.throws(() => assess(p, sample, true), StudyError)
  advance(p)
  assert.equal(p.run.phase, 'done')
  assert.deepEqual(counts(p), { passed: 2, helped: 1, review: 1, skipped: 1, unrated: 0, answered: 4, remaining: 0, redo: 3 })
  startOver(p, 'review')
  assert.deepEqual(p.run.list, [2, 3, 4])
  assert.equal(p.run.hinted, false)
  submit(p, sample, { selected: [1] })
  assert.equal(p.results[2].outcome, 'passed')
  assert.equal(p.results[2].tries, 2)
  advance(p)
  p.run.hinted = true
  submit(p, sample, { text: 'X' })
  assess(p, sample, true)
  assert.equal(p.results[3].outcome, 'helped')
  startOver(p, 'all')
  assert.deepEqual(p.run.list, [0, 1, 2, 3, 4])
})

test('restart, idempotent reimport, stale tabs and cancellation preserve prior answers', t => {
  const root = temporary(t)
  const lib = new Library(root)
  const { id } = lib.add(sample)
  const save = lib.change(id, '', p => submit(p, sample, { selected: [1] }))
  const reopened = new Library(root)
  assert.deepEqual(reopened.add(sample), { id, duplicate: true })
  assert.throws(() => reopened.change(id, '', advance), StudyError)
  assert.throws(() => reopened.remove(id, ''), StudyError)
  assert.throws(() => lib.change(id, save.revision, p => { advance(p); throw new Error('cancel') }), /cancel/)
  assert.deepEqual(reopened.open(id).progress, save)
  const next = reopened.change(id, save.revision, advance)
  assert.equal(reopened.open(id).progress.run.position, 1)
  assert.ok(readdirSync(root).every(f => !f.endsWith('.tmp')))
  reopened.remove(id, next.revision)
  assert.equal(lib.list().decks.length, 1)
  assert.throws(() => lib.open(id), StudyError)
})

test('corrupt data remains intact and never gets silently reset', t => {
  const root = temporary(t)
  const lib = new Library(root)
  const { id } = lib.add(sample)
  const path = lib.path(id, 'progress')
  writeFileSync(path, '{"version":1}')
  assert.throws(() => lib.change(id, '', advance), StudyError)
  assert.equal(lib.list().unreadable, 1)
  assert.equal(readFileSync(path, 'utf8'), '{"version":1}')
  assert.throws(() => lib.add(sample), StudyError)
  const wrong = lib.add({ ...sample, title: 'other' })
  writeFileSync(lib.path(wrong.id, 'pack'), JSON.stringify(sample))
  assert.equal(new Library(root).list().unreadable, 2)
})

test('the 12-pack storage cap still permits revisiting a duplicate', t => {
  const root = temporary(t)
  const lib = new Library(root)
  for (let i = 0; i < 12; i++) lib.add({ ...sample, title: 'test-' + i })
  assert.throws(() => lib.add(sample), StudyError)
  assert.equal(lib.add({ ...sample, title: 'test-1' }).duplicate, true)
  assert.equal(lib.list().decks.length, 13)
})
