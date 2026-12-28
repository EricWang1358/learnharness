// Node 24+. Synthetic SQLite books only. Setup, assertions, and legacy writes
// are outside read timings. Version correctness remains mandatory.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {parseArgs} from 'node:util'
import {pathToFileURL} from 'node:url'

const {values:args}=parseArgs({options:{
  smoke:{type:'boolean'},out:{type:'string'},plugin:{type:'string'},help:{type:'boolean',short:'h'},
}})
if(args.help){
  console.log('node dsh-plugin/bench/review-versions.mjs [--plugin DIR] [--out FILE.json] [--smoke]')
  process.exit(0)
}
const format='learnharness-review-versions-v1'
const plugin=fs.realpathSync.native(path.resolve(args.plugin??path.join(import.meta.dirname,'..')))
const out=args.out&&path.resolve(args.out)
if(out){
  assert.ok(out.endsWith('.json'))
  fs.mkdirSync(path.dirname(out),{recursive:true})
  if(fs.existsSync(out))assert.ok(!fs.lstatSync(out).isSymbolicLink() &&
    JSON.parse(fs.readFileSync(out,'utf8')).format===format,'Refusing to overwrite a different report')
}
const {digest,withBook,workspaceKey}=await import(pathToFileURL(path.join(plugin,'sync/store.mjs')))
const [warmups,runs]=args.smoke?[1,3]:[4,24]
const report={format,node:process.version,sqlite:process.versions.sqlite,platform:process.platform,
  warmups,runs,started:new Date(),sources:{},scenarios:[]}
for(const name of ['store','review-versions','review-repair']){
  const file=path.join(plugin,'sync',name+'.mjs')
  if(fs.existsSync(file))report.sources[name]=digest(fs.readFileSync(file))
}
function stats(raw){
  const sorted=raw.slice().sort((a,b)=>a-b)
  const at=p=>sorted[Math.ceil(p*sorted.length)-1]
  return {p50:at(.50),p95:at(.95),raw}
}
function measure(read,samples){
  const start=performance.now()
  const result=read()
  samples?.push(Number((performance.now()-start).toFixed(4)))
  return result
}

function run(home,courses,perCourse,answerBytes){
  const root=path.join(home,'work-'+courses+'-'+answerBytes)
  const base=path.join(home,'lib')
  fs.mkdirSync(root)
  const book=fn=>withBook(root,fn,base)
  const key=(c,i)=>digest('exercise/'+c+'/'+i)
  const ids=Array.from({length:courses},(_,c)=>book(b=>b.publish({
    source:digest('lesson/'+c),channel:'desktop',revision:1,updated:1,title:'课堂 '+c,
    directory:'DSHLearn/练习-'+c,rows:[],mastery:[],
    attempts:Array.from({length:perCourse},(_,i)=>({id:key(c,i),question:'题目 '+i,time:i,grade:'incorrect'})),
  })))
  const db=new DatabaseSync(path.join(base,workspaceKey(root)+'.sqlite'))
  try{
    const text='练'.repeat(Math.floor((answerBytes-8)/3))
    const size=answerBytes-Buffer.byteLength(text)
    const encode=(i,tail=i)=>JSON.stringify({time:i+1000,outcome:'assisted',answer:text+String(tail).padStart(size,'0')})
    const insert=db.prepare('INSERT INTO review VALUES(?,?,?,?)')
    db.exec('BEGIN IMMEDIATE')
    for(let i=0;i<perCourse;i++)for(let c=0;c<courses;c++)insert.run(ids[c],key(c,i),i+1000,encode(i))
    db.exec('COMMIT')
    const edit=db.prepare('UPDATE review SET value=? WHERE course=? AND question=?')
    const first=[],hot=[],reopen=[],afterEdit=[]
    const snapshot=rows=>ids.map(id=>rows.find(x=>x.id===id)?.version)
    const baseline=snapshot(measure(()=>book(b=>b.list()),first))
    assert.ok(baseline.every(Boolean))
    book(b=>{
      for(let i=-warmups;i<runs;i++){
        const versions=snapshot(measure(()=>b.list(),i>=0?hot:null))
        assert.deepEqual(versions,baseline)
      }
    })
    for(let i=-warmups;i<runs;i++){
      const versions=snapshot(measure(()=>book(b=>b.list()),i>=0?reopen:null))
      assert.deepEqual(versions,baseline)
    }
    let previous=baseline[0],changes=0
    for(let i=-warmups;i<runs;i++){
      const tail=perCourse+warmups+i
      edit.run(encode(0,tail),ids[0],key(0,0))
      const versions=snapshot(measure(()=>book(b=>b.list()),i>=0?afterEdit:null))
      if(versions[0]!==previous && i>=0)changes++
      previous=versions[0]
      assert.deepEqual(versions.slice(1),baseline.slice(1))
    }
    edit.run(encode(0),ids[0],key(0,0))
    assert.deepEqual(snapshot(book(b=>b.list())),baseline)
    assert.equal(book(b=>b.view(ids[0])).reviews[key(0,0)].answer,JSON.parse(encode(0)).answer)
    return {courses,perCourse,answerBytes,firstMs:first[0],hot:stats(hot),reopen:stats(reopen),
      afterSameTimeEdit:stats(afterEdit),detectedChanges:changes}
  }finally{db.close()}
}
const parent=fs.realpathSync.native(os.tmpdir())
const home=fs.mkdtempSync(path.join(parent,'lh-review-versions-'))
try{
  for(const [courses,count,bytes] of args.smoke?[[2,8,128]]:[[1,256,128],[1,1024,8192],[4,256,8192]]){
    report.scenarios.push(run(home,courses,count,bytes))
  }
  report.validationPassed=report.scenarios.every(row=>row.detectedChanges===runs)
  report.finished=new Date()
  const payload=JSON.stringify(report,null,2)+'\n'
  if(out)fs.writeFileSync(out,payload)
  else process.stdout.write(payload)
  if(!report.validationPassed)process.exitCode=1
}finally{
  assert.equal(path.dirname(fs.realpathSync.native(home)),parent)
  assert.ok(path.basename(home).startsWith('lh-review-versions-'))
  fs.rmSync(home,{recursive:true,force:true,maxRetries:3})
}
