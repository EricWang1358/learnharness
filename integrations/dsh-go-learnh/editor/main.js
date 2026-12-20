import { FORMAT, VERSION, LIMITS, PackError, byteLength, letter, normalizePack, optionText, readingPages } from '../lib/pack.js'
import { readPortableFile } from './portable.js'
import { reviewLine } from './review-file.js'
import { reviewPicker } from './review-field.js'
import { sample } from '../lib/sample.js'
import { readReview, subset } from '../lib/review.js'
import { parseBatch, stripLabel } from './import.js'
import { paperText } from './paper-file.js'
import { parsePapers, paperQuestion } from './paper.js'
import { paperPicker } from './paper-picker.js'
import { offlineDocument } from '../player/document.js'

const $ = id => document.getElementById(id)
const edit = $('edit')
const phone = $('phone')
const kinds = { single: '单选', multiple: '多选', bank: '选词填空', write: '简答' }
const blank = () => ({ format: FORMAT, version: VERSION, title: '我的复习题单', questions: [], materials: [] })
const pretty = n => (n / 1024).toFixed(1) + ' KiB'
const button = (label, icon, click, cls) => {
  const btn = el('button', cls)
  btn.type = 'button'
  if (icon) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('class', 'icon')
    svg.setAttribute('aria-hidden', 'true')
    const use = document.createElementNS(svg.namespaceURI, 'use')
    use.setAttribute('href', '#i-' + icon)
    svg.append(use)
    btn.append(svg)
  }
  if (cls?.includes('square')) { btn.title = label; btn.setAttribute('aria-label', label) } else btn.append(label)
  btn.addEventListener('click', click)
  return btn
}
const el = (tag, cls, ...nodes) => {
  const element = document.createElement(tag)
  if (cls) element.className = cls
  element.append(...nodes.filter(x => x !== null && x !== undefined && x !== false))
  return element
}
const btn = (label, action) => button(label, null, action)
const primary = (label, action) => button(label, null, action, 'primary')
const quiet = (label, action) => button(label, null, action, 'quiet')
const key = (label, icon, action) => button(label, icon, action, 'square quiet')
const para = text => el('p', '', text)
const heading = text => el('h3', '', text)
const msg = e => e instanceof PackError ? e.explain() : e.message || '请检查文件格式后重试。'
const close = () => $('dialog').close()
function dialog(title, content, buttons = [primary('知道了', close)]) {
  $('dialogTitle').textContent = title
  $('dialogbody').replaceChildren(...content)
  $('actions').replaceChildren(...buttons)
  if (!$('dialog').open) $('dialog').showModal()
}
function confirmAction(title, body, label, accept) {
  dialog(title, [para(body)], [btn('取消', close), primary(label, () => { close(); accept() })])
}
let timer
function notify(text) {
  clearTimeout(timer)
  $('notice').textContent = text
  $('notice').hidden = false
  timer = setTimeout(() => { $('notice').hidden = true }, 3600)
}

let pack
let mode = 'questions'
let index = 0
let modified = false
let preview = {}
const current = () => pack[mode][index]
const summary = item => (item.title ?? item.prompt).replace(/\s+/g, ' ').trim().slice(0, 96) || '尚未填写'
const isQuestion = () => mode === 'questions'
function refreshStatus() {
  $('size').textContent = [modified ? '修改未保存' : '离线编辑', pretty(byteLength(JSON.stringify(pack))) + ' / 1 MiB'].join('  ·  ')
  document.title = (modified ? '* ' : '') + (pack.title || '未命名题单') + ' · LearnH'
}
function modifiedField(refresh = true) {
  modified = true
  refreshStatus()
  if (refresh) {
    const target = document.querySelector('nav [aria-current=true] span:last-child')
    if (target && current()) target.textContent = summary(current())
    preview = {}
    showPreview()
  }
}
function showList(group, target) {
  $(group).textContent = (group === 'questions' ? '练习题 ' : '阅读资料 ') + pack[group].length
  const rows = pack[group].map((item, i) => {
    const row = btn('', () => choose(group, i, true))
    row.setAttribute('aria-current', String(mode === group && index === i))
    row.append(el('span', 'number', String(i + 1).padStart(2, '0')), el('span', '', summary(item)))
    return row
  })
  $(target).replaceChildren(...rows)
}

