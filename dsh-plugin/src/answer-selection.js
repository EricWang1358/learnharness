import {quoteQuestionText} from './lesson.js'

// Raw journals include the action header; learner-facing copies omit it.
// Only the first field can be a choice. All lines after 思路 belong to the
// learner, even when they quote another complete selection or action.
const selection=/^(?:【作答 #(\d+)】(?:\r?\n|[ \t]*))?选择[：:][ \t]*([A-H]\. [^\r\n\u2028\u2029]+)(?:\r?\n把握度[：:][ \t]*(?:100|\d{1,2})%)?(?:\r?\n思路[：:][\s\S]*)?(?:\r?\n)?$/u

// An empty set means there was no choice to make. Null means we cannot
// reconstruct the selection safely and must show the original answer.
export function answerSelection({id,choices,multiple,answer}) {
  if(!answer || /^【(?:我还不会|跳过) #\d+】/u.test(answer))return new Set()
  const line=selection.exec(answer)
  if(!choices.length && !line)return new Set()
  if(!line || (line[1] && line[1]!==String(id)))return null
  if(new Set(choices.map(c=>c.letter)).size!==choices.length)return null

  // Match whole tokens in the same order as actionText. A semicolon or a
  // second option's label may itself be part of the selected option text.
  const selected=new Set()
  let rest=line[2].trimEnd()
  for(const {letter,text} of choices){
    const prefix=letter+'. '
    if(!rest.startsWith(prefix))continue
    // Historical journals used the unquoted label. Neither spelling may
    // match an option with a different letter or changed wording.
    const token=rest.startsWith(prefix+text)?prefix+text:prefix+quoteQuestionText(text)
    if(!rest.startsWith(token))continue
    selected.add(letter)
    rest=rest.slice(token.length)
    if(!rest)return multiple || selected.size===1 ? selected : null
    const separator=/^[ \t]*[；;][ \t]*/u.exec(rest)
    if(!separator)return null
    rest=rest.slice(separator[0].length)
  }
  return null
}
