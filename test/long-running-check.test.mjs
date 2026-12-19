import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_LONG_RUNNING_CHECK_MINUTES,
  DIRECT_WORKER_AUTO_MARK,
  MAX_LONG_RUNNING_NUDGES_PER_RUN,
  addTask,
  applyTaskUpdate,
  commitBoard,
  createEmptyBoard,
  inspectLongRunningDoingCards,
  normalizeConfig,
  workspaceKeyForCwd,
} from '../lib/index.js'

function createRuntime() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-tb-longrun-'))
  const workDirA = join(root, 'repo-a')
  mkdirSync(workDirA, { recursive: true })
  const boardFile = join(root, 'board.json')
  const liveAgents = new Map()
  const makeAgent = (id, cwd, status = 'idle', modelEvent = null) => {
    const ag = {
      id,
      status,
      session: {
        id,
        header: { id, cwd },
        events: modelEvent ? [modelEvent] : [],
      },
      received: [],
      followup(msg) {
        this.received.push(msg)
      },
    }
    liveAgents.set(id, ag)
    return ag
  }
  const leadA = makeAgent('lead-a', workDirA, 'idle')
  const services = {
    agents: {
      get: (id) => liveAgents.get(id),
      roots: () => [...liveAgents.values()],
    },
    sessions: {
      flush: async () => true,
    },
  }
  const ctx = { get: (name) => services[name], on: () => () => {} }
  const state = createEmptyBoard()
  state.config.workspaceLeads[workspaceKeyForCwd(ctx, workDirA)] = {
    sessionId: leadA.id,
    cwd: workDirA,
    title: 'repo-a',
  }
  commitBoard(state, boardFile)
  const rt = {
    ctx,
    filePath: boardFile,
    state,
    warnings: [],
    directWorkers: new Map(),
    taskWaiters: new Set(),
    retryingSessions: new Map(),
    sessionLastActivity: new Map(),
    longRunningChecks: new Map(),
    poll: { running: false },
  }
  return { root, workDirA, rt, makeAgent, leadA }
}

test('v0.12.1 normalizeConfig：longRunningCheckMinutes 默认 10 分钟、支持 0 关闭与越界回退', () => {
  assert.equal(normalizeConfig({}).longRunningCheckMinutes, DEFAULT_LONG_RUNNING_CHECK_MINUTES)
  assert.equal(DEFAULT_LONG_RUNNING_CHECK_MINUTES, 10)
  assert.equal(normalizeConfig({ longRunningCheckMinutes: 0 }).longRunningCheckMinutes, 0)
  assert.equal(normalizeConfig({ longRunningCheckMinutes: 15 }).longRunningCheckMinutes, 15)
  assert.equal(normalizeConfig({ longRunningCheckMinutes: 1440 }).longRunningCheckMinutes, 1440)
  assert.equal(normalizeConfig({ longRunningCheckMinutes: -1 }).longRunningCheckMinutes, 10)
  assert.equal(normalizeConfig({ longRunningCheckMinutes: 9999 }).longRunningCheckMinutes, 10)
})