function choose(group, i, scroll = false) {
  mode = group
  index = i
  preview = {}
  if (!current()) {
    mode = pack.questions.length ? 'questions' : 'materials'
    index = 0
  }
  showList('questions', 'qList')
  showList('materials', 'mList')
  edit.scrollTop = 0
  phone.parentElement.scrollTop = 0
  showEditor()
  showPreview()
  refreshStatus()
  if (scroll) {
    const active = document.querySelector('nav [aria-current=true]')
    active?.scrollIntoView({ block: 'nearest' })
    edit.focus({ preventScroll: true })
    if (matchMedia('(max-width: 960px)').matches) edit.scrollIntoView({ block: 'start' })
  }
}

function load(packValue, dirty = false) {
  pack = structuredClone(packValue)
  modified = dirty
  $('deck').value = pack.title
  choose('questions', 0)
}
function replace(title, go) {
  if (!modified) { go(); return }
  confirmAction(title, '当前题单有未保存的修改。继续会舍弃它们。可以先取消，再保存题单。', '舍弃并继续', go)
}

function addItems(group, items) {
  if (pack[group].length + items.length > LIMITS[group]) {
    dialog('超出题单容量', [para('每份最多 200 道练习题和 12 份阅读资料。可以新建下一份题单。')])
    return
  }
  const from = pack[group].length
  pack[group].push(...items)
  modified = true
  choose(group, from, true)
}
function newQuestion() {
  addItems('questions', [{ prompt: '', kind: 'write' }])
  $('prompt')?.focus()
}
function newReading() {
  addItems('materials', [{ title: '', text: '' }])
  $('materialTitle')?.focus()
}
function move(by) {
  const dest = index + by
  if (dest < 0 || dest >= pack[mode].length) return
  const [item] = pack[mode].splice(index, 1)
  pack[mode].splice(dest, 0, item)
  modified = true
  choose(mode, dest, true)
}
function duplicate() {
  if (pack[mode].length >= LIMITS[mode]) { notify('已达本题单上限。'); return }
  pack[mode].splice(index + 1, 0, structuredClone(current()))
  modified = true
  choose(mode, index + 1, true)
}
function remove() {
  confirmAction(isQuestion() ? '删除这道题？' : '删除这份资料？', summary(current()), '删除', () => {
    pack[mode].splice(index, 1)
    modified = true
    choose(mode, Math.max(0, Math.min(index, pack[mode].length - 1)))
  })
}

