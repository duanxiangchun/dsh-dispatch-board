import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import {
  DIRECT_WORKER_AUTO_MARK,
  MCP_TOOLS,
  WORKER_PRESET_ID,
  addTask,
  archiveDirectWorkerSessions,
  buildBackgroundWaitCommand,
  buildSnapshot,
  clearGitRepoInfoCache,
  commitBoard,
  createEmptyBoard,
  dispatchDirectWorkerTask,
  followupDirectWorkerTask,
  handleHttp,
  handleMcpRpcMessage,
  reconcileOrphanedDoingTasks,
  registerDirectWorkerHooks,
  registerTools,
  selectReceiptTasks,
  waitDirectTasks,
} from '../lib/index.js'

import { formatWaitOutput, forwardJsonRpcLine, parseCliArgs, resolveMcpUrl, waitTasksViaHttp } from '../bin/mcp-stdio.mjs'

const MCP_STDIO_BIN = fileURLToPath(new URL('../bin/mcp-stdio.mjs', import.meta.url))

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function makeTempGitRepo(prefix = 'dsh-tb-mcp-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const repoDir = join(root, 'repo')
  const storageDir = join(root, 'storage')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(storageDir, { recursive: true })
  mkdirSync(join(repoDir, 'node_modules', 'dummy-pkg'), { recursive: true })
  writeFileSync(join(repoDir, 'node_modules', 'dummy-pkg', 'index.js'), 'export const ok = true\n', 'utf8')
  writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8')
  writeFileSync(join(repoDir, 'README.md'), '# demo\n', 'utf8')
  writeFileSync(join(repoDir, 'shared.txt'), 'line1\nline2\nline3\n', 'utf8')
  git(repoDir, ['init', '-b', 'main'])
  git(repoDir, ['config', 'user.email', 'test@example.com'])
  git(repoDir, ['config', 'user.name', 'Test User'])
  git(repoDir, ['add', '.'])
  git(repoDir, ['commit', '-m', 'init'])
  clearGitRepoInfoCache()
  return { root, repoDir, storageDir, boardFile: join(storageDir, 'board.json') }
}

function createMockRuntime(boardFile) {
  const listeners = new Map()
  const liveAgents = new Map()
  const createdCalls = []
  let seq = 0

  const emit = (eventName, ...args) => {
    const set = listeners.get(eventName)
    if (!set) return
    for (const fn of [...set]) fn(...args)
  }

  const agentsService = {
    get: (id) => liveAgents.get(id),
    roots: () => [...liveAgents.values()],
  }

  const sessionsService = {
    flushed: [],
    flush: async (session) => {
      sessionsService.flushed.push(session && session.id)
      return true
    },
  }

  const sessionController = {
    create: async (opts) => {
      createdCalls.push(opts)
      const sessionId = 'dw-sess-' + String(++seq)
      const session = {
        id: sessionId,
        header: { id: sessionId, cwd: opts.cwd, agentPreset: opts.agentPreset, title: 'Worker ' + seq },
        messages: [],
      }
      let resolveIdle = null
      const agent = {
        id: sessionId,
        status: 'idle',
        session,
        receivedMessages: [],
        followup(msg) {
          this.receivedMessages.push(msg)
          this.status = 'running'
          this._idlePromise = new Promise((r) => {
            resolveIdle = r
          })
          emit('agent/status', { agent: this, status: 'running' })
        },
        whenIdle() {
          return this._idlePromise || Promise.resolve()
        },
        finishTurn(text, stopReason = 'completed') {
          if (text) {
            const msg = { role: 'assistant', content: [{ type: 'text', text }] }
            session.messages.push(msg)
            emit('session/event', session, { type: 'assistant/message', data: { message: msg } })
          }
          emit('session/event', session, { type: 'turn/end', data: { stopReason } })
          this.status = 'idle'
          emit('agent/status', { agent: this, status: 'idle' })
          if (resolveIdle) {
            const r = resolveIdle
            resolveIdle = null
            r()
          }
        },
        failTurn(errorText) {
          emit('agent/error', { agent: this, error: new Error(errorText) })
          emit('session/event', session, { type: 'turn/end', data: { stopReason: 'error' } })
          this.status = 'idle'
          emit('agent/status', { agent: this, status: 'idle' })
          if (resolveIdle) {
            const r = resolveIdle
            resolveIdle = null
            r()
          }
        },
      }
      liveAgents.set(sessionId, agent)
      return { sessionId }
    },
  }

  const services = {
    agents: agentsService,
    sessions: sessionsService,
    sessionController,
  }

  const ctx = {
    get: (name) => services[name],
    on(eventName, fn) {
      if (!listeners.has(eventName)) listeners.set(eventName, new Set())
      listeners.get(eventName).add(fn)
      return () => listeners.get(eventName)?.delete(fn)
    },
  }

  const state = createEmptyBoard()
  commitBoard(state, boardFile)
  const rt = {
    ctx,
    filePath: boardFile,
    state,
    warnings: [],
    directWorkers: new Map(),
    taskWaiters: new Set(),
    poll: { running: false },
  }
  registerDirectWorkerHooks(ctx, rt)
  return { rt, ctx, emit, liveAgents, createdCalls }
}

