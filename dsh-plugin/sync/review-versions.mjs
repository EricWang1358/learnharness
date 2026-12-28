import crypto from 'node:crypto'
import {decodeReview} from './review-repair.mjs'

// Only the affected course becomes stale. Revision values travel with a
// database backup, and roll back in the same transaction as the answer.
// A v1 writer doesn't know this table: ordinary SQLite triggers cover its
// inserts (including REPLACE), same-clock corrections, moves and deletes.
const touch=owner=>'INSERT INTO review_stamp(course,revision) VALUES('+owner+'.course,hex(randomblob(16))) '+
  'ON CONFLICT(course) DO UPDATE SET revision=excluded.revision;'
const schema=new Map([
  ['review_stamp','CREATE TABLE review_stamp(course TEXT PRIMARY KEY,revision TEXT NOT NULL)'],
  ...['INSERT','DELETE','UPDATE'].map(op=>{
    const name='review_stamp_'+op.toLowerCase()
    return [name,'CREATE TRIGGER '+name+' AFTER '+op+' ON review BEGIN '+
      (op==='INSERT'?'':touch('OLD'))+(op==='DELETE'?'':touch('NEW'))+' END']
  }),
])
function indexState(db){
  const objects=db.prepare("SELECT name,sql FROM sqlite_schema WHERE name IN ('review_stamp','review_stamp_insert','review_stamp_update','review_stamp_delete')").all()
  if(!objects.length)return 'absent'
  return objects.length===schema.size && objects.every(({name,sql})=>schema.get(name)===sql)?'ready':'incomplete'
}

// Run inside an existing write transaction only. Never modify an older book
// on read. An incomplete or unrecognized index stays on the direct read path.
export function indexReviewWrites(db) {
  if(indexState(db)!=='absent')return
  for(const sql of schema.values())db.exec(sql)
  db.exec('INSERT INTO review_stamp SELECT course,hex(randomblob(16)) FROM review GROUP BY course')
}

// Retain only a digest and a validated display time, never answer content.
// A nonce is a cache key, not the externally visible version. Restoring the
// original bytes restores the original version even after in-place edits.
const versions=new Map()
export function* reviewVersions(db,only) {
  if(indexState(db)!=='ready')return yield* scanVersions(db,only)
  const stamps=db.prepare('SELECT r.course,s.revision FROM (SELECT DISTINCT course FROM review '+
    (only?'WHERE course=?':'')+') AS r LEFT JOIN review_stamp s ON s.course=r.course').all(...(only?[only]:[]))
  // Resolve all hits first. A miss at the head of a large page must not
  // evict another hit on that same page before the reader gets to use it.
  for(const stamp of stamps){
    const {course,revision}=stamp
    if(typeof revision==='string' && /^[A-F0-9]{32}$/u.test(revision)){
      stamp.key=course+'/'+revision
      stamp.hit=versions.get(stamp.key)
    }
  }
  for(const {course,key,hit} of stamps){
    let info=hit
    if(!info){
      for(const row of scanVersions(db,course))info=row
      if(!info)continue
    }
    if(key){
      versions.delete(key)
      versions.set(key,info)
      if(versions.size>1024)versions.delete(versions.keys().next().value)
    }
    yield info
  }
}

// A v1 writer can change the answer without advancing its timestamp.
// Walk the existing (course, question) index in the same order for all
// courses or one, without sorting or concatenating complete answer bodies.
function* scanVersions(db,only) {
  const rows=db.prepare('SELECT course,question,CAST(time AS TEXT) AS stamp,typeof(value) AS storage,CAST(value AS BLOB) AS bytes '+
    'FROM review '+(only?'WHERE course=? ':'')+'ORDER BY course,question')
  let current,hash,updated
  for(const {course,question,stamp,storage,bytes} of rows.iterate(...(only?[only]:[]))){
    if(course!==current){
      if(hash)yield {course:current,updated,hash:hash.digest('hex')}
      current=course
      hash=crypto.createHash('sha256')
      updated=0
    }
    // Include type and byte length: repairing a malformed cell can change
    // its meaning even when the JSON bytes and timestamp stay identical.
    hash.update(JSON.stringify([question,stamp,storage,bytes.length])).update(bytes)
    // Only a verified verdict can advance the course's display clock.
    if(storage==='text' && Number(stamp)>updated){
      const value=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.length).toString()
      updated=decodeReview({stamp,value})?.time??updated
    }
  }
  if(hash)yield {course:current,updated,hash:hash.digest('hex')}
}
