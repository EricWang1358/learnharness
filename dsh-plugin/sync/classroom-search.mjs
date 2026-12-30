// Search only the visible classroom projection. No note files, raw sessions,
// draft tables, model calls or persistent secondary index are needed.
import {createHash} from 'node:crypto'
import {retryBusy} from './busy.mjs'

const pageSize=10
const legacyWindow=100
// A large projection can occupy a writer for several hundred milliseconds.
// Check fairly often to catch gaps between consecutive syncs. The wait is
// cancellable and entirely outside SQLite, including when checking a link.
const readRetry={timeout:1500,maxDelay:32}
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
const earlier=(a,b)=>later(b,a)
function keep(matches,hit,limit,compare){
  let lo=0,hi=matches.length
  while(lo<hi){
    const mid=(lo+hi)>>1
    if(compare(matches[mid],hit)<0)lo=mid+1
    else hi=mid
  }
  if(lo<limit){
    matches.splice(lo,0,hit)
    if(matches.length>limit)matches.pop()
  }
}

const pause=()=>new Promise(resolve=>setImmediate(resolve))

const position=({time,key})=>({time,key})
const validPosition=p=>Number.isSafeInteger(p?.time)&&p.time>=0&&validId(p.key)
const validCursor=c=>['next','previous'].includes(c?.direction)&&validPosition(c.first)&&validPosition(c.edge)&&
  later(c.first,c.edge)<=0&&validId(c.version)

// Native target resolution may involve an asynchronous session read.
// Recheck the source stamp, never fetch a second body or keep the first
// connection open across that read. Don't link a superseded excerpt.
function currentSource(access,{root,workspace,id,hash,course}){
  if(access.workspaceKey(root)!==workspace)return false
  const db=access.open(root)
  try{
    if(!db)return false
    db.exec('PRAGMA busy_timeout=0')
    return !!db.prepare('SELECT 1 FROM source WHERE id=? AND hash=? AND course=?').get(id,hash,course)
  }finally{db?.close()}
}

// Resume exactly after the last successful immutable ID. A failed open,
// prepare or get releases its handle before retryBusy yields. The match
// count, page and fingerprint are changed only outside this retry boundary.
function sources(access,root,workspace,kind,signal){
  let db,next
  function close(){
    next=undefined
    db?.close()
    db=undefined
  }
  function read(after){
    try{
      if(!db){
        if(access.workspaceKey(root)!==workspace)throw Error('工作区已变更。')
        db=access.open(root)
        if(!db){
          if(after)throw Error('工作区记录已变更。')
          return
        }
        db.exec('PRAGMA busy_timeout=0')
        next=db.prepare("SELECT s.id,s.channel,s.body,s.hash,c.id AS course,c.title FROM source s JOIN course c ON c.id=s.course WHERE s.id>? AND s.channel IN ('desktop','plugin') AND (?='all' OR c.kind=?) ORDER BY s.id LIMIT 1")
      }
      return next.get(after,kind,kind)
    }catch(error){
      close()
      throw error
    }
  }
  return {close,get:after=>retryBusy(()=>read(after),{signal,...readRetry})}
}

// The first page fixes the newest included hit. Newer arrivals wait for a
// refresh. An edit, removal or insertion *inside* that range invalidates the
// cursor instead of mixing pages. Hash only matches, so unrelated syncs
// (including a replaced rowid) never invalidate an otherwise unchanged page.
export async function searchClassrooms(spaces,{query,page=0,kind='all',focus,cursor},access,signal,resolveTarget){
  signal?.throwIfAborted()
  if(typeof query!=='string'||!query.trim()||query.length>128||!Number.isSafeInteger(page)||page<0||
    !Number.isSafeInteger(page*pageSize)||(cursor!==undefined&&(focus!==undefined||!validCursor(cursor)))||
    !['all','teach','practice'].includes(kind)||(focus!==undefined&&!validId(focus)))throw Error('无效的搜索条件。')
  const terms=[...new Set(query.trim().normalize().toLowerCase().split(/\s+/u))]
  const scan=(offset,boundary)=>readPage(spaces,{terms,offset,kind,focus,cursor:boundary},access,signal,resolveTarget)
  if(cursor||focus)return scan(0,cursor)
  // Older clients send only an offset. Each request starts a fresh search.
  // Walk deep offsets in bounded windows, never allocating page * pageSize
  // entries. Even an enormous out-of-range offset needs just the first scan.
  const start=page*pageSize
  let remaining=page,boundary
  for(;;){
    const result=await scan(Math.min(remaining,legacyWindow-1),boundary)
    if(result.changed||remaining<legacyWindow)return result
    if(start>=result.total)return {items:[],total:result.total,unavailable:result.unavailable,more:false}
    boundary=result.nextCursor
    remaining-=legacyWindow
  }
}

