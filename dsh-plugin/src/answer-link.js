// The renderer serializes receipts, the workspace store serializes writers.
// Remember only a digest of an acknowledged local edit across restarts. A
// differing v1 answer with no proof of ownership always requires a choice.
export const blankAnswer=()=>({text:'',thinking:'',picks:[],dontKnow:false,confidence:50,followup:''})
const body=v=>v?JSON.stringify([v.text,v.thinking,v.picks,v.dontKnow,v.confidence,v.followup]):''
export const sameAnswer=(a,b)=>body(a)===body(b)
// A copied course may have identical source and exercise ids in two
// workspaces. An old unscoped marker cannot authorize a replacement.
const key=(scope,id)=>'lh.answer.ack.'+JSON.stringify([scope,id])
async function fingerprint(value){
  const bytes=new TextEncoder().encode(body(value))
  const hash=await globalThis.crypto.subtle.digest('SHA-256',bytes)
  return Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('')
}
async function known(scope,row,value){
  try{return window.localStorage.getItem(key(scope,row.id))===await fingerprint(value)}
  catch{return false}
}
function writable(row){return row.state==='empty'||row.state==='editing'}

export function answerLink(notify){
  let config,active=false,tail=Promise.resolve(),reading=false,skipPoll,closing=0,failures=0,visit=0
  let own,pending,conflict=false,failed=false,items=[],claiming,ack,installing,accepts,nextSave,composition
  const actions=new Set(),withdrawals=new Map()
  function update(){
    if(!active)return
    const shown=pending??own
    // A missing cancellation receipt cannot authorize this window to send
    // the same revision on reconnect. A different revision belongs to a
    // separate decision, including a fresh queue of the very same answer.
    for(const [id,rev] of withdrawals){
      const row=shown?.id===id?shown:items.find(item=>item.id===id)
      if(row?.state!=='queued'||row.rev!==rev)withdrawals.delete(id)
    }
    notify?.({own:shown,pending,conflict,failed,items,withdrawFailedIds:[...withdrawals.keys()]})
  }
  function serial(fn,dispatched=false){
    const task=tail.then(async()=>{
      if(!active&&!dispatched)return false
      try{return await fn()}
      catch{failures++;failed=true;update();return false}
    })
    tail=task.then(()=>{},()=>{})
    return task
  }
  async function remember(row){
    if(!active||!row?.value||!sameAnswer(config.value,row.value))return
    if(row.rev===ack){
      // Undo within the debounce interval still created a new local ticket.
      // Acknowledge it without advancing the shared revision or hashing again.
      if(config.lifetime?.dirty)config.onSynced?.(row.value,row.rev)
      return
    }
    ack=row.rev
    config.onSynced?.(row.value,row.rev)
    try{
      const hash=await fingerprint(row.value)
      if(active&&ack===row.rev)window.localStorage.setItem(key(config.scope,row.id),hash)
    }catch{ /* A missing marker results in explicit review, never overwrite. */ }
  }
  async function reconcile(row){
    if(!active||!row)return
    if(accepts&&!accepts(row))throw Error('原题已变更')
    pending=undefined
    // A v1 draft under review has no trusted mapping to this card. Still
    // expose the shared revision and allow withdrawal of a queued hand-in.
    // Do not adopt, acknowledge or publish either version until re-bound.
    if(config.reviewLocal){
      own=row
      conflict=row.state!=='empty'
      installing=undefined
      update()
      return
    }
    const prior=own
    const local=config.value
    // An interrupted local edit can resume only from the exact revision
    // it was typed against. A changed revision (even A → B → A) needs review.
    const base=!prior&&local&&config.lifetime?.pendingBase?.(local)
    const resume=base&&row.state==='editing'&&row.rev&&base.id===row.id&&base.rev===row.rev
    const clean=!local||sameAnswer(row.value,local)||sameAnswer(prior?.value,local)&&!conflict||
      !prior&&!base&&await known(config.scope,row,local)
    if(!active||composition&&!config.parked)return
    if(config.reviewLocal||!sameAnswer(local,config.value))return reconcile(row)
    own=row
    if(row.state==='closed'){
      if(local&&clean)config.replace(undefined)
      try{window.localStorage.removeItem(key(config.scope,row.id))}catch{}
      conflict=!!local&&!clean
    }else if(row.state==='empty'||sameAnswer(local,row.value)){
      conflict=false
      // A synchronous host can rebind inside replace(), before installing
      // is assigned. The next matching read also acknowledges that render.
      if(installing&&sameAnswer(local,installing.value))installing=undefined
      await remember(row)
    }else if(clean && !config.paused){
      conflict=config.replace(row.value)===false
      if(!conflict){ack=undefined;installing=row}
    }else if(!clean && !resume && (conflict||!prior||prior.rev!==row.rev||!writable(row))){
      conflict=true
    }else if(clean && config.paused){
      // A paused form still belongs to its previous revision. Display the
      // incoming value separately, including after a queue is withdrawn.
      pending=row
      own=prior
    }
    update()
  }
  const request=async command=>{
    const result=await config.rpc(command)
    if(!result || typeof result!=='object')throw Error('草稿尚未同步')
    return result
  }
  const call=async command=>{
    const result=await request(command)
    failed=false
    return result
  }
  async function write(op,row,value){
    const owner=config.rpc
    const result=await call({op,id:row.id,base:row.rev,value,...(op==='save'&&{original:true})})
    if(result.row?.id!==row.id)throw Error('草稿已变更')
    if(result.ok && op==='claim'){
      const {id,rev:base}=result.row
      claiming={row:result.row,undo:unsent=>owner({op:'release',id,base,
        ...(unsent===true && row.state==='queued' && {requeue:true})})}
    }
    if(!active){
      if(op==='claim'&&result.ok)await release(true)
      return false
    }
    if(result.ok && op!=='release'){
      own=result.row
      conflict=false
      if(op==='save'&&own.state==='editing'&&own.rev&&sameAnswer(own.value,value)&&!sameAnswer(value,config.value))
        config.lifetime?.advance?.(row,own)
      await remember(own)
      update()
    }else await reconcile(result.row)
    return !!result.ok
  }
  async function save(){
    if(!active||config.reviewLocal||pending||!own||!writable(own)||conflict||installing)return false
    if(accepts&&!accepts(own))throw Error('原题已变更')
    const value=config.value
    if(!value||sameAnswer(value,own.value)){await remember(own);return true}
    return write('save',own,value)
  }
  function editBase(){
    if(active&&!config.parked&&!config.reviewLocal&&!conflict&&!pending&&!installing&&own&&writable(own))
      return {id:own.id,rev:own.rev}
  }
  async function release(unsent=false){
    const ticket=claiming
    if(!ticket)return
    claiming=undefined
    // A local navigation can detach this link before a definitive refusal.
    // Release only the exact winning revision through its original scope.
    try{
      const result=await ticket.undo(unsent)
      if(active&&own?.rev===ticket.row.rev)await reconcile(result.row)
    }catch{failed=true;update()}
  }
  async function load(allowQueue=true){
    // An explicit click can supersede a background read. Do not wait for
    // stale I/O or apply its result after the user's revision has changed.
    const opened=visit
    if(allowQueue&&(actions.size||closing||config.parked||composition))return
    let result
    if(allowQueue){
      const skipped=new Promise(resolve=>{skipPoll=resolve})
      try{result=await Promise.race([request({op:'list'}),skipped])}
      finally{skipPoll=undefined}
    }else result=await request({op:'list'})
    if(!active||!result||opened!==visit||allowQueue&&composition)return
    if(!Array.isArray(result.items))throw Error('草稿格式错误')
    failed=false
    items=config.parked?[]:result.items
    await reconcile(result.own)
    update()
    if(!active||opened!==visit||(allowQueue&&(closing||composition))||config.reviewLocal||pending||!own||conflict||installing||
      actions.has(own.id)||withdrawals.has(own.id))return
    if(own.state==='queued' && allowQueue && !closing && !config.paused && !config.privateInput && sameAnswer(config.value,own.value)){
      const value=own.value
      if(!await write('claim',own,value))return
      if(!active||opened!==visit||closing||composition||config.reviewLocal||config.paused||config.privateInput||!sameAnswer(config.value,value)){
        await release(true)
        return
      }
      // The native submission path rechecks the occurrence and the exact
      // form after its own preflight. An ambiguous result must stay claimed.
      if(await config.submit(value)===false)await release()
    }else if(writable(own))await save()
  }
  function refresh(){
    if(reading||closing)return
    reading=true
    return serial(()=>load()).finally(()=>{reading=false})
  }
  return {
    start(next,listener){
      if(listener)notify=listener
      // Keep the writer's card check across a rapid return. An outstanding
      // list cannot turn a rewritten occurrence into a new, writable target.
      accepts??=next.lifetime?.accepts
      active=true
      if(installing&&sameAnswer(next.value,installing.value))installing=undefined
      config=next
    },
    // Finish a departing native edit on this same serial writer. A dispatched
    // save may still supply the base revision for the final keystrokes. Drop
    // UI callbacks and invalidate pending submit/claim work, even on A→B→A.
    park(value,rpc,validate,onSynced){
      if(!active||!value||config.reviewLocal)return false
      nextSave=undefined
      visit++
      skipPoll?.()
      notify=undefined
      items=[]
      accepts??=validate
      config={scope:config.scope,parked:true,paused:true,privateInput:true,
        value,rpc,onSynced,lifetime:{advance:config.lifetime?.advance},replace:()=>false}
      return true
    },
    stop(){active=false;visit++;nextSave=undefined;skipPoll?.()},
    refresh,editBase,release:()=>release(),
    holdInput(){
      const ticket=composition={}
      skipPoll?.()
      return ()=>{if(composition===ticket)composition=undefined}
    },
    saveLatest(){
      if(closing||nextSave||!editBase()||!config.value)return false
      skipPoll?.()
      // One dispatched save, at most one pending. Read the latest value at
      // dispatch, including an undo to the previous acknowledged value.
      const ticket=nextSave={}
      void serial(()=>{
        if(nextSave!==ticket)return
        nextSave=undefined
        return save()
      })
      return true
    },
    flush(){return closing?Promise.resolve(false):serial(()=>own?save():load())},
    // Closing is a save barrier, never a request to take a queued exam.
    // Wait for any dispatched write and recheck the exact visible version.
    prepareClose(){
      const snapshot=body(config?.value)
      const opened=visit
      const priorFailures=failures
      closing++
      skipPoll?.()
      return serial(async()=>{
        const current=()=>active&&opened===visit&&body(config.value)===snapshot&&!config.reviewLocal&&!conflict&&
          (!own||!accepts||accepts(own))
        // A failed in-flight write vetoes this close. Only a new close can retry.
        if(!current()||failures!==priorFailures)return false
        if(!snapshot)return true
        if(!own||failed)await load(false)
        else if(!pending&&writable(own)&&!sameAnswer(own.value,config.value))await save()
        if(!current()||pending||installing)return false
        if(own?.rev&&own.state!=='closed'&&sameAnswer(own.value,config.value)){
          if(config.parked)config.onSynced?.(own.value,own.rev)
          return true
        }
        // An absent or incomplete acknowledgement must surface the retry UI.
        failed=true
        update()
        return false
      }).finally(()=>{closing--})
    },
    claim(value){
      if(!active||config.parked)return Promise.resolve(false)
      nextSave=undefined
      const opened=visit
      const submitted=value??config.value??blankAnswer()
      return serial(async()=>{
        if(!own)await load(false)
        if(!active||opened!==visit||pending||!own||conflict||installing||!writable(own))return false
        if(config.reviewLocal&&own.state!=='empty')return false
        if(!sameAnswer(config.value??blankAnswer(),submitted))return false
        if(!await write('claim',own,submitted))return false
        if(!active||opened!==visit){await release();return false}
        return true
      })
    },
    resolve(row,local){
      return serial(async()=>{
        if(config.reviewLocal||own?.rev!==row.rev||!conflict)return
        if(local){
          if(writable(row)&&config.value)await write('save',row,config.value)
        }else if(row.state!=='closed'){
          if(row.state==='editing'){
            // Explicitly accepting the displayed shared version must also
            // fence a delayed save from a previous instance of this card.
            const before=config.value
            const result=await call({op:'save',id:row.id,base:row.rev,value:row.value,edited:true,original:true})
            if(!active||result.row?.id!==row.id)return
            if(!result.ok||config.reviewLocal||!sameAnswer(before,config.value)||!sameAnswer(row.value,result.row.value))
              return reconcile(result.row)
            own=row=result.row
          }
          if(config.replace(row.value)!==false){
            installing=row
            conflict=false
          }
          update()
        }
      })
    },
    async saveOnLeave(row,op,value){
      // A closing editor cannot wait for the poll queue. The original
      // scope and revision still gate this edit at the workspace store.
      if(op==='save'&&row.state==='editing')
        return config.rpc({op:'save',id:row.id,base:row.rev,value,edited:true})
    },
    change(row,op,value){
      const command={op,id:row.id,base:row.rev,value,...(op==='save'&&{edited:true})}
      const apply=async result=>{
        if(result?.row?.id!==row.id){
          if(op!=='cancel')throw Error('草稿已变更')
          withdrawals.set(row.id,row.rev)
          update()
          return false
        }
        failed=false
        if(active){
          if((pending??own)?.id===row.id)await reconcile(result.row)
          else items=items.map(item=>item.id===row.id?result.row:item)
          update()
        }
        return result
      }
      if(op!=='queue'&&op!=='cancel')return serial(async()=>apply(await request(command)))
      if(!active||actions.has(row.id))return Promise.resolve(false)
      // Send immediately through the clicked classroom. Even if it closes,
      // its edit buffer needs the actual CAS receipt before a detached save.
      actions.add(row.id)
      skipPoll?.()
      const receipt=request(command).catch(()=>undefined)
      return serial(async()=>apply(await receipt),true).finally(()=>actions.delete(row.id))
    },
    recover(row){
      return serial(async()=>{if(row.state==='sending'&&row.rev===own?.rev)await write('release',row)})
    }
  }
}
