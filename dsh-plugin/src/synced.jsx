import React, {useEffect,useState} from 'react'
import {RotateCcw} from 'lucide-react'
import {hasSync, localCourses, sharedQuestion} from './sync.js'
import {matchesGrades,needsGradeCards} from './classroom-projection.js'
import {Prose} from './prose.jsx'
import {noteRecoveryNotice} from '../sync/notice.mjs'

export function useSharedLesson(ctx,workspace,owned,meta,sessionId,committed,revision,local){
  const [saved,setSaved]=useState()
  const key=JSON.stringify([workspace.workspaceId,workspace.path,sessionId,meta.directory])
  useEffect(()=>{
    if(!owned || !hasSync(ctx))return
    const controller=new AbortController()
    const {signal}=controller
    let running=false,version,busy=false,generation=0
    async function load(decision){
      if(signal.aborted || busy || (!decision && (running || document.hidden)))return
      const stamp=++generation
      running=true
      busy=!!decision
      if(busy)setSaved(last=>({...last,saving:true,warning:''}))
      try{
        let value=await localCourses(ctx,workspace,{action:'view',directory:meta.directory,
          sessionId:committed?sessionId:undefined,version,...(committed && needsGradeCards() && {includeGradeCards:true}),...decision},signal)
        if(signal.aborted || stamp!==generation)return
        if(value?.gradeStamp && !await matchesGrades(local,value)){
          value={...value,sourceUnconfirmed:true,gradeCheckUnavailable:needsGradeCards() && !Array.isArray(value.gradeCards),
            passed:[],reopened:[],corrections:[]}
        }
        if(value?.gradeCards)value={...value,gradeCards:undefined}
        if(!signal.aborted && stamp===generation && !value?.unchanged){
          // A successful retry must also clear an earlier file warning
          // when the verified contents and therefore version did not change.
          version=value?.notesUnavailable||value?.sourceUnconfirmed?undefined:value?.version
          // Pin the decision to exactly the course version the learner saw.
          const decide=(serial,choice)=>load({action:'review-decision',serial,decision:choice,
            version:value.version,courseId:value.id})
          // A same-ID journal rewrite may change which local card a pass
          // refers to. A response only vouches for the replay it refreshed.
          setSaved({key,value,decide,revision})
        }
      }catch{
        if(signal.aborted || stamp!==generation)return
        setSaved(last=>({key,value:last?.key===key?last.value:null,revision:last?.key===key?last.revision:undefined,offline:true,
          warning:decision?'未能确认订正结果，请等待同步刷新后重新核对。':''}))
        version=undefined
      }finally{if(stamp===generation){running=false;busy=false}}
    }
    const poll=()=>void load()
    poll()
    const timer=setInterval(poll,9000)
    window.addEventListener('focus',poll)
    document.addEventListener('visibilitychange',poll)
    return ()=>{
      controller.abort()
      clearInterval(timer)
      window.removeEventListener('focus',poll)
      document.removeEventListener('visibilitychange',poll)
    }
  },[ctx,key,owned,committed,revision,local])
  return owned && saved?.key===key ? saved : null
}

export function ReviewCorrections({shared,disabled}){
  const [confirm,setConfirm]=useState(null)
  const rows=shared?.value?.corrections
  if(!rows?.length)return null
  const blocked=disabled || shared.offline || shared.saving
  const pending=rows.filter(r=>r.action==='pending').length
  return <section className="review-repairs" aria-label="核对历史复测">
    <h3>核对历史复测{pending?' · '+pending+' 条待核对':''}</h3>
    <p className="hint">旧版可能把另一题的作答算作原题复测。请核对两题。订正只改变本机同步库的复测结论，保留原会话和笔记。</p>
    {shared.warning&&<p role="alert">{shared.warning}</p>}
    {rows.map(r=>{
      const corrected=r.action==='correct'
      const deciding=confirm?.serial===r.serial && confirm.version===shared.value.version
      const commit=action=>{setConfirm(null);void shared.decide(r.serial,action)}
      return <article key={r.serial}>
        <small>{new Date(r.time).toLocaleString()} · {corrected?'已恢复待复测':r.action==='pending'?'原记录显示通过':'已保留通过'}</small>
        <details open={r.action==='pending'}>
          <summary>对照题目与当时作答</summary>
          <p>原错题</p><Prose text={r.question} passive/>
          <p>旧版计作复测的题目</p><Prose text={r.alternate} passive/>
          {r.answer&&<p className="quoted">{r.answer}</p>}
          {deciding?<div className="actions">
            <button className="primary" disabled={blocked} onClick={()=>commit(corrected?'undo':'correct')}>
              {corrected?'确认恢复为通过':'确认恢复待复测'}</button>
            <button onClick={()=>setConfirm(null)}>取消</button>
          </div>:<div className="actions">
            <button disabled={blocked} onClick={()=>setConfirm({serial:r.serial,version:shared.value.version})}>
              {corrected?'撤销订正':'订正为待复测'}</button>
            {r.action==='pending'&&<button disabled={blocked} onClick={()=>commit('keep')}>保留通过</button>}
          </div>}
        </details>
      </article>
    })}
  </section>
}

