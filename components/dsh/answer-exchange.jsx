"use client"
import React,{useEffect,useLayoutEffect,useMemo,useState} from 'react'
import {answerLink,sameAnswer} from '../../dsh-plugin/src/answer-link.js'

const box={maxHeight:'40dvh',overflow:'auto',flex:'0 0 auto',fontSize:13,lineHeight:1.55,padding:'6px 14px',borderBlock:'1px solid #8994a544',overflowWrap:'anywhere'}
const action={padding:'4px 10px',border:'1px solid #8994a566',borderRadius:7,background:'transparent',color:'inherit',cursor:'pointer'}
const primary={...action,background:'#176956',color:'white',borderColor:'#176956'}
const line={display:'flex',gap:8,flexWrap:'wrap',alignItems:'center',marginBlock:6}
const origin=row=>row.channel==='plugin'?'DSH 课堂':'Main 桌面课堂'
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
function Progress({row,link,own=false}){
  const [check,setCheck]=useState()
  if(row.state==='queued')return <div style={line} role="status">
    已排队，等待{origin(row)}打开原题后交卷。
    <button type="button" style={action} onClick={()=>link.change(row,'cancel')}>撤回交卷</button>
  </div>
  if(row.state==='sending')return <div style={line} role="status">
    原课堂正在确认交卷，请勿重复提交。
    {own&&(check===row.rev?<><span>仅在检查原会话、确认没有提交也没有正在处理的请求后恢复。</span>
      <button style={action} type="button" onClick={()=>link.recover(row)}>已核对未交卷，恢复编辑</button>
      <button style={action} type="button" onClick={()=>setCheck()}>返回</button></>:
      <button style={action} type="button" onClick={()=>setCheck(row.rev)}>长时间未收到回执</button>)}
  </div>
  return null
}

// A foreign answer is edited against the revision the learner actually saw.
// A new poll never resets the controlled text or the caret while typing.
function Peer({row,link,edit,setEdit}){
  const [busy,setBusy]=useState(false)
  const [confirm,setConfirm]=useState()
  const conflict=!!edit&&edit.base!==row.rev&&!sameAnswer(edit.value,row.value)
  const value=edit?.value??row.value
  const card=row.card
  const update=patch=>{
    setConfirm(undefined)
    setEdit({base:row.rev,card:row.card,value:{...value,...patch}})
  }
  async function commit(op,reviewed=edit){
    setBusy(true)
    try{
      const result=await link.change(row,op,reviewed?.value??row.value)
      if(result?.ok)setEdit(current=>current===reviewed?undefined:current?.base===row.rev?{...current,base:result.row.rev}:current)
    }finally{setBusy(false);setConfirm(undefined)}
  }
  useEffect(()=>{
    if(!edit||conflict||busy||row.state!=='editing'||confirm)return
    const timer=setTimeout(()=>void commit('save'),320)
    return ()=>clearTimeout(timer)
  },[edit,busy,conflict,row.rev,confirm])
  const answerable=value.dontKnow||(card.options.length?value.picks.length>0:!!value.text.trim())
  return <details data-testid="shared-answer" style={{paddingBlock:3}}>
    <summary style={{cursor:'pointer'}}>接着答 · {origin(row)} · {card.stem.slice(0,62)} · {conflict?'需要核对':row.state==='queued'?'等待交卷':row.state==='sending'?'交卷中':edit?'待保存':'已同步'}</summary>
    <p style={{whiteSpace:'pre-wrap'}}>{card.context}</p><strong>{card.stem}</strong>
    {conflict?<Conflict row={row} value={value} onChoice={mine=>mine?void commit('save'):setEdit(undefined)}/>:
      row.state==='editing'?<>
        <div style={{display:'grid',gap:5,marginBlock:6}}>
          {card.options.map((label,i)=><label key={i}>
            <input type={card.multi?'checkbox':'radio'} name={row.id} checked={value.picks.includes(i)}
              onChange={()=>update({dontKnow:false,picks:card.multi?value.picks.includes(i)?value.picks.filter(n=>n!==i):[...value.picks,i]:[i]})}/> {label}
          </label>)}
          {card.canSkip&&<label><input type="checkbox" checked={value.dontKnow}
            onChange={()=>update({dontKnow:!value.dontKnow,picks:[]})}/> 我还不会</label>}
          <label>{card.options.length?'解题思路':'你的回答'}
            <textarea aria-label="跨端作答" rows={2} style={{display:'block',width:'100%',padding:8,background:'transparent',border:'1px solid #8994a577',borderRadius:7,color:'inherit'}}
              value={card.options.length?value.thinking:value.text}
              onChange={e=>update({[card.options.length?'thinking':'text']:e.target.value})}/>
          </label>
          {card.confidence&&<label>把握度　<select aria-label="跨端把握度" style={{color:'inherit',background:'transparent'}} value={value.confidence} onChange={e=>update({confidence:Number(e.target.value)})}>
            {[0,30,50,70,90,100].map(n=><option key={n} value={n}>{n}%</option>)}
          </select></label>}
        </div>
        <div style={line}>
          {edit&&<button type="button" style={action} disabled={busy} onClick={()=>void commit('save')}>保存草稿</button>}
          {confirm===row.rev?<><span>原课堂打开后会按此版本交卷。领卷前可撤回。</span>
            <button type="button" style={primary} disabled={busy||!answerable} onClick={()=>void commit('queue')}>确认交卷</button>
            <button type="button" style={action} onClick={()=>setConfirm(undefined)}>取消</button></>:
            <button type="button" style={primary} disabled={busy||!answerable} onClick={()=>setConfirm(row.rev)}>交卷到原课堂</button>}
        </div>
      </>:<div style={{whiteSpace:'pre-wrap'}}>{format(row.value,card)}</div>}
    <Progress row={row} link={link}/>
  </details>
}

