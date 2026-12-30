// Only the owner's local DSH connection can use the private library. No
// host paths, message bodies or model credentials are persisted in the UI.
export const hasSync=ctx=>ctx.connection?.isLoopback===true && typeof ctx.connection.rpc?.call==='function'

export async function localCourses(ctx,ws,params,signal){
  if(!hasSync(ctx))throw Error('请在本机 DSH 打开课堂。')
  const global=params.action==='learning-heatmap-all'||(params.action==='classroom-search'&&!ws)
  const payload=global?params:{...params,workspaceId:ws.workspaceId,workspacePath:ws.path}
  const result=await ctx.connection.rpc.call('/api','learnharness/sync',payload,signal)
  signal.throwIfAborted()
  if(!result.ok)throw Error('暂时无法读取本机课程记录。')
  return result.value
}

// The host bounds each RPC. Every confirmed candidate should be discoverable
// even in a large course library. Each page returns the cumulative catalog.
export async function discoverLocalCourses(call,ws,output,ids,signal) {
  let list
  for(let start=0;start<Math.max(1,ids.length);start+=250){
    signal.throwIfAborted()
    list=await call(ws,{action:'list',output,sessionIds:ids.slice(start,start+250)},signal)
  }
  return list
}

export function sharedQuestion(id) {
  return '【跨端复测 #'+id+'】请只针对本轮摘录中的所选错题换一个情境，使用「### 复测题 · 简答」等题头。先不要透露答案。没有完整题目时请让我重新选择，不要猜题。'
}
// Main's picker classifies the latest review before the original miss. A
// skipped retry remains available under 已跳过 and can be attempted later.
export function reviewStatus({grade,review}) {
  if(!['incorrect','unknown','weak','assisted','skipped'].includes(grade))return
  if(review?.outcome==='independent')return 'passed'
  return (review?review.outcome==='skipped':grade==='skipped')?'skipped':'pending'
}
export const needsReview=q=>reviewStatus(q)==='pending'
