// Search only the visible classroom projection. No note files, raw sessions,
// draft tables, model calls or persistent secondary index are needed.
const pageSize=10
const tags=['question','answer','feedback','side']
const validId=value=>typeof value==='string'&&/^[a-f0-9-]{32,64}$/u.test(value)
const visible=row=>validId(row?.id)&&Number.isSafeInteger(row.time)&&row.time>=0&&
  (row.who==='teacher'||row.who==='user')&&typeof row.text==='string'&&row.text.trim()&&
  (row.tag==null||tags.includes(row.tag))

function transcript(data){
  if(!Array.isArray(data?.rows)&&!Array.isArray(data?.attempts))throw Error('不可用的记录')
  const rows=Array.isArray(data.rows)?data.rows.filter(visible):[]
  if(rows.length||!Array.isArray(data.attempts))return rows
  // Early snapshots with only scored exercises have no native message anchor.
  for(const a of data.attempts){
    if(!validId(a?.id)||!Number.isSafeInteger(a.time)||a.time<0||typeof a.question!=='string')continue
    const fields=[a.context,a.question,...(Array.isArray(a.options)?a.options:[])]
    const question=fields.filter(v=>typeof v==='string').join('\n')
    for(const [tag,text] of [['question',question],['answer',a.answer],['feedback',a.feedback]]){
      if(typeof text==='string'&&text.trim())rows.push({id:a.id,time:a.time,who:tag==='answer'?'user':'teacher',tag,text,legacy:true})
    }
  }
  return rows
}

function excerpt(text,offset,limit){
  const start=Math.max(0,Math.min(offset-Math.floor(limit/3),text.length-limit))
  const end=start+limit
  return (start?'…':'')+text.slice(start,end)+(end<text.length?'…':'')
}

const later=(a,b)=>b.time-a.time || (a.key<b.key?-1:a.key>b.key?1:0)
function keep(matches,hit,limit){
  let lo=0,hi=matches.length
  while(lo<hi){
    const mid=(lo+hi)>>1
    if(later(matches[mid],hit)<0)lo=mid+1
    else hi=mid
  }
  if(lo<limit){
    matches.splice(lo,0,hit)
    if(matches.length>limit)matches.pop()
  }
}

const pause=()=>new Promise(resolve=>setImmediate(resolve))

export async function searchClassrooms(spaces,{query,page=0,kind='all',focus},access,signal,resolveTarget){
  signal?.throwIfAborted()
  if(typeof query!=='string'||!query.trim()||query.length>128||!Number.isInteger(page)||page<0||page>99||
    !['all','teach','practice'].includes(kind)||(focus!==undefined&&!validId(focus)))throw Error('无效的搜索条件。')
  const terms=[...new Set(query.trim().normalize().toLowerCase().split(/\s+/u))]
  const matches=[],seen=new Set()
  const limit=(page+1)*pageSize
  let unavailable=0,total=0,detail,anchor
  for(const space of spaces){
    signal?.throwIfAborted()
    let db
    try{
      const key=access.workspaceKey(space.root)
      if(seen.has(key))continue
      seen.add(key)
      db=access.open(space.root)
      if(!db)continue
      // Fetch one bounded projection at a time. Finalize the SELECT before
      // yielding so a long search never pins a transaction across a write.
      db.exec('PRAGMA busy_timeout=100')
      const next=db.prepare("SELECT s.rowid AS n,s.id,s.channel,s.body,c.id AS course,c.title FROM source s JOIN course c ON c.id=s.course WHERE s.rowid>? AND s.channel IN ('desktop','plugin') AND (?='all' OR c.kind=?) ORDER BY s.rowid LIMIT 1")
      let cursor=0,deadline=Date.now()+10
      for(;;){
        signal?.throwIfAborted()
        const item=next.get(cursor,kind,kind)
        if(!item)break
        cursor=item.n
        let rows
        try{rows=transcript(JSON.parse(item.body))}catch{unavailable++;continue}
        for(const [i,row] of rows.entries()){
          if((i&63)===0&&Date.now()>=deadline){
            await pause()
            signal?.throwIfAborted()
            deadline=Date.now()+10
          }
          const text=row.text.normalize(),lower=text.toLowerCase()
          const offset=lower.indexOf(terms[0])
          if(offset<0||!terms.every(term=>lower.includes(term)))continue
          total++
          if(!focus&&matches.length===limit&&row.time<matches.at(-1).time)continue
          const id=access.digest(JSON.stringify([key,space.id,item.course,item.id,row.id,row.tag,row.text]))
          if(focus&&focus===id){
            detail={lines:rows.slice(Math.max(0,i-1),i+2).map(line=>({
              who:line.who,tag:line.tag,selected:line===row,
              text:excerpt(line.text.normalize(),line===row?offset:0,line===row?4000:900)
            }))}
            if(!row.legacy)anchor={space,source:item.id,channel:item.channel,row}
            break
          }
          if(!focus)keep(matches,{key:id,space:space.id,title:String(item.title).slice(0,512),
            channel:item.channel,who:row.who,tag:row.tag,time:row.time,snippet:excerpt(text,offset,210)},limit)
        }
        if(detail)break
      }
    }catch{
      signal?.throwIfAborted()
      unavailable++
    }finally{db?.close()}
    if(detail)break
    await pause()
  }
  signal?.throwIfAborted()
  if(focus){
    if(anchor&&resolveTarget){
      try{detail.target=await resolveTarget(anchor)}catch{ /* keep the saved excerpt when a session is offline */ }
      signal?.throwIfAborted()
    }
    return {detail,unavailable}
  }
  return {items:matches.slice(page*pageSize),total,unavailable,more:total>limit&&page<99}
}
