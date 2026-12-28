import assert from 'node:assert/strict'
import test from 'node:test'
import {classroomProjection,withSharedPasses} from '../src/classroom-projection.js'
import {messages,project} from '../src/lesson.js'
import {sameRows} from '../src/message-rows.js'

const event=(seq,type,data)=>({event:{seq,type,data,time:100+seq}})
const user=(seq,content)=>event(seq,'user/message',{source:{kind:'user'},content})
const teacher=(seq,content,extra)=>event(seq,'assistant/message',{message:{content},...extra})
const card='### 随堂题 · 简答\n2+3？'
const answer='【作答 #1】\n思路：4'
const fail='### 批改 · 需复习'
const pass='### 批改 · 正确'
const entries=()=>[teacher(1,card),user(2,answer),teacher(3,fail)]

function journal(initial){
  let history={entries:initial},notify
  const reader=classroomProjection({
    getSnapshot:()=>history,
    subscribe(fn){notify=fn;return ()=>{notify=undefined}},
  })
  reader.subscribe(()=>{})
  function read(){
    const view=reader.getSnapshot()
    assert.ok(reader.getSnapshot()===view,'React must see a stable snapshot between notifications')
    const full=messages(history.entries)
    assert.deepEqual(view.local.rows,full.rows)
    assert.equal(view.streaming,full.streaming)
    assert.deepEqual(view.local.state,project(full.rows))
    return view
  }
  return {
    read,
    publish(next){
      if(next)history={entries:next}
      notify()
      return read()
    },
  }
}

test('sameRows compares order and every visible field, including optional grading metadata',()=>{
  const {rows}=messages(entries())
  assert.ok(sameRows(rows,structuredClone(rows)))
  assert.ok(!sameRows(rows,[...rows].reverse()))
  assert.ok(!sameRows(rows,rows.slice(1)))
  for(const field of ['id','time','text','who','replyTo','interrupted','continues','gradeStart','indented']){
    const next=structuredClone(rows)
    next[2][field]='changed'
    assert.ok(!sameRows(rows,next),field)
  }
})

test('cloned journals and streaming updates reuse the local replay but stream text remains live',()=>{
  const source=entries()
  const feed=journal(source)
  const first=feed.read()
  assert.ok(feed.publish(structuredClone(source)).local===first.local)
  const live=event(4,'assistant/live-chunk',{attemptId:1,chunk:{type:'text-delta',text:'核对'}})
  source.push(live)
  assert.ok(feed.publish(source).local===first.local)
  live.event.data.chunk.text='讲解'
  const update=feed.publish()
  assert.equal(update.streaming,'讲解')
  assert.ok(update.local===first.local)
  source.push(event(5,'assistant/live-chunk',{attemptId:1,chunk:{type:'text-delta',text:'中'}}))
  assert.equal(feed.publish().streaming,'讲解中')
  source.push(event(6,'assistant/attempt',{attemptId:1}))
  const done=feed.publish()
  assert.ok(done.local===first.local)
  assert.equal(done.streaming,'')
  source.push(teacher(7,card))
  const committed=feed.publish()
  assert.notEqual(committed.local.revision,first.local.revision)
  assert.equal(committed.local.state.pending.id,7)
})

test('edits, prepends, reorders, hidden turn boundaries and late grading match full replay',()=>{
  const source=entries()
  const feed=journal(source)
  let previous=feed.read()
  const change=()=>{
    const next=feed.publish()
    assert.notEqual(next.local.revision,previous.local.revision)
    previous=next
    return next.local.state
  }
  source[0].event.data.message.content=card.replace('2+3','3+5')
  assert.equal(change().questions[0].stem,'3+5？')
  source[1].event.data.content=answer.replace('4','8')
  assert.match(change().questions[0].answer,/8$/u)
  source[2].event.data.message.content=pass
  assert.equal(change().questions[0].status,'正确')
  source[2].event.data.message.content=[{type:'text',text:'    '+pass}]
  assert.equal(change().ungraded[0].id,1)
  source[2].event.data.message.content=pass
  source.splice(2,0,event(9,'turn/end',{turn:1}))
  assert.equal(change().ungraded[0].id,1)
  source.push(user(10,'【补充批改 #1】'),teacher(11,fail))
  assert.equal(change().missed[0].id,1)
  source.unshift(teacher(0,'上次课的内容'))
  assert.equal(change().transcript[0].id,0)
  source.reverse()
  change()
  source.length=0
  assert.equal(change().questions.length,0)
})

test('remote passes can be added and removed without changing cached questions, transcript or grades',()=>{
  const source=[...entries(),teacher(4,card),user(5,'【作答 #4】\n思路：5'),teacher(6,card)]
  const feed=journal(source)
  const base=feed.read().local.state
  const shown=withSharedPasses(base,[1,4,6])
  assert.equal(shown.missed.length,0)
  for(const q of shown.questions){
    assert.equal(q.passed,true)
    assert.equal(shown.transcript.find(row=>row.id===q.id).question,q)
  }
  assert.equal(shown.ungraded[0],shown.questions[1])
  assert.equal(shown.grading,shown.questions[1])
  assert.equal(shown.pending,shown.questions[2])
  assert.ok(withSharedPasses(base,[])===base)
  assert.ok(withSharedPasses(base,[999])===base)
  assert.equal(base.missed[0].id,1)
  assert.ok(base.questions.every(q=>!q.passed))
  assert.ok(feed.publish(structuredClone(source)).local.state===base)
})
