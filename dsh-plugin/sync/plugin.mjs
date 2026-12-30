import {messages, initialRequest, learnerText, project,extractQuestion} from '../src/lesson.js'
import {sameRows} from '../src/message-rows.js'
import {validBinding} from '../src/course-files.js'
import {sections} from './sections.mjs'
import {digest} from './store.mjs'
import {draftCard} from '../src/draft.js'
import {bindDraftReceipts} from './answer-drafts.mjs'
import {bindPreviousReading} from './confidence-replay.mjs'
import {bindAssistance} from './assistance-replay.mjs'

export const pluginSource=id=>digest('plugin/'+id)
const clock=value=>Number.isSafeInteger(value)&&value>=0 ? value : 0
// Keep the owner-only sequence out of the serialized attempt. The mapping
// lives exactly as long as the view and avoids re-hashing every card on read.
const originalSequences=new WeakMap()
export const attemptSequence=attempt=>originalSequences.get(attempt)

function originalRetry(state,q,byId){
  return q?.sharedRetry || (q?.parent && (byId ? byId.get(q.parent) : state.questions.find(r=>r.id===q.parent))?.sharedRetry)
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
function lessonInput(events) {
  const opening=initialRequest(events)
  const meta=opening?.meta
  if(!validBinding(meta))return
  // Omit live chunks, pre-lesson output and all tool payloads.
  const rows=lessonRows(events,opening.seq)
  const first=rows[0]
  if(!first||first.who!=='user')return
  return {meta,rows,revision:events.length}
}

export function lessonProjection(id,events) {
  const input=lessonInput(events)
  if(input)return projectLesson(id,input)
}

// A compact entry holds only the materialized view and a checksum of
// all visible fields. Charge the displayed rows, UTF-16 text, sequence
// bindings, attempts, evidence and any retained correction hints separately.
function viewWeight(snap,base){
  return base+40*snap.sequence.size+240*snap.attempts.length+
    80*snap.mastery.length+256*snap.reviews.length+256*(snap.plan?.nodes.length??0)+
    192*(snap.detached?.length??0)+320*(snap.ignoredReviews?.length??0)+256*(snap.legacyReviews?.length??0)
}

// A session offset is a length, not a content version. Compare independent
// visible rows in order, including interruption, tool and turn boundaries.
// Retain no native events, raw tool payloads, live chunks or open handles.
export function createLessonProjector() {
  const recent=new Map()
  const budget=2*1024*1024
  let remaining=budget,compactKey
  function drop(key){
    const old=recent.get(key)
    if(old){remaining+=old.weight;recent.delete(key)}
    if(key===compactKey)compactKey=undefined
    return old
  }
  function retain(key,cache){
    // At most one opportunistic compact entry. Reclaim it before
    // displacing a regular lesson that can also resume after an append.
    if(cache.stamp && compactKey)drop(compactKey)
    while(recent.size>=12 || remaining<cache.weight)drop(compactKey??recent.keys().next().value)
    if(cache.stamp)compactKey=key
    remaining-=cache.weight
    recent.set(key,cache)
    return cache.snap
  }
  function reuse(key,cache,revision){
    // A new invisible event still advances the native log offset.
    if(cache.snap.revision!==revision)cache.snap={...cache.snap,revision}
    return retain(key,cache)
  }
  return (id,events,scope='')=>{
    const key=JSON.stringify([scope,id])
    const input=lessonInput(events)
    const old=drop(key)
    if(!input)return
    const {rows,revision}=input
    if(old?.checkpoint && sameRows(old.checkpoint.current.rows,rows))return reuse(key,old,revision)
    // Bound text and per-row overhead, including the teaching checkpoint.
    const chars=rows.reduce((sum,row)=>sum+row.text.length,0)
    const weight=512*rows.length+chars
    if(weight>budget){
      // Drop the checkpoint before dropping a long, text-light lesson.
      // Never use this entry as a prefix for an edit or append.
      const minimum=192*rows.length+2*chars
      const available=remaining+(recent.get(compactKey)?.weight??0)
      const valid=n=>Number.isSafeInteger(n) && n>=0 && !Object.is(n,-0)
      if(minimum>available || (!compactKey && recent.size>=12) || !rows.every(r=>valid(r.id) &&
        (r.time==null||valid(r.time)) && (r.replyTo==null||valid(r.replyTo))))return projectLesson(id,input)
      // messages() creates data-only rows with scalar values. Exclude
      // non-finite numbers and negative zero above, so JSON preserves
      // their distinctions regardless of V8's internal numeric layout.
      const stamp=digest(JSON.stringify(rows))
      if(old?.stamp===stamp)return reuse(key,old,revision)
      const snap=projectLesson(id,input)
      const size=viewWeight(snap,minimum)
      return size>available?snap:retain(key,{weight:size,stamp,snap})
    }
    if(!rows.every(row=>Number.isSafeInteger(row.id) &&
      (row.time==null||Number.isFinite(row.time)) && (row.replyTo==null||Number.isSafeInteger(row.replyTo))))
      return projectLesson(id,input)
    const cache={weight,checkpoint:{current:old?.checkpoint?.current}}
    cache.snap=projectLesson(id,input,cache,old)
    return retain(key,cache)
  }
}

// One scalar per question in transcript order. Keep only the attribution
// needed to reconstruct a displayed card from the already projected text.
// In particular a compact snapshot must not pin a second copy of the lesson.
function answerReceipt({source,rows,sequence},links){
  return occurrence=>{
    const split=occurrence.indexOf(':')
    if(split<1)return false
    const id=Number(occurrence.slice(0,split))
    const key=digest(source+'/'+id)
    if(sequence.get(key)!==id)return false
    let i=0
    for(const row of rows){
      if(row.tag!=='question')continue
      const link=links[i++]
      if(row.id!==key)continue
      if(link===null)return false
      const question=extractQuestion(row.text,true)
      if(!question)return false
      const binding=draftCard({...question,id,...(typeof link==='object'?link:{parent:link})})
      return occurrence===id+':'+digest(binding)
    }
    return false
  }
}

function projectLesson(id,{meta,rows,revision},cache,old) {
  const first=rows[0]
  const source=pluginSource(id)
  let detached=[], ignored=new Map()
  const priorFeedback=new Map()
  const state=project(rows,entry=>detached.push(entry),(q,row,passed)=>{
    // The old parser consumed only the first verdict. Keep its exact
    // signature for the upgrade even if a later, genuine grade follows.
    if(!q.answer || ignored.has(q.id))return
    ignored.set(q.id,{verdict:digest(source+'/'+row.id),review:{
      time:clock(row.time),answer:learnerText(q.answer),outcome:passed?'independent':'incorrect'}})
  },cache?.checkpoint,(q,raw)=>{
    // Reproduce the shipped v3 cutoff from the original verified reply.
    // The older field may have included a subsequent indented question.
    const prior=raw.split(/\n(?=#{1,6} )/u,1)[0].trim()
    if(prior!==q.feedback)priorFeedback.set(q.id,prior)
  })
  // The teaching engine checks every scalar of the prefix before resuming.
  // Its callbacks then cover only the suffix. Preserve the first ignored
  // verdict per question and never mutate an earlier snapshot's audit data.
  const prior=cache?.checkpoint.offset ? old : undefined
  if(prior){
    detached=prior.detached.concat(detached)
    for(const [id,text] of prior.priorFeedback)priorFeedback.set(id,text)
    const all=new Map(prior.ignored)
    for(const [id,entry] of ignored)if(!all.has(id))all.set(id,entry)
    ignored=all
  }
  const topic=meta.topic.startsWith('【跨端复测 ')?meta.course:meta.topic||meta.course
  const snap={
    source,channel:'plugin',projection:3,directory:meta.directory,title:meta.course,
    updated:Math.max(clock(rows.at(-1)?.time),clock(first.time)),
    revision,rows:[],attempts:[],mastery:prior?prior.snap.mastery.slice(0,prior.details):[],reviews:[],sequence:new Map(),
  }
  // Keep the canonical question, never its solution or any draft, outside
  // the history payload. Journal offsets alone may be reused after repair.
  const current=state.pending
  if(current){
    const binding=draftCard(current)
    snap.pendingDraft={binding,native:{source,channel:'plugin',occurrence:current.id+':'+digest(binding),
      card:{stem:current.stem,options:current.choices.map(c=>c.text),multi:!!current.multiple,confidence:true,canSkip:true}}}
  }
  if(prior?.snap.plan){snap.plan=prior.snap.plan;snap.planTime=prior.snap.planTime}
  if(prior?.snap.progress){snap.progress=prior.snap.progress;snap.progressTime=prior.snap.progressTime}
  const links=[]
  for (const [i,row] of state.transcript.entries()) {
    const {who,text}=row
    const question=who==='teacher' && !row.interrupted && row.question
    if(question){
      const {answer,parent,sharedRetry}=question
      links.push(!answer?null:sharedRetry?{parent,sharedRetry}:parent)
    }
    const time=clock(row.time)
    const saved=prior?.snap.rows[i]
    if(saved){
      // A later manual conversion can turn earlier prose into a question.
      if(question)snap.sequence.set(saved.id,row.id)
      snap.rows.push(question && saved.tag!=='question'?{...saved,tag:'question'}:saved)
      continue
    }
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

  // A new grade, retry or supplement can change an older attempt. Derive
  // all outcomes from current state, keeping only stable question digests.
  const ids=cache && new Map(prior?.ids)
  if(cache)Object.assign(cache,{detached,ignored,priorFeedback,ids,details:snap.mastery.length})
  const key=seq=>{
    const saved=ids?.get(seq)
    if(saved)return saved
    const hash=digest(source+'/q/'+seq)
    ids?.set(seq,hash)
    return hash
  }
  // A later reply can close an earlier original or variation. Index the
  // first match in journal order, including roots shared from another client.
  const byId=new Map(),firstPass=new Map(),firstAssisted=new Map()
  for(const q of state.questions){
    if(!byId.has(q.id))byId.set(q.id,q)
    if(q.parent && q.status==='正确' && !firstPass.has(q.parent))firstPass.set(q.parent,q)
    if(q.parent && q.assisted && !firstAssisted.has(q.parent))firstAssisted.set(q.parent,q)
  }
  const legacyReviews=[],ignoredReviews=[]
  for(const q of state.questions) {
    const original=originalRetry(state,q,byId)
    const old=ignored.get(q.id)
    if(old && (original || (q.parent && old.review.outcome==='independent'))){
      const review={...old.review}
      ignoredReviews.push({...old,review,id:original||key(q.parent),shared:!!original})
      if(original)legacyReviews.push({id:original,review})
    }
    if(!q.answer)continue
    const helped=q.answer.startsWith('【我还不会 ')
    const grade=q.assisted?'assisted':q.status==='正确'?'correct':q.status==='待复测'?(helped?'unknown':'incorrect'):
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
      const pass=firstPass.get(q.parent||q.id)
      if(pass)attempt.review={time:clock(pass.gradedAt)||clock(pass.time),outcome:'independent',answer:learnerText(pass.answer)}
    }else if(firstAssisted.has(q.id)){
      const pass=firstAssisted.get(q.id)
      attempt.review={time:clock(pass.gradedAt)||clock(pass.time),outcome:'assisted',answer:learnerText(pass.answer)}
      bindAssistance(attempt.review)
    }
    let evidence
    if(grade!=='ungraded' && grade!=='skipped'){
      evidence={name:topic,time,correct:grade==='unknown'?null:grade==='correct'||grade==='assisted',
        ...(grade==='unknown'&&{dontKnow:true}),...(q.assisted&&{weak:true}),confidence:attempt.confidence,detail:q.stem}
      snap.mastery.push(evidence)
      if(q.assisted)bindAssistance(attempt,evidence)
    }
    bindPreviousReading(q.answer,attempt,evidence,priorFeedback.get(q.id))
    // Keep retry dialogue and its mastery evidence, but don't manufacture a
    // second unresolved question for the very same mistake.
    if (original && grade!=='ungraded'){
      const review={time,answer,outcome:grade==='correct'?'independent':
        grade==='skipped'?'skipped':helped||q.assisted?'assisted':'incorrect'}
      if(q.assisted)bindAssistance(review)
      snap.reviews.push({id:original,review})
      if(ignored.size && !old)legacyReviews.push(snap.reviews.at(-1))
    }
    if(!q.parent && !q.sharedRetry){
      originalSequences.set(attempt,q.id)
      snap.attempts.push(attempt)
    }
  }
  // Only the host can associate a historical request with a visible new
  // attempt. This hint is never included in teacher context or public rows.
  if(links.length && links.length===snap.sequence.size)bindDraftReceipts(snap,answerReceipt(snap,links))
  if(detached.length)snap.detached=detached.map(({sharedRetry,id})=>({original:sharedRetry,attempt:key(id)}))
  if(ignoredReviews.length){
    snap.ignoredReviews=ignoredReviews
    if(legacyReviews.length)snap.legacyReviews=legacyReviews
  }
  return snap
}
