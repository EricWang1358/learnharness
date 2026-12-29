import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {answerLink,blankAnswer} from '../src/answer-link.js'
import {editDraft,listDrafts} from '../sync/answer-drafts.mjs'

const value={...blankAnswer(),text:'十六'}
const native={source:'a'.repeat(64),channel:'plugin',occurrence:'甲:2',
  card:{stem:'八加八',options:[],multi:false,confidence:true,canSkip:true}}

// Hold a snapshot or a winning reservation after the SQLite transaction.
// The renderer can still receive a click, leave, or suspend in the meantime.
function classroom(t,queued=true,peer=false){
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec("CREATE TABLE course(id TEXT PRIMARY KEY); INSERT INTO course VALUES('c');"+
    'CREATE TABLE source(id TEXT PRIMARY KEY,course TEXT,channel TEXT)')
  db.prepare("INSERT INTO source VALUES (?,'c','plugin')").run(native.source)
  const read=(owner=native)=>listDrafts(db,'c',owner).own
  function write(command,owner){
    db.exec('BEGIN IMMEDIATE')
    try{return editDraft(db,'c',command,owner)}
    finally{db.exec('COMMIT')}
  }
  function other(op,answer=value){
    const {id,rev:base}=read()
    return write({op,id,base,value:answer},native).row
  }
  other('save')
  if(queued)other('queue')
  const sent=[],changes=[],requests=[]
  const link=answerLink(snapshot=>changes.push(snapshot))
  let gate
  function hold(op){
    const start=Promise.withResolvers(),resume=Promise.withResolvers()
    gate={op,start,resume}
    return {started:start.promise,finish:resume.resolve}
  }
  const options={value:peer?undefined:value,
    replace:next=>{options.value=next},
    submit:next=>{sent.push(next);return true},
    async rpc(command){
      const owner=peer?undefined:native
      requests.push(command.op)
      const result=command.op==='list'?listDrafts(db,'c',owner):write(command,owner)
      if(command.op===gate?.op){
        const {start,resume}=gate
        gate=undefined
        start.resolve()
        await resume.promise
      }
      return result
    }}
  link.start(options)
  return {read,write,other,hold,link,options,sent,requests,last:()=>changes.at(-1)}
}

test('withdrawal takes priority over an older list even if the original classroom resumes',async t=>{
  const h=classroom(t)
  h.options.paused=true
  await h.link.refresh()
  const gate=h.hold('list')
  const reading=h.link.refresh()
  await gate.started
  const cancel=h.link.change(h.last().own,'cancel')
  h.options.paused=false
  // No claim or round trip through the stale read is needed to withdraw.
  assert.deepEqual(h.requests,['list','list','cancel'])
  assert.ok((await cancel).ok)
  gate.finish()
  await reading
  assert.equal(h.last().own.state,'editing')
  assert.deepEqual(h.sent,[])
  assert.equal(h.read().state,'editing')
})

for(const reply of ['lost request','lost receipt','new queue']){
  test('a failed withdrawal protects only the reviewed revision: '+reply,async t=>{
    const h=classroom(t)
    h.options.paused=true
    await h.link.refresh()
    const old=h.last().own
    const rpc=h.options.rpc
    h.options.rpc=async command=>{
      if(reply==='lost receipt')await rpc(command)
      throw Error('offline')
    }
    assert.equal(await h.link.change(old,'cancel'),false)
    assert.deepEqual(h.last().withdrawFailedIds,[old.id])
    assert.equal(h.last().failed,false)
    h.options.rpc=rpc
    h.options.paused=false
    if(reply==='new queue'){
      h.other('cancel')
      h.other('queue')
    }
    await h.link.refresh()
    await h.link.refresh()
    if(reply==='lost request'){
      assert.deepEqual(h.last().withdrawFailedIds,[old.id])
      assert.equal(h.read().state,'queued')
      assert.ok((await h.link.change(h.last().own,'cancel')).ok)
    }
    assert.deepEqual(h.last().withdrawFailedIds,[])
    assert.deepEqual(h.sent,reply==='new queue'?[value]:[])
    assert.equal(h.read().state,reply==='new queue'?'sending':'editing')
  })
}

test('failed withdrawals on two cards can be retried independently',async t=>{
  const h=classroom(t,true,true)
  const second={...native,occurrence:'乙:1'}
  const {id}=h.read(second)
  const saved=h.write({op:'save',id,base:null,value},second).row
  h.write({op:'queue',id,base:saved.rev})
  await h.link.refresh()
  const [first,last]=h.last().items
  const rpc=h.options.rpc
  h.options.rpc=async()=>{throw Error('offline')}
  await Promise.all([h.link.change(first,'cancel'),h.link.change(last,'cancel')])
  h.options.rpc=rpc
  await h.link.refresh()
  assert.deepEqual(h.last().withdrawFailedIds,[first.id,last.id])
  await h.link.change(last,'cancel')
  assert.deepEqual(h.last().withdrawFailedIds,[first.id])
  assert.equal(h.read().state,'queued')
  assert.equal(h.read(second).state,'editing')
})

