import {validBinding} from './course-files.js'
import {courseFromText, messages, lessonTitle, titlePrefix} from './lesson.js'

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
export function recent(ctx, ws, archived=[]) {
  const sessions = ctx.sessions.list?.getSnapshot()?.byId
  if (!sessions) return []
  const hidden = new Set(archived)
  return (ws.sessionIds || []).flatMap(id => {
    if (hidden.has(id)) return []
    const item = sessions[id]
    if (!item || item.parentId || item.blank || item.id !== id) return []
    const local = readCache(key(ws,id))
    const name = typeof local?.course === 'string' ? local.course : item.title?.startsWith(titlePrefix) ? item.title.slice(titlePrefix.length) : ''
    return name ? [{sessionId:id,course:name,directory:local?.directory, time:item.updatedAt || 0}] : []
  }).sort((a,b)=>b.time-a.time)
}

export function stillOwned(ctx, workspace, sessionId) {
  const snapshot = ctx.workspaces.list.getSnapshot()
  const actual = snapshot.items?.find(row=>row.workspaceId === workspace.workspaceId)
  return snapshot.phase === 'ready' && snapshot.state === 'idle' && actual?.path === workspace.path &&
    actual.sessionIds?.includes(sessionId) && !snapshot.archivedSessionIds?.includes(sessionId) &&
    !ctx.sessions.subagentAddress?.(sessionId)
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
  const first = messages(window.entries).rows.find(r => r.who === 'user')
  const meta = first && courseFromText(first.text)
  return validBinding(meta) ? meta : undefined
}

// An older launcher or a user rename may have left no recognisable title.
// Only probe the particular conversation the learner has already opened.
export async function identifyActiveLesson(ctx, workspace, sessionId, signal) {
  if (!stillOwned(ctx,workspace,sessionId)) return
  const item=ctx.sessions.list?.getSnapshot()?.byId?.[sessionId]
  if (!item || item.blank || item.parentId) return
  const meta=await ctx.sessions.using(sessionId,{source:'learnharness',signal},ref=>originalLesson(ref.binding,signal))
  signal.throwIfAborted()
  if(!meta || !stillOwned(ctx,workspace,sessionId)) return
  remember(workspace,meta,sessionId)
  return {sessionId,course:meta.course,directory:meta.directory,time:item.updatedAt||0}
}

export async function findLesson(ctx, workspace, target, signal, specified) {
  const list = recent(ctx, workspace, ctx.workspaces.list.getSnapshot().archivedSessionIds)
  const choices = specified ? [{sessionId:specified}] :
    list.filter(row=>row.course === target.course && (!row.directory || row.directory === target.directory))
  for (const {sessionId} of choices) {
    if (!stillOwned(ctx,workspace,sessionId)) continue
    const meta = await ctx.sessions.using(sessionId,{source:'learnharness',signal},ref=>originalLesson(ref.binding,signal))
    if (meta && meta.course === target.course && (specified || meta.directory === target.directory)) {
      return {sessionId,meta}
    }
  }
  if (specified) throw Error('这条会话没有可核对的课堂开课记录，请从 DSH 打开原对话。')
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

export async function startClass(ctx, windowManager, workspace, text, signal, onAccepted, options) {
  const {checkWorkspace, description, sessionId: specified, inline} = options
  checkWorkspace(ctx,workspace)
  const target = courseFromText(text)
  if (!validBinding(target)) throw Error('无法识别课堂信息。')
  const view = windowManager.reserve(target.course, inline)
  try {
    const old = await findLesson(ctx,workspace,target,signal,specified)
    if (old && target.intent === '开课' && !specified) throw Error('已有同名课堂，请选择「续学」，或更换课程名。')
    const meta = old?.meta || target
    if (!validBinding(meta)) throw Error('课程记录不完整，请从 DSH 核对原会话。')
    signal.throwIfAborted()
    checkWorkspace(ctx,workspace)
    const sessionId = old?.sessionId || await ctx.sessions.create({workspaceId:workspace.workspaceId,agentPreset:'standard'})
    signal.throwIfAborted()
    await ctx.sessions.using(sessionId,{source:'skillCatalog',signal},async ref=>{
      const {session} = ref.binding
      if (session.getSnapshot().openState !== 'open') throw Error('会话未能就绪，请检查 DSH 连接。')
      await checkSkill(ctx,sessionId,signal,description)
      const models = ctx.modelDirectories.directoryFor(sessionId)
      if (models.store.getSnapshot().routable == null) await models.load().catch(()=>{})
      signal.throwIfAborted()
      checkWorkspace(ctx,workspace)
      if (old && !stillOwned(ctx,workspace,sessionId)) throw Error('原课堂已归档或移动，请刷新。')
      if (view.closed()) throw Error('课堂已关闭，未发出新请求。')
      // Opening an existing class is free. A specific activity is selected inside the class.
      const initial = old ? '' : text
      const pendingSetup = models.store.getSnapshot().routable !== true
      const info = {ctx, workspace, sessionId, meta, description, initial: pendingSetup ? initial : '',
        action: old ? target.intent : null, topic:old ? target.topic : '', models}
      if (!old && !pendingSetup) {
        const sent = await session.prompt([{type:'text',text}], 'queue', signal)
        if (!sent.ok || sent.value?.accepted !== true) throw Error('未收到 DSH 的接收确认，请先查看新会话，避免重复发送。')
        if (session.rename) void session.rename(lessonTitle(meta.course)).catch(()=>{})
      }
      if(old || !pendingSetup) remember(workspace,meta,sessionId)
      if (signal.aborted) return
      view.show(info)
      onAccepted(sessionId,view)
    })
  } catch (error) {
    view.discard()
    throw error
  }
}
