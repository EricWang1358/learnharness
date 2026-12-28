// Run with Node 24+ from a checkout. No installed plugin, network, models or
// user data are needed. SQLite and the two Markdown files live on real disk.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import {basename,dirname,join,resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual,parseArgs} from 'node:util'

const str={type:'string'}
const {values:args}=parseArgs({options:{plugin:str,out:str,suite:str,'list-p95':str,'view-p95':str,
  baseline:{type:'boolean'},help:{type:'boolean',short:'h'}}})
if(args.help){
  console.log('node dsh-plugin/bench/refresh.mjs [--plugin DIR] [--out FILE.json] [--suite p01|p02|both]\n'+
    '  [--list-p95 150] [--view-p95 MS]  Require the selected P95 to be strictly below the limit.\n'+
    '  [--baseline]  Record old-host equal-length rewrite mismatches without failing the baseline run.\n'+
    'Fixtures are temporary siblings of --out, or in the OS temporary directory when writing to stdout.')
  process.exit(0)
}
const plugin=fs.realpathSync.native(resolve(args.plugin??join(import.meta.dirname,'..')))
const out=args.out && resolve(args.out)
const suite=args.suite??'both'
assert.ok(['p01','p02','both'].includes(suite),'--suite must be p01, p02 or both')
for(const [flag,skip] of [['list-p95','p02'],['view-p95','p01']]){
  if(args[flag]!==undefined)assert.ok(suite!==skip && Number.isFinite(+args[flag]) && +args[flag]>0,
    '--'+flag+' requires the corresponding suite and a positive number of milliseconds')
}
const format='learnharness-refresh-v1'
if(out){
  assert.ok(out.endsWith('.json'),'--out must be a .json file')
  fs.mkdirSync(dirname(out),{recursive:true})
  if(fs.existsSync(out))assert.ok(!fs.lstatSync(out).isSymbolicLink() &&
    JSON.parse(fs.readFileSync(out,'utf8')).format===format,'Refusing to replace a different file')
}
const load=file=>import(pathToFileURL(join(plugin,file)))
const {createSync}=await load('sync/host.mjs')
const {lessonProjection,createLessonProjector}=await load('sync/plugin.mjs')
const {withBook,workspaceKey,digest}=await load('sync/store.mjs')
const parent=fs.realpathSync.native(out?dirname(out):os.tmpdir())
const modules=['sync','src'].flatMap(dir=>fs.readdirSync(join(plugin,dir))
  .filter(file=>/\.m?js$/u.test(file)).map(file=>dir+'/'+file)).sort()
const report={format,started:new Date(),node:process.version,platform:os.platform(),release:os.release(),
  arch:os.arch(),cpu:os.cpus()[0]?.model.trim(),plugin,baseline:!!args.baseline,suite,
  moduleDigest:digest(JSON.stringify(modules.map(file=>[file,digest(fs.readFileSync(join(plugin,file)))]))),
  scope:'Serial host requests, in-memory native events, real files and SQLite. No RPC, model, network or rendering.',
  method:'One cold import into an empty book. Warm samples use nearest ranks. Durations in ms exclude assertions.',
  samples:30,checks:[],limits:[]}
const ms=n=>+n.toFixed(3)
function verify(name,pass,legacy=false){
  report.checks.push({name,pass,expectedBaselineMismatch:!!(legacy && args.baseline && !pass)})
  if(!pass && !(legacy && args.baseline))process.exitCode=1
}
function gate(option,duration){
  if(args[option]===undefined)return
  const max=Number(args[option]),pass=duration<max
  report.limits.push({option,maxExclusiveMs:max,observedMs:duration,pass})
  if(!pass)process.exitCode=1
}
async function measure(run,check,warmups,reads=()=>0){
  for(let i=0;i<warmups;i++)check(await run())
  const initial=reads(),raw=[]
  for(let i=0;i<report.samples;i++){
    const t=performance.now()
    const value=await run()
    raw.push(ms(performance.now()-t))
    check(value)
  }
  const sorted=raw.slice().sort((a,b)=>a-b)
  const rank=p=>sorted[Math.ceil(p*raw.length)-1]
  return {warmups,n:raw.length,p50:rank(.5),p95:rank(.95),max:rank(1),
    eventReadsPerRequest:(reads()-initial)/raw.length,raw}
}

