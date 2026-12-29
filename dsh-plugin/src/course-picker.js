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
