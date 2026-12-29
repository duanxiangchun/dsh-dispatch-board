import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

/**
 * lib/client.js 的组件层渲染冒烟测试（无浏览器、无 react 依赖）。
 *
 * 现在有两块看板：右侧栏「本工作区看板」（BoardTab）+ 左侧栏「平台任务看板」（PlatformBoard）：
 *  - conversation.session.header.actions → HeaderBoardAction（按钮 .tb-headbtn + 待办角标）
 *  - sidebar.right.pane.tab             → BoardTab（窄栏 .tb-lanes / 宽栏 .tb-board）
 *  - sidebar.right.pane.tab.title       → BoardTabTitle（chip：glyph + 标题）
 *
 * 做法：
 *  1. node:vm 跑 bundle，stub window.__ModuleLoader__ 捕获 {id, factory}；
 *  2. 用桩 React 替换 require('react')：createElement 产出可遍历的 plain tree，
 *     useState 初始渲染等价于 [initial, noop]，useRef 返回 {current}，
 *     useCallback 按 deps 记忆化（保持引用稳定，避免 effect 抖动），
 *     useEffect 记录并在每次渲染后执行一次（清理函数只记录、不执行）；
 *  3. 小型驱动器在同一实例上支持 setState 触发的重渲染（最多 8 轮），
 *     所以 RPC 桩返回的 snapshot 能真正进入渲染，而不是只停在 null 初值；
 *  4. 假 ctx 支持 ctx.inject(deps, cb)（服务就绪才回调），右侧栏 tab 类型、
 *     右栏导航控制器分别提供桩；组件轮询走 ctx.interval（桩仅记录），
 *     window.setInterval 一次都不会被调用；沙箱里故意没有 ResizeObserver，
 *     因此宽度量不到 → BoardTab 默认窄栏。
 */

const here = dirname(fileURLToPath(import.meta.url))
const clientSource = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

/* ══════════════════════════════════════════════════════════════
 * 桩 React
 * ══════════════════════════════════════════════════════════════ */

let currentInstance = null

function flattenChildren(list) {
  const out = []
  for (const item of list) {
    if (Array.isArray(item)) out.push(...flattenChildren(item))
    else out.push(item)
  }
  return out
}

function createElement(type, props, ...children) {
  return { type, props: props || {}, children: flattenChildren(children) }
}

function hookInstance() {
  if (currentInstance === null) {
    throw new Error('stub React: hook called outside a rendered component')
  }
  return currentInstance
}

function depsChanged(previous, next) {
  if (!previous || !next) return true
  if (previous.length !== next.length) return true
  for (let i = 0; i < previous.length; i += 1) {
    if (!Object.is(previous[i], next[i])) return true
  }
  return false
}

const ReactStub = {
  createElement,
  Fragment: 'Fragment',
  useState(initial) {
    return hookInstance().useState(initial)
  },
  useEffect(fn, deps) {
    hookInstance().useEffect(fn, deps)
  },
  useRef(initial) {
    return hookInstance().useRef(initial)
  },
  useCallback(fn, deps) {
    return hookInstance().useCallback(fn, deps)
  },
  useMemo(fn) {
    return fn()
  },
}

/* ══════════════════════════════════════════════════════════════
 * 树遍历工具
 * ══════════════════════════════════════════════════════════════ */

function expand(node) {
  if (node === null || node === undefined || node === false || node === true) return null
  if (typeof node === 'string' || typeof node === 'number') {
    return { type: '#text', props: {}, children: [], text: String(node) }
  }
  if (Array.isArray(node)) {
    return { type: '#fragment', props: {}, children: node.map(expand).filter(Boolean) }
  }
  if (typeof node !== 'object') {
    return { type: '#text', props: {}, children: [], text: String(node) }
  }
  const type = node.type
  const props = node.props || {}
  if (typeof type === 'function') {
    currentInstance = null // 子组件（Banner/Col/Card/BoardGlyph）不允许调用 hooks；一旦调用立刻显式失败
    return expand(type(props))
  }
  const children = Array.isArray(node.children) ? node.children.map(expand).filter(Boolean) : []
  return { type: String(type), props, children }
}

function collect(node, out = []) {
  if (!node) return out
  out.push(node)
  for (const child of node.children || []) collect(child, out)
  return out
}

function textOf(node) {
  if (!node) return ''
  if (node.type === '#text') return node.text
  return (node.children || []).map(textOf).join('')
}

function classOf(node) {
  const value = node && node.props ? node.props.className : ''
  return typeof value === 'string' ? value : ''
}

function hasClass(node, name) {
  return classOf(node).split(/\s+/).includes(name)
}

function nodesWithClass(tree, name) {
  return collect(tree).filter((node) => hasClass(node, name))
}

function buttons(tree) {
  return collect(tree).filter((node) => node.type === 'button')
}

function buttonTexts(tree) {
  return buttons(tree).map((node) => textOf(node).trim()).filter((text) => text !== '')
}

function includesText(tree, needle) {
  return textOf(tree).includes(needle)
}

/**
 * 看板顶部的「操作反馈」横幅（notice）：Banner 渲染时带 × 关闭按钮（onClose）。
 * fixture 默认的 preset 缺失横幅没有关闭按钮，用它区分「本次点击的提示」和常驻横幅。
 */
function noticeBanners(tree) {
  return nodesWithClass(tree, 'tb-banner').filter((node) => collect(node).some((child) => hasClass(child, 'tb-banner-close')))
}

/* ══════════════════════════════════════════════════════════════
 * 组件驱动器（支持 setState 重渲染；effect 只执行一次/按 deps）
 * ══════════════════════════════════════════════════════════════ */

class ComponentInstance {
  constructor(Component, props) {
    this.Component = Component
    this.props = props || {}
    this.hooks = []
    this.hookIndex = 0
    this.pendingEffects = []
    this.cleanups = []
    this.dirty = false
    this.passes = 0
  }

  useState(initial) {
    const index = this.hookIndex
    this.hookIndex += 1
    let hook = this.hooks[index]
    if (hook === undefined) {
      hook = { kind: 'state', value: typeof initial === 'function' ? initial() : initial }
      this.hooks[index] = hook
    }
    const instance = this
    const setState = (next) => {
      const value = typeof next === 'function' ? next(hook.value) : next
      if (Object.is(value, hook.value)) return
      hook.value = value
      instance.dirty = true
    }
    return [hook.value, setState]
  }

  useRef(initial) {
    const index = this.hookIndex
    this.hookIndex += 1
    if (this.hooks[index] === undefined) this.hooks[index] = { kind: 'ref', current: initial }
    return this.hooks[index]
  }

  useCallback(fn, deps) {
    const index = this.hookIndex
    this.hookIndex += 1
    const hook = this.hooks[index]
    if (hook === undefined || depsChanged(hook.deps, deps)) {
      this.hooks[index] = { kind: 'callback', fn, deps }
      return fn
    }
    return hook.fn
  }

  useEffect(fn, deps) {
    const index = this.hookIndex
    this.hookIndex += 1
    const hook = this.hooks[index]
    if (hook === undefined || depsChanged(hook.deps, deps)) {
      this.hooks[index] = { kind: 'effect', deps }
      this.pendingEffects.push(fn)
    }
  }

  async runEffects() {
    const pending = this.pendingEffects
    this.pendingEffects = []
    for (const fn of pending) {
      const cleanup = fn()
      if (typeof cleanup === 'function') this.cleanups.push(cleanup)
    }
  }

  /**
   * 卸载：执行所有 effect 的 cleanup（相当于 React 卸载时框架做的事）。
   * 驱动器平时只记录 cleanup 不执行；需要验证「卸载 → 重新挂载」的用例显式调用这里。
   */
  unmount() {
    const cleanups = this.cleanups
    this.cleanups = []
    this.tree = null
    for (const fn of cleanups) fn()
  }

  async run(maxPasses = 8) {
    let tree = null
    for (let pass = 0; pass < maxPasses; pass += 1) {
      this.passes = pass + 1
      this.dirty = false
      this.hookIndex = 0
      currentInstance = this
      let rendered
      try {
        rendered = this.Component(this.props)
      } finally {
        currentInstance = null
      }
      tree = expand(rendered)
      await this.runEffects()
      await new Promise((resolve) => setImmediate(resolve))
      if (!this.dirty) break
    }
    if (this.dirty) throw new Error('component did not settle within ' + String(maxPasses) + ' render passes')
    this.tree = tree
    return tree
  }
}

async function renderComponent(Component, props) {
  const instance = new ComponentInstance(Component, props)
  const tree = await instance.run()
  return { tree, instance }
}

/* ══════════════════════════════════════════════════════════════
 * bundle 加载 + 假宿主（slots / ctx.inject / connection / 右栏服务）
 * ══════════════════════════════════════════════════════════════ */

function createDocumentStub() {
  const styleTags = []
  const documentStub = {
    visibilityState: 'visible',
    querySelector(selector) {
      const match = /data-plugin-css="([^"]+)"/.exec(String(selector))
      if (!match) return null
      return styleTags.find((tag) => tag.attrs['data-plugin-css'] === match[1]) || null
    },
    createElement(tagName) {
      return {
        tagName,
        attrs: {},
        textContent: '',
        setAttribute(name, value) {
          this.attrs[name] = value
        },
        appendChild() {},
        removeChild() {
          const index = styleTags.indexOf(this)
          if (index >= 0) styleTags.splice(index, 1)
        },
      }
    },
    head: {
      appendChild(tag) {
        styleTags.push(tag)
      },
    },
    documentElement: { appendChild() {} },
    styleTags,
  }
  return documentStub
}

function createHarness(options = {}) {
  const captured = {}
  const warnings = []
  const sandboxErrors = []
  const sandboxConsole = {
    log() {},
    info() {},
    debug() {},
    warn(...args) {
      warnings.push(args.map((arg) => String(arg)).join(' '))
    },
    error(...args) {
      sandboxErrors.push(args.map((arg) => String(arg)).join(' '))
    },
  }
  const windowCounters = { setInterval: 0, clearInterval: 0, setTimeout: 0, clearTimeout: 0 }
  const scheduledTimeouts = []
  const documentStub = createDocumentStub()
  const fakeWindow = {
    __ModuleLoader__: {
      load(definition) {
        captured.definition = definition
      },
    },
    setInterval() {
      windowCounters.setInterval += 1
      return 0
    },
    clearInterval() {
      windowCounters.clearInterval += 1
    },
    setTimeout(fn, ms) {
      windowCounters.setTimeout += 1
      const id = windowCounters.setTimeout
      scheduledTimeouts.push({ id, fn, ms, cleared: false })
      return id
    },
    clearTimeout(id) {
      windowCounters.clearTimeout += 1
      const hit = scheduledTimeouts.find((t) => t.id === id)
      if (hit) hit.cleared = true
    },
    confirm: () => true,
  }

  // 注意：故意不提供 AbortSignal 和 ResizeObserver（覆盖降级分支，并让 BoardTab 走窄栏）。
  // FileReader 桩：粘贴图片用 file.dataUrl 直接返回；真实浏览器里由 FileReader 读 Blob。
  class FileReaderStub {
    readAsDataURL(file) {
      const result =
        file && typeof file.dataUrl === 'string'
          ? file.dataUrl
          : 'data:' + (file && file.type ? file.type : 'image/png') + ';base64,' + (file && file.base64 ? file.base64 : '')
      Promise.resolve().then(() => {
        this.result = result
        if (typeof this.onload === 'function') this.onload()
      })
    }
  }
  const sandbox = {
    window: fakeWindow,
    document: documentStub,
    console: sandboxConsole,
    Date,
    Math,
    JSON,
    Promise,
    String,
    Number,
    Object,
    Array,
    Symbol,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    FileReader: FileReaderStub,
  }
  vm.createContext(sandbox)
  vm.runInContext(clientSource, sandbox, { filename: 'lib/client.js' })

  assert.ok(captured.definition, 'window.__ModuleLoader__.load must be called')
  assert.equal(captured.definition.id, 'dsh-dispatch-board')
  assert.equal(typeof captured.definition.factory, 'function')

  const exported = captured.definition.factory((specifier) => {
    if (specifier === 'react') return ReactStub
    throw new Error('unexpected require: ' + specifier)
  })

  const rpcCalls = []
  const intervals = []
  const localeRegistrations = []
  const injectRequests = []
  const scopeEffects = []
  const registrations = []
  const tabs = { definitions: [], disposed: [] }
  const openTabCalls = []
  const hideCalls = []
  const defaultRpc = options.rpc || ((channel, endpoint, payload) => {
    if (endpoint === 'session-info') {
      return Promise.resolve({
        ok: true,
        value: { sessionId: payload && payload.sessionId, cwd: options.sessionCwd || null },
      })
    }
    return Promise.resolve({ ok: true, value: options.snapshot || {} })
  })

  const tabsService = options.sidebarRightTabs === false ? undefined : {
    register(definition) {
      tabs.definitions.push(definition)
      return () => {
        tabs.disposed.push(definition.id)
        const index = tabs.definitions.indexOf(definition)
        if (index >= 0) tabs.definitions.splice(index, 1)
      }
    },
  }
  // 右栏服务桩：默认「没展开、没有活动 tab」，即任何点击都走 openTab（保持既有用例行为）。
  // sidebarRightActive / sidebarRightExpanded 也接受函数（用例里想中途换状态时用），
  // sidebarRightMissing 列出要摘掉的 API，用来验证缺 API 时退回 openTab、不抛错。
  const readOption = (value) => (typeof value === 'function' ? value() : value)
  const sidebarRightService = options.sidebarRight === false ? undefined : {
    openTab(kind) {
      openTabCalls.push(kind)
    },
    active() {
      return readOption(options.sidebarRightActive)
    },
    isExpanded() {
      return readOption(options.sidebarRightExpanded) === true
    },
    hide(tabId) {
      hideCalls.push(tabId)
    },
  }
  for (const method of options.sidebarRightMissing || []) {
    if (sidebarRightService) delete sidebarRightService[method]
  }

  const services = {
    slots: {
      inject(_name, factory) {
        const dispose = factory()
        return typeof dispose === 'function' ? dispose : () => {}
      },
      register(registration, component) {
        registrations.push({ options: registration, component })
        return () => {}
      },
    },
    connection: {
      rpc: {
        call(channel, endpoint, payload) {
          rpcCalls.push({ channel, endpoint, payload })
          return Promise.resolve(defaultRpc(channel, endpoint, payload))
        },
      },
    },
    locale: {
      register(namespace, lang, dict) {
        localeRegistrations.push({ namespace, lang, dict })
        return () => {}
      },
      unregister() {},
      bind: () => (key) => key,
      getLocale: () => ({ active: 'zh-CN' }),
    },
  }
  const openSessionCalls = []
  const uiWorkspaceService = options.uiWorkspace === false ? undefined : {
    openSession(sessionId) {
      openSessionCalls.push(sessionId)
      // 让用例模拟「宿主 openSession 同步抛错」（典型：sessions.retain: unknown session <id>）。
      if (typeof options.openSessionImpl === 'function') options.openSessionImpl(sessionId)
    },
  }
  const scopeServices = {
    uiWorkspace: uiWorkspaceService,
    sidebarRightTabs: tabsService,
    sidebarRight: sidebarRightService,
  }

  const effects = []
  const cleanups = []
  const fakeCtx = {
    get(name) {
      return services[name]
    },
    effect(fn) {
      effects.push(fn)
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return () => {}
    },
    inject(deps, callback) {
      injectRequests.push([...deps])
      if (deps.some((dep) => scopeServices[dep] === undefined)) return () => {}
      const scope = {
        effect(fn, label) {
          const cleanup = fn()
          const entry = { label, cleanup }
          scopeEffects.push(entry)
          return () => {
            if (typeof cleanup === 'function') cleanup()
          }
        },
      }
      for (const dep of deps) scope[dep] = scopeServices[dep]
      callback(scope)
      return () => {}
    },
    interval(fn, ms) {
      const entry = { fn, ms }
      intervals.push(entry)
      return () => {
        const index = intervals.indexOf(entry)
        if (index >= 0) intervals.splice(index, 1)
      }
    },
    timeout() {
      return () => {}
    },
    on() {
      return () => {}
    },
  }

  exported.apply(fakeCtx)

  const componentOf = (name) => {
    const found = registrations.find((entry) => entry.options.name === name)
    assert.ok(found, 'slot ' + name + ' must be registered')
    return found.component
  }

  return {
    exported,
    registrations,
    componentOf,
    rpcCalls,
    intervals,
    localeRegistrations,
    injectRequests,
    scopeEffects,
    tabs,
    openTabCalls,
    hideCalls,
    sidebarRightService,
    openSessionCalls,
    document: documentStub,
    windowCounters,
    scheduledTimeouts,
    warnings,
    sandboxErrors,
    services,
    effects,
    cleanups,
  }
}

/* ══════════════════════════════════════════════════════════════
 * snapshot 夹具：2 个工作区、4 个状态、5 条任务（跨工作区 + 一条无 cwd）
 * ══════════════════════════════════════════════════════════════ */

const NOW = Date.now()
const minutesAgo = (n) => new Date(NOW - n * 60000).toISOString()

const WS_A = 'C:\\work\\a'
const WS_B = 'C:\\work\\b'

function makeSnapshot(overrides = {}) {
  return Object.assign(
    {
      version: 1,
      revision: 1,
      boardPath: 'C:\\Users\\duan\\.dsh\\storages\\taskboard\\board.json',
      pluginVersion: '0.1.0',
      config: {
        pollEnabled: true,
        pollIntervalMs: 15000,
        dispatchMode: 'workspace-lead', // v0.2.0 新默认
        mainSessionId: null,
        mainSessionTitle: '',
        workspaceLeads: {},
      },
      // v0.2.0：组长 / 主会话运行时视图（revision 不变也会变）
      leads: { main: null, workspaces: [] },
      poll: {
        lastRunAt: minutesAgo(1),
        lastDispatchAt: minutesAgo(3),
        lastDispatchSessionId: '0123456789abcdef',
        lastDispatchSessionTitle: '主会话',
        lastDispatchTaskId: null,
        lastSkipReason: 'agent-busy',
      },
      workspaces: [
        { id: 'w1', path: WS_A, title: '工作区 A', status: 'ok' },
        { id: 'w2', path: WS_B, title: '', status: 'ok' },
      ],
      agents: [
        { sessionId: '0123456789abcdef', title: '主会话', status: 'running', cwd: WS_A },
        { sessionId: 'fedcba9876543210', title: '备用会话', status: 'idle', cwd: WS_B },
      ],
      preset: {
        installed: false,
        path: 'bundle:presets/taskboard.patch.yml',
        reason: '当前部署没有 agentPresets 服务（需要 dsh-web-app profile）',
        restartRequired: false,
        broken: '',
      },
      tasks: [
        {
          id: 't-1',
          title: '梳理看板数据模型',
          status: 'todo',
          cwd: WS_A,
          note: '先定 board.json 的字段',
          assignee: 'main',
          notificationCount: 3,
          updatedAt: minutesAgo(5),
        },
        {
          id: 't-2',
          title: '实现轮询自动派发',
          status: 'todo',
          cwd: WS_B,
          source: 'agent',
          updatedAt: minutesAgo(12),
        },
        {
          id: 't-3',
          title: '写客户端渲染冒烟测试',
          status: 'doing',
          cwd: null,
          result: '四列已渲染',
          lastError: '上一次投递超时',
          updatedAt: minutesAgo(30),
        },
        {
          id: 't-4',
          title: '打通宿主 RPC',
          status: 'done',
          cwd: WS_A,
          result: 'snapshot / add-task 已通',
          updatedAt: minutesAgo(90),
        },
        {
          id: 't-5',
          title: '归档过期的旧任务',
          status: 'archived',
          cwd: WS_B,
          updatedAt: minutesAgo(180),
        },
      ],
    },
    overrides,
  )
}

const TASK_TITLES = [
  '梳理看板数据模型',
  '实现轮询自动派发',
  '写客户端渲染冒烟测试',
  '打通宿主 RPC',
  '归档过期的旧任务',
]

const WS_A_TITLES = ['梳理看板数据模型', '打通宿主 RPC']
const COLUMN_TITLES = ['待开始', '进行中', '已完成', '已归档']
// v0.5.4：「已归档」列默认隐藏 → 默认可见的只有前三个状态列。
const VISIBLE_COLUMN_TITLES = ['待开始', '进行中', '已完成']
const CARD_BUTTONS = ['开始', '立即派发', '完成', '归档', '重新打开', '打回', '编辑', '删除']

/* ══════════════════════════════════════════════════════════════
 * 通用小工具
 * ══════════════════════════════════════════════════════════════ */

const SESSION_A = '0123456789abcdef'

function countCalls(harness, endpoint) {
  return harness.rpcCalls.filter((call) => call.endpoint === endpoint).length
}

function composerInput(tree) {
  return collect(tree).find((node) => node.type === 'input' && node.props.className === 'tb-input')
}

function submitButton(tree) {
  return buttons(tree).find((node) => textOf(node).trim() === '添加到待开始')
}

function selectByAria(tree, label) {
  return collect(tree).find((node) => node.type === 'select' && node.props['aria-label'] === label)
}

function optionTexts(select) {
  return collect(select)
    .filter((node) => node.type === 'option')
    .map((node) => textOf(node))
}

function renderNarrow(BoardTab, extraProps = {}) {
  return renderComponent(
    BoardTab,
    Object.assign({ useTabInfo: () => ({ sidebar: { fullscreen: false } }) }, extraProps),
  )
}

function renderWide(BoardTab, extraProps = {}) {
  return renderComponent(
    BoardTab,
    Object.assign({ useTabInfo: () => ({ sidebar: { fullscreen: true } }) }, extraProps),
  )
}

/** 输入标题 → 重渲染 → 点「添加到待开始」→ 等 RPC 落地。 */
async function addTaskByUi(render, titleValue) {
  const rendered = await render()
  const input = composerInput(rendered.tree)
  assert.ok(input, 'composer input must render')
  input.props.onChange({ target: { value: titleValue } })
  const filled = await rendered.instance.run()
  const submit = submitButton(filled)
  assert.ok(submit, 'submit button must render')
  assert.equal(submit.props.disabled, false, 'submit becomes enabled once the form is valid')
  submit.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  return rendered
}

/* ══════════════════════════════════════════════════════════════
 * 用例：会话 header 入口按钮（打开右侧栏）
 * ══════════════════════════════════════════════════════════════ */

test('HeaderBoardAction：按钮 + glyph + 待办角标，点击打开右侧栏 taskboard tab', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const HeaderBoardAction = harness.componentOf('conversation.session.header.actions')
  const { tree, instance } = await renderComponent(HeaderBoardAction, {})

  assert.equal(tree.type, 'button')
  assert.ok(hasClass(tree, 'tb-headbtn'), 'header entry must be a .tb-headbtn button')
  assert.equal(tree.props['aria-label'], '打开任务看板（右侧栏）')
  assert.match(String(tree.props.title), /2 个待开始任务/)

  const svg = collect(tree).find((node) => node.type === 'svg')
  assert.ok(svg, 'header entry must render the board glyph')
  assert.equal(svg.props.width, 16)
  assert.equal(collect(svg).filter((node) => node.type === 'rect').length, 4)

  const badge = nodesWithClass(tree, 'tb-badge')
  assert.equal(badge.length, 1, 'two todo tasks must show a badge')
  assert.equal(textOf(badge[0]), '2')

  assert.equal(countCalls(harness, 'snapshot'), 1)
  assert.equal(harness.rpcCalls[0].channel, '/taskboard')
  assert.equal(harness.intervals.length, 1)
  assert.equal(harness.intervals[0].ms, 6000)
  assert.equal(harness.windowCounters.setInterval, 0)
  assert.ok(instance.cleanups.length >= 1, 'effect cleanup must be recorded')

  assert.doesNotThrow(() => tree.props.onClick())
  assert.deepEqual(harness.openTabCalls, ['taskboard'])
})

test('HeaderBoardAction：RPC 失败不崩无角标；右栏服务缺失时点击只告警', async () => {
  const failHarness = createHarness({
    rpc: () => Promise.resolve({ ok: false, error: { code: 'network', message: 'boom' } }),
  })
  const failTree = (await renderComponent(failHarness.componentOf('conversation.session.header.actions'), {})).tree
  assert.equal(nodesWithClass(failTree, 'tb-badge').length, 0)
  assert.equal(failTree.props.title, '任务看板')
  failTree.props.onClick()
  assert.deepEqual(failHarness.openTabCalls, ['taskboard'])

  const missingHarness = createHarness({ snapshot: makeSnapshot(), sidebarRight: false })
  const missingTree = (await renderComponent(missingHarness.componentOf('conversation.session.header.actions'), {})).tree
  assert.doesNotThrow(() => missingTree.props.onClick())
  assert.deepEqual(missingHarness.openTabCalls, [])
  assert.ok(
    missingHarness.warnings.some((line) => line.includes('打开右侧看板失败')),
    'missing sidebarRight must degrade with a warning, got: ' + JSON.stringify(missingHarness.warnings),
  )
})

/* ══════════════════════════════════════════════════════════════
 * 用例：会话 header 按钮「再点一次收起」（toggle）
 * ══════════════════════════════════════════════════════════════ */

test('HeaderBoardAction：看板已展开且是活动 tab 时，再点一次只调 hide 收起，不 openTab', async () => {
  // TabRecord 实测形状 { id, kind, title, contentId }（sidebar-right/lib/client.js 的 seedRecord）。
  const boardTab = { id: 'tab-taskboard-1', kind: 'taskboard', title: '任务看板', contentId: 'page:dsh-taskboard' }
  const harness = createHarness({
    snapshot: makeSnapshot(),
    sidebarRightActive: boardTab,
    sidebarRightExpanded: true,
  })
  const { tree } = await renderComponent(harness.componentOf('conversation.session.header.actions'), {})

  assert.doesNotThrow(() => tree.props.onClick())
  assert.deepEqual(harness.hideCalls, ['tab-taskboard-1'], 're-click must hide the tab that is already showing')
  assert.deepEqual(harness.openTabCalls, [], 're-click must not open/focus the tab again')
})

test('HeaderBoardAction：已收起 / 活动 tab 是别的类型时，点击仍 openTab 打开并聚焦', async () => {
  // 1) 已收起：活动 tab 仍停在看板页，但列是折起来的 —— 应该打开而不是 hide。
  const collapsed = createHarness({
    snapshot: makeSnapshot(),
    sidebarRightActive: { id: 'tab-taskboard-1', kind: 'taskboard' },
    sidebarRightExpanded: false,
  })
  const collapsedTree = (await renderComponent(collapsed.componentOf('conversation.session.header.actions'), {})).tree
  assert.doesNotThrow(() => collapsedTree.props.onClick())
  assert.deepEqual(collapsed.openTabCalls, ['taskboard'], 'collapsed column must open the board')
  assert.deepEqual(collapsed.hideCalls, [])

  // 2) 列展开着，但活动 tab 是别的插件（例如文件树）：点 header 应该聚焦/打开看板。
  const other = createHarness({
    snapshot: makeSnapshot(),
    sidebarRightActive: { id: 'tab-files-1', kind: 'files' },
    sidebarRightExpanded: true,
  })
  const otherTree = (await renderComponent(other.componentOf('conversation.session.header.actions'), {})).tree
  assert.doesNotThrow(() => otherTree.props.onClick())
  assert.deepEqual(other.openTabCalls, ['taskboard'], 'a foreign active tab must not be hidden')
  assert.deepEqual(other.hideCalls, [])

  // 3) 没有活动 tab（空右栏 / 会话刚切过来）：照旧打开。
  const empty = createHarness({ snapshot: makeSnapshot(), sidebarRightExpanded: true })
  const emptyTree = (await renderComponent(empty.componentOf('conversation.session.header.actions'), {})).tree
  assert.doesNotThrow(() => emptyTree.props.onClick())
  assert.deepEqual(empty.openTabCalls, ['taskboard'])
  assert.deepEqual(empty.hideCalls, [])
})

test('HeaderBoardAction：hide / active / isExpanded 任一缺失时退回 openTab，不抛错', async () => {
  for (const method of ['hide', 'active', 'isExpanded']) {
    const harness = createHarness({
      snapshot: makeSnapshot(),
      sidebarRightActive: { id: 'tab-taskboard-1', kind: 'taskboard' },
      sidebarRightExpanded: true,
      sidebarRightMissing: [method],
    })
    const { tree } = await renderComponent(harness.componentOf('conversation.session.header.actions'), {})
    assert.doesNotThrow(() => tree.props.onClick(), 'missing ' + method + ' must not throw')
    assert.deepEqual(harness.openTabCalls, ['taskboard'], 'missing ' + method + ' must fall back to openTab')
    assert.deepEqual(harness.hideCalls, [], 'missing ' + method + ' must not call hide')
  }
})

/* ══════════════════════════════════════════════════════════════
 * 用例：右栏 tab 标题 chip
 * ══════════════════════════════════════════════════════════════ */

test('BoardTabTitle：优先用宿主 tab 标题，缺省/抛错时退回「任务看板」', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const BoardTabTitle = harness.componentOf('sidebar.right.pane.tab.title')

  const withHost = await renderComponent(BoardTabTitle, {
    useTabInfo: () => ({ tab: { title: '任务看板 · 会话 A' } }),
  })
  assert.ok(hasClass(withHost.tree, 'tb-tabtitle'))
  assert.ok(includesText(withHost.tree, '任务看板 · 会话 A'), 'host tab title should win')
  const svg = collect(withHost.tree).find((node) => node.type === 'svg')
  assert.ok(svg, 'chip must carry the board glyph')
  assert.equal(svg.props.width, 14)

  const withoutHook = await renderComponent(BoardTabTitle, {})
  assert.ok(includesText(withoutHook.tree, '任务看板'))

  const brokenHook = await renderComponent(BoardTabTitle, {
    useTabInfo: () => {
      throw new Error('tab store unavailable')
    },
  })
  assert.ok(includesText(brokenHook.tree, '任务看板'), 'throwing useTabInfo must fall back to the local label')
})

/* ══════════════════════════════════════════════════════════════
 * 用例：BoardTab —— 本工作区看板（右栏）
 * ══════════════════════════════════════════════════════════════ */

test('BoardTab（窄栏）：只显示本工作区任务，.tb-lanes + 新建提示带工作区名', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const BoardTab = harness.componentOf('sidebar.right.pane.tab')
  const { tree, instance } = await renderNarrow(BoardTab, { sessionId: SESSION_A })

  assert.equal(tree.props['data-narrow'], 'true', 'narrow lane layout expected without ResizeObserver')
  assert.equal(tree.props['data-layout'], 'narrow')
  assert.equal(nodesWithClass(tree, 'tb-lanes').length, 1, 'narrow uses .tb-lanes')
  assert.equal(nodesWithClass(tree, 'tb-board').length, 0, 'narrow must not render the four-column board')

  // v0.3.8 / v0.7.3：顶部不再渲染轮询状态副标题，新建区也不再渲染「加备注」按钮与下方说明文案
  assert.ok(!includesText(tree, '上次检查'), 'header polling status subtitle is removed')
  assert.ok(!includesText(tree, '加进「待开始」后由主 Agent 自动接手'), 'v0.7.3: composer auto-hint removed')
  assert.ok(!buttonTexts(tree).includes('加备注'), 'v0.7.3: composer add-note button removed')
  assert.equal(nodesWithClass(tree, 'tb-notice').length, 0, 'known workspace must not show the unknown notice')

  const columns = nodesWithClass(tree, 'tb-col')
  assert.equal(columns.length, 3, 'v0.5.4：归档 lane 默认隐藏，只渲染三个状态 lane')
  assert.deepEqual(
    columns.map((node) => node.props['data-status']),
    ['todo', 'doing', 'done'],
  )
  for (const column of columns) {
    assert.equal(column.props['data-compact'], 'true', 'narrow lanes are compact')
  }
  const columnText = columns.map((node) => textOf(node)).join('|')
  for (const label of VISIBLE_COLUMN_TITLES) {
    assert.ok(columnText.includes(label), 'missing column title: ' + label)
  }
  assert.ok(!columnText.includes('已归档'), '归档 lane 默认不渲染')

  // 只显示 cwd 属于工作区 A 的两条任务
  const cards = nodesWithClass(tree, 'tb-card')
  assert.equal(cards.length, 2, 'only tasks of the current workspace render')
  const pageText = textOf(tree)
  for (const title of WS_A_TITLES) {
    assert.ok(pageText.includes(title), 'missing workspace task: ' + title)
  }
  for (const title of ['实现轮询自动派发', '写客户端渲染冒烟测试', '归档过期的旧任务']) {
    assert.ok(!pageText.includes(title), 'task from another workspace / no cwd must not render: ' + title)
  }

  // t-33：卡片正文只剩标题 + 操作按钮，note / result / 执行者 / 通知次数 / 相对时间都不再上卡片
  assert.ok(!includesText(tree, '先定 board.json 的字段'), 'task note must not render on the card')
  assert.ok(!includesText(tree, '结论: snapshot / add-task 已通'), 'task result must not render on the card')
  assert.ok(!includesText(tree, '执行者: main'), 'assignee must not render on the card')
  assert.ok(!includesText(tree, '已通知 3 次'), 'notificationCount must not render on the card')
  assert.ok(!includesText(tree, '5 分钟前'), 'relative time must not render on the card')
  assert.ok(!includesText(tree, '上一次投递超时'), 'lastError must not render on the card either')
  for (const cls of ['tb-card-note', 'tb-card-result', 'tb-card-error', 'tb-card-meta', 'tb-card-tag', 'tb-card-lead']) {
    assert.equal(nodesWithClass(tree, cls).length, 0, 'card must not render .' + cls)
  }
  // 每张卡片 = 标题 + 操作行，并且带等高样式类（真实高度靠 CSS，见下面的 CSS 断言）
  for (const card of cards) {
    assert.ok(hasClass(card, 'tb-card-fixed'), 'card must carry the equal-height class .tb-card-fixed')
    assert.equal(card.children.length, 2, 'card body must be title + action row only')
    assert.ok(hasClass(card.children[0], 'tb-card-titlebtn'))
    assert.ok(hasClass(card.children[1], 'tb-card-actions'))
    assert.equal(card.children[0].props.title, textOf(card.children[0]), 'title attribute keeps the full title')
  }

  const labels = buttonTexts(tree)
  for (const label of ['开始', '立即派发', '编辑', '删除', '归档', '打回', '全部派发', '全部归档', '刷新', '暂停轮询', '添加到待开始']) {
    assert.ok(labels.includes(label), 'missing card button: ' + label)
  }
  assert.ok(!labels.includes('同步模式预设'))
  assert.ok(!labels.includes('一键归档已完成'), 'platform-only button must not leak into the right board')

  // 窄栏页脚只留版本号
  assert.equal(collect(tree).find((node) => node.type === 'code'), undefined)
  assert.ok(includesText(tree, 'v0.1.0'))
  assert.ok(!includesText(tree, '数据文件'))

  // 预设未安装 → warn banner
  const banners = nodesWithClass(tree, 'tb-banner')
  assert.equal(banners.length, 1)
  assert.equal(banners[0].props['data-tone'], 'warn')
  assert.ok(includesText(banners[0], '没有找到「任务看板 · 工作区组长（自动）」'))

  // 一次 snapshot + 一次 session-info（挂载时问工作区）；轮询走 ctx.interval
  // （t-34：卡片不再用相对时间，30s 的 setNow 定时器已删除，只剩轮询一个 interval）
  assert.equal(countCalls(harness, 'snapshot'), 1)
  assert.equal(countCalls(harness, 'session-info'), 1)
  assert.equal(harness.intervals.length, 1)
  assert.equal(harness.windowCounters.setInterval, 0)
  assert.equal(instance.cleanups.length, 2)
})