export function useAnswerExchange(config){
  const {enabled,scope,native,value}=config
  const [state,setState]=useState()
  const link=useMemo(()=>{
    const next=answerLink(result=>setState({...result,link:next}))
    return next
  },[enabled,scope,native])
  useLayoutEffect(()=>{if(enabled)link.start(config)})
  useLayoutEffect(()=>{
    if(!enabled)return
    const poll=()=>void link.refresh()
    poll()
    const timer=setInterval(poll,2400)
    window.addEventListener('focus',poll)
    return ()=>{link.stop();clearInterval(timer);window.removeEventListener('focus',poll)}
  },[link,enabled])
  const local=JSON.stringify(value)
  useEffect(()=>{
    if(!enabled||!native||!local)return
    const timer=setTimeout(()=>void link.flush(),210)
    return ()=>clearTimeout(timer)
  },[link,enabled,native,local])
  const active=enabled&&state?.link===link?state:undefined
  const {items=[],own,failed,conflict}=active??{}
  // An accepted native submission removes the row from the next listing.
  // Keep the learner's unacknowledged text outside the polled component so
  // it can still be copied, without restoring or writing a retired card.
  const [buffer,setBuffer]=useState()
  const edits=buffer?.scope===scope?buffer.edits:new Map()
  const setEdit=id=>next=>setBuffer(previous=>{
    const edits=new Map(previous?.scope===scope?previous.edits:[])
    const change=typeof next==='function'?next(edits.get(id)):next
    if(change)edits.set(id,change)
    else edits.delete(id)
    return {scope,edits}
  })
  const peers=items.filter(row=>row.state!=='closed')
  const detached=[...edits].filter(([id])=>!peers.some(row=>row.id===id))
  const blocked=!!(own&&(conflict||!['editing','empty'].includes(own.state)))
  const panel=!active||(!peers.length&&!detached.length&&!blocked&&!failed&&own?.state!=='editing')?null:
    <section aria-label="跨端草稿" style={box} onKeyDown={event=>event.stopPropagation()} onKeyUp={event=>event.stopPropagation()}>
      {failed&&<div role="alert">暂时无法同步，未确认的修改请保留在此窗口。<button type="button" style={action} onClick={()=>void link.refresh()}>重试同步</button></div>}
      {own?.state==='closed'?<span role="status">原课堂已交卷，请刷新记录。{conflict?'本地另有未同步的修改，请先复制保留。':''}</span>:
        own&&<>
          {conflict&&<Conflict row={own} value={value} onChoice={mine=>void link.resolve(own,mine)}/>}
          {own.state==='editing'&&!conflict&&!failed&&<span role="status">{sameAnswer(value,own.value)?'草稿已同步，可在其他课堂接着答':'正在同步草稿…'}</span>}
          <Progress row={own} link={link} own={!config.paused}/>
          {own.state==='queued'&&config.privateInput&&<span role="status">本端还有阅读笔记或附件，已暂停自动交卷。请先撤回交卷并核对。</span>}
        </>}
      {peers.map(row=><Peer key={row.id} row={row} link={link} edit={edits.get(row.id)} setEdit={setEdit(row.id)}/>)}
      {detached.map(([id,edit])=><div key={id} role="alert">
        原题已交卷或不再可用，以下本地修改未同步，请先复制保留。
        <div style={{whiteSpace:'pre-wrap'}}>{edit.card.stem}{'\n'}{format(edit.value,edit.card)}</div>
        <button type="button" style={action} onClick={()=>setEdit(id)(undefined)}>确认丢弃本地修改</button>
      </div>)}
    </section>
  return {panel,blocked,claim:enabled?link.claim:async()=>true,release:link.release}
}
