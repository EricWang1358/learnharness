export const byId = id => document.getElementById(id)

export function el(tag, cls, ...children) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  node.append(...children.filter(c => c !== null && c !== undefined))
  return node
}
export function icon(id) {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  const use = document.createElementNS(ns, 'use')
  svg.setAttribute('class', 'icon')
  svg.setAttribute('aria-hidden', 'true')
  use.setAttribute('href', '#i-' + id)
  svg.append(use)
  return svg
}
export function button(label, click, cls = '', symbol) {
  const node = el('button', cls, label, symbol ? icon(symbol) : null)
  node.type = 'button'
  node.addEventListener('click', click)
  return node
}
export const small = text => el('p', 'small', text)
export function closeSheet() { byId('sheet').close() }
export function sheet(title, ...content) {
  const dialog = byId('sheet')
  const close = button('', closeSheet, 'close link', 'close')
  close.setAttribute('aria-label', '关闭')
  const heading = el('h2', '', title)
  heading.id = 'sheet-title'
  dialog.replaceChildren(el('div', 'spread', heading, close), ...content)
  if (!dialog.open) dialog.showModal()
  dialog.scrollTop = 0
}
let notification
export function notify(text) {
  const node = byId('status')
  clearTimeout(notification)
  node.textContent = text
  node.hidden = false
  notification = setTimeout(() => { node.hidden = true }, 3800)
}

// A small, non-HTML renderer for study material. Preserve source delimiters
// when ambiguous. A file cannot create links, forms, requests or script.
function inline(node, text) {
  let start = 0
  for (const match of text.matchAll(/[\x60]([^\x60\n]{1,800})[\x60]|\*\*([^*\n]{1,800})\*\*/gu)) {
    node.append(text.slice(start, match.index), el(match[1] ? 'code' : 'strong', '', match[1] || match[2]))
    start = match.index + match[0].length
  }
  node.append(text.slice(start))
}
export function render(source, cls = '', tag = 'div') {
  const node = el(tag, 'text ' + cls)
  if (!source) return node
  const lines = source.split('\n')
  let start = 0
  for (let i = 0; i < lines.length; i++) {
    const open = /^ {0,3}(\x60{3,}|~{3,})[^\x60~]*$/.exec(lines[i])
    const heading = cls === 'reading' && /^#{1,6}\s+(.+)/.exec(lines[i])
    if (!open && !heading) continue
    if (open) {
      let j = i + 1
      for (; j < lines.length; j++) {
        const close = /^ {0,3}(\x60{3,}|~{3,})\s*$/.exec(lines[j])
        if (close && close[1][0] === open[1][0] && close[1].length >= open[1].length) break
      }
      if (j === lines.length) break
      inline(node, lines.slice(start, i).join('\n'))
      node.append(el('pre', '', lines.slice(i + 1, j).join('\n')))
      i = j
    } else {
      inline(node, lines.slice(start, i).join('\n'))
      node.append(el('h3', '', heading[1]))
    }
    start = i + 1
  }
  inline(node, lines.slice(start).join('\n'))
  return node
}
