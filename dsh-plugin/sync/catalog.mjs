import {setImmediate as yieldTurn} from 'node:timers/promises'
import {inspectNotes,notePlan,noteBatches,confirmNotes} from './note-index.mjs'
import {noteWriter} from './note-writer.mjs'
import {locked,retryBusy} from './busy.mjs'

const retryable=error=>!(error instanceof RangeError ||
  ['ERR_INVALID_ARG_TYPE','ERR_INVALID_ARG_VALUE','ERR_OUT_OF_RANGE'].includes(error?.code))
const retryLimit=12
const idleLimit=32

function nextPage(pending){
  const ids=[]
  for(const [id,retry] of pending){
    if(retry)ids.push(id)
    if(ids.length===retryLimit)break
  }
  return ids
}

// Keep only failed IDs, confirmed notebook signatures and public summaries
// here. Native projection receipts are owned by the bounded session cache.
export function createCatalog(read,fromSession,publishPlugin,confirmedHash,base){
  const scopes=new Map()
  return request=>{
    const {scope}=request
    const state=scopes.get(scope) || {pending:new Map()}
    scopes.delete(scope)
    scopes.set(scope,state)
    // Polling windows can overlap. Serialize within this one scope so an
    // older failure cannot put a newly delivered session back in the queue.
    const result=(state.tail || Promise.resolve()).then(()=>scan(state,request,read,fromSession,publishPlugin,confirmedHash,base))
    const settle=()=>{
      if(state.tail!==tail)return
      state.tail=undefined
      // Keep active requests and unresolved retries, especially for legacy
      // clients which do not carry a second copy of the pending IDs.
      if(scopes.size>idleLimit)for(const [key,entry] of scopes){
        if(!entry.tail && !entry.pending.size)scopes.delete(key)
        if(scopes.size<=idleLimit)break
      }
    }
    const tail=result.then(settle,settle)
    state.tail=tail
    return result
  }
}

async function scan(state,{root,output,sessionIds,diagnostics,owner,confirm,signal,verifyNotes},read,fromSession,publishPlugin,confirmedHash,base){
  confirm()
  const pending=new Map(state.pending)
  for(const id of pending.keys())if(!owner(id))pending.delete(id)
  const snapshots=[]
  for(const id of sessionIds.length?new Set(sessionIds):nextPage(pending)){
    signal?.throwIfAborted()
    const ws=owner(id)
    if(!ws)continue
    // A failure goes to the tail. Success, non-lessons and removed sessions
    // only clear their own entry, never a different page's retry.
    pending.delete(id)
    try{
      const snap=await fromSession(ws,root,id)
      if(!snap)continue
      snapshots.push({id,snap})
      pending.set(id,true)
    }catch(error){pending.set(id,retryable(error))}
  }
  // Revalidate after asynchronous native reads, including the empty-page case.
  confirm()
  for(const id of pending.keys())if(!owner(id))pending.delete(id)
  const failures=[]
  const noteFailure=()=>failures.push({kind:'notes',retryable:true})
  let busy=false
  try{
    if(snapshots.length){
      // After a host restart the in-memory revision cache is cold. Check
      // existing sources first so unchanged ones take the read-only fast
      // path before the first new course encounters a competing writer.
      const existing=[],fresh=[]
      const states=await retryBusy(()=>{
        confirm()
        return read(root,book=>book.checkPluginPage(snapshots.map(({snap})=>({snap,hash:confirmedHash(snap,{replay:true})}))))
      },{signal})
      for(const [i,item] of snapshots.entries()){
        if(states[i]==='confirmed')pending.delete(item.id)
        else if(states[i]==='stored')existing.push(item)
        else fresh.push(item)
      }
      for(const group of [existing,fresh]){
        for(let i=0;i<group.length && !busy;i+=8){
          await yieldTurn()
          confirm()
          const slice=group.slice(i,i+8)
          const write=book=>{
            for(const {id,snap} of slice){
              if(!pending.has(id))continue
              if(!owner(id)){pending.delete(id);continue}
              try{
                publishPlugin(book,snap)
                const acknowledge=()=>confirmedHash(snap)?pending.delete(id):pending.set(id,false)
                if(book.afterCommit)book.afterCommit(acknowledge)
                else acknowledge()
              }catch(error){
                if(locked(error))throw error
                pending.set(id,retryable(error))
              }
            }
          }
          try{
            await retryBusy(()=>{
              confirm()
              return read(root,book=>group===fresh?book.batchPlugins(write):write(book))
            },{signal})
          }catch(error){
            if(!locked(error))throw error
            busy=true
          }
        }
      }
    }
    let inspection
    try{inspection=await inspectNotes(root,output,signal,noteFailure)}catch{noteFailure()}
    confirm()
    const list=book=>book.list().filter(course=>output==='DSHLearn'||course.directory.startsWith(output+'/'))
    const {next,dirty,courses}=read(root,book=>{
      const plan=inspection?notePlan(inspection,book.noteIndex(output),state.notes,verifyNotes,noteFailure):
        {next:new Map(),dirty:[]}
      return {...plan,courses:plan.dirty.length?undefined:list(book)}
    })
    if(dirty.length){
      const writer=busy?undefined:await noteWriter(root,base,read,dirty)
      try{
        for(const batch of noteBatches(dirty)){
          if(busy){batch.forEach(noteFailure);continue}
          await yieldTurn()
          confirm()
          let results
          try{
            results=await retryBusy(()=>{
              confirm()
              return writer.write(batch.map(item=>item.directory))
            },{signal})
          }
          catch(error){busy=locked(error);results=new Map()}
          await confirmNotes(batch,results,next,noteFailure)
        }
      }finally{await writer?.close()}
    }
    confirm()
    state.courses=courses??read(root,list)
    state.notes=next
  }catch{
    confirm()
    state.notes=undefined
    failures.push({kind:'catalog',retryable:true})
  }
  for(const id of pending.keys())if(!owner(id))pending.delete(id)
  state.pending=pending
  if(!diagnostics && !state.courses)throw Error('本机课程目录暂不可用，请重试。')
  const courses=structuredClone(state.courses || [])
  if(!diagnostics)return courses
  const retryIds=[]
  for(const [id,retryable] of pending){
    failures.push({kind:'session',id,retryable})
    if(retryable)retryIds.push(id)
  }
  return {courses,failures,retryIds}
}
