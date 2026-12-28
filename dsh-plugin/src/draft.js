import {confidenceStops} from './lesson.js'

const fresh=()=>({picks:[],dontKnow:false,thought:'',confidence:50,question:''})
const storageWarning='浏览器无法暂存草稿，请在关闭前保存。'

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
  return {value,raw,warning:repaired?'旧草稿有字段格式异常，已保留可用内容，请核对后再提交。':''}
}

function read(key) {
  try {return window.localStorage.getItem(key)??null} catch {return undefined}
}

// The ticket is an immutable snapshot, not a reference to the current React
// render. Compare both its identity and the stored revision before cleanup.
export function openDraft(key) {
  let current=decode(read(key))
  const listeners=new Set()
  function publish(next){
    current=next
    for(const notify of listeners)notify()
  }
  function save(value){
    try {
      if(!value){
        window.localStorage.removeItem(key)
        publish(decode(null))
        return
      }
      const revision=globalThis.crypto?.randomUUID?.()??Date.now()+'-'+Math.random()
      const raw=JSON.stringify({...value,revision})
      window.localStorage.setItem(key,raw)
      publish({value,raw,warning:''})
    } catch {
      publish({value:value??current.value,raw:undefined,warning:storageWarning})
    }
  }
  return {
    getSnapshot:()=>current,
    subscribe(notify){listeners.add(notify);return ()=>listeners.delete(notify)},
    edit(change){save({...current.value,...change})},
    finish(ticket,field){
      if(current!==ticket)return
      const raw=read(key)
      if(raw===undefined||ticket.raw===undefined)return
      if(raw!==ticket.raw){
        publish(decode(raw))
        return
      }
      if(field==='question')save({...ticket.value,question:''})
      else if(field==='answer'&&ticket.value.question)save({...fresh(),question:ticket.value.question})
      else if(field==='answer'||field==='chat')save(null)
    }
  }
}

// The host may acknowledge before publishing a user row. Keep that receipt
// outside the mounted card so switching, closing and reopening the lesson
// cannot submit it twice. Nothing is added to native history or shared sync.
export function createReceipts(){
  const pending=new Map()
  const listeners=new Set()
  function notify(){for(const fn of listeners)fn()}
  return {
    subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
    get:lesson=>pending.get(lesson),
    accept(lesson,receipt){
      pending.set(lesson,receipt)
      notify()
    },
    reconcile(lesson,receipt,questions){
      if(!receipt||pending.get(lesson)!==receipt)return
      const recorded=questions.find(q=>q.id===receipt.id)?.answer
      if(!recorded)return
      pending.delete(lesson)
      if(recorded===receipt.text)receipt.slot.finish(receipt.ticket,'answer')
      notify()
    },
  }
}

// A host can ignore cancellation or settle late. Bound both the caller's wait
// and the lifetime of the signal passed to all of the preflight checks and I/O.
export async function withSubmissionDeadline(parent,submit,ms=30000) {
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
