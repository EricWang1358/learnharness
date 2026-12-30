import {Documents} from './documents.jsx'
import React, {useState, useEffect, useSyncExternalStore, useMemo, useRef, useLayoutEffect} from 'react'
import {ChevronDown, ChevronLeft, CircleHelp, ClipboardCheck, Download, ExternalLink, FileText, Folder, FolderOpen, FolderPlus, History, LibraryBig, NotebookPen, PanelLeft, Plus, Search, X, Moon, Sun, ListChecks, LoaderCircle, GraduationCap} from 'lucide-react'
import {LhMark} from '../../components/lh-mark.tsx'
import {Question, Discussion, Record} from './question.jsx'
import {LessonComposer} from './lesson-composer.jsx'
import {containImageIntake,useLessonImages} from './image-picker.jsx'
import {promptImages} from './lesson-images.js'
import imageSheet from './lesson-images.css'
import {openingRequest} from './lesson-flow.js'
import {awaitingLessonAction,confirmAnswer,endedSince,lessonAction} from './lesson-receipt.js'
import {carryOpening,confirmOpening,openingReceipt,previousOpeningKey,retryOnly,withOpeningLock} from './opening-receipt.js'
import {CourseKinds} from './course-kinds.jsx'
import {courseMatches,withCourseTitles} from './course-picker.js'
import {PracticeLedger} from './retest.jsx'
import {pendingReviewCount,reviewTarget} from './retest.js'
import questionSheet from './question-dock.css'
import retestSheet from './retest.css'
import {actionText, classroomStatus, hasPendingSubmission, learnerText, isSlash, messages, notebook} from './lesson.js'
import {classroomProjection,withSharedPasses} from './classroom-projection.js'
import {sameRows} from './message-rows.js'
import {createReceipts,draftCard,draftRepair,draftVersions,lessonDraftKey,openDraft,withSubmissionDeadline} from './draft.js'
import {checkSkill, checkModel, waitForModel, readCache, recent, stillOwned, writeCache, remember, renameLesson, originalLesson, desktopSurface, markUnverified, directoryConflict, changedDirectory} from './session.js'
import {Prose} from './prose.jsx'
import {SharedLesson, ReviewCorrections, useSharedLesson} from './synced.jsx'
import {hasSync,localCourses} from './sync.js'
import {useAnswerExchange} from './answer-exchange.jsx'
import {installAnswer,markSynced,matchesAnswer,pluginAnswerLifetime,reconcileSynced,sharedAnswer} from './plugin-answer-drafts.js'
import sheet from './studio.css'
import exchangeSheet from './answer-dock.css'
import statusSheet from './answer-status.css'
import {Grid2X2} from 'lucide-react'
import {HeatmapDialog} from './heatmap-dialog.jsx'

function useStore(store) {
  return useSyncExternalStore(fn=>store.subscribe(fn),()=>store.getSnapshot())
}
const defaultTheme = () => readCache('learnharness-theme')==='light'?'light':'dark'

// Keep the native session reference alive independently of either DSH slot's lifetime.
// The secondary page owns only a React root. All I/O continues through the original client.
export function createStudio(ctx, require, Library) {
  const views = new Set()
  const receipts=createReceipts()
  const unsavedDrafts=new Map()
  const departingAnswers=new Map()
  function dispose() {for (const view of [...views]) view.discard()}
  window.addEventListener?.('pagehide',dispose)
  return {
    dispose() {dispose();unsavedDrafts.clear();window.removeEventListener?.('pagehide',dispose)},
    reserve(course, inline) {
      if (!window.document) return {show(){},closed(){return false},discard(){}}
      const {createRoot}=require('react-dom/client')
      let popup=null, dialog=null
      const desktop = desktopSurface()
      if (!inline && !desktop) {
        try {popup=window.open('about:blank','_blank','popup=yes,width=1440,height=950,resizable=yes,scrollbars=yes')} catch { /* embedded below */ }
      }
      if (popup && (popup.closed || !popup.document)) popup=null
      const doc=popup?.document || window.document
      const dark=defaultTheme()==='dark'
      if (popup) {
        doc.title=course+' · 学习课堂'
        doc.documentElement.lang='zh-CN'
        doc.body.style.cssText='margin:0;overflow:hidden;background:'+(dark?'#141414':'#fff')
      } else {
        dialog=doc.createElement('dialog')
        dialog.setAttribute('aria-label','LearnHarness 学习课堂')
        dialog.style.cssText='position:fixed;inset:0;padding:0;border:0;margin:auto;width:100%;height:100%;max-height:none;max-width:none;background:transparent;overflow:hidden;-webkit-app-region:no-drag'
        doc.body.append(dialog)
        dialog.showModal()
      }
      const host=doc.createElement('div')
      containImageIntake(dialog || doc.body)
      if (desktop) host.setAttribute('data-desktop','')
      ;(dialog || doc.body).append(host)
      const shadow=host.attachShadow({mode:'open'})
      const style=doc.createElement('style')
      style.textContent=[sheet,exchangeSheet,questionSheet,retestSheet,statusSheet,imageSheet].join('\n')
      const rootElement=doc.createElement('div')
      rootElement.className='lh-root'
      shadow.append(style,rootElement)
      const root=createRoot(rootElement)
      // Original retries belong to the classroom window. The rendered
      // lesson is replaced on every switch, including a trip back to it.
      const practiceByLesson=new Map()
      let disposed=false, hold=null, activeId=null, generation=0, dismiss, pending
      function cancelSwitch(){
        const old=pending
        pending=null
        old?.controller.abort()
        old?.candidate?.release()
      }
      const view={
        get id(){return disposed?undefined:activeId??pending?.id},
        hasUnsavedOpening:(workspace,id,meta)=>unsavedDrafts.has(lessonDraftKey(workspace,id,null,true,meta,unsavedDrafts)),
        cancelSwitch,
        show:info=>show(info),
        onClose(callback){if(disposed) callback();else dismiss=callback},
        closed(){return disposed || !!popup?.closed || dialog?.open===false},
        focus(){try {popup?.focus()}catch{}},
        discard(){
          if(disposed) return
          disposed=true
          cancelSwitch()
          views.delete(view)
          dismiss?.()
          popup?.removeEventListener('pagehide',view.discard)
          dialog?.removeEventListener('cancel',view.discard)
          dialog?.removeEventListener('close',view.discard)
          root.unmount()
          practiceByLesson.clear()
          hold?.release()
          dialog?.close()
          dialog?.remove()
          if(popup && !popup.closed) popup.close()
        },
      }
      async function show(info,target) {
        if(view.closed())return
        // A click takes precedence immediately, even when it just returns
        // to this lesson, focuses another window or ultimately fails.
        cancelSwitch()
        const id=target?.sessionId??info.sessionId
        if(target && id===activeId)return
        const intent={id,controller:new AbortController()}
        pending=intent
        const {signal}=intent.controller
        const current=()=>pending===intent && !view.closed()
        const duplicate=()=>{
          const other=[...views].find(v=>v!==view && v.id===id && !v.closed())
          if(!other)return false
          other.focus()
          if(!activeId)view.discard()
          return true
        }
        const back=()=>{
          if(view.closed() || (activeId && activeId!==id))return
          cancelSwitch()
          ctx.uiWorkspace.openSession(id)
          if(dialog) view.discard()
          else window.focus()
        }
        try {
          if(target && !stillOwned(ctx,info.workspace,id))throw Error('课程已移出当前工作区。')
          if(duplicate())return
          if(target){
            const meta=await ctx.sessions.using(id,{source:'learnharness',signal},ref=>{
              if(current() && stillOwned(ctx,info.workspace,id))return originalLesson(ref.binding,signal)
            })
            if(!current())return
            if(!meta || !stillOwned(ctx,info.workspace,id))throw Error('无法确认原课，请从 DSH 核对。')
            if(meta.course!==target.course || (target.directory && meta.directory!==target.directory))
              throw Error('课程目录已变更。请刷新课程列表，核对后再进入。')
            info={...info,sessionId:id,meta,searchAnchor:target.searchAnchor,action:null,initial:'',topic:'',models:ctx.modelDirectories.directoryFor(id)}
          }
          // Keep the displayed binding until the actual retained session is
          // ready. Some hosts finish an earlier request despite its abort.
          const next=intent.candidate=ctx.sessions.retain(id,{source:'learnharness'})
          const binding=await next.ready
          if(!current())return
          if(target || info.recovered){
            if(!stillOwned(ctx,info.workspace,id))throw Error('课程已移出当前工作区。')
            const confirmed=await originalLesson(binding,signal)
            if(!current())return
            if(confirmed?.directory!==info.meta.directory || confirmed.topic!==info.meta.topic ||
                confirmed.intent!==info.meta.intent || !stillOwned(ctx,info.workspace,id))
              throw Error('无法确认原课，请从 DSH 核对。')
          }
          const state=binding.session.getSnapshot()
          if(state.openState!=='open'||state.removed)throw Error('会话未能就绪，请检查 DSH 连接。')
          if(changedDirectory(info.workspace,id,info.meta))
            throw Error('课程目录已变更。请刷新课程列表，核对后再进入。')
          if(duplicate())return
          if(target)ctx.uiWorkspace.openSession(id)
          if(!current())return
          const stamp=++generation
          const previous=hold
          hold=next
          intent.candidate=null
          activeId=id
          previous?.release()
          docTitle(info.meta.course)
          const switchTo=row=>generation===stamp && show(info,row)
          const practiceScope=JSON.stringify([info.workspace.workspaceId,info.workspace.path,id,info.meta.directory])
          if(!practiceByLesson.has(practiceScope))practiceByLesson.set(practiceScope,new Map())
          root.render(<Boundary key={id+stamp} go={back} close={view.discard}>
            <VerifiedStudy {...info} binding={binding} Library={Library} view={view} receipts={receipts} unsavedDrafts={unsavedDrafts}
              departingAnswers={departingAnswers}
              practiceDrafts={practiceByLesson.get(practiceScope)}
              close={view.discard} go={back} switchTo={switchTo} embedded={!!dialog}/>
          </Boundary>)
          view.focus()
        } catch(error) {
          if(!current())return
          if(target || info.recovered)throw error
          hold?.release()
          hold=activeId=null
          root.render(<Wait error go={back} close={view.discard}/>)
        } finally {
          if(pending===intent){
            pending=null
            intent.candidate?.release()
          }
        }
      }
      function docTitle(name){if(popup) doc.title=name+' · 学习课堂'}
      popup?.addEventListener('pagehide',view.discard)
      dialog?.addEventListener('cancel',view.discard)
      dialog?.addEventListener('close',view.discard)
      views.add(view)
      root.render(<Wait close={view.discard}/>)
      return view
    },
  }
}