async function readPage(spaces,{terms,offset:skip,kind,focus,cursor},access,signal,resolveTarget){
  const matches=[],seen=new Set()
  // Interactive requests always have skip=0, in either direction.
  const limit=(skip+1)*pageSize
  const backward=cursor?.direction==='previous'
  const compare=backward?earlier:later
  const signature=createHash('sha256').update(JSON.stringify([kind,terms,spaces.map(s=>[s.id,s.root])]))
  let unavailable=0,total=0,detail,anchor,stamp,newer=0,through=0,foundEdge=false
  for(const space of spaces){
    signal?.throwIfAborted()
    let reader
    try{
      const key=access.workspaceKey(space.root)
      if(seen.has(key))continue
      seen.add(key)
      // INSERT OR REPLACE can move an already scanned source to a later
      // rowid. Walk its immutable identity instead. get() finishes before
      // yielding, so no read transaction is held while writers are active.
      reader=sources(access,space.root,key,kind,signal)
      let source='',deadline=Date.now()+10
      for(;;){
        if(Date.now()>=deadline){await pause();deadline=Date.now()+10}
        signal?.throwIfAborted()
        const item=await reader.get(source)
        signal?.throwIfAborted()
        if(!item)break
        source=item.id
        let rows,group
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
          const id=access.digest(JSON.stringify([key,space.id,item.course,item.id,row.id,row.tag,row.text]))
          if(focus&&focus===id){
            stamp={root:space.root,workspace:key,id:item.id,hash:item.hash,course:item.course}
            detail={lines:rows.slice(Math.max(0,i-1),i+2).map(line=>({
              who:line.who,tag:line.tag,selected:line===row,
              text:excerpt(line.text.normalize(),line===row?offset:0,line===row?4000:900)
            }))}
            if(!row.legacy)anchor={space,source:item.id,channel:item.channel,row}
            break
          }
          if(focus)continue
          const hit={key:id,time:row.time}
          if(cursor&&later(hit,cursor.first)<0){newer++;continue}
          total++
          signature.update(JSON.stringify([id,row.time,row.who,item.channel,item.title]))
          if(cursor){
            const side=later(hit,cursor.edge)
            if(!side)foundEdge=true
            if(side<=0)through++
            if(backward?side>=0:side<=0)continue
          }
          if(matches.length===limit&&compare(matches.at(-1),hit)<0)continue
          // Same-named courses stay separate. Main and plugin projections
          // of one course share this opaque ID without disclosing its path.
          group??=access.digest(JSON.stringify([key,item.course]))
          keep(matches,{...hit,group,space:space.id,title:String(item.title).slice(0,512),
            channel:item.channel,who:row.who,tag:row.tag,snippet:excerpt(text,offset,210)},limit,compare)
        }
        if(detail)break
      }
    }catch{
      signal?.throwIfAborted()
      unavailable++
    }finally{reader?.close()}
    if(detail)break
    await pause()
  }
  signal?.throwIfAborted()
  if(focus){
    if(anchor&&resolveTarget){
      try{detail.target=await resolveTarget(anchor)}catch{ /* keep the saved excerpt when a session is offline */ }
      signal?.throwIfAborted()
    }
    if(stamp){
      try{
        if(!await retryBusy(()=>currentSource(access,stamp),{signal,...readRetry}))detail=undefined
      }catch{signal?.throwIfAborted();unavailable++;detail=undefined}
      signal?.throwIfAborted()
    }
    return {detail,unavailable}
  }
  const version=signature.update(String(unavailable)).digest('hex')
  if(cursor&&(!foundEdge||cursor.version!==version))return {items:[],unavailable,changed:true,more:false}
  const items=backward?matches.reverse():matches.slice(skip*pageSize)
  const start=backward?through-1-items.length:through+skip*pageSize
  const result={items,total,unavailable,more:start+items.length<total}
  if(newer)result.newer=newer
  if(items.length){
    const first=position(cursor?.first??matches[0])
    if(result.more)result.nextCursor={first,edge:position(items.at(-1)),direction:'next',version}
    if(start>0)result.previousCursor={first,edge:position(items[0]),direction:'previous',version}
  }
  return result
}
