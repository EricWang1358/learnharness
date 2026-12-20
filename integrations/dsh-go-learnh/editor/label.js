export function stripLabel(choice, index) {
  const ch = String.fromCharCode(65 + index)
  const wide = String.fromCharCode(65313 + index)
  const tag = '[' + ch + wide + ']'
  const sep = '[、.．:：)）]'
  const plain = '(?:[（(]' + tag + '[）)]|' + tag + sep + ')'
  // Only consume a closing emphasis marker if we saw its opening pair.
  // A literal ** or __ is a valid choice in a programming question.
  const marker = new RegExp('^\\s*(?:[-+*]\\s+)?(?:(\\*\\*|__)(?:' +
    plain + '\\1|' + tag + '\\1' + sep + ')|' + plain + ')[ \\t]*')
  return choice.replace(marker, '')
}
