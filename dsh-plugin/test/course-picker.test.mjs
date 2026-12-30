import assert from 'node:assert/strict'
import test from 'node:test'
import {act} from 'react'
import {courseMatches,withCourseTitles} from '../src/course-picker.js'
import {startClass} from '../src/session.js'
import {fixture} from './studio-fixture.mjs'

const courses=[
  {id:'1',title:'Café 计算',directory:'DSHLearn/甲',kind:'teach',channels:['desktop','plugin']},
  {id:'2',title:'Café 计算',directory:'DSHLearn/乙',kind:'practice',channels:['desktop']},
  {id:'3',title:'几何',directory:'旧课/甲',channels:['notes']},
]
const event=type=>new window.Event(type,{bubbles:true,cancelable:true})
const click=node=>act(async()=>{assert.ok(node && !node.disabled);node.click()})
const byText=(scope,text)=>[...scope.querySelectorAll('button')].find(b=>b.textContent.trim()===text)
const input=(field,value)=>act(async()=>{field.value=value;field.dispatchEvent(event('input'))})
const library=app=>click(byText(app.shadow.querySelector('aside nav'),'全局课程'))
const listing=app=>app.shadow.querySelector('.library')
const rows=(root,name)=>[...root.querySelectorAll('ul[aria-label="'+name+'"] button.lh-row')]
const result=items=>({ok:true,value:{courses:items,failures:[],retryIds:[]}})

async function classroom(t,options={}){
  const calls=[]
  const connection={isLoopback:true,rpc:{async call(_,method,payload,signal){
    calls.push(payload)
    if (payload.action==='classroom-search' && options.search) return {ok:true,value:await options.search(payload,signal)}
    if (payload.action==='list') return options.list?.(payload) ?? result(courses)
    if (payload.action==='view') return {ok:true,value:{rows:[],mastery:[],passed:[]}}
    throw Error('unexpected write')
  }}}
  const app=await fixture(t,{connection,viaLauncher:options.viaLauncher})
  return {...app,calls}
}

test('search debounces, escapes markup, clears stale hits and returns to the same class without submitting',async t=>{
  const hit={space:'work',channel:'plugin',key:'key',title:'甲',time:1,who:'teacher',snippet:'<img> a[0]'}
  const app=await classroom(t,{search:payload=>payload.focus?
    {detail:{lines:[{who:'teacher',text:hit.snippet,selected:true}],target:{sessionId:'甲',searchAnchor:0}}}:
    {items:[hit],total:1}})
  await library(app)
  const root=listing(app)
  const field=root.querySelector('input[type=search]')
  await input(field,'a')
  await input(field,'a[0]')
  await act(()=>new Promise(resolve=>setTimeout(resolve,300)))
  const queries=app.calls.filter(x=>x.action==='classroom-search')
  assert.deepEqual(queries.map(x=>x.query),['a[0]'])
  assert.ok(queries[0].workspaceId)
  assert.equal(root.querySelector('.lh-find img'),null)
  assert.equal(root.querySelector('.lh-find mark').textContent,'a[0]')
  await click(root.querySelector('.lh-find-hit'))
  assert.ok(byText(root,'回到原课'))
  await input(field,'别的')
  assert.equal(byText(root,'回到原课'),undefined)
  await input(field,'a[0]')
  await act(()=>new Promise(resolve=>setTimeout(resolve,300)))
  await click(root.querySelector('.lh-find-hit'))
  await click(byText(root,'回到原课'))
  assert.equal(listing(app),null)
  assert.equal(app.prompts.length,0)
})

