import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {draftTextLimit} from '../src/answer-limits.js'
import {draftCard} from '../src/draft.js'
import {extractQuestion} from '../src/lesson.js'
import {fixture} from './studio-fixture.mjs'

const multi='### 随堂题 · 多选\n哪些是偶数？\nA. 2\nB. 3\nC. 4'
const short='### 练习题 · 简答\n请写出每一步。'
const answer={picks:[0],confidence:0,thinking:'逐项排除',text:'',followup:'',dontKnow:false}
const key=JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','甲',2])
const teacher=content=>({event:{seq:2,type:'assistant/message',data:{message:{content}}}})
const click=el=>act(async()=>el.click())
const button=(root,name)=>[...root.querySelectorAll('button')].find(el=>el.textContent===name)

// Use the shipped client in the real classroom dialog. The synthetic host
// keeps edits by revision. Detaching a renderer must not dispose this state.
async function lesson(t,{peer=false,desktop=false,question=multi,value=answer,queued=false,legacy,empty=false,beforeSave,beforeClaim,locks}={}){
  const q={...extractQuestion(question),id:2}
  const card={stem:q.stem,options:q.choices.map(c=>c.text),confidence:true,canSkip:true,multi:q.multiple}
  const id='a'.repeat(64)
  let row={id,rev:'r1',card,value,state:queued?'queued':'editing',channel:peer?'desktop':'plugin'}
  if(empty)row={id,rev:null,card,state:'empty',channel:'plugin'}
  const commands=[],delayed=new Map(),polls=new Set()
  let disconnected=false
  const timers={
    // desktopSurface reads the host signature from the VM's globalThis.
    ...(desktop&&{globalThis:{window:{navigator:{userAgent:'Chrome/145.0.0 Electron/40.0.0'}}}}),
    setInterval(fn){polls.add(fn);return fn},
    clearInterval(id){polls.delete(id)},
    setTimeout(fn,ms,...args){
      if(ms!==210&&ms!==320)return setTimeout(fn,ms,...args)
      delayed.set(fn,ms)
      return fn
    },
    clearTimeout(id){if(!delayed.delete(id))clearTimeout(id)},
  }
  const connection={isLoopback:true,rpc:{async call(api,name,payload){
    const reply=value=>({ok:true,value})
    if(payload.action==='view')return reply({answerDrafts:true,rows:[],mastery:[],passed:[]})
    if(payload.action==='list')return reply([])
    assert.equal(payload.action,'answer-drafts')
    const {command,native,sessionId,directory}=payload
    if(directory!=='DSHLearn/甲')return reply({items:[]})
    assert.equal(sessionId,'甲')
    if(native)assert.equal(native,draftCard(q))
    commands.push({op:command.op,native})
    if(disconnected)return {ok:false}
    if(command.op==='list')return reply(native?{own:row,items:[]}:{items:peer?[row]:[]})
    if(command.op==='save')await beforeSave?.(command)
    if(command.op==='claim'&&beforeClaim)await beforeClaim(command)
    if(command.base!==row.rev||command.id!==id||row.state==='queued'&&command.op!=='cancel'&&command.op!=='claim')
      return reply({ok:false,row})
    const state=command.op==='queue'?'queued':command.op==='claim'?'sending':'editing'
    row={...row,state,rev:'r'+(commands.length+1),value:structuredClone(command.value??row.value)}
    return reply({ok:true,row})
  }}}
  const app=await fixture(t,{timers,connection,locks})
  const journal=app.bindings.get('甲').eventSource
  if(legacy)app.localStorage.setItem(key,JSON.stringify(legacy))
  if(!peer)await act(async()=>journal.publish({entries:[...journal.getSnapshot().entries,teacher(question)]}))
  const poll=()=>act(async()=>{for(const tick of [...polls])tick()})
  const save=ms=>act(async()=>{
    for(const [fn,delay] of [...delayed])if(ms===undefined||ms===delay){delayed.delete(fn);fn()}
  })
  const read=()=>app.localStorage.getItem(key)
  const writes=()=>commands.filter(c=>c.op!=='list')
  const choose=i=>click(app.shadow.querySelector('.quiz [data-kbdrow="'+i+'"]'))
  const replace=patch=>{row={...row,rev:'remote',...patch}}
  return {...app,poll,save,read,writes,commands,current:()=>row,choose,replace,disconnect:value=>{disconnected=value}}
}

