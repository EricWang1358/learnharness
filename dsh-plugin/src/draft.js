import {confidenceStops} from './lesson.js'
import {formats} from './lesson-flow.js'

const fresh=()=>({picks:[],dontKnow:false,thought:'',confidence:50,question:''})
const storageWarning='浏览器无法暂存草稿，请在关闭前保存。'

// Native sequence numbers survive journal replacements. Bind only the
// exercise, never the surrounding grading, drafts, live chunks or timestamps.
export function draftCard(q) {
  if(!q)return
  const {id,kind,stem,multiple,parent,sharedRetry,choices}=q
  return JSON.stringify({id,kind,stem,multiple,parent,sharedRetry,
    choices:choices.map(({letter,text})=>({letter,text}))})
}

function readCard(card) {
  let old
  try{if(card)old=JSON.parse(card)}catch{ /* unknown draft format */ }
  if(typeof old?.stem==='string' && Array.isArray(old.choices) &&
    old.choices.every(c=>typeof c?.letter==='string' && typeof c.text==='string'))return old
}

function selection(old,picks) {
  return picks.map(letter=>{
    const prior=old?.choices.find(c=>c.letter===letter)
    return prior?letter+'. '+prior.text:typeof letter==='string'?letter:'无效选项'
  }).join('、')
}

function previewFields({card,value}) {
  const old=readCard(card)
  const {picks,dontKnow,confidence,thought,question}=value
  return {题目:old?.stem,题型:value.format,选择:selection(old,picks),状态:dontKnow?'我还不会':'',
    把握度:confidence+'%',思路:thought,追问:question}
}

// Put the changed fields first in both previews. On small screens even
// two short answers may need scrolling to reveal their follow-up.
export function draftVersions(ticket) {
  const {other}=ticket
  const local=previewFields(ticket),remote=previewFields(other)
  const labels=Object.keys(local).filter(k=>local[k]||remote[k])
    .sort((a,b)=>Number(local[a]===remote[a])-Number(local[b]===remote[b]))
  const format=fields=>labels.map(k=>k+'　'+(fields[k]||'（空）')).join('\n')
  return [format(local),other.raw===null?'另一窗口已清除草稿。':other.warning?other.raw:format(remote)]
}

// Recovery is a preview, never a write. Offer a permutation only when all
// labels match uniquely and the rest of the exercise is exactly the same.
export function draftRepair({card,value,raw,warning,dirty},q,identity=draftCard(q)) {
  if(!q)return
  const {picks,dontKnow,thought}=value
  if(card===identity){
    // A malformed field can leave a seemingly complete answer. Do not
    // claim a blank hand-in for it while its original bytes need review.
    if(raw&&warning&&!dirty&&(picks.length||dontKnow||!q.choices.length&&thought.trim())){
      const valid=(q.multiple||picks.length<=1)&&(!dontKnow||!picks.length)&&
        new Set(picks).size===picks.length&&picks.every(v=>q.choices.some(c=>c.letter===v))
      return {damaged:true,stem:q.stem,selected:selection(q,picks),usable:valid}
    }
    return
  }
  if(!card && !picks.length && !dontKnow && (q.choices.length || !thought.trim()))return
  const old=readCard(card)
  const repair={stem:old?.stem??'',selected:selection(old,picks)}
  if(!old || !picks.length || dontKnow || (!q.multiple && picks.length>1) ||
    new Set(picks).size!==picks.length || old.choices.length!==q.choices.length ||
    JSON.stringify({...old,choices:q.choices})!==identity)return repair
  const labels=new Map(q.choices.map(c=>[c.text,c.letter]))
  const original=new Map(old.choices.map(c=>[c.letter,c.text]))
  if(labels.size!==q.choices.length || original.size!==old.choices.length ||
    new Set(original.values()).size!==original.size || !old.choices.every(c=>labels.has(c.text)))return repair
  const proposal=picks.map(letter=>labels.get(original.get(letter)))
  if(proposal.every(Boolean))repair.proposal=proposal
  return repair
}

// v1 is still readable by older clients. Never rewrite a draft just by opening
// it. In particular, keep conflicting selections for explicit reconciliation.
function decode(raw) {
  const value=fresh()
  if(raw===null)return {value,raw,warning:''}
  if(raw===undefined)return {value,raw,warning:storageWarning}
  let saved
  try {saved=JSON.parse(raw)} catch { /* unreadable entry */ }
  if(!saved||typeof saved!=='object'||Array.isArray(saved))
    return {value,raw,warning:'旧草稿无法读取，原文尚未改动。重新编辑会替换原草稿。'}
  let repaired=false
  for(const field of Object.keys(value)){
    const entry=saved[field]
    if(entry===undefined)continue
    const valid=field==='picks'?Array.isArray(entry):
      field==='confidence'?confidenceStops.includes(entry):typeof entry===typeof value[field]
    if(valid)value[field]=entry
    else repaired=true
  }
  const card=typeof saved.card==='string'?saved.card:undefined
  if(!card && formats.includes(saved.format) && Number.isSafeInteger(saved.formatFor)){
    value.format=saved.format
    value.formatFor=saved.formatFor
  }
  return {value,raw,card,warning:repaired?'旧草稿有字段格式异常，已保留可用内容，请核对后再提交。':''}
}