test('adjacent hits share one course heading without joining namesakes or changing reading order',async t=>{
  const rows=['one','one','other','one','one'].map((group,i)=>({
    group,key:'k'+i,space:'work',title:'同名课',channel:i===4?'plugin':'desktop',
    time:1700000000000,who:'teacher',snippet:'练习 '+i,
  }))
  const app=await classroom(t,{search:()=>({items:rows,total:rows.length,more:false})})
  await library(app)
  const root=listing(app)
  await input(root.querySelector('input[type=search]'),'练习')
  await act(()=>new Promise(resolve=>setTimeout(resolve,300)))
  const groups=[...root.querySelectorAll('.lh-find-group')]
  assert.deepEqual(groups.map(g=>g.querySelectorAll('.lh-find-hit').length),[2,1,1,1])
  assert.deepEqual([...root.querySelectorAll('.lh-find-excerpt')].map(el=>el.textContent),rows.map(row=>row.snippet))
  assert.ok(groups.every(g=>g.querySelectorAll('.lh-find-meta').length===1))
  assert.equal(groups[0].querySelectorAll('.lh-find-role').length,0)
  assert.match(groups[0].querySelector('.lh-find-meta').textContent,/老师/)
  assert.equal(groups[1].querySelector('.lh-find-role').textContent,'老师')
  assert.equal(root.querySelector('#lh-space').getAttribute('aria-label'),'工作区')
  assert.equal(root.querySelector('#lh-space').title,'C:/Synthetic')
  assert.doesNotMatch(root.querySelector('.lh-library-space span').textContent,/C:\//)
})

test('content search follows both cursors past page 100 and restarts explicitly after a correction',async t=>{
  const queries=[]
  let corrected=false
  const app=await classroom(t,{search:payload=>{
    queries.push(payload)
    if(corrected&&payload.cursor)return {items:[],changed:true,more:false}
    const page=payload.cursor?.to??0
    return {items:[{key:'hit'+page,title:'甲',snippet:'页码 '+(page+1)}],total:1010,more:page<100,
      nextCursor:{to:page+1},previousCursor:{to:page-1},newer:page===100?1:0}
  }})
  await library(app)
  const root=listing(app)
  const page=()=>root.querySelector('.lh-find-pages span')?.textContent
  const delayed=()=>act(()=>new Promise(resolve=>setTimeout(resolve,300)))
  const turn=async label=>{
    await click(byText(root,label))
    await act(()=>new Promise(resolve=>setTimeout(resolve,1)))
  }
  await input(root.querySelector('input[type=search]'),'页码')
  await delayed()
  assert.equal(queries[0].page,0)
  for(let i=1;i<=100;i++){
    await turn('下一页')
    assert.equal(queries.at(-1).cursor?.to,i)
    assert.equal(page(),String(i+1))
  }
  assert.equal(byText(root,'下一页').disabled,true)
  assert.match(root.querySelector('.lh-find-update').textContent,/1 条新结果/)
  await turn('上一页')
  assert.equal(queries.at(-1).cursor.to,99)
  assert.equal(page(),'100')
  corrected=true
  await turn('下一页')
  assert.equal(root.querySelector('.lh-find-hit'),null)
  assert.equal(root.querySelector('.lh-find-pages'),null)
  await click(byText(root,'重新搜索'))
  await delayed()
  assert.equal(queries.at(-1).cursor,undefined)
  assert.equal(page(),'1')
  assert.equal(app.prompts.length,0)
})

test('selecting a workspace aborts the global search and discards late results',async t=>{
  const pending=Promise.withResolvers()
  let globalSignal
  const app=await classroom(t,{viaLauncher:true,search:async(payload,signal)=>{
    if(payload.workspaceId)return {items:[],total:0}
    globalSignal=signal
    return pending.promise
  }})
  await act(async()=>document.querySelector('dialog').dispatchEvent(event('cancel')))
  const home=document.querySelector('.lh-classroom')
  await input(home.querySelector('input[type=search]'),'synthetic')
  await act(()=>new Promise(resolve=>setTimeout(resolve,300)))
  assert.equal(globalSignal.aborted,false)
  await click(rows(home,'工作区列表')[0])
  assert.equal(globalSignal.aborted,true)
  await act(async()=>pending.resolve({items:[{key:'stale',title:'旧工作区',snippet:'旧数据'}],total:1}))
  assert.equal(home.querySelector('.lh-find-hit'),null)
  assert.equal(home.querySelector('input[type=search]').value,'')
  assert.equal(app.prompts.length,0)
})

test('Main-compatible search preserves native identity and never joins same-named courses by title',()=>{
  const room=[
    {sessionId:'a',course:'甲',directory:'DSHLearn/甲'},
    {sessionId:'b',course:'甲',directory:'旧课/甲'},
    {sessionId:'c',course:'甲'},
    {sessionId:'d',course:'改名',directory:'旧课/甲'},
  ]
  const display=withCourseTitles(room,courses)
  assert.deepEqual(display.map(item=>item.title),['Café 计算','几何',undefined,undefined])
  assert.deepEqual(display.map(({sessionId,course,directory})=>[sessionId,course,directory]),
    room.map(({sessionId,course,directory})=>[sessionId,course,directory]))
  assert.ok(courseMatches(display[0],'  CAFE\u0301 ','teach'))
  assert.ok(courseMatches(display[0],'dshlearn\\甲'))
  assert.ok(courseMatches(display[0],'c:\\synthetic\\dshlearn\\甲','teach','C:/Synthetic/'))
  assert.ok(!courseMatches(display[0],'Café','practice'))
  assert.ok(courseMatches(display[1],'几何','all'))
  assert.ok(!courseMatches(display[1],'几何','teach'))
  assert.equal(room[0].title,undefined)
})

test('launcher searches all recent lessons and workspaces locally and selection never starts a new session',async t=>{
  const app=await classroom(t,{viaLauncher:true})
  await act(async()=>document.querySelector('dialog').dispatchEvent(event('cancel')))
  const home=document.querySelector('.lh-classroom')
  const field=home.querySelector('input[type=search]')
  await input(field,'乙')
  assert.deepEqual(rows(home,'最近上课').map(row=>row.querySelector('.lh-row-label').textContent),['乙'])
  await input(field,'不存在')
  assert.match(home.querySelector('[role=status]').textContent,/没有匹配/)
  await input(field,'c:\\synthetic')
  await click(rows(home,'工作区列表')[0])
  assert.equal(home.querySelector('input[type=search]').value,'')
  await click(rows(home,'课程列表')[1])
  assert.equal(home.querySelector('.lh-selected-head code').textContent,'DSHLearn/乙/')
  assert.deepEqual(app.opened,['甲'])
  assert.equal(app.prompts.length,0)
})

test('the sidebar receives the full workspace catalog even after filtering, without opening another journal or scanning again',async t=>{
  const app=await classroom(t,{viaLauncher:true})
  await act(async()=>document.querySelector('dialog').dispatchEvent(event('cancel')))
  app.localStorage.setItem(JSON.stringify(['learnharness-v1','ws','C:/Synthetic','乙']),
    JSON.stringify({course:'乙',directory:'DSHLearn/乙'}))
  const home=document.querySelector('.lh-classroom')
  await click(rows(home,'工作区列表')[0])
  await click(byText(home,'教学'))
  assert.equal(rows(home,'课程列表').length,1)
  await click(rows(home,'课程列表')[0])
  await act(async()=>home.querySelector('form.lh-action-panel').dispatchEvent(event('submit')))
  const panel=document.querySelector('dialog').firstElementChild.shadowRoot
  const sidebar=panel.querySelector('aside')
  const current=()=>sidebar.querySelector('.courses [aria-current] strong')
  assert.equal(current().textContent,'Café 计算')
  await click(byText(sidebar,'教学'))
  assert.equal(current().textContent,'Café 计算')
  await click(byText(sidebar,'练习'))
  assert.equal(current(),null)
  assert.equal(sidebar.querySelector('.courses strong')?.textContent,'Café 计算')
  assert.equal(sidebar.querySelector('.courses strong')?.getAttribute('title'),'DSHLearn/乙')
  assert.equal(app.calls.filter(call=>call.action==='list').length,1)
  assert.deepEqual(app.retained.map(hold=>hold.id),['甲','甲'])
  assert.equal(app.prompts.length,0)
})

test('a synced course with no DSH history opens with its request unsent and only display fields in the catalog hints',async()=>{
  const workspace={workspaceId:'ws',path:'C:/Synthetic',sessionIds:[]}
  const request='/learnharness 续学\n课程名："乙"\n课程目录："DSHLearn/乙"\n本次主题：""'
  const calls=[]
  const session={
    getSnapshot:()=>({openState:'open'}),
    async prompt(){throw Error('opening the course must not dispatch its prompt')},
    async rename(){calls.push('rename')},
  }
  const ctx={
    sessions:{
      async create({workspaceId}){calls.push(workspaceId);return 'new'},
      async using(id,opts,run){return run({binding:{session}})},
    },
    workspaces:{list:{getSnapshot:()=>({archivedSessionIds:[]})}},
    modelDirectories:{directoryFor:()=>({store:{getSnapshot:()=>({routable:true})}})},
    remote:{skills:{list:async()=>({ok:true,value:{skills:[
      {name:'learnharness',description:'学习课堂',modelInvocable:true},
    ]}})}},
  }
  let initial
  const studio={reserve:()=>({closed:()=>false,show:info=>{initial=info},discard(){}})}
  await startClass(ctx,studio,workspace,request,new AbortController().signal,id=>calls.push(id),{
    checkWorkspace(){},description:'学习课堂',synced:true,catalogHints:courses,
  })
  assert.equal(initial.initial,request)
  assert.equal(initial.action,'续学')
  assert.deepEqual(initial.catalogHints,courses.map(({directory,title,kind})=>({directory,title,kind})))
  assert.deepEqual(calls,['ws','new'])
})

test('course search and type filters hide stale actions, keep the optional topic and never trigger extra catalog reads',async t=>{
  const app=await classroom(t)
  await library(app)
  const root=listing(app)
  const field=root.querySelector('input[type=search]')
  const count=app.calls.length
  await input(field,'cafe\u0301')
  assert.equal(rows(root,'课程列表').length,2)
  await click(byText(root,'练习'))
  assert.equal(rows(root,'课程列表').length,1)
  await click(rows(root,'课程列表')[0])
  await click(byText(root,'指定本次主题（选填）'))
  await input(root.querySelector('input[name=topic]'),'抽认卡')
  await click(byText(root,'教学'))
  assert.equal(root.querySelector('.lh-action-panel'),null)
  await click(byText(root,'全部'))
  assert.equal(root.querySelector('input[name=topic]').value,'抽认卡')
  await input(field,'没有这门课')
  assert.match(root.querySelector('[role=status]').textContent,/没有匹配/)
  // In LinkeDOM, React's legacy input polyfill tracks keydown after focusin.
  Object.assign(field,{attachEvent(){},detachEvent(){}})
  await act(async()=>field.dispatchEvent(event('focusin')))
  const escape=Object.assign(event('keydown'),{key:'Escape'})
  await act(async()=>field.dispatchEvent(escape))
  await act(async()=>field.dispatchEvent(event('focusout')))
  assert.equal(field.value,'')
  assert.equal(rows(root,'课程列表').length,3)
  assert.equal(app.calls.length,count)
  assert.equal(app.prompts.length,0)
  assert.deepEqual(app.opened,[])
})

test('returning from global courses preserves the live question, original draft bytes and retained session',async t=>{
  const app=await classroom(t)
  const journal=app.bindings.get('甲').eventSource
  const question={event:{seq:2,type:'assistant/message',data:{message:{content:'### 随堂题 · 单选\n2+3？\nA. 5\nB. 4'}}}}
  await act(async()=>journal.publish({entries:[...journal.getSnapshot().entries,question]}))
  const answer=()=>app.shadow.querySelector('[aria-label="A 5"]')
  await click(answer())
  const key=JSON.stringify(['lh-draft-v1','ws','C:/Synthetic','甲',2])
  const draft=app.localStorage.getItem(key)
  assert.deepEqual(JSON.parse(draft).picks,['A'])
  for (const from of ['recent','catalog']){
    await library(app)
    const root=listing(app)
    if (from==='recent'){
      const current=rows(root,'最近上课').find(row=>row.hasAttribute('aria-current'))
      assert.match(current.textContent,/Café 计算.*回到课堂/)
      await click(current)
    } else {
      await click(rows(root,'课程列表')[0])
      await act(async()=>root.querySelector('form.lh-action-panel').dispatchEvent(event('submit')))
    }
    assert.equal(listing(app),null)
    assert.equal(answer().getAttribute('aria-checked'),'true')
    assert.equal(app.localStorage.getItem(key),draft)
    assert.deepEqual(app.retained.map(ref=>ref.id),['甲'])
  }
  await library(app)
  await click(rows(listing(app),'最近上课').find(row=>row.textContent.includes('乙')))
  assert.equal(app.view.id,'乙')
  await library(app)
  await click(rows(listing(app),'最近上课').find(row=>row.textContent.includes('甲')))
  assert.equal(app.view.id,'甲')
  assert.equal(answer().getAttribute('aria-checked'),'true')
  assert.equal(app.localStorage.getItem(key),draft)
  assert.deepEqual(app.opened,['乙','甲'])
  assert.equal(app.prompts.length,0)
  assert.ok(app.calls.every(row=>['list','view'].includes(row.action)))
})

test('switching workspaces drops old search state, ignores stale results and keeps the original lesson untouched',async t=>{
  const pending=Promise.withResolvers()
  const app=await classroom(t,{list:payload=>payload.workspaceId==='ws'?pending.promise:result([courses[2]])})
  app.spaces.items.push({workspaceId:'other',path:'C:/Other',sessionIds:[]})
  await library(app)
  const root=listing(app)
  await input(root.querySelector('input[type=search]'),'旧条件')
  const picker=root.querySelector('select')
  Object.defineProperty(picker,'value',{value:'other',writable:true})
  await act(async()=>picker.dispatchEvent(event('change')))
  await act(async()=>pending.resolve(result(courses)))
  assert.equal(root.querySelector('input[type=search]').value,'')
  assert.equal(rows(root,'课程列表').length,1)
  assert.match(rows(root,'课程列表')[0].textContent,/几何/)
  assert.equal(rows(root,'最近上课').length,0)
  assert.equal(app.view.id,'甲')
  assert.deepEqual(app.opened,[])
  assert.equal(app.prompts.length,0)
})