test('BoardTab（窄栏）：顶部不再渲染轮询状态副标题，新建区也不再渲染加备注与说明文案', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const { tree } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  assert.ok(!includesText(tree, '每 15s 轮询'))
  assert.ok(!includesText(tree, '上次检查'))
  assert.ok(!includesText(tree, '加进「待开始」后由主 Agent 自动接手'))
  assert.ok(!buttonTexts(tree).includes('加备注'))
})

test('卡片精简（t-33）：只渲染标题 + 操作按钮，等高样式类/CSS 齐备，行内编辑不改高度', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  const cards = nodesWithClass(tree, 'tb-card')
  assert.equal(cards.length, 2)
  for (const card of cards) {
    // 卡片正文 = 标题 + 操作行（没有 note / result / lastError / meta）
    assert.equal(card.children.length, 2, 'card body must be exactly title + action row')
    const [titleNode, actionRow] = card.children
    assert.ok(hasClass(titleNode, 'tb-card-title'), 'first child is the title')
    assert.ok(hasClass(titleNode, 'tb-card-titlebtn'), 'title keeps the detail click handler')
    assert.equal(titleNode.props.role, 'button', 'title stays keyboard accessible')
    assert.equal(titleNode.props.tabIndex, 0)
    assert.equal(titleNode.props.title, textOf(titleNode), 'title attribute keeps the full title text')
    assert.ok(hasClass(actionRow, 'tb-card-actions'), 'second child is the action row')
    assert.ok(buttons(actionRow).length >= 3, 'action buttons survive the trim')
    // 等高样式类：真实高度靠 CSS（浏览器验证），这里断言类名存在
    assert.ok(hasClass(card, 'tb-card-fixed'), 'card must carry the equal-height class')
  }
  for (const cls of ['tb-card-note', 'tb-card-result', 'tb-card-error', 'tb-card-meta']) {
    assert.equal(nodesWithClass(tree, cls).length, 0, 'card must not render .' + cls)
  }

  // 等高规则（t-42）：整卡没有固定高度，等高靠「标题固定 2 行高度」+ 正常 gap 撑出来。
  // 原先的 min-height:var(--tb-card-h,108px) 会把 2 行标题卡片撑高，多余高度由
  // 操作行 margin-top:auto 塞成标题与按钮之间的空行——两条都已删除。
  assert.ok(clientSource.includes('.tb-card-fixed{gap:5px;padding:9px 10px 8px}'), 'card keeps auto height with the tight gap/padding')
  assert.ok(!/\.tb-card-fixed\{[^}]*min-height/.test(clientSource), 'card must not carry a fixed min-height any more')
  assert.ok(!clientSource.includes('--tb-card-h'), 'the dead --tb-card-h variable is gone')
  assert.ok(!/\.tb-card-fixed \.tb-card-actions\{[^}]*margin-top/.test(clientSource), 'action row is no longer pinned with margin-top')
  assert.ok(!/\.tb-card-actions\{[^}]*margin-top:auto/.test(clientSource), 'no action row uses margin-top:auto')
  assert.ok(clientSource.includes('border-radius:var(--dsw-radius-sm);min-width:0;box-sizing:border-box}'), 'card uses border-box')
  assert.ok(clientSource.includes('min-height:2.8em'), 'title reserves exactly two lines (2.8em = 2 x 1.4em)')
  assert.ok(clientSource.includes('-webkit-line-clamp:2'), 'title clamps to two lines')

  // 行内编辑态保持现状：编辑卡片没有 .tb-card-fixed，高度自适应、不受精简影响
  const editButton = buttons(cards[0]).find((node) => textOf(node).trim() === '编辑')
  assert.ok(editButton, 'todo card still exposes 编辑')
  editButton.props.onClick()
  const editingTree = await instance.run()
  const editingCard = collect(editingTree).find(
    (node) => hasClass(node, 'tb-card') && collect(node).some((child) => hasClass(child, 'tb-edit')),
  )
  assert.ok(editingCard, 'editing card must render the inline editor')
  assert.ok(!hasClass(editingCard, 'tb-card-fixed'), 'inline editor keeps auto height')
  assert.ok(collect(editingCard).some((node) => node.type === 'textarea'), 'note textarea still renders while editing')

  // 编辑态能真的保存：改标题 → 保存 = 一次 update-task（顺带守住「保存」按钮曾引用未定义 saveEdit 的崩点）
  const titleInput = collect(editingCard).find((node) => node.type === 'input')
  assert.ok(titleInput, 'editing card exposes the title input')
  titleInput.props.onChange({ target: { value: '改过的标题' } })
  const editedTree = await instance.run()
  const saveButton = buttons(editedTree).find((node) => textOf(node).trim() === '保存')
  assert.ok(saveButton, 'editing card exposes 保存')
  saveButton.props.onClick()
  await settle()
  const updates = harness.rpcCalls.filter((call) => call.endpoint === 'update-task')
  assert.equal(updates.length, 1, '保存 issues exactly one update-task')
  assert.deepEqual(Object.assign({}, updates[0].payload), {
    id: 't-1',
    title: '改过的标题',
    note: '先定 board.json 的字段',
  })
  assert.equal(collect(await instance.run()).filter((node) => hasClass(node, 'tb-edit')).length, 0, '保存 closes the inline editor')
})

test('待你处理卡片：问题最多两行（.tb-needs-card-q 带 -webkit-line-clamp:2）', () => {
  const rule = clientSource.match(/\.tb-needs-card-q\{[^}]*\}/)
  assert.ok(rule, '.tb-needs-card-q 规则必须存在')
  assert.match(rule[0], /-webkit-line-clamp:2/, '问题最多两行，与文档「最多两行」一致')
  assert.match(rule[0], /overflow:hidden/, 'line-clamp 需要 overflow:hidden 才生效')
  assert.match(rule[0], /-webkit-box-orient:vertical/, 'line-clamp 需要 vertical box 才生效')
  // 渲染侧确实用了这个类（不是只有 CSS 没有 DOM）
  assert.ok(clientSource.includes("className: 'tb-needs-card-q'"), '卡片仍渲染 .tb-needs-card-q')
})

test('BoardTab（宽栏）：fullscreen 时用 .tb-board 四列，页脚含 boardPath，且没有「派发给」选择器', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const BoardTab = harness.componentOf('sidebar.right.pane.tab')
  const { tree, instance } = await renderWide(BoardTab, { sessionId: SESSION_A })

  assert.equal(tree.props['data-narrow'], 'false')
  assert.equal(tree.props['data-layout'], 'wide')
  assert.equal(nodesWithClass(tree, 'tb-board').length, 1)
  assert.equal(nodesWithClass(tree, 'tb-lanes').length, 0)

  const columns = nodesWithClass(tree, 'tb-col')
  assert.equal(columns.length, 3, 'v0.5.4：归档列默认隐藏')
  assert.deepEqual(
    columns.map((node) => node.props['data-status']),
    ['todo', 'doing', 'done'],
  )
  for (const column of columns) {
    assert.equal(column.props['data-compact'], 'false')
  }
  assert.equal(nodesWithClass(tree, 'tb-card').length, 2)
  const pageText = textOf(tree)
  for (const title of WS_A_TITLES) {
    assert.ok(pageText.includes(title), 'missing workspace task: ' + title)
  }

  const code = collect(tree).find((node) => node.type === 'code')
  assert.ok(code, 'wide footer must render a <code> node')
  assert.equal(textOf(code), 'C:\\Users\\duan\\.dsh\\storages\\taskboard\\board.json')
  assert.ok(includesText(tree, '数据文件'))
  assert.ok(includesText(tree, '看板数据保存在本机'))
  assert.ok(includesText(tree, 'v0.1.0'))

  // v0.3.7：顶部栏不再直接放「间隔」「派发到」下拉，全部收进「设置」面板
  assert.equal(collect(tree).filter((node) => node.type === 'select').length, 0, '设置面板收起时右栏看板无下拉框')
  const settingsBtn = buttons(tree).find((node) => textOf(node).trim() === '设置')
  assert.ok(settingsBtn, '顶部栏提供「设置」按钮')
  settingsBtn.props.onClick()
  const expanded = await instance.run()
  const selects = collect(expanded).filter((node) => node.type === 'select')
  assert.equal(
    selects.length,
    7,
    'poll-interval + dispatch-mode + worktree-isolation + worktree-merge-mode + stale-check + long-run-check + worker-model selects inside settings panel',
  )
  const dispatchSelect = selects.find((node) => node.props['aria-label'] === '派发到')
  assert.ok(dispatchSelect, 'dispatch-mode select must render inside settings panel')
  const modeValues = collect(dispatchSelect)
    .filter((node) => node.type === 'option')
    .map((node) => node.props.value)
  // v0.2.0：默认 workspace-lead（工作区组长），旧三模式保留兼容
  assert.deepEqual(modeValues, ['workspace-lead', 'new', 'creator', 'auto'])
  assert.equal(dispatchSelect.props.value, 'workspace-lead', 'default dispatch mode is workspace-lead')
  assert.ok(includesText(dispatchSelect, '工作区组长（推荐）'))
  assert.ok(!includesText(expanded, '派发给'), 'the old per-session dispatch-target selector must be gone')
  assert.ok(!includesText(expanded, '加进「待开始」后由主 Agent 自动接手'), 'v0.7.3: composer auto-hint removed')
})

test('BoardTab：工作区未知（无 sessionId / 历史会话）时给说明条并显示空看板', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const { tree } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'))

  assert.equal(tree.props['data-narrow'], 'true')
  assert.equal(nodesWithClass(tree, 'tb-card').length, 0, 'unknown workspace shows no tasks')
  assert.equal(nodesWithClass(tree, 'tb-col').length, 3, 'empty board still renders the three visible lanes (归档默认隐藏)')
  const notices = nodesWithClass(tree, 'tb-notice')
  assert.equal(notices.length, 1)
  assert.ok(includesText(notices[0], '无法确定当前工作区'))
  assert.equal(countCalls(harness, 'session-info'), 0, 'no session id means no session-info probe')
  assert.equal(countCalls(harness, 'snapshot'), 1)
})

test('BoardTab：新建任务把当前会话 sessionId 带进 add-task payload（不带 cwd）', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  await addTaskByUi(
    () => renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: 'session-abc' }),
    '把任务绑定到本对话',
  )

  const addCall = harness.rpcCalls.find((call) => call.endpoint === 'add-task')
  assert.ok(addCall, 'clicking 添加到待开始 must call add-task')
  assert.equal(addCall.channel, '/taskboard')
  // payload 由 vm 沙箱里的组件创建，跨 realm 对象先拷回本 realm 再比较
  assert.deepEqual(Object.assign({}, addCall.payload), { title: '把任务绑定到本对话', sessionId: 'session-abc' })
  assert.equal('cwd' in addCall.payload, false, 'right board lets the host resolve cwd from sessionId')
})

test('BoardTab：没有 sessionId 时 add-task payload 不带会话绑定', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  await addTaskByUi(() => renderNarrow(harness.componentOf('sidebar.right.pane.tab')), '普通任务')

  const addCall = harness.rpcCalls.find((call) => call.endpoint === 'add-task')
  assert.ok(addCall)
  assert.deepEqual(Object.assign({}, addCall.payload), { title: '普通任务' })
  assert.equal(Object.prototype.hasOwnProperty.call(addCall.payload, 'sessionId'), false)
})

test('BoardTab：当前会话有 cwd 时新建提示写工作区名，否则退回通用提示', async () => {
  const snapshot = makeSnapshot({
    workspaces: [],
    agents: [
      { sessionId: 'session-abc', status: 'running', cwd: 'C:\\Users\\duan\\Code\\demo\\demo\\日常问答' },
      { sessionId: 'session-other', status: 'idle', cwd: 'C:\\work\\demo' },
    ],
  })
  const harness = createHarness({ snapshot })
  const BoardTab = harness.componentOf('sidebar.right.pane.tab')

  const matched = await renderNarrow(BoardTab, { sessionId: 'session-abc' })
  // v0.7.3：新建区移除「加备注」和下方说明文案（仅上传中才展示 .tb-composer-meta）
  assert.equal(nodesWithClass(matched.tree, 'tb-hint').length, 0, 'v0.7.3: composer hint removed')
  assert.ok(!buttonTexts(matched.tree).includes('加备注'))
  assert.equal(typeof composerInput(matched.tree).props.onPaste, 'function', 'main composer input accepts pasted images')
})

/* ══════════════════════════════════════════════════════════════
 * 用例：左侧栏平台看板入口图标
 * ══════════════════════════════════════════════════════════════ */

test('PlatformPanelIcon：todo+doing 角标 + 6s 轮询 snapshot', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const Icon = harness.componentOf('sidebar.panellist')
  const { tree, instance } = await renderComponent(Icon, { size: 18 })

  assert.ok(hasClass(tree, 'tb-icon'))
  assert.match(String(tree.props.title), /任务看板/)
  assert.match(String(tree.props.title), /3 条待处理/)

  const svg = collect(tree).find((node) => node.type === 'svg')
  assert.ok(svg, 'platform entry must render the board glyph')
  assert.equal(svg.props.width, 18)
  assert.equal(collect(svg).filter((node) => node.type === 'rect').length, 4)

  const badge = nodesWithClass(tree, 'tb-badge')
  assert.equal(badge.length, 1, 'todo + doing = 3 must show a badge')
  assert.equal(textOf(badge[0]), '3')

  // t-89：两枚角标收在一个 .tb-badges 组里；量到宿主标签前 data-badge-anchor=icon（CSS 退回图标角）。
  const group = nodesWithClass(tree, 'tb-badges')
  assert.equal(group.length, 1, 'badges must be wrapped in one .tb-badges group')
  assert.equal(tree.props['data-badge-anchor'], 'icon')
  assert.equal(tree.props.style, undefined, 'no label anchor before any DOM measurement')
  assert.equal(group[0].props['aria-hidden'], 'true')

  assert.equal(countCalls(harness, 'snapshot'), 1)
  assert.equal(harness.intervals.length, 1)
  assert.equal(harness.intervals[0].ms, 6000)
  assert.equal(harness.windowCounters.setInterval, 0)
  assert.ok(instance.cleanups.length >= 1)
})

test('PlatformPanelIcon：RPC 失败时不崩、不显示角标', async () => {
  const harness = createHarness({
    rpc: () => Promise.resolve({ ok: false, error: { code: 'network', message: 'boom' } }),
  })
  const result = await renderComponent(harness.componentOf('sidebar.panellist'), { size: 20 })
  assert.equal(nodesWithClass(result.tree, 'tb-badge').length, 0)
  assert.equal(nodesWithClass(result.tree, 'tb-badges').length, 0, '无角标时连角标组都不渲染')
  assert.equal(result.tree.props.title, '任务看板')
  const svg = collect(result.tree).find((node) => node.type === 'svg')
  assert.equal(svg.props.width, 20)
})

test('PlatformPanelIcon（t-87 / t-89）：.tb-icon 居中 + 角标组贴宿主标签右上角', () => {
  // 真实几何（字形中心 == 条目中心、角标在「任务看板」文字右上角）只有浏览器能算：这里是 VM + React 桩，
  // 没有 CSS 引擎，所以只守「规则形状」。回归点：不加规则时 span 被宿主 inline-flex 块级化，
  // 内联 <svg> 按行盒基线排布、继承条目 line-height:22px，字形比条目中心高 3px（真机 1280 实测
  // 205 vs 208）；同时 .tb-badge 没有定位祖先，角标被钉到视口角上。
  const iconCss = clientSource.match(/\.tb-icon\{[^}]*\}/)
  assert.ok(iconCss, '.tb-icon 规则必须存在（缺失时入口图标按行盒基线排布、偏高 3px）')
  assert.match(iconCss[0], /position:relative/, '角标需要 .tb-icon 作为定位上下文')
  assert.match(iconCss[0], /display:inline-flex/)
  assert.match(iconCss[0], /align-items:center/)
  assert.match(iconCss[0], /line-height:0/)

  const svgCss = clientSource.match(/\.tb-icon>svg\{[^}]*\}/)
  assert.ok(svgCss, '图标 svg 需要自己的规则去掉基线间隙')
  assert.match(svgCss[0], /display:block/)

  // 侧栏图标只有 16/18px：角标按内容盒会撑到 20px 宽，收成 border-box 的 12px 才不盖住字形；
  // 定位统一交给 .tb-badges 组（单个角标 position:static），宿主 header 的 .tb-badge 不受影响。
  const badgeCss = clientSource.match(/\.tb-icon \.tb-badge\{[^}]*\}/)
  assert.ok(badgeCss, '侧栏角标需要按 .tb-icon 收敛尺寸')
  assert.match(badgeCss[0], /box-sizing:border-box/)
  assert.match(badgeCss[0], /height:12px/)
  assert.match(badgeCss[0], /position:static/)

  // t-89：默认（量不到宿主标签 / 侧栏收起）贴图标右上角；量到标签后整组按 CSS 变量移到标签右上角。
  const groupCss = clientSource.match(/\.tb-badges\{[^}]*\}/)
  assert.ok(groupCss, '.tb-badges 角标组规则必须存在')
  assert.match(groupCss[0], /position:absolute/)
  assert.match(groupCss[0], /top:-4px/, '折叠态（无标签）退回图标右上角')
  assert.match(groupCss[0], /right:-6px/)
  assert.match(groupCss[0], /pointer-events:none/, '角标不能挡住行按钮的点击')

  const anchored = clientSource.match(/\.tb-icon\[data-badge-anchor=label\] \.tb-badges\{[^}]*\}/)
  assert.ok(anchored, '量到宿主标签时需要 data-badge-anchor=label 的定位规则')
  assert.match(anchored[0], /left:var\(--tb-badge-x\)/, '角标左缘由标签 rect 换算（t-89）')
  assert.match(anchored[0], /top:var\(--tb-badge-y\)/, '角标上缘由标签 rect 换算（t-89）')
  assert.match(anchored[0], /right:auto/, '贴标签时不能同时保留 right:-6px')
})

/* ══════════════════════════════════════════════════════════════
 * 用例：PlatformBoard —— 全部工作区看板（左侧栏 main 页面）
 * ══════════════════════════════════════════════════════════════ */

test('PlatformBoard：默认显示全部工作区任务，可按工作区过滤（t-33 旧 tag 类不再复用）', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const { tree, instance } = await renderComponent(harness.componentOf('main'), {})

  assert.ok(hasClass(tree, 'tb-page'))
  assert.ok(hasClass(tree, 'tb-platform'))
  assert.equal(tree.props['data-layout'], 'wide')
  assert.ok(includesText(tree, '任务看板'))
  assert.ok(includesText(tree, '共 5 条'), 'header shows the total task count')

  // v0.5.3：默认夹具里的 t-3 是 doing + lastError（阻塞卡），会多出最左「待处理」列；
  // v0.5.4：「已归档」列默认隐藏 → 待处理 + 待开始 + 进行中 + 已完成 = 4 列。
  assert.equal(nodesWithClass(tree, 'tb-col').length, 4)
  assert.equal(nodesWithClass(tree, 'tb-card').length, 4, '默认只渲染未归档的 4 张卡（阻塞卡不重复）')
  const pageText = textOf(tree)
  for (const title of TASK_TITLES.slice(0, 4)) {
    assert.ok(pageText.includes(title), 'missing task: ' + title)
  }
  assert.ok(!pageText.includes('归档过期的旧任务'), 'v0.5.4：归档卡默认不渲染，点「显示归档」后才出现')

  // t-33：卡片 meta（含工作区 tag / note / result）整体移除，工作区只靠工具栏筛选和详情浮层表达
  assert.equal(nodesWithClass(tree, 'tb-card-tag').length, 0, 'workspace tags are gone with the card meta')
  assert.equal(nodesWithClass(tree, 'tb-card-meta').length, 0, 'card meta is gone')
  assert.equal(nodesWithClass(tree, 'tb-card-note').length, 0, 'card note preview is gone')
  assert.equal(nodesWithClass(tree, 'tb-card-result').length, 0, 'card result preview is gone')
  assert.ok(!includesText(tree, '先定 board.json 的字段'), 'note must not leak into the platform board either')
  for (const card of nodesWithClass(tree, 'tb-card')) {
    assert.ok(hasClass(card, 'tb-card-fixed'), 'platform cards are equal height as well')
  }

  // 工作区过滤下拉：全部 + 两个工作区（title 为空用路径尾段）
  const filterSelect = selectByAria(tree, '工作区')
  assert.ok(filterSelect, 'workspace filter select must render')
  assert.equal(filterSelect.props.value, '')
  assert.deepEqual(optionTexts(filterSelect), ['全部工作区', '工作区 A', 'b'])

  // 过滤到工作区 A：只显示属于 A 的两条
  filterSelect.props.onChange({ target: { value: WS_A } })
  const filteredA = await instance.run()
  assert.equal(nodesWithClass(filteredA, 'tb-card').length, 2)
  assert.ok(includesText(filteredA, '梳理看板数据模型'))
  assert.ok(includesText(filteredA, '打通宿主 RPC'))
  assert.ok(!includesText(filteredA, '实现轮询自动派发'))
  assert.ok(includesText(filteredA, '共 2 条'), 'toolbar count follows the filter')
  assert.ok(!includesText(filteredA, '上次检查'), 'header polling status subtitle is removed')

  // 过滤只影响显示（不多拉 snapshot），但选择会立即持久化（v0.2.3）
  assert.equal(countCalls(harness, 'snapshot'), 1)
  const filterCalls = harness.rpcCalls.filter((call) => call.endpoint === 'set-workspace-filter')
  assert.equal(filterCalls.length, 1, '切换工作区过滤必须立即写盘')
  assert.deepEqual(Object.assign({}, filterCalls[0].payload), { path: WS_A })
})

test('PlatformBoard：卡片显示一行工作区标签（title 优先 / 目录名回退 / 无 cwd 占位），右栏看板不重复显示', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const { tree } = await renderComponent(harness.componentOf('main'), {})

  // 4 张可见卡（归档卡默认隐藏）：每张卡片都有一行 .tb-card-workspace
  assert.equal(nodesWithClass(tree, 'tb-card').length, 4, '默认渲染 4 张卡（归档列隐藏）')
  assert.equal(nodesWithClass(tree, 'tb-card-workspace').length, 4, '每张平台看板卡片都带工作区标签')

  // cwd 命中 snapshot.workspaces → 用工作区 title（不是路径尾段）
  const cardA = cardByTitle(tree, '梳理看板数据模型')
  assert.ok(cardA, 'task card must render')
  const tagA = nodesWithClass(cardA, 'tb-card-workspace')[0]
  assert.equal(textOf(tagA), '工作区 A', '工作区 title 优先于目录名')
  assert.equal(tagA.props.title, WS_A, '标签 title 属性兜完整工作区路径')
  assert.equal(tagA.props['data-empty'], 'false')

  // 工作区 title 为空 → 回退路径尾段 baseName(cwd)
  const tagB = nodesWithClass(cardByTitle(tree, '实现轮询自动派发'), 'tb-card-workspace')[0]
  assert.equal(textOf(tagB), 'b', 'title 为空时回退目录名')

  // cwd 为空 → 「—」占位，不抛错、不渲染 undefined
  const tagNone = nodesWithClass(cardByTitle(tree, '写客户端渲染冒烟测试'), 'tb-card-workspace')[0]
  assert.equal(textOf(tagNone), '—', '无 cwd 的任务显示占位')
  assert.equal(tagNone.props['data-empty'], 'true')
  assert.equal(tagNone.props.title, undefined, '空 cwd 不塞空 title 属性')
  assert.ok(!textOf(tree).includes('undefined'), '空 cwd 不得渲染 undefined')

  // 位置：标题之后、操作行之前（副标题位，不挤压标题的 2 行高度）
  assert.deepEqual(
    cardA.children.slice(0, 3).map((node) => classOf(node)),
    ['tb-card-title tb-card-titlebtn', 'tb-card-workspace', 'tb-card-actions'],
    '工作区标签夹在标题与操作行之间',
  )

  // 全局看板的「待你处理」第五列同样是全局视角：它的卡片也带工作区标签
  const needsHarness = createHarness({ snapshot: makeSnapshot({ tasks: [needsTask()] }) })
  const needsTree = (await renderComponent(needsHarness.componentOf('main'), {})).tree
  const needsTag = nodesWithClass(needsTree, 'tb-card-workspace')[0]
  assert.ok(needsTag, '待你处理卡片也带工作区标签')
  assert.equal(textOf(needsTag), '工作区 A')

  // 右栏看板绑定单个工作区 → 不重复显示：卡片结构仍是「标题 + 操作按钮」
  const rightHarness = createHarness({ snapshot: makeSnapshot() })
  const right = await renderNarrow(rightHarness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  assert.equal(nodesWithClass(right.tree, 'tb-card-workspace').length, 0, '右栏看板不显示工作区标签')
  for (const card of nodesWithClass(right.tree, 'tb-card')) {
    assert.equal(card.children.length, 2, '右栏卡片仍是标题 + 操作行')
  }

  // CSS：单行不换行 + 超长省略（窄屏 / 长工作区名不撑宽卡片），基础样式与主题皮肤都有规则
  const tagCss = clientSource.match(/\.tb-card-workspace\{[^}]*\}/)
  assert.ok(tagCss, '.tb-card-workspace 基础规则必须存在')
  assert.match(tagCss[0], /white-space:nowrap/, '标签单行不换行')
  assert.match(tagCss[0], /text-overflow:ellipsis/, '超长工作区名省略，不撑破卡片')
  assert.ok(
    (clientSource.match(/\.tb-card-workspace\{/g) || []).length >= 2,
    '基础样式 + Apple 皮肤都给了 .tb-card-workspace 规则',
  )
})

test('PlatformBoard：cwd 未注册到 snapshot.workspaces 时回退目录名，空 cwd 不抛错、不出现 undefined', async () => {
  const snapshot = makeSnapshot({
    tasks: [
      { id: 't-ghost', title: '工作区已删除的任务', status: 'todo', cwd: 'C:\\work\\ghost', updatedAt: minutesAgo(3) },
      { id: 't-empty', title: '没有工作区的老任务', status: 'doing', cwd: '', updatedAt: minutesAgo(4) },
      { id: 't-null', title: 'cwd 缺失的任务', status: 'done', cwd: null, updatedAt: minutesAgo(5) },
    ],
  })
  const harness = createHarness({ snapshot })
  const { tree } = await renderComponent(harness.componentOf('main'), {})

  const labels = nodesWithClass(tree, 'tb-card-workspace').map((node) => textOf(node).trim())
  assert.deepEqual(labels, ['ghost', '—', '—'], '未注册 cwd 回退目录名；空 cwd 用占位')

  const ghostTag = nodesWithClass(cardByTitle(tree, '工作区已删除的任务'), 'tb-card-workspace')[0]
  assert.equal(textOf(ghostTag), 'ghost', '未注册到 snapshot.workspaces 的 cwd 用路径尾段')
  assert.equal(ghostTag.props.title, 'C:\\work\\ghost', '未注册工作区也能悬停看到完整路径')
  assert.equal(ghostTag.props['data-empty'], 'false')

  for (const title of ['没有工作区的老任务', 'cwd 缺失的任务']) {
    const tag = nodesWithClass(cardByTitle(tree, title), 'tb-card-workspace')[0]
    assert.equal(textOf(tag), '—', title + ' 用占位')
    assert.equal(tag.props['data-empty'], 'true')
  }

  const pageText = textOf(tree)
  assert.ok(!pageText.includes('undefined'), '空 / 未注册 cwd 都不得渲染 undefined')
  assert.ok(!pageText.includes('null'), 'cwd 为 null 不得把 null 渲染出来')
  assert.deepEqual(harness.sandboxErrors, [], '空 / 未注册 cwd 不能让看板抛错')
})

test('PlatformBoard：恢复持久化的「工作区」过滤选择，切换后立即写盘（含「全部」）', async () => {
  const snapshot = makeSnapshot()
  snapshot.config.workspaceFilter = WS_B // 上次选中工作区 B（模拟重启 / 刷新后的 snapshot）
  const harness = createHarness({ snapshot })
  const { tree, instance } = await renderComponent(harness.componentOf('main'), {})

  // 打开看板即恢复：过滤器选中 B，只显示 B 的两条任务
  const filterSelect = selectByAria(tree, '工作区')
  assert.equal(filterSelect.props.value, WS_B, '上次选择的工作区必须被恢复')
  assert.equal(nodesWithClass(tree, 'tb-card').length, 1, 'B 的两条里归档那条默认隐藏')
  assert.ok(includesText(tree, '实现轮询自动派发'))
  assert.ok(!includesText(tree, '归档过期的旧任务'), 'v0.5.4：归档卡默认隐藏')
  assert.ok(!includesText(tree, '梳理看板数据模型'))
  assert.ok(includesText(tree, '共 2 条'), 'toolbar count follows the restored filter')

  // 切回「全部工作区」→ 立即写盘（'' 表示全部）
  filterSelect.props.onChange({ target: { value: '' } })
  const cleared = await instance.run()
  assert.equal(selectByAria(cleared, '工作区').props.value, '')
  assert.equal(nodesWithClass(cleared, 'tb-card').length, 4, '全部工作区 → 4 张未归档卡')
  let calls = harness.rpcCalls.filter((call) => call.endpoint === 'set-workspace-filter')
  assert.equal(calls.length, 1)
  assert.deepEqual(Object.assign({}, calls[0].payload), { path: '' }, '「全部工作区」也必须能被记住')

  // 再切到工作区 A → 立即写盘 A 的路径
  selectByAria(cleared, '工作区').props.onChange({ target: { value: WS_A } })
  const picked = await instance.run()
  assert.equal(selectByAria(picked, '工作区').props.value, WS_A)
  assert.equal(nodesWithClass(picked, 'tb-card').length, 2)
  calls = harness.rpcCalls.filter((call) => call.endpoint === 'set-workspace-filter')
  assert.equal(calls.length, 2)
  assert.deepEqual(Object.assign({}, calls[1].payload), { path: WS_A })
})

