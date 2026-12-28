// Node 24+ with --import tsx. All answers and source files are synthetic.
// Measure the native desktop handlers separately from network and rendering.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join,resolve,basename,dirname} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import {parseArgs} from 'node:util'
import {DatabaseSync} from 'node:sqlite'

const {values:args}=parseArgs({options:{
  out:{type:'string'},checkout:{type:'string'},'check-reads':{type:'boolean'},'check-delivery':{type:'boolean'},smoke:{type:'boolean'},help:{type:'boolean',short:'h'},
}})
if(args.help){
  console.log('node --import tsx scripts/bench-desktop-retests.mjs [--checkout DIR] [--out FILE.json] [--smoke] [--check-reads] [--check-delivery]')
  process.exit(0)
}
const checkout=fs.realpathSync.native(resolve(args.checkout??join(import.meta.dirname,'..')))
const mod=file=>import(pathToFileURL(join(checkout,file)))
const [size,n,batch,deliveries]=args.smoke?[40,3,17,2]:[1000,30,64,12]
const format='learnharness-desktop-retests-v1'
const out=args.out && resolve(args.out)
if(out){
  assert.ok(out.endsWith('.json'))
  fs.mkdirSync(dirname(out),{recursive:true})
  if(fs.existsSync(out))assert.ok(!fs.lstatSync(out).isSymbolicLink() &&
    JSON.parse(fs.readFileSync(out,'utf8')).format===format,'Refusing to overwrite a different format')
}
const parent=fs.realpathSync.native(tmpdir())
const temp=fs.mkdtempSync(join(parent,'lh-retest-bench-'))
const root=join(temp,'workspace'),base=join(temp,'library')

