import { LIMITS, letter } from '../lib/pack.js'
import { paperQuestion } from './paper.js'

function control(label, tag, type) {
  const node = document.createElement(tag)
  node.setAttribute('aria-label', label)
  if (type) node.type = type
  return node
}

// One active paper at a time. Selection survives filtering and switching back.
// The editor remains untouched until the user explicitly accepts this preview.
export function paperPicker(papers, space, el, submit) {
  const selector = control('选择试卷', 'select')
  const filter = control('筛选题型', 'select')
  const all = control('全选本组', 'input', 'checkbox')
  const trust = control('按原卷答案核对', 'input', 'checkbox')
  const flagged = control('只看需核对', 'input', 'checkbox')
  const list = el('div', 'paperList')
  const count = el('div', 'muted')
  const feedback = el('div', 'error')
  const group = el('label', 'check', all, '全选本组')
  const attention = el('label', 'check', flagged, '只看需核对')
  const keepGroup = el('button', 'quiet', '只选本组')
  keepGroup.type = 'button'
  const total = papers.reduce((sum, paper) => sum + paper.entries.length, 0)
  const selections = papers.map(({ entries }) =>
    new Set(entries.length > space ? [] : entries.filter(row => !row.error)))
  const title = el('div', 'paperCounts', papers.length > 1 ? '共 ' + papers.length + ' 份试卷，' + total + ' 道题。只加入当前卷的勾选题。' : '点开题目，可预览选项并对照原文。')
  const controls = el('div', 'paperControls', selector, filter)
  const trustKeys = el('label', 'check', trust, '按原卷答案核对选择题')
  const trustInfo = el('div', 'muted', '未勾选时只保留参考答案。标有「需核对」的题始终由你自评。')
  const panel = el('div', 'paperPicker', title, controls, el('div', 'paperTools', group, keepGroup, attention),
    list, count, trustKeys, trustInfo, feedback)
  count.setAttribute('role', 'status')
  feedback.setAttribute('role', 'alert')
  let choices, visible, paper
  for (const [i, p] of papers.entries()) selector.add(new Option(p.title + ' · ' + p.entries.length + ' 题', String(i)))

  function summary() {
    const eligible = visible.filter(row => !row.error)
    const checked = eligible.filter(row => choices.has(row)).length
    const attention = paper.entries.filter(row => row.error || row.warnings.length).length
    const blocked = paper.entries.filter(row => row.error).length
    all.checked = eligible.length > 0 && checked === eligible.length
    all.indeterminate = checked > 0 && checked < eligible.length
    all.disabled = !eligible.length
    keepGroup.hidden = !filter.value && !flagged.checked
    keepGroup.disabled = !eligible.length || (all.checked && checked === choices.size)
    count.textContent = '本卷已选 ' + choices.size + ' / ' + paper.entries.length + ' 题' +
      (attention ? '　需核对 ' + attention + ' 题' : '') +
      (blocked ? '（其中 ' + blocked + ' 题无法加入）' : '') +
      (checked < choices.size ? '　含筛选外 ' + (choices.size - checked) + ' 题' : '')
    submit.disabled = !choices.size || choices.size > space
    submit.textContent = choices.size ? '加入 ' + choices.size + ' 题' : '加入题单'
    feedback.textContent = choices.size > space ? '当前题单还可放 ' + space + ' 题，请减少勾选。' : ''
  }

  function render() {
    list.replaceChildren()
    visible = paper.entries.filter(entry => (!filter.value || (entry.section || '未分组') === filter.value) &&
      (!flagged.checked || entry.error || entry.warnings.length))
    for (const row of visible) {
      const check = control('选择第 ' + row.number + ' 题', 'input', 'checkbox')
      check.checked = choices.has(row)
      check.disabled = !!row.error
      check.onchange = () => {
        if (check.checked) choices.add(row)
        else choices.delete(row)
        summary()
      }
      const notes = row.error || row.warnings.join('，')
      const label = el('summary', '', el('span', '', (row.item?.prompt || row.raw).replace(/\s+/g, ' ').slice(0, 86)))
      // Only text nodes. Even the original Word content may contain markup.
      const body = el('details', '', label)
      const q = row.item
      if (q) {
        const display = [q.context, q.prompt, ...(q.choices || []).map((c, i) => letter(i) + '. ' + c),
          q.after, q.hint, q.key && '原卷答案 ' + q.key.map(letter).join('、'), q.solution]
        body.append(el('div', 'paperPreview', display.filter(Boolean).join('\n')))
      }
      body.append(el('details', 'original', el('summary', '', '对照原文'), el('div', 'paperPreview', row.raw)))
      const content = el('div', '', body)
      if (notes) content.append(el('div', 'paperIssue', row.error ? '无法加入 · ' + notes : '需核对 · ' + notes))
      list.append(el('div', 'paperEntry', check, content))
    }
    if (!visible.length) list.append(el('p', 'muted', '本组没有需要核对的题目。'))
    list.scrollTop = 0
    summary()
  }
  function changePaper() {
    paper = papers[selector.selectedIndex]
    choices = selections[selector.selectedIndex]
    filter.replaceChildren(new Option('全部题型', ''))
    for (const name of new Set(paper.entries.map(row => row.section || '未分组'))) filter.add(new Option(name, name))
    filter.disabled = filter.options.length < 3
    trust.checked = false
    trust.disabled = !paper.entries.some(row => row.item?.key && !row.warnings.length)
    flagged.checked = false
    render()
  }
  all.onchange = () => {
    for (const row of visible) {
      if (all.checked && !row.error) choices.add(row)
      else choices.delete(row)
    }
    for (const [i, check] of list.querySelectorAll('input').entries()) check.checked = choices.has(visible[i])
    summary()
  }
  filter.onchange = render
  flagged.onchange = render
  keepGroup.onclick = () => {
    choices.clear()
    all.checked = true
    all.onchange()
  }
  selector.onchange = changePaper
  changePaper()
  return {
    panel, feedback,
    selection: () => ({
      title: paper.title,
      items: paper.entries.filter(row => choices.has(row)).map(row => paperQuestion(row, trust.checked)),
    }),
  }
}
