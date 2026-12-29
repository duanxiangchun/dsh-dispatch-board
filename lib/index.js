/**
 * dsh-taskboard —— Host 半（Cordis 插件，ESM，无构建）。
 *
 * 单一 Loader 行（见 cordis.patch.yml）挂载本模块，职责：
 *  1. 在 webServer 上注册 /taskboard 前缀路由，用 Connection RPC 信封
 *     （{type:'client-request', rpcId, method, payload} → {type:'server-response', rpcId, result}）
 *     给浏览器端提供 snapshot / add-task / update-task / delete-task / dispatch-now /
 *     set-config / archive-done / install-preset / bind-main-session / clear-main-session /
 *     set-workspace-filter / set-workspace-draft / ensure-workspace-lead / upload-attachment / attachment 等端点；
 *  2. 持久化任务看板到 $DSH_HOME/storages/dsh-taskboard/board.json（原子写）；
 *  3. 轮询「待开始」列（默认 workspace-lead 模式）：按任务工作区复用/懒创建常驻工作区组长
 *     （taskboard-dispatch 预设），用 agent.followup() 推一条【任务看板 · 待开始】消息；
 *     组长据此派 taskboard-worker 子 Agent 干活并审核写回（本插件不直接起子 Agent）；
 *  4. 任务 done 且未汇报时，把完成回执合并成【任务看板 · 汇报】推给主会话（config.mainSessionId）；
 *  5. 注册三个面向模型的工具：taskboard_list / taskboard_add / taskboard_update；
 *  6. 插件 bundle 自带两个模式声明（presets/taskboard.patch.yml 里的
 *     @deepseek-ai/dsh-agent-preset 行：taskboard-dispatch 主 + taskboard-worker 执行者），
 *     随 Loader 组合加载；本文件只从 agentPresets 注册表读回实时状态给 UI。
 *  7. v0.2.0 补充：工作区组长在直聊里被直接要求派活时，监听 tools/result 识别 subagent 派发、
 *     监听 subagent/end 收尾，自动建 / 完结一条看板任务（§1.8；标准 tool-call 与 PTC 都覆盖）。
 *
 * 本文件顶层只 import node: 内建模块，不 import 任何 @deepseek-ai/*。
 * 原因：外部插件包的 profile node_modules 里没有 dsh-tools / dsh-llm，
 * 需要的数据结构（UserMessage / 工具定义）在本文件内手工构造（见 createBoardUserMessage）。
 * 这样也保证 node --test 能在没有 DSH 进程时直接 import 本文件做纯函数单测。
 *
 * 契约（字段/端点/状态机）以 docs/architecture.md 为唯一事实来源。
 */

import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'taskboard'

/**
 * 顶层不声明硬依赖：
 *  - DSH 0.4.0-rc.1 将 `timer` 重命名为 `std:timer`，顶层若写 `['timer']` 会在 0.4 上永久 PENDING；
 *    `startPolling` 优先用 `ctx.interval` 并在不可用时退化为受 `ctx.effect` 托管的 `setInterval`，
 *    一份插件同时兼容 0.2.2 / 0.3.x / 0.4.x；
 *  - `webServer` / `agentPresets` / `tools` 均用 `ctx.inject([...], cb)` 按需挂载，非 Web profile 照常加载。
 */
export const inject = []

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

const PACKAGE_NAME = 'dsh-taskboard'
const RPC_CHANNEL = '/taskboard'
const BOARD_VERSION = 1
const STORAGE_DIRNAME = 'dsh-taskboard'
const BOARD_FILENAME = 'board.json'
export const MAX_BODY_BYTES = 512 * 1024
const MIN_POLL_INTERVAL_MS = 5000
const MAX_POLL_INTERVAL_MS = 300000
const DEFAULT_POLL_INTERVAL_MS = 15000
const DEFAULT_MAX_NOTIFICATIONS = 5
const MAX_NOTE_CHARS = 4000
const MAX_TITLE_CHARS = 200

/**
 * v0.2.2「待你处理」（needsUser，§1.9）的字段上限：
 *  - question ≤500；questionOptions ≤4 个、每个 ≤80；用户回答 ≤1000。
 */
export const MAX_QUESTION_CHARS = 500
export const MAX_ANSWER_CHARS = 1000
export const MAX_QUESTION_OPTIONS = 4
export const MAX_OPTION_CHARS = 80
/** 会话标题（主会话 / 工作区组长）最长字符数。 */
const SESSION_TITLE_MAX = 200
/** config.workspaceLeads 最多保存多少条工作区 → 组长映射（§2）。 */
const MAX_WORKSPACE_LEADS = 32
/**
 * 看板「工作区」过滤选择的持久化上限（config.workspaceFilter，§2 / §5.1.1）。
 * 合法值是工作区路径（Windows 下 260 左右，留足余量到 1024）或空串（全部工作区）。
 */
export const MAX_WORKSPACE_FILTER_CHARS = 1024
/** 完成回执每批最多合并多少条任务（§1.6）。 */
const MAX_RECEIPT_BATCH = 10
/** 完成回执里每条任务结论压成单行后的最大字符数（§1.6）。 */
const RECEIPT_RESULT_CHARS = 200
/**
 * 归档保留期（§1.2 / §2）：`archived` 任务在归档满保留期（默认 30 分钟；v0.3.6 起可通过
 * `config.archiveRetentionMinutes` 配置为 0..10080 分钟，0 = 不自动删除）后由宿主自动从看板删除，
 * 不需要用户手动点「删除」。判定见 `pruneArchivedTasks()`。
 */
export const DEFAULT_ARCHIVE_RETENTION_MINUTES = 30
export const MIN_ARCHIVE_RETENTION_MINUTES = 0
export const MAX_ARCHIVE_RETENTION_MINUTES = 10080
export const ARCHIVE_RETENTION_MS = DEFAULT_ARCHIVE_RETENTION_MINUTES * 60 * 1000

/**
 * v0.8.2：闲置「进行中」卡片自动巡检阈值（分钟；0 = 关闭，默认 5 分钟，最大 1440 分钟 = 24 小时）。
 * 发现 doing 卡片超过阈值且没有任何在跑 Worker / 活跃子卡 / 等待用户回复时，提醒工作区组长核查是否忘记移卡。
 */
export const DEFAULT_STALE_CHECK_MINUTES = 5
export const MIN_STALE_CHECK_MINUTES = 0
export const MAX_STALE_CHECK_MINUTES = 1440
export const MAX_STALE_NUDGES_PER_VERSION = 1
export const MAX_CONFLICT_NUDGES_PER_VERSION = 2
export const CONFLICT_RENUDGE_INTERVAL_MS = 30 * 60 * 1000

export const DEFAULT_LONG_RUNNING_CHECK_MINUTES = 10
export const MIN_LONG_RUNNING_CHECK_MINUTES = 0
export const MAX_LONG_RUNNING_CHECK_MINUTES = 1440
export const MAX_LONG_RUNNING_NUDGES_PER_RUN = 2

export const WORKTREE_ISOLATION_MODES = Object.freeze(['auto', 'always', 'off'])
export const DEFAULT_WORKTREE_ISOLATION_MODE = 'auto'
export const WORKTREE_MERGE_MODES = Object.freeze(['apply', 'commit', 'manual'])
export const DEFAULT_WORKTREE_MERGE_MODE = 'apply'
export const ORPHAN_WORKTREE_MAX_AGE_MS = 24 * 60 * 60 * 1000
const ORPHAN_WORKTREE_GC_INTERVAL_MS = 10 * 60 * 1000

export const SCHEDULE_KINDS = Object.freeze(['interval', 'daily'])
export const SCHEDULE_EXECUTION_MODES = Object.freeze(['lead', 'direct-worker'])
export const SCHEDULE_FAIL_POLICIES = Object.freeze(['needs-user', 'retry-once', 'record-error'])
export const DEFAULT_SCHEDULE_FAIL_POLICY = 'needs-user'
export const MAX_VERIFY_CHARS = 4000
export const MIN_SCHEDULE_MINUTES = 1
export const MAX_SCHEDULE_MINUTES = 10080
export const DEFAULT_SCHEDULE_MINUTES = 30
export const DEFAULT_SCHEDULE_DAILY_TIME = '09:00'

/* ------------------------------------------------------------------ *
 * 粘贴图片附件（v0.2.0，§2.1）
 * ------------------------------------------------------------------ */

const ATTACHMENT_DIRNAME = 'attachments'
const ATTACHMENT_INDEX_FILENAME = 'index.json'
const ATTACHMENT_INDEX_VERSION = 1
/** 解码后单张图片上限（§2.1）。 */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024
/** 单条任务 note 里最多几个不同附件引用（§2.1）。 */
export const MAX_TASK_ATTACHMENTS = 8
/** 允许的图片 MIME（与 DSH 附件服务 v1 白名单一致）。 */
export const ATTACHMENT_MEDIA_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
/** 上传端点单独放宽的请求体上限：base64 膨胀 4/3 + data URL 前缀 + JSON 外壳。 */
export const MAX_UPLOAD_BODY_BYTES = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 64 * 1024
const ATTACHMENT_EXTENSIONS = Object.freeze({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' })
const ATTACHMENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const ATTACHMENT_FILE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp|gif)$/
/** note 里的短引用：![image](attachment://<uuid>)。 */
const ATTACHMENT_REF_PATTERN = /!\[[^\]]*\]\(attachment:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)/g

/**
 * §1.8 自动建任务的持久化标记：只有带这个标记的任务才会被 `subagent/end` 自动置 done。
 * 轮询投递任务 / 人工任务恒为 null —— 组长把它们的 assignee 写成 worker 会话 id 也不会被宿主抢答。
 */
export const LEAD_AUTO_MARK = 'lead-dispatch'
/**
 * v0.6.0：直连 Worker 执行模式标记（经 MCP / `dispatch-worker` 绕过 DSH 组长直接拉起 `taskboard-worker`）。
 * 由 `registerDirectWorkerHooks`（`session/event` + `agent/status`）自动收敛结果、按需三路合入并置 done；
 * 不向 DSH 主会话发回执，失联时标 `failed` 而绝不回退 `todo`（防止被 DSH 组长抢单）。
 */
export const DIRECT_WORKER_AUTO_MARK = 'direct-worker'
/**
 * v0.2.9：worker 执行状态（宿主独占字段 `task.workerRunState`，模型不可写，§2）。
 * - `'running'`：`tools/result` 确认 worker 已启动；
 * - `'failed'`：`subagent/end` 收到非 `completed` 的结束（会话可能已被移除）；
 * - `'ended'`：`subagent/end` 收到 `completed`（执行会话 id 保留，仍可回看对话）；
 * - `null`：还没派过 worker（含老 board.json 缺字段）。
 */
export const WORKER_RUN_STATES = Object.freeze(['running', 'failed', 'ended'])
/**
 * v0.2.9：会话 id 形态（Host / Client 同一条口径，`looksLikeSessionId` 用它）。
 *
 * 只认三种真会话 id：
 *  - `session-<纯数字>`：历史时间戳式会话 id（如 `session-1747351234567`）；
 *  - `session-<uuid>`：当前宿主形态（如 `session-042eeecd-19bc-400d-9e1b-5db67d5ee2b3`）；
 *  - 裸 UUID：`subagentId` 就是会话 UUID。
 * 另外兼容 `session-<hex 8 位以上>`（历史 hex id / 测试数据，如 `session-aaaa1111`）。
 *
 * 关键收紧：`session-` 后**不能是任意字母串**。组长会把 subagent 的名字写进 `assignee`
 * （实测 `session-jump-bug` / `session-jump-fix`），旧规则 `session-[0-9a-z-]{8,}` 把名字当会话 id，
 * 认领判定（`canReuseMentionedTask`）与看板「对话」跳转都跟着错。
 */
const SESSION_ID_PATTERN =
  /^(?:session-(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f][0-9a-f-]{7,}|\d+)|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
/**
 * §1.8 in-flight 去重的陈旧窗口：组长名下「doing + notifiedAt」的轮询任务超过这个时长没有更新
 * （worker 长跑 / 组长卡死）就不再挡住直聊派活——宁可多一条可见任务，也不让派活无声消失。
 */
export const LEAD_IN_FLIGHT_TTL_MS = 30 * 60 * 1000
/**
 * §1.8（0.2.4）：组长把「轮询投递来的任务」置 `doing` = 即将为它启动 worker 的**意图**。
 * 派发闸门只认这条意图一次（认领后删除）；超过这个窗口没派发就作废，避免陈旧意图把后续直聊派活
 * 错误地并进旧任务（t-69 事故的根因就是「按组长名下 in-flight 任务盲目去重」）。
 */
export const LEAD_DISPATCH_INTENT_MS = 10 * 60 * 1000
/**
 * §1.8（0.2.4）：同一次派发被重复调用（模型重试 / PTC 子调用）时，认领「刚建好、还没挂 worker」
 * 的预建卡片的时间窗；窗口内标题 + note 完全相同 → 复用，不再建第二张。
 */
export const LEAD_DISPATCH_DEDUPE_MS = 2 * 60 * 1000
/**
 * v0.5.10：组长用 `send_message` 复用 worker 对话处理新任务时，把该对话绑定到新卡片的意图有效期。
 * `send_message` 不经过派发闸门（没有 `subagent` 调用），所以宿主只能在投递成功后观察它，
 * 再把目标会话回填成卡片的 `workerSessionId`（§1.8）；时间窗内还没出现可绑定的卡片就作废。
 */
export const LEAD_SEND_BIND_TTL_MS = 10 * 60 * 1000
/** v0.4.0：单条任务最多声明多少个前置依赖任务 id（`dependsOn`）。 */
export const MAX_DEPENDS_ON = 16
/** v0.4.0：轮询巡检 `doing + running` 失联卡的启动宽限时间（避开刚派发异步回填窗口）。 */
export const ORPHAN_GRACE_MS = 60 * 1000
/** v0.5.0：Git Worktree 物理隔离目录名（默认位于 $DSH_HOME/storages/dsh-taskboard/worktrees/）。 */
const WORKTREE_DIRNAME = 'worktrees'
/** v0.5.0：单 Git 工作区允许同时并发运行的隔离 Worktree worker 上限。 */
export const MAX_CONCURRENT_WORKTREES = 4
/** v0.5.0：Git 仓库根探测缓存时长（避免轮询对同一路径频繁拉起 git 子进程）。 */
const GIT_INFO_CACHE_MS = 15 * 1000
const WORKTREE_DEP_DIRS = Object.freeze(['node_modules', '.venv', 'venv'])
const WORKTREE_SCAN_SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', 'dist', 'build', 'out', 'target'])

/** 四个状态列（v0.5.4 起「已归档」列默认隐藏、可折叠）。顺序即 UI 列顺序。 */
export const STATUSES = ['todo', 'doing', 'done', 'archived']

/** 合法状态迁移（含原地更新）。轮询只扫 todo。 */
const TRANSITIONS = {
  todo: ['todo', 'doing', 'archived'],
  doing: ['doing', 'done', 'todo', 'archived'],
  done: ['done', 'archived', 'doing', 'todo'],
  archived: ['archived', 'todo'],
}

/** 预设状态缓存时长：registry.list() 会重新审计挂载树，别在每个 2s 快照里都跑。 */
const PRESET_CACHE_MS = 15000

/* ------------------------------------------------------------------ *
 * 通用小工具
 * ------------------------------------------------------------------ */

/** 统一错误：带稳定 code，HTTP 层转成 RPC error 信封。 */
export class BoardError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'BoardError'
    this.code = code
    this.details = details
  }
}

function describeError(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function iso(ms) {
  return new Date(ms).toISOString()
}

/**
 * 宿主本地时区的可读时间戳：`YYYY-MM-DD HH:mm:ss ±HH:MM`（带 UTC 偏移量，便于跨时区对表）。
 * 只用于拼给模型 / 用户看的**人读文案**（派发文本「看板时间」、完成回执「看板时间」、
 * 工具输出的「更新时间」）；board.json 等存储字段仍是 ISO UTC（`iso()`），协议口径不变。
 * 解析失败返回空串，调用方自行回退原始字符串。
 */
export function localStamp(ms) {
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  const wall =
    date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
    ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
  const offsetMin = -date.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMin)
  return wall + ' ' + sign + pad(Math.floor(abs / 60)) + ':' + pad(abs % 60)
}

function asString(value) {
  return typeof value === 'string' ? value : ''
}

function trimmed(value, max) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text.length > max ? text.slice(0, max) : text
}

/** 丢掉被截断切开的图片引用尾巴（缺收尾 `)` / 缺 `]`，以及半个 `attachment://` 协议前缀）。 */
function stripPartialAttachmentRef(head) {
  // 1) 引用 URL 被切断：`![alt](attachment://<uuid>` 没有收尾 `)`，整段丢掉。
  const unclosedRef = /!\[[^\]]*\]\([^)]*$/.exec(head)
  if (unclosedRef) return head.slice(0, unclosedRef.index)
  // 2) 引用还没写到 `]`：`![ima`（截断点落在 alt / 协议前缀前段）。
  const openRef = /!\[[^\]]*$/.exec(head)
  if (openRef) return head.slice(0, openRef.index).replace(/\s+$/, '')
  // 3) 兜底：尾巴是 `attachment://` 的半个协议前缀（裸引用，没走图片语法）。
  const needle = 'attachment://'
  for (let len = needle.length - 1; len >= 1; len -= 1) {
    if (head.endsWith(needle.slice(0, len))) {
      return head.slice(0, head.length - len).replace(/\s+$/, '')
    }
  }
  // 4) 兜底：裸引用前缀完整、UUID 被切断（`see attachment://2222…-42`）——整段丢掉，
  //    别把半截 id 留在 note / result 里变成坏链接；完整 UUID 照常保留。
  const cutBareId = /attachment:\/\/[0-9a-f-]*$/.exec(head)
  if (cutBareId && !ATTACHMENT_ID_PATTERN.test(cutBareId[0].slice(needle.length))) {
    return head.slice(0, cutBareId.index).replace(/\s+$/, '')
  }
  return head
}

/**
 * note / result 的 4000 字符截断（§2.1）：**不得切出半截 `attachment://` 引用**。
 * 截断点落在某个 `![...](attachment://<uuid>)` 内部时退到该引用开头再截——宁可少保留最后一个引用，
 * 也不给详情浮层留坏链接（其余完整引用照常保留）。
 */
export function truncateNote(text, max = MAX_NOTE_CHARS) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (raw.length <= max) return raw
  return stripPartialAttachmentRef(raw.slice(0, max)).replace(/\s+$/, '')
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** $DSH_HOME：优先环境变量，缺省 ~/.dsh（与 dsh-ollama-statistical 的做法一致）。 */
export function resolveDshHome() {
  const fromEnv = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  if (fromEnv !== '') return fromEnv
  return join(homedir(), '.dsh')
}

export function boardPath() {
  // 测试/多实例隔离：显式指定 board.json 路径时优先用它，避免两个进程抢同一个文件。
  const override = typeof process.env.DSH_TASKBOARD_PATH === 'string' ? process.env.DSH_TASKBOARD_PATH.trim() : ''
  if (override !== '') return override
  return join(resolveDshHome(), 'storages', STORAGE_DIRNAME, BOARD_FILENAME)
}

/** 原子写 JSON：tmp + rename。失败抛给调用方，由调用方决定降级。 */
export function writeJsonAtomic(filePath, value) {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmp = filePath + '.tmp-' + process.pid
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  renameSync(tmp, filePath)
}

function readJsonFile(filePath) {
  try {
    const text = readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ *
 * 看板状态：构造 / 规范化 / 落盘
 * ------------------------------------------------------------------ */

export function createEmptyBoard() {
  return {
    version: BOARD_VERSION,
    nextId: 1,
    nextSopId: 1,
    nextScheduleId: 1,
    revision: 0,
    updatedAt: iso(Date.now()),
    config: {
      pollEnabled: true,
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      maxNotifications: DEFAULT_MAX_NOTIFICATIONS,
      dispatchMode: DEFAULT_DISPATCH_MODE,
      mainSessionId: null,
      mainSessionTitle: '',
      workspaceLeads: {},
      // v0.2.3：看板「工作区」过滤选择（'' = 全部工作区，默认）。
      workspaceFilter: '',
      // v0.2.3：平台看板新建行「任务所属工作区」选择（'' = 未选择，提交禁用）。
      // 与 workspaceFilter 各自独立记忆、互不串值。
      workspaceDraft: '',
      // v0.3.6：归档任务保留分钟数（默认 30 分钟）。
      archiveRetentionMinutes: DEFAULT_ARCHIVE_RETENTION_MINUTES,
      // v0.8.2：闲置「进行中」卡片巡检间隔（分钟；0 = 关闭，默认 5 分钟）。
      staleCheckMinutes: DEFAULT_STALE_CHECK_MINUTES,
      // v0.12.1：长耗时运行中/重试中卡片主动巡检阈值（分钟；0 = 关闭，默认 10 分钟）。
      longRunningCheckMinutes: DEFAULT_LONG_RUNNING_CHECK_MINUTES,
      // v0.5.0 / v0.12.0：Git Worktree 隔离策略（默认 auto 按需隔离）与合入方式（默认 apply）。
      worktreeIsolation: true,
      worktreeIsolationMode: DEFAULT_WORKTREE_ISOLATION_MODE,
      worktreeMergeMode: DEFAULT_WORKTREE_MERGE_MODE,
    },
    tasks: [],
    sops: [],
    schedules: [],
  }
}

/**
 * 派发去处（v0.2.0）：
 *  - workspace-lead（默认）：按任务工作区投给该工作区的常驻组长（§1.5）；
 *  - new / creator / auto：兼容旧模式（§1.7），已持久化的合法旧值原样保留。
 */
export const DISPATCH_MODES = ['workspace-lead', 'new', 'creator', 'auto']
export const DEFAULT_DISPATCH_MODE = 'workspace-lead'

/**
 * 规范化 config.workspaceLeads：普通对象，key 为工作区 id 或归一化 cwd；
 * 条目要求 sessionId / cwd 均是非空字符串；非法条目丢弃；最多 32 条（按对象键顺序保留前 32）。
 */
export function normalizeWorkspaceLeads(raw) {
  const leads = {}
  if (!isPlainObject(raw)) return leads
  let kept = 0
  for (const [key, value] of Object.entries(raw)) {
    if (kept >= MAX_WORKSPACE_LEADS) break
    if (typeof key !== 'string' || key === '') continue
    if (!isPlainObject(value)) continue
    const sessionId = typeof value.sessionId === 'string' ? value.sessionId.trim() : ''
    const cwd = typeof value.cwd === 'string' ? value.cwd.trim() : ''
    if (sessionId === '' || cwd === '') continue
    leads[key] = {
      sessionId,
      title: trimmed(value.title, SESSION_TITLE_MAX),
      cwd,
      createdAt: typeof value.createdAt === 'string' ? value.createdAt : '',
    }
    kept += 1
  }
  return leads
}

/**
 * 写一条工作区组长映射：键存在则原位更新；超过 32 条时优先淘汰对象键顺序末尾的旧键，
 * 保证刚写入的新映射不会被下一次 normalizeConfig 丢弃（否则 tick 会每轮重复创建组长）。
 */
export function putWorkspaceLead(leads, key, entry) {
  const next = isPlainObject(leads) ? { ...leads } : {}
  if (typeof key !== 'string' || key === '') return next
  next[key] = entry
  const keys = Object.keys(next)
  while (keys.length > MAX_WORKSPACE_LEADS) {
    let victim = ''
    for (let i = keys.length - 1; i >= 0; i--) {
      if (keys[i] !== key) {
        victim = keys[i]
        break
      }
    }
    if (victim === '') break
    delete next[victim]
    keys.splice(keys.indexOf(victim), 1)
  }
  return next
}

/**
 * 规范化看板「工作区」过滤选择（config.workspaceFilter，§2 / §5.1.1）：
 *  - 合法值 = 非空工作区路径字符串（≤ MAX_WORKSPACE_FILTER_CHARS）或 `''`（全部工作区）；
 *  - 非字符串 / 全空白 / 超长一律归一化为 `''`（默认「全部工作区」），不抛错——
 *    这是 UI 偏好，坏值只该回退默认，不该让宿主 / 看板白屏（§3.3 无错误分支）。
 * 是否仍指向现存工作区由 Client 拿 snapshot.workspaces 判定（`resolveWorkspaceSelection`）。
 */
export function normalizeWorkspaceSelection(raw) {
  if (typeof raw !== 'string') return ''
  const text = raw.trim()
  if (text === '' || text.length > MAX_WORKSPACE_FILTER_CHARS) return ''
  return text
}

/**
 * 规范化看板全局 Worker 模型配置（v0.7.0，§2 / §3.2）：
 *  - `null` / 空值 = 跟随组长 / DSH 默认模型；
 *  - 合法对象 = `{ provider: string, model: string, reasoningEffort?: string }`（两端非空截 120 字符）。
 */
export function normalizeWorkerModel(raw) {
  if (!isPlainObject(raw)) return null
  const provider = trimmed(raw.provider, 120)
  const model = trimmed(raw.model, 120)
  if (provider === '' || model === '') return null
  const effort = trimmed(raw.reasoningEffort, 60)
  return effort !== '' ? { provider, model, reasoningEffort: effort } : { provider, model }
}

export function normalizeConfig(raw) {
  const config = isPlainObject(raw) ? raw : {}
  const interval = Number(config.pollIntervalMs)
  const maxNotifications = Number(config.maxNotifications)
  const archiveMinutes = Number(config.archiveRetentionMinutes)
  const staleMinutes = Number(config.staleCheckMinutes)
  return {
    pollEnabled: config.pollEnabled !== false,
    dispatchMode: DISPATCH_MODES.includes(config.dispatchMode) ? config.dispatchMode : DEFAULT_DISPATCH_MODE,
    pollIntervalMs:
      Number.isFinite(interval) && interval >= MIN_POLL_INTERVAL_MS && interval <= MAX_POLL_INTERVAL_MS
        ? Math.round(interval)
        : DEFAULT_POLL_INTERVAL_MS,
    maxNotifications:
      Number.isFinite(maxNotifications) && maxNotifications >= 1 && maxNotifications <= 50
        ? Math.round(maxNotifications)
        : DEFAULT_MAX_NOTIFICATIONS,
    // v0.3.6：归档任务保留分钟数（0..10080；0 = 不自动删除，默认 30 分钟）。
    archiveRetentionMinutes:
      config.archiveRetentionMinutes !== undefined &&
      config.archiveRetentionMinutes !== null &&
      config.archiveRetentionMinutes !== '' &&
      Number.isFinite(archiveMinutes) &&
      archiveMinutes >= MIN_ARCHIVE_RETENTION_MINUTES &&
      archiveMinutes <= MAX_ARCHIVE_RETENTION_MINUTES
        ? Math.round(archiveMinutes)
        : DEFAULT_ARCHIVE_RETENTION_MINUTES,
    // v0.8.2：闲置「进行中」卡片巡检阈值（0..1440 分钟；0 = 关闭，默认 5 分钟）。
    staleCheckMinutes:
      config.staleCheckMinutes !== undefined &&
      config.staleCheckMinutes !== null &&
      config.staleCheckMinutes !== '' &&
      Number.isFinite(staleMinutes) &&
      staleMinutes >= MIN_STALE_CHECK_MINUTES &&
      staleMinutes <= MAX_STALE_CHECK_MINUTES
        ? Math.round(staleMinutes)
        : DEFAULT_STALE_CHECK_MINUTES,
    // v0.12.1：长耗时任务主动巡检阈值（0..1440 分钟；0 = 关闭，默认 10 分钟）。
    longRunningCheckMinutes: (() => {
      const n = Number(config.longRunningCheckMinutes)
      return config.longRunningCheckMinutes !== undefined &&
        config.longRunningCheckMinutes !== null &&
        config.longRunningCheckMinutes !== '' &&
        Number.isFinite(n) &&
        n >= MIN_LONG_RUNNING_CHECK_MINUTES &&
        n <= MAX_LONG_RUNNING_CHECK_MINUTES
        ? Math.round(n)
        : DEFAULT_LONG_RUNNING_CHECK_MINUTES
    })(),
    // v0.2.0 完成回执收件人：未绑定 / 空白 = null。
    mainSessionId: (() => {
      const id = typeof config.mainSessionId === 'string' ? config.mainSessionId.trim() : ''
      return id !== '' ? id : null
    })(),
    mainSessionTitle: trimmed(config.mainSessionTitle, SESSION_TITLE_MAX),
    workspaceLeads: normalizeWorkspaceLeads(config.workspaceLeads),
    // v0.2.3：看板「工作区」过滤选择（UI 偏好，'' = 全部工作区；坏值回退默认）。
    workspaceFilter: normalizeWorkspaceSelection(config.workspaceFilter),
    // v0.2.3：新建行「任务所属工作区」选择（UI 偏好，'' = 未选择；坏值回退默认）。
    workspaceDraft: normalizeWorkspaceSelection(config.workspaceDraft),
    // v0.5.0 / v0.12.0：Git Worktree 隔离策略（auto | always | off）与合入方式（apply | commit | manual）。
    // 兼容旧配置：仅传布尔 worktreeIsolation 时 false→off、true→always。
    ...(() => {
      const isolationMode =
        config.worktreeIsolation === false
          ? 'off'
          : WORKTREE_ISOLATION_MODES.includes(config.worktreeIsolationMode) &&
              !(config.worktreeIsolation === true && config.worktreeIsolationMode === 'off')
            ? config.worktreeIsolationMode
            : config.worktreeIsolation === true
              ? 'always'
              : DEFAULT_WORKTREE_ISOLATION_MODE
      const mergeMode = WORKTREE_MERGE_MODES.includes(config.worktreeMergeMode)
        ? config.worktreeMergeMode
        : DEFAULT_WORKTREE_MERGE_MODE
      return {
        worktreeIsolation: isolationMode !== 'off',
        worktreeIsolationMode: isolationMode,
        worktreeMergeMode: mergeMode,
      }
    })(),
    // v0.7.0：全局 Worker 模型（null = 跟随组长/默认；切换后立即同步到所有在跑 Worker）。
    workerModel: normalizeWorkerModel(config.workerModel),
  }
}

/**
 * 规范化 `questionOptions`（§1.9）：只保留非空字符串，逐个 trim 截 80 字符，去重，最多 4 个。
 * 非法项（非字符串 / 空串 / 重复）静默过滤——组长的选项是提示，不值得为一项写错整条任务。
 */
export function normalizeQuestionOptions(raw) {
  if (!Array.isArray(raw)) return []
  const options = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const text = trimmed(item, MAX_OPTION_CHARS)
    if (text === '' || options.includes(text)) continue
    options.push(text)
    if (options.length >= MAX_QUESTION_OPTIONS) break
  }
  return options
}

/** 规范化父任务 id（v0.3.5）：只接受合法 `t-<数字>` 且禁止自引用，否则返回 null。 */
export function normalizeParentTaskId(value, selfId = '') {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!/^t-[0-9]{1,6}$/.test(raw)) return null
  const self = typeof selfId === 'string' ? selfId.trim().toLowerCase() : ''
  if (self !== '' && raw === self) return null
  return raw
}

/**
 * v0.4.0：规范化前置依赖任务列表（`dependsOn: string[]`）。
 * 支持传入 `string[]` 或逗号/分号/空白分隔字符串（如 `"t-1, t-2"`）；只保留合法 `t-<数字>`，
 * 去重并排除自身 `selfId`，上限 `MAX_DEPENDS_ON`（16）。
 */
export function normalizeDependsOn(raw, selfId = '') {
  const self = typeof selfId === 'string' ? selfId.trim().toLowerCase() : ''
  const parts = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,，;；]+/)
      : []
  const out = []
  for (const item of parts) {
    if (typeof item !== 'string') continue
    const id = item.trim().toLowerCase()
    if (!/^t-[0-9]{1,6}$/.test(id)) continue
    if (self !== '' && id === self) continue
    if (out.includes(id)) continue
    out.push(id)
    if (out.length >= MAX_DEPENDS_ON) break
  }
  return out
}

/**
 * v0.4.0：检测把 `taskId` 的依赖设为 `nextDependsOn` 是否会在板内形成有向环（含自环与传递环）。
 * @returns {string[]|null} 若成环则返回环路径数组（如 `['t-1','t-2','t-1']`），无环返回 `null`。
 */
export function findDependencyCycle(state, taskId, nextDependsOn) {
  const start = typeof taskId === 'string' ? taskId.trim().toLowerCase() : ''
  const deps = normalizeDependsOn(nextDependsOn)
  if (start === '' || deps.length === 0) return null
  if (deps.includes(start)) return [start, start]
  const tasks = state && Array.isArray(state.tasks) ? state.tasks : []
  const map = new Map()
  for (const t of tasks) {
    if (t && typeof t.id === 'string') {
      map.set(t.id.toLowerCase(), Array.isArray(t.dependsOn) ? t.dependsOn : [])
    }
  }
  map.set(start, deps)
  const visiting = new Set([start])
  const visited = new Set()
  const dfs = (current, path) => {
    const children = map.get(current) || []
    for (const next of children) {
      const id = String(next).toLowerCase()
      if (id === start) return [...path, start]
      if (visiting.has(id) || visited.has(id)) continue
      visiting.add(id)
      const hit = dfs(id, [...path, id])
      if (hit) return hit
      visiting.delete(id)
      visited.add(id)
    }
    return null
  }
  return dfs(start, [start])
}

/**
 * v0.4.0：校验用户 / 模型显式提交的 `dependsOn` 列表（建任务 / 更新任务时调用）：
 *  - 格式非法或自依赖直接报错（`bad-request` / `conflict`）；
 *  - 引用的前置任务当前必须在看板中真实存在（防止手误写错不存在的 `t-999`）；
 *  - 不得构成循环依赖（`conflict`）。
 */
function assertValidDependsOnInput(state, selfId, rawDependsOn) {
  const self = typeof selfId === 'string' ? selfId.trim().toLowerCase() : ''
  const rawItems = Array.isArray(rawDependsOn)
    ? rawDependsOn
    : typeof rawDependsOn === 'string'
      ? rawDependsOn.split(/[\s,，;；]+/).filter((s) => s.trim() !== '')
      : null
  if (rawItems === null) {
    throw new BoardError('bad-request', 'dependsOn 必须是任务 id 数组或逗号分隔字符串')
  }
  const normalized = []
  for (const item of rawItems) {
    if (typeof item !== 'string' || !/^t-[0-9]{1,6}$/i.test(item.trim())) {
      throw new BoardError('bad-request', '非法的前置依赖任务 id：' + String(item))
    }
    const id = item.trim().toLowerCase()
    if (self !== '' && id === self) {
      throw new BoardError('conflict', '任务不能依赖自身：' + id)
    }
    const target = state && Array.isArray(state.tasks) ? state.tasks.find((t) => t && t.id.toLowerCase() === id) : null
    if (!target) {
      throw new BoardError('bad-request', '前置依赖任务不存在：' + id)
    }
    if (!normalized.includes(id)) normalized.push(id)
    if (normalized.length > MAX_DEPENDS_ON) {
      throw new BoardError('bad-request', '单条任务最多设置 ' + MAX_DEPENDS_ON + ' 个前置依赖')
    }
  }
  if (self !== '' && normalized.length > 0) {
    const cycle = findDependencyCycle(state, self, normalized)
    if (cycle) {
      throw new BoardError('conflict', '任务依赖存在循环引用：' + cycle.join(' → '))
    }
  }
  return normalized
}

/**
 * v0.4.0：返回当前仍在阻塞 `task` 的未完成前置任务 id 列表。
 *  - 前置卡存在且 `status === 'todo' || status === 'doing'` → 仍在阻塞；
 *  - 前置卡已 `done` / `archived`，或归档满保留期后已被 `pruneArchivedTasks` 自动淘汰 → 视为已满足，不死锁后置任务。
 */
export function unresolvedDependencies(state, task) {
  if (!task || !Array.isArray(task.dependsOn) || task.dependsOn.length === 0) return []
  const tasks = state && Array.isArray(state.tasks) ? state.tasks : []
  const blocking = []
  for (const depId of task.dependsOn) {
    const dep = tasks.find((item) => item && item.id.toLowerCase() === String(depId).toLowerCase())
    if (dep && dep.status !== 'done' && dep.status !== 'archived') {
      blocking.push(dep.id)
    }
  }
  return blocking
}

function normalizeWorktreeLinks(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const rel = item.trim()
    if (rel === '' || out.includes(rel)) continue
    out.push(rel)
    if (out.length >= 32) break
  }
  return out
}

function normalizeTask(raw, index) {
  if (!isPlainObject(raw)) return null
  const status = STATUSES.includes(raw.status) ? raw.status : 'todo'
  const title = trimmed(raw.title, MAX_TITLE_CHARS)
  if (title === '') return null
  const id = trimmed(raw.id, 40) || 't-' + String(index + 1)
  // §1.9：flagged 但问题为空（坏数据 / 老版本写坏）→ 保守降级为未 flag，不丢整条任务。
  // archived 是终态：旧 board.json 里归档后仍带标记的，读盘时也按未 flag 处理（§1.9 第 5 条）。
  const question = trimmed(raw.question, MAX_QUESTION_CHARS)
  const needsUser = raw.needsUser === true && question !== '' && status !== 'archived'
  return {
    id,
    title,
    note: truncateNote(raw.note, MAX_NOTE_CHARS),
    status,
    source: raw.source === 'agent' ? 'agent' : raw.source === 'schedule' ? 'schedule' : 'user',
    scheduleId: trimmed(raw.scheduleId, 40) || null,
    sessionId: typeof raw.sessionId === 'string' && raw.sessionId !== '' ? raw.sessionId : null,
    // 最近一次投递给哪个会话（看板详情里「打开执行对话」用）。
    dispatchedSessionId: typeof raw.dispatchedSessionId === 'string' && raw.dispatchedSessionId !== '' ? raw.dispatchedSessionId : null,
    dispatchedSessionTitle: trimmed(raw.dispatchedSessionTitle, 200),
    // v0.2.0 完成回执记账：null = 尚未把结论推给主会话；只在 board.json / Snapshot.tasks 出现。
    reportedAt: asString(raw.reportedAt) || null,
    // v0.2.0 / v0.6.0 自动建任务标记：'lead-dispatch'（组长派发）| 'direct-worker'（直连 Worker / MCP）| null。
    autoDispatch:
      raw.autoDispatch === LEAD_AUTO_MARK
        ? LEAD_AUTO_MARK
        : raw.autoDispatch === DIRECT_WORKER_AUTO_MARK
          ? DIRECT_WORKER_AUTO_MARK
          : null,
    // v0.6.0：直连 Worker 完成时是否自动三路合入隔离工作树（默认 true，省外部大脑 Token）。
    autoMerge: raw.autoMerge !== false,
    // v0.3.5 子卡所属父任务 id（fan-out 切片 / 合并 / 验证子卡）；顶层任务为 null。
    parentTaskId: normalizeParentTaskId(raw.parentTaskId, id),
    // v0.4.0 前置依赖任务列表（无前置依赖为空数组 []）。
    dependsOn: normalizeDependsOn(raw.dependsOn, id),
    // v0.5.0 Git Worktree 物理隔离记录（无隔离时为 null / []）。
    worktreePath: trimmed(raw.worktreePath, 1024) || null,
    worktreeBranch: trimmed(raw.worktreeBranch, 200) || null,
    worktreeBaseCommit: trimmed(raw.worktreeBaseCommit, 80) || null,
    worktreeLinks: normalizeWorktreeLinks(raw.worktreeLinks),
    // v0.2.2「待你处理」（§1.9）：不新增 status，只在任务上打标记 + 问题 / 选项 / 提问者。
    needsUser,
    question: needsUser ? question : '',
    questionOptions: needsUser ? normalizeQuestionOptions(raw.questionOptions) : [],
    askedAt: needsUser ? asString(raw.askedAt) || null : null,
    askedBy: needsUser ? asString(raw.askedBy) || null : null,
    lastAnswer: trimmed(raw.lastAnswer, MAX_ANSWER_CHARS),
    answeredAt: asString(raw.answeredAt) || null,
    cwd: typeof raw.cwd === 'string' && raw.cwd !== '' ? raw.cwd : null,
    assignee: trimmed(raw.assignee, 200),
    // v0.2.9（§2）：宿主独占的「执行会话 id / 执行状态」。模型不可写（不在 taskboard_update 白名单、
    // applyTaskUpdate 也不读这两个键），老 board.json 缺字段一律 null；v0.3.9：终态（done/archived）下
    // 历史残留的 'running' 读盘自动收敛为 'ended'。
    workerSessionId: trimmed(raw.workerSessionId, 200) || null,
    workerRunState: WORKER_RUN_STATES.includes(raw.workerRunState)
      ? raw.workerRunState === 'running' && (status === 'done' || status === 'archived')
        ? 'ended'
        : raw.workerRunState
      : null,
    result: truncateNote(raw.result, MAX_NOTE_CHARS),
    createdAt: asString(raw.createdAt) || iso(Date.now()),
    updatedAt: asString(raw.updatedAt) || asString(raw.createdAt) || iso(Date.now()),
    startedAt: asString(raw.startedAt) || null,
    finishedAt: asString(raw.finishedAt) || null,
    archivedAt: asString(raw.archivedAt) || null,
    notifiedAt: asString(raw.notifiedAt) || null,
    notificationCount: Number.isFinite(Number(raw.notificationCount)) ? Math.max(0, Math.round(Number(raw.notificationCount))) : 0,
    lastError: trimmed(raw.lastError, 500),
  }
}

/** 把磁盘上的原始值规范化成可信状态；坏任务被丢弃并计入 dropped。 */
export function normalizeBoard(raw) {
  if (!isPlainObject(raw)) return { state: createEmptyBoard(), dropped: 0 }
  const state = createEmptyBoard()
  state.config = normalizeConfig(raw.config)
  const rawTasks = Array.isArray(raw.tasks) ? raw.tasks : []
  const tasks = []
  const seen = new Set()
  for (let i = 0; i < rawTasks.length; i++) {
    const task = normalizeTask(rawTasks[i], i)
    if (!task || seen.has(task.id)) continue
    seen.add(task.id)
    tasks.push(task)
  }
  state.tasks = tasks
  let maxId = 0
  for (const task of tasks) {
    const match = /^t-(\d+)$/.exec(task.id)
    if (match) maxId = Math.max(maxId, Number(match[1]))
  }
  const rawNext = Number(raw.nextId)
  state.nextId = Math.max(Number.isFinite(rawNext) ? Math.round(rawNext) : 1, maxId + 1, 1)
  // v0.10.0：规范化独立 SOP 流程库与 nextSopId。
  const rawSops = Array.isArray(raw.sops) ? raw.sops : []
  const sops = []
  const seenSop = new Set()
  let maxSopId = 0
  for (let i = 0; i < rawSops.length; i += 1) {
    const item = normalizeSop(rawSops[i], i)
    if (!item || seenSop.has(item.id)) continue
    seenSop.add(item.id)
    sops.push(item)
    const m = /^sop-(\d+)$/.exec(item.id)
    if (m) maxSopId = Math.max(maxSopId, Number(m[1]))
  }
  state.sops = sops
  const rawNextSop = Number(raw.nextSopId)
  state.nextSopId = Math.max(Number.isFinite(rawNextSop) ? Math.round(rawNextSop) : 1, maxSopId + 1, 1)
  // v0.8.0 / v0.10.0：规范化定时触发器列表与 nextScheduleId。
  const rawSchedules = Array.isArray(raw.schedules) ? raw.schedules : []
  const schedules = []
  const seenSched = new Set()
  let maxSchedId = 0
  for (let i = 0; i < rawSchedules.length; i += 1) {
    const item = normalizeSchedule(rawSchedules[i], i)
    if (!item || seenSched.has(item.id)) continue
    seenSched.add(item.id)
    schedules.push(item)
    const m = /^s-(\d+)$/.exec(item.id)
    if (m) maxSchedId = Math.max(maxSchedId, Number(m[1]))
  }
  state.schedules = schedules
  const rawNextSched = Number(raw.nextScheduleId)
  state.nextScheduleId = Math.max(Number.isFinite(rawNextSched) ? Math.round(rawNextSched) : 1, maxSchedId + 1, 1)
  const rawRev = Number(raw.revision)
  state.revision = Number.isFinite(rawRev) ? Math.max(0, Math.round(rawRev)) : 0
  state.updatedAt = asString(raw.updatedAt) || iso(Date.now())
  return { state, dropped: rawTasks.length - tasks.length }
}

/** 读板；坏文件改名保留现场后从空板开始。 */
export function loadBoardFromDisk(filePath = boardPath()) {
  if (!existsSync(filePath)) return { state: createEmptyBoard(), warnings: [] }
  const parsed = readJsonFile(filePath)
  if (!parsed) {
    const backup = filePath + '.corrupt-' + Date.now()
    try {
      renameSync(filePath, backup)
    } catch {
      /* 留不住现场也不阻塞启动 */
    }
    return { state: createEmptyBoard(), warnings: ['board.json 解析失败，已备份到 ' + backup] }
  }
  const { state, dropped } = normalizeBoard(parsed)
  const warnings = dropped > 0 ? [String(dropped) + ' 个任务记录不合法已丢弃'] : []
  return { state, warnings }
}

/**
 * 写前重读：如果盘上的 revision 比内存新，说明别的进程写过（例如同时开了测试实例），
 * 就整体采用盘上的状态再改，避免「整份内存状态覆盖掉别人的修改」（丢更新）。
 * @returns {boolean} 是否发生了重载
 */
export function reloadBoardIfStale(rt) {
  try {
    if (!rt || !rt.filePath || !existsSync(rt.filePath)) return false
    const loaded = loadBoardFromDisk(rt.filePath)
    const disk = loaded && loaded.state
    if (!disk) return false
    if (Number(disk.revision) > Number(rt.state && rt.state.revision)) {
      rt.state = disk
      return true
    }
  } catch (error) {
    console.warn('[taskboard] 重读看板失败：' + describeError(error))
  }
  return false
}

/** 提交变更：revision+1、updatedAt、落盘。写盘失败不抛（内存仍是真源）。 */
export function commitBoard(state, filePath = boardPath()) {
  state.revision = (Number(state.revision) || 0) + 1
  state.updatedAt = iso(Date.now())
  try {
    writeJsonAtomic(filePath, state)
    return { saved: true }
  } catch (error) {
    console.warn('[taskboard] 看板写盘失败：' + describeError(error))
    return { saved: false, error: describeError(error) }
  }
}

/* ------------------------------------------------------------------ *
 * 粘贴图片附件（v0.2.0，§2.1）
 *
 * 设计要点：
 *  - 优先复用 DSH 附件服务（ctx.attachments）；服务不可用时退到本插件目录自建存储；
 *  - note 只存短引用 attachment://<uuid>，绝不存 base64（note 会进派单消息 / prompt）；
 *  - id 是 randomUUID（不可猜）；读取只按索引里的 id 查，不把用户输入拼进文件路径。
 * ------------------------------------------------------------------ */

/** 附件目录：默认与 board.json 同级的 attachments/（即 $DSH_HOME/storages/dsh-taskboard/attachments）。 */
export function attachmentsDir() {
  return join(dirname(boardPath()), ATTACHMENT_DIRNAME)
}

export function attachmentRef(id) {
  return 'attachment://' + String(id)
}

/** 从 data URL 解出图片字节；校验 MIME 白名单、5 MB 上限与文件头。纯函数，便于单测。 */
export function decodeImageDataUrl(dataUrl) {
  const text = typeof dataUrl === 'string' ? dataUrl.trim() : ''
  const match = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(text)
  if (!match) throw new BoardError('bad-request', '图片数据格式不合法：需要 data:<mime>;base64,<...>')
  const mime = match[1].toLowerCase()
  if (!ATTACHMENT_MEDIA_TYPES.includes(mime)) {
    throw new BoardError('bad-request', '不支持的图片类型：' + mime + '（仅支持 png / jpeg / webp / gif）')
  }
  const base64 = match[2]
  let bytes
  try {
    bytes = Buffer.from(base64, 'base64')
  } catch {
    throw new BoardError('bad-request', '图片 base64 解码失败')
  }
  // FileReader 产出的 data URL 是规范 base64；非规范形式（空白 / URL-safe 字符 / 多余填充）直接拒绝。
  if (bytes.length === 0 || bytes.toString('base64') !== base64) {
    throw new BoardError('bad-request', '图片 base64 不是规范编码')
  }
  if (bytes.length > MAX_ATTACHMENT_BYTES) {
    throw new BoardError(
      'bad-request',
      '图片超过大小上限：' + bytes.length + ' 字节（最多 ' + MAX_ATTACHMENT_BYTES + ' 字节 / 5 MB）',
      { size: bytes.length, max: MAX_ATTACHMENT_BYTES },
    )
  }
  const sniffed = sniffImageMime(bytes)
  if (sniffed === '') throw new BoardError('bad-request', '无法识别的图片数据（文件头不是 png / jpeg / webp / gif）')
  if (sniffed !== mime) throw new BoardError('bad-request', '图片内容与声明类型不一致：声明 ' + mime + '，实际 ' + sniffed)
  return { mime, bytes }
}

/** 按 magic bytes 识别图片类型；识别不了返回空串。纯函数。 */
export function sniffImageMime(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(0)
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) {
    return 'image/png'
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 6) {
    const head = String.fromCharCode(data[0], data[1], data[2], data[3], data[4], data[5])
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  }
  if (data.length >= 12) {
    const riff = String.fromCharCode(data[0], data[1], data[2], data[3])
    const webp = String.fromCharCode(data[8], data[9], data[10], data[11])
    if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp'
  }
  return ''
}

/** note 里不同附件引用的个数（同一 id 重复出现只算一个）。纯函数。 */
export function countAttachmentRefs(note) {
  if (typeof note !== 'string' || note === '') return 0
  const ids = new Set()
  ATTACHMENT_REF_PATTERN.lastIndex = 0
  let match
  while ((match = ATTACHMENT_REF_PATTERN.exec(note)) !== null) ids.add(match[1])
  return ids.size
}

/** `add-task` / `update-task` 的 note 校验：单任务最多 8 个不同附件引用（§2.1）。 */
export function assertNoteAttachments(note) {
  if (typeof note !== 'string') return
  const count = countAttachmentRefs(note)
  if (count > MAX_TASK_ATTACHMENTS) {
    throw new BoardError('bad-request', '一条任务最多 ' + MAX_TASK_ATTACHMENTS + ' 个图片附件（当前 ' + count + ' 个）', {
      count,
      max: MAX_TASK_ATTACHMENTS,
    })
  }
}

function attachmentIndexPath(dir) {
  return join(dir, ATTACHMENT_INDEX_FILENAME)
}

/** 读索引：文件缺失 = 空索引；JSON / 结构损坏时标记 corrupt（读端点报 internal）。 */
function readAttachmentIndexState(dir) {
  const file = attachmentIndexPath(dir)
  if (!existsSync(file)) return { entries: {}, corrupt: false }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!isPlainObject(parsed) || !isPlainObject(parsed.entries)) return { entries: {}, corrupt: true }
    const entries = {}
    for (const [id, entry] of Object.entries(parsed.entries)) {
      if (!ATTACHMENT_ID_PATTERN.test(id) || !isPlainObject(entry)) continue
      entries[id] = entry
    }
    return { entries, corrupt: false }
  } catch {
    return { entries: {}, corrupt: true }
  }
}

/** 供 UI / 测试读取索引（只返回合法条目）。 */
export function loadAttachmentIndex(dir = attachmentsDir()) {
  return readAttachmentIndexState(dir).entries
}

let attachmentWriteChain = Promise.resolve()

/** 串行化索引写：一次连贴多张图时 Promise.all 也不会互相覆盖。 */
function enqueueAttachmentWrite(task) {
  const run = attachmentWriteChain.then(task, task)
  attachmentWriteChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

function mapAttachmentServiceError(error) {
  const code = error && typeof error.code === 'string' ? error.code : ''
  const message = describeError(error)
  if (code === 'ATTACHMENT_NOT_FOUND') return new BoardError('not-found', '附件不存在：' + message, { cause: code })
  if (
    /^(?:UNSUPPORTED_IMAGE_TYPE|INVALID_IMAGE_BASE64|INVALID_IMAGE|IMAGE_TYPE_MISMATCH|IMAGE_TOO_LARGE|IMAGES_TOO_LARGE|TOO_MANY_IMAGES|IMAGE_TOO_MANY_PIXELS|IMAGE_DIMENSION_TOO_LARGE)$/.test(
      code,
    )
  ) {
    return new BoardError('bad-request', '图片校验失败：' + message, { cause: code })
  }
  return new BoardError('internal', '附件存储失败：' + message, { cause: code })
}

/**
 * 保存一张粘贴图片（异步）。
 * @param {string} dataUrl `data:image/<png|jpeg|webp|gif>;base64,…`
 * @param {{dir?:string, name?:string, attachmentsService?:object, now?:number}} [options]
 * @returns {Promise<{id:string, ref:string, mime:string, size:number, name:string}>}
 */
export async function saveAttachment(dataUrl, options = {}) {
  const dir = typeof options.dir === 'string' && options.dir !== '' ? options.dir : attachmentsDir()
  const name = trimmed(options.name, 200)
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const { mime, bytes } = decodeImageDataUrl(dataUrl)
  const id = randomUUID()
  const service = options.attachmentsService
  const entry = { id, mime, size: bytes.length, name, createdAt: iso(now), backend: 'local' }
  if (service && typeof service.saveImages === 'function') {
    let ref
    try {
      const refs = await service.saveImages([
        { data: bytes, mediaType: mime, ...(name === '' ? {} : { name }) },
      ])
      ref = Array.isArray(refs) ? refs[0] : null
    } catch (error) {
      throw mapAttachmentServiceError(error)
    }
    if (!ref || typeof ref.attachmentId !== 'string' || ref.attachmentId === '') {
      throw new BoardError('internal', '附件服务没有返回有效引用')
    }
    entry.backend = 'dsh'
    entry.ref = ref
    // 附件服务会按部署策略归一化（例如带 alpha 的 PNG 转 WebP）：以服务返回的 ref 为准。
    if (typeof ref.mediaType === 'string' && ATTACHMENT_MEDIA_TYPES.includes(ref.mediaType)) entry.mime = ref.mediaType
    if (typeof ref.bytes === 'number' && ref.bytes > 0) entry.size = ref.bytes
  } else {
    const file = id + '.' + ATTACHMENT_EXTENSIONS[mime]
    try {
      mkdirSync(dir, { recursive: true })
      const tmp = join(dir, file + '.tmp-' + process.pid)
      writeFileSync(tmp, bytes)
      renameSync(tmp, join(dir, file))
    } catch (error) {
      throw new BoardError('internal', '附件写盘失败：' + describeError(error))
    }
    entry.file = file
  }
  await enqueueAttachmentWrite(() => {
    let state = readAttachmentIndexState(dir)
    if (state.corrupt) {
      // 索引损坏：保留现场（改名），从空索引继续，避免上传永远失败。
      try {
        renameSync(attachmentIndexPath(dir), attachmentIndexPath(dir) + '.corrupt-' + now)
      } catch {
        /* best-effort */
      }
      state = { entries: {}, corrupt: false }
    }
    state.entries[id] = entry
    try {
      mkdirSync(dir, { recursive: true })
      writeJsonAtomic(attachmentIndexPath(dir), {
        version: ATTACHMENT_INDEX_VERSION,
        updatedAt: iso(now),
        entries: state.entries,
      })
    } catch (error) {
      throw new BoardError('internal', '附件索引写盘失败：' + describeError(error))
    }
  })
  return { id, ref: attachmentRef(id), mime: entry.mime, size: entry.size, name }
}

/**
 * 读取一张附件（异步）。id 只接受 UUID 形式，且必须命中本插件索引；
 * 自建后端额外把解析后的绝对路径限制在附件目录内（§2.1）。
 * @param {string} id
 * @param {{dir?:string, attachmentsService?:object}} [options]
 * @returns {Promise<{id:string, mime:string, size:number, dataUrl:string}>}
 */
export async function readAttachment(id, options = {}) {
  const raw = typeof id === 'string' ? id.trim() : ''
  if (raw === '') throw new BoardError('bad-request', '缺少附件 id')
  if (!ATTACHMENT_ID_PATTERN.test(raw)) throw new BoardError('bad-request', '附件 id 格式不合法')
  const dir = typeof options.dir === 'string' && options.dir !== '' ? options.dir : attachmentsDir()
  const state = readAttachmentIndexState(dir)
  if (state.corrupt) throw new BoardError('internal', '附件索引损坏，无法读取')
  const entry = state.entries[raw]
  if (!entry) throw new BoardError('not-found', '附件不存在：' + raw, { id: raw })
  const mime = typeof entry.mime === 'string' ? entry.mime : ''
  if (!ATTACHMENT_MEDIA_TYPES.includes(mime)) throw new BoardError('internal', '附件索引损坏：MIME 不合法')
  if (entry.backend === 'dsh') {
    const service = options.attachmentsService
    if (!service || typeof service.readImage !== 'function') {
      throw new BoardError('internal', '附件服务不可用，无法读取已存储的图片')
    }
    let stored
    try {
      stored = await service.readImage(entry.ref)
    } catch (error) {
      throw mapAttachmentServiceError(error)
    }
    const data = stored && stored.data
    if (!data || typeof data.byteLength !== 'number' || data.byteLength === 0) {
      throw new BoardError('internal', '附件服务没有返回有效图片数据')
    }
    return {
      id: raw,
      mime,
      size: data.byteLength,
      dataUrl: 'data:' + mime + ';base64,' + Buffer.from(data).toString('base64'),
    }
  }
  const file = typeof entry.file === 'string' ? entry.file : ''
  if (!ATTACHMENT_FILE_PATTERN.test(file)) throw new BoardError('internal', '附件索引损坏：文件名不合法')
  const base = resolve(dir)
  const full = resolve(base, file)
  const prefix = base.endsWith(sep) ? base : base + sep
  // 防御性路径校验：正常文件名已在上面限死，这里再确认解析结果仍在附件目录内。
  if (!full.startsWith(prefix)) {
    throw new BoardError('bad-request', '附件路径非法')
  }
  let bytes
  try {
    bytes = readFileSync(full)
  } catch {
    throw new BoardError('not-found', '附件文件不存在：' + raw, { id: raw })
  }
  return {
    id: raw,
    mime,
    size: bytes.length,
    dataUrl: 'data:' + mime + ';base64,' + bytes.toString('base64'),
  }
}

/* ------------------------------------------------------------------ *
 * Git Worktree 物理隔离与依赖软链引擎（v0.5.0）
 * ------------------------------------------------------------------ */

/** Worktree 根目录：默认与 board.json 同级的 worktrees/（即 $DSH_HOME/storages/dsh-taskboard/worktrees）。 */
export function worktreesDir(boardFilePath = boardPath()) {
  const target = typeof boardFilePath === 'string' && boardFilePath.trim() !== '' ? boardFilePath.trim() : boardPath()
  return join(dirname(target), WORKTREE_DIRNAME)
}

/**
 * 快速向上查找包含 `.git` 的目录（纯 fs 检测，零子进程开销）。
 * 对单测假路径（`C:\work\a`）或非 Git 目录在 <0.1ms 内返回 `null`。
 */
export function findDotGitUpwards(startDir) {
  const raw = typeof startDir === 'string' ? startDir.trim() : ''
  if (raw === '' || !existsSync(raw)) return null
  let cur = resolve(raw)
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      if (existsSync(join(cur, '.git'))) return cur
    } catch {
      return null
    }
    const parent = dirname(cur)
    if (!parent || parent === cur) break
    cur = parent
  }
  return null
}

const gitRepoInfoCache = new Map()

export function clearGitRepoInfoCache() {
  gitRepoInfoCache.clear()
}

/**
 * 解析目标目录所属的 Git 主仓库根目录与当前 `HEAD` 提交。
 * 若不是 Git 仓库或尚无任何 commit（无 `HEAD`），返回 `null`（自动退回单目录串行模式）。
 * @param {string} startDir
 * @param {{fresh?:boolean, now?:number}} [options]
 * @returns {{repoRoot:string, headCommit:string}|null}
 */
export function resolveGitRepoInfo(startDir, options = {}) {
  const dotGitHolder = findDotGitUpwards(startDir)
  if (!dotGitHolder) return null
  const cacheKey = normalizePathForCompare(dotGitHolder)
  const now = typeof options.now === 'number' ? options.now : Date.now()
  if (options.fresh !== true && cacheKey !== '') {
    const cached = gitRepoInfoCache.get(cacheKey)
    if (cached && now - cached.at < GIT_INFO_CACHE_MS) {
      return cached.value
    }
  }
  try {
    const topRaw = execFileSync('git', ['-C', dotGitHolder, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5000,
    }).trim()
    if (topRaw === '') return null
    const repoRoot = resolve(topRaw)
    const headCommit = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--verify', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5000,
    }).trim()
    if (!/^[0-9a-f]{40}$/i.test(headCommit)) {
      if (cacheKey !== '') gitRepoInfoCache.set(cacheKey, { value: null, at: now })
      return null
    }
    const value = { repoRoot, headCommit }
    if (cacheKey !== '') gitRepoInfoCache.set(cacheKey, { value, at: now })
    return value
  } catch {
    if (cacheKey !== '') gitRepoInfoCache.set(cacheKey, { value: null, at: now })
    return null
  }
}

function isSymlinkPath(targetPath) {
  try {
    return lstatSync(targetPath).isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * 递归枚举仓库内浅层子目录（相对路径，含空串代表根目录），用于自动探测 monorepo 子项目的
 * `node_modules` / `.venv` / `venv` 依赖目录。
 * 绝不进入符号链接、`.git`、隐藏目录或构建产物目录，并限制最大深度与目录数，确保大仓 < 5ms 完成。
 */
function walkProjectSubdirs(rootDir, { maxDepth = 5, maxDirs = 400 } = {}) {
  const dirs = ['']
  const queue = [{ rel: '', depth: 0 }]
  while (queue.length > 0 && dirs.length < maxDirs) {
    const { rel, depth } = queue.shift()
    if (depth >= maxDepth) continue
    const abs = rel === '' ? rootDir : join(rootDir, rel)
    let entries
    try {
      entries = readdirSync(abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (dirs.length >= maxDirs) break
      if (!entry || !entry.isDirectory()) continue
      const name = entry.name
      if (!name || name.startsWith('.') || WORKTREE_SCAN_SKIP_DIRS.has(name)) continue
      const nextRel = rel === '' ? name : join(rel, name)
      dirs.push(nextRel)
      queue.push({ rel: nextRel, depth: depth + 1 })
    }
  }
  return dirs
}

/**
 * 将主工作区已有的依赖目录（`node_modules` / `.venv` / `venv`，含多级 monorepo 子项目）通过目录 Junction
 * 软链进隔离 Worktree，使 worker 无需重新 `npm install` 即可直接跑单测或类型检查。
 */
export function linkWorktreeDependencies(repoRoot, wtPath) {
  const linked = []
  if (typeof repoRoot !== 'string' || repoRoot === '' || typeof wtPath !== 'string' || wtPath === '') return linked
  if (!existsSync(repoRoot) || !existsSync(wtPath)) return linked

  const candidates = []
  const subdirs = walkProjectSubdirs(repoRoot, { maxDepth: 5, maxDirs: 400 })
  for (const sub of subdirs) {
    if (sub !== '' && !existsSync(join(wtPath, sub))) continue
    for (const dep of WORKTREE_DEP_DIRS) {
      candidates.push(sub === '' ? dep : join(sub, dep))
    }
  }

  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  for (const rel of candidates) {
    if (linked.length >= 32) break
    const src = join(repoRoot, rel)
    const dst = join(wtPath, rel)
    try {
      if (!existsSync(src)) continue
      const srcStat = lstatSync(src)
      if (!srcStat.isDirectory() && !srcStat.isSymbolicLink()) continue
      if (existsSync(dst) || isSymlinkPath(dst)) continue
      symlinkSync(src, dst, linkType)
      linked.push(rel)
    } catch {
      /* best-effort per dependency dir */
    }
  }
  return linked
}

/**
 * 安全卸载 Worktree 内的所有依赖软链（Junction / symlink，含任意深度的 monorepo 子目录如
 * `frontend/node_modules`、`bundled-plugins/.../frontend/node_modules` 等，以及 Worker 临时创建的依赖软链）。
 * 必须在任何 `git add -A`、`git worktree remove` 或 `rmSync` 之前调用，确保主仓 `node_modules` 毫发无损，
 * 同时避免 Worker 遗留的嵌套依赖软链被快照进临时分支造成假冲突。
 */
export function unlinkWorktreeJunctions(wtPath, recordedLinks = []) {
  if (typeof wtPath !== 'string' || wtPath.trim() === '' || !existsSync(wtPath)) return 0
  const candidates = new Set(normalizeWorktreeLinks(recordedLinks))
  for (const dep of WORKTREE_DEP_DIRS) candidates.add(dep)

  // 有界广度遍历（最多 6 层、500 目录）：仅查找 basename 属于 WORKTREE_DEP_DIRS 的符号链接，绝不递归进符号链接或 .git。
  const depNameSet = new Set(WORKTREE_DEP_DIRS)
  const queue = [{ rel: '', depth: 0 }]
  let visited = 0
  while (queue.length > 0 && visited < 500) {
    const { rel, depth } = queue.shift()
    if (depth > 6) continue
    visited += 1
    const abs = rel === '' ? wtPath : join(wtPath, rel)
    let entries
    try {
      entries = readdirSync(abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry || !entry.name || entry.name === '.git') continue
      const nextRel = rel === '' ? entry.name : join(rel, entry.name)
      if (depNameSet.has(entry.name)) {
        candidates.add(nextRel)
        continue
      }
      if (entry.isDirectory() && depth < 6 && !WORKTREE_SCAN_SKIP_DIRS.has(entry.name)) {
        queue.push({ rel: nextRel, depth: depth + 1 })
      }
    }
  }

  let removed = 0
  for (const rel of candidates) {
    const full = join(wtPath, rel)
    try {
      if (lstatSync(full).isSymbolicLink()) {
        unlinkSync(full)
        removed += 1
      }
    } catch {
      /* already unlinked or missing */
    }
  }
  return removed
}

function repoWorktreeSlug(repoRoot) {
  const tail = (baseName(repoRoot) || 'repo').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32) || 'repo'
  const hash = createHash('sha1').update(normalizePathForCompare(repoRoot)).digest('hex').slice(0, 8)
  return tail + '-' + hash
}

function inferRepoRootFromWorktreeDotGit(wtPath) {
  try {
    const dotGitFile = join(wtPath, '.git')
    if (!existsSync(dotGitFile) || lstatSync(dotGitFile).isDirectory()) return ''
    const text = readFileSync(dotGitFile, 'utf8').trim()
    const match = /^gitdir:\s*(.+)$/i.exec(text)
    if (!match) return ''
    const gitWorktreeAdmin = resolve(wtPath, match[1].trim())
    const worktreesParent = dirname(gitWorktreeAdmin)
    if (baseName(worktreesParent).toLowerCase() !== 'worktrees') return ''
    const dotGitDir = dirname(worktreesParent)
    if (baseName(dotGitDir).toLowerCase() === '.git') return dirname(dotGitDir)
  } catch {
    /* ignore */
  }
  return ''
}

/**
 * 为指定看板任务创建（或复用）隔离的 Git Worktree 与临时分支 `taskboard/<taskId>`。
 */
export function ensureTaskWorktree(rt, task, repoInfo = null) {
  if (!isPlainObject(task)) return null
  const cwd = asString(task.cwd).trim()
  if (cwd === '') return null
  const info = repoInfo || resolveGitRepoInfo(cwd, { fresh: true })
  if (!info) return null
  const { repoRoot, headCommit } = info
  const safeTaskId = asString(task.id).trim().replace(/[^A-Za-z0-9._-]/g, '_')
  if (safeTaskId === '') return null
  const branch = 'taskboard/' + safeTaskId

  // 失败子卡换新 worker 接手重派时：若原 Worktree 目录仍在盘上，直接复用并补齐依赖软链（保留前序半成品进度）。
  const existingPath = asString(task.worktreePath).trim()
  if (existingPath !== '' && existsSync(existingPath)) {
    const newLinks = linkWorktreeDependencies(repoRoot, existingPath)
    task.worktreeLinks = normalizeWorktreeLinks([...(Array.isArray(task.worktreeLinks) ? task.worktreeLinks : []), ...newLinks])
    if (!task.worktreeBranch) task.worktreeBranch = branch
    if (!task.worktreeBaseCommit) task.worktreeBaseCommit = headCommit
    if (rt && rt.state) commitBoard(rt.state, rt.filePath)
    return {
      worktreePath: existingPath,
      branch: task.worktreeBranch,
      baseCommit: task.worktreeBaseCommit,
      links: task.worktreeLinks,
      reused: true,
    }
  }

  const wtParent = join(worktreesDir(rt && rt.filePath), repoWorktreeSlug(repoRoot))
  const wtPath = join(wtParent, safeTaskId)
  mkdirSync(wtParent, { recursive: true })

  if (existsSync(wtPath)) {
    unlinkWorktreeJunctions(wtPath, task.worktreeLinks)
    try {
      execFileSync('git', ['-C', repoRoot, 'worktree', 'remove', '--force', wtPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 10000,
      })
    } catch {
      rmSync(wtPath, { recursive: true, force: true })
    }
  }
  try {
    execFileSync('git', ['-C', repoRoot, 'worktree', 'prune'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5000,
    })
  } catch {
    /* ignore */
  }

  execFileSync('git', ['-C', repoRoot, 'worktree', 'add', '-B', branch, wtPath, headCommit], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: 15000,
  })
  const links = linkWorktreeDependencies(repoRoot, wtPath)
  task.worktreePath = wtPath
  task.worktreeBranch = branch
  task.worktreeBaseCommit = headCommit
  task.worktreeLinks = links
  task.updatedAt = iso(Date.now())
  if (rt && rt.state) commitBoard(rt.state, rt.filePath)
  return { worktreePath: wtPath, branch, baseCommit: headCommit, links, reused: false }
}

/** 路径是否位于名为 `worktrees` 的目录下（插件自己的 Worktree 根；最多上溯 4 层）。 */
function isUnderWorktreesDir(wtPath) {
  let current = wtPath
  for (let depth = 0; depth < 4; depth += 1) {
    const parent = dirname(current)
    if (!parent || parent === current) break
    if (baseName(parent).toLowerCase() === 'worktrees') return true
    current = parent
  }
  return false
}

/**
 * 清理任务关联的隔离 Git Worktree 目录与 `taskboard/<id>` 临时分支（幂等、best-effort，永不抛错）。
 *
 * v0.5.11 加固（防再次误删）：只有在能**证明**该目录确实是本仓注册的 Worktree 时才删目录 ——
 * 证明方式 = `<wt>/.git` 指向 `<repo>/.git/worktrees/<name>`（inferRepoRootFromWorktreeDotGit），
 * 或路径位于名为 `worktrees` 的目录下。证明不了（路径被改坏 / 记录串了 / 目录已被用户换成别的）
 * 就**只清任务字段**（`worktreePath` / `worktreeBranch` / `worktreeBaseCommit` / `worktreeLinks`），
 * 绝不 `rmSync` 一个来路不明的目录。
 */
export function cleanupTaskWorktree(task, repoRootHint = '') {
  if (!isPlainObject(task)) return { cleaned: false }
  const wtPath = asString(task.worktreePath).trim()
  const branch = asString(task.worktreeBranch).trim()
  if (wtPath === '' && branch === '') return { cleaned: false }

  const hintRoot = typeof repoRootHint === 'string' && repoRootHint.trim() !== '' ? repoRootHint.trim() : ''
  const inferredRoot = wtPath !== '' ? inferRepoRootFromWorktreeDotGit(wtPath) : ''
  const repoRoot = inferredRoot || hintRoot || findDotGitUpwards(asString(task.cwd)) || ''
  const proven = wtPath !== '' && (inferredRoot !== '' || isUnderWorktreesDir(wtPath))

  if (proven) {
    unlinkWorktreeJunctions(wtPath, task.worktreeLinks)
    if (repoRoot) {
      try {
        execFileSync('git', ['-C', repoRoot, 'worktree', 'remove', '--force', wtPath], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          timeout: 10000,
        })
      } catch {
        /* fallback rmSync below */
      }
    }
    if (existsSync(wtPath)) {
      unlinkWorktreeJunctions(wtPath, task.worktreeLinks)
      try {
        rmSync(wtPath, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
    if (repoRoot) {
      try {
        execFileSync('git', ['-C', repoRoot, 'worktree', 'prune'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          timeout: 5000,
        })
      } catch {
        /* ignore */
      }
      if (branch !== '' && branch.startsWith('taskboard/')) {
        try {
          execFileSync('git', ['-C', repoRoot, 'branch', '-D', branch], {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            timeout: 5000,
          })
        } catch {
          /* branch may already be deleted */
        }
      }
    }
  } else {
    console.warn(
      '[taskboard] 无法证明目录是本仓注册的 Worktree，只清任务字段、不删目录：' + (wtPath || branch),
    )
  }

  task.worktreePath = null
  task.worktreeBranch = null
  task.worktreeBaseCommit = null
  task.worktreeLinks = []
  return { cleaned: proven }
}

/* ------------------------------------------------------------------ *
 * v0.5.11：隔离工作树合入 = 逐文件三方合并
 *   事故背景：v0.5.2 的「git diff + 按文件 git apply」区分不了「用户未提交 WIP / 前序切片改动 /
 *   工作树快照遗漏」，删除动作会直接落到主工作区未提交文件上（用户两次被误删后手工恢复）。
 *   新算法：对每个 worker 改动路径做 base（merge-base）/ ours（主工作区当前文件）/ theirs（工作树 HEAD）
 *   三方合并；v0.5.12 起冲突不再整段放弃：无冲突文件先合入，冲突文件保持主工作区原样、工作树保留交组长处理。
 * ------------------------------------------------------------------ */

const MERGE_TEMP_PREFIX = 'dsh-taskboard-merge-'

/** 二进制判定：含 NUL 字节即视为二进制（逐字节三方合并必须拒绝，交回人处理）。 */
function isBinaryBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.includes(0)
}

/** 读主工作区文件状态：file / missing / symlink / other（软链与目录都不参与自动合并）。 */
function readMainFileState(absPath) {
  try {
    const stat = lstatSync(absPath)
    if (stat.isSymbolicLink()) return { kind: 'symlink', buf: null, mode: stat.mode }
    if (!stat.isFile()) return { kind: 'other', buf: null, mode: stat.mode }
    return { kind: 'file', buf: readFileSync(absPath), mode: stat.mode }
  } catch {
    return { kind: 'missing', buf: null, mode: 0 }
  }
}

/** 取某个 commit 下某个路径的 blob 内容；路径不存在 / 不是普通文件 → null。 */
function gitBlobBuffer(repoRoot, rev, relPath) {
  try {
    return execFileSync('git', ['-C', repoRoot, 'cat-file', 'blob', rev + ':' + relPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
      timeout: 15000,
    })
  } catch {
    return null
  }
}

/**
 * 把 worktree 相对路径解析成主工作区绝对路径。
 * 拒绝绝对路径 / `..` 逃逸 / 落在依赖软链目录（`node_modules` / `.venv` / `venv`，含一级子项目）下的路径
 * —— 这些一律按冲突处理，绝不读写 / 删除。
 */
function resolveMergeTargetPath(repoRoot, relPath, links) {
  if (typeof relPath !== 'string' || relPath === '') return null
  if (relPath.startsWith('/') || relPath.startsWith('\\')) return null
  if (/^[A-Za-z]:/.test(relPath)) return null
  const segments = relPath.split('/')
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) return null
  const normalized = segments.join('/')
  const depRoots = [...WORKTREE_DEP_DIRS, ...normalizeWorktreeLinks(links)]
  for (const root of depRoots) {
    const clean = String(root).replace(/\\/g, '/').replace(/\/+$/, '')
    if (clean === '') continue
    if (normalized === clean || normalized.startsWith(clean + '/')) return null
  }
  return join(repoRoot, ...segments)
}

/**
 * 判断临时工作树提交中的某条改动是否为依赖目录软链（例如 Worker 在 monorepo 子目录临时建的
 * `frontend/node_modules` 软链，git mode 为 `120000`）。这类软链只为工作树跑单测服务，
 * 既不应写进主工作区，也不应触发假冲突卡死合入。
 */
function isWorktreeDepSymlinkEntry(wtPath, commitRef, relPath) {
  if (typeof relPath !== 'string' || relPath === '') return false
  const parts = relPath.split('/')
  const leaf = parts[parts.length - 1]
  if (!WORKTREE_DEP_DIRS.includes(leaf)) return false
  try {
    const out = execFileSync('git', ['-C', wtPath, 'ls-tree', commitRef, '--', relPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5000,
    }).trim()
    return out.startsWith('120000 ')
  } catch {
    return false
  }
}

/** 解析 `git diff --name-status -z --no-renames` 输出为 `[{status, path}]`；失败返回 null。 */
function listWorktreeChanges(wtPath, baseCommit, theirsCommit) {
  let out
  try {
    out = execFileSync(
      'git',
      ['-C', wtPath, 'diff', '--name-status', '-z', '--no-renames', baseCommit + '..' + theirsCommit],
      { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 15000 },
    )
  } catch {
    return null
  }
  const parts = out.toString('utf8').split('\0')
  const changes = []
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const status = parts[index]
    const relPath = parts[index + 1]
    if (!status || !relPath) continue
    changes.push({ status: status.charAt(0), path: relPath })
  }
  return changes
}

/**
 * `git merge-file -p` 文本三方合并（ours = 主工作区当前内容）。
 * 退出码 0 → 合并结果 Buffer；1（冲突）/ 其它任何非零 → null（调用方按冲突处理）。
 */
function mergeThreeWayBuffers(tmpDir, seq, oursBuf, baseBuf, theirsBuf) {
  const oursPath = join(tmpDir, 'ours-' + seq)
  const basePath = join(tmpDir, 'base-' + seq)
  const theirsPath = join(tmpDir, 'theirs-' + seq)
  try {
    writeFileSync(oursPath, oursBuf)
    writeFileSync(basePath, baseBuf)
    writeFileSync(theirsPath, theirsBuf)
    const merged = execFileSync('git', ['merge-file', '-p', oursPath, basePath, theirsPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
      timeout: 15000,
    })
    return Buffer.isBuffer(merged) ? merged : null
  } catch {
    return null
  }
}

/** 写入后保留 worker 侧的可执行位（best-effort；Windows 上 chmod 近似空操作）。 */
function applyExecutableBit(absTarget, wtPath, relPath) {
  try {
    const srcStat = lstatSync(join(wtPath, ...relPath.split('/')))
    if ((srcStat.mode & 0o111) === 0) return
    let dstExec = false
    try {
      dstExec = (lstatSync(absTarget).mode & 0o111) !== 0
    } catch {
      dstExec = false
    }
    if (!dstExec) chmodSync(absTarget, 0o755)
  } catch {
    /* best-effort */
  }
}

/**
 * 将指定任务的隔离 Git Worktree 改动**逐文件三方合并**进主工作区，成功后自动回收 Worktree 与临时分支。
 *
 * v0.5.11 重写（事故：v0.5.2 的 `git diff` + 逐文件 `git apply` 两次误删主工作区未提交文件）：
 *  - base = `merge-base(主仓 HEAD, 工作树 HEAD)`（失败回退 `task.worktreeBaseCommit`，再失败按冲突）；
 *  - ours = **主工作区当前工作树文件内容**（前序切片合入的改动与用户 WIP 都参与三方合并）；
 *  - theirs = 工作树快照 HEAD；改动清单 = `diff --name-status -z --no-renames base..theirs`；
 *  - 逐路径语义（预检阶段算好全部动作；v0.5.12 起存在冲突时仍先合入全部无冲突文件，冲突文件保持主工作区原样）：
 *    主工作区内容已与 theirs 逐字节相同 → alreadyApplied 跳过；worker 侧新增而主工作区同路径已有文件
 *    （内容不同）→ 冲突、绝不覆盖；worker 侧删除仅在「主仓 HEAD 有该文件且主工作区仍逐字节等于 HEAD」
 *    时执行，主工作区有改动或是未跟踪文件 → 冲突、永不删除；双方都改 → `git merge-file -p` 文本三方合并
 *    （二进制 / `T` 类型变化 / merge-file 报错 → 冲突）；依赖软链目录下的路径一律冲突；
 *  - 只对本次 worker 改动路径定点 `writeFileSync` / `unlinkSync`（Buffer 原样写、best-effort 保留
 *    `100755`），**绝不** `git apply` / `checkout` / `reset --hard` / `stash` / `clean`；
 *    删除 / 覆盖前再确认文件仍等于预检内容（并发写入 → 回滚已写文件并返回冲突）。
 *  - v0.5.12（用户反馈：冲突时应由组长介入）：冲突不再整段放弃——无冲突文件先落地，冲突文件不写、
 *    工作树保留，返回 conflict:true + conflictFiles 交组长处理；组长处理完重跑本工具即可完成合入与回收。
 */
export function mergeAndCleanupTaskWorktree(rt, taskId, options = {}) {
  const task = findTask(rt.state, taskId)
  const wtPath = asString(task.worktreePath).trim()
  const branch = asString(task.worktreeBranch).trim()
  const cleanup = options.cleanup !== false
  const discardOnly = options.discardOnly === true
  const shouldCommitBoard = options.commit !== false

  if (wtPath === '' && branch === '') {
    return {
      id: task.id,
      merged: false,
      noChanges: true,
      conflict: false,
      cleaned: true,
      branch: '',
      worktreePath: '',
      conflictFiles: [],
      summary: '该任务未关联隔离工作树（无需合入）',
    }
  }

  const repoInfo = resolveGitRepoInfo(asString(task.cwd), { fresh: true })
  if (!repoInfo) {
    if (discardOnly) {
      cleanupTaskWorktree(task)
      task.updatedAt = iso(Date.now())
      if (shouldCommitBoard) commitBoard(rt.state, rt.filePath)
      return {
        id: task.id,
        merged: false,
        noChanges: false,
        conflict: false,
        cleaned: true,
        branch,
        worktreePath: '',
        conflictFiles: [],
        summary: '已清理隔离工作树记录',
      }
    }
    throw new BoardError('conflict', '无法解析任务主工作区 Git 仓库：' + asString(task.cwd))
  }
  const { repoRoot, headCommit: oursHead } = repoInfo

  if (discardOnly) {
    cleanupTaskWorktree(task, repoRoot)
    task.updatedAt = iso(Date.now())
    if (shouldCommitBoard) commitBoard(rt.state, rt.filePath)
    return {
      id: task.id,
      merged: false,
      noChanges: false,
      conflict: false,
      cleaned: true,
      branch,
      worktreePath: '',
      conflictFiles: [],
      summary: '已丢弃隔离工作树改动并回收临时分支 ' + (branch || wtPath),
    }
  }

  if (wtPath === '' || !existsSync(wtPath)) {
    cleanupTaskWorktree(task, repoRoot)
    task.updatedAt = iso(Date.now())
    if (shouldCommitBoard) commitBoard(rt.state, rt.filePath)
    throw new BoardError('not-found', '隔离工作树目录不存在，无法合入：' + (wtPath || branch))
  }

  // 1) 必须先卸载全部依赖 Junction，防止快照把主仓 node_modules / .venv 扫进临时分支！
  unlinkWorktreeJunctions(wtPath, task.worktreeLinks)

  const restoreLinks = () => {
    task.worktreeLinks = linkWorktreeDependencies(repoRoot, wtPath)
  }

  /**
   * 冲突收尾（v0.5.12）：绝不 cleanup、绝不删工作树——只恢复依赖软链，把冲突文件留给组长处理。
   *  - 已经先合入了无冲突文件（appliedCount > 0）→ 摘要说「已合入 N 个无冲突文件」+「冲突需组长处理」；
   *  - 一个文件都没写过（claimUntouched）→ 沿用旧句式「合入主工作区检测到冲突（主工作区未被修改）」；
   *  - 写过又回滚（drift / 写入失败）→ 同样不声称「未被修改」，只说已合入 0 个 + 冲突文件保持原样。
   */
  const conflictReturn = (conflictFiles, options = {}) => {
    restoreLinks()
    const files = Array.isArray(conflictFiles) ? conflictFiles : []
    const appliedCount = Number.isInteger(options.appliedCount) ? options.appliedCount : 0
    const note = typeof options.note === 'string' ? options.note : ''
    const claimUntouched = options.claimUntouched === true
    const detail = files.length > 0 ? files.join(', ') : '（未能定位具体文件）'
    task.updatedAt = iso(Date.now())
    if (shouldCommitBoard) commitBoard(rt.state, rt.filePath)
    const summary =
      appliedCount > 0 || !claimUntouched
        ? '已合入 ' +
          appliedCount +
          ' 个无冲突文件；' +
          files.length +
          ' 个文件冲突需组长处理：' +
          detail +
          (note ? '；' + note : '') +
          '；冲突文件在主工作区保持原样，隔离工作树保留在 ' +
          wtPath +
          '（手工处理冲突文件后可重跑本工具，或直接 discardOnly:true 回收）'
        : '合入主工作区检测到冲突（主工作区未被修改）：' +
          detail +
          (note ? '；' + note : '') +
          '；隔离工作树保留在 ' +
          wtPath
    return {
      id: task.id,
      merged: false,
      noChanges: false,
      conflict: true,
      cleaned: false,
      branch,
      worktreePath: wtPath,
      conflictFiles: files,
      summary,
    }
  }

  // 2) 快照可靠性预检：依赖软链必须全部卸载干净，否则快照不可信
  const lingeringLinks = []
  for (const rel of [...WORKTREE_DEP_DIRS, ...normalizeWorktreeLinks(task.worktreeLinks)]) {
    if (!lingeringLinks.includes(rel) && isSymlinkPath(join(wtPath, rel))) lingeringLinks.push(rel)
  }
  if (lingeringLinks.length > 0) {
    return conflictReturn(lingeringLinks, {
      note: '隔离工作树里的依赖软链未能卸载，快照不可信，已放弃合入',
      claimUntouched: true,
    })
  }

  // 3) 将 worker 在隔离工作树内未提交的改动（含新建 / 删除文件）快照提交到临时分支
  const wtStatusPorcelain = () =>
    execFileSync('git', ['-C', wtPath, 'status', '--porcelain', '--untracked-files=all'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 10000,
    }).trim()
  try {
    if (wtStatusPorcelain() !== '') {
      execFileSync('git', ['-C', wtPath, 'add', '-A'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 15000,
      })
      execFileSync(
        'git',
        [
          '-C',
          wtPath,
          '-c',
          'user.name=dsh-taskboard',
          '-c',
          'user.email=taskboard@local',
          'commit',
          '-m',
          'chore(taskboard): snapshot ' + task.id,
          '--no-verify',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 20000 },
      )
    }
  } catch (snapshotError) {
    return conflictReturn([], {
      note: '隔离工作树快照提交失败（' + flattenResultLine(describeError(snapshotError), 120) + '），已放弃合入',
      claimUntouched: true,
    })
  }
  let postSnapshotStatus = ''
  try {
    postSnapshotStatus = wtStatusPorcelain()
  } catch (statusError) {
    postSnapshotStatus = describeError(statusError)
  }
  if (postSnapshotStatus !== '') {
    return conflictReturn([], {
      note: '快照后隔离工作树仍未干净（git status --porcelain 非空），已放弃合入',
      claimUntouched: true,
    })
  }

  // 4) 三方合并的 base / theirs：base = merge-base(主仓 HEAD, theirs)，失败回退 worktreeBaseCommit
  let theirsCommit = ''
  try {
    theirsCommit = execFileSync('git', ['-C', wtPath, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5000,
    }).trim()
  } catch (headError) {
    return conflictReturn([], {
      note: '无法读取隔离工作树 HEAD（' + flattenResultLine(describeError(headError), 120) + '）',
      claimUntouched: true,
    })
  }
  let baseCommit = ''
  try {
    baseCommit = execFileSync('git', ['-C', repoRoot, 'merge-base', oursHead, theirsCommit], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 10000,
    }).trim()
  } catch {
    baseCommit = ''
  }
  if (!/^[0-9a-f]{40}$/i.test(baseCommit)) baseCommit = asString(task.worktreeBaseCommit).trim()
  if (!/^[0-9a-f]{40}$/i.test(baseCommit)) {
    return conflictReturn([], {
      note: '无法确定合并基线（merge-base 与 worktreeBaseCommit 都不可用）',
      claimUntouched: true,
    })
  }

  const finishNoChanges = () => {
    let cleaned = false
    if (cleanup) {
      cleanupTaskWorktree(task, repoRoot)
      cleaned = true
    } else {
      restoreLinks()
    }
    task.updatedAt = iso(Date.now())
    if (shouldCommitBoard) commitBoard(rt.state, rt.filePath)
    return {
      id: task.id,
      merged: false,
      noChanges: true,
      conflict: false,
      cleaned,
      branch,
      worktreePath: task.worktreePath || '',
      conflictFiles: [],
      summary: '隔离工作树无文件改动' + (cleaned ? '，已回收临时工作树' : ''),
    }
  }

  const changes = listWorktreeChanges(wtPath, baseCommit, theirsCommit)
  if (changes === null) {
    return conflictReturn([], { note: '无法读取隔离工作树改动清单（git diff 失败）', claimUntouched: true })
  }
  if (changes.length === 0) return finishNoChanges()

  // 5) 逐文件预检：先算好全部动作（v0.5.12：存在冲突时仍先合入无冲突文件，冲突文件保持原样交组长）
  const tmpDir = mkdtempSync(join(tmpdir(), MERGE_TEMP_PREFIX))
  try {
    const alreadyApplied = []
    const actions = []
    const conflictFiles = []
    let seq = 0
    for (const change of changes) {
      // v0.13.4：若历史/嵌套工作树快照里混入了指向 node_modules/.venv/venv 的符号链接（mode 120000），
      // 直接忽略，绝不触碰主仓依赖，也不再触发假冲突卡死任务。
      if (isWorktreeDepSymlinkEntry(wtPath, theirsCommit, change.path)) {
        continue
      }
      const absTarget = resolveMergeTargetPath(repoRoot, change.path, task.worktreeLinks)
      if (absTarget === null) {
        conflictFiles.push(change.path)
        continue
      }
      const mainState = readMainFileState(absTarget)
      if (mainState.kind === 'symlink' || mainState.kind === 'other') {
        conflictFiles.push(change.path)
        continue
      }
      const mainBuf = mainState.kind === 'file' ? mainState.buf : null
      if (change.status === 'D') {
        // worker 侧删除：只有「主仓 HEAD 有该文件 + 主工作区仍逐字节等于 HEAD」才允许删；
        // 主工作区有改动 / 是未跟踪文件 → 冲突，永不删除（误删回归点）。
        if (mainBuf === null) {
          alreadyApplied.push(change.path)
          continue
        }
        const headBuf = gitBlobBuffer(repoRoot, oursHead, change.path)
        if (headBuf === null || !headBuf.equals(mainBuf)) {
          conflictFiles.push(change.path)
          continue
        }
        actions.push({ path: change.path, kind: 'delete', buf: null, expected: mainBuf })
        continue
      }
      // 'T'（类型变化）/ 'R' / 'C' 等一律按冲突处理，不做自动合并
      if (change.status !== 'A' && change.status !== 'M') {
        conflictFiles.push(change.path)
        continue
      }
      const theirsBuf = gitBlobBuffer(repoRoot, theirsCommit, change.path)
      if (theirsBuf === null) {
        conflictFiles.push(change.path)
        continue
      }
      // 主工作区内容与 theirs 逐字节相同 → 该改动已在主工作区，跳过写入
      if (mainBuf !== null && mainBuf.equals(theirsBuf)) {
        alreadyApplied.push(change.path)
        continue
      }
      if (change.status === 'A') {
        // worker 侧新增：主工作区同路径已有文件（内容不同）→ 用户未跟踪文件，绝不覆盖；
        // 主仓 HEAD 里有同路径（用户在工作区删掉了它）→ 也不复活，按冲突交回人。
        if (mainBuf !== null || gitBlobBuffer(repoRoot, oursHead, change.path) !== null) {
          conflictFiles.push(change.path)
          continue
        }
        actions.push({ path: change.path, kind: 'write', buf: theirsBuf, expected: null })
        continue
      }
      // 'M'：双方都改 → 文本三方合并（ours = 主工作区当前工作树内容）
      const baseBuf = gitBlobBuffer(repoRoot, baseCommit, change.path)
      if (mainBuf === null || baseBuf === null) {
        conflictFiles.push(change.path)
        continue
      }
      if (mainBuf.equals(baseBuf)) {
        // 主工作区这份文件仍是基线内容（干净）→ 直接取 worker 版本
        actions.push({ path: change.path, kind: 'write', buf: theirsBuf, expected: mainBuf })
        continue
      }
      if (isBinaryBuffer(mainBuf) || isBinaryBuffer(baseBuf) || isBinaryBuffer(theirsBuf)) {
        conflictFiles.push(change.path)
        continue
      }
      seq += 1
      const mergedBuf = mergeThreeWayBuffers(tmpDir, String(seq), mainBuf, baseBuf, theirsBuf)
      if (mergedBuf === null) {
        conflictFiles.push(change.path)
        continue
      }
      if (mergedBuf.equals(mainBuf)) {
        alreadyApplied.push(change.path)
        continue
      }
      actions.push({ path: change.path, kind: 'write', buf: mergedBuf, expected: mainBuf })
    }

    const existingNote =
      alreadyApplied.length > 0
        ? alreadyApplied.length + ' 个文件已在主工作区存在：' + alreadyApplied.join(', ')
        : ''

    // 6) 写入前整体复核 + 7) 定点写入：只写 / 删本次 worker 改动的无冲突路径，
    //    绝不 checkout / reset / stash / clean；冲突路径一律不写、保持主工作区原样。
    const isSameAsExpected = (action, state) => {
      if (state.kind === 'symlink' || state.kind === 'other') return false
      const buf = state.kind === 'file' ? state.buf : null
      if (action.expected === null) return buf === null
      return buf !== null && buf.equals(action.expected)
    }
    const applied = []
    /** worker 侧新增文件可能落在主工作区还不存在的新目录里（如 src/newdir/deep.js）→ 写前补建父目录。 */
    const createdDirs = []
    const ensureParentDirForNewFile = (absTarget) => {
      const parent = dirname(absTarget)
      if (parent === '' || existsSync(parent)) return
      const missing = []
      let current = parent
      while (current !== '' && current !== dirname(current) && !existsSync(current)) {
        missing.push(current) // 由深到浅
        current = dirname(current)
      }
      mkdirSync(parent, { recursive: true })
      for (const dir of missing) createdDirs.push(dir)
    }
    const rollbackApplied = () => {
      for (let index = applied.length - 1; index >= 0; index -= 1) {
        const item = applied[index]
        try {
          if (item.previous === null) {
            if (existsSync(item.absTarget)) unlinkSync(item.absTarget)
          } else {
            writeFileSync(item.absTarget, item.previous)
          }
        } catch {
          /* best-effort 回滚 */
        }
      }
      // 本次新建目录 best-effort 回收：由深到浅 rmdir（非空 / 已不存在都忽略）
      const dirs = [...new Set(createdDirs)].sort((a, b) => b.length - a.length)
      for (const dir of dirs) {
        try {
          rmdirSync(dir)
        } catch {
          /* 目录非空或已被并发占用：保留，忽略 */
        }
      }
    }
    /** 应用全部无冲突动作（v0.5.12 起冲突时也先合入无冲突文件）；失败时回滚并返回失败文件。 */
    const applyActions = () => {
      const driftFiles = []
      for (const action of actions) {
        const absTarget = resolveMergeTargetPath(repoRoot, action.path, task.worktreeLinks)
        if (absTarget === null || !isSameAsExpected(action, readMainFileState(absTarget))) {
          driftFiles.push(action.path)
        }
      }
      if (driftFiles.length > 0) {
        return {
          ok: false,
          appliedCount: 0,
          failureFiles: driftFiles,
          failureReason: '预检后主工作区被并发修改，本次未写入任何文件',
        }
      }
      for (const action of actions) {
        const absTarget = resolveMergeTargetPath(repoRoot, action.path, task.worktreeLinks)
        if (absTarget === null || !isSameAsExpected(action, readMainFileState(absTarget))) {
          rollbackApplied()
          return {
            ok: false,
            appliedCount: 0,
            failureFiles: [action.path],
            failureReason: action.path + ' 在预检后被并发修改，已回滚本次写入',
          }
        }
        applied.push({ absTarget, previous: action.expected })
        try {
          if (action.kind === 'delete') {
            unlinkSync(absTarget)
          } else {
            // 只对本次新增路径补建父目录（覆盖已有文件时父目录必然存在，不动用户目录）
            if (action.expected === null) ensureParentDirForNewFile(absTarget)
            writeFileSync(absTarget, action.buf)
            applyExecutableBit(absTarget, wtPath, action.path)
          }
        } catch (writeError) {
          rollbackApplied()
          return {
            ok: false,
            appliedCount: 0,
            failureFiles: [action.path],
            failureReason:
              action.path +
              ' 写入失败（' +
              flattenResultLine(describeError(writeError), 120) +
              '），已回滚本次写入',
          }
        }
      }
      return { ok: true, appliedCount: actions.length, failureFiles: [], failureReason: '' }
    }

    const applyOutcome =
      actions.length > 0
        ? applyActions()
        : { ok: true, appliedCount: 0, failureFiles: [], failureReason: '' }

    if (conflictFiles.length > 0 || !applyOutcome.ok) {
      // v0.5.12（用户反馈）：冲突不再整段放弃——无冲突文件先合入，冲突文件保持主工作区原样，
      // 工作树保留给组长手工处理；绝不 cleanup。
      const allConflicts = [...conflictFiles]
      for (const relPath of applyOutcome.failureFiles) {
        if (!allConflicts.includes(relPath)) allConflicts.push(relPath)
      }
      const notes = []
      if (existingNote !== '') notes.push(existingNote)
      if (applyOutcome.failureReason !== '') notes.push(applyOutcome.failureReason)
      return conflictReturn(allConflicts, {
        appliedCount: applyOutcome.appliedCount,
        note: notes.join('；'),
        claimUntouched: conflictFiles.length > 0 && applyOutcome.ok && applyOutcome.appliedCount === 0,
      })
    }

    // v0.12.0：commit 模式（一卡一提交）——仅暂存并提交本任务合并的 relPaths，绝不吞掉主工作区已有未提交 WIP。
    const shouldCommitChanges =
      options.commitChanges === true ||
      (options.commitChanges === undefined &&
        normalizeConfig(rt && rt.state && rt.state.config).worktreeMergeMode === 'commit')
    let commitSha = ''
    let commitNote = ''
    if (shouldCommitChanges && actions.length > 0) {
      const relPaths = actions.map((a) => a.path)
      try {
        execFileSync('git', ['-C', repoRoot, 'add', '-A', '--', ...relPaths], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          timeout: 15000,
        })
        const stagedList = execFileSync('git', ['-C', repoRoot, 'diff', '--cached', '--name-only', '--', ...relPaths], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          timeout: 10000,
        }).trim()
        if (stagedList !== '') {
          let hasUserName = false
          let hasUserEmail = false
          try {
            hasUserName =
              execFileSync('git', ['-C', repoRoot, 'config', 'user.name'], {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
                timeout: 3000,
              }).trim() !== ''
            hasUserEmail =
              execFileSync('git', ['-C', repoRoot, 'config', 'user.email'], {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
                timeout: 3000,
              }).trim() !== ''
          } catch {
            /* fallback to taskboard author */
          }
          const gitArgs = ['-C', repoRoot]
          if (!hasUserName) gitArgs.push('-c', 'user.name=dsh-taskboard')
          if (!hasUserEmail) gitArgs.push('-c', 'user.email=taskboard@local')
          const commitMsg = 'taskboard(' + task.id + '): ' + flattenResultLine(task.title || task.id, 72)
          gitArgs.push('commit', '--only', '-m', commitMsg, '--no-verify', '--', ...relPaths)
          execFileSync('git', gitArgs, {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            timeout: 20000,
          })
          commitSha = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--short', 'HEAD'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            timeout: 5000,
          }).trim()
        }
      } catch (commitError) {
        commitNote = '；自动提交失败（文件已合入主工作区，工作树暂留）：' + flattenResultLine(describeError(commitError), 140)
      }
    }

    let cleaned = false
    if (cleanup && commitNote === '') {
      cleanupTaskWorktree(task, repoRoot)
      cleaned = true
    } else {
      restoreLinks()
    }
    task.updatedAt = iso(Date.now())
    if (shouldCommitBoard) commitBoard(rt.state, rt.filePath)
    let summary
    if (commitSha !== '') {
      summary =
        '已合入并独立提交 ' +
        commitSha +
        '（taskboard(' +
        task.id +
        ')）' +
        (cleaned ? '，已清理临时分支 ' + branch : '')
    } else if (alreadyApplied.length === 0) {
      summary = '已将隔离工作树改动合入主工作区' + (cleaned ? '并清理临时分支 ' + branch : '') + commitNote
    } else if (actions.length === 0) {
      summary =
        '隔离工作树的 ' +
        alreadyApplied.length +
        ' 个文件已在主工作区存在（无需重复应用）' +
        (cleaned ? '，已回收临时工作树与分支 ' + branch : '')
    } else {
      summary =
        '已将隔离工作树改动合入主工作区（' +
        alreadyApplied.length +
        ' 个文件已在主工作区存在，仅补入 ' +
        actions.length +
        ' 个）' +
        (cleaned ? '，已清理临时分支 ' + branch : '') +
        commitNote
    }
    return {
      id: task.id,
      merged: true,
      noChanges: false,
      conflict: false,
      cleaned,
      branch,
      worktreePath: task.worktreePath || '',
      conflictFiles: [],
      summary,
    }
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      /* ignore temp dir cleanup errors */
    }
  }
}

/* ------------------------------------------------------------------ *
 * 任务操作（纯函数，便于单测）
 * ------------------------------------------------------------------ */

export function findTask(state, id) {
  const target = trimmed(id, 40)
  if (target === '') throw new BoardError('bad-request', '缺少任务 id')
  const task = state.tasks.find((item) => item.id === target)
  if (!task) throw new BoardError('not-found', '任务不存在：' + target, { id: target })
  return task
}

export function nextTaskId(state) {
  const id = 't-' + state.nextId
  state.nextId += 1
  return id
}

export function addTask(state, input, now = Date.now()) {
  if (!isPlainObject(input)) throw new BoardError('bad-request', '参数必须是对象')
  const title = trimmed(input.title, MAX_TITLE_CHARS)
  if (title === '') throw new BoardError('bad-request', '标题不能为空')
  // §1.9：建任务时也可以直接带问题（宿主 / 测试用；UI 的新建行不传这些字段）。
  const needsUser = input.needsUser === true
  const question = trimmed(input.question, MAX_QUESTION_CHARS)
  if (needsUser && question === '') {
    throw new BoardError('bad-request', 'needsUser=true 时必须提供非空的 question')
  }
  const pendingId = 't-' + state.nextId
  const dependsOn =
    input.dependsOn !== undefined && input.dependsOn !== null
      ? assertValidDependsOnInput(state, pendingId, input.dependsOn)
      : []
  const stamp = iso(now)
  const task = {
    id: nextTaskId(state),
    title,
    note: truncateNote(input.note, MAX_NOTE_CHARS),
    status: 'todo',
    source: input.source === 'agent' ? 'agent' : input.source === 'schedule' ? 'schedule' : 'user',
    scheduleId: trimmed(input.scheduleId, 40) || null,
    // 仅记录「哪个会话创建的」，不参与派发路由（派发永远是主 Agent 全自动）。
    sessionId: typeof input.sessionId === 'string' && input.sessionId !== '' ? input.sessionId : null,
    dispatchedSessionId: null,
    dispatchedSessionTitle: '',
    reportedAt: null,
    autoDispatch: null,
    autoMerge: input.autoMerge !== false,
    parentTaskId: null,
    dependsOn,
    worktreePath: null,
    worktreeBranch: null,
    worktreeBaseCommit: null,
    worktreeLinks: [],
    needsUser,
    question: needsUser ? question : '',
    questionOptions: needsUser ? normalizeQuestionOptions(input.questionOptions) : [],
    askedAt: needsUser ? stamp : null,
    askedBy: needsUser && typeof input.askedBy === 'string' && input.askedBy !== '' ? input.askedBy : null,
    lastAnswer: '',
    answeredAt: null,
    cwd: typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : null,
    assignee: '',
    // v0.2.9（§2）：宿主独占字段，建任务时都还没有 worker。
    workerSessionId: null,
    workerRunState: null,
    result: '',
    createdAt: stamp,
    updatedAt: stamp,
    startedAt: null,
    finishedAt: null,
    archivedAt: null,
    notifiedAt: null,
    notificationCount: 0,
    lastError: '',
  }
  task.parentTaskId = normalizeParentTaskId(input.parentTaskId, task.id)
  state.tasks.push(task)
  return task
}

export function canTransition(from, to) {
  const allowed = TRANSITIONS[from]
  return Array.isArray(allowed) && allowed.includes(to)
}

/** 清空「待你处理」的问题五字段（保留 `lastAnswer` / `answeredAt` 留档）。 */
function clearNeedsUserFields(task) {
  task.needsUser = false
  task.question = ''
  task.questionOptions = []
  task.askedAt = null
  task.askedBy = null
}

export function applyTaskUpdate(state, id, patch, now = Date.now(), options = {}) {
  const task = findTask(state, id)
  if (!isPlainObject(patch)) throw new BoardError('bad-request', 'patch 必须是对象')
  // ---- 先完成全部可能抛错的校验：本函数抛错前不改任何任务字段（调用方也不会 commit）。----
  if (patch.status !== undefined) {
    if (!STATUSES.includes(patch.status)) {
      throw new BoardError('bad-request', '非法状态：' + String(patch.status), { allowed: STATUSES })
    }
    if (!canTransition(task.status, patch.status)) {
      throw new BoardError('conflict', '不允许的状态迁移：' + task.status + ' → ' + patch.status, {
        from: task.status,
        to: patch.status,
        allowed: TRANSITIONS[task.status] || [],
      })
    }
    // v0.12.0：防丢代码护栏——仍有未合入隔离工作树的任务禁止直接标记 done（manual/autoMerge:false 的宿主内部收尾除外）。
    if (
      patch.status === 'done' &&
      task.status !== 'done' &&
      asString(task.worktreePath).trim() !== '' &&
      !(options && options.allowUnmergedWorktree === true)
    ) {
      throw new BoardError(
        'conflict',
        '该任务仍有未合入的隔离工作树（' +
          (asString(task.worktreeBranch).trim() || asString(task.worktreePath).trim()) +
          '）：请先调用 taskboard_merge_worktree（或在详情页点「合入主工作区 / 丢弃工作树」）后再标记完成',
      )
    }
  }
  let nextTitle = null
  if (patch.title !== undefined) {
    nextTitle = trimmed(patch.title, MAX_TITLE_CHARS)
    if (nextTitle === '') throw new BoardError('bad-request', '标题不能为空')
  }
  let nextDependsOn = null
  if (patch.dependsOn !== undefined) {
    nextDependsOn =
      patch.dependsOn === null ? [] : assertValidDependsOnInput(state, task.id, patch.dependsOn)
  }
  // v0.2.3（§1.9）：归档是终态，看板「待你处理」派生明确排除 archived（lib/client.js），
  // 在归档任务上提问只会静默石沉大海。这里直接拒绝：本次 patch 没有同时改 status（重开 / 再次归档）
  // 却试图设置提问（needsUser:true 或带 question）→ conflict；先于任何字段写入，失败不留部分修改。
  // needsUser:false（取消提问）仍幂等成功；`{status:'archived', …}` 走下面的归档优先分支。
  if (
    task.status === 'archived' &&
    patch.status === undefined &&
    (patch.needsUser === true || patch.question !== undefined)
  ) {
    throw new BoardError('conflict', '任务已归档，不能在归档任务上提问；请新建一条任务或先重开该任务')
  }
  // v0.2.2「待你处理」（§1.9）：
  //  - 给 question（或显式 needsUser:true）即进入 flagged 状态；needsUser:false 清问题四字段、保留回答留档；
  //  - flagged 但 question 为空 → bad-request；
  //  - 只给 questionOptions、既不 flag 也不带 question → bad-request（不静默丢选项）；
  //  - 重设 question 但没带 questionOptions → 清空旧选项（旧按钮与新闻题无关，别让用户点错）；
  //  - askedAt / askedBy 由宿主 / 工具设置：首次 flag 补 askedAt（重复更新保留最早时间，用于「最旧优先」排序）。
  //  - 归档优先：patch.status === 'archived' 时跳过上面全部 needsUser 校验，直接清问题标记——
  //    模型漏传 question 的 `{status:'archived', needsUser:true}` 不该被 bad-request 拦住归档。
  // 校验全部在写字段之前完成，needsUser 变更先算成 `preparedNeeds`，最后统一应用。
  const stamp = iso(now)
  const previousStatus = task.status
  const wasFlagged = task.needsUser === true
  const needsTouched =
    patch.needsUser !== undefined || patch.question !== undefined || patch.questionOptions !== undefined
  let preparedNeeds = null
  if (patch.status === 'archived') {
    // 归档是终态，清掉问题标记 / 四字段，保留 lastAnswer / answeredAt 留档。
    preparedNeeds = { needsUser: false, question: '', questionOptions: [], askedAt: null, askedBy: null }
  } else if (needsTouched) {
    const nextFlag = patch.needsUser !== undefined ? patch.needsUser === true : wasFlagged || patch.question !== undefined
    if (!nextFlag) {
      if (patch.questionOptions !== undefined) {
        throw new BoardError('bad-request', 'questionOptions 需要同时提供 question 或 needsUser:true')
      }
      preparedNeeds = { needsUser: false, question: '', questionOptions: [], askedAt: null, askedBy: null }
    } else {
      const question = patch.question !== undefined ? trimmed(patch.question, MAX_QUESTION_CHARS) : task.question || ''
      if (question === '') throw new BoardError('bad-request', 'needsUser=true 时必须提供非空的 question')
      preparedNeeds = {
        needsUser: true,
        question,
        questionOptions:
          patch.questionOptions !== undefined
            ? normalizeQuestionOptions(patch.questionOptions)
            : patch.question !== undefined
              ? []
              : Array.isArray(task.questionOptions)
                ? task.questionOptions
                : [],
        askedAt: wasFlagged && typeof task.askedAt === 'string' && task.askedAt !== '' ? task.askedAt : stamp,
        askedBy:
          patch.askedBy !== undefined
            ? typeof patch.askedBy === 'string' && patch.askedBy !== ''
              ? patch.askedBy
              : null
            : wasFlagged
              ? task.askedBy
              : null,
      }
    }
  }
  // ---- 以下才开始写任务字段（校验已完成，不再抛错）----
  if (patch.status !== undefined && patch.status !== previousStatus) {
    task.status = patch.status
    // 状态变了，上一轮「派发跳过」的原因就过期了，别让它挂在卡片上误导人。
    if (patch.clearError !== true) task.lastError = ''
    if (patch.status === 'doing') {
      task.startedAt = stamp
      task.finishedAt = null
      task.archivedAt = null
      // 返工 / 重开：下次再 done 要重新生成完成回执（§1.6 重置规则）。
      task.reportedAt = null
    } else if (patch.status === 'done') {
      task.finishedAt = stamp
      // 新的完成一定还没汇报过；已汇报过的历史结论只在 done→archived 时保留。
      task.reportedAt = null
      // v0.3.9：轮询任务由组长审核置 done 时，若 workerRunState 仍停在 running，收敛为 ended。
      if (task.workerRunState === 'running') task.workerRunState = 'ended'
    } else if (patch.status === 'archived') {
      // done→archived 不改 reportedAt：不会重发历史回执。
      task.archivedAt = stamp
      if (task.workerRunState === 'running') task.workerRunState = 'ended'
      cleanupTaskWorktree(task)
    } else if (patch.status === 'todo') {
      // 回到待开始：重新排队派发，清掉上一轮的派发记账与残留隔离工作树。
      cleanupTaskWorktree(task)
      task.startedAt = null
      task.finishedAt = null
      task.archivedAt = null
      task.notifiedAt = null
      task.notificationCount = 0
      task.assignee = ''
      // v0.2.9：回到待开始 = 下一轮会派新的 worker，执行会话记账一起清空
      // （旧 worker 的会话已中断 / 已失效，留着只会让看板「对话」指向一个打不开的会话）。
      task.workerSessionId = null
      task.workerRunState = null
      task.reportedAt = null
      // 重新排队后由轮询投递、归组长审核：不再是「宿主自动任务」，别再被 subagent/end 自动 done（§1.8）。
      task.autoDispatch = null
    }
  }
  if (nextTitle !== null) task.title = nextTitle
  if (nextDependsOn !== null) task.dependsOn = nextDependsOn
  if (patch.note !== undefined) task.note = truncateNote(patch.note, MAX_NOTE_CHARS)
  if (patch.result !== undefined) task.result = truncateNote(patch.result, MAX_NOTE_CHARS)
  if (patch.assignee !== undefined) task.assignee = trimmed(patch.assignee, 200)
  if (patch.lastError !== undefined) task.lastError = trimmed(patch.lastError, 500)
  if (patch.clearError === true) task.lastError = ''
  if (preparedNeeds !== null) {
    task.needsUser = preparedNeeds.needsUser
    task.question = preparedNeeds.question
    task.questionOptions = preparedNeeds.questionOptions
    task.askedAt = preparedNeeds.askedAt
    task.askedBy = preparedNeeds.askedBy
  }
  // v0.2.3（§1.9）：归档是终态——落字段后再兜底清一次问题标记与四个问题字段，
  // 防历史脏数据 / 其它路径在归档任务上留下「等待用户回答」的 flag（看板「待你处理」不显示
  // 归档任务，留着只会误导人）。
  if (task.status === 'archived') clearNeedsUserFields(task)
  if (patch.sessionId !== undefined) {
    task.sessionId = typeof patch.sessionId === 'string' && patch.sessionId !== '' ? patch.sessionId : null
  }
  task.updatedAt = stamp
  return task
}

export function archiveDoneTasks(state, now = Date.now()) {
  let archived = 0
  for (const task of state.tasks) {
    if (task.status !== 'done') continue
    task.status = 'archived'
    task.archivedAt = iso(now)
    if (task.workerRunState === 'running') task.workerRunState = 'ended'
    cleanupTaskWorktree(task)
    // §1.9：归档是终态——flagged 任务归档后不再等用户回答，清问题四字段（回答留档保留）。
    clearNeedsUserFields(task)
    task.updatedAt = iso(now)
    archived += 1
  }
  return archived
}

export function deleteTask(state, id) {
  const task = findTask(state, id)
  cleanupTaskWorktree(task)
  const index = state.tasks.indexOf(task)
  if (index >= 0) state.tasks.splice(index, 1)
  return task
}

/** 解析一个 ISO 时间字段；缺失 / 非字符串 / 不可解析都返回 null。 */
function timeOrNull(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '') return null
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? ms : null
}

/**
 * 任务的归档时间（§1.2）：优先 `archivedAt`，缺失 / 不可解析时回退 `updatedAt` → `createdAt`。
 * 三个都不可用 → null（调用方保守保留，不删）。
 */
export function archiveTimeOf(task) {
  if (!isPlainObject(task)) return null
  for (const field of ['archivedAt', 'updatedAt', 'createdAt']) {
    const ms = timeOrNull(task[field])
    if (ms !== null) return ms
  }
  return null
}

/**
 * 归档保留期清理（§1.2 / §2）：把「归档满 retentionMs」的任务从 state.tasks 移除。纯函数。
 *
 *  - 只处理 `status === 'archived'`；`todo` / `doing` / `done` 一律不动；
 *  - 归档时间见 `archiveTimeOf()`（`archivedAt` → `updatedAt` → `createdAt`）；
 *    三个字段都不可解析时**保守保留**——宁可留一条，也不把时间坏掉的任务误删；
 *  - `now - archivedAt >= retentionMs` 即删除（满 30 分钟，边界即删）；
 *  - **不回退 `state.nextId`**：已删除任务的 id 不复用，避免旧引用指到新任务上；
 *  - 原地改写 `state.tasks`（保持数组引用不变），未过期任务保持原顺序。
 *
 * @param {object} state 看板状态
 * @param {number} [now] 当前时间（ms）
 * @param {number} [retentionMs] 保留期（默认 `ARCHIVE_RETENTION_MS`）
 * @returns {{removed:number, ids:string[]}} 删除数量与被删任务 id（board 顺序）
 */
export function pruneArchivedTasks(state, now = Date.now(), retentionMs = undefined) {
  const outcome = { removed: 0, ids: [] }
  if (!isPlainObject(state) || !Array.isArray(state.tasks)) return outcome
  let ttl = ARCHIVE_RETENTION_MS
  if (retentionMs !== undefined) {
    const explicit = Number(retentionMs)
    if (explicit === 0) return outcome
    if (Number.isFinite(explicit) && explicit > 0) ttl = explicit
  } else if (isPlainObject(state.config) && state.config.archiveRetentionMinutes !== undefined) {
    const minutes = normalizeConfig(state.config).archiveRetentionMinutes
    if (minutes === 0) return outcome
    ttl = minutes * 60 * 1000
  }
  const kept = []
  for (const task of state.tasks) {
    if (!isPlainObject(task) || task.status !== 'archived') {
      kept.push(task)
      continue
    }
    const archivedAt = archiveTimeOf(task)
    if (archivedAt === null) {
      kept.push(task)
      continue
    }
    if (now - archivedAt >= ttl) {
      cleanupTaskWorktree(task)
      outcome.ids.push(task.id)
      outcome.removed += 1
      continue
    }
    kept.push(task)
  }
  if (outcome.removed > 0) {
    // 原地替换内容：其它持有 state.tasks 引用的地方（快照 / 轮询）不会看到旧数组。
    state.tasks.length = 0
    for (const task of kept) state.tasks.push(task)
  }
  return outcome
}

/* ------------------------------------------------------------------ *
 * 派单：候选选择 / 目标 Agent / 消息构造
 * ------------------------------------------------------------------ */

/** 通知冷却：两倍轮询间隔，最长 120s。 */
export function notifyCooldownMs(config) {
  const interval = normalizeConfig(config).pollIntervalMs
  return Math.min(Math.max(interval * 2, 10000), 120000)
}

/**
 * 选所有可派发的任务（纯函数，按优先级排序）：
 *  - 只看 todo；
 *  - 通知次数达上限的不再投递；
 *  - 冷却期内不重复投递；
 *  - 按 createdAt、再按 id 数字序。
 * 返回数组而不是单条：tick 会逐条试目标（某个任务的目标会话正忙时，不能挡住其它任务）。
 */
export function selectDispatchCandidates(state, now = Date.now()) {
  const config = normalizeConfig(state.config)
  const cooldown = notifyCooldownMs(config)
  return state.tasks
    .filter((task) => task.status === 'todo')
    // §1.9：等待用户回答的任务不投递（问题没回答前重复派发只会让组长重复提问）。
    .filter((task) => task.needsUser !== true)
    // v0.4.0：存在未完成前置依赖（todo / doing）的任务不提前派发，防止抢跑（如前置迁移尚在 needsUser 待回复）。
    .filter((task) => unresolvedDependencies(state, task).length === 0)
    .filter((task) => task.notificationCount < config.maxNotifications)
    .filter((task) => {
      if (!task.notifiedAt) return true
      const at = Date.parse(task.notifiedAt)
      if (!Number.isFinite(at)) return true
      return now - at >= cooldown
    })
    .sort((a, b) => {
      const byTime = Date.parse(a.createdAt) - Date.parse(b.createdAt)
      if (byTime !== 0 && Number.isFinite(byTime)) return byTime
      return idNumber(a.id) - idNumber(b.id)
    })
}

/** 选下一条要派发的任务（= 候选列表的第一条）。 */
export function selectDispatchCandidate(state, now = Date.now()) {
  return selectDispatchCandidates(state, now)[0] || null
}

function idNumber(id) {
  const match = /^t-(\d+)$/.exec(String(id))
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER
}

/**
 * 解析派发目标（全自动，用户不需要选会话）：
 *  1. 任务来自某个对话（task.sessionId 有值）且该会话在线 → 优先回那个对话（工作区绑定）：
 *     空闲就派；正在跑就等下一轮（creator-busy），不改派别的会话；
 *     历史/冷会话唤醒不了就等（creator-cold）；
 *  2. 任务指定了工作区（task.cwd，平台看板创建的）→ 优先找**同一工作区**的空闲会话；
 *     找不到就等（workspace-offline / workspace-busy），不改派到别的工作区（除非 force）；
 *  3. 都没有 → 优先「任务看板 · 工作区组长（自动）」的空闲 root Agent；再退化到任意空闲 root Agent；
 *  4. 完全没有会话 → agent-busy / no-live-agent。
 * @returns {{agent: object|null, reason: string}}
 */
export function resolveTargetAgent(agentsService, task = null, presetOf = headerPresetOf, options = {}) {
  if (!agentsService || typeof agentsService.get !== 'function') {
    return { agent: null, reason: 'no-agents-service' }
  }
  if (options.ignoreCreator !== true && task && typeof task.sessionId === 'string' && task.sessionId !== '') {
    const creator = agentsService.get(task.sessionId)
    if (creator) {
      // force = 用户手动点「立即派发」：即使创建它的对话正忙，也把消息排进它的下一轮。
      if (creator.status === 'idle' || options.force === true) return { agent: creator, reason: 'creator-session' }
      return { agent: null, reason: 'creator-busy' }
    }
    // 创建它的对话不在线、又唤醒不了（历史会话被 UI 持有 writer 等）：
    // 默认**不**改派到别的工作区，等用户在那边发一条消息把它变成 live；只有手动「立即派发」才退化。
    if (options.force !== true) return { agent: null, reason: 'creator-cold' }
  }
  const roots = listRootAgents(agentsService)
  const idle = roots.filter((agent) => agent && agent.status === 'idle')
  const wantPath = task && typeof task.cwd === 'string' ? normalizePathForCompare(task.cwd) : ''
  if (wantPath !== '') {
    const inWorkspace = idle.filter((agent) => normalizePathForCompare(sessionCwd(agent)) === wantPath)
    if (inWorkspace.length > 0) return { agent: inWorkspace[inWorkspace.length - 1], reason: 'workspace-session' }
    if (options.force !== true) {
      const anyInWorkspace = roots.some((agent) => normalizePathForCompare(sessionCwd(agent)) === wantPath)
      return { agent: null, reason: anyInWorkspace ? 'workspace-busy' : 'workspace-offline' }
    }
  }
  const dispatchers = idle.filter((agent) => {
    try {
      return presetOf(agent) === DISPATCH_PRESET_ID
    } catch {
      return false
    }
  })
  if (dispatchers.length > 0) return { agent: dispatchers[dispatchers.length - 1], reason: 'dispatcher-root' }
  if (idle.length > 0) return { agent: idle[idle.length - 1], reason: 'recent-root' }
  if (roots.length > 0) return { agent: null, reason: 'agent-busy' }
  return { agent: null, reason: 'no-live-agent' }
}

/**
 * 任务工作区的 key（§1.5 第 3 步）：命中 workspaceRegistry 用工作区 id，
 * 否则用归一化 cwd。key 同时是 config.workspaceLeads 的键与 snapshot.leads.workspaces[].key。
 */
/**
 * 归档会话 id 集合（v0.2.0 兜底）：workspaceRegistry.archivedSessionIds。
 * 归档会话会被 archived-session-gate 拒绝模型步进，组长/主会话被归档后必须视为不可用。
 * 服务缺失（headless / 单测）时返回空集合。
 */
export function archivedSessionIdSet(rt) {
  try {
    const registry = serviceOf(rt && rt.ctx, 'workspaceRegistry')
    const ids = registry && Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : []
    return new Set(ids.filter((id) => typeof id === 'string' && id !== ''))
  } catch {
    return new Set()
  }
}

/**
 * v0.13.3：MCP 直连 Worker（`autoDispatch === 'direct-worker'`）的任务归档 / 删除 / 淘汰时，
 * 联动把对应的独立 Worker 会话在 `workspaceRegistry` 中自动归档，避免左侧栏堆积大量残留对话。
 *
 * 安全护栏：
 *  - 仅作用于直连 Worker 任务（普通组长任务 / 子卡不触碰对话归档）；
 *  - 绝不归档主会话（`config.mainSessionId`）、任何工作区常驻组长（`config.workspaceLeads`）、
 *    仍被其他未归档任务引用的会话，以及已在 `archivedSessionIds` 中的会话；
 *  - 若启动初期 `workspaceRegistry` 尚未就绪，将候选会话暂存到 `rt.pendingArchiveWorkerSessionIds`，
 *    待 `workspaceRegistry` 注入后自动补归档；
 *  - 全程尽力而为（best-effort），单个会话归档异常绝不阻塞看板归档 / 删除。
 */
export async function archiveDirectWorkerSessions(rt, tasks = [], extraSessionIds = []) {
  const candidates = new Set()
  if (Array.isArray(tasks)) {
    for (const task of tasks) {
      if (!isPlainObject(task) || task.autoDispatch !== DIRECT_WORKER_AUTO_MARK) continue
      const sid = asString(task.workerSessionId).trim()
      if (sid !== '') candidates.add(sid)
    }
  }
  if (Array.isArray(extraSessionIds)) {
    for (const rawId of extraSessionIds) {
      const sid = asString(rawId).trim()
      if (sid !== '') candidates.add(sid)
    }
  }
  if (candidates.size === 0) return { archived: [], skipped: [] }

  const protectedIds = new Set()
  const config = rt && rt.state ? normalizeConfig(rt.state.config) : null
  if (config) {
    if (config.mainSessionId) protectedIds.add(config.mainSessionId)
    for (const lead of Object.values(config.workspaceLeads || {})) {
      if (lead && typeof lead.sessionId === 'string' && lead.sessionId.trim() !== '') {
        protectedIds.add(lead.sessionId.trim())
      }
    }
  }
  if (rt && rt.state && Array.isArray(rt.state.tasks)) {
    for (const other of rt.state.tasks) {
      if (!isPlainObject(other) || other.status === 'archived') continue
      for (const field of ['workerSessionId', 'sessionId', 'dispatchedSessionId']) {
        const sid = asString(other[field]).trim()
        if (sid !== '') protectedIds.add(sid)
      }
    }
  }

  const eligible = [...candidates].filter((sid) => !protectedIds.has(sid))
  if (eligible.length === 0) return { archived: [], skipped: [] }

  const registry = serviceOf(rt && rt.ctx, 'workspaceRegistry')
  if (!registry || typeof registry.archiveSession !== 'function') {
    if (isPlainObject(rt)) {
      if (!(rt.pendingArchiveWorkerSessionIds instanceof Set)) rt.pendingArchiveWorkerSessionIds = new Set()
      for (const sid of eligible) {
        if (rt.pendingArchiveWorkerSessionIds.size < 200) rt.pendingArchiveWorkerSessionIds.add(sid)
      }
    }
    return { archived: [], skipped: eligible.map((sessionId) => ({ sessionId, reason: 'registry-unavailable' })) }
  }

  const alreadyArchived = archivedSessionIdSet(rt)
  const archived = []
  const skipped = []
  for (const sessionId of eligible) {
    if (alreadyArchived.has(sessionId)) {
      skipped.push({ sessionId, reason: 'already-archived' })
      continue
    }
    try {
      await registry.archiveSession(sessionId, { stopActivity: true })
      archived.push(sessionId)
    } catch (error) {
      const msg = describeError(error)
      if (!/unknown session/i.test(msg)) {
        console.warn('[taskboard] 自动归档直连 Worker 对话失败（' + sessionId + '）：' + msg)
      }
      skipped.push({ sessionId, reason: msg })
    }
  }
  if (archived.length > 0) {
    console.log('[taskboard] 已随任务归档自动归档 ' + archived.length + ' 个直连 Worker 对话：' + archived.join(', '))
  }
  return { archived, skipped }
}

/**
 * 工作区组长会话失效（被归档）时，把它名下「进行中」的任务重排回待开始，
 * 交给新组长重新接单；done / archived 任务不动。
 * @param {string} [exceptTaskId] 不重排的任务 id（接管新组长时正在派发的卡）
 * @returns {number} 重排的任务数
 */
export function requeueTasksOfLead(state, sessionId, now = Date.now(), exceptTaskId = '') {
  if (!state || !Array.isArray(state.tasks)) return 0
  if (typeof sessionId !== 'string' || sessionId === '') return 0
  const stamp = iso(now)
  const keepId = typeof exceptTaskId === 'string' ? exceptTaskId.trim() : ''
  let requeued = 0
  for (const task of state.tasks) {
    if (!task || task.status !== 'doing' || task.dispatchedSessionId !== sessionId) continue
    // v0.3.2：接管新组长时，正在派发的这张卡不属于「旧组长的遗留任务」，不要打回 todo。
    if (keepId !== '' && task.id === keepId) continue
    // v0.3.5：旧组长自动派出的内部子卡（切片 / 合并 / 验证子卡）不重排为独立 todo 任务——
    // 否则新组长既重做父任务、又把旧切片当独立任务再派一遍；直接归档留痕，由新组长统一接手父任务。
    if (task.autoDispatch === LEAD_AUTO_MARK && asString(task.parentTaskId) !== '') {
      cleanupTaskWorktree(task)
      task.status = 'archived'
      task.archivedAt = stamp
      task.workerRunState = null
      clearNeedsUserFields(task)
      task.lastError = '工作区组长会话已归档，旧内部子卡已归档；父任务已重新排队'
      task.updatedAt = stamp
      continue
    }
    cleanupTaskWorktree(task)
    task.status = 'todo'
    task.startedAt = null
    task.finishedAt = null
    task.notifiedAt = null
    task.notificationCount = 0
    task.assignee = ''
    // v0.2.9：重排后旧 worker 的执行会话记账一并清空（与 applyTaskUpdate 的 →todo 同口径）。
    task.workerSessionId = null
    task.workerRunState = null
    task.dispatchedSessionId = null
    task.dispatchedSessionTitle = ''
    // §1.9：重排后这条任务不再由旧组长/旧提问者跟进，清掉问题标记——
    // 否则回答会落到创建会话而不是新组长，tick 又会因 flagged 跳过它，任务卡住。
    clearNeedsUserFields(task)
    // 重排回 todo = 回到轮询队列、归新组长审核：清掉自动任务标记（§1.8），不再被宿主自动 done。
    task.autoDispatch = null
    task.lastError = '工作区组长会话已归档，任务已重新排队，将投给新的组长'
    task.updatedAt = stamp
    requeued += 1
  }
  return requeued
}

/** 删除一个工作区组长映射；返回是否发生了变化。 */
function dropWorkspaceLeadMapping(rt, key) {
  const config = normalizeConfig(rt.state.config)
  if (!Object.prototype.hasOwnProperty.call(config.workspaceLeads, key)) return false
  const next = { ...config.workspaceLeads }
  delete next[key]
  config.workspaceLeads = next
  rt.state.config = config
  return true
}

export function workspaceKeyForCwd(ctx, cwd) {
  const workspaceId = workspaceIdForCwd(ctx, cwd)
  if (workspaceId !== '') return workspaceId
  return normalizePathForCompare(cwd)
}

/**
 * 从 config（或 workspaceLeads 对象）里取工作区 key 对应的组长映射。
 * 不存在 / 条目缺 sessionId 或 cwd → null（normalizeConfig 已丢弃非法条目，这里再兜一层）。
 */
export function selectWorkspaceLead(leadsOrConfig, key) {
  const leads =
    isPlainObject(leadsOrConfig) && isPlainObject(leadsOrConfig.workspaceLeads) ? leadsOrConfig.workspaceLeads : leadsOrConfig
  if (!isPlainObject(leads) || typeof key !== 'string' || key === '') return null
  const entry = leads[key]
  if (!isPlainObject(entry)) return null
  if (typeof entry.sessionId !== 'string' || entry.sessionId === '') return null
  if (typeof entry.cwd !== 'string' || entry.cwd === '') return null
  return entry
}

/** 从一个会话 id 解析它的工作区（cwd）：先查 live Agent，再查 live Session。 */
export function resolveSessionCwd(ctx, sessionId) {
  if (!sessionId || typeof sessionId !== 'string') return null
  const readers = [
    () => {
      const agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
      const header = agent && agent.session ? agent.session.header : undefined
      return header && typeof header.cwd === 'string' && header.cwd !== '' ? header.cwd : null
    },
    () => {
      const sessions = ctx && typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
      const session = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
      const header = session ? session.header : undefined
      return header && typeof header.cwd === 'string' && header.cwd !== '' ? header.cwd : null
    },
  ]
  for (const read of readers) {
    try {
      const cwd = read()
      if (cwd) return cwd
    } catch {
      /* 下一个读法 */
    }
  }
  return null
}

/**
 * 冷会话（历史会话被打开但还没产生 live agent）的 cwd 兜底：查 sessionQuery 的会话列表。
 * 只在 sync 读法拿不到时用，代价是一次 listSessions()。
 */
export async function resolveSessionCwdViaQuery(ctx, sessionId) {
  if (!sessionId || typeof sessionId !== 'string') return null
  try {
    const query = ctx && typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined
    if (!query || typeof query.listSessions !== 'function') return null
    const records = await query.listSessions()
    const hit = (Array.isArray(records) ? records : []).find(
      (record) => record && record.header && record.header.id === sessionId,
    )
    const cwd = hit && hit.header && typeof hit.header.cwd === 'string' ? hit.header.cwd : ''
    return cwd !== '' ? cwd : null
  } catch {
    return null
  }
}

/** 兜底：只读 session.header.agentPreset（创建时的预设，之后可能被切换过）。 */
function headerPresetOf(agent) {
  try {
    const header = agent && agent.session && agent.session.header
    return header && typeof header.agentPreset === 'string' ? header.agentPreset : ''
  } catch {
    return ''
  }
}

/**
 * 权威读法：agentPresets.presetForSession(session) 读的是 Session 的 agentPreset 投影
 * （header 初始化 + agent-preset/selected 事件推进），能反映创建后切换过的模式。
 */
function sessionPresetOfContext(ctx, agent) {
  try {
    const registry = ctx && typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
    if (registry && typeof registry.presetForSession === 'function' && agent && agent.session) {
      const id = registry.presetForSession(agent.session)
      if (typeof id === 'string' && id !== '') return id
    }
  } catch {
    /* 退回头部字段 */
  }
  return headerPresetOf(agent)
}

/** 派发消息正文（模型看到的用户消息）。 */
export function buildDispatchText(task, now = Date.now(), options = {}) {
  const lines = ['【任务看板 · 待开始】' + task.id + ' ' + task.title]
  if (task.note) lines.push('备注：' + task.note)
  if (task.cwd) lines.push('工作目录：' + task.cwd)
  if (Array.isArray(task.dependsOn) && task.dependsOn.length > 0) {
    lines.push('前置依赖（已满足）：' + task.dependsOn.join(', '))
  }
  // §1.9：todo 任务提问 → 用户回答 → 清标记后再派发时，组长可能在别的会话里，
  // 回答必须随派发文本带过去，不然「用户已经拍板」这件事会丢。
  if (typeof task.lastAnswer === 'string' && task.lastAnswer.trim() !== '') {
    lines.push('用户最近回答：' + task.lastAnswer)
  }
  // v0.10.0：若存在适用于本工作区（或全局）的 SOP 流程，仅附带极简一行目录供组长按任务类型检索命中（平时零冗余 Token）。
  const availSops = Array.isArray(options && options.sops) ? options.sops.slice(0, 12) : []
  if (task.source !== 'schedule' && availSops.length > 0) {
    lines.push('可用 SOP 流程参考（若本任务命中适用场景，先调 taskboard_sop_get {id} 拉取完整步骤与独立验证标准并严格照办；未命中请忽略）：')
    for (const sop of availSops) {
      const whenHint = typeof sop.when === 'string' && sop.when.trim() !== '' ? '（适用：' + trimmed(sop.when, 80) + '）' : ''
      lines.push('- ' + sop.id + ' ' + sop.title + whenHint)
    }
  }
  lines.push('')
  lines.push(
    '请按派单规则处理这条看板任务：先用 taskboard_update 把它置为 doing；' +
      '若确认是 ≤2 个文件的纯文档 / 配置微调且无需跑任何终端测试/构建（Fast-path 小活直办），可直接用 edit/write 改完复读核验后当轮置 done；' +
      '凡需跑单测 / 构建 / 脚本验证或改业务代码的任务，派发子 Agent 执行（背景执行，不要自己在对话里等），然后结束本轮。' +
      '如果这条任务经只读探查确认可以拆成 ≥2 个写域严格不相交的独立片，按 persona 的 fan-out 规则一次派多个 worker：' +
      '每个切片 worker 的 description 带父任务 id（如「' +
      task.id +
      ' 切片 A · …」），prompt 行首显式写「父任务：' +
      task.id +
      '」（宿主会自动关联子卡、不吞父卡且不单独打扰主会话），收尾时用 taskboard_list {parentTaskId:"' +
      task.id +
      '"} 核对进度；若某张切片子卡 t-K 的 worker 报错或上下文爆满无法续跑、需换新 worker 接手，新 worker 的 prompt 行首写「任务 id：t-K」直接复用该子卡（或先将废卡 archived），不要把失败废卡留在 doing 列。' +
      '子 Agent 回报后审核：若该任务或子卡带有非空 worktreePath（隔离工作树），审核通过后必须调 taskboard_merge_worktree 将改动合入主工作区并清理临时分支；通过就 taskboard_update 置为 done 并把结论写进 result；' +
      '不通过就 send_message 打回同一个子 Agent 重做，任务保持 doing。' +
      '写 result 与对话回复必须简短说人话：result 第 1 行直接写一句话人话结论（做成了什么、验证结果如何），下面最多列 3～5 条精炼要点；' +
      '非必要不画表格，严禁写「我已做的取证」等自证流水账或暴露 W1/W2/assignee=merging 等内部调度黑话；中间派单或波次过渡轮次的对话回复不超过 2 句话。',
  )
  if (task.notificationCount > 0) {
    lines.push('（这是第 ' + (task.notificationCount + 1) + ' 次提醒；任务仍未派发。）')
  }
  lines.push('看板时间：' + localStamp(now))
  return lines.join('\n')
}

/**
 * 看板注入消息的 source.kind（v0.3.0）。
 *
 * 为什么不用内建 {kind:'user'}：
 *  - DSH 客户端把 source.kind !== 'user' 的 user 角色消息当作「注入/触发」，
 *    不再渲染成用户发言气泡，而是折叠成一条「收到执行请求」通知（点开才看正文）；
 *    派单/回执几千字的正文因此不会再铺满对话窗口。
 *  - 插件、调度器等非人类生产方使用自己的 source.kind 也是 DSH 的官方语义
 *    （省略 source 或写 'user' 会被当成真人直接消息，goal 等工具据此放行人类权限）。
 *
 * 兼容性：会话格式 v4 只要求 source.kind 是非空字符串（仅拒绝字面量 'plugin'），
 * 未知 producer kind 原样保留，重启后会话可正常解码。
 */
export const BOARD_MESSAGE_SOURCE_KIND = 'dispatch-board'

/**
 * 手工构造一条 user 角色消息（等价于 @deepseek-ai/dsh-llm 的 createUserMessage，
 * 但本包不 import 它）。source 用本插件自己的 kind，见 {@link BOARD_MESSAGE_SOURCE_KIND}。
 */
export function createBoardUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: BOARD_MESSAGE_SOURCE_KIND },
  }
}

/* ------------------------------------------------------------------ *
 * 预设（模式）状态
 * ------------------------------------------------------------------ */

/**
 * 0.2.2 起 preset 不再是 $DSH_HOME/.agent-presets 目录，而是 bundle patch 里的
 * 一条 @deepseek-ai/dsh-agent-preset 声明行（见 presets/taskboard.patch.yml）：
 * 插件装进 profile 就声明了两个模式，随 Loader 组合加载，不需要写盘、也不需要额外重启。
 * 这里只负责把 registry 的实时名单读出来给 UI 用。
 */
export const DISPATCH_PRESET_ID = 'taskboard-dispatch'
export const WORKER_PRESET_ID = 'taskboard-worker'
export const PRESET_PATCH_PATH = 'presets/taskboard.patch.yml'

function readPluginVersion() {
  try {
    const pkg = readJsonFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'))
    const version = pkg && typeof pkg.version === 'string' ? pkg.version : ''
    return version || '0.0.0'
  } catch {
    return '0.0.0'
  }
}

export const PLUGIN_VERSION = readPluginVersion()
export const MCP_STDIO_BIN_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'mcp-stdio.mjs').replace(/\\/g, '/')

function parsePortFromHostHeader(host) {
  const raw = typeof host === 'string' ? host.trim() : ''
  if (raw === '') return 0
  const bracketEnd = raw.startsWith('[') ? raw.indexOf(']') : -1
  const colon = bracketEnd >= 0 ? raw.indexOf(':', bracketEnd) : raw.lastIndexOf(':')
  if (colon === -1) return 0
  const n = Number(raw.slice(colon + 1))
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 0
}

function captureHttpPort(rt, req) {
  if (!rt || !req) return
  const sockPort = req.socket && Number(req.socket.localPort)
  if (Number.isInteger(sockPort) && sockPort > 0 && sockPort <= 65535) {
    rt.mcpPort = sockPort
    return
  }
  const hostPort = parsePortFromHostHeader(req.headers && req.headers.host)
  if (hostPort > 0) rt.mcpPort = hostPort
}

/** v0.6.1：构造运行时 MCP 接入元信息（看板「设置」面板一键复制配置用，不落盘）。 */
export function buildMcpInfo(rt) {
  let port = rt && Number.isInteger(rt.mcpPort) && rt.mcpPort > 0 ? rt.mcpPort : null
  if (port === null) {
    try {
      const ws = serviceOf(rt && rt.ctx, 'webServer')
      const wsPort = ws && Number(ws.port || (typeof ws.address === 'function' && ws.address() && ws.address().port))
      if (Number.isInteger(wsPort) && wsPort > 0 && wsPort <= 65535) port = wsPort
    } catch {
      /* ignore */
    }
  }
  const endpointPath = RPC_CHANNEL + '/mcp'
  return {
    endpointPath,
    port,
    url: port !== null ? 'http://127.0.0.1:' + port + endpointPath : '',
    stdioBinPath: MCP_STDIO_BIN_PATH,
  }
}

/**
 * 读 agentPresets 注册表，返回两个模式的实时状态。
 * @returns {Promise<{installed:boolean, version:string, path:string, restartRequired:boolean, broken:string, presets:object[]}>}
 */
export async function inspectPresets(ctx, version = PLUGIN_VERSION) {
  const base = {
    installed: false,
    version,
    path: 'bundle:' + PRESET_PATCH_PATH,
    restartRequired: false,
    broken: '',
    presets: [],
  }
  const registry = ctx && typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
  if (!registry || typeof registry.list !== 'function') {
    return { ...base, reason: '当前部署没有 agentPresets 服务（需要 dsh-web-app profile）' }
  }
  let roster = []
  try {
    roster = await registry.list()
  } catch (error) {
    return { ...base, reason: '读取模式名单失败：' + describeError(error) }
  }
  const ours = (Array.isArray(roster) ? roster : []).filter(
    (item) => item && (item.id === DISPATCH_PRESET_ID || item.id === WORKER_PRESET_ID),
  )
  const dispatch = ours.find((item) => item.id === DISPATCH_PRESET_ID)
  return {
    ...base,
    installed: !!dispatch && !dispatch.broken,
    broken: dispatch && dispatch.broken ? dispatch.broken : '',
    presets: ours.map((item) => ({
      id: item.id,
      name: typeof item.name === 'string' ? item.name : item.id,
      description: typeof item.description === 'string' ? item.description : '',
      broken: typeof item.broken === 'string' ? item.broken : '',
    })),
  }
}

/* ------------------------------------------------------------------ *
 * RPC 信封与 HTTP 处理
 * ------------------------------------------------------------------ */

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/** 从 Host 头里取精确 hostname（IPv6 保留方括号，去掉端口）。 */
export function hostnameOfHostHeader(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return ''
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    return end === -1 ? raw.toLowerCase() : raw.slice(0, end + 1).toLowerCase()
  }
  const colon = raw.lastIndexOf(':')
  return (colon === -1 ? raw : raw.slice(0, colon)).toLowerCase()
}

/**
 * 只服务 loopback。判据是 TCP 对端地址（请求头伪造不了它），**不看 Host 头**——
 * Host 头只用来给出可读的 403 提示，绝不作为放行依据（否则 Host: 127.0.0.1.evil.com 可绕过）。
 * 本机反向代理转发时对端仍是 127.0.0.1，照常放行。
 */
export function isLoopbackRequest(req) {
  const address = req && req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : ''
  return LOOPBACK_ADDRESSES.has(address)
}

function sendPlain(res, status, text) {
  try {
    res.statusCode = status
    res.setHeader('content-type', 'text/plain; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(text)
  } catch {
    /* 响应可能已写出 */
  }
}

function sendJson(res, status, value) {
  try {
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(value))
  } catch {
    /* 响应可能已写出 */
  }
}

function readRequestBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new BoardError('bad-request', '请求体超过 ' + limit + ' 字节'))
        try {
          req.destroy()
        } catch {
          /* ignore */
        }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', (error) => reject(error))
  })
}

/** 解析 RPC 信封（纯函数）。 */
export function parseRpcEnvelope(body) {
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new BoardError('bad-request', '请求体不是合法 JSON')
  }
  if (!isPlainObject(parsed)) throw new BoardError('bad-request', '信封必须是 JSON 对象')
  if (parsed.type !== 'client-request') throw new BoardError('bad-request', '信封 type 必须是 client-request')
  const rpcId = typeof parsed.rpcId === 'string' && parsed.rpcId !== '' ? parsed.rpcId : null
  const method = typeof parsed.method === 'string' ? parsed.method.trim() : ''
  if (method === '') throw new BoardError('bad-request', '信封缺少 method')
  const payload = isPlainObject(parsed.payload) ? parsed.payload : {}
  return { rpcId, method, payload }
}

/** 从 /taskboard/<endpoint> 提取 endpoint（纯函数）。 */
export function endpointFromUrl(rawUrl) {
  const text = typeof rawUrl === 'string' && rawUrl !== '' ? rawUrl : '/'
  const path = text.split('?')[0].split('#')[0]
  if (!path.startsWith(RPC_CHANNEL)) return ''
  const rest = path.slice(RPC_CHANNEL.length).replace(/^\/+/, '')
  if (rest === '') return ''
  const first = rest.split('/')[0]
  return decodeURIComponent(first)
}

function errorPayload(error) {
  if (error instanceof BoardError) {
    return { ok: false, error: { code: error.code, message: error.message, details: error.details || {} } }
  }
  return { ok: false, error: { code: 'internal', message: describeError(error), details: {} } }
}

/**
 * 请求体上限（纯函数，§3）：只有 `upload-attachment` 放宽到约 7 MB（base64 膨胀 4/3），
 * 其它端点保持 512 KB——避免把大图传成通用入口。
 */
export function bodyLimitFor(endpoint) {
  return endpoint === 'upload-attachment' ? MAX_UPLOAD_BODY_BYTES : MAX_BODY_BYTES
}

export async function handleHttp(rt, req, res) {
  if (!req || !res) return
  captureHttpPort(rt, req)
  const endpoint = endpointFromUrl(typeof req.url === 'string' ? req.url : '/')
  if (endpoint === 'mcp') {
    if (!isLoopbackRequest(req)) return sendPlain(res, 403, 'forbidden: loopback only')
    return handleMcpHttp(rt, req, res)
  }
  if (req.method !== 'POST') return sendPlain(res, 405, 'method not allowed')
  if (!isLoopbackRequest(req)) return sendPlain(res, 403, 'forbidden: loopback only')
  const contentType = String((req.headers && req.headers['content-type']) || '')
  if (!contentType.toLowerCase().includes('application/json')) {
    return sendPlain(res, 415, 'expected application/json')
  }
  let rpcId = null
  try {
    // 图片上传的 base64 会膨胀 4/3：只给这个端点放宽，其它端点保持 512 KB 上限。
    const body = await readRequestBody(req, bodyLimitFor(endpoint))
    const envelope = parseRpcEnvelope(body)
    rpcId = envelope.rpcId
    if (endpoint !== '' && envelope.method !== endpoint) {
      throw new BoardError('bad-request', '路径端点 ' + endpoint + ' 与信封 method ' + envelope.method + ' 不一致')
    }
    const value = await dispatchRpc(rt, envelope.method, envelope.payload)
    return sendJson(res, 200, { type: 'server-response', rpcId, result: { ok: true, value } })
  } catch (error) {
    if (!(error instanceof BoardError)) console.error('[taskboard] RPC 处理失败：' + describeError(error))
    return sendJson(res, 200, { type: 'server-response', rpcId, result: errorPayload(error) })
  }
}

/* ------------------------------------------------------------------ *
 * 快照与 RPC 端点
 * ------------------------------------------------------------------ */

function sessionTitle(agent) {
  try {
    const header = agent && agent.session && agent.session.header
    const title = header && typeof header.title === 'string' ? header.title.trim() : ''
    if (title !== '') return title.length > SESSION_TITLE_MAX ? title.slice(0, SESSION_TITLE_MAX) : title
  } catch {
    /* ignore */
  }
  return ''
}

function sessionCwd(agent) {
  try {
    const header = agent && agent.session && agent.session.header
    return header && typeof header.cwd === 'string' && header.cwd !== '' ? header.cwd : null
  } catch {
    return null
  }
}

function agentSessionId(agent) {
  if (!agent) return null
  if (typeof agent.id === 'string' && agent.id !== '') return agent.id
  return sessionCwd(agent) === null && agent.session && typeof agent.session.id === 'string' ? agent.session.id : null
}

/** 读缓存（过期才重新问 registry）。 */
async function refreshPresetInfo(rt, force = false) {
  const now = Date.now()
  if (!force && rt.presetInfo && now - (rt.presetInfoAt || 0) < PRESET_CACHE_MS) return rt.presetInfo
  const info = await inspectPresets(rt.ctx)
  rt.presetInfo = info
  rt.presetInfoAt = now
  return info
}

/** 判断一个 live Agent 是否为子 Agent（DSH 0.3/0.4 移除 agents.roots() 后的统一判据）。 */
export function isSubagentSession(agent) {
  const header = agent && agent.session && agent.session.header
  if (!header || typeof header !== 'object') return false
  if (header.origin === 'subagent') return true
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return true
  return false
}

/**
 * 列出所有在线根会话 Agent（兼容 DSH 0.2.x `agents.roots()` 与 DSH 0.3.x/0.4.x `agents.list()`）。
 * DSH 0.3.0+ 移除了 `AgentRegistry.roots()`，仅保留 `list()`；通过 SessionHeader 的
 * `origin === 'subagent'` / `delegationDepth > 0` 过滤子 Agent。
 */
export function listRootAgents(agents) {
  if (!agents) return []
  try {
    if (typeof agents.roots === 'function') {
      const roots = agents.roots()
      return Array.isArray(roots) ? roots : []
    }
    if (typeof agents.list === 'function') {
      const all = agents.list()
      return Array.isArray(all) ? all.filter((agent) => agent && !isSubagentSession(agent)) : []
    }
  } catch {
    /* ignore */
  }
  return []
}

function listAgents(rt) {
  const agents = typeof rt.ctx.get === 'function' ? rt.ctx.get('agents') : undefined
  if (!agents) return []
  const roots = listRootAgents(agents)
  const rows = []
  for (const agent of roots) {
    const sessionId = agentSessionId(agent)
    if (!sessionId) continue
    rows.push({
      sessionId,
      status: agent.status === 'running' ? 'running' : 'idle',
      cwd: sessionCwd(agent),
      title: sessionTitle(agent),
      preset: sessionPresetOfContext(rt.ctx, agent) || null,
      root: true,
    })
  }
  return rows
}

/** 路径取尾段作为展示名（Windows 反斜杠 / POSIX 都吃）。 */
export function baseName(path) {
  if (typeof path !== 'string' || path === '') return ''
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts.length > 0 ? parts[parts.length - 1] : path
}

/** 是否 Windows 风格路径（盘符或反斜杠）：只有它们才按大小写不敏感比较。 */
export function isWindowsStylePath(path) {
  return typeof path === 'string' && (/^[A-Za-z]:[\\/]/.test(path) || path.includes('\\'))
}

/**
 * 路径比较用归一化：统一反斜杠、去尾斜杠。
 * Windows 风格路径一律小写（看盘符/反斜杠，而不是宿主平台）——
 * Linux 上的 Web 端也可能管理 C:\ 路径，按平台判断会让同一目录被判成不同。
 */
export function normalizePathForCompare(path) {
  if (typeof path !== 'string' || path === '') return ''
  let value = path.replace(/\//g, '\\').replace(/\\+$/, '')
  if (isWindowsStylePath(path)) value = value.toLowerCase()
  return value
}

/**
 * 解析单条工作区记录的主目录路径（双向兼容 DSH 0.2.x/0.3.x 与 0.4.0-rc.1+）：
 *  - DSH 0.2.x / 0.3.x：`workspace.path` 直接是物理路径；
 *  - DSH 0.4.0-rc.1+：`Workspace` 不再带 `path`，改由 `workspace.defaultEnvironmentId` 指向
 *    `registry.environments`，主目录通过 `environments.mainDirectory(id)` 或首条 `dir` 资源读取。
 */
export function workspaceMainPath(registry, workspace) {
  if (!workspace || typeof workspace !== 'object') return ''
  if (typeof workspace.path === 'string' && workspace.path !== '') return workspace.path
  const envId = workspace.defaultEnvironmentId
  const envs = registry && registry.environments
  if (envId !== undefined && envId !== null && envId !== '' && envs && typeof envs === 'object') {
    if (typeof envs.mainDirectory === 'function') {
      try {
        const dir = envs.mainDirectory(envId)
        if (typeof dir === 'string' && dir !== '') return dir
      } catch {
        /* 环境缺失时继续尝试 get() 兜底 */
      }
    }
    if (typeof envs.get === 'function') {
      try {
        const env = envs.get(envId)
        const resources = env && Array.isArray(env.resources) ? env.resources : []
        for (const res of resources) {
          if (res && res.kind === 'dir' && typeof res.path === 'string' && res.path !== '') return res.path
        }
      } catch {
        /* ignore */
      }
    }
  }
  return ''
}

/** 解析工作区关联的全部目录路径（主目录优先；DSH 0.4.0-rc.1+ 多目录环境时包含附加目录）。 */
export function workspaceDirectoryPaths(registry, workspace) {
  const paths = []
  const seen = new Set()
  const push = (dir) => {
    if (typeof dir !== 'string' || dir === '') return
    const norm = normalizePathForCompare(dir)
    if (norm === '' || seen.has(norm)) return
    seen.add(norm)
    paths.push(dir)
  }
  push(workspaceMainPath(registry, workspace))
  const envId = workspace && workspace.defaultEnvironmentId
  const envs = registry && registry.environments
  if (envId !== undefined && envId !== null && envId !== '' && envs && typeof envs.get === 'function') {
    try {
      const env = envs.get(envId)
      const resources = env && Array.isArray(env.resources) ? env.resources : []
      for (const res of resources) {
        if (res && res.kind === 'dir' && typeof res.path === 'string' && res.path !== '') push(res.path)
      }
    } catch {
      /* ignore */
    }
  }
  return paths
}

/** 读工作区注册表（Web 端 ctx.workspaceRegistry.list()）：平台看板用它列工作区。 */
export function listWorkspaces(rt) {
  const rows = []
  try {
    const registry = rt && rt.ctx && typeof rt.ctx.get === 'function' ? rt.ctx.get('workspaceRegistry') : undefined
    if (!registry || typeof registry.list !== 'function') return rows
    for (const workspace of registry.list()) {
      const dir = workspaceMainPath(registry, workspace)
      if (!workspace || dir === '') continue
      rows.push({
        id: typeof workspace.id === 'string' ? workspace.id : String(workspace.id),
        path: dir,
        title: typeof workspace.title === 'string' && workspace.title !== '' ? workspace.title : baseName(dir),
        status: typeof workspace.status === 'string' ? workspace.status : 'ok',
      })
    }
  } catch (error) {
    console.warn('[taskboard] 读工作区列表失败：' + describeError(error))
  }
  return rows
}

/** 绝对路径（/ 或 \ 开头，或 Windows 盘符 X:\ / X:/）——taskboard_add 的 workspace 直接当 cwd 用。 */
export function isAbsoluteWorkspacePath(value) {
  return typeof value === 'string' && (/^[\\/]/.test(value) || /^[A-Za-z]:[\\/]/.test(value))
}

/**
 * taskboard_add.workspace 解析（§4.4）：
 *  - 绝对路径 → 原样返回，不查注册表；
 *  - 其它字符串 → workspaceRegistry 行依次匹配 id 精确、title 精确（大小写不敏感）、path 归一化比较，
 *    返回命中行的 path；
 *  - 解析不到 → 返回 ''（调用方抛「未知工作区：…」）。
 */
export function resolveWorkspaceTarget(value, workspaces) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return ''
  if (isAbsoluteWorkspacePath(text)) return text
  const rows = (Array.isArray(workspaces) ? workspaces : []).filter(
    (row) => row && typeof row.path === 'string' && row.path !== '',
  )
  for (const row of rows) {
    if (typeof row.id === 'string' && row.id === text) return row.path
  }
  const lowered = text.toLowerCase()
  for (const row of rows) {
    if (typeof row.title === 'string' && row.title !== '' && row.title.toLowerCase() === lowered) return row.path
  }
  const want = normalizePathForCompare(text)
  if (want !== '') {
    for (const row of rows) {
      if (normalizePathForCompare(row.path) === want) return row.path
    }
  }
  return ''
}

/**
 * 结论压成单行：折叠所有空白（Markdown 换行 / 列表 / 表格），截前 200 字（§1.6 完成回执）。
 */
export function flattenResultLine(text, max = RECEIPT_RESULT_CHARS) {
  const flat = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
  return flat.length > max ? flat.slice(0, max) : flat
}

/** 完成回执正文（§1.6）：一条 followup 消息汇总一批任务结论，要求主会话向用户汇总。 */
export function buildReceiptText(tasks, now = Date.now()) {
  const rows = Array.isArray(tasks) ? tasks : []
  const lines = ['【任务看板 · 汇报】以下 ' + rows.length + ' 条任务已完成：']
  for (const task of rows) {
    const summary = flattenResultLine(task && task.result)
    lines.push('- ' + task.id + ' ' + task.title + '：' + (summary === '' ? '（无结论）' : summary))
  }
  lines.push('')
  lines.push('请用简洁自然的人话向用户汇总以上结论，不要重复执行任务。')
  lines.push('看板时间：' + localStamp(now))
  return lines.join('\n')
}

/**
 * 未汇报的完成任务（§1.6）：status==='done' 且 reportedAt 为空；按 updatedAt 升序，
 * 相同按 id 数字序；最多 limit 条（默认 10）。
 */
export function selectReceiptTasks(state, limit = MAX_RECEIPT_BATCH) {
  if (!state || !Array.isArray(state.tasks)) return []
  const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.round(Number(limit)) : MAX_RECEIPT_BATCH
  return state.tasks
    .filter((task) => task && task.status === 'done' && !task.reportedAt)
    // v0.3.5（§1.6 / §1.8）：带 parentTaskId 的内部自动子卡（fan-out 切片 / 合并 / 验证子卡）
    // 不单独唤醒主会话推送回执，等父任务最终 done 时向主会话发唯一一次汇总回执。
    .filter((task) => !(task.autoDispatch === LEAD_AUTO_MARK && asString(task.parentTaskId) !== ''))
    // v0.6.0：经 MCP / `dispatch-worker` 外部大脑直派的 Worker 卡由外部调用方自己消费结论，不打扰 DSH 主会话。
    .filter((task) => task.autoDispatch !== DIRECT_WORKER_AUTO_MARK)
    .sort((a, b) => {
      const at = Date.parse(a.updatedAt)
      const bt = Date.parse(b.updatedAt)
      const left = Number.isFinite(at) ? at : 0
      const right = Number.isFinite(bt) ? bt : 0
      if (left !== right) return left - right
      return idNumber(a.id) - idNumber(b.id)
    })
    .slice(0, cap)
}

function liveAgentOf(agents, sessionId) {
  if (!agents || typeof agents.get !== 'function') return undefined
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  try {
    return agents.get(sessionId)
  } catch {
    return undefined
  }
}

/** 主会话运行时视图（§3.1.1 MainSessionRef）；config.mainSessionId 为空时返回 null。 */
export function buildMainSessionRef(config, agents, archived = new Set()) {
  const cfg = normalizeConfig(config)
  if (!cfg.mainSessionId) return null
  const agent = liveAgentOf(agents, cfg.mainSessionId)
  const live = !!agent
  const busy = live && agent.status === 'running'
  const title = live ? sessionTitle(agent) || cfg.mainSessionTitle : cfg.mainSessionTitle
  return { sessionId: cfg.mainSessionId, title: title || '', live, busy, archived: archived.has(cfg.mainSessionId) }
}

/** 组长条上的工作区展示名：优先注册表 title，其次 cwd 尾段，best-effort。 */
function workspaceLabelFor(key, cwd, workspaces) {
  const rows = Array.isArray(workspaces) ? workspaces : []
  for (const row of rows) {
    if (row && typeof row.id === 'string' && row.id === key) {
      return typeof row.title === 'string' && row.title !== '' ? row.title : baseName(cwd)
    }
  }
  const want = normalizePathForCompare(cwd)
  if (want !== '') {
    for (const row of rows) {
      if (row && typeof row.path === 'string' && normalizePathForCompare(row.path) === want) {
        return typeof row.title === 'string' && row.title !== '' ? row.title : baseName(cwd)
      }
    }
  }
  return baseName(cwd)
}

/**
 * v0.5.7：此刻**真正在跑**的会话 id 列表（snapshot.runningSessions，§3.2）。
 * 纯运行时视图，不落盘、不改任务模型：
 *  1. agents.roots() 里 status === 'running' 的根会话；
 *  2. 所有任务里 `workerSessionId` 非空、且 `agents.get(id)` 的 status === 'running' 的 worker 会话
 *     （worker 是子 Agent，不在 agents.roots() 里，只能按 id 查）。
 * Client 用它给「进行中 + worker 在跑」的卡片标题前挂转圈动画。
 */
export function collectRunningSessions(agents, state) {
  const out = []
  const seen = new Set()
  const push = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '' || seen.has(sessionId)) return
    seen.add(sessionId)
    out.push(sessionId)
  }
  const roots = listRootAgents(agents)
  for (const agent of roots) {
    if (!agent || agent.status !== 'running') continue
    push(agentSessionId(agent))
  }
  const tasks = state && Array.isArray(state.tasks) ? state.tasks : []
  for (const task of tasks) {
    if (!task) continue
    const workerId = asString(task.workerSessionId).trim()
    if (workerId === '') continue
    const live = liveAgentOf(agents, workerId)
    if (live && live.status === 'running') push(workerId)
  }
  return out
}

/** 工作区组长运行时视图（snapshot.leads.workspaces，§3.2）：按 config.workspaceLeads 的对象键顺序。 */
export function buildWorkspaceLeadRefs(config, agents, workspaces, archived = new Set()) {
  const cfg = normalizeConfig(config)
  const rows = []
  for (const [key, entry] of Object.entries(cfg.workspaceLeads)) {
    const agent = liveAgentOf(agents, entry.sessionId)
    const live = !!agent
    const busy = live && agent.status === 'running'
    const title = live ? sessionTitle(agent) || entry.title : entry.title
    rows.push({
      key,
      label: workspaceLabelFor(key, entry.cwd, workspaces),
      cwd: entry.cwd,
      sessionId: entry.sessionId,
      title: title || '',
      live,
      busy,
      archived: archived.has(entry.sessionId),
    })
  }
  return rows
}

export function buildSnapshot(rt, now = Date.now(), preset = rt.presetInfo || null) {
  const config = normalizeConfig(rt.state.config)
  const agentsService = rt.ctx && typeof rt.ctx.get === 'function' ? rt.ctx.get('agents') : undefined
  const workspaces = listWorkspaces(rt)
  const archivedLeads = archivedSessionIdSet(rt)
  return {
    version: BOARD_VERSION,
    revision: Number(rt.state.revision) || 0,
    updatedAt: rt.state.updatedAt,
    config,
    tasks: rt.state.tasks.map((task) => ({ ...task })),
    sops: (Array.isArray(rt.state.sops) ? rt.state.sops : []).map((item) => ({
      ...item,
      graph: item.graph
        ? {
            nodes: item.graph.nodes.map((n) => ({ ...n })),
            edges: item.graph.edges.map((e) => ({ ...e })),
          }
        : null,
    })),
    schedules: (Array.isArray(rt.state.schedules) ? rt.state.schedules : []).map((item) => ({ ...item })),
    poll: {
      running: rt.poll.running === true,
      lastRunAt: rt.poll.lastRunAt || null,
      lastDispatchAt: rt.poll.lastDispatchAt || null,
      lastDispatchTaskId: rt.poll.lastDispatchTaskId || null,
      lastDispatchSessionId: rt.poll.lastDispatchSessionId || null,
      lastDispatchSessionTitle: rt.poll.lastDispatchSessionTitle || null,
      lastSkipReason: rt.poll.lastSkipReason || null,
    },
    agents: listAgents(rt),
    // v0.5.7：此刻 running 的会话 id（根会话 + 任务 worker 会话），纯运行时视图（§3.2 / §5.2）。
    runningSessions: collectRunningSessions(agentsService, rt.state),
    // v0.7.0：此刻处于 llm/retry 重试退避的会话运行时视图（纯运行时，不落盘）。
    retryingSessions: collectRetryingSessions(rt),
    // v0.10.0：在线任务会话当前生效模型运行时视图（纯运行时，不落盘，用于卡片详情显示）。
    sessionModels: collectSessionModels(rt),
    workspaces,
    // v0.2.0：组长 / 主会话运行时视图（组长条用；revision 不变也会变）。
    leads: {
      main: buildMainSessionRef(rt.state.config, agentsService, archivedLeads),
      workspaces: buildWorkspaceLeadRefs(rt.state.config, agentsService, workspaces, archivedLeads),
    },
    preset,
    // v0.2.0：组长直聊派活自动建任务的运行时视图（不落盘，§1.8）。
    leadAuto: normalizeLeadAuto(rt.leadAuto),
    boardPath: rt.filePath,
    // v0.6.1：运行时自动探测的 MCP 接入元信息（看板「设置」内一键复制配置用，不落盘）。
    mcp: buildMcpInfo(rt),
    pluginVersion: PLUGIN_VERSION,
    now: iso(now),
  }
}

/** 不读写看板状态的端点：不需要每次请求前对齐 board.json。 */
const BOARD_FREE_ENDPOINTS = new Set(['session-info', 'install-preset', 'upload-attachment', 'attachment'])

async function dispatchRpc(rt, method, payload) {
  // 每次请求前都对齐盘上状态：另一个进程（例如同时开着的测试实例）可能刚改过，
  // 读也要对齐，否则界面会一直显示旧内存状态（表现为「点了归档还是已完成」）。
  if (!BOARD_FREE_ENDPOINTS.has(method)) reloadBoardIfStale(rt)
  switch (method) {
    case 'snapshot':
      return buildSnapshot(rt, Date.now(), await refreshPresetInfo(rt))
    case 'add-task': {
      // 从哪个对话加的，就记下那个会话与工作区：派发时优先回这个对话执行。
      if (typeof payload.note === 'string') assertNoteAttachments(payload.note)
      let cwd = typeof payload.cwd === 'string' && payload.cwd !== '' ? payload.cwd : resolveSessionCwd(rt.ctx, payload.sessionId)
      if (!cwd) cwd = await resolveSessionCwdViaQuery(rt.ctx, payload.sessionId)
      const task = addTask(rt.state, { ...payload, cwd })
      commitBoard(rt.state, rt.filePath)
      return { task }
    }
    case 'update-task': {
      const id = payload.id
      const rest = {}
      for (const key of Object.keys(payload)) if (key !== 'id' && key !== 'patch') rest[key] = payload[key]
      const patch = isPlainObject(payload.patch) ? payload.patch : rest
      if (typeof patch.note === 'string') assertNoteAttachments(patch.note)
      const task = applyTaskUpdate(rt.state, id, patch)
      commitBoard(rt.state, rt.filePath)
      notifyTaskWaiters(rt)
      // v0.13.3：MCP 直连 Worker 任务归档时，自动归档对应 Worker 对话。
      if (task.status === 'archived') await archiveDirectWorkerSessions(rt, [task])
      // 任务刚变成 done（或从 done 重开）：顺手尝试 flush 完成回执（§1.6 flush 时机）。
      await flushReceipts(rt)
      return { task }
    }
    case 'delete-task': {
      const task = deleteTask(rt.state, payload.id)
      commitBoard(rt.state, rt.filePath)
      await archiveDirectWorkerSessions(rt, [task])
      return { deleted: true, id: task.id }
    }
    case 'dispatch-now': {
      const result = await tick(rt, { taskId: payload.id, force: true })
      return result
    }
    case 'answer-task': {
      // v0.2.2：回答「待你处理」的问题，followup 给组长并清标记（§1.9）。
      return answerTask(rt, payload.id, payload.answer)
    }
    case 'set-config': {
      const prevCfg = normalizeConfig(rt.state.config)
      const mergedRaw = { ...prevCfg, ...payload }
      if (payload.worktreeIsolationMode === undefined && payload.worktreeIsolation !== undefined) {
        mergedRaw.worktreeIsolationMode = payload.worktreeIsolation === false ? 'off' : 'always'
      }
      const next = normalizeConfig(mergedRaw)
      const intervalChanged = next.pollIntervalMs !== prevCfg.pollIntervalMs
      rt.state.config = next
      // v0.3.6：用户在设置里调短归档保留分钟数后，立即按新保留期清理一次已到期归档任务。
      const archivedDirectBefore = Array.isArray(rt.state.tasks)
        ? rt.state.tasks.filter((t) => t && t.status === 'archived' && t.autoDispatch === DIRECT_WORKER_AUTO_MARK)
        : []
      try {
        pruneArchivedTasks(rt.state)
      } catch (error) {
        console.warn('[taskboard] 配置更新后归档清理失败：' + describeError(error))
      }
      commitBoard(rt.state, rt.filePath)
      if (archivedDirectBefore.length > 0) await archiveDirectWorkerSessions(rt, archivedDirectBefore)
      if (intervalChanged) startPolling(rt)
      return { config: next }
    }
    case 'archive-done': {
      const doneTasks = Array.isArray(rt.state.tasks) ? rt.state.tasks.filter((t) => t && t.status === 'done') : []
      const archived = archiveDoneTasks(rt.state)
      if (archived > 0) commitBoard(rt.state, rt.filePath)
      if (doneTasks.length > 0) await archiveDirectWorkerSessions(rt, doneTasks)
      return { archived }
    }
    case 'bind-main-session': {
      // v0.2.0：把会话绑定为主会话（完成回执收件人）；不要求当前在线（历史会话也能先绑）。
      return bindMainSession(rt, payload.sessionId)
    }
    case 'clear-main-session': {
      // v0.2.0：解除绑定（幂等）。
      return clearMainSession(rt)
    }
    case 'set-workspace-filter': {
      // v0.2.3：记住看板「工作区」过滤选择（'' = 全部工作区）；写失败只记日志，不影响 UI。
      return setWorkspaceFilter(rt, payload && payload.path)
    }
    case 'set-workspace-draft': {
      // v0.2.3：记住平台看板新建行「任务所属工作区」选择（'' = 未选择）；
      // 与 set-workspace-filter 写不同字段，两个下拉互不串值。
      return setWorkspaceDraft(rt, payload && payload.path)
    }
    case 'ensure-workspace-lead': {
      // v0.2.0：确保 cwd 所属工作区有可用常驻组长（复用 → 唤醒 → 必要时创建并修复映射）。
      return ensureWorkspaceLead(rt, payload.cwd)
    }
    case 'session-info': {
      // 给 client 用：冷会话（历史会话）不在 snapshot.agents 里，也能拿到它的工作区做提示。
      const cwd = resolveSessionCwd(rt.ctx, payload.sessionId) || (await resolveSessionCwdViaQuery(rt.ctx, payload.sessionId))
      return { sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : null, cwd }
    }
    case 'upload-attachment': {
      // v0.2.0：粘贴图片上传。优先复用 DSH 附件服务（ctx.attachments），缺失时自建存储（§2.1）。
      return saveAttachment(payload.dataUrl, {
        name: payload.name,
        attachmentsService: serviceOf(rt.ctx, 'attachments'),
      })
    }
    case 'attachment': {
      // v0.2.0：按随机 id 读取附件，返回可给 <img src> 的 data URL。
      return readAttachment(payload.id, { attachmentsService: serviceOf(rt.ctx, 'attachments') })
    }
    case 'install-preset': {
      // 兼容旧客户端：0.2.2 起预设随 bundle 安装，这个端点只刷新状态、不再写盘。
      const preset = await refreshPresetInfo(rt, true)
      return { ...preset, action: 'none', reason: '预设随插件包声明，无需写盘或额外重启' }
    }
    case 'dispatch-worker': {
      // v0.6.0：直连 Worker 执行（跳过 DSH 组长大脑，供外部大脑/MCP 调用）。
      return dispatchDirectWorkerTask(rt, payload)
    }
    case 'followup-worker': {
      // v0.6.0：向已有任务的 Worker 会话追发指令（复用上下文与 Worktree）。
      return followupDirectWorkerTask(rt, payload.id, payload.message)
    }
    case 'wait-tasks': {
      // v0.6.0：服务端事件驱动长等待，直到任意/全部指定任务终结或超时。
      return waitDirectTasks(rt, payload.ids, { mode: payload.mode, timeoutMs: payload.timeoutMs })
    }
    case 'merge-worktree': {
      // v0.6.0 / v0.12.0：经 RPC 触发逐文件三方合入（支持可选 commitChanges 一卡一提交）或丢弃清理隔离工作树。
      return mergeAndCleanupTaskWorktree(rt, payload.id, {
        cleanup: payload.cleanup !== false,
        discardOnly: payload.discardOnly === true,
        commitChanges: payload.commitChanges,
      })
    }
    case 'list-models': {
      // v0.7.0：返回 DSH 当前全部可用模型目录（按 provider 分组）与看板全局 workerModel。
      const groups = await listAvailableModels(rt.ctx)
      return { groups, current: normalizeConfig(rt.state.config).workerModel }
    }
    case 'switch-worker-model': {
      // v0.7.0：设置/清除全局 Worker 模型，并立即同步到所有在跑 Worker（重试卡死自动打断续跑）。
      const sel = payload.clear === true ? null : { provider: payload.provider, model: payload.model, reasoningEffort: payload.reasoningEffort }
      return switchAllWorkersModel(rt, sel, {
        taskId: typeof payload.taskId === 'string' ? payload.taskId : '',
        interruptRunning: payload.interruptRunning === true,
      })
    }
    case 'add-schedule': {
      // v0.8.0 / v0.8.1：新建结构化定时 SOP 计划（若未传 cwd 则按 sessionId 自动解析当前工作区）。
      for (const field of ['steps', 'verify', 'note']) {
        if (typeof payload[field] === 'string') assertNoteAttachments(payload[field])
      }
      let cwd = typeof payload.cwd === 'string' && payload.cwd.trim() !== '' ? payload.cwd.trim() : resolveSessionCwd(rt.ctx, payload.sessionId)
      if (!cwd) cwd = await resolveSessionCwdViaQuery(rt.ctx, payload.sessionId)
      const schedule = addSchedule(rt.state, { ...payload, cwd })
      commitBoard(rt.state, rt.filePath)
      return { schedule }
    }
    case 'update-schedule': {
      // v0.8.0 / v0.8.1：修改定时 SOP 计划。
      const id = payload.id
      const rest = {}
      for (const key of Object.keys(payload)) if (key !== 'id' && key !== 'patch') rest[key] = payload[key]
      const patch = isPlainObject(payload.patch) ? payload.patch : rest
      for (const field of ['steps', 'verify', 'note']) {
        if (typeof patch[field] === 'string') assertNoteAttachments(patch[field])
      }
      const schedule = applyScheduleUpdate(rt.state, id, patch)
      commitBoard(rt.state, rt.filePath)
      return { schedule }
    }
    case 'delete-schedule': {
      // v0.8.0：删除定时 SOP 计划。
      const deleted = deleteSchedule(rt.state, payload.id)
      commitBoard(rt.state, rt.filePath)
      return { deleted }
    }
    case 'run-schedule': {
      // v0.8.0：手动立即执行一次定时 SOP（建卡后顺手触发派发）。
      const schedule = findSchedule(rt.state, payload.id)
      const outcome = await executeScheduleOnce(rt, schedule, { manual: true })
      if (outcome.task && outcome.task.status === 'todo') {
        tick(rt, { taskId: outcome.task.id }).catch(() => {
          /* 立即派发失败不阻断建卡结果，后续轮询自动重试 */
        })
      }
      return outcome
    }
    case 'check-stale-cards': {
      // v0.8.2 / v0.12.1：手动立即巡检闲置「进行中」卡片 + 超阈值长耗时在跑卡片。
      const cwd = typeof payload.cwd === 'string' ? payload.cwd.trim() : ''
      const idleRes = await inspectIdleDoingCards(rt, { force: true, cwd })
      const longRes = await inspectLongRunningDoingCards(rt, { cwd, allowWakeLead: true })
      return {
        ...idleRes,
        idle: idleRes.idle + longRes.overdue,
        nudged: idleRes.nudged + longRes.nudged,
        leadsNotified: idleRes.leadsNotified + longRes.leadsNotified,
        skippedBusyLeads: idleRes.skippedBusyLeads + longRes.skippedBusyLeads,
        offlineLeads: idleRes.offlineLeads + longRes.offlineLeads,
        taskIds: [...new Set([...idleRes.taskIds, ...longRes.taskIds])],
        longRunning: longRes,
      }
    }
    case 'add-sop': {
      // v0.10.0 / v0.11.0：新建 SOP 流程库条目（支持可选可视化流程图 graph 自动编译为 steps/verify）。
      for (const field of ['steps', 'verify', 'when']) {
        if (typeof payload[field] === 'string') assertNoteAttachments(payload[field])
      }
      assertSopGraphAttachments(payload.graph)
      let cwd = null
      if (payload.global !== true) {
        cwd = typeof payload.cwd === 'string' && payload.cwd.trim() !== '' ? payload.cwd.trim() : resolveSessionCwd(rt.ctx, payload.sessionId)
        if (!cwd && payload.sessionId) cwd = await resolveSessionCwdViaQuery(rt.ctx, payload.sessionId)
      }
      const sop = addSop(rt.state, { ...payload, cwd })
      commitBoard(rt.state, rt.filePath)
      return { sop }
    }
    case 'update-sop': {
      // v0.10.0 / v0.11.0：修改 SOP 流程库条目（支持传入 graph 或纯文本双向同步）。
      const id = payload.id
      const rest = {}
      for (const key of Object.keys(payload)) if (key !== 'id' && key !== 'patch') rest[key] = payload[key]
      const patch = isPlainObject(payload.patch) ? payload.patch : rest
      for (const field of ['steps', 'verify', 'when']) {
        if (typeof patch[field] === 'string') assertNoteAttachments(patch[field])
      }
      assertSopGraphAttachments(patch.graph)
      if (patch.global === true) patch.cwd = null
      const sop = applySopUpdate(rt.state, id, patch)
      commitBoard(rt.state, rt.filePath)
      return { sop }
    }
    case 'delete-sop': {
      // v0.10.0：删除 SOP 流程库条目。
      const deleted = deleteSop(rt.state, payload.id)
      commitBoard(rt.state, rt.filePath)
      return { deleted }
    }
    case 'stop-worker': {
      // v0.10.0：一键安全中止进行中任务当前在跑或重试卡死的 Worker。
      return stopTaskWorker(rt, payload.id)
    }
    default:
      throw new BoardError('bad-request', '未知端点：' + method)
  }
}

/* ------------------------------------------------------------------ *
 * 轮询派单
 * ------------------------------------------------------------------ */

const SKIP_TEXT = {
  'poll-disabled': '轮询已暂停',
  'agent-busy': '目标会话正在运行，稍后再派',
  // v0.2.0 工作区组长路由（§1.5 跳过原因表；Client 用 poll.skip.<reason> 做 i18n）。
  'lead-busy': '工作区组长正在运行，等它空下来再派',
  'lead-worker-busy': '本工作区已有任务正在执行或待组长验收，完成后再自动派发下一条',
  'lead-unavailable': '工作区组长不可用：稍后重试，或在看板点「创建组长」',
  'lead-no-workspace': '无法解析任务的工作区：请从目标工作区的会话里重新加这条任务',
  'creator-busy': '创建这条任务的对话正在运行，等它空下来再派',
  'creator-cold': '创建这条任务的对话还没激活（历史会话）：在那边发一条消息，任务就会回到该对话执行；急的话点「立即派发」',
  'workspace-busy': '这条任务所属工作区的对话正在忙，等它空下来再派',
  'workspace-offline': '这条任务所属工作区没有打开的对话：先在那个工作区开一个对话，或点「立即派发」改派',
  'agent-offline': '任务指定的会话不在线',
  'no-live-agent': '没有在线的会话',
  'no-agents-service': 'agents 服务不可用',
  'followup-failed': '投递消息失败',
}

function skipText(reason) {
  return SKIP_TEXT[reason] || ''
}

/**
 * 「派发到新对话」：在任务所属工作区新建一个派单模式的会话，把任务投给它。
 * 失败返回 null（调用方退回自动挑会话），不抛。
 */
export function workspaceIdForCwd(ctx, cwd) {
  if (typeof cwd !== 'string' || cwd === '') return ''
  const want = normalizePathForCompare(cwd)
  if (want === '') return ''
  try {
    const registry = ctx && typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
    if (!registry || typeof registry.list !== 'function') return ''
    const list = registry.list()
    if (!Array.isArray(list)) return ''
    // 第一轮优先匹配各工作区主目录（0.2/0.3 的 workspace.path 或 0.4 的 environments.mainDirectory）。
    const mainHit = list.find((workspace) => {
      const dir = workspaceMainPath(registry, workspace)
      return dir !== '' && normalizePathForCompare(dir) === want
    })
    if (mainHit && mainHit.id !== undefined && mainHit.id !== null) return String(mainHit.id)
    // 第二轮兼容 DSH 0.4 多目录环境：匹配附加目录资源。
    const extraHit = list.find((workspace) =>
      workspaceDirectoryPaths(registry, workspace).some((dir) => normalizePathForCompare(dir) === want),
    )
    return extraHit && extraHit.id !== undefined && extraHit.id !== null ? String(extraHit.id) : ''
  } catch {
    return ''
  }
}

async function createDispatchSession(rt, task) {
  try {
    const controller = typeof rt.ctx.get === 'function' ? rt.ctx.get('sessionController') : undefined
    if (!controller || typeof controller.create !== 'function') return null
    let cwd = task && typeof task.cwd === 'string' && task.cwd !== '' ? task.cwd : resolveSessionCwd(rt.ctx, task && task.sessionId)
    if (!cwd) cwd = await resolveSessionCwdViaQuery(rt.ctx, task && task.sessionId)
    if (!cwd) return null
    // 优先按工作区创建：这样新对话会落在任务所属工作区分组里，而不是「未分组」。
    const workspaceId = workspaceIdForCwd(rt.ctx, cwd)
    let created = null
    if (workspaceId !== '') {
      try {
        created = await controller.create({ workspaceId, agentPreset: DISPATCH_PRESET_ID })
      } catch (error) {
        console.warn('[taskboard] 按工作区新建对话失败，退回按 cwd 新建：' + describeError(error))
        created = null
      }
    }
    if (!created) created = await controller.create({ cwd, agentPreset: DISPATCH_PRESET_ID })
    const sessionId = created && typeof created.sessionId === 'string' ? created.sessionId : ''
    if (sessionId === '') return null
    const agents = typeof rt.ctx.get === 'function' ? rt.ctx.get('agents') : undefined
    let agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
    if (!agent && typeof controller.resolveAgent === 'function') {
      const resolved = await controller.resolveAgent(sessionId)
      if (resolved && resolved.agent) agent = resolved.agent
    }
    if (!agent) return null
    console.log('[taskboard] 任务 ' + (task && task.id) + ' 新建对话：' + sessionId + '（' + cwd + '）')
    return agent
  } catch (error) {
    console.warn('[taskboard] 新建派发对话失败：' + describeError(error))
    return null
  }
}

/** 取服务（ctx.get 在不完整测试 / 非 Web profile 里可能没有）。 */
function serviceOf(ctx, name) {
  try {
    return ctx && typeof ctx.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/**
 * 拿 live Agent；没有就尝试 sessionController.resolveAgent 唤醒。
 * 工作区组长路由用（§1.5），与旧模式 reviveSessionAgent 的区别：不做 5 分钟负缓存，
 * 组长偶尔被关掉后能马上恢复。
 */
async function resolveAgentForSession(rt, sessionId) {
  const live = liveAgentOf(serviceOf(rt.ctx, 'agents'), sessionId)
  if (live) return live
  const controller = serviceOf(rt.ctx, 'sessionController')
  if (!controller || typeof controller.resolveAgent !== 'function') return null
  try {
    const result = await controller.resolveAgent(sessionId)
    if (result && result.agent) return result.agent
    if (result && result.error) {
      console.warn('[taskboard] 唤醒会话 ' + sessionId + ' 失败：' + (result.error.code || 'unknown'))
    }
  } catch (error) {
    console.warn('[taskboard] 唤醒会话 ' + sessionId + ' 异常：' + describeError(error))
  }
  return null
}

/**
 * 创建一个工作区常驻组长（§1.5 第 5 步 / §3.1.1）：
 * 按 cwd 所属工作区创建 taskboard-dispatch 会话（解析不到 workspaceId 时退回 cwd），
 * 成功后写 config.workspaceLeads 并 commitBoard。一个工作区最多一个组长。
 * @returns {Promise<{entry?: object, agent?: object|null, error?: BoardError}>}
 */
async function createWorkspaceLeadSession(rt, cwd, key, now = Date.now()) {
  const controller = serviceOf(rt.ctx, 'sessionController')
  if (!controller || typeof controller.create !== 'function') {
    return { error: new BoardError('internal', '无法创建工作区组长：sessionController 不可用') }
  }
  // 优先按工作区分组创建；失败（例如工作区创建被拒）退回按 cwd 创建，不丢任务。
  const workspaceId = workspaceIdForCwd(rt.ctx, cwd)
  let created = null
  if (workspaceId !== '') {
    try {
      created = await controller.create({ workspaceId, agentPreset: DISPATCH_PRESET_ID })
    } catch (error) {
      console.warn('[taskboard] 按工作区创建工作区组长失败，退回按 cwd 创建：' + describeError(error))
      created = null
    }
  }
  if (!created) {
    try {
      created = await controller.create({ cwd, agentPreset: DISPATCH_PRESET_ID })
    } catch (error) {
      return { error: new BoardError('internal', '无法创建工作区组长：' + describeError(error)) }
    }
  }
  const sessionId = created && typeof created.sessionId === 'string' ? created.sessionId : ''
  if (sessionId === '') return { error: new BoardError('internal', '无法创建工作区组长：没有拿到会话 id') }
  const agent = await resolveAgentForSession(rt, sessionId)
  const config = normalizeConfig(rt.state.config)
  const entry = { sessionId, title: agent ? sessionTitle(agent) : '', cwd, createdAt: iso(now) }
  config.workspaceLeads = putWorkspaceLead(config.workspaceLeads, key, entry)
  rt.state.config = config
  commitBoard(rt.state, rt.filePath)
  console.log('[taskboard] 工作区组长已创建：' + key + ' → ' + sessionId)
  return { entry, agent }
}

/** 修复已有映射里为空的 title / cwd（§3.1.1 第 2 步），有改动才落盘。 */
function repairWorkspaceLeadMapping(rt, mapping, key, cwd, agent) {
  let changed = false
  const next = { ...mapping }
  if (next.title === '' && agent) {
    const title = sessionTitle(agent)
    if (title !== '') {
      next.title = title
      changed = true
    }
  }
  if (next.cwd === '' && typeof cwd === 'string' && cwd !== '') {
    next.cwd = cwd
    changed = true
  }
  if (!changed) return
  const config = normalizeConfig(rt.state.config)
  config.workspaceLeads = { ...config.workspaceLeads, [key]: next }
  rt.state.config = config
  commitBoard(rt.state, rt.filePath)
}

/**
 * v0.3.2：派单会话「接管」工作区组长（§1.5）。
 *
 * 触发：一个 `taskboard-dispatch` 会话在 `tools/pre-execute` 闸门成功准备卡片、即将启动 worker。
 * 规则（只有这两种情况才改写映射，绝不抢已有可用组长）：
 *  - 该工作区还没有组长映射；
 *  - 已有映射的组长会话已被归档（视为失效：删映射、重排它名下 doing 任务）。
 * 接管后把当前会话写进 `config.workspaceLeads`——轮询下一轮就投给它，不再新建一个组长窗口。
 * 只让 root 会话当组长：dispatch 预设的子 Agent（罕见）不接管工作区。
 * @param {{taskId?:string}} [options] `taskId` = 正在派发的卡，从旧组长重排里排除并改绑到当前会话
 * @returns {{adopted:boolean, key?:string, reason?:string}}
 */
function adoptWorkspaceLead(rt, agent, args, options = {}, now = Date.now()) {
  try {
    const sessionId = agentSessionId(agent) || ''
    if (sessionId === '') return { adopted: false, reason: 'no-session' }
    // 子 Agent（origin === 'subagent' 或 delegationDepth > 0）不是 root：它可能带着 dispatch 预设，但不应成为工作区组长。
    if (isSubagentSession(agent)) return { adopted: false, reason: 'not-root' }
    try {
      const agents = serviceOf(rt.ctx, 'agents')
      const roots = listRootAgents(agents)
      if (roots.length > 0) {
        // 按 session id 比较，避免 roots 返回的对象与 exec.agent 不是同一个引用。
        const rootIds = new Set(
          roots.map((root) => agentSessionId(root)).filter((id) => typeof id === 'string' && id !== ''),
        )
        if (rootIds.size > 0 && !rootIds.has(sessionId)) return { adopted: false, reason: 'not-root' }
      }
    } catch {
      /* roots 不可用时放行（best-effort，不阻断派发） */
    }
    const rawCwd =
      sessionCwd(agent) || resolveSessionCwd(rt.ctx, sessionId) || (isPlainObject(args) ? asString(args.cwd) : '')
    if (rawCwd === '') return { adopted: false, reason: 'no-workspace' }
    const cwd = workspacePathForCwd(rt.ctx, rawCwd) || rawCwd
    const key = workspaceKeyForCwd(rt.ctx, cwd)
    if (key === '') return { adopted: false, reason: 'no-workspace' }
    reloadBoardIfStale(rt)
    const archived = archivedSessionIdSet(rt)
    // 当前会话自己已归档：不该接管（归档门通常会先拒绝它跑模型步进，这里再兜一层）。
    if (archived.has(sessionId)) return { adopted: false, reason: 'self-archived' }
    let config = normalizeConfig(rt.state.config)
    const mapping = selectWorkspaceLead(config, key)
    if (mapping && mapping.sessionId === sessionId) {
      // 已经是组长：顺手修掉空的 title / cwd，不改 sessionId。
      repairWorkspaceLeadMapping(rt, mapping, key, cwd, agent)
      return { adopted: false, reason: 'already-lead' }
    }
    if (mapping) {
      // 已有别的组长：只有它已归档（失效）才接管；活着的组长不抢。
      if (!archived.has(mapping.sessionId)) {
        return { adopted: false, reason: 'other-lead' }
      }
      dropWorkspaceLeadMapping(rt, key)
      requeueTasksOfLead(rt.state, mapping.sessionId, now, options.taskId || '')
      config = normalizeConfig(rt.state.config)
      console.warn('[taskboard] 工作区组长已归档，由派发会话接管：' + key + ' → ' + sessionId)
    }
    const entry = {
      sessionId,
      title: sessionTitle(agent),
      cwd,
      createdAt: iso(now),
    }
    config.workspaceLeads = putWorkspaceLead(config.workspaceLeads, key, entry)
    rt.state.config = config
    // 正在派发的卡：把「组长对话」改到当前会话（旧组长可能正是被归档的那个）。
    if (typeof options.taskId === 'string' && options.taskId !== '') {
      const task = taskById(rt.state, options.taskId)
      if (task) {
        task.dispatchedSessionId = sessionId
        task.dispatchedSessionTitle = sessionTitle(agent)
        task.updatedAt = iso(now)
      }
    }
    const saved = commitBoard(rt.state, rt.filePath)
    if (saved && saved.saved === false) {
      console.warn('[taskboard] 工作区组长接管写盘失败：' + (saved.error || ''))
    }
    console.log('[taskboard] 工作区组长由派发会话接管：' + key + ' → ' + sessionId)
    return { adopted: true, key }
  } catch (error) {
    // 接管是 best-effort：失败不影响这次派发，下一次派发 / ensure-workspace-lead 还会再试。
    console.warn('[taskboard] 工作区组长接管失败：' + describeError(error))
    return { adopted: false, reason: 'error' }
  }
}

/** 组装 LeadRef（§3.1.1）：live/busy 来自 live Agent，title 优先 live 标题、其次持久化映射。 */
function leadRefFrom(key, mapping, agent, archived = false) {
  const live = !!agent
  const busy = live && agent.status === 'running'
  const title = (live ? sessionTitle(agent) : '') || (mapping && mapping.title) || ''
  return {
    key,
    cwd: (mapping && mapping.cwd) || '',
    sessionId: (mapping && mapping.sessionId) || '',
    title: title || '',
    live,
    busy,
    archived,
  }
}

/**
 * 归档保留期清理的落地版（§1.2 / §2）：调纯函数 `pruneArchivedTasks`，
 * **有删除才** `commitBoard`（revision +1）；没删除不动盘、不改 revision。
 *
 * 调用点：
 *  - `runTick` 在 `pollEnabled` 判断**之前**——轮询暂停时归档也要按时清理；
 *  - `apply()` 启动时清一次（宿主停机期间到期的归档不必等第一个 tick）。
 * 全程不抛：清理失败只告警，绝不影响派发 / 完成回执。
 * @returns {number} 删除的任务数
 */
/** v0.12.0：安全清理 worktrees/ 目录下不再被 board.json 引用且超过 maxAgeMs 的孤儿目录与临时分支。 */
export function pruneOrphanWorktrees(rt, now = Date.now(), options = {}) {
  const outcome = { removed: 0, paths: [] }
  if (!rt || !rt.state || !Array.isArray(rt.state.tasks)) return outcome
  const rootDir = worktreesDir(rt.filePath)
  if (!existsSync(rootDir)) return outcome
  const maxAgeMs = Number.isFinite(Number(options.maxAgeMs)) ? Number(options.maxAgeMs) : ORPHAN_WORKTREE_MAX_AGE_MS
  const activePaths = new Set()
  for (const task of rt.state.tasks) {
    const p = asString(task && task.worktreePath).trim()
    if (p !== '') activePaths.add(normalizePathForCompare(p))
  }
  let repoSlugs = []
  try {
    repoSlugs = readdirSync(rootDir)
  } catch {
    return outcome
  }
  for (const slug of repoSlugs) {
    const slugDir = join(rootDir, slug)
    let slugStat
    try {
      slugStat = lstatSync(slugDir)
    } catch {
      continue
    }
    if (!slugStat.isDirectory() || slugStat.isSymbolicLink()) continue
    let entries = []
    try {
      entries = readdirSync(slugDir)
    } catch {
      continue
    }
    for (const entry of entries) {
      const entryPath = join(slugDir, entry)
      if (activePaths.has(normalizePathForCompare(entryPath))) continue
      if (!isUnderWorktreesDir(entryPath)) continue
      let st
      try {
        st = lstatSync(entryPath)
      } catch {
        continue
      }
      if (!st.isDirectory() || st.isSymbolicLink()) continue
      if (now - st.mtimeMs < maxAgeMs) continue
      const inferredRoot = inferRepoRootFromWorktreeDotGit(entryPath)
      unlinkWorktreeJunctions(entryPath, WORKTREE_DEP_DIRS)
      if (inferredRoot !== '') {
        try {
          execFileSync('git', ['-C', inferredRoot, 'worktree', 'remove', '--force', entryPath], {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            timeout: 10000,
          })
        } catch {
          /* fallback below */
        }
      }
      if (existsSync(entryPath)) {
        try {
          rmSync(entryPath, { recursive: true, force: true })
        } catch {
          /* ignore */
        }
      }
      if (inferredRoot !== '') {
        try {
          execFileSync('git', ['-C', inferredRoot, 'worktree', 'prune'], {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            timeout: 5000,
          })
        } catch {
          /* ignore */
        }
        try {
          execFileSync('git', ['-C', inferredRoot, 'branch', '-D', 'taskboard/' + entry], {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            timeout: 5000,
          })
        } catch {
          /* branch may not exist */
        }
      }
      outcome.removed += 1
      outcome.paths.push(entryPath)
    }
  }
  return outcome
}

function pruneArchivedBoard(rt, now = Date.now()) {
  if (!rt.lastOrphanWorktreeGcAt || now - rt.lastOrphanWorktreeGcAt >= ORPHAN_WORKTREE_GC_INTERVAL_MS) {
    rt.lastOrphanWorktreeGcAt = now
    try {
      const gc = pruneOrphanWorktrees(rt, now)
      if (gc.removed > 0) console.log('[taskboard] 已清理 ' + gc.removed + ' 个孤儿隔离工作树目录')
    } catch (error) {
      console.warn('[taskboard] 孤儿工作树清理失败：' + describeError(error))
    }
  }
  const archivedDirectBefore =
    rt && rt.state && Array.isArray(rt.state.tasks)
      ? rt.state.tasks.filter((t) => t && t.status === 'archived' && t.autoDispatch === DIRECT_WORKER_AUTO_MARK)
      : []
  let outcome
  try {
    outcome = pruneArchivedTasks(rt.state, now)
  } catch (error) {
    console.warn('[taskboard] 归档清理失败：' + describeError(error))
    return 0
  }
  if (archivedDirectBefore.length > 0) {
    archiveDirectWorkerSessions(rt, archivedDirectBefore).catch((error) =>
      console.warn('[taskboard] 归档清理联动归档直连 Worker 对话失败：' + describeError(error)),
    )
  }
  if (outcome.removed === 0) return 0
  const saved = commitBoard(rt.state, rt.filePath)
  console.log(
    '[taskboard] 已删除 ' + outcome.removed + ' 条归档满 30 分钟的任务：' + outcome.ids.join(', ') +
      (saved.saved ? '' : '（写盘失败，仅在内存中删除）'),
  )
  return outcome.removed
}

/**
 * v0.5.2：卡住自动卡提醒的去重表（进程内 Set，不落盘）。键 = 任务 id + updatedAt——
 * 同一次「worker 已结束但卡片还停在 doing」只提醒一次；任务再有新的结束事件（updatedAt 变了）
 * 会重新提醒，不会因为历史去重而永久失声。
 */
function stuckAlertedSet(rt) {
  if (!(rt.stuckAlerted instanceof Set)) rt.stuckAlerted = new Set()
  return rt.stuckAlerted
}

function stuckAlertedAtMap(rt) {
  if (!(rt.stuckAlertedAt instanceof Map)) rt.stuckAlertedAt = new Map()
  return rt.stuckAlertedAt
}

function stuckAlertKey(task) {
  return asString(task && task.id) + '@' + asString(task && task.updatedAt)
}

/**
 * v0.4.0：巡检并自愈失联的 `doing` 任务（进程重启掉线 / worker 异常退出未发 `subagent/end`）。
 *
 * 恢复策略（用户拍板口径）：
 *  - **顶层任务**（`parentTaskId` 为空且 `needsUser !== true`）：自动回退 `todo` 重新排队接单（保留原 `note` / `result` / `dependsOn`），
 *    `lastError` 写明失联重排原因；
 *  - **内部切片子卡**（`autoDispatch === LEAD_AUTO_MARK` 且 `parentTaskId` 非空）：保持 `doing`，标 `workerRunState = 'failed'`
 *    并写 `lastError`；若所属组长会话在线且 `idle`，合并发送一条「异常恢复」提醒交组长续做或归档。
 *  - **v0.5.2 卡住提醒**：`doing` + `autoDispatch === LEAD_AUTO_MARK` + `workerRunState` 已经是
 *    `'ended'` / `'failed'`（worker 结束事件处理过、但卡片因非 completed / 合入冲突 / 认领失败停在 doing）
 *    + 超过 `ORPHAN_GRACE_MS` 没再更新 → 组长 `idle` 时发一条**一次性**提醒（卡 id / 卡在哪一步 /
 *    lastError 摘要 / 处理提示）。**绝不自动改状态**（收尾与合入必须由组长判断），用 rt 上的内存 Set 去重。
 */
export async function reconcileOrphanedDoingTasks(rt, options = {}) {
  const outcome = { requeued: 0, markedFailed: 0, reminded: 0, ids: [] }
  if (!rt || !rt.state || !Array.isArray(rt.state.tasks)) return outcome
  const startup = options.startup === true
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const graceMs = Number.isFinite(Number(options.graceMs)) ? Number(options.graceMs) : ORPHAN_GRACE_MS
  const agents = serviceOf(rt.ctx, 'agents')
  const subagents = serviceOf(rt.ctx, 'subagents')
  if (!startup && !agents && !subagents) return outcome

  const descendantCache = new Map()
  const loadDescendants = async (parentId) => {
    if (!parentId || !subagents || typeof subagents.listDescendants !== 'function') return null
    if (descendantCache.has(parentId)) return descendantCache.get(parentId)
    try {
      const rows = await subagents.listDescendants(parentId)
      const list = Array.isArray(rows) ? rows : []
      descendantCache.set(parentId, list)
      return list
    } catch {
      descendantCache.set(parentId, null)
      return null
    }
  }

  const stamp = iso(now)
  const leadAlerts = new Map()
  // v0.5.2：worker 已结束但卡片仍在 doing 的自动卡（只提醒，不改状态）。
  const stuckAlerts = new Map()
  let changed = false

  for (const task of rt.state.tasks) {
    if (!task || task.status !== 'doing' || task.needsUser === true) continue
    const lastMs = Date.parse(asString(task.updatedAt) || asString(task.startedAt) || asString(task.createdAt))
    const ageMs = Number.isFinite(lastMs) ? now - lastMs : 0
    let orphaned = false

    if (task.workerRunState === 'running') {
      if (startup) {
        orphaned = true
      } else if (ageMs >= graceMs) {
        const workerId = asString(task.workerSessionId).trim()
        const parentId = asString(task.dispatchedSessionId || task.sessionId).trim()
        const liveWorker = workerId !== '' ? liveAgentOf(agents, workerId) : undefined
        if (liveWorker) {
          if (liveWorker.status !== 'running') orphaned = true
        } else if (subagents && typeof subagents.listDescendants === 'function') {
          if (parentId !== '') {
            const rows = await loadDescendants(parentId)
            if (Array.isArray(rows)) {
              const hit =
                workerId !== ''
                  ? rows.find((r) => r && asString(r.id).trim() === workerId)
                  : asString(task.assignee) !== ''
                    ? rows.find((r) => r && asString(r.name).trim() === asString(task.assignee).trim())
                    : null
              const childAgent = hit && asString(hit.id).trim() !== '' ? liveAgentOf(agents, asString(hit.id).trim()) : undefined
              if (!hit || (agents && typeof agents.get === 'function' && (!childAgent || childAgent.status !== 'running'))) {
                orphaned = true
              }
            }
          } else if (workerId !== '' && agents && typeof agents.get === 'function') {
            orphaned = true
          }
        } else if (task.autoDispatch === DIRECT_WORKER_AUTO_MARK && workerId !== '' && agents && typeof agents.get === 'function') {
          orphaned = true
        }
      }
    } else if (
      startup &&
      task.workerRunState === null &&
      asString(task.parentTaskId) === '' &&
      ageMs > LEAD_IN_FLIGHT_TTL_MS &&
      !taskHasActiveSubtasks(rt.state, task.id)
    ) {
      orphaned = true
    }

    if (!orphaned) {
      if (
        task.autoDispatch === LEAD_AUTO_MARK &&
        (task.workerRunState === 'ended' || task.workerRunState === 'failed') &&
        ageMs >= graceMs
      ) {
        const archivedSet = archivedSessionIdSet(rt)
        const leadId = resolveLeadIdForIdleTask(rt, normalizeConfig(rt.state.config), agents, archivedSet, task)
        if (leadId !== '') {
          const list = stuckAlerts.get(leadId) || []
          list.push(task)
          stuckAlerts.set(leadId, list)
        }
      }
      continue
    }
    changed = true
    outcome.ids.push(task.id)

    const isDirectWorker = task.autoDispatch === DIRECT_WORKER_AUTO_MARK
    const isSubtask = task.autoDispatch === LEAD_AUTO_MARK && asString(task.parentTaskId) !== ''
    if (isDirectWorker) {
      task.workerRunState = 'failed'
      task.lastError = '直连执行会话已失联（宿主重启或异常退出），等待外部调用方处理或归档'
      task.updatedAt = stamp
      outcome.markedFailed += 1
    } else if (isSubtask) {
      task.workerRunState = 'failed'
      task.lastError = '执行会话已失联（宿主重启或异常退出），等待组长续做或归档'
      task.updatedAt = stamp
      outcome.markedFailed += 1
      const archivedSet = archivedSessionIdSet(rt)
      const leadId = resolveLeadIdForIdleTask(rt, normalizeConfig(rt.state.config), agents, archivedSet, task)
      if (leadId !== '') {
        const list = leadAlerts.get(leadId) || []
        list.push(task)
        leadAlerts.set(leadId, list)
      }
    } else {
      cleanupTaskWorktree(task)
      task.status = 'todo'
      task.startedAt = null
      task.finishedAt = null
      task.notifiedAt = null
      task.notificationCount = 0
      task.assignee = ''
      task.workerSessionId = null
      task.workerRunState = null
      task.dispatchedSessionId = null
      task.dispatchedSessionTitle = ''
      task.autoDispatch = null
      task.lastError = '上次执行会话已失联（宿主重启或异常退出），已自动回退待开始重新接单'
      task.updatedAt = stamp
      outcome.requeued += 1
    }
  }

  if (changed) {
    commitBoard(rt.state, rt.filePath)
    notifyTaskWaiters(rt)
    console.warn(
      '[taskboard] 失联 doing 任务自愈：回退待开始 ' +
        outcome.requeued +
        ' 条，切片标 failed ' +
        outcome.markedFailed +
        ' 条（' +
        outcome.ids.join(', ') +
        '）',
    )
  }

  if (!startup && leadAlerts.size > 0 && agents) {
    const archived = archivedSessionIdSet(rt)
    for (const [leadId, failedSlices] of leadAlerts.entries()) {
      if (archived.has(leadId)) continue
      const leadAgent = liveAgentOf(agents, leadId)
      if (!leadAgent || leadAgent.status !== 'idle') continue
      const lines = ['【任务看板 · 异常恢复】检测到以下并行子卡的执行会话已失联中断（已标为 failed）：']
      for (const item of failedSlices) {
        lines.push('- ' + item.id + '（父任务：' + item.parentTaskId + '）' + item.title)
      }
      lines.push('请检查工作区现有改动后决定：需续做的在新 worker prompt 行首写「任务 id：<子卡id>」复用接管，不再需要的用 taskboard_update 置 archived。')
      try {
        leadAgent.followup(createBoardUserMessage(lines.join('\n')))
        const sessions = serviceOf(rt.ctx, 'sessions')
        if (sessions && typeof sessions.flush === 'function') await sessions.flush(leadAgent.session)
      } catch (error) {
        console.warn('[taskboard] 发送失联子卡恢复提醒失败：' + describeError(error))
      }
    }
  }

  // v0.5.2：worker 已经结束、卡片却还停在 doing（非 completed / 合入冲突 / 认领失败）时，
  // 组长 idle 就发一条一次性提醒——绝不自动改状态，只把「卡在哪一步 + 原因 + 怎么收尾」说清楚。
  if (!startup && stuckAlerts.size > 0 && agents) {
    const archived = archivedSessionIdSet(rt)
    const reminded = stuckAlertedSet(rt)
    for (const [leadId, stuckTasks] of stuckAlerts.entries()) {
      if (archived.has(leadId)) continue
      const leadAgent = liveAgentOf(agents, leadId)
      if (!leadAgent || leadAgent.status !== 'idle') continue
      const pending = stuckTasks.filter((task) => !reminded.has(stuckAlertKey(task)))
      if (pending.length === 0) continue
      const lines = [
        '【任务看板 · 卡住提醒】以下自动卡的任务已经结束，但看板还停在「进行中」（宿主不会自动改状态）：',
      ]
      for (const item of pending) {
        const step =
          (asString(item.parentTaskId) === '' ? '顶层任务' : '切片 · 父任务 ' + item.parentTaskId) +
          ' · worker 已结束（' +
          asString(item.workerRunState) +
          '）'
        const reason = trimmed(item.lastError, 200)
        lines.push('- ' + item.id + '（' + step + '）' + item.title + (reason === '' ? '' : ' · ' + reason))
        if (asString(item.worktreePath) !== '') {
          lines.push('  隔离工作树还没合入：' + item.worktreePath + '（先 taskboard_merge_worktree 处理冲突 / 合入）')
        }
      }
      lines.push(
        '请核对后收尾：直接 taskboard_update {id, status:"done", result:"…"}；若挂有隔离工作树，先 taskboard_merge_worktree 合入（或传 discardOnly:true 回收）。宿主不会自动改状态。',
      )
      try {
        leadAgent.followup(createBoardUserMessage(lines.join('\n')))
        const sessions = serviceOf(rt.ctx, 'sessions')
        if (sessions && typeof sessions.flush === 'function') await sessions.flush(leadAgent.session)
        const alertedAt = stuckAlertedAtMap(rt)
        for (const item of pending) {
          const key = stuckAlertKey(item)
          reminded.add(key)
          alertedAt.set(key, now)
          outcome.reminded += 1
        }
        console.warn(
          '[taskboard] 已提醒组长处理卡住的自动卡：' + pending.map((item) => item.id).join('、'),
        )
      } catch (error) {
        console.warn('[taskboard] 发送卡住自动卡提醒失败：' + describeError(error))
      }
    }
  }

  return outcome
}

function staleCardCheckStore(rt) {
  if (!(rt.staleCardChecks instanceof Map)) rt.staleCardChecks = new Map()
  return rt.staleCardChecks
}

function countDoneSubtasks(state, parentId) {
  const id = normalizeParentTaskId(parentId)
  if (!id || !state || !Array.isArray(state.tasks)) return 0
  let count = 0
  for (const item of state.tasks) {
    if (item && item.status === 'done' && normalizeParentTaskId(item.parentTaskId) === id) count += 1
  }
  return count
}

function formatIdleCardLine(task, ageMs, state) {
  const mins = Math.max(1, Math.floor(ageMs / 60000))
  const wsName = task.cwd ? basename(task.cwd) : ''
  const doneSubs = state ? countDoneSubtasks(state, task.id) : 0
  const workerLabel =
    doneSubs > 0
      ? '名下 ' + doneSubs + ' 张子卡已全部完成但父卡未收尾'
      : task.workerRunState === 'ended'
        ? 'worker 已结束'
        : task.workerRunState === 'failed'
          ? 'worker 异常结束'
          : task.workerRunState === 'running'
            ? 'worker 未在线'
            : '未挂在跑 worker'
  const metaParts = [
    wsName ? '工作区：' + wsName : '',
    asString(task.parentTaskId) !== '' ? '子卡 · 父任务 ' + task.parentTaskId : '',
    workerLabel,
    '已静置约 ' + mins + ' 分钟',
  ].filter(Boolean)
  const lines = ['- ' + task.id + '「' + task.title + '」（' + metaParts.join(' · ') + '）']
  if (asString(task.lastError) !== '') {
    lines.push('  最近异常：' + trimmed(task.lastError, 180))
  }
  if (asString(task.worktreePath) !== '') {
    lines.push('  隔离工作树尚未合入：' + task.worktreePath + '（需合入或回收请调 taskboard_merge_worktree）')
  }
  return lines.join('\n')
}

/** v0.11.2：按工作区 key → 归一化 cwd → 任务记录会话 → 在线派单根会话逐级解析有效组长 id（跳过已归档）。 */
function resolveLeadIdForIdleTask(rt, config, agents, archived, task) {
  const wantCwd = task && task.cwd ? normalizePathForCompare(task.cwd) : ''
  if (wantCwd !== '') {
    const wsKey = workspaceKeyForCwd(rt.ctx, task.cwd)
    const direct = wsKey !== '' ? selectWorkspaceLead(config, wsKey) : null
    if (direct && !archived.has(direct.sessionId)) return direct.sessionId
    const leads = isPlainObject(config && config.workspaceLeads) ? config.workspaceLeads : {}
    for (const entry of Object.values(leads)) {
      if (!isPlainObject(entry) || typeof entry.sessionId !== 'string' || entry.sessionId === '') continue
      if (archived.has(entry.sessionId)) continue
      if (typeof entry.cwd === 'string' && normalizePathForCompare(entry.cwd) === wantCwd) {
        return entry.sessionId
      }
    }
    const liveRoots = listRootAgents(agents)
    if (liveRoots.length > 0) {
      try {
        for (const rootAgent of liveRoots) {
          const sid = agentSessionId(rootAgent)
          if (!sid || archived.has(sid)) continue
          const header = rootAgent && rootAgent.session ? rootAgent.session.header : null
          const agCwd = header && typeof header.cwd === 'string' ? normalizePathForCompare(header.cwd) : ''
          if (agCwd !== wantCwd) continue
          const preset = header && typeof header.agentPreset === 'string' ? header.agentPreset : ''
          if (preset === DISPATCH_PRESET_ID) return sid
        }
      } catch {
        /* best-effort */
      }
    }
  }
  const fallback = asString(task && (task.dispatchedSessionId || task.sessionId)).trim()
  if (fallback !== '' && !archived.has(fallback)) return fallback
  return ''
}

function isWorktreeConflictTask(task) {
  if (!task || asString(task.worktreePath).trim() === '') return false
  return /冲突|conflict|合入失败/i.test(asString(task.lastError))
}

/** v0.12.2：自动三方合入冲突/异常发生瞬间，立即唤醒当前在线且空闲的工作区组长处理（不干扰忙碌组长）。 */
export async function notifyLeadOfWorktreeConflict(rt, task, summary, now = Date.now()) {
  try {
    if (!rt || !task || task.status !== 'doing') return false
    const agents = serviceOf(rt.ctx, 'agents')
    if (!agents) return false
    const archived = archivedSessionIdSet(rt)
    const config = normalizeConfig(rt.state.config)
    const leadId = resolveLeadIdForIdleTask(rt, config, agents, archived, task)
    if (leadId === '' || archived.has(leadId)) return false
    const leadAgent = liveAgentOf(agents, leadId)
    if (!leadAgent || leadAgent.status !== 'idle') return false
    const branchLabel = asString(task.worktreeBranch).trim() || asString(task.worktreePath).trim()
    const msg = [
      '【任务看板 · 合入冲突待处理】任务 ' + task.id + '「' + task.title + '」的 Worker 已完成，但自动合入隔离工作树时发生冲突，需要你立即介入处理：',
      '- 工作树：' + branchLabel + '（' + asString(task.worktreePath).trim() + '）',
      '- 详情：' + trimmed(summary, 320),
      '请核对冲突文件并收尾：处理完主工作区冲突后调 taskboard_merge_worktree {id:"' +
        task.id +
        '"} 完成合入与清理（或传 discardOnly:true 丢弃），最后用 taskboard_update 置 done。若需用户取舍，直接在看板提问。',
    ].join('\n')
    leadAgent.followup(createBoardUserMessage(msg))
    const sessions = serviceOf(rt.ctx, 'sessions')
    if (sessions && typeof sessions.flush === 'function') await sessions.flush(leadAgent.session)
    const key = stuckAlertKey(task)
    stuckAlertedSet(rt).add(key)
    stuckAlertedAtMap(rt).set(key, now)
    staleCardCheckStore(rt).set(task.id, {
      alertedAt: now,
      count: 1,
      updatedAt: asString(task.updatedAt),
    })
    console.warn('[taskboard] 合入冲突已立即通知工作区组长：' + task.id + ' → ' + leadId)
    return true
  } catch (error) {
    console.warn('[taskboard] 通知组长处理合入冲突失败：' + describeError(error))
    return false
  }
}

/**
 * v0.8.2 / v0.11.2 / v0.12.2：闲置「进行中」卡片自动巡检（Watchdog）。
 * 检查所有 `status === 'doing'`、`needsUser !== true`、无在途子卡（`todo`/`doing`）、且没有任何在跑/重试中 Worker 的卡片；
 * 普通闲置卡最多自动提醒 1 次（省 Token）；合入冲突卡最多阶梯提醒 2 次（间隔 30 分钟），仍未解则自动置 needsUser 升级提醒用户。
 */
export async function inspectIdleDoingCards(rt, options = {}) {
  const outcome = { checked: 0, idle: 0, nudged: 0, escalated: 0, leadsNotified: 0, taskIds: [], skippedBusyLeads: 0, offlineLeads: 0 }
  if (!rt || !rt.state || !Array.isArray(rt.state.tasks)) return outcome

  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const force = options.force === true
  const filterCwd = typeof options.cwd === 'string' && options.cwd.trim() !== '' ? normalizePathForCompare(options.cwd) : ''
  const config = normalizeConfig(rt.state.config)
  const minutes = config.staleCheckMinutes
  if (!force && minutes <= 0) return outcome

  const staleMs = Math.max(1, minutes || DEFAULT_STALE_CHECK_MINUTES) * 60 * 1000
  const agents = serviceOf(rt.ctx, 'agents')
  if (!agents) return outcome
  const subagents = serviceOf(rt.ctx, 'subagents')
  const retrying = retryingSessionStore(rt)
  const checks = staleCardCheckStore(rt)
  const archived = archivedSessionIdSet(rt)

  // 清理已经离开 doing 或被删除的冷却记录，防止 Map 随运行时间膨胀。
  const doingTasks = rt.state.tasks.filter((t) => t && t.status === 'doing')
  const doingIds = new Set(doingTasks.map((t) => t.id))
  for (const id of Array.from(checks.keys())) {
    if (!doingIds.has(id)) checks.delete(id)
  }

  // 记录已明确绑定到某张 doing 卡片的 workerSessionId，避免检查「未绑定卡片」时被其他卡片的在跑 Worker 遮蔽。
  const boundWorkerOwner = new Map()
  for (const t of doingTasks) {
    const wid = asString(t.workerSessionId).trim()
    if (wid !== '') boundWorkerOwner.set(wid, t.id)
  }

  const descendantCache = new Map()
  const loadDescendants = async (parentId) => {
    if (descendantCache.has(parentId)) return descendantCache.get(parentId)
    try {
      const rows = await subagents.listDescendants(parentId)
      const list = Array.isArray(rows) ? rows : []
      descendantCache.set(parentId, list)
      return list
    } catch {
      descendantCache.set(parentId, null)
      return null
    }
  }

  const groups = new Map()
  const stuckReminded = stuckAlertedSet(rt)
  const stuckRemindedAt = stuckAlertedAtMap(rt)
  for (const task of rt.state.tasks) {
    if (!task || task.status !== 'doing' || task.needsUser === true) continue
    // 直连纯 Worker（MCP）任务绕过工作区组长，绝不唤醒 DSH 组长白耗 Token。
    if (task.autoDispatch === DIRECT_WORKER_AUTO_MARK) continue
    if (filterCwd !== '' && task.cwd && normalizePathForCompare(task.cwd) !== filterCwd) continue
    outcome.checked += 1

    // v0.11.2：仅在名下仍有 todo/doing 在途子卡时跳过；子卡全 done 但父卡未移卡属于典型异常，必须检出！
    if (taskHasInFlightSubtasks(rt.state, task.id)) continue

    // 解析所属工作区组长（支持工作区 key / 归一化 cwd / 在线派单根会话多级兜底）。
    const leadId = resolveLeadIdForIdleTask(rt, config, agents, archived, task)

    // 有在跑或正在 llm/retry 重试的 Worker → 正常运行中，直接跳过。
    const workerId = asString(task.workerSessionId).trim()
    if (workerId !== '') {
      if (retrying.has(workerId)) continue
      const liveWorker = liveAgentOf(agents, workerId)
      if (liveWorker && liveWorker.status === 'running') continue
    }
    if (subagents && typeof subagents.listDescendants === 'function') {
      const parentId = asString(leadId || task.dispatchedSessionId || task.sessionId).trim()
      if (parentId !== '') {
        const rows = await loadDescendants(parentId)
        if (Array.isArray(rows)) {
          if (workerId !== '') {
            const hit = rows.find((r) => r && asString(r.id).trim() === workerId)
            const childAgent = hit && asString(hit.id).trim() !== '' ? liveAgentOf(agents, asString(hit.id).trim()) : undefined
            if (childAgent && childAgent.status === 'running') continue
          } else {
            // 卡片尚未绑定 workerSessionId 时，只把「未归属其他卡片」的在跑子 Agent 视作可能在执行本卡。
            const anyUnownedRunning = rows.some((r) => {
              const cid = r && asString(r.id).trim()
              if (!cid) return false
              const owner = boundWorkerOwner.get(cid)
              if (owner && owner !== task.id) return false
              if (retrying.has(cid)) return true
              const childAgent = liveAgentOf(agents, cid)
              return Boolean(childAgent && childAgent.status === 'running')
            })
            if (anyUnownedRunning) continue
          }
        }
      }
    }

    const lastMs = Date.parse(asString(task.updatedAt) || asString(task.startedAt) || asString(task.createdAt))
    const ageMs = Number.isFinite(lastMs) ? Math.max(0, now - lastMs) : staleMs
    if (!force && ageMs < staleMs) continue

    outcome.idle += 1

    // 与 reconcileOrphanedDoingTasks 的 30 秒卡住提醒去重：仅在刚提醒过未满冷却周期时跳过；
    // 冲突卡支持阶梯跟进（最多 2 次，间隔 30 分钟），2 次后仍未解决自动置 needsUser 升级给用户拍板。
    const isConflict = isWorktreeConflictTask(task)
    const renudgeIntervalMs = isConflict ? CONFLICT_RENUDGE_INTERVAL_MS : staleMs
    const maxNudges = isConflict ? MAX_CONFLICT_NUDGES_PER_VERSION : MAX_STALE_NUDGES_PER_VERSION
    const stuckKey = stuckAlertKey(task)
    if (!force && stuckReminded.has(stuckKey)) {
      const remindedAt = stuckRemindedAt.get(stuckKey)
      if (Number.isFinite(remindedAt) && now - remindedAt < renudgeIntervalMs) continue
    }

    const prev = checks.get(task.id)
    const sameVersion = Boolean(prev && prev.updatedAt === asString(task.updatedAt))
    if (!force && sameVersion) {
      if (prev.count >= maxNudges) {
        if (isConflict && now - prev.alertedAt >= CONFLICT_RENUDGE_INTERVAL_MS) {
          try {
            const branchLabel = asString(task.worktreeBranch).trim() || asString(task.worktreePath).trim()
            applyTaskUpdate(
              rt.state,
              task.id,
              {
                needsUser: true,
                question:
                  '该任务自动合入隔离工作树（' +
                  branchLabel +
                  '）发生冲突，已多次提醒组长但仍未处理，请拍板如何收尾：\n' +
                  trimmed(task.lastError, 260),
                questionOptions: ['让组长继续处理冲突', '保留主仓并丢弃工作树', '我已手工处理完成，重跑合入'],
              },
              now,
            )
            checks.delete(task.id)
            commitBoard(rt.state, rt.filePath)
            outcome.escalated += 1
            outcome.taskIds.push(task.id)
            console.warn('[taskboard] 合入冲突多次未解，已自动升级为待你处理：' + task.id)
          } catch (escErr) {
            console.warn('[taskboard] 升级冲突卡片失败：' + describeError(escErr))
          }
        }
        continue
      }
      if (now - prev.alertedAt < renudgeIntervalMs) continue
    }

    const groupKey = leadId !== '' ? 'lead:' + leadId : task.cwd ? 'cwd:' + normalizePathForCompare(task.cwd) : ''
    if (groupKey === '') {
      outcome.offlineLeads += 1
      continue
    }

    let group = groups.get(groupKey)
    if (!group) {
      group = { leadId, cwd: asString(task.cwd).trim(), items: [] }
      groups.set(groupKey, group)
    }
    group.items.push({ task, ageMs })
  }

  if (groups.size === 0) return outcome

  const sessions = serviceOf(rt.ctx, 'sessions')
  for (const group of groups.values()) {
    let leadAgent = group.leadId !== '' && !archived.has(group.leadId) ? liveAgentOf(agents, group.leadId) : undefined
    // 自动巡检绝不冷启动离线组长（省 Token）；仅手动点击「立即巡检」时才尝试唤醒离线组长。
    if (!leadAgent && force && group.cwd !== '') {
      try {
        const ensured = await ensureWorkspaceLead(rt, group.cwd)
        if (ensured && ensured.sessionId) {
          leadAgent = liveAgentOf(agents, ensured.sessionId)
        }
      } catch {
        /* 无法唤醒组长时本轮跳过 */
      }
    }
    if (!leadAgent) {
      outcome.offlineLeads += 1
      continue
    }
    if (leadAgent.status !== 'idle') {
      outcome.skippedBusyLeads += 1
      continue
    }

    const header = force
      ? '【任务看板 · 闲置卡片巡检】检测到以下「进行中」卡片当前没有在跑的 worker，请核查实际进展并更新看板状态：'
      : '【任务看板 · 闲置卡片巡检】以下「进行中」卡片已超过 ' +
        String(minutes) +
        ' 分钟没有在跑的 worker 或状态更新，请核查实际进展并更新看板状态：'
    const lines = [header]
    for (const item of group.items) {
      lines.push(formatIdleCardLine(item.task, item.ageMs, rt.state))
    }
    lines.push(
      '请逐条检查并处理（宿主不会替你改状态）：\n' +
        '1. 已完成但忘记移卡的：核验无误后直接 taskboard_update {id, status:"done", result:"一句话人话结论…"}（若有隔离工作树先 taskboard_merge_worktree 合入或清理）；\n' +
        '2. 实际未完成需继续执行的：继续派 worker 或打回 todo；\n' +
        '3. 需要用户决策确认的：用 taskboard_update {id, needsUser:true, question:"…"} 提问；\n' +
        '4. 已废弃或重复的：用 taskboard_update {id, status:"archived"} 归档。',
    )

    try {
      leadAgent.followup(createBoardUserMessage(lines.join('\n')))
      if (sessions && typeof sessions.flush === 'function') await sessions.flush(leadAgent.session)
      for (const item of group.items) {
        const prev = checks.get(item.task.id)
        const sameVersion = Boolean(prev && prev.updatedAt === asString(item.task.updatedAt))
        checks.set(item.task.id, {
          alertedAt: now,
          count: sameVersion ? prev.count + 1 : 1,
          updatedAt: asString(item.task.updatedAt),
        })
        outcome.nudged += 1
        outcome.taskIds.push(item.task.id)
      }
      outcome.leadsNotified += 1
      console.warn(
        '[taskboard] 闲置卡片巡检已提醒组长核查：' + group.items.map((item) => item.task.id).join('、'),
      )
    } catch (error) {
      console.warn('[taskboard] 发送闲置卡片巡检提醒失败：' + describeError(error))
    }
  }

  return outcome
}

function longRunningCheckStore(rt) {
  if (!(rt.longRunningChecks instanceof Map)) rt.longRunningChecks = new Map()
  return rt.longRunningChecks
}

function sessionLastActivityStore(rt) {
  if (!(rt.sessionLastActivity instanceof Map)) rt.sessionLastActivity = new Map()
  return rt.sessionLastActivity
}

function formatLongRunningLine(task, elapsedMs, stateInfo) {
  const elapsedMins = Math.max(1, Math.floor(elapsedMs / 60000))
  const wsName = task.cwd ? basename(task.cwd) : ''
  const parts = [
    wsName ? '工作区：' + wsName : '',
    asString(task.parentTaskId) !== '' ? '子卡 · 父任务 ' + task.parentTaskId : '',
    '已运行约 ' + elapsedMins + ' 分钟',
  ].filter(Boolean)
  if (stateInfo.retry) {
    parts.push('正在重试第 ' + (stateInfo.retry.retry || 1) + ' 次')
  } else if (stateInfo.idleSinceActivityMs !== null) {
    const silentMins = Math.floor(stateInfo.idleSinceActivityMs / 60000)
    parts.push(silentMins >= 1 ? '距上次活跃约 ' + silentMins + ' 分钟' : '刚刚仍有输出活动')
  } else {
    parts.push('worker 仍在运行中')
  }
  if (stateInfo.modelLabel) parts.push('模型：' + stateInfo.modelLabel)
  const lines = ['- ' + task.id + '「' + task.title + '」（' + parts.join(' · ') + '）']
  if (stateInfo.retry && stateInfo.retry.message) {
    lines.push('  最近重试原因：' + trimmed(stateInfo.retry.message, 180))
  }
  return lines.join('\n')
}

/**
 * v0.12.1：长耗时任务主动巡检。
 * 针对正在运行（或正在 llm/retry 重试）且总耗时已达到 `config.longRunningCheckMinutes`（默认 10 分钟）的 doing 卡片，
 * 通知对应工作区空闲组长主动核查进展（放行 / 纠偏 / 停止 / 切模型 / 提问）。无超时卡时零调用零 Token。
 */
export async function inspectLongRunningDoingCards(rt, options = {}) {
  const outcome = { checked: 0, overdue: 0, nudged: 0, leadsNotified: 0, taskIds: [], skippedBusyLeads: 0, offlineLeads: 0 }
  if (!rt || !rt.state || !Array.isArray(rt.state.tasks)) return outcome

  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const filterCwd = typeof options.cwd === 'string' && options.cwd.trim() !== '' ? normalizePathForCompare(options.cwd) : ''
  const allowWakeLead = options.allowWakeLead === true
  const config = normalizeConfig(rt.state.config)
  const minutes = config.longRunningCheckMinutes
  if (minutes <= 0) return outcome

  const thresholdMs = minutes * 60 * 1000
  const agents = serviceOf(rt.ctx, 'agents')
  if (!agents) return outcome
  const retrying = retryingSessionStore(rt)
  const checks = longRunningCheckStore(rt)
  const activity = sessionLastActivityStore(rt)
  const archived = archivedSessionIdSet(rt)
  const sessionModels = collectSessionModels(rt)

  // 清理已离开 doing 的记录。
  const doingIds = new Set(rt.state.tasks.filter((t) => t && t.status === 'doing').map((t) => t.id))
  for (const id of Array.from(checks.keys())) {
    if (!doingIds.has(id)) checks.delete(id)
  }

  const groups = new Map()
  for (const task of rt.state.tasks) {
    if (!task || task.status !== 'doing' || task.needsUser === true) continue
    if (task.autoDispatch === DIRECT_WORKER_AUTO_MARK) continue
    if (filterCwd !== '' && task.cwd && normalizePathForCompare(task.cwd) !== filterCwd) continue
    if (taskHasInFlightSubtasks(rt.state, task.id)) continue

    const workerId = asString(task.workerSessionId).trim()
    const retry = workerId !== '' ? retrying.get(workerId) || null : null
    const liveWorker = workerId !== '' ? liveAgentOf(agents, workerId) : undefined
    const isRunning = Boolean(liveWorker && liveWorker.status === 'running')
    // 仅处理正在运行或重试中的卡片；非在跑的闲置卡交给 inspectIdleDoingCards，避免双倍提醒。
    if (!isRunning && !retry) continue
    outcome.checked += 1

    const startKey = asString(task.startedAt) || asString(task.createdAt)
    const startMs = Date.parse(startKey)
    if (!Number.isFinite(startMs)) continue
    const elapsedMs = Math.max(0, now - startMs)
    if (elapsedMs < thresholdMs) continue
    outcome.overdue += 1

    const prev = checks.get(task.id)
    const sameRun = Boolean(prev && prev.startedAt === startKey)
    if (sameRun) {
      if (prev.count >= MAX_LONG_RUNNING_NUDGES_PER_RUN) continue
      if (now - prev.alertedAt < thresholdMs) continue
    }

    const leadId = resolveLeadIdForIdleTask(rt, config, agents, archived, task)
    const groupKey = leadId !== '' ? 'lead:' + leadId : task.cwd ? 'cwd:' + normalizePathForCompare(task.cwd) : ''
    if (groupKey === '') {
      outcome.offlineLeads += 1
      continue
    }

    const lastActMs = workerId !== '' ? activity.get(workerId) : undefined
    const idleSinceActivityMs = Number.isFinite(lastActMs) ? Math.max(0, now - lastActMs) : null
    const modelObj = (workerId !== '' && sessionModels[workerId]) || null
    const modelLabel = modelObj
      ? modelObj.provider + '/' + modelObj.model + (modelObj.reasoningEffort ? ' (' + modelObj.reasoningEffort + ')' : '')
      : ''

    let group = groups.get(groupKey)
    if (!group) {
      group = { leadId, cwd: asString(task.cwd).trim(), items: [] }
      groups.set(groupKey, group)
    }
    group.items.push({ task, startKey, elapsedMs, stateInfo: { retry, idleSinceActivityMs, modelLabel } })
  }

  if (groups.size === 0) return outcome

  const sessions = serviceOf(rt.ctx, 'sessions')
  for (const group of groups.values()) {
    let leadAgent = group.leadId !== '' && !archived.has(group.leadId) ? liveAgentOf(agents, group.leadId) : undefined
    if (!leadAgent && allowWakeLead && group.cwd !== '') {
      try {
        const ensured = await ensureWorkspaceLead(rt, group.cwd)
        if (ensured && ensured.sessionId) leadAgent = liveAgentOf(agents, ensured.sessionId)
      } catch {
        /* ignore */
      }
    }
    if (!leadAgent) {
      outcome.offlineLeads += 1
      continue
    }
    if (leadAgent.status !== 'idle') {
      outcome.skippedBusyLeads += 1
      continue
    }

    const lines = [
      '【任务看板 · 长耗时任务巡检】以下「进行中」任务已运行超过 ' + String(minutes) + ' 分钟，请主动核查当前进展：',
    ]
    for (const item of group.items) {
      lines.push(formatLongRunningLine(item.task, item.elapsedMs, item.stateInfo))
    }
    lines.push(
      '请查看对应 worker 实际状态与产出后决定（宿主不会强杀任务）：\n' +
        '1. 正常在推进大活：无需改动，简短告知用户当前仍在执行即可；\n' +
        '2. 方向跑偏或拖沓：用 send_message 提醒 worker 收敛或纠偏；\n' +
        '3. 卡死或重试死循环：中止该 worker、切换模型重跑，或用 taskboard_update {id, needsUser:true, question:"…"} 交用户拍板。',
    )

    try {
      leadAgent.followup(createBoardUserMessage(lines.join('\n')))
      if (sessions && typeof sessions.flush === 'function') await sessions.flush(leadAgent.session)
      for (const item of group.items) {
        const prev = checks.get(item.task.id)
        const sameRun = Boolean(prev && prev.startedAt === item.startKey)
        checks.set(item.task.id, {
          alertedAt: now,
          count: sameRun ? prev.count + 1 : 1,
          startedAt: item.startKey,
        })
        outcome.nudged += 1
        outcome.taskIds.push(item.task.id)
      }
      outcome.leadsNotified += 1
      console.warn(
        '[taskboard] 长耗时任务巡检已提醒组长核查：' + group.items.map((item) => item.task.id).join('、'),
      )
    } catch (error) {
      console.warn('[taskboard] 发送长耗时任务巡检提醒失败：' + describeError(error))
    }
  }

  return outcome
}

/**
 * 轮询派单入口。每次 tick 末尾都会尝试 flush 一次完成回执（§1.6）：
 * 回执投递不占用派发名额（未绑定主会话 / 主会话忙或离线时是 no-op）。
 */
export async function tick(rt, options = {}) {
  const result = await runTick(rt, options)
  try {
    await flushReceipts(rt)
  } catch (error) {
    console.warn('[taskboard] 完成回执 flush 失败：' + describeError(error))
  }
  return result
}

async function runTick(rt, options = {}) {
  reloadBoardIfStale(rt)
  const now = Date.now()
  rt.poll.lastRunAt = iso(now)
  // 归档清理（§1.2）必须在 pollEnabled 判断之前：暂停派发时归档仍要按时删除。
  pruneArchivedBoard(rt, now)
  if (!options.taskId) {
    try {
      await reconcileOrphanedDoingTasks(rt, { startup: false, now })
    } catch (error) {
      console.warn('[taskboard] 失联任务巡检失败：' + describeError(error))
    }
  }
  const config = normalizeConfig(rt.state.config)
  if (!config.pollEnabled && !options.taskId) {
    rt.poll.lastSkipReason = 'poll-disabled'
    return { dispatched: false, reason: 'poll-disabled' }
  }
  if (!options.taskId) {
    try {
      await processDueSchedules(rt, now)
    } catch (error) {
      console.warn('[taskboard] 定时 SOP 巡检失败：' + describeError(error))
    }
    try {
      await inspectIdleDoingCards(rt, { now })
    } catch (error) {
      console.warn('[taskboard] 闲置卡片巡检失败：' + describeError(error))
    }
    try {
      await inspectLongRunningDoingCards(rt, { now })
    } catch (error) {
      console.warn('[taskboard] 长耗时任务巡检失败：' + describeError(error))
    }
  }
  let candidates = []
  if (options.taskId) {
    const single = findTask(rt.state, options.taskId)
    if (single.status !== 'todo') throw new BoardError('conflict', '只有待开始的任务可以立即派发（当前状态：' + single.status + '）')
    // §1.9：flagged 任务不派发（等用户回答）；显式「立即派发」也不越过这条规则。
    if (single.needsUser === true) {
      throw new BoardError('conflict', '任务正在等待用户回复（needsUser），回答后才能继续派发')
    }
    const blockingDeps = unresolvedDependencies(rt.state, single)
    if (blockingDeps.length > 0) {
      throw new BoardError(
        'conflict',
        '前置任务尚未完成（' + blockingDeps.join(', ') + '），请先完成前置任务或移除依赖后再派发',
      )
    }
    candidates = [single]
  } else {
    candidates = selectDispatchCandidates(rt.state, now)
    if (candidates.length === 0) {
      rt.poll.lastSkipReason = null
      return { dispatched: false, reason: 'no-candidate' }
    }
  }
  const agents = serviceOf(rt.ctx, 'agents')

  // 默认：按任务工作区投给该工作区的常驻组长（§1.5）。绝不每任务新建会话。
  if (config.dispatchMode === 'workspace-lead') {
    const picked = await pickWorkspaceLeadTarget(rt, candidates, config, agents, options, now)
    if (!picked) return { dispatched: false, reason: rt.poll.lastSkipReason || 'lead-unavailable' }
    return deliverBoardTask(rt, picked.task, picked.agent, now)
  }

  // 兼容模式（new / creator / auto，§1.7）：沿用旧路由。
  const presetOf = (agent) => sessionPresetOfContext(rt.ctx, agent)

  // 逐条试：某个任务的目标会话正忙时跳过它，继续看下一条，避免「一个忙会话挡住整列任务」。
  let task = null
  let resolved = { agent: null, reason: null }
  const mode = config.dispatchMode
  for (const candidate of candidates) {
    // 默认「派发到新对话」：在任务工作区新建一个派单模式会话，任务不会被塞进别人的对话里。
    if (mode === 'new') {
      const freshAgent = await createDispatchSession(rt, candidate)
      if (freshAgent) {
        task = candidate
        resolved = { agent: freshAgent, reason: 'new-session' }
        break
      }
      // 新建失败（没有 sessionController / 解析不到工作区 / 预设不可用）→ 退回自动挑会话
    }
    // 创建它的对话没 live agent（历史会话）→ 先试着唤醒它，任务回到用户当时的那个对话。
    if (mode !== 'auto' && candidate.sessionId) {
      const liveCreator = agents && typeof agents.get === 'function' ? agents.get(candidate.sessionId) : undefined
      if (!liveCreator) await reviveSessionAgent(rt, candidate.sessionId)
    }
    const attempt = resolveTargetAgent(agents, candidate, presetOf, {
      force: options.force === true,
      ignoreCreator: mode === 'auto',
    })
    if (!attempt.agent) {
      rt.poll.lastSkipReason = attempt.reason
      const text = skipText(attempt.reason)
      if (text !== '' && candidate.lastError !== text) {
        candidate.lastError = text
        candidate.updatedAt = iso(now)
        commitBoard(rt.state, rt.filePath)
      }
      continue
    }
    if (!options.force && attempt.agent.status !== 'idle') {
      rt.poll.lastSkipReason = 'agent-busy'
      continue
    }
    task = candidate
    resolved = attempt
    break
  }
  if (!task) return { dispatched: false, reason: rt.poll.lastSkipReason || 'no-live-agent' }
  return deliverBoardTask(rt, task, resolved.agent, now)
}

/**
 * 投递一条任务给目标 Agent（旧模式 / 工作区组长共用）：
 * followup + sessions.flush 成功后置 doing、记通知与 dispatchedSession*、清 lastError。
 */
async function deliverBoardTask(rt, task, agent, now) {
  const taskId = task.id
  const sessionId = agentSessionId(agent)
  // 创建时没能解析出工作区（会话还没 live）→ 投递前从目标会话补一次，派发文本就能带上工作目录。
  if (!task.cwd) {
    const cwd = sessionCwd(agent)
    if (cwd) task.cwd = cwd
  }
  const resolvedCwd = task.cwd
  const matchingSops = listMatchingSops(rt.state, resolvedCwd)
  const message = createBoardUserMessage(buildDispatchText(task, now, { sops: matchingSops }))
  try {
    agent.followup(message)
    // 关键：等 inbox splice 落盘再记账，否则重启会丢消息但 notificationCount 已 +1。
    // 官方 dsh-schedule 的投递路径同样在 followup 之后 await sessions.flush。
    try {
      const sessions = serviceOf(rt.ctx, 'sessions')
      if (sessions && typeof sessions.flush === 'function') await sessions.flush(agent.session)
    } catch (flushError) {
      console.warn('[taskboard] 会话 flush 失败（消息已入队）：' + describeError(flushError))
    }
  } catch (error) {
    const current = taskById(rt.state, taskId) || task
    rt.poll.lastSkipReason = 'followup-failed'
    current.lastError = skipText('followup-failed') + '：' + describeError(error)
    current.updatedAt = iso(now)
    commitBoard(rt.state, rt.filePath)
    console.warn('[taskboard] 派发失败：' + describeError(error))
    return { dispatched: false, reason: 'followup-failed', error: describeError(error) }
  }
  const target = taskById(rt.state, taskId) || task
  if (!target.cwd && resolvedCwd) target.cwd = resolvedCwd
  target.notifiedAt = iso(now)
  target.notificationCount = (Number(target.notificationCount) || 0) + 1
  target.updatedAt = iso(now)
  target.lastError = ''
  // 投递成功即视为「进行中」：看板立刻反映已派发，不再依赖主 Agent 记得调 taskboard_update
  // （它照样可以再调一次 doing，迁移 doing→doing 合法）。
  if (target.status === 'todo') {
    target.status = 'doing'
    if (!target.startedAt) target.startedAt = iso(now)
  }
  rt.poll.lastDispatchAt = iso(now)
  rt.poll.lastDispatchSessionId = sessionId
  rt.poll.lastDispatchSessionTitle = sessionTitle(agent)
  target.dispatchedSessionId = sessionId
  target.dispatchedSessionTitle = sessionTitle(agent) || ''
  rt.poll.lastDispatchTaskId = target.id
  rt.poll.lastSkipReason = null
  commitBoard(rt.state, rt.filePath)
  // v0.5.10：组长先 send_message 复用 worker 对话、轮询投递随后才到卡片 → 投递完顺手补绑。
  applyLeadSendIntentToTask(rt, target, { agent }, now)
  return { dispatched: true, sessionId, task: { ...target } }
}

/** 「用户回复」followup 文本（§1.9）：任务仍在原状态，要求组长接着处理。 */
export function buildAnswerText(task, answer) {
  return (
    '【任务看板 · 用户回复】' +
    task.id +
    ' ' +
    task.title +
    '\n用户回答：' +
    answer +
    '\n请继续处理该任务（任务仍在原状态）。'
  )
}

/**
 * RPC `answer-task`（§1.9）：用户回答「待你处理」的问题。
 *
 *  1. 校验：`answer` 非空 ≤1000（bad-request）、任务已归档（conflict）、任务必须 flagged（conflict）；
 *  2. 目标会话按 `dispatchedSessionId` → `askedBy` → `sessionId` 逐个尝试（去重、跳过空值）：
 *     已归档的候选跳过，其它候选复用 `agents.get` / `sessionController.resolveAgent` 找 live Agent；
 *     只有全部不可用才 → conflict（错误信息列出尝试过的会话）；
 *  3. followup + `sessions.flush`：**flush 成功后才**清标记并写 `lastAnswer` / `answeredAt`；
 *     发送失败 → internal / conflict（标记保留、写 lastError，用户可重试）。
 *
 * @returns {Promise<{task: object, sessionId: string}>}
 */
export async function answerTask(rt, id, answer, now = Date.now()) {
  const task = findTask(rt.state, id)
  const text = typeof answer === 'string' ? answer.trim() : ''
  if (text === '') throw new BoardError('bad-request', '回答不能为空')
  if (text.length > MAX_ANSWER_CHARS) {
    throw new BoardError('bad-request', '回答不能超过 ' + MAX_ANSWER_CHARS + ' 字符')
  }
  if (task.status === 'archived') throw new BoardError('conflict', '任务已归档，不能再回答')
  if (task.needsUser !== true) throw new BoardError('conflict', '任务没有在等待用户回复')
  // 候选按优先级去重：派发到的组长 → 提问的会话（askedBy）→ 创建任务的会话。
  // askedBy 兜住两类任务：没有 sessionId 的 addTask，以及 todo 阶段被 flag、还没派发过的任务。
  const candidates = []
  for (const candidate of [task.dispatchedSessionId, task.askedBy, task.sessionId]) {
    if (typeof candidate === 'string' && candidate !== '' && !candidates.includes(candidate)) {
      candidates.push(candidate)
    }
  }
  /** 失败统一收尾：保留 flagged 状态，把原因写进任务 lastError 并落盘，再抛给 RPC。 */
  const fail = (code, message) => {
    const current = taskById(rt.state, task.id) || task
    current.lastError = message
    current.updatedAt = iso(now)
    if (current !== task) {
      task.lastError = message
      task.updatedAt = current.updatedAt
    }
    commitBoard(rt.state, rt.filePath)
    return new BoardError(code, message)
  }
  if (candidates.length === 0) {
    throw fail('conflict', '找不到可以接收回复的会话：任务没有记录派发会话 / 提问会话 / 发起会话')
  }
  // 归档候选直接跳过（归档门会拒绝它跑模型步进），继续试下一个；全部不可用才 conflict。
  const archived = archivedSessionIdSet(rt)
  const attempted = []
  let sessionId = ''
  let agent = null
  for (const candidate of candidates) {
    if (archived.has(candidate)) {
      attempted.push(candidate + ' 已归档')
      continue
    }
    const live = await resolveAgentForSession(rt, candidate)
    if (live) {
      sessionId = candidate
      agent = live
      break
    }
    attempted.push(candidate + ' 不在线')
  }
  if (!agent) {
    throw fail('conflict', '找不到可以接收回复的会话（已尝试：' + attempted.join('；') + '）')
  }
  try {
    agent.followup(createBoardUserMessage(buildAnswerText(task, text)))
    // 与派发路径一致：等 inbox splice 落盘再清标记，否则重启会丢回答但 needsUser 已经清掉。
    const sessions = serviceOf(rt.ctx, 'sessions')
    if (sessions && typeof sessions.flush === 'function') await sessions.flush(agent.session)
  } catch (error) {
    console.warn('[taskboard] 用户回复投递失败：' + describeError(error))
    throw fail('internal', '回复发送失败：' + describeError(error))
  }
  const stamp = iso(now)
  const target = taskById(rt.state, task.id) || task
  for (const item of target === task ? [target] : [target, task]) {
    clearNeedsUserFields(item)
    item.lastAnswer = text
    item.answeredAt = stamp
    item.lastError = ''
    item.updatedAt = stamp
  }
  commitBoard(rt.state, rt.filePath)
  return { task: { ...target }, sessionId }
}

/** RPC `bind-main-session`（§3.1.1）：绑定完成回执收件人；不要求会话当前在线。 */
export async function bindMainSession(rt, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw new BoardError('bad-request', 'sessionId 必须是非空字符串')
  }
  const id = sessionId.trim()
  const config = normalizeConfig(rt.state.config)
  const agents = serviceOf(rt.ctx, 'agents')
  const title = sessionTitle(liveAgentOf(agents, id))
  config.mainSessionId = id
  // 尽力取 live Agent 标题；取不到保留原值 / 空串。
  if (title !== '') config.mainSessionTitle = title
  rt.state.config = config
  commitBoard(rt.state, rt.filePath)
  return { main: buildMainSessionRef(config, agents, archivedSessionIdSet(rt)) }
}

/** RPC `clear-main-session`（§3.1.1）：解除绑定，幂等。 */
export async function clearMainSession(rt) {
  const config = normalizeConfig(rt.state.config)
  config.mainSessionId = null
  config.mainSessionTitle = ''
  rt.state.config = config
  commitBoard(rt.state, rt.filePath)
  return { ok: true }
}

/* ------------------------------------------------------------------ *
 * 工作区偏好（config.workspaceFilter / config.workspaceDraft）的「未落盘」标记
 *
 * 背景：`commitBoard` 写盘失败后内存里已经是新值；下一次同值调用若只看「内存值没变」就返回
 * `saved:true`，盘上其实并没有该字段——`saved:true` 在撒谎。这里按 state 记住哪些字段
 * 「上次写盘失败 / 尚未落盘」，让同值重试仍然尝试写盘（§3.3）。
 *
 *  - **不落盘**：WeakMap 只在 Host 进程内存里，`board.json` 不会因此多出任何字段；
 *  - 写成功清除、写失败登记；
 *  - `reloadBoardIfStale` 可能替换 `rt.state`：旧 state 的标记随 WeakMap 自然失效，新 state 的
 *    `config[field]` 回到盘上旧值，下一次调用走正常「值不同 → 写盘」分支——这就是自愈路径，
 *    不需要人工清理，也**不要**把这份状态写进 board.json；
 *  - 其它路径成功整份写盘（如 `add-task`）后标记会保守保留：最多多一次冗余重写，
 *    不会丢数据，也不会误报 `saved:true`。
 * ------------------------------------------------------------------ */
const dirtyWorkspacePrefs = new WeakMap()

/** 登记「该字段上次写盘失败 / 尚未落盘」。 */
function markWorkspacePrefDirty(state, field) {
  if (!state || typeof state !== 'object') return
  const fields = dirtyWorkspacePrefs.get(state) || new Set()
  fields.add(field)
  dirtyWorkspacePrefs.set(state, fields)
}

/** 写盘成功后清除标记。 */
function clearWorkspacePrefDirty(state, field) {
  const fields = state && typeof state === 'object' ? dirtyWorkspacePrefs.get(state) : undefined
  if (!fields) return
  fields.delete(field)
  if (fields.size === 0) dirtyWorkspacePrefs.delete(state)
}

/** 该字段是否「上次写盘失败 / 尚未落盘」。 */
function isWorkspacePrefDirty(state, field) {
  const fields = state && typeof state === 'object' ? dirtyWorkspacePrefs.get(state) : undefined
  return Boolean(fields && fields.has(field))
}

/**
 * 写一个「工作区选择」UI 偏好（`config.workspaceFilter` / `config.workspaceDraft`，§2 / §3.1）。
 *
 *  - 归一化用 `normalizeWorkspaceSelection`（坏值 → `''`，**不报错**）；
 *  - 写前 `reloadBoardIfStale(rt)` 对齐盘上状态（另一个标签页 / 进程刚改过就采用盘上状态），
 *    只改 `field` 这一个字段——**合并写**，任务 / 组长映射 / 主会话绑定 / 另一个偏好都原样保留；
 *  - 值没变且上次写盘成功 → 不写盘（不 bump revision，`{changed:false, saved:true}`）；
 *  - 值没变但**上次写盘失败**（`dirtyWorkspacePrefs`）→ 仍重试写盘：`changed:false`，
 *    `saved` 如实反映本次写盘结果（否则「内存已是新值、盘上还没有」时同值调用会谎报 `saved:true`）；
 *  - 写盘失败只由 `commitBoard` 记 `console.warn`，响应带 `saved:false`，UI 不受影响
 *    （best-effort，§3.1 / §3.3）。
 */
function writeWorkspacePreference(rt, field, raw) {
  const value = normalizeWorkspaceSelection(raw)
  reloadBoardIfStale(rt)
  const state = rt.state
  const config = isPlainObject(state && state.config) ? state.config : {}
  const sameValue = config[field] === value
  if (sameValue && !isWorkspacePrefDirty(state, field)) {
    return { value, changed: false, saved: true }
  }
  if (!sameValue) state.config = { ...config, [field]: value }
  const result = commitBoard(state, rt.filePath)
  if (result.saved === false) {
    markWorkspacePrefDirty(state, field)
    return { value, changed: !sameValue, saved: false }
  }
  clearWorkspacePrefDirty(state, field)
  return { value, changed: !sameValue, saved: true }
}

/**
 * RPC `set-workspace-filter`（§3.1）：记住看板「工作区」过滤选择（v0.2.3）。
 * 归一化 / 合并写 / 幂等 / 写失败后同值重试仍会重试写盘 / 失败降级见 `writeWorkspacePreference` 的说明。
 */
export function setWorkspaceFilter(rt, raw) {
  const result = writeWorkspacePreference(rt, 'workspaceFilter', raw)
  return { workspaceFilter: result.value, changed: result.changed, saved: result.saved }
}

/**
 * RPC `set-workspace-draft`（§3.1，**v0.2.3**）：记住平台看板**新建行**
 * 「任务所属工作区」下拉的选择——与 `setWorkspaceFilter` 同口径（合并写 / 幂等 /
 * 写失败只告警、同值重试仍会重试写盘），但写的是**另一个字段** `config.workspaceDraft`，
 * 两个下拉互不串值。`''` = 未选择（= 新建行默认，提交按钮保持禁用）。
 */
export function setWorkspaceDraft(rt, raw) {
  const result = writeWorkspacePreference(rt, 'workspaceDraft', raw)
  return { workspaceDraft: result.value, changed: result.changed, saved: result.saved }
}

/**
 * RPC `ensure-workspace-lead`（§3.1.1）：确保 cwd 所属工作区有可用常驻组长。
 * 复用已有映射（顺手修复 title/cwd）→ 唤醒冷会话 → 失败则创建新组长替换失效映射。
 */
export async function ensureWorkspaceLead(rt, cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    throw new BoardError('bad-request', 'cwd 必须是非空字符串')
  }
  const target = cwd.trim()
  const now = Date.now()
  const key = workspaceKeyForCwd(rt.ctx, target)
  if (key === '') throw new BoardError('bad-request', '无法从 cwd 解析工作区')
  const config = normalizeConfig(rt.state.config)
  let mapping = selectWorkspaceLead(config, key)
  const agents = serviceOf(rt.ctx, 'agents')
  // 组长会话被归档 → 视为失效映射：删除它、重排其 doing 任务，随后创建新组长替换。
  if (mapping && archivedSessionIdSet(rt).has(mapping.sessionId)) {
    dropWorkspaceLeadMapping(rt, key)
    requeueTasksOfLead(rt.state, mapping.sessionId, now)
    commitBoard(rt.state, rt.filePath)
    console.warn('[taskboard] 工作区组长会话已归档，创建新组长替换：' + key)
    mapping = null
    config.workspaceLeads = normalizeConfig(rt.state.config).workspaceLeads
  }
  if (mapping) {
    let agent = liveAgentOf(agents, mapping.sessionId)
    if (!agent) agent = await resolveAgentForSession(rt, mapping.sessionId)
    if (agent) {
      repairWorkspaceLeadMapping(rt, mapping, key, target, agent)
      return { lead: leadRefFrom(key, mapping, agent) }
    }
    // 已有映射但唤醒失败：create 新组长替换（tick 不自动重建，修复走这里）。
    console.log('[taskboard] 工作区组长 ' + key + ' 唤醒失败，创建新组长替换映射')
  }
  const created = await createWorkspaceLeadSession(rt, target, key, now)
  if (created.error) throw created.error
  // 会话已创建但 agent 还没物化时照样返回 LeadRef（live=false），UI 状态点会显示离线并可重试。
  return { lead: leadRefFrom(key, created.entry, created.agent) }
}

/**
 * 完成回执 flush（§1.6）：把 status==='done' && reportedAt=null 的任务合并成一条
 * 「【任务看板 · 汇报】」消息投给主会话（≤10 条/批，updatedAt 升序）。
 * 主会话未绑定 / 离线 / 忙 → 本轮不发、不唤醒；投递失败只告警，不写 reportedAt。
 */
export async function flushReceipts(rt, now = Date.now()) {
  if (!rt || !rt.state) return { sent: false, reason: 'no-state' }
  if (rt.flushingReceipts) return { sent: false, reason: 'in-flight' }
  const config = normalizeConfig(rt.state.config)
  if (!config.mainSessionId) return { sent: false, reason: 'no-main-session' }
  // 主会话被归档：归档门会拒绝它的模型步进，别投递也别记账（§1.6）。
  if (archivedSessionIdSet(rt).has(config.mainSessionId)) return { sent: false, reason: 'main-archived' }
  const batch = selectReceiptTasks(rt.state, MAX_RECEIPT_BATCH)
  if (batch.length === 0) return { sent: false, reason: 'no-receipt' }
  const agent = liveAgentOf(serviceOf(rt.ctx, 'agents'), config.mainSessionId)
  if (!agent) return { sent: false, reason: 'main-offline' }
  if (agent.status !== 'idle') return { sent: false, reason: 'main-busy' }
  rt.flushingReceipts = true
  try {
    const stamp = iso(now)
    const message = createBoardUserMessage(buildReceiptText(batch, now))
    try {
      agent.followup(message)
      // 与派发路径一致：等 inbox splice 落盘再记账，避免重启后消息丢了但 reportedAt 已写。
      try {
        const sessions = serviceOf(rt.ctx, 'sessions')
        if (sessions && typeof sessions.flush === 'function') await sessions.flush(agent.session)
      } catch (flushError) {
        console.warn('[taskboard] 回执会话 flush 失败（消息已入队）：' + describeError(flushError))
      }
    } catch (error) {
      console.warn('[taskboard] 完成回执投递失败：' + describeError(error))
      return { sent: false, reason: 'followup-failed' }
    }
    for (const task of batch) {
      task.reportedAt = stamp
      const current = taskById(rt.state, task.id)
      if (current && current !== task) current.reportedAt = stamp
    }
    commitBoard(rt.state, rt.filePath)
    return { sent: true, count: batch.length, sessionId: config.mainSessionId }
  } finally {
    rt.flushingReceipts = false
  }
}

/**
 * v0.3.9 + v0.5.0：该工作区当前是否因在途执行而需要阻塞新任务派发。
 *
 *  - 当 `config.worktreeIsolation !== false` 且 `cwd` 是有效 Git 仓库（`resolveGitRepoInfo(cwd) !== null`）时：
 *    支持各任务独占独立 Git Worktree **真并发执行**！仅在以下情况阻塞：
 *    ① 有任务处于主工作区合并/全量验证阶段（`assignee === 'merging'`）；
 *    ② 有未挂载 `worktreePath` 的任务直接在主工作区运行 worker（或已完成待主工作区复核）；
 *    ③ 该工作区当前同时运行的隔离 Worktree worker 数已达上限 `MAX_CONCURRENT_WORKTREES`（4）。
 *  - 当非 Git 目录或 `config.worktreeIsolation === false` 时：退回单目录严格串行保护（v0.3.9）。
 */
export function hasActiveWorkspaceExecution(state, leadSessionId = '', cwd = '', now = Date.now()) {
  if (!state || !Array.isArray(state.tasks)) return false
  const leadId = typeof leadSessionId === 'string' ? leadSessionId.trim() : ''
  const wantCwd = typeof cwd === 'string' && cwd !== '' ? normalizePathForCompare(cwd) : ''
  if (leadId === '' && wantCwd === '') return false

  const cfg = normalizeConfig(state.config)
  const canIsolate =
    cfg.worktreeIsolation !== false && typeof cwd === 'string' && cwd.trim() !== '' && resolveGitRepoInfo(cwd, { now }) !== null

  let isolatedRunning = 0
  for (const task of state.tasks) {
    if (!task || task.status !== 'doing' || task.needsUser === true) continue
    const sameLead = leadId !== '' && asString(task.dispatchedSessionId) === leadId
    const sameCwd = wantCwd !== '' && typeof task.cwd === 'string' && normalizePathForCompare(task.cwd) === wantCwd
    if (!sameLead && !sameCwd) continue
    const stamp = Date.parse(asString(task.updatedAt) || asString(task.startedAt) || asString(task.createdAt))
    if (Number.isFinite(stamp) && now - stamp > LEAD_IN_FLIGHT_TTL_MS) continue

    const isMerging = asString(task.assignee).trim() === 'merging'
    if (isMerging) return true

    const hasWorktree = asString(task.worktreePath).trim() !== ''
    if (!canIsolate) {
      if (task.workerRunState === 'running') return true
      if (task.autoDispatch !== LEAD_AUTO_MARK && task.workerRunState === 'ended') return true
      continue
    }

    // Git Worktree 并发模式：主目录裸跑任务仍串行保护；挂载了独立 worktreePath 的任务允许并发至 MAX_CONCURRENT_WORKTREES。
    if (task.workerRunState === 'running') {
      if (!hasWorktree) return true
      isolatedRunning += 1
      if (isolatedRunning >= MAX_CONCURRENT_WORKTREES) return true
      continue
    }
    if (
      task.autoDispatch !== LEAD_AUTO_MARK &&
      task.workerRunState === 'ended' &&
      !hasWorktree &&
      !taskHasActiveSubtasks(state, task.id)
    ) {
      return true
    }
  }
  return false
}

/**
 * 工作区组长路由（§1.5）：解析任务 cwd → 工作区 key → 复用/创建常驻组长。
 * 绝不 createDispatchSession（每任务新建），也绝不跨工作区改派。
 * @returns {Promise<{ok:true, agent:object, key:string}|{ok:false, reason:string}>}
 */
async function routeWorkspaceLead(rt, task, config, agents, options, now) {
  let cwd = typeof task.cwd === 'string' && task.cwd !== '' ? task.cwd : null
  if (!cwd) {
    // 任务创建时没解析出工作区（会话还没 live / 历史任务）→ 从创建会话补一次。
    cwd = resolveSessionCwd(rt.ctx, task.sessionId) || (await resolveSessionCwdViaQuery(rt.ctx, task.sessionId))
    if (cwd) task.cwd = cwd
  }
  if (!cwd) return { ok: false, reason: 'lead-no-workspace' }
  const key = workspaceKeyForCwd(rt.ctx, cwd)
  if (key === '') return { ok: false, reason: 'lead-no-workspace' }
  let mapping = selectWorkspaceLead(config, key)
  // 组长会话被归档（归档门会拒绝它的模型步进）→ 视为失效：删映射、重排它名下 doing
  // 任务，本轮直接进入「懒创建」分支换一个新组长（§1.5）。绝不 unarchive 用户的归档动作。
  if (mapping && archivedSessionIdSet(rt).has(mapping.sessionId)) {
    dropWorkspaceLeadMapping(rt, key)
    requeueTasksOfLead(rt.state, mapping.sessionId, now)
    commitBoard(rt.state, rt.filePath)
    console.warn('[taskboard] 工作区组长会话已归档，重建：' + key)
    mapping = null
    config.workspaceLeads = normalizeConfig(rt.state.config).workspaceLeads
  }
  if (mapping) {
    // 已有映射：live → 判忙闲；没有 live → 尝试唤醒（tick 绝不自动重建已有映射）。
    let agent = liveAgentOf(agents, mapping.sessionId)
    if (!agent) agent = await resolveAgentForSession(rt, mapping.sessionId)
    if (!agent) return { ok: false, reason: 'lead-unavailable' }
    // force（立即派发）时组长忙也把消息排进它的下一轮，与旧模式 creator-busy 的 force 语义一致。
    if (agent.status !== 'idle' && options.force !== true) return { ok: false, reason: 'lead-busy' }
    if (options.force !== true && hasActiveWorkspaceExecution(rt.state, mapping.sessionId, cwd, now)) {
      return { ok: false, reason: 'lead-worker-busy' }
    }
    return { ok: true, agent, key }
  }
  // 没有映射 → 懒创建本工作区的常驻组长（一个工作区一个，不是每任务一个）。
  const created = await createWorkspaceLeadSession(rt, cwd, key, now)
  if (created.error) {
    console.warn('[taskboard] ' + created.error.message)
    return { ok: false, reason: 'lead-unavailable' }
  }
  // 让本轮后续候选也能看到刚写入的映射，避免同一工作区在同一个 tick 里重复创建组长。
  if (created.entry) config.workspaceLeads = putWorkspaceLead(config.workspaceLeads, key, created.entry)
  if (!created.agent) return { ok: false, reason: 'lead-unavailable' }
  if (created.agent.status !== 'idle' && options.force !== true) return { ok: false, reason: 'lead-busy' }
  if (options.force !== true && hasActiveWorkspaceExecution(rt.state, created.entry && created.entry.sessionId, cwd, now)) {
    return { ok: false, reason: 'lead-worker-busy' }
  }
  return { ok: true, agent: created.agent, key }
}

/** workspace-lead 模式的候选遍历：组长忙/不可用时写原因并继续下一条候选，成功即结束本轮（每轮最多 1 条）。 */
async function pickWorkspaceLeadTarget(rt, candidates, config, agents, options, now) {
  for (const candidate of candidates) {
    const cwdBefore = candidate.cwd
    const route = await routeWorkspaceLead(rt, candidate, config, agents, options, now)
    if (route.ok) return { task: candidate, agent: route.agent }
    rt.poll.lastSkipReason = route.reason
    const text = skipText(route.reason)
    let changed = candidate.cwd !== cwdBefore
    if (text !== '' && candidate.lastError !== text) {
      candidate.lastError = text
      candidate.updatedAt = iso(now)
      changed = true
    }
    if (changed) commitBoard(rt.state, rt.filePath)
  }
  return null
}

/** 唤醒失败缓存：同一会话 5 分钟内不重复尝试 resume。 */
/* ------------------------------------------------------------------ *
 * 组长直聊派活 → 自动建看板任务（§1.8）
 *
 * 用户可以直接打开工作区组长会话要求它派活（不经过轮询投递）：组长 subagent 派 worker 时看板上
 * 本来没有任务，闭环就断了。这里用两条**事件监听**补一条任务（不改任何工具定义）：
 *  - tools/result（观察事件）→ `exec.name === 'subagent'` 成功返回 {kind:'activation', subagentId} 且
 *    调用方是工作区组长 → 建一条 doing 任务（assignee = worker 会话 id，autoDispatch = 'lead-dispatch'）；
 *  - subagent/end（生命周期事件）→ 按 assignee 找回**带标记的**任务，worker completed 就置 done +
 *    result 并 flush 完成回执；其它 / 缺省 stopReason 只写**任务** lastError、任务保持 doing。
 *    轮询投递任务没有标记（notifiedAt 非空），宿主绝不自动收尾——那是组长审核 + 打回的范围。
 *
 * 标准 tool-call 与 PTC（run_code）都经过同一个 ToolExecutionPipeline，因此挂钩对两种模式等价；
 * 绕过 tools 管线直调 ctx.subagents.startActivation() 的第三方插件不覆盖（§1.8 适用边界）。
 * 建任务 / 回写失败只记 leadAuto.lastError（只装挂钩自身异常），绝不阻断派发。
 * ------------------------------------------------------------------ */

/** 组长直聊派活挂钩的运行时视图（不落盘，进 Snapshot.leadAuto）。 */
export function createLeadAutoState(now = Date.now()) {
  return {
    enabled: false,
    created: 0,
    deduped: 0,
    completed: 0,
    skipped: 0,
    // §1.8（0.2.4）：派发前强制建卡闸门的计数。
    aborted: 0,
    lastError: '',
    lastErrorAt: null,
    lastTaskId: null,
    lastWorkerSessionId: null,
    updatedAt: iso(now),
  }
}

function counterOf(value) {
  const num = Number(value)
  return Number.isFinite(num) ? Math.max(0, Math.round(num)) : 0
}

/** 规范化 Snapshot.leadAuto：老 runtime / 缺字段也能安全读取。 */
export function normalizeLeadAuto(raw) {
  const source = isPlainObject(raw) ? raw : {}
  return {
    enabled: source.enabled === true,
    created: counterOf(source.created),
    deduped: counterOf(source.deduped),
    completed: counterOf(source.completed),
    skipped: counterOf(source.skipped),
    // §1.8（0.2.4）：老 runtime 没有这个字段 → 0（Snapshot 始终给全）。
    aborted: counterOf(source.aborted),
    lastError: trimmed(source.lastError, 500),
    lastErrorAt: asString(source.lastErrorAt) || null,
    lastTaskId: asString(source.lastTaskId) || null,
    lastWorkerSessionId: asString(source.lastWorkerSessionId) || null,
    updatedAt: asString(source.updatedAt) || null,
  }
}

function ensureLeadAuto(rt) {
  if (!isPlainObject(rt.leadAuto)) rt.leadAuto = createLeadAutoState()
  return rt.leadAuto
}

/** 挂钩失败统一入口：只记 lastError + console.warn，绝不抛出（§1.8 失败不阻断派发）。 */
function recordLeadAutoError(rt, message, now = Date.now()) {
  const auto = ensureLeadAuto(rt)
  auto.lastError = trimmed(message, 500)
  auto.lastErrorAt = iso(now)
  auto.updatedAt = iso(now)
  console.warn('[taskboard] ' + auto.lastError)
}

/**
 * worker 会话 id 对应的**宿主自动建**任务：同一 worker 只建一条（§1.8 去重 / 完成回写）。
 * v0.3.1：优先认宿主独占的 `workerSessionId`（真实执行会话 id），老 board / 旧 Host 没有这个字段时
 * 才回退到 `assignee`（v0.2.9 之前的语义：assignee 直接写 subagentId）——当前 dsh 的 `subagent`
 * 结果没有 subagentId，assignee 可能是名字，不能只靠它认任务。
 * 只认带标记的任务：轮询投递任务的 workerSessionId / assignee 也可能被写成 worker 会话 id，
 * 那是组长审核的对象，绝不能被宿主自动收尾（§1.8 完成回写）。
 */
export function findTaskByWorker(state, workerSessionId) {
  const id = trimmed(workerSessionId, 200)
  if (!state || !Array.isArray(state.tasks) || id === '') return null
  for (let i = state.tasks.length - 1; i >= 0; i--) {
    const task = state.tasks[i]
    if (!task || task.autoDispatch !== LEAD_AUTO_MARK) continue
    const storedWorker = asString(task.workerSessionId)
    if (storedWorker !== '') {
      if (storedWorker === id) return task
      continue
    }
    // 老 board / v0.2.9 之前没有 workerSessionId 字段：只能回退 assignee。
    if (task.assignee === id) return task
  }
  return null
}

/** 这条任务是不是 §1.8 挂钩自动建的（只有它们才允许 `subagent/end` 自动置 done）。 */
export function isLeadAutoTask(task) {
  return isPlainObject(task) && task.autoDispatch === LEAD_AUTO_MARK
}

/**
 * 该组长名下「轮询投递」的进行中任务（= 它正在处理看板任务，别为同一次派发再建一条）。
 * 只看 notifiedAt 非空的任务：宿主自动建的直聊任务 notifiedAt 为 null，不会挡住下一次直聊派活。
 * 超过 `LEAD_IN_FLIGHT_TTL_MS` 没有更新（worker 长跑 / 组长卡死）视为陈旧、不再挡住直聊派活（§1.8）。
 */
export function findLeadInFlightTask(state, leadSessionId, now = Date.now()) {
  const id = typeof leadSessionId === 'string' ? leadSessionId.trim() : ''
  if (!state || !Array.isArray(state.tasks) || id === '') return null
  const hit =
    state.tasks.find(
      (task) => task && task.status === 'doing' && task.dispatchedSessionId === id && asString(task.notifiedAt) !== '',
    ) || null
  if (!hit) return null
  const stamp = Date.parse(asString(hit.updatedAt) || asString(hit.startedAt) || asString(hit.notifiedAt))
  if (Number.isFinite(stamp) && now - stamp > LEAD_IN_FLIGHT_TTL_MS) return null
  return hit
}

/** subagent 工具的 prompt 入参取文本（字符串或 ContentBlock[]，防御式）。 */
export function subagentPromptText(args) {
  if (!isPlainObject(args)) return ''
  const prompt = args.prompt
  if (typeof prompt === 'string') return prompt
  if (!Array.isArray(prompt)) return ''
  return prompt
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text !== '')
    .join('\n')
}

/** 派发摘要里的第一行：跳过纯装饰行（分隔线），去掉行首 Markdown 标记（`#` / `- ` / `* ` / `> `）。 */
export function firstDispatchLine(text) {
  const source = typeof text === 'string' ? text : ''
  if (source === '') return ''
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || /^[\s#>*+\-=_]+$/.test(line)) continue
    return line.replace(/^(?:#{1,6}\s+|[-*+>]\s+)/, '').trim()
  }
  return ''
}

/** 自动建任务的标题：description → prompt 第一行 → 「worker <尾 8>」。 */
export function leadTaskTitle(args, childId = '') {
  const description = isPlainObject(args) ? trimmed(args.description, MAX_TITLE_CHARS) : ''
  if (description !== '') return description
  const line = trimmed(firstDispatchLine(subagentPromptText(args)), MAX_TITLE_CHARS)
  if (line !== '') return line
  const tail = trimmed(childId, 200).slice(-8)
  return tail === '' ? 'worker' : 'worker ' + tail
}

/** subagent/end 里的最终回答文本（写进任务 result）。 */
export function workerResultText(info) {
  const blocks = info && info.lastAssistantMessage
  if (!Array.isArray(blocks)) return ''
  const text = blocks
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter((part) => part !== '')
    .join('\n')
    .trim()
  return truncateNote(text, MAX_NOTE_CHARS)
}

/**
 * cwd → 工作区注册表里的规范 path（§1.8 建任务的 workspace）：
 * `workspaceIdForCwd` 命中时用 registry 的 `path`，让看板的工作区过滤与注册表一致；
 * 命中不了（没注册表 / 不属于任何工作区）就原样返回 cwd。
 */
export function workspacePathForCwd(ctx, cwd) {
  const raw = typeof cwd === 'string' ? cwd : ''
  const id = workspaceIdForCwd(ctx, raw)
  if (id === '') return raw
  try {
    const registry = serviceOf(ctx, 'workspaceRegistry')
    const list = registry && typeof registry.list === 'function' ? registry.list() : []
    const hit = Array.isArray(list)
      ? list.find((workspace) => workspace && String(workspace.id) === id && workspaceMainPath(registry, workspace) !== '')
      : undefined
    if (hit) return workspaceMainPath(registry, hit)
  } catch {
    /* 退回原 cwd */
  }
  return raw
}

/* ------------------------------------------------------------------ *
 * §1.8（0.2.4）派发前强制建卡闸门（tools/pre-execute）
 *
 * 背景（t-69 事故）：旧实现只在 `tools/result`（worker 已经启动之后）观察派发，并且用
 * `findLeadInFlightTask` 把「组长名下任意一条未陈旧的轮询任务」当成这次 subagent 的归属——
 * 组长处理完轮询任务 t-68 后，用户在直聊里再让它派活，第二次 subagent 仍被误判成「t-68 的 worker」
 * 而跳过建卡：worker 跑了、看板没有任务（见 §1.8）。
 *
 * 0.2.4 起把建卡提前到派发**之前**：`tools/pre-execute` 拦 `subagent` 调用（只针对
 * taskboard-dispatch 组长），先认领已有卡片（显式 `任务 id` → 组长刚置 doing 的轮询任务意图 →
 * 刚建好还没挂 worker 的同参数卡片），认领不到就建一条 `doing` + `autoDispatch` 卡片；
 * 建卡 / 写盘失败 → `{kind:'deny'}`，worker **不会启动**。`tools/result` 只负责把 worker 会话 id
 * 挂到这张卡上（`handleSubagentDispatch` 的 prepared 分支），不再决定是否建卡。
 * ------------------------------------------------------------------ */

/** 按 id 找任务（找不到返回 null，不抛 not-found——闸门是副作用路径，不该把派发变成异常）。 */
export function taskById(state, id) {
  const target = trimmed(id, 40)
  if (!state || !Array.isArray(state.tasks) || target === '') return null
  return state.tasks.find((task) => task && task.id === target) || null
}

/**
 * 派发 prompt 的行归一化（§1.8，0.2.4 宽容解析）：组长（模型）写 worker prompt 习惯给「任务 id」加粗 /
 * 套反引号 / 用半角冒号，逐行归一后再匹配，避免「同一句话的不同 markdown 写法」漏识别：
 * 1) 去掉 markdown 强调 / 反引号 `*` `_` `` ` `` `~`（`**任务 id：t-N**` → `任务 id：t-N`）；
 * 2) 全角冒号 `：` → `:`，全角 / 不换行空格 → 普通空格，连续空白压成一个；
 * 3) 去掉行首缩进与列表 / 标题 / 引用符号（`- ` / `+ ` / `> ` / `1. ` / `## `，可叠加），再 trim。
 * 只归一「形态」、不放宽「语义」：归一化后仍要求标签在行首（`任务 id:`）或紧跟 `看板任务:`，
 * 正文段落里顺带提到的 t-N（「上次那个 t-3」「见 t-7」）依旧不认。
 */
function normalizeDispatchLines(text) {
  const source = typeof text === 'string' ? text : ''
  if (source === '') return []
  return source.split(/\r?\n/).map((raw) =>
    raw
      .replace(/[*_`~]/g, '')
      .replace(/[：﹕]/g, ':')
      .replace(/[\u00a0\u3000]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^(?:(?:[-+]|#{1,6}|>|\d+[.)]) +)+/, '')
      .trim(),
  )
}

/** 一行里出现的任务 id（先去掉括号 / 引号里的标题内容：`任务 id：t-81「…t-71…」` 里的 t-71 是标题）。 */
function taskIdsInDispatchLine(text) {
  const bare = String(text)
    .replace(/（[^）]*）/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/「[^」]*」/g, ' ')
    .replace(/『[^』]*』/g, ' ')
    .replace(/“[^”]*”/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
  return bare.match(/t-[0-9]{1,6}(?![0-9])/gi) || []
}

/**
 * 派发 prompt 里显式声明的看板任务 id（§1.8）：`任务 id：t-68` / `- 任务 id: \`t-68\`` → `t-68`。
 * 只认行首（允许列表符号 / 缩进 / markdown 强调）的「任务 id」标签，避免验证类 prompt 里顺带提到 t-xx
 * 被误认领。宽容化来自 t-78 事故：组长把 prompt 写成 `**任务 id：t-78**`，旧正则要求行首直接是
 * `任务`/`- 任务`，`*` 不在列表符号的「符号 + 空格」形态里 → 整行不匹配 → 没复用已有的 t-78，
 * 另建了重复卡 t-79（已归档）。
 */
export function dispatchTaskIdFromPrompt(text) {
  for (const line of normalizeDispatchLines(text)) {
    const match = /^任务 *id *: *(t-[0-9]{1,6})(?![0-9])/i.exec(line)
    if (!match) continue
    const id = match[1].toLowerCase()
    // 同一行还写了别的任务 id（`任务 id：t-3 或 t-4`）= 归属不明：宁可不认领，也不认错卡片。
    const rest = line.slice(match[0].length)
    if (taskIdsInDispatchLine(rest).some((other) => other.toLowerCase() !== id)) continue
    return id
  }
  return ''
}

/**
 * 派发 prompt 里以「看板任务：t-N」/「看板任务 `t-N`」/「看板任务：**任务 id：t-N**」形式提到的卡片 id
 * （§1.8，0.2.4）。组长给 worker 的 prompt 不一定写行首「任务 id：」（实测 t-70 写成
 * 「看板任务：**t-70…**」；t-78 写成「看板任务：**任务 id：t-78**，后面跟标题」——行首是正文，行首规则不认，
 * 旧「看板任务 + 紧邻 t-N」也不认中间夹着的「任务 id：」，于是另建了重复卡 t-79）。这种明确的任务引用
 * 也应认领原卡片；是否复用还要过 `canReuseMentionedTask`（待做 / 未挂 worker）。
 */
export function dispatchReferencedTaskId(text) {
  for (const line of normalizeDispatchLines(text)) {
    const match = /看板任务 *:? *(?:任务 *id *: *)?(t-[0-9]{1,6})(?![0-9])/i.exec(line)
    if (match) return match[1].toLowerCase()
  }
  return ''
}

/**
 * assignee 看起来是不是一个真实 worker 会话 id（UUID / `session-<数字或 UUID>` / `session-<hex>`）；
 * 自由文本标签（`taskboard-worker`）与 subagent 名字（`session-jump-bug`）都不算。
 *
 * v0.2.9 收紧：旧规则 `/^session-[0-9a-z-]{8,}$/i` 把 `session-jump-bug` 当会话 id，于是
 * 「看板任务：t-N」认领会被名字骗过（`canReuseMentionedTask`），看板「对话」也指向假会话。
 * 现在与 Client 共用同一条形态（`SESSION_ID_PATTERN`），见 §2 的 `workerSessionId`。
 */
export function looksLikeSessionId(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return false
  return SESSION_ID_PATTERN.test(text)
}

/**
 * v0.3.5：派发 prompt 行首显式声明的「父任务：t-N」/「父卡：t-N」（fan-out 切片 / 合并 / 验证子卡）。
 * 命中后闸门直接走新建子卡并关联 `parentTaskId`，绝不误吞父卡，彻底替代旧版「prompt 严禁提父卡」的文字禁区。
 */
export function dispatchExplicitParentId(text) {
  for (const line of normalizeDispatchLines(text)) {
    const match = /^(?:父任务|父卡) *(?:id *)?: *(t-[0-9]{1,6})(?![0-9])/i.exec(line)
    if (!match) continue
    const id = match[1].toLowerCase()
    const rest = line.slice(match[0].length)
    if (taskIdsInDispatchLine(rest).some((other) => other.toLowerCase() !== id)) continue
    return id
  }
  return ''
}

/** 某张任务名下是否已经存在未归档子卡（已拆片的父卡不得再被「看板任务：t-N」引用抢占）。 */
export function taskHasActiveSubtasks(state, parentId) {
  const id = normalizeParentTaskId(parentId)
  if (!id || !state || !Array.isArray(state.tasks)) return false
  return state.tasks.some(
    (item) => item && item.status !== 'archived' && normalizeParentTaskId(item.parentTaskId) === id,
  )
}

/** v0.11.2：某张父任务名下是否仍有在途子卡（仅 todo / doing；子卡全部 done 时返回 false，供闲置巡检识别未收尾父卡）。 */
export function taskHasInFlightSubtasks(state, parentId) {
  const id = normalizeParentTaskId(parentId)
  if (!id || !state || !Array.isArray(state.tasks)) return false
  return state.tasks.some(
    (item) =>
      item &&
      (item.status === 'todo' || item.status === 'doing') &&
      normalizeParentTaskId(item.parentTaskId) === id,
  )
}

/**
 * v0.3.5：当闸门已确定要新建一张自动卡（未复用已有卡）时，推导它的所属父任务 id：
 * 优先级：行首 `父任务：t-N` → `description` 中的首个 `t-N`（兼容 v0.3.3 切片写法与 `验证 t-1`）
 * → 未能复用的 `看板任务：t-N` 引用（如对正在运行或已拆片的 `t-1` 派出的验证 / 合并 worker）。
 * 只有该 `t-N` 在板内真实存在且未归档时才采用。
 */
export function inferParentTaskIdForAutoCard(args, state) {
  if (!state || !Array.isArray(state.tasks)) return null
  const prompt = subagentPromptText(args)
  const description = isPlainObject(args) ? asString(args.description) : ''
  const candidates = []
  const explicitParent = dispatchExplicitParentId(prompt)
  if (explicitParent !== '') candidates.push(explicitParent)
  if (description !== '') {
    const descMatch = /(?:^|[^A-Za-z0-9_-])(t-[0-9]{1,6})(?![0-9])/i.exec(description)
    if (descMatch) candidates.push(descMatch[1].toLowerCase())
  }
  const refId = dispatchReferencedTaskId(prompt)
  if (refId !== '') candidates.push(refId)
  for (const candidateId of candidates) {
    const parent = taskById(state, candidateId)
    if (parent && parent.status !== 'archived') return parent.id
  }
  return null
}

/**
 * 「看板任务：t-N」提到的卡片能否被这次派发认领：
 * - 必须在待做 / 进行中（做完 / 归档的任务不抢）；
 * - 名下不能已有未归档子卡（已进入 fan-out 的父卡不能被后续合并 / 验证子 Agent 误抢占）；
 * - 当前没有正在跑的 worker（`workerRunState !== 'running'`：v0.3.1 起 `assignee` 是 worker 名字，
 *   只看 `looksLikeSessionId(assignee)` 会漏掉正在跑的 worker，导致验证子 Agent 抢占原卡）；
 * - 还没挂真实 worker 会话 id（已挂 = 已有 worker 在干，这次多半是验证子 Agent / 另一个 worker，
 *   应该有自己的卡片；自由文本 assignee 如 `taskboard-worker` 不算）。
 */
export function canReuseMentionedTask(task, state = null) {
  if (!task) return false
  if (task.status !== 'todo' && task.status !== 'doing') return false
  if (task.workerRunState === 'running') return false
  if (state && taskHasActiveSubtasks(state, task.id)) return false
  return !looksLikeSessionId(task.assignee)
}

function preparedDispatchStore(rt) {
  if (!(rt.preparedDispatches instanceof WeakMap)) rt.preparedDispatches = new WeakMap()
  return rt.preparedDispatches
}

/** 预建卡片的执行句柄（WeakMap 键 = tools 管线的 exec 对象，pre-execute 与 tools/result 是同一个对象）。 */
export function takePreparedDispatch(rt, exec) {
  if (!exec || typeof exec !== 'object') return null
  const store = preparedDispatchStore(rt)
  const hit = store.get(exec) || null
  if (hit) store.delete(exec)
  return hit
}

/**
 * §1.8（0.2.4）：组长把轮询投递任务置 doing → 记一条「即将为它派 worker」的意图（不落盘）。
 * 只在任务当前未挂 worker 且未挂提问（`assignee === ''`、`workerRunState !== 'running'`、`needsUser !== true`）
 * 时记录：worker 已挂上或正在等用户回复时不算新派发意图，避免把后续直聊派活错误并进旧任务。
 */
export function noteLeadDispatchIntent(rt, agent, taskId, now = Date.now()) {
  try {
    if (!agent) return false
    if (sessionPresetOfContext(rt.ctx, agent) !== DISPATCH_PRESET_ID) return false
    const leadId = agentSessionId(agent) || ''
    if (leadId === '') return false
    const task = taskById(rt.state, taskId)
    if (!task) return false
    if (task.status !== 'doing' || asString(task.notifiedAt) === '') return false
    if (task.dispatchedSessionId !== leadId) return false
    if (task.assignee !== '' || task.workerRunState === 'running' || task.needsUser === true) return false
    if (!(rt.leadDispatchIntent instanceof Map)) rt.leadDispatchIntent = new Map()
    rt.leadDispatchIntent.set(leadId, { taskId: task.id, at: now })
    return true
  } catch {
    return false
  }
}

/** 取走（一次性）该组长的派发意图；过期 / 任务状态不符 / 已挂 running worker / 正在等用户回复 → 作废。 */
function takeLeadDispatchIntent(rt, leadId, now) {
  if (!leadId || !(rt.leadDispatchIntent instanceof Map)) return null
  const entry = rt.leadDispatchIntent.get(leadId)
  if (!entry) return null
  rt.leadDispatchIntent.delete(leadId)
  if (!Number.isFinite(entry.at) || now - entry.at > LEAD_DISPATCH_INTENT_MS) return null
  const task = taskById(rt.state, entry.taskId)
  if (!task || task.status !== 'doing' || asString(task.notifiedAt) === '') return null
  if (task.workerRunState === 'running' || task.needsUser === true) return null
  return task
}

/**
 * 这次派发的 prompt 是否真的指向这条任务（任务 id 或标题出现在 prompt 里）。
 * 用来防止「组长刚给 t-68 记了派发意图」的**下一条无关直聊派发**把 t-68 认领走（t-69 事故的变体）。
 * v0.3.3 补充：如果 `description` 显式带了父任务 id（如 `t-107 切片 A`）而 `prompt` 没有带该任务 id，
 * 这是并行 fan-out 的切片 worker——即使 prompt 碰巧包含父任务短标题，也不能把父卡认领走。
 */
export function dispatchMentionsTask(args, task) {
  if (!task) return false
  const prompt = subagentPromptText(args)
  if (prompt === '') return false
  const id = asString(task.id)
  if (id !== '') {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const idPattern = new RegExp('(^|[^A-Za-z0-9_-])' + escaped + '([^A-Za-z0-9_-]|$)')
    if (idPattern.test(prompt)) return true
    const description = isPlainObject(args) ? asString(args.description) : ''
    if (description !== '' && idPattern.test(description)) return false
  }
  const title = asString(task.title).trim()
  return title.length >= 4 && prompt.includes(title)
}

/** 刚建好、还没挂 worker 的同参数卡片（同一组长 / 同 title+note / 时间窗内）→ 幂等复用。 */
export function findPendingDispatchCard(state, leadId, title, note, now = Date.now()) {
  if (!state || !Array.isArray(state.tasks) || !leadId) return null
  for (let i = state.tasks.length - 1; i >= 0; i -= 1) {
    const task = state.tasks[i]
    if (!task || task.autoDispatch !== LEAD_AUTO_MARK) continue
    if (
      task.status !== 'doing' ||
      task.assignee !== '' ||
      task.workerRunState !== null ||
      asString(task.workerSessionId) !== ''
    ) {
      continue
    }
    if (task.dispatchedSessionId !== leadId) continue
    if (task.title !== title || (task.note || '') !== (note || '')) continue
    const stamp = Date.parse(asString(task.createdAt))
    if (!Number.isFinite(stamp) || now - stamp > LEAD_DISPATCH_DEDUPE_MS) continue
    return task
  }
  return null
}

/** 派发卡片正文（0.2.4）：pre-execute 时还没有 worker 会话 id，标题先取 description / prompt 首行。 */
export function leadDispatchTitle(args) {
  return leadTaskTitle(args, '')
}

function leadDispatchNote(args) {
  return truncateNote(subagentPromptText(args), MAX_NOTE_CHARS)
}

function leadDispatchCwd(rt, agent, args) {
  const sessionId = agentSessionId(agent) || ''
  const rawCwd = sessionCwd(agent) || resolveSessionCwd(rt.ctx, sessionId) || (isPlainObject(args) ? asString(args.cwd) : '')
  return workspacePathForCwd(rt.ctx, rawCwd)
}

function removeTaskFromState(state, taskId) {
  if (!state || !Array.isArray(state.tasks)) return false
  const index = state.tasks.findIndex((task) => task && task.id === taskId)
  if (index < 0) return false
  state.tasks.splice(index, 1)
  return true
}

function dispatchDeniedMessage(reason, detail) {
  return (
    '派发已中止：没有看板卡片就不能启动 worker（§1.8）。' +
    reason +
    (detail ? '：' + detail : '') +
    '。请修复 $DSH_HOME/storages/dsh-taskboard/board.json 的写权限后重试，' +
    '或先用 taskboard_add 建卡、再把卡号写进 prompt（任务 id：t-N）重试。'
  )
}

function finishPreparedDispatch(rt, auto, store, exec, task, created, reused, now) {
  const outcome = { ok: true, taskId: task.id, created, reused }
  // created 只在闸门真正新建时 +1；handleSubagentDispatch 的 prepared 分支不再重复计数。
  if (created) auto.created += 1
  else auto.deduped += 1
  auto.lastTaskId = task.id
  auto.updatedAt = iso(now)
  if (exec && typeof exec === 'object') store.set(exec, outcome)
  return outcome
}

/**
 * §1.8（0.2.4）：派发前准备看板卡片。
 * - 能认领已有卡片就复用（显式 `任务 id` / 组长置 doing 的轮询任务 / 同参数预建卡片），不重复建；
 * - 认领不到就新建 `doing` + `autoDispatch` 卡片并**同步写盘**；
 * - 建卡 / 写盘失败 → `{ok:false}`（调用方必须拒绝派发），并回滚内存里的半成品卡片。
 * @param {{agent:object, exec?:object, args?:object}} input
 * @returns {{ok:true, taskId:string, created:boolean, reused:string} | {ok:false, reason:string, message:string}}
 */
export function prepareLeadDispatch(rt, input, now = Date.now()) {
  const auto = ensureLeadAuto(rt)
  const agent = input && input.agent
  const exec = input && input.exec
  const store = preparedDispatchStore(rt)
  try {
    if (!agent) return { ok: true, taskId: '', created: false, reused: 'no-agent' }
    if (sessionPresetOfContext(rt.ctx, agent) !== DISPATCH_PRESET_ID) {
      return { ok: true, taskId: '', created: false, reused: 'not-lead' }
    }
    // 同一 exec 重复进闸门（PTC / 重试）：直接返回第一次的结果，绝不再建卡。
    if (exec && typeof exec === 'object') {
      const prior = store.get(exec)
      if (prior) return { ...prior, reused: 'same-exec' }
    }
    const leadId = agentSessionId(agent) || ''
    reloadBoardIfStale(rt)
    const args = input && input.args
    const title = leadDispatchTitle(args)
    const note = leadDispatchNote(args)
    // 0) 一次性消费「组长刚置 doing」的意图：即使这次靠显式任务 id 认领，也要把它清掉，
    //    否则陈旧的 t-68 意图会在下一次无关的直聊派发里把旧任务认领走（t-69 事故的变体）。
    const intent = takeLeadDispatchIntent(rt, leadId, now)
    const promptText = subagentPromptText(args)
    // 0b) v0.3.5 + v0.3.9：先提取行首显式 `任务 id：t-K` 与 `父任务：t-N`。
    //     - 若明确指定了 `任务 id：t-K` 且不等于 `父任务：t-N`（包括续做接管某张失败子卡时同时写两行的场景），
    //       直接按 `task-id` 复用 `t-K`（不另建僵尸卡）；
    //     - 否则若显式声明 `父任务：t-N` 且父卡存在未归档，则判定为新建子卡派发，跳过父卡认领（1b / 2）。
    const explicitParentRaw = dispatchExplicitParentId(promptText)
    const explicitParentTask = explicitParentRaw === '' ? null : taskById(rt.state, explicitParentRaw)
    const explicitParentId =
      explicitParentTask && explicitParentTask.status !== 'archived' ? explicitParentTask.id : null
    const explicitId = dispatchTaskIdFromPrompt(promptText)
    if (explicitId !== '' && explicitId !== explicitParentId) {
      const explicit = taskById(rt.state, explicitId)
      if (explicit && explicit.status !== 'archived') {
        if (explicitParentId && !explicit.parentTaskId) {
          explicit.parentTaskId = normalizeParentTaskId(explicitParentId, explicit.id)
        }
        return finishPreparedDispatch(rt, auto, store, exec, explicit, false, 'task-id', now)
      }
    }
    if (!explicitParentId) {
      // 1b) 「看板任务：t-N」式引用（0.2.4）：组长直聊派活时手动建了卡、prompt 用这种写法也要认领，
      //     否则会为同一件事建两张卡。只认领待做 / 进行中、无子卡且还没挂真实 worker 的卡片。
      const referencedId = dispatchReferencedTaskId(promptText)
      const referenced = referencedId === '' ? null : taskById(rt.state, referencedId)
      if (referenced && canReuseMentionedTask(referenced, rt.state)) {
        return finishPreparedDispatch(rt, auto, store, exec, referenced, false, 'task-id-mention', now)
      }
      // 2) 组长刚把某条轮询任务置 doing → 这次派发就是它的 worker（要求 prompt 真的指向那条任务）。
      if (intent && dispatchMentionsTask(args, intent) && !taskHasActiveSubtasks(rt.state, intent.id)) {
        return finishPreparedDispatch(rt, auto, store, exec, intent, false, 'lead-intent', now)
      }
    }
    // 3) 同参数重复调用（模型重试 / PTC 嵌套）→ 复用刚建好还没挂 worker 的卡片。
    const pending = findPendingDispatchCard(rt.state, leadId, title, note, now)
    if (pending) return finishPreparedDispatch(rt, auto, store, exec, pending, false, 'pending-duplicate', now)
    // 4) 新派发：先建卡（doing + autoDispatch + 可选 parentTaskId），写盘成功才允许启动 worker。
    const parentTaskId = explicitParentId || inferParentTaskIdForAutoCard(args, rt.state)
    const task = addTask(
      rt.state,
      {
        title,
        note,
        source: 'agent',
        sessionId: leadId || null,
        cwd: leadDispatchCwd(rt, agent, args),
        parentTaskId,
      },
      now,
    )
    applyTaskUpdate(rt.state, task.id, { status: 'doing' }, now)
    task.autoDispatch = LEAD_AUTO_MARK
    task.dispatchedSessionId = leadId || null
    task.dispatchedSessionTitle = sessionTitle(agent)
    // v0.2.9（§2）：建卡时 worker 还没启动，执行会话未知；`tools/result` 拿到 subagentId 才写。
    task.workerSessionId = null
    task.workerRunState = null
    task.lastError = ''
    task.updatedAt = iso(now)
    const saved = commitBoard(rt.state, rt.filePath)
    if (!saved || saved.saved === false) {
      // 卡没落盘 = 不能派发：回滚内存半成品，保持「板上有卡 ⇔ 真派了活」。
      removeTaskFromState(rt.state, task.id)
      auto.aborted += 1
      auto.updatedAt = iso(now)
      recordLeadAutoError(rt, '派发前建卡写盘失败，已中止派发：' + ((saved && saved.error) || '未知写盘错误'), now)
      return {
        ok: false,
        reason: 'write-failed',
        message: dispatchDeniedMessage('看板卡片写入失败', (saved && saved.error) || ''),
      }
    }
    console.log('[taskboard] 派发前已建卡：' + task.id + ' ← 组长会话 ' + (leadId || '(unknown)'))
    return finishPreparedDispatch(rt, auto, store, exec, task, true, 'created', now)
  } catch (error) {
    auto.aborted += 1
    auto.updatedAt = iso(now)
    recordLeadAutoError(rt, '派发前建卡失败，已中止派发：' + describeError(error), now)
    return { ok: false, reason: 'error', message: dispatchDeniedMessage('看板卡片准备失败', describeError(error)) }
  }
}

/** tools/result 里的错误文本：优先 error.message，其次 content 的 text 块（post-execute block 只有 content）。 */
function toolResultFailureText(result) {
  const error = result && result.error
  if (typeof error === 'string') return flattenResultLine(error, 200)
  if (isPlainObject(error)) {
    const message = asString(error.message)
    if (message !== '') return flattenResultLine(message, 200)
    const info = error.info
    if (isPlainObject(info)) {
      const name = asString(info.name).trim()
      const code = asString(info.code).trim()
      if (name !== '' || code !== '') return name + (code === '' ? '' : '（' + code + '）')
    }
  }
  const content = result && result.content
  if (!Array.isArray(content)) return ''
  return flattenResultLine(
    content
      .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
      .filter((text) => text !== '')
      .join(' '),
    200,
  )
}

/**
 * 非 activation 结果的原因摘要（写进卡片 `lastError='派发未启动：<摘要>'`）。
 * 覆盖 `isError`（被 pre-execute 拒绝 / post-execute block / 取消 / 启动失败）与返回形状未知两类。
 */
export function dispatchAbortSummary(result) {
  if (!isPlainObject(result)) return '没有收到工具执行结果'
  if (result.isError === true) {
    const detail = toolResultFailureText(result)
    return detail === '' ? '派发被拒绝或 worker 启动失败' : '工具调用失败：' + detail
  }
  const value = result.value
  if (!isPlainObject(value)) return '工具返回不是 activation（缺少 value）'
  if (value.kind !== 'activation') {
    const kind = asString(value.kind).trim()
    return '工具返回不是 activation' + (kind === '' ? '（缺少 kind）' : '（kind=' + kind + '）')
  }
  return 'activation 结果缺少 subagentId'
}

/**
 * §1.8（0.2.4，t-70 加固）：派发没有真正启动 / **无法确认**已启动时，**绝不删除**闸门预建的卡片，
 * 只把它降级为可见的待开始记录：`status='todo'`、清掉派发字段、`lastError='派发未启动：<原因>'`，
 * 保留 title / note / cwd / sessionId。复用来的卡片（轮询任务 / 显式 taskId）绝不动。
 *
 * 为什么不删：`tools/result` 的非 activation 结果无法 100% 证明 worker 没启动——`tools/post-execute`
 * 的 `block` 发生在工具体执行之后、取消可能发生在启动之后、provider 返回形状也可能变化；删卡会抹掉
 * 一张 worker 可能正在使用的卡，重新制造「有活没卡」（与本任务初衷相反）。保守起见一律保留。
 *
 * 幂等：prepared 句柄是 WeakMap 一次性消费（同一 exec 第二次进入 = `no-prepared`）；任务对象再加
 * WeakSet 防重复降级，`leadAuto.aborted` 只 +1 一次。
 * @param {string} [abortReason] 原因摘要（`dispatchAbortSummary(result)` 或调用方文案）
 * @returns {{released:boolean, taskId?:string, status?:string, reason?:string}}
 */
export function releasePreparedDispatch(rt, exec, abortReason = '', now = Date.now()) {
  const prepared = takePreparedDispatch(rt, exec)
  if (!prepared) return { released: false, reason: 'no-prepared' }
  if (prepared.created !== true) return { released: false, taskId: prepared.taskId, reason: 'reused' }
  try {
    reloadBoardIfStale(rt)
    const task = taskById(rt.state, prepared.taskId)
    if (!task) return { released: false, reason: 'missing' }
    if (!(rt.releasedDispatchTasks instanceof WeakSet)) rt.releasedDispatchTasks = new WeakSet()
    if (rt.releasedDispatchTasks.has(task)) return { released: false, taskId: task.id, reason: 'already-released' }
    const detail = trimmed(abortReason, 300) || '未知原因'
    const lastError = trimmed('派发未启动：' + detail, 500)
    if (task.status === 'doing') {
      try {
        // doing → todo：applyTaskUpdate 顺带清 assignee / autoDispatch / 通知记账，卡片回到普通待做队列。
        applyTaskUpdate(rt.state, task.id, { status: 'todo', assignee: '', lastError }, now)
      } catch (error) {
        // 归档等不可迁移状态：不猜、也不删卡，保留原状态只写 lastError。
        task.lastError = lastError
        task.updatedAt = iso(now)
        recordLeadAutoError(rt, '降级预建卡片失败（保留原状态）：' + describeError(error), now)
      }
    } else {
      // 状态已被组长 / 用户改过（todo / done / archived）：不改状态，只补可见原因。
      task.lastError = lastError
      task.updatedAt = iso(now)
    }
    // status→todo 已清 assignee / autoDispatch；这里再清掉「这次派发」的会话字段。
    // title / note / cwd / sessionId（创建者）保留：卡片仍是一条可读记录。
    task.dispatchedSessionId = null
    task.dispatchedSessionTitle = ''
    rt.releasedDispatchTasks.add(task)
    const auto = ensureLeadAuto(rt)
    auto.aborted += 1
    auto.lastTaskId = task.id
    auto.updatedAt = iso(now)
    const saved = commitBoard(rt.state, rt.filePath)
    if (saved && saved.saved === false) {
      recordLeadAutoError(rt, '降级派发预建卡片写盘失败：' + (saved.error || ''), now)
    }
    console.warn('[taskboard] 派发未启动，已把预建卡片降级为待开始：' + task.id + '（' + detail + '）')
    return { released: true, taskId: task.id, status: task.status }
  } catch (error) {
    recordLeadAutoError(rt, '降级派发预建卡片失败：' + describeError(error), now)
    return { released: false, reason: 'error' }
  }
}

/**
 * @deprecated 0.2.4 起不再删除预建卡片（见 `releasePreparedDispatch`）；保留旧导出名兼容，
 * 行为等价于「降级为待开始」而不是删除。
 */
export const discardPreparedDispatch = releasePreparedDispatch

/**
 * tools/result 命中「工作区组长成功派出 worker」时把 worker 信息挂到卡片上（§1.8）。
 *
 * 0.2.4 起卡片由 `tools/pre-execute` 的派发闸门（`prepareLeadDispatch`）在 worker 启动**之前**
 * 建好 / 认领好；这里优先消费闸门留下的 `exec → 卡片` 句柄（`prepared` 分支），只补 worker 字段。
 * 闸门没留下句柄（老宿主 / 单测直接调用）时退回旧的「观察后补建」路径，保证兜底也有记录。
 * v0.3.1：当前 dsh 的 `subagent` 成功结果只有 `{kind:'activation', name}`（没有 subagentId），
 * `childId` 可能为空——这时用 name 先占位，`workerSessionId` 由 `backfillWorkerSessionId()`
 * 从子 Agent 目录按 name 异步回填；**不能**因为缺 id 就丢掉「worker 已启动」事实。
 * 只做副作用：永不抛出（失败只记 leadAuto.lastError），不阻断派发。
 * @param {{agent:object, childId?:string, workerName?:string, args?:object, exec?:object}} input
 * @returns {{created:boolean, reason?:string, taskId?:string, task?:object}}
 */
export function handleSubagentDispatch(rt, input, now = Date.now()) {
  const auto = ensureLeadAuto(rt)
  try {
    const agent = input && input.agent
    const childId = trimmed(input && input.childId, 200)
    const workerName = trimmed(input && input.workerName, 200)
    if (!agent) {
      auto.skipped += 1
      auto.updatedAt = iso(now)
      return { created: false, reason: 'skipped' }
    }
    // 只认工作区组长（taskboard-dispatch）的派发：普通会话派子 Agent 不进看板。
    if (sessionPresetOfContext(rt.ctx, agent) !== DISPATCH_PRESET_ID) {
      auto.skipped += 1
      auto.updatedAt = iso(now)
      return { created: false, reason: 'not-lead' }
    }
    reloadBoardIfStale(rt)
    // 0.2.4：闸门已经在 worker 启动前建好 / 认领好卡片 → 只补 worker 会话字段，绝不重复建卡。
    const prepared = takePreparedDispatch(rt, input && input.exec)
    if (prepared) {
      const task = taskById(rt.state, prepared.taskId)
      if (task) {
        const sessionId = agentSessionId(agent) || ''
        if (task.status !== 'doing') {
          try {
            applyTaskUpdate(rt.state, task.id, { status: 'doing' }, now)
          } catch {
            /* 归档等不可迁移状态：保留原状态，只补 worker 字段（不阻断派发） */
          }
        }
        // 自动建的卡片归当前 worker；轮询任务只在还没挂 worker 时补——组长审核的对象不被覆盖。
        const workerLabel = childId !== '' ? childId : workerName
        if (workerLabel !== '' && (task.autoDispatch === LEAD_AUTO_MARK || task.assignee === '')) {
          task.assignee = workerLabel
        }
        // v0.2.9（§2）：执行会话 id 由宿主独占，**总是**覆盖为本次 worker 会话——不看 `autoDispatch`、
        // 不看已有 `assignee`。组长把 assignee 写成 subagent 名字（实测 `session-jump-bug`）时，
        // 看板「对话」仍指向真正在跑的那个会话；重派后也不会继续指向旧 worker。
        // v0.3.1：当前 dsh 的 `subagent` 结果没有 subagentId，先置 null（清掉旧 worker），
        // 再由 `backfillWorkerSessionId()` 从子 Agent 目录按 name 回填。
        task.workerSessionId = childId !== '' ? childId : null
        task.workerRunState = 'running'
        if (sessionId !== '' && asString(task.dispatchedSessionId) === '') task.dispatchedSessionId = sessionId
        if (asString(task.dispatchedSessionTitle) === '') task.dispatchedSessionTitle = sessionTitle(agent)
        task.lastError = ''
        task.updatedAt = iso(now)
        const saved = commitBoard(rt.state, rt.filePath)
        auto.lastTaskId = task.id
        if (childId !== '') auto.lastWorkerSessionId = childId
        auto.updatedAt = iso(now)
        if (saved && saved.saved === false) {
          // worker 已经跑起来了（无法回退），但卡片在启动前已落盘：只记错误，让排障知道 worker 会话 id 没落盘。
          recordLeadAutoError(rt, 'worker 已启动，但卡片 worker 字段写盘失败：' + (saved.error || ''), now)
        }
        return { created: false, reason: 'prepared', taskId: task.id, task: { ...task } }
      }
      // 卡片在闸门之后被删掉了：继续走下面的兜底建卡，绝不出现「worker 在跑、看板没记录」。
    }
    if (childId === '') {
      // 没有 prepared 卡片、也拿不到 worker 会话 id：没有可追踪的对象，不建卡也不降级。
      // 计一次 skipped：handler 走到了但没有动作（§3.2 口径）。
      auto.skipped += 1
      auto.updatedAt = iso(now)
      return { created: false, reason: 'no-child-id' }
    }
    const existing = findTaskByWorker(rt.state, childId)
    if (existing) {
      auto.deduped += 1
      auto.updatedAt = iso(now)
      return { created: false, reason: 'dedup-worker', taskId: existing.id }
    }
    const sessionId = agentSessionId(agent) || ''
    const inFlight = findLeadInFlightTask(rt.state, sessionId, now)
    if (inFlight) {
      // 兜底路径（闸门未注册 / 卡片被删）：组长正在处理轮询投递来的看板任务，这次 subagent 就当它是那条
      // 任务的 worker，别再建一条。注意：0.2.4 起直聊派发不再依赖这条判断——闸门会先建卡并留下 prepared 句柄。
      auto.deduped += 1
      auto.updatedAt = iso(now)
      return { created: false, reason: 'lead-task-in-flight', taskId: inFlight.id }
    }
    const args = input && input.args
    const title = leadTaskTitle(args, childId)
    const note = truncateNote(subagentPromptText(args), MAX_NOTE_CHARS)
    // workspace = 组长当前工作区（cwd 映射：header.cwd → sessions 服务 → 派发入参 cwd），
    // 命中工作区注册表时用注册表的规范 path（workspaceIdForCwd，§1.8）。
    const rawCwd = sessionCwd(agent) || resolveSessionCwd(rt.ctx, sessionId) || (isPlainObject(args) ? asString(args.cwd) : '')
    const cwd = workspacePathForCwd(rt.ctx, rawCwd)
    const task = addTask(rt.state, { title, note, source: 'agent', sessionId, cwd }, now)
    applyTaskUpdate(rt.state, task.id, { status: 'doing', assignee: childId }, now)
    // 持久化标记：只有带这个标记的任务才允许 subagent/end 自动收尾（§1.8 / §2）。
    task.autoDispatch = LEAD_AUTO_MARK
    // v0.2.9（§2）：兜底建卡路径也由宿主记执行会话 id / 执行状态（与 prepared 分支同口径）。
    task.workerSessionId = childId
    task.workerRunState = 'running'
    task.dispatchedSessionId = sessionId || null
    task.dispatchedSessionTitle = sessionTitle(agent)
    task.lastError = ''
    task.updatedAt = iso(now)
    const saved = commitBoard(rt.state, rt.filePath)
    auto.created += 1
    auto.lastTaskId = task.id
    auto.lastWorkerSessionId = childId
    auto.updatedAt = iso(now)
    if (saved && saved.saved === false) {
      // 写盘失败不删任务（内存仍是真源），只记错误，派发照常继续。
      recordLeadAutoError(rt, '看板写盘失败（任务只在内存里）：' + (saved.error || ''), now)
    } else {
      console.log('[taskboard] 组长直聊派活已建任务：' + task.id + ' ← worker 会话 ' + childId)
    }
    return { created: true, taskId: task.id, task: { ...task } }
  } catch (error) {
    recordLeadAutoError(rt, '自动建看板任务失败：' + describeError(error), now)
    return { created: false, reason: 'error', error: describeError(error) }
  }
}

/**
 * v0.3.1：当前 dsh 的 `subagent` 成功结果只有 `{kind:'activation', name}`，没有 subagentId。
 * worker 会话 id 从子 Agent 目录（`subagents.listDescendants(parentSessionId)`）按 name 回填——
 * 同一个父级下 name 唯一（dsh 的 catalog 约束）。best-effort：目录不可用 / 子 Agent 还没出现时
 * 保持 `workerSessionId=null`，卡片仍是 doing；**绝不**因此回退 todo 再被轮询重复派发。
 * @param {{agent:object, taskId:string, workerName:string}} input
 * @returns {boolean} 是否已发起异步回填
 */
function backfillWorkerSessionId(rt, input) {
  const agent = input && input.agent
  const taskId = trimmed(input && input.taskId, 200)
  const workerName = trimmed(input && input.workerName, 200)
  const parentId = agentSessionId(agent) || ''
  if (taskId === '' || workerName === '' || parentId === '') return false
  const ctx = rt && rt.ctx
  const subagents = ctx && typeof ctx.get === 'function' ? ctx.get('subagents') : undefined
  if (!subagents || typeof subagents.listDescendants !== 'function') return false
  Promise.resolve()
    .then(() => subagents.listDescendants(parentId))
    .then((rows) => {
      if (!Array.isArray(rows)) return
      const matching = rows.filter(
        (row) => row && row.parentId === parentId && row.kind === 'child' && asString(row.name) === workerName,
      )
      if (matching.length === 0) return
      reloadBoardIfStale(rt)
      const task = taskById(rt.state, taskId)
      if (!task) return
      // 已经有 id（回填过 / 重派换了 worker）→ 不覆盖。
      if (asString(task.workerSessionId) !== '') return
      // 长驻组长会话下若复用 worker name，倒序优先认领尚未绑定其它卡片的最新 childId。
      let childId = ''
      for (let i = matching.length - 1; i >= 0; i -= 1) {
        const candidateId = asString(matching[i].id).trim()
        if (candidateId === '') continue
        const taken = rt.state.tasks.some(
          (other) => other && other.id !== taskId && asString(other.workerSessionId) === candidateId,
        )
        if (!taken) {
          childId = candidateId
          break
        }
        if (childId === '') childId = candidateId
      }
      if (childId === '') return
      task.workerSessionId = childId
      if ((task.workerRunState === null || task.workerRunState === '') && task.status === 'doing') {
        task.workerRunState = 'running'
      }
      task.updatedAt = iso(Date.now())
      const saved = commitBoard(rt.state, rt.filePath)
      if (saved && saved.saved === false) {
        console.warn('[taskboard] worker 会话 id 回填写盘失败：' + (saved.error || ''))
      }
      const auto = ensureLeadAuto(rt)
      auto.lastWorkerSessionId = childId
      auto.updatedAt = iso(Date.now())
    })
    .catch((error) => {
      // 回填是 best-effort，不是派发失败：只告警，不污染 leadAuto.lastError。
      console.warn('[taskboard] worker 会话 id 回填失败：' + describeError(error))
    })
  return true
}

/**
 * v0.5.10：`send_message` 复用 worker 对话 → 新卡片绑定（§1.8）。
 *
 * 背景：v0.5.5 的「复用优先」提示词让组长用 `send_message` 把同一批文件的后续小步发回原 worker。
 * 这条路径**没有 `subagent` 调用**，派发闸门不会经过，`tools/result` 也拿不到 subagentId，于是新卡片的
 * `workerSessionId` 永远是空：卡片「对话」只能回退到组长会话；在组长自己的对话里看板时更会报
 * 「执行对话已失效」。这里在 `send_message` 投递成功后按名字解析目标会话，并把这张卡绑定到它。
 *
 * 绑定是**观察式、best-effort**：不改状态机、不阻断消息、不做跨组长猜测；找不到唯一卡片就记一条
 * 进程内意图（TTL `LEAD_SEND_BIND_TTL_MS`），等 `taskboard_add` / `taskboard_update` 建卡后补绑。
 */

function leadSendIntentStore(rt) {
  if (!(rt.leadSendIntents instanceof Map)) rt.leadSendIntents = new Map()
  return rt.leadSendIntents
}

/** 取该组长尚未过期的复用意图；过期即删除（避免陈旧意图绑错后续任务）。 */
function freshLeadSendIntent(rt, leadId, now) {
  if (typeof leadId !== 'string' || leadId === '') return null
  const store = leadSendIntentStore(rt)
  const intent = store.get(leadId)
  if (!intent) return null
  if (!Number.isFinite(intent.at) || now - intent.at > LEAD_SEND_BIND_TTL_MS) {
    store.delete(leadId)
    return null
  }
  return intent
}

/** 卡片是不是这个组长名下的（派发到的组长 / 发起对话都算，兼容老数据）。 */
function cardOwnedByLead(task, leadId) {
  return asString(task.dispatchedSessionId) === leadId || asString(task.sessionId) === leadId
}

/**
 * 能被「复用 worker 对话」认领的卡片：还在进行中、没挂提问、没挂 worker、也不是 worker 正在跑。
 * `workerRunState === 'running'` 说明这张卡已经有一个执行会话，不能把复用的对话硬塞进去。
 */
function cardCanBindReusedWorker(task) {
  return Boolean(
    task &&
      task.status === 'doing' &&
      task.needsUser !== true &&
      asString(task.workerSessionId) === '' &&
      task.workerRunState !== 'running',
  )
}

/**
 * 给这次 `send_message` 找唯一能绑定的卡片：
 *  1) 消息里显式写了「任务 id：t-N」/「看板任务：t-N」→ 只认这张；
 *  2) 卡片 `assignee` 已经是目标 agent 名字 → 强匹配；
 *  3) 消息正文包含卡片标题 → 标题匹配；
 *  4) 该组长名下只有一张可绑卡片 → 直接用；
 *  5) 多张时只认「这次 send 之后新建」的唯一一张（覆盖先发消息、后建卡的顺序）。
 * 多张且都对不上时返回 null（宁可不绑，也不张冠李戴）。
 */
export function findReusedWorkerCard(state, leadId, intent, now = Date.now()) {
  if (!state || !Array.isArray(state.tasks) || !intent || typeof leadId !== 'string' || leadId === '') return null
  const message = asString(intent.message)
  const explicit = dispatchTaskIdFromPrompt(message) || dispatchReferencedTaskId(message)
  if (explicit !== '') {
    const task = taskById(state, explicit)
    if (task && task.status !== 'archived' && cardOwnedByLead(task, leadId) && cardCanBindReusedWorker(task)) return task
  }
  const candidates = state.tasks.filter(
    (task) => task && task.status !== 'archived' && cardOwnedByLead(task, leadId) && cardCanBindReusedWorker(task),
  )
  if (candidates.length === 0) return null
  const targetName = asString(intent.targetName)
  if (targetName !== '') {
    const byName = candidates.filter((task) => asString(task.assignee) === targetName)
    if (byName.length === 1) return byName[0]
  }
  const byTitle = candidates.filter((task) => {
    const title = asString(task.title).trim()
    return title.length >= 4 && message.includes(title)
  })
  if (byTitle.length === 1) return byTitle[0]
  if (candidates.length === 1) return candidates[0]
  const since = Number.isFinite(intent.at) ? intent.at : now
  const fresh = candidates.filter((task) => {
    const stamp = Date.parse(asString(task.createdAt))
    return Number.isFinite(stamp) && stamp >= since
  })
  return fresh.length === 1 ? fresh[0] : null
}

/**
 * 把「复用的 worker 对话」写到卡片宿主字段上（`workerSessionId` / `workerRunState`），
 * 同时补齐 `dispatchedSessionId`（组长会话）——这样 worker 会话打不开时「对话」仍能回退到组长对话。
 * 只在卡片还没挂 worker 时生效，绝不覆盖已有的执行会话。
 */
export function bindReusedWorkerTask(rt, agent, task, intent, now = Date.now()) {
  if (!rt || !task || !intent) return false
  const targetId = trimmed(intent.targetId, 200)
  if (targetId === '' || !cardCanBindReusedWorker(task)) return false
  const leadId = agentSessionId(agent) || asString(intent.leadId)
  if (leadId !== '' && !cardOwnedByLead(task, leadId)) return false
  task.workerSessionId = targetId
  if (asString(task.assignee) === '' && asString(intent.targetName) !== '') task.assignee = intent.targetName
  task.workerRunState = 'running'
  if (leadId !== '' && asString(task.dispatchedSessionId) === '') {
    task.dispatchedSessionId = leadId
    task.dispatchedSessionTitle = sessionTitle(agent) || ''
  }
  task.lastError = ''
  task.updatedAt = iso(now)
  const saved = commitBoard(rt.state, rt.filePath)
  if (saved && saved.saved === false) {
    recordLeadAutoError(rt, '复用 worker 对话已绑定，但卡片写盘失败：' + (saved.error || ''), now)
  }
  return true
}

/**
 * 卡片刚被 `taskboard_add` 建好 / `taskboard_update` 改成 doing 时调用：如果该组长刚用
 * `send_message` 复用过 worker 对话，就顺手把这张卡绑上。`send_message` 先于建卡发生时靠它补绑。
 */
export function applyLeadSendIntentToTask(rt, task, exec, now = Date.now()) {
  try {
    if (!rt || !task) return false
    const agent = exec && exec.agent
    if (!agent) return false
    if (sessionPresetOfContext(rt.ctx, agent) !== DISPATCH_PRESET_ID) return false
    const leadId = agentSessionId(agent) || ''
    const intent = freshLeadSendIntent(rt, leadId, now)
    if (!intent) return false
    if (!cardCanBindReusedWorker(task) || !cardOwnedByLead(task, leadId)) return false
    // 只绑「这次 send_message 能对上」的卡：显式任务 id、标题 / assignee 命中，或该组长名下唯一/最新的
    // 可绑卡。多张都含糊时宁可不绑，避免把复用的对话塞进另一条无关任务。
    const matched = findReusedWorkerCard(rt.state, leadId, intent, now)
    if (!matched || matched.id !== task.id) return false
    if (!bindReusedWorkerTask(rt, agent, task, intent, now)) return false
    leadSendIntentStore(rt).delete(leadId)
    console.log('[taskboard] 复用 worker 对话已补绑到任务：' + task.id + ' ← ' + intent.targetId)
    return true
  } catch (error) {
    recordLeadAutoError(rt, '复用 worker 对话补绑失败：' + describeError(error), now)
    return false
  }
}

/**
 * `send_message` 的 `agent` 是名字（如 `worker-1`），不是会话 id。优先走 dsh 的
 * `subagents.resolveName(caller, name)`（与工具本身同一套解析，支持 `reviewer/checker` 路径）；
 * 老 Host 没有这个方法时退回 `listDescendants(parentId)` 按 `name` / `path` 精确匹配。
 * 解析不到就返回空串——不猜、不绑定。
 */
async function resolveSendTargetSession(rt, agent, targetName) {
  const name = trimmed(targetName, 200)
  if (name === '') return ''
  const subagents = serviceOf(rt.ctx, 'subagents')
  if (!subagents) return ''
  if (typeof subagents.resolveName === 'function') {
    try {
      const resolved = await subagents.resolveName(agent, name)
      if (typeof resolved === 'string' && resolved !== '') return resolved
    } catch {
      /* 名字解析失败：退回目录列表，不在这里抛给模型 */
    }
  }
  const leadId = agentSessionId(agent) || ''
  if (leadId !== '' && typeof subagents.listDescendants === 'function') {
    try {
      const rows = await subagents.listDescendants(leadId)
      if (Array.isArray(rows)) {
        const matching = rows.filter(
          (row) =>
            row &&
            row.kind === 'child' &&
            (asString(row.name) === name || asString(row.path) === name),
        )
        if (matching.length === 1) return asString(matching[0].id)
      }
    } catch {
      /* 目录不可用时保持未绑定，不影响消息本身 */
    }
  }
  return ''
}

/**
 * 目标会话必须真的在**这个组长自己的子树**里（`listDescendants(leadId)` 能列出）。
 * `resolveName` 是从整棵树的根解析的，组长也可能给同级组长 / 根发消息——那些不是它的 worker，
 * 不能拿来绑卡片。目录不可用 / 读取失败时宁可放行（best-effort，不因目录抖动漏绑正常 worker）。
 */
async function isLeadWorkerSession(rt, agent, targetId) {
  const leadId = agentSessionId(agent) || ''
  if (leadId === '' || targetId === '') return false
  const subagents = serviceOf(rt.ctx, 'subagents')
  if (!subagents || typeof subagents.listDescendants !== 'function') return true
  try {
    const rows = await subagents.listDescendants(leadId)
    if (!Array.isArray(rows)) return true
    return rows.some((row) => row && row.kind === 'child' && asString(row.id) === targetId)
  } catch {
    return true
  }
}

/**
 * `tools/result` 观察 `send_message` 成功（`{messageId}`）：解析目标会话，记下复用意图，
 * 并立即尝试绑定；此刻卡片还没建好就留给 `applyLeadSendIntentToTask` 后续补绑。
 * 只认工作区组长（taskboard-dispatch）发出的消息，普通会话 / worker 互发一律忽略。
 */
async function handleLeadSendMessageResult(rt, exec, result) {
  try {
    if (!result || result.isError === true) return
    const value = result.value
    if (!isPlainObject(value) || asString(value.messageId) === '') return
    const agent = exec && exec.agent
    if (!agent) return
    if (sessionPresetOfContext(rt.ctx, agent) !== DISPATCH_PRESET_ID) return
    const leadId = agentSessionId(agent) || ''
    const args = isPlainObject(exec.arguments) ? exec.arguments : {}
    // 当前 dsh 的 send_message 用 agent 名字；老版本用 subagent_id（已经是会话 id）——两种都认。
    const targetRef = asString(args.agent).trim()
    const directId = asString(args.subagent_id).trim()
    const targetName = targetRef !== '' ? targetRef : directId
    // 发给根 / 自己的消息不是 worker 复用；解析不出来也不绑定。
    if (leadId === '' || targetName === '' || targetName === 'lead') return
    const targetId = targetRef !== '' ? await resolveSendTargetSession(rt, agent, targetRef) : directId
    if (targetId === '' || targetId === leadId) return
    if (!(await isLeadWorkerSession(rt, agent, targetId))) return
    const intent = {
      leadId,
      targetName,
      targetId,
      message: asString(args.message),
      at: Date.now(),
    }
    leadSendIntentStore(rt).set(leadId, intent)
    reloadBoardIfStale(rt)
    const task = findReusedWorkerCard(rt.state, leadId, intent, intent.at)
    if (!task) return
    if (!bindReusedWorkerTask(rt, agent, task, intent, intent.at)) return
    leadSendIntentStore(rt).delete(leadId)
    console.log('[taskboard] 复用 worker 对话已绑定到任务：' + task.id + ' ← ' + targetId)
  } catch (error) {
    recordLeadAutoError(rt, '复用 worker 对话绑定失败：' + describeError(error))
  }
}

/**
 * v0.5.10：worker 结束事件认领卡片时，优先看**还在 doing** 的同会话卡片（最新的在前）。
 * 复用 worker 对话后，同一个 `childId` 可能同时挂在旧卡（done，autoDispatch）和新卡（doing，人工卡）上；
 * 若只按 `findTaskByWorker` 的 auto 卡优先，会把新 worker 的结论写进旧卡（甚至把旧卡再次 done）。
 * 这里只在 `subagent/end` 收尾时作为第一优先，不改变派发去重（`handleSubagentDispatch`）的语义。
 */
export function findDoingTaskByWorker(state, workerSessionId) {
  const id = trimmed(workerSessionId, 200)
  if (!state || !Array.isArray(state.tasks) || id === '') return null
  for (let i = state.tasks.length - 1; i >= 0; i -= 1) {
    const task = state.tasks[i]
    if (!task || task.status !== 'doing') continue
    const storedWorker = asString(task.workerSessionId)
    if (storedWorker !== '') {
      if (storedWorker === id) return task
      continue
    }
    if (task.assignee === id) return task
  }
  return null
}

/**
 * v0.3.9：轮询投递任务 / 人工任务（`autoDispatch !== LEAD_AUTO_MARK`）在 worker 结束时，
 * 绝不自动置 `done` 或改 `result`（交由组长审核），但必须把宿主独占的 `workerRunState` 从 `'running'`
 * 收敛为 `'ended'` / `'failed'`（并顺带回填缺失的 `workerSessionId`），避免像 t-111 那样任务已 `done`
 * 却永久残留 `workerRunState='running'`。
 */
function settleNonAutoWorkerRunState(rt, childId, parentId, workerName, stopReason, now) {
  if (!rt || !rt.state || !Array.isArray(rt.state.tasks) || childId === '') return false
  let matched = null
  for (let i = rt.state.tasks.length - 1; i >= 0; i -= 1) {
    const item = rt.state.tasks[i]
    if (!item || item.workerRunState !== 'running') continue
    if (asString(item.workerSessionId) === childId) {
      matched = item
      break
    }
  }
  if (!matched && parentId !== '') {
    const candidates = rt.state.tasks.filter(
      (item) =>
        item &&
        item.workerRunState === 'running' &&
        asString(item.workerSessionId) === '' &&
        (asString(item.dispatchedSessionId) === parentId || asString(item.sessionId) === parentId),
    )
    if (workerName !== '') {
      const byName = candidates.filter((item) => asString(item.assignee) === workerName)
      if (byName.length === 1) matched = byName[0]
    } else if (candidates.length === 1) {
      matched = candidates[0]
    }
  }
  if (!matched) return false
  if (asString(matched.workerSessionId) === '') matched.workerSessionId = childId
  matched.workerRunState = stopReason === 'completed' ? 'ended' : 'failed'
  // v0.12.0：统一单卡收口——顶层轮询单卡在 worker 正常结束且非 manual 模式时自动尝试三方合入，
  // 仍保持 doing 交组长审核后置 done（不再因组长忘调 taskboard_merge_worktree 而留未合入工作树）。
  const cfg = normalizeConfig(rt.state.config)
  if (
    stopReason === 'completed' &&
    matched.status === 'doing' &&
    asString(matched.parentTaskId) === '' &&
    asString(matched.worktreePath) !== '' &&
    matched.autoMerge !== false &&
    cfg.worktreeMergeMode !== 'manual' &&
    !taskHasInFlightSubtasks(rt.state, matched.id)
  ) {
    try {
      const merged = mergeAndCleanupTaskWorktree(rt, matched.id, {
        cleanup: true,
        commit: false,
        commitChanges: cfg.worktreeMergeMode === 'commit',
      })
      if (merged.conflict) {
        matched.lastError = trimmed(merged.summary, 500)
        matched.updatedAt = iso(now)
        commitBoard(rt.state, rt.filePath)
        console.warn('[taskboard] 轮询单卡自动合入隔离工作树冲突：' + merged.summary)
        void notifyLeadOfWorktreeConflict(rt, matched, merged.summary, now)
        return true
      }
    } catch (mergeError) {
      const errMsg = '隔离工作树自动合入失败：' + describeError(mergeError)
      matched.lastError = trimmed(errMsg, 500)
      matched.updatedAt = iso(now)
      commitBoard(rt.state, rt.filePath)
      void notifyLeadOfWorktreeConflict(rt, matched, errMsg, now)
      return true
    }
  }
  matched.updatedAt = iso(now)
  commitBoard(rt.state, rt.filePath)
  return true
}

/**
 * subagent/end：worker 结束 → **宿主自动建的任务**置 done + result（§1.8），并 flush 完成回执（§1.6）。
 * 只认带 `autoDispatch === 'lead-dispatch'` 标记的任务：轮询投递任务的 assignee 也可能被组长写成 worker
 * 会话 id，那是组长审核的对象，宿主绝不抢先置 done（否则组长来不及取证、也无法打回）。
 * `stopReason` 只认精确的 'completed'：缺字段 / 未知值一律按非 completed 处理（保持 doing + 写 lastError）。
 * 非 completed 只写**任务** lastError（`leadAuto.lastError` 只记挂钩自身异常）；找不到任务直接忽略。
 */
export async function handleSubagentEnd(rt, info, now = Date.now()) {
  const auto = ensureLeadAuto(rt)
  try {
    const childId = trimmed(info && info.id, 200)
    if (childId === '') {
      auto.skipped += 1
      auto.updatedAt = iso(now)
      return { updated: false, reason: 'skipped' }
    }
    reloadBoardIfStale(rt)
    const parentId = asString(info && info.parentSessionId).trim()
    let workerName = trimmed(info && info.name, 200)
    // v0.5.10：复用 worker 对话后，同一 childId 可能既挂在旧卡（done）上、又绑着新卡（doing）。
    // 结束事件先认领还在 doing 的那张（最新在前），避免把新结论写进旧卡；没有再走原来的 auto 卡去重。
    let task = findDoingTaskByWorker(rt.state, childId) || findTaskByWorker(rt.state, childId)
    if (!task) {
      // v0.3.1：workerSessionId 还没回填时（当前 dsh 的 subagent 结果没有 subagentId），
      // 先按 worker name（info.name 或 subagents.listDescendants 反查 childId）精确匹配 candidate.assignee
      // （支持 v0.3.3 并发 fan-out 切片卡）；拿不到 workerName 时，仅当该组长名下只此一条在跑的自动卡才兜底认领。
      if (parentId !== '') {
        if (workerName === '') {
          try {
            const ctx = rt && rt.ctx
            const subagents = ctx && typeof ctx.get === 'function' ? ctx.get('subagents') : undefined
            if (subagents && typeof subagents.listDescendants === 'function') {
              const rows = await subagents.listDescendants(parentId)
              if (Array.isArray(rows)) {
                const row = rows.find((item) => item && asString(item.id).trim() === childId)
                if (row) workerName = trimmed(row.name, 200)
              }
            }
          } catch {
            /* listDescendants 失败时退回单候选兜底 */
          }
          reloadBoardIfStale(rt)
          task = findTaskByWorker(rt.state, childId)
        }
        if (!task) {
          // v0.5.2：放宽兜底候选——workerSessionId 还没回填时，卡片可能已进入 ended / failed / null
          // （上一次 aborted 收尾、或宿主重启归一化），不能再要求 workerRunState === 'running'，
          // 否则结束事件永远认领不到卡、卡片停在 doing 又没有任何外部提示。
          // 只按「该组长名下 + doing 自动卡 + workerSessionId 为空或正是本次 childId」筛，
          // 再用 info.name / assignee 精确匹配；多候选无法区分时不猜。
          const candidates = rt.state.tasks.filter(
            (candidate) =>
              candidate &&
              candidate.autoDispatch === LEAD_AUTO_MARK &&
              candidate.status === 'doing' &&
              asString(candidate.sessionId) === parentId &&
              (asString(candidate.workerSessionId) === '' ||
                asString(candidate.workerSessionId) === childId),
          )
          if (workerName !== '') {
            const byName = candidates.filter((candidate) => asString(candidate.assignee) === workerName)
            if (byName.length === 1) task = byName[0]
            // 名字对不上、但只剩一条且 assignee 还没写（tools/result 没走到 / 回填失败）：不算猜测。
            if (!task && byName.length === 0 && candidates.length === 1 && asString(candidates[0].assignee) === '') {
              task = candidates[0]
            }
          }
          if (!task && workerName === '' && candidates.length === 1) {
            task = candidates[0]
          }
        }
      }
    }
    const rawStopReason = asString(info && info.stopReason).trim()
    const stopReason = rawStopReason === '' ? 'unknown' : rawStopReason
    if (!task) {
      // v0.5.2：认领不到卡片时不再静默——该组长名下若确实还有 doing 的自动卡，说明收尾逻辑漏了，
      // 必须留下可查的告警（含 childId / name / parentId / stopReason），交给组长人工核对。
      if (parentId !== '') {
        const lingering = rt.state.tasks.filter(
          (candidate) =>
            candidate &&
            candidate.autoDispatch === LEAD_AUTO_MARK &&
            candidate.status === 'doing' &&
            (asString(candidate.sessionId) === parentId ||
              asString(candidate.dispatchedSessionId) === parentId),
        )
        if (lingering.length > 0) {
          recordLeadAutoError(
            rt,
            'worker 结束但没有匹配到看板自动卡：childId=' +
              childId +
              '，name=' +
              (workerName === '' ? '（未知）' : workerName) +
              '，parentId=' +
              parentId +
              '，stopReason=' +
              stopReason +
              '；该组长名下仍有 doing 的自动卡 ' +
              lingering.map((candidate) => candidate.id).join('、') +
              '，需要人工核对',
            now,
          )
        }
      }
      // 不是宿主建的自动任务（例如组长审核时派去跑命令的验证子 Agent，
      // 或轮询投递任务的 worker——那条任务的 autoDispatch 为 null）：仅收敛其 workerRunState。
      settleNonAutoWorkerRunState(rt, childId, parentId, workerName, stopReason, now)
      auto.skipped += 1
      auto.updatedAt = iso(now)
      return { updated: false, reason: 'no-task' }
    }
    if (!isLeadAutoTask(task) || asString(task.notifiedAt) !== '') {
      // 兜底：findTaskByWorker 已经过滤过，这里再挡一层，确保轮询任务（notifiedAt 非空）永不被自动 done。
      settleNonAutoWorkerRunState(rt, childId, parentId, workerName, stopReason, now)
      auto.skipped += 1
      auto.updatedAt = iso(now)
      return { updated: false, reason: 'not-auto', taskId: task.id }
    }
    const result = workerResultText(info)
    const wasDoing = task.status === 'doing'
    if (stopReason !== 'completed') {
      if (!wasDoing) {
        // 组长已审（done）或任务不在这两个状态：worker 的失败不推翻结论，也不改状态。
        auto.skipped += 1
        auto.updatedAt = iso(now)
        return { updated: false, reason: 'worker-' + stopReason, taskId: task.id }
      }
      const detail = result === '' ? '没有返回结论' : flattenResultLine(result, RECEIPT_RESULT_CHARS)
      task.lastError = trimmed('worker 结束（' + stopReason + '）：' + detail, 500)
      // v0.2.9（§2）：worker 异常中断（非 completed）时**保留**执行会话 id 与 assignee，只把运行状态
      // 标成 failed——看板「对话」仍会先试那个 worker 会话，打不开时客户端给可见回退提示。
      if (asString(task.workerSessionId) === '') task.workerSessionId = childId
      task.workerRunState = 'failed'
      task.updatedAt = iso(now)
      commitBoard(rt.state, rt.filePath)
      // 只写任务 lastError；leadAuto.lastError 语义是「挂钩自身失败原因」，不装派发结果。
      auto.lastTaskId = task.id
      auto.updatedAt = iso(now)
      console.warn('[taskboard] ' + task.lastError)
      return { updated: false, reason: 'worker-' + stopReason, taskId: task.id }
    }
    if (task.status !== 'doing' && task.status !== 'done') {
      auto.skipped += 1
      auto.updatedAt = iso(now)
      return { updated: false, reason: 'status-' + task.status, taskId: task.id }
    }
    // v0.5.0：直聊顶层自动卡（parentTaskId 为空）由宿主直接收尾置 done——若挂载了隔离 Git Worktree，
    // 必须在置 done 前自动合入主工作区并清理临时分支；若发生真实冲突，保持 doing + 写 lastError 保留现场！
    // （fan-out 内部切片子卡 parentTaskId 非空：保留其 worktreePath 供组长按波次调 taskboard_merge_worktree 合入。）
    const cfgForMerge = normalizeConfig(rt.state.config)
    const shouldAutoMergeDirect =
      wasDoing &&
      asString(task.parentTaskId) === '' &&
      asString(task.worktreePath) !== '' &&
      task.autoMerge !== false &&
      cfgForMerge.worktreeMergeMode !== 'manual'
    const allowUnmergedDone =
      wasDoing &&
      asString(task.worktreePath) !== '' &&
      !shouldAutoMergeDirect
    if (shouldAutoMergeDirect) {
      try {
        const merged = mergeAndCleanupTaskWorktree(rt, task.id, {
          cleanup: true,
          commit: false,
          commitChanges: cfgForMerge.worktreeMergeMode === 'commit',
        })
        if (merged.conflict) {
          if (result !== '') task.result = result
          if (asString(task.workerSessionId) === '') task.workerSessionId = childId
          task.workerRunState = 'ended'
          task.lastError = trimmed(merged.summary, 500)
          task.updatedAt = iso(now)
          commitBoard(rt.state, rt.filePath)
          auto.lastTaskId = task.id
          auto.lastWorkerSessionId = childId
          auto.updatedAt = iso(now)
          console.warn('[taskboard] 直聊任务自动合入隔离工作树冲突：' + merged.summary)
          await notifyLeadOfWorktreeConflict(rt, task, merged.summary, now)
          return { updated: false, reason: 'worktree-conflict', taskId: task.id }
        }
      } catch (mergeError) {
        if (result !== '') task.result = result
        if (asString(task.workerSessionId) === '') task.workerSessionId = childId
        task.workerRunState = 'ended'
        const errMsg = '隔离工作树自动合入失败：' + describeError(mergeError)
        task.lastError = trimmed(errMsg, 500)
        task.updatedAt = iso(now)
        commitBoard(rt.state, rt.filePath)
        auto.lastTaskId = task.id
        auto.lastWorkerSessionId = childId
        auto.updatedAt = iso(now)
        await notifyLeadOfWorktreeConflict(rt, task, errMsg, now)
        return { updated: false, reason: 'worktree-merge-error', taskId: task.id }
      }
    }
    const patch = {}
    if (result !== '') patch.result = result
    // doing → done；已是 done（组长先审完 / 同一 worker 再次结束）就只刷新 result。
    if (wasDoing) patch.status = 'done'
    if (Object.keys(patch).length === 0) {
      auto.skipped += 1
      auto.updatedAt = iso(now)
      return { updated: false, reason: 'no-change', taskId: task.id }
    }
    applyTaskUpdate(rt.state, task.id, patch, now, { allowUnmergedWorktree: allowUnmergedDone })
    task.lastError = ''
    // v0.2.9（§2）：正常结束 → **保留**执行会话 id（还能回看 worker 对话），只把运行状态标成 ended。
    if (asString(task.workerSessionId) === '') task.workerSessionId = childId
    task.workerRunState = 'ended'
    task.updatedAt = iso(now)
    commitBoard(rt.state, rt.filePath)
    notifyTaskWaiters(rt)
    // 只在真正的 doing→done 时计数；第二次结束只刷 result，不算又一次完成。
    if (wasDoing) auto.completed += 1
    auto.lastTaskId = task.id
    auto.lastWorkerSessionId = childId
    auto.updatedAt = iso(now)
    if (!wasDoing) {
      // 只刷新了 result：不重发回执（reportedAt 不变），flush 也不会把它再挑出来。
      return { updated: true, taskId: task.id, status: task.status, refreshed: true }
    }
    // 沿用 §1.6 完成回执链路（主会话未绑定 / 离线 / 忙时是 no-op）。
    try {
      await flushReceipts(rt, now)
    } catch (error) {
      console.warn('[taskboard] 完成回执 flush 失败：' + describeError(error))
    }
    return { updated: true, taskId: task.id, status: task.status }
  } catch (error) {
    recordLeadAutoError(rt, 'worker 完成回写失败：' + describeError(error), now)
    return { updated: false, reason: 'error', error: describeError(error) }
  }
}

/**
 * 注册 §1.8 的两条事件挂钩。只挂监听、不需要任何服务就绪；
 * `{ global: true }` 跳过 Cordis 的 scope 过滤（carrier 按调用 Agent 过滤），事件量极小，
 * 真正的过滤在 handler 里按预设 / assignee 做。监听器由插件 fiber 自动回收。
 * 注意：第三参 `{ global: true }` 是**必需**的（少了就收不到事件），单测必须断言它。
 * @returns {boolean} 是否注册成功
 */
export function registerLeadAutoHooks(ctx, rt) {
  if (!ctx || typeof ctx.on !== 'function') {
    console.warn('[taskboard] ctx.on 不可用，跳过组长直聊派活挂钩')
    return false
  }
  ctx.on(
    'tools/result',
    (exec, result) => {
      try {
        // v0.5.10：「复用优先」提示词下的 send_message 也挂 worker 对话——它不经过派发闸门，
        // 只能在投递成功后观察 {messageId}，再把目标会话回填成新卡片的 workerSessionId。
        if (exec && exec.name === 'send_message') {
          return handleLeadSendMessageResult(rt, exec, result)
        }
        if (!exec || exec.name !== 'subagent') return
        // §1.8 命中条件（缺一不可，避免别的工具输出里恰好带 subagentId 就误建任务）：
        //   exec.name === 'subagent' + 非错误结果 + value 是 {kind:'activation'}。
        const failed = !result || result.isError === true
        const value = result && result.value
        const activation = !failed && isPlainObject(value) && value.kind === 'activation'
        if (!activation) {
          // §1.8（0.2.4，t-70 加固）：无法确认 worker 已启动（被其它策略拒绝 / post-execute block /
          // 启动失败 / 取消 / 返回形状变化）→ **绝不删卡**，只把闸门预建的卡片降级为可见的待开始
          // 记录（status=todo + lastError）。删掉一张 worker 可能正在使用的卡 = 重新制造「有活没卡」。
          releasePreparedDispatch(rt, exec, dispatchAbortSummary(result))
          return
        }
        const agent = exec.agent
        if (!agent) return
        // v0.3.1：当前 dsh 的 `subagent` 成功结果是 `{kind:'activation', name}`，没有 subagentId。
        // activation 本身就证明 worker 已启动：先按 name 占位 / 保持 doing，再从子 Agent 目录回填
        // workerSessionId。只有「不是 activation」才走上面的降级分支。
        const childId = typeof value.subagentId === 'string' ? value.subagentId.trim() : ''
        const workerName = asString(value.name).trim()
        const dispatched = handleSubagentDispatch(rt, { agent, childId, workerName, args: exec.arguments, exec })
        if (childId === '' && workerName !== '' && dispatched && dispatched.taskId) {
          backfillWorkerSessionId(rt, { agent, taskId: dispatched.taskId, workerName })
        }
      } catch (error) {
        recordLeadAutoError(rt, '组长直聊派活挂钩失败：' + describeError(error))
      }
    },
    { global: true },
  )
  ctx.on(
    'subagent/end',
    (info) => {
      // v0.3.5：同步执行 handleSubagentEnd 前半段（findTaskByWorker 命中时无 await，状态 done 与写盘
      // 在 subagent/end 发射栈内同步完成），防止父会话被唤醒后立即调 taskboard_list 读到旧 doing 状态。
      Promise.resolve(handleSubagentEnd(rt, info)).catch((error) =>
        recordLeadAutoError(rt, 'worker 完成挂钩失败：' + describeError(error)),
      )
    },
    { global: true },
  )
  const auto = ensureLeadAuto(rt)
  auto.enabled = true
  auto.updatedAt = iso(Date.now())
  return true
}

/**
 * v0.5.2：`description` / `prompt` 里「用户明确要求留在主工作区」的措辞。
 *
 * 否定对象必须正好是「（建 / 用）隔离工作树」本身：像「不要删除隔离工作树里的文件」
 * 「不要在隔离工作树里装依赖」这类句子，否定的是「删除 / 装依赖」而不是「隔离」，
 * 绝不能命中——否则会把本该隔离执行的活错误地拉回主工作区并发踩踏。
 * （正则里 `不要` 与 `隔离` 之间只允许创建 / 使用一类的动词，其它动词会让整个分支失配。）
 */
const EXPLICIT_MAIN_WORKSPACE_RE = new RegExp(
  [
    // 不建隔离工作树 / 不要建 / 不要使用 / 无需隔离工作树 / 禁止创建 / 勿开
    '(?:不要|别|不|无需|禁止|勿)(?:要|用|需|必|许)?(?:创建|建立|建|启用|开启|使用|开)?\\s*隔离(?:的)?(?:git\\s*)?工作树',
    // 直接改主工作区 / 直接修改主仓库
    '直接\\s*(?:改|修改|操作|执行|跑|提交)\\s*(?:到|在)?\\s*(?:主工作区|主仓库|主仓)',
    // 在主工作区执行 / 在主工作区里改
    '在\\s*(?:主工作区|主仓库|主仓)\\s*(?:里|内|中)?\\s*(?:直接)?\\s*(?:执行|修改|操作|跑|改|提交|干活)',
    // 主工作区里直接改
    '(?:主工作区|主仓库|主仓)\\s*(?:里|内|中)\\s*直接\\s*(?:执行|修改|操作|跑|改|提交|干活)',
  ].join('|'),
  'im',
)

/**
 * v0.5.0：判断本次 `subagent` 派发是否必须留在主工作区执行（跳过 Git Worktree 隔离）：
 *  - 任务自身或所属父任务处于 `assignee === 'merging'`（合并与全量验证阶段）；
 *  - `description` / `prompt` 明确声明为合并验证、解冲突、只读审查或以 `[主工作区]` 开头；
 *  - v0.5.2：显式主工作区措辞（`不建隔离工作树` / `直接改主工作区` / `在主工作区执行` 等），
 *    见 `EXPLICIT_MAIN_WORKSPACE_RE`（尊重用户的显式指令，不再一律隔离）。
 */
export function shouldSkipWorktreeForDispatch(state, task, args) {
  if (!task || task.status === 'archived') return true
  if (asString(task.assignee).trim() === 'merging') return true
  const parentId = asString(task.parentTaskId).trim()
  if (parentId !== '' && state) {
    const parent = taskById(state, parentId)
    if (parent && asString(parent.assignee).trim() === 'merging') return true
  }
  const desc = isPlainObject(args) ? asString(args.description) : ''
  const prompt = subagentPromptText(args)
  if (/合并与全量验证|合并验证|冲突合并|解冲突|全量验证|^\[主工作区\]/i.test(desc)) return true
  if (/^\[主工作区\]|你是只读审查员/m.test(prompt)) return true
  // v0.5.2：显式要求主工作区（prompt / description 任一命中即可）。
  if (EXPLICIT_MAIN_WORKSPACE_RE.test(desc) || EXPLICIT_MAIN_WORKSPACE_RE.test(prompt)) return true
  return false
}

/** v0.12.0：auto 按需隔离判断——同一工作区是否存在其他正在执行的任务。 */
function hasOtherWorkspaceTaskInFlight(state, excludeTaskId, cwd, now = Date.now()) {
  if (!state || !Array.isArray(state.tasks)) return false
  const wantCwd = typeof cwd === 'string' && cwd.trim() !== '' ? normalizePathForCompare(cwd) : ''
  if (wantCwd === '') return false
  for (const other of state.tasks) {
    if (!other || other.id === excludeTaskId || other.status !== 'doing') continue
    if (typeof other.cwd !== 'string' || normalizePathForCompare(other.cwd) !== wantCwd) continue
    const stamp = Date.parse(asString(other.updatedAt) || asString(other.startedAt) || asString(other.createdAt))
    if (Number.isFinite(stamp) && now - stamp > LEAD_IN_FLIGHT_TTL_MS) continue
    if (other.workerRunState === 'running' || asString(other.assignee).trim() === 'merging') return true
    if (asString(other.worktreePath).trim() !== '') return true
    if (other.autoDispatch === LEAD_AUTO_MARK && other.workerRunState !== 'ended' && other.workerRunState !== 'failed') {
      return true
    }
  }
  return false
}

/**
 * v0.5.0 / v0.12.0：在 `tools/pre-execute` 闸门准备卡片后，按隔离策略为该任务挂载隔离 Git Worktree，
 * 并透明重写 `exec.arguments.cwd` 与注入 `[隔离工作树已启用]` 前缀提示。
 */
export function attachDispatchWorktree(rt, agent, taskId, exec) {
  try {
    if (!rt || !rt.state || !taskId) return { isolated: false, reason: 'no-task' }
    const cfg = normalizeConfig(rt.state.config)
    if (cfg.worktreeIsolationMode === 'off') return { isolated: false, reason: 'disabled' }
    const task = taskById(rt.state, taskId)
    if (!task) return { isolated: false, reason: 'no-task' }
    const args = exec && isPlainObject(exec.arguments) ? exec.arguments : {}
    if (shouldSkipWorktreeForDispatch(rt.state, task, args)) {
      return { isolated: false, reason: 'main-workspace-role' }
    }
    const baseCwd = asString(task.cwd).trim() || leadDispatchCwd(rt, agent, args)
    if (baseCwd === '') return { isolated: false, reason: 'no-cwd' }
    if (!task.cwd) task.cwd = baseCwd

    // v0.12.0：按需隔离（auto）——仅当是并行切片子卡、已有待复用工作树、或同工作区有其他在途任务时才切工作树。
    const hasExistingWt = asString(task.worktreePath).trim() !== ''
    const isSlice = asString(task.parentTaskId).trim() !== ''
    if (
      cfg.worktreeIsolationMode === 'auto' &&
      !hasExistingWt &&
      !isSlice &&
      !hasOtherWorkspaceTaskInFlight(rt.state, task.id, baseCwd)
    ) {
      return { isolated: false, reason: 'auto-single-task' }
    }

    const argCwd = asString(args.cwd).trim()
    if (
      argCwd !== '' &&
      normalizePathForCompare(argCwd) !== normalizePathForCompare(baseCwd) &&
      normalizePathForCompare(argCwd) !== normalizePathForCompare(asString(task.worktreePath))
    ) {
      return { isolated: false, reason: 'explicit-custom-cwd' }
    }

    const repoInfo = resolveGitRepoInfo(baseCwd, { fresh: true })
    if (!repoInfo) return { isolated: false, reason: 'not-git-repo' }

    const wt = ensureTaskWorktree(rt, task, repoInfo)
    if (!wt || !wt.worktreePath) return { isolated: false, reason: 'unavailable' }

    if (exec && typeof exec === 'object') {
      let nextArgs = isPlainObject(exec.arguments) ? exec.arguments : {}
      if (Object.isFrozen(nextArgs)) nextArgs = { ...nextArgs }
      nextArgs.cwd = wt.worktreePath
      const notice =
        '[隔离工作树已启用] 当前子任务在独立 Git Worktree 中执行：' +
        wt.worktreePath +
        '（分支：' +
        wt.branch +
        '，主工作区：' +
        repoInfo.repoRoot +
        '）。主仓依赖（node_modules / .venv）已通过软链共享，可直接在当前目录读写文件与运行单测；请勿删除软链依赖目录，也请勿跨目录修改主工作区文件。'
      if (typeof nextArgs.prompt === 'string') {
        if (!nextArgs.prompt.includes('[隔离工作树已启用]')) {
          nextArgs.prompt = notice + '\n\n' + nextArgs.prompt
        }
      } else if (Array.isArray(nextArgs.prompt)) {
        if (!subagentPromptText(nextArgs).includes('[隔离工作树已启用]')) {
          nextArgs.prompt = [{ type: 'text', text: notice }, ...nextArgs.prompt]
        }
      }
      exec.arguments = nextArgs
    }

    return { isolated: true, worktreePath: wt.worktreePath, branch: wt.branch, reused: wt.reused }
  } catch (error) {
    console.warn('[taskboard] 创建 Git Worktree 失败，退回主工作区执行：' + describeError(error))
    return { isolated: false, reason: 'error', error: describeError(error) }
  }
}

/**
 * 注册 §1.8（0.2.4）的**派发前强制建卡闸门**（`tools/pre-execute`）。
 *
 * 这是「没有卡片就不能派发」的硬约束：`tools/pre-execute` 是 tools 管线在**启动工具体之前**的
 * allow/deny 策略瀑布；这里只拦 `exec.name === 'subagent'` 且调用方预设有 `taskboard-dispatch`
 * 的派发（worker 自己的 subagent 调用 / 普通会话派子 Agent 一律 `next()` 放行）。
 * 返回 `{kind:'deny'}` 时工具体不会执行 → worker 不会启动，模型看到可操作错误。
 *
 * 注意：非本闸门的调用必须 `return next()`（waterfall 里不调用 next 会截断后面所有策略）。
 * @returns {boolean} 是否注册成功
 */
export function registerLeadDispatchGate(ctx, rt) {
  if (!ctx || typeof ctx.on !== 'function') {
    console.warn('[taskboard] ctx.on 不可用，跳过派发强制建卡闸门')
    return false
  }
  ctx.on(
    'tools/pre-execute',
    (exec, next) => {
      if (typeof next !== 'function') return { kind: 'allow' }
      if (!exec || exec.name !== 'subagent') return next()
      try {
        const agent = exec.agent
        if (!agent) return next()
        // 只拦工作区组长（taskboard-dispatch）的派发；worker / 普通会话的子 Agent 调用不受影响。
        if (sessionPresetOfContext(rt.ctx, agent) !== DISPATCH_PRESET_ID) return next()
        const outcome = prepareLeadDispatch(rt, { agent, exec, args: exec.arguments })
        if (!outcome.ok) {
          return {
            kind: 'deny',
            reason: outcome.message,
            info: { name: 'TaskboardDispatchError', code: outcome.reason === 'write-failed' ? 'internal' : 'bad-request' },
          }
        }
        // v0.3.2：卡片已准备好、worker 即将启动——这是「派发者出现」的时刻。
        // 工作区没有组长 / 组长已归档 → 把当前派单会话登记为组长，避免轮询再新建一个组长窗口。
        adoptWorkspaceLead(rt, agent, exec.arguments, { taskId: outcome.taskId })
        // v0.5.0：按需挂载独立 Git Worktree，自动重写 worker 的 cwd 与隔离说明（注意在 adoptWorkspaceLead 之后执行，不覆盖组长主工作区路径）。
        attachDispatchWorktree(rt, agent, outcome.taskId, exec)
        return next()
      } catch (error) {
        const message =
          '派发已中止：看板卡片准备失败（' + describeError(error) + '）。没有卡片不会启动 worker；请修复看板后重试。'
        recordLeadAutoError(rt, message)
        return { kind: 'deny', reason: message, info: { name: 'TaskboardDispatchError', code: 'internal' } }
      }
    },
    { global: true },
  )
  return true
}

/** 冷会话唤醒失败的负缓存时长（5 分钟）。 */
const REVIVE_RETRY_MS = 5 * 60 * 1000

/**
 * 把「创建任务的对话」从冷会话唤醒成 live agent（Web 端官方路径 sessionController.resolveAgent，
 * 与 UI 打开会话时的物化一致，带并发去重）。这样从历史会话右栏加的任务也能回到那个对话执行。
 * @returns {Promise<boolean>} 是否成功拿到 live agent
 */
async function reviveSessionAgent(rt, sessionId) {
  if (!sessionId) return false
  if (!rt.reviveFailures) rt.reviveFailures = new Map()
  const failedAt = rt.reviveFailures.get(sessionId)
  if (failedAt !== undefined && Date.now() - failedAt < REVIVE_RETRY_MS) return false
  const controller = typeof rt.ctx.get === 'function' ? rt.ctx.get('sessionController') : undefined
  if (!controller || typeof controller.resolveAgent !== 'function') return false
  try {
    const result = await controller.resolveAgent(sessionId)
    if (result && result.agent) {
      rt.reviveFailures.delete(sessionId)
      return true
    }
    const code = result && result.error && result.error.code ? result.error.code : 'unknown'
    rt.reviveFailures.set(sessionId, Date.now())
    console.warn('[taskboard] 唤醒会话 ' + sessionId + ' 失败：' + code)
    return false
  } catch (error) {
    rt.reviveFailures.set(sessionId, Date.now())
    console.warn('[taskboard] 唤醒会话 ' + sessionId + ' 异常：' + describeError(error))
    return false
  }
}

function stopPolling(rt) {
  if (rt.timer) {
    try {
      rt.timer()
    } catch {
      /* disposer 已失效 */
    }
    rt.timer = null
  }
  rt.poll.running = false
}

/** 定时器的执行函数：防重入 + 用 withoutInitiator 避免把看板工作记到某个 Agent 的因果链上。 */
function pollTick(rt) {
  if (rt.polling) return
  rt.polling = true
  const run = () => {
    tick(rt)
      .catch((error) => console.warn('[taskboard] 轮询异常：' + describeError(error)))
      .finally(() => {
        rt.polling = false
      })
  }
  try {
    const agents = typeof rt.ctx.get === 'function' ? rt.ctx.get('agents') : undefined
    if (agents && typeof agents.withoutInitiator === 'function') {
      agents.withoutInitiator(run)
      return
    }
  } catch {
    /* withoutInitiator 不可用时退化为普通调用 */
  }
  run()
}

/**
 * 启动/重建轮询定时器。
 * 兼容 DSH 0.4.0+（`std:timer` 服务）、DSH 0.2/0.3（`timer` 服务 / `ctx.interval`）与裸 Node 退化 `setInterval`；
 * `apply()` 已通过 `ctx.effect` 托管 `stopPolling(runtime)`，卸载时自动清理。
 */
function startPolling(rt) {
  stopPolling(rt)
  const interval = normalizeConfig(rt.state.config).pollIntervalMs
  rt.poll.running = true
  rt.polling = false
  try {
    const timerSvc = serviceOf(rt.ctx, 'std:timer') || serviceOf(rt.ctx, 'timer')
    if (timerSvc && typeof timerSvc.interval === 'function') {
      rt.timer = timerSvc.interval(() => pollTick(rt), interval)
      return
    }
    if (rt.ctx && typeof rt.ctx.interval === 'function') {
      rt.timer = rt.ctx.interval(() => pollTick(rt), interval)
      return
    }
  } catch {
    /* 无 timer 服务或未注入时静默退化为 setInterval（由 ctx.effect 清理） */
  }
  const handle = setInterval(() => pollTick(rt), interval)
  if (typeof handle.unref === 'function') handle.unref()
  rt.timer = () => clearInterval(handle)
}

/* ------------------------------------------------------------------ *
 * 模型工具
 * ------------------------------------------------------------------ */

export const TASK_LIST_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['count', 'tasks'],
  properties: {
    count: { type: 'integer' },
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title', 'status'],
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'string', enum: [...STATUSES] },
          parentTaskId: { type: 'string' },
          dependsOn: { type: 'array', items: { type: 'string' } },
          note: { type: 'string' },
          assignee: { type: 'string' },
          result: { type: 'string' },
          updatedAt: { type: 'string' },
          needsUser: { type: 'boolean' },
          question: { type: 'string' },
          questionOptions: { type: 'array', items: { type: 'string' } },
          worktreePath: { type: 'string' },
          worktreeBranch: { type: 'string' },
          lastError: { type: 'string' },
        },
      },
    },
  },
}

/**
 * 面向模型的任务摘要（taskboard_list 的 tasks[] / taskboard_add / taskboard_update 的 task）。
 *
 * 这里的键必须全部在 output.schema 里声明：dsh tools 管线在 execute() 成功返回之后才校验 canonical
 * output，而两个 output.schema 都是 additionalProperties:false 的封闭契约——多带一个未声明字段就会抛
 * ToolOutputError（INVALID_TOOL_OUTPUT），此时 execute() 的副作用（写盘 / 状态迁移）已经生效，
 * 模型侧却只看到调用失败。UI 专用字段（dispatchedSessionId / sessionId / cwd / v0.2.9 的
 * workerSessionId / workerRunState 等）由 buildSnapshot() 的完整任务对象提供，不要加进 taskBrief。
 * 回归测试见 test/host.test.mjs。
 */
export function taskBrief(task) {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    parentTaskId: task.parentTaskId || '',
    dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn.slice() : [],
    note: task.note || '',
    assignee: task.assignee || '',
    result: task.result || '',
    updatedAt: task.updatedAt,
    // v0.2.2（§1.9）：flagged 任务必须在模型工具输出里可见，组长才能确认自己在等什么。
    needsUser: task.needsUser === true,
    question: task.question || '',
    questionOptions: Array.isArray(task.questionOptions) ? task.questionOptions.slice() : [],
    // v0.5.0：隔离工作树路径与分支，供组长判断是否需调 taskboard_merge_worktree 合入主工作区。
    worktreePath: task.worktreePath || '',
    worktreeBranch: task.worktreeBranch || '',
    // v0.5.2：故障原因必须对模型可见——中断（aborted）/ 合入冲突等只写 lastError、状态保持 doing 时，
    // 组长从 taskboard_list 就能看出「卡片为什么没动」，不再出现「活干完了、状态没变、也没提示」。
    lastError: task.lastError || '',
  }
}

function renderTaskList(value) {
  if (value.count === 0) return [{ type: 'text', text: '看板没有匹配的任务。' }]
  const lines = ['看板任务（' + value.count + ' 条）：']
  for (const task of value.tasks) {
    const bits = ['[' + task.status + ']', task.id]
    if (task.parentTaskId) bits.push('(父:' + task.parentTaskId + ')')
    if (Array.isArray(task.dependsOn) && task.dependsOn.length > 0) {
      bits.push('(依赖:' + task.dependsOn.join(',') + ')')
    }
    bits.push(task.title)
    if (task.assignee) bits.push('@' + task.assignee)
    lines.push('- ' + bits.join(' '))
    if (task.worktreePath) lines.push('  隔离工作树：' + task.worktreePath + (task.worktreeBranch ? ' (' + task.worktreeBranch + ')' : ''))
    if (task.note) lines.push('  备注：' + task.note)
    if (task.result) lines.push('  结论：' + task.result)
    // v0.5.2：异常（aborted / 合入冲突等）必须出现在模型工具输出里，否则外部只看得到「卡在 doing」。
    if (task.lastError) lines.push('  最近异常：' + task.lastError)
    if (task.needsUser) lines.push('  待用户回答：' + task.question)
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

function renderTaskOne(prefix, task) {
  const head =
    prefix +
    task.id +
    ' [' +
    task.status +
    ']' +
    (task.parentTaskId ? ' (父:' + task.parentTaskId + ')' : '') +
    (Array.isArray(task.dependsOn) && task.dependsOn.length > 0 ? ' (依赖:' + task.dependsOn.join(',') + ')' : '') +
    ' ' +
    task.title
  const lines = [head]
  if (task.worktreePath) lines.push('隔离工作树：' + task.worktreePath + (task.worktreeBranch ? ' (' + task.worktreeBranch + ')' : ''))
  if (task.note) lines.push('备注：' + task.note)
  if (task.result) lines.push('结论：' + task.result)
  if (task.lastError) lines.push('最近异常：' + task.lastError)
  if (task.needsUser) lines.push('待用户回答：' + task.question)
  const updatedMs = Date.parse(task.updatedAt)
  lines.push(
    '更新时间：' + (Number.isFinite(updatedMs) ? localStamp(updatedMs) : asString(task.updatedAt)),
  )
  return [{ type: 'text', text: lines.join('\n') }]
}

export const TASK_ONE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['task'],
  properties: {
    task: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'title', 'status'],
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        status: { type: 'string', enum: [...STATUSES] },
        parentTaskId: { type: 'string' },
        dependsOn: { type: 'array', items: { type: 'string' } },
        note: { type: 'string' },
        assignee: { type: 'string' },
        result: { type: 'string' },
        updatedAt: { type: 'string' },
        needsUser: { type: 'boolean' },
        question: { type: 'string' },
        questionOptions: { type: 'array', items: { type: 'string' } },
        worktreePath: { type: 'string' },
        worktreeBranch: { type: 'string' },
        lastError: { type: 'string' },
      },
    },
  },
}

export const TASK_MERGE_WORKTREE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'merged', 'noChanges', 'conflict', 'cleaned', 'branch', 'worktreePath', 'conflictFiles', 'summary'],
  properties: {
    id: { type: 'string' },
    merged: { type: 'boolean' },
    noChanges: { type: 'boolean' },
    conflict: { type: 'boolean' },
    cleaned: { type: 'boolean' },
    branch: { type: 'string' },
    worktreePath: { type: 'string' },
    conflictFiles: { type: 'array', items: { type: 'string' } },
    summary: { type: 'string' },
  },
}

/**
 * 注册三个模型工具。宿主级注册 = 全局可见（所有预设的 Agent 都能用），
 * 这也是「非派单模式也能往看板里塞任务」的实现方式。
 */
export function registerTools(toolCtx, rt) {
  const tools = toolCtx.tools
  if (!tools || typeof tools.register !== 'function') {
    console.warn('[taskboard] tools 服务不可用，跳过模型工具注册')
    return
  }
  tools.register({
    name: 'taskboard_list',
    description:
      '列出任务看板上的任务（默认全部状态：todo=待开始 / doing=进行中 / done=已完成 / archived=已归档）。' +
      '派单前用它确认要处理哪条任务；并行拆片（fan-out）时传 parentTaskId 只看该父任务名下的全部子卡进度；审核后用 taskboard_update 更新状态。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: {
          type: 'string',
          enum: [...STATUSES],
          description: '只看某一列；省略则返回全部状态。',
        },
        parentTaskId: {
          type: 'string',
          description: '可选：只看某条父任务（如 t-10）名下的切片 / 合并 / 验证子卡；省略不过滤。',
        },
      },
    },
    output: {
      schema: TASK_LIST_OUTPUT_SCHEMA,
      render: (_args, value) => renderTaskList(value),
    },
    execute(args) {
      reloadBoardIfStale(rt)
      const want = args && args.status !== undefined ? args.status : ''
      if (want !== '' && !STATUSES.includes(want)) throw new Error('非法状态：' + String(want))
      const wantParentRaw = args && typeof args.parentTaskId === 'string' ? args.parentTaskId.trim().toLowerCase() : ''
      if (wantParentRaw !== '' && !/^t-[0-9]{1,6}$/.test(wantParentRaw)) {
        throw new Error('非法 parentTaskId：' + String(args.parentTaskId))
      }
      const tasks = rt.state.tasks
        .filter((task) => (want === '' ? true : task.status === want))
        .filter((task) => (wantParentRaw === '' ? true : asString(task.parentTaskId).toLowerCase() === wantParentRaw))
        .map(taskBrief)
      return Promise.resolve({ count: tasks.length, tasks })
    },
  })
  tools.register({
    name: 'taskboard_add',
    description:
      '往任务看板添加一条待开始任务。用户口述的需求、你自己拆出来的后续任务都可以加进看板，' +
      '轮询器会把它派给任务所属工作区的常驻组长。title 必填，note 写验收标准或补充信息；' +
      'workspace 可选（工作区 id / 名称 / 绝对路径），用于从主会话往其它工作区派任务；' +
      'parentTaskId 可选（关联所属父任务 id，如 t-10）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['title'],
      properties: {
        title: { type: 'string', description: '任务标题（一句话，必填）' },
        note: { type: 'string', description: '备注：背景、范围、验收标准' },
        workspace: {
          type: 'string',
          description: '可选：任务所属工作区（工作区 id / 名称 / 绝对路径），省略则用当前会话工作区',
        },
        parentTaskId: {
          type: 'string',
          description: '可选：关联所属父任务 id（例如 t-10）',
        },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：前置依赖任务 id 列表（如 ["t-1", "t-2"]）；前置任务全部完成前本任务不会自动派发',
        },
      },
    },
    output: {
      schema: TASK_ONE_OUTPUT_SCHEMA,
      render: (_args, value) => renderTaskOne('已添加任务 ', value.task),
    },
    execute(args, exec) {
      reloadBoardIfStale(rt)
      const title = trimmed(args && args.title, MAX_TITLE_CHARS)
      if (title === '') throw new Error('title 不能为空')
      if (typeof (args && args.note) === 'string') assertNoteAttachments(args.note)
      const rawParent = args && typeof args.parentTaskId === 'string' ? args.parentTaskId.trim() : ''
      if (rawParent !== '' && !normalizeParentTaskId(rawParent)) {
        throw new Error('非法 parentTaskId：' + rawParent)
      }
      let sessionId = null
      let cwd = null
      try {
        const agent = exec && exec.agent
        if (agent && agent.session) {
          sessionId = typeof agent.session.id === 'string' ? agent.session.id : null
          const header = agent.session.header
          cwd = header && typeof header.cwd === 'string' ? header.cwd : null
        }
      } catch {
        /* 非 agent 调用时忽略 */
      }
      // v0.2.0：workspace 参数（§4.4）——绝对路径直接用，否则按注册表 id / 名称 / 路径解析。
      const workspaceArg = trimmed(args && args.workspace, 500)
      if (workspaceArg !== '') {
        const resolved = resolveWorkspaceTarget(workspaceArg, listWorkspaces(rt))
        if (resolved === '') throw new Error('未知工作区：' + workspaceArg)
        cwd = resolved
      }
      const task = addTask(rt.state, {
        title,
        note: args && args.note,
        source: 'agent',
        sessionId,
        cwd,
        parentTaskId: rawParent || null,
        dependsOn: args && args.dependsOn,
      })
      commitBoard(rt.state, rt.filePath)
      // v0.5.10：如果组长刚用 send_message 复用过 worker 对话（消息先于建卡），在这里补绑。
      // 此时卡片还是 todo：只有组长紧接着 taskboard_update 置 doing 时才真正绑定（见下方 update 工具）。
      applyLeadSendIntentToTask(rt, task, exec)
      return Promise.resolve({ task: taskBrief(task) })
    },
  })
  tools.register({
    name: 'taskboard_update',
    description:
      '更新看板任务：置为 doing（已派发）、done（审核通过）、todo（打回重做）、archived（归档）；' +
      '也可以用 result 写审核结论、lastError 写故障或阻塞原因（传空串清空，提问不要写进 lastError）。' +
      'assignee 只写子 Agent 的 label / 名字（自由文本），**不要写会话 id**——' +
      '执行会话 id 由宿主记在 workerSessionId，模型写不进去。状态迁移非法时会返回错误。' +
      '需要用户决策时用 needsUser:true + question（可选 questionOptions 选项）在任务上提问，' +
      '看板会把它放进「待你处理」并通知用户回答；needsUser:false 取消提问（问题字段清空，回答留档）。' +
      '任务已归档时不能再提问（返回 conflict）：需要用户拍板请先重开该任务或新建一条任务。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: '任务 id，例如 t-3' },
        status: { type: 'string', enum: [...STATUSES], description: '目标状态' },
        result: { type: 'string', description: '审核结论 / 子 Agent 汇报摘要' },
        assignee: { type: 'string', description: '子 Agent 的 label / 名字（自由文本；不要写会话 id）' },
        note: { type: 'string', description: '备注（覆盖原备注）' },
        lastError: {
          type: 'string',
          description: '故障或阻塞原因（派发失败 / 缺少工作目录 / worker 异常；传空串可清空，不要写向用户的提问）',
        },
        needsUser: {
          type: 'boolean',
          description: '是否在等用户回复：true 时必须同时给 question；false 取消提问',
        },
        question: { type: 'string', description: '需要用户决策的问题（≤500 字；给 question 即进入待你处理）' },
        questionOptions: {
          type: 'array',
          items: { type: 'string' },
          description: '可选答案（最多 4 个，每个 ≤80 字；用户可以在看板上点选）',
        },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：覆盖设置前置依赖任务 id 列表（传空数组 [] 清空前置依赖）',
        },
      },
    },
    output: {
      schema: TASK_ONE_OUTPUT_SCHEMA,
      render: (_args, value) => renderTaskOne('已更新任务 ', value.task),
    },
    async execute(args, exec) {
      if (!args || !args.id) throw new Error('缺少任务 id')
      reloadBoardIfStale(rt)
      const patch = {}
      // v0.2.9（§2）：`workerSessionId` / `workerRunState` 是宿主独占字段，**不在白名单里**——
      // 模型即使传了也进不了 patch（`parameters.additionalProperties:false` 还会在入参校验阶段拒绝），
      // `applyTaskUpdate` 也不读这两个键，所以任务字段绝不会被模型改写。
      for (const key of [
        'status',
        'result',
        'assignee',
        'note',
        'lastError',
        'needsUser',
        'question',
        'questionOptions',
        'dependsOn',
      ]) {
        if (args[key] !== undefined) patch[key] = args[key]
      }
      // §1.9：提问的会话 id（askedBy）由宿主补，模型不能伪造别的会话。
      if (args.needsUser === true || args.question !== undefined) {
        try {
          const agent = exec && exec.agent
          if (agent && agent.session && typeof agent.session.id === 'string') patch.askedBy = agent.session.id
        } catch {
          /* 非 agent 调用时忽略 */
        }
      }
      if (typeof patch.note === 'string') assertNoteAttachments(patch.note)
      // §1.8（0.2.4）：组长把轮询投递任务置 doing = 即将为它启动 worker 的意图。必须在
      // applyTaskUpdate **之前**记（用任务更新前的字段判断「还没挂 worker」），供派发闸门一次性认领。
      if (patch.status === 'doing') {
        try {
          const agent = exec && exec.agent
          if (agent) noteLeadDispatchIntent(rt, agent, args.id)
        } catch {
          /* 意图只是加速认领；记录失败不影响更新本身 */
        }
      }
      const task = applyTaskUpdate(rt.state, args.id, patch)
      commitBoard(rt.state, rt.filePath)
      // v0.5.10：组长把卡片置 doing 时，若刚用 send_message 复用 worker 对话，顺手绑定该执行会话。
      applyLeadSendIntentToTask(rt, task, exec)
      // v0.13.3：若任务被归档且为 MCP 直连 Worker 任务，联动自动归档对应 Worker 对话。
      if (task.status === 'archived') await archiveDirectWorkerSessions(rt, [task])
      // 任务刚变成 done（或从 done 重开）：顺手尝试 flush 完成回执（§1.6 flush 时机）。
      await flushReceipts(rt)
      return { task: taskBrief(task) }
    },
  })
  tools.register({
    name: 'taskboard_merge_worktree',
    description:
      '将看板任务（或并行切片子卡）关联的隔离 Git Worktree 改动以**逐文件三方合并**（base = merge-base、' +
      'ours = 主工作区当前文件、theirs = 工作树快照）合入主工作区，成功后自动回收临时 Worktree 目录与分支。' +
      '**绝不覆盖或删除主工作区未提交文件**：worker 侧删除只在「主仓 HEAD 有该文件且主工作区仍逐字节等于 HEAD」时执行，' +
      'worker 侧新增遇到主工作区同路径已有文件一律不覆盖，依赖软链目录下的路径一律不动，二进制 / 类型变化 / 文本冲突交回人处理；' +
      '**冲突时不整段放弃：无冲突文件先合入，冲突文件在主工作区保持原样（绝不写入），隔离工作树保留，交组长介入处理**。' +
      '当 taskboard_list 中卡片 worktreePath 非空时，组长在审核通过置 done 前（或波次合并阶段）必须调用本工具合入主工作区；' +
      '若返回 conflict:true，按 conflictFiles 手工处理冲突文件（其余无冲突文件已合入），处理完重跑本工具即可完成合入与回收；' +
      '也可传 discardOnly:true 直接回收临时工作树。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: '任务或子卡 id，例如 t-12' },
        cleanup: {
          type: 'boolean',
          description: '可选：合入成功后是否立即删除临时 Worktree 与分支（默认 true）',
        },
        discardOnly: {
          type: 'boolean',
          description: '可选：设为 true 时不合入改动，直接卸载依赖软链并回收该任务的临时 Worktree 与分支（用于手动解冲突后清理或废弃切片）',
        },
      },
    },
    output: {
      schema: TASK_MERGE_WORKTREE_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    execute(args) {
      if (!args || !args.id) throw new Error('缺少任务 id')
      reloadBoardIfStale(rt)
      const outcome = mergeAndCleanupTaskWorktree(rt, args.id, {
        cleanup: args.cleanup !== false,
        discardOnly: args.discardOnly === true,
      })
      return Promise.resolve(outcome)
    },
  })
  const assertNotWorkerForSchedule = (exec) => {
    const agent = exec && exec.agent
    if (!agent) return
    const preset = sessionPresetOfContext(rt && rt.ctx, agent)
    if (preset === WORKER_PRESET_ID) {
      throw new Error('无权操作定时 SOP：仅工作区组长或主对话可管理定时 SOP，worker 子 Agent 不允许读写定时计划')
    }
  }
  const callerCwdOf = (exec) => {
    try {
      const header = exec && exec.agent && exec.agent.session && exec.agent.session.header
      return header && typeof header.cwd === 'string' && header.cwd.trim() !== '' ? header.cwd.trim() : null
    } catch {
      return null
    }
  }
  tools.register({
    name: 'taskboard_schedule_list',
    description:
      '列出定时 SOP 任务（含触发周期、执行方式、执行流程 steps、独立验证标准 verify、验证失败策略 onVerifyFail、启停状态与下次执行时间）。' +
      '默认仅列出当前工作区的定时 SOP（传 allWorkspaces:true 看全部）；仅工作区组长与主对话可调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        enabledOnly: { type: 'boolean', description: '可选：设为 true 时只返回启用中的定时 SOP' },
        allWorkspaces: { type: 'boolean', description: '可选：设为 true 时返回所有工作区的定时 SOP（默认只看当前工作区）' },
      },
    },
    output: {
      schema: SCHEDULE_LIST_OUTPUT_SCHEMA,
      render: (_args, value) => renderScheduleList(value),
    },
    execute(args, exec) {
      assertNotWorkerForSchedule(exec)
      reloadBoardIfStale(rt)
      const list = Array.isArray(rt.state.schedules) ? rt.state.schedules : []
      const enabledOnly = Boolean(args && args.enabledOnly)
      const allWorkspaces = Boolean(args && args.allWorkspaces)
      const currentCwd = callerCwdOf(exec)
      const filtered = list
        .filter((item) => (!enabledOnly ? true : item && item.enabled !== false))
        .filter((item) => {
          if (allWorkspaces || !currentCwd) return true
          return !item.cwd || normalizePathForCompare(item.cwd) === normalizePathForCompare(currentCwd)
        })
        .map(scheduleBrief)
      return Promise.resolve({ count: filtered.length, schedules: filtered })
    },
  })
  tools.register({
    name: 'taskboard_schedule_save',
    description:
      '创建或修改一条结构化定时 SOP 任务（传 id 则修改已有 SOP，省略 id 则新建）。' +
      '推荐同时写清 steps（执行流程）、verify（独立验证标准/命令）与 onVerifyFail（验证不通过策略：needs-user=进待你处理告警[默认]、retry-once=自动重试1次后仍失败则告警、record-error=仅记异常）。' +
      '仅在用户明确提出需求或确认后调用；worker 子 Agent 无权调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '可选：已有定时任务 id（如 s-1）；传入表示修改，省略表示新建' },
        title: { type: 'string', description: '定时任务名称（新建时必填）' },
        sopId: { type: 'string', description: '可选：关联的 SOP 流程库 id（如 sop-1）；关联后定时触发会自动执行该 SOP 的最新步骤与验证标准；传空串解除关联' },
        steps: { type: 'string', description: '可选：自定义执行流程（未关联 sopId 时使用）' },
        verify: { type: 'string', description: '独立验证标准：执行完后必须逐项核验的指标、检查项或校验命令' },
        onVerifyFail: {
          type: 'string',
          enum: [...SCHEDULE_FAIL_POLICIES],
          description: '验证不通过处理策略：needs-user（进入待你处理告警，默认）| retry-once（自动返工重试1次，仍失败则告警）| record-error（仅写异常留档）',
        },
        note: { type: 'string', description: '可选：补充背景或注意事项' },
        kind: { type: 'string', enum: [...SCHEDULE_KINDS], description: '触发方式：interval（每隔 N 分钟，默认）或 daily（每天固定 HH:MM）' },
        intervalMinutes: { type: 'integer', description: '每隔多少分钟执行一次（1..10080，默认 30）' },
        dailyTime: { type: 'string', description: '每天固定执行时间 HH:MM（24 小时制，默认 09:00）' },
        executionMode: {
          type: 'string',
          enum: [...SCHEDULE_EXECUTION_MODES],
          description: '执行方式：lead（建卡交工作区组长派单与验收，默认）或 direct-worker（直连纯 Worker 执行并由宿主校验结果）',
        },
        enabled: { type: 'boolean', description: '是否启用（默认 true）' },
        skipIfActive: { type: 'boolean', description: '上轮任务仍在 todo/doing 时是否自动跳过本轮（默认 true）' },
        workspace: { type: 'string', description: '可选：目标工作区（id / 名称 / 绝对路径）；省略则使用当前会话工作区' },
      },
    },
    output: {
      schema: SCHEDULE_ONE_OUTPUT_SCHEMA,
      render: (_args, value) => renderScheduleOne(value.action === 'updated' ? '已更新定时 SOP ' : '已创建定时 SOP ', value.schedule),
    },
    execute(args, exec) {
      assertNotWorkerForSchedule(exec)
      reloadBoardIfStale(rt)
      const input = isPlainObject(args) ? args : {}
      for (const field of ['steps', 'verify', 'note']) {
        if (typeof input[field] === 'string') assertNoteAttachments(input[field])
      }
      let resolvedCwd = undefined
      const workspaceArg = trimmed(input.workspace, 500)
      if (workspaceArg !== '') {
        const hit = resolveWorkspaceTarget(workspaceArg, listWorkspaces(rt))
        if (hit === '') throw new Error('未知工作区：' + workspaceArg)
        resolvedCwd = hit
      }
      const existingId = trimmed(input.id, 40)
      if (existingId !== '') {
        const patch = {}
        for (const key of [
          'title',
          'sopId',
          'steps',
          'verify',
          'onVerifyFail',
          'note',
          'kind',
          'intervalMinutes',
          'dailyTime',
          'executionMode',
          'enabled',
          'skipIfActive',
        ]) {
          if (input[key] !== undefined) patch[key] = input[key]
        }
        if (resolvedCwd !== undefined) patch.cwd = resolvedCwd
        const updated = applyScheduleUpdate(rt.state, existingId, patch)
        commitBoard(rt.state, rt.filePath)
        return Promise.resolve({ action: 'updated', schedule: scheduleBrief(updated) })
      }
      const cwd = resolvedCwd !== undefined ? resolvedCwd : callerCwdOf(exec)
      const created = addSchedule(rt.state, {
        title: input.title,
        sopId: input.sopId,
        steps: input.steps,
        verify: input.verify,
        onVerifyFail: input.onVerifyFail,
        note: input.note,
        kind: input.kind,
        intervalMinutes: input.intervalMinutes,
        dailyTime: input.dailyTime,
        executionMode: input.executionMode,
        enabled: input.enabled,
        skipIfActive: input.skipIfActive,
        cwd,
      })
      commitBoard(rt.state, rt.filePath)
      return Promise.resolve({ action: 'created', schedule: scheduleBrief(created) })
    },
  })
  tools.register({
    name: 'taskboard_schedule_delete',
    description: '删除一条定时 SOP 计划（不影响已经生成的历史任务卡）。仅工作区组长与主对话可调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: '定时 SOP id，例如 s-1' },
      },
    },
    output: {
      schema: SCHEDULE_DELETE_OUTPUT_SCHEMA,
      render: (_args, value) => renderScheduleOne('已删除定时 SOP ', value.deleted),
    },
    execute(args, exec) {
      assertNotWorkerForSchedule(exec)
      reloadBoardIfStale(rt)
      const deleted = deleteSchedule(rt.state, args && args.id)
      commitBoard(rt.state, rt.filePath)
      return Promise.resolve({ deleted: scheduleBrief(deleted) })
    },
  })
  tools.register({
    name: 'taskboard_schedule_run',
    description: '立即手动执行一次指定定时 SOP（无视下次触发时间与暂停状态，立即建卡或拉起直连 Worker）。仅工作区组长与主对话可调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: '定时 SOP id，例如 s-1' },
      },
    },
    output: {
      schema: SCHEDULE_RUN_OUTPUT_SCHEMA,
      render: (_args, value) => [
        {
          type: 'text',
          text:
            '已立即触发定时 SOP ' +
            value.schedule.id +
            '「' +
            value.schedule.title +
            '」' +
            (value.task ? ' → 任务 ' + value.task.id : ''),
        },
      ],
    },
    async execute(args, exec) {
      assertNotWorkerForSchedule(exec)
      reloadBoardIfStale(rt)
      const schedule = findSchedule(rt.state, args && args.id)
      const outcome = await executeScheduleOnce(rt, schedule, { manual: true })
      if (outcome.task && outcome.task.status === 'todo') {
        tick(rt, { taskId: outcome.task.id }).catch(() => {
          /* ignore immediate tick failure */
        })
      }
      return {
        schedule: scheduleBrief(outcome.schedule),
        ...(outcome.task ? { task: taskBrief(outcome.task) } : {}),
        taskId: outcome.task ? outcome.task.id : '',
        skipped: Boolean(outcome.skipped),
      }
    },
  })
  tools.register({
    name: 'taskboard_sop_list',
    description:
      '列出 SOP 流程库目录（id、名称、适用场景 when、作用域与是否含独立验证）。' +
      '日常任务或用户提需求时可用本工具核对是否存在匹配的 SOP 流程；默认返回全局 SOP + 当前工作区 SOP（传 allWorkspaces:true 看全部）。仅工作区组长与主对话可调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        enabledOnly: { type: 'boolean', description: '可选：设为 true 时只返回启用中的 SOP' },
        allWorkspaces: { type: 'boolean', description: '可选：设为 true 时返回所有工作区的 SOP' },
      },
    },
    output: {
      schema: SOP_LIST_OUTPUT_SCHEMA,
      render: (_args, value) => renderSopList(value),
    },
    execute(args, exec) {
      assertNotWorkerForSchedule(exec)
      reloadBoardIfStale(rt)
      const list = Array.isArray(rt.state.sops) ? rt.state.sops : []
      const enabledOnly = Boolean(args && args.enabledOnly)
      const allWorkspaces = Boolean(args && args.allWorkspaces)
      const currentCwd = callerCwdOf(exec)
      const filtered = list
        .filter((item) => (!enabledOnly ? true : item && item.enabled !== false))
        .filter((item) => {
          if (allWorkspaces || !currentCwd) return true
          return !item.cwd || normalizePathForCompare(item.cwd) === normalizePathForCompare(currentCwd)
        })
        .map(sopBrief)
      return Promise.resolve({ count: filtered.length, sops: filtered })
    },
  })
  tools.register({
    name: 'taskboard_sop_get',
    description: '按 id 读取单条 SOP 的完整执行流程（steps）、独立验证标准（verify）与验证不通过处理策略（onVerifyFail）。当判断当前任务命中某条 SOP 时调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'SOP id，例如 sop-1' },
      },
    },
    output: {
      schema: SOP_GET_OUTPUT_SCHEMA,
      render: (_args, value) => renderSopOne('SOP 详情 ', value.sop),
    },
    execute(args, exec) {
      assertNotWorkerForSchedule(exec)
      reloadBoardIfStale(rt)
      const sop = findSop(rt.state, args && args.id)
      return Promise.resolve({ sop: sopBrief(sop) })
    },
  })
  tools.register({
    name: 'taskboard_sop_save',
    description:
      '创建或修改一条 SOP 标准作业流程（传 id 为修改，省略 id 为新建）。' +
      '写清 title（名称）、when（适用场景/触发条件）、steps（执行步骤）、verify（独立验证标准）与 onVerifyFail（失败策略）。' +
      '仅在用户明确提出需求或确认沉淀经验时调用；worker 子 Agent 无权调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '可选：已有 SOP id（如 sop-1）；传入表示修改，省略表示新建' },
        title: { type: 'string', description: 'SOP 名称（新建必填）' },
        when: { type: 'string', description: '适用场景 / 触发条件（简短说明哪类任务应按此 SOP 执行）' },
        steps: { type: 'string', description: '执行流程步骤' },
        verify: { type: 'string', description: '独立验证标准或校验命令' },
        onVerifyFail: {
          type: 'string',
          enum: [...SCHEDULE_FAIL_POLICIES],
          description: '验证不通过处理策略：needs-user（默认）| retry-once | record-error',
        },
        enabled: { type: 'boolean', description: '是否启用（默认 true）' },
        global: { type: 'boolean', description: '设为 true 表示全局通用 SOP（跨所有工作区可用）；省略或 false 时新建默认绑定当前工作区' },
        workspace: { type: 'string', description: '可选：指定所属工作区（id / 名称 / 绝对路径）' },
      },
    },
    output: {
      schema: SOP_ONE_OUTPUT_SCHEMA,
      render: (_args, value) => renderSopOne(value.action === 'updated' ? '已更新 SOP ' : '已创建 SOP ', value.sop),
    },
    execute(args, exec) {
      assertNotWorkerForSchedule(exec)
      reloadBoardIfStale(rt)
      const input = isPlainObject(args) ? args : {}
      for (const field of ['steps', 'verify', 'when']) {
        if (typeof input[field] === 'string') assertNoteAttachments(input[field])
      }
      let resolvedCwd = undefined
      if (input.global === true) {
        resolvedCwd = null
      } else {
        const workspaceArg = trimmed(input.workspace, 500)
        if (workspaceArg !== '') {
          const hit = resolveWorkspaceTarget(workspaceArg, listWorkspaces(rt))
          if (hit === '') throw new Error('未知工作区：' + workspaceArg)
          resolvedCwd = hit
        }
      }
      const existingId = trimmed(input.id, 40)
      if (existingId !== '') {
        const patch = {}
        for (const key of ['title', 'when', 'steps', 'verify', 'onVerifyFail', 'enabled']) {
          if (input[key] !== undefined) patch[key] = input[key]
        }
        if (resolvedCwd !== undefined) patch.cwd = resolvedCwd
        const updated = applySopUpdate(rt.state, existingId, patch)
        commitBoard(rt.state, rt.filePath)
        return Promise.resolve({ action: 'updated', sop: sopBrief(updated) })
      }
      const cwd = resolvedCwd !== undefined ? resolvedCwd : callerCwdOf(exec)
      const created = addSop(rt.state, {
        title: input.title,
        when: input.when,
        steps: input.steps,
        verify: input.verify,
        onVerifyFail: input.onVerifyFail,
        enabled: input.enabled,
        cwd,
      })
      commitBoard(rt.state, rt.filePath)
      return Promise.resolve({ action: 'created', sop: sopBrief(created) })
    },
  })
  tools.register({
    name: 'taskboard_sop_delete',
    description: '删除一条 SOP 流程库条目。仅工作区组长与主对话可调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'SOP id，例如 sop-1' },
      },
    },
    output: {
      schema: SOP_DELETE_OUTPUT_SCHEMA,
      render: (_args, value) => renderSopOne('已删除 SOP ', value.deleted),
    },
    execute(args, exec) {
      assertNotWorkerForSchedule(exec)
      reloadBoardIfStale(rt)
      const deleted = deleteSop(rt.state, args && args.id)
      commitBoard(rt.state, rt.filePath)
      return Promise.resolve({ deleted: sopBrief(deleted) })
    },
  })
  console.log(
    '[taskboard] 模型工具已注册：taskboard_list / taskboard_add / taskboard_update / taskboard_merge_worktree / taskboard_sop_* / taskboard_schedule_*',
  )
}

/* ------------------------------------------------------------------ *
 * v0.6.0：直连 Worker 执行引擎（绕过 DSH 组长）+ 内置 Streamable HTTP MCP Server
 * ------------------------------------------------------------------ */

function directWorkerStore(rt) {
  if (!(rt.directWorkers instanceof Map)) rt.directWorkers = new Map()
  return rt.directWorkers
}

function taskWaiterStore(rt) {
  if (!(rt.taskWaiters instanceof Set)) rt.taskWaiters = new Set()
  return rt.taskWaiters
}

/** 唤醒所有正在 `wait_tasks` 的挂起等待者。 */
export function notifyTaskWaiters(rt) {
  if (!rt || !(rt.taskWaiters instanceof Set) || rt.taskWaiters.size === 0) return
  for (const wake of Array.from(rt.taskWaiters)) {
    try {
      wake()
    } catch {
      /* ignore waiter error */
    }
  }
}

/** 从 assistant content blocks 或字符串提取纯文本结论。 */
function extractAssistantBlocksText(content) {
  if (typeof content === 'string') return truncateNote(content, MAX_NOTE_CHARS)
  if (!Array.isArray(content)) return ''
  const text = content
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter((part) => part !== '')
    .join('\n')
    .trim()
  return truncateNote(text, MAX_NOTE_CHARS)
}

/** 从 `agent.session` 的已提交事件流里兜底读取最后一条非空 `assistant/message` 文本。 */
function extractLastAssistantTextFromSession(session) {
  try {
    const events = session && (Array.isArray(session.events) ? session.events : typeof session.listEvents === 'function' ? session.listEvents() : null)
    if (!Array.isArray(events)) return ''
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (!ev || ev.type !== 'assistant/message') continue
      const content = ev.data && ev.data.message && ev.data.message.content
      const text = extractAssistantBlocksText(content)
      if (text !== '') return text
    }
  } catch {
    /* best-effort fallback */
  }
  return ''
}

function buildDirectWorkerPrompt(prompt, wt, repoRoot) {
  if (!wt || !wt.worktreePath) return prompt
  const notice =
    '[隔离工作树已启用] 当前任务在独立 Git Worktree 中执行：' +
    wt.worktreePath +
    '（分支：' +
    wt.branch +
    '，主工作区：' +
    repoRoot +
    '）。主仓依赖（node_modules / .venv）已通过软链共享，可直接在当前目录读写文件与运行单测；请勿删除软链依赖目录，也请勿跨目录修改主工作区文件。'
  return prompt.includes('[隔离工作树已启用]') ? prompt : notice + '\n\n' + prompt
}

/**
 * v0.6.0：直连启动一个纯 `taskboard-worker` 会话执行任务（完全绕过 DSH 工作区组长大脑）。
 * 适用于外部大脑（Claude Code / Antigravity 等经 MCP）直接将 DSH 当作并行 Worktree 执行引擎。
 */
export async function dispatchDirectWorkerTask(rt, input, now = Date.now()) {
  if (!isPlainObject(input)) throw new BoardError('bad-request', '参数必须是对象')
  reloadBoardIfStale(rt)
  const title = trimmed(input.title, MAX_TITLE_CHARS)
  if (title === '') throw new BoardError('bad-request', 'title 不能为空')
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
  if (prompt === '') throw new BoardError('bad-request', 'prompt 不能为空')
  const rawCwd = typeof input.cwd === 'string' ? input.cwd.trim() : ''
  if (rawCwd === '') throw new BoardError('bad-request', 'cwd 不能为空（请传工作区绝对路径、名称或 id）')
  const resolvedCwd = resolveWorkspaceTarget(rawCwd, listWorkspaces(rt))
  if (resolvedCwd === '') throw new BoardError('bad-request', '未知工作区：' + rawCwd)

  const controller = serviceOf(rt.ctx, 'sessionController')
  if (!controller || typeof controller.create !== 'function') {
    throw new BoardError('internal', 'sessionController 不可用，无法启动直连 Worker')
  }

  const rawNote = typeof input.note === 'string' && input.note.trim() !== '' ? input.note : prompt
  assertNoteAttachments(rawNote)
  const cfgDirect = normalizeConfig(rt.state.config)
  const autoMerge =
    input.autoMerge !== undefined ? input.autoMerge !== false : cfgDirect.worktreeMergeMode !== 'manual'
  const task = addTask(
    rt.state,
    {
      title,
      note: rawNote,
      source: 'agent',
      cwd: resolvedCwd,
      parentTaskId: input.parentTaskId || null,
      dependsOn: input.dependsOn,
      autoMerge,
    },
    now,
  )
  // 若声明了前置依赖且尚未完成，回滚刚建的卡并立即拒绝（防止抢跑启动 worker）。
  const blocking = unresolvedDependencies(rt.state, task)
  if (blocking.length > 0) {
    removeTaskFromState(rt.state, task.id)
    throw new BoardError('conflict', '前置任务尚未完成（' + blocking.join(', ') + '），暂不能启动直连 Worker')
  }

  applyTaskUpdate(rt.state, task.id, { status: 'doing' }, now)
  task.autoDispatch = DIRECT_WORKER_AUTO_MARK
  task.autoMerge = autoMerge
  task.assignee = 'direct-worker'
  task.workerRunState = 'running'
  task.lastError = ''
  task.updatedAt = iso(now)

  // 按需创建独立 Git Worktree + 依赖 Junction 软链（默认开启，可由 isolateWorktree:false 或全局设置关闭）。
  let wt = null
  let repoRoot = resolvedCwd
  const cfg = normalizeConfig(rt.state.config)
  if (input.isolateWorktree !== false && cfg.worktreeIsolation !== false) {
    const repoInfo = resolveGitRepoInfo(resolvedCwd, { fresh: true })
    if (repoInfo) {
      repoRoot = repoInfo.repoRoot
      try {
        wt = ensureTaskWorktree(rt, task, repoInfo)
      } catch (wtErr) {
        console.warn('[taskboard] 直连 Worker 创建 Git Worktree 失败，退回主工作区执行：' + describeError(wtErr))
        wt = null
      }
    }
  }

  const workerCwd = (wt && wt.worktreePath) || resolvedCwd
  let sessionId = ''
  let agent = null
  try {
    // 关键：直接传 { cwd: workerCwd, agentPreset: 'taskboard-worker' }，跳过组长预设；
    // 当启用隔离工作树时，worker 进程的初始工作目录即隔离 Worktree 目录。
    const created = await controller.create({ cwd: workerCwd, agentPreset: WORKER_PRESET_ID })
    sessionId = created && typeof created.sessionId === 'string' ? created.sessionId.trim() : ''
    if (sessionId === '') throw new Error('sessionController.create 未返回 sessionId')
    agent = await resolveAgentForSession(rt, sessionId)
    if (!agent) throw new Error('无法获取直连 Worker 的 live Agent：' + sessionId)
  } catch (createErr) {
    cleanupTaskWorktree(task)
    task.workerRunState = 'failed'
    task.lastError = trimmed('启动直连 Worker 失败：' + describeError(createErr), 500)
    task.updatedAt = iso(Date.now())
    commitBoard(rt.state, rt.filePath)
    notifyTaskWaiters(rt)
    throw new BoardError('internal', '启动直连 Worker 失败：' + describeError(createErr))
  }

  task.workerSessionId = sessionId
  task.assignee = 'worker:' + sessionId.slice(-8)
  task.updatedAt = iso(Date.now())
  commitBoard(rt.state, rt.filePath)

  // v0.13.3：为直连 Worker 对话设置可读标题（`t-N <任务标题>`），避免左侧栏全部显示「未命名」；
  // 同时固定标题避免额外触发自动命名 LLM 调用。尽力而为，不阻断派发。
  const workerTitle = trimmed((task.id + ' ' + task.title).replace(/\s+/g, ' '), 80)
  if (workerTitle !== '') {
    try {
      if (typeof controller.rename === 'function') {
        await controller.rename({ sessionId, title: workerTitle })
      } else {
        const titles = serviceOf(rt.ctx, 'sessionTitle')
        if (titles && typeof titles.rename === 'function' && agent && agent.session) {
          titles.rename(agent.session, workerTitle)
        }
      }
    } catch {
      /* 命名服务缺失或重命名失败不影响 Worker 执行 */
    }
  }

  const tracker = {
    taskId: task.id,
    sessionId,
    lastAssistantContent: null,
    lastAssistantText: '',
    stopReason: '',
    errorMessage: '',
    settled: false,
    sopVerify:
      isPlainObject(input.sopVerify) && input.sopVerify.required === true
        ? {
            required: true,
            onVerifyFail: SCHEDULE_FAIL_POLICIES.includes(input.sopVerify.onVerifyFail)
              ? input.sopVerify.onVerifyFail
              : DEFAULT_SCHEDULE_FAIL_POLICY,
            retryCount: Number.isFinite(Number(input.sopVerify.retryCount)) ? Math.max(0, Math.round(Number(input.sopVerify.retryCount))) : 0,
            scheduleTitle: trimmed(input.sopVerify.scheduleTitle || task.title, MAX_TITLE_CHARS),
          }
        : null,
  }
  directWorkerStore(rt).set(sessionId, tracker)

  const effectivePrompt = buildDirectWorkerPrompt(prompt, wt, repoRoot)
  // v0.7.0：若看板设置了全局 Worker 模型，在首轮派发前立刻应用到该 Worker 会话。
  if (cfg.workerModel && agent.model && typeof agent.model.select === 'function') {
    try {
      agent.model.select(cfg.workerModel)
    } catch (modelErr) {
      console.warn('[taskboard] 直连 Worker 预设模型失败（退回默认模型）：' + describeError(modelErr))
    }
  }
  let idlePromise = null
  try {
    agent.followup(createBoardUserMessage(effectivePrompt))
    // 紧跟 followup() 同步捕获 whenIdle()，避免 flush 期间超快回合结束错过 Promise（与 DSH 内建调度器一致）。
    if (typeof agent.whenIdle === 'function') idlePromise = Promise.resolve(agent.whenIdle())
    try {
      const sessions = serviceOf(rt.ctx, 'sessions')
      if (sessions && typeof sessions.flush === 'function') await sessions.flush(agent.session)
    } catch (flushErr) {
      console.warn('[taskboard] 直连 Worker 会话 flush 失败（消息已入队）：' + describeError(flushErr))
    }
  } catch (sendErr) {
    tracker.settled = true
    directWorkerStore(rt).delete(sessionId)
    cleanupTaskWorktree(task)
    task.workerRunState = 'failed'
    task.lastError = trimmed('投递直连 Worker 消息失败：' + describeError(sendErr), 500)
    task.updatedAt = iso(Date.now())
    commitBoard(rt.state, rt.filePath)
    notifyTaskWaiters(rt)
    throw new BoardError('internal', '投递直连 Worker 消息失败：' + describeError(sendErr))
  }

  // 双保险收敛：除 `agent/status` 全局监听外，同步挂 `agent.whenIdle()` 兜底（幂等防重）。
  if (idlePromise) {
    idlePromise
      .then(() => {
        settleDirectWorker(rt, sessionId)
      })
      .catch((idleErr) => {
        settleDirectWorker(rt, sessionId, { stopReason: 'error', errorMessage: describeError(idleErr) })
      })
  }

  console.log(
    '[taskboard] 直连 Worker 已启动：' +
      task.id +
      ' → ' +
      sessionId +
      (task.worktreePath ? '（Worktree: ' + task.worktreePath + '）' : '（主工作区: ' + workerCwd + '）'),
  )
  return {
    task: { ...task },
    taskId: task.id,
    workerSessionId: sessionId,
    worktreePath: task.worktreePath || '',
    worktreeBranch: task.worktreeBranch || '',
    autoMerge: task.autoMerge !== false,
  }
}

/**
 * v0.6.0：向已有直连任务（或挂有 workerSessionId 的任务）追发返工/补充指令，复用原对话上下文与原 Worktree。
 */
export async function followupDirectWorkerTask(rt, id, message, now = Date.now(), options = {}) {
  reloadBoardIfStale(rt)
  const task = findTask(rt.state, id)
  const text = typeof message === 'string' ? message.trim() : ''
  if (text === '') throw new BoardError('bad-request', 'message 不能为空')
  if (task.status === 'archived') throw new BoardError('conflict', '任务已归档，不能继续追发给 Worker')
  const sessionId = asString(task.workerSessionId).trim()
  if (sessionId === '') throw new BoardError('conflict', '该任务没有关联的 Worker 会话（workerSessionId 为空）')

  // v0.13.3：若任务此前曾归档（导致会话联动归档）后又被重新打开并追发，先取消归档会话再恢复。
  if (archivedSessionIdSet(rt).has(sessionId)) {
    const registry = serviceOf(rt.ctx, 'workspaceRegistry')
    if (registry && typeof registry.unarchiveSession === 'function') {
      try {
        await registry.unarchiveSession(sessionId)
      } catch (unarchiveErr) {
        console.warn('[taskboard] 追发前取消归档 Worker 会话失败：' + describeError(unarchiveErr))
      }
    }
  }

  const agent = await resolveAgentForSession(rt, sessionId)
  if (!agent) {
    throw new BoardError('conflict', '该任务的 Worker 会话已离线或不可恢复：' + sessionId)
  }

  if (task.status !== 'doing') {
    applyTaskUpdate(rt.state, task.id, { status: 'doing' }, now)
  }
  task.autoDispatch = DIRECT_WORKER_AUTO_MARK
  task.workerRunState = 'running'
  task.lastError = ''
  task.updatedAt = iso(now)
  commitBoard(rt.state, rt.filePath)

  const sopVerifyOpt = options && isPlainObject(options.sopVerify) && options.sopVerify.required === true ? options.sopVerify : null
  const tracker = {
    taskId: task.id,
    sessionId,
    lastAssistantContent: null,
    lastAssistantText: '',
    stopReason: '',
    errorMessage: '',
    settled: false,
    sopVerify: sopVerifyOpt
      ? {
          required: true,
          onVerifyFail: SCHEDULE_FAIL_POLICIES.includes(sopVerifyOpt.onVerifyFail)
            ? sopVerifyOpt.onVerifyFail
            : DEFAULT_SCHEDULE_FAIL_POLICY,
          retryCount: Number.isFinite(Number(sopVerifyOpt.retryCount)) ? Math.max(0, Math.round(Number(sopVerifyOpt.retryCount))) : 0,
          scheduleTitle: trimmed(sopVerifyOpt.scheduleTitle || task.title, MAX_TITLE_CHARS),
        }
      : null,
  }
  directWorkerStore(rt).set(sessionId, tracker)

  let idlePromise = null
  try {
    agent.followup(createBoardUserMessage(text))
    if (typeof agent.whenIdle === 'function') idlePromise = Promise.resolve(agent.whenIdle())
    try {
      const sessions = serviceOf(rt.ctx, 'sessions')
      if (sessions && typeof sessions.flush === 'function') await sessions.flush(agent.session)
    } catch (flushErr) {
      console.warn('[taskboard] 追发 Worker 会话 flush 失败：' + describeError(flushErr))
    }
  } catch (sendErr) {
    tracker.settled = true
    directWorkerStore(rt).delete(sessionId)
    task.workerRunState = 'failed'
    task.lastError = trimmed('追发 Worker 消息失败：' + describeError(sendErr), 500)
    task.updatedAt = iso(Date.now())
    commitBoard(rt.state, rt.filePath)
    notifyTaskWaiters(rt)
    throw new BoardError('internal', '追发 Worker 消息失败：' + describeError(sendErr))
  }

  if (idlePromise) {
    idlePromise
      .then(() => settleDirectWorker(rt, sessionId))
      .catch((idleErr) => settleDirectWorker(rt, sessionId, { stopReason: 'error', errorMessage: describeError(idleErr) }))
  }

  return { task: { ...task }, taskId: task.id, workerSessionId: sessionId }
}

/**
 * v0.6.0：直连 Worker 结束收敛（幂等）。
 * 抓取最后一条非空 assistant 输出写进 `task.result`；若 `stopReason==='completed'` 且开启 `autoMerge`
 * 且存在 `worktreePath`，自动执行逐文件三方合入并回收 Worktree；冲突时保留 Worktree + 写 `lastError`。
 */
export function settleDirectWorker(rt, sessionId, overrides = {}, now = Date.now()) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!rt || sid === '') return { settled: false, reason: 'no-session' }
  const store = directWorkerStore(rt)
  const tracker = store.get(sid)
  if (!tracker || tracker.settled) return { settled: false, reason: 'not-tracked' }
  tracker.settled = true
  store.delete(sid)

  reloadBoardIfStale(rt)
  const task = taskById(rt.state, tracker.taskId)
  if (!task || task.status === 'archived') {
    notifyTaskWaiters(rt)
    return { settled: false, reason: 'missing-or-archived', taskId: tracker.taskId }
  }

  const agents = serviceOf(rt.ctx, 'agents')
  const liveAgent = liveAgentOf(agents, sid)
  const resultText =
    (typeof overrides.result === 'string' && overrides.result.trim() !== '' ? truncateNote(overrides.result, MAX_NOTE_CHARS) : '') ||
    extractAssistantBlocksText(tracker.lastAssistantContent) ||
    truncateNote(tracker.lastAssistantText, MAX_NOTE_CHARS) ||
    (liveAgent ? extractLastAssistantTextFromSession(liveAgent.session) : '')

  const errorMessage = trimmed(overrides.errorMessage || tracker.errorMessage, 400)
  const stopReason = asString(overrides.stopReason || tracker.stopReason).trim() || (errorMessage !== '' ? 'error' : 'completed')

  if (stopReason !== 'completed' || errorMessage !== '') {
    if (resultText !== '') task.result = resultText
    task.workerRunState = 'failed'
    const detail = errorMessage || (resultText !== '' ? flattenResultLine(resultText, RECEIPT_RESULT_CHARS) : '没有返回结论')
    task.lastError = trimmed('直连 Worker 结束（' + stopReason + '）：' + detail, 500)
    task.updatedAt = iso(now)
    commitBoard(rt.state, rt.filePath)
    notifyTaskWaiters(rt)
    return { settled: true, taskId: task.id, status: task.status, stopReason, conflict: false }
  }

  // v0.8.1：结构化定时 SOP 验收门禁（直连 Worker 模式）——严禁把验证未通过的 Worktree 自动合入主工作区。
  if (tracker.sopVerify && tracker.sopVerify.required === true) {
    const verifyCheck = parseSopVerifyOutcome(resultText)
    if (verifyCheck.status === 'FAIL') {
      const reason = verifyCheck.reason || '未达到 SOP 独立验证标准'
      const policy = tracker.sopVerify.onVerifyFail || DEFAULT_SCHEDULE_FAIL_POLICY
      const retryCount = Number(tracker.sopVerify.retryCount) || 0
      const titleLabel = tracker.sopVerify.scheduleTitle || task.title
      if (policy === 'retry-once' && retryCount < 1 && liveAgent) {
        if (resultText !== '') task.result = resultText
        task.lastError = trimmed('SOP 首次验证未通过，正在自动返工重试 1 次：' + reason, 500)
        task.updatedAt = iso(now)
        commitBoard(rt.state, rt.filePath)
        const retryMsg =
          '【SOP 自动返工重试（第 1/1 次）】上一轮独立验证未通过：' +
          reason +
          '\n请针对上述问题修复并重新完整执行所有独立验证标准。最后一行必须严格输出 `VERIFY_STATUS: PASS` 或 `VERIFY_STATUS: FAIL：<具体原因>`。'
        followupDirectWorkerTask(rt, task.id, retryMsg, now, {
          sopVerify: {
            required: true,
            onVerifyFail: 'retry-once',
            retryCount: retryCount + 1,
            scheduleTitle: titleLabel,
          },
        }).catch((retryErr) => {
          try {
            reloadBoardIfStale(rt)
            const cur = taskById(rt.state, task.id)
            if (!cur || cur.status === 'archived') return
            cur.workerRunState = 'ended'
            cur.lastError = ''
            applyTaskUpdate(
              rt.state,
              cur.id,
              {
                needsUser: true,
                question: trimmed('定时 SOP「' + titleLabel + '」验证未通过且自动重试失败：' + reason + '（' + describeError(retryErr) + '）', MAX_QUESTION_CHARS),
                questionOptions: ['修复后重跑', '忽略本次告警', '暂停此定时 SOP'],
              },
              Date.now(),
            )
            commitBoard(rt.state, rt.filePath)
            notifyTaskWaiters(rt)
          } catch {
            /* best effort */
          }
        })
        return {
          settled: true,
          taskId: task.id,
          status: task.status,
          stopReason: 'completed',
          conflict: false,
          verifyFailed: true,
          retrying: true,
          verifyReason: reason,
        }
      }
      if (policy === 'record-error') {
        const patch = { status: 'done' }
        if (resultText !== '') patch.result = resultText
        if (task.status !== 'done') {
          applyTaskUpdate(rt.state, task.id, patch, now)
        } else if (resultText !== '') {
          task.result = resultText
        }
        task.workerRunState = 'ended'
        task.lastError = trimmed('SOP 验证未通过：' + reason, 500)
        task.updatedAt = iso(now)
        commitBoard(rt.state, rt.filePath)
        notifyTaskWaiters(rt)
        return {
          settled: true,
          taskId: task.id,
          status: task.status,
          stopReason: 'completed',
          conflict: false,
          verifyFailed: true,
          verifyReason: reason,
        }
      }
      // 默认 'needs-user'（以及 retry-once 重试 1 次后仍失败 / 无 liveAgent 可重试）：进入「待你处理」告警。
      if (resultText !== '') task.result = resultText
      task.workerRunState = 'ended'
      task.lastError = ''
      applyTaskUpdate(
        rt.state,
        task.id,
        {
          needsUser: true,
          question: trimmed(
            '定时 SOP「' + titleLabel + '」验证未通过' + (retryCount > 0 ? '（已自动重试 1 次仍未通过）' : '') + '：' + reason,
            MAX_QUESTION_CHARS,
          ),
          questionOptions: ['修复后重跑', '忽略本次告警', '暂停此定时 SOP'],
        },
        now,
      )
      commitBoard(rt.state, rt.filePath)
      notifyTaskWaiters(rt)
      return {
        settled: true,
        taskId: task.id,
        status: task.status,
        stopReason: 'completed',
        conflict: false,
        verifyFailed: true,
        escalatedToUser: true,
        verifyReason: reason,
      }
    }
  }

  // 正常完成：若启用了自动合入且挂有隔离工作树，先自动逐文件三方合入并清理分支（省外部大脑 Token）。
  const cfgSettle = normalizeConfig(rt.state.config)
  let mergeOutcome = null
  if (task.autoMerge !== false && cfgSettle.worktreeMergeMode !== 'manual' && asString(task.worktreePath) !== '') {
    try {
      mergeOutcome = mergeAndCleanupTaskWorktree(rt, task.id, {
        cleanup: true,
        commit: false,
        commitChanges: cfgSettle.worktreeMergeMode === 'commit',
      })
      if (mergeOutcome.conflict) {
        if (resultText !== '') task.result = resultText
        task.workerRunState = 'ended'
        task.lastError = trimmed(mergeOutcome.summary, 500)
        task.updatedAt = iso(now)
        commitBoard(rt.state, rt.filePath)
        notifyTaskWaiters(rt)
        return { settled: true, taskId: task.id, status: task.status, stopReason: 'completed', conflict: true, merge: mergeOutcome }
      }
    } catch (mergeErr) {
      if (resultText !== '') task.result = resultText
      task.workerRunState = 'ended'
      task.lastError = trimmed('隔离工作树自动合入失败：' + describeError(mergeErr), 500)
      task.updatedAt = iso(now)
      commitBoard(rt.state, rt.filePath)
      notifyTaskWaiters(rt)
      return { settled: true, taskId: task.id, status: task.status, stopReason: 'completed', conflict: true, error: describeError(mergeErr) }
    }
  }

  const patch = { status: 'done' }
  if (resultText !== '') patch.result = resultText
  if (task.status !== 'done') {
    applyTaskUpdate(rt.state, task.id, patch, now, { allowUnmergedWorktree: true })
  } else if (resultText !== '') {
    task.result = resultText
  }
  task.workerRunState = 'ended'
  task.lastError = ''
  task.updatedAt = iso(now)
  commitBoard(rt.state, rt.filePath)
  notifyTaskWaiters(rt)
  return { settled: true, taskId: task.id, status: task.status, stopReason: 'completed', conflict: false, merge: mergeOutcome }
}

/**
 * v0.6.0：注册直连 Worker 生命周期监听（`session/event` + `agent/status` + `agent/error` + `agent/disposed`）。
 * 只跟踪 `rt.directWorkers` 中登记的会话，对其它会话零开销、零副作用。
 */
export function registerDirectWorkerHooks(ctx, rt) {
  if (!ctx || typeof ctx.on !== 'function') return false
  ctx.on(
    'session/event',
    (session, event) => {
      try {
        const sid = session && typeof session.id === 'string' ? session.id : ''
        if (sid === '') return
        const tracker = directWorkerStore(rt).get(sid)
        if (!tracker || tracker.settled || !event) return
        if (event.type === 'assistant/message') {
          const content = event.data && event.data.message && event.data.message.content
          if (Array.isArray(content) && content.length > 0) {
            const text = extractAssistantBlocksText(content)
            if (text !== '') {
              tracker.lastAssistantContent = content
              tracker.lastAssistantText = text
            }
          }
        } else if (event.type === 'turn/end') {
          const reason = event.data && typeof event.data.stopReason === 'string' ? event.data.stopReason.trim() : ''
          if (reason !== '') tracker.stopReason = reason
        }
      } catch {
        /* never break session event pipeline */
      }
    },
    { global: true },
  )
  ctx.on(
    'agent/error',
    (payload) => {
      try {
        const sid = agentSessionId(payload && payload.agent) || ''
        if (sid === '') return
        const tracker = directWorkerStore(rt).get(sid)
        if (!tracker || tracker.settled) return
        tracker.errorMessage = describeError(payload && payload.error)
      } catch {
        /* ignore */
      }
    },
    { global: true },
  )
  ctx.on(
    'agent/status',
    (payload) => {
      try {
        if (!payload || payload.status !== 'idle') return
        const sid = agentSessionId(payload.agent) || ''
        if (sid === '') return
        const tracker = directWorkerStore(rt).get(sid)
        if (!tracker || tracker.settled) return
        // v0.7.0：切换模型触发 cancel({keepInbox:true}) + followup 时，kick() 会同步先切 idle 再立刻 wakeDriver()；
        // 此时 inbox.hasPending 或 switchingModel 为真，不得误判为任务 aborted 收尾。
        if (tracker.switchingModel === true) return
        if (payload.agent && payload.agent.inbox && payload.agent.inbox.hasPending === true) return
        settleDirectWorker(rt, sid)
      } catch (err) {
        console.warn('[taskboard] 直连 Worker 结束收敛失败：' + describeError(err))
      }
    },
    { global: true },
  )
  ctx.on(
    'agent/disposed',
    (payload) => {
      try {
        const sid = agentSessionId(payload && payload.agent) || ''
        if (sid === '') return
        if (!directWorkerStore(rt).has(sid)) return
        settleDirectWorker(rt, sid, { stopReason: 'aborted', errorMessage: 'Worker 会话被提前销毁' })
      } catch {
        /* ignore */
      }
    },
    { global: true },
  )
  return true
}

function isTaskSettledForWait(task) {
  if (!task) return true
  if (task.status === 'done' || task.status === 'archived') return true
  if (task.needsUser === true) return true
  if (task.workerRunState === 'failed') return true
  if (task.status === 'doing' && task.workerRunState === 'ended' && asString(task.lastError) !== '') return true
  return false
}

function mcpTaskView(task) {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    cwd: task.cwd || '',
    parentTaskId: task.parentTaskId || '',
    dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn.slice() : [],
    autoDispatch: task.autoDispatch || null,
    autoMerge: task.autoMerge !== false,
    workerSessionId: task.workerSessionId || '',
    workerRunState: task.workerRunState || null,
    worktreePath: task.worktreePath || '',
    worktreeBranch: task.worktreeBranch || '',
    result: task.result || '',
    lastError: task.lastError || '',
    needsUser: task.needsUser === true,
    question: task.question || '',
    updatedAt: task.updatedAt,
  }
}

/**
 * v0.13.1：生成可直接扔进后台终端运行的无阻塞等待命令（`node "<mcp-stdio.mjs>" wait <ids...> --url <url>`）。
 * 供 Antigravity / Claude Code 等具备「后台命令 + 事件驱动唤醒」能力的外部大脑使用：
 * 零额外 subagent Token、不占主会话轮次、Worker 完成瞬间进程退出并自动唤醒主会话汇总。
 */
export function buildBackgroundWaitCommand(rt, taskIds) {
  const ids = (Array.isArray(taskIds) ? taskIds : [taskIds])
    .map((id) => trimmed(id, 40))
    .filter((id, idx, arr) => id !== '' && arr.indexOf(id) === idx)
  if (ids.length === 0) return ''
  const info = buildMcpInfo(rt)
  const binPath = info.stdioBinPath || MCP_STDIO_BIN_PATH
  const urlPart = info.url ? ' --url ' + info.url : ''
  return 'node "' + binPath + '" wait ' + ids.join(' ') + urlPart
}

/**
 * v0.6.0：服务端事件驱动长等待，直到目标任务集合满足 `all` 或 `any` 终结条件（或超时）。
 * 外部大脑（CC / 反重力）调用一次即可阻塞等待多路并发 Worker 跑完，避免反复轮询烧 Token。
 */
export async function waitDirectTasks(rt, rawIds, options = {}) {
  const ids = Array.isArray(rawIds)
    ? rawIds.map((item) => trimmed(item, 40)).filter((id, idx, arr) => id !== '' && arr.indexOf(id) === idx)
    : []
  if (ids.length === 0) throw new BoardError('bad-request', 'ids 必须是非空任务 id 数组')
  const mode = options.mode === 'any' ? 'any' : 'all'
  const rawTimeout = Number(options.timeoutMs)
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.min(Math.max(Math.round(rawTimeout), 100), 600000) : 300000

  const evaluate = () => {
    reloadBoardIfStale(rt)
    const tasks = ids.map((id) => {
      const found = taskById(rt.state, id)
      return found ? mcpTaskView(found) : { id, missing: true, status: 'missing' }
    })
    const readyCount = tasks.filter((item) => item.missing === true || isTaskSettledForWait(item)).length
    const done = mode === 'any' ? readyCount > 0 : readyCount === tasks.length
    return { done, tasks }
  }

  const initial = evaluate()
  if (initial.done) return { done: true, timedOut: false, mode, tasks: initial.tasks }

  return new Promise((resolvePromise) => {
    const waiters = taskWaiterStore(rt)
    let finished = false
    let timer = null
    let poll = null

    const cleanup = () => {
      waiters.delete(onSignal)
      if (timer) clearTimeout(timer)
      if (poll) clearInterval(poll)
    }
    const finish = (timedOut, snapshot) => {
      if (finished) return
      finished = true
      cleanup()
      resolvePromise({ done: snapshot.done, timedOut, mode, tasks: snapshot.tasks })
    }
    const onSignal = () => {
      const current = evaluate()
      if (current.done) finish(false, current)
    }

    waiters.add(onSignal)
    // 2s 轻兜底轮询：防外部进程改盘时未走内存事件通知
    poll = setInterval(onSignal, 2000)
    if (typeof poll.unref === 'function') poll.unref()
    // 超时定时器保持 ref，确保等待期间事件循环不会被提前回收（完成时 cleanup 立即 clearTimeout）
    timer = setTimeout(() => {
      finish(true, evaluate())
    }, timeoutMs)
  })
}

/* ── 内置 Streamable HTTP MCP Server（POST /taskboard/mcp）─────────────── */

export const MCP_PROTOCOL_VERSION = '2025-03-26'

/**
 * v0.13.2：MCP initialize 响应内置的 `instructions`（MCP 2025-03-26 标准字段）。
 * 外部大脑（Antigravity / Claude Code / Cursor 等）连上本 MCP 后即可自动知晓
 * 「主大脑指挥 + DSH Worker 执行 + 后台 waitCommand 无阻塞等待」分工规范。
 */
export const MCP_SERVER_INSTRUCTIONS = [
  '你是主智能体（指挥/大脑），dsh-taskboard MCP 负责驱动 DeepSeek Harness（DSH）纯执行 Worker 落地任务：',
  '1. 分工：你负责需求理解、拆解、方案拍板、验收与汇总；中大型编码、多文件改造、排查修复及需跑测试/构建的任务优先用 dispatch_worker 派给 DSH Worker（简单问答、小范围只读核对或几行微调可直接完成）。',
  '2. 派发：dispatch_worker 必填当前工作区绝对路径 cwd 与自包含 prompt（背景、改动范围、验收标准与测试命令）；写域互不冲突的多子任务可在同一轮并发派发（Git 仓库默认独立 Worktree 隔离并自动三方合入）。',
  '3. 无阻塞等待（核心）：不要在主会话直接阻塞调用 wait_tasks（会占住主对话轮次）。派发返回的 waitCommand（node ".../mcp-stdio.mjs" wait <ids...> --url ...）应优先丢入宿主后台终端执行并立刻结束本轮释放主对话，Worker 完成后后台进程退出将自动唤醒主会话验收；多路并行可合并为单条 wait t-1 t-2 命令。仅在无后台终端能力时才退化直接调 wait_tasks 或按需查 get_task / list_tasks。',
  '4. 审核、状态管理与收尾：完成后复核结论与改动；不通过用 followup_worker 复用原 Worker 上下文返工；合入冲突处理后调 merge_worktree 收尾（干净合入会自动结卡，discardOnly:true 可传 markDone:true 一并结卡）；卡住用 stop_worker 中止；需要修改卡片状态（如把已处理的阻塞卡置 done、归档任务自动归档对应对话、更新结论或清除报错）直接调用 update_task，删除废卡调用 delete_task。',
].join('\n')

export const MCP_TOOLS = Object.freeze([
  {
    name: 'dispatch_worker',
    description:
      '直接启动一个 DSH 纯执行 Worker（taskboard-worker，完全绕过 DSH 工作区组长大脑），并在看板建卡追踪。' +
      '对 Git 仓库默认自动创建独立 Git Worktree + 软链主仓 node_modules/.venv，可在一轮内并发派发多路任务；' +
      '默认 autoMerge:true，Worker 完成后自动逐文件三方合入主工作区并清理临时分支（有真实冲突时无冲突文件先合入，冲突文件保留在 Worktree 供处理）。' +
      '【无阻塞等待建议】若宿主具备后台终端+自动唤醒能力（如 Antigravity 的 run_command 设短 WaitMsBeforeAsync、Claude Code 的 run_in_background），' +
      '派发后请优先将返回的 waitCommand 丢入后台终端执行并立刻结束本轮释放主对话（零额外 Token，Worker 完成后后台进程自动退出并唤醒主会话汇总；多路并行任务可合并为 wait t-1 t-2 ...）；' +
      '不要在主会话直接阻塞调用 wait_tasks，除非无后台终端能力或需要本轮同步等待。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'prompt', 'cwd'],
      properties: {
        title: { type: 'string', description: '任务简短标题（显示在看板卡片上）' },
        prompt: { type: 'string', description: '给 Worker 的完整自包含执行指令与验收标准' },
        cwd: { type: 'string', description: '目标工作区绝对路径（或 DSH 已注册的工作区 id / 名称）' },
        note: { type: 'string', description: '可选：看板卡片备注（省略则使用 prompt 摘要）' },
        isolateWorktree: {
          type: 'boolean',
          description: '可选：是否为 Git 仓库创建独立隔离 Worktree（默认 true；并发执行强烈建议保持 true）',
        },
        autoMerge: {
          type: 'boolean',
          description: '可选：Worker 完成后是否自动三方合入主工作区并清理 Worktree（默认 true，省外部大脑 Token；传 false 则保留 Worktree 待人工调 merge_worktree 合入）',
        },
        parentTaskId: { type: 'string', description: '可选：关联父任务 id（如 t-10）' },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：前置依赖任务 id 列表（前置未完成时立即拒绝启动）',
        },
      },
    },
  },
  {
    name: 'wait_tasks',
    description:
      '服务端事件驱动同步阻塞等待一个或多个任务进入终态（done / archived / failed / conflict / needsUser）。' +
      '注意：在主会话直接调用本工具会在等待期间占住当前对话轮次；若宿主支持后台终端命令与完成自动唤醒，' +
      '强烈建议改用后台终端运行 dispatch_worker 返回的 waitCommand（node ".../mcp-stdio.mjs" wait <id...>），让主会话立即释放继续响应用户。' +
      '仅在无后台终端能力、处于后台子 Agent 内、或确实需要当前轮同步阻塞时直接调用本工具。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['ids'],
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: '要等待的任务 id 列表，如 ["t-1", "t-2"]' },
        mode: { type: 'string', enum: ['all', 'any'], description: '等待全部完成（all，默认）或任意一条先完成（any）' },
        timeoutMs: { type: 'integer', description: '最长等待毫秒数（默认 300000 即 5 分钟，最大 600000）' },
      },
    },
  },
  {
    name: 'get_task',
    description: '获取单条看板任务的完整实时状态、执行结论（result）、隔离工作树路径、冲突或错误信息。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: '任务 id，如 t-12' },
      },
    },
  },
  {
    name: 'list_tasks',
    description: '列出任务看板上的任务，支持按 status / cwd / parentTaskId 过滤。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', enum: [...STATUSES], description: '可选：按状态列过滤' },
        cwd: { type: 'string', description: '可选：按工作区路径过滤' },
        parentTaskId: { type: 'string', description: '可选：按父任务 id 过滤' },
      },
    },
  },
  {
    name: 'followup_worker',
    description: '外部大脑审核不通过或需补充改动时，直接向原任务的 Worker 会话追发指令（复用原对话上下文与原隔离 Worktree）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'message'],
      properties: {
        id: { type: 'string', description: '任务 id' },
        message: { type: 'string', description: '发给原 Worker 的返工或补充指令' },
      },
    },
  },
  {
    name: 'merge_worktree',
    description:
      '显式对指定任务的隔离 Git Worktree 执行逐文件三方合入并回收临时分支（用于 autoMerge:false 的延迟合入，或手工解冲突后重跑收尾 / discardOnly:true 丢弃回收）。' +
      '干净合入且回收成功时，若任务是已结束的直连 Worker 卡（doing + ended），默认自动清除阻塞报错并置为 done；discardOnly:true 时可同时传 markDone:true 一并结卡。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: '任务 id' },
        cleanup: { type: 'boolean', description: '合入后是否清理临时 Worktree 与分支（默认 true）' },
        discardOnly: { type: 'boolean', description: '设为 true 时不合入改动，直接回收 Worktree 与分支' },
        markDone: {
          type: 'boolean',
          description:
            '可选：合入或丢弃回收成功后是否将处于 doing 的任务置为 done 并清除阻塞报错（干净合入直连卡默认 true；discardOnly:true 默认 false，传 true 可直接结卡）',
        },
      },
    },
  },
  {
    name: 'update_task',
    description:
      '更新看板任务的状态、标题、备注、结论（result）、报错（lastError，传空串清除）或用户确认问题（needsUser/question）。' +
      '用于处理阻塞卡片（如合入/清理工作树后将 doing 置 done、归档已完成或作废卡片、重开任务等）。' +
      '注意：仍有未合入隔离工作树时禁止直接置 done（需先调 merge_worktree 合入或 discardOnly:true 回收）；将直连 Worker 任务置 archived 时会自动归档对应的 DSH Worker 对话。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: '任务 id，如 t-1651' },
        status: { type: 'string', enum: [...STATUSES], description: '目标状态：todo | doing | done | archived' },
        title: { type: 'string', description: '可选：更新任务标题' },
        note: { type: 'string', description: '可选：更新任务备注' },
        result: { type: 'string', description: '可选：写入或补充验收结论' },
        lastError: { type: 'string', description: '可选：更新错误信息；传空串 "" 可清除阻塞报错' },
        needsUser: { type: 'boolean', description: '可选：是否标记「待你处理」' },
        question: { type: 'string', description: '可选：向用户提出的问题（needsUser=true 时必填）' },
        questionOptions: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：供用户快捷选择的选项列表',
        },
      },
    },
  },
  {
    name: 'delete_task',
    description: '永久删除指定 id 的看板任务（同步清理残留隔离工作树；若为直连 Worker 任务，同时自动归档其对应对话）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: '任务 id，如 t-1651' },
      },
    },
  },
  {
    name: 'switch_worker_model',
    description:
      '切换任务看板全局 Worker 执行模型（或指定单个任务），并立即同步到所有在跑 Worker（正常 Worker 下次请求自动切换，正在重试卡死的 Worker 自动中断并原地续跑）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        provider: { type: 'string', description: '模型 provider id（clear=true 时可省略）' },
        model: { type: 'string', description: '模型 id（clear=true 时可省略）' },
        reasoningEffort: { type: 'string', description: '可选：推理强度' },
        clear: { type: 'boolean', description: '设为 true 时恢复「跟随组长/默认」' },
        taskId: { type: 'string', description: '可选：仅切换指定任务 id 的 Worker，不改全局默认' },
        interruptRunning: {
          type: 'boolean',
          description: '可选：设为 true 时强制中断所有在跑 Worker 的当前请求立即用新模型续跑（默认只自动中断处于重试卡死的 Worker）',
        },
      },
    },
  },
  {
    name: 'list_schedules',
    description: '列出任务看板上的定时 SOP 计划，支持按启用状态或工作区过滤。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        enabledOnly: { type: 'boolean', description: '可选：只看启用中的定时 SOP' },
        cwd: { type: 'string', description: '可选：按工作区路径过滤' },
      },
    },
  },
  {
    name: 'save_schedule',
    description: '创建或修改一条结构化定时 SOP（传入 id 为修改，省略 id 为新建；支持 steps 执行流程、verify 独立验证标准与 onVerifyFail 失败策略）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '可选：已有定时任务 id（传入为修改，省略为新建）' },
        title: { type: 'string', description: '定时任务名称（新建必填）' },
        sopId: { type: 'string', description: '可选：关联的 SOP 流程库 id（如 sop-1），传空串解除关联' },
        steps: { type: 'string', description: '自定义执行流程步骤（未关联 sopId 时使用）' },
        verify: { type: 'string', description: '独立验证标准或校验命令' },
        onVerifyFail: { type: 'string', enum: [...SCHEDULE_FAIL_POLICIES], description: '验证不通过处理策略：needs-user | retry-once | record-error' },
        note: { type: 'string', description: '可选：补充说明' },
        cwd: { type: 'string', description: '目标工作区路径（或已注册的工作区 id / 名称）' },
        kind: { type: 'string', enum: [...SCHEDULE_KINDS], description: '触发方式：interval | daily' },
        intervalMinutes: { type: 'integer', description: '每隔多少分钟执行（1..10080）' },
        dailyTime: { type: 'string', description: '每天固定时间 HH:MM' },
        executionMode: { type: 'string', enum: [...SCHEDULE_EXECUTION_MODES], description: '执行方式：lead | direct-worker' },
        enabled: { type: 'boolean', description: '是否启用' },
        skipIfActive: { type: 'boolean', description: '上轮任务未完成时自动跳过' },
      },
    },
  },
  {
    name: 'delete_schedule',
    description: '删除指定 id 的定时 SOP 计划（不影响已生成的历史任务卡）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: '定时 SOP id，如 s-1' },
      },
    },
  },
  {
    name: 'run_schedule',
    description: '立即触发执行一次指定定时任务（无视下次触发时间与暂停状态）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: '定时任务 id，如 s-1' },
      },
    },
  },
  {
    name: 'stop_worker',
    description: '安全中止指定「进行中」任务当前正在运行或重试卡死的 Worker 会话（保留已有文件改动与隔离 Worktree）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: '任务 id，如 t-12' },
      },
    },
  },
  {
    name: 'list_sops',
    description: '列出任务看板的独立 SOP 流程库（支持按启用状态或工作区过滤）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        enabledOnly: { type: 'boolean', description: '可选：只看启用中的 SOP' },
        cwd: { type: 'string', description: '可选：按工作区路径过滤（自动包含全局 SOP）' },
      },
    },
  },
  {
    name: 'get_sop',
    description: '按 id 获取单条 SOP 的完整步骤、独立验证标准与失败处理策略。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'SOP id，如 sop-1' },
      },
    },
  },
  {
    name: 'save_sop',
    description: '创建或修改一条 SOP 标准作业流程（传 id 为修改，省略 id 为新建）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '可选：已有 SOP id（传入为修改，省略为新建）' },
        title: { type: 'string', description: 'SOP 名称（新建必填）' },
        when: { type: 'string', description: '适用场景 / 触发条件' },
        steps: { type: 'string', description: '执行流程步骤' },
        verify: { type: 'string', description: '独立验证标准或校验命令' },
        onVerifyFail: { type: 'string', enum: [...SCHEDULE_FAIL_POLICIES], description: '验证不通过处理策略：needs-user | retry-once | record-error' },
        enabled: { type: 'boolean', description: '是否启用' },
        global: { type: 'boolean', description: '设为 true 为全局通用 SOP' },
        cwd: { type: 'string', description: '可选：所属工作区路径（或已注册工作区 id/名称）' },
      },
    },
  },
  {
    name: 'delete_sop',
    description: '删除指定 id 的 SOP 流程库条目。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'SOP id，如 sop-1' },
      },
    },
  },
])

function mcpJsonRpcOk(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function mcpJsonRpcErr(id, code, message, data) {
  const err = { code, message }
  if (data !== undefined) err.data = data
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: err }
}

async function executeMcpTool(rt, name, rawArgs) {
  const args = isPlainObject(rawArgs) ? rawArgs : {}
  switch (name) {
    case 'dispatch_worker': {
      const value = await dispatchDirectWorkerTask(rt, args)
      const waitCommand = buildBackgroundWaitCommand(rt, value.taskId)
      const payload = { ...value, waitCommand }
      const text =
        '已启动直连 Worker：' +
        value.taskId +
        '（会话 ' +
        value.workerSessionId +
        (value.worktreePath ? '，隔离工作树 ' + value.worktreePath : '，主工作区') +
        '，autoMerge=' +
        String(value.autoMerge) +
        '）' +
        (waitCommand
          ? '\n后台无阻塞等待命令（推荐丢入后台终端执行并立即结束本轮释放主对话，完成后自动唤醒）：\n' + waitCommand
          : '')
      return { content: [{ type: 'text', text }], structuredContent: payload, isError: false }
    }
    case 'wait_tasks': {
      const value = await waitDirectTasks(rt, args.ids, { mode: args.mode, timeoutMs: args.timeoutMs })
      const lines = [
        value.timedOut
          ? '等待超时（部分任务仍在执行）：'
          : '等待完成（mode=' + value.mode + '）：',
      ]
      for (const t of value.tasks) {
        if (t.missing) {
          lines.push('- ' + t.id + ' [missing]')
          continue
        }
        const summary = t.lastError ? '异常：' + t.lastError : flattenResultLine(t.result, 220) || '（无结论）'
        lines.push(
          '- ' +
            t.id +
            ' [' +
            t.status +
            (t.workerRunState ? '/' + t.workerRunState : '') +
            '] ' +
            t.title +
            '：' +
            summary,
        )
      }
      return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: value, isError: false }
    }
    case 'get_task': {
      reloadBoardIfStale(rt)
      const task = findTask(rt.state, args.id)
      const view = mcpTaskView(task)
      return {
        content: [{ type: 'text', text: JSON.stringify(view, null, 2) }],
        structuredContent: { task: view },
        isError: false,
      }
    }
    case 'list_tasks': {
      reloadBoardIfStale(rt)
      const wantStatus = typeof args.status === 'string' ? args.status.trim() : ''
      if (wantStatus !== '' && !STATUSES.includes(wantStatus)) {
        throw new BoardError('bad-request', '非法状态：' + wantStatus)
      }
      const wantCwd = typeof args.cwd === 'string' && args.cwd.trim() !== '' ? normalizePathForCompare(args.cwd) : ''
      const wantParent = typeof args.parentTaskId === 'string' ? args.parentTaskId.trim().toLowerCase() : ''
      const tasks = rt.state.tasks
        .filter((t) => (wantStatus === '' ? true : t.status === wantStatus))
        .filter((t) => (wantCwd === '' ? true : normalizePathForCompare(t.cwd || '') === wantCwd))
        .filter((t) => (wantParent === '' ? true : asString(t.parentTaskId).toLowerCase() === wantParent))
        .map(mcpTaskView)
      return {
        content: [{ type: 'text', text: JSON.stringify({ count: tasks.length, tasks }, null, 2) }],
        structuredContent: { count: tasks.length, tasks },
        isError: false,
      }
    }
    case 'followup_worker': {
      const value = await followupDirectWorkerTask(rt, args.id, args.message)
      const waitCommand = buildBackgroundWaitCommand(rt, value.taskId)
      const payload = { ...value, waitCommand }
      const text =
        '已向 ' +
        value.taskId +
        ' 的 Worker 会话 ' +
        value.workerSessionId +
        ' 追发指令，任务已回到 doing。' +
        (waitCommand
          ? '\n后台无阻塞等待命令（推荐丢入后台终端执行并立即结束本轮释放主对话，完成后自动唤醒）：\n' + waitCommand
          : '')
      return {
        content: [{ type: 'text', text }],
        structuredContent: payload,
        isError: false,
      }
    }
    case 'merge_worktree': {
      reloadBoardIfStale(rt)
      const discardOnly = args.discardOnly === true
      const value = mergeAndCleanupTaskWorktree(rt, args.id, {
        cleanup: args.cleanup !== false,
        discardOnly,
      })
      const task = findTask(rt.state, args.id)
      let autoSettledDone = false
      if (!value.conflict && value.cleaned && task.status === 'doing') {
        const shouldMarkDone =
          args.markDone === true ||
          (args.markDone !== false &&
            !discardOnly &&
            task.autoDispatch === DIRECT_WORKER_AUTO_MARK &&
            task.workerRunState === 'ended')
        if (shouldMarkDone) {
          applyTaskUpdate(rt.state, task.id, { status: 'done', lastError: '' })
          commitBoard(rt.state, rt.filePath)
          autoSettledDone = true
        }
      }
      notifyTaskWaiters(rt)
      const view = mcpTaskView(task)
      const suffix = autoSettledDone
        ? '；卡片已自动置为 done 并清除阻塞报错。'
        : !value.conflict && value.cleaned && task.status === 'doing'
          ? '（卡片当前仍为 doing，如需完结或归档请调用 update_task）。'
          : ''
      return {
        content: [{ type: 'text', text: value.summary + suffix }],
        structuredContent: { ...value, task: view },
        isError: false,
      }
    }
    case 'update_task': {
      reloadBoardIfStale(rt)
      const patch = {}
      for (const key of ['status', 'title', 'note', 'result', 'lastError', 'needsUser', 'question', 'questionOptions']) {
        if (args[key] !== undefined) patch[key] = args[key]
      }
      if (typeof patch.note === 'string') assertNoteAttachments(patch.note)
      const task = applyTaskUpdate(rt.state, args.id, patch)
      commitBoard(rt.state, rt.filePath)
      notifyTaskWaiters(rt)
      if (task.status === 'archived') await archiveDirectWorkerSessions(rt, [task])
      const view = mcpTaskView(task)
      const text =
        '已更新任务 ' +
        view.id +
        ' [' +
        view.status +
        '] ' +
        view.title +
        (view.lastError ? '（错误：' + view.lastError + '）' : '')
      return {
        content: [{ type: 'text', text }],
        structuredContent: { task: view },
        isError: false,
      }
    }
    case 'delete_task': {
      reloadBoardIfStale(rt)
      const task = deleteTask(rt.state, args.id)
      commitBoard(rt.state, rt.filePath)
      notifyTaskWaiters(rt)
      await archiveDirectWorkerSessions(rt, [task])
      return {
        content: [{ type: 'text', text: '已删除任务 ' + task.id + '（' + task.title + '）。' }],
        structuredContent: { deleted: true, id: task.id },
        isError: false,
      }
    }
    case 'switch_worker_model': {
      reloadBoardIfStale(rt)
      const sel =
        args.clear === true ? null : { provider: args.provider, model: args.model, reasoningEffort: args.reasoningEffort }
      const value = await switchAllWorkersModel(rt, sel, {
        taskId: typeof args.taskId === 'string' ? args.taskId : '',
        interruptRunning: args.interruptRunning === true,
      })
      const label = value.workerModel ? value.workerModel.provider + '/' + value.workerModel.model : '跟随组长/默认'
      const text =
        'Worker 模型已更新为 ' +
        label +
        '（已同步 ' +
        value.applied +
        ' 个在跑 Worker，其中立即中断续跑 ' +
        value.interrupted +
        ' 个）。'
      return { content: [{ type: 'text', text }], structuredContent: value, isError: false }
    }
    case 'list_schedules': {
      reloadBoardIfStale(rt)
      const list = Array.isArray(rt.state.schedules) ? rt.state.schedules : []
      const enabledOnly = args.enabledOnly === true
      const wantCwd = typeof args.cwd === 'string' && args.cwd.trim() !== '' ? normalizePathForCompare(args.cwd) : ''
      const schedules = list
        .filter((s) => (!enabledOnly ? true : s && s.enabled !== false))
        .filter((s) => (wantCwd === '' ? true : normalizePathForCompare(s && s.cwd) === wantCwd))
        .map(scheduleBrief)
      const rendered = renderScheduleList({ count: schedules.length, schedules })
      return { content: rendered, structuredContent: { count: schedules.length, schedules }, isError: false }
    }
    case 'save_schedule': {
      reloadBoardIfStale(rt)
      for (const field of ['steps', 'verify', 'note']) {
        if (typeof args[field] === 'string') assertNoteAttachments(args[field])
      }
      let resolvedCwd = undefined
      if (typeof args.cwd === 'string' && args.cwd.trim() !== '') {
        const hit = resolveWorkspaceTarget(args.cwd.trim(), listWorkspaces(rt))
        resolvedCwd = hit || args.cwd.trim()
      }
      const existingId = trimmed(args.id, 40)
      if (existingId !== '') {
        const patch = {}
        for (const key of [
          'title',
          'sopId',
          'steps',
          'verify',
          'onVerifyFail',
          'note',
          'kind',
          'intervalMinutes',
          'dailyTime',
          'executionMode',
          'enabled',
          'skipIfActive',
        ]) {
          if (args[key] !== undefined) patch[key] = args[key]
        }
        if (resolvedCwd !== undefined) patch.cwd = resolvedCwd
        const updated = applyScheduleUpdate(rt.state, existingId, patch)
        commitBoard(rt.state, rt.filePath)
        const brief = scheduleBrief(updated)
        return {
          content: renderScheduleOne('已更新定时 SOP ', brief),
          structuredContent: { action: 'updated', schedule: brief },
          isError: false,
        }
      }
      const created = addSchedule(rt.state, { ...args, cwd: resolvedCwd !== undefined ? resolvedCwd : null })
      commitBoard(rt.state, rt.filePath)
      const brief = scheduleBrief(created)
      return {
        content: renderScheduleOne('已创建定时 SOP ', brief),
        structuredContent: { action: 'created', schedule: brief },
        isError: false,
      }
    }
    case 'delete_schedule': {
      reloadBoardIfStale(rt)
      const deleted = deleteSchedule(rt.state, args.id)
      commitBoard(rt.state, rt.filePath)
      const brief = scheduleBrief(deleted)
      return {
        content: renderScheduleOne('已删除定时 SOP ', brief),
        structuredContent: { deleted: brief },
        isError: false,
      }
    }
    case 'run_schedule': {
      reloadBoardIfStale(rt)
      const schedule = findSchedule(rt.state, args.id)
      const outcome = await executeScheduleOnce(rt, schedule, { manual: true })
      if (outcome.task && outcome.task.status === 'todo') {
        tick(rt, { taskId: outcome.task.id }).catch(() => {
          /* ignore */
        })
      }
      const brief = scheduleBrief(outcome.schedule)
      const taskInfo = outcome.task ? taskBrief(outcome.task) : null
      return {
        content: [
          {
            type: 'text',
            text:
              '已触发定时 SOP ' +
              brief.id +
              '「' +
              brief.title +
              '」' +
              (taskInfo ? ' → 任务 ' + taskInfo.id : ''),
          },
        ],
        structuredContent: { schedule: brief, task: taskInfo, skipped: Boolean(outcome.skipped) },
        isError: false,
      }
    }
    case 'stop_worker': {
      const value = stopTaskWorker(rt, args.id)
      const text = value.stopped
        ? '已中止任务 ' + value.task.id + ' 的在跑 Worker（会话 ' + value.workerSessionId + '），现场改动与工作树已保留。'
        : '已将任务 ' + value.task.id + ' 标记为手动停止（原 Worker 已不在运行中）。'
      return { content: [{ type: 'text', text }], structuredContent: value, isError: false }
    }
    case 'list_sops': {
      reloadBoardIfStale(rt)
      const list = Array.isArray(rt.state.sops) ? rt.state.sops : []
      const enabledOnly = args.enabledOnly === true
      const wantCwd = typeof args.cwd === 'string' && args.cwd.trim() !== '' ? normalizePathForCompare(args.cwd) : ''
      const sops = list
        .filter((s) => (!enabledOnly ? true : s && s.enabled !== false))
        .filter((s) => (wantCwd === '' ? true : !s.cwd || normalizePathForCompare(s.cwd) === wantCwd))
        .map(sopBrief)
      return { content: renderSopList({ count: sops.length, sops }), structuredContent: { count: sops.length, sops }, isError: false }
    }
    case 'get_sop': {
      reloadBoardIfStale(rt)
      const sop = findSop(rt.state, args.id)
      const brief = sopBrief(sop)
      return { content: renderSopOne('SOP 详情 ', brief), structuredContent: { sop: brief }, isError: false }
    }
    case 'save_sop': {
      reloadBoardIfStale(rt)
      for (const field of ['steps', 'verify', 'when']) {
        if (typeof args[field] === 'string') assertNoteAttachments(args[field])
      }
      let resolvedCwd = undefined
      if (args.global === true) {
        resolvedCwd = null
      } else if (typeof args.cwd === 'string' && args.cwd.trim() !== '') {
        const hit = resolveWorkspaceTarget(args.cwd.trim(), listWorkspaces(rt))
        resolvedCwd = hit || args.cwd.trim()
      }
      const existingId = trimmed(args.id, 40)
      if (existingId !== '') {
        const patch = {}
        for (const key of ['title', 'when', 'steps', 'verify', 'onVerifyFail', 'enabled']) {
          if (args[key] !== undefined) patch[key] = args[key]
        }
        if (resolvedCwd !== undefined) patch.cwd = resolvedCwd
        const updated = applySopUpdate(rt.state, existingId, patch)
        commitBoard(rt.state, rt.filePath)
        const brief = sopBrief(updated)
        return { content: renderSopOne('已更新 SOP ', brief), structuredContent: { action: 'updated', sop: brief }, isError: false }
      }
      const created = addSop(rt.state, { ...args, cwd: resolvedCwd !== undefined ? resolvedCwd : null })
      commitBoard(rt.state, rt.filePath)
      const brief = sopBrief(created)
      return { content: renderSopOne('已创建 SOP ', brief), structuredContent: { action: 'created', sop: brief }, isError: false }
    }
    case 'delete_sop': {
      reloadBoardIfStale(rt)
      const deleted = deleteSop(rt.state, args.id)
      commitBoard(rt.state, rt.filePath)
      const brief = sopBrief(deleted)
      return { content: renderSopOne('已删除 SOP ', brief), structuredContent: { deleted: brief }, isError: false }
    }
    default:
      throw new BoardError('not-found', '未知 MCP 工具：' + String(name))
  }
}

/** 处理单条 MCP JSON-RPC 2.0 消息（纯函数式入口，便于单测与 HTTP/stdio 复用）。 */
export async function handleMcpRpcMessage(rt, message) {
  if (!isPlainObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return mcpJsonRpcErr(message && message.id, -32600, 'Invalid Request')
  }
  const { id, method, params } = message
  const isNotification = id === undefined || id === null
  if (method.startsWith('notifications/')) {
    return null
  }
  if (isNotification && method !== 'initialize') {
    return null
  }
  try {
    if (method === 'initialize') {
      const clientVersion = isPlainObject(params) && typeof params.protocolVersion === 'string' && params.protocolVersion.trim() !== ''
        ? params.protocolVersion.trim()
        : MCP_PROTOCOL_VERSION
      return mcpJsonRpcOk(id, {
        protocolVersion: clientVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-dispatch-board', version: PLUGIN_VERSION },
        instructions: MCP_SERVER_INSTRUCTIONS,
      })
    }
    if (method === 'ping') {
      return mcpJsonRpcOk(id, {})
    }
    if (method === 'tools/list') {
      return mcpJsonRpcOk(id, { tools: MCP_TOOLS })
    }
    if (method === 'tools/call') {
      if (!isPlainObject(params) || typeof params.name !== 'string' || params.name.trim() === '') {
        return mcpJsonRpcErr(id, -32602, 'Invalid params: missing tool name')
      }
      try {
        const result = await executeMcpTool(rt, params.name.trim(), params.arguments)
        return mcpJsonRpcOk(id, result)
      } catch (toolErr) {
        return mcpJsonRpcOk(id, {
          content: [{ type: 'text', text: describeError(toolErr) }],
          isError: true,
        })
      }
    }
    return mcpJsonRpcErr(id, -32601, 'Method not found: ' + method)
  } catch (error) {
    return mcpJsonRpcErr(id, -32603, describeError(error))
  }
}

/** 处理 `POST /taskboard/mcp`（Streamable HTTP MCP 传输层，仅限 loopback）。 */
export async function handleMcpHttp(rt, req, res) {
  if (req.method === 'OPTIONS' || req.method === 'DELETE') {
    try {
      res.statusCode = 204
      res.setHeader('allow', 'POST, DELETE, OPTIONS')
      res.setHeader('cache-control', 'no-store')
      res.end()
    } catch {
      /* ignore */
    }
    return
  }
  if (req.method !== 'POST') {
    try {
      res.setHeader('allow', 'POST, DELETE, OPTIONS')
    } catch {
      /* ignore */
    }
    return sendPlain(res, 405, 'method not allowed')
  }
  const contentType = String((req.headers && req.headers['content-type']) || '')
  if (!contentType.toLowerCase().includes('application/json')) {
    return sendPlain(res, 415, 'expected application/json')
  }
  let body = ''
  try {
    body = await readRequestBody(req, MAX_BODY_BYTES)
  } catch (err) {
    return sendJson(res, 400, mcpJsonRpcErr(null, -32700, describeError(err)))
  }
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    return sendJson(res, 400, mcpJsonRpcErr(null, -32700, 'Parse error: invalid JSON'))
  }
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return sendJson(res, 400, mcpJsonRpcErr(null, -32600, 'Invalid Request: empty batch'))
    }
    const responses = []
    for (const item of parsed) {
      const reply = await handleMcpRpcMessage(rt, item)
      if (reply !== null) responses.push(reply)
    }
    if (responses.length === 0) {
      try {
        res.statusCode = 202
        res.end()
      } catch {
        /* ignore */
      }
      return
    }
    return sendJson(res, 200, responses)
  }
  const reply = await handleMcpRpcMessage(rt, parsed)
  if (reply === null) {
    try {
      res.statusCode = 202
      res.end()
    } catch {
      /* ignore */
    }
    return
  }
  return sendJson(res, 200, reply)
}

/* ------------------------------------------------------------------ *
 * v0.7.0：全局 Worker 模型热切换 & 模型重试卡死自救
 * ------------------------------------------------------------------ */

function retryingSessionStore(rt) {
  if (!rt.retryingSessions) rt.retryingSessions = new Map()
  return rt.retryingSessions
}

export function collectRetryingSessions(rt) {
  const out = {}
  if (!rt || !rt.retryingSessions || rt.retryingSessions.size === 0) return out
  const agents = serviceOf(rt.ctx, 'agents')
  for (const [sid, info] of rt.retryingSessions.entries()) {
    const live = liveAgentOf(agents, sid)
    if (agents && typeof agents.get === 'function' && (!live || live.status !== 'running')) {
      rt.retryingSessions.delete(sid)
      continue
    }
    out[sid] = { ...info }
  }
  return out
}

/**
 * 枚举当前 DSH 已配置的所有可用模型（按 provider 分组），供看板「设置」下拉框使用。
 * 任一 provider 读取报错时静默跳过该组，不拖垮其它可用 provider。
 */
export async function listAvailableModels(ctx) {
  const llm = serviceOf(ctx, 'llm')
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return []
  let providers = []
  try {
    providers = llm.listProviders() || []
  } catch {
    return []
  }
  const hasResolveInfo = typeof llm.resolveModelInfo === 'function'
  const groups = []
  for (const provider of providers) {
    if (!provider || typeof provider.id !== 'string' || provider.id === '') continue
    try {
      const rawModels = await llm.listModels(provider.id)
      const candidates = (Array.isArray(rawModels) ? rawModels : []).filter(
        (item) => item && typeof item.id === 'string' && item.id !== '',
      )
      const models = await Promise.all(
        candidates.map(async (item) => {
          const entry = {
            id: item.id,
            name: typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : item.id,
            badge: typeof item.badge === 'string' ? item.badge : '',
          }
          if (hasResolveInfo) {
            try {
              const info = await llm.resolveModelInfo(provider.id, item.id)
              const r = info && isPlainObject(info.reasoning) ? info.reasoning : null
              if (r && Array.isArray(r.efforts) && r.efforts.length > 0) {
                const efforts = r.efforts
                  .filter((e) => e && typeof e.id === 'string' && e.id.trim() !== '')
                  .map((e) => ({
                    id: e.id.trim(),
                    name: typeof e.name === 'string' && e.name.trim() !== '' ? e.name.trim() : e.id.trim(),
                    ...(typeof e.description === 'string' && e.description.trim() !== ''
                      ? { description: e.description.trim() }
                      : {}),
                  }))
                if (efforts.length > 0) {
                  entry.reasoning = {
                    efforts,
                    ...(typeof r.defaultEffort === 'string' && r.defaultEffort.trim() !== ''
                      ? { defaultEffort: r.defaultEffort.trim() }
                      : {}),
                  }
                }
              }
            } catch {
              /* 单模型 resolveModelInfo 失败不影响展示该模型 */
            }
          }
          return entry
        }),
      )
      if (models.length > 0) {
        groups.push({
          id: provider.id,
          name: typeof provider.name === 'string' && provider.name.trim() !== '' ? provider.name.trim() : provider.id,
          models,
        })
      }
    } catch {
      /* 单个 provider 异常跳过 */
    }
  }
  return groups
}

function workerModelLabel(selection) {
  if (!selection) return '默认模型'
  const base = selection.provider + '/' + selection.model
  return selection.reasoningEffort ? base + ' (' + selection.reasoningEffort + ')' : base
}

/**
 * 将新模型应用到单个在跑 Worker 会话：
 *  1. 调用 `agent.model.select(selection)`（无论当前是否报错，下一步请求自动切到新模型）；
 *  2. 若该 Worker 正处于 `llm/retry` 重试退避，或显式传了 `interruptRunning: true` 且正在运行：
 *     立刻 `cancel({ kind: 'user' }, { keepInbox: true })` 打断死等请求，并同步 `followup(...)`
 *     触发 DSH 原生 `wakingAfterAbort` 原地保留上下文与 Worktree 续跑。
 */
export async function applyModelToWorkerAgent(rt, agent, selection, options = {}) {
  if (!agent || !agent.model || typeof agent.model.select !== 'function') {
    return { applied: false, interrupted: false, reason: 'no-model-api' }
  }
  const sid = agentSessionId(agent) || ''
  agent.model.select(selection)

  const retryingStore = retryingSessionStore(rt)
  const isRetrying = sid !== '' && retryingStore.has(sid)
  const isRunning = agent.status === 'running'
  const shouldInterrupt = isRunning && (options.interruptRunning === true || isRetrying)

  if (shouldInterrupt && typeof agent.cancel === 'function' && typeof agent.followup === 'function') {
    const tracker = sid !== '' ? directWorkerStore(rt).get(sid) : undefined
    if (tracker && !tracker.settled) {
      tracker.switchingModel = true
      tracker.stopReason = ''
      tracker.errorMessage = ''
    }
    const label = workerModelLabel(selection)
    const resumeText =
      '任务看板已切换执行模型为 ' + label + '，请直接基于已有进展继续完成当前任务（不要重复已完成的步骤）。'
    try {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      agent.followup(createBoardUserMessage(resumeText))
      if (sid !== '') retryingStore.delete(sid)
      if (tracker && !tracker.settled && typeof agent.whenIdle === 'function') {
        const nextIdle = Promise.resolve(agent.whenIdle())
        nextIdle
          .then(() => {
            if (!tracker.switchingModel) settleDirectWorker(rt, sid)
          })
          .catch((err) => {
            if (!tracker.switchingModel) settleDirectWorker(rt, sid, { stopReason: 'error', errorMessage: describeError(err) })
          })
      }
      try {
        const sessions = serviceOf(rt.ctx, 'sessions')
        if (sessions && typeof sessions.flush === 'function' && agent.session) {
          await sessions.flush(agent.session)
        }
      } catch {
        /* best-effort flush */
      }
    } finally {
      if (tracker) {
        queueMicrotask(() => {
          tracker.switchingModel = false
        })
      }
    }
    return { applied: true, interrupted: true }
  }

  return { applied: true, interrupted: false }
}

/** 收集目标范围内所有在线的 Worker Agent（同时覆盖组长 subagent 与 MCP 直连 Worker，去重且绝不含组长自身）。 */
export async function collectLiveWorkerAgents(rt, options = {}) {
  const agents = serviceOf(rt.ctx, 'agents')
  if (!agents || typeof agents.get !== 'function') return []
  const subagents = serviceOf(rt.ctx, 'subagents')
  const wantTaskId = typeof options.taskId === 'string' ? options.taskId.trim() : ''
  const wantLeadId = typeof options.leadSessionId === 'string' ? options.leadSessionId.trim() : ''

  const leadIds = new Set()
  const config = normalizeConfig(rt.state.config)
  if (config.workspaceLeads && isPlainObject(config.workspaceLeads)) {
    for (const entry of Object.values(config.workspaceLeads)) {
      if (entry && typeof entry.sessionId === 'string' && entry.sessionId !== '') leadIds.add(entry.sessionId)
    }
  }
  if (config.mainSessionId) leadIds.add(config.mainSessionId)

  const seen = new Set()
  const result = []
  const addById = (sid) => {
    const id = typeof sid === 'string' ? sid.trim() : ''
    if (id === '' || seen.has(id) || leadIds.has(id)) return
    const live = liveAgentOf(agents, id)
    if (!live) return
    seen.add(id)
    result.push(live)
  }

  if (wantTaskId !== '') {
    const task = findTask(rt.state, wantTaskId)
    if (asString(task.workerSessionId).trim() !== '') addById(task.workerSessionId)
    return result
  }

  for (const task of rt.state.tasks || []) {
    if (!task || task.status !== 'doing') continue
    if (wantLeadId !== '' && task.dispatchedSessionId !== wantLeadId && task.sessionId !== wantLeadId) continue
    if (asString(task.workerSessionId).trim() !== '') addById(task.workerSessionId)
  }

  if (wantLeadId === '') {
    for (const sid of directWorkerStore(rt).keys()) addById(sid)
  }

  if (subagents && typeof subagents.listDescendants === 'function') {
    const parents = wantLeadId !== '' ? [wantLeadId] : [...leadIds]
    for (const parentId of parents) {
      try {
        const rows = await subagents.listDescendants(parentId)
        for (const row of Array.isArray(rows) ? rows : []) {
          if (row && typeof row.id === 'string' && row.id !== '') addById(row.id)
        }
      } catch {
        /* ignore single parent failure */
      }
    }
  }

  return result
}

/**
 * v0.7.0：切换看板全局 Worker 模型（或清除回「跟随组长/默认」），并立即同步到所有在跑 Worker。
 */
export async function switchAllWorkersModel(rt, rawSelection, options = {}) {
  const persist = options.persist !== false && !(typeof options.taskId === 'string' && options.taskId.trim() !== '')
  if (rawSelection === null) {
    if (persist) {
      const nextConfig = normalizeConfig({ ...rt.state.config, workerModel: null })
      rt.state.config = nextConfig
      commitBoard(rt.state, rt.filePath)
    }
    return { workerModel: null, applied: 0, interrupted: 0, totalLive: 0, errors: [] }
  }

  const selection = normalizeWorkerModel(rawSelection)
  if (!selection) {
    throw new BoardError('bad-request', '切换 Worker 模型需要同时提供非空的 provider 与 model')
  }

  const llm = serviceOf(rt.ctx, 'llm')
  if (llm && typeof llm.resolveCallConfig === 'function') {
    try {
      await llm.resolveCallConfig(selection)
    } catch (err) {
      throw new BoardError('bad-request', '所选模型当前不可用（' + workerModelLabel(selection) + '）：' + describeError(err))
    }
  }

  if (persist) {
    const nextConfig = normalizeConfig({ ...rt.state.config, workerModel: selection })
    rt.state.config = nextConfig
    commitBoard(rt.state, rt.filePath)
  }

  const workers = await collectLiveWorkerAgents(rt, options)
  let applied = 0
  let interrupted = 0
  const errors = []
  for (const worker of workers) {
    try {
      const outcome = await applyModelToWorkerAgent(rt, worker, selection, {
        interruptRunning: options.interruptRunning === true,
      })
      if (outcome.applied) applied += 1
      if (outcome.interrupted) interrupted += 1
    } catch (err) {
      errors.push((agentSessionId(worker) || 'unknown') + ': ' + describeError(err))
    }
  }

  console.log(
    '[taskboard] Worker 模型已切换为 ' +
      workerModelLabel(selection) +
      '：同步 ' +
      applied +
      '/' +
      workers.length +
      ' 个在跑 Worker（立即中断续跑 ' +
      interrupted +
      ' 个）',
  )
  return {
    workerModel: persist ? selection : normalizeConfig(rt.state.config).workerModel,
    applied,
    interrupted,
    totalLive: workers.length,
    errors,
  }
}

function isKnownLeadSession(rt, sid) {
  if (!sid || !rt || !rt.state) return false
  const config = normalizeConfig(rt.state.config)
  if (config.workspaceLeads && isPlainObject(config.workspaceLeads)) {
    for (const entry of Object.values(config.workspaceLeads)) {
      if (entry && entry.sessionId === sid) return true
    }
  }
  return (rt.state.tasks || []).some((t) => t && t.status === 'doing' && t.dispatchedSessionId === sid)
}

/**
 * v0.7.0：注册 Worker 模型全局同步与重试观察挂钩：
 *  - `session/event` (`llm/retry` / `assistant/message` / `turn/end`)：维护 `retryingSessions` 视图；
 *  - `session/event` (`model/selection`)：当 `config.workerModel === null`（跟随组长模式）且组长切换模型时，
 *    自动同步到该组长名下所有在跑 Worker 并解救重试卡死任务；
 *  - `subagent/start`：当 `config.workerModel` 已配置时，新启动的 subagent Worker 从首步即自动使用该模型。
 */
export function registerWorkerModelHooks(ctx, rt) {
  if (!ctx || typeof ctx.on !== 'function') return false
  ctx.on(
    'session/event',
    (session, event) => {
      try {
        const sid = session && typeof session.id === 'string' ? session.id : ''
        if (sid === '' || !event) return
        const nowMs = Date.now()
        // v0.12.1：轻量记录会话最后活跃时间（除 llm/retry 外），供长耗时任务巡检区分「真在推进」与「卡死无输出」。
        if (event.type !== 'llm/retry') sessionLastActivityStore(rt).set(sid, nowMs)
        const store = retryingSessionStore(rt)
        if (event.type === 'llm/retry') {
          const data = isPlainObject(event.data) ? event.data : {}
          const failure = isPlainObject(data.failure) ? data.failure : {}
          const prevRetry = store.get(sid)
          store.set(sid, {
            retry: Number.isFinite(Number(data.retry)) ? Number(data.retry) : 1,
            maxRetries: Number.isFinite(Number(data.maxRetries)) ? Number(data.maxRetries) : null,
            provider: trimmed(data.provider, 80),
            message: trimmed(failure.message || failure.code || '模型请求重试中', 240),
            firstAt: prevRetry && Number.isFinite(prevRetry.firstAt) ? prevRetry.firstAt : nowMs,
            updatedAt: iso(nowMs),
          })
        } else if (event.type === 'assistant/message' || event.type === 'turn/end') {
          store.delete(sid)
        } else if (event.type === 'model/selection') {
          // 仅在「跟随组长/默认」（config.workerModel === null）时，联动组长切模型到其名下在跑 Worker。
          const cfg = normalizeConfig(rt.state.config)
          if (cfg.workerModel !== null) return
          if (!isKnownLeadSession(rt, sid)) return
          const sel = normalizeWorkerModel(event.data)
          if (!sel) return
          switchAllWorkersModel(rt, sel, { persist: false, leadSessionId: sid, interruptRunning: false }).catch((err) =>
            console.warn('[taskboard] 跟随组长同步 Worker 模型失败：' + describeError(err)),
          )
        }
      } catch {
        /* never break session event pipeline */
      }
    },
    { global: true },
  )
  ctx.on(
    'subagent/start',
    (info) => {
      try {
        const childId = info && typeof info.id === 'string' ? info.id.trim() : ''
        if (childId === '') return
        const cfg = normalizeConfig(rt.state.config)
        if (!cfg.workerModel) return
        const agents = serviceOf(rt.ctx, 'agents')
        const child = liveAgentOf(agents, childId)
        if (child && child.model && typeof child.model.select === 'function') {
          child.model.select(cfg.workerModel)
        }
      } catch (err) {
        console.warn('[taskboard] 新 subagent 应用全局 Worker 模型失败：' + describeError(err))
      }
    },
    { global: true },
  )
  ctx.on(
    'agent/disposed',
    (payload) => {
      try {
        const sid = agentSessionId(payload && payload.agent) || ''
        if (sid !== '') {
          retryingSessionStore(rt).delete(sid)
          sessionLastActivityStore(rt).delete(sid)
        }
      } catch {
        /* ignore */
      }
    },
    { global: true },
  )
  return true
}

/* ------------------------------------------------------------------ *
 * v0.8.0：定时 SOP 任务调度引擎（每隔 N 分钟 / 每天固定 HH:MM）
 * ------------------------------------------------------------------ */

const SCHEDULE_FAIL_POLICY_DESC = Object.freeze({
  'needs-user': '验证不通过时立即在看板标为「待你处理」（needsUser:true），在 question 中写清验证失败证据与待拍板选项，不要静默置为 done。',
  'retry-once': '验证不通过时先自动返工修复并重新验证 1 次；若第 2 次验证仍不通过，再在看板标为「待你处理」（needsUser:true）通知用户。',
  'record-error': '验证不通过时不打扰用户，把具体验证失败原因写入卡片 lastError 与 result 后结束本轮。',
})

const SCHEDULE_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    sopId: { type: 'string' },
    steps: { type: 'string' },
    verify: { type: 'string' },
    onVerifyFail: { type: 'string' },
    note: { type: 'string' },
    cwd: { type: 'string' },
    kind: { type: 'string' },
    intervalMinutes: { type: 'integer' },
    dailyTime: { type: 'string' },
    executionMode: { type: 'string' },
    enabled: { type: 'boolean' },
    skipIfActive: { type: 'boolean' },
    lastRunAt: { type: 'string' },
    nextRunAt: { type: 'string' },
    lastTaskId: { type: 'string' },
    lastSkipReason: { type: 'string' },
    runCount: { type: 'integer' },
  },
}

const MAX_SOP_WHEN_CHARS = 300
export const SOP_NODE_KINDS = Object.freeze(['trigger', 'step', 'verify', 'fail'])
const MAX_SOP_GRAPH_NODES = 30
const MAX_SOP_GRAPH_EDGES = 60
const MAX_SOP_NODE_TITLE_CHARS = 80
const MAX_SOP_NODE_BODY_CHARS = 2000
const MAX_SOP_EDGE_LABEL_CHARS = 32
const MAX_SOP_COORD = 4000
const SOP_NODE_DEFAULT_TITLE = Object.freeze({
  trigger: '触发条件',
  step: '执行步骤',
  verify: '独立验证',
  fail: '失败处理',
})

function clampSopCoord(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(MAX_SOP_COORD, Math.round(n)))
}

/** v0.11.0：校验 SOP 流程图节点正文合计附件数不超过单条上限。 */
function assertSopGraphAttachments(graph) {
  if (!isPlainObject(graph) || !Array.isArray(graph.nodes)) return
  const combined = graph.nodes
    .map((n) => (isPlainObject(n) && typeof n.body === 'string' ? n.body : ''))
    .filter(Boolean)
    .join('\n')
  if (combined !== '') assertNoteAttachments(combined)
}

/** v0.11.0：归一化可视化 SOP 流程图（校验节点/坐标/边并清理悬空边与重复边）。 */
export function normalizeSopGraph(raw) {
  if (!isPlainObject(raw) || !Array.isArray(raw.nodes)) return null
  const nodes = []
  const seenNodeIds = new Set()
  for (let i = 0; i < raw.nodes.length && nodes.length < MAX_SOP_GRAPH_NODES; i += 1) {
    const item = raw.nodes[i]
    if (!isPlainObject(item)) continue
    let id = trimmed(item.id, 40) || 'n-' + String(i + 1)
    if (seenNodeIds.has(id)) {
      let suffix = 2
      while (seenNodeIds.has(id + '-' + suffix)) suffix += 1
      id = id + '-' + suffix
    }
    seenNodeIds.add(id)
    const kind = SOP_NODE_KINDS.includes(item.kind) ? item.kind : 'step'
    const title = trimmed(item.title, MAX_SOP_NODE_TITLE_CHARS) || SOP_NODE_DEFAULT_TITLE[kind]
    const body = truncateNote(item.body, MAX_SOP_NODE_BODY_CHARS)
    const x = clampSopCoord(item.x, 32 + nodes.length * 240)
    const y = clampSopCoord(item.y, 48)
    nodes.push({ id, kind, title, body, x, y })
  }
  if (nodes.length === 0) return null
  const edges = []
  const seenEdgeIds = new Set()
  const seenPairs = new Set()
  const rawEdges = Array.isArray(raw.edges) ? raw.edges : []
  for (let i = 0; i < rawEdges.length && edges.length < MAX_SOP_GRAPH_EDGES; i += 1) {
    const item = rawEdges[i]
    if (!isPlainObject(item)) continue
    const from = trimmed(item.from, 40)
    const to = trimmed(item.to, 40)
    if (!from || !to || from === to) continue
    if (!seenNodeIds.has(from) || !seenNodeIds.has(to)) continue
    const pairKey = from + '->' + to
    if (seenPairs.has(pairKey)) continue
    seenPairs.add(pairKey)
    let id = trimmed(item.id, 40) || 'e-' + String(edges.length + 1)
    if (seenEdgeIds.has(id)) {
      let suffix = 2
      while (seenEdgeIds.has(id + '-' + suffix)) suffix += 1
      id = id + '-' + suffix
    }
    seenEdgeIds.add(id)
    edges.push({
      id,
      from,
      to,
      label: trimmed(item.label, MAX_SOP_EDGE_LABEL_CHARS),
    })
  }
  return { nodes, edges }
}

/** v0.11.0：把纯文本 SOP 自动转换成从左到右排布的默认流程图，方便旧 SOP 或工具新建 SOP 直接可视化编辑。 */
export function buildDefaultSopGraph(sop) {
  const src = isPlainObject(sop) ? sop : {}
  const whenText = trimmed(src.when, MAX_SOP_WHEN_CHARS)
  const stepsText = truncateNote(src.steps, MAX_NOTE_CHARS)
  const verifyText = truncateNote(src.verify, MAX_VERIFY_CHARS)
  const failPolicy = SCHEDULE_FAIL_POLICIES.includes(src.onVerifyFail) ? src.onVerifyFail : DEFAULT_SCHEDULE_FAIL_POLICY

  const nodes = []
  const edges = []
  let x = 32
  const mainY = 48
  const dx = 240

  const triggerId = 'n-trigger'
  nodes.push({
    id: triggerId,
    kind: 'trigger',
    title: '触发条件',
    body: whenText,
    x,
    y: mainY,
  })
  x += dx

  const rawLines = stepsText
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:\d+[.)、]|[-*•])\s*/, '').trim())
    .filter(Boolean)

  const stepItems = []
  if (rawLines.length === 0) {
    stepItems.push({ title: '步骤 1', body: '' })
  } else {
    const maxStepNodes = 8
    const head = rawLines.slice(0, maxStepNodes - 1)
    const tail = rawLines.slice(maxStepNodes - 1)
    const merged = rawLines.length <= maxStepNodes ? rawLines : [...head, tail.join('\n')]
    merged.forEach((line, idx) => {
      const m = /^([^：:\n]{2,20})[：:]\s*(.+)$/s.exec(line)
      if (m) {
        stepItems.push({ title: m[1].trim(), body: m[2].trim() })
      } else if (line.length <= 20 && !line.includes('\n')) {
        stepItems.push({ title: line, body: '' })
      } else {
        stepItems.push({ title: '步骤 ' + String(idx + 1), body: line })
      }
    })
  }

  let prevId = triggerId
  stepItems.forEach((item, idx) => {
    const id = 'n-step-' + String(idx + 1)
    nodes.push({
      id,
      kind: 'step',
      title: item.title,
      body: item.body,
      x,
      y: mainY,
    })
    edges.push({ id: 'e-' + String(edges.length + 1), from: prevId, to: id, label: '' })
    prevId = id
    x += dx
  })

  if (verifyText !== '') {
    const verifyId = 'n-verify'
    nodes.push({
      id: verifyId,
      kind: 'verify',
      title: '独立验证',
      body: verifyText,
      x,
      y: mainY,
    })
    edges.push({ id: 'e-' + String(edges.length + 1), from: prevId, to: verifyId, label: '' })

    const failId = 'n-fail'
    const failDesc =
      failPolicy === 'retry-once'
        ? '自动返工重验 1 次，仍不通过则进「待你处理」'
        : failPolicy === 'record-error'
          ? '记录异常原因后结束，不打扰用户'
          : '验证不通过时进入「待你处理」向用户汇报'
    nodes.push({
      id: failId,
      kind: 'fail',
      title: '失败处理',
      body: failDesc,
      x,
      y: mainY + 176,
    })
    edges.push({ id: 'e-' + String(edges.length + 1), from: verifyId, to: failId, label: '不通过' })
  }

  return normalizeSopGraph({ nodes, edges })
}

/** v0.11.0：按图的拓扑顺序（并列按画布坐标 x/y）将流程图编译回精简文本 when / steps / verify，供组长与 Worker 执行。 */
export function compileSopGraphToFields(rawGraph, fallback = {}) {
  const graph = normalizeSopGraph(rawGraph)
  if (!graph) {
    return {
      when: trimmed(fallback.when, MAX_SOP_WHEN_CHARS),
      steps: truncateNote(fallback.steps, MAX_NOTE_CHARS),
      verify: truncateNote(fallback.verify, MAX_VERIFY_CHARS),
    }
  }
  const byId = new Map(graph.nodes.map((n) => [n.id, n]))
  const indeg = new Map(graph.nodes.map((n) => [n.id, 0]))
  const outgoing = new Map(graph.nodes.map((n) => [n.id, []]))
  for (const edge of graph.edges) {
    outgoing.get(edge.from).push(edge)
    indeg.set(edge.to, (indeg.get(edge.to) || 0) + 1)
  }

  const cmpNode = (a, b) => a.x - b.x || a.y - b.y || a.id.localeCompare(b.id)
  const ready = graph.nodes.filter((n) => indeg.get(n.id) === 0).sort(cmpNode)
  const ordered = []
  const visited = new Set()

  while (ready.length > 0) {
    const cur = ready.shift()
    if (visited.has(cur.id)) continue
    visited.add(cur.id)
    ordered.push(cur)
    for (const edge of outgoing.get(cur.id) || []) {
      const nextDeg = (indeg.get(edge.to) || 0) - 1
      indeg.set(edge.to, nextDeg)
      if (nextDeg === 0 && !visited.has(edge.to)) {
        ready.push(byId.get(edge.to))
      }
    }
    ready.sort(cmpNode)
  }
  // 存在环路（例如失败后回流到步骤）时，剩余节点按画布从左到右补齐，保证不丢节点。
  const remaining = graph.nodes.filter((n) => !visited.has(n.id)).sort(cmpNode)
  for (const n of remaining) ordered.push(n)

  const formatNodeText = (node, genericRe) => {
    const title = trimmed(node.title, MAX_SOP_NODE_TITLE_CHARS)
    const body = truncateNote(node.body, MAX_SOP_NODE_BODY_CHARS)
    const isGeneric = genericRe.test(title)
    if (isGeneric && body !== '') return body
    if (title !== '' && body !== '') return title + '：' + body
    return body || (isGeneric ? '' : title)
  }

  const branchSuffix = (node) => {
    const outs = (outgoing.get(node.id) || []).filter((e) => e.label !== '')
    if (outs.length === 0) return ''
    const bits = outs.map((e) => {
      const target = byId.get(e.to)
      return e.label + ' → ' + (target ? target.title : e.to)
    })
    return '（分支：' + bits.join('；') + '）'
  }

  const triggerParts = []
  const stepParts = []
  const verifyParts = []
  const failParts = []

  for (const node of ordered) {
    if (node.kind === 'trigger') {
      const text = formatNodeText(node, /^(?:触发条件|Trigger)$/i)
      if (text) triggerParts.push(text)
    } else if (node.kind === 'step') {
      const text = formatNodeText(node, /^(?:步骤\s*\d+|执行步骤|Step\s*\d*)$/i)
      const suffix = branchSuffix(node)
      const combined = (text || node.title) + suffix
      if (combined.trim() !== '') stepParts.push(combined)
    } else if (node.kind === 'verify') {
      const text = formatNodeText(node, /^(?:独立验证|Verify)$/i)
      const suffix = branchSuffix(node)
      const combined = (text || node.title) + suffix
      if (combined.trim() !== '') verifyParts.push(combined)
    } else if (node.kind === 'fail') {
      const text = formatNodeText(node, /^(?:失败处理|On Fail)$/i)
      const suffix = branchSuffix(node)
      const combined = (text || '') + suffix
      if (combined.trim() !== '') failParts.push(combined)
    }
  }

  const steps = stepParts.map((line, idx) => String(idx + 1) + '. ' + line).join('\n')
  const verifyMerged = [
    ...verifyParts,
    ...failParts.map((line) => '失败处理：' + line),
  ].join('\n')

  return {
    when: trimmed(triggerParts.join('；'), MAX_SOP_WHEN_CHARS),
    steps: truncateNote(steps, MAX_NOTE_CHARS),
    verify: truncateNote(verifyMerged, MAX_VERIFY_CHARS),
  }
}

const SOP_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    when: { type: 'string' },
    steps: { type: 'string' },
    verify: { type: 'string' },
    onVerifyFail: { type: 'string' },
    cwd: { type: 'string' },
    enabled: { type: 'boolean' },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
  },
}

const SOP_LIST_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    count: { type: 'integer' },
    sops: { type: 'array', items: SOP_ITEM_SCHEMA },
  },
}

const SOP_GET_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sop: SOP_ITEM_SCHEMA,
  },
}

const SOP_ONE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string' },
    sop: SOP_ITEM_SCHEMA,
  },
}

const SOP_DELETE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    deleted: SOP_ITEM_SCHEMA,
  },
}

export function sopBrief(s) {
  return {
    id: s.id,
    title: s.title,
    when: s.when || '',
    steps: s.steps || '',
    verify: s.verify || '',
    onVerifyFail: s.onVerifyFail || DEFAULT_SCHEDULE_FAIL_POLICY,
    cwd: s.cwd || '',
    enabled: s.enabled !== false,
    createdAt: s.createdAt || '',
    updatedAt: s.updatedAt || '',
  }
}

function renderSopOne(prefix, s) {
  const parts = [
    prefix + s.id + '「' + s.title + '」（' + (s.enabled ? '启用中' : '已暂停') + ' · ' + (s.cwd ? '工作区 ' + basename(s.cwd) : '全局通用') + '）',
  ]
  if (s.when) parts.push('适用场景：' + s.when)
  if (s.steps) parts.push('执行流程：\n' + s.steps)
  if (s.verify) parts.push('独立验证标准：\n' + s.verify + '\n失败策略：' + s.onVerifyFail)
  return [{ type: 'text', text: parts.join('\n') }]
}

function renderSopList(value) {
  const list = Array.isArray(value && value.sops) ? value.sops : []
  if (list.length === 0) return [{ type: 'text', text: 'SOP 流程库目前为空。' }]
  const lines = list.map((s) => {
    const scope = s.cwd ? basename(s.cwd) : '全局'
    const bits = [s.enabled ? '启用' : '暂停', scope, s.verify ? '含验证(' + s.onVerifyFail + ')' : ''].filter(Boolean)
    return '- ' + s.id + ' [' + bits.join(' | ') + '] ' + s.title + (s.when ? ' — 适用：' + s.when : '')
  })
  return [{ type: 'text', text: '共 ' + list.length + ' 条 SOP 流程：\n' + lines.join('\n') }]
}

export function normalizeSop(raw, index = 0, now = Date.now()) {
  if (!isPlainObject(raw)) return null
  const title = trimmed(raw.title, MAX_TITLE_CHARS)
  if (title === '') return null
  const id = trimmed(raw.id, 40) || 'sop-' + String(index + 1)
  const onVerifyFail = SCHEDULE_FAIL_POLICIES.includes(raw.onVerifyFail) ? raw.onVerifyFail : DEFAULT_SCHEDULE_FAIL_POLICY
  const createdAt = asString(raw.createdAt) || iso(now)
  const updatedAt = asString(raw.updatedAt) || createdAt
  const graph = raw.graph !== undefined && raw.graph !== null ? normalizeSopGraph(raw.graph) : null
  return {
    id,
    title,
    when: trimmed(raw.when, MAX_SOP_WHEN_CHARS),
    steps: truncateNote(raw.steps, MAX_NOTE_CHARS),
    verify: truncateNote(raw.verify, MAX_VERIFY_CHARS),
    onVerifyFail,
    cwd: typeof raw.cwd === 'string' && raw.cwd.trim() !== '' ? raw.cwd.trim() : null,
    enabled: raw.enabled !== false,
    graph,
    createdAt,
    updatedAt,
  }
}

function nextSopId(state) {
  const n = Number.isFinite(Number(state.nextSopId)) && Number(state.nextSopId) >= 1 ? Math.round(Number(state.nextSopId)) : 1
  state.nextSopId = n + 1
  return 'sop-' + String(n)
}

export function findSop(state, id) {
  const target = trimmed(id, 40)
  if (target === '') throw new BoardError('bad-request', 'SOP id 不能为空')
  const list = Array.isArray(state && state.sops) ? state.sops : []
  const hit = list.find((item) => item && item.id === target)
  if (!hit) throw new BoardError('not-found', '找不到 SOP：' + target)
  return hit
}

export function addSop(state, input, now = Date.now()) {
  if (!isPlainObject(input)) throw new BoardError('bad-request', '参数必须是对象')
  const title = trimmed(input.title, MAX_TITLE_CHARS)
  if (title === '') throw new BoardError('bad-request', 'SOP 名称不能为空')
  const onVerifyFail = input.onVerifyFail === undefined ? DEFAULT_SCHEDULE_FAIL_POLICY : String(input.onVerifyFail).trim()
  if (!SCHEDULE_FAIL_POLICIES.includes(onVerifyFail)) {
    throw new BoardError('bad-request', '不支持的验证失败策略：' + onVerifyFail)
  }
  const cwd = typeof input.cwd === 'string' && input.cwd.trim() !== '' ? input.cwd.trim() : null
  if (!Array.isArray(state.sops)) state.sops = []
  const graph = input.graph !== undefined && input.graph !== null ? normalizeSopGraph(input.graph) : null
  const compiled = graph ? compileSopGraphToFields(graph) : null
  const stamp = iso(now)
  const sop = {
    id: nextSopId(state),
    title,
    when: compiled ? compiled.when : trimmed(input.when, MAX_SOP_WHEN_CHARS),
    steps: compiled ? compiled.steps : truncateNote(input.steps, MAX_NOTE_CHARS),
    verify: compiled ? compiled.verify : truncateNote(input.verify, MAX_VERIFY_CHARS),
    onVerifyFail,
    cwd,
    enabled: input.enabled !== false,
    graph,
    createdAt: stamp,
    updatedAt: stamp,
  }
  state.sops.push(sop)
  return sop
}

export function applySopUpdate(state, id, patch, now = Date.now()) {
  if (!isPlainObject(patch)) throw new BoardError('bad-request', '更新参数必须是对象')
  const sop = findSop(state, id)
  if (patch.title !== undefined) {
    const nextTitle = trimmed(patch.title, MAX_TITLE_CHARS)
    if (nextTitle === '') throw new BoardError('bad-request', 'SOP 名称不能为空')
    sop.title = nextTitle
  }
  const hasTextPatch = patch.when !== undefined || patch.steps !== undefined || patch.verify !== undefined
  if (patch.graph !== undefined) {
    if (patch.graph === null) {
      sop.graph = null
    } else {
      const nextGraph = normalizeSopGraph(patch.graph)
      sop.graph = nextGraph
      if (nextGraph) {
        const compiled = compileSopGraphToFields(nextGraph)
        sop.when = compiled.when
        sop.steps = compiled.steps
        sop.verify = compiled.verify
      }
    }
  } else if (hasTextPatch) {
    if (patch.when !== undefined) sop.when = trimmed(patch.when, MAX_SOP_WHEN_CHARS)
    if (patch.steps !== undefined) sop.steps = truncateNote(patch.steps, MAX_NOTE_CHARS)
    if (patch.verify !== undefined) sop.verify = truncateNote(patch.verify, MAX_VERIFY_CHARS)
    // 文本模式或模型工具更新了步骤/验证后，清除旧图缓存，下次打开可视化编辑器时按新文本自动重排。
    sop.graph = null
  }
  if (patch.onVerifyFail !== undefined) {
    const nextPolicy = String(patch.onVerifyFail).trim()
    if (!SCHEDULE_FAIL_POLICIES.includes(nextPolicy)) {
      throw new BoardError('bad-request', '不支持的验证失败策略：' + nextPolicy)
    }
    sop.onVerifyFail = nextPolicy
  }
  if (patch.cwd !== undefined) {
    sop.cwd = typeof patch.cwd === 'string' && patch.cwd.trim() !== '' ? patch.cwd.trim() : null
  }
  if (patch.enabled !== undefined) sop.enabled = patch.enabled !== false
  sop.updatedAt = iso(now)
  return sop
}

export function deleteSop(state, id) {
  const sop = findSop(state, id)
  const idx = state.sops.indexOf(sop)
  if (idx >= 0) state.sops.splice(idx, 1)
  return sop
}

/** 返回适用于指定工作区（全局通用 + 匹配该 cwd）的全部已启用 SOP。 */
export function listMatchingSops(state, cwd) {
  const list = Array.isArray(state && state.sops) ? state.sops : []
  const want = typeof cwd === 'string' && cwd.trim() !== '' ? normalizePathForCompare(cwd) : ''
  return list.filter((s) => {
    if (!s || s.enabled === false) return false
    if (!s.cwd) return true
    if (want === '') return false
    return normalizePathForCompare(s.cwd) === want
  })
}

/**
 * v0.10.0：一键安全中止进行中任务当前正在运行或重试卡死的 Worker。
 * 绝不删除已有文件改动或隔离 Worktree，方便用户复核或点「打回」重跑。
 */
export function stopTaskWorker(rt, id, now = Date.now()) {
  reloadBoardIfStale(rt)
  const task = findTask(rt.state, id)
  if (task.status !== 'doing') {
    throw new BoardError('conflict', '只有「进行中」的任务可以停止执行（当前状态：' + task.status + '）')
  }
  const workerId = asString(task.workerSessionId).trim()
  let stopped = false
  if (workerId !== '') {
    // 先摘除直连 Worker 追踪器，避免 cancel() 触发 whenIdle() 竞态覆盖手动停止原因。
    const store = directWorkerStore(rt)
    const tracker = store.get(workerId)
    if (tracker) {
      tracker.settled = true
      store.delete(workerId)
    }
    retryingSessionStore(rt).delete(workerId)
    const agents = serviceOf(rt.ctx, 'agents')
    const liveWorker = liveAgentOf(agents, workerId)
    if (liveWorker && typeof liveWorker.cancel === 'function') {
      try {
        liveWorker.cancel({ kind: 'user' })
        stopped = true
      } catch (err) {
        console.warn('[taskboard] 手动中止 Worker 失败（' + workerId + '）：' + describeError(err))
      }
    }
  }
  task.workerRunState = 'failed'
  task.lastError = '已由用户手动停止执行'
  task.updatedAt = iso(now)
  commitBoard(rt.state, rt.filePath)
  notifyTaskWaiters(rt)
  console.log('[taskboard] 用户手动停止任务 Worker：' + task.id + (workerId ? '（' + workerId + '）' : ''))
  return { task: { ...task }, stopped, workerSessionId: workerId }
}

function readAgentCurrentModel(agent) {
  if (!agent) return null
  try {
    const session = agent.session
    const events = session && (Array.isArray(session.events) ? session.events : typeof session.listEvents === 'function' ? session.listEvents() : null)
    if (Array.isArray(events)) {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i]
        if (!ev || ev.type !== 'model/selection') continue
        const sel = normalizeWorkerModel(ev.data)
        if (sel) return sel
      }
    }
    if (agent.model && isPlainObject(agent.model.current)) {
      const sel = normalizeWorkerModel(agent.model.current)
      if (sel) return sel
    }
  } catch {
    /* best effort */
  }
  return null
}

/** v0.10.0：采集在线任务关联会话的当前生效模型（纯运行时视图，供卡片详情展示）。 */
export function collectSessionModels(rt) {
  const out = {}
  if (!rt || !rt.state) return out
  const agents = serviceOf(rt.ctx, 'agents')
  if (!agents || typeof agents.get !== 'function') return out
  const sids = new Set()
  for (const task of Array.isArray(rt.state.tasks) ? rt.state.tasks : []) {
    if (!task || task.status === 'archived') continue
    const w = asString(task.workerSessionId).trim()
    const d = asString(task.dispatchedSessionId).trim()
    if (w !== '') sids.add(w)
    if (d !== '') sids.add(d)
  }
  for (const sid of sids) {
    const live = liveAgentOf(agents, sid)
    const sel = readAgentCurrentModel(live)
    if (sel) out[sid] = sel
  }
  return out
}

/** 解析定时任务实际执行的 SOP 内容：若关联了 sopId 且库中存在该 SOP，实时取 SOP 最新内容；否则沿用定时任务自身字段。 */
export function resolveEffectiveScheduleSop(state, schedule) {
  const sopId = trimmed(schedule && schedule.sopId, 40)
  if (sopId !== '') {
    const list = Array.isArray(state && state.sops) ? state.sops : []
    const hit = list.find((item) => item && item.id === sopId)
    if (hit) {
      return {
        ...schedule,
        sopId: hit.id,
        sopTitle: hit.title,
        steps: hit.steps || schedule.steps || '',
        verify: hit.verify || schedule.verify || '',
        onVerifyFail: hit.onVerifyFail || schedule.onVerifyFail || DEFAULT_SCHEDULE_FAIL_POLICY,
        note: schedule.note || '',
      }
    }
  }
  return { ...schedule }
}

const SCHEDULE_LIST_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    count: { type: 'integer' },
    schedules: { type: 'array', items: SCHEDULE_ITEM_SCHEMA },
  },
}

const SCHEDULE_ONE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string' },
    schedule: SCHEDULE_ITEM_SCHEMA,
  },
}

const SCHEDULE_DELETE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    deleted: SCHEDULE_ITEM_SCHEMA,
  },
}

const SCHEDULE_RUN_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    schedule: SCHEDULE_ITEM_SCHEMA,
    task: TASK_ONE_OUTPUT_SCHEMA.properties.task,
    taskId: { type: 'string' },
    skipped: { type: 'boolean' },
  },
}

export function scheduleBrief(s) {
  return {
    id: s.id,
    title: s.title,
    sopId: s.sopId || '',
    steps: s.steps || '',
    verify: s.verify || '',
    onVerifyFail: s.onVerifyFail || DEFAULT_SCHEDULE_FAIL_POLICY,
    note: s.note || '',
    cwd: s.cwd || '',
    kind: s.kind || 'interval',
    intervalMinutes: s.intervalMinutes,
    dailyTime: s.dailyTime,
    executionMode: s.executionMode || 'lead',
    enabled: s.enabled !== false,
    skipIfActive: s.skipIfActive !== false,
    lastRunAt: s.lastRunAt || '',
    nextRunAt: s.nextRunAt || '',
    lastTaskId: s.lastTaskId || '',
    lastSkipReason: s.lastSkipReason || '',
    runCount: Number(s.runCount) || 0,
  }
}

function formatScheduleCycleText(s) {
  if (s.kind === 'daily') return '每天 ' + (s.dailyTime || DEFAULT_SCHEDULE_DAILY_TIME)
  const mins = Number(s.intervalMinutes) || DEFAULT_SCHEDULE_MINUTES
  return mins >= 60 && mins % 60 === 0 ? '每 ' + String(mins / 60) + ' 小时' : '每 ' + String(mins) + ' 分钟'
}

function renderScheduleOne(prefix, s) {
  const parts = [
    prefix + s.id + '「' + s.title + '」',
    '周期：' + formatScheduleCycleText(s) + ' · ' + (s.enabled ? '启用中' : '已暂停') + ' · 执行：' + (s.executionMode === 'direct-worker' ? '直连 Worker' : '组长派单'),
  ]
  if (s.cwd) parts.push('工作区：' + s.cwd)
  if (s.nextRunAt) parts.push('下次执行：' + s.nextRunAt)
  if (s.steps) parts.push('执行流程：' + s.steps)
  if (s.verify) parts.push('独立验证：' + s.verify + '（失败策略：' + s.onVerifyFail + '）')
  if (s.note) parts.push('补充：' + s.note)
  return [{ type: 'text', text: parts.join('\n') }]
}

function renderScheduleList(value) {
  const list = Array.isArray(value && value.schedules) ? value.schedules : []
  if (list.length === 0) return [{ type: 'text', text: '当前没有定时 SOP 计划。' }]
  const lines = list.map((s) => {
    const status = s.enabled ? '启用' : '暂停'
    const cycle = formatScheduleCycleText(s)
    const mode = s.executionMode === 'direct-worker' ? '直连Worker' : '组长派单'
    const extra = [s.verify ? '含独立验证(' + s.onVerifyFail + ')' : '', s.lastTaskId ? '最近:' + s.lastTaskId : '', '已跑' + String(s.runCount || 0) + '次']
      .filter(Boolean)
      .join(' · ')
    return '- ' + s.id + ' [' + status + ' | ' + cycle + ' | ' + mode + '] ' + s.title + (extra ? '（' + extra + '）' : '')
  })
  return [{ type: 'text', text: '共 ' + list.length + ' 条定时 SOP：\n' + lines.join('\n') }]
}

/**
 * v0.8.1：按结构化 SOP 拼装投递给组长 / 直连 Worker 的完整任务指令。
 * 若 `steps` 与 `verify` 均为空，则退回兼容 v0.8.0 的自由文本 `note`。
 */
export function buildScheduleTaskNote(schedule, options = {}) {
  if (!schedule || typeof schedule !== 'object') return ''
  const directWorker = options.directWorker === true
  const steps = typeof schedule.steps === 'string' ? schedule.steps.trim() : ''
  const verify = typeof schedule.verify === 'string' ? schedule.verify.trim() : ''
  const note = typeof schedule.note === 'string' ? schedule.note.trim() : ''
  const policy = SCHEDULE_FAIL_POLICIES.includes(schedule.onVerifyFail) ? schedule.onVerifyFail : DEFAULT_SCHEDULE_FAIL_POLICY
  if (steps === '' && verify === '') {
    return note
  }
  const sections = ['【定时 SOP：' + (schedule.id || 's-?') + ' · ' + (schedule.title || '') + '】']
  const flowText = steps || note
  if (flowText !== '') {
    sections.push('## 执行流程\n' + flowText)
  }
  if (steps !== '' && note !== '') {
    sections.push('## 补充背景\n' + note)
  }
  if (verify !== '') {
    sections.push('## 独立验证标准（执行完后必须逐项核验）\n' + verify)
    const policyLines = ['- 策略（' + policy + '）：' + SCHEDULE_FAIL_POLICY_DESC[policy]]
    if (directWorker) {
      policyLines.push(
        '- 【宿主自动验收标记】你在最终汇报的最后一行必须严格输出 `VERIFY_STATUS: PASS`（全部验证通过）或 `VERIFY_STATUS: FAIL：<一句具体失败原因>`（任一验证项未通过）。',
      )
    }
    sections.push('## 验证不通过处理\n' + policyLines.join('\n'))
  }
  return truncateNote(sections.join('\n\n'), MAX_NOTE_CHARS)
}

/**
 * v0.8.1：解析直连 Worker 最终输出里的 `VERIFY_STATUS: PASS | FAIL` 标记（取最后一次出现）。
 */
export function parseSopVerifyOutcome(text) {
  if (typeof text !== 'string' || text.trim() === '') return { status: 'UNKNOWN', reason: '' }
  const re = /^\s*(?:[-*]\s*)?`?VERIFY_STATUS\s*:\s*(PASS|FAIL)(?:\s*[-–—:：]\s*(.+?))?`?\s*$/gim
  let last = null
  let m
  while ((m = re.exec(text)) !== null) {
    last = m
  }
  if (!last) return { status: 'UNKNOWN', reason: '' }
  const status = String(last[1] || '').toUpperCase() === 'FAIL' ? 'FAIL' : 'PASS'
  const reason = trimmed(last[2] || '', 300)
  return { status, reason }
}

/** 规范化每天固定时间（`HH:MM`，24 小时制本地时间）；非法值回退 `'09:00'`。 */
export function normalizeDailyTime(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  const m = /^(\d{1,2}):(\d{2})$/.exec(text)
  if (!m) return DEFAULT_SCHEDULE_DAILY_TIME
  const hh = Number(m[1])
  const mm = Number(m[2])
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return DEFAULT_SCHEDULE_DAILY_TIME
  }
  return String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0')
}

function normalizeScheduleMinutes(raw) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_SCHEDULE_MINUTES
  return Math.min(Math.max(Math.round(n), MIN_SCHEDULE_MINUTES), MAX_SCHEDULE_MINUTES)
}

/**
 * 计算一条定时 SOP 的下一次触发时间（ISO 字符串，严格晚于 `now`）；暂停时返回 `null`。
 *  - `interval`：`now + intervalMinutes * 60_000`
 *  - `daily`：本地时区下一个 `HH:MM`（今天该时刻晚于 `now` 则取今天，否则取明天）
 */
export function computeNextScheduleRun(schedule, now = Date.now()) {
  if (!schedule || schedule.enabled === false) return null
  if (schedule.kind === 'daily') {
    const [hh, mm] = normalizeDailyTime(schedule.dailyTime).split(':').map(Number)
    const d = new Date(now)
    d.setHours(hh, mm, 0, 0)
    if (d.getTime() <= now) d.setDate(d.getDate() + 1)
    return d.toISOString()
  }
  const mins = normalizeScheduleMinutes(schedule.intervalMinutes)
  return iso(now + mins * 60 * 1000)
}

export function normalizeSchedule(raw, index = 0, now = Date.now()) {
  if (!isPlainObject(raw)) return null
  const title = trimmed(raw.title, MAX_TITLE_CHARS)
  if (title === '') return null
  const id = trimmed(raw.id, 40) || 's-' + String(index + 1)
  const kind = SCHEDULE_KINDS.includes(raw.kind) ? raw.kind : 'interval'
  const intervalMinutes = normalizeScheduleMinutes(raw.intervalMinutes)
  const dailyTime = normalizeDailyTime(raw.dailyTime)
  const executionMode = SCHEDULE_EXECUTION_MODES.includes(raw.executionMode) ? raw.executionMode : 'lead'
  const onVerifyFail = SCHEDULE_FAIL_POLICIES.includes(raw.onVerifyFail) ? raw.onVerifyFail : DEFAULT_SCHEDULE_FAIL_POLICY
  const enabled = raw.enabled !== false
  const skipIfActive = raw.skipIfActive !== false
  const runCountRaw = Number(raw.runCount)
  const createdAt = asString(raw.createdAt) || iso(now)
  const updatedAt = asString(raw.updatedAt) || createdAt
  const schedule = {
    id,
    title,
    sopId: trimmed(raw.sopId, 40) || null,
    steps: truncateNote(raw.steps, MAX_NOTE_CHARS),
    verify: truncateNote(raw.verify, MAX_VERIFY_CHARS),
    onVerifyFail,
    note: truncateNote(raw.note, MAX_NOTE_CHARS),
    cwd: typeof raw.cwd === 'string' && raw.cwd.trim() !== '' ? raw.cwd.trim() : null,
    kind,
    intervalMinutes,
    dailyTime,
    executionMode,
    enabled,
    skipIfActive,
    lastRunAt: asString(raw.lastRunAt) || null,
    nextRunAt: enabled ? asString(raw.nextRunAt) || null : null,
    lastTaskId: trimmed(raw.lastTaskId, 40) || null,
    lastSkipReason: trimmed(raw.lastSkipReason, 200),
    runCount: Number.isFinite(runCountRaw) && runCountRaw >= 0 ? Math.round(runCountRaw) : 0,
    createdAt,
    updatedAt,
  }
  if (schedule.enabled && !schedule.nextRunAt) {
    schedule.nextRunAt = computeNextScheduleRun(schedule, now)
  }
  return schedule
}

function nextScheduleId(state) {
  const n = Number.isFinite(Number(state.nextScheduleId)) && Number(state.nextScheduleId) >= 1 ? Math.round(Number(state.nextScheduleId)) : 1
  state.nextScheduleId = n + 1
  return 's-' + String(n)
}

export function findSchedule(state, id) {
  const target = trimmed(id, 40)
  if (target === '') throw new BoardError('bad-request', '定时任务 id 不能为空')
  const list = Array.isArray(state.schedules) ? state.schedules : []
  const hit = list.find((item) => item && item.id === target)
  if (!hit) throw new BoardError('not-found', '找不到定时任务：' + target)
  return hit
}

export function addSchedule(state, input, now = Date.now()) {
  if (!isPlainObject(input)) throw new BoardError('bad-request', '参数必须是对象')
  const title = trimmed(input.title, MAX_TITLE_CHARS)
  if (title === '') throw new BoardError('bad-request', '定时任务标题不能为空')
  const kind = input.kind === undefined ? 'interval' : String(input.kind).trim()
  if (!SCHEDULE_KINDS.includes(kind)) throw new BoardError('bad-request', '不支持的定时期类型：' + kind)
  const executionMode = input.executionMode === undefined ? 'lead' : String(input.executionMode).trim()
  if (!SCHEDULE_EXECUTION_MODES.includes(executionMode)) {
    throw new BoardError('bad-request', '不支持的执行方式：' + executionMode)
  }
  const onVerifyFail = input.onVerifyFail === undefined ? DEFAULT_SCHEDULE_FAIL_POLICY : String(input.onVerifyFail).trim()
  if (!SCHEDULE_FAIL_POLICIES.includes(onVerifyFail)) {
    throw new BoardError('bad-request', '不支持的验证失败策略：' + onVerifyFail)
  }
  let intervalMinutes = DEFAULT_SCHEDULE_MINUTES
  if (input.intervalMinutes !== undefined && input.intervalMinutes !== null && input.intervalMinutes !== '') {
    const n = Number(input.intervalMinutes)
    if (!Number.isFinite(n) || n < MIN_SCHEDULE_MINUTES || n > MAX_SCHEDULE_MINUTES) {
      throw new BoardError('bad-request', '间隔分钟数必须在 ' + MIN_SCHEDULE_MINUTES + ' 到 ' + MAX_SCHEDULE_MINUTES + ' 之间')
    }
    intervalMinutes = Math.round(n)
  }
  let dailyTime = DEFAULT_SCHEDULE_DAILY_TIME
  if (kind === 'daily') {
    const rawTime = typeof input.dailyTime === 'string' ? input.dailyTime.trim() : ''
    if (rawTime !== '' && !/^(\d{1,2}):(\d{2})$/.test(rawTime)) {
      throw new BoardError('bad-request', '每天固定时间格式必须是 HH:MM（如 09:00）')
    }
    if (rawTime !== '') {
      const [h, m] = rawTime.split(':').map(Number)
      if (h < 0 || h > 23 || m < 0 || m > 59) throw new BoardError('bad-request', '每天固定时间超出合法范围（00:00-23:59）')
      dailyTime = normalizeDailyTime(rawTime)
    }
  }
  const cwd = typeof input.cwd === 'string' && input.cwd.trim() !== '' ? input.cwd.trim() : null
  if (executionMode === 'direct-worker' && !cwd) {
    throw new BoardError('bad-request', '直连纯 Worker 模式必须指定所属工作区（cwd）')
  }
  const sopIdRaw = trimmed(input.sopId, 40)
  if (sopIdRaw !== '') findSop(state, sopIdRaw)
  if (!Array.isArray(state.schedules)) state.schedules = []
  const stamp = iso(now)
  const enabled = input.enabled !== false
  const schedule = {
    id: nextScheduleId(state),
    title,
    sopId: sopIdRaw || null,
    steps: truncateNote(input.steps, MAX_NOTE_CHARS),
    verify: truncateNote(input.verify, MAX_VERIFY_CHARS),
    onVerifyFail,
    note: truncateNote(input.note, MAX_NOTE_CHARS),
    cwd,
    kind,
    intervalMinutes,
    dailyTime,
    executionMode,
    enabled,
    skipIfActive: input.skipIfActive !== false,
    lastRunAt: null,
    nextRunAt: null,
    lastTaskId: null,
    lastSkipReason: '',
    runCount: 0,
    createdAt: stamp,
    updatedAt: stamp,
  }
  schedule.nextRunAt = computeNextScheduleRun(schedule, now)
  state.schedules.push(schedule)
  return schedule
}

export function applyScheduleUpdate(state, id, patch, now = Date.now()) {
  if (!isPlainObject(patch)) throw new BoardError('bad-request', '更新参数必须是对象')
  const schedule = findSchedule(state, id)
  let timingChanged = false

  if (patch.title !== undefined) {
    const nextTitle = trimmed(patch.title, MAX_TITLE_CHARS)
    if (nextTitle === '') throw new BoardError('bad-request', '定时任务标题不能为空')
    schedule.title = nextTitle
  }
  if (patch.sopId !== undefined) {
    const nextSopId = trimmed(patch.sopId, 40)
    if (nextSopId !== '') findSop(state, nextSopId)
    schedule.sopId = nextSopId || null
  }
  if (patch.steps !== undefined) schedule.steps = truncateNote(patch.steps, MAX_NOTE_CHARS)
  if (patch.verify !== undefined) schedule.verify = truncateNote(patch.verify, MAX_VERIFY_CHARS)
  if (patch.onVerifyFail !== undefined) {
    const nextPolicy = String(patch.onVerifyFail).trim()
    if (!SCHEDULE_FAIL_POLICIES.includes(nextPolicy)) {
      throw new BoardError('bad-request', '不支持的验证失败策略：' + nextPolicy)
    }
    schedule.onVerifyFail = nextPolicy
  }
  if (patch.note !== undefined) schedule.note = truncateNote(patch.note, MAX_NOTE_CHARS)
  if (patch.cwd !== undefined) {
    schedule.cwd = typeof patch.cwd === 'string' && patch.cwd.trim() !== '' ? patch.cwd.trim() : null
  }
  if (patch.kind !== undefined) {
    const nextKind = String(patch.kind).trim()
    if (!SCHEDULE_KINDS.includes(nextKind)) throw new BoardError('bad-request', '不支持的定时期类型：' + nextKind)
    if (schedule.kind !== nextKind) {
      schedule.kind = nextKind
      timingChanged = true
    }
  }
  if (patch.intervalMinutes !== undefined) {
    const n = Number(patch.intervalMinutes)
    if (!Number.isFinite(n) || n < MIN_SCHEDULE_MINUTES || n > MAX_SCHEDULE_MINUTES) {
      throw new BoardError('bad-request', '间隔分钟数必须在 ' + MIN_SCHEDULE_MINUTES + ' 到 ' + MAX_SCHEDULE_MINUTES + ' 之间')
    }
    const mins = Math.round(n)
    if (schedule.intervalMinutes !== mins) {
      schedule.intervalMinutes = mins
      timingChanged = true
    }
  }
  if (patch.dailyTime !== undefined) {
    const rawTime = typeof patch.dailyTime === 'string' ? patch.dailyTime.trim() : ''
    if (!/^(\d{1,2}):(\d{2})$/.test(rawTime)) {
      throw new BoardError('bad-request', '每天固定时间格式必须是 HH:MM（如 09:00）')
    }
    const [h, m] = rawTime.split(':').map(Number)
    if (h < 0 || h > 23 || m < 0 || m > 59) throw new BoardError('bad-request', '每天固定时间超出合法范围（00:00-23:59）')
    const normalized = normalizeDailyTime(rawTime)
    if (schedule.dailyTime !== normalized) {
      schedule.dailyTime = normalized
      timingChanged = true
    }
  }
  if (patch.executionMode !== undefined) {
    const nextMode = String(patch.executionMode).trim()
    if (!SCHEDULE_EXECUTION_MODES.includes(nextMode)) {
      throw new BoardError('bad-request', '不支持的执行方式：' + nextMode)
    }
    schedule.executionMode = nextMode
  }
  if (schedule.executionMode === 'direct-worker' && !schedule.cwd) {
    throw new BoardError('bad-request', '直连纯 Worker 模式必须指定所属工作区（cwd）')
  }
  if (patch.skipIfActive !== undefined) schedule.skipIfActive = patch.skipIfActive !== false
  if (patch.enabled !== undefined) {
    const nextEnabled = patch.enabled !== false
    if (schedule.enabled !== nextEnabled) {
      schedule.enabled = nextEnabled
      timingChanged = true
    }
  }

  if (!schedule.enabled) {
    schedule.nextRunAt = null
  } else if (timingChanged || !schedule.nextRunAt) {
    schedule.nextRunAt = computeNextScheduleRun(schedule, now)
  }
  schedule.updatedAt = iso(now)
  return schedule
}

export function deleteSchedule(state, id) {
  const schedule = findSchedule(state, id)
  const idx = state.schedules.indexOf(schedule)
  if (idx >= 0) state.schedules.splice(idx, 1)
  return schedule
}

/** 检查指定定时计划是否仍有未完成的上一轮任务（todo 或 doing）。 */
export function hasActiveTaskForSchedule(state, scheduleId) {
  const target = trimmed(scheduleId, 40)
  if (!state || !Array.isArray(state.tasks) || target === '') return false
  return state.tasks.some((t) => t && t.scheduleId === target && (t.status === 'todo' || t.status === 'doing'))
}

/** 触发一次定时 SOP：按执行方式建卡交组长或直接启动纯 Worker，并推进下次触发时间。 */
export async function executeScheduleOnce(rt, schedule, options = {}) {
  const manual = options.manual === true
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const stamp = iso(now)

  if (!manual && schedule.skipIfActive && hasActiveTaskForSchedule(rt.state, schedule.id)) {
    schedule.nextRunAt = computeNextScheduleRun(schedule, now)
    schedule.lastSkipReason = 'active-task'
    schedule.updatedAt = stamp
    commitBoard(rt.state, rt.filePath)
    return { schedule: { ...schedule }, task: null, skipped: true, reason: 'active-task' }
  }

  let createdTask = null
  const effective = resolveEffectiveScheduleSop(rt.state, schedule)
  const hasVerify = typeof effective.verify === 'string' && effective.verify.trim() !== ''
  if (schedule.executionMode === 'direct-worker') {
    if (!schedule.cwd) {
      throw new BoardError('bad-request', '直连纯 Worker 模式缺少工作区路径（cwd）')
    }
    const structuredPrompt = buildScheduleTaskNote(effective, { directWorker: true })
    const structuredNote = buildScheduleTaskNote(effective, { directWorker: false })
    const dispatched = await dispatchDirectWorkerTask(rt, {
      title: schedule.title,
      prompt: structuredPrompt || schedule.title,
      note: structuredNote,
      cwd: schedule.cwd,
      sopVerify: hasVerify
        ? {
            required: true,
            onVerifyFail: effective.onVerifyFail || DEFAULT_SCHEDULE_FAIL_POLICY,
            retryCount: 0,
            scheduleTitle: schedule.title,
          }
        : null,
    })
    const liveTask = taskById(rt.state, dispatched.taskId)
    if (liveTask) {
      liveTask.source = 'schedule'
      liveTask.scheduleId = schedule.id
      createdTask = liveTask
    }
  } else {
    createdTask = addTask(
      rt.state,
      {
        title: schedule.title,
        note: buildScheduleTaskNote(effective, { directWorker: false }),
        cwd: schedule.cwd,
        source: 'schedule',
        scheduleId: schedule.id,
      },
      now,
    )
  }

  schedule.lastRunAt = stamp
  schedule.nextRunAt = schedule.enabled ? computeNextScheduleRun(schedule, now) : null
  schedule.lastTaskId = createdTask ? createdTask.id : schedule.lastTaskId
  schedule.lastSkipReason = ''
  schedule.runCount = (Number(schedule.runCount) || 0) + 1
  schedule.updatedAt = stamp
  commitBoard(rt.state, rt.filePath)
  notifyTaskWaiters(rt)
  console.log(
    '[taskboard] 定时 SOP 已触发：' +
      schedule.id +
      ' 「' +
      schedule.title +
      '」→ ' +
      (createdTask ? createdTask.id : 'ok') +
      (schedule.nextRunAt ? '（下次 ' + schedule.nextRunAt + '）' : '（已暂停）'),
  )
  return { schedule: { ...schedule }, task: createdTask ? { ...createdTask } : null, skipped: false }
}

/** 巡检所有到期定时 SOP（每次 tick 最多触发一次每条到期计划，防休眠补跑风暴）。 */
export async function processDueSchedules(rt, now = Date.now()) {
  const outcome = { triggered: 0, skipped: 0, errors: 0, ids: [] }
  if (!rt || !rt.state || !Array.isArray(rt.state.schedules) || rt.state.schedules.length === 0) return outcome
  for (const schedule of [...rt.state.schedules]) {
    if (!schedule || schedule.enabled === false) continue
    const dueAt = timeOrNull(schedule.nextRunAt)
    if (dueAt === null) {
      schedule.nextRunAt = computeNextScheduleRun(schedule, now)
      schedule.updatedAt = iso(now)
      commitBoard(rt.state, rt.filePath)
      continue
    }
    if (now < dueAt) continue
    try {
      const res = await executeScheduleOnce(rt, schedule, { manual: false, now })
      if (res.skipped) outcome.skipped += 1
      else {
        outcome.triggered += 1
        outcome.ids.push(schedule.id)
      }
    } catch (err) {
      outcome.errors += 1
      schedule.lastSkipReason = trimmed('触发失败：' + describeError(err), 200)
      schedule.nextRunAt = computeNextScheduleRun(schedule, now)
      schedule.updatedAt = iso(now)
      commitBoard(rt.state, rt.filePath)
      console.warn('[taskboard] 定时 SOP 执行失败（' + schedule.id + '）：' + describeError(err))
    }
  }
  return outcome
}

/* ------------------------------------------------------------------ *
 * 插件入口
 * ------------------------------------------------------------------ */

export function apply(ctx) {
  const runtime = {
    ctx,
    filePath: boardPath(),
    state: createEmptyBoard(),
    warnings: [],
    timer: null,
    polling: false,
    presetInfo: null,
    presetInfoAt: 0,
    reviveFailures: new Map(),
    // 完成回执 flush 的并发保护：tick / RPC / 工具可能同时触发，避免同一批任务重复投递。
    flushingReceipts: false,
    poll: {
      running: false,
      lastRunAt: null,
      lastDispatchAt: null,
      lastDispatchTaskId: null,
      lastDispatchSessionId: null,
      lastDispatchSessionTitle: null,
      lastSkipReason: null,
    },
    // 组长直聊派活自动建任务（§1.8）的运行时计数 / 最近错误。
    leadAuto: createLeadAutoState(),
    // §1.8（0.2.4）：派发闸门的 exec → 预建卡片句柄（WeakMap，不落盘 / 不阻止 GC），
    // 以及组长「置 doing → 即将派 worker」的一次性意图（Map<组长会话 id, {taskId, at}>）。
    preparedDispatches: new WeakMap(),
    // t-70 加固：已降级为 todo 的预建卡片（WeakSet，防同一任务被重复降级 / 重复计数）。
    releasedDispatchTasks: new WeakSet(),
    leadDispatchIntent: new Map(),
    // v0.6.0：直连 Worker 跟踪器（Map<workerSessionId, tracker>）与 wait_tasks 等待者集合。
    directWorkers: new Map(),
    taskWaiters: new Set(),
    // v0.6.1：运行时捕获的 HTTP 监听端口（供 snapshot.mcp 回填真实 /taskboard/mcp 地址）。
    mcpPort: null,
    // v0.7.0：处于 llm/retry 重试退避的会话运行时表（sessionId → retryInfo，不落盘）。
    retryingSessions: new Map(),
  }

  try {
    const loaded = loadBoardFromDisk(runtime.filePath)
    runtime.state = loaded.state
    runtime.warnings = loaded.warnings
    for (const warning of loaded.warnings) console.warn('[taskboard] ' + warning)
  } catch (error) {
    console.warn('[taskboard] 读取看板失败，从空板开始：' + describeError(error))
  }

  // 启动时清一次过期归档（§1.2）：宿主停机期间到期的归档不必等第一个 tick。
  // 只在真的有删除时写盘（pruneArchivedBoard 内部判断），因此没有副作用地复用同一路径。
  pruneArchivedBoard(runtime, Date.now())
  // v0.13.3：等 workspaceRegistry 就绪后，补归档升级前/停机期间已归档或刚淘汰的直连 Worker 残留对话。
  try {
    ctx.inject(['workspaceRegistry'], () => {
      const pending =
        runtime.pendingArchiveWorkerSessionIds instanceof Set ? [...runtime.pendingArchiveWorkerSessionIds] : []
      if (runtime.pendingArchiveWorkerSessionIds instanceof Set) runtime.pendingArchiveWorkerSessionIds.clear()
      const archivedDirect = Array.isArray(runtime.state.tasks)
        ? runtime.state.tasks.filter((t) => t && t.status === 'archived' && t.autoDispatch === DIRECT_WORKER_AUTO_MARK)
        : []
      if (archivedDirect.length > 0 || pending.length > 0) {
        archiveDirectWorkerSessions(runtime, archivedDirect, pending).catch((error) =>
          console.warn('[taskboard] 启动期补归档直连 Worker 对话失败：' + describeError(error)),
        )
      }
    })
  } catch (error) {
    console.warn('[taskboard] workspaceRegistry 启动归档挂钩注入失败：' + describeError(error))
  }
  // v0.4.0：启动时自愈上次进程退出遗留的 doing + running 失联任务（顶层回退 todo，切片标 failed）。
  reconcileOrphanedDoingTasks(runtime, { startup: true, now: Date.now() }).catch((error) =>
    console.warn('[taskboard] 启动期失联任务自愈失败：' + describeError(error)),
  )

  // 模式状态：agentPresets 服务就绪后读名单（预设本身由 bundle patch 声明，不在这里安装）。
  // 预设行的激活是异步的，所以前几次读不到不算失败——最多重试 3 次再告警。
  try {
    ctx.inject(['agentPresets'], () => {
      const report = (attempt) => {
        refreshPresetInfo(runtime, true)
          .then((preset) => {
            if (preset.installed) {
              console.log('[taskboard] 派单模式已就绪：' + preset.presets.map((item) => item.name + '(' + item.id + ')').join(' / '))
              return
            }
            if (attempt < 3) {
              try {
                const timerSvc = serviceOf(ctx, 'std:timer') || serviceOf(ctx, 'timer')
                if (timerSvc && typeof timerSvc.timeout === 'function') {
                  timerSvc.timeout(() => report(attempt + 1), 2500)
                  return
                }
                if (typeof ctx.timeout === 'function') {
                  ctx.timeout(() => report(attempt + 1), 2500)
                  return
                }
              } catch {
                /* 退化为 setTimeout */
              }
              const retryHandle = setTimeout(() => report(attempt + 1), 2500)
              if (typeof retryHandle.unref === 'function') retryHandle.unref()
              try {
                if (typeof ctx.effect === 'function') {
                  ctx.effect(() => () => clearTimeout(retryHandle), 'taskboard: preset retry')
                }
              } catch {
                /* ignore */
              }
              return
            }
            console.warn('[taskboard] 派单模式未加载：' + (preset.broken || preset.reason || '未知原因'))
          })
          .catch((error) => console.warn('[taskboard] 读取模式状态失败：' + describeError(error)))
      }
      report(0)
    })
  } catch (error) {
    console.warn('[taskboard] agentPresets 注入失败：' + describeError(error))
  }

  // RPC 路由：webServer 是 Web profile 才有的服务，用 ctx.inject 等它就绪（缺失时插件照常运行）。
  try {
    ctx.inject(['webServer'], (webCtx) => {
      try {
        webCtx.effect(
          () =>
            webCtx.webServer.register({
              kind: 'prefix',
              path: RPC_CHANNEL,
              // DSH 0.3/0.4 webServer 默认要求浏览器登录态 Cookie；外部本机 MCP 客户端（dsh-taskboard-mcp /
              // Claude Code / Cursor 等）不带浏览器 Cookie，仅对 /taskboard/mcp 放行到 handleHttp，
              // 由 handleHttp 的 isLoopbackRequest(req) 严格校对 TCP 对端 127.0.0.1 / ::1；
              // 其余浏览器 RPC 端点维持 'required'（DSH 0.2.2 忽略该字段）。
              auth: (request) => {
                const pathname = request && request.url && typeof request.url.pathname === 'string' ? request.url.pathname : ''
                return pathname === RPC_CHANNEL + '/mcp' ? 'anonymous' : 'required'
              },
              handler: (req, res) => {
                handleHttp(runtime, req, res).catch((error) => {
                  console.error('[taskboard] 处理 RPC 请求失败：' + describeError(error))
                  sendPlain(res, 500, 'internal error')
                })
              },
            }),
          'taskboard: rpc bridge',
        )
        console.log('[taskboard] RPC 路由已注册：' + RPC_CHANNEL)
      } catch (error) {
        console.error('[taskboard] RPC 路由注册失败：' + describeError(error))
      }
    })
  } catch (error) {
    console.error('[taskboard] webServer 注入失败：' + describeError(error))
  }

  // 轮询派单：定时器自己管理，config 改间隔时重建。
  try {
    startPolling(runtime)
    ctx.effect(
      () => () => {
        stopPolling(runtime)
      },
      'taskboard: poll cleanup',
    )
    console.log('[taskboard] 轮询已启动：' + normalizeConfig(runtime.state.config).pollIntervalMs + 'ms')
  } catch (error) {
    console.error('[taskboard] 轮询启动失败：' + describeError(error))
  }

  // 模型工具：tools 服务是可选的（headless/minimal profile 可能没有）。
  try {
    ctx.inject(['tools'], (toolCtx) => {
      try {
        registerTools(toolCtx, runtime)
      } catch (error) {
        console.error('[taskboard] 工具注册失败：' + describeError(error))
      }
    })
  } catch (error) {
    console.warn('[taskboard] tools 服务注入失败：' + describeError(error))
  }

  // 组长直聊派活 → 自动建看板任务（§1.8）：只挂事件监听，不依赖任何服务就绪；
  // 监听器由插件 fiber 自动回收，失败也不阻断派发（只记 leadAuto.lastError）。
  try {
    if (registerLeadAutoHooks(ctx, runtime)) {
      console.log('[taskboard] 组长直聊派活挂钩已注册：tools/result + subagent/end')
    }
  } catch (error) {
    console.warn('[taskboard] 组长直聊派活挂钩注册失败：' + describeError(error))
  }

  // §1.8（0.2.4）：派发前强制建卡闸门——没有卡片就不能启动 subagent worker。
  try {
    if (registerLeadDispatchGate(ctx, runtime)) {
      console.log('[taskboard] 派发强制建卡闸门已注册：tools/pre-execute（subagent）')
    }
  } catch (error) {
    console.warn('[taskboard] 派发强制建卡闸门注册失败：' + describeError(error))
  }

  // v0.6.0：直连 Worker 生命周期挂钩（绕过 DSH 组长，供 MCP / dispatch-worker 自动收敛与三方合入）。
  try {
    if (registerDirectWorkerHooks(ctx, runtime)) {
      console.log('[taskboard] 直连 Worker 与 MCP 端点已就绪：POST /taskboard/mcp')
    }
  } catch (error) {
    console.warn('[taskboard] 直连 Worker 挂钩注册失败：' + describeError(error))
  }

  // v0.7.0：全局 Worker 模型热切换与重试卡死监控挂钩（llm/retry + model/selection + subagent/start）。
  try {
    if (registerWorkerModelHooks(ctx, runtime)) {
      console.log('[taskboard] Worker 模型热切换与重试监控已注册')
    }
  } catch (error) {
    console.warn('[taskboard] Worker 模型挂钩注册失败：' + describeError(error))
  }
}