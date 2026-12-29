import React,{useId,useMemo,useRef,useState} from 'react'
import {ChevronLeft,ChevronRight,RotateCcw} from 'lucide-react'
import {makeRetestProblem,retestResponse} from '../../components/dsh/retest-core.ts'
import {actionText} from './lesson.js'
import {retestAnswerLimit} from './answer-limits.js'
import {sharedQuestion} from './sync.js'
import {Prose} from './prose.jsx'
import {Record,submitKey} from './question.jsx'
import {filterRows,gradeLabels,ledgerRows,practiceKey,practiceOption,reviewLabels,reviewSnapshot,sameReview} from './retest.js'

const tabs={pending:'待复测',passed:'已通过',skipped:'已跳过'}
const historyTabs={all:'全部',ungraded:'待批改',pending:'待复测'}
const pageSize=16
const initial={query:'',channel:'',from:'',to:''}
const fresh=row=>({stage:'write',text:'',picks:[],expected:reviewSnapshot(row.review),helped:false,revealed:false})
const describe=row=>[row.source,row.type,row.time?new Date(row.time).toLocaleDateString():''].filter(Boolean).join(' · ')

function Comparison({row,answer,previous}){
  return <div className="practice-comparison">
    {answer&&<><h4>本次作答</h4><p className="quoted">{answer}</p></>}
    {previous&&<><h4>上次复测</h4><p className="quoted">{previous}</p></>}
    {row.answer&&<><h4>原作答</h4><p className="quoted">{row.answer}</p></>}
    {row.feedback?<><h4>老师的讲解</h4><Prose text={row.feedback} passive/></>:
      <p className="hint">原课堂没有留下讲解。可回到原课堂核对，也可请老师换题复测。</p>}
  </div>
}

function QuestionText({row}){
  return <>{row.context&&<Prose text={row.context} passive/>}<Prose text={row.question} passive/></>
}

