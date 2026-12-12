import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BoardError,
  addSchedule,
  applyScheduleUpdate,
  applyTaskUpdate,
  buildSnapshot,
  commitBoard,
  computeNextScheduleRun,
  createEmptyBoard,
  deleteSchedule,
  executeScheduleOnce,
  hasActiveTaskForSchedule,
  loadBoardFromDisk,
  normalizeDailyTime,
  processDueSchedules,
} from '../lib/index.js'

function createScheduleTestRuntime() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-tb-sched-'))
  const workDir = join(root, 'repo')
  mkdirSync(workDir, { recursive: true })
  const boardFile = join(root, 'board.json')

  const liveAgents = new Map()
  const createdSessions = []
  let seq = 0

  const services = {
    agents: {
      get: (id) => liveAgents.get(id),
      roots: () => [...liveAgents.values()],
    },
    sessions: {
      flush: async () => true,
    },
    sessionController: {
      create: async (opts) => {
        createdSessions.push(opts)
        const sid = 'sched-dw-' + String(++seq)
        const agent = {
          id: sid,
          status: 'idle',
          session: { id: sid, header: { id: sid, cwd: opts.cwd } },
          received: [],
          followup(msg) {
            this.received.push(msg)
            this.status = 'running'
          },
          whenIdle: () => new Promise(() => {}),
        }
        liveAgents.set(sid, agent)
        return { sessionId: sid }
      },
    },
  }

  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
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
  return { root, workDir, boardFile, rt, createdSessions, liveAgents }
}

test('v0.8.0 normalizeDailyTime 与 computeNextScheduleRun：支持每隔 N 分钟与每天固定时间（过点顺延明天）', () => {
  assert.equal(normalizeDailyTime('9:05'), '09:05')
  assert.equal(normalizeDailyTime('23:59'), '23:59')
  assert.equal(normalizeDailyTime('25:00'), '09:00')
  assert.equal(normalizeDailyTime('bad'), '09:00')

  const base = new Date(2026, 11, 12, 10, 0, 0, 0).getTime()
  const nextInt = computeNextScheduleRun({ enabled: true, kind: 'interval', intervalMinutes: 30 }, base)
  assert.equal(Date.parse(nextInt), base + 30 * 60 * 1000)

  // 今天 14:30 尚未到 → 返回今天 14:30
  const nextToday = computeNextScheduleRun({ enabled: true, kind: 'daily', dailyTime: '14:30' }, base)
  const dToday = new Date(nextToday)
  assert.equal(dToday.getDate(), 12)
  assert.equal(dToday.getHours(), 14)
  assert.equal(dToday.getMinutes(), 30)

  // 今天 09:00 已过 → 返回明天 09:00
  const nextTomorrow = computeNextScheduleRun({ enabled: true, kind: 'daily', dailyTime: '09:00' }, base)
  const dTom = new Date(nextTomorrow)
  assert.equal(dTom.getDate(), 13)
  assert.equal(dTom.getHours(), 9)
  assert.equal(dTom.getMinutes(), 0)

  // 暂停状态返回 null
  assert.equal(computeNextScheduleRun({ enabled: false, kind: 'interval', intervalMinutes: 30 }, base), null)
})

