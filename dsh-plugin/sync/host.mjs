import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {courseFromText, initialRequest, messages} from '../src/lesson.js'
import {validBinding,validRoot} from '../src/course-files.js'
import {allLearningHeatmap,checkWriter,classroomSearch,digest,exerciseVersion,learningHeatmap,withBook,workspaceKey} from './store.mjs'
import {createCatalog} from './catalog.mjs'
import {activeSharedReview,attemptSequence,lessonProjection,pluginSource} from './plugin.mjs'
import {createSessionProjections} from './session-projections.mjs'
import {retryBusy} from './busy.mjs'
import {lessonContext,teacherContext} from './context.mjs'
import {draftTextLimit,retestAnswerLimit} from '../src/answer-limits.js'

const endpoint='learnharness/sync'
const requireValue=value=>{if(!value)throw new Error('当前工作区不可用。')}
const isId=value=>typeof value==='string' && value.length>0 && value.length<=160
const own=(registry,ws,id)=>ws.sessionIds.includes(id) && !registry.archivedSessionIds.includes(id)
// Match DSH's workspace feed. Additional roots are not classroom identities.
const location=(registry,ws)=>ws.defaultEnvironmentId ? registry.environments.mainDirectory(ws.defaultEnvironmentId) : ws.path
const same=(a,b)=>typeof b==='string' && path.isAbsolute(b) && !path.relative(a,b)
const userMessage=text=>{
  const name='learnharness-sync'
  const sections=Object.freeze([Object.freeze({name,text})])
  const content=Object.freeze([Object.freeze({type:'text',text})])
  return Object.freeze({role:'user',id:randomUUID(),content,source:Object.freeze({kind:name,form:'snapshot',sections})})
}

function rootOf(registry,payload) {
  requireValue(isId(payload.workspaceId))
  const ws=registry.get(payload.workspaceId)
  requireValue(ws && ws.id===payload.workspaceId)
  const root=location(registry,ws)
  requireValue(same(root,payload.workspacePath))
  return {ws,root,key:workspaceKey(root)}
}

function member(registry,session) {
  const h=session?.header
  if(!h || h.isSeeded || h.parentSession || h.origin || !h.cwd)return
  const ws=registry.list().find(w=>own(registry,w,h.id) && same(location(registry,w),h.cwd))
  if(ws)return location(registry,ws)
}

async function firstRequest(session,signal) {
  // Look only at the start of a previously unseen session. No need to
  // materialize a long unrelated conversation just to reject its first turn.
  const end=session.seq
  if(!Number.isSafeInteger(end))return initialRequest(await session.readEvents())
  for(let i=0;i<end;i+=32){
    signal.throwIfAborted()
    const first=initialRequest(await session.readEvents(i,Math.min(end,i+32)))
    if(first)return first
  }
}

