import assert from 'node:assert/strict'
import test from 'node:test'
import {draftCard,openDraft} from '../src/draft.js'
import {actionText} from '../src/lesson.js'
import {installAnswer,markSynced,matchesAnswer,pluginAnswer,reconcileSynced,sharedAnswer} from '../src/plugin-answer-drafts.js'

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
