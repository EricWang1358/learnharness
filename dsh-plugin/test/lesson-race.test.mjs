import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {courseFromText} from '../src/lesson.js'
import {sharedQuestion} from '../src/sync.js'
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

async function blank(app,host,id,connection){
  const initial=opening('甲','DSHLearn/甲')
  const store=value=>({getSnapshot:()=>value,subscribe:()=>()=>{}})
  const description='学习课堂'
  const ctx={
    connection,workspaces:{list:store(app.spaces)},sessions:{list:store({byId:{}})},
    remote:{skills:{list:async()=>({ok:true,value:{skills:[{name:'learnharness',description,modelInvocable:true}]}})}},
  }
  await act(async()=>app.bindings.get(id).eventSource.publish({entries:[]}))
  // All blank editors in this race belong to 甲. The fixture initially
  // mounts each window with its native id as a temporary course name.
  app.localStorage.setItem(JSON.stringify(['learnharness-v1','ws','C:/Synthetic',id]),
    JSON.stringify({course:'甲',directory:'DSHLearn/甲'}))
  await act(async()=>host.view.show({ctx,workspace:app.spaces.items[0],sessionId:id,initial,
    action:'续学',topic:'',description,meta:courseFromText(initial),models:app.models}))
}

function openingLocks(){
  const held=new Set(),requests=[]
  const locks={async request(key,options,run){
    requests.push({key,ifAvailable:options.ifAvailable})
    if(held.has(key))return run(null)
    held.add(key)
    try{return await run({name:key})}finally{held.delete(key)}
  }}
  return {held,requests,locks}
}

