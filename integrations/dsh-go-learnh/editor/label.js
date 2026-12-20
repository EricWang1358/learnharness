export function stripLabel(choice, index) {
  const ch = String.fromCharCode(65 + index)
  const wide = String.fromCharCode(65313 + index)
  const tag = '[' + ch + wide + ']'
  const marker = new RegExp('^\\s*(?:[-+*]\\s+)?(?:\\*\\*|__)?(?:[（(]' + tag + '[）)]|' +
    tag + '(?:\\*\\*|__)?[、.．:：)）])(?:\\*\\*|__)?[ \\t]*')
  return choice.replace(marker, '')
}
