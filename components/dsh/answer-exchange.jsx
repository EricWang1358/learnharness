"use client"
import React,{useEffect,useLayoutEffect,useMemo,useRef,useState,useSyncExternalStore} from 'react'
import {QuestionOptionRow,QuestionOptionMark} from '../question-option-presentation'
import {ConfidenceControl,confidenceForKey} from '../confidence-rail'
import {answerLink,sameAnswer} from '../../dsh-plugin/src/answer-link.js'
import {draftTextLimit} from '../../dsh-plugin/src/answer-limits.js'
import {peerEdits} from '../../dsh-plugin/src/peer-edits.js'
import {AnswerStem} from './answer-stem'
import {useAnswerText} from './answer-text'

const action={padding:'4px 10px',border:'1px solid #8994a566',borderRadius:7,background:'transparent',color:'inherit',cursor:'pointer'}
const line={display:'flex',gap:8,flexWrap:'wrap',alignItems:'center',marginBlock:6}
const origin=row=>row.channel==='plugin'?'DSH 课堂':'Main 桌面课堂'
const letter=i=>i<26?String.fromCharCode(65+i):String(i+1)
function format(value,card){
  if(!value)return '（空）'
  return [value.dontKnow?'我还不会':value.picks.map(i=>card.options[i]).join('、'),value.text,value.thinking,
    card.confidence?'把握度 '+value.confidence+'%':'',value.followup&&'追问　'+value.followup].filter(Boolean).join('\n')||'（空）'
}
function Conflict({row,value,onChoice}){
  return <div role="alert">
    <strong>两端草稿不同，未自动覆盖</strong>
    <div style={{...line,whiteSpace:'pre-wrap',alignItems:'start'}}>
      <div style={{flex:'1 1 160px'}}>本端<br/>{format(value,row.card)}</div>
      <div style={{flex:'1 1 160px'}}>共享版本<br/>{format(row.value,row.card)}</div>
    </div>
    <div style={line}>
      <button type="button" style={action} onClick={()=>onChoice(false)}>载入共享版本</button>
      {row.state==='editing'&&<button type="button" style={action} onClick={()=>onChoice(true)}>用本端覆盖共享版本</button>}
    </div>
  </div>
}
// Keep a stable keyboard target when the focused action is about to disappear.
// Do this at the time of the gesture. A late receipt must never move focus.
function keepFocus(button){
  if(button&&button.getRootNode().activeElement===button)
    button.closest('details')?.querySelector('summary')?.focus({preventScroll:true})
}
function Waiting({row,link,reason}){
  const cancelling=useRef(false)
  const [busy,setBusy]=useState(false)
  async function cancel(event){
    if(cancelling.current)return
    cancelling.current=true
    keepFocus(event.currentTarget)
    setBusy(true)
    try{await link.change(row,'cancel')}
    finally{cancelling.current=false;setBusy(false)}
  }
  return <div className="handoff-wait">
    <span role="status" className="handoff-reason">
      <svg aria-hidden="true" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5">
        <circle cx="10" cy="10" r="7.5"/><path d="M10 5.8V10l2.8 1.7" strokeLinecap="round"/>
      </svg>
      <span>{reason??<><span className="handoff-source">在 {row.channel==='plugin'?'DSH':'Main'} </span>打开原题后自动交卷</>}</span>
    </span>
    <button type="button" disabled={busy} onClick={cancel}>撤回交卷</button>
  </div>
}
function Progress({row,link,own=false,reason,withdrawFailed}){
  const [check,setCheck]=useState()
  if(row.state==='queued')return <Waiting row={row} link={link} reason={withdrawFailed?'撤回未确认，仍可能交卷':reason}/>
  if(row.state==='sending')return <div className="handoff-sending" role="status">
    原课堂正在确认交卷，请勿重复提交。
    {own&&(check===row.rev?<><span>仅在检查原会话、确认没有提交也没有正在处理的请求后恢复。</span>
      <button style={action} type="button" onClick={()=>link.recover(row)}>已核对未交卷，恢复编辑</button>
      <button style={action} type="button" onClick={()=>setCheck()}>返回</button></>:
      <button style={action} type="button" onClick={()=>setCheck(row.rev)}>长时间未收到回执</button>)}
  </div>
  return null
}