function Wait({error,close,go,conflict}) {
  return <div className="waiting" data-tone={defaultTheme()}>{error?<CircleHelp/>:<LoaderCircle className="spin"/>}
    <p role={conflict?'alert':undefined}>{conflict?'课程目录已变更，草稿已保留。请核对原会话并重新进入。':error?'课堂暂时无法显示，原对话已保留。':'正在连接 DSH 课堂…'}</p>
    {go && <button onClick={go}>查看原会话</button>}<button onClick={close}>关闭</button>
  </div>
}
class Boundary extends React.Component {
  state={error:false}
  static getDerivedStateFromError(){return {error:true}}
  componentDidCatch(error){console.error('LearnHarness classroom',error)}
  render(){return this.state.error?<Wait error go={this.props.go} close={this.props.close}/>:this.props.children}
}

function Models({directory,state,disabled,report}) {
  const rank=id=>id==='deepseek-account'?0:id==='deepseek-official'?1:2
  const groups=[...state.groups].sort((a,b)=>rank(a.id)-rank(b.id))
  const choices=groups.flatMap(g=>g.models.map(m=>({g,m})))
  const index=choices.findIndex(({g,m})=>state.current?.provider===g.id && state.current?.model===m.id)
  const selected=choices[index]
  const options=selected?.m.reasoning
  const levels=options?.efforts?.filter(e=>rank(selected.g.id)===2 || e.id!=='off' || options.defaultEffort==='off')
  const busy=disabled||state.status==='selecting'||!!state.pending
  async function pick(item,effort) {
    if(!item||busy)return
    try {
      const res=await directory.select({provider:item.g.id,model:item.m.id,...(effort?{reasoningEffort:effort}:{})})
      if(!res.ok) throw Error('模型切换失败，请在 DSH 查看可用模型。')
      report('')
    } catch(e) {report(e.message)}
  }
  return <div className="models">
    <select aria-label="DSH 会话模型" title={selected ? [selected.g.name||selected.g.id,selected.m.name||selected.m.id].join(' · ') : '与 DSH 原会话同步'} disabled={busy||!choices.length} value={index}
      onChange={e=>{const next=choices[Number(e.target.value)];void pick(next,next?.m.reasoning?.defaultEffort)}}>
      {index<0&&<option value={-1} disabled>{state.status==='loading'?'加载模型…':'在 DSH 选择模型'}</option>}
      {groups.map(group=><optgroup key={group.id} label={group.id==='deepseek-account'?'DeepSeek 账号':group.name||group.id}>
        {choices.map(({g,m},i)=>g.id===group.id?<option key={m.id} value={i}>{m.name||m.id}</option>:null)}
      </optgroup>)}
    </select>
    {levels?.length>0&&<select aria-label="思考档位" disabled={busy}
      value={state.current?.reasoningEffort??options.defaultEffort??''} onChange={e=>void pick(selected,e.target.value)}>
      {!options.defaultEffort&&<option value="">默认</option>}
      {levels.map(e=><option key={e.id} value={e.id}>{e.name||e.id}</option>)}
    </select>}
  </div>
}

