import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {courseFromText} from '../src/lesson.js'
import {fixture} from './studio-fixture.mjs'

const event=name=>new window.Event(name,{bubbles:true,cancelable:true})
const click=node=>act(async()=>{assert.ok(node&&!node.disabled);node.click()})
const byName=(root,name)=>[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===name)
const form=host=>host.shadow.querySelector('form.chat')
const input=host=>form(host).querySelector('textarea')
const submit=host=>act(async()=>{form(host).dispatchEvent(event('submit'))})
const accept=gate=>act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
const chatKey=JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','甲','chat'])
const learner=(seq,content)=>({event:{seq,type:'user/message',data:{source:{kind:'user'},content}}})
const teacher=(seq,content)=>({event:{seq,type:'assistant/message',data:{message:{content}}}})
const opening=(course,directory)=>'/learnharness 续学\n课程名：'+JSON.stringify(course)+
  '\n课程目录：'+JSON.stringify(directory)+'\n本次主题：""'

async function blank(app,host,id){
  const initial=opening('甲','DSHLearn/甲')
  const store=value=>({getSnapshot:()=>value,subscribe:()=>()=>{}})
  const description='学习课堂'
  const ctx={
    workspaces:{list:store(app.spaces)},sessions:{list:store({byId:{}})},
    remote:{skills:{list:async()=>({ok:true,value:{skills:[{name:'learnharness',description,modelInvocable:true}]}})}},
  }
  await act(async()=>app.bindings.get(id).eventSource.publish({entries:[]}))
  await act(async()=>host.view.show({ctx,workspace:app.spaces.items[0],sessionId:id,initial,
    action:'续学',topic:'',description,meta:courseFromText(initial),models:app.models}))
}

test('two blank DSH sessions with the same opening draft cannot dispatch it concurrently',async t=>{
  const held=new Set(),requests=[]
  const locks={async request(key,options,run){
    requests.push({key,ifAvailable:options.ifAvailable})
    if(held.has(key))return run(null)
    held.add(key)
    try{return await run({name:key})}finally{held.delete(key)}
  }}
  const app=await fixture(t,{locks})
  const other=await app.open('乙')
  await blank(app,app,'甲')
  await act(async()=>{input(app).value='只出一道题';input(app).dispatchEvent(event('input'))})
  await blank(app,other,'乙')
  assert.equal(input(other).value||input(other).defaultValue,'只出一道题')
  const gate=app.pause('甲','prompt')
  await submit(app)
  assert.equal(held.size,1)
  assert.ok(input(app).getAttributeNames().some(name=>name.toLowerCase()==='readonly'))
  await submit(other)
  assert.equal(requests.length,2)
  assert.equal(requests[0].key,requests[1].key)
  assert.ok(requests.every(r=>r.ifAvailable))
  assert.match(other.shadow.querySelector('[role=alert]').textContent,/另一窗口/)
  assert.deepEqual(app.prompts.map(p=>p.id),['甲'])
  assert.equal(courseFromText(app.prompts[0].content[0].text).topic,'只出一道题')
  await accept(gate)
  assert.equal(held.size,0)
  // A stale editor must notice the retired ticket even after the lock releases.
  await submit(other)
  assert.equal(app.prompts.length,1)
  assert.ok(other.shadow.querySelector('.draft-review'))
})

// Let the ordinary post-ACK grace period elapse deterministically. DSH may
// publish the user's message before reporting that the model started.
async function practice(t,{graded=true}={}){
  const pending=new Set()
  const timers={
    setTimeout(fn,ms,...args){
      if(ms!==1200)return setTimeout(fn,ms,...args)
      pending.add(fn)
      return fn
    },
    clearTimeout(id){if(!pending.delete(id))clearTimeout(id)},
  }
  const connection={isLoopback:true,rpc:{call:async()=>({ok:true,value:{kind:'practice',rows:[],mastery:[],passed:[]}})}}
  const app=await fixture(t,{connection,timers})
  const journal=app.bindings.get('甲').eventSource
  const add=(...rows)=>act(async()=>journal.publish({entries:[...journal.getSnapshot().entries,...rows]}))
  await add(teacher(2,'### 练习题 · 简答\n1+1？'),learner(3,'【作答 #2】\n把握度：50%\n思路：2'))
  if(graded)await add(teacher(4,'### 批改 · 正确\n1+1=2。'))
  const el=input(app)
  // LinkeDOM needs a focus notification for React's legacy input adapter.
  el.attachEvent=el.detachEvent=()=>{}
  await act(async()=>{el.dispatchEvent(event('focusin'))})
  const enter=()=>act(async()=>{el.dispatchEvent(Object.assign(event('keydown'),{key:'Enter'}))})
  const expire=()=>act(async()=>{for(const fn of [...pending]){pending.delete(fn);fn()}})
  return {...app,add,enter,expire}
}

