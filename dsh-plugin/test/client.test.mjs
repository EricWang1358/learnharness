import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import * as jsx from 'react/jsx-runtime'
import { createRoot } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { apply as installHost } from '../index.js'
import { courseParts } from '../skill/course.mjs'

const script = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const marker = '<!-- learnharness:course:v1 -->'
const workspace = { workspaceId: 'alpha', title: '学习资料', path: 'E:/Study', sessionIds: ['existing'] }
const other = { workspaceId: 'beta', title: '学习资料', path: 'E:/Other', sessionIds: [] }
const ready = { phase: 'ready', state: 'idle', items: [other, workspace] }
let provider
installHost({ skills: { registerProvider(make) { provider = make() } } })
const [{ name, description, invocation: { modelInvocable } }] = await provider.list()
const skill = { name, description, modelInvocable }

function courseMatches(root, course) {
  return [
    { path: `${root}/${course}/课堂笔记.md`, type: 'file' },
    { path: `${root}/${course}/学习进度.md`, type: 'file' },
  ]
}

function defaultSearch(root) {
  return {
    ok: true,
    value: {
      matches: [...courseMatches(root, '微积分'), ...courseMatches(root, '线性代数')],
      truncated: false,
      incomplete: false,
    },
  }
}

function defaultRead(wsPath, relPath) {
  return {
    ok: true,
    value: {
      absolutePath: `${wsPath}/${relPath}`.replaceAll('/', '\\'),
      version: 'v1',
      offset: 1,
      text: marker,
      lines: 1,
      eof: false,
    },
  }
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

// Only the DSH plugin surface is stubbed: exercise the shipped browser module,
// real React reconciliation, native form events and DSH's public catalog shape.
function mount(t, {
  tab = false,
  state = ready,
  sessionId = tab ? 'existing' : undefined,
  allowed = true,
  catalog = [skill],
  prompt,
  navigate,
  opened = true,
  search,
  read,
  sync,
  sessions,
  version = '0.3.0-rc.4',
  workspaceFiles,
  onCreate,
} = {}) {
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
  const globals = { window, document, IS_REACT_ACT_ENVIRONMENT: true }
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.assign(globalThis, globals)
  const root = createRoot(document.getElementById('root'))
  t.after(() => {
    act(() => root.unmount())
    for (const [key, saved] of previous) {
      if (saved) Object.defineProperty(globalThis, key, saved)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  const slots = new Map()
  let registration, definition, picker
  const calls = []
  const fileCalls = []
  runInNewContext(script, { window: { __ModuleLoader__: { load(entry) { registration = entry } },
    addEventListener() {}, removeEventListener() {} }, document, setInterval, clearInterval, AbortController })
  assert.equal(registration.id, manifest.name)
  const client = registration.factory(key => { if(key === 'react/jsx-runtime') return jsx; assert.equal(key, 'react'); return React })
  const ctx = {
    modules: { manifest: { release: { version } } },
    slots: {
      inject(slot, install) { return install() },
      register(options, Component) { slots.set(options.name, { options, Component }); return () => slots.delete(options.name) },
    },
    effect(install) { install() },
    sidebarRightTabs: { register(spec) { definition = spec; return () => {} } },
    connection: { reconnect() { calls.push('reconnect') }, ...(sync && { isLoopback:true, rpc:{ call:sync } }) },
    modelDirectories: { directoryFor() { return { store: {getSnapshot:()=>({routable:true})} } } },
    workspaces: { list: { getSnapshot: () => state } },
    sessions: {
      ...(sessions && {list:{getSnapshot:()=>sessions,subscribe:()=>()=>{}}}),
      async create(options) { calls.push(['create', { ...options }]); onCreate?.('new', options); return 'new' },
      async using(id, { source, signal }, run) {
        calls.push(['retain', id, source])
        assert.equal(signal.aborted, false)
        try {
          await run({ binding: { session: {
            getSnapshot: () => ({ openState: opened ? 'open' : 'error' }),
            prompt(content, mode, current) {
              assert.equal(current, signal)
              calls.push(['prompt', content[0].text, mode])
              assert.equal(content[0].type, 'text')
              return prompt ? prompt() : { ok: true, value: { accepted: true } }
            },
          } } })
        } finally { calls.push('release') }
      },
    },
    remote: {
      skills: {
        async list({ sessionId: target }, signal) {
          calls.push(['catalog', target]); assert.equal(signal.aborted, false)
          return catalog ? { ok: true, value: { skills: await catalog } } : { ok: false }
        },
      },
      workspaceFiles: workspaceFiles ?? {
        async list() { throw new Error('must never call workspaceFiles.list') },
        async search(target, request, signal) {
          fileCalls.push({
            kind: 'search',
            sessionId: target,
            request: { ...request, excludedPaths: [...request.excludedPaths] },
            signal,
          })
          if (search) return search(target, request, signal)
          const r = request.query.slice(0, -1)
          return defaultSearch(r)
        },
        async read(target, relPath, range, signal) {
          fileCalls.push({ kind: 'read', sessionId: target, path: relPath, range, signal })
          if (read) return read(target, relPath, range, signal)
          const row = state.items.find(item => item.sessionIds.includes(target))
          return defaultRead(row?.path ?? workspace.path, relPath)
        },
      },
    },
    uiWorkspace: { openSession(id) { calls.push(['open', id]); navigate?.() } },
  }
  for (const key of client.inject) assert.ok(key.split('.').reduce((obj, k) => obj[k], ctx), key)
  client.apply(ctx)
  const entry = slots.get(tab ? 'sidebar.right.pane.tab' : 'main')
  const render = (override = {}) => act(() => root.render(React.createElement(entry.Component, {
    ...entry.options.inject(),
    sessionId: 'sessionId' in override ? override.sessionId : sessionId,
    useWorkspaces: selector => selector(state),
    useWorkspaceAccess(id, action) { assert.equal(action, 'session/create'); return allowed },
    renderFactorySlot(key, props) { assert.equal(key, 'workspace.picker'); picker = props; return null },
  })))
  render()
  const get = selector => document.querySelector(selector)
  const all = selector => [...document.querySelectorAll(selector)]
  const event = name => new window.Event(name, { bubbles: true, cancelable: true })
  const clickButton = text => {
    const button = all('button').find(el => el.textContent.trim() === text)
    assert.ok(button, `button "${text}" not found`)
    act(() => button.click())
  }
  const clickRow = text => {
    const button = all('button.lh-row').find(el => el.textContent.includes(text))
    assert.ok(button, `row "${text}" not found`)
    act(() => button.click())
  }
  return {
    document, window, calls, fileCalls, slots, definition, get, all, render, clickButton, clickRow,
    unmount() { act(() => root.unmount()) },
    pick(id) { act(() => picker.onPick(id)) },
    input(key, value) {
      const field = get(`[name="${key}"]`)
      assert.ok(field, `input "${key}" not found`)
      act(() => { field.value = value; field.dispatchEvent(event('input')) })
    },
    click(selector) {
      const el = get(selector)
      assert.ok(el, `selector "${selector}" not found`)
      act(() => el.click())
    },
    submit(count = 1) {
      return act(async () => {
        for (let i = 0; i < count; i++) get('form.lh-action-panel').dispatchEvent(event('submit'))
      })
    },
    submitDir() {
      return act(async () => {
        get('form.lh-dir-editor').dispatchEvent(event('submit'))
      })
    },
  }
}

const legacyHosts = ['0.3.0-rc.4', '0.4.0-alpha.1']
const multiRootHosts = ['0.4.0-rc.1', '0.4.0-rc.2', '0.4.1-alpha.1']

test('the plugin and lockfile declare exactly the tested DSH hosts', () => {
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
  assert.deepEqual(manifest.engines.dsh.split(' || '), [...legacyHosts, ...multiRootHosts])
  assert.deepEqual(lock.packages[''].engines, manifest.engines)
  assert.equal(lock.packages[''].version, manifest.version)
  assert.equal(lock.version, manifest.version)
})

for (const version of multiRootHosts) test(version + ' fallback search binds the primary directory, including marker reads, and rejects the extra root', async t => {
  const calls = []
  const primary = 'E:\\学习资料\\课程'
  const state = { ...ready, items: [{ ...workspace, path: primary, defaultEnvironmentId: 'env' }] }
  const app = mount(t, { state, version, workspaceFiles: {
    async search(id, location, query, signal) {
      calls.push([id, location.path, query?.query, signal])
      return defaultSearch('DSHLearn')
    },
    async read(id, location, range, signal) {
      calls.push([id, location.path, range.limit, signal])
      const name = location.path.includes('微积分') ? '微积分' : '线性代数'
      return defaultRead(name === '微积分' ? primary : 'E:\\附加目录', 'DSHLearn/' + name + '/学习进度.md')
    },
  } })
  app.pick('alpha')
  await flush()
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[0].slice(0, 3), ['existing', primary, 'DSHLearn/'])
  assert.ok(calls[0][3] instanceof AbortSignal)
  for (const [id, file, limit, signal] of calls.slice(1)) {
    assert.equal(id, 'existing')
    assert.match(file, /^E:\\学习资料\\课程\\DSHLearn\\(微积分|线性代数)\\学习进度\.md$/u)
    assert.equal(limit, 1)
    assert.equal(signal, calls[0][3])
  }
  const rows = app.all('ul[aria-label="课程列表"] button')
  assert.equal(rows.length, 1)
  assert.match(rows[0].textContent, /微积分/u)
  assert.deepEqual(app.calls, [])
})

test('a workspace with every session archived can show desktop and practice courses without creating a session', async t=>{
  const requests=[]
  const app=mount(t,{state:{...ready,archivedSessionIds:['existing']},sync:async(channel,method,payload)=>{
    assert.equal(channel,'/api')
    assert.equal(method,'learnharness/sync')
    requests.push(payload)
    return {ok:true,value:[
      {id:'1',title:'代数',directory:'课本/代数',channels:['desktop'],kind:'teach'},
      {id:'2',title:'代数',directory:'DSHLearn/代数-abc',channels:['desktop'],kind:'practice'},
    ]}
  }})
  app.pick('alpha')
  await flush()
  assert.equal(requests.length,1)
  assert.equal(requests[0].workspacePath,workspace.path)
  assert.equal(requests[0].sessionIds.length,0)
  assert.equal(app.all('ul[aria-label="课程列表"] button').length,2)
  app.clickRow('练习课')
  assert.equal(app.get('.lh-selected-head code').textContent,'DSHLearn/代数-abc/')
  app.clickRow('桌面课堂')
  assert.equal(app.get('.lh-selected-head code').textContent,'课本/代数/')
  assert.deepEqual(app.calls,[])
  assert.deepEqual(app.fileCalls,[])
})

test('shipped catalog distinguishes partial from empty, retries the missed session on foreground and keeps the last good list', async t=>{
  const requests=[]
  const course={id:'1',title:'解析几何',directory:'DSHLearn/解析几何',channels:['plugin'],kind:'teach'}
  const values=[
    {courses:[],failures:[{kind:'session',id:'existing',retryable:true}],retryIds:['existing']},
    {courses:[course],failures:[],retryIds:[]},
    {courses:[],failures:[{kind:'catalog',retryable:true}],retryIds:[]},
    {courses:[course],failures:[],retryIds:[]},
  ]
  const app=mount(t,{sessions:{byId:{existing:{id:'existing',title:'学习课堂 · 几何'}}},
    sync:async(_api,_method,params)=>{
      requests.push(params)
      return {ok:true,value:values.shift()}
    }})
  const tick=()=>act(async()=>{app.document.dispatchEvent(new app.window.Event('visibilitychange'))})
  const notice=()=>app.get('[aria-label="已有课程"] .lh-notice')
  const entries=()=>app.all('[aria-label="课程列表"] button')
  app.pick('alpha')
  await flush()
  assert.match(notice().textContent,/部分结果.*1 个会话待同步.*自动重试/u)
  assert.doesNotMatch(app.document.body.textContent,/还没有已标记的课程/u)
  assert.equal(entries().length,0)
  await tick()
  assert.equal(notice(),null)
  assert.equal(entries().length,1)
  app.clickRow('解析几何')
  await tick()
  assert.match(notice().textContent,/本机课程库暂不可用/u)
  assert.equal(entries().length,1)
  assert.equal(entries()[0].getAttribute('aria-pressed'),'true')
  await tick()
  assert.equal(notice(),null)
  assert.deepEqual(requests.map(r=>[...r.sessionIds]),[['existing'],['existing'],[],[]])
  assert.ok(requests.every(r=>r.diagnostics===true))
  assert.deepEqual(app.calls,[])
  assert.deepEqual(app.fileCalls,[])
})

test('both DSH entry points share keys, list workspaces inline with disambiguation, never auto-select', async t => {
  const defaultWs = { workspaceId: 'def', title: 'default-workspace', path: 'E:/Default', sessionIds: [] }
  const app = mount(t, { state: { ...ready, items: [defaultWs, other, workspace] } })
  assert.equal(app.slots.get('main').options.key, app.slots.get('sidebar.panellist').options.id)
  assert.equal(app.slots.get('sidebar.right.pane.tab').options.key, app.definition.id)
  assert.equal(app.definition.guide[0].title(), '学习课堂')
  assert.equal(app.get('form'), null)
  const rows = app.all('[aria-label="工作区列表"] button.lh-row')
  assert.equal(rows.length, 3)
  assert.match(rows[0].textContent, /默认工作区/)
  assert.match(rows[1].textContent, /Other/)
  assert.match(rows[2].textContent, /Study/)
  app.click('.lh-picker')
  assert.equal(app.get('.lh-picker').getAttribute('aria-expanded'), 'true')
  app.clickRow('Study')
  await flush()
  assert.equal(app.get('.lh-workspace-path-detail'), null)
  assert.match(app.get('.lh-workspace-current').textContent, /Study/)
  app.clickButton('目录')
  assert.match(app.get('.lh-workspace-path-detail').textContent, /E:\/Study/)
  app.clickButton('取消')
  assert.equal(app.calls.length, 0)
  app.clickButton('开新课')
  app.input('course', '线性代数')
  app.input('topic', '矩阵乘法')
  await app.submit(2)
  assert.deepEqual(app.calls, [
    ['create', { workspaceId: 'alpha', agentPreset: 'standard' }], ['retain', 'new', 'skillCatalog'], ['catalog', 'new'],
    ['prompt', '/learnharness 开课\n课程名："线性代数"\n课程目录："DSHLearn/线性代数"\n本次主题："矩阵乘法"', 'queue'], ['open', 'new'], 'release',
  ])
  await app.submit()
  assert.equal(app.calls.length, 6)
})

test('returning learner picks a course from list and resumes with zero text inputs', async t => {
  const app = mount(t, { tab: true })
  await flush()
  assert.deepEqual(app.calls, [])
  assert.equal(app.all('input[type="text"]').length, 0)
  assert.match(app.get('.lh-section-label').textContent, /已有课程（2）/)
  assert.equal(app.get('.lh-dir-chip'), null)
  assert.equal(app.fileCalls[0].kind, 'search')
  assert.equal(app.fileCalls[0].sessionId, 'existing')
  assert.deepEqual(app.fileCalls[0].request, {
    query: 'DSHLearn/',
    excludedPaths: ['node_modules'],
    includeHidden: false,
    respectGitignore: false,
  })
  assert.ok(app.fileCalls.filter(call => call.kind === 'read').every(call =>
    call.range.offset === 1 && call.range.limit === 1))

  app.clickRow('微积分')
  assert.deepEqual(app.calls, [])
  assert.equal(app.all('input[type="text"]').length, 0)
  assert.equal(app.get('input[value="续学"]').checked, true)
  await app.submit()
  assert.deepEqual(app.calls, [
    ['create', { workspaceId: 'alpha', agentPreset: 'standard' }], ['retain', 'new', 'skillCatalog'], ['catalog', 'new'],
    ['prompt', '/learnharness 续学\n课程名："微积分"\n课程目录："DSHLearn/微积分"\n本次主题：""', 'queue'], ['open', 'new'], 'release',
  ])
})

test('right sidebar prefers active sessionId when workspace owns multiple sessions', async t => {
  const multi = { ...workspace, sessionIds: ['older', 'active'] }
  const app = mount(t, { tab: true, sessionId: 'active', state: { ...ready, items: [multi] } })
  await flush()
  assert.equal(app.fileCalls[0].sessionId, 'active')
  assert.ok(app.fileCalls.filter(c => c.kind === 'read').every(c => c.sessionId === 'active'))
})

for (const intent of ['续学', '错题复测', '整理课堂笔记']) {
  test(`course selection supports ${intent} with optional topic disclosure`, async t => {
    const app = mount(t, { tab: true })
    await flush()
    app.clickRow('线性代数')
    const radio = app.get(`[value="${intent}"]`)
    act(() => { radio.checked = true; radio.click() })
    app.clickButton('指定本次主题（选填）')
    app.input('topic', '特征值')
    await app.submit()
    assert.equal(app.calls[0][1].workspaceId, 'alpha')
    assert.equal(app.calls[3][1], `/learnharness ${intent}\n课程名："线性代数"\n课程目录："DSHLearn/线性代数"\n本次主题："特征值"`)
  })
}

for (const intent of ['续学', '错题复测', '整理课堂笔记']) {
  test(`manual entry: ${intent} uses owning workspace, chosen output, new native conversation`, async t => {
    const app = mount(t, { tab: true })
    await flush()
    app.clickButton('手动填写')
    app.input('course', '编译原理')
    app.input('root', '课程/手册')
    const radio = app.get(`[value="${intent}"]`)
    act(() => { radio.checked = true; radio.click() })
    await app.submit()
    assert.equal(app.calls[0][1].workspaceId, 'alpha')
    assert.equal(app.calls[3][1], `/learnharness ${intent}\n课程名："编译原理"\n课程目录："课程/手册/编译原理"\n本次主题：""`)
  })
}

test('discovery accepts CRLF marker and rejects invalid paths, incomplete pairs, conflicts and bad markers', async t => {
  const matches = [
    ...courseMatches('DSHLearn', '合法课程'),
    ...courseMatches('DSHLearn', 'CRLF课程'),
    { path: 'DSHLearn/缺进度/课堂笔记.md', type: 'file' },
    { path: 'DSHLearn/缺笔记/学习进度.md', type: 'file' },
    ...courseMatches('DSHLearn', '错标记'),
    ...courseMatches('DSHLearn', '多一行'),
    ...courseMatches('DSHLearn', '空文件'),
    ...courseMatches('DSHLearn', '带BOM'),
    ...courseMatches('DSHLearn', '偏移课'),
    ...courseMatches('DSHLearn', 'Math'),
    ...courseMatches('DSHLearn', 'math'),
    ...courseMatches('dshlearn', '小写根'),
    ...courseMatches('DSHLearn/嵌套', '深层课'),
    ...courseMatches('DSHLearn', '../穿越'),
    ...courseMatches('DSHLearn', '.隐藏'),
    ...courseMatches('DSHLearn', 'auth.json'),
    ...courseMatches('DSHLearn', 'PRN'),
    ...courseMatches('DSHLearn', 'a'.repeat(65)),
    { path: 'DSHLearn\\反斜杠\\课堂笔记.md', type: 'file' },
    { path: 'DSHLearn\\反斜杠\\学习进度.md', type: 'file' },
    { path: 'DSHLearn/非文件/课堂笔记.md', type: 'directory' },
    { path: 'DSHLearn/非文件/学习进度.md', type: 'file' },
  ]
  const read = (target, relPath) => {
    if (relPath.includes('/CRLF课程/')) {
      return { ok: true, value: { absolutePath: `e:\\Study\\${relPath}`.replaceAll('/', '\\'), version: '1', offset: 1, text: `${marker}\r`, lines: 1, eof: false } }
    }
    if (relPath.includes('/错标记/')) {
      return { ok: true, value: { absolutePath: `E:\\Study\\${relPath}`.replaceAll('/', '\\'), version: '1', offset: 1, text: ` ${marker}`, lines: 1, eof: false } }
    }
    if (relPath.includes('/多一行/')) {
      return { ok: true, value: { absolutePath: `E:\\Study\\${relPath}`.replaceAll('/', '\\'), version: '1', offset: 1, text: `${marker}\nextra`, lines: 2, eof: false } }
    }
    if (relPath.includes('/空文件/')) {
      return { ok: true, value: { absolutePath: `E:\\Study\\${relPath}`.replaceAll('/', '\\'), version: '1', offset: 1, text: '', lines: 0, eof: true } }
    }
    if (relPath.includes('/带BOM/')) {
      return { ok: true, value: { absolutePath: `E:\\Study\\${relPath}`.replaceAll('/', '\\'), version: '1', offset: 1, text: `\uFEFF${marker}`, lines: 1, eof: false } }
    }
    if (relPath.includes('/偏移课/')) {
      return { ok: true, value: { absolutePath: `E:\\Other\\${relPath}`.replaceAll('/', '\\'), version: '1', offset: 1, text: marker, lines: 1, eof: false } }
    }
    return defaultRead('E:/Study', relPath)
  }
  const app = mount(t, { tab: true, search: () => ({ ok: true, value: { matches, truncated: false, incomplete: false } }), read })
  await flush()
  const labels = app.all('[aria-label="课程列表"] button.lh-row').map(el => el.textContent.trim())
  assert.deepEqual(labels, ['合法课程', 'CRLF课程'])
  assert.match(app.get('.lh-notice').textContent, /部分结果/)
  assert.match(app.get('.lh-notice').textContent, /大小写冲突/)
  assert.match(app.get('.lh-notice').textContent, /路径不匹配/)
})

test('all reads failing due to session root mismatch shows error state rather than empty', async t => {
  const app = mount(t, {
    tab: true,
    read: (target, relPath) => defaultRead('E:/CompletelyDifferentRoot', relPath),
  })
  await flush()
  assert.match(app.get('[role="alert"]').textContent, /目录与所选工作区不一致/)
  assert.equal(app.all('[aria-label="课程列表"] button.lh-row').length, 0)
  assert.deepEqual(app.calls, [])
})

test('no-session workspace never searches or creates sessions and exposes manual fallback', async t => {
  const app = mount(t, { state: ready })
  app.clickRow('Other')
  await flush()
  assert.equal(app.fileCalls.length, 0)
  assert.deepEqual(app.calls, [])
  assert.match(app.get('.lh-state').textContent, /没有可用会话/)
  app.clickButton('手动填写')
  assert.ok(app.get('input[name="course"]'))
})

test('search failure can retry and recover, and partial results remain selectable', async t => {
  let attempt = 0
  const app = mount(t, {
    tab: true,
    search: () => {
      attempt += 1
      if (attempt === 1) return { ok: false, error: { code: 'workspace-file/search-failed', message: 'boom' } }
      return {
        ok: true,
        value: { matches: [...courseMatches('DSHLearn', '高数')], truncated: true, incomplete: false },
      }
    },
  })
  await flush()
  assert.match(app.get('[role="alert"]').textContent, /无法扫描/)
  app.clickButton('重试')
  await flush()
  assert.equal(attempt, 2)
  assert.match(app.get('.lh-notice').textContent, /部分结果/)
  app.clickRow('高数')
  assert.ok(app.get('form.lh-action-panel'))
})

test('discovery limits read concurrency to 4 and candidate count to 40', async t => {
  const matches = Array.from({ length: 45 }, (_, i) => courseMatches('DSHLearn', `课程-${String(i).padStart(2, '0')}`)).flat()
  let inFlight = 0
  let maxFlight = 0
  let reads = 0
  const app = mount(t, {
    tab: true,
    search: () => ({ ok: true, value: { matches, truncated: false, incomplete: false } }),
    read: async (target, relPath) => {
      reads += 1
      inFlight += 1
      maxFlight = Math.max(maxFlight, inFlight)
      await Promise.resolve()
      await Promise.resolve()
      inFlight -= 1
      return defaultRead('E:/Study', relPath)
    },
  })
  await act(async () => {
    for (let i = 0; i < 60; i++) await Promise.resolve()
  })
  assert.equal(reads, 40)
  assert.ok(maxFlight <= 4)
  assert.match(app.get('.lh-notice').textContent, /前 40 个候选目录/)
})

for (const version of [...multiRootHosts, ...legacyHosts]) {
  for (const loss of ['moved','denied','missing']) test(version + ' cannot reopen a cached file course after verification failed: '+loss, async t => {
    let lost=false
    const app=mount(t,{
      version,tab:true,sync:async()=>{throw Error('offline')},
      workspaceFiles:{
        async search(){
          if(lost&&loss==='missing')return {ok:false,error:{code:'workspace-file/not-found'}}
          return defaultSearch('DSHLearn')
        },
        async read(_,location){
          if(lost&&loss==='denied')return {ok:false,error:{code:'permission/denied'}}
          const rel=location.path?location.path.slice(workspace.path.length+1):location
          return defaultRead(lost?'E:/Other':workspace.path,rel)
        },
      },
    })
    await flush()
    app.clickRow('微积分')
    app.click('.lh-disclosure')
    app.input('topic','保留在原课内')
    lost=true
    app.clickButton('刷新')
    await flush()
    for(const foreground of [false,true]){
      if(foreground)await act(async()=>app.document.dispatchEvent(new app.window.Event('visibilitychange')))
      assert.equal(app.all('ul[aria-label="课程列表"] button').length,0)
      assert.ok(!app.get('.lh-primary')||app.get('.lh-primary').disabled)
      assert.match(app.get('.lh-notice').textContent,/不一致|权限|目录不可用/u)
    }
    assert.deepEqual(app.calls,[])
    lost=false
    app.clickButton('刷新')
    await flush()
    assert.equal(app.all('ul[aria-label="课程列表"] button').length,2)
    assert.deepEqual(app.calls,[])
  })
  test(version + ' file fallback keeps pagination on focus and rechecks files only on explicit requests', async t => {
    const matches = Array.from({ length: 73 }, (_, i) => courseMatches('DSHLearn', '课程' + i)).flat()
    let scans = 0
    const app = mount(t, {
      version, tab: true, sync: async () => { throw Error('offline') },
      workspaceFiles: {
        async search() { scans++; return { ok: true, value: { matches } } },
        async read(_, location) {
          const path = location.path ? location.path.slice(workspace.path.length + 1) : location
          return defaultRead(workspace.path, path)
        },
      },
    })
    const count = () => app.all('ul[aria-label="课程列表"] button').length
    const more = () => app.all('button').some(b => b.textContent === '加载更多课程')
    await flush()
    assert.equal(count(), 40)
    assert.ok(more())
    await act(async () => app.document.dispatchEvent(new app.window.Event('visibilitychange')))
    assert.equal(scans, 1)
    assert.ok(more())
    assert.match(app.get('.lh-notice').textContent, /前 40 个候选目录/)
    app.clickButton('刷新')
    await flush()
    assert.equal(scans, 2)
    app.clickButton('加载更多课程')
    await flush()
    assert.equal(scans, 3)
    assert.equal(count(), 73)
    assert.ok(!more())
    assert.deepEqual(app.calls, [])
  })
}

test('unrelated re-renders do not trigger duplicate scans', async t => {
  const app = mount(t, { tab: true })
  await flush()
  const initialCount = app.fileCalls.filter(c => c.kind === 'search').length
  assert.equal(initialCount, 1)
  app.render()
  app.render()
  await flush()
  assert.equal(app.fileCalls.filter(c => c.kind === 'search').length, 1)
})

test('custom relative output directory validates before scanning and clears prior selection', async t => {
  const app = mount(t, {
    tab: true,
    search: (target, request) => {
      const r = request.query.slice(0, -1)
      return {
        ok: true,
        value: { matches: courseMatches(r, r === 'DSHLearn' ? '默认课' : '自定课'), truncated: false, incomplete: false },
      }
    },
  })
  await flush()
  app.clickRow('默认课')
  assert.ok(app.get('form.lh-action-panel'))
  app.clickButton('目录')
  app.input('scanRoot', '../bad')
  await app.submitDir()
  assert.match(app.get('[role="alert"]').textContent, /普通目录/)
  assert.equal(app.fileCalls.filter(c => c.kind === 'search').length, 1)
  app.input('scanRoot', 'Notes/Courses')
  await app.submitDir()
  await flush()
  assert.equal(app.get('form.lh-action-panel'), null)
  assert.equal(app.get('.lh-dir-chip').textContent, 'Notes/Courses')
  assert.equal(app.fileCalls.filter(c => c.kind === 'search').at(-1).request.query, 'Notes/Courses/')
  app.clickRow('自定课')
  await app.submit()
  assert.equal(app.calls[3][1], '/learnharness 续学\n课程名："自定课"\n课程目录："Notes/Courses/自定课"\n本次主题：""')
})

test('switching workspace path with same id cancels stale scan and ignores old results', async t => {
  const firstSearch = Promise.withResolvers()
  let count = 0
  const state = { ...ready, items: [{ ...workspace }] }
  const app = mount(t, {
    tab: true,
    state,
    search: (target, request, signal) => {
      count += 1
      if (count === 1) return firstSearch.promise
      return { ok: true, value: { matches: courseMatches('DSHLearn', '新路径课'), truncated: false, incomplete: false } }
    },
  })
  await flush()
  const firstSignal = app.fileCalls[0].signal
  state.items = [{ ...workspace, path: 'E:/MovedStudy' }]
  app.render()
  await flush()
  assert.equal(firstSignal.aborted, true)
  firstSearch.resolve({ ok: true, value: { matches: courseMatches('DSHLearn', '旧路径课'), truncated: false, incomplete: false } })
  await flush()
  const labels = app.all('[aria-label="课程列表"] button.lh-row').map(el => el.textContent.trim())
  assert.deepEqual(labels, ['新路径课'])
})

test('keyboard ArrowDown and ArrowUp move focus through list rows', async t => {
  const app = mount(t, { tab: true })
  await flush()
  const rows = app.all('[aria-label="课程列表"] button.lh-row')
  assert.equal(rows.length, 2)
  // linkedom does not update document.activeElement on focus() or ship KeyboardEvent.
  let focused = rows[0]
  Object.defineProperty(app.document, 'activeElement', { configurable: true, get: () => focused })
  for (const row of rows) row.focus = () => { focused = row }
  const key = name => Object.assign(new app.window.Event('keydown', { bubbles: true, cancelable: true }), { key: name })
  act(() => rows[0].dispatchEvent(key('ArrowDown')))
  assert.equal(focused, rows[1])
  act(() => rows[1].dispatchEvent(key('ArrowUp')))
  assert.equal(focused, rows[0])
})

for (const [state, text] of [
  [{ phase: 'pending', state: 'loading', items: [] }, '正在读取工作区'],
  [{ ...ready, items: [] }, '添加工作区'],
  [{ ...ready, state: 'error' }, '工作区列表加载失败'],
]) {
  test(`workspace state: ${text}`, t => {
    const app = mount(t, { state, tab: true })
    assert.ok(app.get('.lh-body').textContent.includes(text))
    assert.equal(app.get('form'), null)
    if (state.state === 'error') app.clickButton('重新连接 DSH')
    assert.deepEqual(app.calls, state.state === 'error' ? ['reconnect'] : [])
  })
}

test('invalid names, directories and embedded slash commands never create a session', async t => {
  const app = mount(t, { tab: true })
  await flush()
  app.clickButton('手动填写')
  for (const [course, root, topic] of [
    ['../课', 'DSHLearn', ''], ['PRN', 'DSHLearn', ''], ['语文', 'x/.env', ''], ['语文', 'x/auth.json', ''],
    ['语文', 'C:/etc', ''], ['a'.repeat(65), 'DSHLearn', ''], ['英语', 'DSHLearn', '举例 /other-skill 请'],
  ]) {
    app.input('course', course); app.input('root', root); app.input('topic', topic)
    if (!topic) assert.throws(() => courseParts(`${root}/${course}`))
    await app.submit()
    assert.ok(app.get('[role=alert]'))
  }
  assert.deepEqual(app.calls, [])
})

for (const [reason, options] of [
  ['workspace denied', { allowed: false }], ['history failure', { opened: false }], ['catalog failure', { catalog: null }],
  ['absent skill', { catalog: [] }], ['shadowing', { catalog: [{ ...skill, path: 'workspace/SKILL.md' }] }],
  ['unexpected metadata', { catalog: [{ ...skill, description: 'different' }] }], ['multiple matches', { catalog: [skill, skill] }],
  ['rejected prompt', { prompt: () => ({ ok: false }) }],
]) {
  test(`stops without fallback or navigation on ${reason}`, async t => {
    const app = mount(t, { tab: true, ...options })
    await flush()
    app.clickRow('微积分')
    await app.submit()
    assert.ok(app.get('[role=alert]'))
    assert.equal(app.calls.some(call => call[0] === 'open'), false)
    assert.equal(app.calls.some(call => call[0] === 'prompt'), !!options.prompt)
    if (options.allowed === false) assert.deepEqual(app.calls, [])
    else assert.equal(app.calls.at(-1), 'release')
  })
}

test('workspace reassignment at the same ID while checking the catalog cannot redirect the prompt', async t => {
  const state = { ...ready }
  const catalog = Promise.withResolvers()
  const app = mount(t, { tab: true, state, catalog: catalog.promise })
  await flush()
  app.clickRow('微积分')
  await app.submit()
  state.items = [{ ...workspace, path: 'E:/Changed' }]
  await act(async () => { catalog.resolve([skill]) })
  assert.match(app.get('[role=alert]').textContent, /工作区已变更/)
  assert.equal(app.calls.at(-1), 'release')
  assert.equal(app.calls.some(call => ['open', 'prompt'].includes(call[0])), false)
})

test('losing the workspace while the catalog is loading cancels the send and releases the reference', async t => {
  const state = { ...ready }
  const catalog = Promise.withResolvers()
  const app = mount(t, { tab: true, state, catalog: catalog.promise })
  await flush()
  app.clickRow('微积分')
  await app.submit()
  assert.equal(app.get('.lh-picker').disabled, true)
  assert.deepEqual(app.calls.at(-1), ['catalog', 'new'])
  state.items = [other]
  app.render()
  assert.equal(app.get('form'), null)
  await act(async () => { catalog.resolve([skill]) })
  assert.equal(app.calls.at(-1), 'release')
  assert.equal(app.calls.some(call => ['open', 'prompt'].includes(call[0])), false)
})

test('a navigation failure after acceptance can reopen but never re-send', async t => {
  const app = mount(t, { tab: true, navigate() { throw new Error('failure') } })
  await flush()
  app.clickRow('微积分')
  await app.submit()
  assert.match(app.get('[role=alert]').textContent, /已发送/)
  app.click('.lh-primary')
  await app.submit()
  assert.equal(app.calls.filter(call => call[0] === 'prompt').length, 1)
  assert.equal(app.calls.filter(call => call[0] === 'open').length, 2)
})

test('main panel preserves sent state and blocks re-send when create prepends sessionId and navigation fails', async t => {
  const ws = { ...workspace, sessionIds: ['existing'] }
  const state = { phase: 'ready', state: 'idle', items: [ws] }
  let app
  app = mount(t, {
    state,
    onCreate(newId) {
      state.items = [{ ...ws, sessionIds: [newId, ...ws.sessionIds] }]
      app.render()
    },
    navigate() { throw new Error('nav failed') },
  })
  app.clickRow('学习资料')
  await flush()
  const searchCountBefore = app.fileCalls.filter(c => c.kind === 'search').length
  assert.equal(searchCountBefore, 1)
  app.clickRow('微积分')
  await app.submit()
  await flush()
  assert.match(app.get('[role=alert]').textContent, /已发送/)
  const reopen = app.get('.lh-primary')
  assert.equal(reopen.textContent.trim(), '打开已发送的会话')
  const refresh = app.all('button').find(el => el.textContent.includes('刷新'))
  assert.equal(refresh.disabled, true)
  act(() => refresh.click())
  await flush()
  assert.equal(app.fileCalls.filter(c => c.kind === 'search').length, 1)
  assert.equal(app.get('.lh-primary').textContent.trim(), '打开已发送的会话')
  app.click('.lh-primary')
  await app.submit()
  assert.equal(app.calls.filter(call => call[0] === 'prompt').length, 1)
  assert.equal(app.calls.filter(call => call[0] === 'open').length, 2)
})

test('switching courses or output directory resets intent and topic to default resume', async t => {
  const app = mount(t, {
    tab: true,
    search: (target, request) => {
      const r = request.query.slice(0, -1)
      return {
        ok: true,
        value: {
          matches: r === 'DSHLearn'
            ? [...courseMatches(r, '微积分'), ...courseMatches(r, '线性代数')]
            : courseMatches(r, '自定课'),
          truncated: false,
          incomplete: false,
        },
      }
    },
  })
  await flush()
  app.clickRow('微积分')
  const retest = app.get('[value="错题复测"]')
  act(() => { retest.checked = true; retest.click() })
  app.clickButton('指定本次主题（选填）')
  app.input('topic', '旧课程主题')

  // Switching to another course resets to default 续学 and clears topic.
  app.clickRow('线性代数')
  assert.equal(app.get('input[value="续学"]').checked, true)
  assert.equal(app.get('input[name="topic"]'), null)

  // Dirty again, then switch output directory and select a new course.
  const notes = app.get('[value="整理课堂笔记"]')
  act(() => { notes.checked = true; notes.click() })
  app.clickButton('指定本次主题（选填）')
  app.input('topic', '旧目录主题')
  app.clickButton('目录')
  app.input('scanRoot', 'Notes/Courses')
  await app.submitDir()
  await flush()
  app.clickRow('自定课')
  assert.equal(app.get('input[value="续学"]').checked, true)
  assert.equal(app.get('input[name="topic"]'), null)
  await app.submit()
  assert.equal(app.calls[3][1], '/learnharness 续学\n课程名："自定课"\n课程目录："Notes/Courses/自定课"\n本次主题：""')
})

test('archived session at front or active tab is skipped in favor of visible session', async t => {
  const ws = { ...workspace, sessionIds: ['archived-top', 'visible'] }
  const partial = mount(t, {
    state: { ...ready, items: [ws], archivedSessionIds: ['archived-top'] },
    sessionId: 'archived-top',
  })
  await flush()
  assert.equal(partial.fileCalls[0].kind, 'search')
  assert.equal(partial.fileCalls[0].sessionId, 'visible')
  assert.ok(partial.fileCalls.filter(c => c.kind === 'read').every(c => c.sessionId === 'visible'))
})

test('all-archived workspace falls back without calling file APIs or duplicating footer actions', async t => {
  const ws = { ...workspace, sessionIds: ['archived-top', 'visible'] }
  const allArchived = mount(t, {
    state: { ...ready, items: [ws], archivedSessionIds: ['archived-top', 'visible'] },
  })
  allArchived.clickRow('学习资料')
  await flush()
  assert.equal(allArchived.fileCalls.length, 0)
  assert.deepEqual(allArchived.calls, [])
  assert.match(allArchived.get('.lh-state').textContent, /没有可用会话/)
  assert.equal(allArchived.get('.lh-footer-actions'), null)
})

test('topic disclosure toggles when empty and never silently hides filled content', async t => {
  const app = mount(t, { tab: true })
  await flush()
  app.clickRow('微积分')
  assert.match(app.get('legend.lh-legend').textContent, /学习方式/)
  const toggle = app.get('button.lh-disclosure')
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(app.get('input[name="topic"]'), null)
  act(() => toggle.click())
  assert.equal(app.get('button.lh-disclosure').getAttribute('aria-expanded'), 'true')
  assert.ok(app.get('input[name="topic"]'))
  // Empty topic collapses back cleanly.
  act(() => app.get('button.lh-disclosure').click())
  assert.equal(app.get('button.lh-disclosure').getAttribute('aria-expanded'), 'false')
  assert.equal(app.get('input[name="topic"]'), null)
  // Filled topic stays visible and cannot be hidden silently; clear & collapse resets it.
  act(() => app.get('button.lh-disclosure').click())
  app.input('topic', '洛必达法则')
  assert.equal(app.get('button.lh-disclosure').disabled, true)
  act(() => app.get('button.lh-disclosure').click())
  assert.equal(app.get('input[name="topic"]').value, '洛必达法则')
  app.clickButton('清空并收起')
  assert.equal(app.get('button.lh-disclosure').getAttribute('aria-expanded'), 'false')
  assert.equal(app.get('input[name="topic"]'), null)
  await app.submit()
  assert.equal(app.calls[3][1], '/learnharness 续学\n课程名："微积分"\n课程目录："DSHLearn/微积分"\n本次主题：""')
})
