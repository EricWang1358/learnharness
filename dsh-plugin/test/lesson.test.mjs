import {test} from 'node:test'
import assert from 'node:assert/strict'
import {
  messages, project, extractQuestion, courseFromText, isSlash, actionText, learnerText, notebook, classroomStatus,
  confidenceStops, resultLabel,
} from '../src/lesson.js'

const start='/learnharness 开课\n课程名："导数"\n课程目录："DSHLearn/导数"\n本次主题："怎么求斜率"'
const quiz='我们先看切线。\n\n### 摸底题 · 单选\n曲线 $y=x^2$ 在 $x=2$ 处的斜率？\nA. 斜率是 2\nB. 斜率是 4'
const rows=()=>[{id:2,who:'user',text:start},{id:16,who:'teacher',text:quiz}]
const user=(id,text)=>({id,text,who:'user'})
const teacher=(id,text)=>({id,text,who:'teacher'})
const main={...extractQuestion(quiz),id:16}

test('a completed DSH turn clears old errors on cold Desktop reopen and on recovery',()=>{
  const failure={event:{type:'turn/end',data:{turn:1,reason:{kind:'error',error:{message:'Request quota exhausted. private detail'}}}}}
  const done={event:{type:'turn/end',data:{turn:2,reason:{kind:'completed'}}}}
  const stale={running:false,lastAgentError:'private detail'}
  assert.match(classroomStatus([failure],stale).failure,/额度不足/)
  assert.doesNotMatch(classroomStatus([failure],stale).failure,/private/)
  assert.deepEqual(classroomStatus([failure,done],stale),{})
  assert.deepEqual(classroomStatus([done],stale),{})
  assert.equal(classroomStatus([failure],{running:true}).failure,undefined)
  assert.match(classroomStatus([],{lastAgentError:'rate limit'}).failure,/频繁/)
  assert.match(classroomStatus([],{lastAgentError:'timeout'}).failure,/超时/)
  assert.doesNotMatch(classroomStatus([],stale).failure,/private/)
})

test('only outstanding DSH approvals in the current live turn can ask for confirmation',()=>{
  const ev=(type,id)=>({event:{type,data:{id}}})
  const native={running:true}
  const trace=[ev('turn/start'),ev('approval/asked','a'),ev('approval/asked','b'),ev('approval/decided','a')]
  assert.equal(classroomStatus(trace,native).approval,true)
  assert.equal(classroomStatus([...trace,ev('approval/decided','b')],native).approval,false)
  assert.equal(classroomStatus([...trace,ev('turn/end')],native).approval,false)
  assert.equal(classroomStatus([...trace,ev('turn/start')],native).approval,false)
  assert.equal(classroomStatus(trace,{running:false}).approval,undefined)
})

function pausedRetest(){
  const failed=[...rows(),user(17,actionText('作答',main,{picks:['A'],confidence:90})),
    teacher(19,'### 批改 · 需复习\n这是割线。\n### 随堂题 · 简答\n如何让两点靠拢？')]
  const prior=project(failed)
  assert.equal(prior.pending.id,19)
  const request=actionText('复测',prior.missed[0],{pendingId:prior.pending.id})
  assert.match(learnerText(request),/暂存/)
  return [...failed,user(20,request)]
}

test('after returning to a parked question, its discussion excludes the other quiz and its hints',()=>{
  const prior=pausedRetest()
  const state=project([...prior,teacher(21,'### 复测题 · 简答\n求速度？'),
    user(22,actionText('先问老师',{id:21},{thought:'单位？'})),teacher(23,'米每秒。'),
    user(24,actionText('作答',{id:21,choices:[]},{thought:'6 米每秒'})),
    teacher(25,'### 批改 · 正确\n复测通过。'),
    user(26,actionText('先问老师',{id:19},{thought:'怎么接近切点？'})),
    teacher(27,'缩小横坐标差。')])
  assert.equal(state.pending.id,19)
  assert.deepEqual(state.transcript.filter(x=>x.hintFor===19).map(x=>x.id),[26,27])
  assert.deepEqual(state.transcript.filter(x=>x.hintFor===21).map(x=>x.id),[22,23])
})