function Journal({scroll,asking,state,streaming,running,blocked,send,course,initial,shared,searchAnchor}) {
  const follow=useRef(true)
  const located=useRef(false)
  useLayoutEffect(()=>{
    if(located.current||!Number.isInteger(searchAnchor))return
    const box=scroll.current
    const hit=box?.querySelector('[data-search-hit]')
    if(!hit)return
    located.current=true
    follow.current=false
    box.scrollTop+=hit.getBoundingClientRect().top-box.getBoundingClientRect().top-Math.max(12,(box.clientHeight-hit.offsetHeight)/2)
    hit.animate?.([{backgroundColor:'rgba(75,157,255,.22)'},{backgroundColor:'transparent'}],{duration:2100})
  },[searchAnchor,state.transcript.length])
  useLayoutEffect(()=>{
    const box=scroll.current
    if(box && follow.current) box.scrollTop=box.scrollHeight
  },[state.transcript.length,streaming,running,state.pending,asking])
  useLayoutEffect(()=>{
    const box=scroll.current
    if(!box || !window.ResizeObserver) return
    const observer=new window.ResizeObserver(()=>{if(follow.current) box.scrollTop=box.scrollHeight})
    observer.observe(box)
    observer.observe(box.firstElementChild)
    return ()=>observer.disconnect()
  },[])
  const last=state.transcript.at(-1)
  return <main aria-label="课堂对话" className="journal" ref={scroll} onScroll={e=>{
    const el=e.currentTarget
    follow.current=el.scrollHeight-el.scrollTop-el.clientHeight<(state.pending?16:110)
  }}>
    <div className="paper">
      {shared?.offline&&<p className="hint" role="status">暂时无法更新本机同步记录，原会话仍可使用。</p>}
      <SharedLesson value={shared?.value} expanded={!state.transcript.length}/>
      {state.transcript.map((row,index)=>{
        const hit=index===searchAnchor||undefined
        if(asking && state.pending && row.hintFor===state.pending.id) return null
        if(row.start) return row.start.topic?<div data-search-hit={hit} key={row.id} className="learner">{learnerText(row.start.topic)}</div>:null
        if(row.who==='user')return <div data-search-hit={hit} key={row.id} className="learner">{learnerText(row.text)}</div>
        const current=row.question && state.pending===row.question
        const showManual=row===last && !row.question && !state.pending && !running && !row.interrupted && row.canPractice
        if(current && !row.question.intro)return null
        return <section className="teacher" data-search-hit={hit} key={row.id}>
          <Prose text={row.question?row.question.intro:row.text}/>
          {row.question&&!current&&<Record q={row.question}/>}
          {row.interrupted&&<small>本次讲解已停止</small>}
          {showManual&&<button className="light" disabled={blocked} onClick={()=>void send('【转为题卡 #'+row.id+'】将上一条讲解作为本题。请等待我提交，先不提示答案。')}><ListChecks/>把这条当作题目</button>}
        </section>
      })}
      {!state.transcript.length&&!running&&!shared?.value?.rows?.length&&!shared?.value?.progress&&!shared?.value?.plan&&<div className="empty"><GraduationCap/><h2>{course}</h2><p>{initial?'今天想学什么？':'课堂对话会保留在 DSH 的原会话中。'}</p></div>}
      {streaming&&<div className="teacher prose">{streaming}</div>}
      {running&&!streaming&&<div className="progress" role="status"><LoaderCircle className="spin"/>老师正在准备…</div>}
    </div>
  </main>
}

const WaitingGrade=React.createContext(null)
function Supplement({q,blocked,send}){
  const waiting=React.useContext(WaitingGrade)===q.id
  return <button disabled={blocked||waiting} title={'补充批改 · '+q.stem}
    onClick={()=>void send(actionText('补充批改',q))}><ClipboardCheck/>{waiting?'等待补批':'补充批改'}</button>
}

function Ledger({files,state,tab,setTab,course,send,blocked,download,busy,go,shared,attempts,verified,practiceDrafts,retry,canRetry,retrying,ledgerTarget}) {
  const reviews=tab==='review'
  return <main className="journal ledger"><div className="paper">
    <div className="bar"><h2>{reviews?'错题复测':tab==='notes'?'课堂笔记':'学习记录'}</h2>
      <button onClick={()=>setTab('class')}><ChevronLeft/>回到课堂</button></div>
    {tab==='notes'?<Documents {...files}>
      <div className="actions">
        <button className="primary" disabled={blocked||!!state.pending} onClick={()=>void send('【整理课堂笔记】请整理本课推导、错因和下一步。保留手写内容，经 DSH 授权后更新笔记和进度并读回核对，暂不出新题。')}><NotebookPen/>整理并保存</button>
        <button onClick={download} disabled={!state.questions.length&&!state.notes.length}><Download/>导出 Markdown</button>
      </div>
      {busy&&<div className="progress" role="status"><LoaderCircle className="spin"/>老师正在处理…<button onClick={go}>在 DSH 查看进度或授权</button></div>}
      {state.pending&&<p className="hint">这道题仍在等待作答。先答题或跳过，再请老师整理。</p>}
      {state.notes.length?state.notes.slice().reverse().map(note=><article key={note.id}><Prose text={note.text}/></article>):
        <div className="empty"><FileText/><h3>还没有整理过笔记</h3><p>在这里请老师整理本课。导出会同时带上你的答题记录。</p></div>}
    </Documents>:<>
      {!reviews&&<SharedLesson value={shared?.value}/>}
      <ReviewCorrections shared={shared} disabled={busy||!files.owned}/>
      <PracticeLedger state={state} shared={shared} verified={verified} attempts={attempts} ledgerTarget={ledgerTarget}
        course={course} reviews={reviews} blocked={blocked} canRetry={canRetry} retry={retry} retrying={retrying}
        send={send} setTab={setTab} drafts={practiceDrafts} Supplement={Supplement}/>
    </>}
  </div></main>
}

function useDiscussionOverlay(study,open) {
  const [narrow,setNarrow]=useState(false)
  useLayoutEffect(()=>{
    if(!open)return
    // The client can render into a different window than the host.
    const media=study.current.ownerDocument.defaultView?.matchMedia?.('(max-width:920px)')
    if(!media)return
    const sync=()=>setNarrow(media.matches)
    sync()
    media.addEventListener('change',sync)
    return ()=>media.removeEventListener('change',sync)
  },[open])
  return open&&narrow
}

function DraftConflict({ticket,disabled,resolve}) {
  const summary=useRef(null)
  useLayoutEffect(()=>{summary.current?.focus()},[ticket.other])
  const [local,other]=useMemo(()=>draftVersions(ticket),[ticket])
  return <div role="alert" className="notice draft-review">
    <span>另一窗口已修改草稿。本窗口的新内容尚未保存，请核对两个版本。</span>
    <details><summary ref={summary}>查看另一窗口草稿并对照本窗口</summary>
      <div className="draft-versions">
        <label>本窗口草稿<textarea readOnly rows="3" value={local}/></label>
        <label>另一窗口草稿<textarea readOnly rows="3" value={other}/></label>
      </div>
    </details>
    <button disabled={disabled} onClick={()=>resolve(false)}>载入另一窗口草稿</button>
    <button disabled={disabled} onClick={()=>resolve(true)}>用本窗口草稿覆盖</button>
  </div>
}

