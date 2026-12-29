// Private working state in the same per-workspace v1 database. Do not add
// drafts to source.body, its version, review evidence or model context.
// Keep old books read-only until the first successful edit.
import {createHash,randomUUID} from 'node:crypto'
import {draftTextLimit,draftValue} from '../src/answer-limits.js'

const assert=value=>{if(!value)throw Error('草稿数据无效或课程已变更，请重新打开课堂。')}
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const available=db=>!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='answer_draft'").get()
const bool=v=>typeof v==='boolean'
const text=v=>typeof v==='string' && v.length<=draftTextLimit
const id=v=>typeof v==='string' && /^[0-9a-f]{64}$/u.test(v)
const channel=v=>v==='desktop'||v==='plugin'

function create(db){
  db.exec(`CREATE TABLE answer_draft (
    course TEXT NOT NULL REFERENCES course(id), id TEXT NOT NULL,
    source TEXT NOT NULL, occurrence TEXT NOT NULL, channel TEXT NOT NULL,
    rev TEXT NOT NULL, state TEXT NOT NULL, card TEXT, value TEXT,
    PRIMARY KEY(course,id)
  );
  CREATE INDEX active_draft ON answer_draft(course,source) WHERE state<>'closed'`)
}

// Only visible fields cross the process boundary. The host supplies the
// occurrence and constructs the card from the canonical question, never
// from a renderer binding, a title, or the untrusted fields of a v1 draft.
function display({stem,options,multi,confidence,canSkip,context}){
  assert(text(stem)&&stem.trim() && Array.isArray(options)&&options.length<=256 &&
    options.every(o=>text(o)&&o.trim()) && bool(multi)&&bool(confidence)&&bool(canSkip) &&
    (context===undefined || text(context)))
  const card={stem,options,multi,confidence,canSkip,...(context!==undefined&&{context})}
  assert(JSON.stringify(card).length<=262144)
  return card
}

function answer(value,card,kind){
  const result=draftValue(value,card,kind)
  assert(result)
  return result
}

function owner(db,course,native){
  if(!native)return
  const {source,occurrence,channel:kind}=native
  assert(channel(kind)&&id(source)&&text(occurrence)&&occurrence &&
    db.prepare('SELECT 1 FROM source WHERE course=? AND id=? AND channel=?').get(course,source,kind))
  const card=display(native.card)
  return {id:digest([source,occurrence,card]),rev:null,state:'empty',channel:kind,card}
}

function present(row,own){
  const {id:key,rev,state,channel:kind}=row
  assert(channel(kind)&&id(key)&&text(rev)&&rev)
  if(state==='closed'){
    // Nothing in a tombstone can restore the submitted answer. Late remote
    // writers need only the terminal state to stop retrying.
    const card=own?.card??{stem:'',options:[],multi:false,confidence:false,canSkip:false}
    return {id:key,rev,state,channel:kind,card}
  }
  assert(['editing','queued','sending'].includes(state))
  const card=display(JSON.parse(row.card))
  assert(key===digest([row.source,row.occurrence,card]))
  return {id:key,rev,state,channel:kind,card,value:answer(JSON.parse(row.value),card,kind)}
}

const scope=' FROM answer_draft d JOIN source s ON s.id=d.source AND s.course=d.course AND s.channel=d.channel WHERE d.course=?'
export function listDrafts(db,course,native){
  const result={items:[]}
  const own=owner(db,course,native)
  if(own)result.own=own
  if(!available(db))return result
  for(const row of db.prepare("SELECT d.*"+scope+" AND d.state<>'closed' ORDER BY d.rowid").iterate(course)){
    if(row.id===own?.id)result.own=present(row,own)
    else result.items.push(present(row))
  }
  if(own && result.own===own){
    const closed=db.prepare("SELECT d.*"+scope+" AND d.id=? AND d.state='closed'").get(course,own.id)
    if(closed)result.own=present(closed,own)
  }
  return result
}