test('PlatformBoard：持久化的工作区已不存在（被删 / 改名）→ 回退全部工作区，不抛错', async () => {
  const snapshot = makeSnapshot()
  snapshot.config.workspaceFilter = 'C:\\work\\deleted-workspace'
  const harness = createHarness({ snapshot })
  const { tree } = await renderComponent(harness.componentOf('main'), {})

  assert.equal(selectByAria(tree, '工作区').props.value, '', '无效值不得被当成选中项')
  assert.deepEqual(optionTexts(selectByAria(tree, '工作区')), ['全部工作区', '工作区 A', 'b'])
  assert.equal(nodesWithClass(tree, 'tb-card').length, 4, '回退「全部工作区」显示全部未归档任务')
  assert.deepEqual(harness.sandboxErrors, [], '脏值不能让看板抛错 / 白屏')
})

test('PlatformBoard：恢复持久化的「任务所属工作区」选择，切换后立即写盘（含回到占位）', async () => {
  const snapshot = makeSnapshot()
  snapshot.config.workspaceDraft = WS_B // 上次在新建行选中工作区 B（模拟去别的会话再点回来 / 刷新页面）
  const harness = createHarness({ snapshot })
  const { tree, instance } = await renderComponent(harness.componentOf('main'), {})

  // 打开看板即恢复：新建行下拉选中 B（不是占位），标题为空时仍禁用
  let submit = submitButton(tree)
  assert.equal(selectByAria(tree, '任务所属工作区').props.value, WS_B, '上次选的工作区必须被恢复')
  assert.equal(submit.props.disabled, true, '标题为空时仍然禁用')
  assert.ok(!includesText(tree, '先选择任务所属的工作区'), '已恢复工作区时不该再提示先选工作区')
  assert.equal(countCalls(harness, 'set-workspace-draft'), 0, '恢复不得写盘')
  assert.equal(countCalls(harness, 'set-workspace-filter'), 0, '恢复不得串到过滤器')

  // 写标题 → 可提交，payload cwd 用恢复出来的 B
  composerInput(tree).props.onChange({ target: { value: '恢复后加的任务' } })
  let next = await instance.run()
  submit = submitButton(next)
  assert.equal(submit.props.disabled, false, '恢复工作区后写标题即可提交')
  submit.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  const addCall = harness.rpcCalls.find((call) => call.endpoint === 'add-task')
  assert.ok(addCall, 'clicking 添加到待开始 must call add-task')
  assert.deepEqual(Object.assign({}, addCall.payload), { title: '恢复后加的任务', cwd: WS_B })

  // 切回「选择工作区」占位 → 立即写盘 ''（= 未选择），提交重新禁用
  next = await instance.run()
  selectByAria(next, '任务所属工作区').props.onChange({ target: { value: '' } })
  const cleared = await instance.run()
  assert.equal(selectByAria(cleared, '任务所属工作区').props.value, '')
  assert.equal(submitButton(cleared).props.disabled, true, '回到占位后不能再提交')
  assert.ok(includesText(cleared, '先选择任务所属的工作区'))
  let calls = harness.rpcCalls.filter((call) => call.endpoint === 'set-workspace-draft')
  assert.equal(calls.length, 1)
  assert.deepEqual(Object.assign({}, calls[0].payload), { path: '' }, '「未选择」也必须能被记住')

  // 再切到工作区 A → 立即写盘 A 的路径
  selectByAria(cleared, '任务所属工作区').props.onChange({ target: { value: WS_A } })
  const picked = await instance.run()
  assert.equal(selectByAria(picked, '任务所属工作区').props.value, WS_A)
  calls = harness.rpcCalls.filter((call) => call.endpoint === 'set-workspace-draft')
  assert.equal(calls.length, 2)
  assert.deepEqual(Object.assign({}, calls[1].payload), { path: WS_A })
  assert.equal(countCalls(harness, 'set-workspace-filter'), 0, '新建行的选择不得写到过滤器字段')
})

test('PlatformBoard：持久化的「任务所属工作区」已不存在（被删 / 改名）→ 回退占位、提交禁用，不抛错', async () => {
  const snapshot = makeSnapshot()
  snapshot.config.workspaceDraft = 'C:\\work\\deleted-workspace'
  const harness = createHarness({ snapshot })
  const { tree } = await renderComponent(harness.componentOf('main'), {})

  assert.equal(selectByAria(tree, '任务所属工作区').props.value, '', '无效值不得被当成选中项')
  assert.deepEqual(optionTexts(selectByAria(tree, '任务所属工作区')), ['选择工作区', '工作区 A', 'b'])
  assert.equal(submitButton(tree).props.disabled, true, '没有有效工作区时不能提交')
  assert.ok(includesText(tree, '先选择任务所属的工作区'))
  assert.deepEqual(harness.sandboxErrors, [], '脏值不能让看板抛错 / 白屏')
  assert.equal(countCalls(harness, 'set-workspace-draft'), 0, '回退默认不得写盘')
})

test('PlatformBoard：工作区过滤器与新建行工作区各自独立记忆，互不串值', async () => {
  const snapshot = makeSnapshot()
  snapshot.config.workspaceFilter = WS_A // 过滤器记住 A
  snapshot.config.workspaceDraft = WS_B // 新建行记住 B
  const harness = createHarness({ snapshot })
  const { tree, instance } = await renderComponent(harness.componentOf('main'), {})

  assert.equal(selectByAria(tree, '工作区').props.value, WS_A, '过滤器恢复自己的选择')
  assert.equal(selectByAria(tree, '任务所属工作区').props.value, WS_B, '新建行恢复自己的选择')

  // 改过滤器 → 只写 workspaceFilter，新建行选择不变
  selectByAria(tree, '工作区').props.onChange({ target: { value: '' } })
  let next = await instance.run()
  assert.equal(selectByAria(next, '任务所属工作区').props.value, WS_B, '过滤器变化不得改动新建行选择')
  assert.equal(countCalls(harness, 'set-workspace-filter'), 1)
  assert.equal(countCalls(harness, 'set-workspace-draft'), 0)

  // 改新建行工作区 → 只写 workspaceDraft，过滤器不变
  selectByAria(next, '任务所属工作区').props.onChange({ target: { value: WS_A } })
  next = await instance.run()
  assert.equal(selectByAria(next, '工作区').props.value, '', '新建行变化不得改动过滤器')
  assert.equal(countCalls(harness, 'set-workspace-draft'), 1)
  assert.equal(countCalls(harness, 'set-workspace-filter'), 1)
  assert.deepEqual(rpcPayload(harness, 'set-workspace-draft'), { path: WS_A })
  assert.deepEqual(rpcPayload(harness, 'set-workspace-filter'), { path: '' })
})

test('PlatformBoard：卸载后重新挂载（去别的会话再点回看板）→ 新建行工作区仍是上次的选择', async () => {
  const snapshot = makeSnapshot()
  let persistedDraft = ''
  // 假宿主：set-workspace-draft 真的记住值（等价 Host 合并写到 board.json），snapshot 每次都带最新值。
  const rpc = (channel, endpoint, payload) => {
    if (endpoint === 'set-workspace-draft') {
      persistedDraft = payload && typeof payload.path === 'string' ? payload.path : ''
      snapshot.config.workspaceDraft = persistedDraft
      return Promise.resolve({ ok: true, value: { workspaceDraft: persistedDraft, changed: true, saved: true } })
    }
    return Promise.resolve({ ok: true, value: snapshot })
  }
  const harness = createHarness({ snapshot, rpc })

  // 第一次打开看板：选工作区 B（此时 Host 落盘）
  const first = await renderComponent(harness.componentOf('main'), {})
  selectByAria(first.tree, '任务所属工作区').props.onChange({ target: { value: WS_B } })
  await first.instance.run()
  assert.equal(persistedDraft, WS_B, '切换后必须马上写到 Host')

  // 卸载 = 左侧菜单切到别的会话（main 槽位换页）：执行第一个实例的 effect cleanup
  //（aliveRef=false、停掉轮询），本地 state 随实例丢弃。
  assert.ok(harness.intervals.length >= 1, '卸载前应已注册轮询定时器（否则下面的 0 是空过）')
  first.instance.unmount()
  assert.equal(harness.intervals.length, 0, '卸载必须停掉实例注册的轮询定时器（effect cleanup 真的执行了）')

  // 再点「任务看板」= 新组件实例重新挂载，只能从 snapshot 恢复。
  const second = await renderComponent(harness.componentOf('main'), {})
  assert.equal(
    selectByAria(second.tree, '任务所属工作区').props.value,
    WS_B,
    '重新挂载后必须从 snapshot 恢复上次选择（不能被清理成占位）',
  )
  composerInput(second.tree).props.onChange({ target: { value: '重新挂载后加的任务' } })
  const next = await second.instance.run()
  const submit = submitButton(next)
  assert.equal(submit.props.disabled, false)
  submit.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))

  const addCalls = harness.rpcCalls.filter((call) => call.endpoint === 'add-task')
  assert.equal(addCalls.length, 1)
  assert.deepEqual(Object.assign({}, addCalls[0].payload), { title: '重新挂载后加的任务', cwd: WS_B })
})

test('PlatformBoard：用户选 B 之后才返回的旧 snapshot（config.workspaceDraft = A）不得覆盖选择（恢复守卫）', async () => {
  const staleSnapshot = makeSnapshot()
  staleSnapshot.config.workspaceDraft = WS_A // 旧 snapshot：Host 看到的是用户改之前的偏好
  let releaseSnapshot = null
  const harness = createHarness({
    rpc: (channel, endpoint, payload) => {
      if (endpoint === 'session-info') {
        return Promise.resolve({ ok: true, value: { sessionId: payload && payload.sessionId, cwd: null } })
      }
      if (endpoint === 'set-workspace-draft') {
        return Promise.resolve({
          ok: true,
          value: { workspaceDraft: payload && payload.path, changed: true, saved: true },
        })
      }
      // snapshot：延迟到用例显式释放，模拟「用户操作先到、旧 snapshot 后到」的返回顺序。
      return new Promise((resolve) => {
        releaseSnapshot = () => resolve({ ok: true, value: staleSnapshot })
      })
    },
  })
  const { tree, instance } = await renderComponent(harness.componentOf('main'), {})

  // 首条 snapshot 还没回来（工作区列表未就绪），用户已经在下拉里选了 B：
  // draftTouchedRef / draftRestoredRef 都被置位，之后到达的 snapshot 只能刷新看板、不能改这个选择。
  selectByAria(tree, '任务所属工作区').props.onChange({ target: { value: WS_B } })
  await instance.run()
  assert.deepEqual(rpcPayload(harness, 'set-workspace-draft'), { path: WS_B }, '用户切换要立即写 Host')

  // 旧 snapshot 现在才回来：workspaces 就绪，但 config.workspaceDraft 仍是改之前的 A。
  assert.equal(typeof releaseSnapshot, 'function', '首条 snapshot 必须由用例控制返回时机')
  releaseSnapshot()
  await settle()
  const next = await instance.run()

  // 旧 snapshot 确实被采用（工作区选项出现、任务渲染）……
  assert.deepEqual(optionTexts(selectByAria(next, '任务所属工作区')), ['选择工作区', '工作区 A', 'b'])
  assert.equal(nodesWithClass(next, 'tb-card').length, 4, '旧 snapshot 的看板数据要正常落地（归档列默认隐藏）')
  // ……但新建行「任务所属工作区」不能被它恢复成 A（否则用户刚选的 B 被旧值覆盖）。
  assert.equal(selectByAria(next, '任务所属工作区').props.value, WS_B, '晚到的旧 snapshot 不得覆盖用户刚选的 B')
  assert.equal(countCalls(harness, 'set-workspace-draft'), 1, '恢复被守卫拦下，不得把旧值 A 回写 Host')
  assert.deepEqual(harness.sandboxErrors, [])
})

test('PlatformBoard：新增任务必须选工作区，提交 payload 带 cwd、不带 sessionId', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const PlatformBoard = harness.componentOf('main')
  const { tree, instance } = await renderComponent(PlatformBoard, {})

  let submit = submitButton(tree)
  assert.ok(submit)
  assert.equal(submit.props.disabled, true, 'submit disabled while no workspace is chosen')
  assert.ok(includesText(tree, '先选择任务所属的工作区'), 'hint explains the required workspace')

  // 工作区下拉：placeholder + 两个工作区
  const workspaceSelect = selectByAria(tree, '任务所属工作区')
  assert.ok(workspaceSelect, 'workspace picker must render')
  assert.deepEqual(optionTexts(workspaceSelect), ['选择工作区', '工作区 A', 'b'])

  // 只选工作区、没写标题 → 仍然禁用
  workspaceSelect.props.onChange({ target: { value: WS_A } })
  let next = await instance.run()
  submit = submitButton(next)
  assert.equal(submit.props.disabled, true, 'submit stays disabled without a title')
  assert.ok(!includesText(next, '先选择任务所属的工作区'), 'hint disappears once a workspace is chosen')

  // 写标题 → 可提交
  composerInput(next).props.onChange({ target: { value: '平台任务一' } })
  next = await instance.run()
  submit = submitButton(next)
  assert.equal(submit.props.disabled, false)
  submit.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))

  const addCall = harness.rpcCalls.find((call) => call.endpoint === 'add-task')
  assert.ok(addCall, 'clicking 添加到待开始 must call add-task')
  assert.equal(addCall.channel, '/taskboard')
  assert.deepEqual(Object.assign({}, addCall.payload), { title: '平台任务一', cwd: WS_A })
  assert.equal('sessionId' in addCall.payload, false, 'platform board must not bind a session')
})

test('PlatformBoard：页面结构、按钮与页脚/预设 banner', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const { tree } = await renderComponent(harness.componentOf('main'), {})

  const labels = buttonTexts(tree)
  for (const label of ['立即刷新', '暂停轮询', '一键归档已完成', '添加到待开始']) {
    assert.ok(labels.includes(label), 'missing platform control: ' + label)
  }
  assert.ok(!labels.includes('加备注'), 'v0.7.3: add-note button removed from platform composer')
  assert.ok(!labels.includes('同步模式预设'))

  // 页脚：数据文件路径 + 版本（平台页始终是宽布局）
  const code = collect(tree).find((node) => node.type === 'code')
  assert.ok(code, 'platform footer must render the board path')
  assert.equal(textOf(code), 'C:\\Users\\duan\\.dsh\\storages\\taskboard\\board.json')
  assert.ok(includesText(tree, '数据文件'))
  assert.ok(includesText(tree, 'v0.1.0'))

  // 预设未安装 → warn banner
  const banners = nodesWithClass(tree, 'tb-banner')
  assert.equal(banners.length, 1)
  assert.equal(banners[0].props['data-tone'], 'warn')
  assert.ok(includesText(banners[0], '没有找到「任务看板 · 工作区组长（自动）」'))

  // 同一工作区路径（斜杠/大小写不同）在下拉里只出现一次
  const dupHarness = createHarness({
    snapshot: makeSnapshot({
      workspaces: [
        { id: 'w1', path: WS_A, title: '工作区 A', status: 'ok' },
        { id: 'w1b', path: 'c:/work/a/', title: '工作区 A 重复', status: 'ok' },
        { id: 'w2', path: WS_B, title: '', status: 'ok' },
      ],
    }),
  })
  const dupTree = (await renderComponent(dupHarness.componentOf('main'), {})).tree
  assert.deepEqual(optionTexts(selectByAria(dupTree, '任务所属工作区')), ['选择工作区', '工作区 A', 'b'])
  assert.deepEqual(optionTexts(selectByAria(dupTree, '工作区')), ['全部工作区', '工作区 A', 'b'])
})

test('PlatformBoard：快照为空时显示空态与空工作区下拉（不抛异常）', async () => {
  const harness = createHarness({ snapshot: {} })
  const { tree } = await renderComponent(harness.componentOf('main'), {})

  assert.equal(nodesWithClass(tree, 'tb-card').length, 0)
  assert.equal(nodesWithClass(tree, 'tb-col').length, 3, 'columns still render when empty（归档默认隐藏）')
  assert.ok(includesText(tree, '没有任务。选个工作区加一条，主 Agent 会自动接手。'))
  assert.ok(includesText(tree, '共 0 条'))

  const code = collect(tree).find((node) => node.type === 'code')
  assert.ok(code)
  assert.equal(textOf(code), '')

  const workspaceSelect = selectByAria(tree, '任务所属工作区')
  assert.deepEqual(optionTexts(workspaceSelect), ['选择工作区'])
  assert.equal(submitButton(tree).props.disabled, true)
})

test('PlatformBoard：RPC 报错时降级渲染（错误 banner + 四列仍在）', async () => {
  const harness = createHarness({
    rpc: () => Promise.resolve({ ok: false, error: { code: 'network', message: 'connect ECONNREFUSED' } }),
  })
  const { tree } = await renderComponent(harness.componentOf('main'), {})

  assert.ok(hasClass(tree, 'tb-page'))
  assert.equal(nodesWithClass(tree, 'tb-col').length, 3)
  assert.equal(nodesWithClass(tree, 'tb-card').length, 0)
  const banners = nodesWithClass(tree, 'tb-banner')
  assert.equal(banners.length, 1)
  assert.equal(banners[0].props['data-tone'], 'error')
  assert.equal(banners[0].props.role, 'alert')
  assert.ok(includesText(banners[0], '连接看板服务失败：网络错误'))
})

/* ══════════════════════════════════════════════════════════════
 * 用例：预设 banner 状态机 / 降级渲染（右栏 BoardTab）
 * ══════════════════════════════════════════════════════════════ */

test('BoardTab：preset 正常时不出现 banner；broken 时出现 error banner', async () => {
  const okSnapshot = makeSnapshot({
    preset: { installed: true, path: 'bundle:presets/taskboard.patch.yml', restartRequired: false, broken: '' },
  })
  const okHarness = createHarness({ snapshot: okSnapshot })
  const okTree = (await renderNarrow(okHarness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })).tree
  assert.equal(nodesWithClass(okTree, 'tb-banner').length, 0)

  const brokenSnapshot = makeSnapshot({
    preset: { installed: false, path: 'bundle:presets/taskboard.patch.yml', broken: 'row persona: boom' },
  })
  const brokenHarness = createHarness({ snapshot: brokenSnapshot })
  const brokenTree = (await renderNarrow(brokenHarness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })).tree
  const brokenBanners = nodesWithClass(brokenTree, 'tb-banner')
  assert.equal(brokenBanners.length, 1)
  assert.equal(brokenBanners[0].props['data-tone'], 'error')
  assert.ok(includesText(brokenBanners[0], '加载失败'))
  assert.ok(includesText(brokenBanners[0], 'row persona: boom'))
})

test('BoardTab：RPC 报错时降级渲染（错误 banner + 四列仍在，不抛异常）', async () => {
  const harness = createHarness({
    rpc: () => Promise.resolve({ ok: false, error: { code: 'network', message: 'connect ECONNREFUSED' } }),
  })
  const { tree } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  assert.ok(hasClass(tree, 'tb-page'))
  assert.equal(nodesWithClass(tree, 'tb-col').length, 3)
  assert.equal(nodesWithClass(tree, 'tb-card').length, 0)
  const banners = nodesWithClass(tree, 'tb-banner')
  assert.equal(banners.length, 1)
  assert.equal(banners[0].props['data-tone'], 'error')
  assert.equal(banners[0].props.role, 'alert')
  assert.ok(includesText(banners[0], '连接看板服务失败：网络错误'))
})

test('BoardTab：snapshot 为空对象时降级渲染（四列空态，不抛异常）', async () => {
  const harness = createHarness({ snapshot: {} })
  const { tree } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  assert.equal(nodesWithClass(tree, 'tb-col').length, 3)
  assert.equal(nodesWithClass(tree, 'tb-card').length, 0)
  for (const empty of ['没有待开始的任务', '没有正在执行的任务', '还没有完成的任务']) {
    assert.ok(includesText(tree, empty), 'missing empty state: ' + empty)
  }
  assert.ok(!includesText(tree, '归档区是空的'), 'v0.5.4：归档 lane 默认隐藏，空态也不渲染')
  assert.ok(!includesText(tree, '上次检查'))
})

/* ══════════════════════════════════════════════════════════════
 * 用例：任务详情浮层（两块看板共用 Detail）
 * ══════════════════════════════════════════════════════════════ */

function detailMask(tree) {
  return collect(tree).find((node) => hasClass(node, 'tb-detail-mask')) || null
}

function detailBox(tree) {
  const mask = detailMask(tree)
  return mask ? collect(mask).find((node) => hasClass(node, 'tb-detail')) || null : null
}

function detailText(tree) {
  const box = detailBox(tree)
  return box ? textOf(box) : ''
}

function cardTitleNode(tree, title) {
  return collect(tree).find((node) => hasClass(node, 'tb-card-titlebtn') && textOf(node) === title) || null
}

async function openDetailByTitle(instance, tree, title) {
  const node = cardTitleNode(tree, title)
  assert.ok(node, 'clickable card title for "' + title + '" must render')
  node.props.onClick()
  return instance.run()
}

function detailPrimaryButton(tree) {
  const box = detailBox(tree)
  assert.ok(box, 'detail overlay must be open')
  const actions = collect(box).find((node) => hasClass(node, 'tb-detail-actions'))
  assert.ok(actions, 'detail actions must render')
  const button = buttons(actions).find((node) => classOf(node).includes('tb-btn-primary'))
  assert.ok(button, 'detail primary action must render')
  return button
}

function detailLabels(tree) {
  const box = detailBox(tree)
  assert.ok(box, 'detail overlay must be open')
  const dts = collect(box).filter((node) => node.type === 'dt').map((node) => textOf(node))
  const dds = collect(box).filter((node) => node.type === 'dd').map((node) => textOf(node))
  return { dts, dds }
}

test('Detail：点卡片标题打开浮层，完整展示结论/备注/执行者/时间/id', async () => {
  const longResult = '完整结论：' + '这段结论比较长，用来确认浮层不会截断文本。'.repeat(14)
  const longNote = '备注：' + '验收标准包含多条检查点。'.repeat(6)
  const snapshot = makeSnapshot({
    tasks: [
      {
        id: 't-detail-1',
        title: '打通宿主 RPC',
        status: 'done',
        cwd: WS_A,
        note: longNote,
        result: longResult,
        assignee: 'main-agent-1',
        notificationCount: 5,
        source: 'agent',
        createdAt: '2026-11-11T02:30:00.000Z',
        updatedAt: '2026-11-11T03:10:00.000Z',
        startedAt: '2026-11-11T02:40:00.000Z',
        finishedAt: '2026-11-11T03:05:00.000Z',
      },
    ],
  })
  const harness = createHarness({ snapshot })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), {
    sessionId: SESSION_A,
  })

  const opened = await openDetailByTitle(instance, tree, '打通宿主 RPC')
  assert.ok(detailMask(opened), 'mask must render')
  const box = detailBox(opened)
  assert.ok(box, 'detail panel must render')

  // 标题 + 状态徽标
  const heading = collect(box).find((node) => node.type === 'h2')
  assert.ok(heading, 'detail title must render')
  assert.equal(textOf(heading), '打通宿主 RPC')
  const badge = nodesWithClass(box, 'tb-statusbadge')
  assert.equal(badge.length, 1)
  assert.equal(badge[0].props['data-status'], 'done')
  assert.equal(textOf(badge[0]), '已完成')

  // 完整结论 / 完整备注（不截断）
  const detailTextAll = detailText(opened)
  assert.ok(detailTextAll.includes(longResult), 'full result text must render untruncated')
  assert.ok(detailTextAll.includes(longNote), 'full note text must render untruncated')
  assert.ok(longResult.length > 200, 'fixture result is long enough to prove no truncation')

  // 字段网格：状态在徽标里，其余分「基本信息」「时间线」两组
  const { dts, dds } = detailLabels(opened)
  for (const label of ['工作区', '执行者', '创建来源', '任务 id']) {
    assert.ok(dts.includes(label), 'missing detail field label: ' + label)
  }
  assert.ok(!dts.includes('派发提醒次数'), 'dispatch reminder count must not render as a detail field')
  assert.ok(!detailTextAll.includes('派发提醒次数'), 'dispatch reminder count must not render anywhere in the detail overlay')
  const timelineLabels = nodesWithClass(box, 'tb-timeline-label').map((node) => textOf(node))
  assert.deepEqual(timelineLabels, ['创建时间', '最后更新', '开始时间', '完成时间', '归档时间'])
  for (const sectionLabel of ['基本信息', '时间线']) {
    assert.ok(dts.includes(sectionLabel) || detailTextAll.includes(sectionLabel), 'missing detail section: ' + sectionLabel)
  }
  assert.ok(!dts.includes('状态'), 'status lives in the badge, not a duplicate row')
  assert.ok(dds.includes(WS_A), 'workspace path must render')
  assert.ok(dds.includes('main-agent-1'), 'assignee must render')
  assert.ok(dds.includes('t-detail-1'), 'task id must render')
  // 时间线现在是紧凑条：5 项、值形如 MM-DD HH:mm，完整时间在 title 里
  const timelineValues = nodesWithClass(box, 'tb-timeline-value')
  assert.equal(timelineValues.length, 5, 'timeline strip must render 5 items')
  for (const node of timelineValues) {
    const text = textOf(node)
    assert.ok(text === '—' || /^\d{2}-\d{2} \d{2}:\d{2}$/.test(text), 'compact timeline value: ' + text)
  }
  assert.ok(timelineValues[0].props.title.includes('2026-11-11'), 'full timeline date stays in the title attribute')
  assert.ok(detailTextAll.includes('主 Agent（模型工具）'), 'agent source must render')

  // 卡片本身也能看到「详情」入口
  assert.ok(buttonTexts(tree).includes('详情'), 'cards must expose a 详情 action')
})

test('Detail：done 但结论为空时显示 .tb-detail-muted 提示；未完成时显示待写提示', async () => {
  const snapshot = makeSnapshot({
    tasks: [
      { id: 't-done-empty', title: '完成了但没写结论', status: 'done', cwd: WS_A, result: '', updatedAt: minutesAgo(3) },
      { id: 't-todo-empty', title: '还没开始的任务', status: 'todo', cwd: WS_A, updatedAt: minutesAgo(4) },
    ],
  })
  const harness = createHarness({ snapshot })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), {
    sessionId: SESSION_A,
  })

  const doneTree = await openDetailByTitle(instance, tree, '完成了但没写结论')
  const muted = nodesWithClass(doneTree, 'tb-detail-muted')
  // 结论区一个 muted（done 但空结论）+ 关联对话区一个 muted（无任何关联会话）
  const resultMuted = muted.filter((node) => textOf(node).includes('任务已完成，但主 Agent 还没有写结论。'))
  const sessionMuted = muted.filter((node) => textOf(node).includes('（这条任务还没有关联对话）'))
  assert.equal(resultMuted.length, 1, 'empty result for a done task must use .tb-detail-muted')
  assert.equal(sessionMuted.length, 1, 'task without sessions must show the no-session muted text')
  // 关闭后打开未完成任务：空结论走「待写」提示，不是 muted
  const closeButton = buttons(doneTree).find((node) => node.props['aria-label'] === '关闭')
  assert.ok(closeButton, 'detail must render a close button')
  closeButton.props.onClick()
  const closed = await instance.run()
  assert.equal(detailMask(closed), null)
  const todoTree = await openDetailByTitle(instance, closed, '还没开始的任务')
  const todoMuted = nodesWithClass(todoTree, 'tb-detail-muted')
  assert.equal(
    todoMuted.filter((node) => textOf(node).includes('任务还没完成')).length,
    0,
    'pending-result placeholder is not muted',
  )
  assert.equal(
    todoMuted.filter((node) => textOf(node).includes('（这条任务还没有关联对话）')).length,
    1,
    'no-session muted still renders for a task without sessions',
  )
  assert.ok(detailText(todoTree).includes('任务还没完成，完成后主 Agent 会把结论写在这里。'))
})

test('Detail：× / 关闭按钮 / 点遮罩三种方式都能关闭（仅 target===currentTarget 生效）', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), {
    sessionId: SESSION_A,
  })

  // 1) × 关闭
  let opened = await openDetailByTitle(instance, tree, '梳理看板数据模型')
  const closeX = buttons(opened).find((node) => node.props['aria-label'] === '关闭')
  assert.ok(closeX, 'detail must render an × close button')
  closeX.props.onClick()
  let next = await instance.run()
  assert.equal(detailMask(next), null, '× must close the overlay')

  // 2) 底部「关闭」按钮
  opened = await openDetailByTitle(instance, next, '梳理看板数据模型')
  const closeText = buttons(opened).find((node) => textOf(node).trim() === '关闭')
  assert.ok(closeText, 'detail must render a text close button')
  closeText.props.onClick()
  next = await instance.run()
  assert.equal(detailMask(next), null, 'close button must close the overlay')

  // 3) 点遮罩：目标不是遮罩本身时保持打开
  opened = await openDetailByTitle(instance, next, '梳理看板数据模型')
  const mask = detailMask(opened)
  mask.props.onClick({ target: {}, currentTarget: mask })
  next = await instance.run()
  assert.ok(detailMask(next), 'clicking inside the panel must not close the overlay')

  // 4) 点遮罩：target === currentTarget 时关闭
  const mask2 = detailMask(next)
  mask2.props.onClick({ target: mask2, currentTarget: mask2 })
  next = await instance.run()
  assert.equal(detailMask(next), null, 'clicking the mask itself must close the overlay')
})

test('PlatformBoard：详情主操作按状态映射，点击后发 update-task 并关闭浮层', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const { tree, instance } = await renderComponent(harness.componentOf('main'), {})

  const cases = [
    { title: '梳理看板数据模型', id: 't-1', action: '开始', status: 'doing' },
    { title: '写客户端渲染冒烟测试', id: 't-3', action: '完成', status: 'done' },
    { title: '打通宿主 RPC', id: 't-4', action: '归档', status: 'archived' },
    { title: '归档过期的旧任务', id: 't-5', action: '重新打开', status: 'todo' },
  ]

  // v0.5.4：归档列默认隐藏，先点「显示归档（1）」把归档卡切出来。
  const archiveToggle = buttons(tree).find((node) => textOf(node).trim().startsWith('显示归档'))
  assert.ok(archiveToggle, '默认必须提供「显示归档」开关')
  archiveToggle.props.onClick()
  let current = await instance.run()
  for (const item of cases) {
    current = await openDetailByTitle(instance, current, item.title)
    const primary = detailPrimaryButton(current)
    assert.equal(textOf(primary).trim(), item.action, 'wrong primary action for ' + item.title)

    const before = harness.rpcCalls.filter((call) => call.endpoint === 'update-task').length
    primary.props.onClick()
    const after = await instance.run()
    assert.equal(detailMask(after), null, 'quick action must close the overlay')

    const updates = harness.rpcCalls.filter((call) => call.endpoint === 'update-task')
    assert.equal(updates.length, before + 1, 'quick action must call update-task exactly once')
    assert.deepEqual(Object.assign({}, updates[updates.length - 1].payload), { id: item.id, status: item.status })
    current = after
  }
})

