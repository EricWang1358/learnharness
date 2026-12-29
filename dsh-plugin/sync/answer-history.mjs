import {validReview} from './review-repair.mjs'

const grades={correct:'正确',incorrect:'错误',unknown:'我还不会',weak:'待巩固',assisted:'提示后完成',ungraded:'未判分'}
const reviews={independent:'独立通过',assisted:'提示后完成',incorrect:'错误',skipped:'跳过'}
const size=value=>JSON.stringify(value).replaceAll('<','\\u003c').replaceAll('>','\\u003e').length

// Cut fields before composing the JSON. Keep escape-heavy prose from
// consuming the whole budget and never split a supplementary character.
function clip(value,limit=140){
  if(typeof value!=='string')return
  let out=''
  for(const ch of value.trim()){
    limit-=ch==='<'||ch==='>'||ch.codePointAt(0)<32?6:ch==='"'||ch==='\\'?2:ch.length
    if(limit<0)return out+'…'
    out+=ch
  }
  return out||undefined
}

function excerpt(q){
  // Main has already mapped selected choices to the labels seen by the
  // learner. Never infer selections from order, feedback or the answer key.
  const choices=Array.isArray(q.options)&&q.options.length>=2&&q.options.every(v=>typeof v==='string'&&v.trim())
  return {
    知识点:clip(q.topic,70),题干:clip(q.question),背景:clip(q.context,100),
    题型:choices?(typeof q.multiple==='boolean'?q.multiple?'多选':'单选':'选择题'):undefined,
    作答:clip(q.answer),
    把握度:Number.isSafeInteger(q.confidence)&&q.confidence>=0&&q.confidence<=100?q.confidence:undefined,
    判分:grades[q.grade],批改:clip(q.feedback),
    复测结果:validReview(q.review)?reviews[q.review.outcome]:undefined,
  }
}

const same=(a,b)=>['time','question','context','topic','multiple','answer','confidence','grade','feedback']
  .every(key=>a[key]===b[key]) && a.review?.time===b.review?.time && a.review?.outcome===b.review?.outcome &&
  a.review?.answer===b.review?.answer && JSON.stringify(a.options)===JSON.stringify(b.options)

// Only committed Main attempts cross this boundary. An open question in the
// conversation, private draft or assessment key is not an attempt. Preserve
// the book's v1 IDs and clocks, including undated evidence outside a calendar.
export function desktopHistory(attempts){
  if(!Array.isArray(attempts)||!attempts.length)return
  const ids=new Set(),records=new Map()
  let invalid=0
  for(const q of attempts){
    if(q?.channel!=='desktop')continue
    if(typeof q.id!=='string'){invalid++;continue}
    ids.add(q.id)
    const prior=records.get(q.id)
    if(!/^[a-f0-9-]{32,64}$/u.test(q.id)||!Number.isSafeInteger(q.time)||q.time<0||
      typeof q.question!=='string'||!q.question.trim()||typeof q.grade!=='string'||
      (q.grade!=='skipped'&&!Object.hasOwn(grades,q.grade))||(prior&&!same(prior,q)))
      records.set(q.id,null)
    else if(prior===undefined)records.set(q.id,q)
  }
  if(!ids.size&&!invalid)return
  // A reused ID must not silently attribute another classroom's response.
  for(const q of attempts)if(q?.channel!=='desktop'&&ids.has(q?.id))records.set(q.id,null)
  const counts={已作答:0,正确:0,错误:0,我还不会:0,待巩固:0,提示后完成:0,未判分:0,跳过:0}
  const available=[]
  for(const q of records.values()){
    if(!q){invalid++;continue}
    if(q.grade==='skipped'){counts.跳过++;continue}
    counts.已作答++
    counts[grades[q.grade]]++
    // An image-only or incomplete v1 response still contributes to totals.
    if(typeof q.answer==='string'&&q.answer.trim())available.push(q)
  }
  if(invalid)counts.未核对=invalid
  // Include a recent success, difficulty and ungraded response when
  // present. Fill the remaining space from the newest submissions.
  available.sort((a,b)=>b.time-a.time)
  const recent=new Map()
  for(const q of available){
    const group=q.grade==='correct'||q.grade==='ungraded'?q.grade:'difficulty'
    if(!recent.has(group))recent.set(group,q)
  }
  const selected=new Map()
  const summary={统计:counts,摘录条数:0,已交卷摘录:[]}
  // Allow for growth of the excerpt count and the comma before each item.
  let remaining=4096-size(summary)-3
  function add(q){
    const item=excerpt(q)
    remaining-=size(item)+1
    if(remaining<0)return false
    selected.set(q,item)
    return true
  }
  for(const q of recent.values())if(!add(q))break
  for(const q of available)if(!selected.has(q)&&!add(q))break
  // The sampling priority must not change the order of the visible history.
  for(const q of available){
    if(summary.已交卷摘录.length===selected.size)break
    if(selected.has(q))summary.已交卷摘录.push(selected.get(q))
  }
  summary.摘录条数=summary.已交卷摘录.length
  return {summary,ids}
}
