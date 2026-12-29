import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {fixture} from './studio-fixture.mjs'

const event=type=>new window.Event(type,{bubbles:true,cancelable:true})
const click=node=>act(async()=>{assert.ok(node&&!node.disabled);node.click()})
const submit=form=>act(async()=>form.dispatchEvent(event('submit')))
const key=(id,slot='chat')=>JSON.stringify(['lh-draft-v1','ws','C:/Synthetic',id,slot])
const topic='先讲相似三角形 $& 再看例题'
const connection={isLoopback:true,rpc:{async call(_,method,payload){
  if(payload.action==='view')return {ok:true,value:{rows:[],mastery:[],passed:[]}}
  assert.equal(payload.action,'list')
  return {ok:true,value:{failures:[],retryIds:[],courses:[
    {id:'lesson',title:'乙',directory:'DSHLearn/乙',kind:'teach',channels:['plugin']},
  ]}}
}}}

for(const [name,away,saved] of [
  ['same lesson',false,null],
  ['switch away and back',true,null],
  ['existing chat draft',true,JSON.stringify({thought:'原来写到这里',revision:'old'})],
  ['unreadable chat draft',true,'{无法解码'],
]){
  test('a resume topic stays separate from a pending answer: '+name,async t=>{
    const app=await fixture(t,{connection})
    const journal=app.bindings.get('乙').eventSource
    const append=(...events)=>act(async()=>journal.publish({
      entries:[...journal.getSnapshot().entries,...events.map(event=>({event}))],
    }))
    if(saved!==null)app.localStorage.setItem(key('乙'),saved)
    await append({seq:2,type:'assistant/message',data:{message:{content:'### 随堂题 · 单选\n2+3？\nA. 5\nB. 4'}}})
    await click([...app.shadow.querySelectorAll('aside nav button')].find(b=>b.textContent==='全局课程'))
    const root=app.shadow.querySelector('.library')
    await click(root.querySelector('[aria-label="课程列表"] button'))
    await click(root.querySelector('.lh-disclosure'))
    const field=root.querySelector('[name=topic]')
    await act(async()=>{field.value=topic;field.dispatchEvent(event('input'))})
    await submit(root.querySelector('form.lh-action-panel'))
    assert.equal(app.view.id,'乙')
    const notice=app.shadow.querySelector('.waiting-note')
    if(saved!==null)assert.ok(notice.textContent.includes(topic))
    else assert.match(notice.textContent,/本次主题已保留/u)
    const answer=()=>app.shadow.querySelector('[aria-label="A 5"]')
    await click(answer())
    const draft=app.localStorage.getItem(key('乙',2))
    assert.equal(JSON.parse(draft).thought,'')
    if(away){
      await app.click('甲')
      assert.equal(app.view.id,'甲')
      assert.equal(app.localStorage.getItem(key('甲')),null)
      await app.click('乙')
      assert.equal(answer().getAttribute('aria-checked'),'true')
      assert.equal(app.localStorage.getItem(key('乙',2)),draft)
    }
    assert.equal(app.prompts.length,0)
    const gate=app.pause('乙','prompt')
    await submit(app.shadow.querySelector('[data-testid=question-dock] button[type=submit]').closest('form'))
    assert.equal(app.prompts.length,1)
    const [request]=app.prompts
    assert.equal(request.id,'乙')
    assert.equal(request.content[0].text,'【作答 #2】\n选择：A. 5\n把握度：50%')
    await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
    await append({seq:3,type:'user/message',data:{source:{kind:'user'},content:request.content}},
      {seq:4,type:'assistant/message',data:{message:{content:'### 批改 · 正确\n计算无误。'}}})
    assert.equal(app.shadow.querySelector('.record [data-grade]')?.textContent,'正确')
    const chat=app.shadow.querySelector('form.chat textarea')
    assert.doesNotMatch(app.shadow.textContent??'',/本次主题已保留/u)
    if(saved===null)assert.equal(chat.value||chat.defaultValue,topic)
    else{
      assert.equal(app.localStorage.getItem(key('乙')),saved)
      if(saved.startsWith('{"'))assert.equal(chat.value||chat.defaultValue,'原来写到这里')
      else assert.match(app.shadow.querySelector('[role=alert]').textContent,/旧草稿无法读取/u)
    }
    assert.equal(app.prompts.length,1)
  })
}
