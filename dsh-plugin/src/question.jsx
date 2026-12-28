import React, {useEffect, useLayoutEffect, useRef, useState} from 'react'
import {Square, X, LoaderCircle} from 'lucide-react'
import {ConfidenceControl, ConfidenceReadout, confidenceForKey} from '../../components/confidence-rail.tsx'
import {QuestionOptionRow, QuestionOptionMark, AnsweredOptionRow} from '../../components/question-option-presentation.tsx'
import {actionText, resultLabel} from './lesson.js'
import {Prose} from './prose.jsx'
import {answerSelection} from './answer-selection.js'

export function submitKey(e, submit) {
  if (e.key==='Enter' && (!e.shiftKey || e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing && e.keyCode!==229) {
    e.preventDefault()
    if (!e.repeat) submit(e)
  }
}

function label(q) {
  const title=q.kind==='随堂题'?'随堂测验':q.kind
  if(!q.choices.length || /^(单选|多选)题?$/u.test(title))return title
  return title+(q.multiple?' · 多选':' · 单选')
}

export function Question({q,draft,update,blocked,send,asking,setAsking,running,stop,frozen=false,accepted=false,repair,conflictPending}) {
  const {picks,confidence,dontKnow,thought}=draft
  const [skip,setSkip]=useState(false)
  const [checking,setChecking]=useState(false)
  const dock=useRef()
  const askButton=useRef(null)
  const wasAsking=useRef(false)
  useLayoutEffect(()=>{
    // Wait for the background to stop being inert before restoring focus.
    if(wasAsking.current&&!asking)askButton.current?.focus()
    wasAsking.current=asking
  },[asking])
  // A saved selection may predate the corrected question mode. Keep it in
  // the draft until the learner explicitly replaces or clears it.
  const conflict=!!repair || picks.length>0 && (dontKnow || new Set(picks).size!==picks.length || (!q.multiple && picks.length>1) ||
    picks.some(letter=>!q.choices.some(c=>c.letter===letter)))
  const canSubmit=!blocked && !frozen && !asking && !conflict && (dontKnow || (q.choices.length?picks.length>0:!!thought.trim()))
  const choose=letter=>{
    if(frozen)return
    if (!letter) return update({picks:[],dontKnow:repair?true:!dontKnow})
    const next=q.multiple && !conflict ? picks.includes(letter)?picks.filter(v=>v!==letter):[...picks,letter] : [letter]
    update({picks:next,dontKnow:false})
  }
  function submit(e) {
    e.preventDefault()
    if(canSubmit) void send(actionText(dontKnow?'我还不会':'作答',q,draft),q)
  }
  // Mirror the desktop question dock's shortcuts in this shadow tree only.
  function moveConfidence(e) {
    if(frozen||dontKnow||repair) return
    const next=confidenceForKey(confidence,e.key)
    if(next===undefined)return
    e.preventDefault()
    update({confidence:next})
  }
  useEffect(()=>{
    const host=dock.current.getRootNode(), doc=dock.current.ownerDocument
    function key(e) {
      if(frozen || asking || skip || e.defaultPrevented || e.isComposing || e.keyCode===229 ||
        e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return
      const el=e.composedPath()[0]
      const inside=el.getRootNode?.()===host
      if(!inside && (doc===window.document || el!==doc.body)) return
      if(el.closest?.('input,textarea,select,a,[contenteditable]')) return
      const rows=[...dock.current.querySelectorAll('[data-kbdrow]')]
      const idx=rows.indexOf(el.closest?.('[data-kbdrow]'))
      if (/^[1-9]$/.test(e.key)) {
        const target=rows[Number(e.key)-1]
        if(target&&!e.repeat) { e.preventDefault();target.focus();target.click() }
      } else if(e.key==='ArrowDown'||e.key==='ArrowUp') {
        e.preventDefault()
        const i=e.key==='ArrowDown'?Math.min(idx+1,rows.length-1):idx<0?rows.length-1:Math.max(idx-1,0)
        rows[i]?.focus()
      } else if(e.key==='ArrowLeft'||e.key==='ArrowRight') moveConfidence(e)
      else if(e.key==='Enter'&&idx>=0&&canSubmit&&!e.repeat) submit(e)
    }
    doc.addEventListener('keydown',key)
    return ()=>doc.removeEventListener('keydown',key)
  })
  return <section ref={dock} className="quiz" data-testid="question-dock" aria-label="待回答题卡">
    <div className="question-body">
      <div className="quiz-top">{label(q)}{frozen&&!conflictPending&&<span role="status">{accepted?' · 已接收，等待课堂记录更新':' · 正在确认提交…'}</span>}</div>
      {conflict&&<div role="alert" className="notice draft-review">
        <span>{repair?.stem?'题目或选项已更新。':repair?'旧草稿未记录原题。':''}
          {picks.length>0&&<>旧草稿选了 {picks.map(v=>typeof v==='string'&&/^[A-H]$/u.test(v)?v:'无效选项').join('、')}。</>}
          {!q.choices.length?'请核对后继续文字作答。':q.multiple?'请重新选择。':'本题为单选，请重新选择一项。'}</span>
        {repair&&<button type="button" aria-expanded={checking} onClick={()=>setChecking(!checking)}>{checking?'取消':'核对旧稿'}</button>}
        {repair&&checking&&<>
          <div>{[repair.stem,repair.selected,dontKnow?'我还不会':'',thought,draft.question].filter(Boolean).join(' · ')}</div>
          {repair.proposal&&<button type="button" disabled={frozen} onClick={()=>update({picks:repair.proposal,dontKnow:false})}>
            按原文改选 {repair.proposal.join('、')}</button>}
        </>}
        <button type="button" disabled={frozen} onClick={()=>update({picks:[],dontKnow:false})}>
          {picks.length?'清除旧选项':'保留文字，继续作答'}</button>
      </div>}
      <Prose text={q.stem}/>
      <div className="choices" role={q.multiple||!q.choices.length?'group':'radiogroup'} aria-label="选项">
        {q.choices.map((c,i)=><QuestionOptionRow key={c.letter} multiple={q.multiple} selected={!conflict&&picks.includes(c.letter)}
          disabled={frozen} data-kbdrow={i} letter={c.letter} aria-label={c.letter+' '+c.text} onClick={()=>choose(c.letter)}>
          <Prose text={c.text} passive/>
        </QuestionOptionRow>)}
        <button className="dont-know" disabled={frozen} type="button" data-kbdrow={q.choices.length} aria-pressed={!repair&&!!dontKnow} onClick={()=>choose()}>
          <QuestionOptionMark multiple={false} selected={!repair&&dontKnow}/>我还不会
        </button>
      </div>
      <fieldset className="rail" disabled={frozen||!!repair}>
        <ConfidenceControl label="把握度" ariaLabel="你有多大把握选对了" value={confidence} disabled={dontKnow}
          onChange={value=>{if(!frozen)update({confidence:value})}} onKeyDown={moveConfidence}/>
      </fieldset>
    </div>
    <form onSubmit={submit}>
      <div className="answer-box">
        <label htmlFor="lh-answer">{q.choices.length?'你的思路':'你的回答'}</label>
        <textarea rows="1" id="lh-answer" maxLength={8000} placeholder={q.choices.length?'你是怎么想的？':'写下你的回答…'}
          value={thought} readOnly={frozen||!!repair} onChange={e=>{if(!frozen)update({thought:e.target.value})}} onKeyDown={e=>submitKey(e,submit)}/>
        <div className="quiz-actions">
          {skip?<><button type="button" className="danger" disabled={blocked||frozen} onClick={()=>void send(actionText('跳过',q),q)}>确认跳过</button>
            <button type="button" disabled={frozen} onClick={()=>setSkip(false)}>取消</button></>:<>
            <button ref={askButton} type="button" disabled={frozen||!!repair} onClick={()=>setAsking(!asking)}>{asking?'继续答题':'先问老师'}</button>
            <button type="button" disabled={blocked||frozen||asking||!!repair} onClick={()=>setSkip(true)}>跳过本题</button></>}
          <span>↵ 提交 · ⇧↵ 换行</span>
          {running?<button type="button" className="stop" onClick={stop}><Square/>停止</button>:
            <button type="submit" className="primary" disabled={!canSubmit}>提交答案</button>}
        </div>
      </div>
    </form>
  </section>
}

export function Discussion({q,draft,update,send,blocked,close,state,streaming,busy,running,stop,go,modal}) {
  const end=useRef(null)
  const panel=useRef(null)
  const field=useRef(null)
  const canSend=!blocked&&!!draft.question.trim()
  const turns=state.transcript.filter(row=>row.hintFor===q.id)
  useLayoutEffect(()=>{if(end.current)end.current.scrollTop=end.current.scrollHeight},[turns.length,streaming])
  useLayoutEffect(()=>{
    // A resize can cover the focused classroom. A running turn can also
    // disable or replace the focused send button inside this shadow root.
    if(!modal)return
    const el=panel.current,active=el.getRootNode().activeElement
    if(!el.contains(active)||active.disabled)field.current.focus()
  },[modal,canSend,busy,running])
  function key(e) {
    if(e.defaultPrevented||e.nativeEvent.isComposing||e.keyCode===229)return
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close();return}
    if(!modal||e.key!=='Tab'||e.ctrlKey||e.metaKey||e.altKey)return
    // Preserve native tab order through the conversation (including links).
    // Only wrap at the edges, accounting for disabled or replaced controls.
    const controls=e.currentTarget.querySelectorAll('button:not(:disabled),textarea,a[href]')
    const first=controls[0],last=controls[controls.length-1]
    if(e.target===(e.shiftKey?first:last)){
      e.preventDefault()
      const next=e.shiftKey?last:first
      next.focus()
    }
  }
  function submit(e) {
    e.preventDefault()
    if(canSend)void send(actionText('先问老师',q,{thought:draft.question}),q)
  }
  return <section ref={panel} className="discussion" aria-label="先问老师" role={modal?'dialog':'region'}
    aria-modal={modal||undefined} onKeyDown={key}>
    <div className="bar"><h2>先问老师</h2><button aria-label="关闭追问" onClick={close}><X/></button></div>
    <p className="hint">原题和草稿已保留。可以继续问老师，这里的消息不算作答。</p>
    <div className="thread" ref={end}>
      {turns.map(row=>row.who==='user'?<b key={row.id}>{row.text.split('\n').slice(1).join('\n')||row.text}</b>:
        <Prose key={row.id} text={row.text}/>)}
      {streaming&&<div className="teacher">{streaming}</div>}
      {busy&&!streaming&&<div className="progress" role="status"><LoaderCircle className="spin"/>老师正在回复…</div>}
    </div>
    <form onSubmit={submit}>
      <textarea ref={field} autoFocus rows="3" aria-label="问主老师" maxLength={8000} placeholder="哪里没想明白？"
        value={draft.question} onChange={e=>update({question:e.target.value})} onKeyDown={e=>submitKey(e,submit)}/>
      <div className="actions">
        <button type="button" onClick={close}>继续答题</button>
        {busy&&<button type="button" onClick={go}>查看 DSH</button>}
        {running?<button type="button" className="stop" onClick={stop}>停止</button>:
          <button className="primary" disabled={!canSend}>发送追问</button>}
      </div>
    </form>
  </section>
}

export function Record({q}) {
  const selected=answerSelection(q)
  return <div className="record">
    <div className="tagline"><span>{label(q)}</span><b data-grade={q.passed?'正确':q.status}>{resultLabel(q)}</b></div>
    <Prose text={q.stem}/>
    {q.choices.map(c=><AnsweredOptionRow key={c.letter} letter={c.letter}
      selected={selected?.has(c.letter)??false}>
      <Prose text={c.text}/>
    </AnsweredOptionRow>)}
    {selected===null&&<details>
      <summary>无法确认所选项，查看原始作答</summary>
      <p className="quoted">{q.answer}</p>
    </details>}
    {q.confidence&&<ConfidenceReadout data-testid="answered-confidence" value={Number(q.confidence)}/>}
  </div>
}