test('两块看板都能打开详情浮层（右栏点标题 / 平台点「详情」按钮）', async () => {
  // 右栏：点卡片标题
  const rightHarness = createHarness({ snapshot: makeSnapshot() })
  const right = await renderNarrow(rightHarness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  const rightTree = await openDetailByTitle(right.instance, right.tree, '梳理看板数据模型')
  assert.ok(detailBox(rightTree), 'right board detail must render')
  const rightHeading = collect(detailBox(rightTree)).find((node) => node.type === 'h2')
  assert.ok(rightHeading)
  assert.equal(textOf(rightHeading), '梳理看板数据模型')

  // 平台：点卡片动作里的「详情」按钮（标题之外的第二种入口）
  const platformHarness = createHarness({ snapshot: makeSnapshot() })
  const platform = await renderComponent(platformHarness.componentOf('main'), {})
  const detailButtons = buttons(platform.tree).filter((node) => textOf(node).trim() === '详情')
  assert.ok(detailButtons.length >= 4, 'every visible platform card must expose a 详情 button')
  // v0.5.3：最左「待处理」列的阻塞卡排在普通列之前，不能按全局顺序取第一个，按卡片标题定位。
  const platformCard = cardByTitle(platform.tree, '梳理看板数据模型')
  const platformDetailButton = buttons(platformCard).find((node) => textOf(node).trim() === '详情')
  assert.ok(platformDetailButton, 'task card must expose 详情')
  platformDetailButton.props.onClick()
  const platformTree = await platform.instance.run()
  assert.ok(detailBox(platformTree), 'platform board detail must render')
  const platformHeading = collect(detailBox(platformTree)).find((node) => node.type === 'h2')
  assert.ok(platformHeading)
  assert.equal(textOf(platformHeading), '梳理看板数据模型', '详情 button opens the matching task')
})

/* ══════════════════════════════════════════════════════════════
 * 用例：跳到关联对话（uiWorkspace.openSession）
 * ══════════════════════════════════════════════════════════════ */

function cardByTitle(tree, title) {
  return (
    collect(tree).find((node) => {
      if (!hasClass(node, 'tb-card')) return false
      return collect(node).some((child) => hasClass(child, 'tb-card-titlebtn') && textOf(child) === title)
    }) || null
  )
}

function detailSessionButtons(tree) {
  const box = detailBox(tree)
  assert.ok(box, 'detail overlay must be open')
  const row = collect(box).find((node) => hasClass(node, 'tb-detail-sessions'))
  assert.ok(row, 'detail session block must render')
  return buttons(row)
}

test('extractSessionId / workerSessionOf：从装饰过的 assignee 里提取会话 id，普通标签 / subagent 名字不算会话', () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const { workerSessionOf, extractSessionId } = harness.exported.__test
  const WORKER_UUID = '5a6b02f1-6f5b-4719-a00c-c27396eff557'
  const LEAD_SESSION = 'session-6a5f0f02-489d-46c3-b8cc-f537ece53092'
  // v0.2.9：`session-` 后必须是纯数字 / UUID / hex——历史 hex id 仍算会话。
  const HEX_SESSION = 'session-aaaa1111'

  // ── 纯 id：原有行为不变 ──
  assert.equal(workerSessionOf(null), '')
  assert.equal(workerSessionOf({}), '')
  assert.equal(workerSessionOf({ assignee: '' }), '')
  assert.equal(workerSessionOf({ assignee: '   ' }), '')
  assert.equal(workerSessionOf({ assignee: HEX_SESSION }), HEX_SESSION, '历史 hex 形态仍是会话 id')
  assert.equal(workerSessionOf({ assignee: '  ' + HEX_SESSION + '  ' }), HEX_SESSION, 'assignee is trimmed')
  assert.equal(
    workerSessionOf({ assignee: 'session-1747351234567' }),
    'session-1747351234567',
    '纯数字（时间戳）形态仍是会话 id',
  )
  assert.equal(workerSessionOf({ assignee: WORKER_UUID }), WORKER_UUID, 'bare UUID (host subagentId) is a session id')
  assert.equal(workerSessionOf({ assignee: LEAD_SESSION }), LEAD_SESSION)
  assert.equal(
    workerSessionOf({ assignee: '6F1C2A3B-4D5E-4F60-8A7B-9C0D1E2F3A4B' }),
    '6F1C2A3B-4D5E-4F60-8A7B-9C0D1E2F3A4B',
    'UUID matching is case-insensitive and keeps the original casing',
  )

  // ── 装饰形态（t-39 根因）：中/英文后缀、@、前缀都要能提取 ──
  const decorated = [
    [WORKER_UUID + '（worker）', WORKER_UUID],
    [WORKER_UUID + ' (worker)', WORKER_UUID],
    [WORKER_UUID + '@worker', WORKER_UUID],
    ['worker: ' + WORKER_UUID, WORKER_UUID],
    ['  执行者：' + WORKER_UUID + '  ', WORKER_UUID],
    [LEAD_SESSION + '（子 Agent）', LEAD_SESSION],
    [LEAD_SESSION + ' (sub-agent)', LEAD_SESSION],
    ['组长：' + LEAD_SESSION, LEAD_SESSION],
    ['worker: ' + LEAD_SESSION + '（子 Agent）', LEAD_SESSION],
    [HEX_SESSION + ' extra', HEX_SESSION],
    [HEX_SESSION + '.', HEX_SESSION],
  ]
  decorated.forEach(([text, expected]) => {
    assert.equal(extractSessionId(text), expected, 'extractSessionId: ' + text)
    assert.equal(workerSessionOf({ assignee: text }), expected, 'workerSessionOf: ' + text)
  })

  // ── 不误判：普通标签 / subagent 名字 / 中文 / 空 / 非字符串 / 被别的词粘住的片段 ──
  const notSessions = [
    'worker-42',
    'main',
    '组长',
    '执行者',
    '',
    '   ',
    'session-',
    'session-（待定）',
    // v0.2.9 根因：组长把 subagent 名字写进 assignee，旧正则把它当会话 id。
    'session-jump-bug',
    'session-jump-fix',
    'session-worker1111',
    'session-abc-123',
    'dsh-agent-teams',
    '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a',
    'task-' + WORKER_UUID,
    WORKER_UUID + '0',
    'x' + LEAD_SESSION,
  ]
  notSessions.forEach((text) => {
    assert.equal(extractSessionId(text), '', 'not a session: ' + JSON.stringify(text))
    assert.equal(workerSessionOf({ assignee: text }), '', 'workerSessionOf not a session: ' + JSON.stringify(text))
  })
  assert.equal(extractSessionId(null), '')
  assert.equal(extractSessionId(undefined), '')
  assert.equal(extractSessionId(42), '')
  assert.equal(extractSessionId({ assignee: WORKER_UUID }), '')
  assert.equal(workerSessionOf({ assignee: 42 }), '', 'non-string assignee is not a session')

  // ── v0.2.9：宿主字段 workerSessionId（优先）与老 Host 的 assignee 回退 ──
  const { workerSessionIdOf, taskWorkerSession } = harness.exported.__test
  assert.equal(workerSessionIdOf({ workerSessionId: WORKER_UUID, assignee: 'session-jump-bug' }), WORKER_UUID)
  assert.equal(
    taskWorkerSession({ workerSessionId: WORKER_UUID, assignee: 'session-jump-bug' }),
    WORKER_UUID,
    '宿主字段优先于 assignee 里的 subagent 名字',
  )
  assert.equal(taskWorkerSession({ assignee: WORKER_UUID }), WORKER_UUID, '老 Host（无宿主字段）回退 assignee')
  assert.equal(taskWorkerSession({ assignee: 'session-jump-bug' }), '', '名字 assignee + 无宿主字段 → 没有执行会话')
  assert.equal(workerSessionIdOf({ workerSessionId: 'session-jump-bug' }), '', '脏宿主字段也不当会话 id')
  assert.equal(workerSessionIdOf(null), '')
  assert.equal(taskWorkerSession(null), '')
})

test('卡片「对话」按钮：优先 worker 子会话，其次组长 / 发起会话；非会话 assignee 不出按钮', async () => {
  const WORKER_UUID = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b'
  // v0.2.9：旧夹具 `session-worker1111` 是 subagent 名字，收紧后不再算会话 id → 换成 UUID 夹具。
  const WORKER_UUID_3 = 'e2e5e228-10bc-4685-91a6-082f1ef29c8b'
  const snapshot = makeSnapshot({
    tasks: [
      { id: 'c-1', title: '只有发起会话', status: 'todo', cwd: WS_A, sessionId: 'session-aaaa1111', updatedAt: minutesAgo(2) },
      { id: 'c-2', title: '只有组长会话', status: 'todo', cwd: WS_A, dispatchedSessionId: 'session-bbbb2222', updatedAt: minutesAgo(2) },
      {
        id: 'c-3',
        title: '三者都有',
        status: 'todo',
        cwd: WS_A,
        sessionId: 'session-cccc3333',
        dispatchedSessionId: 'session-dddd4444',
        assignee: WORKER_UUID_3,
        updatedAt: minutesAgo(2),
      },
      { id: 'c-4', title: '只有 worker', status: 'todo', cwd: WS_A, assignee: WORKER_UUID, updatedAt: minutesAgo(2) },
      { id: 'c-5', title: '普通标签执行者', status: 'todo', cwd: WS_A, assignee: 'worker-42', updatedAt: minutesAgo(2) },
      {
        id: 'c-6',
        title: '装饰过的 worker',
        status: 'todo',
        cwd: WS_A,
        sessionId: 'session-aaaa1111',
        dispatchedSessionId: 'session-bbbb2222',
        assignee: WORKER_UUID + '（worker）',
        updatedAt: minutesAgo(2),
      },
      // v0.2.9 根因：组长把 subagent 名字写进 assignee（真实现场 session-jump-bug / session-jump-fix）。
      { id: 'c-7', title: 'subagent 名字执行者', status: 'todo', cwd: WS_A, assignee: 'session-jump-bug', updatedAt: minutesAgo(2) },
    ],
  })
  const harness = createHarness({ snapshot })
  const { tree } = await renderComponent(harness.componentOf('main'), {})

  assert.equal(nodesWithClass(tree, 'tb-card').length, 7)
  const chatButtons = buttons(tree).filter((node) => textOf(node).trim() === '对话')
  assert.equal(chatButtons.length, 5, 'only tasks with a real linked session expose the 对话 action')

  const clickChat = (title, expectedSessionId) => {
    const card = cardByTitle(tree, title)
    assert.ok(card, 'card must render: ' + title)
    const button = buttons(card).find((node) => textOf(node).trim() === '对话')
    assert.ok(button, 'missing 对话 button on ' + title)
    assert.equal(button.props.title, expectedSessionId, '对话 title carries the actual target session id')
    button.props.onClick()
  }

  clickChat('只有发起会话', 'session-aaaa1111')
  assert.deepEqual(harness.openSessionCalls, ['session-aaaa1111'], 'creator session id is used when no dispatch ran')
  clickChat('只有组长会话', 'session-bbbb2222')
  assert.deepEqual(harness.openSessionCalls, ['session-aaaa1111', 'session-bbbb2222'])
  clickChat('三者都有', WORKER_UUID_3)
  assert.deepEqual(
    harness.openSessionCalls,
    ['session-aaaa1111', 'session-bbbb2222', WORKER_UUID_3],
    'worker session (assignee) wins over lead and creator session',
  )
  clickChat('只有 worker', WORKER_UUID)
  assert.deepEqual(harness.openSessionCalls, ['session-aaaa1111', 'session-bbbb2222', WORKER_UUID_3, WORKER_UUID])
  // t-39 根因回归：assignee 是 `…（worker）` 时仍选 worker，而不是回退到 dispatchedSessionId（组长）
  clickChat('装饰过的 worker', WORKER_UUID)
  assert.deepEqual(
    harness.openSessionCalls,
    ['session-aaaa1111', 'session-bbbb2222', WORKER_UUID_3, WORKER_UUID, WORKER_UUID],
    'decorated assignee still resolves to the worker session, not the lead session',
  )

  const labelCard = cardByTitle(tree, '普通标签执行者')
  assert.ok(labelCard)
  assert.ok(
    !buttons(labelCard).some((node) => textOf(node).trim() === '对话'),
    'a plain label assignee (worker-42) must not be treated as a session',
  )
  // v0.2.9：subagent 名字看起来像 `session-…` 但不是会话 id → 既不出按钮，也不产生候选。
  const namedCard = cardByTitle(tree, 'subagent 名字执行者')
  assert.ok(namedCard)
  assert.ok(
    !buttons(namedCard).some((node) => textOf(node).trim() === '对话'),
    'a subagent name (session-jump-bug) must not be treated as a session',
  )
})

test('宿主 workerSessionId 优先：assignee 是 subagent 名字时「对话」仍指向真会话，详情同源（v0.2.9）', async () => {
  const HOST_WORKER = 'e2e5e228-10bc-4685-91a6-082f1ef29c8b'
  const snapshot = makeSnapshot({
    tasks: [
      {
        id: 'h-1',
        title: '宿主记了执行会话',
        status: 'doing',
        cwd: WS_A,
        sessionId: 'session-aaaa1111',
        dispatchedSessionId: 'session-bbbb2222',
        // 真实现场：组长把 subagent 名字写进 assignee，宿主把真会话 id 记在 workerSessionId。
        assignee: 'session-jump-fix',
        workerSessionId: HOST_WORKER,
        workerRunState: 'failed',
        updatedAt: minutesAgo(2),
      },
    ],
  })
  const harness = createHarness({ snapshot })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  const card = cardByTitle(tree, '宿主记了执行会话')
  assert.ok(card)
  const chat = buttons(card).find((node) => textOf(node).trim() === '对话')
  assert.ok(chat, 'the card must expose 对话 (host wrote a real worker session id)')
  assert.equal(chat.props.title, HOST_WORKER, 'workerSessionId wins over the subagent name in assignee')
  chat.props.onClick()
  assert.deepEqual(harness.openSessionCalls, [HOST_WORKER], 'the host-recorded worker session is the jump target')
  const afterChat = await instance.run()
  assert.equal(noticeBanners(afterChat).length, 0, 'an openable first candidate needs no notice')

  // 详情浮层「执行对话」同一口径（不再拿 assignee 的名字冒充会话）。
  const opened = await openDetailByTitle(instance, afterChat, '宿主记了执行会话')
  const runner = detailSessionButtons(opened).find((node) => textOf(node).startsWith('执行对话'))
  assert.ok(runner, 'detail must render the 执行对话 button from workerSessionId')
  assert.equal(runner.props.title, HOST_WORKER)
})

test('卡片「对话」：唯一候选就是当前会话 → 不调用 openSession，给「就在当前对话」中性提示（v0.5.10）', async () => {
  const snapshot = makeSnapshot({
    tasks: [
      {
        id: 'cur-1',
        title: '只剩当前会话',
        status: 'todo',
        cwd: WS_A,
        // 唯一候选 = 发起会话 = 用户当前所在会话：openSession 是同步 void，打开它等于什么都没发生。
        sessionId: SESSION_A,
        updatedAt: minutesAgo(2),
      },
    ],
  })
  const harness = createHarness({ snapshot })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  const card = cardByTitle(tree, '只剩当前会话')
  assert.ok(card)
  const chat = buttons(card).find((node) => textOf(node).trim() === '对话')
  assert.ok(chat)
  assert.equal(chat.props.title, SESSION_A)
  chat.props.onClick()
  assert.deepEqual(harness.openSessionCalls, [], 'opening the current session is a no-op: never call openSession')
  const next = await instance.run()
  const banners = noticeBanners(next)
  assert.equal(banners.length, 1, 'a no-op target must be reported, not silently ignored')
  assert.equal(banners[0].props['data-tone'], 'ok', '只剩当前会话不是失败：用中性色，不吓用户')
  assert.ok(
    textOf(banners[0]).includes('就在当前对话'),
    'banner must say the task is already in the current conversation, got: ' + textOf(banners[0]),
  )
  assert.ok(!textOf(banners[0]).includes('已失效'), 'the live current conversation must not be called stale')
  assert.deepEqual(harness.sandboxErrors, [])
})

test('详情「关联对话」：发起 / 执行（worker）/ 组长三个按钮各自可点，无会话给 muted 文案', async () => {
  // v0.2.9：执行对话用真会话 id（UUID）；`session-worker1111` 是 subagent 名字，收紧后不算会话。
  const WORKER = 'aaaaaaaa-bbbb-4ccc-8ddd-1234567890ab'
  const snapshot = makeSnapshot({
    tasks: [
      {
        id: 's-both',
        title: '三者都有',
        status: 'todo',
        cwd: WS_A,
        sessionId: 'session-cccc3333',
        dispatchedSessionId: 'session-dddd4444',
        assignee: WORKER,
        updatedAt: minutesAgo(2),
      },
      {
        id: 's-lead-only',
        title: '只有组长',
        status: 'todo',
        cwd: WS_A,
        dispatchedSessionId: 'session-dddd4444',
        updatedAt: minutesAgo(2),
      },
      { id: 's-none', title: '没有会话', status: 'todo', cwd: WS_A, updatedAt: minutesAgo(2) },
    ],
  })
  const harness = createHarness({ snapshot })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), {
    sessionId: SESSION_A,
  })

  let opened = await openDetailByTitle(instance, tree, '三者都有')
  assert.ok(detailText(opened).includes('关联对话'), 'detail must render the linked-sessions section')
  let sessionButtons = detailSessionButtons(opened)
  assert.deepEqual(
    sessionButtons.map((node) => textOf(node)),
    ['发起对话 · cccc3333', '执行对话 · 567890ab', '组长对话 · dddd4444'],
    'creator / worker / lead buttons render in that order',
  )

  const creator = sessionButtons[0]
  const runner = sessionButtons[1]
  const lead = sessionButtons[2]
  assert.equal(creator.props.title, 'session-cccc3333')
  assert.equal(runner.props.title, WORKER)
  assert.equal(lead.props.title, 'session-dddd4444')

  creator.props.onClick()
  assert.deepEqual(harness.openSessionCalls, ['session-cccc3333'])
  runner.props.onClick()
  assert.deepEqual(harness.openSessionCalls, ['session-cccc3333', WORKER])
  lead.props.onClick()
  assert.deepEqual(harness.openSessionCalls, ['session-cccc3333', WORKER, 'session-dddd4444'])

  // 没有 worker、只有 dispatchedSessionId → 不再叫「执行对话」，改为「组长对话」
  const closeButton = buttons(opened).find((node) => node.props['aria-label'] === '关闭')
  closeButton.props.onClick()
  const closed = await instance.run()
  opened = await openDetailByTitle(instance, closed, '只有组长')
  sessionButtons = detailSessionButtons(opened)
  assert.equal(sessionButtons.length, 1, 'dispatched-only task has a single lead conversation')
  assert.ok(
    !sessionButtons.some((node) => textOf(node).startsWith('执行对话')),
    'dispatchedSessionId must not pose as the worker conversation',
  )
  assert.equal(textOf(sessionButtons[0]), '组长对话 · dddd4444')
  assert.equal(sessionButtons[0].props.title, 'session-dddd4444')

  // 关闭后打开无会话任务：只有一个 muted 文案，没有会话按钮
  const closeButton2 = buttons(opened).find((node) => node.props['aria-label'] === '关闭')
  closeButton2.props.onClick()
  const closed2 = await instance.run()
  const noneTree = await openDetailByTitle(instance, closed2, '没有会话')
  assert.equal(detailSessionButtons(noneTree).length, 0, 'no session buttons without sessions')
  assert.ok(
    nodesWithClass(noneTree, 'tb-detail-muted').some((node) => textOf(node).includes('（这条任务还没有关联对话）')),
    'no-session muted text must render',
  )
})

test('详情「关联对话」：装饰过的 assignee 仍给出「执行对话（worker）」，同会话去重仍生效', async () => {
  const WORKER_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-1234567890ab'
  const snapshot = makeSnapshot({
    tasks: [
      {
        id: 'd-decorated',
        title: '装饰 worker',
        status: 'todo',
        cwd: WS_A,
        sessionId: 'session-cccc3333',
        dispatchedSessionId: 'session-dddd4444',
        assignee: WORKER_UUID + '（worker）',
        updatedAt: minutesAgo(2),
      },
      {
        id: 'd-same',
        title: 'worker 与发起同一会话',
        status: 'todo',
        cwd: WS_A,
        sessionId: 'session-cccc3333',
        dispatchedSessionId: 'session-dddd4444',
        assignee: 'session-cccc3333（子 Agent）',
        updatedAt: minutesAgo(2),
      },
    ],
  })
  const harness = createHarness({ snapshot })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), {
    sessionId: SESSION_A,
  })

  const opened = await openDetailByTitle(instance, tree, '装饰 worker')
  const sessionButtons = detailSessionButtons(opened)
  assert.deepEqual(
    sessionButtons.map((node) => textOf(node)),
    ['发起对话 · cccc3333', '执行对话 · 567890ab', '组长对话 · dddd4444'],
    'decorated assignee still yields the worker conversation button',
  )
  assert.equal(sessionButtons[1].props.title, WORKER_UUID, 'button title must carry the extracted session id, not the raw text')
  sessionButtons[1].props.onClick()
  assert.deepEqual(harness.openSessionCalls, [WORKER_UUID], '执行对话 opens the extracted worker id')

  const closeButton = buttons(opened).find((node) => node.props['aria-label'] === '关闭')
  closeButton.props.onClick()
  const closed = await instance.run()
  const deduped = await openDetailByTitle(instance, closed, 'worker 与发起同一会话')
  assert.deepEqual(
    detailSessionButtons(deduped).map((node) => textOf(node)),
    ['发起对话 · cccc3333', '组长对话 · dddd4444'],
    'decorated worker equal to the creator session is deduped',
  )
})

test('uiWorkspace 缺失：卡片「对话」/详情会话按钮点击给出明确提示（不再静默）', async () => {
  const snapshot = makeSnapshot({
    tasks: [
      { id: 'w-1', title: '有关联会话', status: 'todo', cwd: WS_A, sessionId: 'session-eeee5555', updatedAt: minutesAgo(2) },
    ],
  })
  const harness = createHarness({ snapshot, uiWorkspace: false })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), {
    sessionId: SESSION_A,
  })

  const card = cardByTitle(tree, '有关联会话')
  assert.ok(card)
  const chatButton = buttons(card).find((node) => textOf(node).trim() === '对话')
  assert.ok(chatButton)
  assert.doesNotThrow(() => chatButton.props.onClick())
  assert.deepEqual(harness.openSessionCalls, [], 'missing uiWorkspace must not call anything')
  assert.ok(
    harness.warnings.some((line) => line.includes('uiWorkspace 不可用')),
    'missing uiWorkspace must warn, got: ' + JSON.stringify(harness.warnings),
  )
  // v0.2.4：服务缺失不再只是 console.warn —— 看板顶部必须出现用户可见的提示。
  const afterChat = await instance.run()
  const chatBanners = noticeBanners(afterChat)
  assert.equal(chatBanners.length, 1, 'missing uiWorkspace must show a banner')
  assert.ok(textOf(chatBanners[0]).includes('无法打开对话'), 'banner must say the conversation cannot open')
  assert.ok(textOf(chatBanners[0]).includes('会话导航服务未就绪'), 'banner must name the missing navigation service')
  assert.ok(hasClass(chatBanners[0], 'tb-banner') && chatBanners[0].props['data-tone'] === 'warn', 'banner is a warn tone')
  assert.deepEqual(harness.sandboxErrors, [], 'missing uiWorkspace must not throw inside the board')

  const opened = await openDetailByTitle(instance, afterChat, '有关联会话')
  const creator = detailSessionButtons(opened).find((node) => textOf(node).startsWith('发起对话'))
  assert.ok(creator)
  const warningsBefore = harness.warnings.length
  assert.doesNotThrow(() => creator.props.onClick())
  assert.ok(harness.warnings.length > warningsBefore, 'detail session button must also warn')
  assert.deepEqual(harness.openSessionCalls, [])
  const afterDetailClick = await instance.run()
  assert.equal(noticeBanners(afterDetailClick).length, 1, 'detail session button failure also surfaces a banner')
  // t-71 P1：横幅必须在 .tb-detail 内部；只断言「DOM 里有个 banner」不够——顶层的会被遮罩盖住。
  const detailPanel = detailBox(afterDetailClick)
  assert.ok(detailPanel, 'detail overlay stays open after a failed session button')
  const surface = nodesWithClass(detailPanel, 'tb-banner')
  assert.equal(surface.length, 1, 'the failure banner must live inside the detail overlay')
  assert.equal(surface[0].props['data-tone'], 'warn')
  assert.ok(textOf(surface[0]).includes('无法打开对话'))
})

test('平台看板（main 槽位）卡片「对话」：目标可打开时调用 openSession 且用 worker 会话 id', async () => {
  const WORKER = 'aaaaaaaa-bbbb-4ccc-8ddd-1234567890ab'
  const snapshot = makeSnapshot({
    tasks: [
      {
        id: 'm-open',
        title: '可打开的任务',
        status: 'done',
        cwd: WS_A,
        dispatchedSessionId: 'session-lead1111',
        assignee: WORKER,
        updatedAt: minutesAgo(2),
      },
    ],
  })
  const harness = createHarness({ snapshot })
  const { tree, instance } = await renderComponent(harness.componentOf('main'), {})

  const card = cardByTitle(tree, '可打开的任务')
  assert.ok(card)
  const chat = buttons(card).find((node) => textOf(node).trim() === '对话')
  assert.ok(chat, 'main slot card must expose the 对话 action')
  assert.equal(chat.props.title, WORKER, 'title carries the actual first target (worker session)')
  chat.props.onClick()
  assert.deepEqual(harness.openSessionCalls, [WORKER], 'openable worker session is opened directly')
  const next = await instance.run()
  assert.equal(noticeBanners(next).length, 0, 'a successful jump shows no notice')
  assert.deepEqual(harness.warnings, [])
  assert.deepEqual(harness.sandboxErrors, [])
})

test('平台看板（main 槽位）卡片「对话」：worker 会话打不开时回退组长会话，且回退必须可见（v0.2.9）', async () => {
  const WORKER = 'b60e5afa-b565-4b99-98d1-079ed5f29a5f'
  const LEAD = 'session-lead2222'
  const snapshot = makeSnapshot({
    tasks: [
      {
        id: 'm-fallback',
        title: 'worker 已关闭',
        status: 'done',
        cwd: WS_A,
        dispatchedSessionId: LEAD,
        assignee: WORKER,
        updatedAt: minutesAgo(2),
      },
    ],
  })
  // 真机根因：worker 子会话在客户端解析不到 → uiWorkspace.openSession 同步抛
  // `sessions.retain: unknown session <id>`；此刻必须回退到同任务的组长会话。
  const harness = createHarness({
    snapshot,
    openSessionImpl: (sessionId) => {
      if (sessionId === WORKER) throw new Error('sessions.retain: unknown session ' + sessionId)
    },
  })
  const { tree, instance } = await renderComponent(harness.componentOf('main'), {})

  const card = cardByTitle(tree, 'worker 已关闭')
  assert.ok(card)
  const chat = buttons(card).find((node) => textOf(node).trim() === '对话')
  assert.ok(chat)
  assert.equal(chat.props.title, WORKER)
  chat.props.onClick()
  assert.deepEqual(harness.openSessionCalls, [WORKER, LEAD], 'unopenable worker falls back to the lead session')
  const next = await instance.run()
  // v0.2.9 根因：回退到组长后旧行为只清提示、什么都不说，用户看到的是「点了没反应」。
  // 现在回退**必须**出 warn，且写明打开的是哪个会话。
  const banners = noticeBanners(next)
  assert.equal(banners.length, 1, 'a fallback must be visible: exactly one warn banner')
  assert.equal(banners[0].props['data-tone'], 'warn')
  assert.ok(textOf(banners[0]).includes('执行对话不可用'), 'banner must say the worker conversation is unavailable, got: ' + textOf(banners[0]))
  assert.ok(textOf(banners[0]).includes('已打开组长对话'), 'banner must say it opened the lead conversation')
  assert.ok(textOf(banners[0]).includes('lead2222'), 'banner names the opened session tail')
  assert.ok(
    harness.warnings.some((line) => line.includes('跳转会话失败')),
    'the failed worker attempt is still logged, got: ' + JSON.stringify(harness.warnings),
  )
  assert.deepEqual(harness.sandboxErrors, [])
})

test('平台看板（main 槽位）卡片「对话」：全部会话都打不开时出「无法打开对话」提示、不白屏', async () => {
  const WORKER = 'deadbeef-1111-4000-8000-000000000000'
  const snapshot = makeSnapshot({
    tasks: [
      {
        id: 'm-dead',
        title: '会话已不存在',
        status: 'done',
        cwd: WS_A,
        assignee: WORKER,
        updatedAt: minutesAgo(2),
      },
    ],
  })
  const harness = createHarness({
    snapshot,
    openSessionImpl: (sessionId) => {
      throw new Error('sessions.retain: unknown session ' + sessionId)
    },
  })
  const { tree, instance } = await renderComponent(harness.componentOf('main'), {})

  const card = cardByTitle(tree, '会话已不存在')
  assert.ok(card)
  const chat = buttons(card).find((node) => textOf(node).trim() === '对话')
  assert.ok(chat)
  assert.doesNotThrow(() => chat.props.onClick())
  assert.deepEqual(harness.openSessionCalls, [WORKER])

  const next = await instance.run()
  const banners = noticeBanners(next)
  assert.equal(banners.length, 1, 'a fully failed jump must show exactly one banner')
  assert.equal(banners[0].props['data-tone'], 'warn')
  assert.ok(textOf(banners[0]).includes('无法打开对话'), 'banner text must say the conversation cannot open')
  assert.ok(textOf(banners[0]).includes('00000000'), 'banner names the target session tail, got: ' + textOf(banners[0]))
  // 不白屏：卡片 / 看板仍在，sandbox 没有 error，控制台有诊断 warn。
  assert.equal(nodesWithClass(next, 'tb-card').length, 1, 'board keeps rendering after a failed jump')
  assert.deepEqual(harness.sandboxErrors, [])
  assert.ok(harness.warnings.some((line) => line.includes('跳转会话失败')))
})

test('详情浮层会话按钮失败：提示渲染在浮层内部（不被 .tb-detail-mask 遮住），成功跳转后清掉', async () => {
  const CREATOR = 'session-cccc3333'
  // v0.2.9：执行对话夹具必须是真会话 id（`session-worker1111` 是 subagent 名字）。
  const WORKER = 'e2e5e228-10bc-4685-91a6-082f1ef29c8b'
  const snapshot = makeSnapshot({
    tasks: [
      {
        id: 'dlg-1',
        title: '浮层会话',
        status: 'todo',
        cwd: WS_A,
        sessionId: CREATOR,
        assignee: WORKER,
        updatedAt: minutesAgo(2),
      },
    ],
  })
  const harness = createHarness({
    snapshot,
    openSessionImpl: (sessionId) => {
      if (sessionId === CREATOR) throw new Error('sessions.retain: unknown session ' + sessionId)
    },
  })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  const opened = await openDetailByTitle(instance, tree, '浮层会话')
  assert.ok(detailMask(opened))

  const creator = detailSessionButtons(opened).find((node) => textOf(node).startsWith('发起对话'))
  assert.ok(creator)
  assert.doesNotThrow(() => creator.props.onClick())
  const afterFail = await instance.run()

  // 关键（t-71 P1）：提示必须渲染在 .tb-detail 内部（与遮罩同一子树、在遮罩背景之上），
  // 而不是只存在于看板顶层——顶层横幅会被 position:fixed;z-index:9000 的 .tb-detail-mask 盖住。
  const box = detailBox(afterFail)
  assert.ok(box, 'detail must stay open after a failed session jump')
  const inDetail = nodesWithClass(box, 'tb-banner')
  assert.equal(inDetail.length, 1, 'failure hint must render inside the detail overlay (above the mask)')
  assert.equal(inDetail[0].props['data-tone'], 'warn')
  assert.ok(textOf(inDetail[0]).includes('无法打开对话'), 'in-detail hint must say the conversation cannot open')
  const notices = noticeBanners(afterFail)
  assert.equal(notices.length, 1, 'exactly one notice banner (the in-detail one) is rendered')
  assert.ok(
    collect(box).includes(notices[0]),
    'the notice banner must live inside the detail overlay (a top-level banner would be hidden behind the mask)',
  )
  assert.deepEqual(harness.sandboxErrors, [])

  // 再点能打开的「执行对话」：成功后浮层内的旧 warn 也要消失（t-71 P2）。
  const runner = detailSessionButtons(afterFail).find((node) => textOf(node).startsWith('执行对话'))
  assert.ok(runner)
  runner.props.onClick()
  const afterOk = await instance.run()
  const stillOpen = detailBox(afterOk)
  assert.ok(stillOpen, 'a successful navigation still leaves the overlay mounted')
  assert.equal(nodesWithClass(stillOpen, 'tb-banner').length, 0, 'successful jump clears the in-detail warn')
  assert.equal(noticeBanners(afterOk).length, 0, 'successful jump leaves no session warning banner')
  assert.deepEqual(harness.openSessionCalls, [CREATOR, WORKER])
})

test('会话跳转成功清掉旧 warn 横幅，但不误清「已归档」等其它通知', async () => {
  const DEAD = 'deadbeef-2222-4000-8000-000000000000'
  const ALIVE = 'session-alive999'
  const snapshot = makeSnapshot({
    tasks: [
      { id: 'ok-1', title: '会话已失效', status: 'done', cwd: WS_A, assignee: DEAD, updatedAt: minutesAgo(2) },
      { id: 'ok-2', title: '会话可打开', status: 'done', cwd: WS_A, sessionId: ALIVE, updatedAt: minutesAgo(3) },
    ],
  })
  const harness = createHarness({
    snapshot,
    rpc: (channel, endpoint) => {
      if (endpoint === 'archive-done') return Promise.resolve({ ok: true, value: { archived: 2 } })
      return Promise.resolve({ ok: true, value: snapshot })
    },
    openSessionImpl: (sessionId) => {
      if (sessionId === DEAD) throw new Error('sessions.retain: unknown session ' + sessionId)
    },
  })
  const { tree, instance } = await renderComponent(harness.componentOf('main'), {})

  const clickChat = (title) => {
    const card = cardByTitle(tree, title)
    assert.ok(card, 'card must render: ' + title)
    const chat = buttons(card).find((node) => textOf(node).trim() === '对话')
    assert.ok(chat, 'missing 对话 button on ' + title)
    chat.props.onClick()
  }

  // 1) 失效会话 → 顶层 warn 横幅
  clickChat('会话已失效')
  const afterFail = await instance.run()
  assert.equal(noticeBanners(afterFail).length, 1, 'failed jump shows one warn banner')
  assert.ok(textOf(noticeBanners(afterFail)[0]).includes('无法打开对话'))

  // 2) 下一个会话能打开 → 旧的 session warn 必须被清掉（t-71 P2）
  clickChat('会话可打开')
  const afterOk = await instance.run()
  assert.equal(noticeBanners(afterOk).length, 0, 'a successful jump clears the stale session warning')
  assert.deepEqual(harness.openSessionCalls, [DEAD, ALIVE])

  // 3) 「一键归档已完成」的 ok 通知不能被后续成功跳转误清
  const archive = buttons(afterOk).find((node) => textOf(node).trim() === '一键归档已完成')
  assert.ok(archive, 'platform board exposes the archive-done action')
  archive.props.onClick()
  await settle()
  const afterArchive = await instance.run()
  const okBanners = noticeBanners(afterArchive)
  assert.equal(okBanners.length, 1, 'archive-done shows one ok banner')
  assert.equal(okBanners[0].props['data-tone'], 'ok')
  assert.ok(textOf(okBanners[0]).includes('已归档 2 个任务'))

  clickChat('会话可打开')
  const afterSecondOk = await instance.run()
  const kept = noticeBanners(afterSecondOk)
  assert.equal(kept.length, 1, 'a successful jump must not clear unrelated ok notices')
  assert.equal(kept[0].props['data-tone'], 'ok')
  assert.ok(textOf(kept[0]).includes('已归档 2 个任务'))
  assert.deepEqual(harness.sandboxErrors, [])
})