test('an interrupted retest request keeps the original question active until there is a real retest card',()=>{
  const messages=pausedRetest()
  const step=project([...messages,teacher(21,'正在查阅进度。')])
  assert.equal(step.pending.id,19)
  assert.equal(step.parked,undefined)
  const wrongId=user(20,messages.at(-1).text.replace('未答题 #19','未答题 #89'))
  const stale=project([...messages.slice(0,-1),wrongId,teacher(22,'### 复测题 · 简答\n求速度？')])
  assert.equal(stale.pending.id,19)
  assert.equal(stale.questions.length,2)
})

test('retest interleaving survives replay, restores the exact pending draft key and scores only the selected mistake',()=>{
  const partial=[...pausedRetest(),teacher(22,'### 复测题 · 单选\n瞬时速度？\nA. 3\nB. 6')]
  const state=project(partial)
  assert.equal(state.pending.id,22)
  assert.equal(state.pending.parent,16)
  assert.equal(state.parked.id,19)
  assert.equal(state.parked.answer,undefined)
  const answer=user(23,actionText('作答',state.pending,{picks:['B'],confidence:100}))
  const pass=project([...partial,answer,teacher(25,'### 批改 · 正确\n瞬时速度为 6。\n### 随堂题 · 简答\n意外的另一道题？')])
  assert.equal(pass.questions.length,3)
  assert.equal(pass.pending.id,19)
  assert.equal(pass.pending.status,'待回答')
  assert.equal(pass.parked,undefined)
  assert.equal(pass.missed.length,0)
  assert.equal(pass.questions[0].passed,true)
  const fail=project([...partial,answer,teacher(25,'### 批改 · 需复习\n应先求极限。')])
  assert.deepEqual(fail.missed.map(q=>q.id),[16])
  assert.equal(fail.pending.id,19)
  for(const action of ['跳过','我还不会']){
    const skip=project([...partial,user(23,actionText(action,state.pending))])
    assert.equal(skip.pending.id,19)
    assert.equal(skip.parked,undefined)
    assert.equal(skip.missed.length,1)
  }
})

const wrongAnswer=()=>[...rows(),user(17,actionText('作答',main,{picks:['A']})),teacher(18,'### 批改 · 需复习')]
const localRetry=()=>user(19,actionText('复测',main))
const newQuiz=teacher(24,'### 随堂题 · 简答\n正方形有几条边？')
const retest=teacher(24,'### 复测题 · 简答\n求瞬时速度。')
const reply=user(25,actionText('作答',{id:24,choices:[]},{thought:'4'}))
const verdict=teacher(26,'### 批改 · 正确')
const sharedId='a'.repeat(64)
const sharedText='【跨端复测 #'+sharedId+'】请换个情境出题。'

test('an unrelated question never clears a mistake, even after refusal, interruption or a delayed retest title',()=>{
  const prefix=[...wrongAnswer(),localRetry()]
  for(const tail of [
    [newQuiz],
    [teacher(20,'暂时无法复测。'),user(21,'继续学习。'),newQuiz],
    [{...teacher(20,'正在复测。'),interrupted:true},newQuiz],
    [{...teacher(20,'正在复测。'),interrupted:true},retest],
    [teacher(20,'暂时无法复测。'),retest],
    [user(21,'我们先学别的。'),retest],
    [teacher(20,'### 课堂笔记\n先回顾。'),retest],
  ]){
    const result=project([...prefix,...tail,reply,verdict])
    assert.deepEqual(result.missed.map(q=>q.id),[16])
    assert.equal(result.questions[1].parent,undefined)
    assert.equal(result.questions[1].status,'正确')
  }
  const wrong=project([...prefix,newQuiz,reply,teacher(26,'### 批改 · 需复习')])
  assert.deepEqual(wrong.missed.map(q=>q.id),[16,24])
})

