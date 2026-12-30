import {test} from 'node:test'
import assert from 'node:assert/strict'
import {recent, identifyActiveLesson, originalLesson, findLesson, startClass, stillOwned, desktopSurface, refreshLessonTitles, waitForModel, checkModel} from '../src/session.js'
import {lessonTitle,courseFromText} from '../src/lesson.js'
import {courseFiles,readCourseFile,notesFile,progressFile} from '../src/course-files.js'

const intro='/learnharness 开课\n课程名："微积分"\n课程目录："学习/微积分"\n本次主题："切线"'
const meta=courseFromText(intro)
const description='学习课堂'
const entry=(seq,content=intro,kind='user')=>({event:{seq,type:'user/message',data:{content,source:{kind}}}})
const store=value=>({getSnapshot:()=>value})
const signal=()=>new AbortController().signal

function fixture({existing=true, route=true, journal=existing?[entry(5)]:[]}={}) {
  const calls=[]
  const ws={workspaceId:'ws',path:'D:/Study',sessionIds:existing?['old']:[]}
  const spaces={items:[ws],phase:'ready',state:'idle',archivedSessionIds:[]}
  const byId={old:{id:'old',title:lessonTitle('微积分'),updatedAt:25}}
  const native={openState:'open'}
  const config={routable:route}
  const directory={store:store(config),load:async()=>{calls.push('load')}}
  const binding={
    eventSource:store({entries:journal,hasMore:false}),
    session:{
      getSnapshot:()=>native,
      async prompt(content,mode,s){assert.equal(s.aborted,false);calls.push(['prompt',content[0].text,mode]);return {ok:true,value:{accepted:true}}},
      async rename(title){calls.push(['rename',title])},
    },
  }
  const ctx={
    workspaces:{list:store(spaces)},
    sessions:{
      list:store({byId}),
      async create(input){calls.push(['create',input]);ws.sessionIds.push('new');return 'new'},
      async using(id,opts,run){calls.push(['open',id]);return run({binding})},
    },
    modelDirectories:{directoryFor(id){calls.push(['directory',id]);return directory}},
    remote:{skills:{async list(){return {ok:true,value:{skills:[{name:'learnharness',modelInvocable:true,description}]}}}}},
  }
  const view={closed:()=>false,discard:()=>calls.push('discard'),show:info=>calls.push(['show',info])}
  const windows={reserve(name,inline){calls.push(['reserve',name,inline]);return view}}
  const start=(intent,extra={})=>startClass(ctx,windows,ws,intro.replace('开课',intent),signal(),id=>calls.push(['accepted',id]),
    {checkWorkspace(){},description,...extra})
  return {ctx,ws,calls,spaces,byId,binding,directory,view,native,start}
}

test('same-named lessons distinguish user activity without opening journals',()=>{
  const {ctx,ws,byId,calls}=fixture()
  const first=new Date(2026,10,3,10,17).getTime()
  const last=first+120000
  byId.old.updatedAt=last+100
  byId.old.projectionValues={sessionListMetadata:{lastPromptAt:first},modelSelection:{lastUsed:{model:'example/algebra'}}}
  assert.equal(recent(ctx,ws)[0].detail,undefined)
  ws.sessionIds.push('next','another')
  for(const id of ['next','another'])byId[id]={id,title:byId.old.title,updatedAt:last}
  const list=recent(ctx,ws)
  assert.deepEqual(list.map(x=>x.sessionId),['next','another','old'])
  assert.deepEqual(list.map(x=>x.detail),['11/03 10:19','11/03 10:19 #2','11/03 10:17 · algebra'])
  assert.deepEqual(recent(ctx,ws,['next','another']).map(x=>x.detail),[undefined])
  assert.deepEqual(calls,[])
})

