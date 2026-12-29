import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {act} from 'react'
import {editDraft,finishDraft,listDrafts} from '../sync/answer-drafts.mjs'
import {fixture} from './studio-fixture.mjs'

const answer={picks:[0,2],thinking:'只看个位',text:'',confidence:0,dontKnow:false,followup:''}
const card={stem:'哪些是偶数？',options:['二','三','四'],multi:true,confidence:true,canSkip:true}
const click=el=>act(async()=>el.click())
const button=(root,name)=>[...root.querySelectorAll('button')].find(el=>el.textContent.trim()===name)
// LinkeDOM retains React's property casing. Chromium normalizes it to readonly.
const locked=el=>el.disabled||el.readOnly||el.hasAttribute('readOnly')||el.hasAttribute('readonly')
const key=(el,key)=>act(async()=>el.dispatchEvent(Object.assign(
  new window.Event('keydown',{bubbles:true,cancelable:true}),{key})))

// Hold a renderer request before the real revision check so the classroom
// can win a claim in the meantime. No clock or model is needed.
async function room(t,state='editing',paused=false,first=card){
  const db=new DatabaseSync(':memory:')
  db.exec("CREATE TABLE course(id TEXT PRIMARY KEY); INSERT INTO course VALUES('c');"+
    'CREATE TABLE source(id TEXT PRIMARY KEY,course TEXT,channel TEXT)')
  const source='a'.repeat(64),channel=paused?'plugin':'desktop'
  db.prepare("INSERT INTO source VALUES (?,'c',?)").run(source,channel)
  const owner=n=>({source,channel,occurrence:'q'+n,card:n===1?first:{...card,stem:'第二题'}})
  const read=(n=1)=>listDrafts(db,'c',owner(n)).own
  function write(command,native){
    db.exec('BEGIN IMMEDIATE')
    try{return editDraft(db,'c',command,native)}
    finally{db.exec('COMMIT')}
  }
  function other(op,n=1,value=answer){
    const {id,rev:base}=read(n)
    assert.ok(write({op,id,base,value},owner(n)).ok)
  }
  other('save')
  if(state!=='editing')other('queue')
  if(state==='sending')other('claim')
  const writes=[],polls=new Set()
  let gate,offline=false
  const app=await fixture(t,{timers:{
    setInterval(fn){polls.add(fn);return fn},clearInterval(fn){polls.delete(fn)},
  },connection:{isLoopback:true,rpc:{async call(api,name,{action,command,native,directory}){
    const reply=value=>({ok:true,value})
    if(action==='view')return reply({answerDrafts:true,rows:[],mastery:[],passed:[]})
    if(action==='list')return reply([])
    if(directory!=='DSHLearn/甲'||paused&&!native)return reply({items:[]})
    const local=native?owner(1):undefined
    if(command.op==='list'){
      if(offline)throw Error('discarded poll')
      return reply(listDrafts(db,'c',local))
    }
    writes.push(command.op)
    if(gate){const hold=gate;gate=undefined;await hold.promise}
    return reply(write(command,local))
  }}}})
  t.after(()=>db.close())
  if(paused){
    await act(async()=>app.models.store.publish({routable:false}))
    const {eventSource}=app.bindings.get('甲')
    const content='### 随堂题 · 多选\n哪些是偶数？\nA. 二\nB. 三\nC. 四'
    const teacher={event:{seq:2,type:'assistant/message',data:{message:{content}}}}
    await act(async()=>eventSource.publish({entries:[...eventSource.getSnapshot().entries,teacher]}))
  }
  const peer=(n=1)=>app.shadow.querySelectorAll('[data-testid="shared-answer"]')[n-1]
  return {...app,read,other,peer,writes,hold:()=>gate=Promise.withResolvers(),
    offline:value=>{offline=value},
    poll:()=>act(async()=>{for(const fn of [...polls])fn()}),
    retire:n=>finishDraft(db,'c',source,owner(n).occurrence),
    use:name=>click(button(app.shadow,name))}
}

