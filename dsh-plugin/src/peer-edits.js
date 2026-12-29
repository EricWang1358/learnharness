import {sameAnswer} from './answer-link.js'
import {draftValue} from './answer-limits.js'

// The shared row id binds the source, occurrence and full visible card.
// Persist only unacknowledged input and a readable selection. A stored
// preview has no authority to create a new row or trigger a hand-in.
export function peerEdits(scope,preview){
  const prefix='lh.answer.pending.'+scope+'.'
  const key=id=>prefix+id
  const listeners=new Set(),seen=new Set(),inFlight=new Map()
  let edits=new Map(),visible=new Map(),lookedForOrphans=false
  function publish(id,next){
    edits=new Map(edits)
    if(next)edits.set(id,next)
    else edits.delete(id)
    for(const fn of listeners)fn()
  }
  function set(id,next){
    const before=edits.get(id)
    if(!before&&!next)return
    let raw=before?.raw??null
    let stored=false
    try{
      const storage=window.localStorage
      // A late response must not delete or replace another window's edit.
      if(storage.getItem(key(id))===raw){
        if(next){
          const body=JSON.stringify({base:next.base,value:next.value,choice:!!next.card.options.length,
            labels:next.value.picks.map(i=>next.card.options[i])})
          storage.setItem(key(id),body)
          raw=body
          stored=true
        }else storage.removeItem(key(id))
      }
    }catch{ /* Leave a visible warning and keep the in-memory copy. */ }
    publish(id,next&&{...next,raw,stored})
  }
  function restore({id,card,channel}){
    try{
      const raw=window.localStorage.getItem(key(id))
      if(!raw)return
      const saved=JSON.parse(raw)
      const value=draftValue(saved?.value,card,channel)
      if(value&&typeof saved.base==='string'&&saved.base&&saved.base.length<=128)
        publish(id,{base:saved.base,value,card,raw,stored:true})
    }catch{ /* Unknown or unreadable input is never sent or removed. */ }
  }
  // Only once per course. A disconnected editor may have closed before
  // another classroom finished the question. Never post these remnants.
  function readOrphans(){
    try{
      const storage=window.localStorage
      for(let i=0;i<storage.length;i++){
        const name=storage.key(i)
        if(!name?.startsWith(prefix))continue
        const id=name.slice(prefix.length)
        if(!/^[a-f0-9]{64}$/u.test(id)||visible.has(id)||edits.has(id))continue
        try{
          const raw=storage.getItem(name)
          const {value,labels,choice}=JSON.parse(raw)
          if(!Array.isArray(labels)||labels.length>256||!labels.every(v=>typeof v==='string'))continue
          const card={options:choice&&!labels.length?['']:labels,confidence:true,multi:true,canSkip:true}
          const copy=draftValue({...value,picks:labels.map((_,i)=>i)},card,'plugin')
          if(copy)publish(id,{raw,preview:preview(copy,card)})
        }catch{ /* One unreadable record must not hide the others. */ }
      }
      lookedForOrphans=true
    }catch{ /* Storage may be denied in a private window. */ }
  }
  function observe(items){
    visible=new Map(items.filter(r=>r.state!=='closed').map(r=>[r.id,r]))
    if(!lookedForOrphans)readOrphans()
    for(const [id,row] of visible){
      if(!seen.has(id)){
        seen.add(id)
        if(edits.get(id)?.preview)publish(id)
        if(!edits.has(id))restore(row)
      }
      const edit=edits.get(id)
      // A save can succeed even if its response never reached the editor.
      if(edit&&edit.base!==row.rev&&!inFlight.has(id)&&sameAnswer(row.value,edit.value))set(id)
    }
  }
  function commit(row,op,reviewed,change,useShared=false){
    const {id}=row
    if(inFlight.has(id)||edits.get(id)!==reviewed)return
    const value=useShared?row.value:reviewed?.value??row.value
    const task=change(row,op,value).then(result=>{
      const updated=result?.row
      if(!result?.ok||updated?.id!==id||!sameAnswer(updated.value,value))return
      const current=edits.get(id)
      if(current===reviewed)set(id)
      else if(current?.base===row.rev){
        // More typing during our save may follow only its own receipt.
        if(visible.get(id)?.rev===row.rev)visible.set(id,updated)
        set(id,{...current,base:updated.rev})
      }
    }).catch(()=>{}).finally(()=>inFlight.delete(id))
    inFlight.set(id,task)
    return task
  }
  function drain(save){
    for(const id of edits.keys()){
      const flush=()=>{
        const row=visible.get(id),edit=edits.get(id)
        if(edit?.value&&row?.state==='editing'&&row.rev===edit.base)
          void commit(row,'save',edit,save)
      }
      const earlier=inFlight.get(id)
      if(earlier)void earlier.then(flush)
      else flush()
    }
  }
  return {subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn)},read:()=>edits,
    set,observe,commit,drain}
}
