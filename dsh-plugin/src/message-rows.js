// Compare two independent outputs of messages(), never native entries:
// a host may mutate the same entry, ID and timestamp in place. Normalized
// rows contain only scalar fields, including tool and turn boundaries.
export function sameRows(previous,next){
  return !!previous && previous.length===next.length && samePrefix(previous,next)
}

export function extendsRows(previous,next){
  return !!previous && previous.length<next.length && samePrefix(previous,next)
}

function samePrefix(previous,next){
  for(let i=0;i<previous.length;i++){
    const a=previous[i],b=next[i]
    const keys=Object.keys(a)
    if(keys.length!==Object.keys(b).length)return false
    for(const key of keys)if(!Object.hasOwn(b,key) || !Object.is(a[key],b[key]))return false
  }
  return true
}