test('a shared choice uses its visible reasoning label and preserves its choices when reopened',async t=>{
  const h=await room(t)
  const peer=h.peer(),summary=peer.querySelector('summary')
  await click(summary)
  await click(summary)
  const field=peer.querySelector('textarea')
  assert.equal(peer.querySelector(`label[for="${field.id}"]`).textContent,'你的思路')
  assert.equal(field.hasAttribute('aria-label'),false)
  assert.equal(field.hasAttribute('aria-labelledby'),false)
  assert.equal(field.value,answer.thinking)
  assert.equal(peer.querySelectorAll('[role=group][aria-label="选项"] [data-peer-choice]').length,4)
  assert.deepEqual(h.writes,[])
})

test('cached question stops claiming sync until the same revision is confirmed',async t=>{
  const h=await room(t)
  const summary=h.peer().querySelector('summary')
  const status=()=>summary.querySelector('.peer-status').textContent
  assert.equal(status(),'已同步')
  h.offline(true)
  await h.poll()
  assert.equal(status(),'同步待确认')
  await click(summary)
  assert.equal(status(),'同步待确认')
  h.offline(false)
  await h.poll()
  assert.equal(status(),'继续答题')
  assert.deepEqual(h.writes,[])
})

test('teacher code is inert in a shared card and its receipt, literal examples and stored options survive',async t=>{
  const stem='求 `len("a  b")`。\n~~~js\nconst s = `abc`;\n~~~\n    <i>`literal`</i>\n\\`not code\\`'
  const first={...card,stem,context:'调用 `len`。\n```js\nconst x = `raw`;\n```',options:['`3`','`4`','`5`']}
  const h=await room(t,'editing',false,first)
  const peer=h.peer()
  assert.equal(peer.querySelector('.peer-stem').textContent,stem.replace('`len("a  b")`','len("a  b")'))
  assert.equal(peer.querySelector('.question-body p code').textContent,'len')
  assert.ok(peer.querySelector('.question-body p').textContent.includes('`raw`'))
  assert.equal(peer.querySelector('.peer-stem i'),null)
  assert.equal(peer.querySelector('[data-peer-choice="1"] code').textContent,'4')
  h.other('queue')
  await h.poll()
  assert.deepEqual([...peer.querySelectorAll('li code')].map(c=>c.textContent),['3','4','5'])
  assert.deepEqual(h.read().card.options,first.options)
  assert.equal(h.read().card.stem,stem)
})

