// From a LearnHarness checkout: node --import tsx scripts/bench-desktop-refresh.mjs
// Isolated CourseDirectory, real Markdown files and SQLite, synthetic desktop
// shell transcripts. Preload the shared book exactly once, outside all timings.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import {basename,dirname,join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual,parseArgs} from 'node:util'

const str={type:'string'},flag={type:'boolean'}
const {values:args}=parseArgs({options:{checkout:str,out:str,'list-p95':str,smoke:flag,help:{...flag,short:'h'}}})
if(args.help){
  console.log('node --import tsx scripts/bench-desktop-refresh.mjs [--checkout DIR] [--out FILE.json] [--smoke] [--list-p95 150]')
  process.exit(0)
}
const checkout=fs.realpathSync.native(resolve(args.checkout??'.'))
const out=args.out && resolve(args.out)
const format='learnharness-desktop-refresh-v1'
if(out){
  assert.ok(out.endsWith('.json'),'--out must be a .json file')
  fs.mkdirSync(dirname(out),{recursive:true})
  if(fs.existsSync(out))assert.ok(!fs.lstatSync(out).isSymbolicLink() &&
    JSON.parse(fs.readFileSync(out,'utf8')).format===format,'Refusing to replace a different file')
}
const max=Number(args['list-p95'])
if(args['list-p95']!==undefined)assert.ok(Number.isFinite(max)&&max>0)
const parent=fs.realpathSync.native(out?dirname(out):os.tmpdir())
const temp=fs.mkdtempSync(join(parent,'lh-desktop-refresh-'))
process.env.LH_DATA_DIR=join(temp,'service')
process.env.LH_AUTH_FILE=join(temp,'service','auth.json')
const load=file=>import(pathToFileURL(join(checkout,file)))
const {ClassroomSync}=await load('src/server/dsh-classroom-sync.ts')
const {CourseDirectory}=await load('src/server/dsh-workspaces.ts')
const {lessonProjection}=await load('dsh-plugin/sync/plugin.mjs')
const {withBook,digest}=await load('dsh-plugin/sync/store.mjs')
const files=['src/server/dsh-classroom-sync.ts','src/server/dsh-workspaces.ts',
  'src/server/dsh-retest-store.ts','src/server/dsh-sync-book.ts','src/server/dsh-sync-projection.ts',
  ...(fs.existsSync(join(checkout,'src/server/dsh-classroom-files.ts'))?['src/server/dsh-classroom-files.ts']:[]),
  ...fs.readdirSync(join(checkout,'dsh-plugin/sync')).filter(file=>file.endsWith('.mjs')).map(file=>'dsh-plugin/sync/'+file)].sort()
const [count,samples]=args.smoke?[4,3]:[250,30]
const report={format,started:new Date(),node:process.version,platform:os.platform(),release:os.release(),
  arch:os.arch(),cpu:os.cpus()[0]?.model.trim(),checkout,smoke:!!args.smoke,
  moduleDigest:digest(JSON.stringify(files.map(file=>[file,digest(fs.readFileSync(join(checkout,file)))]))),
  scope:'Desktop ClassroomSync.refresh only. Serial requests, real files and SQLite, empty imported native shell records. No renderer or tutor.',
  method:'One cold desktop import into a pre-seeded shared book. One warm-up per case. Nearest ranks. Milliseconds exclude assertions.',
  samples,count,eventsPerCourse:41,noteBytes:8192,progressBytes:61,checks:[]}