function field(label, id, value, update, placeholder, single = false) {
  const input = el(single ? 'input' : 'textarea')
  input.id = id
  input.value = value ?? ''
  input.placeholder = placeholder || ''
  if (single) input.maxLength = LIMITS.title
  input.setAttribute('aria-label', label)
  input.addEventListener('input', () => { update(input.value); modifiedField() })
  return el('label', 'field', el('span', '', label), input)
}
function optional(q, label, name, placeholder) {
  return field(label, name, q[name], value => {
    if (value.trim()) q[name] = value
    else delete q[name]
  }, placeholder)
}
function showEditor() {
  edit.replaceChildren()
  const item = current()
  if (!item) {
    const start = (label, detail, icon, action) => {
      const entry = button('', icon, action, 'startOption')
      entry.append(el('span', '', el('strong', '', label), el('span', 'muted', detail)))
      return entry
    }
    edit.append(
      el('div', 'startGuide',
        el('h1', '', '准备手机练习'),
        para('选一个起点。题目和讲义可以放在同一份题单里。'),
        start('从试卷选题', '读取纯文字 Word、TXT 或 Markdown，按卷和题型勾选。', 'page', () => $('paperFile').click()),
        start('打开已有题单', '用 JSON 题单或离线练习网页继续编辑，或按手机记录挑出要复习的题。', 'open', () => $('packFile').click()),
        start('添加阅读资料', '导入文字讲义，手机上可以翻页、查找和继续阅读。', 'book', () => $('readings').click()),
        el('div', 'tools emptyActions', button('写一道题', 'plus', newQuestion, 'primary'),
          button('批量粘贴', 'paste', batch), quiet('输入资料', newReading)),
        el('p', 'muted', '在本机编辑，不自动上传。离开前记得保存。')),
    )
    return
  }
  const up = key('上移', 'up', () => move(-1))
  const down = key('下移', 'down', () => move(1))
  up.disabled = index === 0
  down.disabled = index === pack[mode].length - 1
  edit.append(el('div', 'editTop', el('h1', '', isQuestion() ? '第 ' + (index + 1) + ' 题' : '阅读资料 ' + (index + 1)),
    el('div', 'tools', up, down, key('复制为新条目', 'copy', duplicate), key('删除', 'trash', remove))))
  if (!isQuestion()) {
    edit.append(field('资料标题', 'materialTitle', item.title, v => { item.title = v }, '例如：第三章笔记', true),
      field('资料正文', 'materialText', item.text, v => { item.text = v }, '粘贴 Markdown 或纯文本。长段落会自动分页。'))
    return
  }

  const q = item
  const types = el('div', 'segments')
  types.setAttribute('role', 'group')
  types.setAttribute('aria-label', '题型')
  for (const [type, label] of Object.entries(kinds)) {
    const option = btn(label, () => {
      if (type === q.kind) return
      const change = () => {
        q.kind = type
        if (type === 'write') { delete q.choices; delete q.key }
        else q.choices ??= ['', '']
        if (type !== 'multiple' && q.key?.length > 1) delete q.key
        if (type !== 'single') delete q.recallFirst
        modifiedField()
        showEditor()
      }
      if (type === 'write' && q.choices?.some(x => x.trim())) {
        confirmAction('改成简答题？', '将移除现有选项和标准答案标记。题干、提示和文字解析会保留。', '改成简答题', change)
      } else if (type !== 'multiple' && q.key?.length > 1) {
        confirmAction('清除多选答案？', '改成单项题型后，请重新选择正确项。', '继续', change)
      } else change()
    })
    option.dataset.kind = type
    option.setAttribute('aria-pressed', String(type === q.kind))
    types.append(option)
  }
  edit.append(types)
  if (q.context) edit.append(optional(q, '题目背景', 'context', '与本题相关的原文或条件'))
  edit.append(field('题干', 'prompt', q.prompt, value => { q.prompt = value }, '输入题目。代码和换行会保留。'))
  if (q.choices) edit.append(choiceEditor(q))
  if (q.kind === 'single') {
    const recall = el('input')
    recall.type = 'checkbox'
    recall.checked = !!q.recallFirst
    recall.id = 'recall'
    recall.onchange = () => { if (recall.checked) q.recallFirst = true; else delete q.recallFirst; modifiedField() }
    edit.append(el('label', 'check', recall, '先思考再看选项'))
  }
  const more = el('details', '', el('summary', '', '参考答案、提示与补充说明'))
  more.open = q.kind === 'write' || !!q.solution || !!q.hint || !!q.after
  more.append(optional(q, '参考答案与解析', 'solution', '提交后才显示，可留空。'),
    optional(q, '提示', 'hint', '指出关键步骤，保留推理空间。'),
    optional(q, '作答要求', 'after', '例如：选出答案，并说明理由。'))
  if (!q.context) more.append(optional(q, '题目背景', 'context', '与本题相关的原文或条件'))
  edit.append(more)
}

