import {validBinding} from './course-files.js'
import {lessonDraftKey} from './draft.js'
import {openingReceipt,withOpeningLock} from './opening-receipt.js'
import {courseFromText, initialRequest, lessonTitle, titlePrefix} from './lesson.js'

const key = (ws, name) => JSON.stringify(['learnharness-v1', ws.workspaceId, ws.path, name])
export function readCache(storageKey, fallback) {
  try { return JSON.parse(window.localStorage.getItem(storageKey)) ?? fallback } catch { return fallback }
}
export function writeCache(storageKey, value) {
  try {
    if (value === undefined) window.localStorage.removeItem(storageKey)
    else window.localStorage.setItem(storageKey, JSON.stringify(value))
    return true
  } catch { return false }
}

export function remember(ws, course, sessionId) {
  writeCache(key(ws,sessionId),{course:course.course,directory:course.directory})
}

// A v1 draft is keyed by native session, not by directory. A temporary
// gap in the journal must not turn a known course into a title-only match.
function savedBinding(workspace,sessionId) {
  const saved=readCache(key(workspace,sessionId))
  const course=saved?.course, directory=saved?.directory
  if(validBinding({course,directory,topic:''}))return {course,directory}
}

export function changedDirectory(workspace,sessionId,meta) {
  const prior=savedBinding(workspace,sessionId)
  return !!prior && prior.directory!==meta.directory
}

// Naming is optional on older hosts. An accepted opening remains accepted
// even if the host throws immediately, rejects later or never replies.
export async function renameLesson(session,course) {
  try { await session.rename?.(lessonTitle(course)) } catch { /* The journal owns the binding. */ }
}

export function desktopSurface(host=globalThis.window) {
  // DSH Desktop denies window.open('about:blank'). Do not send a second
  // navigation to the OS or touch any of Desktop's privileged bridge methods.
  return !!host?.dshDesktopBoot || /\bElectron\/\d/i.test(host?.navigator?.userAgent || '')
}

export function markUnverified(ctx, workspace, sessionId) {
  const item = ctx.sessions.list?.getSnapshot()?.byId?.[sessionId]
  if (item && stillOwned(ctx, workspace, sessionId)) {
    writeCache(key(workspace,sessionId),{...savedBinding(workspace,sessionId),unverifiedAt:item.updatedAt || 0})
  }
}

// In a cold Desktop client the catalog can have ids before it has the titles.
// Refresh only public summary projections. Never open unrelated conversations
// or use message search to discover a course. Bound fan-out even on big profiles.
const projectionRequests = new WeakMap()
export async function refreshLessonTitles(ctx, workspaces, signal) {
  const sessions = ctx.sessions
  if (typeof sessions.refreshProjections !== 'function' || signal.aborted) return
  const byId = sessions.list.getSnapshot()?.byId
  if (!byId) return
  const candidates = workspaces.flatMap(ws => (ws.sessionIds || []).flatMap(id => {
    const item = byId[id]
    if (!item || item.blank || item.parentId || item.title || item.running || item.id !== id) return []
    return [{ws,id,time:item.updatedAt || 0}]
  })).sort((a,b) => b.time - a.time)
  const selected = []
  for (const item of candidates) {
    if (stillOwned(ctx,item.ws,item.id)) selected.push(item)
    if (selected.length === 12) break
  }
  let inflight = projectionRequests.get(sessions)
  if (!inflight) projectionRequests.set(sessions,inflight=new Map())
  async function worker() {
    while (!signal.aborted && selected.length) {
      const {ws,id} = selected.shift()
      if (!stillOwned(ctx,ws,id)) continue
      if (!inflight.has(id)) {
        const request = Promise.resolve().then(() => sessions.refreshProjections(id))
          .catch(() => {}).finally(() => inflight.delete(id))
        inflight.set(id,request)
      }
      await inflight.get(id)
    }
  }
  await Promise.all([worker(),worker()])
}
export function recent(ctx, ws, archived=[]) {
  const sessions = ctx.sessions.list?.getSnapshot()?.byId
  if (!sessions) return []
  const hidden = new Set(archived)
  const counts = new Map()
  const rows = (ws.sessionIds || []).flatMap(id => {
    if (hidden.has(id)) return []
    const item = sessions[id]
    if (!item || item.parentId || item.blank || item.id !== id) return []
    const local = readCache(key(ws,id))
    if (local?.unverifiedAt === (item.updatedAt || 0)) return []
    const name = typeof local?.course === 'string' ? local.course : item.title?.startsWith(titlePrefix) ? item.title.slice(titlePrefix.length) : ''
    if (!name) return []
    counts.set(name,(counts.get(name)||0)+1)
    const lastPrompt = item.projectionValues?.sessionListMetadata?.lastPromptAt
    return [{sessionId:id,course:name,directory:local?.directory,
      time:Number.isFinite(lastPrompt) && lastPrompt>0 ? lastPrompt : item.updatedAt || 0}]
  }).sort((a,b)=>b.time-a.time)
  // A failed start and a completed lesson can have exactly the same title.
  // Use only public summary fields. Do not read either journal to label a row.
  const seen = new Map()
  for (const row of rows) {
    if (counts.get(row.course)<2) continue
    const date = new Date(row.time)
    const pad = n => String(n).padStart(2,'0')
    const stamp = row.time>0 && Number.isFinite(date.getTime())
      ? [date.getMonth()+1,date.getDate()].map(pad).join('/')+' '+[date.getHours(),date.getMinutes()].map(pad).join(':') : ''
    const choice = sessions[row.sessionId].projectionValues?.modelSelection?.lastUsed?.model
    const model = typeof choice==='string' && /^[\w./:-]{1,100}$/.test(choice) ? choice.split('/').at(-1) : ''
    const label = [stamp,model].filter(Boolean).join(' · ') || '同名会话'
    const key = JSON.stringify([row.course,label])
    const n = (seen.get(key)||0)+1
    seen.set(key,n)
    row.detail = n>1 || !stamp ? label+' #'+n : label
  }
  return rows
}

