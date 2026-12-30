// The two hosts share this module. Never accept database paths, chat JSON,
// model identities, executable tool calls or credentials from a browser.
import crypto, {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {validBinding, validRoot} from '../src/course-files.js'
import {reviewExercise} from '../src/retest-source.js'
import {noteSections} from './sections.mjs'
import {checkPluginPage,linkReviews,needsReviewLinks,queuedReview,unresolvedJournal} from './review-links.mjs'
import {evidenceTimes,mergeEvidence,noteVersion} from './evidence.mjs'
import {currentReviews, decideRepair, detectRepairs, ignoreOldVerdicts, recordProof, reconcileProofs, repairIndex, repairVersions,
  reviewChanges, reviewRule, sameJournal, withdrawn, validReview, storedReview} from './review-repair.mjs'
import {indexReviewWrites,reviewVersions} from './review-versions.mjs'
import {editDraft,finishDraft,finishPublishedDrafts,listDrafts} from './answer-drafts.mjs'
import {previousProjections} from './confidence-replay.mjs'
import {retestAnswerLimit} from '../src/answer-limits.js'
import {searchClassrooms} from './classroom-search.mjs'
import {advanceReplay,currentReceipt} from './source-revision.mjs'
export {validReview}

// Sources, row IDs and question IDs are already whole strings or bytes.
// Keep the same SHA-256 hex encoding on hosts without the one-shot API.
export const digest = typeof crypto.hash==='function'
  ? value=>crypto.hash('sha256',value,'hex')
  : value=>crypto.createHash('sha256').update(value).digest('hex')
const fold = value => process.platform === 'win32' ? value.toLowerCase() : value
const check = value => { if (!value) throw new Error('课堂同步数据无效或位置已变更。') }
const group = directory => fold(directory.replaceAll('\\','/'))
export const noteSource=directory=>digest('notes/'+group(directory))
const asTime = value => Number.isSafeInteger(value) && value >= 0
const validId = value => typeof value === 'string' && /^[a-f0-9-]{32,64}$/u.test(value)
const channels = ['desktop','plugin','notes']

// Bind submissions to the exercise shown, not its surrounding dialogue,
// grading, file date or sequence alone. Keep the original v1 ID unchanged.
export const exerciseVersion=({id,question,context,options,multiple})=>
  digest(JSON.stringify([id,question,context,options,multiple]))

export function workspaceKey(root) {
  check(typeof root === 'string' && path.isAbsolute(root) && !/^[\\/]{2}/u.test(root) && path.dirname(root) !== root)
  const resolved = fs.realpathSync.native(root)
  const st = fs.lstatSync(root)
  check(st.isDirectory() && !st.isSymbolicLink() && !path.relative(root,resolved))
  return digest(fold(resolved))
}

export function privateDirectory() {
  // Packaged Windows hosts can each see a different virtual AppData.
  // The user profile stays common across packaged and unpackaged hosts.
  return path.join(/* turbopackIgnore: true */ os.homedir(),'.learnharness','classroom-sync','v1')
}

function directoryOK(directory) {
  return typeof directory==='string' && validBinding({course:directory.split('/').at(-1),directory,topic:''})
}

function secureFile(file) {
  let stat
  try { stat = fs.lstatSync(file) } catch (e) { if (e.code==='ENOENT') return; throw e }
  check(stat.isFile() && !stat.isSymbolicLink() && stat.nlink===1)
}

function database(root, base, readOnly=false) {
  const key = workspaceKey(root)
  check(path.isAbsolute(base) && path.dirname(base)!==base && !/^[\\/]{2}/u.test(base))
  let existing=base
  while(!fs.existsSync(existing) && path.dirname(existing)!==existing)existing=path.dirname(existing)
  check(fs.lstatSync(existing).isDirectory() && !path.relative(fs.realpathSync.native(existing),existing))
  if(readOnly && !fs.existsSync(base))return null
  if(!readOnly)fs.mkdirSync(base,{recursive:true,mode:0o700})
  check(!path.relative(fs.realpathSync.native(base),base) && fs.lstatSync(base).isDirectory())
  const file=path.join(/* turbopackIgnore: true */ base,key+'.sqlite')
  for(const ext of ['','-journal','-wal','-shm']) secureFile(file+ext)
  if(readOnly && !fs.existsSync(file))return null
  // Lazy access keeps older non-DSH hosts and the browser bundle independent
  // of Node's built-in SQLite runtime. No downloaded native module is needed.
  const {DatabaseSync}=process.getBuiltinModule('node:sqlite')
  const db = new DatabaseSync(file,{allowExtension:false,readOnly})
  try {
    if(readOnly)db.exec('PRAGMA query_only=ON')
    else if (process.platform!=='win32') fs.chmodSync(file,0o600)
    // DatabaseSync waits on the host thread. Retry only at async boundaries,
    // after the current operation has committed or rolled back and closed.
    db.exec('PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;')
    const version=db.prepare('PRAGMA user_version').get().user_version
    check((!readOnly && version===0) || version===1)
    if (!version) {
      db.exec([
        'BEGIN IMMEDIATE',
        'CREATE TABLE IF NOT EXISTS course (id TEXT PRIMARY KEY, directory TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL)',
        'CREATE TABLE IF NOT EXISTS alias (dir TEXT PRIMARY KEY, course TEXT NOT NULL REFERENCES course(id))',
        'CREATE TABLE IF NOT EXISTS source (id TEXT PRIMARY KEY, course TEXT NOT NULL REFERENCES course(id), channel TEXT NOT NULL, revision INTEGER NOT NULL, updated INTEGER NOT NULL, hash TEXT NOT NULL, body TEXT NOT NULL)',
        'CREATE INDEX IF NOT EXISTS course_sources ON source(course)',
        'CREATE TABLE IF NOT EXISTS review (course TEXT NOT NULL REFERENCES course(id), question TEXT NOT NULL, time INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(course,question))',
        'PRAGMA user_version=1',
      ].join(';'))
      indexReviewWrites(db)
      db.exec('COMMIT')
    }
    return db
  } catch(error){ db.close();throw error }
}

// Analytics never bootstraps, republishes, reconciles or migrates a book.
// Only the two authoritative projections contain real attempts. A transferred
// answer is recorded once, by the classroom that eventually processed it.
const localDay=d=>[d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')

function readAttempts(root,base,now){
  const db=database(root,base,true)
  try {
    const records=new Map()
    let ignored=0
    const results=db?.prepare(`SELECT id,channel,revision,updated,
      CASE WHEN json_valid(body) THEN
        CASE WHEN json_type(body,'$.attempts')='array' THEN json_extract(body,'$.attempts') END
      END AS attempts
      FROM source WHERE channel IN ('desktop','plugin') ORDER BY rowid DESC`).iterate()
    for(const {attempts,...source} of results??[]){
      // A single unreadable legacy projection must not hide other courses.
      if(typeof attempts!=='string' || !attempts.startsWith('[')){ignored++;continue}
      const rows=JSON.parse(attempts)
      for(const row of rows){
        if(row?.grade==='skipped')continue
        if(!validId(row?.id) || !asTime(row.time) || row.time<946684800000 || row.time>now.getTime() || records.has(row.id)){
          ignored++
          continue
        }
        records.set(row.id,{source,time:row.time,grade:row.grade})
      }
    }
    return {ignored,records}
  } finally { db?.close() }
}

function heatmapReport({ignored,records},now){
  const hours=new Map()
  for(const {time,grade,source:{channel}} of records.values()){
    const date=new Date(time),stamp=localDay(date),hour=date.getHours()
    const key=stamp+'/'+hour+'/'+channel
    const bucket=hours.get(key)??{day:stamp,hour,channel,total:0,correct:0,ungraded:0}
    bucket.total++
    if(grade==='correct')bucket.correct++
    else if(!['incorrect','unknown','assisted','weak'].includes(grade))bucket.ungraded++
    hours.set(key,bucket)
  }
  return {today:localDay(now),zone:Intl.DateTimeFormat().resolvedOptions().timeZone,ignored,hours:[...hours.values()]}
}

export function classroomSearch(spaces,request,base=privateDirectory(),signal,resolveTarget){
  return searchClassrooms(spaces,request,{workspaceKey,digest,open:root=>database(root,base,true)},signal,resolveTarget)
}

// A background recovery can wait for a writer without repeatedly loading
// native transcripts. The actual export still takes its own transaction.
export function checkWriter(root,base=privateDirectory()){
  const db=database(root,base)
  try{db.exec('BEGIN IMMEDIATE; ROLLBACK')}finally{db.close()}
}

export function learningHeatmap(root,base=privateDirectory()){
  const now=new Date()
  return heatmapReport(readAttempts(root,base,now),now)
}

// Compare revisions only within the same source. A newer copy can add a
// verdict to an attempt while an older copy still holds unique attempts.
function newerSource(a,b){
  return a.id===b.id&&a.channel===b.channel&&
    (a.revision>b.revision||a.revision===b.revision&&a.updated>b.updated)
}

// Resolve roots from the host registry only. Merge a book after its read
// completes so an unavailable workspace never contributes a partial count.
// The UI receives the same hourly bins as a single book, never attempt IDs.
export async function allLearningHeatmap(roots,base=privateDirectory(),signal){
  const now=new Date(),books=new Set(),records=new Map()
  let ignored=0,unavailable=0,loaded=0
  for(const root of [...roots].sort()){
    if(loaded||unavailable)await new Promise(resolve=>setImmediate(resolve))
    signal?.throwIfAborted()
    let book
    try{
      const key=workspaceKey(root)
      if(books.has(key))continue
      books.add(key)
      book=readAttempts(root,base,now)
    }catch{unavailable++;continue}
    loaded++
    ignored+=book.ignored
    for(const [id,row] of book.records){
      const prior=records.get(id)
      if(prior)ignored++
      if(!prior||newerSource(row.source,prior.source))records.set(id,row)
    }
  }
  signal?.throwIfAborted()
  check(loaded)
  return {...heatmapReport({ignored,records},now),unavailable}
}

function change(db,fn,withinBatch=false){
  db.exec(withinBatch?'SAVEPOINT item':'BEGIN IMMEDIATE')
  try {
    const result=fn()
    db.exec(withinBatch?'RELEASE item':'COMMIT')
    return result
  } catch(error) {
    db.exec(withinBatch?'ROLLBACK TO item; RELEASE item':'ROLLBACK')
    throw error
  }
}

function validateReview(key,value) {
  check(validId(key) && validReview(value))
}

// An original-question retry changes only the shared review, never its
// source, pending classroom ticket or teacher's verdict. Check the visible
// winner and the exact exercise under the same writer lock as saveReview.
function recordRetest(db,course,version,{id,card,expected,outcome,answer}) {
  check(validId(id) && validId(version) && card && (expected===null || asTime(expected)))
  check(answer===undefined || (typeof answer==='string' && answer.trim() && answer.length<=retestAnswerLimit))
  check(outcome==='incorrect' || (outcome==='skipped' ? answer===undefined :
    (outcome==='independent' || outcome==='assisted') && answer!==undefined))
  const matches=contents(db,course).attempts.filter(q=>q.id===id)
  const q=matches[0]
  check(matches.length===1 && ['incorrect','unknown','weak','assisted','skipped'].includes(q.grade))
  // The original card never renders the lesson's topic. A pasted title
  // can contain words such as 答案 without giving away the exercise.
  // Teacher variations include that topic and still validate it separately.
  check(!reviewExercise({...q,topic:undefined}).error && exerciseVersion(q)===exerciseVersion({...card,id}))
  const prior=q.review
  // A client may have missed the receipt. Repeat a confirmed result only
  // for the identical exercise, with no new timestamp or second write.
  if(prior?.outcome===outcome && prior.answer===answer)return prior
  check(catalog(db,course)[0]?.version===version && (prior?.time??null)===expected &&
    prior?.outcome!=='independent')
  const time=Math.max(Date.now(),(expected??0)+1)
  // The visible predecessor was already checked in this transaction. A
  // legacy embedded result may have no separate review row to compare.
  const saved=saveReview(db,course,id,{time,outcome,...(answer!==undefined && {answer})})
  check(saved?.outcome===outcome && saved.answer===answer)
  return saved
}

function saveReview(db, course, key, value, expected, replay=false, origin) {
  validateReview(key,value)
  const stored=storedReview(db,course,key)
  // An unreadable winner must never acknowledge or replace a local retry.
  check(stored!==null)
  const rule=reviewRule(db,course,key,value,stored)
  if(rule.ignore) {
    if(replay)return
    if(!stored || rule.obsolete)throw Error('已订正的旧复测不能重复提交。')
    return stored
  }
  const prior=rule.obsolete?undefined:stored
  if (prior && !rule.confirmed && (prior.outcome==='independent' || prior.time>=value.time ||
    (prior.outcome===value.outcome && prior.answer===value.answer))){
    recordProof(db,course,key,value,origin,false)
    return prior
  }
  if (expected!==undefined && (prior?.time??null)!==expected) throw new Error('复测记录已更新，请刷新。')
  indexReviewWrites(db)
  db.prepare('INSERT OR REPLACE INTO review(course,question,time,value) VALUES(?,?,?,?)').run(course,key,value.time,JSON.stringify(value))
  recordProof(db,course,key,value,origin,true,prior)
  return value
}

const sourceHash=({directory,title,kind},payload,reviews)=>digest(JSON.stringify([directory,title,kind,payload,reviews]))

function serialize(snap,previous,saved) {
  const {rows,attempts,mastery,plan,progress,projection,noteFiles,reviews}=snap
  const payload=JSON.stringify({rows,attempts,mastery,plan,progress,projection,noteFiles,...evidenceTimes(snap,previous,saved)})
  check(Buffer.byteLength(payload)<=64*1024*1024)
  return {payload,hash:sourceHash(snap,payload,reviews)}
}

function matchesNotes(cached,noteFiles){
  if(cached?.channel!=='notes'||!noteFiles)return false
  const old=JSON.parse(cached.body).noteFiles
  return old && old.note.hash===noteFiles.note.hash && old.progress?.hash===noteFiles.progress?.hash
}

function publishNotes(db,root,snap,batch=false) {
  const {source,directory,noteFiles}=snap
  check(source===noteSource(directory))
  const lookup=(key=source)=>db.prepare('SELECT course,channel,hash,revision,updated,body FROM source WHERE id=?').get(key)
  const cached=lookup()
  if(matchesNotes(cached,noteFiles))return cached.course
  function commit(){
    // The scan can have been waiting for another publisher. Resolve the
    // course again under the writer lock and commit only what is on disk now.
    const owner=db.prepare('SELECT c.id,c.directory FROM alias a JOIN course c ON c.id=a.course WHERE a.dir=?').get(group(directory))
    check(!owner || group(owner.directory)===group(directory))
    const folder=noteFolder(root,directory)
    const verified=folder && readNotes(folder,directory)
    check(verified && verified.source===source)
    let previous=lookup()
    if(!previous && owner){
      // A registered move can change the path before either file arrives.
      // Carry the same visible notebook across that first publication so
      // a partial copy cannot erase progress or redate unchanged evidence.
      const parts=db.prepare("SELECT id AS source,rowid AS written,course,channel,? AS directory FROM source WHERE course=? AND channel='notes'").all(directory,owner.id)
      const [prior]=visibleNotes(db,parts)
      if(prior)previous=lookup(prior.source)
    }
    const saved=previous && JSON.parse(previous.body)
    // A paired course can briefly look like a standalone notebook while
    // its progress file is being restored. Keep the last confirmed pair.
    if(saved && !verified.noteFiles.progress){
      check(!saved.noteFiles?.progress && !saved.plan && saved.progress===undefined && !saved.mastery.length)
    }
    const fresh=noteVersion(verified,previous,saved)
    const {payload,hash}=serialize(fresh,previous,saved)
    return put(db,fresh,payload,hash)
  }
  return change(db,commit,batch)
}

// Open a write transaction only for actual changes. One broken or partially
// restored pair must not roll back the other notebooks in the same batch.
function publishNoteBatch(db,root,directories,registeredNote){
  const results=new Map(),changed=[]
  const lookup=db.prepare('SELECT channel,hash,body FROM source WHERE id=?')
  const stamp=db.prepare("SELECT hash FROM source WHERE id=? AND channel='notes'")
  for(const directory of directories){
    check(directoryOK(directory))
    try{
      const folder=noteFolder(root,directory)
      check(folder)
      const snap=readNotes(folder,directory,registeredNote)
      if(!snap){results.set(directory,null);continue}
      const old=lookup.get(snap.source)
      if(matchesNotes(old,snap.noteFiles))results.set(directory,old.hash)
      else changed.push(snap)
    }catch{ /* Absent results must be retried, never acknowledged. */ }
  }
  if(changed.length)change(db,()=>{
    for(const snap of changed){
      try{
        publishNotes(db,root,snap,true)
        results.set(snap.directory,stamp.get(snap.source).hash)
      }catch{ /* The failed notebook has its own savepoint. */ }
    }
  })
  return results
}

function normalizeSubmission(snap) {
  const {source, channel, directory, title, kind='teach', updated, revision, rows, attempts, mastery, reviews=[]}=snap
  check(channels.includes(channel) && validId(source) && directoryOK(directory) && typeof title==='string' && title.length>0 &&
    title.length<=512 && ['teach','practice'].includes(kind) && asTime(updated) && asTime(revision))
  check(Array.isArray(rows) && Array.isArray(attempts) && Array.isArray(mastery) &&
    rows.every(r=>typeof r.text==='string' && asTime(r.time) && ['user','teacher'].includes(r.who)) &&
    attempts.every(q=>validId(q.id) && typeof q.question==='string' && asTime(q.time)))
  check([snap.planTime,snap.progressTime].every(n=>n===undefined || asTime(n)))
  if(channel==='notes')return snap
  const projection=channel==='plugin' && [2,3].includes(snap.projection) ? snap.projection : undefined
  for(const entry of reviews)validateReview(entry.id,entry.review)
  return {...snap,kind,reviews,projection,noteFiles:undefined}
}

const needsPrevious=snap=>(snap.plan && snap.planTime==null) || (snap.progress && snap.progressTime==null)

// An evicted snapshot may still have a committed receipt. Only reuse it
// when the exact publication (including shared reviews) can be reproduced
// without consulting the previous row. A miss takes the normal write path.
export function pluginReplayMatches(snap,hash){
  if(snap.channel!=='plugin' || snap.projection!==3 || needsPrevious(snap))return false
  try{return serialize(normalizeSubmission(snap)).hash===hash}
  catch{return false} // Publish will report a per-session validation failure.
}

function publish(db, snap, target, root, receipt) {
  const submission=normalizeSubmission(snap)
  const {source,channel}=submission
  if(channel==='notes'){
    check(target===undefined)
    return publishNotes(db,root,snap)
  }
  const compare=needsPrevious(snap)
  const lookup=()=>db.prepare('SELECT course,channel,hash,revision'+(compare?',updated,body':'')+' FROM source WHERE id=?').get(source)
  // Idle refreshes are common in both hosts. Avoid blocking the other
  // writer for unchanged snapshots. Re-check all bindings under the lock.
  const cached=lookup()
  const serialized=serialize(submission,cached)
  if(cached && cached.revision>=submission.revision && cached.hash===serialized.hash && cached.channel===channel && (!target || cached.course===target) &&
    !needsReviewLinks(db,cached,submission)){
    const confirmed=currentReceipt(cached,submission,serialized.hash)
    if(receipt)receipt.hash=confirmed
    finishPublishedDrafts(db,cached.course,submission,confirmed)
    return cached.course
  }
  return change(db,()=>{
    const current=compare && lookup()
    const {payload,hash}=compare && current?.hash!==cached?.hash ? serialize(submission,current) : serialized
    const course=put(db,submission,payload,hash,target,receipt?.replacedHash)
    // A stale writer may have been rejected. Only attest this exact input,
    // inside the transaction, never a later publication from another host.
    const confirmed=currentReceipt(db.prepare('SELECT channel,hash,revision FROM source WHERE id=?').get(source),submission,hash)
    if(receipt)receipt.hash=confirmed
    finishPublishedDrafts(db,course,submission,confirmed)
    return course
  },receipt?.batch)
}

function publishLinks(db,id,snap,hash,origin) {
  linkReviews(db,id,snap,hash,origin,
    (key,review,owner)=>saveReview(db,id,key,review,undefined,true,owner))
}

function put(db, snap, payload, hash, target, replacedHash) {
  const {source,channel,directory,title,kind,updated,revision,attempts}=snap
  const origin=channel==='plugin' && snap.projection===3 ? {source,hash} : undefined
  const old=db.prepare('SELECT course,channel,revision,hash FROM source WHERE id=?').get(source)
  const mapped=db.prepare('SELECT course FROM alias WHERE dir=?').get(group(directory))
  if(target!==undefined){
    check(channel==='desktop' && validId(target) && db.prepare('SELECT 1 FROM course WHERE id=?').get(target))
    check((!old || old.course===target) && (!mapped || mapped.course===target))
  }
  let previous,priorBody
  if(old){
    check(old.channel===channel)
    if(old.hash===hash){
      advanceReplay(db,old,snap)
      // Older books can have the exact source hash but no shared review.
      // Backfill only the associations, without replacing the source body.
      if(channel!=='notes' && needsReviewLinks(db,old,snap))publishLinks(db,old.course,snap,hash,origin)
      return old.course
    }
    if(old.revision>revision)return old.course
    if(channel==='plugin'){
      if(replacedHash && old.hash!==replacedHash)return old.course
      if(snap.projection){
        priorBody=db.prepare('SELECT body FROM source WHERE id=?').get(source).body
        previous=JSON.parse(priorBody)
      }
      // The opening row omits its directory. At the same revision an
      // upgrade must match both the original transcript and a known binding.
      if(old.revision===revision){
        if(!previous || mapped?.course!==old.course)return old.course
        const upgrade=(previous.projection??1)<snap.projection && sameJournal(previous,snap.rows)
        const rewrite=snap.projection===3 && previous.projection===3 && replacedHash===old.hash
        if(!upgrade && !rewrite){
          // A cold start has no prior in-memory receipt. Correct only a
          // byte-identical legacy publication, including its shared reviews
          // and course binding, using the host's own committed answer rows.
          if(snap.projection!==3 || previous.projection!==3 || needsPrevious(snap))return old.course
          let verified=false
          for(const legacy of previousProjections(snap)){
            const expected=serialize(legacy)
            if(expected.payload===priorBody && expected.hash===old.hash){verified=true;break}
          }
          if(!verified)return old.course
        }
      }
      // A sequence number is not proof that a rewritten card is the same
      // exercise. Keep the verified book and surface a conflict instead of
      // silently assigning an existing cross-device review to a new question.
      if(previous && snap.projection===3 &&
        !sameJournal(previous,snap.rows.slice(0,previous.rows.length))){
        const incoming=new Map(attempts.map(q=>[q.id,q]))
        const reviewed=db.prepare('SELECT 1 FROM review WHERE course=? AND question=?')
        let uncertain
        for(const prior of previous.attempts){
          const next=incoming.get(prior.id)
          if(next && exerciseVersion(next)===exerciseVersion(prior))continue
          if(reviewed.get(old.course,prior.id) || queuedReview(db,old.course,prior.id))return old.course
          uncertain??=unresolvedJournal(db,old.course,source,body=>sourceHash(snap,body,[]))
          if(uncertain)return old.course
        }
      }
    }
    check(!mapped || mapped.course===old.course)
  }
  const id=old?.course || mapped?.course || target || randomUUID()
  if(!old && !mapped && !target) db.prepare('INSERT INTO course VALUES (?,?,?,?)').run(id,directory,title,kind)
  if(!mapped) db.prepare('INSERT INTO alias VALUES (?,?)').run(group(directory),id)
  // A human-readable folder may change. Keep old paths as aliases so that
  // an existing DSH native session remains attached to exactly one course.
  if (channel==='desktop' || (channel==='plugin' && !db.prepare("SELECT 1 FROM source WHERE course=? AND channel='desktop'").get(id))) {
    if(mapped||old||target)rememberNotebook(db,id,directory)
    db.prepare('UPDATE course SET directory=?, title=?, kind=? WHERE id=?').run(directory,title,kind,id)
  }
  db.prepare('INSERT OR REPLACE INTO source VALUES(?,?,?,?,?,?,?)').run(source,id,channel,revision,updated,hash,payload)
  if(previous && (previous.projection??1)===1)detectRepairs(db,id,previous,snap,()=>contents(db,id).attempts)
  if(previous && (previous.projection??1)<3 && snap.projection===3 && snap.ignoredReviews?.length){
    // Shared reviews were included in the source hash, but not its stored
    // body. Prove the old association before overriding any shared outcome.
    let emitted=snap.legacyReviews
    if(emitted && old.revision<revision){
      // The first replay may already include more reviews. Use timestamps
      // only to narrow the candidates. The complete hash must still match.
      const times=new Set(previous.rows.map(row=>row.time))
      emitted=emitted.filter(({review})=>times.has(review.time))
    }
    const verified=emitted?.length && old.hash===sourceHash(snap,priorBody,emitted)
    ignoreOldVerdicts(db,id,previous,snap,verified)
  }
  if(origin && previous?.projection===3)reconcileProofs(db,id,snap,old.hash,hash,
    (key,review,owner)=>saveReview(db,id,key,review,undefined,true,owner))
  for(const q of attempts)if(q.review)saveReview(db,id,q.id,q.review,undefined,true,origin)
  if(channel!=='notes')publishLinks(db,id,snap,hash,origin)
  return id
}

// Switching back to a previous folder need not rewrite that notebook. A
// later move must remember the last bound source, not the highest mtime.
// This optional pointer is created only on a move with existing notes;
// older v1 readers can continue to use the unmodified sources and aliases.
function rememberNotebook(db,id,next){
  const old=db.prepare('SELECT directory FROM course WHERE id=?').get(id)
  if(!old || group(old.directory)===group(next))return
  const source=noteSource(old.directory)
  if(!db.prepare("SELECT 1 FROM source WHERE id=? AND course=? AND channel='notes'").get(source,id))return
  db.exec('CREATE TABLE IF NOT EXISTS note_origin (course TEXT PRIMARY KEY REFERENCES course(id),source TEXT NOT NULL)')
  db.prepare('INSERT OR REPLACE INTO note_origin VALUES (?,?)').run(id,source)
}

// A desktop rename retains its former aliases and immutable note sources.
// Once the current folder is verified, only that notebook contributes to
// the view, teacher context and version. Older books have no move pointer.
function visibleNotes(db,parts){
  const selected=new Map()
  let origins
  for(const part of parts){
    if(part.channel!=='notes')continue
    const old=selected.get(part.course)
    if(!old){selected.set(part.course,part);continue}
    const current=noteSource(part.directory)
    if(old.source===current)continue
    if(part.source===current){selected.set(part.course,part);continue}
    if(!origins){
      const exists=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='note_origin'").get()
      origins=new Map(exists?db.prepare('SELECT course,source FROM note_origin').all().map(r=>[r.course,r.source]):[])
    }
    const last=origins.get(part.course)
    if(part.source===last || (old.source!==last && part.written>old.written))selected.set(part.course,part)
  }
  return parts.filter(part=>part.channel!=='notes'||selected.get(part.course)===part)
}

// Read the revision and the bytes it certifies in one SQLite snapshot.
// A view, decision or batch may already own the surrounding transaction.
function readCatalog(db,only) {
  if(db.isTransaction)return catalog(db,only)
  db.exec('BEGIN')
  try{return catalog(db,only)}finally{db.exec('COMMIT')}
}

function catalog(db,only) {
  const values=only?[only]:[]
  const rows=db.prepare('SELECT c.*,s.course,s.id AS source,s.rowid AS written,s.channel,s.hash,s.updated FROM course c JOIN source s ON s.course=c.id '+
    (only?'WHERE c.id=? ':'')+'ORDER BY s.id').all(...values)
  const map=new Map()
  for (const {id,directory,title,kind,channel,updated,hash} of visibleNotes(db,rows)) {
    const info=map.get(id) || {id,directory,title,kind,channels:[],updated:0,version:''}
    info.version+=hash
    info.updated=Math.max(info.updated,updated)
    if(!info.channels.includes(channel)) info.channels.push(channel)
    map.set(id,info)
  }
  for(const {course,updated,hash} of reviewVersions(db,only)){
    const row=map.get(course)
    if(!row)continue
    row.version+=hash
    row.updated=Math.max(updated,row.updated)
  }
  for(const {course,serial} of repairVersions(db,only)){
    const item=map.get(course)
    if(item)item.version+='/repair/'+serial
  }
  for(const item of map.values()) item.version=digest(JSON.stringify([item.version,item.title,item.directory]))
  return [...map.values()].sort((a,b)=>b.updated-a.updated || a.id.localeCompare(b.id))
}

function courseParts(db,id,exclude) {
  const sql='SELECT s.id,s.id AS source,s.rowid AS written,s.course,c.directory,s.channel,s.updated,s.body '+
    'FROM source s JOIN course c ON c.id=s.course WHERE s.course=? AND s.id<>?'
  const parts=db.prepare(sql).all(id,exclude||'')
  if(parts.length>1){
    // Normal writes have a safe clock and ASCII source key. Sort references
    // instead of copying entire transcripts through SQLite's temp sorter.
    // Let SQLite handle legacy keys or mixed storage types in its own order.
    if(parts.some(p=>!validId(p.id) || !asTime(p.updated)))
      return visibleNotes(db,db.prepare(sql+' ORDER BY s.updated,s.id').all(id,exclude||''))
    parts.sort((a,b)=>a.updated-b.updated || (a.id<b.id?-1:a.id>b.id?1:0))
  }
  return visibleNotes(db,parts)
}

// The desktop retest picker needs exercise evidence, not a rendered
// transcript or a catalog version. Parse each visible source once.
function retestQuestions(db,id,exclude) {
  const all=[]
  for(const part of courseParts(db,id,exclude)){
    const {attempts}=JSON.parse(part.body)
    for(const attempt of attempts)all.push(attempt)
  }
  return all
}

export const reviewBatchSize=16

// A committed receipt can only refer to the source read under this
// writer lock. Rebuild the lookup for each short transaction. Match
// the earliest occurrence exactly as contents(...).attempts.find did.
function questionIndex(db,id) {
  const index=new Map()
  for(const attempt of retestQuestions(db,id)){
    const prior=index.get(attempt.id)
    if(!prior || attempt.time<prior.time)index.set(attempt.id,attempt)
  }
  return index
}

function deliverOne(db,id,attempt,key,value,binding) {
  check(attempt)
  if(binding && binding!==exerciseVersion(attempt))return
  return saveReview(db,id,key,value,undefined,true)??currentReviews(db,id).get(key)
}

function deliverReviews(db,id,items) {
  check(items.length>0 && items.length<=reviewBatchSize)
  return change(db,()=>{
    const index=questionIndex(db,id)
    const delivered=new Map()
    for(const {key,value,binding} of items){
      const question=index.get(key)
      if(!question)continue // A later source may still supply this exercise.
      try {
        const winner=change(db,()=>deliverOne(db,id,question,key,value,binding),true)
        delivered.set(key,winner)
      }catch(error){
        // Invalid old data affects only this item. A database failure
        // rolls back the entire transaction, including earlier receipts.
        if(error?.code==='ERR_SQLITE_ERROR')throw error
      }
    }
    return delivered
  })
}

function resolveReviewState(repairs,reviews,questions,local,bindings) {
  const revoked=new Set()
  for(const [key,entry] of repairs)if(withdrawn(entry,local[key]))revoked.add(key)
  if(bindings)for(const attempt of questions){
    const expected=bindings[attempt.id]
    if(expected && expected!==exerciseVersion(attempt))revoked.add(attempt.id)
  }
  return {reviews,revoked:[...revoked]}
}

function contents(db,id,exclude,owner,forLesson=false) {
  const rows=[], attempts=[], mastery=[]
  const winners={}
  const noteRecovery={}
  const parts=courseParts(db,id,exclude)
  const repairs=repairIndex(db,id)
  const damaged=new Set()
  const reviews=currentReviews(db,id,repairs,damaged)
  // Use the same winner for both views. Absence of a shared row preserves
  // a legitimate embedded verdict. A damaged row or explicit withdrawal
  // must not fall back to the very same verdict it invalidated.
  const resolve=attempt=>{
    const review=reviews.get(attempt.id)
    if(review)return review
    if(attempt.review && !damaged.has(attempt.id) && validReview(attempt.review) &&
      !withdrawn(repairs.get(attempt.id),attempt.review))return attempt.review
  }
  for(const part of parts) {
    const x=JSON.parse(part.body)
    if(part.channel==='notes')for(const key of ['note','progress']){
      const flag=x.noteFiles?.[key]?.recovery
      if(flag==='older' || (flag==='same' && !noteRecovery[key]))noteRecovery[key]=flag
    }
    // Main publishes a transcript, mastery evidence and structured attempts
    // for the same exercise. Only the last is an authoritative submission.
    // Keep the complete book for the learner and for explicit retests.
    const summarize=forLesson && part.channel==='desktop'
    for(const row of x.rows) {
      if(summarize && ['question','answer','feedback'].includes(row.tag))continue
      rows.push({...row,channel:part.channel})
    }
    for(const attempt of x.attempts) {
      // The shared winner has already resolved time ties, corrections
      // and alternate proofs. An embedded v1 copy is only a fallback.
      const review=resolve(attempt)
      if(review)attempt.review=review
      else if(attempt.review!==undefined)delete attempt.review
      attempts.push({...attempt,channel:part.channel})
    }
    if(!summarize)for(const m of x.mastery) mastery.push(m)
    mergeEvidence(winners,part,x)
  }
  // Do not duplicate the open session's dialogue or scores in the other
  // classroom's context. But excluding it from a contested field would
  // resurrect an older plan whenever the learner opens the newest session.
  const hasPlan=!!winners.plan, hasProgress=!!winners.progress
  const reopened=[]
  const changed=owner && (damaged.size || repairs.size || [...reviews.values()].some(r=>r.outcome!=='independent'))
  if(exclude && (hasPlan || hasProgress || changed)){
    const own=db.prepare('SELECT id,channel,updated,hash,body FROM source WHERE course=? AND id=?').get(id,exclude)
    if(own){
      const content=JSON.parse(own.body)
      if(hasPlan || hasProgress)mergeEvidence(winners,own,content)
      // An omitted native session contributes only verified withdrawals,
      // never its answers, feedback or duplicate rows. The caller checks
      // either the publication receipt or the live exercise before use.
      if(changed && own.channel==='plugin' && (owner===true || owner===own.hash))for(const q of content.attempts){
        if(q.review?.outcome!=='independent' || !validReview(q.review) || resolve(q)?.outcome==='independent')continue
        const {id,time,question,options,multiple,topic,grade}=q
        reopened.push({id,time,question,options,multiple,topic,grade})
      }
    }
  }
  const plan=hasPlan?winners.plan.value:undefined, progress=hasProgress?winners.progress.value:undefined
  const byTime=(a,b)=>a.time-b.time
  return {rows:rows.sort(byTime),attempts:attempts.sort(byTime),mastery:mastery.sort(byTime),plan,progress,
    ...(reopened.length && {reopened}),...(Object.keys(noteRecovery).length && {noteRecovery}),reviews:Object.fromEntries(reviews)}
}

export function withBook(root,callback,base=privateDirectory()){
  const db=database(root,base)
  const byPath=directory=>db.prepare('SELECT course FROM alias WHERE dir=?').get(group(directory))?.course
  const bySource=source=>db.prepare('SELECT course FROM source WHERE id=?').get(source)?.course
  let noteQuery
  const registeredNote=directory=>{
    // Registration follows the course across an authoritative rename. The
    // current path may still be waiting for its first complete copy.
    noteQuery??=db.prepare("SELECT c.id,c.directory,EXISTS(SELECT 1 FROM source s WHERE s.course=c.id AND s.channel='notes') AS registered FROM alias a JOIN course c ON c.id=a.course WHERE a.dir=?")
    const owner=noteQuery.get(group(directory))
    if(owner && (owner.registered || group(owner.directory)!==group(directory)))return owner
  }
  const pluginMatch=(source,hash)=>db.prepare("SELECT course,channel,hash,revision FROM source WHERE id=? AND channel='plugin' AND hash=?").get(source,hash)
  function publishPlugin(snap,previousHash,replacedHash,batch=false){
    check(snap.channel==='plugin' && validId(snap.source))
    const match=previousHash && pluginMatch(snap.source,previousHash)
    if(match && match.revision>=snap.revision && !needsReviewLinks(db,match,snap)){
      const hash=currentReceipt(match,snap,previousHash)
      finishPublishedDrafts(db,match.course,snap,hash)
      return {course:match.course,hash}
    }
    const receipt={replacedHash,batch}
    const course=publish(db,snap,undefined,root,receipt)
    return {course,hash:receipt.hash}
  }
  try {
    return callback({
      byPath,bySource,
      drafts:(id,command,native)=>{
        check(validId(id))
        if(command?.op!=='list')return change(db,()=>editDraft(db,id,command,native))
        db.exec('BEGIN')
        try{return listDrafts(db,id,native)}finally{db.exec('COMMIT')}
      },
      finishDraft:(id,source,occurrence)=>finishDraft(db,id,source,occurrence),
      noteIndex:output=>{
        check(validRoot(output))
        const index=new Map()
        // An empty digest marks a retired binding, including a path which
        // never had a notebook. Never cache it as an unrelated folder:
        // switching back can make unchanged bytes eligible for import.
        const parent=group(output)
        for(const row of db.prepare('SELECT a.dir,c.directory FROM alias a JOIN course c ON c.id=a.course WHERE a.dir<>c.directory').iterate()){
          if(row.dir!==group(row.directory) && path.posix.dirname(row.dir)===parent)index.set(noteSource(row.dir),'')
        }
        for(const row of db.prepare("SELECT s.id,s.hash,c.directory FROM source s JOIN course c ON c.id=s.course WHERE s.channel='notes'").iterate()){
          // Historical aliases remain readable, but a desktop move retires
          // the old path from the list of expected files.
          if(group(path.posix.dirname(row.directory))===parent && noteSource(row.directory)===row.id)
            index.set(row.id,row.hash)
        }
        return index
      },
      publishNoteBatch:directories=>publishNoteBatch(db,root,directories,registeredNote),
      scanNotes:(output,onFailure)=>scanNotes(root,output,onFailure,registeredNote),
      refreshNotes:(id,directory)=>{
        // A lesson can be opened directly without first loading the
        // catalog. Check only its previously verified notebook, never an
        // unregistered path or every other course on each foreground poll.
        check(validId(id) && directoryOK(directory))
        const owner=registeredNote(directory)
        if(owner?.id!==id || group(owner.directory)!==group(directory))return
        const folder=noteFolder(root,directory)
        const snap=folder && readNotes(folder,directory)
        check(snap)
        publishNotes(db,root,snap)
      },
      reviews:id=>Object.fromEntries(currentReviews(db,id)),
      reviewState:(id,local,bindings)=>{
        db.exec('BEGIN')
        try{
          const repairs=repairIndex(db,id)
          const reviews=Object.fromEntries(currentReviews(db,id,repairs))
          return resolveReviewState(repairs,reviews,bindings?retestQuestions(db,id):[],local,bindings)
        }finally{db.exec('COMMIT')}
      },
      // Both the exercise and its latest result must come from one read
      // snapshot. The resolver uses only captured values after COMMIT.
      retestSnapshot:(id,exclude)=>{
        db.exec('BEGIN')
        try{
          const repairs=repairIndex(db,id)
          const reviews=Object.fromEntries(currentReviews(db,id,repairs))
          // Bindings are only issued for foreign questions. The local
          // desktop question ID already includes the complete exercise.
          const questions=retestQuestions(db,id,exclude)
          for(const attempt of questions)delete attempt.review
          questions.sort((a,b)=>a.time-b.time)
          return {questions,resolve:(local,bindings)=>resolveReviewState(repairs,reviews,questions,local,bindings)}
        }finally{db.exec('COMMIT')}
      },
      // A local retry may be older than a provisional plugin pass. The
      // losing attempt is still real evidence if that pass is withdrawn.
      // A proven correction acknowledges the delivery without replaying it.
      deliverReview:(id,key,value,binding)=>change(db,()=>
        deliverOne(db,id,questionIndex(db,id).get(key),key,value,binding)),
      deliverReviews:(id,items)=>deliverReviews(db,id,items),
      corrections:id=>reviewChanges(db,id),
      decide:(id,version,serial,decision)=>change(db,()=>{
        check(validId(id) && version && catalog(db,id)[0]?.version===version)
        decideRepair(db,id,serial,decision)
      }),
      list:()=>readCatalog(db),
      publish:(snap,target)=>publish(db,snap,target,root),
      desktopIndex:()=>new Map(db.prepare("SELECT id,course,hash,revision FROM source WHERE channel='desktop'").all()
        .map(({id,course,hash,revision})=>[id,{course,hash,revision}])),
      publishDesktop:(snap,target)=>{
        check(snap.channel==='desktop')
        const receipt={}
        const course=publish(db,snap,target,root,receipt)
        return {course,hash:receipt.hash}
      },
      checkPluginPage:items=>checkPluginPage(db,items),
      pluginMatches:(source,hash)=>!!(hash && pluginMatch(source,hash)),
      publishPlugin,
      batchPlugins:run=>{
        const receipts=[]
        change(db,()=>run({
          publishPlugin:(snap,previousHash,replacedHash)=>publishPlugin(snap,previousHash,replacedHash,true),
          afterCommit:fn=>receipts.push(fn),
        }))
        for(const confirm of receipts)confirm()
      },
      version:id=>readCatalog(db,id)[0]?.version,
      view:(id,exclude,owner,{forLesson=false}={})=>{
        if(!validId(id))return
        db.exec('BEGIN')
        try {
          const meta=catalog(db,id)[0]
          return meta ? {...meta,...contents(db,id,exclude,owner,forLesson)} : undefined
        } finally {db.exec('COMMIT')}
      },
      review:(id,key,value,expected)=>change(db,()=>{
        check(contents(db,id).attempts.some(q=>q.id===key))
        return saveReview(db,id,key,value,expected)
      }),
      recordRetest:(id,version,payload)=>change(db,()=>recordRetest(db,id,version,payload)),
    })
  } finally {db.close()}
}

export function noteFolder(root,relative) {
  let dir=root
  for(const part of relative.split('/')){
    dir=path.join(/* turbopackIgnore: true */ dir,part)
    const stat=fs.lstatSync(dir,{throwIfNoEntry:false})
    if(!stat)return
    check(stat.isDirectory() && !stat.isSymbolicLink() && !path.relative(fs.realpathSync.native(dir),dir))
  }
  return dir
}

// An independent lesson may have notes but no progress file. Only a managed
// block or a valid paired file qualifies. Nothing is created in the workspace.
function readNotes(folder,directory,registeredNote) {
  const files=['课堂笔记.md','学习进度.md'].map(name=>path.join(/* turbopackIgnore: true */ folder,name))
  const stats=files.map(file=>fs.lstatSync(file,{throwIfNoEntry:false}))
  // During a partial restore a paired notebook can look exactly like an
  // unrelated folder. Check only the source binding, not its stored body.
  // A directory retained as an alias after a rename is no longer expected.
  const owner=registeredNote?.(directory)
  if(owner && group(owner.directory)!==group(directory))return
  if(!stats[0] && !stats[1] && !owner)return
  const read=i=>{
    const stat=stats[i]
    check(stat?.isFile() && stat.nlink===1 && stat.size<=2*1024*1024 && !stat.isSymbolicLink())
    const bytes=fs.readFileSync(files[i])
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
    check(!text.includes('\0') && bytes.length===stat.size)
    return {text,time:Math.max(0,Math.trunc(stat.mtimeMs)),hash:digest(bytes)}
  }
  const note=read(0)
  const progress=stats[1] && read(1)
  if(progress)check(/^<!-- learnharness:course:v1 -->(?:\r?\n|$)/u.test(progress.text))
  else if(!/<!-- DSHLearn:begin -->[\s\S]*?<!-- DSHLearn:end -->/u.test(note.text)){
    check(!owner)
    return
  }
  // Detect replacement or edits during this read. Busy files are reported
  // to the caller and will be scanned again on the next refresh.
  for(const [i,file] of files.entries()){
    const after=fs.lstatSync(file,{throwIfNoEntry:false})
    check(['dev','ino','size','mtimeMs','ctimeMs','nlink'].every(key=>stats[i]?.[key]===after?.[key]))
  }
  const stamp=Math.max(note.time,progress?.time||0)
  const source=noteSource(directory), title=directory.split('/').at(-1)
  const parsed=noteSections(progress?.text.replace(/^<!-- learnharness:course:v1 -->\r?\n?/u,'')||'')
  const visible=note.text.replace(/<!-- DSHLearn:(?:begin|end) -->/gu,'').trim()
  const fileInfo=({hash,time})=>({hash,time})
  return {source,channel:'notes',directory,title,revision:stamp,updated:stamp,
    noteFiles:{note:fileInfo(note),progress:progress && fileInfo(progress)},
    rows:visible?[{id:source,who:'teacher',time:note.time,text:visible,tag:'note'}]:[],
    plan:parsed.plan,progress:parsed.progress,attempts:[],
    ...(parsed.plan && {planTime:progress.time}),...(parsed.progress && {progressTime:progress.time}),
    mastery:parsed.detail?[{time:progress.time,name:title,correct:null,detail:parsed.detail}]:[]}
}

export function scanNotes(root,output='DSHLearn',onFailure,registeredNote) {
  workspaceKey(root)
  check(validRoot(output))
  const dir=noteFolder(root,output)
  if(!dir)return []
  const result=[]
  // Learner directories exist only at runtime, outside the packaged app.
  for(const candidate of fs.readdirSync(/* turbopackIgnore: true */ dir,{withFileTypes:true})){
    const directory=output+'/'+candidate.name
    if(!candidate.isDirectory() || candidate.isSymbolicLink() || !directoryOK(directory))continue
    const folder=path.join(/* turbopackIgnore: true */ dir,candidate.name)
    try {
      check(!path.relative(fs.realpathSync.native(folder),folder))
      const snapshot=readNotes(folder,directory,registeredNote)
      if(snapshot)result.push(snapshot)
    } catch { onFailure?.() }
  }
  return result
}
