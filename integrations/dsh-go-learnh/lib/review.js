import { LIMITS, normalizePack } from './pack.js'

// Positions are meaningful only against the exact same ordered content.
// The transfer contains neither the learner's original answers nor host IDs.
export const STATUS = Object.freeze({
  passed: 'P', review: 'R', helped: 'H', unrated: 'U', skipped: 'S', remaining: 'N',
})
const statuses = Object.fromEntries(Object.entries(STATUS).map(([state, mark]) => [mark, state]))

export function reviewMarker(digest, results) {
  return 'LearnH-1 ' + digest + ' ' + results.map(r => STATUS[r?.outcome ?? 'remaining']).join('')
}

export function readReview(raw, digest, total) {
  const match = /(?:^|\n)LearnH-1 ([a-f0-9]{64}) ([PRHUSN]{1,200})$/.exec(raw.trim())
  if (!match) throw new Error('请从手机「查看练习记录」复制完整的复习清单，包含末尾的 LearnH-1 一行。')
  if (match[1] !== digest || match[2].length !== total) {
    throw new Error('题单内容或顺序不一致。请打开当时传到手机的 JSON 题单或离线 HTML。')
  }
  return [...match[2]].map(mark => statuses[mark])
}

export function subset(pack, records, allowed) {
  if (records.length !== pack.questions.length) throw new Error('复习清单与题单不匹配。')
  const questions = pack.questions.filter((_, i) => records[i] !== 'passed' && allowed.has(records[i]))
  if (!questions.length) throw new Error('当前范围没有需要复测的题。')
  const suffix = ' · 复测'
  const title = pack.title.slice(0, LIMITS.title - suffix.length).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + suffix
  return normalizePack({ ...pack, title, questions })
}
