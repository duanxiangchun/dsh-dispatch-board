import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  inject as hostInject,
  apply as hostApply,
  workspaceMainPath,
  workspaceDirectoryPaths,
  listWorkspaces,
  workspaceIdForCwd,
  workspacePathForCwd,
  isSubagentSession,
  listRootAgents,
  collectRunningSessions,
} from '../lib/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..')

test('v0.13.0 DSH 0.4 兼容：Host 顶层不硬依赖 timer，且同时支持 std:timer / timer / 退化 setInterval', () => {
  assert.equal(Array.isArray(hostInject), true)
  assert.equal(hostInject.includes('timer'), false, 'DSH 0.4 将 timer 更名为 std:timer，顶层不得硬依赖 timer')

  // 模拟 DSH 0.4 仅提供 std:timer 服务的宿主上下文
  const intervalCalls = []
  const disposers = []
  const registeredRoutes = []
  const stdTimer = {
    interval(fn, ms) {
      intervalCalls.push({ fn, ms })
      let disposed = false
      return () => {
        disposed = true
        disposers.push(disposed)
      }
    },
    timeout(fn, ms) {
      return () => {}
    },
  }
  const fakeCtx = {
    get(name) {
      if (name === 'std:timer') return stdTimer
      return undefined
    },
    inject(deps, cb) {
      if (Array.isArray(deps) && deps.includes('webServer')) {
        cb({
          webServer: {
            register(route) {
              registeredRoutes.push(route)
              return () => {}
            },
          },
          effect(fn) {
            const cleanup = fn()
            if (typeof cleanup === 'function') disposers.push(cleanup)
          },
        })
      }
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
    },
    on() {
      return () => {}
    },
  }

  hostApply(fakeCtx)
  assert.equal(intervalCalls.length, 1, '应通过 std:timer.interval 启动轮询，不抛错也不退化告警')
  assert.equal(registeredRoutes.length, 1, '应注册 /taskboard 路由')
  const route = registeredRoutes[0]
  assert.equal(typeof route.auth, 'function', '应声明 auth 策略函数')
  assert.equal(
    route.auth({ url: new URL('http://127.0.0.1:3000/taskboard/mcp') }),
    'anonymous',
    '/taskboard/mcp 允许本机匿名 MCP 客户端（由 handleHttp 做 loopback 校验）',
  )
  assert.equal(
    route.auth({ url: new URL('http://127.0.0.1:3000/taskboard/snapshot') }),
    'required',
    '其余浏览器 RPC 路由保持 required 登录态保护',
  )
  for (const d of disposers) {
    if (typeof d === 'function') d()
  }
})

test('v0.13.0 DSH 0.4 兼容：Workspace 无 path 字段时通过 environments.mainDirectory 与 resources 解析', () => {
  const envs = new Map([
    [
      'env-1',
      {
        id: 'env-1',
        resources: [
          { kind: 'dir', path: 'C:\\Work\\Alpha' },
          { kind: 'dir', path: 'C:\\Work\\Alpha-Docs' },
        ],
      },
    ],
    [
      'env-2',
      {
        id: 'env-2',
        resources: [{ kind: 'dir', path: 'C:\\Work\\Beta' }],
      },
    ],
  ])

  const registry04 = {
    list() {
      return [
        { id: 'ws-alpha', title: 'Alpha', defaultEnvironmentId: 'env-1' },
        { id: 'ws-beta', title: '', defaultEnvironmentId: 'env-2' },
        // 同时兼容混合场景下的旧格式工作区
        { id: 'ws-legacy', title: 'Legacy', path: 'C:\\Work\\Legacy' },
      ]
    },
    environments: {
      mainDirectory(id) {
        const env = envs.get(id)
        if (!env) throw new Error('unknown environment')
        return env.resources[0].path
      },
      get(id) {
        return envs.get(id)
      },
    },
  }

  assert.equal(workspaceMainPath(registry04, { id: 'ws-alpha', defaultEnvironmentId: 'env-1' }), 'C:\\Work\\Alpha')
  assert.equal(workspaceMainPath(registry04, { id: 'ws-legacy', path: 'C:\\Work\\Legacy' }), 'C:\\Work\\Legacy')
  assert.deepEqual(workspaceDirectoryPaths(registry04, { id: 'ws-alpha', defaultEnvironmentId: 'env-1' }), [
    'C:\\Work\\Alpha',
    'C:\\Work\\Alpha-Docs',
  ])

  const ctx = { get: (name) => (name === 'workspaceRegistry' ? registry04 : undefined) }
  const rows = listWorkspaces({ ctx })
  assert.deepEqual(
    rows.map((r) => ({ id: r.id, path: r.path, title: r.title })),
    [
      { id: 'ws-alpha', path: 'C:\\Work\\Alpha', title: 'Alpha' },
      { id: 'ws-beta', path: 'C:\\Work\\Beta', title: 'Beta' },
      { id: 'ws-legacy', path: 'C:\\Work\\Legacy', title: 'Legacy' },
    ],
  )

  // 主目录匹配（大小写/斜杠归一化）
  assert.equal(workspaceIdForCwd(ctx, 'c:/work/alpha/'), 'ws-alpha')
  // 多目录环境的附加目录也能匹配到工作区
  assert.equal(workspaceIdForCwd(ctx, 'C:\\Work\\Alpha-Docs'), 'ws-alpha')
  // workspacePathForCwd 返回规范主目录
  assert.equal(workspacePathForCwd(ctx, 'c:/work/beta'), 'C:\\Work\\Beta')
  assert.equal(workspacePathForCwd(ctx, 'C:\\Work\\Unknown'), 'C:\\Work\\Unknown')
})

