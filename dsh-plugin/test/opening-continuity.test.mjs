import test from 'node:test'
import assert from 'node:assert/strict'
import {act} from 'react'
import {courseFromText} from '../src/lesson.js'
import {startClass} from '../src/session.js'
import {fixture} from './studio-fixture.mjs'

// The window fixture opens 乙 before it replays a blank journal. Keep
// that binding here. session-rebound covers reuse by a different course.
const directory='DSHLearn/乙'
const thought='先讲一下左极限'
const request=(topic,intent='续学',path=directory)=>
  '/learnharness '+intent+'\n课程名："乙"\n课程目录：'+JSON.stringify(path)+'\n本次主题：'+JSON.stringify(topic)
const opening=(intent='续学',topic='')=>JSON.stringify(['lh-opening-v1','ws','C:/Synthetic',directory,intent,topic])
const event=type=>new window.Event(type,{bubbles:true,cancelable:true})
const field=host=>host.shadow.querySelector('form.chat textarea')
const editor=host=>field(host).value||field(host).defaultValue||''
const type=(host,text)=>act(async()=>{field(host).value=text;field(host).dispatchEvent(event('input'))})
const submit=host=>act(async()=>{
  const form=host.shadow.querySelector('form.chat')
  if(!form.querySelector('button[type=submit]').disabled)form.dispatchEvent(event('submit'))
})
const ack=gate=>act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
const close=host=>act(async()=>host.view.discard())
const record=(app,content=app.prompts[0].content[0].text)=>act(async()=>
  app.bindings.get('乙').eventSource.publish({entries:[
    {event:{seq:1,type:'user/message',data:{source:{kind:'user'},content}}},
  ]}))

// The shipped windows share a browser store and a lock manager. Run the
// launcher's real startClass against the same store and two blank native IDs.
async function launcher(t,{synced=true,connection}={}){
  const held=new Set()
  const locks={async request(key,options,run){
    assert.equal(options.ifAvailable,true)
    if(held.has(key))return run(null)
    held.add(key)
    try{return await run({name:key})}finally{held.delete(key)}
  }}
  const app=await fixture(t,{locks,connection})
  const first=await app.open('乙')
  const browser=window
  const previous=Object.getOwnPropertyDescriptor(browser,'localStorage')
  Object.defineProperty(browser,'localStorage',{value:app.localStorage,configurable:true})
  t.after(()=>{
    if(previous)Object.defineProperty(browser,'localStorage',previous)
    else Reflect.deleteProperty(browser,'localStorage')
  })
  const store=value=>({getSnapshot:()=>value,subscribe:()=>()=>{}})
  const description='学习课堂'
  const ids=['乙','丙']
  const ctx={
    connection,workspaces:{list:store(app.spaces)},
    sessions:{list:store({byId:{}}),async create(){return ids.shift()},
      async using(id,options,run){return run({binding:app.bindings.get(id)})}},
    modelDirectories:{directoryFor:()=>app.models},
    remote:{skills:{list:async()=>({ok:true,value:{skills:[{name:'learnharness',description,modelInvocable:true}]}})}},
  }
  await act(async()=>{
    for(const id of ids)app.bindings.get(id).eventSource.publish({entries:[]})
  })
  const start=(host,topic='',intent='续学')=>act(async()=>startClass(
    ctx,{reserve:()=>host.view},app.spaces.items[0],request(topic,intent),
    new AbortController().signal,()=>{},{checkWorkspace(){},description,synced}))
  return {app,first,start,held}
}

for(const [topic,other] of [['',''],['左极限','左极限'],['左极限','右极限']]){
  test('two untouched editors respect the selected opening topics '+JSON.stringify([topic,other]),async t=>{
    const {app,first,start,held}=await launcher(t)
    await start(first,topic)
    await start(app,other)
    assert.equal(app.prompts.length,0)
    const gate=app.pause('乙','prompt')
    await submit(first)
    await ack(gate)
    await record(app)
    assert.equal(held.size,0)
    const second=app.pause('丙','prompt')
    await submit(app)
    await ack(second)
    const sent=app.prompts.map(p=>[p.id,courseFromText(p.content[0].text).topic])
    assert.deepEqual(sent,topic===other?[['乙',topic]]:[['乙',topic],['丙',other]])
  })
}

for(const order of ['journal-close-ack','close-journal-ack','close-ack-journal']){
  test('a detached opening needs both its ACK and original journal, '+order,async t=>{
    const {app,first,start,held}=await launcher(t)
    await start(first)
    await type(first,thought)
    await start(app)
    assert.equal(editor(app),thought)
    const prior=app.localStorage.getItem(opening())
    const gate=app.pause('乙','prompt')
    await submit(first)
    assert.equal(courseFromText(app.prompts[0].content[0].text).topic,thought)
    const steps={journal:()=>record(app),close:()=>close(first),ack:()=>ack(gate)}
    const actions=order.split('-')
    for(const action of actions){
      await steps[action]()
      if(action!==actions.at(-1))assert.equal(app.localStorage.getItem(opening()),prior)
    }
    assert.equal(held.size,0)
    const second=app.pause('丙','prompt')
    await submit(app)
    await ack(second)
    assert.deepEqual(app.prompts.map(p=>p.id),['乙'])
    assert.equal(app.localStorage.getItem(opening()),null)
  })
}

