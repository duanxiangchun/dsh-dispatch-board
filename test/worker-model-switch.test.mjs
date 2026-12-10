import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  addTask,
  buildSnapshot,
  commitBoard,
  createEmptyBoard,
  dispatchDirectWorkerTask,
  handleMcpRpcMessage,
  listAvailableModels,
  normalizeConfig,
  normalizeWorkerModel,
  registerDirectWorkerHooks,
  registerWorkerModelHooks,
  switchAllWorkersModel,
} from '../lib/index.js'

function createMockEnv() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-tb-wm-'))
  const workDir = join(root, 'repo')
  mkdirSync(workDir, { recursive: true })
  const boardFile = join(root, 'board.json')

  const listeners = new Map()
  const liveAgents = new Map()
  const descendantsByLead = new Map()
  let seq = 0

  const emit = (name, ...args) => {
    const set = listeners.get(name)
    if (!set) return
    for (const fn of [...set]) fn(...args)
  }

  function makeAgent(id, initialModel = { provider: 'bad-provider', model: 'dead-model' }) {
    let selectedModel = initialModel ? { ...initialModel } : undefined
    let resolveIdle = null
    const session = { id, header: { id, cwd: workDir }, messages: [] }
    const agent = {
      id,
      status: 'idle',
      session,
      inbox: { hasPending: false },
      selectedHistory: [],
      cancelledCalls: [],
      followupMessages: [],
      model: {
        current: () => (selectedModel ? { ...selectedModel } : undefined),
        select: (sel) => {
          selectedModel = { ...sel }
          agent.selectedHistory.push({ ...sel })
          emit('session/event', session, { type: 'model/selection', data: { ...sel } })
        },
      },
      cancel(cause, opts) {
        this.cancelledCalls.push({ cause, opts })
        // 模拟 DSH kick() 中 abort 后同步切 idle，若随后立刻 followup 则再醒来
        this._aborted = true
      },
      followup(msg) {
        this.followupMessages.push(msg)
        this.inbox.hasPending = true
        if (this._aborted) {
          this._aborted = false
          // 模拟 kick() finally：先发一次短暂 idle（此时 inbox.hasPending === true），再同步 wakeDriver 变 running
          this.status = 'idle'
          emit('agent/status', { agent: this, status: 'idle' })
        }
        this.status = 'running'
        this._idlePromise = new Promise((r) => {
          resolveIdle = r
        })
        emit('agent/status', { agent: this, status: 'running' })
      },
      whenIdle() {
        return this._idlePromise || Promise.resolve()
      },
      finishTurn(text) {
        this.inbox.hasPending = false
        const msg = { role: 'assistant', content: [{ type: 'text', text }] }
        session.messages.push(msg)
        emit('session/event', session, { type: 'assistant/message', data: { message: msg } })
        emit('session/event', session, { type: 'turn/end', data: { stopReason: 'completed' } })
        this.status = 'idle'
        emit('agent/status', { agent: this, status: 'idle' })
        if (resolveIdle) {
          const r = resolveIdle
          resolveIdle = null
          r()
        }
      },
    }
    liveAgents.set(id, agent)
    return agent
  }

  const services = {
    agents: {
      get: (id) => liveAgents.get(id),
      roots: () => [...liveAgents.values()],
    },
    subagents: {
      listDescendants: async (leadId) => descendantsByLead.get(leadId) || [],
    },
    sessions: {
      flush: async () => true,
    },
    llm: {
      listProviders: () => [
        { id: 'deepseek', name: 'DeepSeek' },
        { id: 'broken-prov', name: 'Broken' },
        { id: 'ollama', name: 'Ollama Local' },
      ],
      listModels: async (pid) => {
        if (pid === 'broken-prov') throw new Error('provider offline')
        if (pid === 'deepseek') return [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }, { id: 'deepseek-reasoner', name: 'DeepSeek R1' }]
        if (pid === 'ollama') return [{ id: 'qwen3:32b', name: 'Qwen3 32B' }]
        return []
      },
      resolveModelInfo: async (pid, mid) => {
        if (pid === 'deepseek' && mid === 'deepseek-reasoner') {
          return {
            reasoning: {
              defaultEffort: 'medium',
              efforts: [
                { id: 'low', name: 'Low' },
                { id: 'medium', name: 'Medium' },
                { id: 'high', name: 'High' },
              ],
            },
          }
        }
        return {}
      },
      resolveCallConfig: async (sel) => {
        if (sel.model === 'non-existent') throw new Error('unknown model')
        return { config: sel }
      },
    },
    sessionController: {
      create: async () => {
        const sid = 'dw-' + String(++seq)
        makeAgent(sid)
        return { sessionId: sid }
      },
    },
  }

  const ctx = {
    get: (name) => services[name],
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(fn)
      return () => listeners.get(name)?.delete(fn)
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
    retryingSessions: new Map(),
    poll: { running: false },
  }
  registerDirectWorkerHooks(ctx, rt)
  registerWorkerModelHooks(ctx, rt)

  return { root, workDir, boardFile, rt, emit, liveAgents, descendantsByLead, makeAgent }
}

