import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {answerLink,blankAnswer} from '../src/answer-link.js'
import {editDraft,finishDraft,listDrafts} from '../sync/answer-drafts.mjs'
import {lessonProjection} from '../sync/plugin.mjs'

const local={...blankAnswer(),picks:[0],thinking:'本地思路'}
const queued={...local,picks:[2],thinking:'另一端的选择'}
const history=[
  {seq:1,type:'user/message',data:{source:{kind:'user'},
    content:'/learnharness 续学\n课程名："甲"\n课程目录："DSHLearn/甲"\n本次主题：""'}},
  {seq:2,type:'assistant/message',data:{message:{content:'### 随堂题 · 多选\n哪些是偶数？\nA. 2\nB. 3\nC. 4'}}},
]

// Two workspace copies have independent stores but an identical source,
// exercise and row id. Their renderers share the browser's localStorage.
function book(t,workspace){
  const {native,binding}=lessonProjection('s',history).pendingDraft
  const scope=JSON.stringify([JSON.stringify([workspace,'C:/'+workspace,'s']),'DSHLearn/甲'])
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec("CREATE TABLE course(id TEXT PRIMARY KEY); INSERT INTO course VALUES('c');"+
    'CREATE TABLE source(id TEXT PRIMARY KEY,course TEXT,channel TEXT)')
  db.prepare("INSERT INTO source VALUES (?,'c','plugin')").run(native.source)
  const read=()=>listDrafts(db,'c',native)
  function call(command){
    if(command.op==='list')return read()
    db.exec('BEGIN IMMEDIATE')
    try{return editDraft(db,'c',command,command.op==='queue'?undefined:native)}
    finally{db.exec('COMMIT')}
  }
  function change(op,value){
    const {id,rev:base}=read().own
    assert.ok(call({op,id,base,value}).ok)
  }
  change('save',local)
  async function open(initial){
    let state
    const sent=[]
    const link=answerLink(next=>{state=next})
    const options={scope,native:binding,value:initial,rpc:async command=>call(command),
      replace:value=>{options.value=value},submit:value=>{sent.push(value);return true}}
    // A replacement becomes visible on the next render. Poll once more
    // after hand-in to verify that an accepted claim is never repeated.
    for(let i=0;i<3;i++){
      link.start(options)
      await link.refresh()
    }
    link.stop()
    return {sent,conflict:state.conflict,value:options.value}
  }
  return {open,read,call,scope,queue:()=>change('queue',queued),close:()=>finishDraft(db,'c',native.source,native.occurrence)}
}

test('an explicit native choice of the shared version fences an older delayed save',async t=>{
  const {read,call,scope}=book(t,'native')
  const {id,rev:base}=read().own
  let latest
  const link=answerLink(state=>{latest=state})
  const options={scope,value:queued,rpc:async command=>call(command),replace:v=>{options.value=v}}
  link.start(options)
  await link.refresh()
  assert.ok(latest.conflict)
  await link.resolve(latest.own,false)
  assert.deepEqual(options.value,local)
  assert.notEqual(read().own.rev,base)
  assert.equal(call({op:'save',id,base,value:queued}).ok,false)
  assert.deepEqual(read().own.value,local)
  link.stop()
})

for(const source of ['different workspace','legacy unscoped marker','same workspace','other workspace closed']){
  test('a queued answer may only replace its own acknowledged draft, '+source,async t=>{
    const previous=Object.getOwnPropertyDescriptor(globalThis,'window')
    const data=new Map()
    globalThis.window={localStorage:{getItem:key=>data.get(key)??null,
      setItem:(key,value)=>data.set(key,value),removeItem:key=>data.delete(key)}}
    t.after(()=>previous?Object.defineProperty(globalThis,'window',previous):Reflect.deleteProperty(globalThis,'window'))
    const first=book(t,'one'),second=book(t,'two')
    const {id}=first.read().own
    assert.equal(second.read().own.id,id)
    if(source==='legacy unscoped marker'){
      const body=JSON.stringify([local.text,local.thinking,local.picks,local.dontKnow,local.confidence,local.followup])
      data.set('lh.answer.ack.'+id,createHash('sha256').update(body).digest('hex'))
    }else await first.open(local)
    if(source==='other workspace closed'){
      second.close()
      await second.open(undefined)
    }
    const verified=source==='same workspace'||source==='other workspace closed'
    const target=verified?first:second
    target.queue()
    const result=await target.open(local)
    assert.deepEqual(result.sent,verified?[queued]:[])
    assert.equal(result.conflict,!verified)
    assert.deepEqual(result.value,verified?queued:local)
    assert.equal(target.read().own.state,verified?'sending':'queued')
    if(!verified)assert.equal(first.read().own.state,'editing')
  })
}
