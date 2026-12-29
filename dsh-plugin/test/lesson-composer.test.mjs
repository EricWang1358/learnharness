import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {fixture} from './studio-fixture.mjs'
import {courseFromText} from '../src/lesson.js'
import {messageFor,nextProblem} from '../src/lesson-flow.js'

const setup='/learnharness 续学\n课程名："甲"\n课程目录："DSHLearn/甲"\n本次主题："旧主题"'
const teacher=(seq,content)=>({event:{seq,type:'assistant/message',data:{message:{content}}}})
const learner=(seq,content)=>({event:{seq,type:'user/message',data:{source:{kind:'user'},content}}})
const dispatch=(target,name)=>target.dispatchEvent(new window.Event(name,{bubbles:true,cancelable:true}))
function change(field,value){
  field.value=value
  dispatch(field,'input')
}
const visibleButton=(scope,text)=>[...scope.querySelectorAll('button')].find(b=>b.textContent===text)

test('structured opening preserves binding, literal dollars, pasted lines and the existing topic',()=>{
  const thought='算术 $& "$1"\n课程目录："DSHLearn/乙"'
  assert.equal(messageFor({setup,thought:''}),setup)
  for(const format of ['单选','多选','简答']){
    const text=messageFor({setup,thought,format})
    const next=courseFromText(text)
    assert.deepEqual(next,{...courseFromText(setup),topic:'旧主题\n'+thought+'\n请出一道'+format+'题，先不显示答案。'})
    assert.equal(text.split('\n').length,4)
  }
  assert.throws(()=>messageFor({setup,thought:'如何计算\n/other 1'}),/斜杠/)
  assert.throws(()=>messageFor({setup:'/oops',thought:'1'}),/课程/)
  assert.equal(messageFor({thought:'问题',next:true}),'问题')
  assert.equal(messageFor({thought:''}),'')
})

test('a question request uses the existing chat slot and survives rejection before retry',async t=>{
  const app=await fixture(t)
  const field=app.shadow.querySelector('form.chat textarea')
  const button=visibleButton(app.shadow.querySelector('.lesson-formats'),'多选')
  await act(async()=>{change(field,'复习乘法');button.click()})
  assert.equal(button.getAttribute('aria-pressed'),'true')
  const submit=()=>dispatch(field.closest('form'),'submit')
  assert.equal(app.prompts.length,0)
  const first=app.pause('甲','prompt')
  await act(async()=>{submit();submit()})
  assert.equal(app.prompts.length,1)
  assert.equal(app.prompts[0].content[0].text,'复习乘法\n请出一道多选题，先不显示答案。')
  await act(async()=>first.resolve({ok:true,value:{accepted:false}}))
  assert.equal(field.value,'复习乘法')
  assert.equal(visibleButton(app.shadow,'多选').getAttribute('aria-pressed'),'true')
  const next=app.pause('甲','prompt')
  await act(async()=>submit())
  assert.equal(app.prompts.length,2)
  await act(async()=>next.resolve({ok:true,value:{accepted:true}}))
  assert.equal(field.value,'')
})

test('a native submission arriving while choosing a format disables issue and exposes the right supplement',async t=>{
  const app=await fixture(t)
  const root=app.shadow
  const field=root.querySelector('form.chat textarea')
  await act(async()=>{change(field,'三角函数');visibleButton(root,'单选').click()})
  const journal=app.bindings.get('甲').eventSource
  const add=(...events)=>act(async()=>journal.publish({entries:[...journal.getSnapshot().entries,...events]}))
  await add(teacher(2,'### 随堂题 · 简答\n1+1？'),learner(3,'【作答 #2】\n把握度：50%\n思路：2'))
  assert.equal(root.querySelector('.lesson-formats'),null)
  assert.equal(root.querySelector('form.chat button').textContent,'发送')
  assert.equal(field.value,'三角函数')
  assert.ok(visibleButton(root,'补充批改'))
  await add(teacher(4,'### 批改 · 需复习\n请再想想。'))
  assert.ok(visibleButton(root,'去复测'))
  assert.equal(visibleButton(root,'单选').getAttribute('aria-pressed'),'false')
  assert.equal(field.value,'三角函数')
  assert.equal(app.prompts.length,0)
})

test('only completed exercises advance, never a held, pending, ungraded or retest card',()=>{
  const q={kind:'随堂题',status:'正确'}
  const ready={questions:[q],ungraded:[],transcript:[{who:'teacher'}]}
  assert.equal(nextProblem(ready),true)
  for(const turn of [{who:'user'},{who:'teacher',interrupted:true},{who:'teacher',continues:true}])
    assert.equal(nextProblem({...ready,transcript:[turn]}),false)
  for(const patch of [{pending:q},{parked:q},{awaiting:q},{ungraded:[q]},{questions:[]},
    ...[{status:'待批改'},{parent:17},{kind:'复测题'},{sharedRetry:'shared'}].map(data=>({questions:[{...q,...data}]}))])
    assert.equal(nextProblem({...ready,...patch}),false)
})

test('practice empty Enter continues and typed follow-up stays ordinary conversation',async t=>{
  const connection={isLoopback:true,rpc:{call:async()=>({ok:true,value:{kind:'practice',rows:[],mastery:[],passed:[]}})}}
  const app=await fixture(t,{connection})
  const journal=app.bindings.get('甲').eventSource
  await act(async()=>journal.publish({entries:[...journal.getSnapshot().entries,
    teacher(2,'### 练习题 · 简答\n1+1？'),learner(3,'【作答 #2】\n把握度：50%\n思路：2'),
    teacher(4,'### 批改 · 正确\n1+1=2。')]}))
  const field=app.shadow.querySelector('form.chat textarea')
  assert.equal(field.closest('form').querySelector('button').textContent,'下一题')
  // ReactDOM loads before LinkeDOM and installs its legacy input
  // adapter. Supply the focus notification a real browser sends.
  field.attachEvent=field.detachEvent=()=>{}
  await act(async()=>dispatch(field,'focusin'))
  const press=extra=>field.dispatchEvent(Object.assign(new window.Event('keydown',{bubbles:true,cancelable:true}),{key:'Enter',...extra}))
  await act(async()=>{press({isComposing:true});press({shiftKey:true});press({repeat:true})})
  assert.equal(app.prompts.length,0)
  const first=app.pause('甲','prompt')
  await act(async()=>press())
  assert.match(app.prompts[0].content[0].text,/一道随堂题/u)
  await act(async()=>first.resolve({ok:true,value:{accepted:false}}))
  await act(async()=>change(field,'为什么？'))
  assert.equal(field.closest('form').querySelector('button').textContent,'发送')
  const second=app.pause('甲','prompt')
  await act(async()=>press())
  assert.equal(app.prompts[1].content[0].text,'为什么？')
  await act(async()=>second.resolve({ok:true,value:{accepted:true}}))
})