async function run(){
  // The desktop service resolves its stores during module initialization.
  process.env.LH_DATA_DIR=join(temp,'service')
  process.env.LH_AUTH_FILE=join(temp,'service','auth.json')
  const {withBook,digest,exerciseVersion,workspaceKey}=await mod('dsh-plugin/sync/store.mjs')
  const {lessonProjection}=await mod('dsh-plugin/sync/plugin.mjs')
  const {CourseDirectory,hashText}=await mod('src/server/dsh-workspaces.ts')
  const {ClassroomSync}=await mod('src/server/dsh-classroom-sync.ts')
  const {sharedHistory}=await mod('src/server/dsh-sync-book.ts')
  const {retestRequest,getRetestBatch}=await mod('src/server/dsh-retest.ts')
  const {readRetests}=await mod('src/server/dsh-retest-store.ts')
  const stamp=()=>new Date().toISOString()
  const report={format,at:stamp(),node:process.version,platform:process.platform,
    params:{size,n,batch,deliveries,readWarmups:3,deliveryWarmups:1},timings:{},probes:{},files:{}}
  for(const folder of ['src/server','dsh-plugin/sync','dsh-plugin/src']){
    for(const name of fs.readdirSync(join(checkout,folder)).sort()){
      if(folder==='src/server'?!/^dsh-.*\.ts$/u.test(name):!/\.m?js$/u.test(name))continue
      const file=folder+'/'+name
      report.files[file]=digest(fs.readFileSync(join(checkout,file),'utf8').replaceAll('\r\n','\n'))
    }
  }
  const events=[]
  function add(text,user=false){
   const seq=events.length+1,content=[{type:'text',text}]
   events.push({type:user?'user/message':'assistant/message',seq,time:1000000+seq,
     data:user?{source:{kind:'user'},content}:{message:{content}}})
  }
  add('/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题："数列"',true)
  for(let i=0;i<size;i++){
   add('### 随堂题 · 单选\n第'+(i+1)+'问。已知一个数列首项为 2，公差为 2，求数列的第三项。\nA. 2\nB. 4\nC. 6\nD. 8')
   add('【作答 #'+events.length+'】\n选择：B. 4\n把握度：90%\n思路：已知首项是 2，按公差相加一次。',true)
   add('### 批改 · 需复习\n推导过程遗漏了一步，第三项为 6。下次试着写出一般项。')
  }
  const snap=lessonProjection('session',events)
  report.params.events=events.length
  report.params.bytes=Buffer.byteLength(JSON.stringify(events))
  assert.equal(snap.attempts.length,size)
  assert(snap.attempts.every(q=>q.grade==='incorrect'))
  fs.mkdirSync(root)
  const directory=new CourseDirectory(join(temp,'data'),base)
  const space=directory.register(root).id
  const course='empty-shell'
  let record
  const chats={getChat:id=>id===course?record:null,listChats:()=>record?[record]:[],deleteChat:()=>{throw Error('unexpected')},createChat(title){
   assert(!record);const createdAt='2026-01-01T00:00:00.000Z'
   record={id:course,title,createdAt,updatedAt:createdAt,messages:[]}
   return record
  }}
  const book=fn=>withBook(root,fn,base)
  const key=book(b=>b.publish(snap))
  const sync=new ClassroomSync(directory,chats)
  assert.equal((await sync.refresh()).added,1)
  const request=payload=>retestRequest(directory,chats,{...payload,space})
  const id=snap.attempts.at(-1).id
  const refs=snap.attempts.slice(-Math.min(10,size)).map(({id})=>({id,course}))
  const journal=join(directory.folder,'retest-'+hashText(course)+'.json')
  const file=join(base,workspaceKey(root)+'.sqlite')
  const db=new DatabaseSync(file)
  let questionBody
  try{questionBody=db.prepare('SELECT body FROM source WHERE id=?').get(snap.source).body}
  finally{db.close()}
  report.params.sourceBytes=Buffer.byteLength(questionBody)
  function review(count,bound=true) {
   const attempts={},bindings={},pending=[]
   for (const q of snap.attempts.slice(0,count)){
    attempts[q.id]={time:2000000+pending.length,outcome:'independent',answer:'改为 C. 6'}
    bindings[q.id]=exerciseVersion(q)
    pending.push(q.id)
   }
   fs.writeFileSync(journal,JSON.stringify({version:1,attempts,pending,...bound&&{bindings}}))
  }
  const ms=value=>+value.toFixed(3)
  const times=values=>{
   const sorted=values.slice().sort((a,b)=>a-b)
   const at=q=>sorted[Math.ceil(values.length*q)-1]
   return {p50:at(.5),p95:at(.95),min:sorted[0],max:sorted.at(-1),values}
  }
  async function measure(name,job,verify){
  const vals=[]
  for(let i=0;i<n+3;i++){
   const t=performance.now()
   const result=await job()
   const value=ms(performance.now()-t)
   verify(result)
   if(i>=3)vals.push(value)
  }
  report.timings[name]=times(vals)
  if(out)console.log(name,report.timings[name].p50,report.timings[name].p95)
 }
 async function probe(name,job){
  const original=JSON.parse,read=fs.readFileSync,prepare=DatabaseSync.prototype.prepare
  const p={bodyDecodes:0,indexReads:0,journalReads:0,opens:0,repairs:0,gradeQueries:0,sourceScans:0,transactions:0,writeTransactions:0}
  JSON.parse=function(text,...args){if(text===questionBody)p.bodyDecodes++;return original(text,...args)}
  fs.readFileSync=function(f,...args){if(f===journal)p.journalReads++;if(String(f).endsWith('courses.json'))p.indexReads++;return read(f,...args)}
  DatabaseSync.prototype.prepare=function(sql,...args){
    if(sql.includes('PRAGMA user_version'))p.opens++
    if(sql.includes('FROM review WHERE course=?')&&!sql.includes('AND question=?'))p.gradeQueries++
    if(sql.includes('FROM source')&&sql.includes('body'))p.sourceScans++
    if(sql.includes('FROM review_repair'))p.repairs++
    return prepare.call(this,sql,...args)
  }
  const exec=DatabaseSync.prototype.exec
  DatabaseSync.prototype.exec=function(sql,...args){
     if(sql.startsWith('BEGIN'))p.transactions++
     if(sql.startsWith('BEGIN IMMEDIATE'))p.writeTransactions++
     return exec.call(this,sql,...args)
   }
  try{await job()} finally {
    DatabaseSync.prototype.exec=exec
    DatabaseSync.prototype.prepare=prepare
    JSON.parse=original
    fs.readFileSync=read
  }
  report.probes[name]=p
 }
 const jobs={
  list:()=>request({action:'retest-list',status:'pending'}),
  detail:()=>request({action:'retest-detail',id,course}),
  history:()=>sharedHistory(directory,course),
  batch:()=>getRetestBatch(directory,chats,refs,space),
  resolved:()=>readRetests(directory,course)
 }
 const verify=n=>({
  list:r=>{assert.equal(r.total,size-n);assert.equal(r.counts.passed,n);assert.equal(r.selectable.length,size-n)},
  detail:r=>{assert.equal(r.questionVersion,exerciseVersion(snap.attempts.at(-1)));assert.equal(r.id,id);assert.equal(r.last,undefined)},
  history:r=>{assert.equal(r.attempts.length,size);assert.equal(r.rows.length,snap.rows.length);assert.equal(Object.keys(r.reviews).length,0)},
  batch:r=>assert.deepEqual(r.map(q=>q.id),refs.map(q=>q.id)),
  resolved:r=>assert.equal(Object.keys(r).length,n)
 })

 for(const scenario of ['unbound','bound']){
  const count=scenario==='bound'?Math.min(32,size-1):0
  if(count)review(count)
  for(const [name,job] of Object.entries(jobs)){
   if(!count && !['detail','list','history'].includes(name))continue
   const label=scenario+'-'+name
   await measure(label,job,verify(count)[name])
   await probe(label,job)
  }
 }

 const source=join(temp,'seed.sqlite')
 const checkNoJournal=()=>{
  for(const ext of ['-journal','-wal','-shm'])assert(!fs.existsSync(file+ext))
 }
 checkNoJournal()
 fs.copyFileSync(file,source,fs.constants.COPYFILE_EXCL)
 const initial=fs.readFileSync(source)
 const prepare=()=>{
  checkNoJournal()
  fs.copyFileSync(source,file)
  assert.deepEqual(fs.readFileSync(file),initial)
  review(batch)
 }
 const verifyDelivery=async v=>{
  assert.equal(v.unavailable,0)
  assert.equal(v.pendingRetests[course],undefined)
  const committed=fs.readFileSync(journal,'utf8')
  const after=JSON.parse(committed)
  assert.deepEqual(after.pending,[])
  assert.deepEqual(book(b=>b.reviews(key)),after.attempts)
  const result=request({action:'retest-list',status:'pending'})
  assert.equal(result.counts.passed,batch)
  assert.equal(result.counts.pending,size-batch)
  const holds=book(b=>b.view(key).attempts).filter(q=>q.review?.outcome==='independent')
  assert.equal(holds.length,batch)
  assert.equal((await sync.refresh()).unavailable,0)
  assert.equal(fs.readFileSync(journal,'utf8'),committed)
 }

  const vals=[]
  for(let i=-1;i<deliveries;i++){
    prepare()
    const start=performance.now()
    const result=await sync.refresh()
    const elapsed=ms(performance.now()-start)
    await verifyDelivery(result)
    if(i>=0)vals.push(elapsed)
  }
  report.timings.delivery=times(vals)
  prepare()
  let result
  await probe('delivery',async()=>{result=await sync.refresh()})
  await verifyDelivery(result)
  report.end=stamp()
  report.checked=batch
  report.probeMethod='One extra call per scenario, outside timed samples. SQL query counters measure prepares, not row counts.'
  report.readCheck=['bound-list','bound-detail','bound-batch'].every(name=>{
    const p=report.probes[name]
    return p.bodyDecodes===1 && p.indexReads===1 && p.opens===1
  })
  const groups=Math.ceil(batch/16)
  report.deliveryCheck=report.probes.delivery.bodyDecodes===groups && report.probes.delivery.writeTransactions===groups
  report.validationPassed=(!args['check-reads'] || report.readCheck) && (!args['check-delivery'] || report.deliveryCheck)
  return report
}

try{
  const report=await run()
  if(!report.validationPassed)process.exitCode=1
  const body=JSON.stringify(report,null,2)+'\n'
  if(out)fs.writeFileSync(out,body)
  else process.stdout.write(body)
}finally{
  assert.equal(dirname(fs.realpathSync.native(temp)),parent)
  assert.ok(basename(temp).startsWith('lh-retest-bench-'))
  fs.rmSync(temp,{recursive:true,force:true,maxRetries:4})
}
