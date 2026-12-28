// SQLite reports BUSY and LOCKED as primary codes 5 and 6. Do not spend
// the busy timeout again on every subsequent source in the same request.
const locked=error=>error?.code==='ERR_SQLITE_ERROR' && [5,6].includes(error.errcode & 255)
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

// Only confirmed revision numbers, failed session IDs and the last public
// catalog survive requests. No events, notebook text or error messages.
export function createCatalog(read,fromSession){
  const scopes=new Map()
  return request=>{
    const {scope}=request
    const state=scopes.get(scope) || {pending:new Map(),confirmed:new Map()}
    scopes.delete(scope)
    scopes.set(scope,state)
    // Polling windows can overlap. Serialize within this one scope so an
    // older failure cannot put a newly delivered session back in the queue.
    const result=(state.tail || Promise.resolve()).then(()=>scan(state,request,read,fromSession))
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

async function scan(state,{root,output,sessionIds,diagnostics,owner,confirm},read,fromSession){
  confirm()
  const pending=new Map(state.pending)
  for(const id of pending.keys())if(!owner(id))pending.delete(id)
  const snapshots=[]
  for(const id of sessionIds.length?new Set(sessionIds):nextPage(pending)){
    const ws=owner(id)
    if(!ws)continue
    // A failure goes to the tail. Success, non-lessons and removed sessions
    // only clear their own entry, never a different page's retry.
    pending.delete(id)
    try{
      const snap=await fromSession(ws,root,id)
      if(!snap)continue
      snapshots.push({id,snap})
      if(state.confirmed.get(id)!==snap.revision)pending.set(id,true)
    }catch(error){pending.set(id,retryable(error))}
  }
  // Revalidate after asynchronous native reads, including the empty-page case.
  confirm()
  for(const id of pending.keys())if(!owner(id))pending.delete(id)
  if(sessionIds.length)for(const id of state.confirmed.keys())if(!owner(id))state.confirmed.delete(id)
  const failures=[]
  const noteFailure=()=>failures.push({kind:'notes',retryable:true})
  try{
    state.courses=read(root,book=>{
      let busy=false
      // After a host restart the in-memory revision cache is cold. Check
      // existing sources first so unchanged ones take the read-only fast
      // path before the first new course encounters a competing writer.
      const existing=[],fresh=[]
      for(const item of snapshots){
        const known=state.confirmed.has(item.id) || book.bySource(item.snap.source)
        if(known)existing.push(item)
        else fresh.push(item)
      }
      for(const {id,snap} of [...existing,...fresh]){
        if(!owner(id))continue
        if(busy){
          if(state.confirmed.get(id)!==snap.revision || !book.bySource(snap.source))pending.set(id,true)
          continue
        }
        try{
          book.publish(snap)
          state.confirmed.set(id,snap.revision)
          pending.delete(id)
        }catch(error){
          busy=locked(error)
          pending.set(id,retryable(error))
        }
      }
      let notes=[]
      try{notes=book.scanNotes(output,noteFailure)}catch{noteFailure()}
      for(const note of notes){
        if(busy){noteFailure();continue}
        try{book.publish(note)}catch(error){busy=locked(error);noteFailure()}
      }
      return book.list().filter(course=>output==='DSHLearn'||course.directory.startsWith(output+'/'))
    })
  }catch{
    failures.push({kind:'catalog',retryable:true})
  }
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
