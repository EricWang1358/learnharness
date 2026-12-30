// Run against a checkout or an extracted plugin package. The private book is
// temporary and the simulated native journal never contacts a provider.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as wait} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import {parseArgs} from 'node:util'

const {values:{plugin,baseline}}=parseArgs({options:{plugin:{type:'string'},baseline:{type:'boolean'}}})
const folder=path.resolve(plugin??path.join(import.meta.dirname,'../dsh-plugin'))
const load=name=>import(pathToFileURL(path.join(folder,'sync',name+'.mjs')))
const {withBook,digest,workspaceKey}=await load('store')
const {createSync}=await load('host')
const parent=fs.realpathSync.native(os.tmpdir())
const root=fs.mkdtempSync(path.join(parent,'lh-lock-bench-'))
const base=path.join(root,'library')
const read=fn=>withBook(root,fn,base)
const directory='DSHLearn/锁测试'
const origin={source:digest('bench'),channel:'desktop',directory,title:'锁测试',revision:1,updated:1,rows:[],attempts:[],mastery:[]}
const ws={id:'bench',path:root,sessionIds:['a']}
const events=[{seq:0,time:1,type:'user/message',data:{source:{kind:'user'},content:
  '/learnharness 续学\n课程名："锁测试"\n课程目录："DSHLearn/锁测试"\n本次主题："记录"'}}]
let reads=0
const session={header:{id:'a',cwd:root},async readEvents(){reads++;return events}}
const api=createSync({workspaceRegistry:{list:()=>[ws],get:()=>ws,archivedSessionIds:[]},
  get:key=>key==='sessions'?new Map([['a',session]]):undefined},base)
const request=action=>api.request({action,directory,workspaceId:ws.id,workspacePath:root,sessionId:'a'})
const ms=value=>Number(value.toFixed(2))
let db
try{
  read(b=>b.list())
  db=new DatabaseSync(path.join(base,workspaceKey(root)+'.sqlite'))
  db.exec('BEGIN IMMEDIATE')
  const start=performance.now()
  const tick=wait(0).then(()=>ms(performance.now()-start))
  assert.throws(()=>read(b=>b.publishDesktop(origin)),e=>e.code==='ERR_SQLITE_ERROR'&&[5,6].includes(e.errcode&255))
  const returnedMs=ms(performance.now()-start),timerMs=await tick
  db.exec('ROLLBACK')
  assert.ok(read(b=>b.publishDesktop(origin)).hash)
  db.exec('BEGIN IMMEDIATE')
  const began=performance.now()
  let pulses=0,maxGap=0,last=began
  const pulse=setInterval(()=>{const now=performance.now();pulses++;maxGap=Math.max(maxGap,now-last);last=now},10)
  const unlocked=wait(2000).then(()=>{db.exec('ROLLBACK');return ms(performance.now()-began)})
  const pending=request('view').then(value=>!!value?.version,()=>false)
  await wait(100)
  const checkStart=performance.now()
  await request('learning-heatmap')
  const parallelReadMs=ms(performance.now()-checkStart)
  const readFinishedMs=ms(performance.now()-began)
  const recovered=await pending
  const releasedMs=await unlocked
  clearInterval(pulse)
  const result={returnedMs,timerMs,holdMs:2000,releasedMs,parallelReadMs,readFinishedMs,
    pulses,maxGapMs:ms(maxGap),recovered,nativeReads:reads,elapsedMs:ms(performance.now()-began)}
  console.log(JSON.stringify(result,null,2))
  if(!baseline){
    assert.ok(recovered && readFinishedMs<releasedMs && pulses>=10)
    assert.ok(timerMs<50,'run on an idle machine to measure the 50 ms contention budget')
    assert.equal(read(b=>b.list()).length,1)
    assert.equal(db.prepare("SELECT count(*) AS n FROM source WHERE channel='plugin'").get().n,1)
  }
}finally{
  db?.close()
  assert.equal(path.dirname(fs.realpathSync.native(root)),parent)
  fs.rmSync(root,{recursive:true,maxRetries:3})
}