function choiceEditor(q) {
  const pane = el('div')
  const multi = q.kind === 'multiple'
  const reset = quiet('清除标记', () => { delete q.key; modifiedField(); showEditor() })
  reset.disabled = !q.key
  pane.append(el('div', 'choiceHead',
    el('div', '', el('h2', '', q.kind === 'bank' ? '候选词' : '选项'),
      el('div', 'muted', multi ? '勾选所有正确项。留空时由自己核对。' : '点左侧圆圈标记正确项，留空可自评。')), reset))
  function row(i) {
    const input = el('input')
    input.type = multi ? 'checkbox' : 'radio'
    input.name = 'key'
    input.checked = q.key?.includes(i) ?? false
    input.setAttribute('aria-label', '标记 ' + letter(i) + ' 为正确选项')
    input.onchange = () => {
      const next = multi ? new Set(q.key) : new Set()
      if (input.checked) next.add(i); else next.delete(i)
      if (next.size) q.key = [...next].sort((a, b) => a - b); else delete q.key
      reset.disabled = !q.key
      modifiedField()
    }
    const value = el('textarea')
    value.rows = 1
    value.value = stripLabel(q.choices[i], i)
    value.setAttribute('aria-label', '选项 ' + letter(i))
    value.placeholder = '输入选项'
    value.oninput = () => { q.choices[i] = value.value; modifiedField() }
    const cut = key('删除选项 ' + letter(i), 'x', () => {
      const erase = () => {
        // Reletter explicitly when a deletion changes positions. Untouched
        // question packs otherwise keep their original authored labels.
        q.choices = q.choices.map(stripLabel)
        q.choices.splice(i, 1)
        const remain = q.key?.filter(k => k !== i).map(k => k > i ? k - 1 : k)
        if (remain?.length) q.key = remain
        else delete q.key
        modifiedField()
        showEditor()
      }
      if (value.value.trim()) confirmAction('删除选项 ' + letter(i) + '？', '后续选项将重新编号，请核对解析中的字母。', '删除', erase)
      else erase()
    })
    cut.disabled = q.choices.length <= 2
    return el('div', 'choiceRow', el('label', '', input, letter(i)), value, cut)
  }
  q.choices.forEach((_, i) => pane.append(row(i)))
  const add = button('添加选项', 'plus', () => {
    q.choices.push('')
    modifiedField()
    showEditor()
    document.querySelector('.choiceRow:last-of-type textarea')?.focus()
  })
  add.disabled = q.choices.length >= LIMITS.choices
  pane.append(add)
  return pane
}

