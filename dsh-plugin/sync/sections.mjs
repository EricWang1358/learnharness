import {teachingText} from '../src/lesson.js'

// Only explicit, human-visible Markdown headings are evidence of a plan.
// Do not infer progress from a prompt, a fenced example or a quiz score.
export function sections(text) {
  const result={}
  const masked=teachingText(text)
  for(const m of masked.matchAll(/^ {0,3}#{1,5}[ \t]*(学习计划|学习进度|掌握情况|掌握证据)[ \t]*[：:]?[ \t]*\r?$/gmu)){
    const body=masked.slice(m.index+m[0].length).split(/^ {0,3}#{1,6}[ \t]+/mu)[0].trim()
    if(!body)continue
    if(m[1]==='学习计划'){
      const nodes=[]
      let current=false
      for(const line of body.split(/\r?\n/u)){
        const hit=/^\s*(?:[-*+]|\d+[.)、])\s+(?:\[([xX \-])\]\s*)?(.+)$/u.exec(line)
        if (!hit || nodes.length>=100) continue
        const done=/[xX]/u.test(hit[1]||'')
        const status=done?'visited':current?'upcoming':'current'
        if(!done)current=true
        nodes.push({id:'step-'+(nodes.length+1),title:hit[2].trim().slice(0,300),status})
      }
      if(nodes.length)result.plan={nodes,edges:nodes.slice(1).map((node,i)=>({from:nodes[i].id,to:node.id}))}
    }else if(m[1]==='学习进度') result.progress=body
    else result.detail=body
  }
  return result
}