// Keep verification above all course-scoped effects. A journal rewrite
// must not render another course with this lesson's drafts or sync hooks.
function VerifiedStudy(props) {
  const {eventSource}=props.binding
  const journal=useMemo(()=>classroomProjection(eventSource),[eventSource])
  const snapshot=useSyncExternalStore(journal.subscribe,journal.getSnapshot)
  if(directoryConflict(snapshot.history,props.meta))return <Wait error conflict go={props.go} close={props.close}/>
  return <Study {...props} snapshot={snapshot}/>
}

function Study({ctx,binding,Library,view,receipts,unsavedDrafts,departingAnswers,practiceDrafts,workspace,sessionId,meta,models,description,go,close,switchTo,initial,action,topic,embedded,catalogHints,snapshot,searchAnchor}) {
  const {session,eventSource}=binding
  const native=useStore(session)
  const ownsLesson=()=>stillOwned(ctx,workspace,sessionId) && !changedDirectory(workspace,sessionId,meta) &&
    !directoryConflict(eventSource.getSnapshot(),meta)
  const {history,local,streaming}=snapshot
  const {rows,revision}=local
  const model=useStore(models.store)
  const spaces=useStore(ctx.workspaces.list)
  const sessionList=useStore(ctx.sessions.list)
  const ws=spaces.items.find(w=>w.workspaceId===workspace.workspaceId)
  const owned=stillOwned(ctx,workspace,sessionId) && !changedDirectory(workspace,sessionId,meta)
  const shared=useSharedLesson(ctx,workspace,owned&&!history.hasMore,meta,sessionId,!!rows.length,revision,local.state)
  const attempts=shared?.value?.attempts||[]
  const verified=shared?.revision===revision && !shared.value?.sourceUnconfirmed ? shared.value : undefined
  const state=useMemo(()=>withSharedPasses(local.state,verified?.passed,verified?.gradeStamp?verified.reopened:undefined),
    [local,verified])
  const {approval,failure,offerModel}=useMemo(()=>classroomStatus(snapshot.history.entries,native),[snapshot,native])
  useEffect(()=>{
    if(!owned || history.hasMore || native.historyLoadStatus==='error')return
    if(failure && !rows.length) markUnverified(ctx,workspace,sessionId)
    if(rows[0]?.who==='user' && rows[0].text.startsWith('/learnharness ')) remember(workspace,meta,sessionId)
  },[owned,history.hasMore,native.historyLoadStatus,failure,rows.length===0,sessionId])
  const pending=state.pending
  const [theme,setTheme]=useState(defaultTheme)
  const [chart,setChart]=useState(false)
  const [tab,setTab]=useState(action==='错题复测'?'review':action==='整理课堂笔记'?'notes':'class')
  const [anchor,setAnchor]=useState(searchAnchor)
  const [ledgerTarget,setLedgerTarget]=useState(null)
  const [sidebar,setSidebar]=useState(false)
  const [error,setError]=useState('')
  const [sending,setSending]=useState(null)
  const lessonKey=JSON.stringify([workspace.workspaceId,workspace.path,sessionId])
  const actionKey=JSON.stringify(['action',lessonKey,meta.directory])
  const actionReceipt=useSyncExternalStore(receipts.subscribe,()=>receipts.get(actionKey))
  const actionRequest=useSyncExternalStore(receipts.subscribe,()=>receipts.sending(actionKey))
  const tail=rows.at(-1)
  // Shortcut receipts belong to the lesson, not the mounted component.
  // Once the host publishes the user row, the journal takes over, even
  // after switching away, reopening, or receiving a delayed running flag.
  const awaitingAction=useMemo(()=>awaitingLessonAction(snapshot.history.entries,rows,actionReceipt??actionRequest,failure),
    [rows,snapshot,failure,actionReceipt,actionRequest])
  useEffect(()=>{
    if(actionReceipt&&!history.hasMore&&awaitingAction!==actionReceipt)
      receipts.release(actionKey,actionReceipt)
  },[actionKey,actionReceipt,awaitingAction,history.hasMore,receipts])
  const waitingGrade=awaitingAction?.id
  const journalRef=useRef(null)
  const receipt=useSyncExternalStore(receipts.subscribe,()=>receipts.get(lessonKey))
  const [asking,setAsking]=useState(false)
  const [writingChat,setWritingChat]=useState(false)
  const images=useLessonImages(session)
  const [unstarted,setSetup]=useState(initial)
  const setup=rows.length?'':unstarted
  const continuation=useMemo(()=>setup?openingReceipt(workspace,meta):null,
    [setup,workspace.workspaceId,workspace.path,meta.directory,meta.intent,meta.topic])
  const [folded,setFolded]=useState(false)
  const [filter,setFilter]=useState('')
  const [kind,setKind]=useState('all')
  const [catalog,setCatalog]=useState(catalogHints?.length?catalogHints:null)
  const [following,setFollowing]=useState(false)
  const [unavailable,setUnavailable]=useState(false)
  const [waiting,setWaiting]=useState(false)
  const lock=useRef(null)
  const lifetime=useRef(null)
  const [restoredChat,setRestoredChat]=useState(false)
  const olderRetry=useMemo(()=>!initial&&!pending&&!history.hasMore&&retryOnly(state.transcript,meta),
    [initial,pending,history.hasMore,state.transcript,meta])
  const draftKey=useMemo(()=>olderRetry?previousOpeningKey(workspace,sessionId,meta,unsavedDrafts):
    lessonDraftKey(workspace,sessionId,pending?.id,!!setup,meta,unsavedDrafts),
    [workspace,sessionId,pending?.id,setup,meta,unsavedDrafts,olderRetry])
  const reloadChat=restoredChat&&!pending&&!setup
  const slot=useMemo(()=>openDraft(draftKey,unsavedDrafts),[draftKey,unsavedDrafts,reloadChat])
  const ticket=useSyncExternalStore(slot.subscribe,slot.getSnapshot)
  const card=useMemo(()=>draftCard(pending),[pending])
  const request=useSyncExternalStore(receipts.subscribe,()=>receipts.sending(draftKey))
  const confirming=request && request.card===card && !endedSince(history.entries,request.before)
  const accepted=receipt?.key===draftKey && receipt.card===card
  const draft=accepted&&!receipt.preserveDraft?receipt.ticket.value:ticket.value
  const repair=useMemo(()=>draftRepair(ticket,pending,card),[ticket,pending,card])
  const localFrozen=accepted || sending?.answerKey===draftKey || !!ticket.other
  function update(change) {
    if(frozen||lock.current?.answerKey===draftKey||lock.current?.openingKey===draftKey||(repair&&!('picks' in change)))return
    const base=exchangeable&&card&&!reviewLocal&&slot.unchanged(ticket)&&exchange.editBase()
    slot.edit(change,card)
    if(base)answerLifetime.edited(base)
  }
  // Queue acknowledgement and journal delivery can arrive in either order.
  // Only retire the original answer once both agree, even across a card change.
  useEffect(()=>{
    if(receipt&&!snapshot.history.hasMore)receipts.reconcile(lessonKey,receipt,state.questions,endedSince(snapshot.history.entries,receipt.before))
  },[receipts,lessonKey,receipt,state.questions,snapshot])
  useEffect(()=>{
    const controller=new AbortController()
    lifetime.current=controller
    void models.load().catch(()=>{})
    return ()=>controller.abort()
  },[sessionId])
  useEffect(()=>{setAsking(false)},[card,ticket.other])
  const [topicNotice,setTopicNotice]=useState()
  const topicChecked=useRef(false)
  useLayoutEffect(()=>{
    if(topicChecked.current || !topic || initial || !rows.length || history.hasMore ||
      native.historyLoadStatus==='error' || !ownsLesson())return
    topicChecked.current=true
    // The launcher supplies a chat draft, even when a question currently
    // owns the dock. Never put a topic into an answer or overwrite an
    // unsent opener recovered from a legacy first-turn review.
    const chatKey=retryOnly(state.transcript,meta)?previousOpeningKey(workspace,sessionId,meta,unsavedDrafts):
      lessonDraftKey(workspace,sessionId,null,false)
    const chat=chatKey===draftKey?slot:openDraft(chatKey,unsavedDrafts)
    const before=chat.getSnapshot()
    if(before.raw===null && !before.warning && !before.other && !before.dirty && chat.ready(before)){
      chat.edit({thought:topic})
      const saved=chat.getSnapshot()
      if(!saved.other && saved.value.thought===topic){
        if(pending)setTopicNotice({card,message:saved.warning||'本次主题已保留，答完当前题后可在聊天框里修改或发送。'})
        return
      }
    }
    setTopicNotice({message:'已保留原有的课堂消息草稿，本次主题未写入。',unsaved:topic})
  },[topic,initial,history.hasMore,native.historyLoadStatus,rows.length,owned])
  useEffect(()=>{
    if(!native.running) {setWaiting(false);return}
    const handle=setTimeout(()=>setWaiting(true),5500)
    return ()=>clearTimeout(handle)
  },[native.running])
  const pendingSend=hasPendingSubmission(native)
  useEffect(()=>{
    if(!native.running && !native.awaitingFirstTurn && !pendingSend && following) {
      const timeout=setTimeout(()=>setFollowing(false),1200)
      return ()=>clearTimeout(timeout)
    }
    if(native.running && following)setFollowing(false)
  },[native.running, native.awaitingFirstTurn, pendingSend, following])
  useEffect(()=>{
    if(!history.hasMore || native.loadingOlder || native.historyLoadStatus==='error') return
    void session.loadOlder().catch(()=>setUnavailable(true))
  },[native.loadingOlder,history.hasMore,history.entries[0]?.event?.seq,native.historyLoadStatus])

  const busy=!!sending||following||native.running||pendingSend||native.awaitingFirstTurn
  // A failed turn can arrive before the send receipt. Keep the submit
  // guard until the receipt settles, but stop showing reply progress now.
  const responding=busy&&!approval&&!failure&&owned&&native.openState==='open'
  const localBlocked=!!(busy || accepted || confirming || awaitingAction?.retest || ticket.other || !owned || native.openState!=='open'||native.removed||history.hasMore||
    model.routable!==true||model.status==='selecting'||model.pending)
  // Older hosts do not advertise the exchange. Never upload a v1 draft
  // until the learner has resolved its existing local review or conflict.
  const supportsDrafts=hasSync(ctx) && owned && !history.hasMore && native.historyLoadStatus!=='error' &&
    !native.removed && native.openState==='open' && shared?.value?.answerDrafts===true
  const value=useMemo(()=>sharedAnswer(pending,ticket),[pending,ticket])
  const exchangeable=supportsDrafts && !shared?.value?.sourceUnconfirmed
  // A protected local draft still needs a read and a conditional claim.
  // In particular, skipping must never bypass an unseen queued answer.
  const reviewLocal=!!pending && !!(repair || ticket.other || !value && (ticket.raw || ticket.warning))
  // A switch during preflight must still save the edit. Once dispatched,
  // only the native submission receipt may settle the original answer.
  const answerLifetime=useMemo(()=>card?pluginAnswerLifetime(departingAnswers,ctx,lessonKey,meta.directory,card,slot,()=>
    (view.closed()||view.id!==sessionId)&&
    receipts.sending(draftKey)?.card!==card&&receipts.get(lessonKey)?.card!==card):undefined,
    [departingAnswers,ctx,lessonKey,meta.directory,card,slot,view,sessionId,draftKey,receipts])
  const exchange=useAnswerExchange({
    lifetime:answerLifetime,liveSave:desktopSurface(),
    docked:true,preferPeer:!pending&&!busy&&!draft.thought&&!draft.format&&!images.items.length&&!writingChat&&!ticket.other&&!approval,
    // DSH can allocate a different blank local session after a restart.
    // The foreign row already binds its original classroom and occurrence.
    peerScope:JSON.stringify([workspace.workspaceId,workspace.path,meta.directory]),
    scope:JSON.stringify([lessonKey,meta.directory]),enabled:exchangeable,native:card,value,
    paused:localBlocked||asking||!!approval,reviewLocal,
    rpc:async command=>{
      if(!ownsLesson())throw Error('课程目录已变更，请核对后再进入。')
      return localCourses(ctx,workspace,{action:'answer-drafts',directory:meta.directory,
        sessionId:rows.length?sessionId:undefined,native:card,command},new AbortController().signal)
    },
    replace:remote=>{
      if(!pending || repair || localFrozen || lock.current || !ownsLesson())return false
      const installed=installAnswer(pending,slot,ticket,remote)
      if(installed && remote){
        answerLifetime.synced()
        markSynced(lessonKey,pending,slot,remote)
      }
      return installed
    },
    onSynced:remote=>{
      if(!pending||!ownsLesson())return
      if(ticket===slot.getSnapshot())answerLifetime.synced()
      markSynced(lessonKey,pending,slot,remote)
    },
    submit:remote=>{
      if(!pending || !matchesAnswer(pending,ticket,remote) || localBlocked || asking || approval)return false
      const text=actionText(remote.dontKnow?'我还不会':'作答',pending,ticket.value)
      return send(text,pending,{queued:true})
    },
  })
  const exchangeBlocked=!!pending && exchangeable && exchange.blocked
  const frozen=localFrozen || exchangeBlocked&&!exchange.reviewing
  useLayoutEffect(()=>{
    if(exchangeBlocked && asking)setAsking(false)
  },[exchangeBlocked,asking])
  // No uncoordinated dispatch during host negotiation or while the shared
  // source is ambiguous. Legacy hosts that return a normal history without
  // the capability continue to use the original local ticket path.
  const checking=!!pending && hasSync(ctx) && (!shared || shared.offline&&!shared.value ||
    shared.value?.sourceUnconfirmed || native.historyLoadStatus==='error')
  const blocked=localBlocked || exchangeBlocked || checking
  useEffect(()=>{
    if(supportsDrafts&&!shared.value.sourceUnconfirmed && !sending)
      reconcileSynced(lessonKey,state.questions,unsavedDrafts,receipt?.id)
  },[supportsDrafts,shared?.value?.sourceUnconfirmed,lessonKey,state.questions,unsavedDrafts,receipt,sending])
  const room=useMemo(()=>ws&&owned?recent(ctx,ws,spaces.archivedSessionIds):[],[ws,owned,spaces.archivedSessionIds,sessionList])
  const spaceTitle=workspace.title==='default-workspace'?'默认工作区':workspace.title||workspace.path
  // Request only summaries, never another lesson's messages. Older
  // hosts can still display the names from their recent session list.
  const fetchCatalog=owned&&hasSync(ctx)&&!catalog&&(!!filter.trim()||kind!=='all')
  useEffect(()=>{
    if(!fetchCatalog)return
    const controller=new AbortController()
    const {signal}=controller
    void localCourses(ctx,workspace,{action:'list',sessionIds:[]},signal).then(list=>{
      if(!signal.aborted&&Array.isArray(list))setCatalog(list)
    }).catch(()=>{})
    return ()=>controller.abort()
  },[ctx,workspace,fetchCatalog])
  const display=useMemo(()=>{
    const active={sessionId,course:meta.course,directory:meta.directory}
    const current=room.find(r=>r.sessionId===sessionId)
    const lessons=current?room.map(r=>r===current?{...r,...active}:r):[active,...room]
    const items=owned&&catalog?catalog:[]
    return withCourseTitles(lessons,shared?.value?.directory===meta.directory?[...items,shared.value]:items)
  },[sessionId,meta,room,catalog,owned,shared?.value])
  const pendingList=display.filter(r=>courseMatches(r,filter,kind,workspace.path))
  const due=useMemo(()=>pendingReviewCount(state,attempts,verified),[state,attempts,verified])
  const latestReview=useMemo(()=>reviewTarget(state,attempts,verified),[state,attempts,verified])
  function retry(text) {
    if(!setup)return send(text)
    return send(openingRequest(setup,text),undefined,{opening:true,variant:true})
  }
  async function send(text,question,{opening=false,chat=false,queued=false,advance=false,variant=false,pictures}={}) {
    if(lock.current || (queued?localBlocked:blocked) || !text.trim() || slot.getSnapshot()!==ticket || receipts.get(lessonKey)?.key===draftKey)return false
    const action=lessonAction(text)
    if(action&&awaitingAction)return false
    const asked=question && text.startsWith('【先问老师 #')
    const answer=question && !asked
    if(text!==setup && !opening && isSlash(text)) {setError('课堂内容含有独立的斜杠指令，请删去该指令或在 DSH 会话中直接使用。');return false}
    const flight={answerKey:answer?draftKey:null,openingKey:opening?draftKey:null}
    lock.current=flight
    setSending(flight)
    setError('')
    const parent=lifetime.current.signal
    const current=()=>!parent.aborted && !view.closed() && view.id===sessionId
    const before=eventSource.getSnapshot().entries.at(-1)?.event?.seq
    let claimed=false,dispatched=false
    const verify=()=>{
      if (!ownsLesson()) throw Error('工作区或课程目录已变更，请从原工作区重新进入。')
      const live=session.getSnapshot()
      const latest=eventSource.getSnapshot()
      // A same-ID replacement during preflight invalidates the displayed
      // answer too. Compare with the rendered input before reusing its state.
      if(!sameRows(rows,messages(latest.entries).rows))throw Error('会话已有变化，请确认最新记录再提交。')
      const currentState=local.state
      const latestQuestion=currentState.pending
      if(action?.id!=null && !currentState.ungraded.some(q=>q.id===action.id))
        throw Error('这道题已不在待批改列表，请核对最新学习记录。')
      const pendingRequest=receipts.sending(draftKey)
      if(answer && (receipts.get(lessonKey)?.key===draftKey ||
        (pendingRequest && pendingRequest.card===card && !endedSince(latest.entries,pendingRequest.before))))
        throw Error('已发给老师，请等待课堂更新。')
      if(action && awaitingLessonAction(latest.entries,rows,receipts.get(actionKey)??receipts.sending(actionKey),failure))
        throw Error('已发给老师，请等待课堂更新。')
      if(live.openState!=='open'||live.running||live.removed||live.awaitingFirstTurn||hasPendingSubmission(live)||
        latestQuestion?.id!==pending?.id||latest.entries.at(-1)?.event?.seq!==before||
        (question && latestQuestion?.id!==question.id)) throw Error('会话已有变化，请确认最新记录再提交。')
      checkModel(models.store.getSnapshot(),model.current)
      if((question || chat || opening || advance) && (repair || !slot.ready(ticket,card)))throw Error('草稿已有变化，请核对后再提交。')
      if(olderRetry && (chat || advance)){
        const direct=lessonDraftKey(workspace,sessionId,null,false)
        if(draftKey!==direct && lessonDraftKey(workspace,sessionId,null,true,meta,unsavedDrafts)===direct)
          throw Error('另一窗口已更新课堂消息，请重新打开并核对草稿。')
      }
    }
    const commit=async signal=>{
      if(!current())return
      await checkSkill(ctx,sessionId,signal,description)
      signal.throwIfAborted()
      await waitForModel(models,signal)
      const marker=opening&&!chat?await continuation?.(text):undefined
      signal.throwIfAborted()
      if(!current())return
      marker?.verify()
      verify()
      const content=[{type:'text',text}]
      if(pictures){
        content.push(...await promptImages(pictures,session,signal))
        signal.throwIfAborted()
        if(!current())return
        // Encoding a long screenshot can outlive the displayed draft,
        // model selection, or even this retained lesson.
        marker?.verify()
        verify()
      }
      if(answer && exchangeable && !queued){
        claimed=await exchange.claim(value)
        if(!claimed)return
        if(signal.aborted || !current()){exchange.release();claimed=false;return}
        // The shared write is asynchronous. Check the native journal,
        // scope and exact local ticket again before dispatch.
        verify()
      }
      dispatched=true
      // Store host acceptance before the detached view checks its signal.
      // The native journal, not navigation, confirms the final delivery.
      const token=answer?{card,before}:{...action,tail,before,failure}
      const response=await receipts.dispatch(answer?draftKey:action?actionKey:null,token,{signal,parent},
        ()=>session.prompt(content, 'queue',signal),()=>{
          if(!ownsLesson())return
          const latest=eventSource.getSnapshot()
          if(answer)confirmAnswer(receipts,lessonKey,{key:draftKey,id:question.id,text,card,slot,ticket,before},latest,rows)
          else if(!latest.hasMore&&!endedSince(latest.entries,before)&&sameRows(rows,messages(latest.entries).rows))
            receipts.accept(actionKey,token)
        })
      // Finish inside the opening lock and before the cancellation check.
      // A receipt only retires the exact revision that was sent. A request
      // for a different exercise never consumes the editor's message.
      if(opening && response?.ok && response.value?.accepted===true)
        confirmOpening(eventSource,text,current()&&!signal.aborted,ownsLesson,()=>{
          marker?.accept()
          if(chat)slot.finish(ticket,'chat')
          // The journal can already have mounted the formerly empty chat
          // editor before the ACK arrives. Read the transferred value there.
          if(variant && carryOpening(workspace,sessionId,unsavedDrafts,draftKey,ticket) && current())
            setRestoredChat(true)
        })
      signal.throwIfAborted()
      if(pictures&&response?.error?.code==='session/attachment-invalid'){
        dispatched=false
        throw Error(response.error.details?.reason==='MODEL_DOES_NOT_SUPPORT_IMAGES'
          ?'当前模型不支持图片。图片和文字已保留，请切换到支持图片的模型。'
          :'DSH 未接收图片。请检查图片格式和大小，或先移除图片再发送文字。')
      }
      if(response?.ok && response.value?.accepted===false)dispatched=false
      if(!response?.ok || response.value?.accepted!==true) throw Error('未能确认发送结果，请先查看 DSH 原会话，避免重复提交。')
      return true
    }
    const deliver=()=>withSubmissionDeadline(parent,commit)
    try {
      // A first turn can share one draft across two different blank
      // sessions. Serialize it by workspace and directory, not by host ID.
      const confirmed=opening?await withOpeningLock(workspace,meta,deliver):window.navigator?.locks?.request?
        await window.navigator.locks.request('lh-send:'+sessionId,{ifAvailable:true},held=>{
          if(!held)throw Error('另一窗口正在提交本课，请稍候。')
          return deliver()
        }):await deliver()
      if(!confirmed || !current() || !ownsLesson())return dispatched
      if(pictures)images.clear(pictures)
      if(setup && (text===setup || opening)) {
        remember(workspace,meta,sessionId)
        setSetup('')
        void renameLesson(session,meta.course)
      }
      if(asked||chat&&!opening)slot.finish(ticket,asked?'question':'chat')
      if(!asked)setAsking(false)
      setFollowing(true)
      if(!text.startsWith('【整理课堂笔记】'))setTab('class')
      return true
    } catch(e) {
      if(current())setError(e?.message||'发送失败，请检查 DSH 连接。')
      return dispatched
    } finally {
      // A timeout after dispatch is ambiguous: keep the claim until a
      // verified native receipt arrives. Never automatically resubmit.
      if(claimed&&!dispatched)exchange.release()
      lock.current=null
      if(current())setSending(null)
    }
  }
  async function stop() {
    try{const r=await session.cancel();if(!r.ok) throw Error()}catch{setError('请在 DSH 原会话中检查停止状态。')}
  }
  function download() {
    const url=URL.createObjectURL(new Blob([notebook(meta.course,state)],{type:'text/markdown;charset=utf-8'}))
    const a=window.document.createElement('a')
    a.href=url
    a.download=meta.course.replace(/[<>:"/\\|?*\u0000-\u001f]/gu,'_')+'-学习记录.md'
    a.click()
    setTimeout(()=>URL.revokeObjectURL(url),15000)
  }
  function navigate(next,key=null){
    setAnchor(next==='class'&&Number.isInteger(key)?key:undefined)
    if(view.id===sessionId)view.cancelSwitch()
    setLedgerTarget((next==='review'||next==='history')&&typeof key==='string'?key:null)
    setTab(next)
    setSidebar(false)
    setAsking(false)
  }
  const changes=async row=>{
    navigate('class')
    try { await switchTo(row) } catch(e){setError(e.message)}
  }
  const study=useRef(null)
  const discussing=!!pending&&asking&&!ticket.other&&tab==='class'
  const modal=useDiscussionOverlay(study,discussing)
  const modelHelp=modal?'点「继续答题」后，可在课堂底部切换模型。':'可在课堂底部切换模型。'
  const alert=error || (!owned?'暂时无法确认课程归属，请检查 DSH 连接和工作区。':
    native.openState!=='open'?'DSH 会话连接中断，请重新连接后再试。':
    model.routable===false?'请在 DSH 设置中配置模型。'+modelHelp:
    model.status==='error'?'DSH 模型目录加载失败。':
    native.historyLoadStatus==='error'||unavailable?'较早的记录未读全，请从原会话重开课堂。':
    history.hasMore?'正在恢复课堂记录…':
    approval?'DSH 正在等待你确认操作。请先查看命令和目标目录，再决定是否允许。':
    failure?failure+(offerModel?modelHelp:''):ticket.warning||(checking?'正在核对共享课堂，草稿会保留在此窗口。':''))
  const navigation=[
    ['library',LibraryBig,'全局课程'],['review',ListChecks,'错题复测',due],
    ['new',Plus,'新建课程'],['notes',NotebookPen,'课堂笔记'],['history',History,'学习记录',state.questions.length+attempts.length],
  ]
  const tools=[['class',GraduationCap,'课堂'],['review',ListChecks,'错题复测'],['history',History,'学习记录']]
  return <div ref={study} className={['study',sidebar?'show-side':'',folded?'folded':'',asking?'asking':''].join(' ')} data-tone={theme}>
    {chart&&<HeatmapDialog key={workspace.workspaceId} workspaces={spaces.items} current={workspace.workspaceId}
      call={(ws,params,signal)=>localCourses(ctx,ws,params,signal)} theme={theme} close={()=>setChart(false)}/>}
    {sidebar&&<button inert={modal} className="scrim" onClick={()=>setSidebar(false)} aria-label="关闭课程菜单"/>}
    <aside inert={modal}>
      <div className="brand">
        <button aria-label="回到本课" onClick={()=>navigate('class')}><LhMark className="logo"/></button>
        <span>DSH <b>学习</b></span>
        <button title="收起侧栏" aria-label="收起侧栏" onClick={()=>{setSidebar(false);setFolded(true)}}><PanelLeft/></button>
      </div>
      <div className="space-row">
        <button className="workspace" title={workspace.path} onClick={()=>navigate('library')}><FolderOpen/><span>{spaceTitle}</span><ChevronDown/></button>
        <button title="新建课程" aria-label="在工作区新建课程" onClick={()=>navigate('new')}><FolderPlus/></button>
      </div>
      <button className="path" title={meta.directory} onClick={()=>navigate('notes')}>{meta.directory}</button>
      <nav>{navigation.map(([id,Icon,name,n])=><button key={id} aria-current={tab===id?'page':undefined} onClick={()=>navigate(id)}>
        <Icon/>{name}{n>0&&<span>{n}</span>}</button>)}
        {hasSync(ctx)&&<button type="button" data-testid="dsh-heatmap" onClick={()=>setChart(true)}><Grid2X2/>学习热力图</button>}
      </nav>
      <div className="search-row">
        <span>课程</span><label><Search/><input aria-label="搜索课程" type="search" placeholder="搜索课程…" value={filter} onChange={e=>setFilter(e.target.value)}/></label>
      </div>
      <CourseKinds value={kind} onChange={setKind}/>
      <div className="courses" aria-label="最近上课">
        {pendingList.map(r=><button key={r.sessionId} aria-current={r.sessionId===sessionId?'true':undefined} onClick={()=>void changes(r)}>
          <strong title={r.directory}>{r.title||r.course}</strong>
          <small>{r.sessionId===sessionId?(pending?'等待回答':busy?'上课中':'当前课堂'):(r.detail||r.directory||'继续上课')}</small>
        </button>)}
        {!pendingList.length&&(filter||kind!=='all')&&<p className="hint">没有找到匹配的课程</p>}
      </div>
      <div className="bottom-nav">
        <button onClick={go}><ExternalLink/>DSH 工作区</button>
        <button onClick={()=>{const next=theme==='dark'?'light':'dark';setTheme(next);writeCache('learnharness-theme',next)}} title="切换明暗主题" aria-label="切换明暗主题">{theme==='light'?<Moon/>:<Sun/>}{theme==='light'?'深色模式':'浅色模式'}</button>
      </div>
    </aside>
    <div className="desk" inert={modal}>
      <header>
        <button className="menu" aria-label="课程菜单" onClick={()=>{setSidebar(true);setFolded(false)}}><PanelLeft/></button>
        <h1>{shared?.value?.title || meta.course}</h1>
        <button className="sync" onClick={go} title="在 DSH 查看原会话">
          <span className={busy?'activity spin':'activity'}/>{owned?'DSH 会话':'连接中'}
        </button>
        <button aria-label="关闭课堂" title="关闭课堂，保留 DSH 会话" onClick={close}><X/></button>
      </header>
      <div className="toolbar">
        <button title={workspace.path} onClick={()=>navigate('library')}><Folder/><span>{spaceTitle}</span></button>
        <div className="tabs">
          {tools.map(([id,Icon,name])=><button key={id} title={name} aria-label={name} aria-pressed={tab===id} onClick={()=>navigate(id)}><Icon/></button>)}
        </div>
        <div className="spacer"/>
        <button title="查看 DSH 会话" onClick={go}><ExternalLink/><span>原会话</span></button>
        <button title="课堂笔记" onClick={()=>navigate(tab==='notes'?'class':'notes')}><FileText/>{tab==='notes'?'课堂':'笔记'}</button>
      </div>
      {alert&&!modal&&<div className="notice" role="alert"><span>{alert}</span>
        <button onClick={go}>{approval?'去 DSH 确认':'打开 DSH'}</button>
        {(model.routable!==true||model.status==='error')&&<button onClick={()=>void models.load().catch(()=>{})}>刷新模型</button>}
        {error&&<button aria-label="关闭提示" onClick={()=>setError('')}><X/></button>}
      </div>}
      {ticket.other&&<DraftConflict ticket={ticket} disabled={busy||accepted}
        resolve={keep=>{slot.resolve(ticket,keep);setError('')}}/>}
      <WaitingGrade.Provider value={waitingGrade}>
      {tab==='class'?<>
        <Journal searchAnchor={anchor} scroll={journalRef} asking={asking} state={state} running={responding&&!asking} streaming={asking?'':streaming} course={shared?.value?.title||meta.course} initial={setup} shared={shared} send={send} blocked={blocked}/>
        <div className="dock">
          {exchange.panel}
          {topicNotice&&(topicNotice.unsaved||topicNotice.card===card)&&<div className="waiting-note" role="status">
            {topicNotice.message}
            {topicNotice.unsaved&&<details><summary>查看本次主题</summary>
              <div style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere',maxHeight:'12dvh',overflow:'auto'}}>{topicNotice.unsaved}</div>
            </details>}
            <button type="button" onClick={()=>setTopicNotice()}>知道了</button>
          </div>}
          {waiting&&!approval&&<div className="waiting-note">可在原会话查看处理进度。<button onClick={go}>查看 DSH</button></div>}
          {state.parked&&<div className="waiting-note" role="status">原题和草稿已暂存，复测批改后自动恢复。</div>}
          {pending&&state.ungraded.length>0&&<div className="waiting-note" role="status">有 {state.ungraded.length} 道题待批改。<button onClick={()=>navigate('history','ungraded')}>查看学习记录</button></div>}
          {shared?.value?.corrections?.some(r=>r.action==='pending')&&
            <div className="waiting-note" role="status">有历史复测需要核对。<button onClick={()=>navigate('history')}>查看学习记录</button></div>}
          {pending?exchange.receipt?(native.running?<button type="button" className="stop" onClick={stop}>停止</button>:null):
            <Question journal={journalRef} key={card} q={pending} draft={draft} update={update} holdInput={exchange.holdInput} blocked={blocked} send={send} frozen={frozen} accepted={accepted}
              repair={repair} conflictPending={!!ticket.other||exchangeBlocked}
              asking={asking} setAsking={setAsking} running={native.running} stop={stop}/>:
            !exchange.answering&&<LessonComposer state={state} setup={setup} meta={meta} reviewKey={latestReview} images={images}
              pauseAdvance={!!alert||!!awaitingAction?.advance}
              kind={shared?.value?.kind||display.find(r=>r.sessionId===sessionId)?.kind}
              draft={draft} update={update} blocked={blocked} busy={busy} conflict={!!ticket.other||sending?.openingKey===draftKey} send={send}
              navigate={navigate} running={native.running} stop={stop} setWritingChat={setWritingChat}
              report={setError} Supplement={Supplement}/>}
          <div className="footnote"><span>{model.status==='loading'?'正在同步 DSH 模型…':embedded?'当前窗口课堂':'请保持 DSH 原页面开启'}</span>
            <Models directory={models} state={model} report={setError} disabled={!!busy}/>
          </div>
        </div>
      </>:tab==='library'||tab==='new'?
        <Library key={tab} meta={meta} switchTo={switchTo} view={view} spaces={spaces} workspace={workspace} firstMode={tab==='new'?'new':'courses'} navigate={navigate}/>:
        <Ledger files={{ctx,workspace,sessionId,meta,owned}} tab={tab} setTab={navigate} state={state} course={meta.course} send={send} blocked={blocked||!!setup} ledgerTarget={ledgerTarget}
          shared={shared} attempts={attempts} verified={verified} practiceDrafts={practiceDrafts} retry={retry} retrying={awaitingAction?.retest} canRetry={!blocked&&!pending&&!state.awaiting&&!state.parked}
          download={download} busy={busy&&!approval} go={go}/>}
      </WaitingGrade.Provider>
    </div>
    {discussing&&<Discussion key={card} modal={modal} warning={modal&&alert} approval={approval} q={pending} draft={draft} update={update} holdInput={exchange.holdInput} send={send} blocked={blocked}
      close={()=>setAsking(false)} state={state} streaming={streaming} busy={responding} running={native.running} stop={stop} go={go}/>}
  </div>
}