function showPreview() {
  phone.replaceChildren()
  const item = current()
  if (!item) {
    const demo = btn('载入示例', () => replace('载入示例？', () => load(sample)))
    demo.id = 'loadSample'
    phone.append(el('h2', '', '示例 · 5 道题和 1 份讲义'), el('p', 'question', sample.title),
      para('从一次请求超时开始，看看怎样避免重复扣费。'), demo)
    return
  }
  if (!isQuestion()) {
    const pages = readingPages(item.text)
    const n = Math.min(preview.page ?? 0, pages.length - 1)
    phone.append(el('h2', '', item.title || '阅读资料'), el('p', 'muted', '第 ' + (n + 1) + ' / ' + pages.length + ' 页'), para(pages[n]))
    if (n > 0) phone.append(btn('上一页', () => { preview.page = n - 1; showPreview() }))
    if (n < pages.length - 1) phone.append(primary('下一页', () => { preview.page = n + 1; showPreview() }))
    return
  }
  const q = item
  const progress = el('progress')
  progress.max = pack.questions.length
  progress.value = index + 1
  phone.append(el('h2', '', kinds[q.kind] + ' · ' + (index + 1) + ' / ' + pack.questions.length), progress)
  if (q.context) phone.append(para(q.context))
  phone.append(el('p', 'question', q.prompt || '这里会显示你的题干。'))
  if (q.recallFirst && !preview.shown) {
    phone.append(el('p', 'muted', '先在心里答一遍，再展开选项。'), primary('查看选项', () => { preview.shown = true; showPreview() }))
    return
  }
  const selected = preview.selected ??= new Set()
  const options = []
  const verify = primary('提交作答', () => {
    preview.finished = true
    showPreview()
    phone.querySelector('.feedback')?.scrollIntoView({ block: 'nearest' })
  })
  if (q.choices) q.choices.forEach((choice, i) => {
    const pick = button(optionText(choice || '…', i), null, () => {
      if (q.kind !== 'multiple') selected.clear()
      if (selected.has(i)) selected.delete(i)
      else selected.add(i)
      options.forEach((opt, j) => opt.setAttribute('aria-pressed', String(selected.has(j))))
      verify.disabled = !selected.size
    }, 'option')
    pick.setAttribute('aria-pressed', String(selected.has(i)))
    pick.disabled = !!preview.finished
    options.push(pick)
    phone.append(pick)
  })
  if (q.after) phone.append(para(q.after))
  if (!q.choices) {
    const response = el('textarea')
    response.placeholder = '试着回答…'
    response.setAttribute('aria-label', '试答')
    response.value = preview.text ?? ''
    response.readOnly = !!preview.finished
    response.oninput = () => { preview.text = response.value; verify.disabled = !response.value.trim() }
    phone.append(response)
  }
  if (!preview.finished) {
    verify.disabled = !selected.size && !preview.text?.trim()
    if (q.hint) phone.append(preview.hint ? para(q.hint) : quiet('看提示', () => { preview.hint = true; showPreview() }))
    phone.append(verify)
  } else {
    const right = q.key?.length === selected.size && q.key.every(k => selected.has(k))
    const label = q.key ? !right ? '需要再练' : preview.hint ? '借助提示完成' : '独立通过' : '对照参考答案自评'
    const answer = [q.key?.map(letter).join('、'), q.solution].filter(Boolean).join('\n') || '这题没有参考解答。'
    phone.append(el('p', 'feedback', label + '\n' + answer), quiet('再试一次', () => { preview = {}; showPreview() }))
  }
}

function save(offline = false) {
  let file
  try {
    file = normalizePack(pack)
  } catch (error) {
    if (error instanceof PackError && error.index !== undefined) {
      const group = ['reading', 'title'].includes(error.code) ? 'materials' : 'questions'
      if (pack[group][error.index]) choose(group, error.index, true)
    }
    dialog('请先检查题单', [para(msg(error))], [primary('回去修改', close)])
    return
  }
  if (offline) {
    dialog('导出离线练习页', [
      para('这个 HTML 文件包含原题、资料和题单中的参考答案。对方用浏览器打开就能练习。'),
      para('离线网页也可以重新打开编辑。如需在 DSH Go 里使用，请再保存一份 JSON 题单。'),
    ], [quiet('取消', close), primary('导出 HTML', () => { close(); download(file, true) })])
    return
  }
  download(file)
  modified = false
  refreshStatus()
}

function download(file, offline = false) {
  const stem = file.title.replace(/[^\p{L}\p{N}\p{M} _.-]+/gu, ' ').trim().replace(/\s+/g, '-')
  const link = el('a')
  link.download = 'LearnH-' + ([...stem].slice(0, 46).join('').replace(/[.-]+$/u, '') || 'study') + (offline ? '.html' : '.json')
  const content = offline ? offlineDocument(__PRACTICE_DOCUMENT__, file) : JSON.stringify(file)
  link.href = URL.createObjectURL(new Blob([content], { type: offline ? 'text/html;charset=utf-8' : 'application/json' }))
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(link.href), 3500)
  notify('已请求下载 ' + link.download + '。关闭页面前请确认文件已保存。')
}

