// Node 24+. One private SQLite book, deterministic in-memory sessions and
// the real host catalog. No live workspace, model, network or browser.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import {basename,dirname,join,resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual,parseArgs} from 'node:util'

const str={type:'string'},flag={type:'boolean'}
const {values:args}=parseArgs({options:{plugin:str,out:str,smoke:flag,baseline:flag,help:{...flag,short:'h'}}})
if(args.help){
  console.log('node dsh-plugin/bench/review-links.mjs [--plugin DIR] [--out FILE.json] [--smoke] [--baseline]\n'+
    '  --smoke uses smaller pages and fewer samples. --baseline labels known legacy mismatches.\n'+
    '  Missing verdicts still fail validation and set exit code 1. The JSON includes all timings.')
  process.exit(0)
}
const plugin=fs.realpathSync.native(resolve(args.plugin??join(import.meta.dirname,'..')))
const out=args.out && resolve(args.out)
const format='learnharness-review-links-v1'
if(out){
  assert.ok(out.endsWith('.json'),'--out must be a .json file')
  fs.mkdirSync(dirname(out),{recursive:true})
  if(fs.existsSync(out))assert.ok(!fs.lstatSync(out).isSymbolicLink() &&
    JSON.parse(fs.readFileSync(out,'utf8')).format===format,'Refusing to replace a different file')
}
const load=file=>import(pathToFileURL(join(plugin,file)))
const {createSync}=await load('sync/host.mjs')
const {lessonProjection}=await load('sync/plugin.mjs')
const {withBook,workspaceKey,digest}=await load('sync/store.mjs')
const {sharedQuestion}=await load('src/sync.js')
const modules=['sync','src'].flatMap(dir=>fs.readdirSync(join(plugin,dir))
  .filter(file=>/\.m?js$/u.test(file)).map(file=>dir+'/'+file)).sort()
const [page,pending,warmups,samples]=args.smoke?[4,8,1,3]:[64,256,2,30]
const report={format,started:new Date(),node:process.version,platform:os.platform(),release:os.release(),
  arch:os.arch(),cpu:os.cpus()[0]?.model.trim(),plugin,baseline:!!args.baseline,smoke:!!args.smoke,
  moduleDigest:digest(JSON.stringify(modules.map(file=>[file,digest(fs.readFileSync(join(plugin,file)))]))),
  parameters:{page,unrelatedOriginals:page,pending,legacyDesktop:1,pluginOriginals:pending-1,
    eventsPerSession:4,warmups,samples},
  method:'Milliseconds. Serial list requests include native reads, projection and SQLite. Match pages include opening and closing the book. Assertions and fixture creation are untimed. Percentiles use nearest rank.',
  cold:{},hot:{},checks:[]}
const ms=n=>+n.toFixed(3)
const directory='DSHLearn/数学'
const start=topic=>'/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题：'+JSON.stringify(topic)
const journal=(time,...rows)=>rows.map((content,seq)=>seq%2 ?
  {type:'assistant/message',seq,time:time+seq,data:{message:{content}}} :
  {type:'user/message',seq,time:time+seq,data:{source:{kind:'user'},content}})

