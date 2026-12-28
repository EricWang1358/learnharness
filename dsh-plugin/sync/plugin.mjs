import {messages, initialRequest, learnerText, project} from '../src/lesson.js'
import {validBinding} from '../src/course-files.js'
import {sections} from './sections.mjs'
import {digest} from './store.mjs'

export const pluginSource=id=>digest('plugin/'+id)
const clock=value=>Number.isSafeInteger(value)&&value>=0 ? value : 0

function originalRetry(state,q){
  return q?.sharedRetry || (q?.parent && state.questions.find(r=>r.id===q.parent)?.sharedRetry)
}

// A new variation refers to its root card. Reuse the same attribution
// when deciding what the teacher may see and when saving the outcome.
export function activeSharedReview(events,target){
  const first=initialRequest(events)
  if(!first)return false
  const state=project(lessonRows(events,first.seq))
  return !!(originalRetry(state,state.pending) || originalRetry(state,state.awaiting) ||
    (target!=null && originalRetry(state,state.questions.find(q=>q.id===target))))
}

function lessonRows(events,start){
  return messages(events.filter(e=>e.seq>=start &&
    (e.type==='user/message'||e.type==='assistant/message'||e.type==='turn/start'||e.type==='turn/end')).map(event=>({event}))).rows
}

// Require the actual initial user request. A title, a course folder, and a
// later mention of the skill in an ordinary DSH session confer no binding.
export function lessonProjection(id,events) {
  const opening=initialRequest(events)
  const meta=opening?.meta
  if(!validBinding(meta))return
  // Omit live chunks, pre-lesson output and all tool payloads.
  const rows=lessonRows(events,opening.seq)
  const first=rows[0]
  if(!first||first.who!=='user')return
  const source=pluginSource(id)
  const detached=[], ignored=new Map()
  const state=project(rows,entry=>detached.push(entry),(q,row,passed)=>{
    // The old parser consumed only the first verdict. Keep its exact
    // signature for the upgrade even if a later, genuine grade follows.
    if(!q.answer || ignored.has(q.id))return
    ignored.set(q.id,{verdict:digest(source+'/'+row.id),review:{
      time:clock(row.time),answer:learnerText(q.answer),outcome:passed?'independent':'incorrect'}})
  })
  const topic=meta.topic.startsWith('【跨端复测 ')?meta.course:meta.topic||meta.course
  const snap={
    source,channel:'plugin',projection:3,directory:meta.directory,title:meta.course,
    updated:Math.max(clock(rows.at(-1)?.time),clock(first.time)),
    revision:events.length,rows:[],attempts:[],mastery:[],reviews:[],sequence:new Map(),
  }
  for (const row of state.transcript) {
    const {who,text}=row
    const time=clock(row.time)
    const item={id:digest(source+'/'+row.id),time,who,text}
    if(who==='user'){
      item.text=row.start ? [row.start.intent,learnerText(row.start.topic||'')].filter(Boolean).join(' · ') : learnerText(text)
      if(['作答','我还不会','跳过'].includes(row.action))item.tag='answer'
    }else if(!row.interrupted){
      if(row.question){item.tag='question';snap.sequence.set(item.id,row.id)}
      const {plan,progress,detail}=sections(text)
      // Ties within a session follow the committed transcript sequence.
      if(plan && time>=(snap.planTime??0)){snap.plan=plan;snap.planTime=time}
      if(progress && time>=(snap.progressTime??0)){snap.progress=progress;snap.progressTime=time}
      if(detail)snap.mastery.push({name:topic,time,correct:null,detail})
    }
    snap.rows.push(item)
  }

  const key=seq=>digest(source+'/q/'+seq)
  const legacyReviews=[],ignoredReviews=[]
  for(const q of state.questions) {
    const original=originalRetry(state,q)
    const old=ignored.get(q.id)
    if(old && (original || (q.parent && old.review.outcome==='independent'))){
      ignoredReviews.push({...old,id:original||key(q.parent),shared:!!original})
      if(original)legacyReviews.push({id:original,review:old.review})
    }
    if(!q.answer)continue
    const helped=q.answer.startsWith('【我还不会 ')
    const grade=q.status==='正确'?'correct':q.status==='待复测'?(helped?'unknown':'incorrect'):
      q.status==='已跳过'?'skipped':'ungraded'
    const time=clock(q.gradedAt)||clock(q.answeredAt)||clock(q.time)
    const confidence=q.confidence===undefined?undefined:Number(q.confidence)
    const answer=learnerText(q.answer)
    const attempt={id:key(q.id),question:q.stem,topic,grade,time,answer,feedback:q.feedback}
    if(q.choices.length){
      attempt.options=q.choices.map(c=>c.text)
      attempt.multiple=q.multiple
    }
    if(Number.isFinite(confidence) && confidence>=0 && confidence<=100)attempt.confidence=confidence
    if(q.passed){
      const pass=state.questions.find(r=>r.parent===(q.parent||q.id) && r.status==='正确')
      if(pass)attempt.review={time:clock(pass.gradedAt)||clock(pass.time),outcome:'independent',answer:learnerText(pass.answer)}
    }
    if(grade!=='ungraded' && grade!=='skipped'){
      snap.mastery.push({name:topic,time,correct:grade==='unknown'?null:grade==='correct',
        ...(grade==='unknown'&&{dontKnow:true}),confidence:attempt.confidence,detail:q.stem})
    }
    // Keep retry dialogue and its mastery evidence, but don't manufacture a
    // second unresolved question for the very same mistake.
    if (original && grade!=='ungraded'){
      snap.reviews.push({id:original,review:{time,answer,outcome:grade==='correct'?'independent':
        grade==='skipped'?'skipped':helped?'assisted':'incorrect'}})
      if(ignored.size && !old)legacyReviews.push(snap.reviews.at(-1))
    }
    if(!q.parent && !q.sharedRetry)snap.attempts.push(attempt)
  }
  // Only the host can associate a historical request with a visible new
  // attempt. This hint is never included in teacher context or public rows.
  if(detached.length)snap.detached=detached.map(({sharedRetry,id})=>({original:sharedRetry,attempt:key(id)}))
  if(ignoredReviews.length){
    snap.ignoredReviews=ignoredReviews
    if(legacyReviews.length)snap.legacyReviews=legacyReviews
  }
  return snap
}
