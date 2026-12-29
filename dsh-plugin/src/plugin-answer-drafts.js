import {actionText,confidenceStops} from './lesson.js'
import {draftCard,openDraft} from './draft.js'
import {changedDirectory,stillOwned} from './session.js'
import {localCourses} from './sync.js'

// Only displayed positions cross the bridge. A letter (or the same native
// sequence number) is not sufficient evidence after a rewritten lesson.
export function sharedAnswer(q,ticket){
  if(!q || ticket.other || !ticket.dirty && !ticket.raw ||
    ticket.card!==draftCard(q) || ticket.warning && !ticket.dirty)return
  const {thought,question,picks,confidence,dontKnow}=ticket.value
  const positions=picks.map(letter=>q.choices.findIndex(c=>c.letter===letter))
  if(positions.includes(-1)||new Set(positions).size!==positions.length||
    (dontKnow&&positions.length)||(!q.multiple&&positions.length>1))return
  return {text:q.choices.length?'':thought,thinking:q.choices.length?thought:'',
    picks:positions,dontKnow,confidence,followup:question}
}

export function pluginAnswer(q,value){
  if(!q || !Array.isArray(value?.picks) || typeof value.dontKnow!=='boolean' ||
    !confidenceStops.includes(value.confidence) || typeof value.followup!=='string' ||
    typeof value.text!=='string' || typeof value.thinking!=='string' ||
    (q.choices.length?value.text:value.thinking) ||
    (!q.multiple&&value.picks.length>1) || (value.dontKnow&&value.picks.length) ||
    new Set(value.picks).size!==value.picks.length ||
    !value.picks.every(i=>Number.isSafeInteger(i)&&i>=0&&i<q.choices.length))return
  return {thought:q.choices.length?value.thinking:value.text,question:value.followup,
    picks:value.picks.map(i=>q.choices[i].letter),dontKnow:value.dontKnow,confidence:value.confidence}
}

export function matchesAnswer(q,ticket,value){
  const local=pluginAnswer(q,value)
  return !!local && !!sharedAnswer(q,ticket) &&
    Object.keys(local).every(k=>JSON.stringify(local[k])===JSON.stringify(ticket.value[k]))
}

export function installAnswer(q,slot,ticket,value){
  // A response can race another edit, even within this very window.
  if(!slot.ready(ticket))return false
  if(value===undefined){slot.finish(ticket,'answer');return true}
  const next=pluginAnswer(q,value)
  if(!next)return false
  if(!matchesAnswer(q,ticket,value))slot.edit(next,draftCard(q))
  return matchesAnswer(q,slot.getSnapshot(),value)
}

// A switch releases the old session before React unmounts its dock. Only
// the original workspace binding and the v1 ticket can outlive that view.
// The host verifies the exact native card against its own journal again.
function parkAnswer(writers,key,link,ctx,lesson,directory,card,slot,ticket){
  const q=JSON.parse(card),value=sharedAnswer(q,ticket)
  if(!value||!slot.unchanged(ticket))return false
  const [workspaceId,path,sessionId]=JSON.parse(lesson)
  const workspace={workspaceId,path}
  const controller=new AbortController()
  const rpc=async command=>{
    if((command.op!=='list'&&command.op!=='save')||!slot.unchanged(ticket)||
      !stillOwned(ctx,workspace,sessionId)||changedDirectory(workspace,sessionId,{directory}))
      throw Error('课程或草稿已变更，请核对后再试。')
    return localCourses(ctx,workspace,{action:'answer-drafts',directory,sessionId,native:card,command},controller.signal)
  }
  const accepts=row=>row.channel==='plugin'&&row.card.stem===q.stem&&row.card.multi===!!q.multiple&&
    row.card.confidence&&row.card.canSkip&&row.card.options.length===q.choices.length&&
    q.choices.every((choice,i)=>choice.text===row.card.options[i])
  if(!link.park(value,rpc,accepts,remote=>markSynced(lesson,q,slot,remote)))return false
  const task={link,ticket}
  writers.set(key,task)
  function finish(){
    clearTimeout(timer)
    // A quick return may already have reclaimed this writer, or even left
    // again. A late receipt must not stop either newer owner.
    if(writers.get(key)!==task)return
    writers.delete(key)
    link.stop()
  }
  const timer=setTimeout(()=>{controller.abort();finish()},30000)
  timer?.unref?.()
  void link.prepareClose().then(finish,finish)
  return true
}

