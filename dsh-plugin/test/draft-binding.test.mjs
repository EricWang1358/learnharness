import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {openDraft} from '../src/draft.js'
import {fixture} from './studio-fixture.mjs'

const key=JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','甲',2])
const quiz='### 随堂题 · 单选\n2+3？\nA. 5\nB. 4'
const swapped=quiz.replace('A. 5\nB. 4','A. 4\nB. 5')
const seed={thought:'2+3=5',confidence:90,question:'还能怎样算？'}
const click=async button=>act(async()=>button.click())

async function classroom(t,initial=seed,question=quiz){
  const app=await fixture(t)
  const {localStorage,bindings}=app
  let {shadow}=app
  const journal=bindings.get('甲').eventSource
  const first=journal.getSnapshot().entries[0]
  const raw=()=>localStorage.getItem(key)
  const write=value=>localStorage.setItem(key,JSON.stringify(value))
  const saved=()=>JSON.parse(raw())
  const setQuestion=(content,...tail)=>journal.publish({entries:[first,
    {event:{seq:2,type:'assistant/message',data:{message:{content}}}},...tail]})
  const replace=(...args)=>act(async()=>setQuestion(...args))
  const find=selector=>shadow.querySelector(selector)
  const button=label=>[...shadow.querySelectorAll('button')].find(b=>b.textContent===label)
  const pick=i=>click(find('.quiz [data-kbdrow="'+i+'"]'))
  const submit=()=>find('.quiz form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}))
  async function reopen(){
    await click(find('[aria-label="关闭课堂"]'))
    shadow=(await app.open('甲')).shadow
  }
  function blocked(){
    assert.ok(!find('.quiz [aria-checked=true]'),'the old letter must not select a new answer')
    assert.ok(find('.quiz [type=submit]').hasAttribute('disabled'))
    assert.ok(find('.quiz [role=alert]'))
  }
  write(initial)
  await replace(question)
  return {...app,write,raw,saved,replace,find,button,pick,submit,blocked,reopen}
}

test('same-ID option reorder needs explicit confirmation, survives cancel and reopening, and submits exactly the old text',async t=>{
  const c=await classroom(t)
  await c.pick(0)
  const old=c.raw()
  await c.replace(swapped)
  c.blocked()
  await act(async()=>{c.submit()})
  assert.equal(c.prompts.length,0)
  await click(c.button('核对旧稿'))
  assert.match(c.find('.quiz [role=alert]').textContent,/A\. 5/u)
  await click(c.button('取消'))
  assert.equal(c.raw(),old)
  await c.reopen()
  c.blocked()
  assert.equal(c.raw(),old)
  await click(c.button('核对旧稿'))
  await click(c.button('按原文改选 B'))
  assert.deepEqual(c.saved().picks,['B'])
  for(const [field,value] of Object.entries(seed))assert.equal(c.saved()[field],value)
  const gate=c.pause('甲','prompt')
  await act(async()=>{c.submit()})
  const text=c.prompts[0].content[0].text
  assert.equal(text,'【作答 #2】\n选择：B. 5\n把握度：90%\n思路：2+3=5')
  await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
  await c.replace(swapped,{event:{seq:3,type:'user/message',data:{source:{kind:'user'},content:text}}})
  assert.equal(c.saved().question,seed.question)
  assert.deepEqual(c.saved().picks,[])
})

test('a restored original card reuses the exact draft, while a changed prompt or mode needs a new choice',async t=>{
  const c=await classroom(t)
  await c.pick(0)
  const old=c.raw()
  for(const replacement of [swapped.replace('2+3','3+1'),swapped.replace('单选','多选'),swapped.replace('A. 4','A. 0')]){
    await c.replace(replacement)
    c.blocked()
    await click(c.button('核对旧稿'))
    assert.doesNotMatch(c.find('.quiz [role=alert]').textContent,/按原文改选/u)
    assert.equal(c.raw(),old)
    await c.replace(quiz)
    assert.equal(c.find('.quiz [aria-checked=true]')?.getAttribute('aria-label'),'A 5')
    assert.equal(c.raw(),old)
  }
})

test('labels shared by several options do not infer a new selection',async t=>{
  const c=await classroom(t,seed,quiz+'\nC. 5')
  await c.pick(0)
  await c.replace(swapped+'\nC. 5')
  c.blocked()
  await click(c.button('核对旧稿'))
  assert.doesNotMatch(c.find('.quiz [role=alert]').textContent,/按原文改选/u)
  await c.pick(2)
  assert.deepEqual(c.saved().picks,['C'])
  assert.equal(c.saved().thought,seed.thought)
})

test('a legacy letter alone has no known meaning, so opening and cancelling keep the complete original',async t=>{
  const legacy={...seed,picks:['A']}
  const c=await classroom(t,legacy,swapped)
  c.blocked()
  await click(c.button('核对旧稿'))
  assert.doesNotMatch(c.find('.quiz [role=alert]').textContent,/按原文改选/u)
  await click(c.button('取消'))
  assert.equal(c.raw(),JSON.stringify(legacy))
  await c.pick(1)
  assert.deepEqual(c.saved().picks,['B'])
  assert.equal(c.saved().thought,seed.thought)
})

test('a changed draft revision during preflight blocks the stale submission and preserves both edits',async t=>{
  const c=await classroom(t)
  await c.pick(0)
  const later={...c.saved(),picks:['B'],thought:'另一窗口的分析',revision:'later'}
  await act(async()=>{c.submit();c.write(later)})
  assert.equal(c.prompts.length,0)
  assert.deepEqual(c.saved(),later)
  assert.equal(c.find('#lh-answer').defaultValue,seed.thought)
  await click(c.button('载入另一窗口草稿'))
  assert.equal(c.find('#lh-answer').defaultValue,later.thought)
  assert.deepEqual(c.saved(),later)
})

test('a late receipt for an earlier card cannot lock or clear its replacement',async t=>{
  const c=await classroom(t)
  await c.pick(0)
  const old=c.raw()
  const gate=c.pause('甲','prompt')
  await act(async()=>{c.submit()})
  await act(async()=>gate.resolve({ok:true,value:{accepted:true}}))
  await c.replace(quiz.replace('2+3','3+2'))
  c.blocked()
  assert.ok(!c.find('.quiz [role=status]'))
  assert.equal(c.raw(),old)
  await c.pick(1)
  assert.deepEqual(c.saved().picks,['B'])
})

function windows(t){
  const saved=Object.getOwnPropertyDescriptor(globalThis,'window')
  const data=new Map([[key,JSON.stringify(seed)]])
  globalThis.window={localStorage:{getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)}}
  t.after(()=>saved?Object.defineProperty(globalThis,'window',saved):Reflect.deleteProperty(globalThis,'window'))
  return {first:openDraft(key),second:openDraft(key),read:()=>JSON.parse(data.get(key))}
}