function read(key) {
  try {return window.localStorage.getItem(key)??null} catch {return undefined}
}

// DSH can discard an empty native session and allocate a different ID
// on the next visit. Scope only unsent opening messages by course. Never
// move an existing v1 chat draft, including a damaged or conflicted one.
export function lessonDraftKey(workspace,sessionId,question,opening,meta,unsaved) {
  const scope=[workspace.workspaceId,workspace.path]
  const key=JSON.stringify(['lh-draft-v1',...scope,sessionId,question??'chat'])
  if(!opening || question!=null || unsaved?.has(key) || read(key)!==null)return key
  return JSON.stringify(['lh-opening-v1',...scope,meta.directory,meta.intent,meta.topic])
}

// The ticket is an immutable snapshot, not a reference to the current React
// render. Compare both its identity and the stored revision before cleanup.
export function openDraft(key,unsavedDrafts) {
  // An interrupted native journal can temporarily replace a question with
  // chat. Retain only unsaved snapshots across remounts, never stores,
  // listeners, normal drafts or references to the native session.
  let current=unsavedDrafts?.get(key)??decode(read(key))
  const listeners=new Set()
  // Changing an answer while a hint is in flight must not restore the
  // already-sent question. Track only uninterrupted, successful local
  // edits of other fields. Re-typing the same question starts a new one.
  let sameQuestion,preflightCard
  function publish(next,carryQuestion=false){
    preflightCard=undefined
    if(carryQuestion)(sameQuestion??=new WeakSet()).add(current)
    else sameQuestion=undefined
    const pending=unsavedDrafts?.get(key)
    // A late receipt from an unmounted card cannot release a newer edit.
    if(unsavedDrafts && (!pending || pending===current)){
      if(next.other || next.dirty)unsavedDrafts.set(key,next)
      else unsavedDrafts.delete(key)
    }
    current=next
    for(const notify of listeners)notify()
  }
  // Keep the last readable revision alongside any unsaved edits. If storage
  // recovers, a different window may have advanced while it was unavailable.
  function unsaved(value,card){
    publish({...current,value,card,dirty:true,warning:storageWarning})
  }
  function save(value,card,carryQuestion=false){
    try {
      if(!value){
        window.localStorage.removeItem(key)
        publish(decode(null))
        return
      }
      const revision=globalThis.crypto?.randomUUID?.()??Date.now()+'-'+Math.random()
      const raw=JSON.stringify({...value,card,revision})
      window.localStorage.setItem(key,raw)
      publish({value,raw,card,warning:''},carryQuestion)
    } catch {
      unsaved(value??current.value,card??current.card)
    }
  }
  function changed(ticket){
    const raw=read(key)
    if(raw===undefined)return decode(raw)
    if(raw!==ticket.raw && !(raw===null && ticket.raw===undefined))return decode(raw)
  }
  return {
    getSnapshot:()=>current,
    unchanged(ticket){
      const pending=unsavedDrafts?.get(key)
      return current===ticket && (!pending || pending===ticket) && read(key)===ticket.raw
    },
    subscribe(notify){listeners.add(notify);return ()=>listeners.delete(notify)},
    edit(change,card=current.card){
      if(current.other)return
      const other=changed(current)
      if(other){
        if(other.raw===undefined)return unsaved({...current.value,...change},card)
        // A late edit can merge disjoint fields on the same card. A new
        // selection and its "don't know" flag are one logical field.
        const fields=Object.keys(change)
        if('picks' in change || 'dontKnow' in change)fields.push('picks','dontKnow')
        if('format' in change || 'thought' in change && (current.value.format || other.value.format))
          fields.push('format','formatFor','thought')
        if(current.dirty || !other.raw || other.warning || other.card!==card ||
          fields.some(k=>JSON.stringify(current.value[k])!==JSON.stringify(other.value[k]))){
          publish({...current,value:{...current.value,...change},card,other})
          return
        }
      }
      const carryQuestion=!other && !current.dirty && !current.warning && !!current.value.question &&
        !('question' in change) && !!card && (current.card??preflightCard)===card
      save({...(other?.value??current.value),...change},card,carryQuestion)
    },
    ready(ticket,card){
      if(current!==ticket || ticket.other)return false
      const other=changed(ticket)
      // A v1 follow-up can be sent before the first edit binds a card.
      // Remember only the exact exercise checked for this revision. A
      // draft that needs review cannot inherit a binding from its next edit.
      preflightCard=undefined
      if(!other && ticket.card===undefined && card && ticket.value.question){
        const q=readCard(card)
        if(Number.isSafeInteger(q?.id) && !draftRepair(ticket,q,card))preflightCard=card
      }
      if(!other || other.raw===undefined)return true
      publish({...ticket,other})
      return false
    },
    resolve(ticket,keepLocal){
      if(current!==ticket || !ticket.other)return
      const other=changed(ticket.other)
      if(other && other.raw===undefined)publish({...ticket,warning:storageWarning})
      else if(other)publish({...ticket,other})
      else if(keepLocal)save(ticket.value,ticket.card)
      else publish(ticket.other)
    },
    finish(ticket,field){
      const carried=field==='question'&&sameQuestion?.has(ticket)
      if(field==='question'&&ticket.warning)return
      if(carried)ticket=current
      if(current!==ticket || ticket.other || ticket.dirty)return
      const raw=read(key)
      if(raw===undefined||ticket.raw===undefined)return
      if(raw!==ticket.raw){
        // A hint receipt cannot replace a later local edit with a different
        // window's version. Keep both for the regular revision check.
        if(!carried)publish(decode(raw))
        return
      }
      if(field==='question')save({...ticket.value,question:''},ticket.card)
      else if(field==='answer'&&ticket.value.question)save({...fresh(),question:ticket.value.question},ticket.card)
      else if(field==='answer'||field==='chat')save(null)
    }
  }
}

