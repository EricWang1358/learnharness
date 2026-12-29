import assert from 'node:assert/strict'
import test from 'node:test'
import {draftCard,openDraft} from '../src/draft.js'
import {actionText} from '../src/lesson.js'
import {installAnswer,markSynced,matchesAnswer,pluginAnswer,pluginAnswerLifetime,reconcileSynced,sharedAnswer} from '../src/plugin-answer-drafts.js'
import {answerLink} from '../src/answer-link.js'

const scope=JSON.stringify(['ws','C:/synthetic','session'])
const key=JSON.stringify(['lh-draft-v1',...JSON.parse(scope),7])
const quiz={id:7,kind:'随堂题',stem:'选出偶数',multiple:true,choices:[
  {letter:'A',text:'四'},{letter:'B',text:'五'},{letter:'C',text:'六'},
]}
const answer={text:'',thinking:'先除以二',confidence:70,picks:[2,0],dontKnow:false,followup:'还有其他方法吗？'}
const local={thought:answer.thinking,confidence:70,picks:['C','A'],dontKnow:false,question:answer.followup}

function profile(t){
  const prior=Object.getOwnPropertyDescriptor(globalThis,'window')
  const data=new Map()
  const store={getItem:k=>data.get(k)??null,setItem:(k,s)=>data.set(k,s),removeItem:k=>data.delete(k)}
  Object.defineProperty(globalThis,'window',{configurable:true,value:{localStorage:store}})
  t.after(()=>prior?Object.defineProperty(globalThis,'window',prior):Reflect.deleteProperty(globalThis,'window'))
  return {data,store,slot:()=>openDraft(key),read:()=>JSON.parse(store.getItem(key))}
}

test('the plugin bridge transfers every answer field without copying unrelated legacy data',t=>{
  const {data,slot}=profile(t)
  const bytes=JSON.stringify({...local,card:draftCard(quiz),revision:'old',extra:'private'})
  data.set(key,bytes)
  const draft=slot()
  const ticket=draft.getSnapshot()
  assert.deepEqual(sharedAnswer(quiz,ticket),answer)
  assert.deepEqual(pluginAnswer(quiz,answer),local)
  assert.equal(installAnswer(quiz,draft,ticket,answer),true)
  markSynced(scope,quiz,draft,answer)
  assert.equal(data.get(key),bytes)
  assert(![...data.entries()].some(([k,v])=>k!==key && (v.includes('private')||v.includes(local.thought))))
  const reordered={...quiz,choices:[...quiz.choices].reverse()}
  assert.equal(sharedAnswer(reordered,ticket),undefined)
  assert.equal(matchesAnswer(reordered,ticket,answer),false)
  for(const other of [local,{...local,card:draftCard(quiz),confidence:34},
    {...local,card:draftCard(quiz),picks:['A','A']},{...local,card:draftCard(quiz),picks:['D']}]) {
    data.set(key,JSON.stringify(other))
    assert.equal(sharedAnswer(quiz,slot().getSnapshot()),undefined)
  }
})

test('reject mismatched fields, ambiguous choices and out-of-range confidence',()=>{
  for(const changed of [{text:'not a choice'},{confidence:71},{picks:[-1]},{picks:[3]},{picks:[1,1]},
    {picks:[0],dontKnow:true},{picks:['2']},{picks:[1.5]},{thinking:null},{followup:[]}]){
    assert.equal(pluginAnswer(quiz,{...answer,...changed}),undefined)
  }
  assert.equal(pluginAnswer({...quiz,multiple:false},answer),undefined)
})

