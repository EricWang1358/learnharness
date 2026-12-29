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

test('a failed in-flight save vetoes this close without an implicit retry',async()=>{
  const f=fixture(row('14','v1'),value('14'))
  await f.link.refresh()
  f.options.value=value('16')
  const gate=Promise.withResolvers(),seen=Promise.withResolvers()
  let count=0
  const rpc=f.options.rpc
  f.options.rpc=async cmd=>{
    if(cmd.op!=='save')return rpc(cmd)
    count++
    seen.resolve()
    await gate.promise
    throw Error('offline')
  }
  const write=f.link.flush()
  await seen.promise
  const close=f.link.prepareClose()
  gate.resolve()
  assert.equal(await write,false)
  assert.equal(await close,false)
  assert.equal(count,1)
  assert.equal(f.last().failed,true)
  assert.equal(f.options.value.text,'16')
  f.options.rpc=rpc
  assert.equal(await f.link.prepareClose(),true)
  assert.equal(f.get().value.text,'16')
})

function holdSave(f){
  const started=Promise.withResolvers(),resume=Promise.withResolvers()
  const rpc=f.options.rpc
  f.options.rpc=async cmd=>{
    if(cmd.op==='save'){
      started.resolve(cmd)
      await resume.promise
    }
    return rpc(cmd)
  }
  return {started:started.promise,finish:resume.resolve}
}

test('an immediate native edit bypasses a slow poll but still compares the last confirmed revision',async()=>{
  const f=fixture(row('A','v1'),value('A'))
  assert.equal(f.link.saveLatest(),false) // no verified base yet
  await f.link.refresh()
  const rpc=f.options.rpc,read=Promise.withResolvers(),gate=Promise.withResolvers()
  f.options.rpc=async cmd=>{
    if(cmd.op==='list'){
      const stale=await rpc(cmd)
      read.resolve()
      await gate.promise
      return stale
    }
    assert.equal(cmd.base,'v1')
    return rpc(cmd)
  }
  const poll=f.link.refresh()
  await read.promise
  f.options.value=value('B')
  try{
    assert.equal(f.link.saveLatest(),true)
    await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(f.get().value,value('B'))
  }finally{gate.resolve();await poll}
  await f.link.flush()
  assert.deepEqual(f.ops,['list','list','save'])
  assert.deepEqual(f.sent,[])
})

test('a parked original has no UI or hand-in path, even if a matching queue appears on its first read',async()=>{
  const f=fixture(row('16','q1','queued'),value('16'))
  assert.equal(f.link.park(value('16'),f.options.rpc,r=>r.id===empty.id),true)
  assert.equal(await f.link.claim(),false)
  assert.equal(await f.link.prepareClose(),true)
  assert.deepEqual(f.ops,['list'])
  assert.deepEqual(f.sent,[])
  assert.equal(f.last(),undefined)
  assert.equal(f.get().state,'queued')
})

test('a local v1 repair or a rewritten question cannot publish an unreviewed departing edit',async()=>{
  const f=fixture(empty,value('17'))
  f.options.reviewLocal=true
  assert.equal(f.link.park(value('17'),f.options.rpc,()=>true),false)
  assert.deepEqual(f.ops,[])
  f.options.reviewLocal=false
  assert.equal(f.link.park(value('17'),f.options.rpc,r=>r.card.stem==='8+9'),true)
  assert.equal(await f.link.prepareClose(),false)
  assert.deepEqual(f.ops,['list'])
  assert.equal(f.get(),empty)
})

test('a reopened original rejects a rewritten empty card returned by its pending departure read',async()=>{
  const other={...empty,id:'new',card:{...empty.card,stem:'2+2'}}
  const f=fixture(other,value('16'))
  const started=Promise.withResolvers(),gate=Promise.withResolvers()
  const rpc=async cmd=>{
    started.resolve()
    await gate.promise
    return f.options.rpc(cmd)
  }
  f.link.park(value('16'),rpc,r=>r.card.stem===empty.card.stem)
  const saving=f.link.prepareClose()
  await started.promise
  const seen=[]
  f.link.start(f.options,r=>seen.push(r))
  gate.resolve()
  assert.equal(await saving,false)
  assert.ok(seen.at(-1).failed)
  assert.equal(await f.link.prepareClose(),false)
  assert.deepEqual(f.ops,['list','list'])
  assert.equal(f.get(),other)
})

