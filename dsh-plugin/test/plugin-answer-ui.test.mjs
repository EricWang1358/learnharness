import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {fixture} from './studio-fixture.mjs'

const key=JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','甲',2])
const quiz='### 随堂题 · 单选\n2+3？\nA. 5\nB. 4'
const card={stem:'2+3？',options:['5','4'],multi:false,confidence:true,canSkip:true}
const answer={text:'',thinking:'两组相加',picks:[0],dontKnow:false,confidence:70,followup:''}
const expected='【作答 #2】\n选择：A. 5\n把握度：70%\n思路：两组相加'
const sent={ok:true,value:{accepted:true}}
const id='a'.repeat(64)
const teacher=(seq,content)=>({event:{seq,type:'assistant/message',data:{message:{content}}}})
const learner=(seq,content)=>({event:{seq,type:'user/message',data:{source:{kind:'user'},content}}})
const submit=shadow=>shadow.querySelector('.quiz form').dispatchEvent(
  new window.Event('submit',{bubbles:true,cancelable:true}))

// React DOM initializes before this test's LinkeDOM document exists, so its
// legacy input polyfill tracks the active value on focusin before keydown.
async function focusField(node){
  Object.assign(node,{attachEvent(){},detachEvent(){}})
  await act(async()=>node.dispatchEvent(new window.Event('focusin',{bubbles:true})))
}

// Exercise the generated classroom in its actual shadow DOM. Only the native
// DSH services are fakes. The gate separates acquiring a shared claim from
// queuing the native prompt so races are deterministic.
async function harness(t,state='editing',draft={}){
  const foreign=state==='foreign'
  let row={id,rev:state==='empty'?null:'r1',state:foreign?'editing':state,
    card,channel:foreign?'desktop':'plugin',value:state==='empty'?undefined:answer,...draft}
  const writes=[],claims=[],polls=new Set()
  let gate,closed
  const connection={isLoopback:true,rpc:{async call(api,name,payload){
    const reply=value=>({ok:true,value})
    if(payload.action==='view')return reply({answerDrafts:true,rows:[],mastery:[],passed:[]})
    assert.equal(payload.action,'answer-drafts')
    const {command,native}=payload
    if(command.op==='list')return reply({items:foreign&&!closed?[row]:[],own:native?row:undefined})
    if(closed)return reply({ok:false,row:{id,rev:'done',state:'closed'}})
    assert.equal(payload.workspaceId,'ws')
    assert.equal(payload.sessionId,'甲')
    assert.equal(payload.directory,'DSHLearn/甲')
    if(!foreign)assert.equal(JSON.parse(native).stem,card.stem)
    assert.equal(command.id,id)
    assert.equal(command.base,row.rev)
    writes.push(command.op)
    if(command.op==='claim'){
      claims.push(command)
      if(gate)await gate.promise
    }
    row={...row,rev:'r'+(writes.length+1),state:command.op==='claim'?'sending':command.op==='queue'?'queued':'editing',value:command.value??row.value}
    return reply({ok:true,row})
  }}}
  const app=await fixture(t,{connection,timers:{
    setInterval(fn){polls.add(fn);return fn},
    clearInterval(fn){polls.delete(fn)},
  }})
  const journal=app.bindings.get('甲').eventSource
  const first=journal.getSnapshot().entries[0]
  const show=(text,...tail)=>act(async()=>journal.publish({entries:[first,teacher(2,text),...tail]}))
  const read=()=>JSON.parse(app.localStorage.getItem(key))
  const open=()=>show(quiz)
  const poll=()=>act(async()=>{for(const fn of [...polls])fn()})
  return {...app,openCard:open,show,writes,claims,read,poll,closeRow:()=>{closed=true},hold:()=>gate=Promise.withResolvers()}
}

async function peerKey(target,key,modifiers={}){
  const event=Object.assign(new window.Event('keydown',{bubbles:true,cancelable:true}),{key,...modifiers})
  await act(async()=>target.dispatchEvent(event))
  return event
}

test('a peer text answer has no numbered choices even when it supports an explicit unknown answer',async t=>{
  const h=await harness(t,'foreign',{
    card:{...card,options:[]},
    value:{...answer,picks:[],thinking:'',text:'五'}
  })
  const panel=h.shadow.querySelector('[data-testid="shared-answer"]')
  const unknown=panel.querySelector('.dont-know')
  assert.equal((await peerKey(unknown,'1')).defaultPrevented,false)
  assert.equal(unknown.getAttribute('aria-pressed'),'false')
  assert.equal(panel.querySelector('textarea').defaultValue,'五')
  assert.deepEqual(h.writes,[])
  await act(async()=>unknown.click())
  assert.equal(unknown.getAttribute('aria-pressed'),'true')
})

