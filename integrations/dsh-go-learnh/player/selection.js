import { FILTER_LIMIT, PICK_PAGE, changeSelection, orderSelection, selectQuestions } from '../lib/selection.js'
import { questionParts } from '../lib/heading.js'
import { button, el, sheet, small } from './presentation.js'

export function chooseQuestions(pack, progress, labels, begin, fromList = false) {
  const prompt = el('input')
  prompt.maxLength = FILTER_LIMIT
  prompt.type = 'search'
  prompt.placeholder = '题干关键词，或题号 #1,3-5'
  prompt.setAttribute('aria-label', '按题干或题单序号查找')
  const scopes = el('div', 'pick-scopes')
  const note = small(fromList
    ? '下方显示清单中的状态，已排除独立完成的题。筛选仅用于挑题，不会导入成绩。'
    : '更改筛选会全选匹配题。按题单顺序练，提交后只更新本题记录。')
  const status = small('')
  status.setAttribute('role', 'status')
  const all = button('全选', () => { changeSelection(pick, 'pickAll'); display() }, 'link')
  const none = button('清空', () => { changeSelection(pick, 'pickNone'); display() }, 'link')
  const list = el('ol', 'pick-list')
  list.setAttribute('aria-label', '匹配的题目')
  const previous = button('上一页', () => step('pickPrev'))
  const next = button('下一页', () => step('pickNext'))
  const paging = el('div', 'spread pick-pages', previous, small(''), next)
  const start = button('', () => {
    if (pick?.selected.size) begin(orderSelection(pick), pick.scope === 'review')
  }, 'primary')
  start.id = 'begin-pick'
  const hasRetry = progress.results.some(r => r && r.outcome !== 'passed')
  let pick, scope = fromList ? (hasRetry ? 'review' : 'remaining') : 'all'

  function update() {
    const n = pick?.selected.size ?? 0
    if (pick) status.textContent = pick.matches.length ? '已选 ' + n + ' / ' + pick.matches.length + ' 题' : '没有匹配题目'
    all.hidden = none.hidden = !pick?.matches.length
    all.disabled = n === pick?.matches.length
    none.disabled = !n
    start.disabled = n === 0
    start.textContent = n ? '练这 ' + n + ' 题' : '请先选题'
  }

  function display() {
    list.replaceChildren()
    paging.hidden = !pick || pick.matches.length <= PICK_PAGE
    if (pick) {
      const { matches, selected, offset } = pick
      for (const i of matches.slice(offset, offset + PICK_PAGE)) {
        const text = questionParts(pack.questions[i].prompt).stem
        const box = el('input')
        box.type = 'checkbox'
        box.checked = selected.has(i)
        box.onchange = () => { changeSelection(pick, 'toggleItem', i); update() }
        const label = labels[progress.results[i]?.outcome ?? 'remaining']
        list.append(el('li', '', el('label', '', box, el('span', 'clip', (i + 1) + '. ' + text), el('span', 'small', label))))
      }
      const stop = Math.min(offset + PICK_PAGE, matches.length)
      previous.disabled = !offset
      next.disabled = stop >= matches.length
      paging.children[1].textContent = (offset + 1) + '–' + stop + ' / ' + matches.length
    }
    update()
  }

  function step(op) {
    changeSelection(pick, op)
    display()
    list.querySelector('input')?.focus()
  }

  function filter() {
    try {
      pick = selectQuestions(pack, progress, prompt.value, scope)
      if (fromList && scope === 'all') {
        pick.matches = pick.matches.filter(i => progress.results[i]?.outcome !== 'passed')
        pick.selected = new Set(pick.matches)
      }
      prompt.removeAttribute('aria-invalid')
    } catch (error) {
      pick = null
      status.textContent = error.message
      prompt.setAttribute('aria-invalid', 'true')
    }
    display()
  }
  prompt.oninput = e => { if (!e.isComposing) filter() }
  prompt.oncompositionend = filter
  const filters = fromList ? { review: '待复测', remaining: '未作答', all: '两者' } :
    { all: '全部', remaining: '未作答', review: '待复测' }
  for (const [key, label] of Object.entries(filters)) {
    const b = button(label, () => {
      if (key === scope) return
      scope = key
      for (const child of scopes.children) child.setAttribute('aria-pressed', String(child === b))
      filter()
    })
    b.setAttribute('aria-pressed', String(key === scope))
    scopes.append(b)
  }
  filter()
  sheet(fromList ? '按清单挑题' : '挑题练习', el('div', 'pick-body', scopes, prompt, note, list),
    el('div', 'pick-foot', paging, el('div', 'spread', status, all, none), start))
}