// Display only the stored revision. The submitting classroom has no answer
// key, and an unselected option is not evidence of an incorrect answer.
function Receipt({card,value}){
  const choices=card.options.length>0
  return <div className="handoff-receipt">
    <div className="handoff-response">
      <span>{choices?'你的选择':'你的回答'}</span>
      <strong>{value.dontKnow?'我还不会':choices?value.picks.map(letter).join('、'):value.text}</strong>
      {card.confidence&&!value.dontKnow&&<span className="handoff-confidence">把握度 <b>{value.confidence}%</b></span>}
    </div>
    {choices&&<ol aria-label="题目选项">{card.options.map((label,i)=>
      <li key={i} data-selected={value.picks.includes(i)}>
        <span>{letter(i)}</span><span><AnswerStem text={label}/></span>
      </li>)}</ol>}
    {value.dontKnow&&value.text&&<div><span>已填内容</span>{value.text}</div>}
    {value.thinking&&<div><span>你的思路</span>{value.thinking}</div>}
    {value.followup&&<div><span>追问草稿</span>{value.followup}</div>}
  </div>
}

function DisclosureChevron(){
  return <svg className="peer-chevron" aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5">
    <path d="m3.75 6 4.25 4.25L12.25 6" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>
}

// A receipt can replace just the textarea with a conflict panel. Tie the
// temporary IME state and poll pause to the field, not the persistent card.
function PeerInput({row,link,value,update,submitting}){
  const field=row.card.options.length?'thinking':'text'
  const input=useAnswerText(value[field],next=>update({[field]:next}),link.holdInput)
  return <textarea id={'peer-'+row.id} className="block max-h-36 w-full resize-y bg-transparent px-3 py-2 text-base"
    rows={2} readOnly={submitting} maxLength={draftTextLimit} placeholder={row.card.options.length?'你是怎么想的？':'写下你的回答…'}
    {...input}/>
}

