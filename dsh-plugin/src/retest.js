import {learnerText} from './lesson.js'
import {needsReview,reviewStatus} from './sync.js'
import {reviewExercise} from './retest-source.js'

const statuses={'正确':'correct','已跳过':'skipped','待批改':'ungraded'}
export const gradeLabels={correct:'正确',incorrect:'待复测',assisted:'有提示',unknown:'我还不会',
  weak:'待巩固',skipped:'已跳过',ungraded:'待批改'}
export const reviewLabels={independent:'复测通过',assisted:'在帮助下答对',incorrect:'仍需复测',skipped:'已跳过'}
const source={desktop:'Main · 桌面课堂',plugin:'DSH · 同步课堂',notes:'课程笔记'}

function localGrade(q){
  return q.status==='待复测'?(q.answer?.startsWith('【我还不会 ')?'unknown':'incorrect'):statuses[q.status]
}

// Variations belong to their original, but their individual answers and
// grades still belong in history. If an old host cannot supply the shared
// original, preserve its local retry path instead of hiding the mistake.
function localReview(q,shared,others){
  if(q.parent!=null || (q.sharedRetry && others?.has(q.sharedRetry)))return {}
  const id=shared?.originals?.[q.id]
  const review=id && shared.reviews?.[id]
  const status=q.passed?'passed':reviewStatus({grade:localGrade(q),review})
  return {id,status,review}
}

const localKey=q=>'local/'+q.id
const syncedKey=q=>'synced/'+q.id

// The in-class action belongs to the latest miss, not the first item of
// the time-sorted ledger. Variations lead back to their original exercise.
export function reviewTarget(state,attempts,shared){
  // A missing field is a legacy projection. An explicit null means that
  // the latest exercise has no confirmed outcome to act on.
  if(state.lastOutcomeId===null)return null
  const tail=state.questions.at(-1)
  const last=state.lastOutcomeId===undefined||tail?.id===state.lastOutcomeId?tail:
    state.questions.find(q=>q.id===state.lastOutcomeId)
  if(last?.status!=='待复测'||last.passed)return null
  const root=last.parent==null?last:state.questions.find(q=>q.id===last.parent)
  if(!root)return null
  if(root.sharedRetry){
    const matches=attempts.filter(q=>q.id===root.sharedRetry)
    if(matches.length)return shared&&matches.length===1&&needsReview(matches[0])?syncedKey(matches[0]):null
  }
  const {id,status}=localReview(root,shared)
  if(status!=='pending'||(id&&attempts.some(q=>q.id===id)))return null
  return localKey(root)
}

// The sidebar refreshes even when the ledger is closed. Avoid formatting
// or sorting the full transcript and its Markdown on every stream update.
export function pendingReviewCount(state,attempts,shared){
  let total=0
  const others=new Set()
  for(const q of attempts){
    others.add(q.id)
    if(needsReview(q))total++
  }
  for(const q of state.questions){
    if((q.status==='待复测'||q.status==='已跳过') && localReview(q,shared,others).status==='pending')total++
  }
  return total
}

export function ledgerRows(state,attempts,shared){
  const others=new Set(attempts.map(q=>q.id))
  const rows=attempts.map(q=>({...q,key:syncedKey(q),source:source[q.channel]??'同步课堂',status:reviewStatus(q)}))
  for(const q of state.questions){
    const local=localReview(q,shared,others)
    const choices=q.choices?.length?{options:q.choices.map(c=>c.text),multiple:!!q.multiple}:{}
    rows.push({...local,...choices,question:q.stem,answer:q.answer && learnerText(q.answer),feedback:q.feedback,
      confidence:q.confidence,grade:localGrade(q),time:q.gradedAt??q.answeredAt??q.time,
      key:localKey(q),source:'DSH · 本次课堂',channel:'plugin',native:q})
  }
  const seen=new Set(),ambiguous=new Set()
  for(const row of rows)if(row.id){
    if(seen.has(row.id))ambiguous.add(row.id)
    seen.add(row.id)
  }
  rows.reverse()
  rows.forEach((row,index)=>{
    if(ambiguous.has(row.id)){
      row.ambiguous=true
      row.key+='/'+index
    }
    row.card=originalCard(row)
    if(typeof row.topic!=='string')row.topic=undefined
    const {prompt,options,multiple,error}=reviewExercise(row.card)
    if(error){
      row.problemError=row.status&&error
      if(!Array.isArray(row.options)||row.options.some(v=>typeof v!=='string'))row.options=undefined
      if(typeof row.context!=='string')row.context=undefined
    }else Object.assign(row,{question:prompt,options,multiple})
    row.unknownMode=!!row.options?.length && typeof row.multiple!=='boolean'
    row.type=row.unknownMode?'选择题':row.options?.length?(row.multiple?'多选题':'单选题'):'简答题'
  })
  return rows.sort((a,b)=>(b.time??0)-(a.time??0))
}

export const originalCard=({question,context,options,multiple})=>({question,context,options,multiple})
export const practiceKey=row=>JSON.stringify([row.key,row.id,originalCard(row),row.card])
// A legacy writer can correct either field in place without advancing
// the timestamp. Pin the winner the learner actually saw, independently
// of the latest course version refreshed by the background poll.
export const reviewSnapshot=review=>review&&({time:review.time,outcome:review.outcome,answer:review.answer})
export const sameReview=(a,b)=>a?.time===b?.time && a?.outcome===b?.outcome && a?.answer===b?.answer
export function practiceOption(label,i){
  const match=/^(?:\*\*|__)?(?:[（(]([A-ZＡ-Ｚ])[）)]|([A-ZＡ-Ｚ])(?:\*\*|__)?(?:[、．：)）]|:(?![:\\/])|\.(?=\s|\p{Script=Han})|$))/u.exec(label.trim())
  const letter=String.fromCharCode(65+i)
  return i>=26 || (match?.[1]??match?.[2])?.normalize('NFKC')===letter?label:letter+'. '+label
}

export function filterRows(rows,{course,query,channel,from,to}){
  const terms=query.trim().toLowerCase().split(/\s+/u).filter(Boolean)
  const start=from && new Date(from+'T00:00').getTime()
  const end=to && new Date(to+'T23:59:59.999').getTime()
  return rows.filter(q=>{
    if(channel && q.channel!==channel)return false
    if((from || to) && (!Number.isFinite(q.time) || (from && q.time<start) || (to && q.time>end)))return false
    if(!terms.length)return true
    const text=[course,q.source,q.topic,q.type,q.context,q.question,...(q.options??[])].join(' ').toLowerCase()
    return terms.every(term=>text.includes(term))
  })
}