test('v0.6.0 直连 Worker 并行派发：跳过组长预设、各自独立 Git Worktree + node_modules 软链、完成后自动三方合入并清理', async () => {
  const { root, repoDir, boardFile } = makeTempGitRepo('dsh-tb-mcp-par-')
  try {
    const { rt, liveAgents, createdCalls } = createMockRuntime(boardFile)

    const r1 = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dispatch_worker',
        arguments: {
          title: '实现模块 A',
          prompt: '新增 src/a.js 并导出 a=1',
          cwd: repoDir,
        },
      },
    })
    const r2 = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'dispatch_worker',
        arguments: {
          title: '实现模块 B',
          prompt: '新增 src/b.js 并导出 b=2',
          cwd: repoDir,
        },
      },
    })

    assert.equal(r1.result.isError, false)
    assert.equal(r2.result.isError, false)
    const d1 = r1.result.structuredContent
    const d2 = r2.result.structuredContent

    // 关键断言：直接使用 taskboard-worker 预设，绝不经过 taskboard-dispatch 组长大脑
    assert.equal(createdCalls.length, 2)
    assert.equal(createdCalls[0].agentPreset, WORKER_PRESET_ID)
    assert.equal(createdCalls[1].agentPreset, WORKER_PRESET_ID)
    assert.ok(d1.worktreePath && d2.worktreePath)
    assert.notEqual(d1.worktreePath, d2.worktreePath)
    assert.equal(createdCalls[0].cwd, d1.worktreePath)
    assert.equal(createdCalls[1].cwd, d2.worktreePath)
    assert.equal(d1.autoMerge, true)
    assert.equal(d2.autoMerge, true)

    // 确认依赖软链/Junction 可用
    assert.equal(existsSync(join(d1.worktreePath, 'node_modules', 'dummy-pkg', 'index.js')), true)
    assert.equal(existsSync(join(d2.worktreePath, 'node_modules', 'dummy-pkg', 'index.js')), true)

    // 模拟两个并发 Worker 在各自隔离工作树里写文件
    mkdirSync(join(d1.worktreePath, 'src'), { recursive: true })
    writeFileSync(join(d1.worktreePath, 'src', 'a.js'), 'export const a = 1\n', 'utf8')
    mkdirSync(join(d2.worktreePath, 'src'), { recursive: true })
    writeFileSync(join(d2.worktreePath, 'src', 'b.js'), 'export const b = 2\n', 'utf8')

    // 事件驱动 wait_tasks(mode=all) 在两个 Worker 结束时立即唤醒
    const waitPromise = waitDirectTasks(rt, [d1.taskId, d2.taskId], { mode: 'all', timeoutMs: 5000 })
    setTimeout(() => {
      liveAgents.get(d1.workerSessionId).finishTurn('已完成模块 A，新增 src/a.js。')
    }, 20)
    setTimeout(() => {
      liveAgents.get(d2.workerSessionId).finishTurn('已完成模块 B，新增 src/b.js。')
    }, 40)

    const waitRes = await waitPromise
    assert.equal(waitRes.done, true)
    assert.equal(waitRes.timedOut, false)
    assert.equal(waitRes.tasks.length, 2)
    for (const item of waitRes.tasks) {
      assert.equal(item.status, 'done')
      assert.equal(item.autoDispatch, DIRECT_WORKER_AUTO_MARK)
      assert.equal(item.worktreePath, '')
      assert.equal(item.lastError, '')
    }

    // 确认两个文件都已自动合入主工作区，且临时 Worktree 均已清理
    assert.equal(readFileSync(join(repoDir, 'src', 'a.js'), 'utf8').replace(/\r\n/g, '\n'), 'export const a = 1\n')
    assert.equal(readFileSync(join(repoDir, 'src', 'b.js'), 'utf8').replace(/\r\n/g, '\n'), 'export const b = 2\n')
    assert.equal(existsSync(d1.worktreePath), false)
    assert.equal(existsSync(d2.worktreePath), false)

    // 确认直连任务不进入 DSH 聊天窗口完成回执队列（避免双大脑刷屏）
    assert.deepEqual(selectReceiptTasks(rt.state), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.6.0 wait_tasks：支持 mode=any 立即唤醒与 timeoutMs 超时返回', async () => {
  const { root, repoDir, boardFile } = makeTempGitRepo('dsh-tb-mcp-wait-')
  try {
    const { rt, liveAgents } = createMockRuntime(boardFile)
    const d1 = await dispatchDirectWorkerTask(rt, { title: '慢任务', prompt: '执行 A', cwd: repoDir, isolateWorktree: false })
    const d2 = await dispatchDirectWorkerTask(rt, { title: '快任务', prompt: '执行 B', cwd: repoDir, isolateWorktree: false })

    const anyPromise = waitDirectTasks(rt, [d1.taskId, d2.taskId], { mode: 'any', timeoutMs: 5000 })
    setTimeout(() => liveAgents.get(d2.workerSessionId).finishTurn('B 先做完了'), 20)
    const anyRes = await anyPromise
    assert.equal(anyRes.done, true)
    assert.equal(anyRes.timedOut, false)
    assert.equal(anyRes.tasks.find((t) => t.id === d2.taskId).status, 'done')
    assert.equal(anyRes.tasks.find((t) => t.id === d1.taskId).status, 'doing')

    const timeoutRes = await waitDirectTasks(rt, [d1.taskId], { mode: 'all', timeoutMs: 120 })
    assert.equal(timeoutRes.done, false)
    assert.equal(timeoutRes.timedOut, true)
    assert.equal(timeoutRes.tasks[0].status, 'doing')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.6.0 autoMerge=false 保留 Worktree 待审，再显式调用 merge_worktree 合入并回收', async () => {
  const { root, repoDir, boardFile } = makeTempGitRepo('dsh-tb-mcp-manual-')
  try {
    const { rt, liveAgents } = createMockRuntime(boardFile)
    const d = await dispatchDirectWorkerTask(rt, {
      title: '延迟合入任务',
      prompt: '新增 manual.txt',
      cwd: repoDir,
      autoMerge: false,
    })
    assert.equal(d.autoMerge, false)
    writeFileSync(join(d.worktreePath, 'manual.txt'), 'manual-ok\n', 'utf8')
    liveAgents.get(d.workerSessionId).finishTurn('写好了 manual.txt，请审核后合入')

    const got = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'get_task', arguments: { id: d.taskId } },
    })
    const view = got.result.structuredContent.task
    assert.equal(view.status, 'done')
    assert.equal(view.worktreePath, d.worktreePath)
    assert.equal(existsSync(join(repoDir, 'manual.txt')), false)

    const merged = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'merge_worktree', arguments: { id: d.taskId } },
    })
    assert.equal(merged.result.isError, false)
    assert.equal(merged.result.structuredContent.merged, true)
    assert.equal(merged.result.structuredContent.cleaned, true)
    assert.equal(readFileSync(join(repoDir, 'manual.txt'), 'utf8').replace(/\r\n/g, '\n'), 'manual-ok\n')
    assert.equal(existsSync(d.worktreePath), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.6.0 autoMerge 遇部分冲突：无冲突文件先合入、冲突文件主仓不动、保留 Worktree 并唤醒 wait_tasks，支持 followup_worker 返工收敛', async () => {
  const { root, repoDir, boardFile } = makeTempGitRepo('dsh-tb-mcp-conflict-')
  try {
    const { rt, liveAgents } = createMockRuntime(boardFile)
    const d = await dispatchDirectWorkerTask(rt, {
      title: '部分冲突测试',
      prompt: '改 clean.txt 和 shared.txt',
      cwd: repoDir,
      autoMerge: true,
    })
    // Worker 在隔离 worktree 写 1 个无冲突文件 + 1 个与主仓冲突的文件
    writeFileSync(join(d.worktreePath, 'clean.txt'), 'from-worker\n', 'utf8')
    writeFileSync(join(d.worktreePath, 'shared.txt'), 'line1\nWORKER-EDIT\nline3\n', 'utf8')
    // 主仓同时改动同一行制造真实冲突
    writeFileSync(join(repoDir, 'shared.txt'), 'line1\nMAIN-EDIT\nline3\n', 'utf8')

    const waitPromise = waitDirectTasks(rt, [d.taskId], { mode: 'all', timeoutMs: 5000 })
    liveAgents.get(d.workerSessionId).finishTurn('已改 clean.txt 和 shared.txt')

    const waitRes = await waitPromise
    assert.equal(waitRes.done, true)
    assert.equal(waitRes.timedOut, false)
    const t = waitRes.tasks[0]
    assert.equal(t.status, 'doing')
    assert.equal(t.workerRunState, 'ended')
    assert.ok(t.lastError.includes('shared.txt'))
    assert.equal(t.worktreePath, d.worktreePath)
    // 无冲突文件 clean.txt 已先合入主仓；冲突文件 shared.txt 保持主仓原样（无冲突标记）
    assert.equal(readFileSync(join(repoDir, 'clean.txt'), 'utf8').replace(/\r\n/g, '\n'), 'from-worker\n')
    assert.equal(readFileSync(join(repoDir, 'shared.txt'), 'utf8').replace(/\r\n/g, '\n'), 'line1\nMAIN-EDIT\nline3\n')

    // 外部大脑调用 followup_worker 让原 Worker 适配主仓改动后重试
    const fu = await followupDirectWorkerTask(rt, d.taskId, '请同步主仓的 shared.txt 改动后再完成')
    assert.equal(fu.workerSessionId, d.workerSessionId)
    assert.equal(rt.state.tasks.find((x) => x.id === d.taskId).workerRunState, 'running')

    // Worker 把 worktree 的 shared.txt 改回与主仓一致并完成 → 自动合入收尾为 done
    writeFileSync(join(d.worktreePath, 'shared.txt'), 'line1\nMAIN-EDIT\nline3\n', 'utf8')
    liveAgents.get(d.workerSessionId).finishTurn('已与主仓 shared.txt 对齐')

    const finalTask = rt.state.tasks.find((x) => x.id === d.taskId)
    assert.equal(finalTask.status, 'done')
    assert.equal(finalTask.worktreePath, null)
    assert.equal(finalTask.lastError, '')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.6.0 失败与重启自愈：直连 Worker 异常标 failed；重启失联绝不退回 todo（防 DSH 组长抢单）', async () => {
  const { root, repoDir, boardFile } = makeTempGitRepo('dsh-tb-mcp-fail-')
  try {
    const { rt, liveAgents } = createMockRuntime(boardFile)
    const d1 = await dispatchDirectWorkerTask(rt, { title: '出错任务', prompt: 'boom', cwd: repoDir, isolateWorktree: false })
    liveAgents.get(d1.workerSessionId).failTurn('模型调用超时')
    const failedTask = rt.state.tasks.find((x) => x.id === d1.taskId)
    assert.equal(failedTask.status, 'doing')
    assert.equal(failedTask.workerRunState, 'failed')
    assert.ok(failedTask.lastError.includes('模型调用超时'))

    // 构造一条模拟进程重启后失联的 direct-worker doing 卡
    const orphan = addTask(rt.state, {
      title: '重启失联的直连卡',
      cwd: repoDir,
    })
    orphan.autoDispatch = DIRECT_WORKER_AUTO_MARK
    orphan.status = 'doing'
    orphan.workerSessionId = 'dead-session-999'
    orphan.workerRunState = 'running'
    commitBoard(rt.state, boardFile)

    const rec = await reconcileOrphanedDoingTasks(rt, { startup: true })
    assert.equal(rec.markedFailed, 1)
    assert.equal(rec.requeued, 0)
    const after = rt.state.tasks.find((x) => x.id === orphan.id)
    assert.equal(after.status, 'doing')
    assert.equal(after.workerRunState, 'failed')
    assert.ok(after.lastError.includes('外部调用方'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.6.0 Streamable HTTP MCP 传输与安全检查（POST /taskboard/mcp）+ bin/mcp-stdio.mjs 子进程端到端连通', async () => {
  const { root, repoDir, boardFile } = makeTempGitRepo('dsh-tb-mcp-http-')
  let server = null
  try {
    const { rt } = createMockRuntime(boardFile)
    addTask(rt.state, { title: '看板已有任务', cwd: repoDir })
    commitBoard(rt.state, boardFile)

    // CLI 参数解析单测
    assert.equal(resolveMcpUrl(parseCliArgs(['--port', '3099']), {}), 'http://127.0.0.1:3099/taskboard/mcp')
    assert.equal(resolveMcpUrl(parseCliArgs(['--url=http://127.0.0.1:4123']), {}), 'http://127.0.0.1:4123/taskboard/mcp')
    assert.equal(
      resolveMcpUrl(parseCliArgs([]), { DSH_TASKBOARD_MCP_URL: 'http://127.0.0.1:4567/taskboard/mcp' }),
      'http://127.0.0.1:4567/taskboard/mcp',
    )
    assert.equal(resolveMcpUrl(parseCliArgs([]), { DSH_PORT: '3888' }), 'http://127.0.0.1:3888/taskboard/mcp')

    // 非 loopback 拦截单测
    let deniedStatus = 0
    await handleHttp(
      rt,
      { method: 'POST', url: '/taskboard/mcp', headers: { 'content-type': 'application/json' }, socket: { remoteAddress: '192.168.1.99' } },
      {
        setHeader() {},
        end() {},
        set statusCode(code) {
          deniedStatus = code
        },
      },
    )
    assert.equal(deniedStatus, 403)

    // 起真实临时 HTTP 服务挂 handleHttp
    server = createServer((req, res) => {
      handleHttp(rt, req, res)
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    const mcpUrl = `http://127.0.0.1:${port}/taskboard/mcp`

    // 验证 HTTP 方法语义：OPTIONS/DELETE → 204，GET → 405，notification → 202，batch → 200
    const optRes = await fetch(mcpUrl, { method: 'OPTIONS' })
    assert.equal(optRes.status, 204)
    // v0.6.1：handleHttp 自动捕获真实监听端口，buildSnapshot().mcp 回填给看板「设置」面板一键复制
    const snapMcp = buildSnapshot(rt).mcp
    assert.equal(snapMcp.endpointPath, '/taskboard/mcp')
    assert.equal(snapMcp.port, port)
    assert.equal(snapMcp.url, mcpUrl)
    assert.ok(snapMcp.stdioBinPath.endsWith('/bin/mcp-stdio.mjs'))
    const getRes = await fetch(mcpUrl, { method: 'GET' })
    assert.equal(getRes.status, 405)
    const notifRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    assert.equal(notifRes.status, 202)
    const batchRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 'p1', method: 'ping' },
        { jsonrpc: '2.0', id: 'l1', method: 'tools/list' },
      ]),
    })
    assert.equal(batchRes.status, 200)
    const batchJson = await batchRes.json()
    assert.equal(batchJson.length, 2)
    assert.equal(batchJson[1].result.tools.length, MCP_TOOLS.length)

    // 真实拉起 bin/mcp-stdio.mjs 子进程，走 stdin/stdout JSON-RPC 2.0 完整握手与工具调用
    const lines = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [MCP_STDIO_BIN, '--url', mcpUrl], {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8')
      })
      child.on('error', reject)
      child.on('close', (code) => {
        if (code !== 0) return reject(new Error(`stdio bridge exited ${code}: ${stderr}`))
        resolve(stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)))
      })

      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n',
      )
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n')
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_tasks', arguments: {} } }) + '\n',
      )
      child.stdin.end()
    })

    // 4 条输入里有 1 条 notification（不回显），故正好返回 3 条 JSON-RPC 响应
    assert.equal(lines.length, 3)
    const byId = new Map(lines.map((item) => [item.id, item]))
    assert.equal(byId.get(1).result.serverInfo.name, 'dsh-dispatch-board')
    assert.equal(typeof byId.get(1).result.instructions, 'string')
    assert.ok(byId.get(1).result.instructions.includes('dispatch_worker'))
    assert.ok(byId.get(1).result.instructions.includes('waitCommand'))
    assert.deepEqual(
      byId.get(2).result.tools.map((t) => t.name),
      [
        'dispatch_worker',
        'wait_tasks',
        'get_task',
        'list_tasks',
        'followup_worker',
        'merge_worktree',
        'update_task',
        'delete_task',
        'switch_worker_model',
        'list_schedules',
        'save_schedule',
        'delete_schedule',
        'run_schedule',
        'stop_worker',
        'list_sops',
        'get_sop',
        'save_sop',
        'delete_sop',
      ],
    )
    assert.equal(byId.get(3).result.isError, false)
    assert.equal(byId.get(3).result.structuredContent.count, 1)
    assert.equal(byId.get(3).result.structuredContent.tasks[0].title, '看板已有任务')

    // 不可达地址时返回可读的 -32000 JSON-RPC 错误（不崩进程、不污染 stdout）
    const errOuts = await forwardJsonRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list' }),
      'http://127.0.0.1:1/taskboard/mcp',
      {
        fetchImpl: async () => {
          throw new Error('ECONNREFUSED')
        },
      },
    )
    assert.equal(errOuts.length, 1)
    const errObj = JSON.parse(errOuts[0])
    assert.equal(errObj.id, 99)
    assert.equal(errObj.error.code, -32000)
    assert.ok(errObj.error.message.includes('DSH_TASKBOARD_MCP_URL'))
  } finally {
    if (server) await new Promise((r) => server.close(r))
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.13.1 MCP 后台无阻塞等待子命令：parseCliArgs / 分片 waitTasksViaHttp / dispatch_worker waitCommand / 真实子进程等待', async () => {
  // 1. CLI 参数解析：支持空格与逗号分隔任务 id、--mode、--timeout、--chunk、--json
  const parsed = parseCliArgs([
    'wait',
    't-10',
    't-11,t-12',
    '--mode',
    'any',
    '--timeout=45000',
    '--chunk',
    '5000',
    '--port',
    '3099',
    '--json',
  ])
  assert.equal(parsed.command, 'wait')
  assert.deepEqual(parsed.waitIds, ['t-10', 't-11', 't-12'])
  assert.equal(parsed.mode, 'any')
  assert.equal(parsed.timeoutMs, 45000)
  assert.equal(parsed.chunkMs, 5000)
  assert.equal(parsed.json, true)
  assert.equal(resolveMcpUrl(parsed, {}), 'http://127.0.0.1:3099/taskboard/mcp')

  // 2. 分片等待：第 1 片超时继续第 2 片，直到 done:true 立即收敛
  let fetchCalls = 0
  let fakeClock = 1000
  const chunkOutcome = await waitTasksViaHttp(['t-1'], 'http://127.0.0.1:3099/taskboard/mcp', {
    timeoutMs: 1000,
    chunkMs: 200,
    nowFn: () => fakeClock,
    fetchImpl: async (_url, init) => {
      fetchCalls += 1
      const req = JSON.parse(init.body)
      assert.equal(req.method, 'tools/call')
      assert.equal(req.params.name, 'wait_tasks')
      assert.ok(req.params.arguments.timeoutMs <= 200)
      fakeClock += 150
      const done = fetchCalls >= 2
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            isError: false,
            content: [{ type: 'text', text: done ? 'done' : 'timeout' }],
            structuredContent: {
              done,
              timedOut: !done,
              mode: 'all',
              tasks: [
                {
                  id: 't-1',
                  title: '分片等待测试',
                  status: done ? 'done' : 'doing',
                  workerRunState: done ? 'ended' : 'running',
                  result: done ? '分片第 2 轮完成' : '',
                },
              ],
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
  })
  assert.equal(fetchCalls, 2)
  assert.equal(chunkOutcome.done, true)
  assert.equal(chunkOutcome.timedOut, false)
  const formatted = formatWaitOutput(chunkOutcome)
  assert.ok(formatted.includes('等待完成'))
  assert.ok(formatted.includes('## t-1 [done/ended] 分片等待测试'))
  assert.ok(formatted.includes('分片第 2 轮完成'))

  // 3. 真实 HTTP Server + dispatch_worker 返回 waitCommand + 真实子进程 `mcp-stdio.mjs wait` 异步唤醒
  const { root, repoDir, boardFile } = makeTempGitRepo('dsh-tb-wait-cli-')
  let server = null
  try {
    const { rt, liveAgents } = createMockRuntime(boardFile)
    server = createServer((req, res) => {
      handleHttp(rt, req, res)
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    const mcpUrl = `http://127.0.0.1:${port}/taskboard/mcp`

    // 通过 HTTP 调一次 dispatch_worker，使 captureHttpPort 捕获端口并验证 waitCommand
    const dispatchRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'disp-1',
        method: 'tools/call',
        params: {
          name: 'dispatch_worker',
          arguments: {
            title: '后台 CLI 等待实测',
            prompt: '修个 bug',
            cwd: repoDir,
            isolateWorktree: false,
          },
        },
      }),
    })
    const dispatchJson = await dispatchRes.json()
    assert.equal(dispatchJson.result.isError, false)
    const dispatched = dispatchJson.result.structuredContent
    assert.equal(dispatched.taskId, 't-1')
    assert.ok(dispatched.waitCommand.includes('bin/mcp-stdio.mjs" wait t-1 --url ' + mcpUrl))
    assert.ok(dispatchJson.result.content[0].text.includes(dispatched.waitCommand))
    assert.equal(buildBackgroundWaitCommand(rt, ['t-1', 't-2']), buildBackgroundWaitCommand(rt, ['t-1', 't-2', 't-1']))

    // 启动真实子进程 `node bin/mcp-stdio.mjs wait t-1 --url <mcpUrl>`，120ms 后模拟 Worker 完成
    const waitPromise = new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [MCP_STDIO_BIN, 'wait', 't-1', '--url', mcpUrl, '--timeout', '15000'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (c) => {
        stdout += c.toString('utf8')
      })
      child.stderr.on('data', (c) => {
        stderr += c.toString('utf8')
      })
      child.on('error', reject)
      child.on('close', (code) => resolve({ code, stdout, stderr }))
    })

    setTimeout(() => {
      const agent = liveAgents.get(dispatched.workerSessionId)
      if (agent) agent.finishTurn('白屏已修复，单测全部通过。', 'completed')
    }, 120)

    const waitRes = await waitPromise
    assert.equal(waitRes.code, 0, `wait 子进程应退出 0，stderr=${waitRes.stderr}`)
    assert.ok(waitRes.stdout.includes('## t-1 [done/ended] 后台 CLI 等待实测'))
    assert.ok(waitRes.stdout.includes('白屏已修复，单测全部通过。'))

    // 再派一条不结束的任务，验证超时退出码为 2
    const disp2Res = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'disp-2',
        method: 'tools/call',
        params: {
          name: 'dispatch_worker',
          arguments: { title: '长跑任务', prompt: '一直跑', cwd: repoDir, isolateWorktree: false },
        },
      }),
    })
    const disp2Json = await disp2Res.json()
    assert.equal(disp2Json.result.structuredContent.taskId, 't-2')

    const timeoutRes = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [MCP_STDIO_BIN, 'wait', 't-2', '--url', mcpUrl, '--timeout', '250', '--chunk', '150'],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (c) => {
        stdout += c.toString('utf8')
      })
      child.stderr.on('data', (c) => {
        stderr += c.toString('utf8')
      })
      child.on('error', reject)
      child.on('close', (code) => resolve({ code, stdout, stderr }))
    })
    assert.equal(timeoutRes.code, 2, `超时应退出码 2，stdout=${timeoutRes.stdout} stderr=${timeoutRes.stderr}`)
    assert.ok(timeoutRes.stdout.includes('等待超时'))
  } finally {
    if (server) await new Promise((r) => server.close(r))
    rmSync(root, { recursive: true, force: true })
  }
})