test('v0.7.0 normalizeWorkerModel / normalizeConfig 与 listAvailableModels 容错分组', async () => {
  assert.equal(normalizeWorkerModel(null), null)
  assert.equal(normalizeWorkerModel({ provider: 'deepseek', model: '' }), null)
  assert.deepEqual(normalizeWorkerModel({ provider: ' deepseek ', model: ' deepseek-chat ' }), {
    provider: 'deepseek',
    model: 'deepseek-chat',
  })
  assert.equal(normalizeConfig({}).workerModel, null)
  assert.deepEqual(normalizeConfig({ workerModel: { provider: 'ollama', model: 'qwen3:32b' } }).workerModel, {
    provider: 'ollama',
    model: 'qwen3:32b',
  })

  const env = createMockEnv()
  try {
    const groups = await listAvailableModels(env.rt.ctx)
    assert.equal(groups.length, 2, '异常 provider 被跳过，其余正常返回')
    assert.equal(groups[0].id, 'deepseek')
    assert.equal(groups[0].models.length, 2)
    assert.equal(groups[0].models[0].reasoning, undefined)
    assert.equal(groups[0].models[1].reasoning.defaultEffort, 'medium')
    assert.deepEqual(
      groups[0].models[1].reasoning.efforts.map((e) => e.id),
      ['low', 'medium', 'high'],
    )
    assert.equal(groups[1].id, 'ollama')
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('v0.7.0 看板切换 Worker 模型：正常在跑下一次请求切过去（不打断），重试卡死的自动 cancel+followup 秒级复活，支持强制中断', async () => {
  const env = createMockEnv()
  try {
    const lead = env.makeAgent('lead-1', { provider: 'deepseek', model: 'deepseek-reasoner' })
    const healthyWorker = env.makeAgent('w-healthy', { provider: 'bad', model: 'old' })
    const stuckWorker = env.makeAgent('w-stuck', { provider: 'bad', model: 'old' })
    healthyWorker.status = 'running'
    stuckWorker.status = 'running'

    const t1 = addTask(env.rt.state, { title: '健康任务', cwd: env.workDir })
    t1.status = 'doing'
    t1.workerSessionId = 'w-healthy'
    t1.dispatchedSessionId = lead.id
    const t2 = addTask(env.rt.state, { title: '卡死重试任务', cwd: env.workDir })
    t2.status = 'doing'
    t2.workerSessionId = 'w-stuck'
    t2.dispatchedSessionId = lead.id
    commitBoard(env.rt.state, env.boardFile)

    // 模拟 w-stuck 陷入 llm/retry 重试退避
    env.emit('session/event', stuckWorker.session, {
      type: 'llm/retry',
      data: { retry: 4, provider: 'bad', failure: { code: '503', message: 'model unavailable' } },
    })
    const snapBefore = buildSnapshot(env.rt)
    assert.equal(snapBefore.retryingSessions['w-stuck'].retry, 4)
    assert.equal(snapBefore.retryingSessions['w-healthy'], undefined)

    // 看板设置切换全局 Worker 模型为 deepseek/deepseek-chat（默认 interruptRunning=false）
    const res = await switchAllWorkersModel(env.rt, { provider: 'deepseek', model: 'deepseek-chat' })
    assert.deepEqual(res.workerModel, { provider: 'deepseek', model: 'deepseek-chat' })
    assert.equal(res.applied, 2)
    assert.equal(res.interrupted, 1, '只自动中断了正在重试卡死的 w-stuck')

    // 确认 w-healthy 只调用了 model.select（不打断当前步骤，下次请求自动切换）
    assert.deepEqual(healthyWorker.model.current(), { provider: 'deepseek', model: 'deepseek-chat' })
    assert.equal(healthyWorker.cancelledCalls.length, 0)
    assert.equal(healthyWorker.followupMessages.length, 0)

    // 确认 w-stuck 既换了模型，又立刻 cancel({keepInbox:true}) + followup 续跑，且重试标记已清
    assert.deepEqual(stuckWorker.model.current(), { provider: 'deepseek', model: 'deepseek-chat' })
    assert.equal(stuckWorker.cancelledCalls.length, 1)
    assert.deepEqual(stuckWorker.cancelledCalls[0].opts, { keepInbox: true })
    assert.equal(stuckWorker.followupMessages.length, 1)
    assert.equal(buildSnapshot(env.rt).retryingSessions['w-stuck'], undefined)

    // 确认组长本身没被改模型
    assert.deepEqual(lead.model.current(), { provider: 'deepseek', model: 'deepseek-reasoner' })

    // 点击「立即中断在跑生效」（interruptRunning: true）→ 连 healthyWorker 也立即打断切过去
    const forced = await switchAllWorkersModel(env.rt, { provider: 'ollama', model: 'qwen3:32b' }, { interruptRunning: true })
    assert.equal(forced.applied, 2)
    assert.equal(forced.interrupted, 2)
    assert.equal(healthyWorker.cancelledCalls.length, 1)
    assert.deepEqual(healthyWorker.model.current(), { provider: 'ollama', model: 'qwen3:32b' })
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('v0.7.0 新派 subagent 与直连 Worker 自动继承看板全局 Worker 模型；直连 Worker 中断切换不误判 aborted 收尾', async () => {
  const env = createMockEnv()
  try {
    await switchAllWorkersModel(env.rt, { provider: 'deepseek', model: 'deepseek-chat' })

    // 1) 新启动 subagent 触发 subagent/start → 自动套用 config.workerModel
    const subChild = env.makeAgent('sub-new', { provider: 'old', model: 'old-m' })
    env.emit('subagent/start', { id: 'sub-new', local: true })
    assert.deepEqual(subChild.model.current(), { provider: 'deepseek', model: 'deepseek-chat' })

    // 2) 新派直连 Worker 自动套用 config.workerModel
    const d = await dispatchDirectWorkerTask(env.rt, {
      title: '直连任务',
      prompt: '执行测试',
      cwd: env.workDir,
      isolateWorktree: false,
    })
    const dwAgent = env.liveAgents.get(d.workerSessionId)
    assert.deepEqual(dwAgent.model.current(), { provider: 'deepseek', model: 'deepseek-chat' })

    // 3) 模拟直连 Worker 陷入重试 → 通过 MCP switch_worker_model 切换模型立即解救，不误判 aborted
    env.emit('session/event', dwAgent.session, {
      type: 'llm/retry',
      data: { retry: 2, provider: 'deepseek', failure: { message: 'rate limit' } },
    })
    const mcpReply = await handleMcpRpcMessage(env.rt, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'switch_worker_model', arguments: { provider: 'ollama', model: 'qwen3:32b' } },
    })
    assert.equal(mcpReply.result.isError, false)
    assert.equal(mcpReply.result.structuredContent.interrupted, 1)

    // 卡片仍保持 doing（绝不能因短暂 idle 误收敛为 failed/aborted）
    const midTask = env.rt.state.tasks.find((t) => t.id === d.taskId)
    assert.equal(midTask.status, 'doing')
    assert.equal(midTask.workerRunState, 'running')

    // 换新模型后顺利跑完 → 自动收敛为 done
    dwAgent.finishTurn('新模型已顺利完成任务')
    const doneTask = env.rt.state.tasks.find((t) => t.id === d.taskId)
    assert.equal(doneTask.status, 'done')
    assert.ok(doneTask.result.includes('新模型已顺利完成任务'))
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('v0.7.0 跟随组长模式（workerModel=null）：手动切换组长模型时自动联动并解救名下重试中的 Worker', async () => {
  const env = createMockEnv()
  try {
    const lead = env.makeAgent('lead-auto', { provider: 'bad', model: 'dead' })
    const worker = env.makeAgent('w-child', { provider: 'bad', model: 'dead' })
    worker.status = 'running'

    env.rt.state.config.workspaceLeads = {
      ws1: { sessionId: lead.id, title: '组长', cwd: env.workDir, createdAt: new Date().toISOString() },
    }
    const task = addTask(env.rt.state, { title: '组长派出的卡', cwd: env.workDir })
    task.status = 'doing'
    task.dispatchedSessionId = lead.id
    task.workerSessionId = worker.id
    commitBoard(env.rt.state, env.boardFile)

    env.emit('session/event', worker.session, {
      type: 'llm/retry',
      data: { retry: 3, provider: 'bad', failure: { message: '502 bad gateway' } },
    })

    // 用户手动切换组长模型 → 触发 session/event model/selection → 自动同步并解救 w-child
    lead.model.select({ provider: 'deepseek', model: 'deepseek-chat' })
    await new Promise((r) => setTimeout(r, 30))

    assert.deepEqual(worker.model.current(), { provider: 'deepseek', model: 'deepseek-chat' })
    assert.equal(worker.cancelledCalls.length, 1)
    assert.equal(worker.followupMessages.length, 1)
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})