function review() {
  const input = el('textarea')
  input.id = 'reviewText'
  input.setAttribute('aria-label', '粘贴复习清单')
  input.placeholder = '在这里粘贴完整清单，包含最后一行 LearnH-1…'
  input.maxLength = 12000
  const info = el('div')
  const status = el('p', 'error')
  status.setAttribute('role', 'alert')
  const labels = {
    review: '需要再练', helped: '借助提示', unrated: '待核对', skipped: '已跳过', remaining: '未做',
  }
  let original
  let records
  const selected = new Set()
  const create = primary('另存复测题单', () => {
    try {
      const retry = subset(original, records, selected)
      close()
      download(retry)
    } catch (error) { status.textContent = msg(error) }
  })
  function count() {
    const n = records.filter(v => selected.has(v)).length
    create.disabled = !n
    create.textContent = n ? '另存 ' + n + ' 道题' : '另存复测题单'
  }
  const inspect = btn('核对清单', async () => {
    status.textContent = ''
    info.replaceChildren()
    inspect.disabled = true
    const snapshot = input.value
    try {
      original = normalizePack(pack)
      if (!crypto.subtle) throw new Error('请用本机新版 Chrome 或 Edge 打开此页。')
      const bytes = new TextEncoder().encode(JSON.stringify(original))
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
      if (input.value !== snapshot) return
      const digest = Array.from(hash, b => b.toString(16).padStart(2, '0')).join('')
      records = readReview(reviewLine(snapshot), digest, original.questions.length)
      selected.clear()
      info.append(heading('已核对「' + original.title + '」'))
      for (const [key, label] of Object.entries(labels)) {
        const n = records.filter(v => v === key).length
        if (!n) continue
        const box = el('input')
        box.type = 'checkbox'
        box.checked = key !== 'remaining'
        if (box.checked) selected.add(key)
        box.onchange = () => { if (box.checked) selected.add(key); else selected.delete(key); count() }
        info.append(el('label', 'check', box, label + '　' + n + ' 题'))
      }
      info.append(para(records.every(v => v === 'passed') ? '全部独立通过，没有需要复测的题。' : '按原顺序另存题目和阅读资料。原题单及电脑课程保持不变。'))
      count()
    } catch (error) { status.textContent = msg(error) }
    finally { inspect.disabled = false }
  })
  create.disabled = true
  input.oninput = () => {
    info.replaceChildren()
    status.textContent = ''
    create.disabled = true
    create.textContent = '另存复测题单'
  }
  dialog('按手机复习清单筛题', [
    para('请先打开当时的题单。粘贴「查看练习记录」里复制的清单，或读取离线练习页保存的 TXT。'),
    input, ...reviewPicker(input, status, inspect, quiet), status, info,
  ], [btn('取消', close), inspect, create])
  input.focus()
}

async function open(file) {
  if (!file) return
  try {
    if (!/\.(json|html)$/i.test(file.name)) throw new Error('请选择 JSON 题单或离线练习网页。Word、Markdown 和 TXT 请从「导入试卷」或「阅读资料」导入。')
    const next = await readPortableFile(file)
    replace('打开新的题单？', () => { load(next); notify('已打开「' + next.title + '」') })
  } catch (error) { dialog('未能打开题单', [para(msg(error))]) }
}

