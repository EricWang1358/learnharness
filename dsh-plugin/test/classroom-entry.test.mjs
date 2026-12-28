import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {fixture} from './studio-fixture.mjs'

test('shipped main launcher opens a real question, submits one answer and displays its grade',async t=>{
  const app=await fixture(t,{viaLauncher:true})
  assert.deepEqual(app.opened,['甲'])
  assert.equal(app.prompts.length,0)
  const journal=app.bindings.get('甲').eventSource
  const add=(...events)=>act(async()=>journal.publish({
    entries:[...journal.getSnapshot().entries,...events.map(event=>({event}))],
  }))
  await add({seq:2,type:'assistant/message',data:{message:{content:'### 随堂题 · 单选\n2+3？\nA. 5\nB. 4'}}})
  const card=app.shadow.querySelector('[data-testid="question-dock"]')
  assert.ok(card,'expected a question inside the actual classroom shadow root')
  assert.match(card.textContent,/2\+3/u)
  const submit=card.querySelector('button[type=submit]')
  assert.ok(submit.disabled)
  await act(async()=>card.querySelector('[role=radio][aria-label="A 5"]').click())
  assert.equal(submit.disabled,false)
  const gate=app.pause('甲','prompt')
  // linkedom does not synthesize form submission from a submit button click.
  await act(async()=>{submit.closest('form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}))})
  assert.equal(app.prompts.length,1)
  const [request]=app.prompts
  assert.equal(request.id,'甲')
  assert.equal(request.mode,'queue')
  assert.equal(request.content[0].text,'【作答 #2】\n选择：A. 5\n把握度：50%')
  await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
  await add({seq:3,type:'user/message',data:{source:{kind:'user'},content:request.content}},
    {seq:4,type:'assistant/message',data:{message:{content:'### 批改 · 正确\n计算无误。'}}})
  assert.ok(!app.shadow.querySelector('[data-testid="question-dock"]'))
  assert.equal(app.shadow.querySelector('.record [data-grade]')?.textContent,'正确')
  assert.match(app.shadow.querySelector('.learner')?.textContent??'',/选择：A\. 5/u)
  assert.equal(app.prompts.length,1)
})
