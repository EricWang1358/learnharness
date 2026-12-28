import {messages,project} from './lesson.js'
import {sameRows} from './message-rows.js'

// One store per mounted native session. A notification can describe an
// in-place edit, so neither array identity nor the last seq is a revision.
// Normalize once per snapshot and only replay when teaching inputs change.
export function classroomProjection(source){
  let snapshot,dirty=true
  const checkpoint={}
  function getSnapshot(){
    const history=source.getSnapshot()
    if(!dirty && history===snapshot.history)return snapshot
    const {rows,streaming}=messages(history.entries)
    const local=sameRows(snapshot?.local.rows,rows) ? snapshot.local
      : {rows,state:project(rows,undefined,undefined,checkpoint),revision:{}}
    snapshot={history,streaming,local}
    dirty=false
    return snapshot
  }
  function subscribe(notify){
    return source.subscribe(()=>{dirty=true;notify()})
  }
  return {getSnapshot,subscribe}
}

// Cross-session passes are reversible. Never write them into the local
// replay; every reference to a question must point to the same object.
export function withSharedPasses(state,ids,reopened){
  if(!ids?.length && !reopened?.length)return state
  const passed=new Set(ids),changed=new Map()
  const corrections=new Map(reopened?.map(r=>[r.seq,r]))
  const restored=new Map()
  for(const q of state.questions){
    if(!q.passed && passed.has(q.id))changed.set(q,{...q,passed:true})
    if(!q.passed || q.status!=='待复测')continue
    // Only explicit withdrawals may override a native pass. The local
    // replay can mark earlier failed variations of the root as passed too.
    const r=corrections.get(q.id)
    if(r && !passed.has(q.id))restored.set(q.id,r.id)
    const key=restored.get(q.parent??q.id)
    if(key)changed.set(q,{...q,passed:false,reopened:key})
  }
  if(!changed.size)return state
  const card=q=>changed.get(q)??q
  return {
    ...state,
    questions:state.questions.map(card),
    transcript:state.transcript.map(row=>changed.has(row.question)?{...row,question:card(row.question)}:row),
    missed:restored.size ? state.questions.map(card).filter(q=>q.status==='待复测' && !q.passed && !q.parent) :
      state.missed.filter(q=>!changed.has(q)),
    ungraded:state.ungraded.map(card),
    pending:card(state.pending),parked:card(state.parked),
    grading:card(state.grading),awaiting:card(state.awaiting),
  }
}

export const needsGradeCards=()=>typeof globalThis.crypto?.subtle?.digest!=='function' || typeof TextEncoder==='undefined'

// A host can still be reading an earlier journal with the same question
// numbers. Validate just the affected exercises once per changed response.
// Older hosts omit the stamp and retain their additive-only behaviour.
export async function matchesGrades(state,{passed,reopened,gradeStamp,gradeCards}){
  const ids=new Set(passed)
  for(const q of reopened??[])ids.add(q.seq)
  const cards=[]
  for(const q of state.questions)if(ids.has(q.id) && q.answer && !q.parent && !q.sharedRetry){
    cards.push([q.id,q.stem,q.choices.map(c=>c.text),!!q.multiple,!!q.passed])
  }
  const expected=JSON.stringify(cards.sort((a,b)=>a[0]-b[0]))
  if(needsGradeCards())return Array.isArray(gradeCards) && JSON.stringify(gradeCards)===expected
  const bytes=new TextEncoder().encode(expected)
  const hash=await crypto.subtle.digest('SHA-256',bytes)
  return Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('')===gradeStamp
}