const states={visited:'已学',current:'当前',upcoming:'待学'}
const grades={correct:'正确',incorrect:'待复测',assisted:'有提示',unknown:'我还不会',weak:'待巩固',skipped:'已跳过',ungraded:'待批改'}
const source={desktop:'桌面课堂',plugin:'DSH 课堂',notes:'课程笔记'}

export function SharedLesson({value,expanded=false}){
  const [more,setMore]=useState(12)
  const [open,setOpen]=useState(expanded)
  if(!value)return null
  const {rows,progress,plan,mastery}=value
  const notice=value.gradeCheckUnavailable?'当前浏览器无法核对同步成绩。已保留本次课堂的记录，请更新本机 DSH 插件后刷新。':
    value.sourceUnconfirmed?'原会话和本机同步库的记录有差异。已保留两端内容，请先核对原会话。':
    value.notesUnavailable?'课程文件暂时无法核对，保留上次同步的记录。下次刷新会自动重试。':
    noteRecoveryNotice(value.noteRecovery)
  if(!rows.length && !progress && !plan && !mastery.length && !notice)return null
  const current=plan?.nodes.find(n=>n.status==='current')
  const chat=rows.filter(r=>r.tag!=='note')
  const notes=rows.filter(r=>r.tag==='note')
  return <>
  {notice&&<p className="hint" role="status">{notice}</p>}
  <details className="shared-lesson" open={open} onToggle={e=>{if(e.target===e.currentTarget)setOpen(e.currentTarget.open)}}>
    <summary>同步学习记录 · {rows.length} 条{current?'　'+current.title:''}</summary>
    {open&&<>
      {progress&&<section><h3>学习进度</h3><Prose text={progress} passive/></section>}
      {plan?.nodes.length>0&&<section><h3>学习计划</h3>
        {plan.nodes.map(n=><div className="shared-step" key={n.id}><span>{states[n.status]}</span><span>{n.title}</span></div>)}
      </section>}
      {!!mastery.length&&<details><summary>掌握证据 · {mastery.length}</summary>
        {mastery.slice().reverse().map((m,i)=><p key={i}>{m.dontKnow?'我还不会':m.correct===null?'记录':m.weak?'待巩固':m.correct?'已答对':'需复习'} · {m.name}
          {m.confidence!=null && ' · 把握度 '+m.confidence+'%'}{m.detail&&<span className="quoted">{m.detail}</span>}</p>)}
      </details>}
      {notes.map(row=><details key={row.id} open={!chat.length}><summary>课堂笔记</summary><Prose text={row.text} passive/></details>)}
      {chat.length>more&&<button onClick={()=>setMore(n=>n+30)}>查看更早的 {Math.min(30,chat.length-more)} 条</button>}
      {chat.slice(-more).map(r=><section key={r.id}>
        <small>{source[r.channel]} · {r.who==='user'?'我':'老师'}{r.time?' · '+new Date(r.time).toLocaleString():''}</small>
        {r.who==='user'?<p className="quoted">{r.text}</p>:<Prose text={r.text} passive/>}
      </section>)}
    </>}
  </details></>
}

export function SharedAttempts({items,review,disabled,retry}){
  return items.slice().reverse().map(q=><article key={q.id}>
    <small>{source[q.channel]} · {q.review?.outcome==='independent'?'复测通过':grades[q.grade]}
      {q.confidence!=null?' · 把握度 '+q.confidence+'%':''}</small>
    <Prose text={q.question} passive/>
    {q.options?.map((o,i)=><div key={i}>{String.fromCharCode(65+i)}. {o}</div>)}
    {(q.answer||q.feedback||q.review?.answer)&&<details><summary>我的答案与讲解</summary>
      {q.answer&&<p className="quoted">{q.answer}</p>}{q.feedback&&<Prose text={q.feedback} passive/>}
      {q.review?.answer&&<p className="quoted">复测 · {q.review.answer}</p>}</details>}
    {review&&<button className="primary" disabled={disabled} onClick={()=>void retry(sharedQuestion(q.id))}><RotateCcw/>换题复测</button>}
  </article>)
}