function Original({row,shared,drafts,next,close,pin}){
  const key=practiceKey(row)
  const name=useId()
  // Only an interaction pins a snapshot. A card opened before another
  // host's save must not count an untouched, independent attempt as helped.
  const [local,setDraft]=useState(()=>drafts.get(key))
  const draft=local??fresh(row)
  const [error,fail]=useState('')
  const saving=useRef(false)
  const question=makeRetestProblem({prompt:row.question,multiple:!!row.multiple,
    choices:row.unknownMode?[]:row.options?.map(practiceOption)??[]},row.context)
  const done=draft.stage==='done'||row.status==='passed'
  const assessing=draft.stage==='assess'&&!done
  const reading=assessing||done
  const reveal=!question.thinkFirst||draft.revealed
  const answer=retestResponse(question,reveal?draft.picks:[],draft.text)
  const tooLong=answer.length>retestAnswerLimit
  const stale=!sameReview(draft.expected,row.review)
  const unavailable=!shared?.record||shared.offline||shared.saving
  const locked=unavailable||stale
  function patch(change){
    pin()
    const value={...draft,...change}
    drafts.set(key,value)
    setDraft(value)
    fail('')
  }
  function restart(){
    pin()
    drafts.delete(key)
    setDraft(undefined)
    fail('')
  }
  function check(){
    // The shared history deliberately contains no authored answer key.
    // Match Main's self-assessment path, never infer a verdict from prose.
    if(!locked&&!reading&&answer&&!tooLong)patch({stage:'assess'})
  }
  async function record(outcome){
    if(locked||saving.current||tooLong||done)return
    pin()
    saving.current=true
    fail('')
    const submitted=outcome==='skipped'?undefined:answer||undefined
    try{
      const result=await shared.record({id:row.id,card:row.card,expected:draft.expected?.time??null,
        outcome,answer:submitted})
      const confirmed=result?.reviews?.[row.id]
      if(!confirmed || result.sourceUnconfirmed || confirmed.outcome!==outcome || confirmed.answer!==submitted){
        fail('复测结果尚未确认，已保留本次作答。请重新读取记录后核对。')
        return
      }
      drafts.delete(key)
      setDraft({...fresh(row),stage:'done',expected:reviewSnapshot(confirmed),previous:row.review?.answer})
    }finally{saving.current=false}
  }
  const outcome=row.review?.outcome
  const checked=draft.picks.length&&reveal
  return <article className="practice-card" data-testid="retest-original">
    <div className="tagline"><strong>原题重做</strong><span>{describe(row)}</span>
      {close&&<button onClick={close} disabled={shared?.saving}>返回记录</button>}</div>
    <QuestionText row={row}/>
    {row.unknownMode&&<>
      {row.options.map((o,i)=><Prose key={i} text={practiceOption(o,i)} passive/>)}
      <p className="hint">原题未记录单选或多选，请直接写下答案。</p>
    </>}
    {!!question.choices.length&&(reveal||reading)&&<div className="practice-options"
      role={question.multiple?'group':'radiogroup'} aria-label={question.multiple?'多选':'单选'}>
      {question.choices.map((label,i)=><label key={i} data-picked={!!(reveal&&draft.picks.includes(i))}>
        <input type={question.multiple?'checkbox':'radio'} name={name} data-retest-option={i}
          checked={!!(reveal&&draft.picks.includes(i))} disabled={reading||locked}
          onChange={e=>patch({picks:!question.multiple?[i]:e.target.checked?[...draft.picks,i]:draft.picks.filter(n=>n!==i)})}/>
        <Prose text={label} passive/>
      </label>)}
    </div>}
    {!reading&&<>
      <div className="actions"><label htmlFor={name}>{checked?'补充思路（可选）':'先自己作答'}</label>
        {question.thinkFirst&&<button disabled={locked} data-testid="retest-reveal"
          onClick={()=>patch({revealed:!reveal,helped:true})}>{reveal?'自己写':'看选项'}</button>}</div>
      <textarea data-testid="retest-answer" id={name} rows={3} value={draft.text} disabled={shared?.saving}
        placeholder={checked?'写下判断的依据…':'写下你的答案或思路…'} onInput={e=>patch({text:e.currentTarget.value})}
        onKeyDown={e=>submitKey(e,check)}/>
      {tooLong&&<p role="alert">作答内容过长，请缩短后再核对。</p>}
      <p className="hint">{question.thinkFirst?'看过选项后答对会留在待复测里。':''}独立答对后移入已通过，原课作答记录保留。</p>
      <div className="actions">
        {row.status!=='skipped'&&<button disabled={locked||tooLong} onClick={()=>void record('skipped')}>跳过本题</button>}
        <span className="spacer"/>
        <button disabled={locked||tooLong} onClick={()=>void record('incorrect')}>查看解析</button>
        <button className="primary" data-testid="retest-check" disabled={locked||!answer||tooLong} onClick={check}>核对答案</button>
      </div>
    </>}
    {reading&&<>
      <h3 role="status">{assessing?'请对照原题，自评本次作答':reviewLabels[outcome]??'复测通过'}</h3>
      {(!done||outcome!=='skipped')&&<Comparison row={row} answer={done?row.review?.answer:answer}
        previous={done?draft.previous:row.review?.answer}/>}
      <div className="actions">
        {assessing?<><button disabled={locked} data-testid="retest-assess-fail" onClick={()=>void record('incorrect')}>仍需复测</button>
          <button className="primary" disabled={locked} data-testid="retest-assess-pass"
            onClick={()=>void record(draft.helped?'assisted':'independent')}>{draft.helped?'在帮助下答对了':'我独立答对了'}</button></>:
          <>{row.status!=='passed'&&<button disabled={locked} onClick={restart}>独立重做</button>}
            {next&&<button className="primary" disabled={shared?.saving} onClick={next}>下一题<ChevronRight/></button>}</>}
      </div>
    </>}
    {stale&&<div role="alert">另一端已更新这道题的复测记录。已保留本窗口的作答。
      {answer&&<p className="quoted">{answer}</p>}
      {row.status!=='passed'&&<button disabled={unavailable}
        onClick={()=>patch({expected:reviewSnapshot(row.review),stage:'write',helped:true})}>确认新记录，保留作答继续</button>}
    </div>}
    {error&&<p role="alert">{error}</p>}
  </article>
}

function Variant({row,state,send,blocked,retry,canRetry,retrying,primary}){
  if(row.status!=='pending'||row.ambiguous||row.problemError)return null
  const q=row.native
  const local=q&&!q.reopened
  if(local&&q.status!=='待复测')return null
  const reviewing=!!(retrying||state.parked||state.pending?.parent||state.pending?.sharedRetry)
  const disabled=reviewing||(local?blocked||!!state.awaiting:!canRetry)
  const label=reviewing?'复测中':!state.pending?'换题复测':local?'暂存当前题，先复测':'答完当前题后复测'
  return <button className={primary?'primary':undefined} disabled={disabled}
    onClick={()=>void (local?send(actionText('复测',q,{pendingId:state.pending?.id})):retry(sharedQuestion(q?.reopened??row.id)))}>
    <RotateCcw/>{label}</button>
}

