import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {fixture} from './studio-fixture.mjs'

const quiz='### 随堂题 · 单选\n2+3？\nA. 5\nB. 4'
const next='### 批改 · 正确\n计算无误。\n### 随堂题 · 单选\n3+4？\nA. 6\nB. 7'
const sent='【作答 #2】\n选择：A. 5\n把握度：90%\n思路：不是 B. 4'
const accepted={ok:true,value:{accepted:true}}
const key=(id='甲',seq=2)=>JSON.stringify(['lh-draft-v1','ws','C:/Synthetic',id,seq])
const user=(seq,content)=>({event:{seq,type:'user/message',data:{source:{kind:'user'},content}}})
const teacher=(seq,content)=>({event:{seq,type:'assistant/message',data:{message:{content}}}})
const submit=shadow=>shadow.querySelector('.quiz form').dispatchEvent(
  new window.Event('submit',{bubbles:true,cancelable:true}))
const choice=(shadow,i)=>shadow.querySelector('.quiz [data-kbdrow="'+i+'"]')
const pick=(shadow,i)=>act(async()=>choice(shadow,i).click())
const current=shadow=>shadow.querySelector('.quiz [aria-checked=true]')?.getAttribute('data-kbdrow')

async function classroom(t){
  // Control only this client bundle's timers. The host can ignore aborts
  // and settle long after the user has moved to a different question.
  const jobs=new Map()
  const f=await fixture(t,{timers:{
    setTimeout(fn,ms){jobs.set(fn,ms);return fn},
    clearTimeout(fn){jobs.delete(fn)},
  }})
  const fire=async ms=>act(async()=>{
    const job=[...jobs].find(([,delay])=>delay===ms)?.[0]
    assert.ok(job,'expected timer '+ms)
    jobs.delete(job)
    job()
  })
  const publish=async(id,...rows)=>act(async()=>{
    const journal=f.bindings.get(id).eventSource
    journal.publish({entries:[...journal.getSnapshot().entries,...rows]})
  })
  const saved=(...args)=>JSON.parse(f.localStorage.getItem(key(...args)))
  f.localStorage.setItem(key(),JSON.stringify({thought:'不是 B. 4',confidence:90}))
  await publish('甲',teacher(2,quiz))
  await pick(f.shadow,0)
  const draft=saved()
  assert.deepEqual(draft.picks,['A'])
  async function send(){
    const gate=f.pause('甲','prompt')
    await act(async()=>{
      submit(f.shadow)
      choice(f.shadow,1).click()
      submit(f.shadow)
    })
    assert.equal(f.prompts.length,1)
    assert.equal(f.prompts[0].mode,'queue')
    assert.equal(f.prompts[0].content[0].text,sent)
    assert.deepEqual(saved(),draft)
    return gate
  }
  return {...f,fire,publish,saved,send,draft}
}

function frozen(shadow,expected){
  for(const selector of ['.quiz [data-kbdrow="0"]','.quiz [data-kbdrow="1"]','.quiz .dont-know','.quiz .rail','.quiz [type=submit]'])
    assert.equal(shadow.querySelector(selector).hasAttribute('disabled'),expected,selector)
  // linkedom preserves React's attribute casing and only mirrors a newly
  // mounted textarea's defaultValue into value on its next render.
  const field=shadow.querySelector('#lh-answer')
  assert.equal(field.getAttributeNames().some(k=>k.toLowerCase()==='readonly'),expected)
  assert.equal(field.defaultValue,'不是 B. 4')
  assert.equal(shadow.querySelector('[data-testid=confidence-value]').textContent,'90%')
  assert.equal(current(shadow),'0')
}

test('same-tick edits and duplicate submissions stay out of the request; rejection restores the original draft',async t=>{
  const f=await classroom(t)
  const gate=await f.send()
  frozen(f.shadow,true)
  assert.match(f.shadow.querySelector('.quiz [role=status]').textContent,/正在确认/u)
  await pick(f.shadow,1)
  assert.deepEqual(f.saved(),f.draft)
  await act(async()=>gate.resolve({ok:true,value:{accepted:false}}))
  assert.match(f.shadow.querySelector('[role=alert]').textContent,/未能确认/u)
  frozen(f.shadow,false)
  await pick(f.shadow,1)
  assert.deepEqual(f.saved().picks,['B'])
  assert.equal(f.saved().thought,f.draft.thought)
  const again=f.pause('甲','prompt')
  await act(async()=>{submit(f.shadow)})
  assert.equal(f.prompts.length,2)
  assert.equal(f.prompts[1].content[0].text,sent.replace('选择：A. 5','选择：B. 4'))
  await act(async()=>again.reject(Error('连接失败')))
  assert.deepEqual(f.saved().picks,['B'])
})

test('acceptance keeps the exact answer frozen after the activity indicator ends, until its journal row arrives',async t=>{
  const f=await classroom(t)
  const gate=await f.send()
  await act(async()=>gate.resolve(accepted))
  await f.fire(1200)
  frozen(f.shadow,true)
  assert.match(f.shadow.querySelector('.quiz [role=status]').textContent,/已接收.*等待课堂记录/u)
  await act(async()=>{choice(f.shadow,1).click();submit(f.shadow)})
  assert.equal(f.prompts.length,1)
  assert.deepEqual(f.saved(),f.draft)
  await f.publish('甲',user(3,sent),teacher(4,next))
  assert.equal(f.saved(),null)
  assert.match(f.shadow.querySelector('.quiz .prose').textContent,/3\+4/u)
  assert.equal(current(f.shadow),undefined)
  await pick(f.shadow,1)
  assert.deepEqual(f.saved('甲',4).picks,['B'])
})

