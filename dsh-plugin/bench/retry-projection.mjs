// Freshly constructed visible lessons. No personal configuration or databases.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {parseArgs} from 'node:util'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'

const {values:args}=parseArgs({options:{
  smoke:{type:'boolean'},'check-retention':{type:'boolean'},out:{type:'string'},plugin:{type:'string'},help:{type:'boolean',short:'h'},
}})
if(args.help){
  console.log('node dsh-plugin/bench/retry-projection.mjs [--plugin DIR] [--out FILE.json] [--smoke] [--check-retention]')
  process.exit(0)
}
const format='learnharness-retry-projection-v1'
const plugin=fs.realpathSync.native(path.resolve(args.plugin??path.join(import.meta.dirname,'..')))
const out=args.out&&path.resolve(args.out)
if(out){
  assert.ok(out.endsWith('.json'))
  fs.mkdirSync(path.dirname(out),{recursive:true})
  if(fs.existsSync(out))assert.ok(!fs.lstatSync(out).isSymbolicLink() &&
    JSON.parse(fs.readFileSync(out,'utf8')).format===format,'Refusing to overwrite a different report')
}
const {createLessonProjector,lessonProjection}=await import(pathToFileURL(path.join(plugin,'sync/plugin.mjs')))
const [warmups,runs]=args.smoke?[1,3]:[4,24]
const result={format,node:process.version,platform:process.platform,warmups,runs,
  started:new Date(),sources:{},scenarios:[]}
const digest=value=>createHash('sha256').update(value).digest('hex')
for(const file of ['src/lesson.js','src/grading.js','src/message-rows.js','sync/plugin.mjs']){
  result.sources[file]=digest(fs.readFileSync(path.join(plugin,file)))
}

function journal(n,mode='retry'){
  const events=[]
  const add=(text,user=false)=>{
    const seq=events.length+1,content=[{type:'text',text}]
    events.push({type:user?'user/message':'assistant/message',seq,time:1000000+seq,
      data:user?{source:{kind:'user'},content}:{message:{content}}})
    return seq
  }
  add('/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题："数列"',true)
  for(let i=0;i<n;i++){
    const id=add('### 随堂题 · 简答\n'+i+' + 2 = ?')
    add('【作答 #'+id+'】\n思路：'+(mode==='retry'?i:i+2),true)
    add(mode==='retry'?'### 批改 · 需复习\n检查步骤。':'### 批改 · 正确\n继续。')
    if(mode!=='retry')continue
    add('【复测 #'+id+'】请换一题。',true)
    const retry=add('### 复测题 · 简答\n'+i+' + 3 = ?')
    add('【作答 #'+retry+'】\n思路：'+(i+3),true)
    add('### 批改 · 正确\n计算无误。')
  }
  return {events,add}
}

function stats(raw){
  const sorted=[...raw].sort((a,b)=>a-b)
  const at=p=>sorted[Math.ceil(p*sorted.length)-1]
  return {p50:at(.50),p95:at(.95),raw}
}

function scenario(mode,n){
  const {events,add}=journal(n,mode)
  const id='lesson'
  const full=lessonProjection(id,events)
  assert.equal(full.attempts.length,n)
  for(const [i,q] of full.attempts.entries()){
    assert.equal(q.question,i+' + 2 = ?')
    if(mode==='retry'){
      assert.equal(q.grade,'incorrect')
      assert.deepEqual(q.review,{time:1000008+i*7,outcome:'independent',answer:'思路：'+(i+3)})
    }else{
      assert.equal(q.grade,'correct')
      assert.equal(q.review,undefined)
    }
  }
  const cold=[],same=[],append=[]
  let reused=0
  const timed=(dest,fn,i)=>{
    const start=performance.now()
    const value=fn()
    const elapsed=performance.now()-start
    if(i>=0)dest.push(Number(elapsed.toFixed(4)))
    return value
  }
  add('讲一下上道题的步骤。',true)
  const longer=events.slice()
  events.pop()
  const extended=lessonProjection(id,longer)
  assert.deepEqual(extended.attempts,full.attempts)
  for(let i=-warmups;i<runs;i++){
    const replay=createLessonProjector()
    const a=timed(cold,()=>replay(id,events),i)
    const b=timed(same,()=>replay(id,events),i)
    const c=timed(append,()=>replay(id,longer),i)
    if(i>=0 && a===b)reused++
    assert.deepEqual(a,full)
    if(a!==b)assert.deepEqual(b,full)
    assert.deepEqual(c,extended)
  }
  // Keep a cross-version checksum of the projection, including its sequence map.
  const fingerprint=snap=>digest(JSON.stringify({...snap,sequence:[...snap.sequence]}))
  return {mode,originals:n,events:events.length,bytes:Buffer.byteLength(JSON.stringify(events)),
    full:fingerprint(full),extended:fingerprint(extended),reused,
    cold:stats(cold),same:stats(same),append:stats(append)}
}

const sizes=args.smoke?[10]:[250,500,1000]
for(const n of sizes)result.scenarios.push(scenario('retry',n))
result.scenarios.push(scenario('direct',args.smoke?20:1000))
// The standard fixture fits as a compact view. Larger bodies or another
// lesson using the budget may deliberately prevent retention in real use.
result.retentionPassed=result.scenarios.every(s=>s.reused===runs)
if(args['check-retention'] && !result.retentionPassed)process.exitCode=1
result.finished=new Date()
const report=JSON.stringify(result,null,2)+'\n'
if(out)fs.writeFileSync(out,report)
else process.stdout.write(report)
