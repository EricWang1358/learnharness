import assert from 'node:assert/strict'
import test from 'node:test'
import {initialRequest,messages} from '../src/lesson.js'

const text=value=>({type:'text',text:value})
const opening='/learnharness 续学\n课程名："数学"\n课程目录："DSHLearn/数学"\n本次主题："数列"'
const user=content=>({type:'user/message',seq:0,time:200,data:{source:{kind:'user'},content}})
const teacher=content=>({type:'assistant/message',seq:1,time:201,data:{message:{content}}})
const rows=content=>messages([{event:user([text(opening)])},{event:teacher(content)}]).rows

test('A single native text block keeps its trimming, indentation and turn owner',()=>{
  const line=' \r\n    ### 批改 · 正确\r\n'
  const single=rows([text(line)])
  const multiple=rows([null,text(line),{type:'thinking',thinking:'hidden'}])
  assert.deepEqual(single,multiple)
  assert.deepEqual(single[1],{id:1,who:'teacher',time:201,text:'### 批改 · 正确',
    interrupted:false,replyTo:0,indented:true})
  assert.deepEqual(initialRequest([user([text('  '+opening+'\n')])]),initialRequest([user(opening)]))
  for(const block of [{type:'text',text:42},{type:'image',text:'hidden'},null,undefined,text(' \n ')])
    assert.equal(rows([block]).length,1)
})

test('Tool preambles still require a final text block and keep final offsets after trimming',()=>{
  const tool={type:'tool-call',input:{private:'never visible'}}
  const grade='### 批改 · 正确'
  const continuation=rows([text(grade),tool])[1]
  assert.equal(continuation.continues,true)
  assert.equal(continuation.gradeStart,undefined)
  const final=rows([text('提示'),tool,text('    '+grade+'  ')])[1]
  assert.equal(final.text,'提示\n    '+grade)
  assert.equal(final.text.slice(final.gradeStart),grade)
  assert.equal(final.indented,true)
  assert.equal(final.continues,undefined)
})