test('v0.12.1 长耗时任务巡检：9 分钟跳过、10 分钟触发组长查看、区分活跃与重试、防刷屏与省 Token', async () => {
  const { root, workDirA, rt, makeAgent, leadA } = createRuntime()
  try {
    const t0 = new Date(2026, 11, 19, 12, 0, 0, 0).getTime()

    // 1) 在跑卡（带模型与最后活跃时间）
    const tRun = addTask(rt.state, { title: '大型重构任务', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, tRun.id, { status: 'doing' }, t0)
    tRun.startedAt = new Date(t0).toISOString()
    tRun.workerSessionId = 'wk-run-1'
    makeAgent('wk-run-1', workDirA, 'running', {
      type: 'model/selection',
      data: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    })
    rt.sessionLastActivity.set('wk-run-1', t0 + 3 * 60 * 1000)

    // 2) 重试卡死卡
    const tRetry = addTask(rt.state, { title: '卡在限流重试的任务', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, tRetry.id, { status: 'doing' }, t0)
    tRetry.startedAt = new Date(t0).toISOString()
    tRetry.workerSessionId = 'wk-retry-2'
    rt.retryingSessions.set('wk-retry-2', { retry: 4, message: '429 rate limit' })

    // 3) 应跳过：MCP 直连 / 非在跑闲置卡 / needsUser
    const tDirect = addTask(rt.state, { title: 'MCP 直连卡', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, tDirect.id, { status: 'doing' }, t0)
    tDirect.autoDispatch = DIRECT_WORKER_AUTO_MARK
    tDirect.startedAt = new Date(t0).toISOString()
    tDirect.workerSessionId = 'wk-direct-3'
    makeAgent('wk-direct-3', workDirA, 'running')

    const tIdle = addTask(rt.state, { title: '已停下来的闲置卡', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, tIdle.id, { status: 'doing' }, t0)
    tIdle.startedAt = new Date(t0).toISOString()

    const tAsk = addTask(rt.state, { title: '等用户回复的卡', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, tAsk.id, { status: 'doing', needsUser: true, question: '选哪个？' }, t0)
    tAsk.startedAt = new Date(t0).toISOString()
    tAsk.workerSessionId = 'wk-ask-4'
    makeAgent('wk-ask-4', workDirA, 'running')

    // 9 分钟 → 0 触发、0 Token
    const res9 = await inspectLongRunningDoingCards(rt, { now: t0 + 9 * 60 * 1000 })
    assert.equal(res9.nudged, 0)
    assert.equal(leadA.received.length, 0)

    // 10 分钟 → 合并提醒 leadA 查看 tRun + tRetry
    const res10 = await inspectLongRunningDoingCards(rt, { now: t0 + 10 * 60 * 1000 })
    assert.equal(res10.nudged, 2)
    assert.deepEqual(res10.taskIds.sort(), [tRun.id, tRetry.id].sort())
    assert.equal(leadA.received.length, 1)
    const msg = leadA.received[0].content[0].text
    assert.match(msg, /大型重构任务/)
    assert.match(msg, /已运行约 10 分钟/)
    assert.match(msg, /距上次活跃约 7 分钟/)
    assert.match(msg, /deepseek\/deepseek-reasoner \(high\)/)
    assert.match(msg, /卡在限流重试的任务/)
    assert.match(msg, /正在重试第 4 次/)
    assert.match(msg, /429 rate limit/)
    assert.doesNotMatch(msg, /MCP 直连卡/)
    assert.doesNotMatch(msg, /已停下来的闲置卡/)
    assert.doesNotMatch(msg, /等用户回复的卡/)

    // 11 分钟（冷却期内）→ 不重复刷屏
    const res11 = await inspectLongRunningDoingCards(rt, { now: t0 + 11 * 60 * 1000 })
    assert.equal(res11.nudged, 0)
    assert.equal(leadA.received.length, 1)

    // 20 分钟 → 允许第 2 次（也是本轮最后 1 次）跟进提醒
    const res20 = await inspectLongRunningDoingCards(rt, { now: t0 + 20 * 60 * 1000 })
    assert.equal(res20.nudged, MAX_LONG_RUNNING_NUDGES_PER_RUN)
    assert.equal(leadA.received.length, 2)

    // 35 分钟 → 已达上限（2 次），不再消耗 Token
    const res35 = await inspectLongRunningDoingCards(rt, { now: t0 + 35 * 60 * 1000 })
    assert.equal(res35.nudged, 0)
    assert.equal(leadA.received.length, 2)

    // 设 0 关闭后彻底不触发
    rt.state.config.longRunningCheckMinutes = 0
    rt.longRunningChecks.clear()
    const resOff = await inspectLongRunningDoingCards(rt, { now: t0 + 60 * 60 * 1000 })
    assert.equal(resOff.nudged, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
