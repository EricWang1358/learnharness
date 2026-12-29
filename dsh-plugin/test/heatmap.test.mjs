import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {createSync} from '../sync/host.mjs'
import {digest,learningHeatmap,withBook,workspaceKey} from '../sync/store.mjs'
import {byDay,daysOf,initialDay,level,offsetDay,offsetMonth,summarize,weekday} from '../src/heatmap.js'

const stamp=new Date(2024,1,29,15,31).getTime()
const attempt=(name,grade='correct',time=stamp)=>({id:digest(name),time,grade,question:'private question',answer:'private answer'})
function fixture(t){
  const tmp=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'lh-calendar-')))
  t.after(()=>{
    assert.equal(path.dirname(tmp),fs.realpathSync.native(os.tmpdir()))
    fs.rmSync(tmp,{force:true,recursive:true,maxRetries:3})
  })
  const base=path.join(tmp,'private'),root=path.join(tmp,'root')
  fs.mkdirSync(root)
  const registry={get:id=>id==='valid'?{id,path:root}:undefined}
  const api=createSync({workspaceRegistry:registry},base)
  const call=overrides=>api.request({action:'learning-heatmap',workspaceId:'valid',workspacePath:root,...overrides})
  const file=path.join(base,workspaceKey(root)+'.sqlite')
  const publish=(channel,attempts,revision=1)=>withBook(root,book=>book.publish({
    source:digest(channel),channel,rows:[],attempts,mastery:[],updated:stamp+revision,revision,
    title:'private title',directory:'DSHLearn/test',
  }),base)
  return {base,root,file,call,publish}
}
test('an empty space stays empty, even its database and private directory are not created',async t=>{
  const {base,root,call}=fixture(t)
  assert.deepEqual(learningHeatmap(root,base).hours,[])
  await assert.rejects(call({workspacePath:base}))
  await assert.rejects(call({workspaceId:'unknown'}))
  assert.deepEqual((await call()).hours,[])
  assert.equal(fs.existsSync(base),false)
})
test('both transports use the same private hourly totals without returning lesson content',async t=>{
  const {base,root,file,publish,call}=fixture(t)
  publish('desktop',[attempt('a'),attempt('b','assisted'),attempt('c','ungraded'),attempt('d','skipped')])
  publish('plugin',[attempt('e','incorrect'),attempt('f','unknown',new Date(2024,2,1,0,1).getTime())])
  const before=fs.readFileSync(file)
  const report=await call()
  assert.deepEqual(report,learningHeatmap(root,base))
  assert.equal(JSON.stringify(report).includes('private'),false)
  assert.equal(report.ignored,0)
  assert.deepEqual(report.hours.find(b=>b.channel==='desktop'),{channel:'desktop',day:'2024-02-29',hour:15,total:3,correct:1,ungraded:1})
  assert.deepEqual(fs.readFileSync(file),before)
  const all=byDay(report.hours,'all'),dsh=byDay(report.hours,'plugin')
  assert.deepEqual(summarize(all,'2024'),{active:2,total:5,peak:'2024-02-29',high:4})
  assert.equal(all.get('2024-02-29').hours[15].desktop,3)
  assert.equal(all.get('2024-02-29').plugin,1)
  assert.equal(dsh.get('2024-03-01').hours[0].total,1)
  assert.equal(summarize(dsh,'2024-02').total,1)
  assert.equal(summarize(byDay(report.hours,'desktop'),'2024').total,3)
  assert.equal(summarize(dsh,'2024').peak,'2024-03-01')
  assert.equal(initialDay(all,'2025-01-01'),'2024-03-01')
  assert.equal(initialDay(new Map(),'2025-01-01'),'2025-01-01')
  const other=path.join(root,'subspace')
  fs.mkdirSync(other)
  assert.deepEqual(learningHeatmap(other,base).hours,[])
  assert.equal(fs.readdirSync(base).length,1)
})
test('source replacement and invalid legacy entries never inflate totals or rewrite the book',async t=>{
  const {publish,call,file}=fixture(t)
  publish('desktop',[attempt('a','ungraded')])
  publish('desktop',[attempt('a'),attempt('b','weak'),attempt('c','unknown',0),attempt('d','correct',Date.now()+86400000)],2)
  publish('plugin',[attempt('a')])
  const db=new DatabaseSync(file)
  try{
    for(const body of ['{','{"attempts":"[wrong"}','{"attempts":[null]}']){
      db.prepare("INSERT INTO source SELECT ?,course,'desktop',revision,updated,hash,? FROM source LIMIT 1").run(digest(body),body)
    }
  }finally{db.close()}
  const before=fs.readFileSync(file)
  const report=await call()
  assert.equal(report.ignored,6)
  const day=byDay(report.hours,'all').get('2024-02-29')
  assert.equal(day.total,2)
  assert.equal(day.ungraded,0)
  assert.equal(day.correct,1)
  assert.deepEqual(fs.readFileSync(file),before)
})
test('civil date arithmetic preserves leap days, Monday-first offsets, month ends and year boundaries',()=>{
  assert.equal(weekday('2024-01-01'),0)
  assert.equal(weekday('2024-01-07'),6)
  assert.equal(daysOf(2024,2).length,29)
  assert.equal(offsetMonth('2024-02-29',12),'2025-02-28')
  assert.equal(offsetMonth('2024-03-31',-1),'2024-02-29')
  assert.equal(offsetDay('2024-12-31',1),'2025-01-01')
  assert.equal(offsetDay('2024-03-10',1),'2024-03-11')
  assert.equal(level(0,0),0)
  assert.equal(level(1,1000),1)
  assert.equal(level(1000,1000),5)
})
