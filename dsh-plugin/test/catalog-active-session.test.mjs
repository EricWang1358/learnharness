import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {fixture} from './studio-fixture.mjs'

const event=type=>new window.Event(type,{bubbles:true,cancelable:true})
const click=node=>act(async()=>{assert.ok(node&&!node.disabled);node.click()})
const key=id=>JSON.stringify(['lh-draft-v1','ws','C:/Synthetic',id,'chat'])
const connection={isLoopback:true,rpc:{async call(_,method,payload){
  if(payload.action==='view')return {ok:true,value:{rows:[],mastery:[],passed:[]}}
  assert.equal(payload.action,'list')
  const courses=['甲','乙'].map(id=>({id,title:id,directory:'DSHLearn/'+id,kind:'teach',channels:['plugin']}))
  return {ok:true,value:{failures:[],retryIds:[],courses}}
}}}

async function select(app,name,topic,manual=false){
  await click([...app.shadow.querySelectorAll('aside nav button')].find(b=>b.textContent==='全局课程'))
  const root=app.shadow.querySelector('.library')
  if(manual){
    await click([...root.querySelectorAll('button')].find(b=>b.textContent==='手动填写'))
    const course=root.querySelector('[name=course]')
    await act(async()=>{course.value=name;course.dispatchEvent(event('input'))})
  }else{
    await click([...root.querySelectorAll('[aria-label="课程列表"] button')].find(b=>b.textContent.includes('DSHLearn/'+name)))
  }
  if(topic){
    if(!manual)await click(root.querySelector('.lh-disclosure'))
    const field=root.querySelector('[name=topic]')
    await act(async()=>{field.value=topic;field.dispatchEvent(event('input'))})
  }
  await act(async()=>root.querySelector('form.lh-action-panel').dispatchEvent(event('submit')))
}

for(const manual of [false,true])for(const topic of ['','复习三角形']){
  test((manual?'manual':'catalog')+' resume keeps the current session when a sibling sorts first and the topic is '+(topic?'set':'blank'),async t=>{
    const app=await fixture(t,{connection})
    // Both sessions have the same verified course and directory. Put the
    // sibling first in the native list to break the tie in activity times.
    app.spaces.items[0].sessionIds=['乙','甲','丙']
    app.localStorage.setItem(JSON.stringify(['learnharness-v1','ws','C:/Synthetic','乙']),
      JSON.stringify({course:'甲',directory:'DSHLearn/甲'}))
    const original=app.bindings.get('甲').eventSource.getSnapshot().entries
    await act(async()=>app.bindings.get('乙').eventSource.publish({entries:[...original,
      {event:{seq:2,type:'assistant/message',data:{message:{content:'另一条会话'}}}},
    ]}))
    await select(app,'甲',topic,manual)
    assert.equal(app.view.id,'甲')
    assert.equal(app.localStorage.getItem(key('乙')),null)
    const field=app.shadow.querySelector('form.chat textarea')
    assert.equal(field.value||field.defaultValue||'',topic)
    assert.equal(app.prompts.length,0)
  })
}

test('selecting an already open course from the catalog cannot redirect the native session of the current classroom',async t=>{
  const app=await fixture(t,{connection})
  const other=await app.open('乙')
  await select(app,'乙')
  assert.equal(other.view.id,'乙')
  assert.equal(app.view.id,'甲')
  assert.deepEqual(app.opened,[])
  assert.equal(app.prompts.length,0)
})