// A foreign answer is edited against the revision the learner actually saw.
// A new poll never resets the controlled text or the caret while typing.
function Peer({row,link,edit,buffer,open,toggle,reason,withdrawFailed,failed}){
  const [busy,setBusy]=useState(false)
  const [submitting,setSubmitting]=useState(false)
  const queued=useRef(false)
  const [confirm,setConfirm]=useState()
  const conflict=!!edit&&edit.base!==row.rev&&!sameAnswer(edit.value,row.value)
  const value=edit?.value??row.value
  const card=row.card
  const update=patch=>{
    if(queued.current||row.state!=='editing')return
    setConfirm(undefined)
    buffer.set(row.id,{base:row.rev,card:row.card,value:{...value,...patch}})
  }
  async function commit(op,useShared=false,button){
    if(queued.current)return
    if(op==='queue'){
      queued.current=true
      setSubmitting(true)
      keepFocus(button)
    }
    setBusy(true)
    try{await buffer.commit(row,op,edit,link.change,useShared)}
    finally{
      if(op==='queue'){queued.current=false;setSubmitting(false)}
      setBusy(false);setConfirm(undefined)
    }
  }
  useEffect(()=>{
    if(!edit||conflict||busy||row.state!=='editing'||confirm===row.rev)return
    const timer=setTimeout(()=>void commit('save'),320)
    return ()=>clearTimeout(timer)
  },[edit,busy,conflict,row.rev,confirm])
  const answerable=value.dontKnow||(card.options.length?value.picks.length>0:!!value.text.trim())
  function request(){
    if(!busy&&answerable&&row.state==='editing'&&!conflict)setConfirm(row.rev)
  }
  function plainKey(e){
    return !e.defaultPrevented&&!e.nativeEvent.isComposing&&e.keyCode!==229&&!e.altKey&&!e.metaKey&&!e.ctrlKey&&!e.shiftKey
  }
  function key(e){
    if(!plainKey(e)||queued.current)return
    if(e.target.tagName==='TEXTAREA'){
      if(e.key==='Enter'){e.preventDefault();if(!e.repeat)request()}
      return
    }
    // A text response can offer an explicit "I don't know" button without
    // having a first choice. Never bind that action to the digit 1.
    if(!card.options.length)return
    const rows=[...e.currentTarget.querySelectorAll('[data-peer-choice]')]
    const i=rows.indexOf(e.target)
    if(i===-1)return
    if(/^[1-9]$/.test(e.key)&&rows[Number(e.key)-1]){
      const next=rows[Number(e.key)-1]
      e.preventDefault()
      if(!e.repeat){next.focus();next.click()}
    }else if(['ArrowUp','ArrowDown'].includes(e.key)){
      e.preventDefault()
      rows[i+(e.key==='ArrowUp'?-1:1)]?.focus()
    }
  }
  const state=withdrawFailed?'撤回未确认':conflict?'需要核对':row.state==='queued'?'等待交卷':
    row.state==='sending'||submitting?'交卷中':edit?'待保存':failed?'同步待确认':open?'已同步':'继续答题'
  const type=card.options.length?(card.multi?'多选':'单选'):'简答'
  const review=open&&confirm===row.rev
  const prompt=useRef(null)
  useLayoutEffect(()=>{
    // Replacing the request button must not hand the next Enter to a local
    // question via the host's window-level submit shortcut.
    if(!open)setConfirm(undefined)
    else if(review)prompt.current?.focus()
  },[open,review])
  const locked=row.state==='queued'||row.state==='sending'
  return <details className="peer-card" data-testid="shared-answer" data-handoff={locked?row.state:undefined} open={open} onKeyDown={key}>
    <summary onClick={event=>{
      event.preventDefault()
      setConfirm(undefined)
      toggle()
    }}>
      {open&&<span className="handoff-type">{type}</span>}
      <span className="peer-source">{open?origin(row):row.channel==='plugin'?'DSH':'Main'}</span>
      {!open&&<span className="peer-title" dir="auto"><AnswerStem text={card.stem}/></span>}
      {(!open||!locked)&&<span className="peer-status" aria-live="polite" data-alert={withdrawFailed||conflict||undefined}>{state}</span>}
      <DisclosureChevron/>
    </summary>
    <div className="peer-surface">
    <div className="question-body px-4">
      {card.context&&<p className="whitespace-pre-wrap" style={{whiteSpace:'pre-wrap'}}><AnswerStem text={card.context}/></p>}
      <div className="peer-stem mb-3 whitespace-pre-wrap text-base font-medium"><AnswerStem text={card.stem}/></div>
      {edit&&!edit.stored&&<p role="alert">本机暂存不可用，等草稿同步后再离开。</p>}
      {conflict?<Conflict row={row} value={value} onChoice={mine=>row.state==='editing'?void commit('save',!mine):buffer.set(row.id)}/>:
        row.state==='editing'?<>
          {(card.options.length>0||card.canSkip)&&<div className="choices flex flex-col gap-2 pb-2" role={card.multi||!card.options.length?'group':'radiogroup'} aria-label="选项">
            {card.options.map((label,i)=><QuestionOptionRow key={i} multiple={card.multi} selected={value.picks.includes(i)}
              data-peer-choice={i} letter={letter(i)} aria-label={label} disabled={submitting}
              onClick={()=>update({dontKnow:false,picks:card.multi?value.picks.includes(i)?value.picks.filter(n=>n!==i):[...value.picks,i]:[i]})}>
              <span className="whitespace-pre-wrap"><AnswerStem text={label}/></span>
            </QuestionOptionRow>)}
            {card.canSkip&&<button className="dont-know flex items-center gap-3 rounded-lg border border-dashed px-3 py-2 text-sm"
              type="button" data-peer-choice={card.options.length} aria-pressed={value.dontKnow} disabled={submitting}
              onClick={()=>update({dontKnow:!value.dontKnow,picks:[]})}>
              <QuestionOptionMark multiple={false} selected={value.dontKnow}/>我还不会
            </button>}
          </div>}
          {card.confidence&&<div className="rail py-2">
            <ConfidenceControl label="把握度" ariaLabel="跨端把握度" value={value.confidence} disabled={value.dontKnow||submitting}
              onChange={confidence=>update({confidence})} onKeyDown={e=>{
                if(!plainKey(e))return
                const confidence=confidenceForKey(value.confidence,e.key)
                if(confidence!==undefined){e.preventDefault();update({confidence})}
              }}/>
          </div>}
        </>:<Receipt card={card} value={row.value}/>}
    </div>
    <Progress row={row} link={link} reason={reason} withdrawFailed={withdrawFailed}/>
    {!conflict&&row.state==='editing'&&<div className="peer-input border-t p-1.5">
      <div className="answer-box rounded-xl border">
        <label className="block px-3 pt-2 text-xs" htmlFor={'peer-'+row.id}>{card.options.length?'你的思路':'你的回答'}</label>
        <PeerInput row={row} link={link} value={value} update={update} submitting={submitting}/>
        {review&&<p ref={prompt} tabIndex={-1} className="peer-confirm px-3 text-sm" role="status">{origin(row)}打开后会按此版本交卷。领卷前可撤回。</p>}
        <div className="quiz-actions flex flex-wrap items-center gap-2 p-1">
          {edit&&<button type="button" className="px-2 py-1" disabled={busy} onClick={()=>void commit('save')}>保存草稿</button>}
          {review?<button type="button" className="px-2 py-1" disabled={submitting} onClick={()=>setConfirm(undefined)}>取消</button>:
            <span className="text-xs">↵ 交卷确认 · ⇧↵ 换行</span>}
          <button key={review?'confirm':'request'} type="button" className="primary ml-auto rounded-md bg-primary px-3 py-2 text-primary-foreground disabled:opacity-65" disabled={busy||!answerable}
            onClick={event=>review?void commit('queue',false,event.currentTarget):request()}>{review?'确认交卷':'交卷到原课堂'}</button>
        </div>
      </div>
    </div>}
    </div>
  </details>
}

