import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, name } from '../lib/index.js'
import { Library } from '../lib/library.js'
import { locate } from '../lib/locate.js'
import { sample } from '../lib/sample.js'
import { studyPanel } from '../lib/panel.js'
import { readReview, subset } from '../lib/review.js'
import { createHash } from 'node:crypto'

function home(t) {
  const path = mkdtempSync(join(tmpdir(), 'learnh-panel-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

function* tree(node) {
  if (!node || typeof node !== 'object') return
  yield node
  for (const child of Object.values(node)) yield* tree(child)
}

function harness(t, root, options = {}) {
  const calls = []
  let selection = { provider: 'offline-test', model: 'mock-1' }
  const llm = {
    async prepareCall(req, signal) {
      calls.push({ req, signal })
      return {
        config: { model: req.model },
        async *stream(input) {
          calls.at(-1).input = input
          if (options.fail) throw new Error('sensitive details')
          if (options.callback) await options.callback()
          yield { type: 'text-delta', text: '核对完成。' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const ctx = {
    dshGo: { readPickedFile(key) {
      if (key !== 'only-handle') throw new Error('unknown handle')
      return Buffer.from(options.file ?? JSON.stringify({ ...sample, title: '新文件' }))
    } },
    get(key) {
      if (!options.teacher) return
      if (key === 'llm') return llm
      if (key === 'agentDefaultModel') return { currentSelection: () => selection }
    },
  }
  const panel = options.panel ?? studyPanel(ctx, root)
  const caps = {
    components: options.legacy ? [] : ['form', 'textField', 'chips'],
    locale: options.locale ?? 'zh-CN', features: options.legacy ? [] : ['files'],
  }
  const scope = { sessionId: options.id ?? 'local-1' }
  let data
  const off = panel.data(scope, value => { data = value }, caps)
  t.after(off)
  let view
  const refresh = () => {
    view = panel.view(scope, caps)
    const bytes = Buffer.byteLength(JSON.stringify(view))
    assert.ok(bytes <= 32768, 'excess view bytes ' + bytes)
    assert.ok(![...tree(view)].some(x => typeof x.text === 'string' && x.text.length > 2000))
    return view
  }
  refresh()
  const ops = () => [...tree(view)].filter(x => x.id === 'act').map(x => x.args)
  const find = op => ops().find(args => args.op === op)
  function event(args, fields) {
    const result = panel.actions.act(scope, { locale: caps.locale, value: { ...args, ...fields } })
    if ([result].flat().some(e => e?.type === 'refresh')) refresh()
    return result
  }
  function click(op, fields) {
    const action = find(op)
    assert.ok(action, 'Cannot find ' + op + ' in ' + ops().map(o => o.op))
    return event(action, fields)
  }
  function values(answer, text = '') {
    const fields = {}
    for (const { type, bind } of tree(view)) {
      if (type === 'chips') fields[bind] = answer
      if (type === 'textField') fields[bind] = text
    }
    return { values: fields }
  }
  function pick(filename, status = 'selected') {
    const effect = click('pickFile')
    assert.equal(effect.type, 'pickFile')
    const reply = panel.actions[effect.action](scope, {
      locale: caps.locale, value: { status, files: [{ handle: 'only-handle', name: filename }] },
    })
    refresh()
    return reply
  }
  return {
    calls, panel, find, ops, values, click, event, refresh, pick,
    text: () => JSON.stringify(view), data: () => data,
    submit: (answer, text) => click('submit', values(answer, text)),
    switchModel: () => { selection = { ...selection, model: 'mock-2' } },
  }
}

test('Cordis registration only depends on dshGo and does not initialize disk on load', t => {
  const path = home(t)
  let registered
  apply({
    inject(services, run) {
      assert.deepEqual(services, ['dshGo'])
      run({
        dshGo: { panel: (id, definition) => { registered = { id, definition } } },
        dshHomePath: (...parts) => join(path, ...parts),
      })
    },
  })
  assert.equal(name, 'dsh-go-learnh')
  assert.equal(registered.id, 'study')
  assert.ok(registered.definition.actions.act)
  assert.deepEqual(readdirSync(path), [])
})

test('the phone library labels the optional beta and explains manual transfer before import', t => {
  for (const locale of ['zh-CN', 'en']) {
    const a = harness(t, home(t), { locale })
    assert.match(a.text(), /Beta/)
    assert.match(a.text(), locale === 'en' ? /Optional feature.*does not sync automatically/ : /可选.*不会自动同步/)
    assert.ok(a.find('pickFile'))
    assert.equal(a.calls.length, 0)
  }
})

test('native picker previews a range, rejects stale actions, resumes only selected questions and retains other results', t => {
  const root = home(t)
  let a = harness(t, root, { teacher: true })
  a.click('open')
  a.click('choose')
  const old = a.find('beginPick')
  a.click('pickSearch', a.values(undefined, '#2，3-4'))
  assert.match(a.text(), /已选 3 \/ 3/)
  assert.doesNotMatch(a.text(), /每次超时后换/)
  assert.ok(a.event(old)[0].text)
  a.click('toggleItem', { index: 2 })
  assert.match(a.text(), /已选 2 \/ 3/)
  assert.equal(a.click('toggleItem', { index: 4 })[0].type, 'toast')
  assert.match(a.text(), /已选 2 \/ 3/)
  a.click('pickNone')
  assert.equal(a.find('beginPick'), undefined)
  a.click('pickAll')
  a.click('toggleItem', { index: 2 })
  a.click('beginPick')
  assert.match(a.text(), /第 2 题/)
  assert.match(a.text(), /已完成 0 \/ 2/)
  a.submit(['A', 'C'])
  assert.match(a.text(), /已完成 1 \/ 2/)
  a.click('next')
  assert.match(a.text(), /第 4 题/)
  assert.match(a.text(), /已完成 1 \/ 2/)
  assert.equal(a.calls.length, 0)
  a = harness(t, root)
  a.click('open')
  a.click('study')
  assert.match(a.text(), /第 4 题/)
  a.click('skip')
  assert.match(a.text(), /已完成 2 \/ 2/)
  a.click('next')
  assert.match(a.text(), /独立通过 1 \/ 5/)
  a.click('choose')
  a.click('pickScope', { index: 'review' })
  assert.match(a.text(), /已选 1 \/ 1/)
  a.click('pickScope', { index: 'remaining' })
  assert.match(a.text(), /已选 3 \/ 3/)
  a.click('pickSearch', a.values(undefined, '#2'))
  assert.equal(a.find('beginPick'), undefined)
  a.click('resetQuery')
  a.click('pickSearch', a.values(undefined, '幂等键 支付'))
  assert.match(a.text(), /服务端已扣款/)
  a.click('back')
  a.click('results')
  assert.match(a.click('copyResults').text, /LearnH-1 [a-f0-9]+ NPNSN$/)
})

test('queued Flutter row taps survive refresh; old Start and off-page rows never do', t => {
  const root = home(t)
  const questions = Array.from({ length: 15 }, (_, i) => ({ prompt: '测试 ' + i }))
  const file = JSON.stringify({ ...sample, title: '课堂练习', questions })
  const a = harness(t, root, { file })
  a.pick('课堂.json')
  a.click('choose')
  const begin = a.find('beginPick')
  const rows = a.ops().filter(x => x.op === 'toggleItem')
  const typed = a.values(undefined, '未提交的查询')
  a.event(rows[1])
  a.event(rows[4])
  a.event(rows[1])
  assert.match(a.text(), /已选 13 \/ 15/)
  assert.deepEqual(a.values(undefined, '未提交的查询'), typed)
  assert.equal(a.event(begin)[0].type, 'toast')
  const remove = a.find('pickNone')
  a.event(rows[5])
  assert.equal(a.event(remove)[0].type, 'toast')
  a.click('pickNext')
  assert.equal(a.event(rows[2])[0].type, 'toast')
  a.click('pickPrev')
  assert.equal(a.event(rows[2])[0].type, 'toast')
  assert.deepEqual(a.values(undefined, '未提交的查询'), typed)
  assert.match(a.text(), /已选 12 \/ 15/)
  a.click('pickSearch', a.values(undefined, '#3-4'))
  assert.notDeepEqual(a.values(undefined, '未提交的查询'), typed)
  assert.equal(a.event(rows[2])[0].type, 'toast')
  a.click('beginPick')
  assert.match(a.text(), /第 3 题/)
})

test('one native practice through all response families; no automatic grading for free recall', t => {
  const root = home(t)
  const a = harness(t, root)
  a.click('open')
  a.click('study')
  assert.doesNotMatch(a.text(), /每次超时后换/)
  assert.equal(a.find('submit'), undefined)
  a.click('show')
  assert.match(a.text(), /每次超时后换/)
  const fields = a.values('B', '同一个请求')
  a.click('hint')
  assert.deepEqual(a.values('B', '同一个请求'), fields)
  const stale = a.find('submit')
  a.click('submit', fields)
  assert.match(a.text(), /借助提示完成/)
  const old = a.event(stale, fields)
  assert.equal(old[0].type, 'toast')
  assert.match(a.text(), /同一个请求/)
  a.click('next')
  const multi = a.values(['A', 'C'])
  assert.notDeepEqual(Object.keys(fields.values), Object.keys(multi.values))
  a.click('submit', multi)
  assert.match(a.text(), /独立通过/)
  a.click('next')
  a.submit('A')
  assert.match(a.text(), /需要再练/)
  a.click('next')
  a.submit(undefined, sample.questions[3].solution)
  assert.match(a.text(), /待核对/)
  a.click('passed')
  assert.match(a.text(), /自评/)
  a.click('next')
  a.click('skip')
  a.click('next')
  assert.match(a.text(), /本轮完成/)
  a.click('results')
  const copied = a.click('copyResults')
  assert.match(copied.text, /独立通过 \(2\)  2, 4/)
  assert.doesNotMatch(copied.text, /同一个请求|原子认领/)
  const digest = createHash('sha256').update(JSON.stringify(sample)).digest('hex')
  const states = readReview(copied.text, digest, sample.questions.length)
  assert.deepEqual(states, ['helped', 'passed', 'review', 'passed', 'skipped'])
  assert.throws(() => readReview(copied.text, 'other', 5), /不一致/)
  assert.throws(() => readReview(copied.text, digest, 4), /不一致/)
  assert.throws(() => readReview(copied.text.slice(0, -1), digest, 5))
  const retry = subset(sample, states, new Set(['review', 'skipped', 'helped', 'passed']))
  assert.deepEqual(retry.questions, [sample.questions[0], sample.questions[2], sample.questions[4]])
  assert.deepEqual(retry.materials, sample.materials)
  a.click('inspect')
  assert.match(a.text(), /同一个请求/)
  a.click('results')
  a.click('back')
  a.click('review')
  const p = new Library(root).open('demo').progress
  assert.deepEqual(p.run.list, [0, 2, 4])
  assert.equal(a.calls.length, 0)
})

test('import cancellation, removal confirmation and repeat import are safe', t => {
  const root = home(t)
  const a = harness(t, root)
  a.pick('new.json', 'cancelled')
  assert.deepEqual(readdirSync(root), [])
  a.pick('new.json')
  a.click('study')
  a.click('show')
  a.submit('B')
  a.click('back')
  a.click('home')
  const b = harness(t, root)
  assert.match(b.pick('new.json')[1].text, /保留原进度/)
  b.click('study')
  assert.match(b.text(), /独立通过/)
  b.click('back')
  b.click('remove')
  b.click('back')
  assert.equal(new Library(root).list().decks.length, 2)
  b.click('remove')
  b.click('confirmRemove')
  assert.equal(new Library(root).list().decks.length, 1)
  const bad = harness(t, root, { file: '{"format": "bad"}' })
  assert.equal(bad.pick('broken.json')[0].type, 'toast')
  assert.deepEqual(readdirSync(root), [])
})

test('file-only packs keep position across restarts and draft only the requested page', t => {
  const root = home(t)
  const a = harness(t, root, { file: '甲'.repeat(1120) + '②教材' })
  a.pick('多页.md')
  assert.equal(a.find('study'), undefined)
  a.click('read')
  assert.doesNotMatch(a.text(), /②教材/)
  a.click('nextPage')
  const b = harness(t, root)
  b.click('open')
  b.click('read')
  assert.equal(b.click('copyPage').text, '②教材')
  const effects = b.click('teach')
  assert.equal(effects[0].type, 'insert')
  assert.match(effects[0].text, /②教材/)
  assert.doesNotMatch(effects[0].text, /甲/)
  b.click('previousPage')
  assert.equal(b.find('previousPage'), undefined)
})

test('long readings have private lookup, indexed headings, explicit jumps and durable page position', t => {
  const dir = home(t)
  const lines = Array.from({ length: 11 }, (_, i) => [
    '# 章节 ' + (i + 1),
    '~~~js\n# 代码中的伪标题\n~~~',
    i === 8 ? '重试时要校验 Ｔｏｋｅｎ 的来源。' : '其他段落。',
    '甲'.repeat(750),
  ].join('\n')).join('\n\n')
  const a = harness(t, dir, { file: lines, teacher: true })
  a.pick('handout.md')
  a.click('read')
  const original = a.click('copyPage').text
  a.click('locate')
  assert.match(a.text(), /目录/)
  assert.doesNotMatch(a.text(), /伪标题/)
  a.click('lookupNext')
  assert.match(a.text(), /章节 9/)
  a.click('lookupPrev')
  const before = a.find('jumpPage')
  a.click('lookup', a.values(null, 'Token  来源'))
  assert.match(a.text(), /重试时要校验/)
  assert.doesNotMatch(a.text(), /其他段落/)
  assert.equal(a.event(before)[0].type, 'toast')
  assert.equal(a.click('lookup', a.values(null, '#300')).type, 'toast')
  a.click('jumpPage')
  const match = a.click('copyPage').text
  assert.match(match, /重试时要校验/)
  assert.equal(a.calls.length, 0)
  const b = harness(t, dir)
  b.click('open')
  b.click('read')
  assert.equal(b.click('copyPage').text, match)
  b.click('locate')
  b.click('lookup', b.values(null, '[not a regexp.*'))
  assert.match(b.text(), /没有找到/)
  b.click('clearLookup')
  b.click('lookup', b.values(null, '＃１'))
  assert.equal(b.click('copyPage').text, original)
  b.click('locate')
  b.click('returnReading')
  assert.equal(b.click('copyPage').text, original)
})

test('locator links to one entry per page and preserves hard-split words and Unicode', () => {
  const whole = '字'.repeat(1118) + 'Agent🐦' + '句'.repeat(1120)
  const result = locate(whole, 'AGENT')
  assert.equal(result.rows.length, 1)
  assert.equal(result.rows[0].page, 0)
  assert.ok(result.rows[0].snippet.includes('Agent🐦'))
  assert.ok(result.rows[0].snippet.isWellFormed())
  assert.equal(locate(whole, '🐦').rows[0].page, 1)
  assert.deepEqual(locate(whole, '#0').rows, [])
  const many = locate('# 标题\n'.repeat(25000))
  assert.ok(many.rows.length <= many.length)
  assert.equal(many.mode, 'outline')
})

test('older hosts can browse page previews without editable fields', t => {
  const root = home(t)
  const a = harness(t, root, { file: '旧版'.repeat(950) })
  a.pick('old.txt')
  const b = harness(t, root, { legacy: true, locale: 'en' })
  b.click('open')
  b.click('read')
  b.click('locate')
  assert.match(b.text(), /Pages/)
  assert.equal(b.find('lookup'), undefined)
  b.click('jumpPage')
  assert.ok(b.find('nextPage'))
})

test('cross-session edits cannot score a newer question; another session can resume', t => {
  const root = home(t)
  const a = harness(t, root)
  const b = harness(t, root, { panel: a.panel, id: 'other' })
  a.click('open')
  a.click('study')
  a.click('show')
  b.click('open')
  b.click('study')
  a.submit('A')
  a.click('next')
  assert.equal(b.submit('B')[0].type, 'toast')
  assert.match(b.text(), /相同编号/)
  const { results } = new Library(root).open('demo').progress
  assert.equal(results[0].outcome, 'review')
  assert.equal(results[1], null)
})

test('long escaped passages point to the actual copy button, not a missing one', t => {
  const a = harness(t, home(t), { file: '\\'.repeat(1120) })
  a.pick('quoted.txt')
  a.click('read')
  const [toast] = a.click('teach')
  assert.match(toast.text, /复制本页/)
  assert.equal(a.click('copyPage').text.length, 1120)
})

test('old hosts retain recall, self-check and the no-model path', t => {
  const a = harness(t, home(t), { locale: 'en-US', legacy: true })
  assert.equal(a.find('pickFile'), undefined)
  a.click('open')
  a.click('study')
  a.click('show')
  a.click('recall')
  a.click('passed')
  assert.match(a.text(), /Self-check/)
  a.click('teacher')
  assert.equal(a.find('explain'), undefined)
  assert.equal(a.click('discuss')[0].type, 'insert')
  assert.equal(a.calls.length, 0)
})

test('AI is opt-in, checks model changes, sends only the displayed item and never alters the grade', async t => {
  const root = home(t)
  const a = harness(t, root, { teacher: true })
  a.click('open')
  a.click('study')
  a.click('show')
  a.submit('B', '故障恢复')
  const previous = new Library(root).open('demo').progress
  a.click('teacher')
  assert.match(a.text(), /mock-1/)
  assert.equal(a.calls.length, 0)
  a.switchModel()
  assert.equal(a.click('explain')[0].type, 'toast')
  assert.equal(a.calls.length, 0)
  const pending = a.click('explain')
  assert.equal(pending.pending.timeoutMs, 60000)
  const reply = await pending.result(new AbortController().signal)
  assert.equal(reply.type, 'patch')
  assert.match(JSON.stringify(a.data()), /核对完成/)
  assert.equal(a.calls.length, 1)
  const { input, req } = a.calls[0]
  assert.equal(req.model, 'mock-2')
  assert.equal(input.messages.length, 1)
  const body = JSON.stringify(input.messages)
  assert.match(body, /故障恢复/)
  assert.doesNotMatch(body, /订单 P27|个人资料|seen\(K\)|sessionId|sensitive/)
  assert.equal(a.click('explain').type, 'toast')
  assert.equal(a.calls.length, 1)
  assert.deepEqual(new Library(root).open('demo').progress, previous)
})

test('teacher cancellation, navigation and provider errors do not leak data or inject a stale result', async t => {
  for (const scenario of ['abort', 'navigate', 'error']) {
    const ctl = new AbortController()
    const a = harness(t, home(t), {
      teacher: true, fail: scenario === 'error',
      callback: () => scenario === 'abort' ? ctl.abort() : a.click('study'),
    })
    a.click('open')
    a.click('study')
    a.click('show')
    a.submit('B')
    a.click('teacher')
    const reply = await a.click('explain').result(ctl.signal)
    if (scenario === 'error') {
      assert.equal(reply.type, 'toast')
      assert.doesNotMatch(reply.text, /sensitive/)
    } else assert.equal(reply, undefined)
    assert.doesNotMatch(JSON.stringify(a.data()), /核对完成/)
  }
})
