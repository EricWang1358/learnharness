import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {awaitingLessonAction} from '../src/lesson-receipt.js'
import {classroomStatus,hasPendingSubmission} from '../src/lesson.js'
import {sharedQuestion} from '../src/sync.js'
import {fixture} from './studio-fixture.mjs'

const quiz='### 随堂题 · 单选\n2+2？\nA. 4\nB. 3'
const essay='### 随堂题 · 简答\n解释计算过程。'
const miss='### 批改 · 需复习\n请检查计算。'
const pass='### 批改 · 正确\n计算无误。'
const teacher=(seq,content)=>({event:{seq,type:'assistant/message',data:{message:{content}}}})
const learner=(seq,content)=>({event:{seq,type:'user/message',data:{source:{kind:'user'},content}}})
const end=seq=>({event:{seq,type:'turn/end',data:{reason:{kind:'cancelled'}}}})
const key=id=>JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','甲',id])
const byName=(app,name)=>[...app.shadow.querySelectorAll('button')].find(b=>b.textContent===name)
const click=button=>act(async()=>{assert.ok(button&&!button.disabled);button.click()})
const add=(app,...rows)=>act(async()=>{
  const journal=app.bindings.get('甲').eventSource
  journal.publish({entries:[...journal.getSnapshot().entries,...rows]})
})
const settle=(gate,accepted=true)=>act(async()=>gate.resolve({ok:true,value:{accepted}}))
const review=app=>click(app.shadow.querySelector('button[aria-label="错题复测"]'))
const submit=app=>act(async()=>{
  app.shadow.querySelector('.quiz form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}))
})
const locked=app=>app.shadow.querySelector('.quiz [type=submit]').disabled
const pick=(app,index)=>click(app.shadow.querySelector('.quiz [data-kbdrow="'+index+'"]'))
const sent=app=>app.prompts.at(-1).content[0].text

test('a 0.4.1 inbox blocks duplicate answer sends until every queue is clear',async t=>{
  const app=await fixture(t)
  const session=app.bindings.get('甲').session
  const change=inbox=>act(async()=>session.publish({pendingSubmissions:undefined,inbox}))
  const idle={hasUnsettled:false,queue:[],admitting:[],steering:[]}
  await change(idle)
  await add(app,teacher(2,quiz))
  await pick(app,0)
  assert.equal(locked(app),false)
  for(const pending of [{hasUnsettled:true},{queue:[{}]},{admitting:[{}]},{steering:[{}]}]){
    await change({...idle,...pending})
    assert.ok(locked(app))
    await submit(app)
    assert.equal(app.prompts.length,0)
    assert.deepEqual(classroomStatus([],{...session.getSnapshot(),lastAgentError:'timeout'}),{})
  }
  assert.ok(hasPendingSubmission({pendingSubmissions:[{}],inbox:idle}))
  await change(idle)
  assert.equal(locked(app),false)
  const gate=app.pause('甲','prompt')
  await submit(app)
  await settle(gate)
  assert.equal(app.prompts.length,1)
})

for(const kind of ['choice','text']){
  test('a late accepted '+kind+' answer remains single-dispatch without a sync host',async t=>{
    const app=await fixture(t)
    app.localStorage.setItem(key(2),JSON.stringify({thought:'两个二相加',confidence:70}))
    await add(app,teacher(2,kind==='choice'?quiz:essay))
    if(kind==='choice')await pick(app,0)
    else await click(byName(app,'保留文字，继续作答'))
    const saved=app.localStorage.getItem(key(2))
    const gate=app.pause('甲','prompt')
    await submit(app)
    assert.match(sent(app),/思路：两个二相加/u)
    await app.click('乙')
    assert.ok(app.prompts[0].signal.aborted)
    if(kind==='choice')await settle(gate)
    await app.click('甲')
    if(kind==='text'){
      assert.ok(locked(app))
      await submit(app)
      assert.equal(app.prompts.length,1)
      await settle(gate)
    }
    assert.ok(locked(app))
    assert.match(app.shadow.querySelector('.quiz [role=status]').textContent,/已接收/u)
    await submit(app)
    assert.equal(app.prompts.length,1)
    assert.equal(app.localStorage.getItem(key(2)),saved)
    await add(app,learner(3,sent(app)),teacher(4,pass))
    assert.equal(app.localStorage.getItem(key(2)),null)
    assert.equal(app.shadow.querySelector('.record [data-grade]').textContent,'正确')
  })
}

test('late acceptance for the committed first question cannot displace the second receipt',async t=>{
  const app=await fixture(t)
  await add(app,teacher(2,quiz))
  await pick(app,0)
  const first=app.pause('甲','prompt')
  await submit(app)
  await app.click('乙')
  await add(app,learner(3,sent(app)),teacher(4,pass+'\n'+quiz))
  await app.click('甲')
  await pick(app,1)
  const second=app.pause('甲','prompt')
  await submit(app)
  await settle(second)
  await settle(first)
  await app.click('乙')
  await app.click('甲')
  assert.equal(app.localStorage.getItem(key(2)),null)
  assert.deepEqual(JSON.parse(app.localStorage.getItem(key(4))).picks,['B'])
  assert.ok(locked(app))
  await submit(app)
  assert.equal(app.prompts.length,2)
})

test('a superseded acceptance cannot lock a newer revision after a refused retry',async t=>{
  const app=await fixture(t)
  await add(app,teacher(2,quiz))
  await pick(app,0)
  const first=app.pause('甲','prompt')
  await submit(app)
  await app.click('乙')
  await app.click('甲')
  await pick(app,1)
  await submit(app)
  assert.equal(app.prompts.length,1)
  await add(app,end(3))
  const second=app.pause('甲','prompt')
  await submit(app)
  await settle(second,false)
  await settle(first)
  assert.equal(locked(app),false)
  assert.deepEqual(JSON.parse(app.localStorage.getItem(key(2))).picks,['B'])
  const retry=app.pause('甲','prompt')
  await submit(app)
  assert.match(sent(app),/选择：B\. 3/u)
  await settle(retry)
})

test('a committed answer followed by turn end stays eligible for grading only',async t=>{
  const app=await fixture(t)
  await add(app,teacher(2,quiz))
  await pick(app,0)
  const gate=app.pause('甲','prompt')
  await submit(app)
  await app.click('乙')
  await add(app,learner(3,sent(app)),end(4))
  await app.click('甲')
  await settle(gate)
  assert.equal(app.localStorage.getItem(key(2)),null)
  assert.equal(app.shadow.querySelector('.quiz form'),null)
  const grade=app.pause('甲','prompt')
  await click(byName(app,'补充批改'))
  assert.match(sent(app),/^【补充批改 #2】/u)
  assert.equal(app.prompts.length,2)
  await settle(grade)
  await add(app,learner(5,sent(app)),teacher(6,pass))
  assert.equal(app.shadow.querySelector('.record [data-grade]').textContent,'正确')
})

test('refusal after switching back unlocks the new revision without losing it',async t=>{
  const app=await fixture(t)
  await add(app,teacher(2,quiz))
  await pick(app,0)
  const gate=app.pause('甲','prompt')
  await submit(app)
  await app.click('乙')
  await app.click('甲')
  await pick(app,1)
  assert.ok(locked(app))
  await settle(gate,false)
  assert.equal(locked(app),false)
  const retry=app.pause('甲','prompt')
  await submit(app)
  assert.equal(app.prompts.length,2)
  assert.match(sent(app),/选择：B\. 3/u)
  await settle(retry)
})

test('a newer draft remains visible and intact when the older accepted answer arrives',async t=>{
  const app=await fixture(t)
  await add(app,teacher(2,quiz))
  await pick(app,0)
  const gate=app.pause('甲','prompt')
  await submit(app)
  await app.click('乙')
  await app.click('甲')
  await pick(app,1)
  const revised=app.localStorage.getItem(key(2))
  await settle(gate)
  assert.ok(locked(app))
  assert.equal(app.shadow.querySelector('.quiz [aria-checked=true]').getAttribute('data-kbdrow'),'1')
  await add(app,learner(3,sent(app)),teacher(4,pass))
  assert.equal(app.localStorage.getItem(key(2)),revised)
})

test('a detached host that never confirms cannot lock the classroom indefinitely',async t=>{
  const jobs=new Map()
  const app=await fixture(t,{timers:{
    setTimeout(fn,ms){jobs.set(fn,ms);return fn},
    clearTimeout(fn){jobs.delete(fn)},
  }})
  await add(app,teacher(2,quiz))
  await pick(app,0)
  const first=app.pause('甲','prompt')
  await submit(app)
  await app.click('乙')
  await app.click('甲')
  assert.ok(locked(app))
  const release=[...jobs].find(([,ms])=>ms===30000)[0]
  await act(async()=>release())
  assert.equal(locked(app),false)
  await pick(app,1)
  const retry=app.pause('甲','prompt')
  await submit(app)
  await settle(retry)
  await settle(first)
  await add(app,learner(3,sent(app)),teacher(4,miss))
  assert.equal(app.localStorage.getItem(key(2)),null)
  assert.equal(app.prompts.length,2)
})

test('a cancelled turn without an answer row unlocks the intact draft',async t=>{
  const app=await fixture(t)
  await add(app,teacher(2,quiz))
  await pick(app,0)
  const saved=app.localStorage.getItem(key(2))
  const first=app.pause('甲','prompt')
  await submit(app)
  await app.click('乙')
  await settle(first)
  await app.click('甲')
  assert.ok(locked(app))
  await add(app,end(3))
  assert.equal(locked(app),false)
  assert.equal(app.localStorage.getItem(key(2)),saved)
  const retry=app.pause('甲','prompt')
  await submit(app)
  assert.equal(app.prompts.length,2)
  await settle(retry)
})

const original={channel:'desktop',id:'a'.repeat(64),grade:'incorrect',time:100,question:'2+2？',answer:'3'}
for(const imported of [false,true]){
  test((imported?'shared':'native')+' retest stays pending from acceptance through a tool preamble',async t=>{
    const connection=imported?{isLoopback:true,rpc:{async call(api,name,payload){
      if(payload.action==='list')return {ok:true,value:[]}
      assert.equal(payload.action,'view')
      return {ok:true,value:{rows:[],attempts:[original],mastery:[],passed:[],originals:{}}}
    }}}:undefined
    const app=await fixture(t,{connection})
    if(!imported)await add(app,teacher(2,quiz),learner(3,'【作答 #2】\n选择：B. 3'),teacher(4,miss))
    await review(app)
    const gate=app.pause('甲','prompt')
    await click(byName(app,'换题复测'))
    const request=sent(app)
    if(imported)assert.equal(request,sharedQuestion(original.id))
    else assert.match(request,/^【复测 #2】/u)
    await app.click('乙')
    await app.click('甲')
    await review(app)
    const waiting=()=>assert.ok(byName(app,'复测中')?.disabled)
    waiting()
    await settle(gate)
    waiting()
    await add(app,learner(5,request))
    waiting()
    await add(app,teacher(6,[{type:'text',text:'正在读取课程。'},{type:'tool-call'}]))
    waiting()
    await app.click('乙')
    await app.click('甲')
    await review(app)
    waiting()
    assert.equal(app.prompts.length,1)
    await add(app,end(7))
    const retry=app.pause('甲','prompt')
    await click(byName(app,'换题复测'))
    assert.equal(app.prompts.length,2)
    await settle(retry)
    await add(app,learner(8,request),teacher(9,'### 复测题 · 简答\n3+4？'))
    assert.match(app.shadow.querySelector('[data-testid=question-dock]').textContent,/3\+4/u)
  })
}

test('an opening retest with no preceding row hands off to the first native user message',()=>{
  const text='/learnharness 续学\n课程名："甲"\n课程目录："DSHLearn/甲"\n本次主题：'+JSON.stringify(sharedQuestion(original.id))
  const receipt={retest:true,tail:undefined,before:undefined}
  const rows=[{id:1,who:'user',text}]
  assert.equal(awaitingLessonAction([],[],receipt),receipt)
  assert.deepEqual(awaitingLessonAction([learner(1,text)],rows,receipt),{retest:true})
  assert.equal(awaitingLessonAction([learner(1,text),end(2)],rows),null)
  assert.equal(awaitingLessonAction([end(1)],[],receipt),null)
})