test('only an explicit retest can park a pending question, and an expired request never steals its draft',()=>{
  const prior=pausedRetest()
  for(const tail of [[newQuiz],[teacher(21,'无法复测。'),retest],[user(21,'先不复测。'),retest]]){
    const state=project([...prior,...tail])
    assert.equal(state.pending.id,19)
    assert.equal(state.parked,undefined)
    assert.equal(state.questions.length,2)
  }
  const again=user(23,prior.at(-1).text)
  const recovered=project([...prior,teacher(21,'无法复测。'),again,retest,reply,verdict])
  assert.equal(recovered.pending.id,19)
  assert.equal(recovered.missed.length,0)
  assert.equal(recovered.parked,undefined)
})

test('replacement requests only bind the chosen mistake and stale requests cannot claim another card',()=>{
  const second=teacher(19,'### 随堂题 · 简答\n速度单位是什么？')
  const prior=[...wrongAnswer(),second,user(20,actionText('我还不会',second))]
  const choose=user(22,actionText('复测',{id:19,stem:'速度单位是什么？'}))
  const completed=[...prior,user(21,localRetry().text),choose,retest,reply,verdict]
  const state=project(completed)
  assert.deepEqual(state.missed.map(q=>q.id),[16])
  assert.equal(state.questions[2].parent,19)
  for(const text of [choose.text,actionText('复测',main,{pendingId:999})]){
    const stale=project([...completed,user(27,text),teacher(28,retest.text)])
    assert.equal(stale.pending.parent,undefined)
    assert.deepEqual(stale.missed.map(q=>q.id),[16])
  }
})

test('shared retest tokens expire like local requests and can only identify one genuine response',()=>{
  for(const prefix of [
    [user(1,start),user(19,sharedText)],
    [user(1,start.replace('怎么求斜率',sharedText))],
  ]){
    const detached=[]
    const capture=item=>detached.push(item)
    const valid=project([...prefix,retest,reply,verdict],capture)
    assert.equal(valid.questions[0].sharedRetry,sharedId)
    const ordinary=project([...prefix,newQuiz,reply,verdict],capture)
    assert.equal(ordinary.questions[0].sharedRetry,undefined)
    assert.deepEqual(detached,[])
    const late=[...prefix,teacher(20,'找不到错题。'),user(21,'学点别的。'),retest,reply,verdict]
    const recovered=project(late,capture)
    assert.deepEqual(recovered,project(late))
    assert.equal(recovered.questions[0].sharedRetry,undefined)
    assert.deepEqual(detached,[{sharedRetry:sharedId,id:24}])
    const nextId='b'.repeat(64)
    const again=project([...prefix,user(22,sharedText.replace(sharedId,nextId)),retest],capture)
    assert.equal(again.pending.sharedRetry,nextId)
    assert.equal(detached.length,1)
  }
})

test('real turn boundaries, hidden tool work and non-text user changes delimit retest ownership',()=>{
  const event=(seq,type,data)=>({event:{seq,type,data}})
  const request=event(19,'user/message',{source:{kind:'user'},content:localRetry().text})
  const start=event(20,'turn/start',{turn:2})
  const toolUpdate=event(21,'assistant/message',{message:{content:[{type:'text',text:'正在查阅进度。'},{type:'tool-call'}]}})
  const end=event(22,'turn/end',{turn:2,reason:{kind:'completed'}})
  const next=event(23,'turn/start',{turn:3})
  const quiz=event(24,'assistant/message',{message:{content:retest.text}})
  const replay=events=>project([...wrongAnswer(),...messages([...events,quiz]).rows,reply,verdict])
  for(const events of [
    [request,start,toolUpdate],[event(18,'turn/start',{turn:2}),request],[request,start],
  ]){
    assert.equal(replay(events).missed.length,0)
  }
  for(const events of [
    [request,start,end,next],[request,start,toolUpdate,end,next],
    [request,start,next],
    [request,start,event(21,'assistant/message',{interrupted:true,message:{content:[]}})],
    [request,start,event(21,'user/message',{source:{kind:'user'},content:[{type:'image'}]})],
  ]){
    const state=replay(events)
    assert.equal(state.questions[1].parent,undefined)
    assert.deepEqual(state.missed.map(q=>q.id),[16])
  }
})

