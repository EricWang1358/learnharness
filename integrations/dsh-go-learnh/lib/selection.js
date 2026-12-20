import { stale, StudyError } from './practice.js'

export const FILTER_LIMIT = 64
export const PICK_PAGE = 6

function numbers(query, total) {
  // "#1,3-5" uses the pack's one-based positions, never an ID from a course.
  const result = new Set()
  const invalid = () => new StudyError('请输入 1–' + total + ' 的题号，如 #1,3-5。', 'Use # and numbers in 1–' + total + '.')
  for (const part of query.slice(1).split(/[,、]/u)) {
    const span = /^\s*#?(\d{1,3})(?:\s*[-–—~至]\s*#?(\d{1,3}))?\s*$/u.exec(part)
    if (!span) throw invalid()
    const from = Number(span[1]), to = Number(span[2] ?? span[1])
    if (!from || to < from || to > total) throw invalid()
    for (let n = from; n <= to; n++) result.add(n - 1)
  }
  return result
}

const fold = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()

// This picker is deliberately local. Do not search a solution, hint, learner
// response or AI feedback: a hit would disclose an answer before practice.
export function selectQuestions(pack, progress, input = '', scope = 'all') {
  if (!['all', 'review', 'remaining'].includes(scope) ||
      typeof input !== 'string' || input.length > FILTER_LIMIT * 2 || !input.isWellFormed() ||
      [...input].length > FILTER_LIMIT || /[\u0000-\u001f\u007f]/u.test(input)) throw stale()
  const query = fold(input)
  const indexes = /^#(?:\s*\d|$)/.test(query) ? numbers(query, pack.questions.length) : null
  const terms = query.split(' ').filter(Boolean)
  const matches = []
  for (const [i, q] of pack.questions.entries()) {
    const result = progress.results[i]
    if (scope === 'review' && (!result || result.outcome === 'passed')) continue
    if (scope === 'remaining' && result) continue
    if (indexes) {
      if (!indexes.has(i)) continue
    } else if (terms.length) {
      const text = fold([q.context, q.prompt, q.after].filter(Boolean).join(' '))
      if (!terms.every(term => text.includes(term))) continue
    }
    matches.push(i)
  }
  return { query: input.trim(), scope, matches, selected: new Set(matches), offset: 0 }
}

export function orderSelection(pick) {
  return pick.matches.filter(i => pick.selected.has(i))
}

export function changeSelection(pick, op, index) {
  const { matches, offset, selected } = pick
  if (op === 'pickNext' && offset + PICK_PAGE < matches.length) pick.offset += PICK_PAGE
  else if (op === 'pickPrev' && offset > 0) pick.offset -= PICK_PAGE
  else if (op === 'pickAll') pick.selected = new Set(matches)
  else if (op === 'pickNone') selected.clear()
  else if (op === 'toggleItem' && matches.slice(offset, offset + PICK_PAGE).includes(index)) {
    if (!selected.delete(index)) selected.add(index)
  } else throw stale()
}