function fixture(name,journals){
  const root=join(temp,name),base=join(temp,name+'-book')
  fs.mkdirSync(root)
  const ws={id:'ws',path:root,sessionIds:[...journals.keys()]}
  let reads=0
  const sessions=new Map([...journals].map(([id,events])=>[id,{
    header:{id,cwd:root},get seq(){return events.length},
    async readEvents(start,end){reads++;return start===undefined?events:events.slice(start,end)},
  }]))
  const registry={get:id=>id===ws.id?ws:undefined,list:()=>[ws],archivedSessionIds:[]}
  const sync=createSync({workspaceRegistry:registry,get:key=>key==='sessions'?sessions:undefined},base)
  const call=payload=>sync.request({workspaceId:ws.id,workspacePath:root,...payload})
  const list=(sessionIds=[],diagnostics=false)=>call({action:'list',sessionIds,diagnostics})
  // Read the committed book directly. A view request rechecks the notebook
  // and could conceal a missed invalidation in the preceding list request.
  const history=directory=>withBook(root,b=>b.view(b.byPath(directory)),base)
  return {root,base,ids:ws.sessionIds,list,call,history,reads:()=>reads}
}

const noteFile='课堂笔记.md',progressFile='学习进度.md'
const begin='<!-- DSHLearn:begin -->\n',end='\n<!-- DSHLearn:end -->'
const note=text=>begin+text.repeat(8192-Buffer.byteLength(begin+end))+end
const progress=text=>'<!-- learnharness:course:v1 -->\n### 学习进度\n'+text
const stamp=1700000000
function write(file,text,time=stamp){
  fs.writeFileSync(file,text)
  fs.utimesSync(file,time,time)
}
function pair(root,directory){
  const folder=join(root,directory)
  fs.mkdirSync(folder,{recursive:true})
  write(join(folder,noteFile),note('a'))
  write(join(folder,progressFile),progress('复习代数'))
  return folder
}
function shortLesson(i){
  const user=(seq,content)=>({seq,time:100+seq,type:'user/message',data:{source:{kind:'user'},content}})
  const teacher=(seq,text)=>({seq,time:100+seq,type:'assistant/message',data:{message:{content:[{type:'text',text}]}}})
  const events=[user(0,'/learnharness 续学\n课程名："代数'+i+'"\n课程目录："DSHLearn/代数'+i+'"\n本次主题："数学"')]
  for(let j=0;j<10;j++){
    const n=events.length
    events.push(teacher(n,'### 随堂题 · 单选\n下列哪个式子是恒等式？\nA. x+x=x²\nB. x+x=2x'),
      user(n+1,'【作答 #'+n+'】\n选择：A. x+x=x²\n把握度：90%'),
      teacher(n+2,'### 批改 · 需复习\n请检查合并同类项和幂运算的区别。'),user(n+3,'继续。'))
  }
  assert.equal(events.length,41)
  return events
}

async function listCase(notes){
  const f=fixture(notes?'notes':'control',new Map(Array.from({length:250},(_,i)=>['s'+i,shortLesson(i)])))
  if(notes)for(let i=0;i<250;i++)pair(f.root,'DSHLearn/代数'+i)
  const t=performance.now()
  const first=await f.list(f.ids)
  const coldMs=ms(performance.now()-t)
  assert.equal(first.length,250)
  assert.equal(new Set(first.map(c=>c.directory)).size,250)
  assert.ok(first.every(c=>c.channels.includes('plugin') && c.channels.includes('notes')===notes && c.version))
  const unchanged=values=>assert.ok(isDeepStrictEqual(values,first),'hot poll changed the catalog')
  const coldEventReads=f.reads()
  const hot=await measure(()=>f.list(),unchanged,1,f.reads)
  assert.equal(hot.eventReadsPerRequest,0)
  // Count sync file reads separately, outside the timed loops.
  let syncMarkdownReads=0
  const read=fs.readFileSync
  fs.readFileSync=function(file,...args){
    if(typeof file==='string' && [noteFile,progressFile].includes(basename(file)))syncMarkdownReads++
    return read.call(this,file,...args)
  }
  try{unchanged(await f.list())}finally{fs.readFileSync=read}
  const result={coldMs,coldEventReads,hot,syncMarkdownReadsPerExtraPoll:syncMarkdownReads}
  if(notes){
    gate('list-p95',hot.p95)
    await checkFiles(f)
  }
  return result
}

