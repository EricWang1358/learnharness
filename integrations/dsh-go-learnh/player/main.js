import { byId, button, closeSheet, el, icon, notify, render, sheet, small } from './presentation.js'
import { normalizePack, letter, LIMITS, PackError, readPack, readingPages } from '../lib/pack.js'
import { advance, assess, counts, current, fresh, reference, startOver, startRound, submit } from '../lib/practice.js'
import { chooseQuestions } from './selection.js'
import { revisit, saveList } from './revisit.js'
import { locate, QUERY_LENGTH } from '../lib/locate.js'
import { reviewMarker } from '../lib/review.js'
import { stripLabel } from '../editor/label.js'
import { questionParts } from '../lib/heading.js'

const kinds = { single: '单选', multiple: '多选', bank: '选词填空', write: '简答' }
const labels = { passed: '独立完成', review: '待复测', helped: '借助提示', skipped: '已跳过', unrated: '待核对', remaining: '未作答' }
const main = byId('main')
let pack, progress, tab, reading, draft, loading = false
let digest
const row = (...nodes) => el('div', 'row', ...nodes)
const spread = (...nodes) => el('div', 'spread', ...nodes)
const foot = (...nodes) => el('div', 'bottom', ...nodes)
const empty = () => ({ text: '', selected: [] })
const move = (where, focus = true) => {
  tab = where
  byId('status').hidden = true
  paint()
  window.scrollTo(0, 0)
  if (focus) main.focus({ preventScroll: true })
}

async function packDigest(value) {
  if (!window.crypto?.subtle) return null
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(value))
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    return Array.from(hash, b => b.toString(16).padStart(2, '0')).join('')
  } catch { return null }
}
function load(value, initial = false) {
  pack = value
  progress = fresh(pack)
  reading = 0
  draft = empty()
  digest = packDigest(pack)
  document.title = pack.title + ' · LearnH'
  byId('title').textContent = pack.title
  document.querySelector('.privacy').textContent = pack.questions.length
    ? '作答只留在当前页面。关闭前可在「记录」保存复习清单。'
    : '资料仅在此页打开。关闭后请重新选择原文件。'
  move(pack.questions.length ? 'question' : 'reading', !initial)
}

function paint() {
  const stats = counts(progress)
  const nav = byId('switch')
  const dashboard = byId('counts')
  const total = pack.questions.length
  nav.replaceChildren()
  dashboard.replaceChildren()
  main.replaceChildren()
  function link(id, label, number) {
    const b = button(label, () => move(id))
    if (number !== undefined) b.append(el('span', '', number))
    if (tab === id) b.setAttribute('aria-current', 'page')
    nav.append(b)
  }
  if (total) link('question', '练习', total)
  if (pack.materials.length) link('reading', '资料', pack.materials.length)
  if (total) {
    if (total > 1) {
      const pick = button('挑题', () => chooseQuestions(pack, progress, labels, restart))
      pick.id = 'choose-questions'
      pick.setAttribute('aria-haspopup', 'dialog')
      nav.append(pick)
    }
    link('history', '记录')
    const meter = el('progress')
    meter.max = total
    meter.value = stats.passed
    meter.setAttribute('aria-label', '独立完成')
    dashboard.append(spread(small('独立完成'), el('strong', '', stats.passed + ' / ' + total)), meter,
      spread(small('待复测'), el('b', '', stats.redo)), spread(small('未作答'), el('b', '', stats.remaining)))
  }
  dashboard.hidden = !total
  if (tab === 'reading') return showReading()
  if (tab === 'history' || progress.run.phase === 'done') return history(stats)
  practice()
}

