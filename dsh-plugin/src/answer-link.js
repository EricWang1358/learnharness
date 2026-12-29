// The renderer serializes requests, the workspace store serializes writers.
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
  let config,active=false,tail=Promise.resolve(),reading=false
  let own,waiting,conflict=false,failed=false,items=[],claiming,ack,installing
  function update(){
    if(active)notify({own:waiting??own,conflict,failed,items})
  }
  function serial(fn){
    const task=tail.then(async()=>{
      if(!active)return false
      try{return await fn()}
      catch{failed=true;update();return false}
    })
    tail=task.then(()=>{},()=>{})
    return task
  }
  async function remember(row){
    if(!active||!row?.value||row.rev===ack||!sameAnswer(config.value,row.value))return
    ack=row.rev
    config.onSynced?.(row.value,row.rev)
    try{
      const hash=await fingerprint(row.value)
      if(active&&ack===row.rev)window.localStorage.setItem(key(config.scope,row.id),hash)
    }catch{ /* A missing marker results in explicit review, never overwrite. */ }
  }
  async function reconcile(row){
    if(!active||!row)return
    waiting=undefined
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
    const clean=!local||sameAnswer(row.value,local)||sameAnswer(prior?.value,local)&&!conflict||
      !prior&&await known(config.scope,row,local)
    if(!active)return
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
    }else if(!clean && (conflict||!prior||prior.rev!==row.rev||!writable(row))){
      conflict=true
    }else if(clean && config.paused){
      // Show an incoming hand-in, including the option to withdraw, without
      // treating its value as the base of an editor that cannot adopt it yet.
      if(!writable(row))waiting=row
      own=prior
    }
    update()
  }
  const call=async command=>{
    const result=await config.rpc(command)
    if(!result || typeof result!=='object')throw Error('草稿尚未同步')
    failed=false
    return result
  }
  async function write(op,row,value){
    const owner=config.rpc
    const result=await call({op,id:row.id,base:row.rev,value})
    if(result.row?.id!==row.id)throw Error('草稿已变更')
    if(result.ok && op==='claim'){
      const {id,rev:base}=result.row
      claiming={row:result.row,undo:()=>owner({op:'release',id,base})}
    }
    if(!active){
      if(op==='claim'&&result.ok)await release()
      return false
    }
    if(result.ok && op!=='release'){
      own=result.row
      conflict=false
      await remember(own)
      update()
    }else await reconcile(result.row)
    return !!result.ok
  }
  async function save(){
    if(!active||config.reviewLocal||waiting||!own||!writable(own)||conflict||installing)return false
    const value=config.value
    if(!value||sameAnswer(value,own.value)){await remember(own);return true}
    return write('save',own,value)
  }
  async function release(){
    const ticket=claiming
    if(!ticket)return
    claiming=undefined
    // A local navigation can detach this link before a definitive refusal.
    // Release only the exact winning revision through its original scope.
    try{
      const result=await ticket.undo()
      if(active&&own?.rev===ticket.row.rev)await reconcile(result.row)
    }catch{failed=true;update()}
  }
  async function load(allowQueue=true){
    const result=await call({op:'list'})
    if(!active)return
    if(!Array.isArray(result.items))throw Error('草稿格式错误')
    items=result.items
    await reconcile(result.own)
    update()
    if(!active||config.reviewLocal||waiting||!own||conflict||installing)return
    if(own.state==='queued' && allowQueue && !config.paused && !config.privateInput && sameAnswer(config.value,own.value)){
      const value=own.value
      if(!await write('claim',own,value))return
      if(!active||config.reviewLocal||config.paused||config.privateInput||!sameAnswer(config.value,value)){
        await release()
        return
      }
      // The native submission path rechecks the occurrence and the exact
      // form after its own preflight. An ambiguous result must stay claimed.
      if(await config.submit(value)===false)await release()
    }else if(writable(own))await save()
  }
  function refresh(){
    if(reading)return
    reading=true
    return serial(()=>load()).finally(()=>{reading=false})
  }
  return {
    start(next){
      active=true
      if(installing&&sameAnswer(next.value,installing.value))installing=undefined
      config=next
    },
    stop(){active=false},
    refresh,release,
    flush(){return serial(()=>own?save():load())},
    claim(value){
      if(!active)return Promise.resolve(false)
      const submitted=value??config.value??blankAnswer()
      return serial(async()=>{
        if(!own)await load(false)
        if(!active||waiting||!own||conflict||installing||!writable(own))return false
        if(config.reviewLocal&&own.state!=='empty')return false
        if(!sameAnswer(config.value??blankAnswer(),submitted))return false
        if(!await write('claim',own,submitted))return false
        if(!active){await release();return false}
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
            const result=await call({op:'save',id:row.id,base:row.rev,value:row.value,edited:true})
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
      return serial(async()=>{
        const result=await call({op,id:row.id,base:row.rev,value,...(op==='save'&&{edited:true})})
        if(result.row?.id!==row.id)throw Error('草稿已变更')
        if(active){
          if((waiting??own)?.id===row.id)await reconcile(result.row)
          else items=items.map(item=>item.id===row.id?result.row:item)
          update()
        }
        return result
      })
    },
    recover(row){
      return serial(async()=>{if(row.state==='sending'&&row.rev===own?.rev)await write('release',row)})
    }
  }
}