function fixture(temp){
  const root=join(temp,'workspace'),base=join(temp,'book')
  fs.mkdirSync(root)
  const sessions=new Map(),snaps=new Map(),expected=new Map()
  let reads=0
  function add(id,events){
    const snap=lessonProjection(id,events)
    snaps.set(id,snap)
    sessions.set(id,{header:{id,cwd:root},seq:events.length,async readEvents(){reads++;return events}})
    return snap
  }
  const originals=[],targets=[],retests=[]
  const desktop=digest('desktop-question')
  function original(id){
    const snap=add(id,journal(101,start('运算'),'### 随堂题 · 简答\n2+3？','【作答 #1】\n思路：4','### 批改 · 需复习'))
    assert.equal(snap.attempts.length,1)
    return snap.attempts[0].id
  }
  for(let i=0;i<page;i++){
    originals.push('seed-'+i)
    original(originals[i])
  }
  for(let i=0;i<pending;i++){
    if(i)targets.push('target-'+i)
    const id=i?original(targets.at(-1)):desktop
    const answer='思路：'+(6+i),time=201+i*10
    retests.push('remote-'+i)
    const snap=add(retests[i],journal(time,start(sharedQuestion(id)),'### 复测题 · 简答\n3+'+(3+i)+'？',
      '【作答 #1】\n'+answer,'### 批改 · 正确'))
    const review={time:time+3,answer,outcome:'independent'}
    assert.deepEqual(snap.reviews,[{id,review}])
    assert.equal(snap.attempts.length,0)
    expected.set(id,review)
  }
  assert.equal(expected.size,pending)
  const ws={id:'w',path:root,sessionIds:[...sessions.keys()]}
  const workspaceRegistry={get:()=>ws,list:()=>[ws],archivedSessionIds:[]}
  const make=()=>createSync({workspaceRegistry,get:k=>k==='sessions'?sessions:undefined},base)
  let host=make()
  const list=sessionIds=>host.request({action:'list',workspaceId:ws.id,workspacePath:root,
    sessionIds,diagnostics:true,verifyNotes:true})
  const book=fn=>withBook(root,fn,base)
  const history=()=>book(b=>b.view(b.byPath(directory)))
  const file=workspaceKey(root)+'.sqlite'
  function matches(ids){
    const db=new DatabaseSync(join(base,file),{readOnly:true})
    const items=[]
    try{
      const query=db.prepare('SELECT hash FROM source WHERE id=?')
      for(const id of ids){
        const snap=snaps.get(id)
        items.push([snap.source,query.get(snap.source).hash,snap])
      }
    }finally{db.close()}
    const page=items.map(([,hash,snap])=>({hash,snap}))
    return ()=>book(b=>b.checkPluginPage?b.checkPluginPage(page).map(state=>state==='confirmed'):
      items.map(([source,hash,snap])=>b.pluginMatches(source,hash,snap)))
  }
  function publishV1(){
    // Copy only the original v1 source row. An older desktop can supply a
    // question but cannot publish or acknowledge a newer writer's retest.
    const other=join(temp,'desktop')
    withBook(root,b=>b.publish({source:digest('desktop'),channel:'desktop',directory,
      title:'数学',revision:104,updated:104,rows:[],mastery:[],
      attempts:[{id:desktop,time:104,question:'2+3？',topic:'运算',grade:'incorrect',answer:'4'}]}),other)
    const course=book(b=>b.byPath(directory))
    const db=new DatabaseSync(join(base,file))
    try{
      db.prepare('ATTACH DATABASE ? AS old').run(join(other,file))
      assert.equal(db.prepare('INSERT INTO main.source SELECT id,?,channel,revision,updated,hash,body FROM old.source')
        .run(course).changes,1)
    }finally{db.close()}
  }
  return {list,history,matches,publishV1,originals,targets,retests,expected,desktop,
    reads:()=>reads,restart:()=>{host=make()}}
}

