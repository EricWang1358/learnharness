import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {fixture} from './studio-fixture.mjs'

const teacher=(seq,content)=>({event:{seq,type:'assistant/message',data:{message:{content}}}})
const user=(seq,content)=>({event:{seq,type:'user/message',data:{source:{kind:'user'},content}}})
const card='### 随堂题 · 单选\n2+3？\nA. 5\nB. 4'

test('the shipped classroom refreshes a same-tail rewrite, never polls for text deltas, and reverses remote passes',async t=>{
  const calls=[]
  let poll,gate
  const value={id:'course',rows:[],mastery:[],passed:[2]}
  const reply=()=>({ok:true,value:{...value,version:'v'+calls.length}})
  const connection={isLoopback:true,rpc:{async call(api,method,payload){
    calls.push(payload)
    return gate?gate.promise:reply()
  }}}
  const app=await fixture(t,{connection,timers:{
    setInterval(fn,ms){if(ms===9000)poll=fn;return fn},
    clearInterval(fn){if(poll===fn)poll=undefined},
  }})
  const journal=app.bindings.get('甲').eventSource
  const publish=entries=>act(async()=>journal.publish({entries}))
  const grade=()=>app.shadow.querySelector('.record [data-grade]')?.textContent
  const entries=[...journal.getSnapshot().entries,teacher(2,card),user(3,'【作答 #2】\n选择：B. 4'),
    teacher(4,'### 批改 · 需复习')]
  await publish(entries)
  assert.equal(grade(),'复测通过')
  const count=calls.length
  await publish(structuredClone(entries))
  entries.push({event:{seq:5,type:'assistant/live-chunk',data:{attemptId:1,chunk:{type:'text-delta',text:'讲解中'}}}})
  await publish(entries)
  entries.at(-1).event.data.chunk.text='核对中'
  await publish(entries)
  assert.equal(app.shadow.querySelector('.teacher.prose')?.textContent,'核对中')
  assert.equal(calls.length,count)

  gate=Promise.withResolvers()
  entries[1].event.data.message.content=card.replace('2+3','2+4')
  await publish(entries)
  assert.equal(calls.length,count+1)
  assert.match(app.shadow.querySelector('.record .prose').textContent,/2\+4/u)
  assert.equal(grade(),'待复测','the previous pass cannot apply while the replacement is unconfirmed')
  await act(async()=>gate.resolve(reply()))
  gate=undefined
  assert.equal(grade(),'复测通过')
  value.passed=[]
  await act(async()=>poll())
  assert.equal(calls.at(-1).version,'v'+(count+1))
  assert.equal(grade(),'待复测')
  assert.ok(calls.every(c=>c.action==='view' && c.sessionId==='甲'))
})

test('a same-sequence question replaced during preflight cannot receive a stale answer',async t=>{
  const app=await fixture(t)
  const journal=app.bindings.get('甲').eventSource
  const entries=[...journal.getSnapshot().entries,teacher(2,card)]
  await act(async()=>journal.publish({entries}))
  await act(async()=>app.shadow.querySelector('[data-kbdrow="0"]').click())
  await act(async()=>{
    app.shadow.querySelector('.quiz form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}))
    entries[1].event.data.message.content=card.replace('2+3','3+1')
    journal.publish({entries})
  })
  assert.equal(app.prompts.length,0)
  assert.match(app.shadow.querySelector('[role=alert]')?.textContent??'',/会话已有变化/u)
  assert.match(app.shadow.querySelector('.quiz .prose').textContent,/3\+1/u)
})