test('practice empty Enter checks another window’s draft before requesting the next exercise',async t=>{
  const app=await practice(t)
  assert.ok(byName(form(app),'下一题'))
  const raw=JSON.stringify({thought:'另一窗口的新问题',revision:'other'})
  app.localStorage.setItem(chatKey,raw)
  await app.enter()
  assert.equal(app.prompts.length,0)
  assert.equal(app.localStorage.getItem(chatKey),raw)
  const conflict=app.shadow.querySelector('.draft-review')
  assert.ok(conflict)
  await click(byName(conflict,'载入另一窗口草稿'))
  assert.equal(input(app).value,'另一窗口的新问题')
  assert.ok(byName(form(app),'发送'))
})

test('empty Enter cannot repeat an accepted next request before or after the learner row arrives',async t=>{
  const app=await practice(t)
  const gate=app.pause('甲','prompt')
  await app.enter()
  const request=app.prompts[0].content[0].text
  assert.match(request,/一道随堂题/)
  await accept(gate)
  await app.expire()
  await app.enter()
  assert.equal(app.prompts.length,1)
  await app.add(learner(5,request))
  await app.enter()
  assert.equal(app.prompts.length,1)
  await app.add(teacher(6,'### 练习题 · 简答\n2+2？'))
  assert.match(app.shadow.querySelector('[data-testid="question-dock"]').textContent,/2\+2/)
})

test('a supplement awaiting the teacher stays single-dispatch across the chat and history views',async t=>{
  const app=await practice(t,{graded:false})
  const gate=app.pause('甲','prompt')
  await click(byName(app.shadow,'补充批改'))
  const request=app.prompts[0].content[0].text
  assert.match(request,/^【补充批改 #2】/)
  await accept(gate)
  await app.expire()
  const again=async()=>{
    const button=byName(app.shadow,'补充批改')
    if(button&&!button.disabled)await click(button)
    assert.equal(app.prompts.length,1)
  }
  await again()
  await app.add(learner(4,request))
  await again()
  await click(app.shadow.querySelector('button[aria-label="学习记录"]'))
  assert.ok(app.shadow.querySelector('.ledger .record'))
  await again()
  await app.add(teacher(5,'### 批改 · 正确\n计算无误。'))
  assert.equal(app.shadow.querySelector('.ledger .record [data-grade]').textContent,'正确')
  assert.equal(byName(app.shadow,'补充批改'),undefined)
})

for(const location of ['sidebar','library']){
  test(location+' keeps the active draft when the clicked lesson binding changes during its read',async t=>{
    const app=await fixture(t)
    await act(async()=>{input(app).value='甲课草稿';input(app).dispatchEvent(event('input'))})
    const raw=app.localStorage.getItem(chatKey)
    assert.equal(JSON.parse(raw).thought,'甲课草稿')
    app.localStorage.setItem(JSON.stringify(['learnharness-v1','ws','C:/Synthetic','乙']),
      JSON.stringify({course:'乙',directory:'DSHLearn/乙'}))
    const gate=app.pause('乙')
    if(location==='library'){
      await click(byName(app.shadow.querySelector('aside nav'),'全局课程'))
      const item=app.shadow.querySelector('.library ul[aria-label="最近上课"] button[title="DSHLearn/乙"]')
      await click(item)
    }else await app.click('乙')
    assert.ok(gate.signal)
    // Library has the exact directory. Sidebar can have only a cold
    // course name; it still must not follow a new name on that ID.
    const name=location==='library'?'乙':'丙'
    await act(async()=>app.bindings.get('乙').eventSource.publish({entries:[learner(1,opening(name,'新目录/'+name))]}))
    await act(async()=>gate.resolve())
    assert.equal(app.view.id,'甲')
    assert.equal(app.title(),'甲')
    assert.match(app.shadow.querySelector('[role=alert]').textContent,/目录|核对|变更/)
    assert.deepEqual(app.opened,[])
    assert.deepEqual(app.retained.map(r=>r.id),['甲'])
    assert.equal(app.localStorage.getItem(chatKey),raw)
    assert.equal(app.prompts.length,0)
  })
}