function HistoryItem({row,open,Supplement,...actions}){
  const q=row.native
  return <article className="practice-record">
    <div className="tagline">{describe(row)}</div>
    {q?<Record q={q}/>:<div className="record">
      <div className="tagline">{row.topic}<b data-grade={row.status==='passed'?'正确':gradeLabels[row.grade]}>
        {row.status==='passed'?'复测通过':gradeLabels[row.grade]}</b>{row.confidence!=null&&' · 把握度 '+row.confidence+'%'}</div>
      <QuestionText row={row}/>{row.options?.map((o,i)=><Prose key={i} text={practiceOption(o,i)} passive/>)}
    </div>}
    {(row.answer||row.feedback||row.review)&&<details><summary>我的答案与讲解</summary>
      {row.review&&<strong>{reviewLabels[row.review.outcome]}</strong>}
      <Comparison row={row} answer={row.review?.answer}/></details>}
    {row.ambiguous&&<p role="alert">多条原题共用了同一编号，请回原课堂核对。</p>}
    {row.problemError&&<p role="alert">{row.problemError}，请回原课堂核对。</p>}
    <div className="actions">
      {row.grade==='ungraded'&&(q?<Supplement q={q} blocked={actions.blocked} send={actions.send}/>:
        <span className="hint">请在原课堂补充批改。</span>)}
      {open&&<button className={q?.reopened?undefined:'primary'} onClick={open}>原题重做</button>}
      <Variant row={row} {...actions} primary={!open||!!q?.reopened}/>
    </div>
  </article>
}

export function PracticeLedger({reviews,ledgerTarget,...props}){
  const initialTab=reviews?'pending':ledgerTarget==='ungraded'?'ungraded':'all'
  return <LedgerBody key={initialTab} initialTab={initialTab} reviews={reviews} reviewKey={reviews?ledgerTarget:null} {...props}/>
}