export function useAnswerExchange(config){
  const {enabled,scope,peerScope=scope,native,value,lifetime}=config
  const [state,setState]=useState()
  const buffer=useMemo(()=>peerEdits(peerScope,format),[peerScope])
  const edits=useSyncExternalStore(buffer.subscribe,buffer.read,buffer.read)
  const link=useMemo(()=>lifetime?.resume??answerLink(),[enabled,scope,buffer,native,lifetime])
  useLayoutEffect(()=>{
    if(enabled)link.start(config,result=>{
      if(!result.failed)buffer.observe(result.items)
      setState({...result,link})
    })
  })
  useLayoutEffect(()=>{
    if(!enabled)return
    lifetime?.enter(link)
    const poll=()=>void link.refresh()
    const flush=()=>buffer.drain(link.saveOnLeave)
    poll()
    const timer=setInterval(poll,2400)
    window.addEventListener('focus',poll)
    window.addEventListener('pagehide',flush)
    return ()=>{
      flush()
      if(!lifetime?.leave(link))link.stop()
      clearInterval(timer)
      window.removeEventListener('focus',poll)
      window.removeEventListener('pagehide',flush)
    }
  },[link,enabled,buffer,lifetime])
  const local=JSON.stringify(value)
  useLayoutEffect(()=>{
    if(!enabled||!native||!local)return
    // Desktop may stop the backend before pagehide. Send the current edit
    // while it can still be saved, coalescing behind any outstanding write.
    if(config.liveSave&&lifetime?.dirty)link.saveLatest()
    const timer=setTimeout(()=>void link.flush(),210)
    return ()=>clearTimeout(timer)
  },[link,enabled,native,local,lifetime,config.liveSave])
  const active=enabled&&state?.link===link?state:undefined
  const {items=[],pending,failed,conflict,withdrawFailedIds=[]}=active??{}
  // A paused classroom has seen the revision but has not installed it.
  // Show its stored values without assigning them to the local editor,
  // advancing its acknowledgement, or hiding a draft that needs review.
  const own=active?.own
  const deferred=!!pending&&!config.reviewLocal&&!conflict
  const receipt=deferred&&(own.state==='queued'||own.state==='sending')
  const [folded,fold]=useState()
  // An accepted native submission removes the row from the next listing.
  // Keep the learner's unacknowledged text outside the polled component so
  // it can still be copied, without restoring or writing a retired card.
  const peers=items.filter(row=>row.state!=='closed')
  // A sole remote question can take the idle DSH composer. Never displace
  // an active local answer, pick among several drafts, or auto-queue one.
  const [choice,select]=useState()
  const chosen=choice?.scope===scope&&peers.find(row=>row.id===choice.id)
  const expanded=chosen?(choice.open?chosen:null):
    config.preferPeer&&!native&&peers.length===1?peers[0]:null
  const answering=!!expanded&&!!config.preferPeer&&!native&&expanded.state==='editing'
  const detached=[...edits].filter(([id])=>!peers.some(row=>row.id===id))
  const reviewing=!!config.reviewLocal&&own?.state==='editing'
  const blocked=!!(own&&(reviewing||conflict||!['editing','empty'].includes(own.state)))
  const panel=!active||(!peers.length&&!detached.length&&!blocked&&!failed&&own?.state!=='editing')?null:
    <section aria-label="跨端草稿" className="answer-exchange" data-surface={config.docked?'plugin':'main'} onKeyDown={event=>event.stopPropagation()} onKeyUp={event=>event.stopPropagation()}>
      {failed&&<div role="alert">暂时无法同步，未确认的修改请保留在此窗口。<button type="button" style={action} onClick={()=>void link.refresh()}>重试同步</button></div>}
      {receipt?<Peer key={own.id} row={own} link={link} open={folded!==own.rev} withdrawFailed={withdrawFailedIds.includes(own.id)}
        toggle={()=>fold(folded===own.rev?undefined:own.rev)}
        reason={config.privateInput?'等待核对附件或笔记':'课堂就绪后交卷'}/>:
        own?.state==='closed'?<span role="status">原课堂已交卷，请刷新记录。{conflict?'本地另有未同步的修改，请先复制保留。':''}</span>:
        own&&<>
          {config.reviewLocal&&own.value?<div role="alert">
            本端旧稿尚未核对，已暂停交卷。{reviewing?'请先核对或编辑本题草稿。':''}
            <div style={{whiteSpace:'pre-wrap'}}>共享版本　{format(own.value,own.card)}</div>
          </div>:conflict&&<Conflict row={own} value={value} onChoice={mine=>void link.resolve(own,mine)}/>}
          {own.state==='editing'&&!reviewing&&!conflict&&!failed&&(deferred?
            <details className="handoff-deferred"><summary>共享草稿待载入，查看内容<DisclosureChevron/></summary>
              <div style={{whiteSpace:'pre-wrap'}}>{format(own.value,own.card)}</div>
            </details>:
            <span role="status">{sameAnswer(value,own.value)?'草稿已同步，可在其他课堂接着答':'正在同步草稿…'}</span>)}
          <Progress row={own} link={link} own={!config.paused} withdrawFailed={withdrawFailedIds.includes(own.id)}
            reason={reviewing||conflict||config.reviewLocal?'等待核对草稿':config.privateInput?'等待核对附件或笔记':config.paused?'课堂就绪后交卷':'等待课堂接收'}/>
          {own.state==='queued'&&config.privateInput&&<span role="status">本端还有阅读笔记或附件，已暂停自动交卷。请先撤回交卷并核对。</span>}
        </>}
      {peers.map(row=><Peer key={row.id} row={row} link={link} open={expanded===row} failed={failed} withdrawFailed={withdrawFailedIds.includes(row.id)}
        toggle={()=>select({scope,id:row.id,open:expanded!==row})} edit={edits.get(row.id)} buffer={buffer}/>)}
      {detached.map(([id,edit])=><div key={id} role="alert">
        原题已交卷或不再可用，以下本地修改未同步，请先复制保留。
        <div style={{whiteSpace:'pre-wrap'}}>{edit.preview??(edit.card.stem+'\n'+format(edit.value,edit.card))}</div>
        <button type="button" style={action} onClick={()=>buffer.set(id)}>确认丢弃本地修改</button>
      </div>)}
    </section>
  return {panel,answering,blocked,reviewing,receipt,editBase:link.editBase,holdInput:link.holdInput,claim:enabled?link.claim:async()=>true,release:link.release,
    prepareClose:link.prepareClose}
}
