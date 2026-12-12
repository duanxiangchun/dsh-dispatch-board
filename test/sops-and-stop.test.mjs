import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BoardError,
  WORKER_PRESET_ID,
  addSchedule,
  addSop,
  addTask,
  applySopUpdate,
  applyTaskUpdate,
  buildDispatchText,
  buildDefaultSopGraph,
  buildSnapshot,
  collectSessionModels,
  commitBoard,
  compileSopGraphToFields,
  createEmptyBoard,
  deleteSop,
  executeScheduleOnce,
  handleMcpRpcMessage,
  listMatchingSops,
  loadBoardFromDisk,
  normalizeSopGraph,
  registerTools,
  sopBrief,
  stopTaskWorker,
} from '../lib/index.js'

function createRuntime() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-tb-v010-'))
  const workDirA = join(root, 'repo-a')
  const workDirB = join(root, 'repo-b')
  mkdirSync(workDirA, { recursive: true })
  mkdirSync(workDirB, { recursive: true })
  const boardFile = join(root, 'board.json')

  const liveAgents = new Map()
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
  return { root, workDirA, workDirB, boardFile, rt, liveAgents }
}

test('v0.10.0 SOP 流程库 CRUD、作用域匹配（全局+工作区）、落盘恢复与日常派发目录注入', () => {
  const { root, workDirA, workDirB, boardFile, rt } = createRuntime()
  try {
    const sGlobal = addSop(rt.state, {
      title: '发版前全量验收 SOP',
      when: '准备发版、打 tag、提 PR 前检查',
      steps: '1. 检查版本与变更日志\n2. 跑全量单测',
      verify: 'node --test 全绿且 git status 干净',
      onVerifyFail: 'needs-user',
      cwd: null,
    })
    const sRepoA = addSop(rt.state, {
      title: 'A 仓 5xx 告警排查',
      when: '接口返回 502/503 或线上告警',
      steps: '1. 查近 30 分钟错误日志',
      verify: '核心健康检查返回 200',
      onVerifyFail: 'retry-once',
      cwd: workDirA,
    })
    addSop(rt.state, {
      title: 'B 仓专属 SOP',
      when: '仅 B 仓适用',
      steps: '1. 检查 B 仓配置',
      cwd: workDirB,
    })
    assert.equal(sGlobal.id, 'sop-1')
    assert.equal(sRepoA.id, 'sop-2')

    // 落盘并重新读取
    commitBoard(rt.state, boardFile)
    const reloaded = loadBoardFromDisk(boardFile)
    assert.equal(reloaded.state.sops.length, 3)
    assert.equal(reloaded.state.nextSopId, 4)
    assert.equal(buildSnapshot(rt).sops.length, 3)

    // repo-a 匹配全局 + repo-a（不含 repo-b）
    const matchedA = listMatchingSops(rt.state, workDirA)
    assert.deepEqual(matchedA.map((s) => s.id), ['sop-1', 'sop-2'])

    // 派发普通任务时附带极简 SOP 目录；无 SOP 时不增加任何内容
    const task = addTask(rt.state, { title: '排查支付接口 502', cwd: workDirA })
    const textWithSop = buildDispatchText(task, Date.now(), { sops: matchedA })
    assert.match(textWithSop, /可用 SOP 流程参考/)
    assert.match(textWithSop, /sop-2 A 仓 5xx 告警排查（适用：接口返回 502\/503 或线上告警）/)
    assert.doesNotMatch(textWithSop, /1\. 查近 30 分钟错误日志/) // 只传目录不塞全文，省 Token

    const textNoSop = buildDispatchText(task, Date.now())
    assert.doesNotMatch(textNoSop, /可用 SOP 流程参考/)

    // 暂停后不再出现在自动匹配目录
    applySopUpdate(rt.state, 'sop-2', { enabled: false })
    assert.deepEqual(listMatchingSops(rt.state, workDirA).map((s) => s.id), ['sop-1'])

    deleteSop(rt.state, 'sop-2')
    assert.equal(rt.state.sops.length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.10.0 定时任务引用 SOP（sopId）：修改 SOP 后定时触发自动生效最新流程与验证标准', async () => {
  const { root, workDirA, rt } = createRuntime()
  try {
    const sop = addSop(rt.state, {
      title: '每 30 分钟日志巡检',
      when: '定时巡检或排查日志',
      steps: '1. 旧版巡检步骤',
      verify: '旧版验证标准',
      onVerifyFail: 'record-error',
      cwd: workDirA,
    })
    assert.throws(
      () => addSchedule(rt.state, { title: '非法引用', sopId: 'sop-999', cwd: workDirA }),
      (err) => err instanceof BoardError && err.code === 'not-found',
    )
    const sched = addSchedule(rt.state, {
      title: '定时跑日志巡检',
      sopId: sop.id,
      cwd: workDirA,
      intervalMinutes: 30,
    })
    assert.equal(sched.sopId, 'sop-1')

    // 修改 SOP 库内容后触发定时任务 → 建卡自动拿到最新版 SOP 步骤与验证标准
    applySopUpdate(rt.state, sop.id, {
      steps: '1. 新版巡检步骤：检查 API 与队列',
      verify: '新版验证：退出码 0 且 5xx 为 0',
      onVerifyFail: 'needs-user',
    })
    const outcome = await executeScheduleOnce(rt, sched, { manual: true })
    assert.equal(outcome.skipped, false)
    assert.match(outcome.task.note, /新版巡检步骤：检查 API 与队列/)
    assert.match(outcome.task.note, /新版验证：退出码 0 且 5xx 为 0/)
    assert.match(outcome.task.note, /策略（needs-user）/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.10.0 一键停止在跑 Worker（stopTaskWorker）+ 详情实时模型（collectSessionModels）+ SOP/Stop 工具与 MCP', async () => {
  const { root, workDirA, rt, liveAgents } = createRuntime()
  try {
    let cancelArgs = null
    const workerSid = 'wk-live-1'
    liveAgents.set(workerSid, {
      id: workerSid,
      status: 'running',
      session: {
        id: workerSid,
        header: { id: workerSid, cwd: workDirA },
        events: [
          { type: 'model/selection', data: { provider: 'mg', model: 'glm-5.3-flash', reasoningEffort: 'max' } },
        ],
      },
      cancel(arg) {
        cancelArgs = arg
        this.status = 'idle'
      },
    })

    const task = addTask(rt.state, { title: '跑偏的后台任务', cwd: workDirA })
    applyTaskUpdate(rt.state, task.id, { status: 'doing' })
    task.workerSessionId = workerSid
    task.workerRunState = 'running'
    rt.retryingSessions.set(workerSid, { retry: 3, message: '429 rate limit' })
    rt.directWorkers.set(workerSid, { taskId: task.id, sessionId: workerSid, settled: false })

    // 1) collectSessionModels 读取实时模型与思考强度
    const models = collectSessionModels(rt)
    assert.deepEqual(models[workerSid], { provider: 'mg', model: 'glm-5.3-flash', reasoningEffort: 'max' })
    assert.deepEqual(buildSnapshot(rt).sessionModels[workerSid], models[workerSid])

    // 2) stopTaskWorker 安全中止 Worker、清重试角标、摘除 tracker、标记 failed + lastError
    const stopped = stopTaskWorker(rt, task.id)
    assert.equal(stopped.stopped, true)
    assert.deepEqual(cancelArgs, { kind: 'user' })
    assert.equal(rt.retryingSessions.has(workerSid), false)
    assert.equal(rt.directWorkers.has(workerSid), false)
    assert.equal(task.status, 'doing')
    assert.equal(task.workerRunState, 'failed')
    assert.match(task.lastError, /已由用户手动停止执行/)

    // 3) 模型工具 taskboard_sop_* 完整闭环 + worker 权限拦截
    const registered = new Map()
    registerTools({ tools: { register: (def) => registered.set(def.name, def) } }, rt)
    for (const name of ['taskboard_sop_list', 'taskboard_sop_get', 'taskboard_sop_save', 'taskboard_sop_delete']) {
      assert.equal(registered.has(name), true, '缺少工具 ' + name)
    }
    const leadExec = {
      agent: { session: { id: 'lead-1', header: { id: 'lead-1', cwd: workDirA, agentPreset: 'taskboard-dispatch' } } },
    }
    const workerExec = {
      agent: { session: { id: 'wk-1', header: { id: 'wk-1', cwd: workDirA, agentPreset: WORKER_PRESET_ID } } },
    }
    for (const name of ['taskboard_sop_list', 'taskboard_sop_get', 'taskboard_sop_save', 'taskboard_sop_delete']) {
      await assert.rejects(
        () => Promise.resolve().then(() => registered.get(name).execute({ id: 'sop-1', title: '偷建' }, workerExec)),
        /无权操作/,
      )
    }

    const saved = await registered.get('taskboard_sop_save').execute(
      { title: '组长沉淀 SOP', when: '遇到编译报错时', steps: '1. 查 tsc', verify: 'tsc --noEmit 为 0' },
      leadExec,
    )
    assert.equal(saved.action, 'created')
    assert.equal(saved.sop.id, 'sop-1')
    assert.equal(saved.sop.cwd, workDirA)

    const fetched = await registered.get('taskboard_sop_get').execute({ id: 'sop-1' }, leadExec)
    assert.equal(fetched.sop.verify, 'tsc --noEmit 为 0')

    // 4) MCP save_sop / get_sop / list_sops / delete_sop / stop_worker
    const mcpList = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_sops', arguments: {} },
    })
    assert.equal(mcpList.result.isError, false)
    assert.equal(mcpList.result.structuredContent.count, 1)

    const mcpStop = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'stop_worker', arguments: { id: task.id } },
    })
    assert.equal(mcpStop.result.isError, false)

    const mcpDel = await handleMcpRpcMessage(rt, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'delete_sop', arguments: { id: 'sop-1' } },
    })
    assert.equal(mcpDel.result.isError, false)
    assert.equal(rt.state.sops.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.11.0 SOP 流程图（normalizeSopGraph / buildDefaultSopGraph / compileSopGraphToFields / 落盘与省 Token）', () => {
  const { root, workDirA, boardFile, rt } = createRuntime()
  try {
    // 1) normalizeSopGraph：裁剪越界坐标、过滤自环/重复/悬空边
    const norm = normalizeSopGraph({
      nodes: [
        { id: 'n1', kind: 'trigger', title: '触发', body: 'API 502', x: -50, y: 99999 },
        { id: 'n2', kind: 'step', title: '查日志', body: 'tail -n 100 app.log', x: 260, y: 60 },
        { id: 'n3', kind: 'verify', title: '健康检查', body: 'curl /healthz == 200', x: 520, y: 60 },
      ],
      edges: [
        { id: 'e1', from: 'n1', to: 'n2', label: '' },
        { id: 'e-dup', from: 'n1', to: 'n2', label: '重复边' },
        { id: 'e-self', from: 'n2', to: 'n2', label: '自环' },
        { id: 'e-ghost', from: 'n2', to: 'n-missing', label: '悬空' },
        { id: 'e2', from: 'n2', to: 'n3', label: '通过' },
      ],
    })
    assert.equal(norm.nodes.length, 3)
    assert.equal(norm.nodes[0].x, 0)
    assert.equal(norm.nodes[0].y, 4000)
    assert.equal(norm.edges.length, 2)

    // 2) compileSopGraphToFields：按拓扑顺序编译回 when / steps / verify 并保留分支标签
    const compiled = compileSopGraphToFields({
      nodes: [
        { id: 'v', kind: 'verify', title: '独立验证', body: 'node --test 全绿', x: 500, y: 50 },
        { id: 's2', kind: 'step', title: '步骤 2', body: '跑单测', x: 300, y: 50 },
        { id: 't', kind: 'trigger', title: '触发条件', body: '发版前验收', x: 30, y: 50 },
        { id: 's1', kind: 'step', title: '检查版本', body: '确认 package.json 已升版', x: 160, y: 50 },
        { id: 'f', kind: 'fail', title: '失败处理', body: '立刻停止发版并通知用户', x: 500, y: 200 },
      ],
      edges: [
        { id: 'e1', from: 't', to: 's1', label: '' },
        { id: 'e2', from: 's1', to: 's2', label: '' },
        { id: 'e3', from: 's2', to: 'v', label: '' },
        { id: 'e4', from: 'v', to: 'f', label: '不通过' },
      ],
    })
    assert.equal(compiled.when, '发版前验收')
    assert.equal(compiled.steps, '1. 检查版本：确认 package.json 已升版\n2. 跑单测')
    assert.match(compiled.verify, /node --test 全绿（分支：不通过 → 失败处理）/)
    assert.match(compiled.verify, /失败处理：立刻停止发版并通知用户/)

    // 3) addSop 带 graph 自动编译并持久化；sopBrief 不带 graph 坐标省 Token
    const created = addSop(rt.state, {
      title: '可视化发版流程',
      cwd: workDirA,
      graph: {
        nodes: [
          { id: 'n-t', kind: 'trigger', title: '触发条件', body: '准备发版', x: 32, y: 52 },
          { id: 'n-s', kind: 'step', title: '构建', body: 'npm run build', x: 268, y: 52 },
          { id: 'n-v', kind: 'verify', title: '独立验证', body: '产物完整且测试全绿', x: 508, y: 52 },
        ],
        edges: [
          { id: 'e1', from: 'n-t', to: 'n-s', label: '' },
          { id: 'e2', from: 'n-s', to: 'n-v', label: '' },
        ],
      },
    })
    assert.equal(created.when, '准备发版')
    assert.equal(created.steps, '1. 构建：npm run build')
    assert.equal(created.verify, '产物完整且测试全绿')
    assert.equal(created.graph.nodes.length, 3)

    // sopBrief（给 LLM 工具输出）绝不含 graph 像素坐标
    const brief = sopBrief(created)
    assert.equal('graph' in brief, false)

    // 落盘重读保留 graph + buildSnapshot 返回克隆 graph
    commitBoard(rt.state, boardFile)
    const reloaded = loadBoardFromDisk(boardFile)
    assert.equal(reloaded.state.sops[0].graph.nodes.length, 3)
    assert.equal(buildSnapshot(rt).sops[0].graph.edges.length, 2)

    // 4) 纯文本更新（表单模式 / 模型工具）自动失效旧 graph 缓存，避免画布过时
    applySopUpdate(rt.state, created.id, { steps: '1. 新纯文本步骤' })
    assert.equal(created.graph, null)
    const rebuilt = buildDefaultSopGraph(created)
    assert.ok(rebuilt.nodes.some((n) => n.kind === 'step' && n.title === '新纯文本步骤'))
    assert.ok(rebuilt.edges.some((e) => e.label === '不通过'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
