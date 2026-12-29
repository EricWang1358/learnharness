import test from 'node:test'
import assert from 'node:assert/strict'
import {act} from 'react'
import {fixture} from './studio-fixture.mjs'

const event=type=>new window.Event(type,{bubbles:true,cancelable:true})
const click=node=>act(async()=>{assert.ok(node&&!node.disabled);node.click()})
const byName=(root,name)=>[...root.querySelectorAll('button')].find(button=>button.textContent.trim()===name)
const key=id=>JSON.stringify(['lh-draft-v1','ws','C:/Synthetic',id,'chat'])
const hint=id=>JSON.stringify(['learnharness-v1','ws','C:/Synthetic',id])
const entry=(id,root)=>({event:{seq:1,type:'user/message',data:{source:{kind:'user'},
  content:'/learnharness 续学\n课程名："'+id+'"\n课程目录："'+root+'/'+id+'"\n本次主题：""'}}})
const replacement=id=>[entry(id,'新目录'),{event:{seq:2,type:'assistant/message',data:{message:{content:'新目录的几何课程内容'}}}}]
const courses=[
  {id:'1',title:'旧目录代数',directory:'DSHLearn/乙',channels:['plugin'],kind:'teach'},
  {id:'2',title:'新目录几何',directory:'新目录/乙',channels:['plugin'],kind:'teach'},
]
function catalog(read=()=>courses){
  return {isLoopback:true,rpc:{async call(_,method,payload){
    if(payload.action==='view')return {ok:true,value:{rows:[],mastery:[],passed:[]}}
    assert.equal(payload.action,'list')
    return {ok:true,value:{failures:[],retryIds:[],courses:read()}}
  }}}
}
async function home(t,known=true){
  const app=await fixture(t,{viaLauncher:true,connection:catalog()})
  await act(async()=>document.querySelector('dialog').dispatchEvent(event('cancel')))
  if(known)app.localStorage.setItem(hint('乙'),JSON.stringify({course:'乙',directory:'DSHLearn/乙'}))
  const root=document.querySelector('.lh-classroom')
  await click(root.querySelector('[aria-label="工作区列表"] button'))
  return {app,root}
}

for(const stage of ['read','ready']){
  test('home recent course checks the displayed directory at '+stage+' before routing',async t=>{
    const {app,root}=await home(t)
    const original=app.localStorage.getItem(hint('乙'))
    const raw=JSON.stringify({thought:'原课代数问题'})
    app.localStorage.setItem(key('乙'),raw)
    const item=root.querySelector('ul[aria-label="最近上课"] button[title="DSHLearn/乙"]')
    assert.match(item.textContent,/旧目录代数/)
    const gate=app.pause('乙',stage)
    await click(item)
    await act(async()=>app.bindings.get('乙').eventSource.publish({entries:replacement('乙')}))
    await act(async()=>gate.resolve())
    assert.deepEqual(app.opened,['甲'])
    assert.match(root.querySelector('[role=alert]').textContent,/核对|变更/)
    assert.equal(app.localStorage.getItem(hint('乙')),original)
    assert.equal(app.localStorage.getItem(key('乙')),raw)
    assert.equal(app.prompts.length,0)
    assert.equal(document.querySelector('dialog'),null)
  })
}

test('recent title without a directory can still recover a legacy non-default root',async t=>{
  const {app,root}=await home(t,false)
  await act(async()=>app.bindings.get('乙').eventSource.publish({entries:replacement('乙')}))
  await click(root.querySelector('ul[aria-label="最近上课"] button[title="乙"]'))
  assert.deepEqual(app.opened,['甲','乙'])
  assert.equal(JSON.parse(app.localStorage.getItem(hint('乙'))).directory,'新目录/乙')
  assert.equal(app.prompts.length,0)
})

test('a journal rebound to a different directory stops shared lesson and draft polling',async t=>{
  const calls=[],polls=new Set()
  const app=await fixture(t,{timers:{
    setInterval(fn){polls.add(fn);return fn},
    clearInterval(fn){polls.delete(fn)},
  },connection:{isLoopback:true,rpc:{async call(_,method,payload){
    calls.push([payload.action,payload.directory])
    return {ok:true,value:payload.action==='view'
      ? {answerDrafts:true,rows:[],mastery:[],passed:[]} : {items:[]}}
  }}}})
  assert.ok(calls.some(([action])=>action==='view'))
  assert.ok(calls.some(([action])=>action==='answer-drafts'))
  calls.length=0
  await act(async()=>app.bindings.get('甲').eventSource.publish({entries:replacement('甲')}))
  await act(async()=>{for(const poll of [...polls])poll()})
  assert.deepEqual(calls,[])
  assert.equal(app.prompts.length,0)
})