test('a catalog refresh after selecting a model can finish before submission',async()=>{
  const current={provider:'test',model:'math',reasoningEffort:'high'}
  const state={status:'loading',routable:null,current}
  const listeners=new Set()
  const directory={store:{getSnapshot:()=>state,subscribe:f=>{listeners.add(f);return ()=>listeners.delete(f)}},load:async()=>{}}
  const waiting=waitForModel(directory,signal())
  assert.equal(listeners.size,1)
  state.status='ready'
  state.routable=true
  for (const fn of listeners)fn()
  await waiting
  assert.equal(listeners.size,0)
  checkModel(state,{...current})
  for (const key of ['provider','model','reasoningEffort']) {
    assert.throws(()=>checkModel(state,{...current,[key]:'different'}),/有变化/)
  }
  assert.throws(()=>checkModel({...state,pending:current},current),/有变化/)
  assert.throws(()=>checkModel({...state,routable:false},current),/不可用/)
  await waitForModel({store:store(state)},signal())
})

test('cancelled, stuck or failed catalog refresh never leaks a submission listener',async()=>{
  let subscriptions=0
  const directory={store:{getSnapshot:()=>({routable:null}),subscribe(){subscriptions++;return ()=>subscriptions--}},load:async()=>{}}
  const cancel=new AbortController()
  const waiting=waitForModel(directory,cancel.signal)
  cancel.abort()
  await assert.rejects(waiting,{name:'AbortError'})
  await assert.rejects(waitForModel(directory,signal(),5),/仍在同步/)
  await assert.rejects(waitForModel({...directory,load:async()=>{throw Error()}},signal()),/目录加载失败/)
  assert.equal(subscriptions,0)
})

test('desktop uses the current surface and ordinary Web still offers an independent window',()=>{
  assert.equal(desktopSurface({dshDesktopBoot:{}}),true)
  assert.equal(desktopSurface({navigator:{userAgent:'Chrome/145.0.0 Electron/40.0.0'}}),true)
  assert.equal(desktopSurface({navigator:{userAgent:'Mozilla Chrome/145.0.0 Safari/537.36'}}),false)
})

test('cold desktop titles use public projections, skip excluded sessions, and never open unrelated histories',async()=>{
  const {ctx,ws,spaces,byId,calls,start}=fixture()
  delete byId.old.title
  for(const [id,fields] of Object.entries({archived:{},blank:{blank:true},child:{parentId:'old'},named:{title:'笔记'},busy:{running:true}})){
    byId[id]={id,...fields}
    ws.sessionIds.push(id)
  }
  spaces.archivedSessionIds.push('archived')
  const ids=[]
  ctx.sessions.refreshProjections=async id=>{ids.push(id);byId[id].title=lessonTitle('微积分')}
  const controller=new AbortController()
  controller.abort()
  await refreshLessonTitles(ctx,[ws],controller.signal)
  assert.deepEqual(ids,[])
  await Promise.all([refreshLessonTitles(ctx,[ws],signal()),refreshLessonTitles(ctx,[ws],signal())])
  assert.deepEqual(ids,['old'])
  assert.deepEqual(calls,[])
  assert.equal(recent(ctx,ws,spaces.archivedSessionIds)[0].sessionId,'old')
  delete byId.old.title
  await start('续学')
  assert.equal(calls.some(x=>x[0]==='create'||x[0]==='prompt'),false)
  assert.ok(calls.some(x=>x[0]==='accepted'&&x[1]==='old'))
})

test('metadata refresh has a small budget and survives a missing or inaccessible projection',async()=>{
  const {ctx,ws,byId}=fixture()
  for(let n=0;n<60;n++){
    const id='id'+n
    ws.sessionIds.push(id)
    byId[id]={id,updatedAt:n}
  }
  const seen=[]
  ctx.sessions.refreshProjections=async id=>{seen.push(id);throw Error('offline')}
  await refreshLessonTitles(ctx,[ws],signal())
  assert.equal(seen.length,12)
  assert.equal(seen[0],'id59')
  assert.equal(seen.at(-1),'id48')
})

test('a queued but uncommitted opening is not advertised again until DSH updates that session',async()=>{
  const saved=globalThis.window
  try{
    const memory=new Map()
    globalThis.window={localStorage:{getItem:key=>memory.get(key),setItem:(key,value)=>memory.set(key,value)}}
    const {ctx,ws,byId,start}=fixture({journal:[]})
    await assert.rejects(start('续学',{sessionId:'old'}),err=>err.originalSessionId==='old')
    assert.equal(recent(ctx,ws).length,0)
    byId.old.updatedAt++
    assert.equal(recent(ctx,ws).length,1)
  }finally{if(saved===undefined)delete globalThis.window;else globalThis.window=saved}
})

