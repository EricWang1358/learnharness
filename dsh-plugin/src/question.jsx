import React, {useEffect, useLayoutEffect, useRef, useState} from 'react'
import {Square, X, LoaderCircle} from 'lucide-react'
import {ConfidenceControl, ConfidenceReadout, confidenceForKey} from '../../components/confidence-rail.tsx'
import {QuestionOptionRow, QuestionOptionMark, AnsweredOptionRow} from '../../components/question-option-presentation.tsx'
import {actionText, resultLabel} from './lesson.js'
import {Prose} from './prose.jsx'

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

export function Question({q,draft,update,blocked,send,asking,setAsking,running,stop}) {
  const {picks,confidence,dontKnow,thought}=draft
  const [skip,setSkip]=useState(false)
  const dock=useRef()
  // A saved selection may predate the corrected question mode. Keep it in
  // the draft until the learner explicitly replaces or clears it.
  const conflict=picks.length>0 && (dontKnow || (!q.multiple && picks.length>1) ||
    picks.some(letter=>!q.choices.some(c=>c.letter===letter)))
  const canSubmit=!blocked && !asking && !conflict && (dontKnow || (q.choices.length?picks.length>0:!!thought.trim()))
  const choose=letter=>{
    if (!letter) return update({picks:[],dontKnow:!dontKnow})
    const next=q.multiple && !conflict ? picks.includes(letter)?picks.filter(v=>v!==letter):[...picks,letter] : [letter]
    update({picks:next,dontKnow:false})
  }
  function submit(e) {
    e.preventDefault()
    if(canSubmit) void send(actionText(dontKnow?'我还不会':'作答',q,draft),q)
  }
  // Mirror the desktop question dock's shortcuts in this shadow tree only.
  function moveConfidence(e) {
    if(dontKnow) return
    const next=confidenceForKey(confidence,e.key)
    if(next===undefined)return
    e.preventDefault()
    update({confidence:next})
  }
  useEffect(()=>{
    const host=dock.current.getRootNode(), doc=dock.current.ownerDocument
    function key(e) {
      if(asking || skip || e.defaultPrevented || e.isComposing || e.keyCode===229 ||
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
      <div className="quiz-top">{label(q)}</div>
      {conflict&&<div role="alert" className="notice">
        <span>旧草稿选了 {picks.map(v=>typeof v==='string'&&/^[A-H]$/u.test(v)?v:'无效选项').join('、')}。
          {!q.choices.length?'本题需文字作答，请清除旧选项。':q.multiple?'请重新选择。':'本题为单选，请重新选择一项。'}</span>
        <button type="button" onClick={()=>update({picks:[],dontKnow:false})}>清除旧选项</button>
      </div>}
      <Prose text={q.stem}/>
      <div className="choices" role={q.multiple||!q.choices.length?'group':'radiogroup'} aria-label="选项">
        {q.choices.map((c,i)=><QuestionOptionRow key={c.letter} multiple={q.multiple} selected={!conflict&&picks.includes(c.letter)}
          data-kbdrow={i} letter={c.letter} aria-label={c.letter+' '+c.text} onClick={()=>choose(c.letter)}>
          <Prose text={c.text} passive/>
        </QuestionOptionRow>)}
        <button className="dont-know" type="button" data-kbdrow={q.choices.length} aria-pressed={!!dontKnow} onClick={()=>choose()}>
          <QuestionOptionMark multiple={false} selected={dontKnow}/>我还不会
        </button>
      </div>
      <div className="rail">
        <ConfidenceControl label="把握度" ariaLabel="你有多大把握选对了" value={confidence} disabled={dontKnow}
          onChange={value=>update({confidence:value})} onKeyDown={moveConfidence}/>
      </div>
    </div>
    <form onSubmit={submit}>
      <div className="answer-box">
        <label htmlFor="lh-answer">{q.choices.length?'你的思路':'你的回答'}</label>
        <textarea rows="1" id="lh-answer" maxLength={8000} placeholder={q.choices.length?'你是怎么想的？':'写下你的回答…'}
          value={thought} onChange={e=>update({thought:e.target.value})} onKeyDown={e=>submitKey(e,submit)}/>
        <div className="quiz-actions">
          {skip?<><button type="button" className="danger" disabled={blocked} onClick={()=>void send(actionText('跳过',q),q)}>确认跳过</button>
            <button type="button" onClick={()=>setSkip(false)}>取消</button></>:<>
            <button type="button" onClick={()=>setAsking(!asking)}>{asking?'继续答题':'先问老师'}</button>
            <button type="button" disabled={blocked||asking} onClick={()=>setSkip(true)}>跳过本题</button></>}
          <span>↵ 提交 · ⇧↵ 换行</span>
          {running?<button type="button" className="stop" onClick={stop}><Square/>停止</button>:
            <button type="submit" className="primary" disabled={!canSubmit}>提交答案</button>}
        </div>
      </div>
    </form>
  </section>
}

export function Discussion({q,draft,update,send,blocked,close,state,streaming,busy,running,stop,go}) {
  const end=useRef(null)
  const turns=state.transcript.filter(row=>row.hintFor===q.id)
  useLayoutEffect(()=>{if(end.current)end.current.scrollTop=end.current.scrollHeight},[turns.length,streaming])
  function submit(e) {
    e.preventDefault()
    if(!blocked&&draft.question.trim())void send(actionText('先问老师',q,{thought:draft.question}),q)
  }
  return <section className="discussion" aria-label="先问老师" onKeyDown={e=>{
    if(e.key==='Escape'&&!e.nativeEvent.isComposing){e.preventDefault();e.stopPropagation();close()}
  }}>
    <div className="bar"><h2>先问老师</h2><button aria-label="关闭追问" onClick={close}><X/></button></div>
    <p className="hint">原题和草稿已保留。可以继续问老师，这里的消息不算作答。</p>
    <div className="thread" ref={end}>
      {turns.map(row=>row.who==='user'?<b key={row.id}>{row.text.split('\n').slice(1).join('\n')||row.text}</b>:
        <Prose key={row.id} text={row.text}/>)}
      {streaming&&<div className="teacher">{streaming}</div>}
      {busy&&!streaming&&<div className="progress" role="status"><LoaderCircle className="spin"/>老师正在回复…</div>}
    </div>
    <form onSubmit={submit}>
      <textarea autoFocus rows="3" aria-label="问主老师" maxLength={8000} placeholder="哪里没想明白？"
        value={draft.question} onChange={e=>update({question:e.target.value})} onKeyDown={e=>submitKey(e,submit)}/>
      <div className="actions">
        <button type="button" onClick={close}>继续答题</button>
        {busy&&<button type="button" onClick={go}>查看 DSH</button>}
        {running?<button type="button" className="stop" onClick={stop}>停止</button>:
          <button className="primary" disabled={blocked||!draft.question.trim()}>发送追问</button>}
      </div>
    </form>
  </section>
}

export function Record({q}) {
  return <div className="record">
    <div className="tagline"><span>{label(q)}</span><b data-grade={q.passed?'正确':q.status}>{resultLabel(q)}</b></div>
    <Prose text={q.stem}/>
    {q.choices.map(c=><AnsweredOptionRow key={c.letter} letter={c.letter}
      selected={q.answer?.includes(c.letter+'. '+c.text)||false}>
      <Prose text={c.text}/>
    </AnsweredOptionRow>)}
    {q.confidence&&<ConfidenceReadout data-testid="answered-confidence" value={Number(q.confidence)}/>}
  </div>
}