test('a new card edited before the previous acknowledgement keeps its own draft',async t=>{
  const f=await classroom(t)
  const gate=await f.send()
  await f.publish('甲',user(3,sent),teacher(4,next))
  assert.deepEqual(f.saved(),f.draft)
  await pick(f.shadow,1)
  const newer=f.saved('甲',4)
  assert.deepEqual(newer.picks,['B'])
  await act(async()=>gate.resolve(accepted))
  assert.equal(f.saved(),null)
  assert.deepEqual(f.saved('甲',4),newer)
  assert.equal(current(f.shadow),'1')
})

test('a newer stored revision prevents cleanup even after a matching receipt',async t=>{
  const f=await classroom(t)
  const gate=await f.send()
  await act(async()=>gate.resolve(accepted))
  const other={...f.draft,revision:'another-window',picks:['B']}
  f.localStorage.setItem(key(),JSON.stringify(other))
  await f.publish('甲',user(3,sent),teacher(4,next))
  assert.deepEqual(f.saved(),other)
})

test('a different committed answer for the same card does not prove the original was delivered',async t=>{
  const f=await classroom(t)
  const gate=await f.send()
  await act(async()=>gate.resolve(accepted))
  await f.publish('甲',user(3,sent.replace('选择：A. 5','选择：B. 4')),teacher(4,next))
  assert.deepEqual(f.saved(),f.draft)
  assert.equal(current(f.shadow),undefined)
})

test('a model change during preflight unlocks the intact draft without calling prompt',async t=>{
  const f=await classroom(t)
  await act(async()=>{
    submit(f.shadow)
    f.models.store.publish({current:{provider:'test',model:'new-offline'}})
  })
  assert.match(f.shadow.querySelector('[role=alert]').textContent,/模型或思考档位有变化/u)
  assert.equal(f.prompts.length,0)
  assert.deepEqual(f.saved(),f.draft)
  frozen(f.shadow,false)
})

test('timeout releases the controls and a late host acknowledgement cannot erase a later edit',async t=>{
  const f=await classroom(t)
  const gate=await f.send()
  await f.fire(30000)
  assert.ok(f.prompts[0].signal.aborted)
  assert.match(f.shadow.querySelector('[role=alert]').textContent,/确认超时.*草稿已保留/u)
  frozen(f.shadow,false)
  await pick(f.shadow,1)
  const after=f.saved()
  await act(async()=>gate.resolve(accepted))
  assert.equal(current(f.shadow),'1')
  assert.deepEqual(f.saved(),after)
  assert.equal(f.prompts.length,1)
})

for(const close of [false,true]){
  test('late acceptance cannot affect '+(close?'a reopened window':'a different course with the same question number'),async t=>{
    const f=await classroom(t)
    const gate=await f.send()
    const id=close?'甲':'乙'
    let room=f
    if(close){
      await act(async()=>f.shadow.querySelector('[aria-label="关闭课堂"]').click())
      room=await f.open(id)
      assert.equal(current(room.shadow),'0')
    }else{
      await f.publish(id,teacher(2,quiz))
      await f.click(id)
      assert.equal(current(room.shadow),undefined)
    }
    assert.equal(room.title(),id)
    assert.ok(f.prompts[0].signal.aborted)
    await pick(room.shadow,1)
    const draft=f.saved(id)
    await act(async()=>gate.resolve(accepted))
    assert.equal(current(room.shadow),'1')
    assert.deepEqual(f.saved(id),draft)
    if(!close)assert.deepEqual(f.saved(),f.draft)
    assert.equal(room.shadow.querySelector('[role=alert]')?.textContent,undefined)
    assert.equal(f.prompts.length,1)
  })
}

for(const [action,delivered,external] of [
  ['switch',false,false],['switch',true,false],['reopen',false,false],['reopen',true,false],['reopen',false,true],
]){
  test('accepted receipt survives '+action+(delivered?' after journal delivery':' before journal delivery')+
    (external?' without deleting an external edit':''),async t=>{
    const f=await classroom(t)
    const gate=await f.send()
    await act(async()=>gate.resolve(accepted))
    frozen(f.shadow,true)
    if(action==='switch')await f.click('乙')
    else await act(async()=>f.shadow.querySelector('[aria-label="关闭课堂"]').click())
    const later={...f.draft,revision:'elsewhere',picks:['B'],thought:'新的思路'}
    if(external)f.localStorage.setItem(key(),JSON.stringify(later))
    const record=()=>f.publish('甲',user(3,sent),teacher(4,next))
    if(delivered)await record()
    let room=f
    if(action==='switch')await f.click('甲')
    else room=await f.open('甲')
    assert.equal(room.title(),'甲')
    if(!delivered){
      frozen(room.shadow,true)
      assert.match(room.shadow.querySelector('.quiz [role=status]').textContent,/已接收/u)
      await f.publish('甲')
      assert.equal(room.shadow.querySelector('#lh-answer').value,'不是 B. 4')
      await act(async()=>{choice(room.shadow,1).click();submit(room.shadow)})
      assert.equal(f.prompts.length,1)
      assert.deepEqual(f.saved(),external?later:f.draft)
      await record()
    }
    assert.deepEqual(f.saved(),external?later:null)
    assert.match(room.shadow.querySelector('.quiz .prose').textContent,/3\+4/u)
    await pick(room.shadow,1)
    assert.deepEqual(f.saved('甲',4).picks,['B'])
    assert.equal(f.prompts.length,1)
  })
}
