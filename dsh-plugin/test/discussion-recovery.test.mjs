import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {fixture} from './studio-fixture.mjs'

const key=JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','甲',2])
const quiz='### 随堂题 · 多选\n哪些是偶数？\nA. 2\nB. 3\nC. 4'
const thought='我按末位数字判断。',question='为什么 2 是偶数？'
const click=el=>act(async()=>el.click())

async function classroom(t){
  let deadline,active
  const app=await fixture(t,{timers:{
    setTimeout(fn,ms,...args){
      if(ms!==30000)return setTimeout(fn,ms,...args)
      deadline=fn
      return fn
    },
    clearTimeout(handle){if(handle===deadline)deadline=undefined;else clearTimeout(handle)},
  }})
  // LinkeDOM has no viewport or native focus traversal. Model the two
  // behaviors the actual shadow-root component uses, including inert.
  const doc=app.shadow.ownerDocument,win=doc.defaultView
  const listeners=new Set()
  const media={matches:true,addEventListener:(_,fn)=>listeners.add(fn),removeEventListener:(_,fn)=>listeners.delete(fn)}
  const prior=Object.getOwnPropertyDescriptor(win,'matchMedia')
  Object.defineProperty(win,'matchMedia',{configurable:true,value:()=>media})
  t.after(()=>prior?Object.defineProperty(win,'matchMedia',prior):Reflect.deleteProperty(win,'matchMedia'))
  const create=doc.createElement.bind(doc)
  doc.createElement=(...args)=>{
    const el=create(...args)
    el.focus=()=>{if(!el.disabled&&!el.closest('[inert]'))active=el}
    return el
  }
  Object.defineProperty(app.shadow,'activeElement',{get:()=>active})
  const find=selector=>app.shadow.querySelector(selector)
  const {session,eventSource}=app.bindings.get('甲')
  const teacher={event:{seq:2,type:'assistant/message',data:{message:{content:quiz}}}}
  app.localStorage.setItem(key,JSON.stringify({thought,question,confidence:70}))
  await act(async()=>eventSource.publish({entries:[...eventSource.getSnapshot().entries,teacher]}))
  for(const i of [0,2])await click(find('[data-kbdrow="'+i+'"]'))
  const raw=app.localStorage.getItem(key)
  const trigger=find('.quiz-actions button[aria-expanded]')
  const field=()=>find('.discussion textarea')
  function checkDraft(){
    assert.equal(app.localStorage.getItem(key),raw)
    assert.equal(find('#lh-answer').defaultValue,thought)
    assert.equal(find('[data-testid=confidence-value]').textContent,'70%')
    assert.deepEqual([...app.shadow.querySelectorAll('.quiz [aria-checked=true]')].map(el=>el.getAttribute('aria-label')),['A 2','C 4'])
    if(field())assert.equal(field().defaultValue,question)
  }
  async function ask(){
    await click(trigger)
    assert.ok(find('.discussion[aria-modal=true]')&&find('.desk[inert]'))
    assert.ok(active===field())
    checkDraft()
  }
  async function escape(){
    const event=Object.assign(new window.Event('keydown',{bubbles:true,cancelable:true}),{key:'Escape'})
    // React DOM loaded before the document. Prime its legacy input adapter.
    Object.assign(field(),{attachEvent(){},detachEvent(){}})
    await act(async()=>{
      field().dispatchEvent(new window.Event('focusin',{bubbles:true}))
      field().dispatchEvent(event)
    })
    assert.ok(event.defaultPrevented)
    assert.equal(find('.discussion, .desk[inert]'),null)
    assert.ok(active===trigger)
    checkDraft()
  }
  async function send(){
    const gate=app.pause('甲','prompt')
    find('.discussion .primary').focus()
    await act(async()=>{find('.discussion form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}))})
    assert.equal(app.prompts.length,1)
    assert.ok(app.prompts[0].content[0].text.endsWith('\n'+question))
    assert.ok(active===field())
    return gate
  }
  function alert(){
    const modal=find('.discussion[aria-modal=true]')
    const area=modal??find('.desk')
    assert.ok(!area.closest('[inert]'))
    const warning=area.querySelector('[role=alert]')
    if(modal&&warning)assert.ok([...modal.querySelectorAll('button')].some(el=>el.textContent==='查看 DSH'&&!el.disabled))
    return warning?.textContent??''
  }
  const resize=matches=>act(async()=>{media.matches=matches;for(const sync of listeners)sync()})
  await ask()
  return {...app,session,find,field,ask,escape,send,alert,checkDraft,resize,focus:()=>active,expire:()=>act(async()=>deadline())}
}

test('a native approval replaces the reply spinner and opens only the original DSH session',async t=>{
  const h=await classroom(t)
  const {eventSource}=h.bindings.get('甲')
  const entries=eventSource.getSnapshot().entries
  const raw=h.localStorage.getItem(key)
  await act(async()=>{
    h.session.publish({running:true})
    eventSource.publish({entries:[...entries,
      {event:{seq:3,type:'turn/start',data:{turn:1}}},
      {event:{seq:4,type:'approval/asked',data:{id:'one',reason:'private detail'}}}]})
  })
  const warning=h.find('.discussion [role=alert]')?.textContent??''
  assert.match(warning,/等待你确认/u)
  assert.doesNotMatch(warning,/private detail/u)
  assert.equal(h.find('.discussion .progress'),null)
  assert.equal(h.find('.discussion .primary'),null)
  h.checkDraft()
  await click([...h.shadow.querySelectorAll('.discussion button')].find(el=>el.textContent==='去 DSH 确认'))
  assert.deepEqual(h.opened,['甲'])
  await act(async()=>{
    h.session.publish({running:false})
    eventSource.publish({entries:[...entries,{event:{seq:5,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}}}]})
  })
  const {shadow}=await h.open('甲')
  await click(shadow.querySelector('.quiz-actions button[aria-expanded]'))
  assert.equal(shadow.querySelector('.discussion [role=alert]'),null)
  assert.equal(shadow.querySelector('.discussion textarea').defaultValue,question)
  assert.equal(shadow.querySelector('#lh-answer').defaultValue,thought)
  assert.equal(h.localStorage.getItem(key),raw)
  assert.equal(h.prompts.length,0)
})

test('a fast failure retires the reply progress before the send receipt arrives',async t=>{
  const h=await classroom(t)
  const gate=await h.send()
  const {eventSource}=h.bindings.get('甲')
  assert.ok(h.find('.discussion .progress'))
  await act(async()=>eventSource.publish({entries:[...eventSource.getSnapshot().entries,
    {event:{seq:3,type:'turn/end',data:{reason:{kind:'failed',error:{message:'timeout'}}}}}]}))
  assert.match(h.alert(),/超时/u)
  assert.ok(!h.find('.discussion .progress'),'timeout must retire reply progress')
  assert.ok(h.find('.discussion .primary').disabled)
  await act(async()=>gate.resolve({ok:true}))
  assert.ok(!h.find('.discussion .progress'),'a late receipt cannot revive progress')
  assert.equal(h.prompts.length,1)
})

test('model advice in a narrow discussion names the way back to the model picker',async t=>{
  const h=await classroom(t)
  const {eventSource}=h.bindings.get('甲')
  for(const message of ['quota','rate limit']){
    await act(async()=>eventSource.publish({entries:[...eventSource.getSnapshot().entries,
      {event:{seq:eventSource.getSnapshot().entries.length+1,type:'turn/end',data:{reason:{kind:'failed',error:{message}}}}}]}))
    assert.match(h.alert(),/继续答题.*课堂底部/u)
  }
  await act(async()=>h.models.store.publish({routable:false,status:'ready'}))
  assert.match(h.alert(),/继续答题.*课堂底部/u)
  await h.resize(false)
  assert.doesNotMatch(h.alert(),/继续答题/u)
  h.checkDraft()
})

test('native timeout and disconnect stay visible in the active discussion and clear on recovery',async t=>{
  const h=await classroom(t)
  const {eventSource}=h.bindings.get('甲')
  const add=event=>act(async()=>eventSource.publish({entries:[...eventSource.getSnapshot().entries,{event}]}))
  await add({seq:3,type:'turn/end',data:{reason:{kind:'failed',error:{message:'Request timeout. private detail'}}}})
  for(const narrow of [true,false,true]){
    await h.resize(narrow)
    assert.match(h.alert(),/超时/u)
    assert.doesNotMatch(h.alert(),/private detail/u)
    assert.equal(h.shadow.querySelectorAll('[role=alert]').length,1)
    h.checkDraft()
  }
  await add({seq:4,type:'turn/end',data:{reason:{kind:'completed'}}})
  assert.equal(h.alert(),'')
  await act(async()=>h.session.publish({openState:'closed'}))
  assert.match(h.alert(),/连接中断/u)
  assert.ok(h.find('.discussion .primary').disabled)
  await act(async()=>h.session.publish({openState:'open'}))
  assert.equal(h.alert(),'')
  assert.ok(!h.find('.discussion .primary').disabled)
  h.checkDraft()
  assert.equal(h.prompts.length,0)
})

for(const timeout of [false,true])test('narrow follow-up exposes '+(timeout?'timeout':'unconfirmed delivery')+' without losing either draft',async t=>{
  const h=await classroom(t)
  const gate=await h.send()
  if(timeout){
    await h.expire()
    assert.ok(h.prompts[0].signal.aborted)
    await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
  }else await act(async()=>gate.resolve({ok:false}))
  const message=timeout?/超时/u:/未能确认/u
  h.checkDraft()
  assert.ok(h.focus()===h.field())
  const narrow=h.alert()
  await h.resize(false)
  assert.equal(h.find('.desk[inert]'),null)
  assert.match(h.alert(),message)
  await h.resize(true)
  const reopened=h.alert()
  await h.escape()
  assert.equal(h.prompts.length,1)
  assert.match(narrow,message)
  assert.match(reopened,message)
})

test('Escape before an unconfirmed follow-up returns focus and keeps a single unsent draft',async t=>{
  const h=await classroom(t)
  const gate=await h.send()
  await h.escape()
  await act(async()=>gate.resolve({ok:false}))
  assert.match(h.alert(),/未能确认/u)
  await h.ask()
  assert.match(h.alert(),/未能确认/u)
  const before=h.localStorage.getItem(key)
  await click([...h.shadow.querySelectorAll('.discussion button')].find(el=>el.textContent==='查看 DSH'))
  assert.deepEqual(h.opened,['甲'])
  const {shadow}=await h.open('甲')
  await click(shadow.querySelector('.quiz-actions button[aria-expanded]'))
  assert.equal(shadow.querySelector('.discussion textarea').defaultValue,question)
  assert.equal(h.localStorage.getItem(key),before)
  assert.equal(h.prompts.length,1)
})

for(const closeFirst of [false,true])test('failed native stop keeps the warning and both drafts '+(closeFirst?'after Escape':'inside the narrow follow-up'),async t=>{
  const h=await classroom(t)
  const gate=Promise.withResolvers()
  let attempts=0
  h.session.cancel=async()=>{attempts++;return gate.promise}
  await act(async()=>h.session.publish({running:true}))
  const stop=h.find('.discussion .stop')
  stop.focus()
  await click(stop)
  if(closeFirst)await h.escape()
  const active=h.focus()
  await act(async()=>gate.resolve({ok:false}))
  assert.ok(active===h.focus())
  assert.equal(attempts,1)
  h.checkDraft()
  const visible=h.alert()
  if(!closeFirst)await h.escape()
  assert.equal(h.prompts.length,0)
  assert.match(h.alert(),/停止/u)
  assert.match(visible,/停止/u)
})

test('a turn ending on focused Stop must not turn it into an enabled follow-up submitter',async t=>{
  const h=await classroom(t)
  await act(async()=>h.session.publish({running:true}))
  const stop=h.find('.discussion .stop')
  stop.focus()
  assert.ok(h.focus()===stop)
  // The teacher finishes while the learner is focused on Stop. A held
  // activation key must not acquire a different action on that DOM node.
  await act(async()=>h.session.publish({running:false}))
  const send=h.find('.discussion .primary')
  assert.ok(send&&!send.disabled)
  assert.ok(stop!==send)
  assert.ok(h.focus()!==send,'focus transferred from Stop to Send')
  assert.ok(h.focus()===h.field())
  h.checkDraft()
  await h.escape()
  assert.equal(h.prompts.length,0)
})

for(const answering of [true,false])test('turn completion retires the Stop control in '+(answering?'the question':'chat'),async t=>{
  const h=answering?await classroom(t):await fixture(t)
  const form=h.shadow.querySelector(answering?'.quiz form':'form.chat')
  if(answering)await h.escape()
  else await act(async()=>{
    const field=form.querySelector('textarea')
    field.value=thought
    field.dispatchEvent(new window.Event('input',{bubbles:true}))
  })
  const {session}=h.bindings.get('甲')
  await act(async()=>session.publish({running:true}))
  const stop=form.querySelector('.stop')
  assert.ok(stop)
  stop.focus()
  await act(async()=>session.publish({running:false}))
  const send=form.querySelector('[type=submit]')
  assert.ok(send&&!send.disabled&&send!==stop)
  assert.equal(form.querySelector('textarea').defaultValue,thought)
  assert.equal(h.prompts.length,0)
})