for(const desktop of [true,false]){
  test((desktop?'Electron sends the first edit immediately':'Web waits for debounce')+' and coalesces input under load',async t=>{
    const gate=Promise.withResolvers()
    const h=await lesson(t,{desktop,beforeSave:()=>gate.promise})
    assert.equal(h.shadow.host.hasAttribute('data-desktop'),desktop)
    const field=h.shadow.querySelector('#lh-answer')
    // React in LinkeDOM observes the textarea via the legacy keyup adapter.
    Object.assign(field,{attachEvent(){},detachEvent(){}})
    await act(async()=>field.dispatchEvent(new window.Event('focusin',{bubbles:true})))
    const type=text=>act(async()=>{
      field.textContent=text
      field.dispatchEvent(new window.Event('keyup',{bubbles:true}))
    })
    assert.equal(h.writes().length,0)
    try{
      await type('先试除')
      assert.equal(JSON.parse(h.read()).thought,'先试除')
      assert.equal(h.writes().length,desktop?1:0)
      for(let i=1;i<=20;i++)await type('先试除再验算 '+i)
      await h.choose(0)
      await type('')
      assert.equal(h.writes().length,desktop?1:0)
    }finally{await act(async()=>gate.resolve())}
    assert.equal(h.writes().length,desktop?2:0)
    await h.save(210)
    assert.equal(h.writes().length,desktop?2:1)
    assert.deepEqual(h.current().value,{...answer,picks:[],thinking:''})
    await h.choose(2)
    assert.equal(h.writes().length,desktop?3:1)
    await h.save(210)
    assert.deepEqual(h.current().value.picks,[2])
    assert.deepEqual(h.writes().map(c=>c.op),desktop?['save','save','save']:['save','save'])
    assert.equal(h.prompts.length,0)
  })
}

test('an immediate desktop undo follows its outstanding first save even before debounce',async t=>{
  const gate=Promise.withResolvers()
  const h=await lesson(t,{desktop:true,beforeSave:()=>gate.promise})
  await h.choose(2)
  await h.choose(2)
  assert.equal(h.writes().length,1)
  await act(async()=>gate.resolve())
  assert.deepEqual(h.current().value.picks,[0])
  await h.save(210)
  assert.deepEqual(h.writes().map(c=>c.op),['save','save'])
  assert.equal(h.prompts.length,0)
})

for(const leave of [true,false])test('undoing before debounce acknowledges the local ticket without another write, leave: '+leave,async t=>{
  const h=await lesson(t)
  await h.choose(1)
  await h.choose(1)
  const edited=JSON.parse(h.read())
  assert.deepEqual(edited.picks,['A'])
  if(leave)await h.click('乙')
  else await h.save(210)
  assert.deepEqual(h.writes(),[])
  const marks=new Map(JSON.parse(h.localStorage.getItem('lh.answer.synced.'+JSON.stringify(['ws','C:/Synthetic','甲']))))
  assert.equal(marks.get(2),edited.revision)
  assert.equal(h.prompts.length,0)
})

