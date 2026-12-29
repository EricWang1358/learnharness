import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {lessonContext,teacherContext} from '../sync/context.mjs'
import {createSync} from '../sync/host.mjs'
import {lessonProjection} from '../sync/plugin.mjs'
import {digest,withBook} from '../sync/store.mjs'
import {sharedQuestion} from '../src/sync.js'

const id=digest('selected')
const quiz={id,grade:'incorrect',time:1,question:'下列哪个式子是恒等式？',context:'设 x 为实数',topic:'代数',
  options:['x+x=x²','x+x=2x'],multiple:false,answer:'OLD-ANSWER',feedback:'OLD-GRADE',
  review:{outcome:'assisted',answer:'OLD-REVIEW',time:2},confidence:90}
const history={attempts:[quiz],progress:'OLD-PROGRESS',mastery:[{name:'OLD-EVIDENCE',correct:false}],
  rows:[{who:'user',tag:'answer',text:'OLD-WORK'},{who:'teacher',text:'OLD-EXPLANATION'},
    {who:'teacher',tag:'note',text:'OLD-NOTE'}]}
function selected(text) {
  assert.ok(text.length<=4096)
  assert.doesNotMatch(text,/OLD-|incorrect|assisted|最近对话|待复测|最近复测|把握度|<|>/u)
  const data=JSON.parse(text.split('\n').at(-1))
  assert.ok(Object.hasOwn(data,'本轮选中复测题'))
  return data.本轮选中复测题
}
const snippet=(q,repeat=false)=>teacherContext({...history,attempts:[q]},id,repeat)

test('first and repeated review show only the chosen item and all options in displayed order',()=>{
  for(const multiple of [true,false])for(const repeat of [true,false]){
    const options=['第三项','第一项','第二项','第一项','0 < x < 1','甲','乙','丙']
    const result=selected(snippet({...quiz,multiple,options},repeat))
    assert.deepEqual(result,[quiz.question,quiz.context,quiz.topic,{题型:multiple?'多选':'单选',选项:options}])
  }
  // Ordinary desktop continuation still includes the learner's earlier work.
  const ordinary=teacherContext(history)
  assert.match(ordinary,/OLD-ANSWER/u)
  assert.match(ordinary,/OLD-PROGRESS/u)
  assert.match(ordinary,/OLD-EXPLANATION/u)
  assert.doesNotMatch(ordinary,/本轮选中复测题/u)
  assert.equal(teacherContext(undefined),'')
})

test('legacy question-only and choice records never guess single select or mine answers for missing options',()=>{
  const item={...quiz,multiple:undefined}
  const unknown=selected(snippet(item))
  assert.deepEqual(unknown[3].选项,item.options)
  assert.match(unknown[3].题型,/未记录/u)
  const free=selected(snippet({...item,question:'写出一个例子。',options:undefined}))
  assert.equal(free[0],'写出一个例子。')
  assert.match(free[3].题型,/未记录/u)
  assert.equal(free[3].选项,undefined)
  const old='### 随堂题 · 多选\n选择所有成立的式子。\nA. 1+1=2\nB. 2+2=4'
  const original=selected(snippet({...item,options:undefined,question:old}))
  assert.equal(original[0],old)
  assert.equal(original[3].题型,'多选')
  assert.deepEqual(original[3].选项,['1+1=2','2+2=4'])
})

test('incomplete, unavailable or oversized selections fail explicitly without disclosing a partial question',()=>{
  for(const q of [
    {...quiz,options:['A','']},{...quiz,options:['A']},{...quiz,options:[{label:'A'},'B']},
    {...quiz,multiple:true,options:undefined},{...quiz,question:'题干\n参考答案：OLD-KEY'},
    {...quiz,question:'题干\n### 参考答案\nOLD-KEY'},{...quiz,context:'### 判定 · 正确\nOLD-KEY'},
    {...quiz,question:'题干\n### 反馈 · 正确\nOLD-GRADE'},{...quiz,options:['甲','乙\n**判题**\nOLD-GRADE']},
    {...quiz,question:'X'.repeat(4200)},{...quiz,options:['<'.repeat(710),'B']},
    {...quiz,context:'大'.repeat(5000)},{...quiz,grade:'correct'},
    {...quiz,review:{outcome:'independent'}},
  ]){
    const text=snippet(q)
    assert.equal(selected(text),null)
    assert.match(text,/重新选择/u)
    assert.ok(!text.includes(quiz.question))
  }
  for(const h of [undefined,{...history,attempts:[]},{...history,attempts:[quiz,quiz]}]){
    assert.equal(selected(teacherContext(h,id)),null)
  }
  const long='式'.repeat(2100)
  assert.equal(selected(snippet({...quiz,question:long}))[0],long)
})

