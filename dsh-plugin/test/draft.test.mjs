import assert from 'node:assert/strict'
import test from 'node:test'
import {openDraft,withSubmissionDeadline} from '../src/draft.js'

const key=JSON.stringify(['lh-draft-v1','w','C:/示例','s',7])
const saved={picks:['A'],dontKnow:false,thought:'等差',confidence:70,question:'为什么？'}
function fixture(t,initial=saved) {
  const prior=Object.getOwnPropertyDescriptor(globalThis,'window')
  const data=new Map([[key,JSON.stringify(initial)]])
  const localStorage={
    getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)
  }
  globalThis.window={localStorage}
  t.after(()=>prior?Object.defineProperty(globalThis,'window',prior):Reflect.deleteProperty(globalThis,'window'))
  return {data,localStorage,read:()=>JSON.parse(data.get(key)??null)}
}

test('v1 opens without writes and recovers fields independently, including old conflicting choices',t=>{
  const {data,read}=fixture(t)
  assert.deepEqual(openDraft(key).getSnapshot().value,saved)
  assert.deepEqual(read(),saved)
  const partial={picks:['B','C'],confidence:35,thought:'我的旧思路',dontKnow:'false'}
  data.set(key,JSON.stringify(partial))
  const {value,warning}=openDraft(key).getSnapshot()
  assert.deepEqual(value,{picks:['B','C'],confidence:50,thought:partial.thought,dontKnow:false,question:''})
  assert.match(warning,/核对/u)
  assert.deepEqual(read(),partial)
  data.set(key,'{"bad')
  assert.match(openDraft(key).getSnapshot().warning,/无法读取/u)
  assert.equal(data.get(key),'{"bad')
})

test('editing an older entry creates a v1-compatible revision and unsubmitted fields survive acceptance',t=>{
  const {read}=fixture(t)
  const draft=openDraft(key)
  const ticket=draft.getSnapshot()
  draft.finish(ticket,'answer')
  assert.deepEqual(read().picks,[])
  assert.equal(read().question,saved.question)
  assert.equal(read().thought,'')
  assert.ok(read().revision)
  draft.edit(saved)
  const updated=draft.getSnapshot()
  draft.finish(updated,'question')
  assert.deepEqual(openDraft(key).getSnapshot().value,{...saved,question:''})
  draft.finish(draft.getSnapshot(),'answer')
  assert.equal(read(),null)
})

test('a late receipt cannot clear a later local edit, including an undo back to the same data',t=>{
  const {read}=fixture(t)
  const draft=openDraft(key)
  const ticket=draft.getSnapshot()
  draft.edit({thought:'补充'})
  draft.edit({thought:saved.thought})
  draft.finish(ticket,'chat')
  assert.deepEqual(draft.getSnapshot().value,saved)
  assert.ok(read().revision)
  draft.finish(draft.getSnapshot(),'chat')
  assert.equal(read(),null)
})

test('a stale receipt respects another window, changed, reverted, removed or unreadable',t=>{
  const {data,read}=fixture(t)
  for(const replacement of ['new','undo','removed','corrupt']){
    data.set(key,JSON.stringify(saved))
    const local=openDraft(key),other=openDraft(key)
    other.edit({question:'更晚的追问'})
    if(replacement==='undo')other.edit({question:saved.question})
    if(replacement==='removed')data.delete(key)
    if(replacement==='corrupt')data.set(key,'{')
    const latest=data.get(key)
    local.finish(local.getSnapshot(),'question')
    assert.equal(data.get(key),latest)
    if(replacement==='new')assert.equal(local.getSnapshot().value.question,read().question)
    if(replacement==='undo')assert.ok(read().revision)
  }
})

test('storage failures preserve both last known disk copy and the unsaved edits in memory',t=>{
  const {read,localStorage}=fixture(t)
  const draft=openDraft(key)
  const fail=()=>{throw Error('storage unavailable')}
  localStorage.setItem=fail
  draft.edit({thought:'内存中的修改'})
  draft.finish(draft.getSnapshot(),'answer')
  assert.match(draft.getSnapshot().warning,/无法暂存/u)
  assert.equal(draft.getSnapshot().value.thought,'内存中的修改')
  assert.deepEqual(read(),saved)
  const other=openDraft(key)
  localStorage.getItem=fail
  other.finish(other.getSnapshot(),'chat')
  assert.deepEqual(read(),saved)
  assert.match(openDraft(key).getSnapshot().warning,/无法暂存/u)
})

test('the deadline covers a host that ignores abort and cannot turn a late result into acceptance',async()=>{
  const parent=new AbortController()
  const gate=Promise.withResolvers()
  let child
  const sending=withSubmissionDeadline(parent.signal,signal=>{child=signal;return gate.promise},5)
  await assert.rejects(sending,/确认超时/u)
  assert.equal(child.aborted,true)
  assert.equal(parent.signal.aborted,false)
  gate.resolve(true)
  assert.equal(await withSubmissionDeadline(parent.signal,async()=>true),true)
})

test('closing a lesson cancels both in-flight and not-yet-started work',async()=>{
  const parent=new AbortController()
  let calls=0
  const run=()=>withSubmissionDeadline(parent.signal,()=>{calls++;return new Promise(()=>{})})
  const first=run()
  parent.abort(Error('closed'))
  await assert.rejects(first,/closed/)
  await assert.rejects(run(),/closed/)
  assert.equal(calls,1)
})