for(const op of ['queue','cancel']){
  test(op+' uses the reviewed revision and returns the receipt after an immediate course switch',async t=>{
    const h=classroom(t,op==='cancel',true)
    await h.link.refresh()
    const old=h.last()
    const gate=h.hold('list')
    const reading=h.link.refresh()
    await gate.started
    const remote=h.hold(op)
    const confirmed={...value,text:'16'}
    const action=h.link.change(old.items[0],op,confirmed)
    h.link.stop()
    assert.deepEqual(h.requests,['list','list',op])
    await remote.started
    remote.finish()
    gate.finish()
    await reading
    const result=await action
    assert.ok(result.ok)
    assert.deepEqual(result.row,h.read())
    assert.deepEqual(h.read().value,op==='queue'?confirmed:value)
    assert.equal(h.read().state,op==='queue'?'queued':'editing')
    assert.equal(h.last(),old,'a detached receipt cannot update the new course')
  })
}

for(const reason of ['paused','privateInput','reviewLocal','stop','voice']){
  test('an auto-claim interrupted by '+reason+' before dispatch preserves its queue',async t=>{
    const h=classroom(t)
    const before=h.read()
    const gate=h.hold('claim')
    const reading=h.link.refresh()
    await gate.started
    const held=h.read()
    assert.equal(held.state,'sending')
    if(reason==='stop')h.link.stop()
    else if(reason==='voice')h.options.value={...value,text:'本地转写'}
    else h.options[reason]=true
    gate.finish()
    await reading
    assert.deepEqual(h.requests,['list','claim','release'])
    assert.deepEqual(h.sent,[])
    const restored=h.read()
    assert.equal(restored.state,'queued')
    assert.deepEqual(restored.value,before.value)
    assert.notEqual(restored.rev,before.rev)
    assert.equal(h.write({op:'release',id:held.id,base:held.rev,requeue:true},native).ok,false)
    if(reason==='voice'){
      assert.ok(h.last().conflict)
      assert.equal(h.options.value.text,'本地转写')
      return
    }
    if(reason!=='stop')h.options[reason]=false
    h.link.start(h.options)
    await h.link.refresh()
    await h.link.refresh()
    assert.deepEqual(h.sent,[value])
  })
}

test('a manual claim cannot become an automatic hand-in through a release',t=>{
  const h=classroom(t,false)
  const {id,rev:base}=h.other('claim')
  assert.equal(h.write({op:'release',id,base,requeue:true},native).ok,false)
  assert.equal(h.read().state,'sending')
  assert.equal(h.write({op:'release',id,base},native).row.state,'editing')
})

test('the public refusal callback cannot requeue a dispatched answer from an incidental argument',async t=>{
  for(const argument of [new Event('click'),Error('refused'),true]){
    const h=classroom(t)
    await h.link.refresh()
    assert.equal(h.read().state,'sending')
    await h.link.release(argument)
    await h.link.refresh()
    assert.equal(h.read().state,'editing')
    assert.deepEqual(h.sent,[value])
  }
})

for(const lost of [true,false]){
  test('an auto-claim is never requeued after '+(lost?'a lost receipt':'a definitive refusal'),async t=>{
    const h=classroom(t)
    h.options.submit=()=>{if(lost)throw Error('lost');return false}
    await h.link.refresh()
    await h.link.refresh()
    assert.equal(h.read().state,lost?'sending':'editing')
    assert.equal(h.requests.filter(op=>op==='claim').length,1)
  })
}

test('a paused receipt and its withdrawal do not advance the local editing base',async t=>{
  const h=classroom(t,false)
  await h.link.refresh()
  h.options.paused=true
  const incoming=h.other('queue',{...value,text:'另一端'})
  await h.link.refresh()
  assert.deepEqual(h.last().pending,incoming)
  await h.link.change(incoming,'cancel')
  assert.equal(h.last().pending.state,'editing')
  assert.deepEqual(h.last().pending.value,incoming.value)
  assert.deepEqual(h.options.value,value)
  h.options.value={...value,text:'本地转写'}
  assert.equal(await h.link.flush(),false)
  h.options.paused=false
  await h.link.refresh()
  assert.equal(h.last().pending,undefined)
  assert.ok(h.last().conflict)
  assert.deepEqual(h.read().value,incoming.value)
})