for(const change of ['different first message','newer revision','archived session']){
  test('detached ACK followed by '+change+' preserves the exact opening bytes',async t=>{
    const {app,first,start}=await launcher(t)
    await start(first)
    await type(first,thought)
    const key=opening()
    const prior=app.localStorage.getItem(key)
    const gate=app.pause('乙','prompt')
    await submit(first)
    await close(first)
    await ack(gate)
    assert.equal(app.localStorage.getItem(key),prior)
    if(change==='archived session')app.spaces.archivedSessionIds.push('乙')
    if(change==='newer revision')app.localStorage.setItem(key,JSON.stringify({thought,revision:'newer'}))
    const expected=app.localStorage.getItem(key)
    const sent=app.prompts[0].content[0].text
    await record(app,change==='different first message'?sent.replace(thought,'改学右极限'):sent)
    assert.equal(app.localStorage.getItem(key),expected)
    assert.equal(app.prompts.length,1)
  })
}

test('a shared retry with no ordinary opening draft cannot be launched twice from stale editors',async t=>{
  const exercise={channel:'desktop',id:'a'.repeat(64),grade:'incorrect',time:199,question:'选出偶数。',
    multiple:false,options:['一','二'],answer:'一',feedback:'逐项检查。'}
  const connection={isLoopback:true,rpc:{async call(){
    return {ok:true,value:{directory,rows:[],mastery:[],passed:[],attempts:[exercise],originals:{}}}
  }}}
  const {app,first,start,held}=await launcher(t,{connection})
  for(const host of [first,app]){
    await start(host)
    await act(async()=>host.shadow.querySelector('button[aria-label="错题复测"]').click())
  }
  assert.equal(app.localStorage.getItem(opening()),null)
  for(const host of [first,app]){
    const retry=[...host.shadow.querySelectorAll('button')].find(b=>b.textContent.trim()==='换题复测')
    assert.ok(retry)
    const gate=app.pause(host.view.id,'prompt')
    if(!retry.disabled)await act(async()=>retry.click())
    await ack(gate)
    if(host===first)await record(app)
    assert.equal(held.size,0)
  }
  assert.ok(courseFromText(app.prompts[0].content[0].text).topic.startsWith('【跨端复测 #'+exercise.id+'】'))
  assert.deepEqual(app.prompts.map(p=>p.id),['乙'])
})

test('model recovery restores an opening retained in memory after a failed browser write',async t=>{
  const {app,first,start}=await launcher(t,{synced:false})
  await act(async()=>app.models.store.publish({routable:false}))
  await start(first,'','开课')
  const key=opening('开课')
  const write=app.localStorage.setItem
  app.localStorage.setItem=(name,value)=>{
    if(name===key)throw Error('QuotaExceededError')
    write(name,value)
  }
  try{await type(first,thought)}finally{app.localStorage.setItem=write}
  assert.equal(editor(first),thought)
  assert.equal(app.localStorage.getItem(key),null)
  await close(first)
  await act(async()=>app.models.store.publish({routable:true}))
  app.pause('丙','prompt').resolve({ok:true,value:{accepted:true}})
  await start(app,'','开课')
  assert.equal(app.prompts.length,0)
  assert.equal(editor(app),thought)
})

// A user can also write directly into the underlying DSH session. The
// first real user event owns the binding even when it has no visible text.
for(const [label,content,valid] of [
  ['plain text','在原会话中先发的普通消息',false],
  ['an image only',[{type:'image'}],false],
  ['a different directory',request('右极限','续学','其他目录/乙'),false],
  ['a new topic in the same directory',request('右极限'),true],
]){
  test('a blank session receives '+label+' before the opening is submitted',async t=>{
    const {app,first,start}=await launcher(t)
    const key=JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','乙','chat'])
    const prior=JSON.stringify({thought,revision:'v1'})
    app.localStorage.setItem(key,prior)
    await start(first,'左极限')
    assert.equal(editor(first),thought)
    await record(app,content)
    assert.equal(app.localStorage.getItem(key),prior)
    assert.equal(app.prompts.length,0)
    const form=first.shadow.querySelector('form.chat')
    if(form){
      const gate=app.pause('乙','prompt')
      await submit(first)
      await ack(gate)
    }
    if(valid){
      assert.deepEqual(app.prompts.map(p=>[p.id,p.content[0].text]),[['乙',thought]])
      assert.equal(app.localStorage.getItem(key),null)
    }else{
      assert.equal(app.prompts.length,0)
      assert.equal(app.localStorage.getItem(key),prior)
      assert.equal(form,null)
      assert.ok(first.shadow.querySelector('[role=alert]'))
    }
  })
}
