import {sections,noteSections} from './sections.mjs'

const fields=['plan','progress']
const known=value=>Number.isSafeInteger(value) && value>=0
const present=(x,key)=>key==='plan' ? !!x.plan?.nodes?.length : !!x.progress
const same=(a,b)=>a===b || (typeof a==='object' && typeof b==='object' && JSON.stringify(a)===JSON.stringify(b))

// Version-one snapshots predate field clocks. Never assign the timestamp of
// the last conversation turn to a field whose original time is unavailable.
function restore(x,channel,updated) {
  const missing=fields.filter(key=>present(x,key) && !known(x[key+'Time']))
  if(!missing.length)return x
  const copy={...x}
  for(const key of missing)copy[key+'Time']=0
  if(channel==='plugin'){
    for(const row of x.rows){
      if(row.who!=='teacher' || row.interrupted || (row.tag && row.tag!=='question'))continue
      const parsed=sections(row.text)
      for(const key of missing)if(same(parsed[key],x[key]) && row.time>copy[key+'Time'])copy[key+'Time']=row.time
    }
  }else if(channel==='desktop'){
    // Old projections omitted native plan authoring and node tags. An answer
    // dates progress only; it cannot prove when the tree changed.
    if(missing.includes('progress'))for(const a of x.attempts){
      if(a.grade!=='skipped')copy.progressTime=Math.max(copy.progressTime,a.time)
    }
  }else if(channel==='notes'){
    // Old snapshots kept the complete progress file. Its mtime can only be
    // inferred when it was strictly newer than the separately stored note.
    if(missing.includes('progress'))copy.progress=noteSections(x.progress).progress
    const note=x.rows.find(row=>row.tag==='note')
    if(note && updated>note.time)for(const key of missing)copy[key+'Time']=updated
  }
  return copy
}

// Only the progress file's timestamp is shared across its sections. A write
// to one section must not refresh the other. Journal event clocks, however,
// stay authoritative even if a later event intentionally restores old text.
export function evidenceTimes(snap,previous,saved) {
  const result={}
  const current=restore(snap,snap.channel,snap.updated)
  let prior
  for(const key of fields){
    if(!present(current,key))continue
    const clock=key+'Time'
    let time=current[clock]
    if(previous && (snap.channel==='notes' || !known(snap[clock]))){
      saved??=JSON.parse(previous.body)
      prior??=restore(saved,snap.channel,previous.updated)
      if(same(prior[key],current[key])){
        if(prior[clock]>0 || known(saved[clock]))time=prior[clock]
      }else if(snap.channel==='desktop' && !known(snap[clock])){
        // A changed, un-timestamped legacy tree was observed on this update.
        time=Math.max(time,snap.updated)
      }
    }
    result[clock]=time
  }
  return result
}

// Compare content, not the maximum mtime across two independent files.
// A timestamp-only change keeps the original evidence time and any notice.
// Older v1 rows have no file hashes. Use their visible projection and only
// report a recovery when we can attribute a previous time to that file.
export function noteVersion(snap,previous,saved) {
  const prior=saved && restore(saved,'notes',previous.updated)
  const oldNote=prior?.rows.find(row=>row.tag==='note')
  const oldProgressTime=Math.max(prior?.planTime||0,prior?.progressTime||0,
    oldNote && previous.updated>oldNote.time ? previous.updated : 0)
  const version=(key,oldTime,equal)=>{
    const current=snap.noteFiles[key]
    if(!current)return
    const before=saved?.noteFiles?.[key]
    if(before?.hash===current.hash)return before
    if(!before && equal)return {...current,time:oldTime??current.time}
    const time=before?.time??oldTime
    if(current.time<=time)return {...current,recovery:current.time<time?'older':'same'}
    return current
  }
  const note=version('note',oldNote?.time,oldNote?.text===snap.rows[0]?.text)
  const progress=version('progress',oldProgressTime||undefined,
    same(prior?.plan,snap.plan) && prior?.progress===snap.progress && prior?.mastery[0]?.detail===snap.mastery[0]?.detail)
  return {...snap,kind:'teach',reviews:[],noteFiles:{note,progress},
    rows:snap.rows.map(row=>({...row,time:note.time})),
    mastery:snap.mastery.map(entry=>({...entry,time:progress.time})),
    updated:Math.max(note.time,progress?.time||0),
    // Retain the high-water mark for older hosts. Only this verified file
    // path can accept a timestamp rollback; native journals stay monotonic.
    revision:Math.max(previous?.revision||0,snap.revision)}
}

// A source has already resolved its own row order. Sequence numbers from
// different journals are unrelated; use the stable source ID to break ties.
export function mergeEvidence(winners,part,body) {
  const candidate=restore(body,part.channel,part.updated)
  for(const key of fields){
    if(!present(candidate,key))continue
    const old=winners[key], time=candidate[key+'Time']
    if(!old || time>old.time || (time===old.time && part.id>old.source)){
      winners[key]={time,source:part.id,value:candidate[key]}
    }
  }
}
