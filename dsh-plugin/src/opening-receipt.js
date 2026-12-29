import {courseFromText,initialRequest,messages} from './lesson.js'
import {lessonDraftKey,openDraft} from './draft.js'
import {sharedQuestion} from './sync.js'

// Locks exclude overlapping requests. Receipts also exclude a second
// stale editor *after* the first request released its lock. A freshly
// opened editor starts with the latest receipt and can continue normally.
const inFlight=new Set()
export async function withOpeningLock(workspace,meta,send){
  const lane='lh-open:'+JSON.stringify([workspace.workspaceId,workspace.path,meta.directory])
  const busy=()=>{throw Error('另一窗口正在提交本课，请稍候。')}
  const locks=globalThis.window?.navigator?.locks
  if(locks?.request)return locks.request(lane,{ifAvailable:true},held=>held?send():busy())
  if(inFlight.has(lane))busy()
  inFlight.add(lane)
  try{return await send()}finally{inFlight.delete(lane)}
}

// Persist no messages or topic text. On older hosts without browser crypto
// use the same check in memory for windows owned by this plugin instance.
const local=new Map()
export function openingReceipt(workspace,meta){
  const key=JSON.stringify(['lh-opening-receipt-v1',workspace.workspaceId,workspace.path,
    meta.directory,meta.intent])
  function read(){
    try{
      const raw=window.localStorage.getItem(key)
      if(!raw)return new Map()
      return new Map(JSON.parse(raw))
    }catch{return new Map()}
  }
  const previous=read(),memory=local.get(key)
  return async text=>{
    const topic=courseFromText(text)?.topic||''
    let tag='start'
    if(topic){
      try{
        const digest=await globalThis.crypto.subtle.digest('SHA-256',new TextEncoder().encode(topic))
        tag=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('')
      }catch{tag=null}
    }
    const id=tag??'topic:'+topic
    return {
      verify(){
        if(local.get(key)?.get(id)!==memory?.get(id) || (tag && read().get(tag)!==previous.get(tag)))
          throw Error('另一窗口已开始本课，请从最近课堂继续。')
      },
      accept(){
        const token=globalThis.crypto?.randomUUID?.()??Date.now()+'-'+Math.random()
        // Bound per-course receipts and keep a reused topic at the end.
        const update=map=>{
          const next=new Map(map)
          next.delete(id)
          return [...next.set(id,token)].slice(-16)
        }
        const recent=new Map(update(local.get(key)))
        local.delete(key)
        local.set(key,recent)
        if(local.size>128)local.delete(local.keys().next().value)
        if(tag)try{window.localStorage.setItem(key,JSON.stringify(update(read())))}catch{ /* in-memory only */ }
      },
    }
  }
}

// A late host ACK may settle after a navigation cancelled the awaiting
// UI. Only the original session's exact, complete first user message is
// evidence that the now detached editor's opening was actually delivered.
export function confirmOpening(source,text,live,owned,accept){
  let unsubscribe,timer
  const stop=()=>{clearTimeout(timer);unsubscribe?.()}
  function check(){
    if(!owned()){stop();return}
    const history=source.getSnapshot()
    const first=history.entries.find(({event})=>event?.type==='user/message' && event.data?.source?.kind==='user')
    if(history.hasMore || (!first&&!live)){
      if(!unsubscribe){
        unsubscribe=source.subscribe(check)
        // Bound a detached observer even when the host never updates.
        timer=setTimeout(stop,30000)
        timer.unref?.()
      }
      return
    }
    stop()
    if(!first || (initialRequest([first.event])?.meta && messages([first]).rows[0]?.text===text))accept()
  }
  check()
}

// A shared retest can become the first message, consuming the blank
// session without sending the learner's opening. Transfer only that exact
// unsent revision into its now permanent chat slot. An older v1 chat,
// another window's new input or unreadable storage always takes priority.
export function carryOpening(workspace,sessionId,unsaved,from,ticket){
  const to=lessonDraftKey(workspace,sessionId,null,false)
  if(from===to || !ticket.raw || ticket.warning || ticket.dirty || ticket.other ||
    ticket.card || unsaved.has(from) || unsaved.has(to) ||
    (!ticket.value.thought && !ticket.value.format))return false
  try{
    const storage=window.localStorage
    if(storage.getItem(from)!==ticket.raw || storage.getItem(to)!==null)return false
    storage.setItem(to,ticket.raw)
    if(storage.getItem(to)!==ticket.raw)return false
    if(storage.getItem(from)===ticket.raw)storage.removeItem(from)
    return true
  }catch{ /* Keep the source when writing to the session fails. */ return false }
}

// Earlier clients left the ordinary opener in its course slot when a
// shared retry started the session. Recover it in place, without changing
// storage just by visiting. Do not guess the original topic, search other
// directories, or resurface it after an independent conversation.
export function retryOnly(transcript,meta){
  const request=transcript[0]?.start
  const id=/^【跨端复测 #([a-f0-9]{64})】/u.exec(request?.topic)?.[1]
  return !!id && request.directory===meta.directory && request.intent===meta.intent &&
    request.topic===sharedQuestion(id) && !transcript.some((r,i)=>i && r.who==='user' && !r.action)
}

export function previousOpeningKey(workspace,sessionId,meta,unsaved){
  const chat=lessonDraftKey(workspace,sessionId,null,false)
  // lessonDraftKey always favours a session's chat, including an unreadable
  // chat or a pending write held only in this instance.
  const key=lessonDraftKey(workspace,sessionId,null,true,{...meta,topic:''},unsaved)
  if(key===chat)return chat
  const {value,card,warning,other,dirty}=openDraft(key,unsaved).getSnapshot()
  if(card||warning||other||dirty||value.picks.length||value.dontKnow||value.question)return chat
  return value.thought || (value.format && value.formatFor===-1)?key:chat
}
