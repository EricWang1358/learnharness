// A v1 source hash covers shared verdicts, but its body omits them. Leave
// the original tables intact. Missing targets live in an indexed queue
// alongside a receipt for each source whose native reviews we have seen.
const available=db=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_links'").get()
const active='JOIN review_links l ON l.source=q.source AND l.course=q.course '+
  'JOIN source s ON s.id=l.source AND s.course=l.course AND s.hash=l.hash '
const matches='FROM json_each(?) k CROSS JOIN review_queue q ON q.question=k.value AND q.course=? '+active
const keys=attempts=>JSON.stringify(attempts.map(a=>a.id))

// Check a catalog page against one short read snapshot. Keep prepared
// statements and the set of rows introduced by older writers only for
// this read. The write path always checks the live rows again.
export function checkPluginPage(db,items) {
  db.exec('BEGIN')
  try {
    const read=db.prepare('SELECT channel,course,hash,revision FROM source WHERE id=?')
    const check=linkCheck(db)
    return items.map(({snap,hash})=>{
      const row=read.get(snap.source)
      if(!row)return 'new'
      return row.channel==='plugin' && row.revision===snap.revision && hash===row.hash &&
        !check(row,snap)?'confirmed':'stored'
    })
  }finally{db.exec('COMMIT')}
}

// A v1 writer cannot refresh our receipts. Only inspect its new sources
// and never take the writer lock on idle pages with missing targets.
function linkCheck(db){
  if(!available(db))return (_,snap)=>!!snap.reviews?.length
  const pending=new Map(),legacy=new Map()
  let receipt,waiting,targets,missing,queued
  function unseen(course){
    if(legacy.has(course))return legacy.get(course)
    missing??=db.prepare("SELECT s.body FROM source s LEFT JOIN review_links l ON l.source=s.id AND l.hash=s.hash "+
      "WHERE s.course=? AND s.channel<>'notes' AND l.source IS NULL")
    const ids=new Set()
    for(const {body} of missing.iterate(course))for(const q of JSON.parse(body).attempts)ids.add(q.id)
    legacy.set(course,ids)
    return ids
  }
  return ({course,hash},snap)=>{
    if(snap.reviews?.length){
      receipt??=db.prepare('SELECT EXISTS(SELECT 1 FROM review_queue WHERE source=l.source) AS waiting '+
        'FROM review_links l WHERE source=? AND course=? AND hash=? AND owned IS NOT NULL')
      const row=receipt.get(snap.source,course,hash)
      if(!row)return true
      if(row.waiting && unseen(course).size){
        queued??=db.prepare('SELECT question FROM review_queue WHERE source=?')
        for(const {question} of queued.iterate(snap.source))if(unseen(course).has(question))return true
      }
    }
    if(!snap.attempts.length)return false
    if(!pending.has(course)){
      waiting??=db.prepare('SELECT 1 FROM review_queue WHERE course=?')
      pending.set(course,!!waiting.get(course))
    }
    if(!pending.get(course))return false
    targets??=db.prepare('SELECT 1 '+matches+' LIMIT 1')
    return !!targets.get(keys(snap.attempts),course)
  }
}

export function needsReviewLinks(db,row,snap) {
  if(!snap || (!snap.reviews?.length && !snap.attempts.length))return false
  return linkCheck(db)(row,snap)
}

// When an old host supplied the original it could not have consumed a
// waiting verdict. It protects the exercise just like an applied verdict.
export function queuedReview(db,course,question) {
  return available(db) && !!db.prepare('SELECT 1 FROM review_queue q '+active+
    'WHERE q.course=? AND q.question=? LIMIT 1').get(course,question)
}

// A stored v1 transcript intentionally hides the original question ID.
// Until that journal is replayed we cannot rule out a reference to an
// exercise being replaced. Use the existing unconfirmed-source conflict
// instead of moving a historical pass to a different exercise.
export function unresolvedJournal(db,course,source,emptyHash) {
  const unseen=available(db)?
    'AND NOT EXISTS (SELECT 1 FROM review_links l WHERE l.source=s.id AND l.hash=s.hash AND l.owned IS NOT NULL)':''
  const candidates=db.prepare("SELECT hash,body FROM source s WHERE s.course=? AND s.id<>? AND s.channel='plugin' "+
    unseen+" AND instr(s.body,'换一道题复测 · 同步错题')>0")
  for(const row of candidates.iterate(course,source))if(row.hash!==emptyHash(row.body))return true
  return false
}

// Called inside the source transaction or its batch savepoint. NULL
// ownership records a scanned original without attesting its verdicts.
export function linkReviews(db,course,snap,hash,origin,save) {
  if(!available(db)){
    if(!snap.reviews.length)return
    db.exec('CREATE TABLE review_links (source TEXT PRIMARY KEY,course TEXT NOT NULL,hash TEXT NOT NULL,owned INTEGER);'+
      'CREATE TABLE review_queue (source TEXT NOT NULL,course TEXT NOT NULL,question TEXT NOT NULL,value TEXT NOT NULL);'+
      'CREATE INDEX queued_source ON review_queue(source);'+
      'CREATE INDEX queued_target ON review_queue(course,question)')
  }
  const source=snap.source
  db.prepare('DELETE FROM review_queue WHERE source=?').run(source)
  db.prepare('INSERT OR REPLACE INTO review_links VALUES(?,?,?,?)').run(source,course,hash,origin?1:0)
  if(snap.reviews.length){
    // Retests need only IDs. Avoid rebuilding all dialogue, plans and
    // mastery evidence for each incoming lesson in a large course.
    const ids=new Set()
    const attempts=db.prepare("SELECT json_extract(a.value,'$.id') AS id FROM source s "+
      "CROSS JOIN json_each(s.body,'$.attempts') a WHERE s.course=? AND s.channel<>'notes'")
    for(const {id} of attempts.iterate(course))ids.add(id)
    const queue=db.prepare('INSERT INTO review_queue VALUES(?,?,?,?)')
    for(const {id,review} of snap.reviews){
      if(ids.has(id))save(id,review,origin)
      else queue.run(source,course,id,JSON.stringify(review))
    }
    // The scan above covered the entire course. Remember its source hashes
    // only if another writer might have to supply an absent question.
    if(db.prepare('SELECT 1 FROM review_queue WHERE source=?').get(source))
      db.prepare("INSERT OR IGNORE INTO review_links SELECT id,course,hash,NULL FROM source WHERE course=? AND channel<>'notes'").run(course)
  }
  if(!snap.attempts.length || !db.prepare('SELECT 1 FROM review_queue WHERE course=?').get(course))return
  const rows=db.prepare('SELECT DISTINCT q.rowid,q.question,q.value,l.source,l.hash,l.owned '+matches+
    'ORDER BY q.rowid').all(keys(snap.attempts),course)
  const remove=db.prepare('DELETE FROM review_queue WHERE rowid=?')
  for(const {rowid,question,value,source,hash,owned} of rows){
    save(question,JSON.parse(value),owned?{source,hash}:undefined)
    remove.run(rowid)
  }
}
