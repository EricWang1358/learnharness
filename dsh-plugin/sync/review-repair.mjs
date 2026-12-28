// A v1 review may be the only surviving evidence of an actual retest.
// Never withdraw it just because a newer parser didn't produce a pass.
// The journal is additive to v1 and created only for a verifiable mismatch.
// Both v1 hosts use millisecond timestamps. Zero is valid legacy evidence.
// A number outside the Date range cannot be displayed or safely advanced.
export function validReview(value) {
  return !!value && typeof value==='object' && Number.isSafeInteger(value.time) &&
    value.time>=0 && value.time<=8640000000000000 &&
    ['independent','assisted','skipped','incorrect'].includes(value.outcome) &&
    (value.answer===undefined || (typeof value.answer==='string' && value.answer.length<=32000))
}

// A missing row is eligible for a new review. A damaged row is not. Read
// the redundant clock as text so one oversized v1 integer cannot break
// every other course before the JS validator gets to inspect it.
export function decodeReview({stamp,value}) {
  try{
    const review=JSON.parse(value)
    if(validReview(review) && String(review.time)===stamp)return review
  }catch{ /* Keep the original bytes for recovery. */ }
  return null
}
export function storedReview(db,course,key) {
  const row=db.prepare('SELECT CAST(time AS TEXT) AS stamp,value FROM review WHERE course=? AND question=?').get(course,key)
  return row && decodeReview(row)
}

const exists=db=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_repair'").get()
const identical=(a,b)=>!!a && !!b && a.outcome===b.outcome && a.time===b.time && a.answer===b.answer
const same=(a,b)=>a?.outcome==='independent' && identical(a,b)
const describe=q=>[q.context,q.question,...(q.options||[]).map((o,i)=>String.fromCharCode(65+i)+'. '+o)]
  .filter(Boolean).join('\n\n')
const latest=(db,course,key)=>exists(db) && db.prepare(
  'SELECT * FROM review_repair WHERE course=? AND question=? ORDER BY serial DESC LIMIT 1'
).get(course,key)
function append(db,course,key,action,evidence) {
  db.exec(`CREATE TABLE IF NOT EXISTS review_repair (
    serial INTEGER PRIMARY KEY, course TEXT NOT NULL REFERENCES course(id), question TEXT NOT NULL,
    action TEXT NOT NULL, recorded INTEGER NOT NULL, evidence TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS repair_by_course ON review_repair(course,question,serial)`)
  db.prepare('INSERT INTO review_repair(course,question,action,recorded,evidence) VALUES(?,?,?,?,?)')
    .run(course,key,action,Date.now(),JSON.stringify(evidence))
}

export function sameJournal(old,rows) {
  return old.rows.length===rows.length && old.rows.every(({id,who,time,text},i)=>
    rows[i].id===id && rows[i].who===who && rows[i].time===time && rows[i].text===text)
}

// A v1 review has no source column. Preserve it for old readers, and keep
// proof only for submissions actually observed by this writer. Never infer
// ownership from coincident times or identical answers in an old book.
const hasProofs=db=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_proof'").get()

export function recordProof(db,course,key,review,origin,written,prior) {
  if(!origin && !hasProofs(db))return
  if(origin)db.exec(`CREATE TABLE IF NOT EXISTS review_proof (
    source TEXT NOT NULL, course TEXT NOT NULL, question TEXT NOT NULL,
    hash TEXT NOT NULL, value TEXT NOT NULL, state TEXT NOT NULL,
    PRIMARY KEY(source,course,question,value));
    CREATE INDEX IF NOT EXISTS proof_by_question ON review_proof(course,question,state)`)
  const value=JSON.stringify(review)
  if(written){
    const previous=db.prepare("UPDATE review_proof SET state='alternate' WHERE course=? AND question=? AND state='winner'").run(course,key)
    // An older desktop or legacy result may predate all ownership proofs.
    // Preserve it as external evidence when a plugin pass supersedes it.
    if(origin && prior && !previous.changes){
      db.prepare("INSERT OR IGNORE INTO review_proof VALUES('',?,?,'',?,'alternate')")
        .run(course,key,JSON.stringify(prior))
    }
  }
  // Keep competing desktop evidence of every outcome while a plugin
  // owns the winner. A desktop winner lives directly in the review row.
  if(!origin && (written || !db.prepare("SELECT 1 FROM review_proof WHERE course=? AND question=? AND state='winner'")
    .get(course,key)))return
  db.prepare(`INSERT INTO review_proof(source,course,question,hash,value,state) VALUES(?,?,?,?,?,?)
    ON CONFLICT(source,course,question,value) DO UPDATE SET hash=excluded.hash,
    state=CASE WHEN state='winner' THEN state ELSE excluded.state END`)
    .run(origin?.source??'',course,key,origin?.hash??'',value,written?'winner':'alternate')
}

