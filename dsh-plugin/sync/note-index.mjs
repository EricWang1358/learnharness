import fs from 'node:fs/promises'
import path from 'node:path'
import {validBinding,notesFile,progressFile} from '../src/course-files.js'
import {noteFolder,noteSource} from './store.mjs'

// Directory mtimes alone miss in-place writes. Each pass enumerates the
// actual children and stats both members of each pair on the I/O pool.
// Keep only signatures and confirmed book hashes across requests.
const concurrency=16
const check=valid=>{if(!valid)throw Error('课程文件未就绪')}
const stat=async file=>{
  try{return await fs.lstat(file,{bigint:true})}
  catch(error){if(error.code!=='ENOENT')throw error}
}

function signature(stats,started){
  const parts=[]
  for(const s of stats){
    if(!s){parts.push('-');continue}
    // A same-size overwrite followed by utimes can fall within a single
    // filesystem tick. Never memoize an observation in that interval.
    const resolution=s.ctimeNs%1000000000n===0n?2000n:32n
    if(!s.ino || !s.ctimeNs || s.ctimeMs+resolution>=started)return null
    parts.push([s.dev,s.ino,s.mode,s.nlink,s.size,s.birthtimeNs,s.ctimeNs,s.mtimeNs].join('/'))
  }
  return parts.join('|')
}

// The Main host can avoid opening a stable empty chat as well as a
// complete transcript. An absent chat is never a cacheable answer.
export async function inspectNativeFiles(chat,side){
  const started=BigInt(Date.now())
  const files=await Promise.all([stat(chat),stat(side)])
  if(!files[0] || files.some(s=>s && (!s.isFile() || s.isSymbolicLink() || s.nlink!==1n)))return null
  return signature(files,started)
}

async function probe(folder){
  const started=BigInt(Date.now())
  // No bytes are opened here. A changed or previously unseen identity is
  // resolved component by component by noteFolder before any content read.
  const dir=await stat(folder)
  check(dir?.isDirectory()&&!dir.isSymbolicLink())
  const children=await Promise.all([notesFile,progressFile].map(name=>stat(path.join(folder,name))))
  let bytes=0
  for(const child of children)if(child){
    check(child.isFile() && !child.isSymbolicLink() && child.nlink===1n && child.size<=2097152n)
    bytes+=Number(child.size)
  }
  return {stamp:signature([dir,...children],started),bytes,empty:children.every(f=>!f)}
}

export async function inspectNotes(root,output,signal,onFailure){
  const dir=noteFolder(root,output)
  const seen=new Set(),items=[]
  if(!dir)return {seen,items}
  const names=await fs.readdir(dir,{withFileTypes:true})
  for(let i=0;i<names.length;i+=concurrency){
    signal?.throwIfAborted()
    const probes=await Promise.all(names.slice(i,i+concurrency).map(async child=>{
      const directory=output+'/'+child.name
      if(!child.isDirectory()||child.isSymbolicLink()||!validBinding({course:child.name,directory,topic:''}))return
      const source=noteSource(directory)
      seen.add(source)
      const folder=path.join(dir,child.name)
      try{return {directory,source,folder,...await probe(folder)}}
      catch{onFailure()}
    }))
    for(const item of probes)if(item)items.push(item)
  }
  return {seen,items}
}

export function notePlan(inspection,index,previous,force,onFailure){
  const next=new Map(),dirty=[]
  for(const [source,hash] of index)if(hash && !inspection.seen.has(source))onFailure()
  for(const item of inspection.items){
    const {source,directory,stamp,empty}=item
    const hash=index.get(source)??null
    if(hash==='')continue // Retired alias, not a confirmed absence.
    if(empty){if(hash)onFailure();continue}
    const old=previous?.get(directory)
    if(!force && stamp && old?.stamp===stamp && old.hash===hash)next.set(directory,old)
    else dirty.push(item)
  }
  return {next,dirty}
}

// Bound both the number of savepoints and the input bytes in each turn.
// Large notebooks (up to two 2 MiB files) get a transaction of their own.
export function* noteBatches(dirty){
  let group=[],bytes=0
  for(const item of dirty){
    if(group.length && (group.length>=8 || bytes+item.bytes>512*1024)){
      yield group
      group=[]
      bytes=0
    }
    group.push(item)
    bytes+=item.bytes
  }
  if(group.length)yield group
}

export async function confirmNotes(batch,results,next,onFailure){
  await Promise.all(batch.map(async({directory,folder,stamp})=>{
    if(!results.has(directory)){onFailure();return}
    if(!stamp)return
    // A writer can change the files during inspection or while SQLite is
    // busy. Cache only a stable observation paired with the committed hash.
    try{
      if((await probe(folder)).stamp===stamp){
        next.set(directory,{stamp,hash:results.get(directory)})
        return
      }
    }catch{ /* retry in the next pass */ }
    onFailure()
  }))
}
