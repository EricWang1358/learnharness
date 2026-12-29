import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {teacherContext} from '../sync/context.mjs'
import {createLessonProjector} from '../sync/plugin.mjs'
import {digest,withBook,workspaceKey} from '../sync/store.mjs'

const card={stem:'图中共有几条线段？',options:['两条','三条'],multi:false,confidence:true,canSkip:true}
const value={picks:[1],text:'',thinking:'未提交的私有思路',followup:'图上这个点呢？',confidence:70,dontKnow:false}
const blank={text:'',thinking:'',followup:'',confidence:50,picks:[],dontKnow:false}
const list={op:'list'}
const command=(op,row,value)=>({op,id:row.id,base:row.rev,value})
function source(channel,name,dir='几何'){
  return {source:digest(channel+'/'+name),channel,title:dir,directory:'DSHLearn/'+dir,
    rows:[{id:digest(name),who:'teacher',time:1,text:'观察图形'}],revision:1,updated:1,mastery:[],attempts:[]}
}
function fixture(t){
  const temp=fs.realpathSync.native(os.tmpdir())
  const home=fs.mkdtempSync(path.join(temp,'lh-draft-sync-'))
  const base=path.join(home,'shared'),root=path.join(home,'classroom')
  fs.mkdirSync(root)
  let db
  t.after(()=>{
    db?.close()
    assert.equal(path.dirname(fs.realpathSync.native(home)),temp)
    fs.rmSync(home,{recursive:true,force:true,maxRetries:3})
  })
  const book=fn=>withBook(root,fn,base)
  const plugin=source('plugin','s')
  const desktop=source('desktop','a')
  const course=book(b=>b.publish(plugin))
  assert.equal(book(b=>b.publish(desktop)),course)
  const native={channel:'plugin',source:plugin.source,occurrence:'s:1',card}
  const call=(cmd,own)=>book(b=>b.drafts(course,cmd,own))
  const own=()=>call(list,native).own
  db=new DatabaseSync(path.join(base,workspaceKey(root)+'.sqlite'))
  return {root,base,db,book,plugin,desktop,course,native,call,own}
}

