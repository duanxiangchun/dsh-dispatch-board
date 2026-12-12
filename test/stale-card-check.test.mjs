import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_STALE_CHECK_MINUTES,
  MAX_STALE_NUDGES_PER_VERSION,
  addTask,
  applyTaskUpdate,
  commitBoard,
  createEmptyBoard,
  inspectIdleDoingCards,
  normalizeConfig,
  workspaceKeyForCwd,
} from '../lib/index.js'

function createWatchdogRuntime() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-tb-stale-'))
  const workDirA = join(root, 'repo-a')
  const workDirB = join(root, 'repo-b')
  mkdirSync(workDirA, { recursive: true })
  mkdirSync(workDirB, { recursive: true })
  const boardFile = join(root, 'board.json')

  const liveAgents = new Map()
  const makeAgent = (id, cwd, status = 'idle') => {
    const ag = {
      id,
      status,
      session: { id, header: { id, cwd } },
      received: [],
      followup(msg) {
        this.received.push(msg)
      },
    }
    liveAgents.set(id, ag)
    return ag
  }

  const leadA = makeAgent('lead-a', workDirA, 'idle')
  const leadB = makeAgent('lead-b', workDirB, 'idle')

  const services = {
    agents: {
      get: (id) => liveAgents.get(id),
      roots: () => [...liveAgents.values()],
    },
    sessions: {
      flush: async () => true,
    },
  }
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
  }

  const state = createEmptyBoard()
  state.config.workspaceLeads[workspaceKeyForCwd(ctx, workDirA)] = {
    sessionId: leadA.id,
    cwd: workDirA,
    title: 'repo-a',
  }
  state.config.workspaceLeads[workspaceKeyForCwd(ctx, workDirB)] = {
    sessionId: leadB.id,
    cwd: workDirB,
    title: 'repo-b',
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
    staleCardChecks: new Map(),
    poll: { running: false },
  }
  return { root, workDirA, workDirB, rt, liveAgents, makeAgent, leadA, leadB }
}

test('v0.8.2 normalizeConfig：staleCheckMinutes 默认 5 分钟，支持 0 关闭与 0..1440 范围校验', () => {
  assert.equal(normalizeConfig({}).staleCheckMinutes, DEFAULT_STALE_CHECK_MINUTES)
  assert.equal(normalizeConfig({ staleCheckMinutes: 0 }).staleCheckMinutes, 0)
  assert.equal(normalizeConfig({ staleCheckMinutes: 10 }).staleCheckMinutes, 10)
  assert.equal(normalizeConfig({ staleCheckMinutes: 1440 }).staleCheckMinutes, 1440)
  assert.equal(normalizeConfig({ staleCheckMinutes: -5 }).staleCheckMinutes, DEFAULT_STALE_CHECK_MINUTES)
  assert.equal(normalizeConfig({ staleCheckMinutes: 99999 }).staleCheckMinutes, DEFAULT_STALE_CHECK_MINUTES)
})