function catalog(result){
  assert.deepEqual(result.failures,[])
  assert.deepEqual(result.retryIds,[])
  assert.equal(result.courses.length,1)
  assert.equal(result.courses[0].directory,directory)
  return result.courses[0]
}
async function measure(run,check){
  const raw=[]
  for(let i=-warmups;i<samples;i++){
    const tick=performance.now()
    const value=await run()
    if(i>=0)raw.push(ms(performance.now()-tick))
    check(value)
  }
  const sorted=raw.slice().sort((a,b)=>a-b)
  const rank=p=>sorted[Math.ceil(p*samples)-1]
  return {p50:rank(.5),p95:rank(.95),max:rank(1),raw}
}
async function hot(f,name,ids){
  const version=f.history().version
  const match=await measure(f.matches(ids),values=>assert.deepEqual(values,Array(ids.length).fill(true)))
  const before=f.reads()
  const list=await measure(()=>f.list(ids),result=>assert.equal(catalog(result).version,version))
  const readsPerList=(f.reads()-before)/(samples+warmups)
  assert.equal(readsPerList,ids.length)
  report.hot[name]={sessions:ids.length,readsPerList,match,list}
}
async function publish(f,name,ids){
  const raw=[],sizes=[]
  let version
  for(let i=0;i<ids.length;i+=page){
    const slice=ids.slice(i,i+page)
    const tick=performance.now()
    const result=await f.list(slice)
    raw.push(ms(performance.now()-tick))
    sizes.push(slice.length)
    version=catalog(result).version
  }
  report.cold[name]={sizes,raw,totalMs:ms(raw.reduce((a,b)=>a+b,0))}
  // Do not call host.view: it could repair a failed list before validation.
  const saved=f.history()
  assert.equal(saved.version,version)
  assert.equal(new Set(saved.attempts.map(a=>a.id)).size,saved.attempts.length)
  return saved
}
function verify(f,name,saved,keys){
  const attempts=new Map(saved.attempts.map(a=>[a.id,a]))
  const correct=keys.filter(id=>isDeepStrictEqual(saved.reviews[id],f.expected.get(id)) &&
    isDeepStrictEqual(attempts.get(id)?.review,f.expected.get(id))).length
  const pass=correct===keys.length
  report.checks.push({name,expected:keys.length,correct,pass,expectedBaselineMismatch:!!args.baseline && !pass})
  if(!pass)process.exitCode=1
}
async function run(f){
  const {originals,retests,targets,desktop,expected}=f
  const remotePage=retests.slice(0,page)
  const seed=await publish(f,'originals',originals)
  assert.equal(seed.attempts.length,page)
  await hot(f,'originalsOnly',originals)
  const waiting=await publish(f,'missingTargets',retests)
  assert.deepEqual(waiting.attempts,seed.attempts)
  assert.deepEqual(waiting.reviews,{})
  await hot(f,'originalsWhileWaiting',originals)
  await hot(f,'retestsWhileWaiting',remotePage)

  f.publishV1()
  const mixed=await publish(f,'retestsAfterLegacyDesktop',remotePage)
  assert.equal(mixed.attempts.length,page+1)
  assert.equal(mixed.attempts.find(a=>a.id===desktop)?.channel,'desktop')
  assert.ok(Object.keys(mixed.reviews).every(id=>id===desktop))
  verify(f,'unchanged retest page links the v1 desktop original',mixed,[desktop])

  f.restart()
  const drained=await publish(f,'drainAfterRestart',targets)
  assert.equal(drained.attempts.length,page+pending)
  assert.ok(Object.keys(drained.reviews).every(id=>expected.has(id)))
  assert.ok(drained.attempts.every(a=>a.grade==='incorrect' && (!a.review || expected.has(a.id))))
  verify(f,'arriving plugin originals recover every deferred verdict',drained,[...expected.keys()].slice(1))
  verify(f,'desktop verdict survives the restart and drain',drained,[desktop])
  await hot(f,'originalsAfterDrain',originals)
  await hot(f,'retestsAfterDrain',remotePage)
  assert.deepEqual(f.history(),drained)
}

const parent=fs.realpathSync.native(out?dirname(out):os.tmpdir())
const temp=fs.mkdtempSync(join(parent,'lh-review-links-'))
try{
  await run(fixture(temp))
  report.validationPassed=report.checks.every(check=>check.pass)
  report.finished=new Date()
  const json=JSON.stringify(report,null,2)+'\n'
  if(out){
    fs.writeFileSync(out,json)
    console.log(out)
    for(const [name,{totalMs}] of Object.entries(report.cold))console.log(name,'total',totalMs,'ms')
    for(const [name,{match,list}] of Object.entries(report.hot))
      console.log(name,'match P50/P95',match.p50,match.p95,'list P50/P95',list.p50,list.p95,'ms')
    for(const check of report.checks)console.log(check.name,check.correct+'/'+check.expected)
  }else process.stdout.write(json)
}finally{
  assert.equal(dirname(fs.realpathSync.native(temp)),parent)
  assert.ok(basename(temp).startsWith('lh-review-links-'))
  fs.rmSync(temp,{recursive:true,force:true,maxRetries:3})
}
