// Pure presentation shared by the two classroom clients. The host sends
// only a per-file reason, never a filesystem path or a previous document.
/** @param {import('./schema.mjs').History['noteRecovery']} recovery */
export function noteRecoveryNotice(recovery) {
  const changed=[]
  for(const [kind,name] of [['note','课堂笔记'],['progress','学习进度']]){
    const reason=recovery?.[kind]
    if(reason==='older')changed.push(name+'文件的修改时间比上次更早')
    if(reason==='same')changed.push(name+'文件的修改时间未变')
  }
  if(!changed.length)return ''
  return changed.join('，')+'，但内容已变。已核对并重新读取文件。课程计划和进度仍按各来源的记录时间合并。'
}