test('an in-place journal rebind cannot expose, send or clear the previous chat draft',async t=>{
  const app=await fixture(t)
  const field=()=>app.shadow.querySelector('form.chat textarea')
  await act(async()=>{field().value='代数草稿';field().dispatchEvent(event('input'))})
  const raw=app.localStorage.getItem(key('甲'))
  assert.equal(JSON.parse(raw).thought,'代数草稿')
  const journal=app.bindings.get('甲').eventSource
  const original=journal.getSnapshot().entries
  await act(async()=>journal.publish({entries:replacement('甲')}))
  const form=app.shadow.querySelector('form.chat')
  if(form && !form.querySelector('button[type=submit]').disabled){
    const gate=app.pause('甲','prompt')
    await act(async()=>form.dispatchEvent(event('submit')))
    await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
  }
  assert.equal(app.prompts.length,0)
  assert.equal(form,null)
  assert.match(app.shadow.querySelector('[role=alert]').textContent,/目录/)
  assert.equal(app.localStorage.getItem(key('甲')),raw)
  await act(async()=>journal.publish({entries:original}))
  assert.equal(field().value||field().defaultValue,'代数草稿')
})

test('manual refresh retains the chosen activity and topic only for the same course',async t=>{
  let items=courses
  const app=await fixture(t,{connection:catalog(()=>items)})
  await click(byName(app.shadow.querySelector('aside nav'),'全局课程'))
  const root=app.shadow.querySelector('.library')
  const refresh=()=>click(byName(root,'刷新'))
  const field=()=>root.querySelector('[name=topic]')
  await click(root.querySelector('[aria-label="课程列表"] button'))
  const retest=root.querySelector('[value="错题复测"]')
  await act(async()=>{retest.checked=true;retest.click()})
  await click(root.querySelector('.lh-disclosure'))
  await act(async()=>{field().value='第三题的配方法';field().dispatchEvent(event('input'))})
  assert.equal(root.querySelector('.lh-primary').textContent,'错题复测')
  items=[{...courses[0],title:'二次方程'}]
  await refresh()
  assert.equal(root.querySelector('.lh-selected-title')?.textContent,'二次方程')
  assert.equal(field()?.value||field()?.defaultValue,'第三题的配方法')
  assert.equal(root.querySelector('.lh-primary').textContent,'错题复测')
  items=[{...courses[0],directory:'归档/乙'}]
  await refresh()
  assert.equal(root.querySelector('.lh-action-panel'),null)
  await click(root.querySelector('[aria-label="课程列表"] button'))
  assert.equal(field(),null)
  assert.equal(app.prompts.length,0)
})

test('membership changes during a failed resume defer one scan and reattach the foreground listener',async t=>{
  let reads=0
  const app=await fixture(t,{connection:catalog(()=>{reads++;return courses})})
  await click(byName(app.shadow.querySelector('aside nav'),'全局课程'))
  const root=app.shadow.querySelector('.library')
  const gate=app.pause('乙')
  await click(root.querySelector('ul[aria-label="最近上课"] button[title="乙"]'))
  assert.ok(gate.signal)
  for(const sessionIds of [['甲','乙'],['甲','乙','丙']]){
    app.spaces.items[0]={...app.spaces.items[0],sessionIds}
    await act(async()=>app.bindings.get('甲').eventSource.publish({}))
    assert.equal(reads,1)
  }
  await act(async()=>gate.reject(Error('临时断线')))
  assert.equal(reads,2)
  assert.match(root.querySelector('[role=alert]').textContent,/临时断线/)
  await act(async()=>document.dispatchEvent(event('visibilitychange')))
  assert.equal(reads,3)
  assert.equal(app.view.id,'甲')
  assert.equal(app.prompts.length,0)
})

test('recent list churn preserves the selected topic only for the same catalog identity',async t=>{
  let items=courses
  const app=await fixture(t,{connection:catalog(()=>items)})
  await click(byName(app.shadow.querySelector('aside nav'),'全局课程'))
  const root=app.shadow.querySelector('.library')
  const select=()=>click(root.querySelector('[aria-label="课程列表"] button'))
  await select()
  await click(root.querySelector('.lh-disclosure'))
  const field=()=>root.querySelector('[name=topic]')
  await act(async()=>{field().value='一元二次方程';field().dispatchEvent(event('input'))})
  const refresh=async ids=>{
    app.spaces.items[0]={...app.spaces.items[0],sessionIds:ids}
    await act(async()=>app.bindings.get('甲').eventSource.publish({}))
  }
  await refresh(['甲','丙','乙'])
  assert.equal(field()?.value,'一元二次方程')
  await refresh(['甲','乙'])
  assert.equal(field()?.value||field()?.defaultValue,'一元二次方程')
  items=[{...courses[0],id:'another'}]
  await refresh(['甲','乙','丙'])
  assert.equal(root.querySelector('.lh-selected-head'),null)
  await select()
  await click(root.querySelector('.lh-disclosure'))
  assert.equal(field().value,'')
  assert.equal(app.prompts.length,0)
})