test('disjoint edits in different windows merge without overwriting a later follow-up',t=>{
  const {first,second,read}=windows(t)
  first.edit({question:'较新的追问'})
  second.edit({confidence:70})
  assert.equal(read().question,'较新的追问')
  assert.equal(read().confidence,70)
  assert.equal(read().thought,seed.thought)
})

test('competing edits require a decision against the latest stored revision',t=>{
  const {first,second,read}=windows(t)
  first.edit({thought:'甲'})
  second.edit({thought:'乙'})
  assert.equal(read().thought,'甲')
  const stale=second.getSnapshot()
  assert.equal(stale.value.thought,'乙')
  assert.equal(stale.other.value.thought,'甲')
  first.edit({thought:'丙'})
  second.resolve(stale,true)
  assert.equal(read().thought,'丙')
  assert.equal(second.getSnapshot().other.value.thought,'丙')
  second.resolve(second.getSnapshot(),true)
  assert.equal(read().thought,'乙')
  assert.equal(read().question,seed.question)
})

test('multi-select recovery preserves all chosen labels in a unique permutation',async t=>{
  const c=await classroom(t,seed,quiz.replace('单选','多选')+'\nC. 7')
  await c.pick(0)
  await c.pick(1)
  await c.replace('### 随堂题 · 多选\n2+3？\nA. 4\nB. 7\nC. 5')
  c.blocked()
  await click(c.button('核对旧稿'))
  await click(c.button('按原文改选 C、A'))
  assert.deepEqual(c.saved().picks,['C','A'])
  assert.equal(c.saved().question,seed.question)
})

test('a previously typed open answer stays readable until explicitly associated with the new question',async t=>{
  const c=await classroom(t,seed,'### 随堂题 · 简答\n2+3？')
  c.blocked()
  await click(c.button('保留文字，继续作答'))
  const raw=c.raw()
  await c.replace('### 随堂题 · 简答\n2+4？')
  c.blocked()
  assert.equal(c.raw(),raw)
  assert.equal(c.find('#lh-answer').defaultValue,seed.thought)
  await c.replace('### 随堂题 · 简答\n2+3？')
  assert.ok(!c.find('.quiz [type=submit]').hasAttribute('disabled'))
  assert.equal(c.raw(),raw)
})

test('another window cannot revive a stale selection when changing the unknown flag',t=>{
  const {first,second,read}=windows(t)
  first.edit({picks:['B'],dontKnow:false})
  second.edit({dontKnow:true})
  assert.deepEqual(read().picks,['B'])
  assert.equal(second.getSnapshot().other.value.dontKnow,false)
  second.resolve(second.getSnapshot(),false)
  assert.deepEqual(second.getSnapshot().value.picks,['B'])
})

test('a transient read error never overwrites an unseen edit, even while deciding a conflict',t=>{
  const {first,second,read}=windows(t)
  first.edit({thought:'另一窗口'})
  const storage=window.localStorage
  const get=storage.getItem
  const unavailable=()=>{throw Error('offline')}
  storage.getItem=unavailable
  second.edit({confidence:70})
  assert.equal(read().thought,'另一窗口')
  assert.equal(second.getSnapshot().value.confidence,70)
  storage.getItem=get
  second.edit({question:'保留这个追问'})
  assert.equal(second.getSnapshot().other.value.thought,'另一窗口')
  storage.getItem=unavailable
  second.resolve(second.getSnapshot(),true)
  assert.equal(read().thought,'另一窗口')
  assert.equal(second.getSnapshot().value.question,'保留这个追问')
  storage.getItem=get
  second.resolve(second.getSnapshot(),true)
  assert.equal(read().question,'保留这个追问')
  assert.equal(read().confidence,70)
})

test('a failed local save and a competing edit both remain visible after storage recovers',t=>{
  const {first,second,read}=windows(t)
  const storage=window.localStorage
  const set=storage.setItem
  storage.setItem=()=>{throw Error('full')}
  first.edit({thought:'内存中'})
  storage.setItem=set
  second.edit({thought:'磁盘上'})
  first.edit({question:'为什么？'})
  assert.equal(read().thought,'磁盘上')
  assert.equal(first.getSnapshot().other.value.thought,'磁盘上')
  assert.equal(first.getSnapshot().value.thought,'内存中')
})
