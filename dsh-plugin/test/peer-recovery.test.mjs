import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {act} from 'react'
import {editDraft,finishDraft,listDrafts} from '../sync/answer-drafts.mjs'
import {fixture} from './studio-fixture.mjs'

const answer={picks:[0],thinking:'逐项检查',text:'',confidence:70,dontKnow:false,followup:''}
const card={stem:'选出偶数。',options:['2','3','4'],multi:true,confidence:true,canSkip:true}
const native={source:'a'.repeat(64),channel:'desktop',occurrence:'call1',card}
const click=el=>act(async()=>el.click())

// Delay either side of a real SQLite transaction. A poll can see the
// original revision before delivery, or the new one before the reply.
async function lesson(t){
  const db=new DatabaseSync(':memory:')
  db.exec("CREATE TABLE course(id TEXT PRIMARY KEY); INSERT INTO course VALUES('c');"+
    'CREATE TABLE source(id TEXT PRIMARY KEY,course TEXT,channel TEXT)')
  db.prepare("INSERT INTO source VALUES (?,'c','desktop')").run(native.source)
  const read=()=>listDrafts(db,'c',native).own
  function write(command,owner){
    db.exec('BEGIN IMMEDIATE')
    try{return editDraft(db,'c',command,owner)}
    finally{db.exec('COMMIT')}
  }
  function other(op,value){
    const {id,rev:base}=read()
    assert.ok(write({id,base,op,value},native).ok)
  }
  other('save',answer)
  let before,after,offline=false
  const writes=[],polls=new Set(),delayed=new Set()
  const timers={
    setInterval(fn){polls.add(fn);return fn},
    clearInterval(fn){polls.delete(fn)},
    setTimeout(fn,ms,...args){
      if(ms!==320)return setTimeout(fn,ms,...args)
      delayed.add(fn)
      return fn
    },
    clearTimeout(fn){if(!delayed.delete(fn))clearTimeout(fn)},
  }
  const connection={isLoopback:true,rpc:{async call(api,name,payload){
    const reply=value=>({ok:true,value})
    if(payload.action==='view')return reply({answerDrafts:true,rows:[],mastery:[],passed:[]})
    if(payload.action==='list')return reply([])
    if(payload.directory!=='DSHLearn/甲')return reply({items:[]})
    const {command}=payload
    if(command.op==='list')return reply(listDrafts(db,'c'))
    writes.push(command.op)
    if(offline)throw Error('offline')
    if(before){const gate=before;before=undefined;await gate.promise}
    const result=write(command)
    if(after){const gate=after;after=undefined;await gate.promise}
    return reply(result)
  }}}
  const app=await fixture(t,{connection,timers})
  t.after(()=>db.close())
  // Support browser-style enumeration without depending on the storage keys.
  const storage=app.localStorage,keys=new Set()
  const {setItem,removeItem}=storage
  storage.setItem=(key,value)=>{setItem(key,value);keys.add(key)}
  storage.removeItem=key=>{removeItem(key);keys.delete(key)}
  storage.key=index=>[...keys][index]??null
  Object.defineProperty(storage,'length',{get:()=>keys.size})
  let root=app.shadow
  const panel=()=>root.querySelector('[data-testid="shared-answer"]')
  const selected=()=>[...panel().querySelectorAll('[data-peer-choice][aria-checked="true"]')]
    .map(el=>Number(el.getAttribute('data-peer-choice')))
  return {read,other,writes,prompts:app.prompts,selected,
    choose:i=>click(panel().querySelector('[data-peer-choice="'+i+'"]')),
    save:()=>click([...panel().querySelectorAll('button')].find(b=>b.textContent==='保存草稿')),
    close:()=>click(root.querySelector('[aria-label="关闭课堂"]')),
    reopen:async()=>{root=(await app.open('甲')).shadow},
    poll:()=>act(async()=>{for(const fn of [...polls])fn()}),
    tick:()=>act(async()=>{for(const fn of [...delayed]){delayed.delete(fn);fn()}}),
    alert:()=>root.querySelector('[aria-label="跨端草稿"] [role="alert"]')?.textContent,
    stall:()=>before=Promise.withResolvers(),delayReply:()=>after=Promise.withResolvers(),
    disconnect:value=>{offline=value},
    retire:()=>finishDraft(db,'c',native.source,native.occurrence)}
}

for(const path of ['save','poll','reopen']){
  test('a delayed save cannot silently undo a later deselection after '+path,async t=>{
    const h=await lesson(t)
    const gate=h.stall()
    await h.choose(2)
    await h.close()
    assert.deepEqual(h.writes,['save'])
    await h.reopen()
    assert.deepEqual(h.selected(),[0,2])
    await h.choose(2)
    assert.deepEqual(h.selected(),[0])
    if(path==='save')await h.save()
    if(path==='poll')await h.poll()
    if(path==='reopen'){await h.close();await h.reopen()}
    await act(async()=>gate.resolve())
    await h.poll()
    if(h.alert())assert.match(h.alert(),/核对|草稿不同/u)
    else assert.deepEqual(h.selected(),[0])
    assert.equal(h.prompts.length,0)
  })
}

for(const [kind,index] of [['multiple choices',2],['thinking alone',0],['unknown with thinking',3]]){
  test('offline '+kind+' remains copyable after another client finishes the question and the editor reopens',async t=>{
    const h=await lesson(t)
    h.disconnect(true)
    await h.choose(index)
    await h.close()
    h.other('claim',{...answer,picks:[1],thinking:'另一端'})
    h.retire()
    h.disconnect(false)
    await h.reopen()
    await h.poll()
    assert.match(h.alert()??'',/逐项检查/u)
    assert.equal(h.read().state,'closed')
    assert.deepEqual(h.writes,['save'])
    assert.equal(h.prompts.length,0)
  })
}

test('a delayed acknowledgement cannot clear an edit made after reopening',async t=>{
  const h=await lesson(t)
  const gate=h.delayReply()
  await h.choose(2)
  await h.close()
  await h.reopen()
  await h.choose(1)
  await act(async()=>gate.resolve())
  await h.tick()
  await h.poll()
  assert.deepEqual(h.read().value.picks,[0,2,1])
  assert.deepEqual(h.selected(),[0,1,2])
})

test('a queue that beats the detached save keeps both versions for review',async t=>{
  const h=await lesson(t)
  const gate=h.stall()
  await h.choose(2)
  await h.close()
  h.other('queue',{...answer,picks:[1],thinking:'另一端'})
  await act(async()=>gate.resolve())
  await h.reopen()
  await h.poll()
  assert.match(h.alert()??'',/逐项检查/u)
  assert.match(h.alert(),/另一端/u)
  assert.equal(h.read().state,'queued')
  assert.deepEqual(h.read().value.picks,[1])
  assert.equal(h.prompts.length,0)
})