function excludedSession(ctx, snapshot, sessionId) {
  return snapshot.archivedSessionIds?.includes(sessionId) ||
    ctx.sessions.list?.getSnapshot()?.byId?.[sessionId]?.parentId ||
    ctx.sessions.subagentAddress?.(sessionId)
}

export function stillOwned(ctx, workspace, sessionId) {
  const snapshot = ctx.workspaces.list.getSnapshot()
  const actual = snapshot.items?.find(row=>row.workspaceId === workspace.workspaceId)
  return snapshot.phase === 'ready' && snapshot.state === 'idle' && actual?.path === workspace.path &&
    actual.sessionIds?.includes(sessionId) && !excludedSession(ctx,snapshot,sessionId)
}

// create() can resolve before a host lists its new blank session. Once it
// has appeared, losing that membership during setup is no longer harmless.
function launchGuard(ctx, workspace, sessionId, listed, meta) {
  return (native,accepted=false)=>{
    const snapshot=ctx.workspaces.list.getSnapshot()
    let here=false, elsewhere=false
    for(const row of snapshot.items || []){
      if(!row.sessionIds?.includes(sessionId))continue
      if(row.workspaceId===workspace.workspaceId && row.path===workspace.path)here=true
      else elsewhere=true
    }
    // Even a blank id may have a v1 answer attached to an old exercise.
    // A matching course name or identical new question cannot reassign it.
    const rebound=changedDirectory(workspace,sessionId,meta)
    if(rebound && !accepted)throw Error('这条会话的课程目录已变更。请在 DSH 核对原会话。')
    if(native?.removed || elsewhere || (listed && !here) || rebound || excludedSession(ctx,snapshot,sessionId)){
      throw Error(accepted
        ? 'DSH 已接收开课请求，但会话归属已变更。请先在 DSH 核对原会话，避免重复发送。'
        : '会话已移除、归档或变更归属，请刷新课程列表。')
    }
    if(native && !accepted && native.openState!=='open')throw Error('会话未能就绪，请检查 DSH 连接。')
    listed ||= here
  }
}

// Titles and browser hints are advisory. Confirm the original user request before opening
// a prior class. Older pages are taken from the native journal, never the private log files.
export async function originalLesson(binding, signal) {
  let window = binding.eventSource.getSnapshot()
  while (window.hasMore) {
    signal.throwIfAborted()
    const previous = window.entries[0]?.event?.seq
    await binding.session.loadOlder()
    window = binding.eventSource.getSnapshot()
    if (window.hasMore && previous === window.entries[0]?.event?.seq) throw Error('DSH 暂时没有返回较早的课堂记录，请重新打开。')
  }
  const meta = initialRequest(window.entries.map(e=>e.event))?.meta
  return validBinding(meta) ? meta : undefined
}

// A retained session can be replayed in place under the same native id.
// Only the first real user entry can identify its course. A partial page,
// blank session, or a newly authored opening topic is not a different course.
export function directoryConflict(history, meta) {
  if (history.hasMore) return false
  const first=history.entries.find(({event})=>event?.type==='user/message' && event.data?.source?.kind==='user')
  const actual=first && initialRequest([first.event])?.meta
  // An image or unrelated native prompt can consume a formerly blank
  // session. Never treat a later classroom request as its initial binding.
  return !!first && (!validBinding(actual) || actual.directory!==meta.directory)
}

