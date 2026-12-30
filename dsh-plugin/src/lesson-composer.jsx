import React,{useRef} from 'react'
import {ArrowUp,ChevronRight,CircleHelp,ClipboardCheck,Square} from 'lucide-react'
import {formats,messageFor,nextProblem} from './lesson-flow.js'
import {submitKey} from './question.jsx'
import {ImagePicker,ImageTray} from './image-picker.jsx'
import {imageQuestion} from './lesson-images.js'

export function LessonComposer({state,setup,meta,kind,draft,update,blocked,busy,conflict,images,
  send,navigate,running,stop,setWritingChat,report,Supplement,pauseAdvance,reviewKey}) {
  const input=useRef(null)
  const ready=!setup&&!pauseAdvance&&nextProblem(state)
  const thought=draft.thought.trim()
  const canRequest=!state.awaiting&&!state.parked&&!state.ungraded.length
  // Picking a format is part of the message draft, never a persistent
  // preference for future turns. A new journal row ends that intent,
  // except when a shared retry was sent in place of an unsent opener.
  const turn=state.transcript.at(-1)?.id??-1
  const carried=draft.formatFor===-1&&/^【跨端复测 #[a-f0-9]{64}】/u.test(state.transcript[0]?.start?.topic)
  const active=canRequest&&(draft.formatFor===turn||carried)?draft.format:''
  const attached=images.items.length>0
  const caption=!active&&!(setup&&meta.topic)?imageQuestion(images.items):''
  const advance=ready&&kind==='practice'&&!active&&!thought&&!attached
  const start=meta.intent==='续学'?'继续学习':meta.intent==='开课'?'开始上课':meta.intent
  const label=active?'出题':setup?start:advance?'下一题':'发送'
  const placeholder=caption||(active?'输入想练的内容，留空按当前进度出题…':
    setup?'输入本次学习目标或问题，也可以直接开始…':
    advance?'继续提问，或按回车开始下一题。':'提问、补充学习目标，或让老师继续…')
  function attach(e){
    const files=(e.clipboardData||e.dataTransfer)?.files
    if(!files?.length)return
    e.preventDefault()
    e.stopPropagation()
    if(!busy&&!conflict&&!e.target.closest('.lesson-image-preview'))images.add(files)
  }
  async function submit(e){
    e.preventDefault()
    if(blocked||busy||conflict||state.pending||images.pending)return
    let text
    try{text=messageFor({setup,thought:thought||caption,format:active,next:advance})}
    catch(error){report(error.message);return}
    if(!text)return
    await send(text,undefined,{opening:!!setup,chat:!!thought||!!active||attached,advance,pictures:attached?images.items:undefined})
  }
  function requestFormat(next){
    update({format:active===next?undefined:next,formatFor:turn})
    input.current?.focus()
  }
  return <>
    {!busy&&<div className="shortcuts" role="group" aria-label="课堂操作">
      {!setup&&!pauseAdvance&&canRequest&&!(ready&&kind==='practice')&&<button type="button" disabled={blocked}
        onClick={()=>void send(messageFor({thought:'',next:true}),undefined,{advance:true})}><ChevronRight/>{ready?'下一题':'继续学习'}</button>}
      {!setup&&<button type="button" disabled={blocked}
        onClick={()=>void send('请把刚才的难点换个例子讲，先不要出新题。')}><CircleHelp/>换个例子</button>}
      {canRequest&&<div className="lesson-formats" role="group" aria-label="出题类型">
        {formats.map(name=><button type="button" key={name} disabled={conflict}
          aria-pressed={active===name} onClick={()=>requestFormat(name)}>{name}</button>)}
      </div>}
      {!setup&&reviewKey&&<button type="button" onClick={()=>navigate('review',reviewKey)}>去复测</button>}
      {state.ungraded.length===1&&<Supplement q={state.grading} send={send} blocked={blocked}/>}
      {state.ungraded.length>1&&<button type="button" onClick={()=>navigate('history','ungraded')}><ClipboardCheck/>选择补批题目（{state.ungraded.length}）</button>}
    </div>}
    <form className="chat" onSubmit={submit} onPaste={attach} onDrop={attach}
      onDragOver={e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault()}}>
      {setup&&meta.topic&&<p className="lesson-topic">本次主题 · {meta.topic}</p>}
      <ImageTray images={images} disabled={busy||conflict}/>
      <textarea ref={input} rows="2" aria-label="课堂消息" maxLength={8000} readOnly={conflict}
        placeholder={placeholder} onFocus={()=>setWritingChat(true)} onBlur={()=>setWritingChat(false)}
        value={draft.thought} onInput={e=>update({thought:e.currentTarget.value})} onKeyDown={e=>submitKey(e,submit)}/>
      <div className="quiz-actions"><ImagePicker images={images} disabled={busy||conflict}/><span>↵ {label} · ⇧↵ 换行</span>
        {running?<button key="stop" type="button" className="stop" onClick={stop}><Square/>停止</button>:
          <button key="send" type="submit" className="primary" disabled={blocked||images.pending||(!setup&&!thought&&!active&&!advance&&!attached)}>
            {label}<ArrowUp/>
          </button>}
      </div>
    </form>
  </>
}
