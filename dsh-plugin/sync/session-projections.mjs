import {createLessonProjector} from './plugin.mjs'
import {pluginReplayMatches} from './store.mjs'

// Each host instance tracks its own confirmed publications. Hashes are not
// supplied by clients. A different projection can only replace a matching
// prior publication at the same offset and the same course directory.
export function createSessionProjections() {
  const project=createLessonProjector()
  const sessions=new Map(),tickets=new WeakMap()
  const stale=()=>{throw Error('课程记录已变化，请重新读取。')}

  async function load(root,id,read) {
    const key=JSON.stringify([root,id])
    const session=sessions.get(key) || {started:0,completed:0}
    sessions.delete(key)
    sessions.set(key,session)
    // Keep small receipts separately from the bounded projection cache.
    // Neither tickets nor sessions hold strong references to snapshots.
    if(sessions.size>512){
      const first=sessions.keys().next().value
      sessions.get(first).current=undefined
      sessions.delete(first)
    }
    const order=++session.started
    const events=await read()
    // DSH captures a read's range on entry. A slow old read must never
    // acquire permission to replace the result of a later completed one.
    if(session.completed>order || sessions.get(key)!==session)stale()
    session.completed=order
    const snap=events && project(id,events,root)
    if(!snap){
      session.current=session.confirmed=undefined
      return
    }
    const prior=tickets.get(snap)
    if(prior?.session!==session)tickets.set(snap,{session})
    session.current=tickets.get(snap)
    return snap
  }

  function publishPlugin(book,snap) {
    const ticket=tickets.get(snap)
    // A list may have awaited several other sessions before opening SQLite.
    if(!ticket || ticket.session.current!==ticket)stale()
    const {session}=ticket
    const prior=session.confirmed
    const same=prior?.ticket===ticket
    const replace=!same && prior?.revision===snap.revision && prior.directory===snap.directory
    const {course,hash}=book.publishPlugin(snap,same?prior.hash:undefined,replace?prior.hash:undefined)
    // A legacy shared journal may still need replay before we know which
    // card it reviewed. Keep only the last verified comparison point. It
    // cannot acknowledge the new ticket or replace a changed database hash.
    const confirm=()=>{
      session.confirmed=hash?{ticket,hash,revision:snap.revision,directory:snap.directory}:replace?prior:undefined
    }
    if(book.afterCommit)book.afterCommit(confirm)
    else confirm()
    return course
  }
  function confirmedHash(snap,{replay=false}={}) {
    const ticket=tickets.get(snap)
    if(!ticket || ticket.session.current!==ticket)return
    const prior=ticket.session.confirmed
    if(!prior)return
    if(prior.ticket===ticket)return prior.hash
    // Only a page read may try this hint. Never grant the new ticket a
    // receipt, acknowledge a write, or change the replacement rules here.
    if(replay && prior.revision===snap.revision && prior.directory===snap.directory &&
      pluginReplayMatches(snap,prior.hash))return prior.hash
  }
  return {load,publishPlugin,confirmedHash}
}