test('opening a prior class retains its DSH session, model store and activity without a prompt or a rename',async()=>{
  for(const intent of ['续学','错题复测','整理课堂笔记']) {
    const {start,calls,directory}=fixture()
    await start(intent)
    assert.deepEqual(calls.map(c=>c[0]),['reserve','open','open','directory','show','accepted'])
    const info=calls.find(c=>c[0]==='show')[1]
    assert.equal(info.sessionId,'old')
    assert.equal(info.models,directory)
    assert.equal(info.initial,'')
    assert.equal(info.action,intent)
    assert.equal(info.topic,'切线')
    assert.equal(calls.at(-1)[1],'old')
  }
})

test('a new course uses one standard native DSH session with no private provider, credentials or reasoning defaults',async()=>{
  const app=fixture({existing:false})
  const start=app.start('开课',{inline:true})
  assert.deepEqual(app.calls,[['reserve','微积分',true]])
  await start
  assert.deepEqual(app.calls.filter(c=>c[0]==='create'),[['create',{workspaceId:'ws',agentPreset:'standard'}]])
  assert.deepEqual(app.calls.filter(c=>c[0]==='prompt'),[['prompt',intro,'queue']])
  assert.deepEqual(app.calls.find(c=>c[0]==='rename'),['rename',lessonTitle('微积分')])
  assert.deepEqual(app.calls.at(-1),['accepted','new'])
})

test('an occupied native session never receives a second automatic opening',async()=>{
  for(const content of [intro,'原生会话内容',[{type:'image'}]]){
    const app=fixture({existing:false,journal:[entry(5,content)]})
    await assert.rejects(app.start('开课'),/会话已有变化/)
    assert.equal(app.calls.some(c=>c[0]==='prompt'||c[0]==='rename'),false)
  }
})

test('automatic openings share one lane across simultaneous native launchers',async()=>{
  const first=fixture({existing:false}),second=fixture({existing:false})
  const started=Promise.withResolvers(),confirmation=Promise.withResolvers()
  const prompt=first.binding.session.prompt
  first.binding.session.prompt=async(...args)=>{
    started.resolve()
    await confirmation.promise
    return prompt(...args)
  }
  const opening=first.start('开课')
  await started.promise
  try{
    await assert.rejects(second.start('开课'),/正在提交本课/)
    assert.equal(second.calls.some(c=>c[0]==='prompt'),false)
  }finally{
    confirmation.resolve()
    await opening
  }
  assert.deepEqual(first.calls.filter(c=>c[0]==='prompt'),[['prompt',intro,'queue']])
})

test('closing while the first prompt awaits confirmation keeps the accepted session without navigating back to it',async()=>{
  const app=fixture({existing:false})
  const started=Promise.withResolvers(),confirmation=Promise.withResolvers()
  const prompt=app.binding.session.prompt
  app.binding.session.prompt=async(...args)=>{
    const result=await prompt(...args)
    started.resolve()
    await confirmation.promise
    return result
  }
  const opening=app.start('开课')
  await started.promise
  app.view.closed=()=>true
  confirmation.resolve()
  await opening
  assert.deepEqual(app.ws.sessionIds,['new'])
  assert.deepEqual(app.calls.filter(c=>c[0]==='prompt'),[['prompt',intro,'queue']])
  assert.deepEqual(app.calls.find(c=>c[0]==='rename'),['rename',lessonTitle('微积分')])
  assert.equal(app.calls.some(c=>c[0]==='show' || c[0]==='accepted'),false)
})

test('unconfigured DSH opens setup, existing history stays readable, no prompt is issued',async()=>{
  for(const existing of [false,true]) {
    const {start,calls}=fixture({existing,route:null})
    await start(existing?'续学':'开课')
    assert.ok(calls.includes('load'))
    assert.equal(calls.some(c=>c[0]==='prompt'),false)
    assert.equal(calls.find(c=>c[0]==='show')[1].initial,existing?'':intro)
  }
})