// Reconcile only rows that this exact committed source issued, never
// matching by question ID alone. Keep retired evidence for audit. Replaying
// the original journal can promote it again through the normal write path.
export function reconcileProofs(db,course,snap,previousHash,hash,restore) {
  if(!hasProofs(db))return
  const own=db.prepare("SELECT question,value,state FROM review_proof WHERE source=? AND course=? AND hash=? AND state<>'retired'")
    .all(snap.source,course,previousHash)
  if(!own.length)return
  const emitted=new Map()
  function include(key,review) {
    if(!emitted.has(key))emitted.set(key,[])
    emitted.get(key).push(review)
  }
  for(const q of snap.attempts)if(q.review)include(q.id,q.review)
  for(const {id,review} of snap.reviews)include(id,review)
  const retired=[]
  for(const {question,value,state} of own){
    const prior=JSON.parse(value)
    const keep=emitted.get(question)?.some(v=>identical(v,prior))
    db.prepare('UPDATE review_proof SET state=?,hash=? WHERE source=? AND course=? AND question=? AND value=?')
      .run(keep?state:'retired',keep?hash:previousHash,snap.source,course,question,value)
    if(keep || state!=='winner')continue
    const decision=latest(db,course,question)
    if(decision && same(JSON.parse(decision.evidence).prior,prior))continue
    const removed=db.prepare('DELETE FROM review WHERE course=? AND question=? AND value=? AND time=?').run(course,question,value,prior.time)
    if(removed.changes)retired.push(question)
  }
  for(const question of retired){
    const others=db.prepare(`SELECT p.source,p.hash,p.value FROM review_proof p
      LEFT JOIN source s ON p.source=s.id AND p.course=s.course
      WHERE p.course=? AND p.question=? AND p.state='alternate' AND p.source<>?
        AND (p.source='' OR p.hash=s.hash) ORDER BY p.rowid`).all(course,question,snap.source)
    for(const row of others)restore(question,JSON.parse(row.value),row.source?row:undefined)
  }
}

// A verdict found inside a notebook or an example was never a grade.
// Keep the original row and review intact. Mask only the exact outcome
// emitted by that journal, never an unrelated retest or a human decision.
export function ignoreOldVerdicts(db,course,previous,snap,verifiedShared) {
  if(!sameJournal(previous,snap.rows.slice(0,previous.rows.length)))return
  const teachers=new Map(previous.rows.filter(r=>r.who==='teacher').map(r=>[r.id,r.time]))
  const before=new Map(previous.attempts.map(q=>[q.id,q.review]))
  const fresh=new Map(snap.attempts.map(q=>[q.id,q.review]))
  for(const {id,review,verdict,shared} of snap.ignoredReviews){
    if(!review.answer || !review.time || teachers.get(verdict)!==review.time)continue
    if(shared ? !verifiedShared : !same(before.get(id),review))continue
    if(identical(fresh.get(id),review) || snap.reviews.some(r=>r.id===id && identical(r.review,review)))continue
    if(latest(db,course,id))continue
    if(!identical(storedReview(db,course,id),review))continue
    // Older clients offer a manual decision only if evidence.prior matches
    // the review. Keep parser exclusions outside that decision protocol.
    append(db,course,id,'ignored',{ignored:review,source:snap.source,verdict})
  }
}