async function openPaper(file) {
  if (!file) return
  const room = LIMITS.questions - pack.questions.length
  if (!room) {
    dialog('当前题单已满', [para('每份最多 200 题。请先保存当前题单，再新建一份。')])
    return
  }
  const loading = para('正在本机读取试卷…')
  dialog('导入试卷', [loading], [btn('取消', close)])
  const currentFile = () => $('dialog').open && loading.isConnected
  try {
    const contents = await paperText(file)
    if (!currentFile()) return
    const papers = parsePapers(contents, file.name.replace(/\.[^.]+$/, ''))
    const add = primary('加入题单', () => {
      try {
        const { title, items } = review.selection()
        normalizePack({ ...blank(), questions: items })
        const nextTitle = !pack.questions.length && !pack.materials.length && pack.title === blank().title &&
          title.trim() && title.length <= LIMITS.title ? title : pack.title
        if (byteLength(JSON.stringify({ ...pack, title: nextTitle, questions: [...pack.questions, ...items] })) > LIMITS.bytes) {
          throw new Error('加入后题单超过 1 MiB。请减少勾选或另建题单。')
        }
        close()
        $('deck').value = pack.title = nextTitle
        addItems('questions', items)
        notify('已按原卷顺序加入 ' + items.length + ' 题。请核对题干和答案后保存。')
      } catch (error) { review.feedback.textContent = msg(error) }
    })
    const review = paperPicker(papers, room, el, add)
    dialog('导入试卷', [review.panel], [btn('取消', close), add])
    $('dialogbody').scrollTop = 0
    review.panel.querySelector('select').focus({ preventScroll: true })
  } catch (error) {
    if (currentFile()) dialog('未导入试卷', [para(msg(error)), para('当前题单没有改动。')])
  }
}

async function addReadings(files) {
  if (!files.length) return
  const loading = para('正在本机读取资料…')
  dialog('导入阅读资料', [loading], [btn('取消', close)])
  const currentFiles = () => $('dialog').open && loading.isConnected
  try {
    if (files.length + pack.materials.length > LIMITS.materials) throw new Error('每份题单最多放 12 份阅读资料。')
    const next = []
    let size = byteLength(JSON.stringify(pack))
    for (const file of files) {
      if (!/\.(docx|md|markdown|txt)$/i.test(file.name)) throw new Error('请选择纯文字 Word、Markdown 或 TXT。PDF 请先转成 Markdown。')
      const text = await paperText(file)
      if (!currentFiles()) return
      const title = file.name.replace(/\.[^.]+$/, '').trim() || 'LearnH'
      const [item] = normalizePack({ ...blank(), materials: [{ title, text }] }).materials
      size += byteLength(JSON.stringify(item)) + (pack.materials.length + next.length ? 1 : 0)
      if (size > LIMITS.bytes) throw new Error('添加后题单会超过 1 MiB。请另起一份题单。')
      next.push(item)
    }
    close()
    addItems('materials', next)
  } catch (error) { if (currentFiles()) dialog('未能导入资料', [para(msg(error))]) }
}

const example = [
  '两次重试如何避免重复扣款？',
  'A. 每次都改请求编号',
  'B. 复用同一幂等键',
  '答案：B',
  '提示：想一想服务端要识别什么。',
  '解析：同一业务操作的请求编号保持不变。',
  '---',
  '为什么不能只根据网络超时就判定支付失败？',
  '参考答案：服务端可能已处理，回复却在途中丢失。',
].join('\n')

