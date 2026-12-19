import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BoardError,
  DISPATCH_PRESET_ID,
  LEAD_AUTO_MARK,
  addTask,
  applyTaskUpdate,
  attachDispatchWorktree,
  commitBoard,
  createEmptyBoard,
  ensureTaskWorktree,
  handleSubagentEnd,
  mergeAndCleanupTaskWorktree,
  normalizeConfig,
  pruneOrphanWorktrees,
  resolveGitRepoInfo,
} from '../lib/index.js'

function makeTempGitRepo(prefix = 'dsh-tb-wt012-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const repoDir = join(root, 'repo')
  const storageDir = join(root, 'storage')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(storageDir, { recursive: true })
  const boardFile = join(storageDir, 'board.json')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir, stdio: 'ignore' })
  writeFileSync(join(repoDir, 'base.txt'), 'line1\nline2\n', 'utf8')
  writeFileSync(join(repoDir, 'wip.txt'), 'initial-wip\n', 'utf8')
  writeFileSync(join(repoDir, 'staged.txt'), 'initial-staged\n', 'utf8')
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
  return { root, repoDir, storageDir, boardFile }
}

function makeRt(boardFile, configOverrides = {}) {
  const state = createEmptyBoard()
  state.config = normalizeConfig({ ...state.config, ...configOverrides })
  commitBoard(state, boardFile)
  const ctx = {
    get: () => undefined,
    on: () => () => {},
  }
  return {
    ctx,
    filePath: boardFile,
    state,
    warnings: [],
    directWorkers: new Map(),
    taskWaiters: new Set(),
    retryingSessions: new Map(),
    poll: { running: false },
  }
}

test('v0.12.0 normalizeConfig：worktreeIsolationMode 默认 auto、兼容旧布尔、worktreeMergeMode 默认 apply', () => {
  const def = normalizeConfig({})
  assert.equal(def.worktreeIsolationMode, 'auto')
  assert.equal(def.worktreeIsolation, true)
  assert.equal(def.worktreeMergeMode, 'apply')

  const legacyOff = normalizeConfig({ worktreeIsolation: false })
  assert.equal(legacyOff.worktreeIsolationMode, 'off')
  assert.equal(legacyOff.worktreeIsolation, false)

  const legacyOn = normalizeConfig({ worktreeIsolation: true })
  assert.equal(legacyOn.worktreeIsolationMode, 'always')
  assert.equal(legacyOn.worktreeIsolation, true)

  const explicit = normalizeConfig({ worktreeIsolationMode: 'auto', worktreeMergeMode: 'commit' })
  assert.equal(explicit.worktreeIsolationMode, 'auto')
  assert.equal(explicit.worktreeMergeMode, 'commit')
})