test('leaving and immediately returning cannot send an old queued claim or reuse its approval',async()=>{
  const f=fixture(row('16','q1','queued'),value('16'))
  const rpc=f.options.rpc,started=Promise.withResolvers(),gate=Promise.withResolvers()
  f.options.rpc=async cmd=>{
    const result=await rpc(cmd)
    if(cmd.op==='claim'){
      started.resolve()
      await gate.promise
    }
    if(cmd.op==='release'){
      assert.equal(cmd.requeue,true)
      f.peer(row('16','q2','queued'))
      return {ok:true,row:f.get()}
    }
    return result
  }
  const before=f.link.refresh()
  await started.promise
  f.link.park(value('16'),rpc,()=>true)
  f.link.start(f.options,()=>{})
  gate.resolve()
  await before
  assert.deepEqual(f.ops,['list','claim','release'])
  assert.equal(f.get().state,'queued')
  assert.deepEqual(f.sent,[])
})

test('returning to a slow departure and undoing the edit uses the first receipt, without a stale overwrite',async()=>{
  const f=fixture(row('A','v1'),value('A'))
  await f.link.refresh()
  const gate=holdSave(f)
  const commands=[]
  const rpc=cmd=>{commands.push(cmd);return f.options.rpc(cmd)}
  f.link.park(value('B'),rpc,()=>true)
  const first=f.link.prepareClose()
  await gate.started
  f.link.start(f.options,()=>{})
  f.link.park(value('A'),rpc,()=>true)
  const last=f.link.prepareClose()
  gate.finish()
  assert.equal(await first,false)
  assert.equal(await last,true)
  assert.deepEqual(commands.map(c=>[c.op,c.base,c.value.text,c.original]),[
    ['save','v1','B',true],['save','r2','A',true]
  ])
  assert.deepEqual(f.get().value,value('A'))
  assert.deepEqual(f.sent,[])
})

test('closing a blank or already synced native form creates no draft and never claims a queued answer',async()=>{
  for(const own of [empty,row('16','e1'),row('16','q1','queued'),row('16','s1','sending')]){
    const f=fixture(own,own.value)
    // Close can arrive before the first poll has populated the link.
    assert.equal(await f.link.prepareClose(),true)
    assert.deepEqual(f.ops.filter(op=>op!=='list'),[])
    assert.deepEqual(f.sent,[])
    assert.equal(f.get(),own)
  }
})

test('a queued answer discovered by a pending poll cannot trigger a hand-in while closing',async()=>{
  const f=fixture(row('16','q1','queued'),value('16'))
  const rpc=f.options.rpc
  const started=Promise.withResolvers(),resume=Promise.withResolvers()
  f.options.rpc=async cmd=>{
    const result=await rpc(cmd)
    if(cmd.op==='list'){
      f.options.rpc=rpc
      started.resolve()
      await resume.promise
    }
    return result
  }
  const polling=f.link.refresh()
  await started.promise
  const closing=f.link.prepareClose()
  resume.resolve()
  await polling
  assert.equal(await closing,true)
  assert.deepEqual(f.ops.filter(op=>op!=='list'),[])
  assert.deepEqual(f.get(),row('16','q1','queued'))
  assert.deepEqual(f.sent,[])
})

test('a pending poll or a new poll cannot replace the field or take a queued answer during IME composition',async()=>{
  const f=fixture(row('草稿','q1','queued'),value('草稿'))
  const rpc=f.options.rpc,started=Promise.withResolvers(),gate=Promise.withResolvers()
  f.options.rpc=async cmd=>{
    const response=await rpc(cmd)
    if(cmd.op==='list'){started.resolve();await gate.promise}
    return response
  }
  const initial=f.link.refresh()
  await started.promise
  const previous=f.link.holdInput(),finish=f.link.holdInput()
  previous()
  gate.resolve()
  await initial
  await f.link.refresh()
  assert.deepEqual(f.ops,['list'])
  assert.deepEqual(f.sent,[])
  finish()
  f.options.value=value('草稿中文')
  await f.link.refresh()
  assert.deepEqual(f.ops,['list','list'])
  assert.deepEqual(f.sent,[])
  assert.equal(f.last().conflict,true)
  assert.equal(f.options.value.text,'草稿中文')
})