// An older launcher or a user rename may have left no recognisable title.
// Only probe the particular conversation the learner has already opened.
export async function identifyActiveLesson(ctx, workspace, sessionId, signal) {
  if (!stillOwned(ctx,workspace,sessionId)) return
  const item=ctx.sessions.list?.getSnapshot()?.byId?.[sessionId]
  if (!item || item.blank || item.parentId) return
  const meta=await ctx.sessions.using(sessionId,{source:'learnharness',signal},ref=>originalLesson(ref.binding,signal))
  signal.throwIfAborted()
  if(!meta || !stillOwned(ctx,workspace,sessionId) || changedDirectory(workspace,sessionId,meta)) return
  remember(workspace,meta,sessionId)
  return {sessionId,course:meta.course,directory:meta.directory,time:item.updatedAt||0}
}

export async function findLesson(ctx, workspace, target, signal, specified) {
  const list = recent(ctx, workspace, ctx.workspaces.list.getSnapshot().archivedSessionIds)
  const choices = specified ? [{sessionId:specified}] :
    list.filter(row=>row.course === target.course && (!row.directory || row.directory === target.directory))
  let rebound=false
  for (const {sessionId} of choices) {
    if (!stillOwned(ctx,workspace,sessionId)) continue
    const meta = await ctx.sessions.using(sessionId,{source:'learnharness',signal},ref=>originalLesson(ref.binding,signal))
    signal.throwIfAborted()
    if (!meta) markUnverified(ctx,workspace,sessionId)
    if (meta && changedDirectory(workspace,sessionId,meta)) {
      rebound=true
      continue
    }
    if (meta && meta.course === target.course && (meta.directory===target.directory || (specified && !target.directory))) {
      return {sessionId,meta}
    }
  }
  if (specified) {
    const error = Error(rebound ? '这条会话的课程目录已变更。请在 DSH 核对原会话。' :
      '这条会话没有可核对的开课记录。请先在 DSH 查看排队消息或重试。')
    if (stillOwned(ctx,workspace,specified)) error.originalSessionId=specified
    throw error
  }
}

// A DSH catalog refresh temporarily sets routable to null, even if the native
// picker already shows the saved selection. Wait for this directory only.
export async function waitForModel(directory, signal, timeout=10000) {
  signal.throwIfAborted()
  const {store} = directory
  const unresolved = () => {
    const state = store.getSnapshot()
    return state.routable == null && state.status!=='error' && !state.pending && state.status!=='selecting'
  }
  if (!unresolved()) return
  let unsubscribe, timer, abort
  try {
    await new Promise((resolve,reject)=>{
      const observe = () => { if(!unresolved()) resolve() }
      abort = () => reject(signal.reason)
      signal.addEventListener('abort',abort,{once:true})
      timer=setTimeout(()=>reject(Error('DSH 仍在同步模型，草稿已保留，请稍后再提交。')),timeout)
      unsubscribe=store.subscribe(observe)
      void directory.load().then(observe,()=>reject(Error('DSH 模型目录加载失败，请刷新模型。')))
      observe()
    })
    signal.throwIfAborted()
  } finally {
    clearTimeout(timer)
    unsubscribe?.()
    signal.removeEventListener('abort',abort)
  }
}

export function checkModel(state, expected) {
  if (state.routable===false) throw Error('当前模型不可用，请在 DSH 选择模型。')
  if (state.status==='error') throw Error('DSH 模型目录加载失败，请刷新模型。')
  if (state.routable!==true || state.pending || state.status==='selecting' || !state.current ||
      ['provider','model','reasoningEffort'].some(k=>state.current[k]!==expected?.[k])) {
    throw Error('DSH 的模型或思考档位有变化，草稿已保留，请确认后再提交。')
  }
}

export async function checkSkill(ctx, sessionId, signal, description) {
  const catalog = await ctx.remote.skills.list({ sessionId }, signal)
  signal.throwIfAborted()
  if (!catalog.ok) throw Error('无法读取此会话的技能列表，请检查连接和权限后重试。')
  const matches = catalog.value.skills.filter(skill => skill.name === 'learnharness')
  if (matches.length !== 1 || matches[0].path !== undefined || matches[0].description !== description || !matches[0].modelInvocable) {
    throw Error('未找到匹配的 LearnHarness 技能。请启用插件并检查有无同名技能，未发送课堂请求。')
  }
}

// A previously unconfigured model may be ready the next time this course
// opens. Let the editor inspect even an empty or damaged v1 record before
// an automatic first turn can make that unsent opening unreachable.
function hasOpeningDraft(workspace,sessionId,meta) {
  if(typeof window==='undefined')return false
  try{
    // Hosts with no browser storage API never had a local slot. A browser
    // denying access to an existing store is different (see catch below).
    if(!window.localStorage)return false
    const key=lessonDraftKey(workspace,sessionId,null,true,meta)
    return window.localStorage.getItem(key)!=null
  }catch{
    // Storage may be temporarily unavailable. Keep the manual start path.
    return true
  }
}

