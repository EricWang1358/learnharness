const courseMarker = '<!-- learnharness:course:v1 -->'
export const notesFile = '课堂笔记.md'
export const progressFile = '学习进度.md'

export function validSegment(value) {
  return value.length > 0 && value.length <= 200 && value === value.trim()
    && !/^(?:node_modules|.*-credentials\.json|auth\.json|.*\.(?:pem|key|pfx))$/iu.test(value)
    && !/^[.]|[.]$|[\\/:*?"<>|\u0000-\u001f\u007f]/u.test(value)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(value)
}

export function validRoot(root) {
  return root.length > 0 && root.length < 1388 && root.split('/').every(validSegment)
}

export function validate(course, root, topic) {
  if (!validSegment(course) || [...course].length > 64) return ['course', '请填写 1 至 64 个字符的普通课程名，不能用隐藏目录、设备名、私有文件名或路径符号。']
  if (!root.split('/').every(validSegment) || `${root}/${course}`.length >= 1390) return ['root', '请用 / 分隔工作区内的普通目录，每段最多 200 个字符，不可使用隐藏目录、私有文件名或上级路径。']
  // rc.4 scans the whole user message, not just its first token, for slash skills.
  if (/(?:^|\s)\/[a-z0-9]+(?:-[a-z0-9]+)*(?=\s|$)/u.test(topic)) return ['topic', '请移除主题中独立的斜杠命令，以免同时调用其他技能。']
}

function normalizeForCompare(value) {
  const normalized = value.replace(/\\/gu, '/')
  // Normalize Windows drive letter casing only; keep every segment exact.
  if (/^[a-zA-Z]:\//u.test(normalized)) {
    return normalized[0].toUpperCase() + normalized.slice(1)
  }
  return normalized
}

export function isExpectedAbsolutePath(workspacePath, relativePath, absolutePath) {
  if (typeof workspacePath !== 'string' || !workspacePath) return false
  if (typeof absolutePath !== 'string' || !absolutePath) return false
  if (/[\u0000-\u001f\u007f]/u.test(absolutePath)) return false
  let base = normalizeForCompare(workspacePath)
  if (!/^[a-zA-Z]:\/$/u.test(base) && base !== '/') {
    base = base.replace(/\/+$/u, '')
  }
  const expected = base.endsWith('/') ? `${base}${relativePath}` : `${base}/${relativePath}`
  return normalizeForCompare(absolutePath) === expected
}

export function hasCourseMarker(pageValue) {
  return Boolean(pageValue) && pageValue.lines === 1 && typeof pageValue.text === 'string' &&
    pageValue.text.replace(/\r$/u, '') === courseMarker
}

// Multi-root hosts require a local WorkspaceLocation. The legacy hosts use the
// session's root implicitly. Select once from DSH's boot manifest, never
// retry a failed read with a different scope or an additional directory.
export function courseFiles(ctx, workspacePath) {
  const files = ctx.remote.workspaceFiles
  const version = ctx.modules.manifest.release?.version?.split('+', 1)[0]
  if (!['0.4.0-rc.1', '0.4.0-rc.2', '0.4.1-alpha.1'].includes(version)) return files
  function location(relative) {
    if (typeof workspacePath !== 'string' || !/^(?:[a-z]:[\\/]|\/(?!\/))/iu.test(workspacePath) ||
        /[\u0000-\u001f\u007f]/u.test(workspacePath) || workspacePath.split(/[\\/]/u).some(s => s === '.' || s === '..')) {
      throw Error('请检查当前工作区和 DSH 连接。')
    }
    if (relative === undefined) return {path: workspacePath}
    const parts = relative.split('/')
    if (!parts.every(validSegment)) throw Error('请检查课程目录和文件名。')
    const separator = /^[a-z]:\\/iu.test(workspacePath) ? '\\' : '/'
    const base = workspacePath.replace(/[\\/]+$/u, '')
    return {path: base + separator + parts.join(separator)}
  }
  return {
    search(sessionId, request, signal) {
      return files.search(sessionId, location(), request, signal)
    },
    read(sessionId, relative, range, signal) {
      return files.read(sessionId, location(relative), range, signal)
    },
  }
}

export function validBinding(meta) {
  if (!meta || typeof meta.course !== 'string' || typeof meta.directory !== 'string' ||
    !meta.directory.endsWith('/'+meta.course) || typeof meta.topic !== 'string') return false
  const root=meta.directory.slice(0,-1-meta.course.length)
  return !validate(meta.course,root,meta.topic)
}

// Each view is opt-in. DSH controls access. Read the same two bounded paths the
// launcher recognises and check the marker again before every page.
export async function readCourseFile(files, sessionId, workspace, meta, filename, offset, signal, owned) {
  if (!validBinding(meta) || ![notesFile,progressFile].includes(filename) ||
    !Number.isSafeInteger(offset) || offset<1) throw Error('请检查课程目录和文件名。')
  async function read(file, range) {
    signal.throwIfAborted()
    if (!owned()) throw Error('工作区已变更，请重新进入课程。')
    const path=meta.directory+'/'+file
    const result=await files.read(sessionId,path,range,signal)
    signal.throwIfAborted()
    if (!result?.ok) throw Error('尚未找到可读取的课程文件。请在 DSH 核对保存结果和读取权限。')
    const page=result.value
    if (!owned() || !isExpectedAbsolutePath(workspace.path,path,page?.absolutePath) ||
        typeof page.text!=='string' || page.offset!==range.offset || !Number.isSafeInteger(page.lines) ||
        page.lines<0 || !page.lines&&!page.eof) throw Error('无法核对课程文件来源，请在 DSH 查看。')
    return page
  }
  const marker=await read(progressFile,{offset:1,limit:1})
  if (!hasCourseMarker(marker)) throw Error('缺少课程标记，请在原工作区核对课程。')
  const page=await read(filename,{offset})
  const text=filename===progressFile && offset===1 ? page.text.replace(/^<!-- learnharness:course:v1 -->\r?\n?/u,'') : page.text
  return {text,next:page.eof?null:page.offset+page.lines}
}