const submissionTimeout=30000

// The host may acknowledge before publishing a user row. Keep that receipt
// outside the mounted card so switching, closing and reopening the lesson
// cannot submit it twice. Nothing is added to native history or shared sync.
export function createReceipts(){
  const pending=new Map()
  const requests=new Map()
  const listeners=new Set()
  function notify(){for(const fn of listeners)fn()}
  return {
    subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
    get:lesson=>pending.get(lesson),
    sending:key=>requests.get(key),
    // A cancelled host call may still report success. Once a later
    // request takes its place, the older callback can no longer publish.
    async dispatch(key,token,{signal,parent},send,accepted){
      if(!key)return send()
      let timer
      const release=()=>{
        if(requests.get(key)!==token)return
        requests.delete(key)
        notify()
      }
      // Navigation cancels the mounted caller's deadline. Keep a bounded
      // wait for the detached host call too, even if it ignores abort.
      const cancel=()=>{
        if(!parent.aborted)return release()
        timer=setTimeout(release,submissionTimeout)
        timer.unref?.()
      }
      requests.set(key,token)
      signal.addEventListener('abort',cancel,{once:true})
      notify()
      try{
        const result=await send()
        if(requests.get(key)===token && result?.ok && result.value?.accepted===true)accepted()
        return result
      }finally{
        clearTimeout(timer)
        signal.removeEventListener('abort',cancel)
        release()
      }
    },
    accept(lesson,receipt){
      pending.set(lesson,receipt)
      notify()
    },
    release(lesson,receipt){
      if(!receipt||pending.get(lesson)!==receipt)return
      pending.delete(lesson)
      notify()
    },
    reconcile(lesson,receipt,questions,ended=false){
      if(!receipt||pending.get(lesson)!==receipt)return
      const question=questions.find(q=>q.id===receipt.id)
      if(question && receipt.card && receipt.card!==draftCard(question)){
        pending.delete(lesson)
        notify()
        return
      }
      const recorded=question?.answer
      if(!recorded&&!ended)return
      pending.delete(lesson)
      if(recorded===receipt.text)receipt.slot.finish(receipt.ticket,'answer')
      notify()
    },
  }
}

// A host can ignore cancellation or settle late. Bound both the caller's wait
// and the lifetime of the signal passed to all of the preflight checks and I/O.
export async function withSubmissionDeadline(parent,submit,ms=submissionTimeout) {
  parent.throwIfAborted()
  const controller=new AbortController()
  const cancel=()=>controller.abort(parent.reason)
  parent.addEventListener('abort',cancel,{once:true})
  const timer=setTimeout(()=>controller.abort(Error('等待 DSH 确认超时，草稿已保留。请先查看原会话，避免重复提交。')),ms)
  const {signal}=controller
  try {
    const cancelled=new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
    const result=await Promise.race([submit(signal),cancelled])
    signal.throwIfAborted()
    return result
  } finally {
    clearTimeout(timer)
    parent.removeEventListener('abort',cancel)
  }
}
