import {teachingText} from '../src/lesson.js'

// Only explicit, human-visible Markdown headings are evidence of a plan.
// Do not infer progress from a prompt, a fenced example or a quiz score.
export function sections(text) {
  return parseSections(teachingText(text))
}

function parseSections(masked,notes=false) {
  const result={}
  const journal=[]
  for(const block of masked.split(/(?=^ {0,3}#{1,6}(?:[ \t]+|学习计划|学习进度|目标与计划|掌握情况|掌握证据))/mu)){
    const m=/^ {0,3}#{1,5}[ \t]*(学习计划|学习进度|目标与计划|掌握情况|掌握证据)[ \t]*[：:]?[ \t]*\r?$/mu.exec(block)
    if(!m){
      if(notes)journal.push(block)
      continue
    }
    const body=block.slice(m[0].length).trim()
    if(!body)continue
    if(m[1]==='学习计划'||m[1]==='目标与计划'){
      if(m[1]==='目标与计划' && !notes)continue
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
  if(notes && !result.progress){
    const freeText=journal.join('').trim()
    if(freeText.replace(/^ {0,3}#{1,6}[ \t]+.*$/gmu,'').trim())result.progress=freeText
  }
  return result
}

// A paired progress file may be a plain legacy journal, a structured lesson
// or the still-empty template created by course.mjs. Only real text counts.
export function noteSections(text) {
  return parseSections(teachingText(text),true)
}