test('v0.12.0 防丢护栏：有未合入 worktreePath 时拒绝直接 doing → done', () => {
  const { root, repoDir, boardFile } = makeTempGitRepo('dsh-tb-guard-')
  try {
    const rt = makeRt(boardFile)
    const task = addTask(rt.state, { title: '护栏测试', cwd: repoDir })
    applyTaskUpdate(rt.state, task.id, { status: 'doing' })
    task.worktreePath = join(root, 'fake-wt')
    task.worktreeBranch = 'taskboard/' + task.id

    assert.throws(
      () => applyTaskUpdate(rt.state, task.id, { status: 'done' }),
      (err) => err instanceof BoardError && err.code === 'conflict' && /未合入/.test(err.message),
    )
    assert.equal(task.status, 'doing')

    // allowUnmergedWorktree 内部选项仍放行（供 manual/autoMerge:false 收尾使用）
    applyTaskUpdate(rt.state, task.id, { status: 'done' }, Date.now(), { allowUnmergedWorktree: true })
    assert.equal(task.status, 'done')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.12.0 auto 按需隔离：单顶层任务跑主工作区，并发第二任务与并行切片自动切工作树', () => {
  const { root, repoDir, boardFile } = makeTempGitRepo('dsh-tb-autoiso-')
  try {
    const rt = makeRt(boardFile, { worktreeIsolationMode: 'auto' })
    const leadAgent = {
      session: { id: 'lead-1', header: { id: 'lead-1', cwd: repoDir, agentPreset: DISPATCH_PRESET_ID } },
    }

    // 1) 单顶层任务（无其他在途任务）→ 直接主工作区
    const t1 = addTask(rt.state, { title: '单任务', cwd: repoDir })
    applyTaskUpdate(rt.state, t1.id, { status: 'doing' })
    t1.autoDispatch = LEAD_AUTO_MARK
    t1.workerRunState = 'running'
    const res1 = attachDispatchWorktree(rt, leadAgent, t1.id, { arguments: { cwd: repoDir, prompt: '修个小 bug' } })
    assert.equal(res1.isolated, false)
    assert.equal(res1.reason, 'auto-single-task')

    // 2) 同一工作区同时起第 2 条顶层任务 → 自动切独立 Worktree
    const t2 = addTask(rt.state, { title: '并发任务', cwd: repoDir })
    applyTaskUpdate(rt.state, t2.id, { status: 'doing' })
    const res2 = attachDispatchWorktree(rt, leadAgent, t2.id, { arguments: { cwd: repoDir, prompt: '并发功能' } })
    assert.equal(res2.isolated, true)
    assert.ok(existsSync(res2.worktreePath))

    // 3) 并行切片子卡（parentTaskId 非空）→ 即使没有其它运行卡也自动隔离
    t1.workerRunState = 'ended'
    t2.worktreePath = null
    t2.status = 'todo'
    const slice = addTask(rt.state, { title: '子切片', cwd: repoDir, parentTaskId: t1.id })
    applyTaskUpdate(rt.state, slice.id, { status: 'doing' })
    const res3 = attachDispatchWorktree(rt, leadAgent, slice.id, { arguments: { cwd: repoDir, prompt: '做切片' } })
    assert.equal(res3.isolated, true)
    assert.ok(existsSync(res3.worktreePath))

    // 清理临时目录
    mergeAndCleanupTaskWorktree(rt, slice.id, { discardOnly: true })
    assert.equal(existsSync(res3.worktreePath), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.12.0 一卡一提交（commit 模式）：只提交本任务合入文件，绝不吞掉主仓未提交 WIP 或已暂存文件', () => {
  const { root, repoDir, boardFile } = makeTempGitRepo('dsh-tb-commitmode-')
  try {
    const rt = makeRt(boardFile, { worktreeIsolationMode: 'always', worktreeMergeMode: 'commit' })
    const task = addTask(rt.state, { title: '新增独立模块', cwd: repoDir })
    applyTaskUpdate(rt.state, task.id, { status: 'doing' })
    const wt = ensureTaskWorktree(rt, task, resolveGitRepoInfo(repoDir, { fresh: true }))

    // 主工作区同时存在：1) 未提交 WIP (wip.txt)  2) 已 staged 待提交改动 (staged.txt)
    writeFileSync(join(repoDir, 'wip.txt'), 'my-dirty-wip\n', 'utf8')
    writeFileSync(join(repoDir, 'staged.txt'), 'my-staged-edit\n', 'utf8')
    execFileSync('git', ['add', 'staged.txt'], { cwd: repoDir, stdio: 'ignore' })

    // Worker 在工作树新增 task_file.txt 并修改 base.txt
    writeFileSync(join(wt.worktreePath, 'task_file.txt'), 'hello-task\n', 'utf8')
    writeFileSync(join(wt.worktreePath, 'base.txt'), 'line1\nline2\nfrom-worker\n', 'utf8')

    const merged = mergeAndCleanupTaskWorktree(rt, task.id, { cleanup: true })
    assert.equal(merged.merged, true)
    assert.equal(merged.conflict, false)
    assert.equal(merged.cleaned, true)
    const shaMatch = /独立提交\s+([0-9a-f]{7,})/i.exec(merged.summary)
    assert.ok(shaMatch, 'summary 应包含独立 git commit SHA：' + merged.summary)
    const commitSha = shaMatch[1]

    // 验证 commit 只包含 task_file.txt 与 base.txt
    const committedFiles = execFileSync('git', ['show', '--name-only', '--pretty=format:', commitSha], {
      cwd: repoDir,
      encoding: 'utf8',
    })
      .trim()
      .split(/\r?\n/)
      .sort()
    assert.deepEqual(committedFiles, ['base.txt', 'task_file.txt'])

    // 主仓 WIP 未被吞、staged.txt 仍处于已暂存状态
    assert.equal(readFileSync(join(repoDir, 'wip.txt'), 'utf8'), 'my-dirty-wip\n')
    const statusOut = execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' })
    assert.match(statusOut, /^M  staged\.txt/m)
    assert.match(statusOut, /^ M wip\.txt/m)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.12.0 manual 模式与孤儿工作树 GC：留分支不自动合入；超过阈值孤儿目录自动回收', async () => {
  const { root, repoDir, storageDir, boardFile } = makeTempGitRepo('dsh-tb-manual-gc-')
  try {
    // 1) manual 模式：直聊顶层自动卡完成后保留工作树并允许置 done
    const rt = makeRt(boardFile, { worktreeIsolationMode: 'always', worktreeMergeMode: 'manual' })
    const task = addTask(rt.state, { title: '待人工审核合入', cwd: repoDir })
    applyTaskUpdate(rt.state, task.id, { status: 'doing' })
    task.autoDispatch = LEAD_AUTO_MARK
    task.workerSessionId = 'wk-manual-1'
    task.workerRunState = 'running'
    const wt = ensureTaskWorktree(rt, task, resolveGitRepoInfo(repoDir, { fresh: true }))
    writeFileSync(join(wt.worktreePath, 'pending.txt'), 'review-me\n', 'utf8')

    const endRes = await handleSubagentEnd(rt, { id: 'wk-manual-1', stopReason: 'completed', result: '已完成待审' })
    assert.equal(endRes.updated, true)
    assert.equal(task.status, 'done')
    assert.equal(task.worktreePath, wt.worktreePath, 'manual 模式不自动合入清理')
    assert.equal(existsSync(join(repoDir, 'pending.txt')), false)

    // 2) pruneOrphanWorktrees：清理超过 24 小时的孤儿目录，保留活跃任务工作树与新鲜孤儿目录
    const orphanOld = join(storageDir, 'worktrees', 'demo-repo', 't-orphan-old')
    const orphanFresh = join(storageDir, 'worktrees', 'demo-repo', 't-orphan-fresh')
    mkdirSync(orphanOld, { recursive: true })
    mkdirSync(orphanFresh, { recursive: true })
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000)
    utimesSync(orphanOld, twoDaysAgo, twoDaysAgo)

    const gc = pruneOrphanWorktrees(rt, Date.now())
    assert.equal(gc.removed, 1)
    assert.equal(existsSync(orphanOld), false)
    assert.equal(existsSync(orphanFresh), true)
    assert.equal(existsSync(wt.worktreePath), true)

    mergeAndCleanupTaskWorktree(rt, task.id, { discardOnly: true })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
