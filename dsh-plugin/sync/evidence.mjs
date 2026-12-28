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
export function evidenceTimes(snap,previous) {
  const result={}
  const current=restore(snap,snap.channel,snap.updated)
  let prior,saved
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
