import {actionText,confidenceStops} from './lesson.js'
import {draftCard,openDraft} from './draft.js'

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
