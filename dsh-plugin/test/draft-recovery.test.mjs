import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {openDraft} from '../src/draft.js'
import {fixture} from './studio-fixture.mjs'

const key=JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','甲',2])
const click=button=>act(async()=>button.click())
async function lesson(t){
  const app=await fixture(t)
  const {localStorage,bindings}=app
  let {shadow}=app
  const events=bindings.get('甲').eventSource
  const first=events.getSnapshot().entries[0]
  const question={event:{seq:2,type:'assistant/message',data:{message:{content:'### 随堂题 · 单选\n2+3？\nA. 5\nB. 4'}}}}
  const show=visible=>act(async()=>events.publish({entries:visible?[first,question]:[first]}))
  const find=selector=>shadow.querySelector(selector)
  const button=label=>[...shadow.querySelectorAll('button')].find(b=>b.textContent===label)
  const choose=i=>click(find('.quiz [data-kbdrow="'+i+'"]'))
  const save=value=>localStorage.setItem(key,JSON.stringify(value))
  const read=()=>JSON.parse(localStorage.getItem(key))
  save({thought:'先凑十',question:'为什么不是 4？'})
  await show(true)
  await choose(0)
  const original=read()
  const external={...original,picks:['B'],question:'画图呢？',revision:'different'}
  async function conflict(){
    save(external)
    await choose(0)
    assert.deepEqual(read(),external)
  }
  async function reopen(){
    await click(find('[aria-label="关闭课堂"]'))
    shadow=(await app.open('甲')).shadow
  }
  return {...app,find,button,choose,read,save,show,conflict,reopen,original,external}
}

test('the learner can compare both complete drafts including unsent follow-ups and the original choices',async t=>{
  const c=await lesson(t)
  await c.conflict()
  const boxes=[...c.shadow.querySelectorAll('.draft-versions textarea')]
  assert.equal(boxes.length,2)
  for(const [i,box] of boxes.entries()){
    assert.ok([...box.attributes].some(a=>a.name.toLowerCase()==='readonly'))
    const preview=box.defaultValue
    assert.match(preview,i?/^选择　B\. 4\n追问　画图呢？/u:/^选择　A\. 5\n追问　为什么不是 4？/u)
    assert.ok(preview.includes('2+3？') && preview.includes('先凑十') && preview.includes('50%'))
  }
  await click(c.button('用本窗口草稿覆盖'))
  const saved=c.read()
  assert.equal(saved.question,c.original.question)
  assert.deepEqual(saved.picks,['A'])
  assert.equal(c.find('.draft-versions'),null)
  assert.equal(c.prompts.length,0)
})

for(const path of ['temporary journal gap','switch away and back','close and reopen the classroom']){
  test('a local conflict survives a '+path+' and still checks the latest disk revision',async t=>{
    const c=await lesson(t)
    await c.conflict()
    if(path==='temporary journal gap'){
      await c.show(false)
      assert.equal(c.find('.draft-versions'),null)
      await c.show(true)
    }else if(path==='switch away and back'){
      await c.click('乙')
      assert.equal(c.title(),'乙')
      assert.equal(c.find('.draft-versions'),null)
      await c.click('甲')
      assert.equal(c.title(),'甲')
    }else await c.reopen()
    assert.match(c.find('.draft-versions textarea').defaultValue,/为什么不是 4？/u)
    assert.deepEqual(c.read(),c.external)
    const newest={...c.external,question:'另一个追问',revision:'third'}
    c.save(newest)
    await click(c.button('用本窗口草稿覆盖'))
    assert.deepEqual(c.read(),newest)
    assert.ok(c.button('载入另一窗口草稿'))
    await click(c.button('载入另一窗口草稿'))
    assert.equal(c.find('.draft-versions'),null)
    assert.equal(c.find('.quiz [aria-checked=true]').getAttribute('aria-label'),'B 4')
    await c.reopen()
    assert.equal(c.find('.draft-versions'),null)
    assert.deepEqual(c.read(),newest)
  })
}

test('an unsuccessful write survives a class change and permits saving when storage recovers',async t=>{
  const c=await lesson(t)
  const persist=c.localStorage.setItem
  c.localStorage.setItem=()=>{throw Error('full')}
  await c.choose(1)
  assert.deepEqual(c.read(),c.original)
  c.localStorage.setItem=persist
  await c.click('乙')
  await c.click('甲')
  assert.equal(c.find('.quiz [aria-checked=true]').getAttribute('aria-label'),'B 4')
  assert.match(c.find('[role=alert]').textContent,/无法暂存/u)
  await c.choose(1)
  assert.deepEqual(c.read().picks,['B'])
  assert.equal(c.read().question,c.original.question)
  await c.reopen()
  assert.equal(c.find('[role=alert]'),null)
})

test('only unresolved snapshots are retained and a late receipt cannot discard a newer local conflict',t=>{
  const prior=Object.getOwnPropertyDescriptor(globalThis,'window')
  const storage=new Map(),pending=new Map()
  globalThis.window={localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)}}
  t.after(()=>prior?Object.defineProperty(globalThis,'window',prior):Reflect.deleteProperty(globalThis,'window'))
  const old=openDraft(key,pending)
  for(let i=0;i<100;i++)openDraft('test-'+i,pending).edit({thought:'草稿'})
  old.edit({thought:'原稿'})
  assert.equal(pending.size,0)
  const receipt=old.getSnapshot()
  const a=openDraft(key,pending),b=openDraft(key,pending)
  a.edit({thought:'甲'})
  b.edit({thought:'乙'})
  assert.equal(pending.size,1)
  old.finish(receipt,'answer')
  assert.equal(pending.get(key).value.thought,'乙')
  const reopened=openDraft(key,pending)
  reopened.resolve(reopened.getSnapshot(),false)
  assert.equal(pending.size,0)
  assert.equal(reopened.getSnapshot().value.thought,'甲')
})
