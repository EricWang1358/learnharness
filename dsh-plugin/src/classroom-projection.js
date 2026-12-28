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
export function withSharedPasses(state,ids){
  if(!ids?.length)return state
  const passed=new Set(ids),changed=new Map()
  for(const q of state.questions){
    if(!q.passed && passed.has(q.id))changed.set(q,{...q,passed:true})
  }
  if(!changed.size)return state
  const card=q=>changed.get(q)??q
  return {
    ...state,
    questions:state.questions.map(card),
    transcript:state.transcript.map(row=>changed.has(row.question)?{...row,question:card(row.question)}:row),
    missed:state.missed.filter(q=>!changed.has(q)),
    ungraded:state.ungraded.map(card),
    pending:card(state.pending),parked:card(state.parked),
    grading:card(state.grading),awaiting:card(state.awaiting),
  }
}
