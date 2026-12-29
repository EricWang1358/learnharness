export function workspaceTitle(row) {
  if (row.title === 'default-workspace') return '默认工作区'
  return row.title || row.path
}

// Same disambiguation rule as DSH WorkspacePicker path-suffix.ts.
export function distinguishingPathSuffixes(rows) {
  const parsed = rows.map(row => ({
    id: row.workspaceId,
    title: workspaceTitle(row),
    parts: row.path.split(/([\\/])/u),
  }))
  const suffix = (parts, count) => parts.slice(-(2 * count - 1)).join('')
  const suffixes = new Map()
  for (const row of parsed) {
    const peers = parsed.filter(other => other !== row && other.title === row.title)
    if (!peers.length) continue
    let count = 1
    while (2 * count - 1 < row.parts.length &&
      (suffix(row.parts, count) === '' || peers.some(peer => suffix(peer.parts, count) === suffix(row.parts, count)))) {
      count += 1
    }
    suffixes.set(row.id, suffix(row.parts, count))
  }
  return suffixes
}

// Match Main's NFC search, including text produced by lowercasing, and
// let a copied Windows path match the slash-separated course directory.
function searchKey(text) {
  return text.replaceAll('\\','/').normalize('NFC').toLowerCase().normalize('NFC')
}

export function courseMatches(item, query, kind='all', workspacePath='') {
  if (kind!=='all' && item.kind!==kind) return false
  const needle=searchKey(query.trim())
  if (!needle) return true
  const path=workspacePath && item.directory
    ? workspacePath.replace(/[\\/]+$/u,'')+'/'+item.directory : item.directory
  return searchKey([item.title,item.course,path,item.detail,item.path].join(' ')).includes(needle)
}

// Only join summaries from the same workspace. A title (or a basename)
// alone can refer to several directories. Keep the native identity intact.
export function withCourseTitles(room, courses) {
  const byDirectory=new Map(courses.map(course=>[course.directory,course]))
  return room.map(item=>{
    const match=item.directory && byDirectory.get(item.directory)
    if (!match || !item.directory.endsWith('/'+item.course)) return item
    return {...item,title:match.title || item.course,kind:match.kind}
  })
}
