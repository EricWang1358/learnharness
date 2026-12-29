import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {act} from 'react'
import {draftCard} from '../src/draft.js'
import {extractQuestion} from '../src/lesson.js'
import {editDraft,listDrafts} from '../sync/answer-drafts.mjs'
import {fixture} from './studio-fixture.mjs'

const content='### 随堂题 · 多选\n哪些是偶数？\nA. 2\nB. 3\nC. 4'
const q={...extractQuestion(content),id:2}
const key=JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','甲',2])
const remote={picks:[0,2],text:'',thinking:'远端思路',confidence:0,dontKnow:false,followup:'远端追问'}
const drafts={
  bound:{card:draftCard(q),picks:['B'],thought:'本端思路',confidence:70,question:'本端追问'},
  unbound:{question:'未绑定的追问',confidence:90},
  changed:{card:draftCard({...q,stem:'哪些是奇数？'}),picks:['A'],thought:'旧题思路'},
  damaged:'{"thought":"未写完',
}

// Use the real revision checks in memory. Fire the local save before the
// next poll, which could otherwise re-establish a missing review barrier.
async function room(t,seed,sending){
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec("CREATE TABLE course(id TEXT PRIMARY KEY); INSERT INTO course VALUES('c'); CREATE TABLE source(id TEXT,course TEXT,channel TEXT)")
  const owner={source:'a'.repeat(64),channel:'plugin',occurrence:'甲:2',
    card:{stem:q.stem,options:q.choices.map(c=>c.text),multi:true,confidence:true,canSkip:true}}
  db.prepare("INSERT INTO source VALUES (?,'c','plugin')").run(owner.source)
  const list=()=>listDrafts(db,'c',owner)
  const edit=command=>{
    db.exec('BEGIN IMMEDIATE')
    try{const result=editDraft(db,'c',command,owner);db.exec('COMMIT');return result}
    catch(error){db.exec('ROLLBACK');throw error}
  }
  let row=list().own
  for(const op of sending?['save','queue','claim']:['save','queue'])
    row=edit({op,id:row.id,base:row.rev,value:remote}).row
  const writes=[],polls=new Set(),saves=new Set()
  const app=await fixture(t,{timers:{
    setInterval(fn){polls.add(fn);return fn},clearInterval(fn){polls.delete(fn)},
    setTimeout(fn,ms,...rest){if(ms!==210)return setTimeout(fn,ms,...rest);saves.add(fn);return fn},
    clearTimeout(handle){if(!saves.delete(handle))clearTimeout(handle)},
  },connection:{isLoopback:true,rpc:{async call(api,name,{action,native,command}){
    const reply=value=>({ok:true,value})
    if(action==='view')return reply({answerDrafts:true,rows:[],mastery:[],passed:[]})
    if(!native)return reply({items:[]})
    assert.equal(native,draftCard(q))
    if(command.op==='list')return reply(list())
    writes.push(command.op)
    return reply(edit(command))
  }}}})
  const raw=typeof seed==='string'?seed:JSON.stringify(seed)
  app.localStorage.setItem(key,raw)
  const journal=app.bindings.get('甲').eventSource
  const teacher={event:{seq:2,type:'assistant/message',data:{message:{content}}}}
  await act(async()=>journal.publish({entries:[...journal.getSnapshot().entries,teacher]}))
  const use=async name=>{
    const el=[...app.shadow.querySelectorAll('button')].find(b=>b.textContent===name)
    assert.ok(el&&!el.disabled&&!el.closest('[inert]'),name)
    await act(async()=>el.click())
  }
  if(sending){await use('长时间未收到回执');await use('已核对未交卷，恢复编辑')}
  else await use('撤回交卷')
  const read=()=>app.localStorage.getItem(key)
  assert.equal(read(),raw)
  assert.equal(list().own.state,'editing')
  return {use,read,writes,app,shared:()=>list().own.value,
    flush:()=>act(async()=>{for(const fn of [...saves]){saves.delete(fn);fn()}}),
    poll:()=>act(async()=>{for(const fn of [...polls])fn()})}
}

for(const sending of [false,true])for(const [kind,seed] of Object.entries(drafts)){
  test((sending?'release':'withdraw')+' keeps conflicting '+kind+' drafts until an explicit choice',async t=>{
    const h=await room(t,seed,sending)
    const ask=()=>h.app.shadow.querySelector('.quiz-actions button[aria-expanded]')
    const locked=ask().disabled
    if(kind==='changed'){await h.use('核对旧稿');await h.use('清除旧选项')}
    else if(kind!=='bound'){
      const option=h.app.shadow.querySelector('.quiz [data-kbdrow="1"]')
      assert.ok(!option.disabled)
      await act(async()=>option.click())
    }
    const local=h.read()
    await h.flush()
    await h.poll()
    const op=sending?'release':'cancel'
    assert.deepEqual(h.writes,[op])
    assert.deepEqual(h.shared(),remote)
    assert.equal(h.read(),local)
    assert.ok(locked,'a follow-up must not cover the unresolved conflict')
    if(kind==='bound'||kind==='unbound'){
      await h.use('用本端覆盖共享版本')
      assert.deepEqual(h.writes,[op,'save'])
      assert.deepEqual(h.shared(),{...remote,picks:[1],thinking:seed.thought??'',confidence:seed.confidence,followup:seed.question})
    }else{
      await h.use('载入共享版本')
      const {picks,thought,confidence,question}=JSON.parse(h.read())
      assert.deepEqual({picks,thought,confidence,question},{picks:['A','C'],thought:remote.thinking,confidence:0,question:remote.followup})
      assert.deepEqual(h.writes,[op,'save'])
      assert.deepEqual(h.shared(),remote)
    }
    assert.ok(!ask().disabled,'follow-up unlocked after choosing a draft')
    assert.equal(h.app.prompts.length,0)
  })
}