test('sort and filter lesson hints, never open arbitrary, archived, moved or child sessions',async()=>{
  const {ctx,ws,spaces,byId}=fixture()
  for (const [id,extra] of Object.entries({child:{parentId:'old'},blank:{blank:true},other:{title:'普通对话'},hidden:{},latest:{}})) {
    ws.sessionIds.push(id)
    byId[id]={id,title:lessonTitle(id),updatedAt:44,...extra}
  }
  spaces.archivedSessionIds=['hidden']
  assert.deepEqual(recent(ctx,ws,spaces.archivedSessionIds).map(r=>r.sessionId),['latest','old'])
  assert.equal(stillOwned(ctx,ws,'hidden'),false)
  assert.equal(stillOwned(ctx,{...ws,path:'D:/Other'},'old'),false)
  ctx.sessions.subagentAddress=id=>id==='child'?'nested':undefined
  assert.equal(stillOwned(ctx,ws,'child'),false)
  await assert.rejects(findLesson(ctx,ws,meta,signal(),'hidden'),/核对/)
})

test('verify at the beginning of native history, never by a later quote or a title alone',async()=>{
  const wrong=fixture({journal:[entry(1,'普通消息'),entry(9)]})
  assert.equal(await findLesson(wrong.ctx,wrong.ws,meta,signal()),undefined)
  await assert.rejects(wrong.start('续学',{sessionId:'old'}),/没有可核对/)
  assert.equal(wrong.calls.at(-1),'discard')
  const mismatch=fixture({journal:[entry(5,intro.replaceAll('微积分','外语'))]})
  await assert.rejects(mismatch.start('续学',{sessionId:'old'}),/没有可核对/)
  const invalid=fixture({journal:[entry(1,intro.replace('学习/','../'))]})
  assert.equal(await originalLesson(invalid.binding,signal()),undefined)
  const root=fixture({journal:[entry(2,intro.replace('学习/','其他/'))]})
  assert.equal(await findLesson(root.ctx,root.ws,meta,signal()),undefined)
  const {binding}=fixture()
  const page={hasMore:true,entries:[entry(40,'后来的消息')]}
  binding.eventSource=store(page)
  binding.session.loadOlder=async()=>{}
  await assert.rejects(originalLesson(binding,signal()),/较早/)
  binding.session.loadOlder=async()=>{page.hasMore=false;page.entries.unshift(entry(1,'系统','system'),entry(4))}
  assert.deepEqual(await originalLesson(binding,signal()),meta)
})

test('duplicate new course, workspace change, unavailable skills and closing a pending popup never send a prompt',async()=>{
  const duplicate=fixture()
  await assert.rejects(duplicate.start('开课'),/同名课堂/)
  for (const action of ['moved','skill','closed']) {
    const app=fixture({existing:action!=='closed'})
    if(action==='closed')app.view.closed=()=>true
    if(action==='skill')app.ctx.remote.skills.list=async()=>({ok:false})
    if(action==='moved'){
      const list=app.ctx.remote.skills.list
      app.ctx.remote.skills.list=async()=>{app.spaces.archivedSessionIds=['old'];return list()}
    }
    await assert.rejects(app.start('续学'))
    assert.equal(app.calls.at(-1),'discard')
    assert.equal(app.calls.some(c=>['prompt','show','accepted'].includes(c[0])),false)
  }
})

test('legacy DSH releases keep session-relative workspace file RPCs',()=>{
  const workspaceFiles={}
  for(const version of ['0.3.0-rc.4','0.4.0-alpha.1']){
    const ctx={modules:{manifest:{release:{version}}},remote:{workspaceFiles}}
    assert.equal(courseFiles(ctx,'D:/Study'),workspaceFiles)
  }
})