const ms=n=>+n.toFixed(3)
function verify(name,pass){
  report.checks.push({name,pass:!!pass})
  if(!pass)process.exitCode=1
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


function fixture(notes){
  const dir=join(temp,notes?'notes':'control')
  const root=join(dir,'workspace'),data=join(dir,'data'),base=join(dir,'book')
  fs.mkdirSync(root,{recursive:true})
  fs.mkdirSync(join(data,'chats'),{recursive:true})
  const directory=new CourseDirectory(data,base)
  directory.register(root)
  let created=0
  const path=id=>join(data,'chats',id+'.json')
  const chats={
    getChat:id=>JSON.parse(fs.readFileSync(path(id),'utf8')),
    createChat(title,kind){
      const id='shell-'+(++created),createdAt=new Date(stamp*1000).toISOString()
      const record={id,title,kind,createdAt,updatedAt:createdAt,messages:[]}
      fs.writeFileSync(path(id),JSON.stringify(record),{flag:'wx'})
      return record
    },
    deleteChat:id=>{throw Error('unexpected import rollback '+id)}
  }
  const book=fn=>withBook(root,fn,base)
  book(b=>b.batchPlugins(batch=>{
    for(let i=0;i<count;i++){
      const lesson=lessonProjection('s'+i,shortLesson(i))
      assert.equal(lesson.attempts.length,10)
      const {hash}=batch.publishPlugin(lesson)
      assert.ok(hash)
      if(notes)pair(root,lesson.directory)
    }
  }))
  let sync=new ClassroomSync(directory,chats)
  return {root,book,directory,refresh:()=>sync.refresh(),restart:()=>{sync=new ClassroomSync(directory,chats)},
    history:name=>book(b=>b.view(b.byPath(name))),created:()=>created}
}

// A four-course smoke fixture can finish before the filesystem change-time
// guard expires. Wait for the same eligibility as production, outside all
// timings. Never use the observed read counts to decide when to take a sample.
async function waitForIdleFiles(directory,ids,notes){
  const {inspectClassroomFiles}=await import('../src/server/dsh-classroom-files.ts')
  const [space]=directory.read().spaces
  const deadline=performance.now()+5000
  for(;;){
    const files=await inspectClassroomFiles(directory,space,ids,()=>assert.fail('fixture inspection failed'))
    const pairs=[...files.notes.values()].flatMap(result=>result.items).filter(item=>!item.empty)
    assert.equal(pairs.length,notes?count:0)
    if(files.chats.size===count && pairs.every(item=>item.stamp))return
    assert.ok(performance.now()<deadline,'desktop fixture did not reach a stable file identity')
    await new Promise(done=>setTimeout(done,10))
  }
}

async function listCase(notes){
  const f=fixture(notes)
  const start=performance.now()
  const first=await f.refresh()
  const coldMs=ms(performance.now()-start)
  assert.equal(first.unavailable,0)
  assert.equal(first.added,count)
  assert.equal(Object.keys(first.versions).length,count)
  const courses=f.book(b=>b.list())
  assert.equal(courses.length,count)
  assert.ok(courses.every(c=>c.channels.includes('plugin') && c.channels.includes('notes')===notes && c.version))
  if(args.smoke)await waitForIdleFiles(f.directory,Object.keys(first.versions),notes)
  const stable={...first,added:0}
  const check=value=>assert.ok(isDeepStrictEqual(value,stable),'hot poll changed the desktop catalog')
  check(await f.refresh())
  const raw=[]
  for(let i=0;i<samples;i++){
    const tick=performance.now()
    const value=await f.refresh()
    raw.push(ms(performance.now()-tick))
    check(value)
  }
  const sorted=raw.slice().sort((a,b)=>a-b)
  const rank=p=>sorted[Math.ceil(p*raw.length)-1]
  const hot={warmups:1,n:samples,p50:rank(.5),p95:rank(.95),max:rank(1),raw}
  const read=fs.readFileSync
  let markdown=0,chats=0,index=0
  fs.readFileSync=function(file,...rest){
    if(typeof file==='string'){
      if([noteFile,progressFile].includes(basename(file)))markdown++
      if(basename(dirname(file))==='chats')chats++
      if(basename(file)==='courses.json')index++
    }
    return read.call(this,file,...rest)
  }
  try{check(await f.refresh())}finally{fs.readFileSync=read}
  assert.equal(f.created(),count)
  if(notes){
    if(max)verify('hot P95 below '+max+' ms',hot.p95<max)
    await checkFiles(f)
  }
  return {coldMs,hot,syncReadsPerExtraPoll:{markdown,chats,index}}
}

async function checkFiles(f){
  const dir='DSHLearn/代数0',folder=join(f.root,dir)
  const n=join(folder,noteFile),p=join(folder,progressFile)
  const old=f.history(dir)
  const poll=async(directory=dir,partial=false)=>{
    const result=await f.refresh()
    verify(directory+' unavailable '+Number(partial),result.unavailable===Number(partial))
    const saved=f.history(directory)
    assert.ok(saved && Object.values(result.versions).includes(saved.version))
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
  f.restart()
  verify('restart without duplicate native imports',(await poll()).version===saved.version && f.created()===count)
  const added='DSHLearn/新增',renamed='DSHLearn/改名'
  const src=pair(f.root,added)
  verify('new folder discovered on empty poll',(await poll(added)).progress==='复习代数')
  fs.renameSync(src,join(f.root,renamed))
  // An out-of-band folder move has no teaching identity proof. Keep the old
  // course, warn about its missing pair, and discover the new path separately.
  const previous=f.history(added)
  const moved=await poll(renamed,true)
  verify('renamed directory discovered on empty poll',moved.directory===renamed &&
    moved.id!==previous.id && f.history(added).version===previous.version)
  pair(f.root,added)
  verify('missing directory can be restored without losing its identity',(await poll(added)).id===previous.id)
  fs.unlinkSync(n)
  verify('missing notebook retains the confirmed pair',(await poll(dir,true)).version===saved.version)
  write(n,note('c'),stamp-1)
  verify('notebook restore rechecked',(await poll()).rows.some(r=>r.tag==='note' && r.text.startsWith('ccc')))
}


assert.equal(Buffer.byteLength(note('a')),report.noteBytes)
assert.equal(Buffer.byteLength(progress('复习代数')),report.progressBytes)
try{
  report.control=await listCase(false)
  report.notes=await listCase(true)
  report.finished=new Date()
  const json=JSON.stringify(report,null,2)+'\n'
  if(out){
    fs.writeFileSync(out,json)
    for(const key of ['control','notes']){
      const {coldMs,hot,syncReadsPerExtraPoll}=report[key]
      console.log(key,'cold',coldMs,'hot P50/P95',hot.p50,hot.p95,'ms',syncReadsPerExtraPoll)
    }
    const failures=report.checks.filter(c=>!c.pass)
    console.log('checks',report.checks.length-failures.length,'/',report.checks.length,failures)
  }else process.stdout.write(json)
}finally{
  assert.equal(dirname(fs.realpathSync.native(temp)),parent)
  assert.ok(basename(temp).startsWith('lh-desktop-refresh-'))
  fs.rmSync(temp,{recursive:true,force:true,maxRetries:3})
}
