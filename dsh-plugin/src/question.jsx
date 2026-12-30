import React, {useEffect, useLayoutEffect, useRef, useState} from 'react'
import {Square, X, LoaderCircle, ArrowDown, ChevronDown} from 'lucide-react'
import {ConfidenceControl, ConfidenceReadout, confidenceForKey} from '../../components/confidence-rail.tsx'
import {QuestionOptionRow, QuestionOptionMark, AnsweredOptionRow} from '../../components/question-option-presentation.tsx'
import {actionText, resultLabel} from './lesson.js'
import {Prose} from './prose.jsx'
import {draftTextLimit} from './answer-limits.js'
import {answerSelection} from './answer-selection.js'
import {AnswerStem} from '../../components/dsh/answer-stem.jsx'
import {useAnswerText} from '../../components/dsh/answer-text.ts'
import {useQuestionColumns, useQuestionHistory} from './question-view.js'

// Both the document listener and React controls receive these shortcuts.
function claimedKey(e) {
  return e.defaultPrevented || e.altKey || (e.nativeEvent??e).isComposing || e.keyCode===229
}

function plainKey(e) {
  return !claimedKey(e) && !e.metaKey && !e.ctrlKey && !e.shiftKey
}

// A restored inline lesson starts on its dialog. Removing the last editor
// (or the previous question) can instead leave the browser on document.body.
// Only plain digits may start a selection from these two idle positions.
function idleClassroomKey(dock,target,digit) {
  const doc=dock.ownerDocument,root=dock.getRootNode()
  if(doc.activeElement!==target||root.activeElement)return false
  if(doc===window.document){
    const dialog=root.host?.closest('dialog')
    if(!digit||!dialog?.open||(target!==dialog&&target!==doc.body)||doc.querySelectorAll('dialog[open]').length!==1)return false
  }else if(target!==doc.body||doc.querySelector('dialog[open]'))return false
  return !root.querySelector('dialog[open],[role=dialog],[role=menu],[role=listbox]')&&
    !root.querySelector('.scrim')?.getClientRects?.().length
}

export function submitKey(e, submit) {
  if (e.key==='Enter' && (!e.shiftKey || e.ctrlKey || e.metaKey) && !claimedKey(e)) {
    e.preventDefault()
    if (!e.repeat) submit(e)
  }
}

function label(q) {
  const title=q.kind==='随堂题'?'随堂测验':q.kind
  if(!q.choices.length || /^(单选|多选)题?$/u.test(title))return title
  return title+(q.multiple?' · 多选':' · 单选')
}