function practice() {
  const run = progress.run
  const i = current(progress)
  const q = pack.questions[i]
  const number = run.position + 1 + ' / ' + run.list.length
  const header = spread(el('span', 'meta', (run.review ? '复测 · ' : '') + kinds[q.kind] + ' · ' + number))
  if (run.phase === 'answer' && q.hint && !run.hinted) {
    const hint = button('看提示', () => {
      run.hinted = true
      hint.remove()
      byId('tip').append(render(q.hint, 'note'), small('使用过提示的题会留在复测清单中。'))
    }, 'link')
    hint.prepend(icon('lamp'))
    header.append(hint)
  } else if (run.list.length !== pack.questions.length) header.append(small('原第 ' + (i + 1) + ' 题'))
  const track = el('ol', 'track')
  track.setAttribute('aria-hidden', 'true')
  if (run.list.length <= 44) {
    run.list.forEach((_, j) => track.append(el('li', j < run.position ? 'done' : j === run.position ? 'here' : '')))
  } else {
    const meter = el('progress')
    meter.value = run.position + 1
    meter.max = run.list.length
    track.append(meter)
  }
  main.append(header, track)
  if (q.context) main.append(render(q.context, 'context'))
  const { heading, stem } = questionParts(q.prompt)
  if (heading) main.append(small(heading))
  main.append(render(stem, '', 'h2'))
  if (run.phase === 'feedback') {
    main.append(...feedback(q, progress.results[i]))
    const last = run.position === run.list.length - 1
    const next = button(last ? '查看本轮结果' : '下一题', () => {
      advance(progress)
      draft = empty()
      move(last ? 'history' : 'question')
    }, 'primary', 'next')
    next.id = 'advance'
    const verdict = progress.results[i].outcome
    main.append(foot(small(verdict === 'unrated' ? '未自评会留在复测清单' : '本题已记录'), next))
    return
  }
  const tip = el('div')
  tip.id = 'tip'
  if (run.hinted) tip.append(render(q.hint, 'note'), small('使用过提示的题会留在复测清单中。'))
  const options = el('fieldset', q.kind === 'multiple' ? 'many' : '')
  options.setAttribute('aria-label', kinds[q.kind] + '选项')
  const input = el('textarea')
  input.id = 'answer'
  input.autocomplete = 'off'
  input.spellcheck = false
  input.rows = q.choices ? 2 : 4
  input.value = draft.text
  input.maxLength = LIMITS.response * 2
  const label = el('label', '', q.choices ? '我的思路（可选）' : '我的回答')
  label.htmlFor = input.id
  const counter = small('')
  const write = el('div', 'answer', spread(label, counter), input)
  const send = button('提交答案', () => check(false), 'primary', 'check')
  send.id = 'submit'
  const count = () => {
    const n = [...draft.text].length
    counter.textContent = n + ' / ' + LIMITS.response
    counter.classList.toggle('retry', n > LIMITS.response)
    send.disabled = n > LIMITS.response || (q.choices ? !draft.selected.length : !draft.text.trim())
  }
  const check = skip => {
    try {
      submit(progress, pack, skip ? { skip: true } : draft)
      draft = empty()
      move('question')
      const result = main.querySelector('.feedback')
      if (result?.getBoundingClientRect().top > innerHeight * .48) result.scrollIntoView({ block: 'start' })
    } catch (e) { notify(e.message) }
  }
  const pick = () => {
    options.replaceChildren()
    for (const [j, choice] of q.choices.entries()) {
      const select = el('input')
      select.type = q.kind === 'multiple' ? 'checkbox' : 'radio'
      select.name = 'option'
      select.checked = draft.selected.includes(j)
      select.onchange = () => {
        draft.selected = Array.from(options.querySelectorAll('input')).flatMap((v, k) => v.checked ? [k] : [])
        count()
      }
      options.append(el('label', 'option', select, el('span', 'glyph', letter(j)), render(stripLabel(choice, j) || choice)))
    }
    input.placeholder = '记下理由，方便核对'
  }
  if (q.recallFirst && !run.shown) {
    input.placeholder = '先想一想，再展开选项'
    options.append(button('显示选项', () => {
      run.shown = true
      pick()
      options.querySelector('input')?.focus({ preventScroll: true })
    }))
  } else if (q.choices) pick()
  else input.placeholder = '用自己的话回答'
  if (q.choices) main.append(options)
  if (q.after) main.append(render(q.after, 'small answer'))
  input.oninput = () => { draft.text = input.value; count() }
  input.onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      if (!send.disabled && !e.repeat) check(false)
    }
  }
  count()
  const skip = button('跳过本题', () => {
    if (!draft.text && !draft.selected.length) return check(true)
    sheet('跳过本题？', el('section', '', '跳过会丢弃这道题的草稿。之后仍能在「记录」里复测。'),
      foot(button('接着写', closeSheet), button('确认跳过', () => { closeSheet(); check(true) }, 'primary')))
  }, 'link')
  main.append(tip, write, foot(skip, send))
}