async function checkFiles(f){
  const dir='DSHLearn/代数0',folder=join(f.root,dir)
  const n=join(folder,noteFile),p=join(folder,progressFile)
  const old=f.history(dir)
  const poll=async(directory=dir,partial=false)=>{
    const {courses,failures}=await f.list([],true)
    assert.deepEqual(failures,partial?[{kind:'notes',retryable:true}]:[])
    const saved=f.history(directory)
    assert.ok(saved && courses.some(c=>c.id===saved.id && c.version===saved.version))
    return saved
  }
  const rewrite=(file,text)=>{
    const before=fs.statSync(file,{bigint:true})
    write(file,text)
    const after=fs.statSync(file,{bigint:true})
    assert.equal(after.size,before.size)
    assert.equal(after.mtimeNs,before.mtimeNs)
  }
  rewrite(n,note('b'))
  let saved=await poll()
  verify('same-size same-mtime notebook rewrite',saved.rows.some(r=>r.tag==='note' && r.text.startsWith('bbb')) &&
    saved.version!==old.version && saved.noteRecovery?.note==='same')
  rewrite(p,progress('复习函数'))
  saved=await poll()
  verify('same-size same-mtime progress rewrite',saved.progress==='复习函数' && saved.noteRecovery?.progress==='same')
  fs.unlinkSync(p)
  const partial=await poll(dir,true)
  verify('missing progress retains the last confirmed pair',partial.version===saved.version && partial.progress===saved.progress)
  write(p,progress('恢复代数'),stamp-60)
  saved=await poll()
  verify('older restore clears partial status',saved.id===old.id && saved.progress==='恢复代数' && saved.noteRecovery?.progress==='older')
  const added='DSHLearn/新增',renamed='DSHLearn/改名'
  const src=pair(f.root,added)
  verify('new folder discovered on empty poll',(await poll(added)).progress==='复习代数')
  fs.renameSync(src,join(f.root,renamed))
  // An out-of-band folder move has no teaching identity proof. Keep the old
  // course, warn about its missing pair, and discover the new path separately.
  const previous=f.history(added)
  const moved=await poll(renamed,!args.baseline)
  verify('renamed directory discovered on empty poll',moved.directory===renamed &&
    moved.id!==previous.id && f.history(added).version===previous.version)
  pair(f.root,added)
  verify('missing directory can be restored without losing its identity',(await poll(added)).id===previous.id)
  fs.unlinkSync(n)
  verify('missing notebook retains the confirmed pair',(await poll(dir,true)).version===saved.version)
  write(n,note('c'),stamp-1)
  verify('notebook restore rechecked',(await poll()).rows.some(r=>r.tag==='note' && r.text.startsWith('ccc')))
}

async function legacyBook(){
  const f=fixture('legacy',new Map())
  const dir='DSHLearn/旧课',folder=pair(f.root,dir)
  await f.list()
  const first=f.history(dir)
  const db=new DatabaseSync(join(f.base,workspaceKey(f.root)+'.sqlite'))
  try{
    const body=JSON.parse(db.prepare("SELECT body FROM source WHERE channel='notes'").get().body)
    delete body.noteFiles
    delete body.progressTime
    body.progress='### 学习进度\n复习代数'
    db.prepare("UPDATE source SET body=?,hash='legacy' WHERE channel='notes'").run(JSON.stringify(body))
  }finally{db.close()}
  write(join(folder,progressFile),progress('还原旧课'),stamp-90)
  await f.list()
  const recovered=f.history(dir)
  verify('legacy snapshot without per-file metadata',recovered.id===first.id && recovered.progress==='还原旧课')
}

function longLesson(){
  const events=[]
  function add(text,user=false){
    const seq=events.length+1,content=[{type:'text',text}]
    events.push({type:user?'user/message':'assistant/message',seq,time:1000000+seq,
      data:user?{source:{kind:'user'},content}:{message:{content}}})
  }
  add('/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题："数列"',true)
  for(let i=0;i<1000;i++){
    add('### 随堂题 · 单选\n第'+(i+1)+'问。已知一个数列首项为 2，公差为 2，求数列的第三项。\nA. 2\nB. 4\nC. 6\nD. 8')
    add('【作答 #'+events.length+'】\n选择：C. 6\n把握度：90%\n思路：已知首项是 2，按公差相加两次。',true)
    add('### 批改 · 正确\n推导过程完整，第三项为 6。下次试着写出一般项。')
  }
  return {events,add}
}