test('peer confidence and choice shortcuts respect modifiers and unfinished IME input',async t=>{
  const h=await harness(t,'foreign')
  const panel=h.shadow.querySelector('[data-testid="shared-answer"]')
  const slider=panel.querySelector('input[type="range"]')
  const first=panel.querySelector('[data-peer-choice="0"]')
  const handIn=panel.querySelector('.quiz-actions button.primary')
  await peerKey(handIn,'2')
  assert.equal(first.getAttribute('aria-checked'),'true','submission controls do not own choice shortcuts')
  await focusField(slider)
  for(const mod of [{altKey:true},{shiftKey:true},{ctrlKey:true},{metaKey:true},{isComposing:true},{keyCode:229}]){
    for(const key of ['ArrowLeft','Home','End','PageUp','PageDown']){
      const event=await peerKey(slider,key,mod)
      assert.equal(event.defaultPrevented,true,'the native range still moves on '+key)
    }
    assert.equal((await peerKey(slider,'Tab',mod)).defaultPrevented,false)
    assert.equal(slider.value,'70',JSON.stringify(mod))
    await peerKey(first,'2',mod)
    assert.equal(first.getAttribute('aria-checked'),'true',JSON.stringify(mod))
  }
  assert.deepEqual(h.writes,[])
  await peerKey(slider,'ArrowRight')
  assert.equal(slider.value,'90')
  await peerKey(first,'2')
  assert.equal(panel.querySelector('[data-peer-choice="1"]').getAttribute('aria-checked'),'true')
})

for(const cas of [true,false]){
  test('a peer retains unsaved edits for copying after '+(cas?'a closed write':'a missing row'),async t=>{
    const h=await harness(t,'foreign')
    const panel=h.shadow.querySelector('[data-testid="shared-answer"]')
    const slider=panel.querySelector('input[type="range"]')
    await focusField(slider)
    let bubbled=false
    h.shadow.addEventListener('keydown',()=>{bubbled=true})
    await act(async()=>{
      slider.dispatchEvent(Object.assign(new window.Event('keydown',{bubbles:true,cancelable:true}),{key:'ArrowRight'}))
    })
    assert.equal(bubbled,false)
    assert.equal(slider.value,'90')
    h.closeRow()
    if(cas)await act(async()=>[...panel.querySelectorAll('button')].find(b=>b.textContent==='保存草稿').click())
    await h.poll()
    assert.equal(h.shadow.querySelector('[data-testid="shared-answer"]'),null)
    const alert=h.shadow.querySelector('section[aria-label="跨端草稿"] [role="alert"]')
    assert.match(alert.textContent,/90%/u)
    await act(async()=>alert.querySelector('button').click())
    assert.equal(h.shadow.querySelector('section[aria-label="跨端草稿"]'),null)
    assert.deepEqual(h.writes,[])
  })
}

test('a remote draft restores into native controls and is only claimed when the learner submits',async t=>{
  const h=await harness(t)
  await h.openCard()
  assert.deepEqual(h.read().picks,['A'])
  assert.equal(h.read().confidence,70)
  assert.equal(h.shadow.querySelector('#lh-answer').defaultValue,answer.thinking)
  assert.deepEqual(h.writes,[])
  assert.equal(h.prompts.length,0)
  const prompt=h.pause('甲','prompt')
  await act(async()=>{submit(h.shadow);submit(h.shadow)})
  assert.deepEqual(h.writes,['claim'])
  assert.equal(h.prompts.length,1)
  assert.equal(h.prompts[0].content[0].text,expected)
  await act(async()=>prompt.resolve(sent))
  assert.ok(h.read())
  await h.show(quiz,learner(3,expected))
  assert.equal(h.read(),null)
})

test('a shared queue handoff claims once, submits exactly the synced revision and waits for the journal',async t=>{
  const h=await harness(t,'queued')
  const prompt=h.pause('甲','prompt')
  await h.openCard()
  await h.poll()
  assert.deepEqual(h.writes,['claim'])
  assert.equal(h.prompts.length,1)
  assert.equal(h.prompts[0].content[0].text,expected)
  await act(async()=>prompt.resolve(sent))
  assert.ok(h.read())
  await h.show(quiz,learner(3,expected),teacher(4,'### 批改 · 正确'))
  assert.equal(h.read(),null)
  assert.equal(h.prompts.length,1)
})

test('a local answer changed during the shared claim cannot submit the first revision',async t=>{
  const h=await harness(t)
  await h.openCard()
  const before=h.read()
  const gate=h.hold()
  await act(async()=>{submit(h.shadow)})
  assert.equal(h.claims.length,1)
  const later={...before,revision:'other-window',picks:['B']}
  h.localStorage.setItem(key,JSON.stringify(later))
  await act(async()=>gate.resolve())
  assert.deepEqual(h.writes,['claim','release'])
  assert.equal(h.prompts.length,0)
  assert.deepEqual(h.read(),later)
})

