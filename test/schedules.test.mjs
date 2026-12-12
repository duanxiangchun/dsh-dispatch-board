import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BoardError,
  WORKER_PRESET_ID,
  addSchedule,
  applyScheduleUpdate,
  applyTaskUpdate,
  buildScheduleTaskNote,
  buildSnapshot,
  commitBoard,
  computeNextScheduleRun,
  createEmptyBoard,
  deleteSchedule,
  executeScheduleOnce,
  handleMcpRpcMessage,
  hasActiveTaskForSchedule,
  loadBoardFromDisk,
  normalizeDailyTime,
  parseSopVerifyOutcome,
  processDueSchedules,
  registerTools,
  settleDirectWorker,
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

test('v0.8.1 结构化 SOP（steps / verify / onVerifyFail）拼接与 VERIFY_STATUS 解析', () => {
  const sched = {
    id: 's-9',
    title: '每 30 分钟日志巡检',
    steps: '1. 查近 30 分钟错误日志\n2. 排查新增 5xx',
    verify: '- 校验脚本退出码 0\n- 核心接口健康检查 200',
    onVerifyFail: 'needs-user',
    note: '',
  }
  const leadNote = buildScheduleTaskNote(sched, { directWorker: false })
  assert.match(leadNote, /【定时 SOP：s-9 · 每 30 分钟日志巡检】/)
  assert.match(leadNote, /## 执行流程/)
  assert.match(leadNote, /## 独立验证标准/)
  assert.match(leadNote, /## 验证不通过处理/)
  assert.doesNotMatch(leadNote, /VERIFY_STATUS/)

  const workerPrompt = buildScheduleTaskNote(sched, { directWorker: true })
  assert.match(workerPrompt, /VERIFY_STATUS: PASS/)
  assert.match(workerPrompt, /VERIFY_STATUS: FAIL/)

  // 兼容旧版自由文本 note
  assert.equal(buildScheduleTaskNote({ id: 's-1', title: '旧 SOP', steps: '', verify: '', note: '纯文本步骤' }), '纯文本步骤')

  // VERIFY_STATUS 解析（支持反引号 / 列表前缀 / 多次出现取最后一次）
  assert.deepEqual(parseSopVerifyOutcome('全部通过\nVERIFY_STATUS: PASS'), { status: 'PASS', reason: '' })
  assert.deepEqual(
    parseSopVerifyOutcome('说明里提过 `VERIFY_STATUS: PASS`\n最终结论：\n- `VERIFY_STATUS: FAIL：健康检查 503`'),
    { status: 'FAIL', reason: '健康检查 503' },
  )
  assert.deepEqual(parseSopVerifyOutcome('普通回复没有标记'), { status: 'UNKNOWN', reason: '' })
})

test('v0.8.1 直连 Worker 定时 SOP 验收门禁：needs-user / retry-once / record-error / PASS', async () => {
  const { root, workDir, rt, liveAgents } = createScheduleTestRuntime()
  try {
    // 1) needs-user：验证失败不置 done，立即标 needsUser:true 进「待你处理」
    const s1 = addSchedule(rt.state, {
      title: '接口巡检 SOP',
      steps: '1. 检查 /health',
      verify: '返回 200',
      onVerifyFail: 'needs-user',
      cwd: workDir,
      executionMode: 'direct-worker',
    })
    const run1 = await executeScheduleOnce(rt, s1, { manual: true })
    const sid1 = run1.task.workerSessionId
    const settled1 = settleDirectWorker(rt, sid1, {
      stopReason: 'completed',
      result: '检测失败\nVERIFY_STATUS: FAIL：/health 返回 503',
    })
    assert.equal(settled1.verifyFailed, true)
    assert.equal(settled1.escalatedToUser, true)
    const t1 = rt.state.tasks.find((t) => t.id === run1.task.id)
    assert.equal(t1.status, 'doing')
    assert.equal(t1.needsUser, true)
    assert.match(t1.question, /接口巡检 SOP.*\/health 返回 503/)
    assert.equal(t1.questionOptions.length, 3)
    assert.equal(t1.lastError, '')

    // 2) retry-once：首次 FAIL 自动追发重试 1 次；第 2 次仍 FAIL 时升级「待你处理」
    const s2 = addSchedule(rt.state, {
      title: '单测巡检 SOP',
      steps: '1. 跑单测',
      verify: 'node --test 全绿',
      onVerifyFail: 'retry-once',
      cwd: workDir,
      executionMode: 'direct-worker',
    })
    const run2 = await executeScheduleOnce(rt, s2, { manual: true })
    const sid2 = run2.task.workerSessionId
    const agent2 = liveAgents.get(sid2)
    assert.equal(agent2.received.length, 1)

    const firstSettle = settleDirectWorker(rt, sid2, {
      stopReason: 'completed',
      result: '单测有 1 项失败\nVERIFY_STATUS: FAIL：auth.test.mjs 失败',
    })
    assert.equal(firstSettle.verifyFailed, true)
    assert.equal(firstSettle.retrying, true)
    // 等待异步 followupDirectWorkerTask 完成投递
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(agent2.received.length, 2)
    assert.equal(rt.directWorkers.has(sid2), true)

    const secondSettle = settleDirectWorker(rt, sid2, {
      stopReason: 'completed',
      result: '重试后仍失败\nVERIFY_STATUS: FAIL：端口占用导致失败',
    })
    assert.equal(secondSettle.verifyFailed, true)
    assert.equal(secondSettle.escalatedToUser, true)
    const t2 = rt.state.tasks.find((t) => t.id === run2.task.id)
    assert.equal(t2.needsUser, true)
    assert.match(t2.question, /已自动重试 1 次仍未通过/)

    // 3) record-error：FAIL 时记进 lastError 并置 done（不阻塞下一周期）
    const s3 = addSchedule(rt.state, {
      title: '静默巡检 SOP',
      steps: '1. 查磁盘',
      verify: '剩余空间 > 20%',
      onVerifyFail: 'record-error',
      cwd: workDir,
      executionMode: 'direct-worker',
    })
    const run3 = await executeScheduleOnce(rt, s3, { manual: true })
    const settled3 = settleDirectWorker(rt, run3.task.workerSessionId, {
      stopReason: 'completed',
      result: '磁盘剩余 12%\nVERIFY_STATUS: FAIL：磁盘剩余空间不足',
    })
    assert.equal(settled3.verifyFailed, true)
    const t3 = rt.state.tasks.find((t) => t.id === run3.task.id)
    assert.equal(t3.status, 'done')
    assert.equal(t3.needsUser, false)
    assert.match(t3.lastError, /磁盘剩余空间不足/)

    // 4) PASS：正常置 done 且清空 lastError
    const run4 = await executeScheduleOnce(rt, s1, { manual: true })
    const settled4 = settleDirectWorker(rt, run4.task.workerSessionId, {
      stopReason: 'completed',
      result: '全部正常\nVERIFY_STATUS: PASS',
    })
    assert.equal(settled4.verifyFailed, undefined)
    const t4 = rt.state.tasks.find((t) => t.id === run4.task.id)
    assert.equal(t4.status, 'done')
    assert.equal(t4.needsUser, false)
    assert.equal(t4.lastError, '')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.8.1 组长模型工具（taskboard_schedule_*）全流程 + worker 权限拦截 + MCP 定时工具', async () => {
  const { root, workDir, rt } = createScheduleTestRuntime()
  try {
    const registered = new Map()
    registerTools({ tools: { register: (def) => registered.set(def.name, def) } }, rt)
    for (const name of [
      'taskboard_schedule_list',
      'taskboard_schedule_save',
      'taskboard_schedule_delete',
      'taskboard_schedule_run',
    ]) {
      assert.equal(registered.has(name), true, '缺少工具 ' + name)
    }

    const leadExec = {
      agent: { session: { id: 'lead-1', header: { id: 'lead-1', cwd: workDir, agentPreset: 'taskboard-dispatch' } } },
    }
    const workerExec = {
      agent: { session: { id: 'wk-1', header: { id: 'wk-1', cwd: workDir, agentPreset: WORKER_PRESET_ID } } },
    }

    // 1) worker 调用所有定时 SOP 工具均被严格拦截
    for (const name of ['taskboard_schedule_list', 'taskboard_schedule_save', 'taskboard_schedule_delete', 'taskboard_schedule_run']) {
      await assert.rejects(
        () => Promise.resolve().then(() => registered.get(name).execute({ id: 's-1', title: '偷建' }, workerExec)),
        /无权操作定时 SOP/,
      )
    }

    // 2) 组长创建结构化 SOP（默认继承当前会话 cwd）
    const created = await registered.get('taskboard_schedule_save').execute(
      {
        title: '每 30 分钟代码健康巡检',
        steps: '1. 检查未提交变更\n2. 扫错误日志',
        verify: '运行 node --test 全部通过',
        onVerifyFail: 'retry-once',
        intervalMinutes: 30,
      },
      leadExec,
    )
    assert.equal(created.action, 'created')
    assert.equal(created.schedule.id, 's-1')
    assert.equal(created.schedule.cwd, workDir)
    assert.equal(created.schedule.onVerifyFail, 'retry-once')

    // 3) 组长列出并修改该 SOP
    const listed = await registered.get('taskboard_schedule_list').execute({}, leadExec)
    assert.equal(listed.count, 1)
    assert.equal(listed.schedules[0].verify, '运行 node --test 全部通过')

    const updated = await registered.get('taskboard_schedule_save').execute(
      { id: 's-1', verify: '运行 npm test 且退出码 0', onVerifyFail: 'needs-user' },
      leadExec,
    )
    assert.equal(updated.action, 'updated')
    assert.equal(updated.schedule.verify, '运行 npm test 且退出码 0')
    assert.equal(updated.schedule.onVerifyFail, 'needs-user')

    // 4) 组长立即试跑该 SOP（生成的卡片包含结构化执行流程与验证标准）
    const ran = await registered.get('taskboard_schedule_run').execute({ id: 's-1' }, leadExec)
    assert.equal(ran.skipped, false)
    assert.equal(ran.task.status, 'todo')
    assert.match(ran.task.note, /## 执行流程/)
    assert.match(ran.task.note, /## 独立验证标准/)

    // 5) MCP 工具同样支持读写删与试跑
    const mcpList = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_schedules', arguments: {} },
    })
    assert.equal(mcpList.result.isError, false)
    assert.equal(mcpList.result.structuredContent.count, 1)

    const mcpSave = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'save_schedule',
        arguments: {
          title: 'MCP 每日构建 SOP',
          steps: '1. 拉取依赖并构建',
          verify: '构建产物存在',
          kind: 'daily',
          dailyTime: '08:00',
          cwd: workDir,
        },
      },
    })
    assert.equal(mcpSave.result.isError, false)
    assert.equal(mcpSave.result.structuredContent.schedule.id, 's-2')

    // 6) 删除
    const del = await registered.get('taskboard_schedule_delete').execute({ id: 's-1' }, leadExec)
    assert.equal(del.deleted.id, 's-1')
    const mcpDel = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'delete_schedule', arguments: { id: 's-2' } },
    })
    assert.equal(mcpDel.result.isError, false)
    assert.equal(rt.state.schedules.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