async function invokeRpc(rt, method, payload = {}) {
  let rawBody = ''
  const req = Readable.from([
    Buffer.from(JSON.stringify({ type: 'client-request', rpcId: 'rpc-1', method, payload }), 'utf8'),
  ])
  req.method = 'POST'
  req.url = '/taskboard/' + method
  req.headers = { 'content-type': 'application/json', host: '127.0.0.1:3099' }
  req.socket = { remoteAddress: '127.0.0.1', localPort: 3099 }
  const res = {
    statusCode: 200,
    setHeader() {},
    end(chunk) {
      rawBody = chunk ? String(chunk) : ''
    },
  }
  await handleHttp(rt, req, res)
  assert.equal(res.statusCode, 200)
  return JSON.parse(rawBody).result
}

test('v0.13.3 直连 Worker 任务归档/删除联动自动归档对话 + 创建时自动命名 + 安全护栏', async () => {
  const { root, repoDir, boardFile } = makeTempGitRepo('dsh-tb-mcp-archive-')
  try {
    const { rt, liveAgents } = createMockRuntime(boardFile)
    const renamedCalls = []
    const archivedCalls = []
    const unarchivedCalls = []
    const archivedSessionIds = []

    // 挂载 rename 与 workspaceRegistry mock
    const origGet = rt.ctx.get
    const baseController = origGet('sessionController')
    baseController.rename = async ({ sessionId, title }) => {
      renamedCalls.push({ sessionId, title })
      const agent = liveAgents.get(sessionId)
      if (agent && agent.session && agent.session.header) agent.session.header.title = title
      return { title }
    }
    const workspaceRegistry = {
      get archivedSessionIds() {
        return archivedSessionIds
      },
      async archiveSession(sessionId, opts) {
        archivedCalls.push({ sessionId, opts })
        if (sessionId === 'unknown-sess') throw new Error('WorkspaceUnknownSessionError: unknown session')
        if (!archivedSessionIds.includes(sessionId)) archivedSessionIds.push(sessionId)
      },
      async unarchiveSession(sessionId) {
        unarchivedCalls.push(sessionId)
        const idx = archivedSessionIds.indexOf(sessionId)
        if (idx >= 0) archivedSessionIds.splice(idx, 1)
      },
    }
    rt.ctx.get = (name) => (name === 'workspaceRegistry' ? workspaceRegistry : origGet(name))

    // 1) dispatch_worker 自动命名对话为 `t-N <title>`
    const d1 = await dispatchDirectWorkerTask(rt, {
      title: '修复导出按钮样式',
      prompt: '修复样式',
      cwd: repoDir,
      isolateWorktree: false,
    })
    assert.equal(renamedCalls.length, 1)
    assert.deepEqual(renamedCalls[0], { sessionId: d1.workerSessionId, title: 't-1 修复导出按钮样式' })

    // 完成 t-1，并通过 update-task 单卡归档 → 自动归档对话
    liveAgents.get(d1.workerSessionId).finishTurn('修复完成')
    const upRes = await invokeRpc(rt, 'update-task', { id: d1.taskId, status: 'archived' })
    assert.equal(upRes.ok, true)
    assert.equal(upRes.value.task.status, 'archived')
    assert.equal(archivedCalls.length, 1)
    assert.deepEqual(archivedCalls[0], { sessionId: d1.workerSessionId, opts: { stopActivity: true } })
    assert.ok(archivedSessionIds.includes(d1.workerSessionId))

    // 2) done 任务的对话若被外部归档后再调用 followup_worker，应自动先 unarchiveSession
    const d2 = await dispatchDirectWorkerTask(rt, {
      title: '补写单测',
      prompt: '补单测',
      cwd: repoDir,
      isolateWorktree: false,
    })
    liveAgents.get(d2.workerSessionId).finishTurn('单测完成')
    await workspaceRegistry.archiveSession(d2.workerSessionId, { stopActivity: true })
    assert.ok(archivedSessionIds.includes(d2.workerSessionId))
    await followupDirectWorkerTask(rt, d2.taskId, '补一个边界用例')
    assert.deepEqual(unarchivedCalls, [d2.workerSessionId])
    assert.equal(archivedSessionIds.includes(d2.workerSessionId), false)
    liveAgents.get(d2.workerSessionId).finishTurn('边界用例已补齐')

    // 3) archive-done 仅自动归档直连 Worker 的对话，不触碰普通组长任务
    const d2b = await dispatchDirectWorkerTask(rt, {
      title: '补写文档',
      prompt: '补文档',
      cwd: repoDir,
      isolateWorktree: false,
    })
    liveAgents.get(d2b.workerSessionId).finishTurn('文档完成')

    const normalTask = addTask(rt.state, { title: '普通组长任务', cwd: repoDir })
    normalTask.status = 'done'
    normalTask.workerSessionId = 'lead-subagent-sess'
    commitBoard(rt.state, boardFile)

    archivedCalls.length = 0
    const archDoneRes = await invokeRpc(rt, 'archive-done', {})
    assert.equal(archDoneRes.ok, true)
    assert.equal(archDoneRes.value.archived, 3)
    assert.deepEqual(
      archivedCalls.map((c) => c.sessionId).sort(),
      [d2.workerSessionId, d2b.workerSessionId].sort(),
    )
    assert.equal(archivedSessionIds.includes('lead-subagent-sess'), false)

    // 3) delete-task 删除直连任务时也自动归档对应对话
    const d3 = await dispatchDirectWorkerTask(rt, {
      title: '临时测试任务',
      prompt: '跑一下',
      cwd: repoDir,
      isolateWorktree: false,
    })
    archivedCalls.length = 0
    const delRes = await invokeRpc(rt, 'delete-task', { id: d3.taskId })
    assert.equal(delRes.ok, true)
    assert.deepEqual(archivedCalls, [{ sessionId: d3.workerSessionId, opts: { stopActivity: true } }])

    // 4) taskboard_update 模型工具归档直连任务时也联动归档对话
    const registeredTools = new Map()
    registerTools({ tools: { register: (def) => registeredTools.set(def.name, def) } }, rt)
    const d4 = await dispatchDirectWorkerTask(rt, {
      title: '工具归档测试',
      prompt: '执行',
      cwd: repoDir,
      isolateWorktree: false,
    })
    liveAgents.get(d4.workerSessionId).finishTurn('ok')
    archivedCalls.length = 0
    await registeredTools.get('taskboard_update').execute({ id: d4.taskId, status: 'archived' })
    assert.deepEqual(archivedCalls, [{ sessionId: d4.workerSessionId, opts: { stopActivity: true } }])

    // 5) 安全护栏：绝不归档主会话、组长会话、仍被其他未归档任务引用的会话，且忽略 unknown session
    rt.state.config.mainSessionId = 'main-sess-protected'
    rt.state.config.workspaceLeads = {
      ws1: { sessionId: 'lead-sess-protected', title: '组长', cwd: repoDir, createdAt: new Date().toISOString() },
    }
    const activeShared = addTask(rt.state, { title: '共享未归档任务', cwd: repoDir })
    activeShared.status = 'doing'
    activeShared.autoDispatch = DIRECT_WORKER_AUTO_MARK
    activeShared.workerSessionId = 'shared-active-sess'

    const fakeArchived = [
      { id: 't-a', status: 'archived', autoDispatch: DIRECT_WORKER_AUTO_MARK, workerSessionId: 'main-sess-protected' },
      { id: 't-b', status: 'archived', autoDispatch: DIRECT_WORKER_AUTO_MARK, workerSessionId: 'lead-sess-protected' },
      { id: 't-c', status: 'archived', autoDispatch: DIRECT_WORKER_AUTO_MARK, workerSessionId: 'shared-active-sess' },
      { id: 't-d', status: 'archived', autoDispatch: DIRECT_WORKER_AUTO_MARK, workerSessionId: d1.workerSessionId }, // 已归档
      { id: 't-e', status: 'archived', autoDispatch: DIRECT_WORKER_AUTO_MARK, workerSessionId: 'unknown-sess' },
      { id: 't-f', status: 'archived', autoDispatch: DIRECT_WORKER_AUTO_MARK, workerSessionId: 'fresh-orphan-sess' },
    ]
    archivedCalls.length = 0
    const guardRes = await archiveDirectWorkerSessions(rt, fakeArchived)
    assert.deepEqual(guardRes.archived, ['fresh-orphan-sess'])
    assert.deepEqual(
      archivedCalls.map((c) => c.sessionId),
      ['unknown-sess', 'fresh-orphan-sess'],
    )

    // 6) workspaceRegistry 尚未就绪时暂存 pendingArchiveWorkerSessionIds，就绪后可补归档
    rt.ctx.get = origGet // 移除 workspaceRegistry
    const deferred = await archiveDirectWorkerSessions(rt, [
      { id: 't-g', status: 'archived', autoDispatch: DIRECT_WORKER_AUTO_MARK, workerSessionId: 'deferred-sess-1' },
    ])
    assert.deepEqual(deferred.archived, [])
    assert.equal(rt.pendingArchiveWorkerSessionIds.has('deferred-sess-1'), true)

    rt.ctx.get = (name) => (name === 'workspaceRegistry' ? workspaceRegistry : origGet(name))
    const drained = await archiveDirectWorkerSessions(rt, [], [...rt.pendingArchiveWorkerSessionIds])
    assert.deepEqual(drained.archived, ['deferred-sess-1'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.13.4 MCP update_task / delete_task / merge_worktree(markDone) 完整管理阻塞卡片 + 联动归档对话', async () => {
  const { root, repoDir, boardFile } = makeTempGitRepo('dsh-tb-mcp-v0134-card-')
  try {
    const { rt, liveAgents } = createMockRuntime(boardFile)
    const archivedSessionIds = []
    const origGet = rt.ctx.get
    const workspaceRegistry = {
      get archivedSessionIds() {
        return archivedSessionIds
      },
      async archiveSession(sessionId) {
        if (!archivedSessionIds.includes(sessionId)) archivedSessionIds.push(sessionId)
      },
    }
    rt.ctx.get = (name) => (name === 'workspaceRegistry' ? workspaceRegistry : origGet(name))

    // 1) 制造冲突阻塞卡，测试防丢护栏（未回收工作树前 update_task 不能直接置 done）
    const d1 = await dispatchDirectWorkerTask(rt, {
      title: '冲突阻塞测试 A',
      prompt: '修改 shared.txt',
      cwd: repoDir,
      autoMerge: true,
    })
    writeFileSync(join(d1.worktreePath, 'shared.txt'), 'line1\nW1\nline3\n', 'utf8')
    writeFileSync(join(repoDir, 'shared.txt'), 'line1\nM1\nline3\n', 'utf8')
    liveAgents.get(d1.workerSessionId).finishTurn('已完成改动')

    const blocked1 = rt.state.tasks.find((t) => t.id === d1.taskId)
    assert.equal(blocked1.status, 'doing')
    assert.ok(blocked1.worktreePath)
    assert.ok(blocked1.lastError)

    const blockedDoneAttempt = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'update_task', arguments: { id: d1.taskId, status: 'done' } },
    })
    assert.equal(blockedDoneAttempt.result.isError, true)
    assert.ok(blockedDoneAttempt.result.content[0].text.includes('未合入'))

    // 调用 merge_worktree(discardOnly:true) 不传 markDone → 保留 doing 并提示可用 update_task
    const discardOnlyRes = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'merge_worktree', arguments: { id: d1.taskId, discardOnly: true } },
    })
    assert.equal(discardOnlyRes.result.isError, false)
    assert.equal(discardOnlyRes.result.structuredContent.cleaned, true)
    assert.equal(discardOnlyRes.result.structuredContent.task.status, 'doing')
    assert.ok(discardOnlyRes.result.content[0].text.includes('update_task'))

    // 再通过 MCP update_task 置 done 并写结论 → 成功结卡并自动清空阻塞报错
    const doneRes = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'update_task',
        arguments: { id: d1.taskId, status: 'done', result: '代码已全部合入并验通' },
      },
    })
    assert.equal(doneRes.result.isError, false)
    assert.equal(doneRes.result.structuredContent.task.status, 'done')
    assert.equal(doneRes.result.structuredContent.task.lastError, '')
    assert.equal(doneRes.result.structuredContent.task.result, '代码已全部合入并验通')

    // 通过 MCP update_task 归档 → 联动自动归档对应 Worker 对话
    const archRes = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'update_task', arguments: { id: d1.taskId, status: 'archived' } },
    })
    assert.equal(archRes.result.isError, false)
    assert.equal(archRes.result.structuredContent.task.status, 'archived')
    assert.equal(archivedSessionIds.includes(d1.workerSessionId), true)

    // 2) merge_worktree(discardOnly:true, markDone:true) 一步丢弃并结卡
    const d2 = await dispatchDirectWorkerTask(rt, {
      title: '一步结卡测试 B',
      prompt: '修改 shared.txt',
      cwd: repoDir,
      autoMerge: true,
    })
    writeFileSync(join(d2.worktreePath, 'shared.txt'), 'line1\nW2\nline3\n', 'utf8')
    liveAgents.get(d2.workerSessionId).finishTurn('改动完成')
    assert.equal(rt.state.tasks.find((t) => t.id === d2.taskId).status, 'doing')

    const oneStepRes = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'merge_worktree', arguments: { id: d2.taskId, discardOnly: true, markDone: true } },
    })
    assert.equal(oneStepRes.result.isError, false)
    assert.equal(oneStepRes.result.structuredContent.task.status, 'done')
    assert.equal(oneStepRes.result.structuredContent.task.lastError, '')

    // 3) 干净合入阻塞卡：手工对齐冲突文件后重跑 merge_worktree → 自动置 done 并清报错
    const d3 = await dispatchDirectWorkerTask(rt, {
      title: '手工解冲突后干净合入 C',
      prompt: '修改 shared.txt',
      cwd: repoDir,
      autoMerge: true,
    })
    writeFileSync(join(d3.worktreePath, 'shared.txt'), 'line1\nW3\nline3\n', 'utf8')
    liveAgents.get(d3.workerSessionId).finishTurn('改动完成')
    assert.equal(rt.state.tasks.find((t) => t.id === d3.taskId).status, 'doing')
    // 将工作树冲突文件与主仓对齐后重跑 merge_worktree
    writeFileSync(join(d3.worktreePath, 'shared.txt'), 'line1\nM1\nline3\n', 'utf8')
    const cleanMergeRes = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'merge_worktree', arguments: { id: d3.taskId } },
    })
    assert.equal(cleanMergeRes.result.isError, false)
    assert.equal(cleanMergeRes.result.structuredContent.conflict, false)
    assert.equal(cleanMergeRes.result.structuredContent.task.status, 'done')
    assert.equal(cleanMergeRes.result.structuredContent.task.lastError, '')

    // 4) MCP delete_task 删除废卡并联动归档对话
    const d4 = await dispatchDirectWorkerTask(rt, {
      title: '作废卡片 D',
      prompt: '测试删除',
      cwd: repoDir,
      isolateWorktree: false,
    })
    const delRes = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'delete_task', arguments: { id: d4.taskId } },
    })
    assert.equal(delRes.result.isError, false)
    assert.equal(delRes.result.structuredContent.deleted, true)
    assert.equal(rt.state.tasks.some((t) => t.id === d4.taskId), false)
    assert.equal(archivedSessionIds.includes(d4.workerSessionId), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.13.4 monorepo 嵌套依赖软链：多级 node_modules 自动软链 + Worker 临时自建嵌套 frontend/node_modules 软链不触发假冲突', async () => {
  const { root, repoDir, boardFile } = makeTempGitRepo('dsh-tb-mcp-nested-nm-')
  try {
    // 构造深层 monorepo 结构：
    //  1) bundled-plugins/ui-automation/frontend/node_modules（主仓已有，期望自动软链进工作树）
    //  2) packages/sub/frontend（主仓无 node_modules，但 Worker 执行期手动建了软链且退出前未删）
    const nestedExisting = join(repoDir, 'bundled-plugins', 'ui-automation', 'frontend')
    const nestedManual = join(repoDir, 'packages', 'sub', 'frontend')
    mkdirSync(nestedExisting, { recursive: true })
    mkdirSync(nestedManual, { recursive: true })
    writeFileSync(join(nestedExisting, 'app.js'), 'export const v = 1\n', 'utf8')
    writeFileSync(join(nestedManual, 'page.js'), 'export const p = 1\n', 'utf8')
    // 刻意只忽略根 /node_modules，模拟真实仓库中子目录 node_modules 软链可能被 git status 捕获的场景
    writeFileSync(join(repoDir, '.gitignore'), '/node_modules/\n', 'utf8')
    git(repoDir, ['add', '.'])
    git(repoDir, ['commit', '-m', 'add nested frontend subprojects'])

    // 主仓已有嵌套依赖目录（未跟踪）
    mkdirSync(join(nestedExisting, 'node_modules', 'vue-like'), { recursive: true })
    writeFileSync(join(nestedExisting, 'node_modules', 'vue-like', 'index.js'), 'export const vue = true\n', 'utf8')

    const { rt, liveAgents } = createMockRuntime(boardFile)
    const d = await dispatchDirectWorkerTask(rt, {
      title: '多级前端子项目改造',
      prompt: '更新 frontend 文件',
      cwd: repoDir,
      autoMerge: true,
    })

    // 1) 主仓已有的 3 级嵌套 node_modules 应已自动软链进工作树
    const autoLinkedNm = join(d.worktreePath, 'bundled-plugins', 'ui-automation', 'frontend', 'node_modules')
    assert.equal(lstatSync(autoLinkedNm).isSymbolicLink(), true)
    assert.equal(existsSync(join(autoLinkedNm, 'vue-like', 'index.js')), true)

    // 2) 模拟 Worker 自己又在另一嵌套目录建了临时 frontend/node_modules 软链且退出前没删
    const manualLinkedNm = join(d.worktreePath, 'packages', 'sub', 'frontend', 'node_modules')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    symlinkSync(join(repoDir, 'node_modules'), manualLinkedNm, linkType)
    assert.equal(lstatSync(manualLinkedNm).isSymbolicLink(), true)

    // Worker 改业务代码后直接结束（不手动删软链）
    writeFileSync(join(d.worktreePath, 'bundled-plugins', 'ui-automation', 'frontend', 'app.js'), 'export const v = 2\n', 'utf8')
    writeFileSync(join(d.worktreePath, 'packages', 'sub', 'frontend', 'page.js'), 'export const p = 2\n', 'utf8')
    liveAgents.get(d.workerSessionId).finishTurn('两处前端已更新')

    // 断言：零假冲突、直接自动合入并变 done、主仓原有依赖完好无损
    const finalTask = rt.state.tasks.find((t) => t.id === d.taskId)
    assert.equal(finalTask.status, 'done')
    assert.equal(finalTask.lastError, '')
    assert.equal(finalTask.worktreePath, null)
    assert.equal(readFileSync(join(nestedExisting, 'app.js'), 'utf8').replace(/\r\n/g, '\n'), 'export const v = 2\n')
    assert.equal(readFileSync(join(nestedManual, 'page.js'), 'utf8').replace(/\r\n/g, '\n'), 'export const p = 2\n')
    assert.equal(existsSync(join(nestedExisting, 'node_modules', 'vue-like', 'index.js')), true)
    assert.equal(existsSync(join(repoDir, 'node_modules', 'dummy-pkg', 'index.js')), true)
    assert.equal(existsSync(join(nestedManual, 'node_modules')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