test('a peer submission removes the clean local copy without a second model call',async t=>{
  const h=await harness(t)
  await h.openCard()
  assert.ok(h.read())
  await h.show(quiz,learner(3,expected.replace('A. 5','B. 4')))
  assert.equal(h.read(),null)
  assert.equal(h.prompts.length,0)
})

for(const refused of [true,false]){
  test('a '+(refused?'definitive refusal releases':'lost acknowledgement retains')+' the shared submission claim',async t=>{
    const h=await harness(t)
    await h.openCard()
    const prompt=h.pause('甲','prompt')
    await act(async()=>{submit(h.shadow)})
    await act(async()=>{
      if(refused)prompt.resolve({ok:true,value:{accepted:false}})
      else prompt.reject(Error('connection lost'))
    })
    assert.deepEqual(h.writes,refused?['claim','release']:['claim'])
    assert.deepEqual(h.read().picks,['A'])
    assert.equal(h.shadow.querySelector('.quiz button[type=submit]').disabled,!refused)
  })
}

test('skipping an unanswered native question uses the same exclusive claim',async t=>{
  const h=await harness(t,'empty')
  await h.openCard()
  const prompt=h.pause('甲','prompt')
  const click=name=>act(async()=>[...h.shadow.querySelectorAll('.quiz button')].find(b=>b.textContent===name).click())
  await click('跳过本题')
  await click('确认跳过')
  assert.deepEqual(h.writes,['claim'])
  assert.equal(h.claims[0].base,null)
  assert.equal(h.claims[0].value.text,'')
  assert.equal(h.prompts.length,1)
  assert.match(h.prompts[0].content[0].text,/^【跳过 #2】/u)
  await act(async()=>prompt.resolve(sent))
})

test('a Main draft can be opened, queued and recalled without creating an unrelated plugin question',async t=>{
  const h=await harness(t,'foreign')
  const panel=h.shadow.querySelector('[data-testid="shared-answer"]')
  assert.ok(panel)
  assert.ok(panel.closest('.dock'))
  assert.ok(panel.hasAttribute('open'))
  assert.equal(h.shadow.querySelector('form.chat'),null)
  assert.equal(panel.querySelector('[role=radio][aria-checked=true]').getAttribute('aria-label'),'5')
  assert.equal(panel.querySelector('textarea').defaultValue,'两组相加')
  await act(async()=>panel.querySelector('summary').click())
  assert.ok(h.shadow.querySelector('form.chat'))
  await h.poll()
  assert.equal(panel.hasAttribute('open'),false)
  await act(async()=>panel.querySelector('summary').click())
  assert.ok(panel.hasAttribute('open'))
  assert.match(panel.querySelector('summary').textContent,/Main/u)
  const click=name=>act(async()=>[...panel.querySelectorAll('button')].find(b=>b.textContent===name).click())
  await click('交卷到原课堂')
  assert.deepEqual(h.writes,[])
  await click('确认交卷')
  assert.deepEqual(h.writes,['queue'])
  await click('撤回交卷')
  assert.deepEqual(h.writes,['queue','cancel'])
  assert.equal(h.prompts.length,0)
  assert.equal(h.read(),null)
})

test('remote selection stays in the dock when the learner switches to chat or types in Chinese',async t=>{
  const h=await harness(t,'foreign')
  const peer=h.shadow.querySelector('.dock [data-testid="shared-answer"]')
  const field=peer.querySelector('textarea')
  await focusField(field)
  const choice=peer.querySelectorAll('[role=radio]')[1]
  await act(async()=>choice.click())
  assert.equal(choice.getAttribute('aria-checked'),'true')
  for(const guard of [{isComposing:true},{shiftKey:true},{repeat:true},{keyCode:229}]){
    await act(async()=>field.dispatchEvent(Object.assign(new window.Event('keydown',{bubbles:true,cancelable:true}),{key:'Enter',...guard})))
    assert.equal(peer.querySelector('.peer-confirm'),null)
  }
  await act(async()=>field.dispatchEvent(Object.assign(new window.Event('keydown',{bubbles:true,cancelable:true}),{key:'Enter'})))
  assert.ok(peer.querySelector('.peer-confirm'))
  assert.deepEqual(h.writes,[])
  await act(async()=>peer.querySelector('summary').click())
  assert.equal(peer.querySelector('.peer-confirm'),null)
  assert.ok(h.shadow.querySelector('form.chat'))
  await act(async()=>peer.querySelector('summary').click())
  assert.equal(choice.getAttribute('aria-checked'),'true')
  assert.equal(field.defaultValue,'两组相加')
})