test('v0.8.0 定时 SOP CRUD、落盘恢复与防堆积（skipIfActive）+ 休眠单次防风暴补跑', async () => {
  const { root, workDir, boardFile, rt } = createScheduleTestRuntime()
  try {
    const t0 = new Date(2026, 11, 12, 10, 0, 0, 0).getTime()
    const sched = addSchedule(
      rt.state,
      {
        title: '每 30 分钟巡检线上告警 SOP',
        note: '1. 查错误日志\n2. 核对接口耗时',
        cwd: workDir,
        kind: 'interval',
        intervalMinutes: 30,
        skipIfActive: true,
      },
      t0,
    )
    assert.equal(sched.id, 's-1')
    assert.equal(sched.executionMode, 'lead')
    assert.equal(Date.parse(sched.nextRunAt), t0 + 30 * 60 * 1000)

    commitBoard(rt.state, boardFile)
    const reloaded = loadBoardFromDisk(boardFile)
    assert.equal(reloaded.state.schedules.length, 1)
    assert.equal(reloaded.state.schedules[0].title, '每 30 分钟巡检线上告警 SOP')
    assert.equal(buildSnapshot(rt).schedules.length, 1)

    // 1) 未到点不触发
    const early = await processDueSchedules(rt, t0 + 29 * 60 * 1000)
    assert.equal(early.triggered, 0)
    assert.equal(rt.state.tasks.length, 0)

    // 2) 电脑休眠错过 5 小时后唤醒 → 只触发 1 次（防风暴），并把 nextRunAt 锚定到唤醒时间 + 30 分钟
    const wakeAt = t0 + 5 * 60 * 60 * 1000
    const due = await processDueSchedules(rt, wakeAt)
    assert.equal(due.triggered, 1)
    assert.equal(rt.state.tasks.length, 1)
    const createdTask = rt.state.tasks[0]
    assert.equal(createdTask.source, 'schedule')
    assert.equal(createdTask.scheduleId, 's-1')
    assert.equal(createdTask.status, 'todo')
    assert.equal(createdTask.note, '1. 查错误日志\n2. 核对接口耗时')
    assert.equal(sched.runCount, 1)
    assert.equal(sched.lastTaskId, createdTask.id)
    assert.equal(Date.parse(sched.nextRunAt), wakeAt + 30 * 60 * 1000)
    assert.equal(hasActiveTaskForSchedule(rt.state, 's-1'), true)

    // 3) 30 分钟后再次到点，但上一张卡仍在 todo → skipIfActive 跳过本轮、不堆积重复卡
    const tNext = wakeAt + 31 * 60 * 1000
    const skipped = await processDueSchedules(rt, tNext)
    assert.equal(skipped.skipped, 1)
    assert.equal(skipped.triggered, 0)
    assert.equal(rt.state.tasks.length, 1)
    assert.equal(sched.lastSkipReason, 'active-task')
    assert.equal(Date.parse(sched.nextRunAt), tNext + 30 * 60 * 1000)

    // 4) 上一张卡完成后再到期 → 正常生成新卡
    applyTaskUpdate(rt.state, createdTask.id, { status: 'doing' }, tNext + 500)
    applyTaskUpdate(rt.state, createdTask.id, { status: 'done', result: '一切正常' }, tNext + 1000)
    assert.equal(hasActiveTaskForSchedule(rt.state, 's-1'), false)
    const resumed = await processDueSchedules(rt, tNext + 31 * 60 * 1000)
    assert.equal(resumed.triggered, 1)
    assert.equal(rt.state.tasks.length, 2)
    assert.equal(sched.runCount, 2)

    // 5) 暂停后到期不再触发；手动 executeScheduleOnce(manual=true) 仍可调试触发
    applyScheduleUpdate(rt.state, 's-1', { enabled: false }, tNext + 32 * 60 * 1000)
    assert.equal(sched.nextRunAt, null)
    const manualRes = await executeScheduleOnce(rt, sched, { manual: true, now: tNext + 33 * 60 * 1000 })
    assert.equal(manualRes.skipped, false)
    assert.equal(rt.state.tasks.length, 3)

    // 6) 删除定时计划不影响已生成的历史任务
    deleteSchedule(rt.state, 's-1')
    assert.equal(rt.state.schedules.length, 0)
    assert.equal(rt.state.tasks.length, 3)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.8.0 定时 SOP 支持直连纯 Worker 模式（executionMode=direct-worker）及参数校验', async () => {
  const { root, workDir, rt, createdSessions } = createScheduleTestRuntime()
  try {
    assert.throws(
      () => addSchedule(rt.state, { title: '缺 cwd', executionMode: 'direct-worker' }),
      (err) => err instanceof BoardError && err.code === 'bad-request',
    )
    const sched = addSchedule(rt.state, {
      title: '每日构建巡检',
      note: '跑 npm test 并回报结果',
      cwd: workDir,
      kind: 'daily',
      dailyTime: '08:30',
      executionMode: 'direct-worker',
    })
    const res = await executeScheduleOnce(rt, sched, { manual: true })
    assert.equal(res.skipped, false)
    assert.equal(createdSessions.length, 1)
    assert.equal(createdSessions[0].agentPreset, 'taskboard-worker')
    assert.equal(res.task.status, 'doing')
    assert.equal(res.task.source, 'schedule')
    assert.equal(res.task.scheduleId, sched.id)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