for (const version of ['0.4.0-rc.1+desktop', '0.4.0-rc.2+desktop', '0.4.0-rc.2', '0.4.1-alpha.1+desktop', '0.4.1-alpha.1']) test(version+' previews use an absolute location for each marker and page and do not change scope on denial',async()=>{
  const calls=[]
  const ctrl=signal()
  const ctx={modules:{manifest:{release:{version}}},remote:{workspaceFiles:{
    async read(id,location,range,s){
      assert.equal(id,'old')
      assert.equal(s,ctrl)
      assert.deepEqual(Object.keys(location),['path'])
      calls.push([location.path,range.offset])
      if(range.offset===3)return {ok:false,error:{code:'workspace-file/host-not-authorized'}}
      return {ok:true,value:{absolutePath:location.path,text:range.limit?'<!-- learnharness:course:v1 -->':'第一页',
        offset:range.offset,lines:1,eof:false}}
    },
  }}}
  const ws={path:'D:\\学习\\'}
  const files=courseFiles(ctx,ws.path)
  const page=offset=>readCourseFile(files,'old',ws,meta,notesFile,offset,ctrl,()=>true)
  assert.deepEqual(await page(1),{text:'第一页',next:2})
  await assert.rejects(page(3),/读取权限/u)
  const base='D:\\学习\\学习\\微积分\\'
  assert.deepEqual(calls,[[base+progressFile,1],[base+notesFile,1],[base+progressFile,1],[base+notesFile,3]])
  for(const bad of ['','relative','D:/学习/../其他','\\\\remote\\share']){
    await assert.rejects(readCourseFile(courseFiles(ctx,bad),'old',{path:bad},meta,notesFile,1,ctrl,()=>true),/工作区/u)
  }
  assert.throws(()=>files.read('old','../其他/学习进度.md',{offset:1},ctrl),/课程目录/u)
  assert.equal(calls.length,4)
  await courseFiles(ctx,'/home/learner').read('old','课程/课堂笔记.md',{offset:1},ctrl)
  assert.equal(calls.at(-1)[0],'/home/learner/课程/课堂笔记.md')
})

test('explicit file preview rechecks the original workspace and marker before each page',async()=>{
  const calls=[]
  const {ws}=fixture()
  const marker='<!-- learnharness:course:v1 -->'
  const files={async read(id,path,{offset,limit}) {
    calls.push({id,path,offset,limit})
    const text=limit?marker:offset===1?'我的手写笔记\n第二行':'第三行'
    return {ok:true,value:{absolutePath:'d:/Study/'+path,offset,text,lines:text.split('\n').length,eof:offset>1}}
  }}
  const read=(name,offset=1,owned=()=>true)=>readCourseFile(files,'old',ws,meta,name,offset,signal(),owned)
  assert.deepEqual(await read(notesFile),{text:'我的手写笔记\n第二行',next:3})
  assert.deepEqual(await read(notesFile,3),{text:'第三行',next:null})
  assert.deepEqual(calls.map(c=>[c.path,c.offset]),[
    ['学习/微积分/'+progressFile,1],['学习/微积分/'+notesFile,1],
    ['学习/微积分/'+progressFile,1],['学习/微积分/'+notesFile,3],
  ])
  await assert.rejects(read('另一个文件.md'),/检查/)
  await assert.rejects(read(notesFile,1,()=>false),/工作区/)
  assert.equal(calls.length,4)
  const original=files.read
  files.read=async(...args)=>{const r=await original(...args);r.value.text='普通文件';return r}
  await assert.rejects(read(notesFile),/课程标记/)
  files.read=async(...args)=>{const r=await original(...args);r.value.absolutePath='D:/Other/学习进度.md';return r}
  await assert.rejects(read(progressFile),/来源/)
  files.read=async()=>({ok:false})
  await assert.rejects(read(notesFile),/读取权限/)
})

test('the right sidebar recognises a renamed legacy class only from the active verified session',async()=>{
  const app=fixture()
  app.byId.old.title='重命名的聊天'
  assert.deepEqual(recent(app.ctx,app.ws),[])
  assert.deepEqual(await identifyActiveLesson(app.ctx,app.ws,'old',signal()),{
    sessionId:'old',course:'微积分',directory:'学习/微积分',time:25,
  })
  assert.deepEqual(app.calls,[['open','old']])
  const plain=fixture({journal:[entry(1,'随便聊聊')]})
  assert.equal(await identifyActiveLesson(plain.ctx,plain.ws,'old',signal()),undefined)
  app.spaces.archivedSessionIds=['old']
  assert.equal(await identifyActiveLesson(app.ctx,app.ws,'old',signal()),undefined)
  assert.equal(app.calls.length,1)
})