test('v0.8.2 闲置 doing 卡片巡检：5 分钟无在跑任务合并提醒组长，不打扰在跑/重试/提问/子卡活跃/忙碌组长', async () => {
  const { root, workDirA, workDirB, rt, makeAgent, leadA, leadB } = createWatchdogRuntime()
  try {
    const t0 = new Date(2026, 11, 12, 12, 0, 0, 0).getTime()

    // 1) t-1：干完活但忘记移卡（worker 已 ended，静置 6 分钟）→ 应该提醒 leadA
    const t1 = addTask(rt.state, { title: '修复超时后忘记移卡', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, t1.id, { status: 'doing' }, t0)
    t1.workerRunState = 'ended'
    t1.workerSessionId = 'worker-done-1'
    t1.updatedAt = new Date(t0).toISOString()

    // 2) t-2：组长小活直办标了 doing 却没收尾（workerRunState=null，静置 6 分钟）→ 同工作区合并到同一条消息里提醒 leadA
    const t2 = addTask(rt.state, { title: '改完文档忘置 done', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, t2.id, { status: 'doing' }, t0)
    t2.updatedAt = new Date(t0).toISOString()

    // 3) t-3：有在跑的 worker → 绝不误报
    const t3 = addTask(rt.state, { title: '正在干活的卡片', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, t3.id, { status: 'doing' }, t0)
    makeAgent('worker-live-3', workDirA, 'running')
    t3.workerSessionId = 'worker-live-3'
    t3.workerRunState = 'running'
    t3.updatedAt = new Date(t0).toISOString()

    // 4) t-4：worker 正在 llm/retry 重试 → 绝不误报
    const t4 = addTask(rt.state, { title: '正在重试模型的卡片', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, t4.id, { status: 'doing' }, t0)
    t4.workerSessionId = 'worker-retry-4'
    rt.retryingSessions.set('worker-retry-4', { retry: 2 })
    t4.updatedAt = new Date(t0).toISOString()

    // 5) t-5：已标 needsUser=true 等用户回复 → 绝不误报
    const t5 = addTask(rt.state, { title: '等待用户决策', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, t5.id, { status: 'doing', needsUser: true, question: '选方案 A 还是 B？' }, t0)
    t5.updatedAt = new Date(t0).toISOString()

    // 6) t-6：父任务名下还有 doing 子卡 t-7（在跑）→ 父卡不算闲置
    const t6 = addTask(rt.state, { title: '并行拆片父卡', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, t6.id, { status: 'doing' }, t0)
    t6.updatedAt = new Date(t0).toISOString()
    const t7 = addTask(rt.state, { title: '子卡 1', cwd: workDirA, parentTaskId: t6.id }, t0)
    applyTaskUpdate(rt.state, t7.id, { status: 'doing' }, t0)
    makeAgent('worker-sub-7', workDirA, 'running')
    t7.workerSessionId = 'worker-sub-7'
    t7.workerRunState = 'running'
    t7.updatedAt = new Date(t0).toISOString()

    // 7) t-8：在 repo-b，但 leadB 当前正忙（status='running'）→ 跳过不打断
    const t8 = addTask(rt.state, { title: 'B 仓闲置卡', cwd: workDirB }, t0)
    applyTaskUpdate(rt.state, t8.id, { status: 'doing' }, t0)
    t8.updatedAt = new Date(t0).toISOString()
    leadB.status = 'running'

    // 还没满 5 分钟（4 分钟时）→ 不提醒
    const early = await inspectIdleDoingCards(rt, { now: t0 + 4 * 60 * 1000 })
    assert.equal(early.nudged, 0)
    assert.equal(leadA.received.length, 0)

    // 满 6 分钟 → 仅 t-1 与 t-2 合并成 1 条消息提醒 leadA；leadB 忙碌被跳过
    const run1 = await inspectIdleDoingCards(rt, { now: t0 + 6 * 60 * 1000 })
    assert.equal(run1.nudged, 2)
    assert.equal(run1.leadsNotified, 1)
    assert.equal(run1.skippedBusyLeads, 1)
    assert.deepEqual(run1.taskIds.sort(), [t1.id, t2.id].sort())
    assert.equal(leadA.received.length, 1)
    assert.equal(leadB.received.length, 0)
    const msgText = leadA.received[0].content[0].text
    assert.match(msgText, /【任务看板 · 闲置卡片巡检】/)
    assert.match(msgText, /修复超时后忘记移卡/)
    assert.match(msgText, /改完文档忘置 done/)
    assert.doesNotMatch(msgText, /正在干活的卡片/)
    assert.doesNotMatch(msgText, /正在重试模型的卡片/)
    assert.doesNotMatch(msgText, /等待用户决策/)
    assert.doesNotMatch(msgText, /并行拆片父卡/)

    // 冷却期内（1 分钟后）不重复刷屏
    const cooldown = await inspectIdleDoingCards(rt, { now: t0 + 7 * 60 * 1000 })
    assert.equal(cooldown.nudged, 0)
    assert.equal(leadA.received.length, 1)

    // 最多提醒 MAX_STALE_NUDGES_PER_VERSION (3) 次，超过上限后不再刷屏
    for (let i = 2; i <= MAX_STALE_NUDGES_PER_VERSION; i += 1) {
      const next = await inspectIdleDoingCards(rt, { now: t0 + (6 + (i - 1) * 6) * 60 * 1000 })
      assert.equal(next.nudged, 2)
    }
    assert.equal(leadA.received.length, MAX_STALE_NUDGES_PER_VERSION)
    const capped = await inspectIdleDoingCards(rt, { now: t0 + 60 * 60 * 1000 })
    assert.equal(capped.nudged, 0)
    assert.equal(leadA.received.length, MAX_STALE_NUDGES_PER_VERSION)

    // 配置设为 0（关闭）时自动巡检不触发，但手动 force:true 仍可立即巡检
    rt.state.config.staleCheckMinutes = 0
    leadB.status = 'idle'
    const disabled = await inspectIdleDoingCards(rt, { now: t0 + 90 * 60 * 1000 })
    assert.equal(disabled.nudged, 0)

    const forced = await inspectIdleDoingCards(rt, { now: t0 + 90 * 60 * 1000, force: true, cwd: workDirB })
    assert.equal(forced.nudged, 1)
    assert.deepEqual(forced.taskIds, [t8.id])
    assert.equal(leadB.received.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
