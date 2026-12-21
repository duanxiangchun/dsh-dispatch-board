import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CONFLICT_RENUDGE_INTERVAL_MS,
  DEFAULT_STALE_CHECK_MINUTES,
  DIRECT_WORKER_AUTO_MARK,
  MAX_CONFLICT_NUDGES_PER_VERSION,
  MAX_STALE_NUDGES_PER_VERSION,
  addTask,
  applyTaskUpdate,
  commitBoard,
  createEmptyBoard,
  inspectIdleDoingCards,
  normalizeConfig,
  notifyLeadOfWorktreeConflict,
  taskHasInFlightSubtasks,
  workspaceKeyForCwd,
} from '../lib/index.js'

function createWatchdogRuntime(extraServices = {}) {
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
    ...extraServices,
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

test('v0.8.2/v0.8.3 normalizeConfig：staleCheckMinutes 默认 5 分钟，单状态最多提醒 1 次省 Token', () => {
  assert.equal(normalizeConfig({}).staleCheckMinutes, DEFAULT_STALE_CHECK_MINUTES)
  assert.equal(MAX_STALE_NUDGES_PER_VERSION, 1)
  assert.equal(normalizeConfig({ staleCheckMinutes: 0 }).staleCheckMinutes, 0)
  assert.equal(normalizeConfig({ staleCheckMinutes: 10 }).staleCheckMinutes, 10)
  assert.equal(normalizeConfig({ staleCheckMinutes: 1440 }).staleCheckMinutes, 1440)
  assert.equal(normalizeConfig({ staleCheckMinutes: -5 }).staleCheckMinutes, DEFAULT_STALE_CHECK_MINUTES)
  assert.equal(normalizeConfig({ staleCheckMinutes: 99999 }).staleCheckMinutes, DEFAULT_STALE_CHECK_MINUTES)
})

test('v0.8.3 省 Token 巡检：无异常卡片直接跳过零调用，仅异常 doing 卡片单次触发组长', async () => {
  const { root, workDirA, workDirB, rt, makeAgent, leadA, leadB } = createWatchdogRuntime()
  try {
    const t0 = new Date(2026, 11, 12, 12, 0, 0, 0).getTime()

    // 空看板或全部 todo/done → 0 次触发、0 Token
    addTask(rt.state, { title: '正常待开始任务', cwd: workDirA }, t0)
    const clean = await inspectIdleDoingCards(rt, { now: t0 + 10 * 60 * 1000 })
    assert.equal(clean.checked, 0)
    assert.equal(clean.nudged, 0)
    assert.equal(leadA.received.length, 0)

    // 1) t-2：干完活但忘记移卡（worker 已 ended，静置 6 分钟）→ 异常，提醒 leadA
    const t1 = addTask(rt.state, { title: '修复超时后忘记移卡', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, t1.id, { status: 'doing' }, t0)
    t1.workerRunState = 'ended'
    t1.workerSessionId = 'worker-done-1'
    t1.updatedAt = new Date(t0).toISOString()

    // 2) t-3：组长标了 doing 却没收尾（workerRunState=null，静置 6 分钟）→ 同工作区合并成 1 条消息提醒 leadA
    const t2 = addTask(rt.state, { title: '改完文档忘置 done', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, t2.id, { status: 'doing' }, t0)
    t2.updatedAt = new Date(t0).toISOString()

    // 3) 有在跑的 worker → 正常跳过
    const t3 = addTask(rt.state, { title: '正在干活的卡片', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, t3.id, { status: 'doing' }, t0)
    makeAgent('worker-live-3', workDirA, 'running')
    t3.workerSessionId = 'worker-live-3'
    t3.workerRunState = 'running'
    t3.updatedAt = new Date(t0).toISOString()

    // 4) worker 正在 llm/retry 重试 → 正常跳过
    const t4 = addTask(rt.state, { title: '正在重试模型的卡片', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, t4.id, { status: 'doing' }, t0)
    t4.workerSessionId = 'worker-retry-4'
    rt.retryingSessions.set('worker-retry-4', { retry: 2 })
    t4.updatedAt = new Date(t0).toISOString()

    // 5) 已标 needsUser=true 等用户回复 → 正常跳过
    const t5 = addTask(rt.state, { title: '等待用户决策', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, t5.id, { status: 'doing', needsUser: true, question: '选方案 A 还是 B？' }, t0)
    t5.updatedAt = new Date(t0).toISOString()

    // 6) MCP 直连纯 Worker 卡 → 绕过 DSH 组长，绝不唤醒组长白耗 Token
    const tDirect = addTask(rt.state, { title: 'MCP 直连卡', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, tDirect.id, { status: 'doing' }, t0)
    tDirect.autoDispatch = DIRECT_WORKER_AUTO_MARK
    tDirect.updatedAt = new Date(t0).toISOString()

    // 7) 父任务名下还有 doing 子卡在跑 → 正常跳过
    const t6 = addTask(rt.state, { title: '并行拆片父卡', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, t6.id, { status: 'doing' }, t0)
    t6.updatedAt = new Date(t0).toISOString()
    const t7 = addTask(rt.state, { title: '子卡 1', cwd: workDirA, parentTaskId: t6.id }, t0)
    applyTaskUpdate(rt.state, t7.id, { status: 'doing' }, t0)
    makeAgent('worker-sub-7', workDirA, 'running')
    t7.workerSessionId = 'worker-sub-7'
    t7.workerRunState = 'running'
    t7.updatedAt = new Date(t0).toISOString()

    // 8) repo-b 组长正忙 → 跳过不打断
    const t8 = addTask(rt.state, { title: 'B 仓闲置卡', cwd: workDirB }, t0)
    applyTaskUpdate(rt.state, t8.id, { status: 'doing' }, t0)
    t8.updatedAt = new Date(t0).toISOString()
    leadB.status = 'running'

    // 未满 5 分钟 → 跳过
    const early = await inspectIdleDoingCards(rt, { now: t0 + 4 * 60 * 1000 })
    assert.equal(early.nudged, 0)
    assert.equal(leadA.received.length, 0)

    // 满 6 分钟 → 仅异常的 t1 + t2 合并成 1 条消息提醒 leadA
    const run1 = await inspectIdleDoingCards(rt, { now: t0 + 6 * 60 * 1000 })
    assert.equal(run1.nudged, 2)
    assert.equal(run1.leadsNotified, 1)
    assert.equal(run1.skippedBusyLeads, 1)
    assert.deepEqual(run1.taskIds.sort(), [t1.id, t2.id].sort())
    assert.equal(leadA.received.length, 1)
    assert.equal(leadB.received.length, 0)
    const msgText = leadA.received[0].content[0].text
    assert.match(msgText, /修复超时后忘记移卡/)
    assert.match(msgText, /改完文档忘置 done/)
    assert.doesNotMatch(msgText, /MCP 直连卡/)
    assert.doesNotMatch(msgText, /正在干活的卡片/)
    assert.doesNotMatch(msgText, /正在重试模型的卡片/)
    assert.doesNotMatch(msgText, /等待用户决策/)
    assert.doesNotMatch(msgText, /并行拆片父卡/)

    // 同一未变更状态不再重复提醒（省 Token，哪怕过了 1 小时也不刷屏）
    const repeat = await inspectIdleDoingCards(rt, { now: t0 + 60 * 60 * 1000 })
    assert.equal(repeat.nudged, 0)
    assert.equal(leadA.received.length, 1)

    // 一旦卡片有新更新后再次静置超 5 分钟 → 重新允许单次提醒
    t1.updatedAt = new Date(t0 + 61 * 60 * 1000).toISOString()
    const afterUpdate = await inspectIdleDoingCards(rt, { now: t0 + 67 * 60 * 1000 })
    assert.equal(afterUpdate.nudged, 1)
    assert.deepEqual(afterUpdate.taskIds, [t1.id])
    assert.equal(leadA.received.length, 2)

    // 关闭自动巡检（0）后自动不触发，手动 force:true 仍可即时核查
    rt.state.config.staleCheckMinutes = 0
    leadB.status = 'idle'
    assert.equal((await inspectIdleDoingCards(rt, { now: t0 + 90 * 60 * 1000 })).nudged, 0)
    const forced = await inspectIdleDoingCards(rt, { now: t0 + 90 * 60 * 1000, force: true, cwd: workDirB })
    assert.equal(forced.nudged, 1)
    assert.deepEqual(forced.taskIds, [t8.id])
    assert.equal(leadB.received.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.8.3 未绑定 workerSessionId 但组长名下有在跑子 Agent 时不误报；自动巡检不冷启动离线组长', async () => {
  let createCalled = 0
  const runningChildId = 'sub-running-1'
  const ctxExtras = {
    subagents: {
      listDescendants: async (parentId) => (parentId === 'lead-a' ? [{ id: runningChildId, name: 'slice-a' }] : []),
    },
    sessionController: {
      create: async () => {
        createCalled += 1
        return { sessionId: 'cold-lead' }
      },
    },
  }
  const { root, workDirA, workDirB, rt, liveAgents, makeAgent, leadA } = createWatchdogRuntime(ctxExtras)
  try {
    const t0 = new Date(2026, 11, 12, 12, 0, 0, 0).getTime()
    // repo-a：卡片未写 workerSessionId，但 lead-a 名下有 running 子 Agent → 正常跳过
    makeAgent(runningChildId, workDirA, 'running')
    const tUnbound = addTask(rt.state, { title: '未绑定子会话但实际在跑', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, tUnbound.id, { status: 'doing' }, t0)
    tUnbound.updatedAt = new Date(t0).toISOString()

    // repo-b：组长离线（不在 liveAgents 里）→ 自动巡检绝不冷启动新组长会话
    liveAgents.delete('lead-b')
    const tOfflineLead = addTask(rt.state, { title: '离线组长遗留卡', cwd: workDirB }, t0)
    applyTaskUpdate(rt.state, tOfflineLead.id, { status: 'doing' }, t0)
    tOfflineLead.updatedAt = new Date(t0).toISOString()

    const res = await inspectIdleDoingCards(rt, { now: t0 + 10 * 60 * 1000 })
    assert.equal(res.nudged, 0)
    assert.equal(res.offlineLeads, 1)
    assert.equal(leadA.received.length, 0)
    assert.equal(createCalled, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.11.2 巡检回归修复：子卡全 done 未归档的父卡必须检出；UUID 组长兜底查找；不被他卡在跑 Worker 遮蔽', async () => {
  const runningOtherWorker = 'worker-for-other-card'
  const ctxExtras = {
    subagents: {
      listDescendants: async (parentId) =>
        parentId === 'lead-a' ? [{ id: runningOtherWorker, name: 'other-slice' }] : [],
    },
  }
  const { root, workDirA, workDirB, rt, makeAgent, leadA, leadB } = createWatchdogRuntime(ctxExtras)
  try {
    const t0 = new Date(2026, 11, 15, 21, 0, 0, 0).getTime()

    // 1) 父卡名下 2 张子卡全部处于 done（未归档）→ 父卡停在 doing 超过 5 分钟必须被检出！
    const parentDoneSubs = addTask(rt.state, { title: 'UI 自动化语义消歧父卡', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, parentDoneSubs.id, { status: 'doing' }, t0)
    parentDoneSubs.updatedAt = new Date(t0).toISOString()

    const sub1 = addTask(rt.state, { title: '切片 A', cwd: workDirA, parentTaskId: parentDoneSubs.id }, t0)
    applyTaskUpdate(rt.state, sub1.id, { status: 'doing' }, t0)
    applyTaskUpdate(rt.state, sub1.id, { status: 'done', result: 'ok' }, t0)
    const sub2 = addTask(rt.state, { title: '合并验证', cwd: workDirA, parentTaskId: parentDoneSubs.id }, t0)
    applyTaskUpdate(rt.state, sub2.id, { status: 'doing' }, t0)
    applyTaskUpdate(rt.state, sub2.id, { status: 'done', result: 'ok' }, t0)

    assert.equal(taskHasInFlightSubtasks(rt.state, parentDoneSubs.id), false)

    // 2) 另一张正在跑的卡片绑定了 runningOtherWorker，不得遮蔽未绑定 workerSessionId 的 parentDoneSubs
    const otherActive = addTask(rt.state, { title: '另一张正在跑的卡', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, otherActive.id, { status: 'doing' }, t0)
    makeAgent(runningOtherWorker, workDirA, 'running')
    otherActive.workerSessionId = runningOtherWorker
    otherActive.workerRunState = 'running'
    otherActive.updatedAt = new Date(t0).toISOString()

    // 3) repo-b 组长以 UUID key 存在 config.workspaceLeads（而 workspaceKeyForCwd 退回路径），仍能按归一化 cwd 找到 leadB
    rt.state.config.workspaceLeads = {
      [workspaceKeyForCwd(rt.ctx, workDirA)]: { sessionId: leadA.id, cwd: workDirA, title: 'repo-a' },
      'uuid-ws-b-9999': { sessionId: leadB.id, cwd: workDirB, title: 'repo-b' },
    }
    const orphanB = addTask(rt.state, { title: 'UUID 工作区遗留卡', cwd: workDirB }, t0)
    applyTaskUpdate(rt.state, orphanB.id, { status: 'doing' }, t0)
    orphanB.updatedAt = new Date(t0).toISOString()

    const res = await inspectIdleDoingCards(rt, { now: t0 + 6 * 60 * 1000 })
    assert.equal(res.nudged, 2)
    assert.deepEqual(res.taskIds.sort(), [parentDoneSubs.id, orphanB.id].sort())
    assert.equal(leadA.received.length, 1)
    assert.match(leadA.received[0].content[0].text, /名下 2 张子卡已全部完成但父卡未收尾/)
    assert.equal(leadB.received.length, 1)
    assert.match(leadB.received[0].content[0].text, /UUID 工作区遗留卡/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.12.2 合入冲突即时通知组长 + 阶梯跟进（30m 第 2 次）+ 仍未解决自动升级 needsUser 防卡 8 小时', async () => {
  const { root, workDirA, rt, leadA } = createWatchdogRuntime()
  try {
    assert.equal(MAX_CONFLICT_NUDGES_PER_VERSION, 2)
    assert.equal(CONFLICT_RENUDGE_INTERVAL_MS, 30 * 60 * 1000)

    const t0 = new Date(2026, 11, 21, 0, 0, 0, 0).getTime()
    const conflictCard = addTask(rt.state, { title: '还原话筒原样式', cwd: workDirA }, t0)
    applyTaskUpdate(rt.state, conflictCard.id, { status: 'doing' }, t0)
    conflictCard.workerRunState = 'ended'
    conflictCard.worktreePath = join(root, 'wt', conflictCard.id)
    conflictCard.worktreeBranch = 'taskboard/' + conflictCard.id
    conflictCard.lastError = '已合入 2 个无冲突文件；4 个文件冲突需组长处理：QuickChat.tsx'
    conflictCard.updatedAt = new Date(t0).toISOString()

    // 1) 冲突发生瞬间立刻通知空闲组长（算第 1 次提醒）
    const immediate = await notifyLeadOfWorktreeConflict(rt, conflictCard, conflictCard.lastError, t0)
    assert.equal(immediate, true)
    assert.equal(leadA.received.length, 1)
    assert.match(leadA.received[0].content[0].text, /合入冲突待处理/)
    assert.match(leadA.received[0].content[0].text, /还原话筒原样式/)

    // 2) 10 分钟内不重复刷屏
    const early = await inspectIdleDoingCards(rt, { now: t0 + 10 * 60 * 1000 })
    assert.equal(early.nudged, 0)
    assert.equal(early.escalated, 0)

    // 3) 31 分钟后仍未解决 → 第 2 次阶梯提醒组长
    const second = await inspectIdleDoingCards(rt, { now: t0 + 31 * 60 * 1000 })
    assert.equal(second.nudged, 1)
    assert.equal(leadA.received.length, 2)

    // 4) 又过了 31 分钟（62 分钟总计）仍未解决 → 自动升级为 needsUser:true 交给用户拍板，绝不静默卡 8 小时
    const escalated = await inspectIdleDoingCards(rt, { now: t0 + 62 * 60 * 1000 })
    assert.equal(escalated.escalated, 1)
    assert.equal(conflictCard.needsUser, true)
    assert.match(conflictCard.question, /合入隔离工作树/)
    assert.equal(conflictCard.questionOptions.length, 3)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