function LedgerBody({state,shared,verified,attempts,course,reviews,reviewKey,initialTab,drafts,setTab,...actions}){
  const [filter,change]=useState(initial)
  const [tab,select]=useState(initialTab)
  const [chosen,choose]=useState()
  const rows=useMemo(()=>ledgerRows(state,attempts,verified),[state,attempts,verified])
  const matches=useMemo(()=>filterRows(rows,{...filter,course}),[rows,filter,course])
  const entries=reviews?tabs:historyTabs
  const groups=Object.fromEntries(Object.keys(entries).map(k=>[k,k==='all'?matches:matches.filter(q=>k==='ungraded'?q.grade===k:q.status===k)]))
  const selected=groups[tab]
  // A cold shortcut can open a local variation before its shared original
  // arrives. Follow only that exact, verified link. A selection, filter or
  // page change (including an explicit null) retires the shortcut.
  const active=reviews && chosen===undefined?reviewKey:chosen
  const requested=active && rows.find(q=>q.key===active)
  const retry=verified && chosen===undefined && requested?.native?.sharedRetry
  const target=(retry && selected.find(q=>!q.native && !q.ambiguous && q.id===retry)) || requested
  const [page,move]=useState(0)
  // Newer shared answers can fill the first page, but only this classroom
  // can ask for a missing grade. Keep the ordering and follow its page
  // until the learner filters, selects an exercise or turns the page.
  const targetIndex=target?selected.indexOf(target):
    initialTab==='ungraded'&&chosen===undefined?selected.findIndex(q=>q.native):-1
  const last=Math.max(0,Math.ceil(selected.length/pageSize)-1)
  const offset=(targetIndex>=0?Math.floor(targetIndex/pageSize):Math.min(page,last))*pageSize
  const shown=selected.slice(offset,offset+pageSize)
  const current=target??(reviews?shown[0]:null)
  const busy=shared?.saving
  const refresh=(patch={})=>{change({...filter,...patch});choose(null);move(0)}
  const edit=row=>!!row?.id && !!row.status && !row.ambiguous && !row.problemError && !!verified?.originals
  const inspect=row=>{
    const index=selected.indexOf(row)
    if(index>=0)move(Math.floor(index/pageSize))
    choose(row?.key??null)
  }
  const next=reviews&&(selected[selected.indexOf(current)+1]??selected.find(q=>q!==current))
  const history=row=><HistoryItem key={row.key} row={row} state={state} {...actions}
    open={edit(row)&&shared.record&&row.status!=='passed'?()=>inspect(row):undefined}/>
  return <section className="practice" data-mode={reviews?'review':'history'}>
    <div className="practice-tools">
      <div className="practice-tabs" role="group" aria-label={reviews?'复测分类':'记录分类'}>
        {Object.entries(entries).map(([k,label])=><button key={k} disabled={busy} aria-pressed={tab===k}
          data-retest-status={k} onClick={()=>{select(k);refresh()}}>{label} <span>{groups[k].length}</span></button>)}
      </div>
      <input type="search" placeholder="搜索题目、知识点或题型" aria-label="搜索题目或课程" maxLength={500}
        disabled={busy} value={filter.query} onInput={e=>refresh({query:e.currentTarget.value})}/>
      <select aria-label="课堂来源" value={filter.channel} disabled={busy} onChange={e=>refresh({channel:e.target.value})}>
        <option value="">全部来源</option><option value="desktop">Main</option><option value="plugin">DSH</option>
      </select>
      <details><summary>按作答日期筛选</summary>
        <label>从 <input type="date" disabled={busy} value={filter.from} onInput={e=>refresh({from:e.currentTarget.value})}/></label>
        <label>至 <input type="date" disabled={busy} value={filter.to} onInput={e=>refresh({to:e.currentTarget.value})}/></label>
      </details>
      {Object.values(filter).some(Boolean)&&<button disabled={busy} onClick={()=>refresh(initial)}>清除筛选</button>}
    </div>
    {shared?.offline&&<p role="status">暂时无法更新复测记录，已保留本机内容。<button onClick={()=>void shared.reload()}>重新读取</button></p>}
    {reviews&&state.pending&&<p className="hint">{state.pending.parent||state.parked||state.pending.sharedRetry?
      '正在换题复测。':'当前题和草稿已保留。'}<button onClick={()=>setTab('class')}>回到课堂继续作答</button></p>}
    {!reviews&&<p className="hint">{course} · 已作答 {rows.filter(q=>q.answer&&q.grade!=='skipped').length} 题 · 待复测 {rows.filter(q=>q.status==='pending').length} 题</p>}
    {!shown.length&&!current&&<div className="practice-empty" role="status">
      <h3>{Object.values(filter).some(Boolean)?'没有匹配的题目':!reviews?'还没有对应的答题记录':tab==='pending'?'暂时没有待复测的题':'这一栏暂时没有题目'}</h3>
      {reviews&&tab==='pending'&&<p>答错、不会或借助提示完成的题会出现在这里。跳过的题单独存放。</p>}
    </div>}
    <div className="practice-layout">
      {reviews&&!!shown.length&&<div className="practice-list" role="group" aria-label="复测题目">
        {shown.map(q=><button key={q.key} disabled={busy} aria-pressed={current===q} onClick={()=>inspect(q)}>
          <small>{describe(q)}</small><span>{q.question}</span>
        </button>)}
      </div>}
      <div className="practice-detail">
        {current&&edit(current)&&(!current.native?.reopened||active===current.key)&&
          (!shared.offline||drafts.has(practiceKey(current)))?<React.Fragment key={practiceKey(current)}>
          <Original row={current} drafts={drafts} shared={shared} pin={()=>inspect(current)} close={reviews?null:()=>choose(null)}
            next={next?()=>inspect(next):null}/>
          <Variant row={current} state={state} {...actions}/>
        </React.Fragment>:current?history(current):!reviews&&shown.map(history)}
      </div>
    </div>
    {last>0&&<div className="actions"><button disabled={busy||!offset}
      onClick={()=>{move(offset/pageSize-1);choose(null)}}><ChevronLeft/>上一页</button>
      <span>{offset/pageSize+1} / {last+1}</span><button disabled={busy||offset/pageSize>=last}
        onClick={()=>{move(offset/pageSize+1);choose(null)}}>下一页<ChevronRight/></button></div>}
    {reviews&&!state.pending&&<div className="actions"><button disabled={actions.blocked||busy||!!state.awaiting}
      onClick={()=>void actions.send('请按本课的学习进度记录查找待复测的知识点，排除本会话已经复测通过的内容。换一个情境出一道复测题，没有记录请告诉我。')}>
      <RotateCcw/>从学习进度中复测</button></div>}
  </section>
}
