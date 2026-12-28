import assert from 'node:assert/strict'
import test from 'node:test'
import {actionText,learnerText,messages,notebook,project} from '../src/lesson.js'
import {lessonProjection} from '../sync/plugin.mjs'

const user=(id,text)=>({who:'user',id,time:id*100,text})
const teacher=(id,text,extra)=>({who:'teacher',id,time:id*100,text,...extra})
const intro=user(0,'/learnharness 续学\n课程名："代数"\n课程目录："DSHLearn/代数"\n本次主题："运算"')
const quiz='### 随堂题 · 简答\n'
const pass='### 批改 · 正确\n计算无误。'
const fail='### 批改 · 需复习\n请检查符号。'
const answer=(id,q,text)=>user(id,actionText('作答',{id:q,choices:[]},{thought:text,confidence:70}))
const regrade=(id,q)=>user(id,actionText('补充批改',{id:q}))
const base=[intro,teacher(1,quiz+'2+3？'),answer(2,1,'4')]
const skipped=[...base,teacher(3,'稍后再说。\n'+quiz+'4+3？')]
const two=[...skipped,answer(4,3,'7'),teacher(5,pass)]
const status=rows=>project(rows).questions.map(q=>q.status)
const events=rows=>rows.map(({id:seq,who,time,text,interrupted})=>({seq,time,
  type:who==='user'?'user/message':'assistant/message',data:who==='user'?{source:{kind:'user'},content:text}:{message:{content:text},interrupted}}))
const reopen=rows=>project(messages(events(rows).map(event=>({event}))).rows)