/* ══════════════════════════════════════════════════════════════
 * 用例：进行中任务的「组长对话」兜底（老 Host 派发时没记 dispatchedSessionId）
 * ══════════════════════════════════════════════════════════════ */

const DISPATCH_SESSION = 'session-eeee1111'

function pollWithDispatch(overrides = {}) {
  return Object.assign(
    {
      lastRunAt: minutesAgo(1),
      lastDispatchAt: minutesAgo(3),
      lastDispatchSessionId: DISPATCH_SESSION,
      lastDispatchSessionTitle: '执行会话',
      lastDispatchTaskId: null,
      lastSkipReason: null,
    },
    overrides,
  )
}

test('doing 兜底 A：只有一条 doing 时用 poll.lastDispatchSessionId 当组长对话', async () => {
  const snapshot = makeSnapshot({
    poll: pollWithDispatch(),
    tasks: [{ id: 'd-1', title: '进行中的任务', status: 'doing', cwd: WS_A, updatedAt: minutesAgo(2) }],
  })
  const harness = createHarness({ snapshot })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), {
    sessionId: SESSION_A,
  })

  const card = cardByTitle(tree, '进行中的任务')
  assert.ok(card)
  const chat = buttons(card).find((node) => textOf(node).trim() === '对话')
  assert.ok(chat, 'single doing task must expose the fallback 对话 action')
  chat.props.onClick()
  assert.deepEqual(harness.openSessionCalls, [DISPATCH_SESSION])

  const opened = await openDetailByTitle(instance, tree, '进行中的任务')
  const leadSession = detailSessionButtons(opened).find((node) => textOf(node).startsWith('组长对话'))
  assert.ok(leadSession, 'detail must expose 组长对话 from the fallback')
  assert.equal(textOf(leadSession), '组长对话 · eeee1111')
  assert.equal(leadSession.props.title, DISPATCH_SESSION)
  assert.ok(
    !detailSessionButtons(opened).some((node) => textOf(node).startsWith('执行对话')),
    'poll fallback is the lead session, not the worker conversation',
  )
  leadSession.props.onClick()
  assert.deepEqual(harness.openSessionCalls, [DISPATCH_SESSION, DISPATCH_SESSION])
})

test('doing 兜底 B：两条 doing 且 lastDispatchTaskId 缺失时都不显示（避免张冠李戴）', async () => {
  const snapshot = makeSnapshot({
    poll: pollWithDispatch({ lastDispatchTaskId: null }),
    tasks: [
      { id: 'd-1', title: '进行中甲', status: 'doing', cwd: WS_A, updatedAt: minutesAgo(2) },
      { id: 'd-2', title: '进行中乙', status: 'doing', cwd: WS_A, updatedAt: minutesAgo(2) },
    ],
  })
  const harness = createHarness({ snapshot })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), {
    sessionId: SESSION_A,
  })

  assert.equal(nodesWithClass(tree, 'tb-card').length, 2)
  assert.equal(
    buttons(tree).filter((node) => textOf(node).trim() === '对话').length,
    0,
    'two doing tasks without a dispatch pointer must not expose 对话',
  )

  const opened = await openDetailByTitle(instance, tree, '进行中甲')
  assert.equal(detailSessionButtons(opened).length, 0, 'no session button in detail either')
  assert.ok(
    nodesWithClass(opened, 'tb-detail-muted').some((node) => textOf(node).includes('（这条任务还没有关联对话）')),
    'detail shows the no-session muted text',
  )
  assert.deepEqual(harness.openSessionCalls, [])
})

test('doing 兜底 C：lastDispatchTaskId 精确命中哪条，只有那条显示组长对话', async () => {
  const snapshot = makeSnapshot({
    poll: pollWithDispatch({ lastDispatchTaskId: 'd-2' }),
    tasks: [
      { id: 'd-1', title: '进行中甲', status: 'doing', cwd: WS_A, updatedAt: minutesAgo(2) },
      { id: 'd-2', title: '进行中乙', status: 'doing', cwd: WS_A, updatedAt: minutesAgo(2) },
    ],
  })
  const harness = createHarness({ snapshot })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), {
    sessionId: SESSION_A,
  })

  const chatButtons = buttons(tree).filter((node) => textOf(node).trim() === '对话')
  assert.equal(chatButtons.length, 1, 'only the task named by lastDispatchTaskId gets the fallback')

  const matchedCard = cardByTitle(tree, '进行中乙')
  assert.ok(matchedCard)
  const matchedChat = buttons(matchedCard).find((node) => textOf(node).trim() === '对话')
  assert.ok(matchedChat)
  const otherCard = cardByTitle(tree, '进行中甲')
  assert.ok(otherCard)
  assert.ok(!buttons(otherCard).some((node) => textOf(node).trim() === '对话'))

  matchedChat.props.onClick()
  assert.deepEqual(harness.openSessionCalls, [DISPATCH_SESSION])

  // 命中的那条详情里有「组长对话」（poll 兜底 = 派发到的会话），没命中的那条没有
  const matchedTree = await openDetailByTitle(instance, tree, '进行中乙')
  assert.equal(detailSessionButtons(matchedTree).length, 1)
  assert.ok(textOf(detailSessionButtons(matchedTree)[0]).startsWith('组长对话'))

  const closeButton = buttons(matchedTree).find((node) => node.props['aria-label'] === '关闭')
  closeButton.props.onClick()
  const closed = await instance.run()
  const otherTree = await openDetailByTitle(instance, closed, '进行中甲')
  assert.equal(detailSessionButtons(otherTree).length, 0)
})

/* ══════════════════════════════════════════════════════════════
 * 用例：v0.2.0 组长条（主会话绑定 / 工作区组长）与派发模式
 * ══════════════════════════════════════════════════════════════ */

const MAIN_SESSION = 'session-main-1111'
const MAIN_SESSION_TITLE = '修复登录重试问题的对话'
const LEAD_A = 'session-lead-a'
const LEAD_B = 'session-lead-b'
const LEAD_C = 'session-lead-c'

function leadsFixture(overrides = {}) {
  return Object.assign(
    {
      main: { sessionId: MAIN_SESSION, title: MAIN_SESSION_TITLE, live: true, busy: false },
      workspaces: [
        { key: 'w1', label: '工作区 A', cwd: WS_A, sessionId: LEAD_A, title: 'A 组长会话', live: true, busy: false },
        { key: 'w2', label: '工作区 B', cwd: WS_B, sessionId: LEAD_B, title: 'B 组长会话', live: true, busy: true },
        { key: 'w3', label: '工作区 C', cwd: 'C:\\work\\c', sessionId: LEAD_C, title: 'C 组长会话', live: false, busy: false },
      ],
    },
    overrides,
  )
}

/** 等异步 RPC / setState 链落稳（驱动器不 await onClick，只能靠 setImmediate 排空）。 */
async function settle(times = 4) {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function leadBar(tree) {
  return collect(tree).find((node) => hasClass(node, 'tb-leads')) || null
}

function leadBarText(tree) {
  const bar = leadBar(tree)
  return bar ? textOf(bar) : ''
}

function leadCell(tree, kind, needle) {
  const bar = leadBar(tree)
  if (!bar) return null
  return (
    collect(bar).find((node) => hasClass(node, 'tb-lead-' + kind) && textOf(node).includes(needle)) || null
  )
}

function buttonByText(container, label) {
  return buttons(container).find((node) => textOf(node).trim() === label) || null
}

async function clickAndRun(instance, container, label) {
  const button = buttonByText(container, label)
  assert.ok(button, 'button must render: ' + label)
  button.props.onClick()
  await settle()
  return instance.run()
}

function rpcPayload(harness, endpoint) {
  const call = harness.rpcCalls.find((item) => item.endpoint === endpoint)
  return call ? Object.assign({}, call.payload) : null
}

test('组长条纯函数：状态点 / 标题尾 8 / 主会话行 / 工作区行 / 任务组长文案 / 派发模式', () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const helpers = harness.exported.__test

  // 派发模式：v0.2.0 缺省 / 未知值回退 workspace-lead（不回退 new）
  assert.deepEqual(Array.from(helpers.dispatchModes), ['workspace-lead', 'new', 'creator', 'auto'])
  assert.equal(helpers.dispatchModeOf({ dispatchMode: 'workspace-lead' }), 'workspace-lead')
  assert.equal(helpers.dispatchModeOf({ dispatchMode: 'creator' }), 'creator')
  assert.equal(helpers.dispatchModeOf({}), 'workspace-lead')
  assert.equal(helpers.dispatchModeOf({ dispatchMode: 'nonsense' }), 'workspace-lead')
  assert.equal(helpers.dispatchModeOf(null), 'workspace-lead')

  // 状态点：missing / offline / busy / online
  assert.equal(helpers.leadStatusKey(null), 'missing')
  assert.equal(helpers.leadStatusKey({ sessionId: '' }), 'missing')
  assert.equal(helpers.leadStatusKey({ sessionId: 's1', live: false }), 'offline')
  assert.equal(helpers.leadStatusKey({ sessionId: 's1' }), 'offline') // 缺 live 字段按离线，不误报在线
  assert.equal(helpers.leadStatusKey({ sessionId: 's1', live: true, busy: true }), 'busy')
  assert.equal(helpers.leadStatusKey({ sessionId: 's1', live: true, busy: false }), 'online')
  assert.equal(helpers.leadStatusKey({ sessionId: 's1', archived: true, live: true, busy: false }), 'archived')

  // 标题尾 8：长标题取后 8 字，空串用 fallback
  assert.equal(helpers.leadTitleTail(MAIN_SESSION_TITLE, '主会话'), MAIN_SESSION_TITLE.slice(-8))
  assert.equal(helpers.leadTitleTail('短标题', '主会话'), '短标题')
  assert.equal(helpers.leadTitleTail('', '主会话'), '主会话')
  assert.equal(helpers.leadTitleTail(null, '主会话'), '主会话')

  // 主会话行：未绑定 = null
  assert.equal(helpers.leadMainRow({ main: null }), null)
  assert.equal(helpers.leadMainRow(null), null)
  assert.deepEqual(
    JSON.parse(JSON.stringify(helpers.leadMainRow(leadsFixture()))),
    { sessionId: MAIN_SESSION, title: MAIN_SESSION_TITLE, status: 'online' },
  )

  // 任务组长文案：dispatchedSessionTitle 优先，其次会话 id 尾 8，都没有为空
  assert.equal(helpers.taskLeadLabel({ dispatchedSessionTitle: 'A 组长会话' }), 'A 组长会话')
  assert.equal(helpers.taskLeadLabel({ dispatchedSessionId: 'session-abcdef1234' }), 'cdef1234')
  assert.equal(helpers.taskLeadLabel({ dispatchedSessionTitle: '  ', dispatchedSessionId: 'abcd1234' }), 'abcd1234')
  assert.equal(helpers.taskLeadLabel({}), '')

  // 可见任务涉及的工作区：当前工作区优先、去重
  assert.deepEqual(
    Array.from(helpers.taskWorkspaceCwds([{ cwd: WS_A }, { cwd: 'c:/work/a/' }, { cwd: WS_B }], WS_A)),
    [WS_A, WS_B],
  )
  assert.deepEqual(Array.from(helpers.taskWorkspaceCwds([], '')), [])

  // 完整看板：列出全部；右栏：只列可见任务的 key，缺组长的补 missing 行
  const all = JSON.parse(JSON.stringify(helpers.workspaceLeadRows(leadsFixture(), [], { all: true })))
  assert.deepEqual(
    all.map((row) => row.key),
    ['w1', 'w2', 'w3'],
  )
  assert.deepEqual(
    all.map((row) => row.status),
    ['online', 'busy', 'offline'],
  )
  const filtered = JSON.parse(JSON.stringify(helpers.workspaceLeadRows(leadsFixture(), [WS_A], { all: false })))
  assert.deepEqual(
    filtered.map((row) => row.label),
    ['工作区 A'],
  )
  const missing = JSON.parse(JSON.stringify(helpers.workspaceLeadRows({ workspaces: [] }, [WS_B], { all: false })))
  assert.equal(missing.length, 1)
  assert.equal(missing[0].status, 'missing')
  assert.equal(missing[0].missing, true)
  assert.equal(missing[0].label, 'b')
  assert.equal(missing[0].cwd, WS_B)
})

test('v0.7.4 BoardTab 组长条：不再渲染「主会话」控件，工作区组长内嵌进标题行省出一整行空间', async () => {
  const harness = createHarness({ snapshot: makeSnapshot({ leads: leadsFixture() }) })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  const bar = leadBar(rendered.tree)
  assert.ok(bar, '有本工作区任务时应渲染工作区组长状态')
  assert.ok(hasClass(bar, 'tb-leads-inline'), '右栏看板组长条以 inline 胶囊嵌进标题行')
  assert.equal(nodesWithClass(rendered.tree, 'tb-lead-main').length, 0, 'v0.7.4：不再渲染主会话单元格')
  assert.ok(!includesText(rendered.tree, '主会话'))
  assert.ok(!includesText(rendered.tree, '把当前对话设为主会话'))
  assert.ok(leadBarText(rendered.tree).includes('组长 · 工作区 A'))
})

test('BoardTab 组长条：工作区组长被归档 → 已归档状态 + 可重建组长', async () => {
  const leads = leadsFixture()
  leads.workspaces = leads.workspaces.map((row) => (row.key === 'w1' ? { ...row, archived: true } : row))
  const harness = createHarness({ snapshot: makeSnapshot({ leads }) })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  const barText = leadBarText(rendered.tree)
  assert.ok(barText.includes('已归档'), 'archived workspace lead must render the archived state: ' + barText)
  assert.equal(nodesWithClass(rendered.tree, 'tb-lead-main').length, 0)

  const leadCellA = leadCell(rendered.tree, 'ws', '工作区 A')
  assert.ok(leadCellA, 'archived workspace lead cell must render')
  const dot = collect(leadCellA).find((node) => hasClass(node, 'tb-lead-dot'))
  assert.equal(dot.props['data-status'], 'archived')
  await clickAndRun(rendered.instance, leadCellA, '创建组长')
  assert.deepEqual(rpcPayload(harness, 'ensure-workspace-lead'), { cwd: WS_A })
})

test('BoardTab 组长条：工作区组长只列本看板可见任务涉及的工作区（在线/忙状态点 + 打开）', async () => {
  const harness = createHarness({ snapshot: makeSnapshot({ leads: leadsFixture() }) })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  const barText = leadBarText(rendered.tree)
  assert.ok(barText.includes('组长 · 工作区 A'), 'visible workspace lead must render: ' + barText)
  assert.ok(barText.includes('在线'))
  assert.ok(!barText.includes('工作区 B'), 'lead of another workspace must not leak into the right board')
  assert.ok(!barText.includes('工作区 C'), 'offline lead of another workspace must not leak either')

  const leadCellA = leadCell(rendered.tree, 'ws', '工作区 A')
  assert.ok(leadCellA, 'workspace lead cell must render')
  await clickAndRun(rendered.instance, leadCellA, '打开')
  assert.deepEqual(harness.openSessionCalls, [LEAD_A])
})

test('BoardTab 组长条：当前工作区没有组长 → 创建组长 → ensure-workspace-lead{cwd}', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  const missingCell = leadCell(rendered.tree, 'ws', '组长 · a')
  assert.ok(missingCell, 'current workspace without a lead must render a missing row')
  const dot = collect(missingCell).find((node) => hasClass(node, 'tb-lead-dot'))
  assert.equal(dot.props['data-status'], 'missing')
  assert.ok(includesText(missingCell, '未创建'))

  await clickAndRun(rendered.instance, missingCell, '创建组长')
  assert.deepEqual(rpcPayload(harness, 'ensure-workspace-lead'), { cwd: WS_A })
  const after = await rendered.instance.run()
  assert.ok(
    nodesWithClass(after, 'tb-banner').some((node) => includesText(node, '已创建工作区组长')),
    'creating a lead must confirm with an ok banner',
  )
})

test('PlatformBoard 组长条：列出全部工作区组长（含忙/离线），不显示主会话，点击打开走 openSession', async () => {
  const harness = createHarness({ snapshot: makeSnapshot({ leads: leadsFixture() }) })
  const rendered = await renderComponent(harness.componentOf('main'), {})

  const barText = leadBarText(rendered.tree)
  for (const label of ['组长 · 工作区 A', '组长 · 工作区 B', '组长 · 工作区 C']) {
    assert.ok(barText.includes(label), 'missing workspace lead row: ' + label)
  }
  assert.ok(barText.includes('在线'))
  assert.ok(barText.includes('忙'))
  assert.ok(barText.includes('离线'))
  assert.equal(nodesWithClass(rendered.tree, 'tb-lead-main').length, 0, 'v0.7.4：平台看板不再渲染主会话')

  const leadCellB = leadCell(rendered.tree, 'ws', '工作区 B')
  await clickAndRun(rendered.instance, leadCellB, '打开')
  assert.deepEqual(harness.openSessionCalls, [LEAD_B])
})

test('PlatformBoard 组长条：没有 leads.workspaces 时整条不渲染（无占位浪费）', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const rendered = await renderComponent(harness.componentOf('main'), {})
  assert.equal(leadBar(rendered.tree), null, '无工作区组长时整条 LeadBar 不渲染')
})

test('任务卡片 / 详情：卡片只留标题 + 操作按钮，组长与执行者移到详情浮层', async () => {
  const snapshot = makeSnapshot({
    tasks: [
      {
        id: 'lead-1',
        title: '带组长信息的任务',
        status: 'doing',
        cwd: WS_A,
        assignee: 'worker-42',
        dispatchedSessionId: LEAD_A,
        dispatchedSessionTitle: 'A 组长会话',
        updatedAt: minutesAgo(2),
      },
    ],
  })
  const harness = createHarness({ snapshot })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  const card = cardByTitle(rendered.tree, '带组长信息的任务')
  assert.ok(card, 'card must render')
  // t-33：卡片正文只剩标题 + 操作按钮，组长 / 执行者不再挂在卡片上（点标题看详情）
  assert.equal(card.children.length, 2, 'card body must be title + action row')
  const cardText = textOf(card)
  assert.ok(!cardText.includes('组长: '), 'lead chip must not render on the card: ' + cardText)
  assert.ok(!cardText.includes('执行者'), 'assignee must not render on the card: ' + cardText)
  assert.equal(buttons(card.children[1]).length, 5, 'doing card keeps 详情/完成/打回/编辑/对话')
  assert.deepEqual(
    buttons(card.children[1]).map((node) => textOf(node).trim()),
    ['详情', '完成', '打回', '编辑', '对话'],
    'action row keeps every card action',
  )
  assert.deepEqual(harness.openSessionCalls, [])

  const opened = await openDetailByTitle(rendered.instance, rendered.tree, '带组长信息的任务')
  const { dts, dds } = detailLabels(opened)
  assert.ok(dts.includes('组长'), 'detail must label the lead row')
  assert.ok(dds.includes('A 组长会话'), 'detail must show the lead title')
  assert.ok(dds.includes('worker-42'), 'detail keeps the assignee row')
})

test('组长条：leads 变化不 bump revision 也要在轮询后更新（运行时视图）', async () => {
  let current = makeSnapshot()
  const harness = createHarness({
    rpc: (channel, endpoint, payload) => {
      if (endpoint === 'session-info') {
        return Promise.resolve({ ok: true, value: { sessionId: payload && payload.sessionId, cwd: null } })
      }
      return Promise.resolve({ ok: true, value: current })
    },
  })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  assert.ok(leadBarText(rendered.tree).includes('未创建'))

  // revision 不变，只改运行时 leads（Host 的组长启停不会 bump revision）
  current = makeSnapshot({ revision: 1, leads: leadsFixture() })
  assert.equal(current.revision, 1)
  assert.equal(typeof harness.intervals[0].fn, 'function')
  harness.intervals[0].fn() // 模拟一次 2s 轮询
  await settle()
  const updated = await rendered.instance.run()
  assert.ok(
    leadBarText(updated).includes('组长 · 工作区 A') && leadBarText(updated).includes('在线'),
    'runtime leads change must repaint the lead bar without a revision bump',
  )
})

test('组长条：workspace-lead 三个新 skip reason 有中文映射', async () => {
  const cases = [
    ['lead-busy', '工作区组长正在运行，等它空下来再派'],
    ['lead-worker-busy', '本工作区已有任务正在执行或待组长验收，完成后再自动派发下一条'],
    ['lead-unavailable', '工作区组长不可用：稍后重试，或在看板点「创建组长」'],
    ['lead-no-workspace', '无法解析任务的工作区：请从目标工作区的会话里重新加这条任务'],
  ]
  for (const [reason, text] of cases) {
    const snap = makeSnapshot({ poll: Object.assign(pollWithDispatch(), { lastSkipReason: reason }) })
    const harness = createHarness({
      snapshot: snap,
      rpc(_channel, endpoint) {
        if (endpoint === 'dispatch-now') {
          return Promise.resolve({ ok: true, value: { dispatched: false, reason } })
        }
        return Promise.resolve({ ok: true, value: snap })
      },
    })
    const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
    const dispatchBtn = buttons(tree).find((node) => textOf(node).trim() === '立即派发')
    assert.ok(dispatchBtn)
    dispatchBtn.props.onClick()
    await settle()
    const after = await instance.run()
    assert.ok(includesText(after, text), 'missing skip text for ' + reason)
  }
})

test('派发模式：config 缺 dispatchMode 时选择器回退 workspace-lead，不是 new', async () => {
  const harness = createHarness({ snapshot: makeSnapshot({ config: { pollEnabled: true, pollIntervalMs: 15000 } }) })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  const settingsBtn = buttons(tree).find((node) => textOf(node).trim() === '设置')
  assert.ok(settingsBtn)
  settingsBtn.props.onClick()
  const expanded = await instance.run()
  const select = selectByAria(expanded, '派发到')
  assert.ok(select)
  assert.equal(select.props.value, 'workspace-lead')
  assert.ok(includesText(select, '工作区组长（推荐）'))
})

test('doing 兜底 D：dispatchedSessionId 仍然优先于 poll 兜底', async () => {
  const snapshot = makeSnapshot({
    poll: pollWithDispatch(),
    tasks: [
      {
        id: 'd-1',
        title: '进行中的任务',
        status: 'doing',
        cwd: WS_A,
        dispatchedSessionId: 'session-ffff2222',
        updatedAt: minutesAgo(2),
      },
    ],
  })
  const harness = createHarness({ snapshot })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), {
    sessionId: SESSION_A,
  })

  const card = cardByTitle(tree, '进行中的任务')
  const chat = buttons(card).find((node) => textOf(node).trim() === '对话')
  assert.ok(chat)
  chat.props.onClick()
  assert.deepEqual(harness.openSessionCalls, ['session-ffff2222'], 'dispatchedSessionId must win over the fallback')

  const opened = await openDetailByTitle(instance, tree, '进行中的任务')
  const leadSession = detailSessionButtons(opened).find((node) => textOf(node).startsWith('组长对话'))
  assert.ok(leadSession)
  assert.equal(textOf(leadSession), '组长对话 · ffff2222')
  assert.equal(leadSession.props.title, 'session-ffff2222')
  leadSession.props.onClick()
  assert.deepEqual(harness.openSessionCalls, ['session-ffff2222', 'session-ffff2222'])
})

/* ══════════════════════════════════════════════════════════════
 * v0.2.0 粘贴图片附件：粘贴 → 上传 → 短引用 / 缩略图 → 详情 <img>
 * ══════════════════════════════════════════════════════════════ */

const ATTACHMENT_ID = '11111111-1111-4111-8111-111111111111'
const ATTACHMENT_DATA_URL = 'data:image/png;base64,iVBORw0KGgo='

/** 模拟上传 / 读取附件的 RPC（其余端点返回给定 snapshot）。 */
function attachmentRpc(snapshot, options = {}) {
  return (channel, endpoint, payload) => {
    if (endpoint === 'session-info') {
      return Promise.resolve({ ok: true, value: { sessionId: payload && payload.sessionId, cwd: options.sessionCwd || WS_A } })
    }
    if (endpoint === 'upload-attachment') {
      return Promise.resolve({
        ok: true,
        value: {
          id: ATTACHMENT_ID,
          ref: 'attachment://' + ATTACHMENT_ID,
          mime: 'image/png',
          size: 8,
          name: (payload && payload.name) || 'image.png',
        },
      })
    }
    if (endpoint === 'attachment') {
      return Promise.resolve({
        ok: true,
        value: { id: payload && payload.id, mime: 'image/png', size: 8, dataUrl: ATTACHMENT_DATA_URL },
      })
    }
    return Promise.resolve({ ok: true, value: snapshot })
  }
}

function fakeImageFile(dataUrl = ATTACHMENT_DATA_URL, name = 'image.png') {
  return { type: 'image/png', name, dataUrl }
}

/** 造一个 paste 事件；返回 { event, state }，state.prevented 记录是否拦截默认行为。 */
function clipboardEvent(files, items) {
  const state = { prevented: false }
  const event = {
    preventDefault() {
      state.prevented = true
    },
    clipboardData: {
      items:
        items ||
        files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
      files: [],
    },
  }
  return { event, state }
}

async function settleAsync(times = 4) {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

// v0.7.3：图片粘贴直接挂在主输入框上，不再需要点「加备注」展开 textarea。
function noteTextarea(tree) {
  return composerInput(tree)
}

async function openNoteEditor(_instance, tree) {
  return tree
}

test('BoardTab：主输入框粘贴图片 → 上传 → 短引用 + 缩略图；删除 / 提交都只动引用', async () => {
  const snapshot = makeSnapshot()
  const harness = createHarness({ snapshot, rpc: attachmentRpc(snapshot) })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  let tree = await openNoteEditor(rendered.instance, rendered.tree)
  let textarea = noteTextarea(tree)
  assert.ok(textarea, 'main composer input must render')
  assert.equal(typeof textarea.props.onPaste, 'function', 'main composer input must listen for paste')

  const first = clipboardEvent([fakeImageFile()])
  assert.equal(textarea.props.onPaste(first.event), true)
  assert.equal(first.state.prevented, true, 'image paste must prevent the default text insert')
  await settleAsync()
  tree = await rendered.instance.run()
  const thumbs = nodesWithClass(tree, 'tb-attach-thumb')
  assert.equal(thumbs.length, 1, 'pending image thumbnail must render')
  assert.equal(thumbs[0].props.src, ATTACHMENT_DATA_URL)
  const uploadCall = harness.rpcCalls.find((call) => call.endpoint === 'upload-attachment')
  assert.ok(uploadCall, 'paste must call upload-attachment')
  assert.equal(uploadCall.channel, '/taskboard')
  assert.equal(uploadCall.payload.dataUrl, ATTACHMENT_DATA_URL)

  // 删除待提交图片：缩略图与 note 引用一起删。
  const remove = nodesWithClass(tree, 'tb-attach-remove')[0]
  assert.ok(remove, 'remove button must render')
  remove.props.onClick()
  tree = await rendered.instance.run()
  assert.equal(nodesWithClass(tree, 'tb-attach-thumb').length, 0)

  // 再贴一次并提交：add-task 只带短引用（绝不带 base64）。
  noteTextarea(tree).props.onPaste(clipboardEvent([fakeImageFile()]).event)
  await settleAsync()
  tree = await rendered.instance.run()
  composerInput(tree).props.onChange({ target: { value: '粘贴图片任务' } })
  tree = await rendered.instance.run()
  const submit = submitButton(tree)
  assert.equal(submit.props.disabled, false)
  submit.props.onClick()
  await settleAsync()
  const addCall = harness.rpcCalls.find((call) => call.endpoint === 'add-task')
  assert.ok(addCall, 'submit must call add-task')
  assert.equal(addCall.payload.note, '![image](attachment://' + ATTACHMENT_ID + ')')
  assert.equal(addCall.payload.note.includes('base64'), false, 'note never stores base64')
  assert.equal(String(addCall.payload.note).includes('data:image'), false)
})

test('BoardTab：普通文本粘贴不拦截、不触发上传', async () => {
  const snapshot = makeSnapshot()
  const harness = createHarness({ snapshot, rpc: attachmentRpc(snapshot) })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  const tree = await openNoteEditor(rendered.instance, rendered.tree)
  const textarea = noteTextarea(tree)
  assert.ok(textarea)

  const text = clipboardEvent([], [{ kind: 'string', type: 'text/plain' }])
  assert.equal(textarea.props.onPaste(text.event), false)
  assert.equal(text.state.prevented, false, 'text paste must keep the browser default')
  assert.equal(countCalls(harness, 'upload-attachment'), 0)
})

test('BoardTab：一次粘贴超过 4 张只上传前 4 张并提示分次粘贴', async () => {
  const snapshot = makeSnapshot()
  const harness = createHarness({ snapshot, rpc: attachmentRpc(snapshot) })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  let tree = await openNoteEditor(rendered.instance, rendered.tree)
  const textarea = noteTextarea(tree)
  assert.ok(textarea)

  const files = Array.from({ length: 6 }, (_, index) => fakeImageFile(ATTACHMENT_DATA_URL, 'image-' + index + '.png'))
  textarea.props.onPaste(clipboardEvent(files).event)
  await settleAsync()
  tree = await rendered.instance.run()
  assert.equal(countCalls(harness, 'upload-attachment'), 4, 'a single paste must upload at most 4 images')
  assert.ok(includesText(tree, '一次最多粘贴 4 张图片'), 'the over-limit hint must render')
})

test('PlatformBoard：备注粘贴图片同样可用，提交仍带必选工作区', async () => {
  const snapshot = makeSnapshot()
  const harness = createHarness({ snapshot, rpc: attachmentRpc(snapshot) })
  const rendered = await renderComponent(harness.componentOf('main'), {})
  let tree = await openNoteEditor(rendered.instance, rendered.tree)

  const workspaceSelect = selectByAria(tree, '任务所属工作区')
  assert.ok(workspaceSelect, 'platform composer must offer a workspace select')
  workspaceSelect.props.onChange({ target: { value: WS_A } })
  tree = await rendered.instance.run()

  const textarea = noteTextarea(tree)
  assert.ok(textarea)
  const paste = clipboardEvent([fakeImageFile()])
  assert.equal(textarea.props.onPaste(paste.event), true)
  assert.equal(paste.state.prevented, true)
  await settleAsync()
  tree = await rendered.instance.run()
  assert.equal(nodesWithClass(tree, 'tb-attach-thumb').length, 1)

  composerInput(tree).props.onChange({ target: { value: '平台贴图任务' } })
  tree = await rendered.instance.run()
  const submit = submitButton(tree)
  assert.equal(submit.props.disabled, false)
  submit.props.onClick()
  await settleAsync()
  const addCall = harness.rpcCalls.find((call) => call.endpoint === 'add-task')
  assert.ok(addCall)
  assert.equal(addCall.payload.cwd, WS_A)
  assert.equal(addCall.payload.note, '![image](attachment://' + ATTACHMENT_ID + ')')
})

test('Detail：note / result 里的附件引用按需拉取并渲染 <img class="tb-rich-img">', async () => {
  const note = '截图：\n\n![image](attachment://' + ATTACHMENT_ID + ')\n\n验收标准：按钮可点。'
  const result = '已修复，效果见 ![image](attachment://' + ATTACHMENT_ID + ')'
  const snapshot = makeSnapshot({
    tasks: [
      {
        id: 't-attachment',
        title: '带截图的完成',
        status: 'done',
        cwd: WS_A,
        note,
        result,
        updatedAt: minutesAgo(2),
      },
    ],
  })
  const harness = createHarness({ snapshot, rpc: attachmentRpc(snapshot) })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  let tree = await openDetailByTitle(rendered.instance, rendered.tree, '带截图的完成')
  await settleAsync()
  tree = await rendered.instance.run()

  const images = nodesWithClass(tree, 'tb-rich-img')
  assert.equal(images.length, 2, 'note and result each render one image')
  assert.equal(images[0].props.src, ATTACHMENT_DATA_URL)
  assert.equal(images[0].props.alt, 'image')
  // 同一 id 在 note / result 各出现一次，但只请求一次（缓存）。
  const attachmentCalls = harness.rpcCalls.filter((call) => call.endpoint === 'attachment')
  assert.equal(attachmentCalls.length, 1)
  assert.equal(attachmentCalls[0].payload.id, ATTACHMENT_ID)
})

test('附件纯函数：引用插入去重 / 删除 / 识别粘贴图片 / 上限常量', () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const helpers = harness.exported.__test
  assert.equal(helpers.attachmentRef(ATTACHMENT_ID), '![image](attachment://' + ATTACHMENT_ID + ')')
  const note = helpers.insertAttachmentRef('验收标准', ATTACHMENT_ID)
  assert.equal(note, '验收标准\n![image](attachment://' + ATTACHMENT_ID + ')')
  assert.equal(helpers.insertAttachmentRef(note, ATTACHMENT_ID), note, 'same id must not be inserted twice')
  assert.equal(helpers.attachmentIdsIn(note, note).join(','), ATTACHMENT_ID)
  assert.equal(helpers.removeAttachmentRef(note, ATTACHMENT_ID), '验收标准')
  assert.equal(helpers.maxPasteImages, 4)
  assert.equal(helpers.clipboardImageFiles({ clipboardData: { items: [{ kind: 'string', type: 'text/plain' }] } }).length, 0)
  assert.equal(
    helpers
      .clipboardImageFiles({ clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => 'f' }] } })
      .join(','),
    'f',
  )
})


