import crypto from 'node:crypto'
import {decodeReview} from './review-repair.mjs'

// Each course still owns exactly one stamp. Keep only the previous marker
// and the changed question's first character, never an answer or a change log.
// SQLite updates these for legacy writers too, as part of the same commit.
const touch=(owner,local,move)=>local?
  'INSERT INTO review_stamp(course,revision,initial) SELECT '+owner+'.course,hex(randomblob(16)),substr('+owner+'.question,1,1) '+
  (move?'WHERE OLD.course<>NEW.course OR OLD.question<>NEW.question ':'')+
  'ON CONFLICT(course) DO UPDATE SET prior=revision,revision=excluded.revision,initial=excluded.initial;':
  'INSERT INTO review_stamp(course,revision) VALUES('+owner+'.course,hex(randomblob(16))) '+
  'ON CONFLICT(course) DO UPDATE SET revision=excluded.revision;'
function definitions(local){
  return new Map([
    ['review_stamp','CREATE TABLE review_stamp(course TEXT PRIMARY KEY,revision TEXT NOT NULL'+(local?', prior TEXT, initial TEXT':'')+')'],
    ...['INSERT','DELETE','UPDATE'].map(op=>{
      const name='review_stamp_'+op.toLowerCase()
      // A move marks both owners. Two marks within the same course force
      // a full scan, because both the old and new ranges may have changed.
      return [name,'CREATE TRIGGER '+name+' AFTER '+op+' ON review BEGIN '+
        (op==='INSERT'?'':touch('OLD',local))+(op==='DELETE'?'':touch('NEW',local,op==='UPDATE'))+' END']
    }),
  ])
}
const schema=definitions(true),legacy=definitions(false)
const probes=new WeakMap()
function indexState(db){
  // Reuse the statement across a write batch, never its result. A rollback
  // or a schema change by an older client must be visible on the next call.
  let query=probes.get(db)
  if(!query){
    query=db.prepare("SELECT name,sql FROM sqlite_schema WHERE name COLLATE NOCASE IN ('review_stamp','review_stamp_insert','review_stamp_update','review_stamp_delete')")
    probes.set(db,query)
  }
  const objects=query.all()
  if(!objects.length)return 'absent'
  if(objects.length===schema.size){
    if(objects.every(({name,sql})=>schema.get(name)===sql))return 'ready'
    if(objects.every(({name,sql})=>legacy.get(name)===sql))return 'legacy'
  }
  return 'incomplete'
}

// Provision only as part of a real write. Existing rows and their tokens
// survive the exact known upgrade. Never edit an unrecognized schema.
export function indexReviewWrites(db) {
  if(!db.isTransaction)throw new Error('Review index changes require a write transaction.')
  const state=indexState(db)
  if(state==='absent'){
    for(const sql of schema.values())db.exec(sql)
    db.exec('INSERT INTO review_stamp(course,revision) SELECT course,hex(randomblob(16)) FROM review GROUP BY course')
  }else if(state==='legacy'){
    db.exec('ALTER TABLE review_stamp ADD COLUMN prior TEXT; ALTER TABLE review_stamp ADD COLUMN initial TEXT')
    for(const [name,sql] of schema)if(name!=='review_stamp'){
      db.exec('DROP TRIGGER main.'+name)
      db.exec(sql)
    }
  }
}

const versions=new Map()
const token=x=>typeof x==='string' && /^[A-F0-9]{32}$/u.test(x)
export function* reviewVersions(db,only) {
  const state=indexState(db)
  if(state!=='ready' && state!=='legacy'){
    for(const item of scanVersions(db,only))yield item.info
    return
  }
  const stamps=db.prepare('SELECT r.course,s.revision'+(state==='ready'?',s.prior,s.initial':'')+
    ' FROM (SELECT DISTINCT course FROM review '+(only?'WHERE course=?':'')+
    ') AS r LEFT JOIN review_stamp s ON s.course=r.course').all(...(only?[only]:[]))
  // Resolve all hits first, including when the page exceeds the LRU budget.
  for(const stamp of stamps)if(token(stamp.revision)){
    stamp.key=stamp.course+'/'+stamp.revision
    stamp.hit=versions.get(stamp.key)
    if(!stamp.hit && token(stamp.prior))stamp.previous=versions.get(stamp.course+'/'+stamp.prior)
  }
  for(const {course,key,hit,previous,initial} of stamps){
    let entry=hit
    if(!entry){
      // Missing predecessor, intervening changes or bad metadata require a
      // full read. A single mutation after a known snapshot affects one range.
      if(previous && typeof initial==='string' && /^[0-9a-f]$/u.test(initial)){
        const part=range(initial)
        const pieces=previous.pieces.slice()
        pieces[part]=undefined
        for(const row of scanVersions(db,course,part))pieces[part]=row.pieces[part]
        entry=assemble(course,pieces)
      }else{
        for(const row of scanVersions(db,course))entry=row
      }
      if(!entry)continue
    }
    if(key){
      versions.delete(key)
      versions.set(key,entry)
      if(versions.size>1024)versions.delete(versions.keys().next().value)
    }
    yield entry.info
  }
}

// The ordinary (course, question) index can seek each interval. Include
// non-hex v1 IDs in the same ordering as the fallback scan.
const edges='123456789abcdef'
function range(key){
  if(typeof key!=='string')return edges.length
  let i=0
  while(i<edges.length && key>=edges[i])i++
  return i
}
function assemble(course,pieces){
  const body=crypto.createHash('sha256')
  let updated=0
  pieces.forEach((piece,i)=>{
    if(!piece)return
    body.update(i+'/'+piece.hash+';')
    updated=Math.max(updated,piece.updated)
  })
  return {pieces,info:{course,updated,hash:body.digest('hex')}}
}

function* scanVersions(db,only,part) {
  const params=only?[only]:[]
  let filter=only?'WHERE course=? ':''
  if(part!==undefined){
    if(part>0){filter+='AND question>=? ';params.push(edges[part-1])}
    if(part<edges.length){filter+='AND question<? ';params.push(edges[part])}
  }
  const rows=db.prepare('SELECT course,question,CAST(time AS TEXT) AS stamp,typeof(value) AS storage,CAST(value AS BLOB) AS bytes '+
    'FROM review '+filter+'ORDER BY course,question')
  let current,pieces,hash,updated,index
  for(const {course,question,stamp,storage,bytes} of rows.iterate(...params)){
    const next=part??range(question)
    if(course!==current || next!==index){
      if(hash)pieces[index]={hash:hash.digest('hex'),updated}
      if(course!==current){
        if(pieces)yield assemble(current,pieces)
        current=course
        pieces=[]
      }
      hash=crypto.createHash('sha256')
      updated=0
      index=next
    }
    hash.update(JSON.stringify([question,stamp,storage,bytes.length])).update(bytes)
    if(storage==='text' && Number(stamp)>updated){
      const value=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.length).toString()
      updated=decodeReview({stamp,value})?.time??updated
    }
  }
  if(hash){
    pieces[index]={hash:hash.digest('hex'),updated}
    yield assemble(current,pieces)
  }
}