test('a skipped grade stays addressable after a later correct answer, restart, export and sync',()=>{
  const before=reopen(two)
  assert.equal(before.grading?.id,1)
  assert.deepEqual(before.ungraded.map(q=>q.id),[1])
  assert.equal(before.awaiting,undefined)
  const command=regrade(6,1)
  assert.match(command.text,/^【补充批改 #1】.*【作答 #1】/u)
  assert.match(learnerText(command.text),/补充批改.*1/u)
  const history=[...two,command,teacher(7,fail)]
  const after=reopen(history)
  assert.deepEqual(after.questions[1],before.questions[1])
  assert.equal(after.questions[0].answer,base[2].text)
  assert.equal(after.questions[0].confidence,'70')
  assert.equal(after.questions[0].answeredAt,200)
  assert.equal(after.questions[0].gradedAt,700)
  assert.equal(after.grading,undefined)
  assert.deepEqual(after.missed.map(q=>q.id),[1])
  assert.match(notebook('代数',after),/思路：4[\s\S]*状态：待复测[\s\S]*思路：7[\s\S]*状态：正确/u)
  const beforeSnap=lessonProjection('session',events(two))
  const updated=lessonProjection('session',events(history))
  assert.deepEqual(updated.attempts.map(q=>q.id).sort(),beforeSnap.attempts.map(q=>q.id).sort())
  assert.deepEqual(updated.attempts.map(q=>q.grade),['incorrect','correct'])
  assert.deepEqual(updated.mastery.map(m=>m.correct),[false,true])
})

test('multiple outstanding grades resolve by ID in either order and a stale request cannot override a verdict',()=>{
  const rows=[...skipped,answer(4,3,'7'),teacher(5,quiz+'2+2？')]
  assert.deepEqual(reopen(rows).ungraded.map(q=>q.id),[1,3])
  for(const [a,b] of [[3,1],[1,3]]){
    const first=[...rows,regrade(6,a),teacher(7,a===1?fail:pass)]
    assert.deepEqual(reopen(first).ungraded.map(q=>q.id),[b])
    assert.equal(reopen(first).pending.id,5)
    const second=[...first,regrade(8,b),teacher(9,b===1?fail:pass)]
    assert.deepEqual(status(second),['待复测','正确','待回答'])
    for(const id of [1,3,5,999]){
      const stale=[...second,regrade(10,id),teacher(11,pass)]
      assert.deepEqual(reopen(stale).questions,reopen(second).questions)
    }
  }
})

test('only the matching response can grade, including older unambiguous supplement requests',()=>{
  const legacy='请核对上一次作答，按「### 批改 · 正确」或「### 批改 · 需复习」给出明确结论和依据。'
  assert.deepEqual(status([...base,teacher(3,'待会讲。'),user(4,legacy),teacher(5,pass)]),['正确'])
  const old=[...base,teacher(3,'等一下。'),user(4,legacy),teacher(5,fail+'\n'+quiz+'4+3？'),answer(6,5,'7'),teacher(7,pass)]
  assert.deepEqual(reopen(old).questions.map(q=>q.status),['待复测','正确'])
  assert.deepEqual(status([...two,user(6,legacy),teacher(7,pass)]),['待批改','正确'])
  for(const tail of [
    [teacher(7,pass,{replyTo:null})],[teacher(7,pass,{replyTo:4})],
    [teacher(7,pass,{interrupted:true}),teacher(8,pass)],
    [teacher(7,'这次暂时无法批改。'),teacher(8,pass)],
    [user(7,'请讲解一下。'),teacher(8,pass)],
    [teacher(7,pass,{continues:true}),teacher(8,'没有结论。')],
  ])assert.deepEqual(status([...two,regrade(6,1),...tail]),['待批改','正确'])
  assert.deepEqual(status([...two,regrade(6,1),teacher(7,'核对中。',{continues:true}),teacher(8,fail)]),['待复测','正确'])
})

test('notes, quoted grades, examples, contradictory verdicts and out-of-turn grading never change evidence',()=>{
  for(const tail of [
    [teacher(3,'### 课堂笔记\n示例格式\n'+pass)],
    [teacher(3,'### 课堂小结\n'+fail+'\n'+quiz+'示范题')],
    [teacher(3,'这是一个示例\n'+pass)],
    [teacher(3,'### 示例\n'+pass)],
    [teacher(3,'> '+pass)],
    [teacher(3,'~~~md\n'+pass+'\n~~~')],
    [teacher(3,pass+'\n'+fail)],
    [teacher(3,pass,{interrupted:true})],
    [teacher(3,'先不批改。'),user(4,'【整理课堂笔记】请整理。'),teacher(5,pass)],
    [user(3,'请整理课堂笔记。'),teacher(4,pass)],
    [user(3,'【作答 #999】'),teacher(4,pass)],
    [user(3,'【先问老师 #1】'),teacher(4,pass)],
    [user(3,'讲讲思路。'),teacher(4,pass)],
  ]){
    const rows=[...base,...tail]
    const state=reopen(rows)
    assert.equal(state.grading?.id,1,JSON.stringify(tail))
    assert.equal(state.questions.length,1)
    assert.equal(state.questions[0].feedback,undefined)
    const snap=lessonProjection('source',events(rows))
    assert.deepEqual(snap.attempts.map(q=>q.grade),['ungraded'])
    assert.equal(snap.mastery.length,0)
    assert.equal(snap.reviews.length,0)
  }
})

test('real teaching verdicts allow a following card and correctly expire at a turn boundary',()=>{
  for(const title of ['### 批改 · 正确','**判题 · 正确**','【反馈｜答对了】']){
    const state=reopen([...base,teacher(3,'\n'+title+'\r\n过程正确。\n'+quiz+'2+4？')])
    assert.equal(state.questions[0].status,'正确',title)
    assert.equal(state.pending.id,3)
    assert.doesNotMatch(state.questions[0].feedback,/2\+4/u)
  }
  const raw=[...events(base),{seq:3,type:'turn/end',data:{reason:{kind:'completed'}}},...events([teacher(4,pass)])]
  assert.equal(project(messages(raw.map(event=>({event}))).rows).grading.id,1)
  assert.equal(lessonProjection('s',raw).attempts[0].grade,'ungraded')
})

test('examples in a tool preamble and indented text do not count as final feedback',()=>{
  const text=value=>({type:'text',text:value})
  const tool={type:'tool-call',input:{hidden:'never expose'}}
  const receive=content=>reopen([...base,teacher(3,content)])
  assert.equal(receive([text('    ### 批改 · 正确\n    示例')]).grading.id,1)
  assert.equal(receive([text(pass),tool,text('还要再核对。')]).grading.id,1)
  const final=receive([text('让我看一下。'),tool,text(pass)])
  assert.equal(final.questions[0].status,'正确')
  assert.equal(final.questions[0].feedback,pass)
  assert.doesNotMatch(JSON.stringify(final),/never expose/u)
  const misleading=receive([text(pass),tool,text(fail)])
  assert.equal(misleading.questions[0].status,'待复测')
  assert.equal(misleading.questions[0].feedback,fail)
  const example=receive('### 示例\n'+pass+'\n'+quiz+'例题？')
  assert.equal(example.questions.length,1)
  assert.equal(example.grading.id,1)
})

test('note-taking intent cannot become a native answer and expires before the next lesson response',()=>{
  const request=user(2,'请整理一下本次课堂笔记。')
  const pending=reopen([...base.slice(0,2),request,teacher(3,pass)])
  assert.equal(pending.pending.id,1)
  assert.equal(pending.pending.answer,undefined)
  const resumed=reopen([...base,user(3,'【整理课堂笔记】'),teacher(4,'### 课堂笔记\n'+pass),teacher(5,quiz+'新题？')])
  assert.equal(resumed.pending.id,5)
  assert.equal(resumed.grading.id,1)
})

test('a missed retest grade preserves the next completed attempt and the older parked card',()=>{
  const history=[...base,teacher(3,fail+'\n'+quiz+'暂存题？'),
    user(4,actionText('复测',{id:1,stem:'2+3？'},{pendingId:3})),teacher(5,'### 复测题 · 简答\n2+1？'),
    answer(6,5,'3'),teacher(7,quiz+'2+2？'),answer(8,7,'4'),teacher(9,pass)]
  const state=reopen(history)
  assert.equal(state.pending.id,3)
  assert.equal(state.grading.id,5)
  assert.deepEqual(state.missed.map(q=>q.id),[1])
  assert.equal(state.questions.at(-1).answer,history.at(-2).text)
  const fixed=[...history,regrade(10,5),teacher(11,pass)]
  const replay=reopen(fixed)
  assert.equal(replay.pending.id,3)
  assert.equal(replay.missed.length,0)
  assert.deepEqual(replay.questions.at(-1),state.questions.at(-1))
  assert.deepEqual(lessonProjection('s',events(fixed)).attempts.map(q=>q.grade),['incorrect','correct'])
})

test('a note example cannot pass a local retest, later targeted grading resumes the parked question',()=>{
  const rows=[...base,teacher(3,fail+'\n'+quiz+'另一个问题？'),
    user(4,actionText('复测',{id:1,stem:'2+3？'},{pendingId:3})),teacher(5,'### 复测题 · 简答\n2+1？'),
    answer(6,5,'3'),teacher(7,'### 学习笔记\n示例\n'+pass)]
  const state=reopen(rows)
  assert.equal(state.parked.id,3)
  assert.equal(state.grading.id,5)
  assert.equal(state.missed.length,1)
  assert.equal(lessonProjection('s',events(rows)).attempts[0].review,undefined)
  const finished=[...rows,regrade(8,5),teacher(9,pass)]
  assert.equal(reopen(finished).pending.id,3)
  assert.equal(reopen(finished).missed.length,0)
  assert.equal(lessonProjection('s',events(finished)).attempts[0].review.outcome,'independent')
})
