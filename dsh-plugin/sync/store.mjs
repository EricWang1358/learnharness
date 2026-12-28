// The two hosts share this module. Never accept database paths, chat JSON,
// model identities, executable tool calls or credentials from a browser.
import {createHash, randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {validBinding, validRoot} from '../src/course-files.js'
import {noteSections} from './sections.mjs'
import {evidenceTimes,mergeEvidence} from './evidence.mjs'
import {currentReviews, decideRepair, detectRepairs, repairIndex, repairVersions,
  reviewChanges, reviewRule, sameJournal, withdrawn} from './review-repair.mjs'

export const digest = value => createHash('sha256').update(value).digest('hex')
const fold = value => process.platform === 'win32' ? value.toLowerCase() : value
const check = value => { if (!value) throw new Error('课堂同步数据无效或位置已变更。') }
const group = directory => fold(directory.replaceAll('\\','/'))
const asTime = value => Number.isSafeInteger(value) && value >= 0
const validId = value => typeof value === 'string' && /^[a-f0-9-]{32,64}$/u.test(value)
const channels = ['desktop','plugin','notes']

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

function database(root, base) {
  const key = workspaceKey(root)
  check(path.isAbsolute(base) && path.dirname(base)!==base && !/^[\\/]{2}/u.test(base))
  let existing=base
  while(!fs.existsSync(existing) && path.dirname(existing)!==existing)existing=path.dirname(existing)
  check(fs.lstatSync(existing).isDirectory() && !path.relative(fs.realpathSync.native(existing),existing))
  fs.mkdirSync(base,{recursive:true,mode:0o700})
  check(!path.relative(fs.realpathSync.native(base),base) && fs.lstatSync(base).isDirectory())
  const file=path.join(/* turbopackIgnore: true */ base,key+'.sqlite')
  for(const ext of ['','-journal','-wal','-shm']) secureFile(file+ext)
  // Lazy access keeps older non-DSH hosts and the browser bundle independent
  // of Node's built-in SQLite runtime. No downloaded native module is needed.
  const {DatabaseSync}=process.getBuiltinModule('node:sqlite')
  const db = new DatabaseSync(file,{allowExtension:false})
  try {
    if (process.platform!=='win32') fs.chmodSync(file,0o600)
    db.exec('PRAGMA busy_timeout=1250; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;')
    const version=db.prepare('PRAGMA user_version').get().user_version
    check(version===0 || version===1)
    if (!version) db.exec([
      'BEGIN IMMEDIATE',
      'CREATE TABLE IF NOT EXISTS course (id TEXT PRIMARY KEY, directory TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS alias (dir TEXT PRIMARY KEY, course TEXT NOT NULL REFERENCES course(id))',
      'CREATE TABLE IF NOT EXISTS source (id TEXT PRIMARY KEY, course TEXT NOT NULL REFERENCES course(id), channel TEXT NOT NULL, revision INTEGER NOT NULL, updated INTEGER NOT NULL, hash TEXT NOT NULL, body TEXT NOT NULL)',
      'CREATE INDEX IF NOT EXISTS course_sources ON source(course)',
      'CREATE TABLE IF NOT EXISTS review (course TEXT NOT NULL REFERENCES course(id), question TEXT NOT NULL, time INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(course,question))',
      'PRAGMA user_version=1',
      'COMMIT',
    ].join(';'))
    return db
  } catch(error){ db.close();throw error }
}

function change(db,fn){
  db.exec('BEGIN IMMEDIATE')
  try {
    const result=fn()
    db.exec('COMMIT')
    return result
  } catch(error) { db.exec('ROLLBACK');throw error }
}

function saveReview(db, course, key, value, expected, replay=false) {
  check(validId(key) && asTime(value.time) && ['independent','assisted','skipped','incorrect'].includes(value.outcome))
  check(value.answer===undefined || (typeof value.answer==='string' && value.answer.length<=32000))
  const old=db.prepare('SELECT value FROM review WHERE course=? AND question=?').get(course,key)
  const stored=old && JSON.parse(old.value)
  const rule=reviewRule(db,course,key,value,stored)
  if(rule.ignore) {
    if(replay)return
    if(!stored || rule.obsolete)throw Error('已订正的旧复测不能重复提交。')
    return stored
  }
  const prior=rule.obsolete?undefined:stored
  if (prior && !rule.confirmed && (prior.outcome==='independent' || prior.time>=value.time ||
    (prior.outcome===value.outcome && prior.answer===value.answer))) return prior
  if (expected!==undefined && (prior?.time??null)!==expected) throw new Error('复测记录已更新，请刷新。')
  db.prepare('INSERT OR REPLACE INTO review(course,question,time,value) VALUES(?,?,?,?)').run(course,key,value.time,JSON.stringify(value))
  return value
}

function publish(db, snap, target) {
  const {source, channel, directory, title, kind='teach', updated, revision, rows, attempts, mastery, plan, progress, reviews=[]}=snap
  check(channels.includes(channel) && validId(source) && directoryOK(directory) && typeof title==='string' && title.length>0 &&
    title.length<=512 && ['teach','practice'].includes(kind) && asTime(updated) && asTime(revision))
  check(Array.isArray(rows) && Array.isArray(attempts) && Array.isArray(mastery) &&
    rows.every(r=>typeof r.text==='string' && asTime(r.time) && ['user','teacher'].includes(r.who)) &&
    attempts.every(q=>validId(q.id) && typeof q.question==='string' && asTime(q.time)))
  check([snap.planTime,snap.progressTime].every(n=>n===undefined || asTime(n)))
  const projection=channel==='plugin' && snap.projection===2 ? 2 : undefined
  const compare=(plan || progress) && (channel==='notes' || (plan && snap.planTime==null) ||
    (progress && snap.progressTime==null))
  const lookup=()=>db.prepare('SELECT course,channel,hash'+(compare?',updated,body':'')+' FROM source WHERE id=?').get(source)
  function serialize(previous) {
    const payload=JSON.stringify({rows,attempts,mastery,plan,progress,projection,...evidenceTimes(snap,previous)})
    check(Buffer.byteLength(payload)<=64*1024*1024)
    return {payload,hash:digest(JSON.stringify([directory,title,kind,payload,reviews]))}
  }
  // Idle refreshes are common in both hosts. Avoid blocking the other
  // writer for unchanged snapshots. Re-check all bindings under the lock.
  const cached=lookup()
  const serialized=serialize(cached)
  if(cached && cached.hash===serialized.hash && cached.channel===channel && (!target || cached.course===target))return cached.course
  return change(db,()=>{
    const current=compare && lookup()
    const {payload,hash}=compare && current?.hash!==cached?.hash ? serialize(current) : serialized
    return put(db,{...snap,kind,reviews,projection},payload,hash,target)
  })
}

function put(db, snap, payload, hash, target) {
  const {source,channel,directory,title,kind,updated,revision,attempts,reviews}=snap
  const old=db.prepare('SELECT course,channel,revision,hash FROM source WHERE id=?').get(source)
  const mapped=db.prepare('SELECT course FROM alias WHERE dir=?').get(group(directory))
  if(target!==undefined){
    check(channel==='desktop' && validId(target) && db.prepare('SELECT 1 FROM course WHERE id=?').get(target))
    check((!old || old.course===target) && (!mapped || mapped.course===target))
  }
  let previous
  if(old){
    check(old.channel===channel)
    if (old.hash===hash || old.revision>revision) return old.course
    if(channel==='plugin'){
      if(snap.projection===2)previous=JSON.parse(db.prepare('SELECT body FROM source WHERE id=?').get(source).body)
      // A schema upgrade may reproject the same immutable journal exactly
      // once. Never accept a different transcript at the same revision.
      if(old.revision===revision && (!previous || previous.projection || !sameJournal(previous,snap.rows)))return old.course
    }
    check(!mapped || mapped.course===old.course)
  }
  const id=old?.course || mapped?.course || target || randomUUID()
  if(!old && !mapped && !target) db.prepare('INSERT INTO course VALUES (?,?,?,?)').run(id,directory,title,kind)
  if(!mapped) db.prepare('INSERT INTO alias VALUES (?,?)').run(group(directory),id)
  // A human-readable folder may change. Keep old paths as aliases so that
  // an existing DSH native session remains attached to exactly one course.
  if (channel==='desktop' || (channel==='plugin' && !db.prepare("SELECT 1 FROM source WHERE course=? AND channel='desktop'").get(id))) {
    db.prepare('UPDATE course SET directory=?, title=?, kind=? WHERE id=?').run(directory,title,kind,id)
  }
  db.prepare('INSERT OR REPLACE INTO source VALUES(?,?,?,?,?,?,?)').run(source,id,channel,revision,updated,hash,payload)
  if(previous && !previous.projection)detectRepairs(db,id,previous,snap,()=>contents(db,id).attempts)
  for(const q of attempts)if(q.review)saveReview(db,id,q.id,q.review,undefined,true)
  if(reviews.length) {
    const ids=new Set(contents(db,id).attempts.map(q=>q.id))
    for(const {id:key,review} of reviews) if(ids.has(key)) saveReview(db,id,key,review,undefined,true)
  }
  return id
}

function catalog(db,only) {
  const values=only?[only]:[]
  const rows=db.prepare('SELECT c.*,s.channel,s.hash,s.updated FROM course c JOIN source s ON s.course=c.id '+
    (only?'WHERE c.id=? ':'')+'ORDER BY s.id').all(...values)
  const map=new Map()
  for (const {id,directory,title,kind,channel,updated,hash} of rows) {
    const info=map.get(id) || {id,directory,title,kind,channels:[],updated:0,version:''}
    info.version+=hash
    info.updated=Math.max(info.updated,updated)
    if(!info.channels.includes(channel)) info.channels.push(channel)
    map.set(id,info)
  }
  for (const {course,time,question} of db.prepare('SELECT course,time,question FROM review '+
    (only?'WHERE course=? ':'')+'ORDER BY question').all(...values)){
    const row=map.get(course)
    if(!row)continue
    row.version+=question+time
    row.updated=Math.max(time,row.updated)
  }
  for(const {course,serial} of repairVersions(db,only)){
    const item=map.get(course)
    if(item)item.version+='/repair/'+serial
  }
  for(const item of map.values()) item.version=digest(JSON.stringify([item.version,item.title,item.directory]))
  return [...map.values()].sort((a,b)=>b.updated-a.updated || a.id.localeCompare(b.id))
}

function contents(db,id,exclude) {
  const rows=[], attempts=[], mastery=[]
  const winners={}
  const parts=db.prepare('SELECT id,channel,updated,body FROM source WHERE course=? AND id<>? ORDER BY updated,id').all(id,exclude||'')
  const repairs=repairIndex(db,id)
  const reviews=currentReviews(db,id,repairs)
  for(const part of parts) {
    const x=JSON.parse(part.body)
    for(const row of x.rows) rows.push({...row,channel:part.channel})
    for(const attempt of x.attempts) {
      if(withdrawn(repairs.get(attempt.id),attempt.review))delete attempt.review
      const review=reviews.get(attempt.id)
      const newer=review && (!attempt.review || (attempt.review.outcome!=='independent' &&
        (review.outcome==='independent'||review.time>=attempt.review.time)))
      attempts.push({...attempt,channel:part.channel,...(newer && {review})})
    }
    for(const m of x.mastery) mastery.push(m)
    mergeEvidence(winners,part,x)
  }
  // Do not duplicate the open session's dialogue or scores in the other
  // classroom's context. But excluding it from a contested field would
  // resurrect an older plan whenever the learner opens the newest session.
  const hasPlan=!!winners.plan, hasProgress=!!winners.progress
  if(exclude && (hasPlan || hasProgress)){
    const own=db.prepare('SELECT id,channel,updated,body FROM source WHERE course=? AND id=?').get(id,exclude)
    if(own)mergeEvidence(winners,own,JSON.parse(own.body))
  }
  const plan=hasPlan?winners.plan.value:undefined, progress=hasProgress?winners.progress.value:undefined
  const byTime=(a,b)=>a.time-b.time
  return {rows:rows.sort(byTime),attempts:attempts.sort(byTime),mastery:mastery.sort(byTime),plan,progress,reviews:Object.fromEntries(reviews)}
}

export function withBook(root,callback,base=privateDirectory()){
  const db=database(root,base)
  const byPath=directory=>db.prepare('SELECT course FROM alias WHERE dir=?').get(group(directory))?.course
  const bySource=source=>db.prepare('SELECT course FROM source WHERE id=?').get(source)?.course
  try {
    return callback({
      byPath,bySource,
      reviews:id=>Object.fromEntries(currentReviews(db,id)),
      corrections:id=>reviewChanges(db,id),
      decide:(id,version,serial,decision)=>change(db,()=>{
        check(validId(id) && version && catalog(db,id)[0]?.version===version)
        decideRepair(db,id,serial,decision)
      }),
      list:()=>catalog(db),
      publish:(snap,target)=>publish(db,snap,target),
      version:id=>catalog(db,id)[0]?.version,
      view:(id,exclude)=>{
        if(!validId(id))return
        db.exec('BEGIN')
        try {
          const meta=catalog(db,id)[0]
          return meta ? {...meta,...contents(db,id,exclude)} : undefined
        } finally {db.exec('COMMIT')}
      },
      review:(id,key,value,expected)=>change(db,()=>{
        check(contents(db,id).attempts.some(q=>q.id===key))
        return saveReview(db,id,key,value,expected)
      }),
    })
  } finally {db.close()}
}

// An independent lesson may have notes but no progress file. Only a managed
// block or a valid paired file qualifies. Nothing is created in the workspace.
export function scanNotes(root,output='DSHLearn') {
  workspaceKey(root)
  check(validRoot(output))
  let dir=root
  for(const part of output.split('/')){
    dir=path.join(/* turbopackIgnore: true */ dir,part)
    if(!fs.existsSync(dir))return []
    const stat=fs.lstatSync(dir)
    check(stat.isDirectory() && !stat.isSymbolicLink() && !path.relative(fs.realpathSync.native(dir),dir))
  }
  const result=[]
  for(const candidate of fs.readdirSync(dir,{withFileTypes:true})){
    const directory=output+'/'+candidate.name
    if(!candidate.isDirectory() || candidate.isSymbolicLink() || !directoryOK(directory))continue
    const folder=path.join(/* turbopackIgnore: true */ dir,candidate.name)
    try {
      check(!path.relative(fs.realpathSync.native(folder),folder))
      const read=name=>{
        const target=path.join(/* turbopackIgnore: true */ folder,name)
        const stat=fs.lstatSync(target)
        check(stat.isFile() && stat.nlink===1 && stat.size<=2*1024*1024 && !stat.isSymbolicLink())
        const text=new TextDecoder('utf-8',{fatal:true}).decode(fs.readFileSync(target))
        check(!text.includes('\0'))
        return {text,time:Math.trunc(stat.mtimeMs)}
      }
      const note=read('课堂笔记.md')
      const progress=fs.existsSync(path.join(/* turbopackIgnore: true */ folder,'学习进度.md')) ? read('学习进度.md') : null
      if(progress ? !/^<!-- learnharness:course:v1 -->(?:\r?\n|$)/u.test(progress.text) :
        !/<!-- DSHLearn:begin -->[\s\S]*?<!-- DSHLearn:end -->/u.test(note.text))continue
      const stamp=Math.max(note.time,progress?.time||0)
      const source=digest('notes/'+group(directory))
      const parsed=noteSections(progress?.text.replace(/^<!-- learnharness:course:v1 -->\r?\n?/u,'')||'')
      const visible=note.text.replace(/<!-- DSHLearn:(?:begin|end) -->/gu,'').trim()
      result.push({source,channel:'notes',directory,title:candidate.name,revision:stamp,updated:stamp,plan:parsed.plan,
        rows:visible?[{id:source,who:'teacher',time:note.time,text:visible,tag:'note'}]:[],
        progress:parsed.progress,attempts:[],
        ...(parsed.plan && {planTime:progress.time}),...(parsed.progress && {progressTime:progress.time}),
        mastery:parsed.detail?[{time:progress.time,name:candidate.name,correct:null,detail:parsed.detail}]:[]})
    } catch { /* Not a safe or readable existing course. */ }
  }
  return result
}