export function createSync(ctx,base) {
  const registry=ctx.workspaceRegistry
  const bound=new WeakMap()
  const delivered=new WeakMap()
  const publishing=new WeakMap()
  const read=(root,fn)=>withBook(root,fn,base)
  const {load,publishPlugin,confirmedHash}=createSessionProjections()

  async function fromSession(ws,root,id) {
    if(!isId(id)||!own(registry,ws,id))return
    const live=ctx.get('sessions')?.get(id)
    const snap=await load(root,id,async()=>{
      const handle=live || await ctx.get('sessionPersistence')?.open(id,'read')
      // A missing read handle is a transient failure for a registered id.
      requireValue(handle)
      try {
        if(handle.header?.id!==id || member(registry,handle)!==root)return
        const events=live?await live.readEvents():(await handle.read()).events
        if(handle.header?.id===id && member(registry,handle)===root)return events
      } finally { if(!live)await handle.close() }
    })
    const current=registry.get(ws.id)
    if(!current || location(registry,current)!==root || !own(registry,current,id))return
    if(live){
      if(live.header?.id!==id || member(registry,live)!==root)return
      bound.set(live,snap?.directory || false)
    }
    return snap
  }

  const catalog=createCatalog(read,fromSession,publishPlugin,confirmedHash,base)
  async function searchTarget({space,source,channel,row}){
    if(channel!=='plugin')return
    const ws=registry.get(space.id)
    if(!ws||location(registry,ws)!==space.root)return
    const sessionId=ws.sessionIds.find(id=>own(registry,ws,id)&&pluginSource(id)===source)
    if(!sessionId)return
    const snap=await fromSession(ws,space.root,sessionId)
    const index=snap?.rows.findIndex(r=>r.id===row.id&&r.text===row.text)
    if(!(index>=0))return
    return {sessionId,directory:snap.directory,course:snap.directory.split('/').at(-1),searchAnchor:index,workspaceId:space.id}
  }
  async function request(payload,signal) {
    signal?.throwIfAborted()
    if(payload.action==='classroom-search'){
      const scoped=payload.workspaceId!==undefined||payload.workspacePath!==undefined
      const spaces=(scoped?[rootOf(registry,payload).ws]:registry.list()).map(ws=>{
        try{return {id:ws.id,root:location(registry,ws)}}catch{return {id:ws.id}}
      })
      return classroomSearch(spaces,payload,base,signal,searchTarget)
    }
    if(payload.action==='learning-heatmap-all'){
      const roots=registry.list().map(ws=>{
        try{return location(registry,ws)}catch{return null}
      })
      return allLearningHeatmap(roots,base,signal)
    }
    const {root,ws,key}=rootOf(registry,payload)
    const {action,output='DSHLearn',sessionIds=[],directory,sessionId}=payload
    if(action==='learning-heatmap')return learningHeatmap(root,base)
    if(action==='list'){
      requireValue(typeof output==='string' && validRoot(output) && Array.isArray(sessionIds) && sessionIds.length<=250)
      return catalog({
        scope:JSON.stringify([payload.workspaceId,key,output]),root,output,sessionIds,diagnostics:payload.diagnostics===true,
        signal,verifyNotes:payload.verifyNotes===true,
        confirm:()=>{signal?.throwIfAborted();requireValue(rootOf(registry,payload).key===key)},
        owner(id){
          const current=registry.get(payload.workspaceId)
          if(current?.id===payload.workspaceId && location(registry,current)===root &&
            isId(id) && own(registry,current,id))return current
        },
      })
    }
    const drafts=action==='answer-drafts'
    requireValue((action==='view'||action==='review-decision'||action==='retest-record'||drafts) && typeof directory==='string' &&
      validBinding({course:directory.split('/').at(-1),topic:'',directory}))
    let committed,retrying=false
    return retryBusy(async()=>{
      const current=rootOf(registry,payload)
      requireValue(current.key===key && current.root===root)
      // While another writer still owns the book, do not reload the entire
      // native journal on every timer tick. Re-read once it can be published.
      if(retrying)checkWriter(root,base)
      retrying=true
      const snap=sessionId ? await fromSession(current.ws,root,sessionId) : undefined
      signal?.throwIfAborted()
      requireValue(!sessionId || snap?.directory===directory)
      const latest=rootOf(registry,payload)
      requireValue(latest.key===key && latest.root===root && (!sessionId || own(registry,latest.ws,sessionId)))
      return read(root,book=>lessonRequest(book,snap))
    },{signal})

    function lessonRequest(book,snap){
      const id=snap ? publishPlugin(book,snap) : book.byPath(directory)
      if(action==='retest-record')requireValue(id)
      if(!id)return null
      const sourceUnconfirmed=!!snap && !confirmedHash(snap)
      if(drafts){
        requireValue(!sourceUnconfirmed)
        const {native,command}=payload
        requireValue(typeof native==='undefined' || (typeof native==='string' && snap?.pendingDraft?.binding===native))
        return book.drafts(id,command,native?snap.pendingDraft.native:undefined)
      }
      let notesUnavailable=false
      // A reader might encounter a lock after the decision committed. In
      // that case retry just the read, never the learner's mutation.
      if(committed){
        requireValue(committed===id && !sourceUnconfirmed)
      }else if(action==='review-decision'){
        requireValue(snap && !sourceUnconfirmed && payload.courseId===id && isId(payload.version))
        book.decide(id,payload.version,payload.serial,payload.decision)
        committed=id
      }else if(action==='retest-record'){
        requireValue(!sourceUnconfirmed && payload.courseId===id && payload.retest)
        book.recordRetest(id,payload.version,payload.retest)
        committed=id
      }else{
        try{book.refreshNotes(id,directory)}catch{notesUnavailable=true}
        if(!sourceUnconfirmed && !notesUnavailable && payload.version && book.version(id)===payload.version)return {unchanged:true}
      }
      const owner=!sourceUnconfirmed && snap?.attempts.some(q=>q.review) ? confirmedHash(snap) : undefined
      const history=book.view(id,snap?.source,owner)
      if(!history)return null
      // Return native question sequence numbers only to the verified owner.
      const passed=[]
      const {reopened:withdrawals,...visible}=history
      const revoked=new Set(withdrawals?.map(q=>q.id))
      const reopened=[],cards=[]
      // The client already has this session's answers. Only map native
      // sequence numbers for original retriable exercises, never a variation
      // or ungraded card. An absent map also identifies older hosts.
      const originals={}
      if(snap && !sourceUnconfirmed){
        for(const q of snap.attempts){
          const seq=attemptSequence(q),id=q.id
          if(!Number.isSafeInteger(seq))continue
          if(q.grade!=='correct' && q.grade!=='ungraded')originals[seq]=id
          if(history.reviews[id]?.outcome==='independent')passed.push(seq)
          else if(revoked.has(id))reopened.push({seq,id})
          else continue
          cards.push([seq,q.question,q.options??[],!!q.multiple,q.review?.outcome==='independent'])
        }
      }
      // Bind the overlay to the host's exercises, not just a journal offset.
      // Older Web views can compare the exact matched cards instead of a
      // digest. Include no unrelated exercises, answers or grade text.
      if(cards.length){
        cards.sort((a,b)=>a[0]-b[0])
        visible.gradeStamp=digest(JSON.stringify(cards))
        if(payload.includeGradeCards===true)visible.gradeCards=cards
      }
      if(reopened.length)visible.reopened=reopened
      return {...visible,passed,answerDrafts:true,...(!sourceUnconfirmed && {originals}),
        ...(notesUnavailable && {notesUnavailable}),...(sourceUnconfirmed && {sourceUnconfirmed}),
        ...(snap && !sourceUnconfirmed && {corrections:book.corrections(id)})}
    }
  }

  async function publish(session,signal) {
    const root=member(registry,session)
    if(!root || bound.get(session)===false)return
    const id=session.header.id
    const snap=await load(root,id,()=>session.readEvents())
    if(!snap || session.header.id!==id || member(registry,session)!==root)return
    bound.set(session,snap.directory)
    await retryBusy(()=>{
      if(session.header?.id!==id || member(registry,session)!==root)return
      return read(root,book=>publishPlugin(book,snap))
    },{signal})
  }

  function observe(session,event) {
    if(!['user/message','assistant/message','turn/end'].includes(event.type))return
    if(event.type==='user/message'){
      if(event.data.source?.kind!=='user')return
      const start=courseFromText(messages([{event}]).rows[0]?.text||'')
      if(!validBinding(start) && !bound.get(session))return
    }else if(!bound.get(session))return
    // Coalesce bursts of native events. Only a shared-book write retries,
    // never the original turn, and no superseded snapshot can win later.
    publishing.get(session)?.abort()
    const controller=new AbortController()
    publishing.set(session,controller)
    void publish(session,controller.signal).catch(()=>{}).finally(()=>{
      if(publishing.get(session)===controller)publishing.delete(session)
    })
  }

  async function before({agent,signal},next) {
    const decision=await next()
    if(decision.kind==='reject'||signal.aborted || !decision.messages.some(m=>m.source.kind==='user'))return decision
    try {
      const session=agent.session
      const root=member(registry,session)
      if(!root || bound.get(session)===false)return decision
      let directory=bound.get(session)
      if(!directory){
        const first=await firstRequest(session,signal)
        const initial=decision.messages.find(m=>m.source.kind==='user')
        const meta=first ? first.meta : initialRequest([{type:'user/message',seq:0,data:initial}])?.meta
        if(!validBinding(meta)){ if(first)bound.set(session,false);return decision }
        directory=meta.directory
        if(first)bound.set(session,directory)
      }
      if(signal.aborted || member(registry,session)!==root)return decision
      const input=decision.messages.findLast(m=>m.source.kind==='user')
      const prompt=messages([{event:{type:'user/message',seq:0,data:input}}]).rows[0]?.text||''
      // A supplement refers exclusively to an answer in this journal.
      // Foreign material may contain another response to the same problem.
      if(/^【补充批改 #\d+】/u.test(prompt))return decision
      const topic=courseFromText(prompt)?.topic ?? prompt
      const retest=topic.startsWith('【跨端复测')
      const selected=/^【跨端复测 #([a-f0-9]{64})】/u.exec(topic)?.[1] ?? ''
      const previous=delivered.get(session)
      const action=/^【(先问老师|作答|我还不会|跳过|复测) #(\d+)】/u.exec(prompt)
      const follow=previous?.retest && action?.[1]
      let history,events
      try {
        history=read(root,book=>{
          const id=book.byPath(directory)
          return id ? book.view(id,pluginSource(session.header.id),true,{forLesson:true}) : undefined
        })
      } catch {
        if(!retest && !follow)return decision
      }
      // A local pass is part of the teacher's original transcript. Supply
      // the correction only while the same exercise is still open here.
      if(history?.reopened?.length){
        events=await session.readEvents()
        const live=lessonProjection(session.header.id,events)
        if(signal.aborted || member(registry,session)!==root)return decision
        if(live?.directory===directory){
          const versions=new Set(live.attempts.filter(q=>q.review?.outcome==='independent').map(exerciseVersion))
          for(const q of history.reopened)if(versions.has(exerciseVersion(q)))history.attempts.push(q)
        }
      }
      const context=lessonContext(history)
      // Mark this version seen even for unavailable retests. Never append
      // the same history's answers to a retry or the very next learner step.
      const version=history?digest(context):null
      if(!retest){
        if(!context && !follow)return decision
        // Even a new foreign snapshot may repeat old answers. Advance the
        // baseline silently during help/submission or on recovery from a
        // missing book (null version). Asking for help keeps the card open.
        if(follow || previous?.version===null || previous?.version===version){
          delivered.set(session,{version,retest:follow==='先问老师' || follow==='复测'})
          return decision
        }
        // Before injecting changed history, also cover cold hosts, free
        // text answers and children of a previously shared card.
        events??=await session.readEvents()
        if(signal.aborted || member(registry,session)!==root)return decision
        if(activeSharedReview(events,action && Number(action[2]))){
          delivered.set(session,{version,retest:!action || ['先问老师','复测'].includes(action[1])})
          return decision
        }
      }
      const text=retest?teacherContext(history,selected):context
      if(text){
        delivered.set(session,{version,retest})
        return {...decision,messages:[...decision.messages,userMessage(text)]}
      }
    } catch { /* A missing book must not prevent teaching. */ }
    return decision
  }
  return {request,observe,before}
}

// The transport limit covers the envelope, not the encoded contents of
// validated answer fields. One UTF-16 unit can take six JSON characters.
// Only an answer OR a thought and an optional follow-up fit a v1 record.
const envelopeLimit=65536
function answerSize(payload){
  const size=(s,limit)=>{
    requireValue(typeof s==='string' && s.length<=limit)
    return JSON.stringify(s).length-2
  }
  if(payload?.action==='retest-record' && payload.retest?.answer!==undefined)
    return size(payload.retest.answer,retestAnswerLimit)
  const command=payload?.command
  if(payload?.action!=='answer-drafts'||!['save','queue','claim'].includes(command?.op)||!command.value)return 0
  const {text,thinking,followup}=command.value
  requireValue(!text||!thinking)
  return size(text,draftTextLimit)+size(thinking,draftTextLimit)+size(followup,draftTextLimit)
}

export function syncRoute(api) {
  return {
    path:'/api/'+endpoint,methods:['POST'],requestBody:'buffered',
    async fetch(request) {
      // DSH exact routes are owner-only; keep method & payload validation
      // local as well. Never return host paths or exception messages.
      let rpcId=''
      try {
        const raw=await request.text()
        requireValue(raw.length<=envelopeLimit+2*6*draftTextLimit)
        const body=JSON.parse(raw)
        requireValue(body.type==='client-request' && body.method===endpoint && isId(body.rpcId))
        requireValue(raw.length<=envelopeLimit || raw.length-answerSize(body.payload)<=envelopeLimit)
        rpcId=body.rpcId
        const value=await api.request(body.payload,request.signal)
        return Response.json({type:'server-response',rpcId,result:{ok:true,value}})
      } catch {
        return Response.json({type:'server-response',rpcId,result:{ok:false,
          error:{code:'gateway/internal',message:'本机课程同步暂不可用，请核对所选工作区。',details:{}}}})
      }
    },
  }
}

export function installSync(ctx) {
  const api=createSync(ctx)
  ctx.connection.fetch.register(syncRoute(api))
  ctx.on('session/event',api.observe)
  ctx.on('agent/pre-step',api.before,{prepend:true})
}