test('course binding requires an exact first-party instruction and JSON strings',()=>{
  assert.deepEqual(courseFromText(start.replaceAll('\n','\r\n')),{
    intent:'开课',course:'导数',directory:'DSHLearn/导数',topic:'怎么求斜率',
  })
  for (const text of ['前言\n'+start, start+'\n其他', start.replace('DSHLearn/导数','DSHLearn/极限'),
    start.replace('怎么求斜率"','怎么求斜率'),start.replace('"导数"','[1]'),'普通对话']) {
    assert.equal(courseFromText(text),undefined)
  }
  assert.equal(isSlash('把 f / g 看成函数'),false)
  assert.equal(isSlash('例如\n/learnharness 开课'),true)
})

test('native projection ignores reasoning, tools and queued system messages and deduplicates committed events',()=>{
  const event=(seq,type,data)=>({event:{seq,time:seq*5,type,data}})
  const parts=[{type:'thinking',thinking:'隐私'},{type:'text',text:'可见'},{type:'tool-call',text:'不可显示'}]
  const list=[
    event(2,'user/message',{source:{kind:'system'},content:'消息注入'}),
    event(3,'user/message',{source:{kind:'user'},content:parts}),
    event(4,'assistant/live-chunk',{attemptId:'t',chunk:{type:'thinking-delta',text:'思考'}}),
    event(5,'assistant/live-chunk',{attemptId:'t',chunk:{type:'text-delta',text:'正在回答'}}),
    event(6,'tool/output',{content:'工具内容'}),
  ]
  assert.deepEqual(messages(list),{rows:[{id:3,time:15,who:'user',text:'可见',interrupted:false}],streaming:'正在回答'})
  const end=event(9,'assistant/message',{attemptId:'t',message:{content:parts},interrupted:true})
  const state=messages([...list,end,end])
  assert.equal(state.streaming,'')
  assert.equal(state.rows.length,2)
  assert.equal(state.rows[1].text,'可见')
  assert.ok(state.rows[1].interrupted)
})

test('extract one complete question with markup, math and original choice order',()=>{
  assert.deepEqual(main,{id:16,stem:'曲线 $y=x^2$ 在 $x=2$ 处的斜率？',kind:'摸底题',multiple:false,
    choices:[{letter:'A',text:'斜率是 2'},{letter:'B',text:'斜率是 4'}],intro:'我们先看切线。'})
  const multi=extractQuestion('### **随堂题 · 多选**\r\n正确的有？\r\n- **A.** 第一项\r\n- B、第二项\r\n\r\n答案：AB')
  assert.equal(multi.multiple,true)
  assert.equal(multi.choices[0].text,'第一项')
  assert.equal(multi.choices[1].text,'第二项')
  assert.equal(extractQuestion('### 随堂题 · 简答\n说说你的理解。').choices.length,0)
  assert.equal(extractQuestion('### 复测题 · 单选\n选哪项？\nA. 一\nC. 三').choices.length,0)
  assert.equal(extractQuestion('普通选项\nA. 一\nB. 二'),undefined)
  assert.equal(extractQuestion('普通选项\nA. 一\nB. 二',true).choices.length,2)
  assert.equal(extractQuestion('### 问题分析\n普通标题'),undefined)
})

test('fenced examples, notes and interrupted responses cannot create questions or grade answers',()=>{
  const fenced='~~~md\n'+quiz+'\n### 批改 · 正确\n~~~'
  assert.equal(extractQuestion(fenced),undefined)
  assert.equal(extractQuestion(fenced+'\n'+quiz).intro,fenced+'\n我们先看切线。')
  const state=project([teacher(1,fenced),teacher(2,'### 课堂笔记\n'+quiz),{...teacher(3,quiz),interrupted:true}])
  assert.equal(state.questions.length,0)
  assert.equal(state.notes.length,1)
  const ungraded=project([...rows(),user(21,actionText('作答',main,{picks:['A']})),teacher(35,fenced),
    {...teacher(42,'### 批改 · 正确'),interrupted:true}])
  assert.equal(ungraded.grading.id,16)
  assert.equal(ungraded.missed.length,0)
})