// Called inside the source publish transaction. Join a previously omitted
// attempt to the old pass using both the actual verdict time and the answer.
// Ambiguity, an external pass, or a legitimate new pass must not be guessed.
export function detectRepairs(db,course,previous,snap,allAttempts) {
  const before=new Map(previous.attempts.map(q=>[q.id,q]))
  const fresh=new Map(snap.attempts.map(q=>[q.id,q]))
  const detached=new Map((snap.detached||[]).map(({original,attempt})=>[attempt,original]))
  const added=new Map(),byVerdict=new Map()
  const signature=q=>JSON.stringify([q.time,q.answer])
  for(const q of snap.attempts){
    if(before.has(q.id) || q.grade!=='correct' || q.time<=0 || !q.answer)continue
    added.set(q.id,q)
    if(detached.has(q.id))continue
    const key=signature(q)
    // Two candidates at the same time with the same answer are ambiguous.
    byVerdict.set(key,byVerdict.has(key)?null:q)
  }
  if(!added.size)return
  const consider=(original,review,alternate)=>{
    if(!original || !alternate)return
    // A *later* genuine pass in this same replay will supersede the old
    // attribution via saveReview before this transaction becomes visible.
    const protectedPass=v=>v?.outcome==='independent' && v.time<=alternate.time
    if(protectedPass(original.review) || snap.reviews?.some(r=>r.id===original.id && protectedPass(r.review)))return
    const prior=storedReview(db,course,original.id)
    if(!prior)return
    if((review && !same(prior,review)) || !same(prior,{...alternate,outcome:'independent'}) ||
      latest(db,course,original.id))return
    append(db,course,original.id,'pending',{prior,question:describe(original),alternate:describe(alternate),
      source:snap.source,attempt:alternate.id})
  }
  for(const q of previous.attempts){
    if(q.review?.outcome!=='independent')continue
    consider(fresh.get(q.id),q.review,byVerdict.get(signature(q.review)))
  }
  if(detached.size){
    const all=new Map(allAttempts().map(q=>[q.id,q]))
    for(const [attempt,original] of detached) {
      const q=all.get(original)
      if(q)consider({...q,review:undefined},undefined,added.get(attempt))
    }
  }
}

export function repairVersions(db,only) {
  if(!exists(db))return []
  return db.prepare('SELECT course,MAX(serial) AS serial FROM review_repair '+
    (only?'WHERE course=? ':'')+'GROUP BY course').all(...(only?[only]:[]))
}

export function repairIndex(db,course) {
  if(!exists(db))return new Map()
  const rows=db.prepare(`SELECT * FROM review_repair WHERE serial IN
    (SELECT MAX(serial) FROM review_repair WHERE course=? GROUP BY question) ORDER BY serial`).all(course)
  return new Map(rows.map(r=>[r.question,{...r,evidence:JSON.parse(r.evidence)}]))
}

export const withdrawn=(entry,value)=>entry?.action==='ignored' ? identical(value,entry.evidence.ignored) :
  entry?.action==='correct' && same(value,entry.evidence.prior)

export function currentReviews(db,course,repairs=repairIndex(db,course),damaged) {
  const result=new Map()
  for(const row of db.prepare('SELECT question,CAST(time AS TEXT) AS stamp,value FROM review WHERE course=?').iterate(course)){
    const review=decodeReview(row)
    if(!review)damaged?.add(row.question)
    else if(!withdrawn(repairs.get(row.question),review))result.set(row.question,review)
  }
  return result
}

export function reviewChanges(db,course) {
  const changes=[]
  for(const [key,{serial,action,evidence}] of repairIndex(db,course)){
    if(action==='ignored')continue
    const {prior,question,alternate}=evidence
    const row=storedReview(db,course,key)
    // A subsequent real review supersedes the preview and makes undo obsolete.
    if(row===null || (row ? !same(row,prior) : action!=='correct'))continue
    changes.push({serial,action,question,alternate,time:prior.time,answer:prior.answer})
  }
  return changes
}

// The caller holds BEGIN IMMEDIATE and has checked the current course version.
// Only an opaque preview number and the requested decision come from the UI.
export function decideRepair(db,course,serial,decision) {
  if(!Number.isSafeInteger(serial) || !['correct','undo','keep'].includes(decision))throw Error('订正请求无效。')
  const entry=reviewChanges(db,course).find(r=>r.serial===serial)
  if(!entry || (decision==='undo')!==(entry.action==='correct') || entry.action===decision)
    throw Error('记录已更新，请刷新后再核对。')
  const {question,evidence}=db.prepare('SELECT question,evidence FROM review_repair WHERE serial=? AND course=?').get(serial,course)
  const detail=JSON.parse(evidence)
  if(decision==='correct')db.prepare('DELETE FROM review WHERE course=? AND question=?').run(course,question)
  if(decision==='undo')db.prepare('INSERT OR REPLACE INTO review VALUES(?,?,?,?)')
    .run(course,question,detail.prior.time,JSON.stringify(detail.prior))
  append(db,course,question,decision,detail)
}

export function reviewRule(db,course,key,value,prior) {
  const row=latest(db,course,key)
  if(!row)return {}
  const entry={...row,evidence:JSON.parse(row.evidence)}
  return {ignore:withdrawn(entry,value), obsolete:withdrawn(entry,prior),
    confirmed:entry.action==='pending' && same(prior,entry.evidence.prior) &&
      value.outcome==='independent' && value.time>prior.time}
}