export function Question({q,draft,update,holdInput,blocked,send,asking,setAsking,running,stop,frozen=false,accepted=false,repair,conflictPending,journal}) {
  const {picks,confidence,dontKnow,thought}=draft
  const input=useAnswerText(thought,text=>{if(!frozen)update({thought:text})},holdInput)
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
  const locked=!!(conflict||frozen||asking||skip||running||conflictPending)
  const {collapsed,fold,expand}=useQuestionHistory(dock,journal,locked)
  const columns=useQuestionColumns(dock,!!q.choices.length,collapsed)
  const canSubmit=!blocked && !locked && !collapsed && (dontKnow || (q.choices.length?picks.length>0:!!thought.trim()))
  const choose=letter=>{
    if(frozen||collapsed)return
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
    if(frozen||dontKnow||repair||collapsed||!plainKey(e)) return
    const next=confidenceForKey(confidence,e.key)
    if(next===undefined)return
    e.preventDefault()
    update({confidence:next})
    dock.current.querySelector('.rail').scrollIntoView?.({block:'nearest'})
  }
  useEffect(()=>{
    const doc=dock.current.ownerDocument
    function key(e) {
      if(frozen || collapsed || asking || skip || conflictPending || !plainKey(e)) return
      const el=e.composedPath()[0],row=el.closest?.('[data-kbdrow]')
      // Course pickers, the model selector, another engine's answer dock
      // and overlays all share this shadow tree. They own their own keys.
      const digit=/^[1-9]$/.test(e.key)
      if(!dock.current.contains(el)&&!journal?.current?.contains(el)&&!idleClassroomKey(dock.current,el,digit))return
      if(!row&&el.closest?.('input,textarea,select,a,button,summary,[contenteditable],[role=dialog]'))return
      const rows=[...dock.current.querySelectorAll('[data-kbdrow]')]
      const idx=rows.indexOf(row)
      if (digit) {
        // A text answer has no numbered rows. During draft review a digit
        // may pick a real option, never acknowledge via "I don't know".
        if (!q.choices.length || (conflict && Number(e.key)>q.choices.length)) return
        const target=rows[Number(e.key)-1]
        if(target&&!e.repeat) { e.preventDefault();target.focus();target.click() }
      } else if(e.key==='ArrowDown'||e.key==='ArrowUp') {
        if (!q.choices.length) return
        e.preventDefault()
        const i=e.key==='ArrowDown'?Math.min(idx+1,rows.length-1):idx<0?rows.length-1:Math.max(idx-1,0)
        rows[i]?.focus()
      } else if(e.key==='ArrowLeft'||e.key==='ArrowRight') moveConfidence(e)
      else if(e.key==='Enter'&&idx>=0) {
        if(e.repeat)e.preventDefault()
        else if(canSubmit)submit(e)
      }
    }
    doc.addEventListener('keydown',key)
    return ()=>doc.removeEventListener('keydown',key)
  })
  return <section ref={dock} className="quiz" data-testid="question-dock" data-dock-viewport="" aria-label="待回答题卡">
    {collapsed&&<button type="button" className="question-strip" data-testid="question-dock-bar" onClick={expand} aria-expanded="false">
      <span>{label(q)}</span><span dir="auto"><AnswerStem text={q.stem}/></span><strong>继续答题 <ChevronDown aria-hidden="true"/></strong>
    </button>}
    {conflict&&<div role="alert" className="notice draft-review">
      <span>{repair?.damaged?'旧草稿存在异常字段，请核对可用内容。':repair?.stem?'题目或选项已更新。':repair?'旧草稿未记录原题。':''}
        {picks.length>0&&<>旧草稿选了 {picks.map(v=>typeof v==='string'&&/^[A-H]$/u.test(v)?v:'无效选项').join('、')}。</>}
        {repair?.usable?'':!q.choices.length?'请核对后继续文字作答。':q.multiple?'请重新选择。':'本题为单选，请重新选择一项。'}</span>
      {repair&&<button type="button" aria-expanded={checking} onClick={()=>setChecking(!checking)}>{checking?'取消':'核对旧稿'}</button>}
      {repair&&checking&&<>
        <div>{[repair.stem,repair.selected,dontKnow?'我还不会':'',thought,draft.question,repair.damaged?'把握度 '+confidence+'%':''].filter(Boolean).join(' · ')}</div>
        {repair.usable&&<button type="button" disabled={frozen} onClick={()=>update({picks,dontKnow})}>确认保留可用内容</button>}
        {repair.proposal&&<button type="button" disabled={frozen} onClick={()=>update({picks:repair.proposal,dontKnow:false})}>
          按原文改选 {repair.proposal.join('、')}</button>}
      </>}
      <button type="button" disabled={frozen} onClick={()=>update({picks:[],dontKnow:false})}>
        {picks.length?'清除旧选项':'保留文字，继续作答'}</button>
    </div>}
    <div className="question-body" hidden={collapsed} data-columns={columns?'':undefined} data-dock-scroll-area={columns?undefined:''}
      style={columns?{gridTemplateColumns:columns+'px minmax(0,1fr)'}:undefined}>
      <div className="question-face" data-dock-scroll-area={columns?'':undefined}>
        <div className="quiz-top">{label(q)}
          {frozen&&!conflictPending&&<span role="status">{accepted?' · 已接收，等待课堂记录更新':' · 正在确认提交…'}</span>}
          {journal&&!locked&&<button type="button" aria-label="收起题卡" title="收起题卡，查看课堂对话" onClick={fold}><ChevronDown/></button>}
        </div>
        <Prose text={q.stem}/>
      </div>
      <div className="question-options" data-dock-scroll-area={columns?'':undefined}>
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
    </div>
    <form hidden={collapsed} onSubmit={submit}>
      <div className="answer-box">
        <label htmlFor="lh-answer">{q.choices.length?'你的思路':'你的回答'}</label>
        <textarea rows="1" id="lh-answer" maxLength={draftTextLimit} placeholder={q.choices.length?'你是怎么想的？':'写下你的回答…'}
          {...input} readOnly={frozen||!!repair} onKeyDown={e=>submitKey(e,submit)}/>
        <div className="quiz-actions">
          {skip?<><button type="button" className="danger" disabled={blocked||frozen} onClick={()=>void send(actionText('跳过',q),q)}>确认跳过</button>
            <button type="button" disabled={frozen} onClick={()=>setSkip(false)}>取消</button></>:<>
            <button ref={askButton} type="button" aria-expanded={!!asking} disabled={frozen||!!repair||conflictPending}
              onClick={()=>setAsking(!asking)}>{asking?'继续答题':'先问老师'}</button>
            <button type="button" disabled={blocked||frozen||asking||!!repair} onClick={()=>setSkip(true)}>跳过本题</button></>}
          <span>↵ 提交 · ⇧↵ 换行</span>
          {running?<button key="stop" type="button" className="stop" onClick={stop}><Square/>停止</button>:
            <button key="answer" type="submit" className="primary" disabled={!canSubmit}>提交答案</button>}
        </div>
      </div>
    </form>
  </section>
}