async function viewCase(){
  const {events,add}=longLesson()
  const bytes=Buffer.byteLength(JSON.stringify(events))
  assert.equal(events.length,3001)
  assert.equal(bytes,674647)
  const id='session',directory='DSHLearn/数学'
  const f=fixture('long',new Map([[id,events]]))
  const view=version=>f.call({action:'view',sessionId:id,directory,version})
  const t=performance.now()
  const first=await view()
  const coldMs=ms(performance.now()-t)
  assert.ok(first.version)
  const unchanged=value=>assert.deepEqual(value,{unchanged:true})
  unchanged(await view(first.version))
  const hot=await measure(()=>view(first.version),unchanged,5,f.reads)
  gate('view-p95',hot.p95)
  const replay=()=>lessonProjection(id,events)
  const project=createLessonProjector?.()??lessonProjection
  const snapshot=project(id,events)
  assert.equal(snapshot.attempts.length,1000)
  assert.ok(isDeepStrictEqual(snapshot,replay()))
  const fullReplay=await measure(replay,value=>assert.equal(value.attempts.length,1000),5)
  const sameProjection=await measure(()=>project(id,events),value=>{
    assert.equal(value.attempts.length,1000)
    if(createLessonProjector)assert.ok(value===snapshot,'unchanged journal missed the projection cache')
  },5)
  const result={questions:1000,events:events.length,bytes,coldMs,hot,fullReplay,sameProjection,
    cacheAvailable:!!createLessonProjector,changes:[]}
  let version=first.version
  async function change(name,legacy=false){
    const expected=replay(),actual=project(id,events)
    verify(name+' projection equals full replay',isDeepStrictEqual(actual,expected))
    // A session-scoped view intentionally omits its own transcript. Compare
    // the committed book with an independent cold projection, ignoring UUIDs.
    const reference=withBook(f.root,b=>b.view(b.publish(expected)),join(temp,'reference-'+name))
    const started=performance.now()
    const response=await view(version)
    const elapsedMs=ms(performance.now()-started)
    const history=f.history(directory)
    const matched=history.id===first.id && isDeepStrictEqual(history,{...reference,id:first.id})
    verify(name+' persisted history equals cold replay',matched,legacy)
    verify(name+' returns the fresh version',!response.unchanged && response.version===reference.version &&
      response.version!==version,legacy)
    version=history.version
    unchanged(await view(version))
    result.changes.push({name,elapsedMs,events:events.length,unchanged:!!response.unchanged,matched})
  }
  const verdict=events[1500].data.message.content[0]
  verdict.text=verdict.text.replace('正确','错误')
  assert.equal(Buffer.byteLength(JSON.stringify(events)),bytes)
  assert.equal(replay().attempts[499].grade,'incorrect')
  await change('replace',true)
  events.splice(1,6,...events.slice(4,7),...events.slice(1,4))
  await change('reorder',true)
  add('### 学习进度\n继续学习数列。')
  await change('append')
  return result
}

const temp=fs.mkdtempSync(join(parent,'lh-refresh-'))
try{
  if(suite!=='p02'){
    assert.equal(Buffer.byteLength(note('a')),8192)
    assert.equal(Buffer.byteLength(progress('复习代数')),61)
    report.p01={courses:250,eventsEach:41,noteBytes:8192,progressBytes:61,
      control:await listCase(false),notes:await listCase(true)}
    await legacyBook()
  }
  if(suite!=='p01')report.p02=await viewCase()
  report.validationPassed=report.checks.every(c=>c.pass)
  report.finished=new Date()
  const json=JSON.stringify(report,null,2)+'\n'
  if(out){
    fs.writeFileSync(out,json)
    console.log(out)
    for(const [label,item] of [['control',report.p01?.control],['notes',report.p01?.notes],['view',report.p02]]){
      if(item)console.log(label,'cold',item.coldMs,'hot P50',item.hot.p50,'P95',item.hot.p95,'ms')
    }
    for(const c of [...report.checks,...report.limits])if(!c.pass)console.log(c)
  }else process.stdout.write(json)
}finally{
  assert.equal(dirname(fs.realpathSync.native(temp)),parent)
  assert.ok(basename(temp).startsWith('lh-refresh-'))
  fs.rmSync(temp,{recursive:true,force:true,maxRetries:3})
}