test('Electron submits the latest selection once after an in-flight first save',async t=>{
  const gate=Promise.withResolvers()
  const h=await lesson(t,{desktop:true,empty:true,beforeSave:()=>gate.promise})
  await h.choose(0)
  assert.deepEqual(h.writes().map(c=>c.op),['save'])
  await h.choose(2)
  const accepted=h.pause('甲','prompt')
  await act(async()=>h.shadow.querySelector('.quiz form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true})))
  assert.equal(h.prompts.length,0)
  await act(async()=>gate.resolve())
  assert.equal(h.prompts.length,1)
  assert.match(h.prompts[0].content[0].text,/选择：A\. 2；C\. 4/u)
  await act(async()=>accepted.resolve({ok:true,value:{accepted:true}}))
  await h.save(210)
  assert.deepEqual(h.writes().map(c=>c.op),['save','claim'])
  assert.deepEqual(h.current().value.picks,[0,2])
  assert.equal(h.current().state,'sending')
  assert.equal(h.prompts.length,1)
})

test('a loaded shared answer is not a local edit after a failed background read',async t=>{
  const h=await lesson(t)
  const local=h.read()
  assert.deepEqual(JSON.parse(local).picks,['A'])
  h.disconnect(true)
  await h.poll()
  assert.ok(h.shadow.querySelector('.answer-exchange [role=alert]'))
  h.disconnect(false)
  const count=h.commands.length
  await h.click('乙')
  assert.deepEqual(h.commands.slice(count),[])
  assert.equal(h.read(),local)
})

for(const phase of ['accepted','pending','refused']){
  test('leaving during a follow-up keeps the answer and clears only a confirmed prompt: '+phase,async t=>{
    const value={...answer,followup:'能讲讲为什么吗？'}
    const h=await lesson(t,{value})
    const gate=h.pause('甲','prompt')
    await click(button(h.shadow.querySelector('.quiz'),'先问老师'))
    const form=h.shadow.querySelector('.discussion form')
    await act(async()=>form.dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true})))
    assert.equal(h.prompts.length,1)
    assert.match(h.prompts[0].content[0].text,/^【先问老师 #2】/u)
    const settle=()=>act(async()=>gate.resolve({ok:true,value:{accepted:phase!=='refused'}}))
    if(phase!=='pending')await settle()
    const local=h.read()
    await h.click('乙')
    if(phase==='pending')await settle()
    assert.equal(h.read(),local)
    assert.deepEqual(h.writes().map(c=>c.op),phase==='accepted'?['save']:[])
    assert.deepEqual(h.current().value,phase==='accepted'?answer:value)
    assert.equal(h.current().state,'editing')
    assert.equal(h.prompts.length,1)
  })
}

for(const close of [false,true])test('a local choice is saved before debounce on '+(close?'closing':'switching')+' the classroom',async t=>{
  const h=await lesson(t,{empty:true})
  await h.choose(2)
  const local=h.read()
  assert.equal(h.writes().length,0)
  if(close)await click(h.shadow.querySelector('[aria-label="关闭课堂"]'))
  else await h.click('乙')
  assert.deepEqual(h.writes().map(c=>c.op),['save'])
  assert.deepEqual(h.current().value.picks,[2])
  assert.equal(h.current().state,'editing')
  assert.equal(h.read(),local)
  assert.equal(h.prompts.length,0)
})

test('an edit while the next course opens can clear the last option and preserve an empty draft',async t=>{
  const h=await lesson(t,{value:{...answer,confidence:50,thinking:''}})
  const loading=h.pause('乙','ready')
  await h.click('乙')
  assert.equal(h.title(),'甲')
  await h.choose(0)
  const local=h.read()
  await act(async()=>loading.resolve())
  assert.equal(h.title(),'乙')
  assert.deepEqual(h.writes().map(c=>c.op),['save'])
  assert.deepEqual(h.current().value,{...answer,picks:[],confidence:50,thinking:''})
  assert.equal(h.read(),local)
  assert.equal(h.prompts.length,0)
})

test('a rapid return takes over the serial writer before its old receipt can stop the new edit',async t=>{
  const gate=Promise.withResolvers()
  const h=await lesson(t,{beforeSave:()=>gate.promise})
  await h.choose(2)
  await h.click('乙')
  assert.deepEqual(h.writes().map(c=>c.op),['save'])
  await h.click('甲')
  await h.choose(1)
  const local=h.read()
  await act(async()=>gate.resolve())
  await h.save()
  await h.poll()
  assert.deepEqual(h.writes().map(c=>c.op),['save','save'])
  assert.deepEqual(h.current().value.picks,[0,2,1])
  assert.equal(h.read(),local)
  assert.equal(h.prompts.length,0)
})

