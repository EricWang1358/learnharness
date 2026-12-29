import {discoverLocalCourses} from './sync.js'

// One reader belongs to one workspace, primary directory and output root.
// Remember only course summaries and unresolved IDs, never native events.
// A small retry page also survives the host process restarting in between.
const batch=12
// An unanswered page rotates to the back with a smaller limit. Keep that
// limit on its IDs only: a single broken request must not slow every page.
function retryPage(waiting) {
  const page=[]
  let limit=batch
  for(const [id,size] of waiting){
    limit=Math.min(limit,size)
    if(page.length>=limit)break
    page.push(id)
  }
  return page
}

function union(fresh,previous) {
  const ids=new Set(fresh.map(c=>c.id).filter(Boolean))
  const dirs=new Set(fresh.map(c=>c.directory))
  return [...fresh,...previous.filter(c=>!ids.has(c.id)&&!dirs.has(c.directory))]
}

function response(value) {
  // Old local hosts returned an array. They still handle explicit ID pages.
  if(Array.isArray(value))return {courses:value,failures:[],retryIds:[],legacy:true}
  if(!Array.isArray(value?.courses)||!Array.isArray(value.failures)||!Array.isArray(value.retryIds))
    throw Error('课程列表暂不可用')
  return value
}

export function courseCatalog(call,workspace,output) {
  let courses=[], waiting=new Map(), legacy=false, cachedFiles
  return async function read(ids,signal,fallback) {
    const full=ids!==undefined
    const candidates=full?[...new Set(ids)]:retryPage(waiting)
    const pending=full?new Map(candidates.map(id=>[id,batch])):new Map(waiting)
    let unconfirmed=full?false:legacy
    let visible=courses, filePage=full&&!fallback?undefined:cachedFiles, failures=[], disconnected=false,verifyNotes=full
    try {
      await discoverLocalCourses(async(ws,page,signal)=>{
        const requested=page.sessionIds
        const result=response(await call(ws,{...page,diagnostics:true,...(verifyNotes&&{verifyNotes:true})},signal))
        verifyNotes=false
        signal.throwIfAborted()
        const fresh=result.courses.map(item=>({...item,course:item.directory.split('/').at(-1)}))
        // Every response contains the cumulative catalog, including
        // unresolved failures on earlier pages. A failed RPC may give us
        // no receipt at all. Leave unacknowledged pages queued in that case.
        failures=result.failures
        disconnected=failures.some(f=>f.kind==='catalog')
        // An old host cannot say which sessions it skipped. Replay the
        // initial IDs once, in small pages, without refilling on each poll.
        unconfirmed=!!result.legacy && (unconfirmed || requested.length>0)
        for(const id of requested)pending.delete(id)
        const retryIds=full && unconfirmed ? requested : result.retryIds
        for(const id of retryIds)if(!pending.has(id))pending.set(id,batch)
        if(failures.length || pending.size)visible=union(fresh,visible)
        else {visible=fresh;filePage=undefined}
      },workspace,output,candidates,signal)
    }catch{
      signal.throwIfAborted()
      disconnected=true
      if(!full){
        const size=Math.max(1,Math.floor(candidates.length/2))
        for(const id of candidates){
          pending.delete(id)
          pending.set(id,size)
        }
      }
    }
    signal.throwIfAborted()
    const reasons=[]
    if(disconnected)reasons.push('本机课程库暂不可用')
    if(unconfirmed)reasons.push('旧版宿主无法确认每个会话的导入结果，建议更新宿主插件')
    if(pending.size)reasons.push(pending.size+(unconfirmed?' 个会话待补读':' 个会话待同步'))
    const notes=failures.filter(f=>f.kind==='notes').length
    if(notes)reasons.push(notes+' 处课程文件未能读取')
    const skipped=failures.filter(f=>f.kind==='session'&&!f.retryable).length
    if(skipped)reasons.push(skipped+' 个会话无法导入')
    // Keep the verified file page separate from the shared catalog. Polls
    // keep its pagination without rereading files. Explicit scans can grow it.
    if(fallback && (filePage || disconnected && !visible.length)){
      try{
        const files=await fallback()
        if(files.status==='ready')filePage=files
        // Lost access or a different directory invalidates the file page,
        // including its actions. A foreground poll cannot verify it again.
        else if(files.invalidated)filePage={courses:[],reasons:[files.message]}
        else if(files.message)reasons.push(files.message)
      }catch{ /* A failed fallback cannot erase the queued session IDs. */ }
    }
    signal.throwIfAborted()
    courses=visible
    cachedFiles=filePage
    waiting=pending
    legacy=unconfirmed
    if(filePage)reasons.push(...filePage.reasons)
    return {status:'ready',courses:filePage?union(courses,filePage.courses):courses,
      reasons,incomplete:!!reasons.length,more:filePage?.more,
      autoRetry:disconnected || pending.size>0 || failures.some(f=>f.retryable)}
  }
}