test('a folded question follows queue, withdrawal and claim without suggesting the learner can still answer',async t=>{
  const stem='只写这一个 `print` 的输出（注意字典保持键第一次插入的先后顺序）：'+'字'.repeat(64)+'🧊'
  const h=await room(t,'editing',false,{...card,stem})
  const summary=h.peer().querySelector('summary')
  await click(summary)
  function verify(state){
    assert.equal(h.peer().querySelector('summary'),summary)
    assert.ok(!h.peer().hasAttribute('open'))
    assert.equal(summary.querySelector('.peer-source').textContent,'Main')
    assert.equal(summary.querySelector('.peer-title code').textContent,'print')
    assert.equal(summary.querySelector('.peer-title').textContent,stem.replaceAll('`',''))
    assert.equal(summary.querySelector('.peer-status').textContent,state)
    assert.equal(summary.querySelectorAll('svg').length,1)
    assert.doesNotMatch(summary.textContent,/接着答| · |`/u)
    assert.equal(h.read().card.stem,stem)
  }
  verify('继续答题')
  for(const [op,state] of [['queue','等待交卷'],['cancel','继续答题'],['queue','等待交卷'],['claim','交卷中']]){
    h.other(op)
    await h.poll()
    verify(state)
  }
  await click(summary)
  assert.ok(!summary.querySelector('.peer-status,.peer-title'))
  assert.equal(h.peer().querySelector('.peer-stem code').textContent,'print')
  assert.equal(h.peer().querySelectorAll('[role=status]').length,1)
  assert.deepEqual(h.writes,[])
  assert.deepEqual(h.prompts,[])
})

for(const state of ['queued','sending'])test(state+' keeps the whole ungraded question read-only',async t=>{
  const h=await room(t,state)
  const peer=h.peer()
  for(const text of [card.stem,...card.options,answer.thinking,'0%'])assert.ok(peer.textContent.includes(text),text)
  assert.ok(!peer.querySelector('[data-mark]'))
  assert.ok([...peer.querySelectorAll('[data-peer-choice],textarea,input')].every(locked))
  assert.equal(!!button(peer,'撤回交卷'),state==='queued')
  assert.ok(!button(peer,'长时间未收到回执'))
  assert.equal(h.prompts.length,0)
})

test('confirmation locks the reviewed answer until the queue request completes',async t=>{
  const h=await room(t)
  await h.use('交卷到原课堂')
  const gate=h.hold(),submit=button(h.peer(),'确认交卷')
  await click(submit)
  await click(submit)
  const editable=[...h.peer().querySelectorAll('[data-peer-choice],textarea,input')].filter(el=>!locked(el))
  const first=h.peer().querySelector('[data-peer-choice="0"]')
  if(first)await key(first,'2')
  await act(async()=>gate.resolve())
  assert.deepEqual(h.writes,['queue'])
  assert.deepEqual(editable.map(el=>el.outerHTML),[])
  assert.deepEqual(h.read().value,answer)
  await h.use('撤回交卷')
  assert.deepEqual([...h.peer().querySelectorAll('[aria-checked=true]')].map(el=>el.getAttribute('aria-label')),['二','四'])
  assert.equal(h.peer().querySelector('textarea').defaultValue,answer.thinking)
})

test('double withdrawal sends one cancel and cannot release a winning classroom claim',async t=>{
  const h=await room(t,'queued')
  const gate=h.hold(),cancel=button(h.peer(),'撤回交卷')
  await click(cancel)
  await click(cancel)
  h.other('claim')
  await act(async()=>gate.resolve())
  assert.deepEqual(h.writes,['cancel'])
  assert.equal(h.read().state,'sending')
  assert.ok(!button(h.peer(),'撤回交卷'))
  assert.ok(!button(h.peer(),'长时间未收到回执'))
  assert.equal(h.prompts.length,0)
})

for(const paused of [false,true])test('a lost withdrawal is visible and retryable on the original card, paused='+paused,async t=>{
  const h=await room(t,'queued',paused)
  const gate=h.hold()
  await h.use('撤回交卷')
  await act(async()=>gate.reject(Error('offline')))
  await h.poll()
  assert.equal(h.read().state,'queued')
  assert.equal(h.peer().querySelector('.handoff-reason').textContent,'撤回未确认，仍可能交卷')
  assert.equal(button(h.peer(),'撤回交卷').disabled,false)
  await click(h.peer().querySelector('summary'))
  assert.ok(h.peer().querySelector('summary').textContent.includes('撤回未确认'))
  await click(h.peer().querySelector('summary'))
  await h.use('撤回交卷')
  assert.equal(h.read().state,'editing')
  assert.ok(!h.shadow.textContent?.includes('撤回未确认'))
  assert.deepEqual(h.writes,['cancel','cancel'])
  assert.deepEqual(h.read().value,answer)
  assert.equal(h.prompts.length,0)
})

for(const automatic of [false,true])test('closing a card clears confirmation, automatic='+automatic,async t=>{
  const h=await room(t)
  await h.use('交卷到原课堂')
  assert.ok(button(h.peer(),'确认交卷'))
  const toggle=()=>click(h.peer().querySelector('summary'))
  if(automatic){h.other('save',2);await h.poll()}else await toggle()
  assert.ok(!h.peer().hasAttribute('open'))
  if(automatic){h.retire(2);await h.poll()}else await toggle()
  assert.ok(h.peer().hasAttribute('open'))
  assert.ok(button(h.peer(),'交卷到原课堂'))
  assert.ok(!button(h.peer(),'确认交卷'))
  assert.deepEqual(h.writes,[])
})

function trackFocus(h){
  // LinkeDOM has no native focus tracking inside a shadow root.
  let active
  Object.defineProperty(h.shadow,'activeElement',{get:()=>active&&h.shadow.contains(active)?active:null})
  for(const summary of h.shadow.querySelectorAll('summary'))summary.focus=()=>{active=summary}
  return el=>{active=el}
}

test('queue and withdrawal return keyboard focus to the same summary',async t=>{
  const h=await room(t)
  const focus=trackFocus(h)
  await h.use('交卷到原课堂')
  for(const label of ['确认交卷','撤回交卷']){
    const control=button(h.peer(),label)
    focus(control)
    await click(control)
    assert.ok(h.shadow.activeElement===h.peer().querySelector('summary'),label)
  }
})

test('a late withdrawal reply keeps focus on the other card the learner moved to',async t=>{
  const h=await room(t,'queued')
  h.other('save',2)
  await h.poll()
  await click(h.peer().querySelector('summary'))
  const focus=trackFocus(h),gate=h.hold(),cancel=button(h.peer(),'撤回交卷')
  focus(cancel)
  await click(cancel)
  const second=h.peer(2).querySelector('summary')
  second.focus()
  await click(second)
  await act(async()=>gate.resolve())
  assert.equal(h.read().state,'editing')
  assert.ok(h.peer(2).hasAttribute('open'))
  assert.ok(h.shadow.activeElement===second)
})

test('a second card owns its withdrawal and keeps shortcut keys out of the host',async t=>{
  const h=await room(t)
  h.other('save',2);h.other('queue',2);await h.poll()
  const second=h.peer(2)
  await click(second.querySelector('summary'))
  const cancel=button(second,'撤回交卷')
  let escaped=false
  h.shadow.addEventListener('keydown',()=>{escaped=true})
  for(const k of ['2','ArrowDown','Enter'])await key(cancel,k)
  assert.equal(escaped,false)
  await click(cancel)
  assert.equal(h.read(2).state,'editing')
  assert.equal(h.read().state,'editing')
  assert.deepEqual(h.writes,['cancel'])
})

test('a paused classroom can see and withdraw a queue before its first claim',async t=>{
  const h=await room(t,'queued',true)
  await h.poll()
  const receipt=h.shadow.querySelector('.handoff-receipt')
  assert.equal(receipt.querySelector('strong').textContent,'A、C')
  assert.equal(receipt.querySelector('.handoff-confidence b').textContent,'0%')
  assert.ok(receipt.textContent.includes(answer.thinking))
  assert.ok(!h.shadow.querySelector('[data-testid="question-dock"]'))
  assert.ok(button(h.shadow,'撤回交卷'))
  assert.deepEqual(h.writes,[])
  await h.use('撤回交卷')
  await act(async()=>h.models.store.publish({routable:true}))
  await h.poll()
  assert.deepEqual(h.writes,['cancel'])
  assert.equal(h.read().state,'editing')
  assert.deepEqual(h.read().value,answer)
  assert.equal(h.prompts.length,0)
})

test('paused withdrawal displays the incoming version without acknowledging the older native input',async t=>{
  const h=await room(t,'editing',true)
  const ready=routable=>act(async()=>h.models.store.publish({routable}))
  await ready(true)
  await h.poll()
  await h.poll()
  const input=()=>h.shadow.querySelector('.quiz textarea')?.defaultValue
  assert.equal(input(),answer.thinking)
  await ready(false)
  const next={...answer,picks:[1],confidence:70,thinking:'另一份思路'}
  h.other('queue',1,next)
  await h.poll()
  const panel=()=>h.shadow.querySelector('.answer-exchange')
  assert.equal(panel().querySelector('.handoff-response strong').textContent,'B')
  assert.ok(panel().textContent.includes(next.thinking))
  assert.ok(panel().textContent.includes('70%'))
  assert.equal(input(),undefined)
  await h.use('撤回交卷')
  await h.poll()
  assert.equal(input(),answer.thinking)
  assert.doesNotMatch(panel().textContent,/草稿已同步|正在同步草稿|撤回交卷/u)
  assert.ok(panel().querySelector('.handoff-deferred').textContent.includes(next.thinking))
  assert.deepEqual(h.read().value,next)
  await ready(true)
  await h.poll()
  await h.poll()
  assert.equal(input(),next.thinking)
  assert.ok(panel().textContent.includes('草稿已同步'))
  assert.deepEqual(h.writes,['cancel'])
  assert.equal(h.prompts.length,0)
})

test('a paused classroom cannot withdraw or release an in-flight hand-in',async t=>{
  const h=await room(t,'sending',true)
  assert.equal(h.shadow.querySelector('.handoff-receipt strong').textContent,'A、C')
  assert.ok(!button(h.shadow,'撤回交卷'))
  assert.ok(!button(h.shadow,'长时间未收到回执'))
  assert.deepEqual(h.writes,[])
  assert.equal(h.read().state,'sending')
})