const opening='/learnharness 续学\n课程名："代数"\n课程目录："DSHLearn/代数"\n本次主题："代数"'
const user=(seq,content)=>({seq,time:100+seq,type:'user/message',data:{source:{kind:'user'},content}})
const teacher=(seq,content)=>({seq,time:100+seq,type:'assistant/message',data:{message:{content}}})
function host(t,snap,events=[user(0,opening)]){
  const parent=fs.realpathSync.native(os.tmpdir())
  const tmp=fs.mkdtempSync(path.join(parent,'lh-retest-context-'))
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(tmp)),parent)
    fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3})
  })
  const root=path.join(tmp,'workspace'),base=path.join(tmp,'books')
  fs.mkdirSync(root)
  const publish=value=>withBook(root,book=>book.publish(value),base)
  if(snap)publish(snap)
  const ws={id:'w',path:root,sessionIds:['s']}
  const api=createSync({workspaceRegistry:{list:()=>[ws],archivedSessionIds:[]}},base)
  const session={header:{id:'s',cwd:root},readEvents:async()=>events}
  const send=async input=>{
    const request={kind:'accept',messages:[user(1,input).data]}
    const result=await api.before({agent:{session},signal:new AbortController().signal},async()=>request)
    assert.equal(request.messages.length,1)
    return result.messages[1]?.content[0].text
  }
  return Object.assign(send,{publish,base,root})
}

function mainLesson() {
  return {source:digest('main-history'),channel:'desktop',directory:'DSHLearn/代数',title:'代数',
    revision:1,updated:8,attempts:[quiz,{id:digest('skipped'),time:7,grade:'skipped',question:'SKIP-ME'}],
    rows:['answer','feedback','question','note',undefined].map((tag,i)=>({
      id:digest(String(i)),time:i+1,tag,who:i?'teacher':'user',
      text:['OLD-ANSWER','OLD-GRADE','UNSUBMITTED','课堂笔记','老师讲解'][i],
    })),mastery:[{name:'代数',time:2,correct:false,detail:'OLD-ANSWER'}]}
}

test('DSH receives one structured Main answer and updated verdicts without changing the learner book',async t=>{
  const snap=mainLesson()
  const send=host(t,snap)
  const read=()=>withBook(send.root,b=>b.view(b.byPath(snap.directory)),send.base)
  const original=read()
  const text=await send('继续学习')
  const data=JSON.parse(text.split('\n').at(-1))
  const main=data.Main学习历史
  assert.equal(main.统计.已作答,1)
  assert.equal(main.统计.跳过,1)
  assert.equal(main.已交卷摘录[0].复测结果,'提示后完成')
  assert.equal(main.已交卷摘录[0].把握度,90)
  assert.equal(data.笔记,'课堂笔记')
  assert.deepEqual(data.最近对话,[['teacher','老师讲解']])
  assert.equal(text.split('OLD-ANSWER').length,2)
  assert.equal(text.split('OLD-GRADE').length,2)
  assert.doesNotMatch(text,/UNSUBMITTED|SKIP-ME|OLD-REVIEW|待复测|掌握证据/u)
  assert.equal(await send('继续'),undefined)
  assert.deepEqual(read(),original)
  assert.equal(original.rows.length,5)
  assert.equal(original.mastery[0].detail,'OLD-ANSWER')
  send.publish({...snap,revision:2,updated:9,rows:[...snap.rows,{id:digest('new'),time:9,
    tag:'question',who:'teacher',text:'UNSUBMITTED-2'}]})
  assert.equal(await send('继续'),undefined)
  send.publish({...snap,revision:3,updated:10,attempts:[{...quiz,confidence:0},snap.attempts[1]]})
  assert.match(await send('继续'),/"把握度":0/u)
  assert.equal(await send('【补充批改 #1】请再批改。'),undefined)
  assert.equal(selected(await send(sharedQuestion(id)))[0],quiz.question)
  assert.equal(await send('继续'),undefined)
})