/* ══════════════════════════════════════════════════════════════
 * t-34 收尾：附件边界（5 MB 预检 / 上传计数 / 8 引用预检 / 缓存上限 / 占位）
 * ══════════════════════════════════════════════════════════════ */

/** 生成第 index 个合法 uuid（附件引用只认 uuid 形态）。 */
function attachmentIdAt(index) {
  return String(index + 1).padStart(8, '0') + '-1111-4111-8111-111111111111'
}

/** note 里放 count 个不同附件引用。 */
function noteWithRefs(count) {
  const parts = []
  for (let i = 0; i < count; i += 1) parts.push('![image](attachment://' + attachmentIdAt(i) + ')')
  return '验收标准：按钮可点。\n' + parts.join('\n')
}

test('BoardTab：粘贴前按 file.size 预检 5 MB，超限图片不发请求、混合批次只传合法的', async () => {
  const snapshot = makeSnapshot()
  const harness = createHarness({ snapshot, rpc: attachmentRpc(snapshot) })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  let tree = await openNoteEditor(rendered.instance, rendered.tree)
  const textarea = noteTextarea(tree)
  assert.ok(textarea)

  const tooBig = fakeImageFile(ATTACHMENT_DATA_URL, 'huge.png')
  tooBig.size = 5 * 1024 * 1024 + 1
  const paste = clipboardEvent([tooBig])
  assert.equal(textarea.props.onPaste(paste.event), true)
  assert.equal(paste.state.prevented, true, 'image paste is still intercepted')
  await settleAsync()
  tree = await rendered.instance.run()
  assert.equal(countCalls(harness, 'upload-attachment'), 0, 'oversized image must not be uploaded')
  assert.ok(includesText(tree, '单张图片不能超过 5 MB'), 'size hint must render')
  assert.ok(includesText(tree, '已跳过 1 张'))
  assert.equal(nodesWithClass(tree, 'tb-attach-thumb').length, 0)

  // 混合批次：大图跳过，小图照常上传
  noteTextarea(tree).props.onPaste(clipboardEvent([tooBig, fakeImageFile()]).event)
  await settleAsync()
  tree = await rendered.instance.run()
  assert.equal(countCalls(harness, 'upload-attachment'), 1)
  assert.equal(nodesWithClass(tree, 'tb-attach-thumb').length, 1)
})

test('BoardTab：上传是计数——Enter / 提交按钮在上传中都不提交，连续粘贴不会提前解除禁用', async () => {
  const snapshot = makeSnapshot()
  const pendingUploads = []
  const baseRpc = attachmentRpc(snapshot)
  const rpc = (channel, endpoint, payload) => {
    if (endpoint === 'upload-attachment') {
      return new Promise((resolve) => {
        pendingUploads.push(() =>
          resolve({
            ok: true,
            value: { id: ATTACHMENT_ID, ref: 'attachment://' + ATTACHMENT_ID, mime: 'image/png', size: 8, name: 'image.png' },
          }),
        )
      })
    }
    return baseRpc(channel, endpoint, payload)
  }
  const harness = createHarness({ snapshot, rpc })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  let tree = await openNoteEditor(rendered.instance, rendered.tree)
  composerInput(tree).props.onChange({ target: { value: '上传中的任务' } })
  tree = await rendered.instance.run()

  // 两次连续粘贴 → 两个上传在飞（计数 2）
  noteTextarea(tree).props.onPaste(clipboardEvent([fakeImageFile()]).event)
  tree = await rendered.instance.run()
  noteTextarea(tree).props.onPaste(clipboardEvent([fakeImageFile('data:image/png;base64,AAAA')]).event)
  tree = await rendered.instance.run()
  await settleAsync(6)
  assert.equal(pendingUploads.length, 2)
  assert.equal(submitButton(tree).props.disabled, true, 'uploading must keep submit disabled')

  // 上传中按 Enter：不提交
  composerInput(tree).props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} })
  await settleAsync()
  assert.equal(countCalls(harness, 'add-task'), 0, 'Enter must not submit while uploading')

  // 只完成第一个上传：计数仍为 1 → 仍不能提交
  pendingUploads[0]()
  await settleAsync(6)
  tree = await rendered.instance.run()
  assert.equal(submitButton(tree).props.disabled, true, 'one finished upload must not re-enable submit')
  composerInput(tree).props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} })
  await settleAsync()
  assert.equal(countCalls(harness, 'add-task'), 0)

  // 全部完成 → 才允许提交
  pendingUploads[1]()
  await settleAsync(6)
  tree = await rendered.instance.run()
  assert.equal(submitButton(tree).props.disabled, false)
  composerInput(tree).props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} })
  await settleAsync()
  assert.equal(countCalls(harness, 'add-task'), 1)
})

test('BoardTab：提交前统计 note 附件引用，超过 8 个给具体提示而不是通用「请求不合法」', async () => {
  const snapshot = makeSnapshot()
  let seq = 0
  const baseRpc = attachmentRpc(snapshot)
  const rpc = (channel, endpoint, payload) => {
    if (endpoint === 'upload-attachment') {
      seq += 1
      const id = '11111111-2222-4333-8444-5555555555' + String(seq).padStart(2, '0')
      return Promise.resolve({
        ok: true,
        value: { id, ref: 'attachment://' + id, mime: 'image/png', size: 8, name: 'img-' + seq + '.png' },
      })
    }
    return baseRpc(channel, endpoint, payload)
  }
  const harness = createHarness({ snapshot, rpc })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  let tree = rendered.tree
  composerInput(tree).props.onChange({ target: { value: '引用超限的任务' } })
  tree = await rendered.instance.run()

  // 分 3 批共粘贴 9 张不同图片
  for (let b = 0; b < 3; b += 1) {
    composerInput(tree).props.onPaste(clipboardEvent([fakeImageFile(), fakeImageFile(), fakeImageFile()]).event)
    await settleAsync()
    tree = await rendered.instance.run()
  }
  assert.equal(nodesWithClass(tree, 'tb-attach-thumb').length, 9)
  submitButton(tree).props.onClick()
  await settleAsync()
  tree = await rendered.instance.run()
  assert.equal(countCalls(harness, 'add-task'), 0, 'over-limit note must not be sent')
  assert.ok(includesText(tree, '一条任务最多 8 个图片附件（当前 9 个）'), 'specific over-limit hint must render')

  // 删掉 1 张降到 8 个即恢复提交
  nodesWithClass(tree, 'tb-attach-remove')[0].props.onClick()
  tree = await rendered.instance.run()
  assert.equal(nodesWithClass(tree, 'tb-attach-thumb').length, 8)
  submitButton(tree).props.onClick()
  await settleAsync()
  const addCall = harness.rpcCalls.find((call) => call.endpoint === 'add-task')
  assert.ok(addCall, 'note with 8 refs must be submitted')
})

test('Detail：附件缓存上限 8 条，淘汰最旧的就绪项且不吞刚加载的一张', async () => {
  const ids = Array.from({ length: 9 }, (_, index) => attachmentIdAt(index))
  const note = ids.map((id) => '![image](attachment://' + id + ')').join('\n')
  const snapshot = makeSnapshot({
    tasks: [{ id: 't-cache', title: '九张截图的任务', status: 'todo', cwd: WS_A, note, updatedAt: minutesAgo(1) }],
  })
  const harness = createHarness({ snapshot, rpc: attachmentRpc(snapshot) })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  let tree = await openDetailByTitle(rendered.instance, rendered.tree, '九张截图的任务')
  await settleAsync(20)
  tree = await rendered.instance.run()

  assert.equal(harness.rpcCalls.filter((call) => call.endpoint === 'attachment').length, 9)
  assert.equal(nodesWithClass(tree, 'tb-rich-img').length, 8, 'cache keeps at most 8 data URLs')
  assert.equal(nodesWithClass(tree, 'tb-rich-attachment').length, 1, 'the evicted id falls back to the loading placeholder')
})

test('Detail：附件加载中 / 失败分别显示占位文本，不阻塞其它 Markdown 块', async () => {
  const note = '截图：\n\n![image](attachment://' + ATTACHMENT_ID + ')\n\n验收标准：按钮可点。'
  const snapshot = makeSnapshot({
    tasks: [{ id: 't-placeholder', title: '占位任务', status: 'todo', cwd: WS_A, note, updatedAt: minutesAgo(1) }],
  })

  // 加载中：attachment 一直不返回
  const loadingHarness = createHarness({
    snapshot,
    rpc: (channel, endpoint, payload) =>
      endpoint === 'attachment' ? new Promise(() => {}) : attachmentRpc(snapshot)(channel, endpoint, payload),
  })
  const loadingRendered = await renderNarrow(loadingHarness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  const loadingTree = await openDetailByTitle(loadingRendered.instance, loadingRendered.tree, '占位任务')
  assert.ok(includesText(loadingTree, '图片加载中…'), 'loading placeholder must render')
  assert.ok(includesText(loadingTree, '验收标准：按钮可点。'), 'other blocks must still render')
  assert.equal(nodesWithClass(loadingTree, 'tb-rich-img').length, 0)

  // 加载失败：attachment 返回 not-found
  const failedHarness = createHarness({
    snapshot,
    rpc: (channel, endpoint, payload) =>
      endpoint === 'attachment'
        ? Promise.resolve({ ok: false, error: { code: 'not-found', message: '附件不存在' } })
        : attachmentRpc(snapshot)(channel, endpoint, payload),
  })
  const failedRendered = await renderNarrow(failedHarness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  let failedTree = await openDetailByTitle(failedRendered.instance, failedRendered.tree, '占位任务')
  await settleAsync()
  failedTree = await failedRendered.instance.run()
  assert.ok(includesText(failedTree, '图片不可用'), 'failed placeholder must render')
  assert.equal(nodesWithClass(failedTree, 'tb-rich-img').length, 0)
  assert.ok(includesText(failedTree, '验收标准：按钮可点。'))
})

test('附件边界纯函数：5 MB 预检 / 上传计数 / 提交闸门 / 8 引用预检 / 死 locale 键已删', () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const helpers = harness.exported.__test

  assert.equal(helpers.maxAttachmentBytes, 5 * 1024 * 1024)
  assert.equal(helpers.maxAttachmentMb, 5)
  assert.equal(helpers.maxNoteAttachments, 8)
  assert.equal(helpers.maxAttachmentCache, 8)

  const small = { size: 1024 }
  const big = { size: 5 * 1024 * 1024 + 1 }
  const budget = helpers.splitPasteImages([big, small, small, small, small, small])
  assert.equal(budget.tooLarge, 1)
  assert.equal(budget.accepted.length, 4, 'accepted keeps the 4-image paste cap')
  assert.equal(budget.skipped, 1)
  assert.equal(helpers.splitPasteImages([]).accepted.length, 0)
  assert.equal(helpers.splitPasteImages(undefined).tooLarge, 0)
  assert.equal(helpers.splitPasteImages([{}]).accepted.length, 1, 'unknown size is treated as 0, not as oversized')

  assert.equal(helpers.isUploading(0), false)
  assert.equal(helpers.isUploading(1), true)
  assert.equal(helpers.isUploading(undefined), false)
  assert.equal(helpers.isUploading(NaN), false)

  assert.equal(helpers.submitBlocked({ uploading: 1, title: '任务' }), true)
  assert.equal(helpers.submitBlocked({ uploading: 0, title: '任务' }), false)
  assert.equal(helpers.submitBlocked({ uploading: 0, title: '   ' }), true)
  assert.equal(helpers.submitBlocked({ uploading: 0, title: '任务', busy: 'add' }), true)
  assert.equal(helpers.submitBlocked({ uploading: 0, title: '任务', workspaceRequired: true }), true)

  const t = (key, params) => helpers.interpolate(helpers.DICT_ZH[key] || key, params)
  assert.equal(helpers.noteAttachmentLimitText(t, ''), '')
  assert.equal(helpers.noteAttachmentLimitText(t, noteWithRefs(8)), '')
  assert.equal(helpers.noteAttachmentLimitText(t, noteWithRefs(9)), '一条任务最多 8 个图片附件（当前 9 个）')

  // t-34 清理：卡片 meta / 页面副标题等 locale 键已无引用，zh/en 双份都删掉
  for (const dict of [helpers.DICT_ZH, helpers.DICT_EN]) {
    assert.equal(typeof dict['composer.imageTooLarge'], 'string')
    assert.equal(typeof dict['composer.attachmentTooMany'], 'string')
    for (const key of [
      'card.assignee',
      'card.result',
      'card.notified',
      'card.workspace',
      'card.lead',
      'card.deleteConfirm',
      'page.subtitle',
      'detail.status',
      'lead.archivedHint',
    ]) {
      assert.equal(dict[key], undefined, 'dead locale key must be gone: ' + key)
    }
  }
})

test('BoardTab：同批上传单项失败（读取 / 上传）不丢已成功的图片', async () => {
  const snapshot = makeSnapshot()
  const baseRpc = attachmentRpc(snapshot)
  const BAD_UPLOAD_DATA_URL = 'data:image/png;base64,QkFEWVBM'
  const rpc = (channel, endpoint, payload) => {
    if (endpoint === 'upload-attachment') {
      if (payload.dataUrl === BAD_UPLOAD_DATA_URL) {
        return Promise.resolve({ ok: false, error: { code: 'bad-request', message: '图片解析失败' } })
      }
      return Promise.resolve({
        ok: true,
        value: { id: ATTACHMENT_ID, ref: 'attachment://' + ATTACHMENT_ID, mime: 'image/png', size: 8, name: 'image.png' },
      })
    }
    return baseRpc(channel, endpoint, payload)
  }
  const harness = createHarness({ snapshot, rpc })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  let tree = await openNoteEditor(rendered.instance, rendered.tree)

  const badUpload = fakeImageFile(BAD_UPLOAD_DATA_URL, 'bad-upload.png')
  const badRead = {
    type: 'image/png',
    name: 'bad-read.png',
    get dataUrl() {
      throw new Error('read boom')
    },
  }
  noteTextarea(tree).props.onPaste(clipboardEvent([badUpload, badRead, fakeImageFile()]).event)
  await settleAsync(8)
  tree = await rendered.instance.run()

  assert.equal(countCalls(harness, 'upload-attachment'), 2, 'the unreadable file never reaches upload; the other two do')
  assert.equal(nodesWithClass(tree, 'tb-attach-thumb').length, 1, 'the successful upload must survive the batch')
  assert.ok(includesText(tree, '图片解析失败'), 'the concrete upload error is surfaced')
})

/* ══════════════════════════════════════════════════════════════
 * 用例：待你处理（v0.2.2，§1.9）——顶部条 / 第五列 / 详情回答 / 角标
 * ══════════════════════════════════════════════════════════════ */

function needsTask(overrides = {}) {
  return Object.assign(
    {
      id: 't-needs-1',
      title: '需要你选方案',
      status: 'todo',
      cwd: WS_A,
      needsUser: true,
      question: '方案 A 还是方案 B？',
      questionOptions: ['方案 A', '方案 B'],
      askedAt: minutesAgo(20),
      updatedAt: minutesAgo(20),
    },
    overrides,
  )
}

/** 按端点分派的 RPC 桩：snapshot / session-info / answer-task 各管各的。 */
function needsRpc(snapshot, answerResult, calls) {
  return (channel, endpoint, payload) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'session-info') {
      return Promise.resolve({ ok: true, value: { sessionId: payload && payload.sessionId, cwd: WS_A } })
    }
    if (endpoint === 'answer-task') return Promise.resolve(answerResult)
    return Promise.resolve({ ok: true, value: snapshot })
  }
}

function answerTextarea(tree) {
  return collect(tree).find((node) => node.type === 'textarea' && hasClass(node, 'tb-answer')) || null
}

function answerSubmitButton(tree) {
  return buttons(tree).find((node) => textOf(node).trim() === '回复并继续') || null
}

async function openNeedsDetail(instance, tree) {
  // v0.5.4：右栏顶部固定条已删，提问卡统一在「待处理」列里，点卡上的「处理」按钮。
  const needsCol = nodesWithClass(tree, 'tb-col').find((node) => node.props['data-status'] === 'needsUser')
  assert.ok(needsCol, '右栏看板必须渲染「待处理」列')
  const card = nodesWithClass(needsCol, 'tb-needs-card')[0]
  assert.ok(card, '「待处理」列必须渲染提问卡')
  const button = buttons(card).find((node) => textOf(node).trim() === '处理')
  assert.ok(button, '提问卡必须带「处理」按钮')
  button.props.onClick()
  return instance.run()
}

test('待处理：flagged 任务出现在两块看板的「待处理」列，且不在普通列', async () => {
  const snapshot = makeSnapshot({
    tasks: [
      needsTask(),
      { id: 't-plain-1', title: '普通待开始', status: 'todo', cwd: WS_A, updatedAt: minutesAgo(5) },
    ],
  })
  const harness = createHarness({ snapshot, sessionCwd: WS_A })
  const { tree } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  // v0.5.4：右栏看板也有「待处理」列（提问卡 + 阻塞卡），顶部固定条已删。
  const rightNeeds = nodesWithClass(tree, 'tb-col').find((col) => col.props['data-status'] === 'needsUser')
  assert.ok(rightNeeds, '右栏看板必须有「待处理」列')
  const needsText = textOf(rightNeeds)
  assert.ok(needsText.includes('待处理'), 'column title')
  assert.ok(needsText.includes('需要你选方案'), 'column lists the task title')
  assert.ok(needsText.includes('方案 A 还是方案 B？'), 'column shows the question')
  assert.ok(needsText.includes('处理'), '提问卡带「处理」按钮')
  assert.equal(nodesWithClass(tree, 'tb-needs').length, 0, 'v0.5.4：顶部固定条已删，不再重复')
  const rightTodoLane = nodesWithClass(tree, 'tb-col').find((col) => col.props['data-status'] === 'todo')
  assert.ok(!textOf(rightTodoLane).includes('需要你选方案'), 'flagged 任务不得出现在普通 lane 里')
  assert.ok(textOf(rightTodoLane).includes('普通待开始'), '普通任务照常渲染')
  assert.ok(!textOf(rightNeeds).includes('普通待开始'), '普通任务不进「待处理」列')

  // 平台看板：第五列在最左（待开始之前），flagged 不重复进普通四列
  const platform = createHarness({ snapshot })
  const platformTree = (await renderComponent(platform.componentOf('main'), {})).tree
  const board = nodesWithClass(platformTree, 'tb-board')[0]
  assert.equal(board.props['data-needs'], 'true', '有 flagged 时看板切五列')
  const cols = nodesWithClass(platformTree, 'tb-col')
  assert.equal(cols[0].props['data-status'], 'needsUser', '第五列放在最左（待开始之前）')
  const needsColText = textOf(cols[0])
  assert.ok(needsColText.includes('待处理'), 'v0.5.3 起列标题是「待处理」')
  assert.ok(needsColText.includes('需要你选方案'))
  assert.ok(needsColText.includes('方案 A 还是方案 B？'), '第五列卡片显示问题一行')
  assert.ok(needsColText.includes('处理'), '第五列卡片带「处理」按钮')
  const todoCol = cols.find((col) => col.props['data-status'] === 'todo')
  assert.ok(!textOf(todoCol).includes('需要你选方案'), 'flagged 任务不得出现在普通四列')
  assert.ok(textOf(todoCol).includes('普通待开始'))
})

test('待处理：没有提问卡 / 阻塞卡时两块看板都不渲染「待处理」列', async () => {
  // 显式给空任务列表：默认夹具里有 doing + lastError 的 t-3，在新语义下会进「待处理」列。
  const snapshot = makeSnapshot({ tasks: [] })
  const harness = createHarness({ snapshot, sessionCwd: WS_A })
  const { tree } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  assert.equal(
    nodesWithClass(tree, 'tb-col').filter((col) => col.props['data-status'] === 'needsUser').length,
    0,
    '空列表时右栏整列不渲染',
  )

  const platform = createHarness({ snapshot })
  const platformTree = (await renderComponent(platform.componentOf('main'), {})).tree
  const board = nodesWithClass(platformTree, 'tb-board')[0]
  assert.equal(board.props['data-needs'], 'false')
  const cols = nodesWithClass(platformTree, 'tb-col')
  assert.equal(cols.length, 3, '没有待处理卡 + 归档默认隐藏 → 三列')
  assert.equal(cols.filter((col) => col.props['data-status'] === 'needsUser').length, 0)
})

/* ── v0.5.3「待处理」派生列：提问卡 + 阻塞卡（§5.1.1）──────────────── */

test('待处理：只有提问卡时看板四列（归档默认隐藏），提问卡在最左列（updatedAt 倒序）且能回答', async () => {
  const snapshot = makeSnapshot({
    tasks: [
      needsTask({
        id: 't-q-old',
        title: '先确认范围',
        question: '范围选 A 还是 B？',
        askedAt: minutesAgo(60),
        updatedAt: minutesAgo(6),
      }),
      needsTask({
        id: 't-q-new',
        title: '再确认凭据',
        question: '凭据用哪个账号？',
        askedAt: minutesAgo(30),
        updatedAt: minutesAgo(2),
      }),
      { id: 't-plain-1', title: '普通待开始', status: 'todo', cwd: WS_A, updatedAt: minutesAgo(5) },
    ],
  })
  const harness = createHarness({ snapshot })
  const { tree, instance } = await renderComponent(harness.componentOf('main'), {})

  const board = nodesWithClass(tree, 'tb-board')[0]
  assert.equal(board.props['data-needs'], 'true', '只有提问卡时也切出「待处理」列')
  const cols = nodesWithClass(tree, 'tb-col')
  assert.equal(cols.length, 4, '提问卡 + 三个状态列（归档默认隐藏）')
  assert.deepEqual(
    cols.map((col) => col.props['data-status']),
    ['needsUser', 'todo', 'doing', 'done'],
    '「待处理」列在最左（待开始之前）',
  )
  const needsCol = cols[0]
  assert.equal(needsCol.props['data-attention'], 'true')
  assert.ok(textOf(needsCol).includes('待处理'), '列标题是「待处理」')
  assert.equal(textOf(nodesWithClass(needsCol, 'tb-colcount')[0]), '2')
  const questionCards = nodesWithClass(needsCol, 'tb-needs-card')
  assert.equal(questionCards.length, 2, '两条提问卡都在「待处理」列')
  assert.deepEqual(
    questionCards.map((card) => textOf(nodesWithClass(card, 'tb-card-title')[0])),
    ['再确认凭据', '先确认范围'],
    '提问卡按 updatedAt 倒序',
  )
  assert.equal(nodesWithClass(needsCol, 'tb-card-attn').length, 0, '没有阻塞卡时不出异常摘要')

  const todoCol = cols.find((col) => col.props['data-status'] === 'todo')
  assert.ok(!textOf(todoCol).includes('先确认范围'), '提问卡不重复进普通四列')

  // 点「处理」打开详情浮层，回答区照常可用（交互与 v0.2.2 一致）
  const openBtn = buttons(questionCards[0]).find((node) => textOf(node).trim() === '处理')
  assert.ok(openBtn, '提问卡带「处理」按钮')
  openBtn.props.onClick()
  const opened = await instance.run()
  assert.ok(detailMask(opened), '必须打开详情浮层')
  assert.ok(nodesWithClass(opened, 'tb-detail-needs')[0], '详情里有「需要你处理」回答区')
  assert.ok(includesText(opened, '凭据用哪个账号？'))
  assert.ok(includesText(opened, '回复并继续'))
})

test('待处理：只有阻塞卡时看板四列（归档默认隐藏），阻塞卡显示 lastError 首行摘要且能打开详情', async () => {
  const blockedError = 'worker 结束（error）：合入冲突\n冲突文件：lib/a.js、lib/b.js'
  const snapshot = makeSnapshot({
    tasks: [
      {
        id: 't-block-1',
        title: '合入冲突的任务',
        status: 'doing',
        cwd: WS_A,
        lastError: blockedError,
        updatedAt: minutesAgo(1),
      },
      {
        id: 't-block-2',
        title: 'worker 异常的任务',
        status: 'doing',
        cwd: WS_B,
        lastError: 'worker 结束（aborted）：没有返回结论',
        updatedAt: minutesAgo(4),
      },
      { id: 't-doing-ok', title: '正常进行中的任务', status: 'doing', cwd: WS_A, updatedAt: minutesAgo(6) },
    ],
  })
  const harness = createHarness({ snapshot })
  const { tree, instance } = await renderComponent(harness.componentOf('main'), {})

  const board = nodesWithClass(tree, 'tb-board')[0]
  assert.equal(board.props['data-needs'], 'true', '只有阻塞卡时也切出「待处理」列')
  const cols = nodesWithClass(tree, 'tb-col')
  assert.equal(cols.length, 4, '阻塞卡 + 三个状态列（归档默认隐藏）')
  assert.equal(cols[0].props['data-status'], 'needsUser', '「待处理」列在最左')
  const needsColText = textOf(cols[0])
  assert.ok(needsColText.includes('待处理'))
  assert.ok(needsColText.includes('阻塞'), '阻塞卡带「阻塞」警示标签')

  const blockedCards = nodesWithClass(cols[0], 'tb-card').filter(
    (card) => card.props['data-attention'] === 'blocked',
  )
  assert.equal(blockedCards.length, 2, '两条阻塞卡都在「待处理」列')
  assert.deepEqual(
    blockedCards.map((card) => textOf(nodesWithClass(card, 'tb-card-title')[0])),
    ['合入冲突的任务', 'worker 异常的任务'],
    '阻塞卡按 updatedAt 倒序',
  )
  const first = blockedCards[0]
  assert.equal(first.props['data-lasterror'], 'true', '阻塞卡保留 v0.5.2 的异常小红点标记')
  const summary = nodesWithClass(first, 'tb-card-attn-text')[0]
  assert.ok(summary, '阻塞卡必须显示异常摘要')
  assert.equal(textOf(summary), 'worker 结束（error）：合入冲突', '摘要只取 lastError 首行')
  assert.equal(summary.props.title, blockedError, 'title 属性兜完整异常文本')
  assert.ok(!textOf(first).includes('冲突文件'), '第二行不进卡片（完整文本看详情）')
  // 原有操作不丢：阻塞卡仍是完整卡片（详情 / 完成 / 打回 / 编辑 / 对话）
  const firstButtons = buttons(first).map((node) => textOf(node).trim())
  for (const label of ['详情', '完成', '打回', '编辑']) {
    assert.ok(firstButtons.includes(label), '阻塞卡保留原有操作：' + label)
  }

  // 点击标题打开详情：「最近异常」行给完整文本（含第二行）
  const opened = await openDetailByTitle(instance, tree, '合入冲突的任务')
  const { dts, dds } = detailLabels(opened)
  assert.ok(dts.includes('最近异常'))
  assert.ok(dds.includes(blockedError), '详情「最近异常」展示完整异常')

  // 阻塞卡不重复进「进行中」，正常 doing 卡照旧
  const doingCol = cols.find((col) => col.props['data-status'] === 'doing')
  assert.ok(!textOf(doingCol).includes('合入冲突的任务'), '阻塞卡不重复进普通四列')
  assert.ok(textOf(doingCol).includes('正常进行中的任务'))
})

test('待处理：提问卡与阻塞卡同时存在时提问在前、阻塞在后（即使阻塞卡更新）', async () => {
  const snapshot = makeSnapshot({
    tasks: [
      {
        id: 't-mix-block',
        title: '阻塞的新卡',
        status: 'doing',
        cwd: WS_A,
        lastError: 'worker 结束（error）：合入冲突',
        updatedAt: minutesAgo(1),
      },
      needsTask({ id: 't-mix-q', title: '提问的旧卡', askedAt: minutesAgo(9), updatedAt: minutesAgo(9) }),
    ],
  })
  const harness = createHarness({ snapshot })
  const { tree } = await renderComponent(harness.componentOf('main'), {})

  const needsCol = nodesWithClass(tree, 'tb-col')[0]
  assert.equal(needsCol.props['data-status'], 'needsUser')
  const cards = nodesWithClass(needsCol, 'tb-card')
  assert.deepEqual(
    cards.map((card) => textOf(nodesWithClass(card, 'tb-card-title')[0])),
    ['提问的旧卡', '阻塞的新卡'],
    '提问卡永远排在阻塞卡之前',
  )
  assert.deepEqual(
    cards.map((card) => card.props['data-attention']),
    ['question', 'blocked'],
    '两类卡用 data-attention 区分（红点/可回答 vs 警示色+异常摘要）',
  )
  assert.equal(textOf(nodesWithClass(needsCol, 'tb-colcount')[0]), '2')
})

test('待处理：既没有提问卡也没有阻塞卡时回三列（done + lastError / 空 lastError 都不算阻塞）', async () => {
  const snapshot = makeSnapshot({
    tasks: [
      { id: 't-c-todo', title: '普通待开始', status: 'todo', cwd: WS_A, updatedAt: minutesAgo(1) },
      { id: 't-c-doing-ok', title: '正常进行中', status: 'doing', cwd: WS_A, lastError: '', updatedAt: minutesAgo(2) },
      {
        id: 't-c-done-err',
        title: '已完成但带历史异常',
        status: 'done',
        cwd: WS_A,
        lastError: '上一位 worker 结束（aborted）',
        updatedAt: minutesAgo(3),
      },
      {
        id: 't-c-arch-flagged',
        title: '归档但残留提问标记',
        status: 'archived',
        cwd: WS_A,
        needsUser: true,
        question: '归档任务不该出现的问题',
        updatedAt: minutesAgo(4),
      },
    ],
  })
  const platform = createHarness({ snapshot })
  const { tree } = await renderComponent(platform.componentOf('main'), {})

  const board = nodesWithClass(tree, 'tb-board')[0]
  assert.equal(board.props['data-needs'], 'false', '没有待处理卡时不切「待处理」列')
  const cols = nodesWithClass(tree, 'tb-col')
  assert.deepEqual(
    cols.map((col) => col.props['data-status']),
    ['todo', 'doing', 'done'],
    '两类卡都没有 + 归档默认隐藏 → 三列',
  )
  assert.equal(nodesWithClass(tree, 'tb-needs-card').length, 0, '没有提问卡')
  assert.equal(
    collect(tree).filter((node) => node.props && node.props['data-attention'] === 'blocked').length,
    0,
    '没有阻塞卡（done + lastError 不算、doing + 空 lastError 不算）',
  )
  // v0.5.2 行为不变：done 任务的 lastError 仍只在普通列挂小红点，不进「待处理」
  assert.equal(cardByTitle(tree, '已完成但带历史异常').props['data-lasterror'], 'true')
  assert.ok(!textOf(tree).includes('归档任务不该出现的问题'), '归档任务的问题不渲染')

  // 右栏「待处理」列同样不渲染
  const right = createHarness({ snapshot, sessionCwd: WS_A })
  const rightTree = (await renderNarrow(right.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })).tree
  assert.equal(
    nodesWithClass(rightTree, 'tb-col').filter((col) => col.props['data-status'] === 'needsUser').length,
    0,
  )
})

/* ── v0.5.4：归档列默认隐藏 + 右栏看板接入「待处理」列（§5.1.1 / §5.2）────── */

/** 看板顶部的归档开关（文案带条数：「显示归档（N）」/「隐藏归档（N）」）。 */
function archiveToggle(tree) {
  return buttons(tree).find((node) => /^(显示归档|隐藏归档)（\d+）$/.test(textOf(node).trim())) || null
}

