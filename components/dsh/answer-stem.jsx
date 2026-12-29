import React,{memo} from 'react'

// A disclosure is one control. Only format inline code here, never turn
// a teacher's Markdown into nested links, images or interactive controls.
// Keep the stored question, literal escapes and fenced examples intact.
export const AnswerStem=memo(function AnswerStem({text}){
  if(!text?.includes('`'))return text
  const parts=[]
  let start=0,fence
  for(const line of text.matchAll(/[^\r\n]+/gu)){
    const mark=/^ {0,3}(`{3,}|~{3,})/u.exec(line[0])
    if(fence){
      if(mark&&mark[1][0]===fence[0]&&mark[1].length>=fence.length&&!line[0].slice(mark[0].length).trim())fence=undefined
      continue
    }
    if(mark){fence=mark[1];continue}
    if(/^(?: {4}| {0,3}\t)/u.test(line[0]))continue
    let opening
    for(const token of line[0].matchAll(/`+/gu)){
      const at=line.index+token.index,run=token[0]
      if(!opening){
        let i=at
        while(i>0&&text[i-1]==='\\')i--
        if((at-i)%2===0)opening={at,run}
        continue
      }
      if(run!==opening.run)continue
      parts.push(text.slice(start,opening.at),
        <code key={opening.at}>{text.slice(opening.at+run.length,at)}</code>)
      start=at+run.length
      opening=undefined
      // Bound DOM growth even when a long generated question is all code.
      if(parts.length>=128)return [...parts,text.slice(start)]
    }
  }
  return parts.length?[...parts,text.slice(start)]:text
})