test('ordinary continuation fits the escaped budget, keeping Main counts and valid JSON',()=>{
  const noisy='<>"'.repeat(1000)
  const h={...history,rows:Array.from({length:8},()=>({who:'user',text:noisy})),
    attempts:[{...quiz,channel:'desktop'},...Array.from({length:12},(_,i)=>({...quiz,
      channel:'plugin',id:digest(String(i)),question:noisy,feedback:noisy,answer:noisy}))],
    progress:noisy,plan:{nodes:Array.from({length:15},()=>({title:noisy,status:'upcoming'}))}}
  const text=lessonContext(h)
  assert.ok(text.length<=12288)
  assert.doesNotMatch(text,/[<>]/u)
  assert.equal(JSON.parse(text.split('\n').at(-1)).Main学习历史.统计.已作答,1)
  assert.equal(lessonContext(history),teacherContext(history))
})

test('DSH attaches complete selected choices even after eight later turns, then suppresses ordinary replay',async t=>{
  const events=[user(0,opening),teacher(1,'### 随堂题 · 单选\n'+quiz.question+'\nA. x+x=x²\nB. x+x=2x'),
    user(2,'【作答 #1】\n把握度：70%\n思路：OLD-ANSWER'),teacher(3,'### 批改 · 需复习\nOLD-GRADE')]
  for(let seq=4;seq<20;seq+=2)events.push(user(seq,'OLD-WORK'),teacher(seq+1,'OLD-EXPLANATION'))
  const snap=lessonProjection('foreign',events)
  const send=host(t,snap)
  const request=sharedQuestion(snap.attempts[0].id)
  for(const input of [opening.replace('本次主题："代数"','本次主题：'+JSON.stringify(request)),request]){
    assert.deepEqual(selected(await send(input)),[quiz.question,null,'代数',{题型:'单选',选项:quiz.options}])
    assert.equal(await send('继续学习'),undefined)
  }
})

test('an invalid or stale request never falls back to the previous answer, even on the next step',async t=>{
  const snap=lessonProjection('foreign',[user(0,opening),teacher(1,'OLD-EXPLANATION')])
  snap.attempts=[{...quiz,options:['A','X'.repeat(5000)]}]
  for(const request of [sharedQuestion(id),sharedQuestion(digest('missing')),'【跨端复测 #bad】请重试。']){
    const send=host(t,snap)
    for(let n=0;n<2;n++)assert.equal(selected(await send(request)),null)
    assert.equal(await send('继续学习'),undefined)
  }
  const empty=host(t)
  assert.equal(selected(await empty(sharedQuestion(id))),null)
})

test('a missing or unavailable book cannot replay answers on recovery, later foreign changes still resume',async t=>{
  const foreign=lessonProjection('outside',[user(0,opening),teacher(1,'OLD-EXPLANATION')])
  for(const unavailable of [true,false]){
    const send=host(t)
    if(unavailable)fs.writeFileSync(send.base,'simulated unavailable book')
    assert.equal(selected(await send(sharedQuestion(id))),null)
    if(unavailable)fs.unlinkSync(send.base)
    send.publish(foreign)
    assert.equal(await send('继续学习'),undefined)
    assert.equal(await send('这一次的答案是 5。'),undefined)
    send.publish(lessonProjection('other',[user(0,opening),teacher(1,'新内容')]))
    assert.match(await send('继续学习'),/新内容/u)
    assert.equal(await send('继续学习'),undefined)
  }
  const ordinary=host(t)
  fs.writeFileSync(ordinary.base,'simulated unavailable book')
  assert.equal(await ordinary('继续学习'),undefined)
  fs.unlinkSync(ordinary.base)
  ordinary.publish(foreign)
  assert.match(await ordinary('继续学习'),/OLD-EXPLANATION/u)
})

