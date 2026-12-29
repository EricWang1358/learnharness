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

test('advance follows the confirmed outcome, falling back to issue order only for legacy projections',()=>{
  const ordinary={id:4,kind:'练习题',status:'正确'}
  const review={id:6,kind:'复测题',status:'正确',parent:2}
  const ready={questions:[ordinary,review],ungraded:[],transcript:[{who:'teacher'}],lastOutcomeId:4}
  assert.equal(nextProblem(ready),true)
  for(const patch of [{pending:ordinary},{parked:ordinary},{awaiting:ordinary},{ungraded:[ordinary]},
    {lastOutcomeId:6},{lastOutcomeId:undefined},{transcript:[{who:'user'}]},
    {transcript:[{who:'teacher',interrupted:true}]},{transcript:[{who:'teacher',continues:true}]}])
    assert.equal(nextProblem({...ready,...patch}),false)
  const reversed={...ready,questions:[review,ordinary]}
  for(const lastOutcomeId of [6,null,99])assert.equal(nextProblem({...reversed,lastOutcomeId}),false)
  assert.equal(nextProblem({...reversed,lastOutcomeId:undefined}),true)
})

test('finishing a resumed practice question brings back Enter for the next exercise',async t=>{
  const connection={isLoopback:true,rpc:{call:async()=>({ok:true,value:{kind:'practice',rows:[],mastery:[],passed:[]}})}}
  const app=await fixture(t,{connection})
  const journal=app.bindings.get('甲').eventSource
  const add=(...events)=>act(async()=>journal.publish({entries:[...journal.getSnapshot().entries,...events]}))
  const pass='### 批改 · 正确\n计算无误。'
  await add(teacher(2,'### 练习题 · 简答\n1+1？'),learner(3,'【作答 #2】\n思路：3'),
    teacher(4,'### 批改 · 需复习\n再试一次。\n### 练习题 · 简答\n2+2？'),
    learner(5,'【复测 #2】 先保留未答题 #4，请另出题。'),teacher(6,'### 复测题 · 简答\n3+3？'),
    learner(7,'【作答 #6】\n思路：6'),teacher(8,pass))
  assert.match(app.shadow.querySelector('.question-face').textContent,/2\+2/u)
  assert.equal(app.shadow.querySelector('form.chat'),null)
  await add(learner(9,'【作答 #4】\n思路：4'))
  assert.ok(visibleButton(app.shadow,'补充批改'))
  assert.equal(visibleButton(app.shadow,'下一题'),undefined)
  await add(teacher(10,pass))
  const field=app.shadow.querySelector('form.chat textarea')
  assert.ok(visibleButton(field.closest('form'),'下一题'))
  assert.equal(app.prompts.length,0)
  field.attachEvent=field.detachEvent=()=>{}
  await act(async()=>dispatch(field,'focusin'))
  const gate=app.pause('甲','prompt')
  await act(async()=>field.dispatchEvent(Object.assign(new window.Event('keydown',{bubbles:true,cancelable:true}),{key:'Enter'})))
  assert.equal(app.prompts.length,1)
  assert.match(app.prompts[0].content[0].text,/一道随堂题/u)
  await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
})

for(const pending of [true,false])test('supplement shortcut opens older ungraded answers '+(pending?'during a question':'from chat'),async t=>{
  const app=await fixture(t)
  const root=app.shadow
  const journal=app.bindings.get('甲').eventSource
  const entries=[...journal.getSnapshot().entries]
  for(let i=1;i<=20;i++){
    const seq=entries.length+1
    entries.push(teacher(seq,'### 随堂题 · 简答\n第'+i+'道习题'),learner(seq+1,'【作答 #'+seq+'】\n思路：我的回答'))
    if(i>2)entries.push(teacher(seq+2,'### 批改 · 正确\n计算无误。'))
  }
  if(pending)entries.push(teacher(entries.length+1,'### 随堂题 · 简答\n当前题目'))
  await act(async()=>journal.publish({entries}))
  const press=el=>act(async()=>{assert.ok(el&&!el.disabled);el.click()})
  const tab=name=>root.querySelector('[data-retest-status="'+name+'"]')
  await press(visibleButton(root,pending?'查看学习记录':'选择补批题目（2）'))
  assert.equal(tab('ungraded').getAttribute('aria-pressed'),'true')
  const supplements=()=>[...root.querySelectorAll('.practice-record button')].filter(b=>b.textContent==='补充批改')
  assert.deepEqual(supplements().map(b=>b.title),['补充批改 · 第2道习题','补充批改 · 第1道习题'])
  await press(tab('all'))
  assert.equal(tab('all').getAttribute('aria-pressed'),'true')
  assert.equal(supplements().length,0)
  await press(tab('ungraded'))
  await press(visibleButton(root,'回到课堂'))
  await press(root.querySelector('button[aria-label="学习记录"]'))
  assert.equal(tab('all').getAttribute('aria-pressed'),'true')
  assert.equal(app.prompts.length,0)
  await press(tab('ungraded'))
  const gate=app.pause('甲','prompt')
  await press(supplements()[1])
  assert.equal(app.prompts.length,1)
  assert.match(app.prompts[0].content[0].text,/^【补充批改 #2】/u)
  await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
})

test('late shared grades locate the first actionable supplement until the learner picks a page',async t=>{
  const attempts=Array.from({length:18},(_,i)=>({id:String(i).padStart(64,'0'),grade:'ungraded',
    time:100+i,channel:'desktop',question:'其他课堂题目'+i,answer:'一'}))
  const gate=Promise.withResolvers()
  const connection={isLoopback:true,rpc:{call:async()=>gate.promise}}
  const app=await fixture(t,{connection})
  const root=app.shadow
  const journal=app.bindings.get('甲').eventSource
  await act(async()=>journal.publish({entries:[...journal.getSnapshot().entries,
    teacher(2,'### 随堂题 · 简答\n一加一？'),learner(3,'【作答 #2】\n思路：二'),
    teacher(4,'### 随堂题 · 简答\n二加二？'),learner(5,'【作答 #4】\n思路：四')]}))
  const press=name=>act(async()=>visibleButton(root,name).click())
  await press('选择补批题目（2）')
  const local=()=>root.querySelectorAll('.practice-record [title^="补充批改"]')
  assert.equal(local().length,2)
  await act(async()=>gate.resolve({ok:true,value:{rows:[],mastery:[],attempts,passed:[]}}))
  assert.equal(local().length,2)
  assert.match(root.querySelector('.practice').textContent,/2 \/ 2/u)
  await press('上一页')
  assert.equal(local().length,0)
  assert.match(root.querySelector('.practice-record').textContent,/其他课堂题目17/u)
  await press('下一页')
  assert.equal(local().length,2)
  assert.equal(app.prompts.length,0)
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