function feedback(q, r, active = true) {
  const skipped = r.judge === 'skip'
  const judged = r.outcome !== 'unrated'
  const name = (r.judge === 'self' ? '自评 · ' : '') + labels[r.outcome]
  const parts = [el('div', 'feedback' + (r.outcome === 'passed' ? '' : ' retry'), el('strong', '', name))]
  if (q.choices) {
    const list = el('ol', 'stack')
    list.setAttribute('aria-label', '选项与核对结果')
    for (const [i, choice] of q.choices.entries()) {
      const picked = r.selected.includes(i)
      const key = q.key?.includes(i)
      const tag = [picked && '已选', key && '参考'].filter(Boolean).join(' · ')
      list.append(el('li', 'option checked', el('span', 'glyph', letter(i)),
        el('div', '', render(stripLabel(choice, i) || choice),
          tag ? el('span', 'result' + (q.key && !key ? ' warn' : ''), tag) : null)))
    }
    parts.push(list)
  }
  if (q.after) parts.push(render(q.after, 'small answer'))
  if (r.text && !skipped) parts.push(el('section', '', el('h3', '', '我的作答'), render(r.text)))
  if (reference(q)) parts.push(el('section', '', el('h3', '', '参考答案'), render(reference(q))))
  if (active && !skipped && !q.key) {
    const grade = correct => {
      assess(progress, pack, correct)
      // Keep the explanation in view after the self-check.
      const y = window.scrollY
      paint()
      window.scrollTo(0, y)
      byId('advance').focus({ preventScroll: true })
    }
    const action = (title, correct) => {
      const b = button(title, () => grade(correct), judged && (r.outcome !== 'review') === correct ? 'primary' : '')
      b.setAttribute('aria-pressed', String(judged && (r.outcome !== 'review') === correct))
      return b
    }
    parts.push(el('div', 'stack',
      small(judged ? '已自评 · ' + labels[r.outcome] :
        q.solution ? '对照参考答案自评，理由也正确再标记掌握。' : '题单没有提供参考答案，请自行核对。'),
      row(action('需要再练', false), action('已经掌握', true))))
  }
  return parts
}
function restart(scope, review = false) {
  const start = () => {
    closeSheet()
    if (Array.isArray(scope)) startRound(progress, scope, review)
    else startOver(progress, scope)
    draft = empty()
    move('question')
  }
  if (draft.text || draft.selected.length || (progress.run.phase === 'answer' && progress.run.hinted)) {
    sheet('切换练习范围？', el('section', '', '未提交的草稿会丢失。已完成的题仍会保留最近一次结果。'),
      foot(button('取消', closeSheet), button('开始', start, 'primary')))
  } else start()
}
function history(stats) {
  const total = pack.questions.length
  const track = el('progress')
  track.max = total
  track.value = stats.passed
  track.setAttribute('aria-label', '独立完成')
  main.append(el('h2', '', progress.run.phase === 'done' ? '本轮完成' : '练习记录'),
    el('p', 'score', stats.passed, el('small', '', ' / ' + total + ' 题独立完成')), track,
    el('section', 'stack',
      small('待复测 ' + stats.redo + ' 题 · 未作答 ' + stats.remaining + ' 题'),
      small('复测包含需要再练、借助提示、跳过和待核对的题。每题以最新一次记录为准。')))
  const actions = row()
  if (progress.run.phase !== 'done') actions.append(button('继续练习', () => move('question'), 'primary'))
  else if (stats.remaining) actions.append(button('做剩余题', () => restart('remaining'), 'primary'))
  if (stats.redo) actions.append(button('复测 ' + stats.redo + ' 题', () => restart('review'),
    progress.run.phase === 'done' && !stats.remaining ? 'primary' : ''))
  if (!stats.remaining || progress.run.review) actions.append(button('从头再练', () => restart('all')))
  main.append(actions)
  if (tab === 'question') {
    main.append(button('查看逐题记录', () => move('history'), 'link', 'next'))
    return
  }
  const review = button('复制复习清单', () => showReview(review), 'link', 'copy')
  const recall = button('从清单选题', () => revisit(pack, digest, labels, restart), 'link')
  recall.id = 'review-open'
  main.append(el('section', 'stack', row(review, recall),
    small('关闭页面会清空作答。保存清单后，下次打开同一份题单就能按清单挑题。清单不含答案和草稿。'),
    el('h3', '', '逐题回看')))
  const list = el('ol', 'records')
  for (const [i, r] of progress.results.entries()) {
    const q = pack.questions[i]
    const label = labels[r?.outcome || 'remaining']
    const { heading, stem } = questionParts(q.prompt)
    const item = button('', () => sheet('第 ' + (i + 1) + ' 题 · ' + kinds[q.kind],
      q.context ? render(q.context, 'context') : null, heading ? small(heading) : null, render(stem, '', 'h2'),
      ...feedback(q, r, false), button('返回记录', closeSheet)))
    item.replaceChildren(el('span', 'small', i+1 + '.'), el('span', 'clip', stem), el('span', 'meta', label))
    item.disabled = !r
    list.append(el('li', '', item))
  }
  main.append(list)
}
async function showReview(btn) {
  const id = await digest
  if (!btn.isConnected) return
  const lines = ['LearnH · ' + pack.title]
  for (const [status, title] of Object.entries(labels)) {
    const indexes = progress.results.flatMap((r, i) => (r?.outcome ?? 'remaining') === status ? [i + 1] : [])
    if (indexes.length) lines.push(title + ' · ' + indexes.join('、'))
  }
  if (id) lines.push(reviewMarker(id, progress.results))
  const field = el('textarea')
  field.readOnly = true
  field.rows = 6
  field.setAttribute('aria-label', '复习清单')
  field.value = lines.join('\n')
  const copy = button('复制', async () => {
    const data = field.value
    try {
      await navigator.clipboard.writeText(data)
      if (field.isConnected && byId('sheet').open) copy.textContent = '已复制'
    } catch {
      field.focus()
      field.select()
      copy.textContent = '请手动复制上方文字'
    }
  }, 'primary')
  const guide = id ? '下次打开原题单，在「记录 → 从清单选题」中粘贴或读取 TXT。电脑上的「错题复测 → 从手机选题」和离线制题页也能使用。' :
    '当前浏览器无法生成题单匹配码。你仍可复制题号，手动找回要复测的题。'
  const save = button('保存 TXT', () => {
    saveList(field.value)
    save.textContent = '请检查下载'
  })
  save.id = 'review-save'
  sheet('复习清单', el('section', 'stack', small(guide), field), foot(button('完成', closeSheet), save, copy))
}
function showReading() {
  const select = el('select')
  select.setAttribute('aria-label', '选择资料')
  for (const { title } of pack.materials) select.append(el('option', '', title))
  select.selectedIndex = reading
  select.onchange = () => { reading = select.selectedIndex; move('reading') }
  const open = p => { progress.pages[reading] = p; closeSheet(); move('reading') }
  const page = progress.pages[reading]
  const text = pack.materials[reading].text
  const pages = readingPages(text)
  const find = button('目录与搜索', () => {
    const search = el('input')
    search.type = 'search'
    search.placeholder = '多个关键词用空格隔开，或输入 #3'
    search.maxLength = QUERY_LENGTH
    search.autocomplete = 'off'
    search.setAttribute('aria-label', '查找资料页')
    const results = el('div', 'stack reading')
    const reindex = () => {
      const { rows } = locate(text, search.value)
      results.replaceChildren()
      if (!rows.length) results.append(small('没有找到对应页面。请换一个关键词或页码。'))
      for (const { page: i, snippet } of rows) results.append(button('第 ' + (i + 1) + ' 页' + (snippet ? ' · ' + snippet : ''), () => open(i)))
    }
    search.oninput = reindex
    reindex()
    sheet('资料定位', search, results)
  }, 'link')
  const next = button('下一页', () => open(page + 1), 'primary', 'next')
  const prev = button('上一页', () => open(page - 1))
  prev.disabled = page === 0
  next.disabled = page === pages.length - 1
  main.append(select, spread(small('第 ' + (page + 1) + ' / ' + pages.length + ' 页'), find), render(pages[page], 'reading'),
    foot(prev, next.disabled && pack.questions.length ? button('返回练习', () => move('question'), 'primary') : next))
}