test('v0.13.0 DSH 0.3/0.4 兼容：agents.roots() 缺失时通过 agents.list() 过滤子 Agent', () => {
  const rootLead = {
    id: 'session-root-1',
    status: 'running',
    session: { id: 'session-root-1', header: { id: 'session-root-1', cwd: 'C:\\Work\\Alpha', agentPreset: 'taskboard-dispatch' } },
  }
  const rewindRoot = {
    id: 'session-root-2',
    status: 'idle',
    session: { id: 'session-root-2', header: { id: 'session-root-2', origin: 'rewind', cwd: 'C:\\Work\\Alpha' } },
  }
  const subWorkerByOrigin = {
    id: 'session-sub-1',
    status: 'running',
    session: { id: 'session-sub-1', header: { id: 'session-sub-1', origin: 'subagent', delegationDepth: 1 } },
  }
  const subWorkerByDepth = {
    id: 'session-sub-2',
    status: 'idle',
    session: { id: 'session-sub-2', header: { id: 'session-sub-2', delegationDepth: 2 } },
  }

  assert.equal(isSubagentSession(rootLead), false)
  assert.equal(isSubagentSession(rewindRoot), false)
  assert.equal(isSubagentSession(subWorkerByOrigin), true)
  assert.equal(isSubagentSession(subWorkerByDepth), true)

  const agents04 = {
    list: () => [rootLead, rewindRoot, subWorkerByOrigin, subWorkerByDepth],
    get: (id) => [rootLead, rewindRoot, subWorkerByOrigin, subWorkerByDepth].find((a) => a.id === id),
  }
  const roots = listRootAgents(agents04)
  assert.deepEqual(
    roots.map((a) => a.id),
    ['session-root-1', 'session-root-2'],
  )

  const running = collectRunningSessions(agents04, {
    tasks: [{ id: 't-1', status: 'doing', workerSessionId: 'session-sub-1' }],
  })
  assert.deepEqual(running, ['session-root-1', 'session-sub-1'])
})

test('v0.13.0 DSH 0.4 兼容：presets/taskboard.patch.yml 移除废弃的 workflowEngine 隔离组', () => {
  const yml = readFileSync(join(repoRoot, 'presets', 'taskboard.patch.yml'), 'utf8')
  assert.equal(/^\s*workflowEngine\s*:/m.test(yml), false, '不再声明 DSH 0.4 已移除的 workflowEngine isolate')
  assert.equal(/^\s*-\s*id:\s*delegation\b/m.test(yml), false, '不再包裹废弃的 delegation 隔离组')
  assert.equal(yml.includes("@deepseek-ai/dsh-tool-subagent-control"), true)
  assert.equal(yml.includes("@deepseek-ai/dsh-tool-subagent"), true)
})
