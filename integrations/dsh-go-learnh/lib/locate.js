import { readingPages } from './pack.js'

// Only the active reading is indexed. A result carries the original page
// number even when searching a normalized spelling or a page-boundary word.
export const GROUP_SIZE = 7
export const QUERY_LENGTH = 64
const fold = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ')

function fragment(text, offset) {
  const start = Math.max(0, offset - 22)
  let part = text.slice(start, start + 86)
  if (/^[\uDC00-\uDFFF]/.test(part)) part = part.slice(1)
  if (/[\uD800-\uDBFF]$/.test(part)) part = part.slice(0, -1)
  return (start ? '…' : '') + part.trim() + (start + 86 < text.length ? '…' : '')
}

function headings(text, pages) {
  const rows = []
  let page = 0, end = pages[0].length, fence
  // Parse entire lines first. A page break in the middle of a code fence
  // must not turn a code comment into a new chapter.
  for (const line of text.matchAll(/^.*$/gm)) {
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line[0])
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined
      continue
    }
    if (marker) { fence = marker[1]; continue }
    const heading = /^ {0,3}#{1,6}[ \t]+(.+)$/.exec(line[0])?.[1].trim()
    if (!heading) continue
    while (line.index >= end && page + 1 < pages.length) end += pages[++page].length
    // Navigation lands at a page, so never fill the index with links to
    // the same destination, even for many very short headings.
    if (rows.at(-1)?.page !== page) rows.push({ page, snippet: fragment(heading, 0) })
  }
  return rows
}

export function locate(text, query = '') {
  const pages = readingPages(text)
  const length = pages.length
  const term = fold(query).trim()
  const at = /^#\s*(\d+)$/.exec(term)
  if (at) {
    const page = Number(at[1]) - 1
    return { length, mode: 'page', rows: pages[page] ? [{ page }] : [] }
  }
  if (!term) {
    const outline = headings(text, pages)
    if (outline.length > 1) return { length, mode: 'outline', rows: outline }
    return { length, mode: 'pages', rows: pages.map((part, page) => ({
      page, snippet: fragment(part.replace(/\s+/gu, ' ').trim(), 0),
    })) }
  }

  const terms = [...new Set(term.split(' '))]
  const rows = []
  pages.forEach((part, page) => {
    const here = fold(part)
    const next = pages[page + 1]
    // A word crossing the hard width limit belongs to its starting page.
    // Never count a match found entirely in the following page.
    const joined = next ? here + fold(next.slice(0, QUERY_LENGTH * 2)) : here
    const offsets = terms.map(key => joined.indexOf(key))
    if (offsets.some(n => n < 0 || n >= here.length)) return
    const offset = Math.min(...offsets)
    const source = (part + (next?.slice(0, QUERY_LENGTH * 2) ?? '')).replace(/\s+/gu, ' ')
    rows.push({ page, snippet: fragment(source, Math.min(offset, Math.max(0, source.length - 1))) })
  })
  return { length, mode: 'search', rows }
}
