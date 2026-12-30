import {notesFile,progressFile,validSegment,validRoot,validate,isExpectedAbsolutePath,hasCourseMarker,courseFiles} from './course-files.js'
import React from 'react'
import {createStudio} from './studio.jsx'
import {ArrowLeft, ChevronDown, Folder, Grid2X2, Search} from 'lucide-react'
import {HeatmapDialog} from './heatmap-dialog.jsx'
import {ClassroomSearch} from '../../components/dsh/classroom-search.jsx'
import searchStyles from '../../components/dsh/classroom-search.css'
import {hasSync, localCourses} from './sync.js'
import {courseCatalog} from './catalog.js'
import {serializeTopic} from './lesson-flow.js'
import {courseMatches, distinguishingPathSuffixes, withCourseTitles, workspaceTitle} from './course-picker.js'
import {CourseKinds} from './course-kinds.jsx'
import {recent, startClass, identifyActiveLesson, refreshLessonTitles, desktopSurface, stillOwned} from './session.js'

export default function createClassroom(require) {
    const { createElement: h, useEffect, useId, useMemo, useRef, useState } = require('react')
    const id = 'dsh-learnharness'
    const title = () => '学习课堂'
    const inject = [
      'modules', 'slots', 'sidebarRightTabs', 'workspaces', 'sessions', 'uiWorkspace',
      'remote', 'remote.skills', 'remote.workspaceFiles', 'connection', 'modelDirectories',
    ]
    const description = 'LearnHarness 学习课堂：在独立学习目录中开课、续学、整理课堂笔记和复测错题。'
    const defaultRoot = 'DSHLearn'
    const maxCandidates = 40
    const readConcurrency = 4
    const resumeIntents = ['续学', '错题复测', '整理课堂笔记']
    const intents = {
      开课: '从一个小问题开始，确定这门课的起点。',
      续学: '读取学习进度，从上次停下的地方继续。',
      错题复测: '根据记录中的错题出一道新题，先不看答案。',
      整理课堂笔记: '根据已有记录整理要点、例题和待复习内容。',
    }

    function lessonText(intent, course, directory, topic) {
      return `/learnharness ${intent}\n课程名：${serializeTopic(course)}\n课程目录：${serializeTopic(directory)}\n本次主题：${serializeTopic(topic)}`
    }

    class LessonError extends Error {
      constructor(message, code) {
        super(message)
        this.code = code
      }
    }

    function pickScanSession(workspace, currentSessionId, archivedSessionIds) {
      const archived = new Set(Array.isArray(archivedSessionIds) ? archivedSessionIds : [])
      const ids = (Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : [])
        .filter(item => typeof item === 'string' && item.length > 0 && !archived.has(item))
      if (currentSessionId && ids.includes(currentSessionId)) return currentSessionId
      return ids[0] || null
    }

    function isPermissionError(error) {
      const code = String(error?.code ?? '')
      const message = String(error?.message ?? '')
      return /denied|forbidden|unauthoriz|permission|access/iu.test(`${code} ${message}`)
    }

    function unavailableDirectory(error) {
      return error?.code === 'workspace-file/not-found' || error?.code === 'workspace-file/not-directory'
    }

    function searchErrorMessage(error) {
      if (isPermissionError(error)) return '没有读取此工作区文件的权限，请切换工作区或手动填写课程名。'
      const code = String(error?.code ?? '')
      if (unavailableDirectory(error)) {
        return '工作区目录不可用，请检查目录是否存在后重试，或手动填写课程名。'
      }
      if (code === 'workspace-file/search-failed') {
        return '无法扫描工作区课程，请确认 DSH 文件搜索可用后重试，或手动填写课程名。'
      }
      return '课程列表读取失败，请重试或手动填写课程名。'
    }

    function collectCandidates(matches, root, page = 1) {
      const rootParts = root.split('/')
      const byCourse = new Map()
      let caseConflicts = 0
      const byLower = new Map()
      for (const match of Array.isArray(matches) ? matches : []) {
        if (!match || match.type !== 'file' || typeof match.path !== 'string') continue
        if (match.path.includes('\\') || /[\u0000-\u001f\u007f]/u.test(match.path)) continue
        const parts = match.path.split('/')
        if (parts.length !== rootParts.length + 2) continue
        if (!rootParts.every((seg, index) => parts[index] === seg)) continue
        const course = parts[rootParts.length]
        const fileName = parts[rootParts.length + 1]
        if (!validSegment(course) || [...course].length > 64) continue
        if (fileName !== notesFile && fileName !== progressFile) continue
        let entry = byCourse.get(course)
        if (!entry) {
          entry = { notes: false, progress: false }
          byCourse.set(course, entry)
        }
        if (fileName === notesFile) entry.notes = true
        if (fileName === progressFile) entry.progress = true
        const lower = course.toLowerCase()
        let variants = byLower.get(lower)
        if (!variants) {
          variants = new Set()
          byLower.set(lower, variants)
        }
        variants.add(course)
      }
      const candidates = []
      for (const [course, entry] of byCourse) {
        if (!entry.notes || !entry.progress) continue
        if (byLower.get(course.toLowerCase()).size > 1) {
          caseConflicts += 1
          continue
        }
        candidates.push(course)
      }
      candidates.sort((a, b) => {
        const diff = a.localeCompare(b, 'zh-CN')
        return diff !== 0 ? diff : (a < b ? -1 : a > b ? 1 : 0)
      })
      const truncatedCandidates = candidates.length > maxCandidates * page
      return {
        candidates: candidates.slice(0, maxCandidates * page),
        truncatedCandidates,
        caseConflicts,
      }
    }

    async function discoverCourses(workspaceFiles, sessionId, workspacePath, root, signal, page = 1) {
      let searchResult
      try {
        searchResult = await workspaceFiles.search(sessionId, {
          query: `${root}/`,
          excludedPaths: ['node_modules'],
          includeHidden: false,
          respectGitignore: false,
        }, signal)
      } catch (error) { searchResult = { ok: false, error } }
      signal.throwIfAborted()
      if (!searchResult?.ok) {
        return {
          status: 'error',
          invalidated: isPermissionError(searchResult?.error) || unavailableDirectory(searchResult?.error),
          message: searchErrorMessage(searchResult?.error),
          courses: [],
          incomplete: false,
          reasons: [],
        }
      }
      const payload = searchResult.value || {}
      const { candidates, truncatedCandidates, caseConflicts } = collectCandidates(payload.matches, root, page)
      const verified = []
      let readFailures = 0
      let scopeMismatch = 0
      let permissionDenied = false
      let missing = false
      let cursor = 0

      async function worker() {
        while (cursor < candidates.length && !signal.aborted) {
          const course = candidates[cursor++]
          const progressPath = `${root}/${course}/${progressFile}`
          try {
            const page = await workspaceFiles.read(sessionId, progressPath, { offset: 1, limit: 1 }, signal)
            if (signal.aborted) return
            if (!page?.ok) {
              readFailures += 1
              if (isPermissionError(page?.error)) permissionDenied = true
              if (unavailableDirectory(page?.error)) missing = true
              continue
            }
            if (!isExpectedAbsolutePath(workspacePath, progressPath, page.value?.absolutePath)) {
              scopeMismatch += 1
              continue
            }
            if (hasCourseMarker(page.value)) {
              verified.push({
                course,
                directory: `${root}/${course}`,
                notesPath: `${root}/${course}/${notesFile}`,
                progressPath,
              })
            }
          } catch (error) {
            if (signal.aborted) return
            readFailures += 1
            if (isPermissionError(error)) permissionDenied = true
            if (unavailableDirectory(error)) missing = true
          }
        }
      }

      await Promise.all(Array.from({ length: Math.min(readConcurrency, candidates.length) }, () => worker()))
      signal.throwIfAborted()

      if (candidates.length > 0 && verified.length === 0 && scopeMismatch > 0 && scopeMismatch + readFailures === candidates.length) {
        return {
          status: 'error',
          invalidated: true,
          message: '当前会话的工作区目录与所选工作区不一致，无法确认课程来源。请手动填写课程名。',
          courses: [],
          incomplete: false,
          reasons: [],
        }
      }

      if (candidates.length > 0 && verified.length === 0 && readFailures === candidates.length) {
        return {
          status: 'error',
          invalidated: permissionDenied || missing,
          message: permissionDenied
            ? '没有读取课程进度文件的权限，请切换工作区或手动填写课程名。'
            : '无法读取课程进度文件，请重试或手动填写课程名。',
          courses: [],
          incomplete: false,
          reasons: [],
        }
      }

      verified.sort((a, b) => {
        const diff = a.course.localeCompare(b.course, 'zh-CN')
        return diff !== 0 ? diff : (a.course < b.course ? -1 : a.course > b.course ? 1 : 0)
      })

      const reasons = []
      if (payload.truncated || payload.incomplete) reasons.push('搜索结果未完整返回')
      if (truncatedCandidates) reasons.push(`仅检查了前 ${maxCandidates * page} 个候选目录`)
      if (caseConflicts > 0) reasons.push(`跳过 ${caseConflicts} 个大小写冲突目录`)
      if (scopeMismatch > 0) reasons.push(`跳过 ${scopeMismatch} 个路径不匹配的候选目录`)
      if (readFailures > 0) reasons.push(`${readFailures} 个候选目录未能验证`)

      return {
        status: 'ready',
        courses: verified,
        incomplete: reasons.length > 0, more: truncatedCandidates,
        reasons,
        message: '',
      }
    }

    function checkWorkspace(ctx, workspace) {
      const { workspaceId, path } = workspace
      const snapshot = ctx.workspaces.list.getSnapshot()
      if (snapshot.phase !== 'ready' || snapshot.state !== 'idle' ||
          !snapshot.items.some(row => row.workspaceId === workspaceId && row.path === path)) {
        throw new LessonError('工作区已变更，请重新选择。', 'workspace-changed')
      }
    }

    function Icon({ size = 16, children }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      }, children)
    }

    function Book({ size = 20 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      }, h('path', { d: 'M2.5 5Q7 3.5 12 7Q17 3.5 21.5 5v14Q17 17.5 12 21Q7 17.5 2.5 19zM12 7v14m2.5-8.5 1.5 1.6 3.2-4' }))
    }

    function FolderIcon({ size = 16 }) {
      return h(Icon, { size }, h('path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }))
    }

    function CheckIcon({ size = 15 }) {
      return h(Icon, { size }, h('path', { d: 'M5 12.5 9.5 17 19 7' }))
    }

    function ChevronIcon({ size = 15 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': true },
        h('path', { d: 'M4 6l4 4 4-4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function RefreshIcon({ size = 14 }) {
      return h(Icon, { size },
        h('path', { d: 'M20 11a8 8 0 1 0 2 5.3' }),
        h('path', { d: 'M20 5v6h-6' }))
    }

    function handleListArrowKey(event) {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      const buttons = [...event.currentTarget.querySelectorAll('button:not(:disabled)')]
      const index = buttons.indexOf(event.target)
      if (index === -1 || buttons.length < 2) return
      event.preventDefault()
      const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
      buttons[next].focus()
    }

    function CourseSearch({value, onChange, label, disabled, content}) {
      return <label className="lh-course-search">
        <Search size={15} aria-hidden="true"/>
        <input type="search" value={value} placeholder={content?'搜索课程、题目或回答':label} aria-label={label} disabled={disabled}
          onInput={event=>onChange(event.currentTarget.value)}
          onKeyDown={event=>{
            if (event.key!=='Escape' || event.nativeEvent.isComposing || !value) return
            event.preventDefault()
            event.stopPropagation()
            onChange('')
          }}/>
      </label>
    }

    function Composer({ identifyActive, inside=false, firstMode='courses', workspace, archivedSessionIds, sessionId, sessionList, currentMeta, resumeInPlace, useWorkspaceAccess, scanCourses, syncCourses, startLesson, recentLessons, openLesson, busy, setBusy, onWorkspaceNotice }) {
      const uid = useId()
      const [mode, setMode] = useState(firstMode)
      const [intent, setIntent] = useState('续学')
      const [selectedCourse, setSelectedCourse] = useState('')
      const [query,setQuery] = useState('')
      const [kind,setKind] = useState('all')
      const [name, setName] = useState('')
      const [topic, setTopic] = useState('')
      const [output, setOutput] = useState(defaultRoot)
      const [editingRoot, setEditingRoot] = useState(false)
      const [draftRoot, setDraftRoot] = useState(defaultRoot)
      const [rootIssue, setRootIssue] = useState(null)
      const [topicOpen, setTopicOpen] = useState(false)
      const [refreshTick, setRefreshTick] = useState(0)
      const [scan, setScan] = useState({ status: 'idle', courses: [], incomplete: false, reasons: [], message: '' })
      const [problem, setProblem] = useState(null)
      const [sent, setSent] = useState(null)
      const pending = useRef(null)
      const scanSeq = useRef(0)
      const deferredScan = useRef(false)
      const scanCoursesRef = useRef(scanCourses)
      scanCoursesRef.current = scanCourses
      const topicFocusRef = useRef(false)
      const topicInput = useRef(null)
      const lockedRef = useRef(false)
      lockedRef.current = busy || !!sent
      const allowed = useWorkspaceAccess(workspace.workspaceId, 'session/create')
      const scanSessionId = pickScanSession(workspace, sessionId, archivedSessionIds)
      const [discovered,setDiscovered]=useState()
      // recentLessons reads one local hint per native session. Typing a
      // search term or a topic should never repeat those storage reads.
      const known=useMemo(()=>recentLessons(workspace,archivedSessionIds),
        [workspace,archivedSessionIds,sessionList,recentLessons,refreshTick,sent])
      const needsCheck=!currentMeta && !!sessionId && workspace.sessionIds.includes(sessionId) &&
        !archivedSessionIds?.includes(sessionId) && !known.some(item=>item.sessionId===sessionId)
      useEffect(()=>{
        if(!needsCheck) return
        const controller=new AbortController()
        void identifyActive(workspace,sessionId,controller.signal)
          .then(item=>{if(!controller.signal.aborted)setDiscovered(item)})
          .catch(()=>{})
        return ()=>controller.abort()
      },[identifyActive,sessionId,needsCheck,workspace.workspaceId,workspace.path])
      const previous=needsCheck && discovered?.sessionId===sessionId ? [discovered,...known] : known
      const desktop = desktopSurface()
      const [inline, setInline] = useState(desktop)
      const [page, setPage] = useState(1)
      const activeRoot = output.trim()
      const catalog=useMemo(()=>syncCourses && courseCatalog(syncCourses,
        {workspaceId:workspace.workspaceId,path:workspace.path},activeRoot),
        [syncCourses,workspace.workspaceId,workspace.path,activeRoot])
      // Only filter the displayed rows. Catalog refresh and session recovery
      // always use the entire set of known IDs, including hidden matches.
      const activeLesson=currentMeta && {sessionId,course:currentMeta.course,directory:currentMeta.directory}
      const room=activeLesson ? [activeLesson,...previous.filter(row=>row.sessionId!==sessionId)] : previous
      const matches=item=>courseMatches(item,query,kind,workspace.path)
      const courses=scan.courses.filter(matches)
      const lessons=withCourseTitles(room,scan.courses).filter(matches)
      const selectionKey=item=>JSON.stringify([item.directory || item.course,item.id??null])
      const selectedItem = mode === 'courses' && courses.find(item=>selectionKey(item)===selectedCourse)
      const activeCourse = mode === 'courses' ? selectedItem?.course || '' : name.trim()
      const activeIntent = mode === 'new' ? '开课' : intent
      const directory = selectedItem?.directory || `${activeRoot}/${activeCourse}`
      // A local hint must never override the catalog's directory. Only the
      // already retained classroom has a verified live binding here.
      const selectedLesson=activeIntent!=='开课' && activeLesson?.directory===directory &&
        activeLesson.course===activeCourse ? activeLesson : undefined
      // A topic or activity needs the launcher, but it still belongs to the
      // retained conversation, even if a sibling was used more recently.
      const resumeTarget=activeIntent==='续学' && !topic.trim() ? selectedLesson : undefined
      const canScan = !!(scanSessionId || syncCourses)
      // Catalog discovery depends on membership, not the order in which
      // lessons were last used. A sibling lesson may finish while typing.
      const lessonIds = JSON.stringify(previous.map(item=>item.sessionId).sort())

      useEffect(() => () => {
        pending.current?.abort()
        setBusy(false)
      }, [setBusy])

      useEffect(() => {
        if (!topicFocusRef.current || !topicOpen) return
        topicFocusRef.current = false
        topicInput.current?.focus()
      }, [topicOpen, uid])

      useEffect(() => {
        if (mode !== 'courses') return
        if (lockedRef.current || pending.current) {
          deferredScan.current = true
          return
        }
        const seq = ++scanSeq.current
        const controller = new AbortController()
        // Explicit course, mode, root and workspace changes reset the form.
        // A new scan can only restore the very same directory and course id.
        if (!deferredScan.current) setProblem(null)
        deferredScan.current = false

        if (!validRoot(activeRoot)) {
          setScan({
            status: 'error',
            courses: [],
            incomplete: false,
            reasons: [],
            message: '保存目录无效，请用 / 分隔普通相对目录后重试。',
          })
          return () => {
            scanSeq.current += 1
            controller.abort()
          }
        }

        if (!canScan) {
          setScan({ status: 'no-session', courses: [], incomplete: false, reasons: [], message: '' })
          return () => {
            scanSeq.current += 1
            controller.abort()
          }
        }

        setScan({ status: 'loading', courses: [], incomplete: false, reasons: [], message: '' })
        let running=false
        const refresh = async (initial=false) => {
          if(running || controller.signal.aborted)return
          running=true
          const files=()=>scanCoursesRef.current(scanSessionId,workspace.path,activeRoot,controller.signal,page)
          try {
            const result=catalog ? await catalog(initial?JSON.parse(lessonIds):undefined,controller.signal,
              initial && scanSessionId ? files : undefined) : await files()
            if (controller.signal.aborted || scanSeq.current !== seq) return
            setScan(old=>JSON.stringify(old)===JSON.stringify(result)?old:result)
          }catch(error){
            if (controller.signal.aborted || scanSeq.current !== seq || !initial) return
            setScan({
              status: 'error',
              courses: [],
              incomplete: false,
              reasons: [],
              message: searchErrorMessage(error),
            })
          }finally{running=false}
        }

        void refresh(true)
        const onFocus=()=>{if(!running&&!lockedRef.current&&!document.hidden)void refresh()}
        const timer=syncCourses && setInterval(onFocus,15000)
        if(syncCourses){
          window.addEventListener('focus',onFocus)
          document.addEventListener('visibilitychange',onFocus)
        }
        return () => {
          if(timer)clearInterval(timer)
          if(syncCourses){
            window.removeEventListener('focus',onFocus)
            document.removeEventListener('visibilitychange',onFocus)
          }
          scanSeq.current += 1
          controller.abort()
        }
      }, [mode, workspace.workspaceId, workspace.path, scanSessionId, activeRoot, refreshTick, page, catalog, syncCourses, syncCourses && lessonIds])

      // A membership change tears down the old poller even while a lesson
      // is opening. Resume once after unlock, preserving any launch error.
      useEffect(() => {
        if (!busy && !sent && deferredScan.current) setRefreshTick(tick => tick + 1)
      }, [busy, sent])

      function resetCourseSelection() {
        setSelectedCourse('')
        setIntent('续学')
        setTopic('')
        setTopicOpen(false)
        setProblem(null)
      }

      function enterMode(nextMode) {
        if (busy || sent) return
        onWorkspaceNotice?.(null)
        setMode(nextMode)
        setProblem(null)
        setTopic('')
        setTopicOpen(false)
        if (nextMode === 'new') setIntent('开课')
        else if (nextMode === 'courses') {
          setSelectedCourse('')
          setIntent('续学')
        }
      }

      function selectCourse(course) {
        if (busy || sent) return
        onWorkspaceNotice?.(null)
        if (course !== selectedCourse) {
          setSelectedCourse(course)
          setIntent('续学')
          setTopic('')
          setTopicOpen(false)
        }
        setProblem(null)
      }

      function applyRoot(event) {
        event.preventDefault()
        if (busy || sent) return
        const next = draftRoot.trim()
        if (!validRoot(next)) {
          setRootIssue('请用 / 分隔工作区内的普通目录，每段最多 200 个字符，不可使用隐藏目录、私有文件名或上级路径。')
          return
        }
        onWorkspaceNotice?.(null)
        setRootIssue(null)
        setEditingRoot(false)
        setQuery('')
        setKind('all')
        resetCourseSelection()
        if (next === activeRoot) setRefreshTick(tick => tick + 1)
        else setOutput(next)
      }

      async function submit(event, previous=resumeTarget) {
        event.preventDefault()
        const selectedSession=previous || selectedLesson
        if ((!allowed && !selectedSession) || pending.current || sent) return
        if (!previous && mode === 'courses' && !activeCourse) {
          setProblem(['course', '请先从列表中选择一门课程。'])
          return
        }
        const issue = previous ? null : validate(activeCourse, directory.slice(0,-1-activeCourse.length), topic.trim())
        setProblem(issue)
        if (issue) {
          if (issue[0] === 'topic' && mode === 'courses' && !topicOpen) {
            topicFocusRef.current = true
            setTopicOpen(true)
            return
          }
          const target = event.currentTarget.querySelector(`[name="${issue[0]}"]`)
          if (target) target.focus()
          return
        }
        const controller = new AbortController()
        pending.current = controller
        setBusy(true)
        try {
          if (previous && resumeInPlace) {
            await resumeInPlace(previous)
            return
          }
          const instruction = previous ? lessonText('续学', previous.course, previous.directory || defaultRoot + '/' + previous.course, '') :
            lessonText(activeIntent, activeCourse, directory, topic.trim())
          await startLesson(workspace, instruction, controller.signal, (nextSessionId,view) => {
            if(!inside) setSent(nextSessionId)
            if(open(nextSessionId) && !inside) view?.onClose?.(()=>setSent(null))
          }, { sessionId: selectedSession?.sessionId, searchAnchor:previous?.searchAnchor, directoryKnown:!!selectedSession?.directory, inline, synced: !!selectedItem?.id, catalogHints: scan.courses })
        } catch (error) {
          if (!controller.signal.aborted) {
            if (error instanceof LessonError && error.code === 'workspace-changed') {
              onWorkspaceNotice?.(error.message)
            }
            setProblem(['send', error.short || error.message || '未能完成课堂交接，请检查 DSH 连接和权限。', error.originalSessionId])
          }
        } finally {
          if (!controller.signal.aborted) {
            setBusy(false)
            pending.current = null
          }
        }
      }

      function open(targetSessionId) {
        try { openLesson(targetSessionId); return true }
        catch { setProblem(['open', '已发送课堂请求，但无法切换页面。请从会话列表打开新会话。']) }
      }

      function openFailed() {
        if (!problem?.[2] || inside) return null
        return h('button', {type:'button', className:'lh-link-btn',onClick:()=>open(problem[2])}, '查看 DSH 原会话')
      }

      function field(key, label, value, update, options) {
        const invalid = problem?.[0] === key
        return h('div', { key, className: 'lh-field' },
          h('label', { htmlFor: `${uid}-${key}` }, label),
          h('input', {
            id: `${uid}-${key}`, type: 'text', name: key, value, ...options,
            'aria-invalid': invalid || undefined,
            'aria-describedby': invalid ? `${uid}-error` : undefined,
            onInput: event => { update(event.currentTarget.value); setProblem(null) },
          }))
      }

      const loading = scan.status === 'loading' || scan.status === 'idle'
      const hasInlineFallback = scan.status === 'no-session' || scan.status === 'error' || (scan.status === 'ready' && scan.courses.length === 0)
      const showTopic = topicOpen || topic.length > 0
      const hasTopic = topic.length > 0
      const filtering = !!query.trim() || kind!=='all'

      function renderActionBar(intentList) {
        const disabled = busy || !!sent
        return h('form', { className: 'lh-action-panel', onSubmit: submit, 'aria-label': mode === 'courses' ? '继续学习' : '课堂设置', 'aria-busy': busy },
          mode === 'courses'
            ? h('div', { className: 'lh-selected-head' },
              h('span', { className: 'lh-selected-title' }, selectedItem?.title || activeCourse),
              h('code', { className: 'lh-path-inline' }, `${directory}/`))
            : null,
          h('fieldset', { disabled },
            h('legend', { className: 'lh-legend' }, mode === 'courses' ? '学习方式' : '本次学习'),
            h('div', { className: 'lh-segments' }, intentList.map((item, index) =>
              h('label', {
                key: item,
                htmlFor: `${uid}-${mode}-${index}`,
                className: activeIntent === item ? 'lh-segment is-active' : 'lh-segment',
              },
              h('input', {
                type: 'radio', name: 'intent', id: `${uid}-${mode}-${index}`, value: item,
                checked: activeIntent === item,
                onChange: () => { setIntent(item); setProblem(null) },
              }),
              h('span', null, item)))),
            h('p', { className: 'lh-hint lh-intent-hint' }, intents[activeIntent])),
          mode === 'courses'
            ? h('div', { className: 'lh-topic-toggle' },
              h('div', { className: 'lh-topic-head' },
                h('button', {
                  type: 'button',
                  className: showTopic ? 'lh-disclosure is-open' : 'lh-disclosure',
                  disabled: disabled || hasTopic,
                  'aria-expanded': showTopic,
                  'aria-controls': `${uid}-topic-panel`,
                  onClick: () => { if (!hasTopic) setTopicOpen(value => !value) },
                }, h(ChevronIcon, { size: 14 }), h('span', null, '指定本次主题（选填）')),
                hasTopic && h('button', {
                  type: 'button',
                  className: 'lh-link-btn lh-topic-clear',
                  disabled,
                  onClick: () => { setTopic(''); setTopicOpen(false); setProblem(null) },
                }, '清空并收起')),
              showTopic && h('div', { id: `${uid}-topic-panel`, className: 'lh-topic-panel' },
                field('topic', '本次主题（选填）', topic, setTopic, {
                  ref:topicInput,
                  placeholder: '例如：怎样理解矩阵乘法？', maxLength: 500, disabled,
                  'aria-label': '本次主题（选填）',
                })))
            : [
              field('course', '课程名（必填）', name, setName, {
                key: 'course', required: true,
                placeholder: activeIntent === '开课' ? '例如：线性代数' : '填写原来的课程文件夹名',
                disabled,
              }),
              field('topic', '本次主题（选填）', topic, setTopic, {
                key: 'topic', placeholder: '例如：怎样理解矩阵乘法？', maxLength: 500, disabled,
              }),
              h('div', { key: 'root', className: 'lh-field' },
                field('root', '保存目录（相对工作区）', output, setOutput, {
                  required: true, spellCheck: false, disabled,
                }),
                h('p', { className: 'lh-files' }, h('code', null, `${activeRoot || '…'}/${activeCourse || '课程名'}/`), ` 下的 ${notesFile} 和 ${progressFile}`)),
            ],
          !allowed && !selectedLesson && h('p', { role: 'alert', className: 'lh-error' }, '没有在此工作区新建会话的权限，请切换工作区。'),
          problem && h('p', { role: 'alert', id: `${uid}-error`, className: 'lh-error' }, problem[1], openFailed()),
          sent
            ? h('button', { type: 'button', className: 'lh-primary', onClick: () => open(sent) }, '打开已发送的会话')
            : h('button', { type: 'submit', className: 'lh-primary', disabled: busy || (!allowed && !selectedLesson) },
              busy ? '正在打开课堂…' : activeIntent === '开课' ? '开始上课' : activeIntent === '续学' ? '进入课堂' : activeIntent))
      }

      return h('div', { className: 'lh-composer' },
        !inside && desktop && h('div', {className:'lh-window-toggle'},
          '当前窗口课堂', h('span', null, '关闭课堂即可返回 DSH 原会话')),
        !inside && !desktop && h('label', {className:'lh-window-toggle'},
          h('input',{type:'checkbox', checked:!inline, disabled:busy, onChange:()=>setInline(v=>!v)}),
          '独立课堂窗口', h('span',null, '会话与模型和 DSH 同步')),
        mode === 'courses' && (room.length>0 || scan.courses.length>0 || filtering) &&
          <div className="lh-course-filter">
            <CourseSearch value={query} onChange={setQuery} label="搜索课名或路径" content={!!syncCourses} disabled={busy || !!sent}/>
            <CourseKinds value={kind} onChange={setKind} disabled={busy || !!sent}/>
          </div>,
        mode==='courses' && syncCourses && <ClassroomSearch query={query} kind={kind} scope={[workspace.workspaceId,workspace.path]}
          disabled={busy||!!sent} load={(params,signal)=>syncCourses(workspace,params,signal)}
          open={(target,event)=>submit(event,target)}/>,
        mode === 'courses' && filtering && !loading &&
          <p role="status" className="lh-hint">
            {lessons.length || courses.length
              ? `最近上课 ${lessons.length} · 已有课程 ${courses.length}`
              : syncCourses && query.trim() ? '没有匹配的课名或路径' : '没有匹配的课程'}
            {' '}<button className="lh-link-btn" type="button" disabled={busy || !!sent}
              onClick={()=>{setQuery('');setKind('all')}}>清除筛选</button>
          </p>,
        mode === 'courses' && lessons.length > 0 && h('section',{className:'lh-section'},
          h('div',{className:'lh-section-label'},'最近上课'),
          h('ul',{className:'lh-list lh-course-list','aria-label':'最近上课',onKeyDown:handleListArrowKey},lessons.map(item =>
            h('li',{key:item.sessionId}, h('button',{type:'button',className:'lh-row',disabled:busy||!!sent,
              'aria-current':item.sessionId===sessionId?'true':undefined,
              title:item.directory || item.course,onClick:event=>submit(event,item)},
              h('span',{className:'lh-row-icon'},h(Book,{size:16})),
              h('span',{className:'lh-row-content'},
                h('span',{className:'lh-row-label'},item.title || item.course),
                (item.detail || item.directory) && h('span',{className:'lh-path-suffix'},item.detail || item.directory)),
              h('span',{className:'lh-path-suffix'},item.sessionId===sessionId?'当前会话 · 回到课堂':'继续上课'))))),
          !activeCourse && problem && h('p',{role:'alert',className:'lh-error'},problem[1],openFailed()),
          !activeCourse && sent && h('button',{type:'button',className:'lh-primary',onClick:()=>open(sent)},'打开已发送的会话')),
        mode === 'courses'
          ? h('section', { className: 'lh-section', 'aria-label': '已有课程' },
            h('div', { className: 'lh-section-head' },
              h('div', { className: 'lh-section-label' },
                h('span', null, scan.status === 'ready' && scan.courses.length > 0 ? `已有课程（${courses.length}）` : '已有课程'),
                activeRoot !== defaultRoot && h('code', { className: 'lh-dir-chip', title: `保存目录：${activeRoot}` }, activeRoot)),
              h('div', { className: 'lh-head-actions' },
                h('button', {
                  type: 'button', className: 'lh-ghost-btn', disabled: busy || !!sent || loading || !canScan,
                  onClick: () => {
                    if (busy || sent || loading || !canScan) return
                    onWorkspaceNotice?.(null)
                    setRefreshTick(tick => tick + 1)
                  },
                }, h(RefreshIcon), h('span', null, '刷新')),
                h('button', {
                  type: 'button', className: 'lh-ghost-btn', disabled: busy || !!sent,
                  'aria-expanded': editingRoot,
                  onClick: () => {
                    setDraftRoot(activeRoot)
                    setRootIssue(null)
                    setEditingRoot(value => !value)
                  },
                }, '目录'))),
            editingRoot && h('form', { className: 'lh-dir-editor', onSubmit: applyRoot, 'aria-label': '切换保存目录' },
              h('p', { className: 'lh-workspace-path-detail', title: workspace.path }, `工作区路径：${workspace.path}`),
              h('input', {
                type: 'text', name: 'scanRoot', value: draftRoot, spellCheck: false,
                'aria-label': '保存目录（相对工作区）',
                'aria-invalid': rootIssue ? true : undefined,
                onInput: event => { setDraftRoot(event.currentTarget.value); setRootIssue(null) },
              }),
              h('button', { type: 'submit', className: 'lh-subtle-btn', disabled: busy }, '应用'),
              h('button', {
                type: 'button', className: 'lh-subtle-btn',
                onClick: () => { setEditingRoot(false); setRootIssue(null) },
              }, '取消'),
              rootIssue && h('p', { role: 'alert', className: 'lh-error lh-dir-error' }, rootIssue)),
            loading
              ? h('div', { role: 'status', className: 'lh-loading', 'aria-live': 'polite' },
                h('span', { className: 'lh-status-line' }, '正在查找课程…'),
                h('div', { className: 'lh-skeleton-row', 'aria-hidden': true }),
                h('div', { className: 'lh-skeleton-row is-short', 'aria-hidden': true }))
              : scan.status === 'no-session'
                ? h('div', { role: 'status', className: 'lh-state' },
                  h('p', null, '当前工作区没有可用会话，暂无法读取课程列表。'),
                  h('div', { className: 'lh-inline-actions' },
                    h('button', { type: 'button', className: 'lh-subtle-btn', disabled: busy, onClick: () => enterMode('new') }, '开新课'),
                    h('button', { type: 'button', className: 'lh-subtle-btn', disabled: busy, onClick: () => enterMode('manual') }, '手动填写')))
              : scan.status === 'error'
                ? h('div', { className: 'lh-state' },
                  h('p', { role: 'alert', className: 'lh-error' }, scan.message),
                  h('div', { className: 'lh-inline-actions' },
                    h('button', {
                      type: 'button', className: 'lh-subtle-btn', disabled: busy,
                      onClick: () => setRefreshTick(tick => tick + 1),
                    }, '重试'),
                    h('button', {
                      type: 'button', className: 'lh-subtle-btn', disabled: busy,
                      onClick: () => enterMode('manual'),
                    }, '手动填写')))
              : h('div', null,
                scan.incomplete && h('p', { role: 'status', className: 'lh-notice' },
                  `部分结果：${scan.reasons.join('，')}。`,
                  scan.autoRetry?'回到前台或下次刷新时会自动重试。':'可刷新重试或手动填写。'),
                scan.courses.length === 0
                  ? h('div', { role: 'status', className: 'lh-state' },
                    h('p', null, scan.incomplete
                      ? `在“${activeRoot}”中暂未找到可确认的课程。`
                      : `“${activeRoot}”下还没有已标记的课程。`),
                    h('div', { className: 'lh-inline-actions' },
                      h('button', { type: 'button', className: 'lh-subtle-btn', disabled: busy, onClick: () => enterMode('new') }, '开新课'),
                      h('button', { type: 'button', className: 'lh-subtle-btn', disabled: busy, onClick: () => enterMode('manual') }, '手动填写')))
                  : h('ul', { className: 'lh-list lh-course-list', 'aria-label': '课程列表', onKeyDown: handleListArrowKey },
                    courses.map(item => {
                      const key = selectionKey(item)
                      const selected = selectedCourse === key
                      return h('li', { key },
                        h('button', {
                          type: 'button',
                          className: selected ? 'lh-row is-selected' : 'lh-row',
                          'aria-pressed': selected,
                          disabled: busy || !!sent,
                          onClick: () => selectCourse(key),
                        },
                        h('span', { className: 'lh-row-icon' }, h(Book, { size: 16 })),
                        h('span', { className: 'lh-row-content' },
                          h('span',{className:'lh-row-label'},item.title || item.course),
                          item.id && h('span',{className:'lh-path-suffix'},item.directory)),
                        item.id && h('span',{className:'lh-path-suffix'},item.kind==='practice'?'练习课':
                          item.channels?.includes('desktop')?'桌面课堂':item.channels?.includes('plugin')?'DSH 课堂':'课程笔记'),
                        selected && h('span', { className: 'lh-row-check', 'aria-hidden': true }, h(CheckIcon))))
                    }))),
            scan.more && h('button',{type:'button',className:'lh-subtle-btn',disabled:busy,onClick:()=>setPage(p=>p+1)},'加载更多课程'),
            activeCourse && renderActionBar(resumeIntents))
          : h('section', { className: 'lh-section', 'aria-label': mode === 'new' ? '开新课' : '手动填写' },
            h('div', { className: 'lh-section-head' },
              h('span', { className: 'lh-section-label' }, mode === 'new' ? '开新课' : '手动填写课程'),
              h('button', {
                type: 'button', className: 'lh-link-btn', disabled: busy || !!sent,
                onClick: () => enterMode('courses'),
              }, '返回课程列表')),
            renderActionBar(mode === 'new' ? ['开课'] : Object.keys(intents))),
        mode === 'courses' && !hasInlineFallback && h('nav', { className: 'lh-footer-actions', 'aria-label': '更多学习入口' },
          h('button', {
            type: 'button', className: 'lh-link-btn', disabled: busy || !!sent,
            onClick: () => enterMode('new'),
          }, '开新课'),
          h('button', {
            type: 'button', className: 'lh-link-btn', disabled: busy || !!sent,
            onClick: () => enterMode('manual'),
          }, '手动填写')))
    }

    function Classroom({ sessionId, sessionDirectory, identifyActive, useWorkspaces, renderFactorySlot, useWorkspaceAccess, scanCourses, syncCourses, startLesson, recentLessons, openLesson, reconnect, refreshTitles }) {
      const snapshot = useWorkspaces(state => state)
      const sessions = React.useSyncExternalStore(fn=>sessionDirectory?.subscribe(fn) || (()=>{}),()=>sessionDirectory?.getSnapshot())
      const [busy, setBusy] = useState(false)
      const [picked, setPicked] = useState()
      const [query,setQuery]=useState('')
      const [chart,setChart]=useState(false)
      const [menu, showMenu] = useState(false)
      const [workspaceNotice, setWorkspaceNotice] = useState(null)
      const anchorRef = useRef(null)
      const error = snapshot.state === 'error'
      const ready = !error && snapshot.phase === 'ready' && snapshot.state === 'idle'
      const workspace = snapshot.items.find(row => picked !== undefined ? row.workspaceId === picked : !!sessionId && row.sessionIds.includes(sessionId))
      const suffixes = useMemo(() => distinguishingPathSuffixes(snapshot.items), [snapshot.items])
      const activeSuffix = workspace ? suffixes.get(workspace.workspaceId) : undefined
      const hasDirectory = !!sessions?.byId
      useEffect(()=>{
        if(!ready || !hasDirectory || !refreshTitles) return
        const controller = new AbortController()
        void refreshTitles(workspace ? [workspace] : snapshot.items, controller.signal).catch(()=>{})
        return ()=>controller.abort()
      },[ready,hasDirectory,workspace?.workspaceId,workspace?.path,refreshTitles])
      const recentAll = useMemo(()=>!workspace && ready && sessions ? snapshot.items.flatMap(ws=>
        recentLessons(ws,snapshot.archivedSessionIds).map(row=>({...row,ws}))
      ).sort((a,b)=>b.time-a.time) : [],[workspace,ready,snapshot,sessions,recentLessons])
      const recentRows = query.trim()
        ? recentAll.filter(row=>courseMatches({...row,path:workspaceTitle(row.ws)+' '+row.ws.path},query,'all',row.ws.path))
        : recentAll.slice(0,5)
      const workspaces = query.trim() ? snapshot.items.filter(ws=>courseMatches({...ws,title:workspaceTitle(ws)},query)) : snapshot.items
      const continuing = useRef()
      useEffect(()=>()=>continuing.current?.abort(),[])
      async function resume(item) {
        if (busy||continuing.current) return
        const controller=new AbortController()
        continuing.current=controller
        setBusy(true)
        setWorkspaceNotice(null)
        try {
          const text=lessonText('续学',item.course,item.directory || defaultRoot+'/'+item.course,'')
          await startLesson(item.ws,text,controller.signal,openLesson,{sessionId:item.sessionId,searchAnchor:item.searchAnchor,directoryKnown:!!item.directory})
        } catch(error) {
          if(!controller.signal.aborted)setWorkspaceNotice(error.originalSessionId ?
            h(React.Fragment, null, error.message, h('button',{type:'button',className:'lh-link-btn',
              onClick:()=>openLesson(error.originalSessionId)},'查看 DSH 原会话')) :
            error.message||'请从原工作区核对这门课。')
        } finally {
          continuing.current=null
          if(!controller.signal.aborted)setBusy(false)
        }
      }

      return h('section', { className: 'lh-classroom', lang: 'zh-CN' },
        h('style', null, styles+searchStyles),
        chart && syncCourses && <HeatmapDialog workspaces={snapshot.items} current={workspace?.workspaceId}
          call={syncCourses} close={()=>setChart(false)}
          theme={document.documentElement.classList.contains('dark')||window.matchMedia?.('(prefers-color-scheme: dark)').matches?'dark':'light'}/>,
        h('div', { className: 'lh-body' },
          h('header', { className: 'lh-header' },
            <div className="lh-section-head">
              {h(sessionId ? 'h2' : 'h1', null, title())}
              {syncCourses&&<button className="lh-link-btn" type="button" data-testid="dsh-heatmap"
                onClick={()=>setChart(true)}><Grid2X2 size={15}/> 学习热力图</button>}
            </div>,
            !workspace && ready && snapshot.items.length > 0 && h('p', { className: 'lh-subtitle' }, recentAll.length?'继续上课，或选择工作区查看全部课程。':'选择存放学习记录的工作区。')),
          !workspace && ready && snapshot.items.length>0 &&
            <CourseSearch value={query} onChange={setQuery} label="搜索最近上课或工作区" content={!!syncCourses} disabled={busy}/>,
          !workspace && ready && syncCourses && <ClassroomSearch query={query} disabled={busy}
            scope={snapshot.items.map(ws=>[ws.workspaceId,ws.path])}
            load={(params,signal)=>syncCourses(null,params,signal)}
            spaceName={id=>{const ws=snapshot.items.find(w=>w.workspaceId===id);return ws&&workspaceTitle(ws)}}
            open={target=>{const ws=snapshot.items.find(w=>w.workspaceId===target.workspaceId);if(ws)void resume({...target,ws})}}/>,
          !workspace && ready && query.trim() && !workspaces.length && !recentRows.length &&
            <p role="status" className="lh-hint">没有匹配的课堂或工作区。 <button type="button"
              className="lh-link-btn" disabled={busy} onClick={()=>setQuery('')}>清除搜索</button></p>,
          recentRows.length>0&&<section className="lh-section">
            <span className="lh-section-label">最近上课</span>
            <ul className="lh-list lh-course-list" aria-label="最近上课" onKeyDown={handleListArrowKey}>
              {recentRows.map(item=><li key={item.sessionId}>
                <button type="button" disabled={busy} className="lh-row" title={item.ws.path} onClick={()=>void resume(item)}>
                  <span className="lh-row-icon"><Book size={16}/></span>
                  <span className="lh-row-content">
                    <span className="lh-row-label">{item.course}</span>
                    {item.detail && <span className="lh-path-suffix">{item.detail}</span>}
                  </span>
                  <span className="lh-path-suffix">{[workspaceTitle(item.ws),suffixes.get(item.ws.workspaceId),'继续上课'].filter(Boolean).join(' · ')}</span>
                </button>
              </li>)}
            </ul>
          </section>,
          error
            ? h('div', { className: 'lh-state' },
              h('p', { role: 'alert', className: 'lh-error' }, '工作区列表加载失败。'),
              h('button', { type: 'button', className: 'lh-subtle-btn', onClick: reconnect }, '重新连接 DSH'))
            : !ready
              ? h('div', { role: 'status', className: 'lh-loading' },
                h('span', { className: 'lh-status-line' }, '正在读取工作区…'),
                h('div', { className: 'lh-skeleton-row', 'aria-hidden': true }))
              : h('div', { className: 'lh-workspace-area' },
                workspace
                  ? h('div', { className: 'lh-workspace-bar' },
                    h('div', { className: 'lh-workspace-current', title: workspace.path },
                      h('span', { className: 'lh-row-icon' }, h(FolderIcon)),
                      h('span', { className: 'lh-workspace-name' },
                        h('span', { className: 'lh-row-label' }, workspaceTitle(workspace)),
                        activeSuffix && h('span', { className: 'lh-path-suffix' }, activeSuffix))),
                    h('button', {
                      ref: anchorRef, type: 'button', className: 'lh-picker lh-picker-compact',
                      disabled: busy, 'aria-haspopup': 'menu', 'aria-expanded': menu,
                      onClick: () => showMenu(!menu),
                    }, h('span', null, '更换'), h(ChevronIcon)))
                  : h('div', { className: 'lh-workspace-select' },
                    h('div', { className: 'lh-section-head' },
                      h('span', { className: 'lh-section-label' }, '工作区'),
                      h('button', {
                        ref: anchorRef, type: 'button', className: 'lh-picker lh-picker-compact',
                        disabled: busy, 'aria-haspopup': 'menu', 'aria-expanded': menu,
                        onClick: () => showMenu(!menu),
                      }, h('span', null, snapshot.items.length ? '管理或添加' : '添加工作区'), h(ChevronIcon))),
                    snapshot.items.length > 0
                      ? h('ul', { className: 'lh-list', 'aria-label': '工作区列表', onKeyDown: handleListArrowKey },
                        workspaces.map(row => {
                          const suffix = suffixes.get(row.workspaceId)
                          return h('li', { key: row.workspaceId },
                            h('button', {
                              type: 'button', className: 'lh-row',
                              title: row.path,
                              disabled: busy,
                              onClick: () => { setPicked(row.workspaceId); setQuery(''); setWorkspaceNotice(null); showMenu(false) },
                            },
                            h('span', { className: 'lh-row-icon' }, h(FolderIcon)),
                            h('span', { className: 'lh-row-content' },
                              h('span', { className: 'lh-row-label' }, workspaceTitle(row)),
                              suffix && h('span', { className: 'lh-path-suffix' }, suffix))))
                        }))
                      : h('p', { role: 'status', className: 'lh-hint' }, picked ? '工作区已移除，请重新选择。' : '还没有工作区。请先在 DSH 添加学习目录。')),
                renderFactorySlot('workspace.picker', {
                  open: menu, anchorRef, selectedId: workspace?.workspaceId,
                  onPick: workspaceId => { setPicked(workspaceId); setQuery(''); setWorkspaceNotice(null); showMenu(false) },
                  onClose: () => showMenu(false),
                }),
                !workspace && picked && snapshot.items.length > 0 && h('p', { role: 'status', className: 'lh-hint' }, '工作区已移除，请重新选择。')),
          workspaceNotice && h('p', { role: 'alert', className: 'lh-error' }, workspaceNotice),
          ready && workspace && h(Composer, {
            key: `${workspace.workspaceId}\0${workspace.path}`,
            workspace, archivedSessionIds: snapshot.archivedSessionIds,
            sessionId, sessionList:sessions, identifyActive, useWorkspaceAccess, scanCourses, syncCourses, startLesson, recentLessons, openLesson, busy, setBusy,
            onWorkspaceNotice: setWorkspaceNotice,
          }),
          h('details', { className: 'lh-desktop-help' },
            h('summary', null, '关于续学与笔记'),
            h('p', null, '从最近上课返回原对话，不会自动发送消息。首次开课沿用 DSH 的默认模型和权限。可在课堂中导出笔记，也可授权 DSH 保存到学习目录。'))))
    }

    const styles = `
      .lh-classroom { width:100%; height:100%; min-width:0; min-height:0; overflow:auto; container-type:inline-size;
        color:var(--dsw-alias-label-primary, CanvasText); background:var(--dsw-alias-bg-base, Canvas);
        font-size:14px; line-height:1.5; overflow-wrap:anywhere }
      .lh-classroom .lh-body { box-sizing:border-box; max-width:640px; margin:0 auto; padding:28px 24px 40px;
        display:flex; flex-direction:column; gap:16px }
      .lh-classroom :is(h1,h2,p,fieldset,legend,ul,li) { margin:0; padding:0; border:0; min-width:0 }
      .lh-classroom ul { list-style:none }
      .lh-classroom .lh-header { display:flex; flex-direction:column; gap:4px }
      .lh-classroom :is(h1,h2) { font-size:20px; font-weight:600; line-height:1.35; letter-spacing:-0.01em }
      .lh-classroom .lh-subtitle,
      .lh-classroom .lh-hint,
      .lh-classroom .lh-files,
      .lh-classroom .lh-status-line,
      .lh-classroom .lh-workspace-path { color:var(--dsw-alias-label-secondary, CanvasText); font-size:12px; line-height:1.5 }
      .lh-classroom .lh-workspace-path-detail { flex:1 0 100%; color:var(--dsw-alias-label-secondary, CanvasText);
        font-size:12px; line-height:1.45; overflow-wrap:anywhere }
      .lh-classroom .lh-workspace-area,
      .lh-classroom .lh-workspace-select,
      .lh-classroom .lh-composer,
      .lh-classroom .lh-section { display:flex; flex-direction:column; gap:8px; min-width:0 }
      .lh-classroom .lh-workspace-bar { display:flex; align-items:center; justify-content:space-between; gap:8px;
        padding:6px 0; border-bottom:0.5px solid var(--dsw-alias-border-l2, GrayText) }
      .lh-classroom .lh-workspace-current { display:flex; align-items:center; gap:6px; min-width:0; flex:1 }
      .lh-classroom .lh-workspace-name { display:flex; align-items:baseline; gap:6px; min-width:0; flex-wrap:wrap }
      .lh-classroom .lh-section-head { display:flex; align-items:center; justify-content:space-between; gap:8px; min-height:28px; flex-wrap:wrap }
      .lh-classroom .lh-section-label { display:flex; align-items:center; gap:6px; min-width:0;
        color:var(--dsw-alias-label-secondary, CanvasText); font-size:12px; font-weight:500; font-variant-numeric:tabular-nums }
      .lh-classroom .lh-dir-chip { padding:1px 6px; border-radius:var(--dsw-radius-sm, 6px);
        background:var(--dsw-alias-bg-layer-1, ButtonFace); color:var(--dsw-alias-label-secondary, CanvasText);
        font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:180px }
      .lh-classroom .lh-head-actions { display:flex; align-items:center; gap:2px; flex:none }
      .lh-classroom .lh-course-filter { display:flex; align-items:center; gap:8px; flex-wrap:wrap }
      .lh-classroom .lh-course-filter .lh-course-search { flex:1 1 200px }
      .lh-classroom .lh-course-filter .lh-course-kinds { flex:1 0 160px }
      .lh-classroom .lh-course-search { display:flex; align-items:center; gap:7px; min-width:0; padding:0 10px;
        color:var(--dsw-alias-label-secondary, CanvasText); background:var(--dsw-alias-bg-layer-1, Canvas);
        border:1px solid var(--dsw-alias-border-l3, GrayText); border-radius:var(--dsw-radius-md, 8px) }
      .lh-classroom .lh-course-search input[type=search] { box-sizing:border-box; width:100%; min-width:0; min-height:34px;
        padding:4px 0; border:0; background:transparent; color:var(--dsw-alias-label-primary, CanvasText);
        font:inherit; font-size:13px; outline:0 }
      .lh-classroom .lh-course-search input::placeholder { color:var(--dsw-alias-label-secondary, CanvasText); opacity:1 }
      .lh-classroom .lh-course-search:focus-within { outline:2px solid var(--dsw-focus-ring-color, Highlight); outline-offset:-2px }
      .lh-classroom .lh-list { display:flex; flex-direction:column; gap:2px }
      .lh-classroom .lh-course-list { max-height:224px; overflow-y:auto; overscroll-behavior:contain; padding:2px 0; scrollbar-gutter:stable }
      .lh-classroom .lh-row { display:flex; align-items:center; gap:8px; width:100%; min-width:0; min-height:36px;
        padding:6px 10px; box-sizing:border-box; border:0; border-radius:var(--dsw-radius-md, 8px);
        background:transparent; color:var(--dsw-alias-label-primary, CanvasText); font:inherit; text-align:start;
        cursor:pointer; transition:background-color 140ms ease }
      .lh-classroom .lh-row-icon { flex:none; display:inline-flex; align-items:center; color:var(--dsw-alias-label-tertiary, GrayText) }
      .lh-classroom .lh-row-content { display:flex; align-items:baseline; gap:6px; min-width:0; flex:1; flex-wrap:wrap }
      .lh-classroom .lh-row-label { min-width:0; flex:0 1 auto; overflow-wrap:anywhere }
      .lh-classroom .lh-path-suffix { flex:none; max-width:100%; color:var(--dsw-alias-label-secondary, CanvasText);
        font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
      .lh-classroom .lh-row-check { flex:none; margin-left:auto; display:inline-flex; align-items:center;
        color:var(--dsw-alias-state-business-primary, Highlight) }
      .lh-classroom .lh-row.is-selected { background:var(--dsw-alias-interactive-bg-active, ButtonFace); font-weight:500 }
      .lh-classroom .lh-row[aria-current=true] { background:var(--dsw-alias-interactive-bg-active, ButtonFace) }
      .lh-classroom .lh-row.is-selected .lh-row-icon { color:var(--dsw-alias-label-primary, CanvasText) }
      .lh-classroom .lh-picker-compact,
      .lh-classroom .lh-ghost-btn { display:inline-flex; align-items:center; gap:4px; min-height:28px; padding:2px 8px;
        border:0; border-radius:var(--dsw-radius-sm, 6px); background:transparent;
        color:var(--dsw-alias-label-secondary, CanvasText); font:inherit; font-size:12px; cursor:pointer;
        transition:background-color 140ms ease, color 140ms ease }
      .lh-classroom .lh-subtle-btn { display:inline-flex; align-items:center; justify-content:center; min-height:32px;
        padding:4px 12px; border:0.5px solid var(--dsw-alias-border-l3, GrayText);
        border-radius:var(--dsw-radius-md, 8px); background:var(--dsw-alias-bg-layer-1, Canvas);
        color:var(--dsw-alias-label-primary, CanvasText); font:inherit; font-size:13px; cursor:pointer }
      .lh-classroom .lh-link-btn { display:inline-flex; align-items:center; min-height:28px; padding:0;
        border:0; background:transparent; color:var(--dsw-alias-label-secondary, CanvasText);
        font:inherit; font-size:12px; cursor:pointer; text-decoration:none }
      .lh-classroom .lh-dir-editor { display:flex; align-items:center; gap:6px; flex-wrap:wrap; padding:2px 0 }
      .lh-classroom .lh-dir-editor input[type=text] { flex:1 1 140px; min-height:32px; padding:4px 10px }
      .lh-classroom .lh-dir-error { flex:1 0 100% }
      .lh-classroom .lh-loading { display:flex; flex-direction:column; gap:8px; padding:4px 0 }
      .lh-classroom .lh-skeleton-row { height:32px; border-radius:var(--dsw-radius-md, 8px);
        background:var(--dsw-alias-interactive-bg-hover, ButtonFace) }
      .lh-classroom .lh-skeleton-row.is-short { width:65% }
      .lh-classroom .lh-state { display:flex; flex-direction:column; align-items:flex-start; gap:10px;
        padding:12px 0; color:var(--dsw-alias-label-secondary, CanvasText); font-size:13px }
      .lh-classroom .lh-inline-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap }
      .lh-classroom .lh-notice { padding:6px 10px; border-radius:var(--dsw-radius-sm, 6px);
        background:var(--dsw-alias-bg-layer-1, ButtonFace); border:0.5px solid var(--dsw-alias-border-l2, GrayText);
        color:var(--dsw-alias-label-secondary, CanvasText); font-size:12px }
      .lh-classroom .lh-action-panel { display:flex; flex-direction:column; gap:12px; margin-top:6px;
        padding-top:14px; border-top:0.5px solid var(--dsw-alias-border-l2, GrayText) }
      .lh-classroom .lh-selected-head { display:flex; align-items:baseline; justify-content:space-between; gap:8px; flex-wrap:wrap }
      .lh-classroom .lh-selected-title { font-weight:600; font-size:14px; overflow-wrap:anywhere }
      .lh-classroom .lh-path-inline { font-size:12px; color:var(--dsw-alias-label-secondary, CanvasText); overflow-wrap:anywhere }
      .lh-classroom .lh-legend { display:block; margin-bottom:6px; color:var(--dsw-alias-label-secondary, CanvasText); font-size:12px; font-weight:500 }
      .lh-classroom .lh-segments { display:inline-flex; flex-wrap:wrap; gap:2px; max-width:100%; padding:2px;
        box-sizing:border-box; border-radius:var(--dsw-radius-md, 8px);
        background:var(--dsw-alias-bg-layer-1, ButtonFace); border:0.5px solid var(--dsw-alias-border-l2, GrayText) }
      .lh-classroom .lh-segment { position:relative; display:inline-flex; align-items:center; justify-content:center;
        min-height:30px; padding:4px 12px; box-sizing:border-box; border:0;
        border-radius:var(--dsw-radius-sm, 6px); background:transparent;
        color:var(--dsw-alias-label-secondary, CanvasText); font-size:13px; cursor:pointer;
        transition:background-color 140ms ease, color 140ms ease, box-shadow 140ms ease }
      .lh-classroom .lh-segment input[type=radio] { position:absolute; opacity:0; width:1px; height:1px; margin:0; pointer-events:none }
      .lh-classroom .lh-segment.is-active { background:var(--dsw-alias-interactive-bg-active, Canvas);
        box-shadow:inset 0 0 0 0.5px var(--dsw-alias-border-l3, GrayText);
        color:var(--dsw-alias-label-primary, CanvasText); font-weight:600 }
      .lh-classroom .lh-segment:has(input:focus-visible) {
        outline:var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, Highlight));
        outline-offset:-2px }
      .lh-classroom fieldset:disabled .lh-segment { color:var(--dsw-alias-label-secondary, CanvasText); cursor:not-allowed }
      .lh-classroom .lh-intent-hint { margin-top:6px }
      .lh-classroom .lh-field { display:flex; flex-direction:column; gap:6px; min-width:0 }
      .lh-classroom .lh-field label { font-size:12px; font-weight:500; color:var(--dsw-alias-label-secondary, CanvasText) }
      .lh-classroom .lh-window-toggle {display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:13px}
      .lh-classroom .lh-window-toggle span {font-size:12px;color:var(--dsw-alias-label-secondary, CanvasText)}
      .lh-classroom input[type=text] { box-sizing:border-box; width:100%; min-width:0; min-height:36px; padding:6px 10px;
        font:inherit; font-size:13px; color:var(--dsw-alias-label-primary, CanvasText);
        caret-color:var(--dsw-alias-state-business-primary, Highlight);
        border-radius:var(--dsw-radius-md, 8px); background:var(--dsw-alias-bg-layer-1, Canvas);
        border:0.5px solid var(--dsw-alias-border-l4, GrayText) }
      .lh-classroom input[type=text]::placeholder { color:var(--dsw-alias-label-secondary, CanvasText); opacity:1 }
      .lh-classroom .lh-topic-toggle { display:flex; flex-direction:column; gap:6px }
      .lh-classroom .lh-topic-head { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap }
      .lh-classroom .lh-disclosure { display:inline-flex; align-items:center; gap:4px; min-height:28px; padding:0;
        border:0; background:transparent; color:var(--dsw-alias-label-secondary, CanvasText);
        font:inherit; font-size:12px; cursor:pointer }
      .lh-classroom .lh-disclosure svg { flex:none; transform:rotate(-90deg); transition:transform 140ms ease }
      .lh-classroom .lh-disclosure.is-open svg { transform:rotate(0deg) }
      .lh-classroom .lh-topic-panel .lh-field label { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap }
      .lh-classroom .lh-topic-clear { font-size:12px }
      .lh-classroom .lh-files code { font-size:inherit; color:var(--dsw-alias-label-primary, CanvasText) }
      .lh-classroom .lh-error {
        color:color-mix(in srgb,var(--dsw-alias-state-error-primary, FireBrick) 90%,var(--dsw-alias-label-primary, CanvasText));
        font-size:12px }
      .lh-classroom button.lh-primary { box-sizing:border-box; width:100%; min-height:38px; padding:8px 14px;
        border:0; border-radius:var(--dsw-radius-md, 8px);
        background:var(--dsw-alias-button-primary-fill, CanvasText);
        color:var(--dsw-alias-bg-base, Canvas); font:inherit; font-size:14px; font-weight:600; cursor:pointer }
      .lh-classroom .lh-footer-actions { display:flex; align-items:center; gap:14px; flex-wrap:wrap; padding-top:4px }
      .lh-classroom .lh-desktop-help { border-top:0.5px solid var(--dsw-alias-border-l2, GrayText);
        padding-top:10px; margin-top:4px; color:var(--dsw-alias-label-secondary, CanvasText); font-size:12px }
      .lh-classroom .lh-desktop-help summary { min-height:28px; line-height:28px; cursor:pointer }
      .lh-classroom .lh-desktop-help p { margin-top:4px; line-height:1.55 }
      .lh-classroom .lh-sr-only { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap }
      .lh-classroom :is(button,input[type=text],summary):focus-visible {
        outline:var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, Highlight));
        outline-offset:-2px }
      .lh-classroom .lh-body :is(button,select,input[type=text],input[type=search]):disabled {
        cursor:not-allowed; opacity:1; color:var(--dsw-alias-label-secondary, CanvasText);
        -webkit-text-fill-color:currentColor; transition:none }
      .lh-classroom button.lh-primary:disabled { background:var(--dsw-alias-interactive-bg-active, ButtonFace) }
      @media (hover: hover) {
        .lh-classroom .lh-row:not(:disabled):not(.is-selected):hover,
        .lh-classroom .lh-picker-compact:not(:disabled):hover,
        .lh-classroom .lh-ghost-btn:not(:disabled):hover,
        .lh-classroom .lh-subtle-btn:not(:disabled):hover,
        .lh-classroom fieldset:enabled .lh-segment:not(.is-active):hover {
          background:var(--dsw-alias-interactive-bg-hover, ButtonFace);
          color:var(--dsw-alias-label-primary, CanvasText) }
        .lh-classroom .lh-link-btn:not(:disabled):hover,
        .lh-classroom .lh-disclosure:not(:disabled):hover { color:var(--dsw-alias-label-primary, CanvasText); text-decoration:underline; text-underline-offset:3px }
        .lh-classroom button.lh-primary:not(:disabled):hover { background:var(--dsw-alias-button-primary-hover, CanvasText) }
      }
      @container (max-width: 500px) {
        .lh-classroom .lh-body { padding:16px 12px 28px; gap:12px }
        .lh-classroom :is(h1,h2) { font-size:17px }
        .lh-classroom .lh-segments { display:grid; width:100%; grid-template-columns:repeat(auto-fit,minmax(min(84px,100%),1fr)) }
        .lh-classroom .lh-segment { justify-content:center; padding:4px 6px }
        .lh-classroom .lh-course-filter .lh-course-kinds { flex-basis:100% }
        .lh-classroom .lh-row>.lh-path-suffix { max-width:48%; white-space:normal; text-align:end }
      }
      @media (pointer:coarse) {
        .lh-classroom :is(.lh-row,.lh-subtle-btn,.lh-primary,input[type=text]),
        .lh-classroom .lh-course-search input[type=search] { min-height:44px; font-size:16px }
        .lh-classroom .lh-course-list { max-height:260px }
        .lh-classroom :is(.lh-segment,.lh-picker-compact,.lh-ghost-btn,.lh-link-btn,.lh-disclosure,.lh-desktop-help summary) { min-height:40px }
      }
      @media (prefers-reduced-motion: reduce) {
        .lh-classroom :is(.lh-row,.lh-picker-compact,.lh-ghost-btn,.lh-segment,.lh-disclosure svg) { transition:none }
      }
    `

    function apply(ctx) {
      const guards = { checkWorkspace, description }
      // The standalone window reuses the launcher and the exact same DSH permissions.
      function useAccess(workspaceId,action) {
        const [allowed,setAllowed] = useState(false)
        useEffect(()=>ctx.uiWorkspace.whenAccess(workspaceId,action,()=>{
          setAllowed(true)
          return ()=>setAllowed(false)
        }),[workspaceId,action])
        return allowed
      }
      function Library({spaces, workspace, firstMode, view, navigate, meta, switchTo}) {
        const [picked,pick]=useState(workspace.workspaceId)
        const [busy,setBusy]=useState(false)
        const [notice,setNotice]=useState('')
        const selection=spaces.items.find(ws=>ws.workspaceId===picked)
        const suffixes=useMemo(()=>distinguishingPathSuffixes(spaces.items),[spaces.items])
        const spaceLabel=ws=>[ws.title?workspaceTitle(ws):ws.path.split(/[\\/]/u).filter(Boolean).at(-1)||ws.path,
          suffixes.get(ws.workspaceId)].filter(Boolean).join(' · ')
        const here=selection?.workspaceId===workspace.workspaceId && selection.path===workspace.path
        const active=here && stillOwned(ctx,workspace,view.id) ? view.id : undefined
        useEffect(()=>{
          if (!selection || firstMode!=='courses') return
          const controller=new AbortController()
          void refreshLessonTitles(ctx,[selection],controller.signal).catch(()=>{})
          return ()=>controller.abort()
        },[selection?.workspaceId,selection?.path,firstMode])
        function resumeInPlace(target) {
          const id=target.sessionId
          if (!stillOwned(ctx,workspace,id)) throw Error('原课堂已归档或移动，请刷新。')
          // A return to the visible session must not remount Study. Its
          // pending question and the live draft ticket already belong to it.
          if (id===view.id) return navigate('class',target.searchAnchor)
          return switchTo(target)
        }
        const inlineStudio={reserve:()=>({
          get id(){return view.id},
          closed:view.closed,show:view.show,hasUnsavedOpening:view.hasUnsavedOpening,discard(){},
        })}
        return <div className="lh-classroom library" data-library={firstMode}>
          <style>{styles+searchStyles}</style>
          <div className="lh-body">
            <div className="lh-library-head">
              <h2>{firstMode==='new'?'新建课程':'全局课程'}</h2>
              <label className="lh-library-space" title={selection?.path}>
                <Folder size={15} aria-hidden="true"/>
                <span>{selection?spaceLabel(selection):'选择工作区'}</span>
                <ChevronDown size={14} aria-hidden="true"/>
                <select id="lh-space" aria-label="工作区" title={selection?.path} disabled={busy} value={picked}
                  onChange={event=>{pick(event.target.value);setNotice('')}}>
                  {spaces.items.map(ws=><option key={ws.workspaceId} value={ws.workspaceId} title={ws.path}>{spaceLabel(ws)}</option>)}
                </select>
              </label>
              <button className="lh-library-back" type="button" disabled={busy} onClick={()=>navigate('class')}>
                <ArrowLeft aria-hidden="true" size={15}/>回到课堂
              </button>
            </div>
            {notice&&<p role="alert">{notice}</p>}
            {selection?<Composer key={selection.workspaceId+'\0'+selection.path} inside firstMode={firstMode}
              sessionId={active} sessionList={ctx.sessions.list?.getSnapshot()}
              currentMeta={active && meta} resumeInPlace={here && switchTo ? resumeInPlace : undefined}
              {...shared} workspace={selection} archivedSessionIds={spaces.archivedSessionIds}
              useWorkspaceAccess={useAccess} busy={busy} setBusy={setBusy} onWorkspaceNotice={setNotice}
              startLesson={(ws,text,signal,onAccepted,options)=>startClass(ctx,inlineStudio,ws,text,signal,onAccepted,{...options,...guards})}
            />:<p>工作区已移除，请重新选择。</p>}
          </div>
        </div>
      }
      const studio = createStudio(ctx, require,Library)
      ctx.effect(() => () => studio.dispose(), 'LearnHarness: lesson windows')
      const shared = {
        sessionDirectory: ctx.sessions.list,
        refreshTitles: (workspaces,signal)=>refreshLessonTitles(ctx,workspaces,signal),
        identifyActive: (ws,id,signal)=>identifyActiveLesson(ctx,ws,id,signal),
        syncCourses: hasSync(ctx) ? (ws,params,signal)=>localCourses(ctx,ws,params,signal) : undefined,
        scanCourses: (sessionId, workspacePath, root, signal, page) =>
          discoverCourses(courseFiles(ctx, workspacePath), sessionId, workspacePath, root, signal, page),
        startLesson: (workspace, text, signal, onAccepted, options) =>
          startClass(ctx, studio, workspace, text, signal, onAccepted, { ...options, ...guards }),
        recentLessons: (ws, archived) => recent(ctx, ws, archived),
        openLesson: sessionId => ctx.uiWorkspace.openSession(sessionId),
        reconnect: () => ctx.connection.reconnect(),
      }
      const face = () => shared
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: id, inject: face }, Classroom))
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id, order: 15, label: title }, Book))
      ctx.effect(() => ctx.sidebarRightTabs.register({ id, kind: id, title,
        guide: [{ id: 'classroom', order: 30, title, icon: Book, description: () => '开课、续学、复测错题或整理课堂笔记' }],
      }), 'LearnHarness: study tab')
      ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: id, inject: face }, Classroom))
    }

    return { inject, apply }
}