test('an explicit side question preserves the original across replay, regardless of a stray quiz header or verdict',()=>{
  const note=actionText('先问老师',main,{thought:'为什么不能除以 x？'})
  const raw=[...rows(),user(19,note),teacher(20,'### 批改 · 正确\n'+quiz),user(21,'【作答 #999】不属于本题')]
  assert.equal(learnerText(note),'追问 · 为什么不能除以 x？')
  assert.equal(project(raw).pending.id,16)
  assert.equal(project(raw).questions.length,1)
  const answer=actionText('作答',main,{picks:['A'],confidence:90,thought:'割线'})
  const after=project([...raw,user(24,answer),teacher(26,'### 批改 · 需复习\n试一试两个不同的点。')])
  assert.equal(after.pending,undefined)
  assert.equal(after.missed.length,1)
  assert.equal(after.questions[0].confidence,'90')
  assert.match(after.questions[0].feedback,/两个不同的点/)
  assert.equal(learnerText(answer),'选择：A. 斜率是 2\n把握度：90%\n思路：割线')
  assert.equal(project(raw).pending.id,16)
})

test('a native DSH answer needs an explicit verdict, while an ordinary message leaves the dock intact',()=>{
  const base=[...rows(),user(21,'选 B，因为导数是 2x。')]
  assert.equal(project([...base,teacher(31,'我们接着看。')]).pending.id,16)
  const state=project([...base,teacher(34,'### 批改 · 正确\n没错！\n### 随堂题 · 简答\n为什么？')])
  assert.equal(state.questions[0].status,'正确')
  assert.equal(state.questions[0].answer,base.at(-1).text)
  assert.equal(state.pending.id,34)
  assert.equal(state.pending.stem,'为什么？')
  assert.doesNotMatch(state.questions[0].feedback,/随堂题/)
})

test('ordered multi-select and all six confidence values are human-readable in DSH',()=>{
  for (const confidence of confidenceStops) {
    const answer=actionText('作答',{...main,multiple:true},{picks:['B','A','A'],confidence,thought:' 验证 '})
    assert.equal(answer,'【作答 #16】\n选择：A. 斜率是 2；B. 斜率是 4\n把握度：'+confidence+'%\n思路：验证')
  }
})

test('skip, do not know and a repeated retest keep one queue entry until a pass, including in exported notes',()=>{
  const skipped=project([...rows(),user(18,actionText('跳过',main)),teacher(20,'### 批改 · 需复习')])
  assert.equal(skipped.questions[0].status,'已跳过')
  assert.equal(skipped.missed.length,0)
  const missed=[...rows(),user(18,actionText('我还不会',main,{thought:'我只会算平均变化率'}))]
  const retry='### 复测题 · 简答\n换个情境？'
  const wrong=[...missed,user(21,actionText('复测',main)),teacher(25,retry),
    user(29,actionText('作答',{id:25,choices:[]},{thought:'还没懂'})),teacher(30,'### 批改 · 部分正确\n不完整')]
  assert.equal(project(wrong).missed.length,1)
  const passed=project([...wrong,user(32,actionText('复测',main)),teacher(40,retry),
    user(43,actionText('作答',{id:40,choices:[]},{thought:'瞬时变化率'})),teacher(44,'### 批改 · 正确\n明白了'),
    teacher(49,'### 课堂笔记\n重点是区分割线与切线。')])
  assert.equal(passed.missed.length,0)
  assert.deepEqual(passed.questions.map(resultLabel),['复测通过','复测通过','正确'])
  const markdown=notebook('导数',passed)
  assert.match(markdown,/我只会算平均变化率/)
  assert.match(markdown,/区分割线与切线/)
  assert.match(markdown,/复测通过/)
  assert.doesNotMatch(markdown,/状态：待复测/)
})

test('unstructured output can be converted deliberately without inventing a grade',()=>{
  const raw=[teacher(41,'你会怎么做？\nA. 代入\nB. 求导')]
  assert.ok(project(raw).transcript[0].canPractice)
  const state=project([...raw,user(43,'【转为题卡 #41】'),teacher(47,'我会等待。')])
  assert.equal(state.pending.id,41)
  assert.equal(state.pending.choices.length,2)
  assert.equal(state.missed.length,0)
  assert.equal(project([teacher(1,'### 课堂笔记\n怎么复习？')]).transcript[0].canPractice,undefined)
})
