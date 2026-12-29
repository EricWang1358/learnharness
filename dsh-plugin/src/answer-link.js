// The renderer serializes requests, the workspace store serializes writers.
// Remember only a digest of an acknowledged local edit across restarts. A
// differing v1 answer with no proof of ownership always requires a choice.
export const blankAnswer=()=>({text:'',thinking:'',picks:[],dontKnow:false,confidence:50,followup:''})
const body=v=>v?JSON.stringify([v.text,v.thinking,v.picks,v.dontKnow,v.confidence,v.followup]):''
export const sameAnswer=(a,b)=>body(a)===body(b)
const key=id=>'lh.answer.ack.'+id
async function fingerprint(value){
  const bytes=new TextEncoder().encode(body(value))
  const hash=await globalThis.crypto.subtle.digest('SHA-256',bytes)
  return Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('')
}
async function known(row,value){
  try{return window.localStorage.getItem(key(row.id))===await fingerprint(value)}
  catch{return false}
}
function writable(row){return row.state==='empty'||row.state==='editing'}

export function answerLink(notify){
  let config,active=false,tail=Promise.resolve(),reading=false
  let own,conflict=false,failed=false,items=[],claiming,ack,installing
  function update(){
    if(active)notify({own,conflict,failed,items})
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
      if(active&&ack===row.rev)window.localStorage.setItem(key(row.id),hash)
    }catch{ /* A missing marker results in explicit review, never overwrite. */ }
  }
  async function reconcile(row){
    if(!active||!row)return
    const prior=own
    const local=config.value
    const clean=!local||sameAnswer(row.value,local)||sameAnswer(prior?.value,local)&&!conflict||
      !prior&&await known(row,local)
    if(!active)return
    if(!sameAnswer(local,config.value))return reconcile(row)
    own=row
    if(row.state==='closed'){
      if(local&&clean)config.replace(undefined)
      try{window.localStorage.removeItem(key(row.id))}catch{}
      conflict=!!local&&!clean
    }else if(row.state==='empty'||sameAnswer(local,row.value)){
      conflict=false
      await remember(row)
    }else if(clean && !config.paused){
      conflict=config.replace(row.value)===false
      if(!conflict){ack=undefined;installing=row}
    }else if(!clean && (conflict||!prior||prior.rev!==row.rev)){
      conflict=true
    }else if(clean && config.paused){
      // Don't lose the base of a paused editor before it can adopt the peer.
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
    if(result.ok){
      own=result.row
      conflict=false
      await remember(own)
      update()
    }else await reconcile(result.row)
    return !!result.ok
  }
  async function save(){
    if(!active||!own||!writable(own)||conflict||installing)return false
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
    if(!active||!own||conflict||installing)return
    if(own.state==='queued' && allowQueue && !config.paused && !config.privateInput && sameAnswer(config.value,own.value)){
      const value=own.value
      if(!await write('claim',own,value))return
      if(!active||config.paused||config.privateInput||!sameAnswer(config.value,value)){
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
        if(!active||!own||conflict||installing||!writable(own))return false
        if(!sameAnswer(config.value??blankAnswer(),submitted))return false
        if(!await write('claim',own,submitted))return false
        if(!active){await release();return false}
        return true
      })
    },
    resolve(row,local){
      return serial(async()=>{
        if(own?.rev!==row.rev||!conflict)return
        if(local){
          if(writable(row)&&config.value)await write('save',row,config.value)
        }else if(row.state!=='closed'&&config.replace(row.value)!==false){
          installing=row
          conflict=false
          update()
        }
      })
    },
    change(row,op,value){
      return serial(async()=>{
        const result=await call({op,id:row.id,base:row.rev,value})
        if(result.row?.id!==row.id)throw Error('草稿已变更')
        if(active){
          if(own?.id===row.id)await reconcile(result.row)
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
