import assert from 'node:assert/strict'
import test from 'node:test'
import {answerLink,blankAnswer} from '../src/answer-link.js'

const value=text=>({...blankAnswer(),text})
const empty={id:'card',rev:null,state:'empty',channel:'desktop',card:{stem:'8+8',options:[]}}
const row=(text,rev,state='editing')=>({...empty,value:value(text),rev,state})
function fixture(own,local){
  const ops=[],sent=[],seen=[]
  const link=answerLink(state=>seen.push(state))
  const options={
    value:local,
    replace:v=>{options.value=v;link.start(options)},
    submit:v=>{sent.push(v);return true},
    rpc:async cmd=>{
      ops.push(cmd.op)
      if(cmd.op==='list')return {items:[],own}
      if(own.rev!==cmd.base||own.state==='closed')return {ok:false,row:own}
      own={...own,state:cmd.op==='claim'?'sending':'editing',value:cmd.value??own.value,rev:'r'+ops.length}
      return {ok:true,row:own}
    }
  }
  link.start(options)
  return {link,ops,sent,options,get:()=>own,peer:r=>{own=r},last:()=>seen.at(-1)}
}

test('a v1 local answer migrates once, an unknown peer edit needs a decision and overwrite remains conditional',async()=>{
  const f=fixture(empty,value('first'))
  await f.link.refresh()
  await f.link.refresh()
  assert.deepEqual(f.ops,['list','save','list'])
  f.options.value=value('second')
  f.peer(row('third','v3'))
  await f.link.flush()
  assert(f.last().conflict)
  assert.equal(await f.link.claim(),false)
  f.peer(row('fourth','v4'))
  await f.link.resolve(f.last().own,true)
  assert(f.last().conflict)
  assert.equal(f.get().value.text,'fourth')
  await f.link.resolve(f.last().own,true)
  assert.equal(f.get().value.text,'second')
  assert(!f.last().conflict)
})
test('a queued answer does not replace a different unverified local v1 answer or dispatch until reviewed',async()=>{
  const f=fixture(row('16','v1','queued'),value('14'))
  await f.link.refresh()
  assert(f.last().conflict)
  assert.deepEqual(f.sent,[])
  await f.link.resolve(f.last().own,false)
  f.link.start(f.options)
  f.options.paused=true
  await f.link.refresh()
  assert.deepEqual(f.sent,[])
  f.options.paused=false
  await f.link.refresh()
  await f.link.refresh()
  assert.deepEqual(f.sent,[value('16')])
  assert.equal(f.get().state,'sending')
  f.peer({...empty,rev:'closed',state:'closed'})
  await f.link.refresh()
  assert.equal(f.options.value,undefined)
  assert.equal(await f.link.claim(value('17')),false)
})
test('claim completed after navigation releases only its own unsent revision',async()=>{
  const f=fixture(row('16','v1'),value('16'))
  await f.link.refresh()
  const original=f.options.rpc
  f.options.rpc=async cmd=>{
    if(cmd.op==='claim')f.link.stop()
    return original(cmd)
  }
  assert.equal(await f.link.claim(),false)
  assert.deepEqual(f.ops,['list','claim','release'])
  assert.equal(f.get().state,'editing')
  assert.deepEqual(f.sent,[])
})
test('explicit refusal after teardown can release but an ambiguous result never auto-retries',async()=>{
  const f=fixture(row('16','v1'),value('16'))
  await f.link.refresh()
  assert.equal(await f.link.claim(),true)
  f.link.stop()
  await f.link.release()
  assert.equal(f.get().state,'editing')
  const second=fixture(row('16','v2','queued'),value('16'))
  second.options.submit=()=>{throw Error('response lost')}
  await second.link.refresh()
  await second.link.refresh()
  assert.equal(second.get().state,'sending')
  assert.deepEqual(second.ops,['list','claim','list'])
})
test('remote replacement is not echoed before the owner finishes rendering',async()=>{
  const f=fixture(row('14','v1'),value('14'))
  let pending
  f.options.replace=incoming=>{pending=incoming}
  await f.link.refresh()
  f.peer(row('16','v2'))
  await f.link.refresh()
  await f.link.flush()
  assert.equal(f.get().value.text,'16')
  f.options.value=pending
  f.link.start(f.options)
  await f.link.flush()
  assert.deepEqual(f.ops,['list','list'])
})

for(const state of ['queued','sending']){
  test('a later local edit during a pause needs review even on the same '+state+' revision',async()=>{
    const f=fixture(row('16','q1',state),value('16'))
    f.options.paused=true
    await f.link.refresh()
    f.options.value=value('voice')
    f.options.paused=false
    await f.link.refresh()
    assert(f.last().conflict)
    assert.deepEqual(f.options.value,value('voice'))
    assert.deepEqual(f.get().value,value('16'))
    assert.equal(await f.link.claim(),false)
    assert.deepEqual(f.ops,['list','list'])
    assert.deepEqual(f.sent,[])
  })

  test('a paused '+state+' notice never advances the base of the local editor',async()=>{
    const f=fixture(row('14','q1'),value('14'))
    await f.link.refresh()
    f.options.paused=true
    f.peer(row('16','q2',state))
    await f.link.refresh()
    assert.equal(f.last().own.state,state)
    assert.equal(f.options.value.text,'14')
    assert.equal(await f.link.flush(),false)
    assert.equal(await f.link.claim(),false)
    assert.deepEqual(f.ops,['list','list'])
    f.options.paused=false
    await f.link.refresh()
    assert.equal(f.last().conflict,false)
    assert.equal(f.options.value.text,'16')
    await f.link.refresh()
    assert.deepEqual(f.sent,state==='queued'?[value('16')]:[])
  })
}