// Caller holds BEGIN IMMEDIATE through the read, comparison and write.
// All paths including an explicit overwrite compare the reviewed revision.
// No clock or automatic expiry may release a possibly accepted hand-in.
export function editDraft(db,course,{op,id:key,base,value,edited,requeue,original},native){
  assert(db.isTransaction && id(key) && (base===null || (text(base)&&base)) &&
    ['save','claim','queue','cancel','release'].includes(op))
  const own=owner(db,course,native)
  const local=own?.id===key
  // A departing native editor is never a peer of its own rewritten card.
  // Check inside this transaction, even if the last list saw the old card.
  if(op==='claim'||op==='release'||op==='save'&&original===true)assert(local)
  const exists=available(db)
  const row=exists && db.prepare('SELECT d.*'+scope+' AND d.id=?').get(course,key)
  assert(row || local)
  const current=row?present(row,local?own:undefined):own
  const {state,rev,card,channel:kind}=current
  const conflict={ok:false,row:current}
  if(base!==rev || state==='closed')return conflict

  let next,body=current.value
  if(op==='save'){
    if(state!=='empty'&&state!=='editing')return conflict
    body=answer(value,card,kind)
    // An explicit undo in a re-opened peer can equal the last listed
    // value while an older write is still in flight. Advance its revision
    // to fence that write. Native polling and v1 saves stay idempotent.
    if(edited!==true&&JSON.stringify(body)===JSON.stringify(current.value))return {ok:true,row:current}
    next='editing'
  }else if(op==='queue'){
    if(state!=='editing')return conflict
    if(value!==undefined)body=answer(value,card,kind)
    assert(body.dontKnow || (card.options.length?body.picks.length:body.text.trim()))
    next='queued'
  }else if(op==='claim'){
    if(state==='sending')return conflict
    if(value!==undefined){
      body=answer(value,card,kind)
      if(state==='queued' && JSON.stringify(body)!==JSON.stringify(current.value))return conflict
    }
    assert(body)
    next='sending'
  }else{
    if(state!==(op==='cancel'?'queued':'sending'))return conflict
    if(op==='release'&&requeue===true){
      // Only the owner of this exact reservation can return it to its
      // original queue, and only a queue claim can carry that provenance.
      if(!rev.startsWith('queued:'))return conflict
      next='queued'
    }else next='editing'
  }
  // Opaque revisions let old readers keep using CAS without a migration.
  // Legacy and manual claims remain recoverable to editing only.
  const revision=(op==='claim'&&state==='queued'?'queued:':'')+randomUUID()
  if(row){
    assert(db.prepare('UPDATE answer_draft SET rev=?,state=?,value=? WHERE course=? AND id=? AND rev=?')
      .run(revision,next,JSON.stringify(body),course,key,rev).changes===1)
  }else{
    if(!exists)create(db)
    db.prepare('INSERT INTO answer_draft(course,id,source,occurrence,channel,rev,state,card,value) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(course,key,native.source,native.occurrence,own.channel,revision,next,JSON.stringify(card),JSON.stringify(body))
  }
  return {ok:true,row:{...current,rev:revision,state:next,value:body}}
}

const retire="UPDATE answer_draft SET state='closed',rev=lower(hex(randomblob(16))),card=NULL,value=NULL "+
  "WHERE course=? AND source=? AND state<>'closed' "

// Private server API, never a renderer command. A trusted receipt can also
// arrive from an older host without a queued/claimed state.
export function finishDraft(db,course,source,occurrence){
  assert(id(source)&&text(occurrence)&&occurrence)
  if(!available(db))return 0
  return db.prepare(retire+'AND occurrence=?').run(course,source,occurrence).changes
}

// Keep the receipt proof with its original projected rows, including across
// offset-only copies. No native call identifiers or closures enter the
// serialized snapshot, and old courses never hash a card for each answer.
const confirmations=new WeakMap()
export function bindDraftReceipts(snap,verify){
  confirmations.set(snap.rows,{source:snap.source,verify})
}

// Check the actual accepted source in the UPDATE itself. A stale snapshot
// refused by the normal publication rules must not retire any drafts. Fast
// replay of an already committed answer can still repair a missing receipt.
export function finishPublishedDrafts(db,course,snap,hash){
  const {source,channel:kind,draftReceipts:receipts}=snap
  const proof=confirmations.get(snap.rows)
  if(!hash || (!receipts?.length && proof?.source!==source) || !available(db))return
  const active=db.prepare("SELECT id,occurrence,card FROM answer_draft WHERE course=? AND source=? AND state<>'closed'").all(course,source)
  if(!active.length)return
  const answered=new Set(receipts)
  const hits=active.filter(r=>answered.has(r.occurrence) ||
    (proof?.source===source && proof.verify(r.occurrence,JSON.parse(r.card)))).map(r=>r.id)
  if(!hits.length)return
  db.prepare(retire+'AND channel=? AND id IN (SELECT value FROM json_each(?)) '+
    'AND EXISTS (SELECT 1 FROM source WHERE course=? AND id=? AND channel=? AND hash=? AND revision<=?)')
    .run(course,source,kind,JSON.stringify(hits),course,source,kind,hash,snap.revision)
}