test('v1 books keep their public versions, teacher context and transcript when a private draft appears',t=>{
  const {book,db,course,call,own,native}=fixture(t)
  const visible=()=>book(b=>[b.list(),b.view(course),b.version(course),teacherContext(b.view(course))])
  const before=visible()
  const tables=()=>db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='answer_draft'").all()
  assert.deepEqual(call(list),{items:[]})
  const first=own()
  assert.equal(first.state,'empty')
  assert.equal(first.rev,null)
  assert.deepEqual(tables(),[])
  const save=call(command('save',first,{...value,answerKey:'teacher-only'}),
    {...native,card:{...card,correctAnswer:'teacher-only'}})
  assert.equal(save.ok,true)
  assert.equal(save.row.state,'editing')
  assert.deepEqual(save.row.value,value)
  assert.deepEqual(own(),save.row)
  assert.deepEqual(call(list,native),{items:[],own:save.row})
  assert.deepEqual(call(list),{items:[save.row]})
  assert.doesNotMatch(JSON.stringify(save),/teacher-only|s:1|source|occurrence/u)
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM answer_draft').all()),/teacher-only/u)
  assert.deepEqual(visible(),before)
  assert.doesNotMatch(JSON.stringify(visible()),/私有思路|这个点/u)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,1)
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

test('native saves cannot become peer edits when the visible choices change before the write',t=>{
  const {call,own,native}=fixture(t)
  const saved=call(command('save',own(),value),native).row
  const rewritten={...native,card:{...card,options:[...card.options].reverse()}}
  const edit=command('save',saved,{...value,picks:[0]})
  assert.throws(()=>call({...edit,original:true},rewritten))
  assert.throws(()=>call({...edit,original:true}))
  assert.deepEqual(own(),saved)
  assert.equal(call(list,rewritten).own.state,'empty')
  // Existing clients and real peer cards retain their previous CAS contract.
  assert.equal(call(edit,rewritten).ok,true)
})

test('without Main, a plugin can keep a Main answer but cannot grade the original or release an uncertain delivery',t=>{
  const {book,db,course,call,native,desktop}=fixture(t)
  const main={channel:'desktop',source:desktop.source,occurrence:'main:1',
    card:{...card,stem:'8+8 等于多少？',options:[]}}
  const v={...blank,text:'16',confidence:70}
  const before=book(b=>b.view(course))
  const first=call(command('save',call(list,main).own,v),main).row
  const queue=call(command('queue',first)).row
  const peer=call(list).items[0]
  assert.deepEqual(peer,queue)
  const matching={...native,card:main.card,occurrence:main.occurrence}
  assert.throws(()=>call(command('claim',peer,v),matching))
  const back=call(command('cancel',peer),matching).row
  assert.equal(back.state,'editing')
  assert.deepEqual(back.value,v)
  assert.equal(call(command('claim',queue,v),main).ok,false)
  assert.deepEqual(call(list,main).own,back)
  const queuedAgain=call(command('queue',back),matching).row
  const sending=call(command('claim',queuedAgain,v),main).row
  assert.equal(call(command('cancel',sending),matching).ok,false)
  assert.throws(()=>call(command('release',sending),matching))
  assert.equal(call(list).items[0].state,'sending')
  assert.deepEqual(book(b=>b.view(course)),before)
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
})

test('edit CAS detects collisions across connections, including explicit overwrite races and A–B–A',t=>{
  const {book,call,course,own,native}=fixture(t)
  const empty=own()
  const initial=call(command('save',empty,value),native).row
  const newer={...value,confidence:90}
  assert.deepEqual(call(command('save',empty,newer),native),{ok:false,row:initial})
  assert.deepEqual(call(command('save',initial,value)),{ok:true,row:initial})
  book(first=>{
    const stale=first.drafts(course,list).items[0]
    const b=call(command('save',initial,newer)).row
    assert.notEqual(b.rev,initial.rev)
    const overwritten=first.drafts(course,command('save',stale,{...value,picks:[0]}))
    assert.deepEqual(overwritten,{ok:false,row:b})
    const a=call(command('save',b,value)).row
    assert.notEqual(a.rev,initial.rev)
    assert.deepEqual(call(command('save',b,newer)),{ok:false,row:a})
    assert.deepEqual(call(command('save',initial,newer)),{ok:false,row:a})
    assert.equal(call(command('save',a,newer)).ok,true)
  })
  assert.deepEqual(own().value,newer)
})

test('source membership, question binding, disjoint workspaces and courses prevent accidental transfers',t=>{
  const {base,root,book,course,own,call,native,desktop}=fixture(t)
  const first=own()
  assert.throws(()=>call(command('save',first,value)))
  const saved=call(command('save',first,value),native).row
  const other=book(b=>b.publish(source('desktop','other','代数')))
  const another=path.join(path.dirname(root),'other')
  fs.mkdirSync(another)
  withBook(another,b=>{
    const copy=b.publish(source('plugin','s'))
    assert.deepEqual(b.drafts(copy,list).items,[])
    assert.throws(()=>b.drafts(copy,command('save',saved,value)))
  },base)
  assert.throws(()=>book(b=>b.drafts(other,list,native)))
  assert.throws(()=>book(b=>b.drafts(other,command('save',saved,blank))))
  assert.deepEqual(book(b=>b.drafts(other,list)),{items:[]})
  assert.throws(()=>call(list,{...native,channel:'desktop'}))
  assert.throws(()=>call(list,{...native,source:digest('not-published')}))
  for(const current of [
    {...native,occurrence:'s:2'},
    {...native,card:{...card,options:[...card.options].reverse()}},
    {...native,card:{...card,context:'另一幅图'}},
    {...native,card:{...card,multi:true}},
    {...native,channel:'desktop',source:desktop.source},
  ]){
    const peer=call(list,current)
    assert.equal(peer.own.state,'empty')
    assert.notEqual(peer.own.id,first.id)
    assert.deepEqual(peer.items,[saved])
    assert.throws(()=>call(command('claim',saved),current))
  }
  assert.equal(book(b=>b.finishDraft(other,native.source,native.occurrence)),0)
  assert.deepEqual(book(b=>b.drafts(course,list,native)).own,saved)
})

test('submission intent is cancellable, only the active native card can claim it once and no timer unlocks it',t=>{
  const {call,native,own}=fixture(t)
  const empty=own()
  const saved=call(command('save',empty,value),native).row
  assert.throws(()=>call(command('finish',saved),native))
  assert.throws(()=>call(command('claim',saved)))
  const queued=call(command('queue',saved)).row
  assert.equal(queued.state,'queued')
  assert.equal(call(command('save',queued,blank)).ok,false)
  const cancelled=call(command('cancel',queued)).row
  assert.equal(cancelled.state,'editing')
  assert.equal(call(command('claim',queued),native).ok,false)
  const again=call(command('queue',cancelled)).row
  assert.equal(call(command('claim',again,blank),native).ok,false)
  const sending=call(command('claim',again),native).row
  assert.equal(sending.state,'sending')
  assert.deepEqual(sending.value,value)
  assert.deepEqual(call(command('claim',again),native),{ok:false,row:sending})
  assert.equal(call(command('claim',sending),native).ok,false)
  assert.throws(()=>call(command('release',sending)))
  for(const op of ['save','cancel','queue'])assert.equal(call(command(op,sending,value),native).ok,false)
  const released=call(command('release',sending),native).row
  assert.equal(released.state,'editing')
  assert.deepEqual(released.value,value)
  const next=call(command('claim',released,blank),native)
  assert.equal(next.ok,true)
  assert.equal(call(command('release',sending),native).ok,false)
})

test('native skip may start from empty but peers cannot queue empty or invalid answer shapes',t=>{
  const {call,native,own}=fixture(t)
  const empty=own()
  for(const bad of [
    {confidence:71},{confidence:'50'},{picks:[1,0]},{picks:[2]},{picks:[1,1]},
    {picks:['0']},{dontKnow:true},{followup:null},{text:'a'.repeat(65537)},
  ])assert.throws(()=>call(command('save',empty,{...value,...bad}),native))
  assert.equal(own().state,'empty')
  const held=call(command('claim',empty,blank),native)
  assert.equal(held.ok,true)
  const editing=call(command('release',held.row),native).row
  assert.throws(()=>call(command('queue',editing)))
  assert.equal(call(command('queue',editing,{...blank,dontKnow:true})).ok,true)
  const question={...native,card:{...card,confidence:false,canSkip:false,options:[]}}
  const fresh=call(list,question).own
  assert.throws(()=>call(command('save',fresh,{...blank,dontKnow:true}),question))
  const typed=call(command('save',fresh,{...blank,text:'  '}),question).row
  assert.throws(()=>call(command('queue',typed)))
  assert.equal(call(command('queue',typed,{...blank,text:'三条'})).ok,true)
})

test('an accepted receipt clears only that occurrence and permanently blocks stale devices',t=>{
  const {call,book,db,course,native,plugin,own}=fixture(t)
  const empty=own()
  const saved=call(command('save',empty,value),native).row
  const queued=call(command('queue',saved)).row
  const current={...native,occurrence:'next'}
  const next=call(command('save',call(list,current).own,value),current).row
  const receipt={...plugin,revision:2,updated:2,draftReceipts:[native.occurrence],
    rows:[...plugin.rows,{id:digest('answered'),who:'user',time:2,text:'我选三条'}]}
  book(b=>b.publishPlugin(receipt))
  const closed=own()
  assert.equal(closed.state,'closed')
  assert.equal(closed.value,undefined)
  assert.deepEqual(call(list).items,[next])
  const late=call(command('save',queued,blank))
  assert.equal(late.ok,false)
  assert.equal(late.row.state,'closed')
  assert.equal(call(command('save',empty,value),native).ok,false)
  assert.equal(call(command('save',closed,value),native).ok,false)
  assert.equal(call(command('claim',queued),native).ok,false)
  assert.equal(book(b=>b.finishDraft(course,native.source,native.occurrence)),0)
  assert.deepEqual(own(),closed)
  const gone=db.prepare('SELECT card,value FROM answer_draft WHERE id=?').get(empty.id)
  assert.equal(gone.card,null)
  assert.equal(gone.value,null)
  assert.equal(book(b=>b.finishDraft(course,native.source,'next')),1)
  assert.deepEqual(call(list).items,[])
})

test('stale and rolled back publications never consume drafts; an exact replay can repair missing receipts',t=>{
  const {call,book,plugin,desktop,native,own}=fixture(t)
  const saved=call(command('save',own(),value),native).row
  const newer={...plugin,revision:3,updated:3,rows:[...plugin.rows,{id:digest('new'),who:'user',time:2,text:'another'}]}
  const accepted=book(b=>b.publishPlugin(newer))
  const old={...plugin,revision:2,draftReceipts:[native.occurrence]}
  assert.equal(book(b=>b.publishPlugin(old)).hash,undefined)
  assert.deepEqual(own(),saved)
  const repair={...newer,draftReceipts:old.draftReceipts}
  assert.throws(()=>book(b=>b.batchPlugins(batch=>{
    batch.publishPlugin(repair,accepted.hash)
    throw Error('abort batch')
  })),/abort batch/)
  assert.deepEqual(own(),saved)
  book(b=>b.publishPlugin(repair,accepted.hash))
  assert.equal(own().state,'closed')
  const main={...native,channel:'desktop',source:desktop.source}
  const empty=call(list,main).own
  assert.throws(()=>call(command('save',empty,value),main))
  call(command('save',empty,{...value,followup:''}),main)
  book(b=>b.publishDesktop({...desktop,draftReceipts:[main.occurrence]}))
  assert.equal(call(list,main).own.state,'closed')
})

test('native journal seals only the matching exercise after a durable answer, without waiting for grading',t=>{
  const {book,course,call}=fixture(t)
  const project=createLessonProjector()
  const user=(seq,content)=>({seq,type:'user/message',time:100+seq,data:{source:{kind:'user'},content}})
  const teacher=(seq,content)=>({seq,type:'assistant/message',time:100+seq,data:{message:{content}}})
  const events=[user(0,'/learnharness 续学\n课程名："几何"\n课程目录："DSHLearn/几何"\n本次主题："线段"'),
    teacher(1,'### 随堂题 · 单选\n图中共有几条线段？\nA. 两条\nB. 三条')]
  const pending=project('lesson',events)
  const native=pending.pendingDraft.native
  assert.equal(book(b=>b.publishPlugin(pending)).course,course)
  const saved=call(command('claim',call(list,native).own,value),native).row
  const replacement=createLessonProjector()('lesson',[events[0],teacher(1,'### 随堂题 · 简答\n图中有几个点？')])
  const changed=replacement.pendingDraft.native
  call(command('save',call(list,changed).own,{...blank,text:'2'}),changed)
  events.push(user(2,'【先问老师 #1】提示一下。'),teacher(3,'先检查端点。'))
  book(b=>b.publishPlugin(project('lesson',events)))
  assert.deepEqual(call(list,native).own,saved)
  events.push(user(4,'【作答 #1】\n选择：B. 三条\n把握度：70%'))
  const confirmed=project('lesson',events)
  assert.equal(confirmed.attempts.length,1)
  assert.equal(confirmed.attempts[0].grade,'ungraded')
  book(b=>b.publishPlugin(confirmed))
  assert.equal(call(list,native).own.state,'closed')
  assert.equal(call(list,changed).own.state,'editing')
  assert.equal(call(list).items.length,1)
})
