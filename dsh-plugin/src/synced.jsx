import React, {useEffect,useState} from 'react'
import {RotateCcw} from 'lucide-react'
import {hasSync, localCourses, sharedQuestion} from './sync.js'
import {Prose} from './prose.jsx'

export function useSharedLesson(ctx,workspace,owned,meta,sessionId,committed,refresh){
  const [saved,setSaved]=useState()
  const key=JSON.stringify([workspace.workspaceId,workspace.path,sessionId,meta.directory])
  useEffect(()=>{
    if(!owned || !hasSync(ctx))return
    const controller=new AbortController()
    const {signal}=controller
    let running=false,version
    async function load(){
      if(running || signal.aborted || document.hidden)return
      running=true
      try{
        const value=await localCourses(ctx,workspace,{action:'view',directory:meta.directory,
          sessionId:committed?sessionId:undefined,version},signal)
        if(!signal.aborted && !value?.unchanged){
          version=value?.version
          setSaved({key,value})
        }
      }catch{
        if(!signal.aborted)setSaved(last=>({key,value:last?.key===key?last.value:null,offline:true}))
        version=undefined
      }finally{running=false}
    }
    void load()
    const timer=setInterval(load,9000)
    window.addEventListener('focus',load)
    document.addEventListener('visibilitychange',load)
    return ()=>{
      controller.abort()
      clearInterval(timer)
      window.removeEventListener('focus',load)
      document.removeEventListener('visibilitychange',load)
    }
  },[ctx,key,owned,committed,refresh])
  return owned && saved?.key===key ? saved : null
}

const states={visited:'已学',current:'当前',upcoming:'待学'}
const grades={correct:'正确',incorrect:'待复测',assisted:'有提示',unknown:'我还不会',weak:'待巩固',skipped:'已跳过',ungraded:'待批改'}
const source={desktop:'桌面课堂',plugin:'DSH 课堂',notes:'课程笔记'}

export function SharedLesson({value,expanded=false}){
  const [more,setMore]=useState(12)
  const [open,setOpen]=useState(expanded)
  if(!value)return null
  const {rows,progress,plan,mastery}=value
  if(!rows.length && !progress && !plan && !mastery.length)return null
  const current=plan?.nodes.find(n=>n.status==='current')
  const chat=rows.filter(r=>r.tag!=='note')
  const notes=rows.filter(r=>r.tag==='note')
  return <details className="shared-lesson" open={open} onToggle={e=>{if(e.target===e.currentTarget)setOpen(e.currentTarget.open)}}>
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
  </details>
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