byId('open').onclick = () => byId('pick').click()
byId('pick').onchange = async e => {
  const file = e.target.files[0]
  e.target.value = ''
  if (!file || loading) return
  try {
    loading = byId('open').disabled = true
    if (file.size > LIMITS.bytes) throw new PackError('size')
    const next = readPack(new Uint8Array(await file.arrayBuffer()), file.name)
    if (JSON.stringify(next) === JSON.stringify(pack)) return notify('已打开相同题单，保留当前进度。')
    const replace = () => { closeSheet(); load(next) }
    if (draft?.text || draft?.selected.length || progress?.run?.hinted || progress?.results.some(Boolean) || progress?.pages.some(Boolean)) {
      sheet('打开其他文件？', el('section', 'stack', el('strong', '', next.title), small('当前作答和阅读位置会清空。需要带回电脑时，请先复制复习清单。')),
        foot(button('取消', closeSheet), button('打开', replace, 'primary')))
    } else replace()
  } catch (error) {
    sheet('无法打开', el('section', '', error instanceof PackError ? error.explain() : '请检查文件是否可读，再选择 JSON、Markdown 或 TXT。'),
      button('知道了', closeSheet))
  } finally { loading = byId('open').disabled = false }
}

try { load(normalizePack(JSON.parse(byId('payload').textContent)), true) }
catch {
  main.replaceChildren(el('h2', '', '题单未能载入'), small('请重新打开原文件，或在题单编辑器重新生成离线练习。'))
}