test('two blank DSH sessions with the same opening draft cannot dispatch it concurrently',async t=>{
  const {held,requests,locks}=openingLocks()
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

const openingKey=JSON.stringify(['lh-opening-v1','ws','C:/Synthetic','DSHLearn/甲','续学',''])
const firstThought='这次只练一道加法题'
const editor=host=>input(host).value||input(host).defaultValue||''
async function startOpening(t,{empty=false,legacy=false}={}){
  const {locks,held}=openingLocks()
  const app=await fixture(t,{locks})
  const other=legacy?null:await app.open('乙')
  if(legacy)app.localStorage.setItem(chatKey,JSON.stringify({thought:firstThought}))
  await blank(app,app,'甲')
  if(!legacy&&!empty)await act(async()=>{input(app).value=firstThought;input(app).dispatchEvent(event('input'))})
  if(other)await blank(app,other,'乙')
  const thought=empty?'':firstThought
  assert.equal(editor(app),thought)
  if(other)assert.equal(editor(other),thought)
  const key=legacy?chatKey:openingKey
  const prior=app.localStorage.getItem(key)
  const gate=app.pause('甲','prompt')
  await submit(app)
  assert.equal(app.prompts.length,1)
  const request=app.prompts[0].content[0].text
  assert.equal(courseFromText(request).topic,thought)
  const journal=app.bindings.get('甲').eventSource
  const record=(text=request)=>act(async()=>journal.publish({entries:[learner(1,text)]}))
  const close=()=>act(async()=>app.view.discard())
  const read=()=>app.localStorage.getItem(key)
  return {app,other,gate,held,record,close,prior,read,key,request}
}

for(const order of ['ack-first','journal-first','empty']){
  test('a stale second window cannot start a committed opening again, '+order,async t=>{
    const {app,other,gate,held,record,close}=await startOpening(t,{empty:order==='empty'})
    if(order==='journal-first'){
      await record()
      await close()
      await accept(gate)
    }else{
      await accept(gate)
      await close()
      await record()
    }
    assert.equal(held.size,0)
    // These calls do not overlap. Preventing simultaneous dispatch alone
    // is insufficient when a stale window started out completely blank.
    const duplicate=app.pause('乙','prompt')
    await submit(other)
    await accept(duplicate)
    assert.deepEqual(app.prompts.map(p=>p.id),['甲'])
  })
}

test('a committed v1 opening does not reappear as a chat draft after a late ACK',async t=>{
  const {app,gate,record,close,prior,read}=await startOpening(t,{legacy:true})
  assert.equal(read(),prior)
  await record()
  await close()
  await accept(gate)
  const reopened=await app.open('甲')
  assert.equal(editor(reopened),'')
  assert.equal(read(),null)
  assert.equal(app.prompts.length,1)
})

test('a different first message after cancellation cannot retire the v1 draft',async t=>{
  const {app,gate,record,close,prior,read,request}=await startOpening(t,{legacy:true})
  await record(request.replace(firstThought,'另一窗口改了本次目标'))
  await close()
  await accept(gate)
  await app.open('甲')
  assert.equal(read(),prior)
  assert.equal(app.prompts.length,1)
})

for(const legacy of [false,true]){
  test('opening receipts preserve the exact bytes of a later '+(legacy?'v1':'course')+' edit',async t=>{
    const {app,gate,record,read,key}=await startOpening(t,{legacy})
    const changed=JSON.stringify({thought:firstThought,revision:'newer',format:'多选',formatFor:-1})
    app.localStorage.setItem(key,changed)
    await record()
    await accept(gate)
    assert.equal(read(),changed)
    assert.equal(app.prompts.length,1)
  })
}

test('an explicit refusal leaves an opening editable and allows one deliberate retry',async t=>{
  const {app,gate,read,prior,request,record}=await startOpening(t)
  await act(async()=>gate.resolve({ok:true,value:{accepted:false}}))
  assert.equal(read(),prior)
  assert.equal(editor(app),firstThought)
  const retry=app.pause('甲','prompt')
  await submit(app)
  assert.deepEqual(app.prompts.map(p=>p.content[0].text),[request,request])
  await accept(retry)
  await record()
  assert.equal(read(),null)
})

test('a new blank editor can continue after an older one has sent its first turn',async t=>{
  const {app,gate,record}=await startOpening(t,{empty:true})
  await accept(gate)
  await record()
  const fresh=await app.open('丙')
  await blank(app,fresh,'丙')
  const another=app.pause('丙','prompt')
  await submit(fresh)
  await accept(another)
  assert.deepEqual(app.prompts.map(p=>p.id),['甲','丙'])
})

for(const order of ['ack-first','journal-first','concurrent-chat','refused','new-opening']){
  test('an imported retry as first turn preserves the unsent opening and its format, '+order,async t=>{
    const exercise={channel:'desktop',id:'a'.repeat(64),grade:'incorrect',time:199,question:'选出偶数。',
      multiple:false,options:['一','二'],answer:'一',feedback:'逐项检查。'}
    const connection={isLoopback:true,rpc:{async call(){
      return {ok:true,value:{directory:'DSHLearn/甲',rows:[],mastery:[],passed:[],attempts:[exercise],originals:{}}}
    }}}
    const app=await fixture(t,{connection})
    await blank(app,app,'甲',connection)
    await act(async()=>{input(app).value=firstThought;input(app).dispatchEvent(event('input'))})
    await click(byName(app.shadow,'多选'))
    const saved=app.localStorage.getItem(openingKey)
    await click(app.shadow.querySelector('button[aria-label="错题复测"]'))
    const gate=app.pause('甲','prompt')
    await click(byName(app.shadow,'换题复测'))
    const request=app.prompts[0].content[0].text
    assert.match(courseFromText(request).topic,/跨端复测/u)
    assert.ok(!request.includes(firstThought))
    if(order==='refused'){
      await act(async()=>gate.resolve({ok:true,value:{accepted:false}}))
      assert.equal(app.localStorage.getItem(openingKey),saved)
      assert.equal(app.localStorage.getItem(chatKey),null)
      return
    }
    const changed=JSON.stringify({thought:'另一窗口的新草稿',revision:'newer'})
    if(order==='concurrent-chat')app.localStorage.setItem(chatKey,changed)
    if(order==='new-opening')app.localStorage.setItem(openingKey,changed)
    const record=()=>act(async()=>app.bindings.get('甲').eventSource.publish({entries:[learner(1,request)]}))
    if(order==='journal-first')await record()
    await accept(gate)
    if(order!=='journal-first')await record()
    if(order==='concurrent-chat'||order==='new-opening'){
      assert.equal(app.localStorage.getItem(openingKey),order==='new-opening'?changed:saved)
      assert.equal(app.localStorage.getItem(chatKey),order==='new-opening'?null:changed)
      return
    }
    assert.equal(app.localStorage.getItem(openingKey),null)
    assert.equal(app.localStorage.getItem(chatKey),saved)
    assert.equal(editor(app),firstThought)
    await act(async()=>app.view.discard())
    const again=await app.open('甲')
    assert.equal(editor(again),firstThought)
    assert.equal(byName(again.shadow,'多选').getAttribute('aria-pressed'),'true')
    assert.equal(app.prompts.length,1)
  })
}

for(const mode of ['recover','newer-chat','unreadable-chat','new-conversation','newer-window','different-directory']){
  test('recover an older unsent opening behind a completed shared retry, '+mode,async t=>{
    const app=await fixture(t)
    await act(async()=>app.view.discard())
    const topic=sharedQuestion('b'.repeat(64))
    const original=opening('甲','DSHLearn/甲').replace('本次主题：""','本次主题：'+JSON.stringify(topic))
    const entries=[learner(1,original),teacher(2,'### 复测题 · 简答\n三加五？'),
      learner(3,'【作答 #2】\n把握度：90%\n思路：八'),teacher(4,'### 批改 · 正确')]
    if(mode==='new-conversation')entries.push(learner(5,'请继续讲下一课'),teacher(6,'好的。'))
    const key=mode==='different-directory'?openingKey.replace('DSHLearn/','其他/'):openingKey
    const raw=JSON.stringify({thought:firstThought,format:'多选',formatFor:-1,revision:'v1'})
    const newer=JSON.stringify({thought:'另一条新消息',revision:'v2'})
    app.localStorage.setItem(key,raw)
    if(mode==='newer-chat')app.localStorage.setItem(chatKey,newer)
    if(mode==='unreadable-chat')app.localStorage.setItem(chatKey,'{')
    await act(async()=>app.bindings.get('甲').eventSource.publish({entries}))
    const reopened=await app.open('甲')
    assert.equal(app.prompts.length,0)
    assert.equal(app.localStorage.getItem(key),raw,'opening must not write')
    if(mode==='recover'||mode==='newer-window'){
      assert.equal(editor(reopened),firstThought)
      assert.equal(byName(reopened.shadow,'多选').getAttribute('aria-pressed'),'true')
      assert.equal(app.localStorage.getItem(chatKey),null)
      if(mode==='newer-window')app.localStorage.setItem(chatKey,newer)
      const gate=app.pause('甲','prompt')
      await submit(reopened)
      await accept(gate)
      if(mode==='recover'){
        assert.equal(app.prompts.length,1)
        assert.ok(app.prompts[0].content[0].text.includes(firstThought))
        assert.equal(app.localStorage.getItem(key),null)
      }else{
        assert.equal(app.prompts.length,0)
        assert.equal(app.localStorage.getItem(key),raw)
        assert.equal(app.localStorage.getItem(chatKey),newer)
      }
    }else{
      assert.equal(editor(reopened),mode==='newer-chat'?'另一条新消息':'')
      if(mode==='unreadable-chat')assert.equal(app.localStorage.getItem(chatKey),'{')
    }
  })
}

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