test('v0.5.4 归档开关：两块看板默认隐藏「已归档」列，点开后出现（含重新打开），再点收起', async () => {
  const harness = createHarness({ snapshot: makeSnapshot() })
  const platform = await renderComponent(harness.componentOf('main'), {})

  // 平台看板：默认待处理 + 三列，归档卡不渲染，开关写「显示归档（1）」
  let tree = platform.tree
  assert.equal(nodesWithClass(tree, 'tb-board')[0].props['data-archive'], 'false', '默认 data-archive=false')
  assert.equal(nodesWithClass(tree, 'tb-col').length, 4)
  assert.equal(cardByTitle(tree, '归档过期的旧任务'), null, '归档卡默认不渲染')
  let toggle = archiveToggle(tree)
  assert.ok(toggle, '顶部必须有「显示归档（N）」开关')
  assert.equal(textOf(toggle).trim(), '显示归档（1）', '开关带当前归档条数')
  assert.equal(toggle.props['aria-expanded'], 'false')

  // 点开 → 归档列插在最后（第 5 列），归档卡带「重新打开」操作
  toggle.props.onClick()
  tree = await platform.instance.run()
  assert.equal(nodesWithClass(tree, 'tb-board')[0].props['data-archive'], 'true')
  const cols = nodesWithClass(tree, 'tb-col')
  assert.deepEqual(
    cols.map((col) => col.props['data-status']),
    ['needsUser', 'todo', 'doing', 'done', 'archived'],
    '待处理 + 三个状态列 + 归档列',
  )
  const archivedCard = cardByTitle(tree, '归档过期的旧任务')
  assert.ok(archivedCard, '展开后归档卡渲染')
  const archivedButtons = buttons(archivedCard).map((node) => textOf(node).trim())
  assert.ok(archivedButtons.includes('重新打开'), '归档列保留原有重新打开操作')
  toggle = archiveToggle(tree)
  assert.equal(textOf(toggle).trim(), '隐藏归档（1）')
  assert.equal(toggle.props['aria-expanded'], 'true')

  // 再点 → 收起，回到 4 列且归档卡消失
  toggle.props.onClick()
  tree = await platform.instance.run()
  assert.equal(nodesWithClass(tree, 'tb-board')[0].props['data-archive'], 'false')
  assert.equal(nodesWithClass(tree, 'tb-col').length, 4)
  assert.equal(cardByTitle(tree, '归档过期的旧任务'), null)
  assert.equal(textOf(archiveToggle(tree)).trim(), '显示归档（1）')

  // 右栏看板（wide）：同一个开关，默认 3 列 + 隐藏归档；点开后 4 列
  const rightSnapshot = makeSnapshot({
    tasks: [
      { id: 't-r-todo', title: '右栏待开始', status: 'todo', cwd: WS_A, updatedAt: minutesAgo(1) },
      { id: 't-r-arch', title: '右栏归档卡', status: 'archived', cwd: WS_A, updatedAt: minutesAgo(2) },
    ],
  })
  const right = createHarness({ snapshot: rightSnapshot })
  const rightRendered = await renderWide(right.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  let rightTree = await rightRendered.tree
  assert.equal(nodesWithClass(rightTree, 'tb-board')[0].props['data-archive'], 'false')
  assert.deepEqual(
    nodesWithClass(rightTree, 'tb-col').map((col) => col.props['data-status']),
    ['todo', 'doing', 'done'],
  )
  assert.equal(cardByTitle(rightTree, '右栏归档卡'), null, '右栏归档卡默认不渲染')
  const rightToggle = archiveToggle(rightTree)
  assert.equal(textOf(rightToggle).trim(), '显示归档（1）')
  rightToggle.props.onClick()
  rightTree = await rightRendered.instance.run()
  assert.deepEqual(
    nodesWithClass(rightTree, 'tb-col').map((col) => col.props['data-status']),
    ['todo', 'doing', 'done', 'archived'],
    '右栏 wide 展开后 4 列',
  )
  assert.ok(cardByTitle(rightTree, '右栏归档卡'), '右栏展开后归档卡渲染')
})

test('v0.5.4 右栏看板：提问卡 + 阻塞卡进「待处理」列，阻塞卡不再混在「进行中」', async () => {
  const blockedError = 'worker 结束（error）：合入冲突\n冲突文件：lib/a.js'
  const snapshot = makeSnapshot({
    tasks: [
      needsTask({ id: 't-r-q', title: '右栏提问卡' }),
      {
        id: 't-r-block',
        title: '右栏阻塞卡',
        status: 'doing',
        cwd: WS_A,
        lastError: blockedError,
        updatedAt: minutesAgo(1),
      },
      { id: 't-r-doing', title: '右栏正常进行中', status: 'doing', cwd: WS_A, updatedAt: minutesAgo(2) },
    ],
  })
  const harness = createHarness({ snapshot, sessionCwd: WS_A })
  const { tree } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  const lanes = nodesWithClass(tree, 'tb-col')
  assert.deepEqual(
    lanes.map((lane) => lane.props['data-status']),
    ['needsUser', 'todo', 'doing', 'done'],
    '待处理 lane 在最前，归档 lane 默认隐藏',
  )
  const needsLane = lanes[0]
  assert.equal(needsLane.props['data-compact'], 'true', '窄布局里「待处理」也是 compact lane')
  assert.ok(textOf(needsLane).includes('待处理'))
  const questionCard = nodesWithClass(needsLane, 'tb-needs-card')[0]
  assert.ok(questionCard, '提问卡在「待处理」列')
  assert.ok(textOf(questionCard).includes('右栏提问卡'))
  const blockedCard = nodesWithClass(needsLane, 'tb-card').find(
    (card) => card.props['data-attention'] === 'blocked',
  )
  assert.ok(blockedCard, '阻塞卡在「待处理」列')
  assert.ok(textOf(blockedCard).includes('右栏阻塞卡'))
  assert.equal(
    nodesWithClass(blockedCard, 'tb-card-attn-text')[0].props.title,
    blockedError,
    '阻塞卡摘要的 title 兜完整异常',
  )

  const doingLane = lanes.find((lane) => lane.props['data-status'] === 'doing')
  assert.ok(!textOf(doingLane).includes('右栏阻塞卡'), '阻塞卡不得重复出现在「进行中」lane')
  assert.ok(textOf(doingLane).includes('右栏正常进行中'), '正常 doing 卡照旧')
  const todoLane = lanes.find((lane) => lane.props['data-status'] === 'todo')
  assert.ok(!textOf(todoLane).includes('右栏提问卡'), '提问卡不得重复出现在「待开始」lane')

  // 右栏 wide 布局同样有「待处理」列
  const wide = await renderWide(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  const wideCols = nodesWithClass(wide.tree, 'tb-col')
  assert.equal(wideCols[0].props['data-status'], 'needsUser')
  assert.equal(nodesWithClass(wide.tree, 'tb-board')[0].props['data-needs'], 'true')
  assert.ok(!textOf(wideCols.find((col) => col.props['data-status'] === 'doing')).includes('右栏阻塞卡'))
})

test('v0.5.4 右栏看板：没有待处理卡时退回普通列（不残留空「待处理」列）', async () => {
  const snapshot = makeSnapshot({
    tasks: [
      { id: 't-c-todo', title: '只有普通待开始', status: 'todo', cwd: WS_A, updatedAt: minutesAgo(1) },
      { id: 't-c-done', title: '只有普通已完成', status: 'done', cwd: WS_A, updatedAt: minutesAgo(2) },
    ],
  })
  const harness = createHarness({ snapshot, sessionCwd: WS_A })
  const { tree } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  const lanes = nodesWithClass(tree, 'tb-col')
  assert.deepEqual(
    lanes.map((lane) => lane.props['data-status']),
    ['todo', 'doing', 'done'],
  )
  assert.equal(lanes[0].props['data-compact'], 'true', '待开始仍是第一条 lane')
  assert.equal(nodesWithClass(tree, 'tb-needs-card').length, 0)
  assert.equal(nodesWithClass(tree, 'tb-needs').length, 0, '没有残留的顶部固定条')
})

test('v0.5.4 归档列网格 + 文案：隐藏归档按可见列数收缩，中英开关文案齐备', () => {
  const helpers = createHarness({ snapshot: makeSnapshot() }).exported.__test
  // 隐藏归档：3 列；待处理 + 隐藏归档：4 列（都不留空列）
  assert.match(clientSource, /\.tb-board\[data-archive=false\]\{grid-template-columns:repeat\(3,minmax\(0,1fr\)\)\}/)
  assert.match(
    clientSource,
    /\.tb-board\[data-needs=true\]\[data-archive=false\]\{grid-template-columns:repeat\(4,minmax\(0,1fr\)\)\}/,
  )
  // 平台看板窄屏仍按 2 / 1 列响应式（新加的两个属性组合也要被覆盖）
  assert.match(
    clientSource,
    /@media \(max-width:1180px\)\{\.tb-platform \.tb-board[^}]*\[data-archive=false\][^}]*repeat\(2,minmax\(0,1fr\)\)/,
  )
  assert.match(
    clientSource,
    /@media \(max-width:620px\)\{\.tb-platform \.tb-board[^}]*\[data-archive=false\][^}]*grid-template-columns:minmax\(0,1fr\)/,
  )
  // 右栏 medium（560–900px）两列布局不能被「待处理 + 隐藏归档」的 4 列规则顶掉
  assert.match(
    clientSource,
    /\.tb-page\[data-layout=medium\] \.tb-board\[data-needs=true\]\[data-archive=false\]\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)\}/,
  )
  // 顶部固定条（v0.2.2 - v0.5.3）彻底删掉：组件 / 样式 / bind 字段都不该再出现
  assert.ok(!clientSource.includes('function NeedsBanner'), 'NeedsBanner 组件已删')
  assert.ok(!clientSource.includes("className: 'tb-needs-item'"), '顶部条样式类已删')
  assert.equal(clientSource.split('boardBindRef.current.needsUserTasks').length - 1, 0)

  // i18n：中英双份，带条数占位符
  for (const dict of [helpers.DICT_ZH, helpers.DICT_EN]) {
    assert.equal(typeof dict['archive.show'], 'string')
    assert.equal(typeof dict['archive.hide'], 'string')
    assert.ok(dict['archive.show'].includes('{n}'), '开关文案带归档条数')
    assert.ok(dict['archive.hide'].includes('{n}'))
  }
  assert.equal(helpers.interpolate(helpers.DICT_ZH['archive.show'], { n: 3 }), '显示归档（3）')
  assert.equal(helpers.interpolate(helpers.DICT_EN['archive.show'], { n: 3 }), 'Show archived (3)')
})

test('待你处理：点条目打开详情，选选项 + 回复并继续 调用 answer-task 并关闭浮层', async () => {
  const snapshot = makeSnapshot({ tasks: [needsTask()] })
  const calls = []
  const answered = Object.assign({}, snapshot.tasks[0], { needsUser: false, question: '', questionOptions: [] })
  const harness = createHarness({
    snapshot,
    rpc: needsRpc(snapshot, { ok: true, value: { task: answered, sessionId: 'session-lead' } }, calls),
  })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  let next = await openNeedsDetail(instance, tree)
  assert.ok(detailMask(next), '点条目必须打开详情浮层')
  const needsBox = nodesWithClass(next, 'tb-detail-needs')[0]
  assert.ok(needsBox, 'flagged 任务详情必须有「需要你处理」区')
  assert.ok(textOf(needsBox).includes('需要你处理'))
  assert.ok(textOf(needsBox).includes('方案 A 还是方案 B？'))

  // 选项按钮把答案填进输入框（不直接提交）
  const optionButton = buttons(needsBox).find((node) => textOf(node).trim() === '方案 B')
  assert.ok(optionButton, 'questionOptions 必须渲染成可点按钮')
  optionButton.props.onClick()
  next = await instance.run()
  let textarea = answerTextarea(next)
  assert.ok(textarea, '回答输入框必须渲染')
  assert.equal(textarea.props.value, '方案 B')

  // 自由编辑同样生效
  textarea.props.onChange({ target: { value: '方案 B（补充说明）' } })
  next = await instance.run()
  textarea = answerTextarea(next)
  assert.equal(textarea.props.value, '方案 B（补充说明）')

  const submit = answerSubmitButton(next)
  assert.ok(submit, '回复并继续按钮必须渲染')
  assert.equal(submit.props.disabled, false, '有草稿时可提交')
  submit.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  next = await instance.run()

  const answerCalls = calls.filter((call) => call.endpoint === 'answer-task')
  assert.equal(answerCalls.length, 1)
  // 注意：payload 是 vm 沙箱里的对象，deepEqual 会因跨 realm 原型不同而失败，逐字段断言。
  assert.equal(answerCalls[0].payload.id, 't-needs-1')
  assert.equal(answerCalls[0].payload.answer, '方案 B（补充说明）')
  assert.equal(detailMask(next), null, '回答成功后关闭浮层')
  assert.ok(includesText(next, '已回复，任务继续处理'))
})

test('待你处理：回答失败时保留浮层与输入并显示错误', async () => {
  const snapshot = makeSnapshot({ tasks: [needsTask()] })
  const calls = []
  const harness = createHarness({
    snapshot,
    rpc: needsRpc(
      snapshot,
      { ok: false, error: { code: 'conflict', message: '找不到可以接收回复的会话：session-lead 不在线' } },
      calls,
    ),
  })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  let next = await openNeedsDetail(instance, tree)
  const textarea = answerTextarea(next)
  textarea.props.onChange({ target: { value: '自定义回答' } })
  next = await instance.run()

  answerSubmitButton(next).props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  next = await instance.run()

  assert.ok(detailMask(next), '失败时不得关闭浮层')
  assert.equal(answerTextarea(next).props.value, '自定义回答', '失败时不丢用户输入')
  const error = nodesWithClass(next, 'tb-needs-error')[0]
  assert.ok(error, '失败时显示行内错误')
  assert.ok(textOf(error).includes('回复发送失败'))
  assert.ok(textOf(error).includes('找不到可以接收回复的会话'))
  assert.equal(calls.filter((call) => call.endpoint === 'answer-task').length, 1)
})

test('待你处理：空回答禁用提交，超长回答内联报错且不发请求', async () => {
  const snapshot = makeSnapshot({ tasks: [needsTask()] })
  const calls = []
  const harness = createHarness({
    snapshot,
    rpc: needsRpc(snapshot, { ok: true, value: { task: snapshot.tasks[0] } }, calls),
  })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  let next = await openNeedsDetail(instance, tree)
  assert.equal(answerSubmitButton(next).props.disabled, true, '空回答时按钮禁用')

  answerTextarea(next).props.onChange({ target: { value: 'x'.repeat(1001) } })
  next = await instance.run()
  const submit = answerSubmitButton(next)
  assert.equal(submit.props.disabled, false, '超长文本仍可点（点后给内联提示）')
  submit.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  next = await instance.run()
  assert.equal(calls.filter((call) => call.endpoint === 'answer-task').length, 0)
  const error = nodesWithClass(next, 'tb-needs-error')[0]
  assert.ok(error)
  assert.ok(textOf(error).includes('回答不能超过 1000 字'))
})

test('待你处理：详情显示最近回答留档', async () => {
  const snapshot = makeSnapshot({ tasks: [needsTask({ lastAnswer: '上次答的是方案 A' })] })
  const harness = createHarness({ snapshot, sessionCwd: WS_A })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  const next = await openNeedsDetail(instance, tree)
  const box = detailBox(next)
  assert.ok(textOf(box).includes('最近回答'))
  assert.ok(textOf(box).includes('上次答的是方案 A'))
})

test('待你处理：header 按钮与左栏图标增加独立红色角标，todo/doing 角标不重复计数', async () => {
  const snapshot = makeSnapshot({
    tasks: [
      needsTask(),
      { id: 't-plain-1', title: '普通待开始', status: 'todo', cwd: WS_A, updatedAt: minutesAgo(5) },
      { id: 't-doing-1', title: '普通进行中', status: 'doing', cwd: WS_A, updatedAt: minutesAgo(6) },
    ],
  })
  const harness = createHarness({ snapshot, sessionCwd: WS_A })
  const header = (
    await renderComponent(harness.componentOf('conversation.session.header.actions'), { sessionId: SESSION_A })
  ).tree
  const needsBadge = nodesWithClass(header, 'tb-badge-needs')
  assert.equal(needsBadge.length, 1, 'header 必须渲染独立的待你处理角标')
  assert.equal(textOf(needsBadge[0]), '1')
  const todoBadge = nodesWithClass(header, 'tb-badge').filter((node) => !hasClass(node, 'tb-badge-needs'))
  assert.equal(todoBadge.length, 1)
  assert.equal(textOf(todoBadge[0]), '1', 'todo 角标不含 flagged（只剩普通待开始）')
  assert.ok(String(header.props.title).includes('1 条待你处理'))

  const iconHarness = createHarness({ snapshot })
  const icon = (await renderComponent(iconHarness.componentOf('sidebar.panellist'), { size: 18 })).tree
  const iconNeeds = nodesWithClass(icon, 'tb-badge-needs')
  assert.equal(iconNeeds.length, 1, '左栏图标必须渲染独立待你处理角标')
  assert.equal(textOf(iconNeeds[0]), '1')
  const iconOpen = nodesWithClass(icon, 'tb-badge').filter((node) => !hasClass(node, 'tb-badge-needs'))
  assert.equal(textOf(iconOpen[0]), '2', 'todo+doing 角标不含 flagged')
})

test('待你处理：回答成功后（needsUser=false）详情仍显示最近回答', async () => {
  const snapshot = makeSnapshot({
    tasks: [
      needsTask({
        status: 'done',
        needsUser: false,
        question: '',
        questionOptions: [],
        lastAnswer: '上次答的是方案 A',
        answeredAt: minutesAgo(1),
      }),
    ],
  })
  const harness = createHarness({ snapshot, sessionCwd: WS_A })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  const next = await openDetailByTitle(instance, tree, '需要你选方案')
  const box = detailBox(next)
  assert.ok(box, '详情浮层必须打开')
  assert.equal(nodesWithClass(box, 'tb-detail-needs').length, 0, '回答后不再显示回答区')
  assert.ok(textOf(box).includes('最近回答'), '最近回答必须移到 flagged 分支外')
  assert.ok(textOf(box).includes('上次答的是方案 A'))
})

test('待你处理：header 角标与右栏看板同一过滤（本会话创建的无 cwd 任务也计数）', async () => {
  const snapshot = makeSnapshot({
    tasks: [
      needsTask({ id: 't-needs-nocwd', cwd: null, sessionId: SESSION_A }),
      { id: 't-other-workspace', title: '别的工作区待办', status: 'todo', cwd: WS_B, sessionId: 'other-session' },
    ],
  })
  const harness = createHarness({ snapshot, sessionCwd: WS_A })
  const header = (
    await renderComponent(harness.componentOf('conversation.session.header.actions'), { sessionId: SESSION_A })
  ).tree
  const needsBadge = nodesWithClass(header, 'tb-badge-needs')
  assert.equal(needsBadge.length, 1)
  assert.equal(textOf(needsBadge[0]), '1', '无 cwd 但创建于本会话的 flagged 任务必须计数（与 banner 一致）')
  const todoBadge = nodesWithClass(header, 'tb-badge').filter((node) => !hasClass(node, 'tb-badge-needs'))
  assert.equal(todoBadge.length, 0, '别的工作区的 todo 不计入本会话 header 角标')
})