export async function startClass(ctx, windowManager, workspace, text, signal, onAccepted, options) {
  const {checkWorkspace, description, sessionId: specified, inline} = options
  checkWorkspace(ctx,workspace)
  const target = courseFromText(text)
  if (!validBinding(target)) throw Error('无法识别课堂信息。')
  const opening=specified?null:openingReceipt(workspace,target)
  const view = windowManager.reserve(target.course, inline)
  try {
    if (!specified) await refreshLessonTitles(ctx,[workspace],signal)
    signal.throwIfAborted()
    checkWorkspace(ctx,workspace)
    // On a cold launcher the default output in the serialized request is
    // a placeholder. A directory actually shown to the learner is binding.
    const expected=specified && options.directoryKnown===false ? {course:target.course} : target
    const old = await findLesson(ctx,workspace,expected,signal,specified)
    if (old && target.intent === '开课' && !specified) throw Error('已有同名课堂，请选择「续学」，或更换课程名。')
    const meta = old?.meta || target
    if (!validBinding(meta)) throw Error('课程记录不完整，请从 DSH 核对原会话。')
    signal.throwIfAborted()
    checkWorkspace(ctx,workspace)
    const sessionId = old?.sessionId || await ctx.sessions.create({workspaceId:workspace.workspaceId,agentPreset:'standard'})
    signal.throwIfAborted()
    const checkSession=launchGuard(ctx,workspace,sessionId,!!old,meta)
    checkSession()
    await ctx.sessions.using(sessionId,{source:'skillCatalog',signal},async ref=>{
      const {session} = ref.binding
      let accepted=false
      checkSession(session.getSnapshot())
      await checkSkill(ctx,sessionId,signal,description)
      const models = ctx.modelDirectories.directoryFor(sessionId)
      if (models.store.getSnapshot().routable == null) await models.load().catch(()=>{})
      signal.throwIfAborted()
      checkWorkspace(ctx,workspace)
      checkSession(session.getSnapshot())
      if (view.closed()) throw Error('课堂已关闭，未发出新请求。')
      // Opening an existing class is free. A specific activity is selected inside the class.
      const initial = old ? '' : text
      const needsEditor=()=>models.store.getSnapshot().routable !== true || !!options.synced ||
        (!old && (view.hasUnsavedOpening?.(workspace,sessionId,meta) || hasOpeningDraft(workspace,sessionId,meta)))
      let pendingSetup=needsEditor()
      if(!old && !pendingSetup){
        await withOpeningLock(workspace,meta,async()=>{
          const marker=opening && await opening(text)
          signal.throwIfAborted()
          checkWorkspace(ctx,workspace)
          if(view.closed())throw Error('课堂已关闭，未发出新请求。')
          // A second launcher may have created a draft or already opened
          // the same class while we were waiting for the model and skill.
          marker?.verify()
          if(needsEditor()){pendingSetup=true;return}
          const history=ref.binding.eventSource?.getSnapshot()
          if(history && (history.hasMore || history.entries.some(({event})=>
            event?.type==='user/message' && event.data?.source?.kind==='user')))
            throw Error('会话已有变化，请确认最新记录再提交。')
          checkSession(session.getSnapshot())
          const sent = await session.prompt([{type:'text',text}], 'queue', signal)
          if (!sent.ok || sent.value?.accepted !== true) throw Error('未收到 DSH 的接收确认，请先查看新会话，避免重复发送。')
          marker?.accept()
          accepted=true
          checkSession(session.getSnapshot(),accepted)
          void renameLesson(session,meta.course)
          remember(workspace,meta,sessionId)
        })
      }
      // Forward only display fields from this launcher's workspace. A
      // direct recent-session entry has no catalog, and needs no extra RPC.
      const catalogHints = (options.catalogHints || []).map(({directory,title,course,kind})=>({
        directory,title:title || course,kind,
      }))
      const info = {ctx, workspace, sessionId, meta, description, catalogHints, recovered:!!old, searchAnchor:old?options.searchAnchor:undefined, initial: pendingSetup ? initial : '',
        action: old || options.synced ? target.intent : null, topic:old ? target.topic : '', models}
      // The host may acknowledge after the waiting window was dismissed.
      // Keep the accepted session discoverable without changing the user's current page.
      if (signal.aborted || view.closed()) return
      checkSession(session.getSnapshot(),accepted)
      await view.show(info)
      if (signal.aborted || view.closed() || (view.id && view.id!==sessionId)) return
      checkSession(session.getSnapshot(),accepted)
      if(old) remember(workspace,meta,sessionId)
      onAccepted(sessionId,view)
    })
  } catch (error) {
    view.discard()
    throw error
  }
}