export function pluginAnswerLifetime(writers,ctx,lesson,directory,card,slot,leaving){
  const key=JSON.stringify([lesson,directory,card])
  const q=JSON.parse(card)
  let synced=slot.getSnapshot()
  // The existing per-lesson receipt index normally maps question → local
  // revision. Until a user edit is acknowledged, record its CAS base instead.
  // Old clients compare against a string, so cannot retire a pending edit.
  // Neither the answer nor a new copy of the card goes in this index.
  function proof(base,previous){
    try{
      const ticket=slot.getSnapshot()
      if(ticket.card!==card||ticket.other||ticket.warning||ticket.dirty||!slot.unchanged(ticket))return
      const local=localRevision(ticket)
      if(!local)return
      const name=markerKey(lesson),marks=readMarks(name),prior=marks.get(q.id)
      const current=prior?.local===local&&typeof prior.id==='string'&&
        (prior.rev===null||typeof prior.rev==='string'&&prior.rev.length>0)?prior:undefined
      if(!base)return current
      if(previous&&(current?.id!==previous.id||current.rev!==previous.rev))return
      marks.set(q.id,{local,id:base.id,rev:base.rev})
      window.localStorage.setItem(name,JSON.stringify([...marks]))
    }catch{ /* Without an exact local receipt, reopen with normal conflict review. */ }
  }
  return {
    get dirty(){return slot.getSnapshot()!==synced},
    pendingBase:value=>matchesAnswer(q,slot.getSnapshot(),value)?proof():undefined,
    edited:base=>proof(base),
    advance:(before,after)=>proof(after,before),
    get resume(){
      const old=writers.get(key)
      if(!old)return
      const ticket=slot.getSnapshot()
      if(slot.unchanged(ticket)&&(ticket===old.ticket||
        !ticket.dirty&&!old.ticket.dirty&&ticket.raw===old.ticket.raw))return old.link
    },
    enter(link){
      const old=writers.get(key)
      if(!old)return
      writers.delete(key)
      if(old.link===link)synced=undefined
      else old.link.stop()
    },
    synced(){synced=slot.getSnapshot()},
    leave(link){
      // Read the committed slot here, including an edit made during the
      // next course's load or a deliberate return to an empty selection.
      const ticket=slot.getSnapshot()
      return ticket!==synced&&leaving()&&parkAnswer(writers,key,link,ctx,lesson,directory,card,slot,ticket)
    },
  }
}

// Record no copy of the answer, just the local revision acknowledged by the
// shared store. This also works across a full client restart: the original
// pending card may have disappeared before the next list request.
const markerKey=lesson=>'lh.answer.synced.'+lesson
const slotKey=(lesson,id)=>JSON.stringify(['lh-draft-v1',...JSON.parse(lesson),id])
function readMarks(key){
  const raw=window.localStorage.getItem(key)
  const parsed=raw?JSON.parse(raw):[]
  return new Map(parsed)
}
function localRevision(ticket){
  const revision=ticket.raw&&JSON.parse(ticket.raw).revision
  return typeof revision==='string' && revision.length<=128 && revision
}
export function markSynced(lesson,q,slot,value){
  try{
    const ticket=slot.getSnapshot()
    // Marking is observational. Let the submission preflight or the next
    // edit surface a concurrent window's revision through the v1 UI.
    if(ticket.dirty || !matchesAnswer(q,ticket,value) ||
      window.localStorage.getItem(slotKey(lesson,q.id))!==ticket.raw)return
    const revision=localRevision(ticket)
    if(!revision)return
    const key=markerKey(lesson),marks=readMarks(key)
    if(marks.get(q.id)===revision)return
    marks.set(q.id,revision)
    window.localStorage.setItem(key,JSON.stringify([...marks]))
  }catch{ /* The local v1 draft remains usable without a marker. */ }
}

export function reconcileSynced(lesson,questions,unsaved,skip){
  try{
    const key=markerKey(lesson),marks=readMarks(key)
    if(!marks.size)return
    let changed=false
    for(const q of questions){
      if(!q.answer || !marks.has(q.id) || q.id===skip)continue
      const slot=openDraft(slotKey(lesson,q.id),unsaved)
      const ticket=slot.getSnapshot()
      if(ticket.dirty || ticket.other || ticket.warning || ticket.raw===undefined)continue
      if(ticket.raw!==null){
        if(ticket.card!==draftCard(q) || localRevision(ticket)!==marks.get(q.id))continue
        // Only explicit answer actions count. Teacher text, a missing card
        // and a plain native chat reply never acknowledge a draft.
        if(!q.answer.startsWith('【作答 #'+q.id+'】') &&
          !q.answer.startsWith('【我还不会 #'+q.id+'】') &&
          q.answer!==actionText('跳过',q))continue
        slot.finish(ticket,'answer')
      }
      changed=marks.delete(q.id)||changed
    }
    if(!changed)return
    if(marks.size)window.localStorage.setItem(key,JSON.stringify([...marks]))
    else window.localStorage.removeItem(key)
  }catch{ /* Inaccessible/corrupt local storage is never evidence of a receipt. */ }
}