function batch() {
  const input = el('textarea')
  input.id = 'pasted'
  input.setAttribute('aria-label', '粘贴原题')
  input.placeholder = example
  input.maxLength = 200001
  const status = el('p', 'error')
  status.setAttribute('role', 'alert')
  const previewArea = el('div')
  const append = primary('加入题单', () => {
    try {
      const items = parseBatch(input.value)
      normalizePack({ ...blank(), questions: items })
      if (items.length + pack.questions.length > LIMITS.questions) throw new Error('加入后题目超过 200 道。请另建一份题单。')
      if (byteLength(JSON.stringify({ ...pack, questions: [...pack.questions, ...items] })) > LIMITS.bytes) throw new Error('加入后题单超过 1 MiB。请另建一份题单。')
      close()
      addItems('questions', items)
      notify('已加入 ' + items.length + ' 道题。请核对选项和参考答案。')
    } catch (error) { status.textContent = msg(error) }
  })
  append.disabled = true
  function clear() {
    status.textContent = ''
    previewArea.replaceChildren()
    append.disabled = true
  }
  const previewBtn = btn('预览识别结果', () => {
    clear()
    try {
      const items = parseBatch(input.value)
      normalizePack({ ...blank(), questions: items })
      const list = el('ol')
      for (const item of items) {
        const key = item.key ? '答案 ' + item.key.map(letter).join('、') : item.solution ? '附文字参考' : '无参考'
        list.append(el('li', '', kinds[item.kind] + ' · ' + key + ' · ' + summary(item)))
      }
      previewArea.append(heading('识别到 ' + items.length + ' 道题'), list)
      append.disabled = false
      previewArea.scrollIntoView({ block: 'nearest' })
    } catch (error) { status.textContent = msg(error) }
  })
  input.oninput = clear
  dialog('批量粘贴原题', [
    para('每题之间用单独一行 --- 分隔。选项从 A 开始，每项一行。多选题请在题干注明「多选」。'),
    para('答案、提示、解析可另起一行。只有明确的选项编号或候选词会用于自动核对。'),
    input, quiet('填入示例', () => { input.value = example; clear(); input.focus() }), status, previewArea,
  ], [btn('取消', close), previewBtn, append])
  input.focus()
}

$('new').onclick = () => replace('新建题单？', () => { load(blank()); $('deck').focus(); $('deck').select() })
$('addQ').onclick = newQuestion
$('addM').onclick = newReading
$('deck').oninput = e => { pack.title = e.target.value; modifiedField(false) }
$('close').onclick = close
$('save').onclick = () => save()
$('practice').onclick = () => save(true)
$('open').onclick = () => $('packFile').click()
$('importPaper').onclick = () => $('paperFile').click()
$('paperFile').onchange = e => { void openPaper(e.target.files[0]); e.target.value = '' }
$('chooseReading').onclick = () => $('readings').click()
$('batch').onclick = batch
$('review').onclick = review
$('packFile').onchange = e => { void open(e.target.files[0]); e.target.value = '' }
$('readings').onchange = e => { void addReadings([...e.target.files]); e.target.value = '' }
$('help').onclick = () => dialog('用 LearnH 在手机上复习', [
  heading('准备题单'),
  para('「导入试卷」在本机读取纯文字 Word、TXT 或 Markdown。请让每道题从「1、」或「第 1 题」开始，答案写在本题下方，另起一行。多套卷可按试卷号拆开。导入前可预览和勾选，带图和表格的文档请先整理成文字。'),
  para('新建题单，逐题添加，或点「批量粘贴」导入原题。也可以打开 DSH 学习版从错题复测导出的 JSON。点击选项左边的标记来指定标准答案。'),
  para('只有题干就能作答的单选题，可勾选「先思考再看选项」。简答题提交后可看参考答案、自己核对，或在手机上请 AI 讲解。'),
  heading('添加资料'),
  para('可导入纯文字 Word（.docx）、Markdown 和 TXT，保留文字与段落。每份题单最多放 12 份资料、200 道题，总计 1 MiB。大 PDF 可先用 MinerU 等工具转成 Markdown，再选取相关章节。敏感资料建议在本机处理。'),
  heading('保存并传到手机'),
  para('按 Ctrl + S 或点击「保存题单」，确认浏览器已下载 JSON 文件。请把文件传到自己的手机。编辑内容只在当前页保存，不会自动上传或覆盖原文件。'),
  para('在 DSH-go 的 Android 本机引擎，从设置的插件页选择本地导入，安装 dsh-go-learnh 插件包。然后从 LearnH 随身练习面板导入题单。'),
  para('这里的预览用于核对题目，试答不计入复测记录。手机端外观跟随 DSH-go。'),
])
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
    e.preventDefault()
    if (!$('dialog').open && !e.repeat) save()
  }
})
window.addEventListener('beforeunload', e => {
  if (modified) { e.preventDefault(); e.returnValue = true }
})
load(blank())