test('全部派发：待开始列有多条任务时依次派发全部 todo 任务；右栏仅含 needsUser 任务时组长条仍显示该工作区', async () => {
  // 1) 平台看板：待开始列有 t-1 和 t-2 两条任务，点击「全部派发」依次调用两次 dispatch-now
  const dispatchedIds = []
  const snapshot = makeSnapshot()
  const harness = createHarness({
    snapshot,
    rpc: (_channel, endpoint, payload) => {
      if (endpoint === 'dispatch-now') {
        dispatchedIds.push(payload.id)
        return Promise.resolve({ ok: true, value: { dispatched: true, sessionId: SESSION_A } })
      }
      return Promise.resolve({ ok: true, value: snapshot })
    },
  })
  const PlatformBoard = harness.componentOf('main')
  const { tree } = await renderComponent(PlatformBoard, {})
  const dispatchAllBtn = buttons(tree).find((node) => textOf(node).trim() === '全部派发')
  assert.ok(dispatchAllBtn, '待开始列非空时必须渲染「全部派发」按钮')
  dispatchAllBtn.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(dispatchedIds, ['t-1', 't-2'], '点击「全部派发」应依次派发列中所有 todo 任务')

  // 2) 右栏看板：工作区 A 只有一条 needsUser=true 的任务时，组长条仍能识别工作区 A 并提供「创建组长」
  const onlyNeedsSnapshot = makeSnapshot({
    tasks: [needsTask({ id: 't-only-needs', cwd: WS_A })],
    leads: { main: null, workspaces: [] },
  })
  const rightHarness = createHarness({ snapshot: onlyNeedsSnapshot, sessionCwd: WS_A })
  const rightRendered = await renderNarrow(rightHarness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  assert.ok(buttonTexts(rightRendered.tree).includes('创建组长'), '仅含待你处理任务的工作区仍应显示组长条操作')
})

test('v0.3.5 父子卡联动：子卡带 data-subtask=true，父卡详情展示子任务进度并支持父子双向点击跳转', async () => {
  const snapshot = makeSnapshot({
    tasks: [
      {
        id: 't-10',
        title: '重构任务看板拆分逻辑',
        status: 'doing',
        cwd: WS_A,
        updatedAt: minutesAgo(2),
      },
      {
        id: 't-11',
        title: 't-10 切片 A · Host 协议',
        status: 'done',
        parentTaskId: 't-10',
        cwd: WS_A,
        result: 'Host 已完成',
        updatedAt: minutesAgo(1),
      },
      {
        id: 't-12',
        title: 't-10 切片 B · Client 视图',
        status: 'doing',
        parentTaskId: 't-10',
        cwd: WS_A,
        updatedAt: minutesAgo(1),
      },
    ],
  })
  const harness = createHarness({ snapshot, sessionCwd: WS_A })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  // 1) 卡片层：子卡带 data-subtask="true"，顶层父卡不带，且保持标题 + 操作行两段结构不变
  const cards = nodesWithClass(tree, 'tb-card')
  assert.equal(cards.length, 3)
  const subCards = cards.filter((card) => card.props['data-subtask'] === 'true')
  assert.equal(subCards.length, 2, '两条切片子卡必须带 data-subtask=true')

  // 2) 打开父卡详情：显示「拆分子任务（1/2 已完成）」及子任务条目，点击子任务条目跳到子卡详情
  let next = await openDetailByTitle(instance, tree, '重构任务看板拆分逻辑')
  let box = detailBox(next)
  assert.ok(textOf(box).includes('拆分子任务（1/2 已完成）'), '父卡详情应显示子任务完成进度')
  const subItemBtn = nodesWithClass(box, 'tb-subtask-item')[0]
  assert.ok(subItemBtn, '父卡详情应列出可点击的子任务按钮')
  subItemBtn.props.onClick()
  next = await instance.run()
  box = detailBox(next)
  assert.ok(textOf(box).includes('t-10 切片 A · Host 协议'), '点击子任务条目应切换到该子卡详情')

  // 3) 在子卡详情点击头部的「↳ 父任务 t-10」徽标按钮，跳回父卡详情
  const parentChipBtn = nodesWithClass(box, 'tb-detail-parent')[0]
  assert.ok(parentChipBtn, '子卡详情头部应渲染可点击的父任务跳转徽标')
  parentChipBtn.props.onClick()
  next = await instance.run()
  box = detailBox(next)
  assert.ok(textOf(box).includes('拆分子任务（1/2 已完成）'), '点击父任务徽标应跳回父卡详情')
})

test('v0.3.6 设置按钮与面板：点击「设置」展开归档保留分钟数配置，支持快捷预设与自定义分钟保存', async () => {
  const snapshot = makeSnapshot()
  const harness = createHarness({ snapshot, sessionCwd: WS_A })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  // 默认收起设置面板
  assert.equal(nodesWithClass(tree, 'tb-settings').length, 0, '初始渲染不展开设置面板')
  const settingsBtn = buttons(tree).find((node) => textOf(node).trim() === '设置')
  assert.ok(settingsBtn, '顶部栏必须渲染「设置」按钮')

  // 点击「设置」展开面板
  settingsBtn.props.onClick()
  let next = await instance.run()
  const panel = nodesWithClass(next, 'tb-settings')[0]
  assert.ok(panel, '点击设置按钮后应进入 .tb-settings 独立设置页')
  assert.ok(textOf(panel).includes('归档自动清理'))
  assert.ok(textOf(panel).includes('当前：30 分钟后自动删除'))

  // 1) 点击快捷预设「60 分钟」直接发送 set-config { archiveRetentionMinutes: 60 }
  const preset60 = buttons(panel).find((node) => textOf(node).trim() === '60 分钟')
  assert.ok(preset60, '设置面板应提供 60 分钟快捷预设按钮')
  preset60.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  const setConfigCalls = harness.rpcCalls.filter((call) => call.endpoint === 'set-config')
  assert.equal(setConfigCalls.length, 1)
  assert.deepEqual(Object.assign({}, setConfigCalls[0].payload), { archiveRetentionMinutes: 60 })

  // 2) 自定义输入分钟数（例如 45）并点「保存设置」
  next = await instance.run()
  const customInput = nodesWithClass(next, 'tb-settings-input')[0]
  assert.ok(customInput, '设置面板应提供自定义分钟数输入框')
  customInput.props.onChange({ target: { value: '45' } })
  next = await instance.run()
  const saveBtn = buttons(nodesWithClass(next, 'tb-settings')[0]).find((node) => textOf(node).trim() === '保存设置')
  assert.ok(saveBtn)
  saveBtn.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  const allConfigCalls = harness.rpcCalls.filter((call) => call.endpoint === 'set-config')
  assert.equal(allConfigCalls.length, 2)
  assert.deepEqual(Object.assign({}, allConfigCalls[1].payload), { archiveRetentionMinutes: 45 })
})

test('v0.4.0 前置依赖 UI：详情浮层展示前置依赖进度并支持点击跳转前置任务', async () => {
  const snapshot = makeSnapshot()
  snapshot.tasks[3].dependsOn = ['t-1']
  const harness = createHarness({ snapshot, sessionCwd: WS_A })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  // 点开带 dependsOn=['t-1'] 的 t-2 详情，渲染「前置依赖（0/1 已满足）」，点击条目跳到 t-1 详情
  const card2Title = nodesWithClass(tree, 'tb-card-titlebtn').find((n) => textOf(n).includes('打通宿主 RPC'))
  assert.ok(card2Title)
  card2Title.props.onClick()
  let next = await instance.run()
  let box = detailBox(next)
  assert.ok(textOf(box).includes('前置依赖（0/1 已满足）'))
  const depSection = nodesWithClass(box, 'tb-detail-depends')[0]
  assert.ok(depSection)
  const depJumpBtn = buttons(depSection)[0]
  depJumpBtn.props.onClick()
  next = await instance.run()
  box = detailBox(next)
  assert.ok(textOf(box).includes('梳理看板数据模型'), '点击前置依赖条目应跳转到该前置任务的详情')
})

test('v0.5.0/v0.12.0 Git Worktree UI：三档隔离策略与合入方式下拉、卡片未合入徽标、详情一键合入/丢弃按钮', async () => {
  const snapshot = makeSnapshot()
  snapshot.tasks[3].worktreePath = 'C:\\dsh\\storages\\dsh-taskboard\\worktrees\\repo\\t-4'
  snapshot.tasks[3].worktreeBranch = 'taskboard/t-4'
  const harness = createHarness({ snapshot, sessionCwd: WS_A })
  const { tree, instance } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  // 卡片挂「未合入」提示条（正常卡片不渲染）
  assert.equal(nodesWithClass(tree, 'tb-card-wt').length, 1)
  assert.ok(textOf(nodesWithClass(tree, 'tb-card-wt')[0]).includes('未合入'))

  // 1) 打开「设置」面板，切换隔离策略 → off，切换合入方式 → commit
  const settingsBtn = buttons(tree).find((node) => textOf(node).trim() === '设置')
  assert.ok(settingsBtn)
  settingsBtn.props.onClick()
  let next = await instance.run()
  const panel = nodesWithClass(next, 'tb-settings')[0]
  assert.ok(panel)
  const isoSelect = collect(panel).find((n) => n.type === 'select' && n.props['aria-label'] === 'Git Worktree 隔离策略')
  assert.ok(isoSelect)
  isoSelect.props.onChange({ target: { value: 'off' } })
  await settle()
  const cfgCall = harness.rpcCalls.find(
    (call) => call.endpoint === 'set-config' && call.payload.worktreeIsolationMode === 'off',
  )
  assert.ok(cfgCall)
  assert.equal(cfgCall.payload.worktreeIsolation, false)

  const mergeSelect = collect(panel).find((n) => n.type === 'select' && n.props['aria-label'] === '工作树合入方式')
  assert.ok(mergeSelect)
  mergeSelect.props.onChange({ target: { value: 'commit' } })
  await settle()
  assert.ok(harness.rpcCalls.some((call) => call.endpoint === 'set-config' && call.payload.worktreeMergeMode === 'commit'))

  // 2) 返回看板后打开带 worktreePath 的任务详情 → 基本信息展示隔离工作树 + 合入/丢弃按钮
  buttons(next).find((node) => textOf(node).trim() === '← 返回看板').props.onClick()
  next = await instance.run()
  next = await openDetailByTitle(instance, next, '打通宿主 RPC')
  const box = detailBox(next)
  assert.ok(textOf(box).includes('隔离工作树'))
  assert.ok(textOf(box).includes('taskboard/t-4'))
  const mergeBtn = buttons(box).find((node) => textOf(node).trim() === '合入主工作区')
  const discardBtn = buttons(box).find((node) => textOf(node).trim() === '丢弃工作树')
  assert.ok(mergeBtn && discardBtn, '详情浮层提供一键合入与丢弃工作树按钮')
  mergeBtn.props.onClick()
  await settle()
  assert.ok(
    harness.rpcCalls.some(
      (call) => call.endpoint === 'merge-worktree' && call.payload.id === 't-4' && call.payload.discardOnly === false,
    ),
  )
})


/* ══════════════════════════════════════════════════════════════
 * 用例：v0.5.2 异常可见化（卡片小红点 + 详情「最近异常」）
 * ══════════════════════════════════════════════════════════════ */

test('v0.5.2 异常可见化：lastError 非空时卡片挂小红点标记、详情基本信息出现「最近异常」行', async () => {
  const snapshot = makeSnapshot({
    tasks: [
      {
        id: 't-err',
        title: '被中断的任务',
        // v0.5.3 起 doing + lastError 是「待处理」列的阻塞卡（多一行摘要），
        // 这条用例守的是 v0.5.2 的「普通列卡片只挂小红点、不展开异常」→ 用 done 卡。
        status: 'done',
        cwd: WS_A,
        lastError: 'worker 结束（aborted）：没有返回结论',
        updatedAt: minutesAgo(2),
      },
      { id: 't-ok', title: '正常任务', status: 'doing', cwd: WS_A, updatedAt: minutesAgo(3) },
    ],
  })
  const harness = createHarness({ snapshot })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  const errCard = cardByTitle(rendered.tree, '被中断的任务')
  const okCard = cardByTitle(rendered.tree, '正常任务')
  assert.ok(errCard && okCard, '两张卡片都要渲染')
  assert.equal(errCard.props['data-lasterror'], 'true', 'lastError 非空 → 卡片挂异常标记（小红点）')
  assert.equal(okCard.props['data-lasterror'], undefined, '没有 lastError 的卡片不挂标记')
  // 布局不变：卡片仍然是「标题 + 操作行」，异常全文只在详情浮层，不挤占卡片
  for (const card of [errCard, okCard]) assert.equal(card.children.length, 2, '卡片结构保持标题 + 操作行')
  assert.ok(!includesText(rendered.tree, '没有返回结论'), '异常全文不能出现在卡片上')

  // 小红点走纯 CSS ::after 绝对定位，不改卡片高度 / 布局
  assert.match(clientSource, /\.tb-card\[data-lasterror=true\]\{position:relative\}/)
  assert.match(clientSource, /\.tb-card\[data-lasterror=true\]::after\{content:"";/)

  const opened = await openDetailByTitle(rendered.instance, rendered.tree, '被中断的任务')
  const { dts, dds } = detailLabels(opened)
  assert.ok(dts.includes('最近异常'), '详情基本信息必须有「最近异常」行')
  assert.ok(dds.includes('worker 结束（aborted）：没有返回结论'), '详情展示完整异常原因')

  // 中英文案都在内置多语言表里
  assert.ok(clientSource.includes("'detail.lastError': '最近异常'"))
  assert.ok(clientSource.includes("'detail.lastError': 'Recent issue'"))
})
/* ══════════════════════════════════════════════════════════════
 * 用例：v0.5.7 卡片「执行中」转圈动画（snapshot.runningSessions）
 * ══════════════════════════════════════════════════════════════ */

/** 四条任务：worker 在跑 / worker 已停 / 没有 workerSessionId / 还没开始但挂着 worker 会话。 */
function runningSnapshot(overrides = {}) {
  return makeSnapshot(
    Object.assign(
      {
        runningSessions: ['worker-live'],
        tasks: [
          {
            id: 't-run',
            title: 'worker 正在跑的任务',
            status: 'doing',
            cwd: WS_A,
            workerSessionId: 'worker-live',
            updatedAt: minutesAgo(1),
          },
          {
            id: 't-idle',
            title: 'worker 已停的任务',
            status: 'doing',
            cwd: WS_A,
            workerSessionId: 'worker-idle',
            updatedAt: minutesAgo(2),
          },
          { id: 't-noworker', title: '没有 worker 会话的任务', status: 'doing', cwd: WS_A, updatedAt: minutesAgo(3) },
          {
            id: 't-todo-worker',
            title: '还没开始的任务',
            status: 'todo',
            cwd: WS_A,
            workerSessionId: 'worker-live',
            updatedAt: minutesAgo(4),
          },
        ],
      },
      overrides,
    ),
  )
}

test('v0.5.7 执行中动画：右栏看板只在「doing + worker 会话 running」的卡片标题前渲染 .tb-card-spinner', async () => {
  const harness = createHarness({ snapshot: runningSnapshot(), sessionCwd: WS_A })
  const { tree } = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  const spinners = nodesWithClass(tree, 'tb-card-spinner')
  assert.equal(spinners.length, 1, '只有真正在跑的那张卡带转圈动画')
  const runCard = cardByTitle(tree, 'worker 正在跑的任务')
  assert.ok(runCard, 'running worker 的卡片必须渲染')
  const spinner = nodesWithClass(runCard, 'tb-card-spinner')[0]
  assert.ok(spinner, 'running worker 的卡片标题前必须有 .tb-card-spinner')
  assert.equal(spinner.props.role, 'status')
  assert.equal(spinner.props['aria-label'], '执行中')

  // 动画挂在标题文字前，不改卡片结构：标题文本不变、卡片仍是「标题 + 操作行」
  const titleNode = runCard.children[0]
  assert.equal(textOf(titleNode), 'worker 正在跑的任务', '标题文本不受影响')
  assert.equal(runCard.children.length, 2, '加动画不改卡片结构 / 高度')
  assert.ok(hasClass(runCard.children[1], 'tb-card-actions'))
  assert.equal(titleNode.children.length, 2, 'spinner + 标题文字')

  // worker 空闲 / 没有 workerSessionId / 状态不是 doing → 完全不渲染（不占位）
  for (const title of ['worker 已停的任务', '没有 worker 会话的任务', '还没开始的任务']) {
    const card = cardByTitle(tree, title)
    assert.ok(card, 'card must render: ' + title)
    assert.equal(nodesWithClass(card, 'tb-card-spinner').length, 0, '不该有动画：' + title)
    assert.equal(card.children[0].children.length, 1, '不活跃时完全不渲染 spinner（不占位）: ' + title)
  }

  // CSS：11px 六角星（SVG）+ 1.1s 旋转 + prefers-reduced-motion 放慢
  assert.ok(
    clientSource.includes('.tb-card-spinner{display:inline-block;width:11px;height:11px;'),
    'spinner is an 11px inline-block star',
  )
  assert.ok(clientSource.includes("viewBox: '0 0 16 16'"), 'spinner is an svg six-point star')
  assert.ok(clientSource.includes('animation:tb-spin 1.1s linear infinite;transform-origin:50% 50%}'))
  assert.ok(clientSource.includes('color:currentColor;animation:tb-spin 1.1s linear infinite'), 'spinner inherits text color (currentColor)')
  assert.ok(clientSource.includes('@keyframes tb-spin{to{transform:rotate(360deg)}}'))
  assert.ok(clientSource.includes('@media (prefers-reduced-motion: reduce){.tb-card-spinner{animation-duration:3s}}'))
  // i18n 中英双份
  assert.ok(clientSource.includes("'card.running': '执行中'"))
  assert.ok(clientSource.includes("'card.running': 'Running'"))
})

test('v0.5.7 执行中动画：平台看板同样生效；runningSessions 为空 / 缺字段时不渲染', async () => {
  const harness = createHarness({ snapshot: runningSnapshot() })
  const { tree } = await renderComponent(harness.componentOf('main'), {})

  const spinners = nodesWithClass(tree, 'tb-card-spinner')
  assert.equal(spinners.length, 1, '平台看板同样只有正在跑的卡带动画')
  const runCard = cardByTitle(tree, 'worker 正在跑的任务')
  assert.ok(runCard)
  assert.equal(nodesWithClass(runCard, 'tb-card-spinner').length, 1, '平台看板与右栏看板同一口径')

  // runningSessions 为空数组 / 旧 Host 没有这个字段 → 一张卡都不带动画，任务照常渲染（不报错）
  for (const overrides of [{ runningSessions: [] }, { runningSessions: undefined }]) {
    const emptyHarness = createHarness({ snapshot: runningSnapshot(overrides) })
    const rendered = await renderComponent(emptyHarness.componentOf('main'), {})
    assert.equal(nodesWithClass(rendered.tree, 'tb-card-spinner').length, 0)
    assert.equal(nodesWithClass(rendered.tree, 'tb-card').length, 4, '任务照常渲染')
  }
})

test('v0.6.1 设置面板 MCP 接入配置：自动回填实时端口与路径，支持切换 HTTP JSON / Claude Code / stdio JSON 并提供一键复制', async () => {
  const mcpMeta = {
    endpointPath: '/taskboard/mcp',
    port: 3099,
    url: 'http://127.0.0.1:3099/taskboard/mcp',
    stdioBinPath: 'C:/Users/duan/.dsh/local-plugins/dsh-dispatch-board-0.6.1/bin/mcp-stdio.mjs',
  }
  const snap = runningSnapshot({ mcp: mcpMeta })
  const harness = createHarness({ snapshot: snap, sessionCwd: WS_A })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  // 点击顶部「设置」按钮展开面板
  const settingsBtn = buttons(rendered.tree).find((b) => textOf(b).trim() === '设置')
  assert.ok(settingsBtn, '顶部应有「设置」按钮')
  settingsBtn.props.onClick()
  let tree = await rendered.instance.run()

  // 默认选中 HTTP JSON，展示实时端口 URL
  assert.ok(includesText(tree, 'MCP 接入（外部大脑直连 Worker）'))
  assert.equal(textOf(nodesWithClass(tree, 'tb-mcp-url')[0]), mcpMeta.url)
  const httpCode = textOf(nodesWithClass(tree, 'tb-mcp-code')[0])
  assert.ok(httpCode.includes('"serverUrl": "http://127.0.0.1:3099/taskboard/mcp"'))
  assert.ok(buttons(tree).some((b) => textOf(b).trim() === '复制配置'))
  assert.ok(buttons(tree).some((b) => textOf(b).trim() === '复制地址'))

  // 切换到 Claude Code 命令
  const claudeTab = buttons(tree).find((b) => textOf(b).trim() === 'Claude Code 命令')
  assert.ok(claudeTab)
  claudeTab.props.onClick()
  tree = await rendered.instance.run()
  assert.equal(
    textOf(nodesWithClass(tree, 'tb-mcp-code')[0]),
    'claude mcp add --transport http dsh-taskboard http://127.0.0.1:3099/taskboard/mcp',
  )

  // 切换到 stdio 桥接 JSON
  const stdioTab = buttons(tree).find((b) => textOf(b).trim() === 'stdio 桥接 JSON')
  assert.ok(stdioTab)
  stdioTab.props.onClick()
  tree = await rendered.instance.run()
  const stdioCode = textOf(nodesWithClass(tree, 'tb-mcp-code')[0])
  assert.ok(stdioCode.includes(mcpMeta.stdioBinPath))
  assert.ok(stdioCode.includes(mcpMeta.url))

  // v0.13.2：提供「发给 Agent 一键配置」页签与主按钮「复制发给 Agent（MCP + 规范记忆）」
  assert.ok(buttons(tree).some((b) => textOf(b).trim() === '复制发给 Agent（MCP + 规范记忆）'))
  const promptTab = buttons(tree).find((b) => textOf(b).trim() === '发给 Agent 一键配置')
  assert.ok(promptTab, '应有「发给 Agent 一键配置」页签')
  promptTab.props.onClick()
  tree = await rendered.instance.run()
  const promptCode = textOf(nodesWithClass(tree, 'tb-mcp-code')[0])
  assert.ok(promptCode.includes('"serverUrl": "http://127.0.0.1:3099/taskboard/mcp"'))
  assert.ok(promptCode.includes('AGENTS.md'))
  assert.ok(promptCode.includes('dispatch_worker'))
  assert.ok(promptCode.includes('waitCommand'))
  assert.ok(promptCode.includes('不要在主会话直接阻塞调用 `wait_tasks`'))
})

test('v0.7.0 设置面板 Worker 模型切换与卡片重试警示条：展开加载模型目录、切换调 switch-worker-model、重试中卡片展示 .tb-card-retry', async () => {
  let currentSnap = runningSnapshot({
    retryingSessions: {
      'worker-live': { retry: 3, maxRetries: null, provider: 'bad', message: '503 service unavailable' },
    },
  })
  const harness = createHarness({
    sessionCwd: WS_A,
    rpc: (_ch, endpoint, payload) => {
      if (endpoint === 'session-info') return Promise.resolve({ ok: true, value: { sessionId: payload.sessionId, cwd: WS_A } })
      if (endpoint === 'list-models') {
        return Promise.resolve({
          ok: true,
          value: {
            groups: [
              {
                id: 'deepseek',
                name: 'DeepSeek',
                models: [
                  {
                    id: 'deepseek-chat',
                    name: 'DeepSeek Chat',
                    reasoning: {
                      defaultEffort: 'medium',
                      efforts: [
                        { id: 'low', name: '低' },
                        { id: 'medium', name: '中' },
                        { id: 'high', name: '高' },
                      ],
                    },
                  },
                ],
              },
              { id: 'ollama', name: 'Ollama', models: [{ id: 'qwen3:32b', name: 'Qwen3 32B' }] },
            ],
            current: currentSnap.config.workerModel || null,
          },
        })
      }
      if (endpoint === 'switch-worker-model') {
        currentSnap = runningSnapshot({
          config: {
            ...currentSnap.config,
            workerModel: payload.clear
              ? null
              : {
                  provider: payload.provider,
                  model: payload.model,
                  ...(payload.reasoningEffort ? { reasoningEffort: payload.reasoningEffort } : {}),
                },
          },
          retryingSessions: {},
        })
        return Promise.resolve({
          ok: true,
          value: {
            workerModel: currentSnap.config.workerModel,
            applied: 1,
            interrupted: 1,
            totalLive: 1,
            errors: [],
          },
        })
      }
      return Promise.resolve({ ok: true, value: currentSnap })
    },
  })

  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  // 1) 重试中的 doing 卡片应渲染 .tb-card-retry（「重试 ×3」）
  const runCard = cardByTitle(rendered.tree, 'worker 正在跑的任务')
  const retryBadge = nodesWithClass(runCard, 'tb-card-retry')[0]
  assert.ok(retryBadge, '处于重试退避的 doing 卡片应显示 .tb-card-retry')
  assert.ok(textOf(retryBadge).includes('重试 ×3'))
  assert.ok(textOf(retryBadge).includes('503 service unavailable'))

  // 2) 展开设置 → 自动调 list-models 并渲染 Worker 模型下拉框与 optgroup
  const settingsBtn = buttons(rendered.tree).find((b) => textOf(b).trim() === '设置')
  settingsBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  let tree = await rendered.instance.run()
  assert.ok(harness.rpcCalls.some((c) => c.endpoint === 'list-models'))

  const modelSelect = nodesWithClass(tree, 'tb-settings-model-select')[0]
  assert.ok(modelSelect, '设置面板应渲染 Worker 模型下拉框')
  assert.ok(includesText(modelSelect, '跟随组长 / 默认'))
  assert.ok(includesText(modelSelect, 'DeepSeek Chat'))

  // 3) 切换模型 → 调 switch-worker-model（interruptRunning=false），之后显示「立即中断在跑生效」按钮
  modelSelect.props.onChange({ target: { value: JSON.stringify(['deepseek', 'deepseek-chat']) } })
  await new Promise((r) => setTimeout(r, 10))
  tree = await rendered.instance.run()
  const switchCall = harness.rpcCalls.find((c) => c.endpoint === 'switch-worker-model')
  assert.ok(switchCall)
  assert.deepEqual({ ...switchCall.payload }, { provider: 'deepseek', model: 'deepseek-chat', interruptRunning: false })

  // 4) v0.7.1：选中支持思考强度的模型后，展示「思考强度」下拉框；切到「high」后同步带出 reasoningEffort
  const effortSelect = nodesWithClass(tree, 'tb-settings-effort-select')[0]
  assert.ok(effortSelect, '支持思考强度的模型应渲染「思考强度」下拉框')
  assert.ok(includesText(effortSelect, '默认（中）'))
  effortSelect.props.onChange({ target: { value: 'high' } })
  await new Promise((r) => setTimeout(r, 10))
  tree = await rendered.instance.run()
  const effortCalls = harness.rpcCalls.filter((c) => c.endpoint === 'switch-worker-model')
  assert.deepEqual(
    { ...effortCalls[effortCalls.length - 1].payload },
    { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high', interruptRunning: false },
  )

  const forceBtn = buttons(tree).find((b) => textOf(b).trim() === '立即中断在跑生效')
  assert.ok(forceBtn, '选定 Worker 模型后应展示「立即中断在跑生效」按钮')
  forceBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  await rendered.instance.run()
  const forcedCalls = harness.rpcCalls.filter((c) => c.endpoint === 'switch-worker-model')
  assert.deepEqual(
    { ...forcedCalls[forcedCalls.length - 1].payload },
    { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high', interruptRunning: true },
  )
})

test('v0.7.2 操作反馈悬浮 Toast：以 .tb-toast-wrap > .tb-toast 顶部弹出，并在定时结束后自动消失', async () => {
  const snap = runningSnapshot({
    tasks: [
      { id: 't-done-1', title: '完成任务 1', status: 'done', cwd: WS_A, updatedAt: minutesAgo(1) },
      { id: 't-done-2', title: '完成任务 2', status: 'done', cwd: WS_A, updatedAt: minutesAgo(2) },
    ],
  })
  const harness = createHarness({
    sessionCwd: WS_A,
    rpc: (_ch, endpoint, payload) => {
      if (endpoint === 'session-info') return Promise.resolve({ ok: true, value: { sessionId: payload.sessionId, cwd: WS_A } })
      if (endpoint === 'archive-done') return Promise.resolve({ ok: true, value: { archived: 2 } })
      return Promise.resolve({ ok: true, value: snap })
    },
  })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })

  const archiveAllBtn = buttons(rendered.tree).find((b) => textOf(b).trim() === '全部归档')
  assert.ok(archiveAllBtn, '已完成列应有「全部归档」按钮')
  archiveAllBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  let tree = await rendered.instance.run()

  // 渲染为悬浮 Toast（外层 .tb-toast-wrap + 内层 .tb-banner.tb-toast）
  const wrap = nodesWithClass(tree, 'tb-toast-wrap')[0]
  assert.ok(wrap, '操作反馈应包裹在 .tb-toast-wrap 中悬浮弹出')
  const toast = nodesWithClass(wrap, 'tb-toast')[0]
  assert.ok(toast && hasClass(toast, 'tb-banner'), 'Toast 同时带 .tb-banner 与 .tb-toast')
  assert.ok(includesText(toast, '已归档 2 个任务'))

  // 已挂 2800ms 自动消失定时器；触发后 Toast 自动清空
  const activeTimer = harness.scheduledTimeouts.find((t) => !t.cleared && t.ms === 2800)
  assert.ok(activeTimer, 'ok 提示应设置 2800ms 自动消失定时器')
  activeTimer.fn()
  tree = await rendered.instance.run()
  assert.equal(nodesWithClass(tree, 'tb-toast-wrap').length, 0, '定时到期后 Toast 自动消失')

  assert.ok(clientSource.includes('.tb-toast-wrap{position:sticky;'))
  assert.ok(clientSource.includes('@keyframes tb-toast-in{'))
})

test('v0.8.0 独立「设置」页与独立「定时 SOP」页：切页时不再挤下看板列，支持新建/立即执行/暂停/删除定时 SOP', async () => {
  const schedules = []
  let nextSched = 1
  const buildSnap = () =>
    runningSnapshot({
      schedules: schedules.map((s) => ({ ...s })),
    })
  const harness = createHarness({
    sessionCwd: WS_A,
    rpc: (_ch, endpoint, payload) => {
      if (endpoint === 'session-info') return Promise.resolve({ ok: true, value: { sessionId: payload.sessionId, cwd: WS_A } })
      if (endpoint === 'list-models') return Promise.resolve({ ok: true, value: { groups: [], current: null } })
      if (endpoint === 'add-schedule') {
        const item = {
          id: 's-' + String(nextSched++),
          title: payload.title,
          note: payload.note || '',
          cwd: payload.cwd || WS_A,
          kind: payload.kind || 'interval',
          intervalMinutes: payload.intervalMinutes || 30,
          dailyTime: payload.dailyTime || '09:00',
          executionMode: payload.executionMode || 'lead',
          enabled: true,
          skipIfActive: payload.skipIfActive !== false,
          lastRunAt: null,
          nextRunAt: new Date(Date.now() + 30 * 60000).toISOString(),
          lastTaskId: null,
          lastSkipReason: '',
          runCount: 0,
        }
        schedules.push(item)
        return Promise.resolve({ ok: true, value: { schedule: item } })
      }
      if (endpoint === 'update-schedule') {
        const hit = schedules.find((s) => s.id === payload.id)
        if (hit && payload.enabled !== undefined) hit.enabled = payload.enabled
        return Promise.resolve({ ok: true, value: { schedule: hit } })
      }
      if (endpoint === 'run-schedule') {
        const hit = schedules.find((s) => s.id === payload.id)
        if (hit) {
          hit.runCount += 1
          hit.lastTaskId = 't-99'
        }
        return Promise.resolve({ ok: true, value: { schedule: hit, task: { id: 't-99' }, skipped: false } })
      }
      if (endpoint === 'delete-schedule') {
        const idx = schedules.findIndex((s) => s.id === payload.id)
        if (idx >= 0) schedules.splice(idx, 1)
        return Promise.resolve({ ok: true, value: { deleted: { id: payload.id } } })
      }
      return Promise.resolve({ ok: true, value: buildSnap() })
    },
  })

  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  assert.equal(nodesWithClass(rendered.tree, 'tb-composer').length, 1, '默认在看板视图展示输入框')

  // 1) 点击「设置」进入独立设置页：输入框与任务列不再同时渲染（绝不把看板挤下去）
  buttons(rendered.tree).find((b) => textOf(b).trim() === '设置').props.onClick()
  let tree = await rendered.instance.run()
  assert.equal(nodesWithClass(tree, 'tb-settings').length, 1)
  assert.equal(nodesWithClass(tree, 'tb-composer').length, 0, '进入独立设置页后不渲染看板输入框')
  assert.equal(nodesWithClass(tree, 'tb-lanes').length, 0, '进入独立设置页后不渲染看板任务列')
  assert.equal(nodesWithClass(tree, 'tb-settings-card').length, 3, '设置页拆为三大独立卡片')

  // 点击「← 返回看板」回到看板视图
  buttons(tree).find((b) => textOf(b).trim() === '← 返回看板').props.onClick()
  tree = await rendered.instance.run()
  assert.equal(nodesWithClass(tree, 'tb-settings').length, 0)
  assert.equal(nodesWithClass(tree, 'tb-composer').length, 1)

  // 2) 点击「SOP / 定时」进入独立双页签页（默认 SOP 流程库，可切到定时任务）并新建一条每 30 分钟定时任务
  buttons(tree).find((b) => textOf(b).trim() === 'SOP / 定时').props.onClick()
  tree = await rendered.instance.run()
  assert.equal(nodesWithClass(tree, 'tb-schedules').length, 1)
  assert.equal(nodesWithClass(tree, 'tb-composer').length, 0, '进入 SOP/定时页后不渲染看板输入框')
  assert.ok(buttons(tree).find((b) => textOf(b).includes('SOP 流程库')), '顶部提供 SOP 流程库页签')
  buttons(tree).find((b) => textOf(b).includes('定时任务')).props.onClick()
  tree = await rendered.instance.run()

  buttons(tree).find((b) => textOf(b).trim() === '+ 新建定时任务').props.onClick()
  tree = await rendered.instance.run()
  const titleInput = collect(tree).find((n) => n.type === 'input' && String(n.props.placeholder || '').includes('SOP 名称'))
  assert.ok(titleInput)
  titleInput.props.onChange({ target: { value: '每 30 分钟巡检 SOP' } })
  const noteArea = collect(tree).find((n) => n.type === 'textarea')
  noteArea.props.onChange({ target: { value: '检查接口健康并汇报' } })
  tree = await rendered.instance.run()
  buttons(tree).find((b) => textOf(b).trim() === '保存定时任务').props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  tree = await rendered.instance.run()

  assert.ok(harness.rpcCalls.some((c) => c.endpoint === 'add-schedule' && c.payload.title === '每 30 分钟巡检 SOP'))
  assert.equal(nodesWithClass(tree, 'tb-schedule-card').length, 1)
  assert.ok(includesText(tree, '每 30 分钟'))

  // 立即执行、暂停、删除全流程
  buttons(tree).find((b) => textOf(b).trim() === '立即执行').props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  tree = await rendered.instance.run()
  assert.ok(harness.rpcCalls.some((c) => c.endpoint === 'run-schedule' && c.payload.id === 's-1'))
  assert.ok(includesText(tree, '最近任务 t-99'))

  buttons(tree).find((b) => textOf(b).trim() === '暂停').props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  tree = await rendered.instance.run()
  assert.ok(harness.rpcCalls.some((c) => c.endpoint === 'update-schedule' && c.payload.enabled === false))

  buttons(tree).find((b) => textOf(b).trim() === '删除').props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  tree = await rendered.instance.run()
  assert.equal(nodesWithClass(tree, 'tb-schedule-card').length, 0)
})

test('v0.11.0 可视化 SOP 流程图编辑器：拖拽卡片、端口连线、分支标签、表单双向同步与列表迷你流预览', async () => {
  const sopsState = []
  const buildSnap = () =>
    runningSnapshot({
      sops: sopsState.map((item) => ({
        ...item,
        graph: item.graph
          ? { nodes: item.graph.nodes.map((n) => ({ ...n })), edges: item.graph.edges.map((e) => ({ ...e })) }
          : null,
      })),
    })
  const harness = createHarness({
    sessionCwd: WS_A,
    rpc: (_ch, endpoint, payload) => {
      if (endpoint === 'session-info') return Promise.resolve({ ok: true, value: { sessionId: payload.sessionId, cwd: WS_A } })
      if (endpoint === 'snapshot') return Promise.resolve({ ok: true, value: buildSnap() })
      if (endpoint === 'add-sop') {
        const created = {
          id: 'sop-' + (sopsState.length + 1),
          title: payload.title,
          when: payload.when || '',
          steps: payload.steps || '',
          verify: payload.verify || '',
          onVerifyFail: payload.onVerifyFail || 'needs-user',
          cwd: payload.global ? null : payload.cwd || WS_A,
          enabled: true,
          graph: payload.graph || null,
        }
        sopsState.push(created)
        return Promise.resolve({ ok: true, value: { sop: created } })
      }
      return Promise.resolve({ ok: true, value: buildSnap() })
    },
  })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  let tree = rendered.tree

  // 打开「SOP / 定时」（默认位于 SOP 流程库页签），点击「+ 新建 SOP」进入可视化流程图画布
  buttons(tree).find((b) => textOf(b).trim() === 'SOP / 定时').props.onClick()
  tree = await rendered.instance.run()
  buttons(tree).find((b) => textOf(b).trim() === '+ 新建 SOP').props.onClick()
  tree = await rendered.instance.run()

  assert.equal(nodesWithClass(tree, 'tb-flow-canvas').length, 1, '默认展示流程图画布')
  assert.equal(nodesWithClass(tree, 'tb-flow-node').length, 4, '新建 SOP 预置 4 个节点卡片（触发→步骤→验证→失败）')
  assert.equal(nodesWithClass(tree, 'tb-flow-edge').length, 3, '预置 3 条 SVG 贝塞尔连线')
  const flowSvg = nodesWithClass(tree, 'tb-flow-svg')[0]
  assert.equal(flowSvg.props.preserveAspectRatio, 'none', 'v0.11.1 SVG 锁定 1:1 像素坐标不随宽屏缩放位移')
  assert.equal(flowSvg.props.style.width, flowSvg.props.width + 'px')
  assert.equal(flowSvg.props.style.height, flowSvg.props.height + 'px')
  assert.equal(includesText(tree, '日常任务若命中适用场景'), false, 'v0.11.1 移除底部冗余提示句，避免挤压页脚')
  assert.ok(clientSource.includes('.tb-subpage{display:flex;flex-direction:column;gap:12px;flex:1 1 auto;min-height:0;overflow-y:auto;padding-bottom:12px}'))

  // 填写 SOP 名称与当前选中触发节点正文，新增一个步骤节点，并用端口建立连线
  const titleInput = collect(tree).find((n) => n.type === 'input' && String(n.props.placeholder || '').includes('SOP 名称'))
  titleInput.props.onChange({ target: { value: '可视化线上巡检' } })
  const bodyArea = collect(tree).find((n) => n.type === 'textarea')
  bodyArea.props.onChange({ target: { value: '接口 502 告警时' } })
  tree = await rendered.instance.run()

  buttons(tree).find((b) => textOf(b).trim() === '+ 步骤').props.onClick()
  tree = await rendered.instance.run()
  assert.equal(nodesWithClass(tree, 'tb-flow-node').length, 5, '新增步骤节点后应有 5 张卡片')
  assert.equal(nodesWithClass(tree, 'tb-flow-edge').length, 4, '新增节点自动与前驱连线')

  // 点输出端口 → 点目标节点输入端口连线；点击连线标签切换分支标签
  const outPorts = nodesWithClass(tree, 'tb-flow-port-out')
  outPorts[outPorts.length - 1].props.onMouseDown({ stopPropagation() {}, preventDefault() {} })
  tree = await rendered.instance.run()
  assert.equal(nodesWithClass(tree, 'tb-flow-hint')[0].props['data-connecting'], 'true', '进入连线模式时提示条高亮')
  const inPorts = nodesWithClass(tree, 'tb-flow-port-in')
  inPorts[2].props.onClick({ stopPropagation() {} })
  tree = await rendered.instance.run()
  assert.equal(nodesWithClass(tree, 'tb-flow-edge').length, 5, '端口互连后新增一条有向边')

  const edgeLabelBtns = nodesWithClass(tree, 'tb-flow-edge-label')
  edgeLabelBtns[0].props.onClick({ stopPropagation() {} })
  tree = await rendered.instance.run()
  assert.equal(textOf(nodesWithClass(tree, 'tb-flow-edge-label')[0]).trim(), '通过', '点击连线标签从无切换为「通过」')

  // 切换到「表单」视图校验自动编译同步，再切回「流程图」并保存
  buttons(tree).find((b) => textOf(b).trim() === '表单').props.onClick()
  tree = await rendered.instance.run()
  assert.equal(nodesWithClass(tree, 'tb-flow-canvas').length, 0)
  const whenInput = collect(tree).find((n) => n.type === 'input' && String(n.props['aria-label'] || '').includes('适用场景'))
  assert.equal(whenInput.props.value, '接口 502 告警时', '切换到表单视图自动同步流程图编译的触发条件')

  buttons(tree).find((b) => textOf(b).trim() === '流程图').props.onClick()
  tree = await rendered.instance.run()
  buttons(tree).find((b) => textOf(b).trim() === '保存 SOP').props.onClick()
  await new Promise((r) => setTimeout(r, 10))
  tree = await rendered.instance.run()

  const addCall = harness.rpcCalls.find((c) => c.endpoint === 'add-sop')
  assert.ok(addCall, '保存应触发 add-sop RPC')
  assert.ok(addCall.payload.graph && addCall.payload.graph.nodes.length >= 2, '流程图模式下保存应附带 graph 结构')
  assert.equal(nodesWithClass(tree, 'tb-flow-strip').length, 1, 'SOP 列表卡片展示迷你流程链条预览')
  assert.ok(nodesWithClass(tree, 'tb-flow-chip').length >= 2, '迷你流程链条渲染各节点卡片')
})

test('v0.11.3 任务卡片与详情实时显示运行耗时 / 完成总耗时（走 ctx.interval 1s，零 window.setInterval）', async () => {
  const now = Date.now()
  const doingStart = new Date(now - 95 * 1000).toISOString() // 1分35秒前开始
  const doneStart = new Date(now - 5 * 60 * 1000).toISOString()
  const doneEnd = new Date(now - 5 * 60 * 1000 + 138 * 1000).toISOString() // 2分18秒

  const snap = runningSnapshot({
    tasks: [
      {
        id: 't-1',
        title: '待开始任务无耗时',
        status: 'todo',
        cwd: WS_A,
        createdAt: doneStart,
        updatedAt: doneStart,
      },
      {
        id: 't-2',
        title: '正在运行的任务',
        status: 'doing',
        cwd: WS_A,
        startedAt: doingStart,
        createdAt: doingStart,
        updatedAt: doingStart,
      },
      {
        id: 't-3',
        title: '已完成的任务',
        status: 'done',
        cwd: WS_A,
        startedAt: doneStart,
        finishedAt: doneEnd,
        createdAt: doneStart,
        updatedAt: doneEnd,
      },
    ],
  })
  const harness = createHarness({ snapshot: snap, sessionCwd: WS_A })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  const tree = rendered.tree

  // 1) todo 卡片不显示耗时；doing 显示实时「已运行」；done 显示「耗时 2分18秒」
  const todoCard = cardByTitle(tree, '待开始任务无耗时')
  const doingCard = cardByTitle(tree, '正在运行的任务')
  const doneCard = cardByTitle(tree, '已完成的任务')
  assert.equal(nodesWithClass(todoCard, 'tb-card-duration').length, 0, 'todo 卡片不渲染耗时')

  const doingDur = nodesWithClass(doingCard, 'tb-card-duration')[0]
  assert.ok(doingDur, 'doing 卡片应在操作行右侧渲染实时耗时')
  assert.equal(doingDur.props['data-running'], 'true')
  assert.match(textOf(doingDur), /已运行 1分3[5-9]秒/)

  const doneDur = nodesWithClass(doneCard, 'tb-card-duration')[0]
  assert.ok(doneDur, 'done 卡片应在操作行右侧渲染总耗时')
  assert.equal(doneDur.props['data-running'], 'false')
  assert.equal(textOf(doneDur).trim(), '耗时 2分18秒')

  // 2) 不改变卡片两段结构（标题 + 操作行），不增加高度
  assert.equal(doingCard.children.length, 2)
  assert.equal(doneCard.children.length, 2)

  // 3) 存在 doing 任务时通过 ctx.interval 注册 1000ms 时钟，不调 window.setInterval
  assert.ok(harness.intervals.some((it) => it.ms === 1000), '存在 doing 任务时应通过 ctx.interval 启动 1s 时钟')
  assert.equal(harness.windowCounters.setInterval, 0, '不直接调用 window.setInterval')

  // 4) 点开详情浮层时间线里也包含「运行耗时」行
  buttons(doneCard).find((b) => textOf(b).trim() === '详情').props.onClick()
  const detailTree = await rendered.instance.run()
  assert.ok(includesText(detailTree, '运行耗时'), '详情时间线展示运行耗时行')
  assert.ok(includesText(detailTree, '2分18秒'), '详情时间线展示准确耗时')
})

test('v0.12.2 阻塞/worker 已结束的 doing 卡片显示「已阻塞」而非「已运行」', async () => {
  const now = Date.now()
  const blockedStart = new Date(now - 8 * 3600 * 1000 - 17 * 60 * 1000).toISOString()
  const snap = runningSnapshot({
    tasks: [
      {
        id: 't-blk',
        title: '还原话筒原样式',
        status: 'doing',
        cwd: WS_A,
        workerRunState: 'ended',
        lastError: '已合入 2 个无冲突文件；4 个文件冲突需组长处理',
        worktreePath: 'C:\\wt\\t-blk',
        worktreeBranch: 'taskboard/t-blk',
        startedAt: blockedStart,
        createdAt: blockedStart,
        updatedAt: blockedStart,
      },
    ],
  })
  const harness = createHarness({ snapshot: snap, sessionCwd: WS_A })
  const rendered = await renderNarrow(harness.componentOf('sidebar.right.pane.tab'), { sessionId: SESSION_A })
  const blkCard = cardByTitle(rendered.tree, '还原话筒原样式')
  const dur = nodesWithClass(blkCard, 'tb-card-duration')[0]
  assert.ok(dur)
  assert.equal(dur.props['data-running'], 'false')
  assert.equal(dur.props['data-blocked'], 'true')
  assert.match(textOf(dur), /已阻塞 8小时1[67]分/)
})