test('closing during an automatic claim returns the unsubmitted answer to its original queue',async()=>{
  const f=fixture(row('16','q1','queued'),value('16'))
  const claimed=Promise.withResolvers(),resume=Promise.withResolvers()
  const rpc=f.options.rpc
  f.options.rpc=async cmd=>{
    const result=await rpc(cmd)
    if(cmd.op==='claim'){
      claimed.resolve()
      await resume.promise
    }
    if(cmd.op==='release'){
      assert.equal(cmd.requeue,true)
      f.peer(row('16','q2','queued'))
      return {ok:true,row:f.get()}
    }
    return result
  }
  const polling=f.link.refresh()
  await claimed.promise
  const closing=f.link.prepareClose()
  resume.resolve()
  await polling
  assert.equal(await closing,true)
  assert.deepEqual(f.ops,['list','claim','release'])
  assert.equal(f.get().state,'queued')
  assert.deepEqual(f.sent,[])
})

test('a first native edit closes only after its save receipt, without waiting for the debounce timer',async()=>{
  const f=fixture(empty,value('四乘七等于二十八'))
  const hold=holdSave(f)
  let settled=false
  const closing=f.link.prepareClose().then(ok=>{settled=true;return ok})
  try{
    const command=await hold.started
    assert.equal(command.base,null)
    assert.deepEqual(command.value,f.options.value)
    assert.equal(f.get().state,'empty')
    assert.equal(settled,false)
  }finally{hold.finish()}
  assert.equal(await closing,true)
  assert.equal(f.get().state,'editing')
  assert.deepEqual(f.get().value,f.options.value)
  assert.deepEqual(f.ops,['list','save'])
  assert.deepEqual(f.sent,[])
})

test('closing drains an earlier save and uses its revision for the last native edit',async()=>{
  const f=fixture(row('四乘七','v1'),value('四乘七'))
  await f.link.refresh()
  f.options.value=value('四乘七等于')
  const hold=holdSave(f)
  const saving=f.link.flush()
  await hold.started
  f.options.value=value('四乘七等于二十八')
  const closing=f.link.prepareClose()
  hold.finish()
  assert.equal(await saving,true)
  assert.equal(await closing,true)
  assert.deepEqual(f.get().value,f.options.value)
  assert.equal(f.get().state,'editing')
  assert.deepEqual(f.ops.filter(op=>op!=='list'),['save','save'])
  assert.deepEqual(f.sent,[])
})

test('a keystroke during the close save vetoes that exit and a retry saves the new text',async()=>{
  const f=fixture(row('1','v1'),value('1'))
  await f.link.refresh()
  f.options.value=value('16')
  const hold=holdSave(f)
  const closing=f.link.prepareClose()
  try{
    assert.equal((await hold.started).base,'v1')
    f.options.value=value('16。')
  }finally{hold.finish()}
  assert.equal(await closing,false)
  assert.deepEqual(f.options.value,value('16。'))
  assert.equal(await f.link.prepareClose(),true)
  assert.deepEqual(f.get().value,value('16。'))
  assert.deepEqual(f.sent,[])
})

test('a refused close save preserves the native edit and permits a later retry',async()=>{
  const f=fixture(row('14','v1'),value('14'))
  await f.link.refresh()
  f.options.value=value('16')
  const rpc=f.options.rpc
  f.options.rpc=async cmd=>{
    if(cmd.op==='save')throw Error('offline')
    return rpc(cmd)
  }
  assert.equal(await f.link.prepareClose(),false)
  assert.deepEqual(f.get().value,value('14'))
  assert.deepEqual(f.options.value,value('16'))
  f.options.rpc=rpc
  assert.equal(await f.link.prepareClose(),true)
  assert.deepEqual(f.get().value,value('16'))
  assert.deepEqual(f.sent,[])
})

test('an apparent save without a revision cannot authorize exit',async()=>{
  const f=fixture(empty,value('16'))
  const rpc=f.options.rpc
  f.options.rpc=async cmd=>cmd.op==='save'?{ok:true,row:row('16',null)}:rpc(cmd)
  assert.equal(await f.link.prepareClose(),false)
  assert.equal(f.last().failed,true)
  assert.deepEqual(f.options.value,value('16'))
  assert.deepEqual(f.sent,[])
})

test('a newer peer revision blocks close and keeps both answers until an explicit decision',async()=>{
  const f=fixture(row('14','v1'),value('14'))
  await f.link.refresh()
  f.options.value=value('16')
  f.peer(row('15','v2'))
  assert.equal(await f.link.prepareClose(),false)
  assert.equal(f.last().conflict,true)
  assert.equal(await f.link.prepareClose(),false)
  assert.deepEqual(f.options.value,value('16'))
  assert.deepEqual(f.get(),row('15','v2'))
  assert.deepEqual(f.sent,[])
})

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
