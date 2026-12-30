import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {digest,withBook,workspaceKey} from '../sync/store.mjs'

function fixture(t,channel='desktop'){
  const parent=fs.realpathSync.native(os.tmpdir())
  const root=fs.mkdtempSync(path.join(parent,'lh-revision-'))
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(root)),parent)
    fs.rmSync(root,{recursive:true,maxRetries:3})
  })
  const base=path.join(root,'library')
  const open=fn=>withBook(root,fn,base)
  const sql=fn=>{
    const db=new DatabaseSync(path.join(base,workspaceKey(root)+'.sqlite'))
    try{return fn(db)}finally{db.close()}
  }
  const source=digest('course/'+channel)
  const snap=(revision,text='A')=>({
    source,channel,title:'复习',directory:'DSHLearn/复习',revision,updated:revision,
    rows:[{id:digest('row'),time:1,who:'teacher',text}],mastery:[],
    attempts:[{id:digest('exercise'),time:1,question:text,grade:'correct'}],
  })
  const state=()=>sql(db=>db.prepare('SELECT rowid,* FROM source WHERE id=?').get(source))
  const publish=(book,data,previous)=>channel==='desktop'?book.publishDesktop(data):book.publishPlugin(data,previous)
  return {open,publish,snap,state,sql}
}

for(const channel of ['desktop','plugin']){
  test(channel+' accepts a newer unchanged revision without rewriting visible history or granting stale receipts',t=>{
    const {open,publish,snap,state,sql}=fixture(t,channel)
    const first=open(book=>publish(book,snap(10)))
    const before=state(),visible=open(book=>book.view(first.course))
    sql(db=>db.exec("CREATE TRIGGER protect BEFORE UPDATE OF body,hash,updated ON source BEGIN SELECT RAISE(ABORT,'unwanted rewrite'); END"))
    open(a=>open(b=>{
      assert.deepEqual(publish(a,snap(30),first.hash),first)
      assert.deepEqual({...state()},{...before,revision:30})
      assert.equal(publish(b,snap(20,'B')).hash,undefined)
      assert.equal(publish(b,snap(20)).hash,undefined)
      assert.deepEqual(b.view(first.course),visible)
    }))
    // Re-open both handles. Generic publication must obey the same ordering.
    assert.equal(open(book=>book.publish(snap(29,'B'))),first.course)
    assert.deepEqual({...state()},{...before,revision:30})
    assert.equal(open(book=>book.publish(snap(31))),first.course)
    assert.equal(state().revision,31)
    assert.deepEqual(open(book=>book.view(first.course)),visible)
    sql(db=>db.exec('DROP TRIGGER protect'))
    const last=open(book=>publish(book,snap(32,'C')))
    assert.ok(last.hash && last.hash!==first.hash)
    assert.equal(state().revision,32)
    const history=open(book=>book.view(first.course))
    assert.deepEqual(history.rows.map(r=>r.text),['C'])
    assert.equal(history.attempts.length,1)
  })
}

test('offset-only replay rolls back together with a failed plugin batch',t=>{
  const {open,publish,snap,state}=fixture(t,'plugin')
  const first=open(book=>publish(book,snap(10)))
  assert.throws(()=>open(book=>book.batchPlugins(batch=>{
    batch.publishPlugin(snap(30),first.hash)
    throw Error('abort')
  })),/abort/)
  assert.equal(state().revision,10)
  open(book=>book.batchPlugins(batch=>batch.publishPlugin(snap(30),first.hash)))
  assert.equal(state().revision,30)
})

test('desktop same-revision native corrections remain possible and the 10A 30A 20B 31C order survives reopen',t=>{
  const {open,publish,snap,state}=fixture(t)
  const visible=[]
  for(const [revision,text] of [[10,'A'],[30,'A'],[20,'B'],[31,'C'],[31,'corrected']]){
    const {course}=open(book=>publish(book,snap(revision,text)))
    visible.push([state().revision,open(book=>book.view(course)).rows[0].text])
  }
  assert.deepEqual(visible,[[10,'A'],[30,'A'],[30,'A'],[31,'C'],[31,'corrected']])
})