export function Discussion({q,draft,update,holdInput,send,blocked,close,state,streaming,busy,running,stop,go,modal,warning,approval}) {
  const end=useRef(null)
  const panel=useRef(null)
  const field=useRef(null)
  const [reading,setReading]=useState(false)
  const canSend=!blocked&&!!draft.question.trim()
  const input=useAnswerText(draft.question,text=>update({question:text}),holdInput)
  const turns=state.transcript.filter(row=>row.hintFor===q.id)
  useLayoutEffect(()=>{
    if(!reading)end.current.scrollTop=end.current.scrollHeight
  },[turns.length,streaming,reading,busy,modal])
  useLayoutEffect(()=>{
    // Switching to a sheet covers the classroom. Stop and Send have
    // distinct keys so a held activation cannot follow focus to Send.
    if(!modal)return
    const el=panel.current,active=el.getRootNode().activeElement
    if(!el.contains(active)||active.disabled)field.current.focus()
  },[modal,canSend,busy,running,warning])
  function key(e) {
    if(e.defaultPrevented||e.nativeEvent.isComposing||e.keyCode===229)return
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close();return}
    if(!modal||e.key!=='Tab'||e.ctrlKey||e.metaKey||e.altKey)return
    // Preserve native tab order through the conversation (including links).
    // Only wrap at the edges, accounting for disabled or replaced controls.
    const controls=e.currentTarget.querySelectorAll('button:not(:disabled),summary,textarea,a[href]')
    const first=controls[0],last=controls[controls.length-1]
    if(e.target===(e.shiftKey?first:last)){
      e.preventDefault()
      const next=e.shiftKey?last:first
      next.focus()
    }
  }
  function submit(e) {
    e.preventDefault()
    if(canSend) {
      setReading(false)
      void send(actionText('先问老师',q,{thought:draft.question}),q)
    }
  }
  return <section ref={panel} className="discussion" aria-label="先问老师" role={modal?'dialog':'region'}
    aria-modal={modal||undefined} onKeyDown={key}>
    <div className="bar"><h2>先问老师</h2><button aria-label="关闭追问" onClick={close}><X/></button></div>
    {warning?<div role="alert" className="notice">{warning}</div>:
      <p className="hint">追问不计入作答，返回后可接着写。</p>}
    {modal&&<details className="question-context">
      <summary>查看原题 · {label(q)}</summary>
      <Prose text={q.stem} passive/>
      {q.choices.map(c=><div className="question-choice" key={c.letter}
        data-selected={draft.picks.includes(c.letter)?'':undefined}>
        <span>{c.letter}</span><Prose text={c.text} passive/>
      </div>)}
    </details>}
    <div className="thread" ref={end} role="log" aria-label="本题追问" onScroll={e=>{
      const box=e.currentTarget
      setReading(box.scrollHeight-box.scrollTop-box.clientHeight>32)
    }}>
      {turns.map(row=>row.who==='user'?<b key={row.id}>{row.text.split('\n').slice(1).join('\n')||row.text}</b>:
        <Prose key={row.id} text={row.text}/>)}
      {streaming&&<div className="teacher prose">{streaming}</div>}
      {busy&&!streaming&&<div className="progress" role="status"><LoaderCircle className="spin"/>老师正在回复…</div>}
    </div>
    {reading&&<button type="button" className="thread-latest" onClick={()=>setReading(false)}>
      <ArrowDown/>回到最新回复</button>}
    <form onSubmit={submit}>
      <textarea ref={field} autoFocus rows="3" aria-label="问主老师" maxLength={draftTextLimit} placeholder="哪里没想明白？"
        {...input} onKeyDown={e=>submitKey(e,submit)}/>
      <div className="actions">
        <button type="button" onClick={close}>继续答题</button>
        {(busy||warning)&&<button type="button" onClick={go}>{approval?'去 DSH 确认':'查看 DSH'}</button>}
        {running?<button key="stop" type="button" className="stop" onClick={stop}>停止</button>:
          <button key="send" type="submit" className="primary" disabled={!canSend}>发送追问</button>}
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
    {q.help&&q.answer&&<details>
      <summary>{q.help.kind==='uncertain'?'追问是否包含关键提示尚不明确，查看原文':'核对答题前的帮助'}</summary>
      <p className="quoted">{q.help.question}</p>
      <Prose text={q.help.reply} passive/>
    </details>}
    {q.confidence&&<ConfidenceReadout data-testid="answered-confidence" value={Number(q.confidence)}/>}
  </div>
}
