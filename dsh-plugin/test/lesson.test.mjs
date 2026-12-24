import {test} from 'node:test'
import assert from 'node:assert/strict'
import {
  messages, project, extractQuestion, courseFromText, isSlash, actionText, learnerText, notebook,
  confidenceStops, resultLabel,
} from '../src/lesson.js'

const start='/learnharness 开课\n课程名："导数"\n课程目录："DSHLearn/导数"\n本次主题："怎么求斜率"'
const quiz='我们先看切线。\n\n### 摸底题 · 单选\n曲线 $y=x^2$ 在 $x=2$ 处的斜率？\nA. 斜率是 2\nB. 斜率是 4'
const rows=()=>[{id:2,who:'user',text:start},{id:16,who:'teacher',text:quiz}]
const user=(id,text)=>({id,text,who:'user'})
const teacher=(id,text)=>({id,text,who:'teacher'})
const main={...extractQuestion(quiz),id:16}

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
    const answer=actionText('作答',main,{picks:['B','A','A'],confidence,thought:' 验证 '})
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
