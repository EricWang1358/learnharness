import { LIMITS, letter, optionText } from './pack.js'

export class StudyError extends Error {
  constructor(zh, en) { super(zh); this.en = en }
  explain(english) { return english ? this.en : this.message }
}

export const stale = () => new StudyError('本题已更新，请查看最新进度。', 'This question changed. Check the latest progress.')
const outcomes = ['passed', 'review', 'helped', 'unrated', 'skipped']
const isIndex = (i, length) => Number.isInteger(i) && i >= 0 && i < length
const validText = value => typeof value === 'string' && value.length <= LIMITS.response * 2 &&
  [...value].length <= LIMITS.response &&
  !/[\uD800-\uDFFF\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
const validChoices = (q, selected) => Array.isArray(selected) && new Set(selected).size === selected.length &&
  (q.kind === 'multiple' || selected.length <= 1) && selected.every(k => isIndex(k, q.choices?.length ?? 0))
const makeRun = (list, review) => ({ list, position: 0, phase: 'answer', hinted: false, shown: false, review })

export function fresh(pack) {
  return {
    version: 1,
    revision: '', updated: 0,
    pages: pack.materials.map(() => 0),
    results: pack.questions.map(() => null),
    run: pack.questions.length ? makeRun(pack.questions.map((_, i) => i), false) : null,
  }
}

// A corrupt record must never cause an implicit reset or a write over the user's copy.
export function isProgress(value, pack) {
  if (!value || value.version !== 1 || typeof value.revision !== 'string' || value.revision.length > 36 ||
    !Number.isSafeInteger(value.updated) || value.updated < 0 ||
    !Array.isArray(value.pages) || value.pages.length !== pack.materials.length ||
    !value.pages.every(page => isIndex(page, LIMITS.text)) ||
    !Array.isArray(value.results) || value.results.length !== pack.questions.length) return false
  if (!value.results.every((r, i) => r === null || (r && typeof r === 'object' &&
    outcomes.includes(r.outcome) && validText(r.text) && validChoices(pack.questions[i], r.selected) &&
    typeof r.hinted === 'boolean' && Number.isSafeInteger(r.tries) && r.tries > 0 &&
    ['key', 'self', 'pending', 'skip', 'ai'].includes(r.judge) &&
    (r.feedback === undefined || typeof r.feedback === 'string' && r.feedback.length <= 1300)))) return false
  const r = value.run
  if (!pack.questions.length) return r === null
  return !!r && Array.isArray(r.list) && r.list.length > 0 && r.list.length <= pack.questions.length &&
    new Set(r.list).size === r.list.length && r.list.every(i => isIndex(i, pack.questions.length)) &&
    isIndex(r.position, r.list.length) &&
    ['answer', 'feedback', 'done'].includes(r.phase) &&
    (r.phase === 'answer' || !!value.results[r.list[r.position]]) &&
    ['hinted', 'shown', 'review'].every(k => typeof r[k] === 'boolean')
}

export function counts(progress) {
  const result = { passed: 0, review: 0, helped: 0, skipped: 0, unrated: 0, answered: 0, remaining: 0 }
  for (const r of progress.results) {
    if (!r) { result.remaining++; continue }
    result[r.outcome]++
    if (r.outcome !== 'skipped') result.answered++
  }
  result.redo = result.review + result.helped + result.skipped + result.unrated
  return result
}

export function current(progress) {
  const run = progress.run
  if (!run || run.phase === 'done') throw stale()
  return run.list[run.position]
}

export function startOver(progress, group) {
  if (!progress.run || !['all', 'review', 'remaining'].includes(group)) throw stale()
  const list = []
  progress.results.forEach((r, i) => {
    if (group === 'all' || (group === 'review' ? r && r.outcome !== 'passed' : !r)) list.push(i)
  })
  startRound(progress, list, group === 'review')
}

export function startRound(progress, list, review = false) {
  if (!progress.run || !Array.isArray(list) || !list.length || list.length > progress.results.length ||
    typeof review !== 'boolean' || !Array.from(list).every((i, k) =>
      isIndex(i, progress.results.length) && (!k || i > list[k - 1]))) throw stale()
  progress.run = makeRun([...list], review)
}

export function advance(progress) {
  const run = progress.run
  if (run?.phase !== 'feedback') throw stale()
  if (run.position === run.list.length - 1) { run.phase = 'done'; return }
  run.position++
  run.phase = 'answer'
  run.hinted = false
  run.shown = false
}

const rank = (passed, helped) => !passed ? 'review' : helped ? 'helped' : 'passed'

/** Grading consumes option indexes. Verbatim answers are only compared by
 * the learner or a teacher they explicitly ask. A skipped item stays open.
 * @param {ReturnType<typeof fresh>} progress
 * @param {import('./pack.js').StudyPack} pack
 * @param {{ selected?: number[], text?: string, skip?: boolean }} answer
 */
export function submit(progress, pack, { selected = [], text = '', skip = false }) {
  if (progress.run?.phase !== 'answer') throw stale()
  const i = current(progress)
  const q = pack.questions[i]
  const hinted = progress.run.hinted
  if (!validChoices(q, selected) || !validText(text) || typeof skip !== 'boolean' ||
    (!skip && !!q.choices && !selected.length) || (!skip && !text.trim() && !selected.length)) {
    throw new StudyError(q.choices ? '请先选择答案。' : '请先写下答案。', q.choices ? 'Select an answer first.' : 'Enter your answer first.')
  }
  const picked = [...selected].sort((a, b) => a - b)
  const matches = q.key && picked.length === q.key.length && picked.every((k, j) => k === q.key[j])
  progress.results[i] = {
    selected: skip ? [] : picked, text: skip ? '' : text.trim(), hinted,
    tries: (progress.results[i]?.tries ?? 0) + 1,
    judge: skip ? 'skip' : q.key ? 'key' : 'pending',
    outcome: skip ? 'skipped' : q.key ? rank(matches, hinted) : 'unrated',
  }
  progress.run.phase = 'feedback'
}

export function assess(progress, pack, passed, judge = 'self') {
  const i = current(progress)
  const r = progress.results[i]
  if (progress.run.phase !== 'feedback' || !r || (pack.questions[i].key && r.selected.length) || r.judge === 'skip' ||
    !['self', 'ai'].includes(judge) || typeof passed !== 'boolean') throw stale()
  r.judge = judge
  r.outcome = rank(passed, r.hinted)
}

export function recall(progress) {
  if (progress.run?.phase !== 'answer') throw stale()
  const i = current(progress)
  progress.results[i] = {
    text: '', selected: [], judge: 'pending', outcome: 'unrated', hinted: progress.run.hinted,
    tries: (progress.results[i]?.tries ?? 0) + 1,
  }
  progress.run.phase = 'feedback'
}

export function answerText(q, r) {
  return [...r.selected.map(i => optionText(q.choices[i], i)), r.text].filter(Boolean).join('\n')
}
export function reference(q) {
  return [q.key?.map(i => letter(i)).join('、'), q.solution].filter(Boolean).join('\n')
}
export function questionText(q) {
  return [q.context, q.prompt, q.choices?.map(optionText).join('\n'), q.after].filter(Boolean).join('\n\n')
}