for(const mode of ['first edit','changed options','workspace removed','external edit','local conflict','timeout']){
  test('a departing writer checks the exact card, owner and v1 revision before its first save: '+mode,async t=>{
    const {data,slot}=profile(t)
    const draft=slot(),writers=new Map(),binding=draftCard(quiz),calls=[]
    const started=Promise.withResolvers(),gate=Promise.withResolvers()
    if(mode==='timeout')t.mock.timers.enable({apis:['setTimeout']})
    const ws={workspaceId:'ws',path:'C:/synthetic',sessionIds:['session']}
    const own={id:'a'.repeat(64),rev:null,state:'empty',channel:'plugin',card:{stem:quiz.stem,
      options:quiz.choices.map(c=>c.text),multi:true,confidence:true,canSkip:true}}
    if(mode==='changed options')own.card.options.reverse()
    const ctx={sessions:{},workspaces:{list:{getSnapshot:()=>({phase:'ready',state:'idle',items:[ws]})}},
      connection:{isLoopback:true,rpc:{async call(api,endpoint,payload,signal){
        const {command}=payload
        calls.push({api,endpoint,payload,signal})
        if(command.op==='list'){
          if(mode==='timeout'){started.resolve();await gate.promise}
          if(mode==='external edit')data.set(key,JSON.stringify({thought:'更新后的草稿'}))
          return {ok:true,value:{own,items:[]}}
        }
        return {ok:true,value:{ok:true,row:{...own,rev:'saved',state:'editing',value:command.value}}}
      }}}}
    const lifetime=pluginAnswerLifetime(writers,ctx,scope,'DSHLearn/甲',binding,draft,()=>true)
    const link=answerLink(()=>assert.fail('detached UI updated'))
    let settlement
    const prepare=link.prepareClose
    link.prepareClose=()=>settlement=prepare()
    link.start({scope,value:undefined})
    lifetime.enter(link)
    draft.edit(local,binding)
    if(mode==='workspace removed')ws.sessionIds=[]
    if(mode==='local conflict'){
      slot().edit({thought:'另一窗口'},binding)
      draft.edit({thought:'本地更新'},binding)
    }
    const source=data.get(key)
    assert.equal(lifetime.leave(link),mode!=='local conflict')
    if(mode==='timeout'){
      await started.promise
      assert.equal(writers.size,1)
      t.mock.timers.tick(30000)
      assert.equal(writers.size,0)
      assert.ok(calls[0].signal.aborted)
      gate.resolve()
    }
    assert.equal(await settlement,mode==='local conflict'?undefined:mode==='first edit')
    assert.equal(writers.size,0)
    const expected=mode==='first edit'?['list','save']:['external edit','changed options','timeout'].includes(mode)?['list']:[]
    assert.deepEqual(calls.map(c=>c.payload.command.op),expected)
    assert.equal(data.has('lh.answer.synced.'+scope),mode==='first edit')
    if(mode==='first edit'){
      const {api,endpoint,payload,signal}=calls.at(-1)
      assert.equal(api,'/api')
      assert.equal(endpoint,'learnharness/sync')
      assert.ok(!signal.aborted)
      assert.deepEqual(payload,{workspaceId:ws.workspaceId,workspacePath:ws.path,action:'answer-drafts',
        sessionId:'session',native:binding,directory:'DSHLearn/甲',command:{op:'save',original:true,id:own.id,base:null,value:answer}})
    }
    assert.equal(data.get(key),mode==='external edit'?JSON.stringify({thought:'更新后的草稿'}):source)
  })
}

test('a remote free response survives reopening and never overwrites an interleaving local edit',t=>{
  const {read,slot}=profile(t)
  const card={...quiz,stem:'写出计算方法',multiple:false,choices:[]}
  const response={...answer,picks:[],text:'先拆成两组',thinking:''}
  const draft=slot()
  assert.equal(sharedAnswer(card,draft.getSnapshot()),undefined)
  assert.equal(installAnswer(card,draft,draft.getSnapshot(),response),true)
  assert.deepEqual(sharedAnswer(card,slot().getSnapshot()),response)
  const before=draft.getSnapshot()
  const sibling=slot()
  sibling.edit({thought:'改用另一种方法'})
  assert.equal(installAnswer(card,draft,before,{...response,text:'网络延迟送达'}),false)
  assert.equal(read().thought,'改用另一种方法')
  assert.ok(draft.getSnapshot().other)
  assert.equal(sharedAnswer(card,draft.getSnapshot()),undefined)
  assert.equal(installAnswer(card,draft,before,undefined),false)
  assert.equal(read().thought,'改用另一种方法')
})

test('a peer receipt on reopen retires a previously synced revision and preserves an unsent follow-up',t=>{
  const {slot,read}=profile(t)
  const draft=slot()
  draft.edit(local,draftCard(quiz))
  markSynced(scope,quiz,draft,answer)
  const receipt={...quiz,answer:actionText('作答',quiz,{...local,picks:['A']})}
  reconcileSynced(scope,[],new Map())
  reconcileSynced(scope,[receipt],new Map(),7)
  reconcileSynced(scope,[{...receipt,stem:'替换题'}],new Map())
  reconcileSynced(scope,[{...receipt,answer:'普通会话'}],new Map())
  assert.equal(read().thought,local.thought)
  reconcileSynced(scope,[receipt],new Map())
  assert.equal(read().thought,'')
  assert.deepEqual(read().picks,[])
  assert.equal(read().question,local.question)
  const retained=read()
  reconcileSynced(scope,[receipt],new Map())
  assert.deepEqual(read(),retained)
})

test('a receipt never erases an unacknowledged local revision, even after an undo',t=>{
  const {slot,read}=profile(t)
  const draft=slot()
  draft.edit(local,draftCard(quiz))
  markSynced(scope,quiz,draft,answer)
  const later=slot()
  later.edit({thought:'另一个答案'})
  later.edit(local)
  const retained=read()
  reconcileSynced(scope,[{...quiz,answer:actionText('作答',quiz,local)}],new Map())
  assert.deepEqual(read(),retained)
})

test('a clean multi-select can be retired by an acknowledged skip even with no remaining native pending card',t=>{
  const {slot,read}=profile(t)
  const draft=slot()
  draft.edit({...local,question:''},draftCard(quiz))
  markSynced(scope,quiz,draft,{...answer,followup:''})
  reconcileSynced(scope,[{...quiz,answer:actionText('跳过',quiz)}],new Map())
  assert.equal(read(),null)
})
