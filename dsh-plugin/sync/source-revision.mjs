// A revision orders publications from one native source only. It is not a
// classroom timestamp or a content version. Never use a stale publication to
// issue a receipt, even when its visible bytes happen to match again.
export function currentReceipt(row,snap,hash){
  if(row?.hash===hash && row.revision===snap.revision && row.channel===snap.channel)return hash
}

// Called under the publication transaction, after the authoritative row has
// been read again. Preserve body, row identity, evidence clocks and list order.
export function advanceReplay(db,old,snap){
  if(old.channel==='notes'||old.revision>=snap.revision)return
  const result=db.prepare('UPDATE source SET revision=? WHERE id=? AND course=? AND channel=? AND hash=? AND revision=?')
    .run(snap.revision,snap.source,old.course,old.channel,old.hash,old.revision)
  if(result.changes!==1)throw Error('课程记录已变化，请重新读取。')
}