test('supplementary grading never attaches foreign answers to a local request',async t=>{
  const source=lessonProjection('outside',[user(0,opening),teacher(1,'OLD-GRADE')])
  source.attempts=[quiz]
  const send=host(t,source)
  assert.equal(await send('【补充批改 #2】请只核对原作答。'),undefined)
  assert.match(await send('继续学习'),/OLD-GRADE/u)
})

test('after host restart only the replayed shared card suppresses history on help or submission',async t=>{
  const source=lessonProjection('outside',[user(0,opening),teacher(1,'OLD-EXPLANATION')])
  source.attempts=[quiz]
  const cold=[user(0,opening),user(1,sharedQuestion(id)),teacher(2,'### 复测题 · 简答\n计算 2x + x。')]
  for(const input of ['【先问老师 #2】请解释题目。','【作答 #2】\n思路：3x','【跳过 #2】','【我还不会 #2】','能解释一下吗？']){
    const send=host(t,source,cold)
    assert.equal(await send(input),undefined)
  }
  const ordinary=host(t,source,[user(0,opening),teacher(2,'### 随堂题 · 简答\n举个例子。')])
  assert.match(await ordinary('【先问老师 #2】请解释题目。'),/OLD-EXPLANATION/u)
})

test('the active shared question stays isolated on a new variation, free text and external updates',async t=>{
  const source=lessonProjection('outside',[user(0,opening),teacher(1,'OLD-EXPLANATION')])
  source.attempts=[quiz]
  const failed=[user(0,opening),user(1,sharedQuestion(id)),teacher(2,'### 复测题 · 简答\n计算 2x + x。'),
    user(3,'【作答 #2】\n思路：2x'),teacher(4,'### 批改 · 需复习\nOLD-GRADE')]
  assert.equal(await host(t,source,failed)('【复测 #2】'),undefined)
  const events=[...failed,user(5,'【复测 #2】'),teacher(6,'### 复测题 · 简答\n计算 3x + x。')]
  for(const input of ['【先问老师 #6】请解释题目。','【作答 #6】\n思路：4x','我猜是 4x。']){
    const send=host(t,source,events)
    assert.equal(await send(input),undefined)
    send.publish(lessonProjection('other',[user(0,opening),teacher(1,'OLD-HINT')]))
    assert.equal(await send('能再解释一下吗？'),undefined)
  }
})

test('native grades attached to literal question data are never included in retests',()=>{
  for(const header of ['### 反馈 · 正确','### 判题 - 需复习','【判定｜错误】']){
    const source=lessonProjection('outside',[user(0,opening),
      teacher(1,'### 随堂题 · 单选\n哪个正确？\nA. 甲\nB. 乙\n'+header+'\nOLD-GRADE'),
      user(2,'【作答 #1】\n思路：甲'),teacher(3,'### 批改 · 需复习')])
    assert.equal(selected(teacherContext(source,source.attempts[0].id)),null)
  }
})

test('an update in another classroom does not reveal the old response while asking for help or submitting',async t=>{
  const source=lessonProjection('outside',[user(0,opening),teacher(1,'OLD-EXPLANATION')])
  source.attempts=[quiz]
  const send=host(t,source)
  selected(await send(sharedQuestion(id)))
  const update=key=>send.publish(lessonProjection(key,[user(0,opening),teacher(1,key)]))
  update('OLD-WORK')
  assert.equal(await send('【先问老师 #31】请解释题意。'),undefined)
  update('OLD-GRADE')
  assert.equal(await send('【作答 #31】\n把握度：50%\n思路：2x'),undefined)
  assert.equal(await send('继续学习'),undefined)
  update('新进度')
  assert.match(await send('继续学习'),/新进度/u)
})