for(const kind of ['untouched','other window','replaced card','queued','offline']){
  test('leaving a local question preserves the right revision when '+kind,async t=>{
    const h=await lesson(t,{beforeSave:()=>{if(kind==='offline')throw Error('offline')}})
    if(kind!=='untouched')await h.choose(2)
    if(kind==='other window')h.localStorage.setItem(key,JSON.stringify({thought:'另一窗口'}))
    if(kind==='replaced card')h.replace({card:{...h.current().card,stem:'另一题'}})
    if(kind==='queued')h.replace({state:'queued'})
    const local=h.read(),prior=h.current(),count=h.commands.length
    await h.click('乙')
    assert.equal(h.read(),local)
    assert.equal(h.current(),prior)
    if(kind==='untouched'||kind==='other window')assert.equal(h.commands.length,count)
    else assert.deepEqual(h.writes().map(c=>c.op),['save'])
    assert.equal(h.prompts.length,0)
  })
}

test('leaving during answer preflight saves the edited choice without sending it',async t=>{
  const gate=Promise.withResolvers()
  let waiting=false
  const h=await lesson(t,{empty:true,locks:{async request(name,options,run){
    waiting=true
    await gate.promise
    return run(true)
  }}})
  await h.choose(1)
  const local=h.read()
  await act(async()=>h.shadow.querySelector('.quiz form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true})))
  assert.equal(waiting,true)
  await h.click('乙')
  await act(async()=>gate.resolve())
  assert.deepEqual(h.writes().map(c=>c.op),['save'])
  assert.equal(h.read(),local)
  assert.equal(h.current().state,'editing')
  assert.deepEqual(h.current().value.picks,[1])
  assert.equal(h.prompts.length,0)
})

test('leaving while the local claim is pending releases only the unsubmitted claim',async t=>{
  const gate=Promise.withResolvers()
  const h=await lesson(t,{empty:true,beforeClaim:()=>gate.promise})
  await h.choose(1)
  const local=h.read()
  await act(async()=>h.shadow.querySelector('.quiz form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true})))
  assert.deepEqual(h.writes().map(c=>c.op),['claim'])
  await h.click('乙')
  await act(async()=>gate.resolve())
  assert.deepEqual(h.writes().map(c=>c.op),['claim','release'])
  assert.equal(h.current().state,'editing')
  assert.deepEqual(h.current().value.picks,[1])
  assert.equal(h.read(),local)
  assert.equal(h.prompts.length,0)
})

test('leaving with a dispatched answer never repeats or releases the submission',async t=>{
  const h=await lesson(t,{empty:true})
  await h.choose(1)
  const accepted=h.pause('甲','prompt')
  await act(async()=>h.shadow.querySelector('.quiz form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true})))
  assert.equal(h.prompts.length,1)
  await h.click('乙')
  await act(async()=>accepted.resolve({ok:true,value:{accepted:true}}))
  assert.equal(h.current().state,'sending')
  assert.deepEqual(h.writes().map(c=>c.op),['claim'])
  assert.equal(h.prompts.length,1)
})

test('a delivered local answer cannot be recreated by leaving the classroom',async t=>{
  const h=await lesson(t,{empty:true})
  await h.choose(2)
  const accepted=h.pause('甲','prompt')
  await act(async()=>h.shadow.querySelector('.quiz form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true})))
  assert.equal(h.prompts.length,1)
  const content=h.prompts[0].content[0].text
  const {eventSource}=h.bindings.get('甲')
  await act(async()=>accepted.resolve({ok:true,value:{accepted:true}}))
  await act(async()=>eventSource.publish({entries:[...eventSource.getSnapshot().entries,
    {event:{seq:3,type:'user/message',data:{source:{kind:'user'},content}}}]}))
  assert.equal(h.read(),null)
  await h.click('乙')
  assert.equal(h.read(),null)
  assert.deepEqual(h.writes().map(c=>c.op),['claim'])
  assert.equal(h.prompts.length,1)
})

for(const text of ['16','a'.repeat(draftTextLimit)]){
  test('one complete short-answer receipt and an independent withdrawal button, length '+text.length,async t=>{
    const value={...answer,text,picks:[],thinking:'',confidence:70}
    const h=await lesson(t,{queued:true,peer:true,value,question:short})
    const panel=h.shadow.querySelector('[data-testid="shared-answer"]')
    assert.ok(panel.hasAttribute('open'))
    assert.doesNotMatch(panel.querySelector('summary').textContent,/排队|等待|接着答/u)
    assert.match(panel.querySelector('.peer-stem').textContent,/请写出每一步/u)
    assert.equal(panel.querySelector('.handoff-response strong').textContent,text)
    assert.equal(panel.querySelector('.handoff-confidence b').textContent,'70%')
    assert.equal(panel.querySelectorAll('[role=status]').length,1)
    assert.match(panel.querySelector('[role=status]').textContent,/打开原题后自动交卷/u)
    assert.ok(!panel.querySelector('.question-body').contains(button(panel,'撤回交卷')))
    await click(panel.querySelector('summary'))
    assert.match(panel.querySelector('summary').textContent,/等待交卷/u)
    await click(panel.querySelector('summary'))
    await click(button(panel,'撤回交卷'))
    assert.equal(panel.querySelector('textarea').defaultValue,text)
    assert.deepEqual(h.current().value,value)
    assert.deepEqual(h.writes().map(c=>c.op),['cancel'])
    assert.equal(h.prompts.length,0)
  })
}

for(const legacy of [{question:'未发送的追问',confidence:90},{thought:'独立的旧思路',confidence:30}]){
  test('an unbound v1 '+Object.keys(legacy)[0]+' cannot skip over a queued selection',async t=>{
    const value={...answer,picks:[2,0]}
    const h=await lesson(t,{queued:true,legacy,value})
    await h.poll()
    assert.equal(h.read(),JSON.stringify(legacy))
    assert.deepEqual(h.writes(),[])
    const quiz=h.shadow.querySelector('.quiz')
    const skip=button(quiz,'跳过本题')
    if(skip&&!skip.disabled)await click(skip)
    const confirm=button(quiz,'确认跳过')
    if(confirm&&!confirm.disabled)await click(confirm)
    assert.equal(h.prompts.length,0,'a skip must not retire an unseen queued answer')
    assert.ok(h.commands.some(c=>c.native&&c.op==='list'),'verify the shared state even without uploading the v1 draft')
    assert.ok(h.shadow.querySelector('[aria-label="跨端草稿"]'),'let the learner review the queue')
    assert.deepEqual(h.writes(),[])
    assert.equal(h.current().state,'queued')
    assert.deepEqual(h.current().value,value)
    assert.equal(h.read(),JSON.stringify(legacy))
  })
}

test('a peer conflict replacing an IME editor releases the pause and drops only its candidate',async t=>{
  const gate=Promise.withResolvers()
  const h=await lesson(t,{peer:true,beforeSave:()=>gate.promise})
  const field=()=>h.shadow.querySelector('[data-testid="shared-answer"] textarea')
  // React's LinkeDOM adapter observes textarea changes on keyup.
  async function type(input,text,isComposing){
    Object.assign(input,{attachEvent(){},detachEvent(){}})
    await act(async()=>input.dispatchEvent(new window.Event('focusin',{bubbles:true})))
    await act(async()=>{
      input.textContent=text
      input.dispatchEvent(Object.assign(new window.Event('keyup',{bubbles:true}),{isComposing}))
    })
  }
  await click(h.shadow.querySelector('[data-peer-choice="1"]'))
  await h.save(320)
  try{
    assert.equal(h.writes().length,1)
    await type(field(),'逐项排除zhong',true)
    const count=h.commands.length
    await h.poll()
    assert.equal(h.commands.length,count)
    h.replace({value:{...answer,thinking:'远端思路'}})
  }finally{await act(async()=>{gate.resolve();await new Promise(resolve=>setImmediate(resolve))})}
  // The in-flight save replaced the field without a compositionend event.
  assert.ok(!field())
  assert.match(h.shadow.querySelector('.answer-exchange').textContent,/逐项排除/u)
  await click(button(h.shadow,'载入共享版本'))
  assert.equal(field().defaultValue,'远端思路')
  const count=h.commands.length
  await h.poll()
  assert.ok(h.commands.length>count)
  await type(field(),'继续作答',false)
  await h.save(320)
  assert.deepEqual(h.current().value,{...answer,thinking:'继续作答'})
  assert.deepEqual(h.writes().map(c=>c.op),['save','save','save'])
  assert.equal(h.prompts.length,0)
})

for(const path of ['switch','close','confirm then close','after autosave']){
  test('a Main multi-select edit survives '+path+' without an implicit hand-in',async t=>{
    const h=await lesson(t,{peer:true})
    const panel=root=>root.querySelector('[data-testid="shared-answer"]')
    const selected=(root,i)=>panel(root).querySelector('[data-peer-choice="'+i+'"]').getAttribute('aria-checked')
    let root=h.shadow
    assert.equal(selected(root,0),'true')
    await click(panel(root).querySelector('[data-peer-choice="2"]'))
    assert.equal(selected(root,2),'true')
    if(path==='confirm then close'){
      await click(button(panel(root),'交卷到原课堂'))
      assert.ok(panel(root).querySelector('.peer-confirm'))
    }
    if(path==='confirm then close'||path==='after autosave')await h.save()
    if(path.includes('close')){
      await click(root.querySelector('[aria-label="关闭课堂"]'))
      root=(await h.open('甲')).shadow
    }else{
      await h.click('乙')
      assert.equal(panel(root),null)
      await h.click('甲')
    }
    await h.save()
    await h.poll()
    assert.equal(selected(root,0),'true')
    assert.equal(selected(root,2),'true')
    assert.equal(panel(root).querySelector('.peer-confirm'),null)
    assert.equal(h.current().state,'editing')
    assert.deepEqual(h.current().value,{...answer,picks:[0,2]})
    assert.ok(h.writes().every(c=>c.op==='save'))
    assert.equal(h.prompts.length,0)
  })
}

test('partially damaged native answer cannot be claimed as an empty selection',async t=>{
  const legacy={card:draftCard({...extractQuestion(multi),id:2}),picks:['A','C'],confidence:'bad',thought:'逐项验算'}
  const h=await lesson(t,{legacy,empty:true})
  const form=h.shadow.querySelector('.quiz form')
  assert.ok(form.querySelector('button[type=submit]').disabled)
  assert.equal(h.read(),JSON.stringify(legacy))
  await click(button(h.shadow,'核对旧稿'))
  assert.match(h.shadow.querySelector('.draft-review').textContent,/把握度 50%/u)
  await click(button(h.shadow,'确认保留可用内容'))
  const gate=h.pause('甲','prompt')
  await act(async()=>form.dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true})))
  assert.equal(h.prompts.length,1)
  assert.deepEqual(h.current().value,{...answer,picks:[0,2],thinking:'逐项验算',confidence:50})
  await act(async()=>gate.resolve({ok:true,value:{accepted:false}}))
  assert.equal(h.current().state,'editing')
  assert.deepEqual(h.current().value.picks,[0,2])
})

for(const field of ['text','thinking','followup']){
  test('the DSH owner can keep editing a shared '+field+' past 8000 characters',async t=>{
    const long='答'.repeat(field==='thinking'?draftTextLimit:8001)
    const value=field==='text'?{...answer,picks:[],thinking:'',text:long}:{...answer,[field]:long}
    const h=await lesson(t,{question:field==='text'?short:multi,value})
    if(field==='followup')await click(button(h.shadow.querySelector('.quiz'),'先问老师'))
    const input=h.shadow.querySelector(field==='followup'?'.discussion textarea':'#lh-answer')
    assert.equal(input.defaultValue.length,long.length)
    assert.equal(input.defaultValue,long)
    assert.equal(Number(input.getAttribute('maxlength')??input.getAttribute('maxLength')),draftTextLimit)
    assert.deepEqual(h.writes(),[])
    assert.equal(h.prompts.length,0)
  })
}
