#!/usr/bin/env node
/**
 * dsh-dispatch-board 零依赖 MCP CLI（v0.6.0；v0.13.1 新增 `wait` 后台无阻塞等待子命令）。
 *
 * 两种运行模式：
 *  1. 默认 stdio ↔ Streamable HTTP MCP 桥接器：
 *     将支持 stdio MCP 的客户端（Claude Code、Antigravity、Cursor 等）的换行分隔 JSON-RPC 2.0
 *     消息转发到运行中的 DeepSeek Harness 宿主 `POST http://127.0.0.1:<port>/taskboard/mcp`。
 *  2. `wait` 后台等待子命令（v0.13.1，配合宿主后台终端 + 事件驱动唤醒，零额外 Token、不阻塞主会话）：
 *     node bin/mcp-stdio.mjs wait t-1 [t-2 ...] [--mode all|any] [--timeout 600000] [--url <mcpUrl>] [--json]
 *     分片调用服务端事件驱动 `wait_tasks`（默认每片 ≤120s，规避 HTTP 空闲/headersTimeout 断连），
 *     任务到达终态立刻打印汇总并退出码 0（超时退出码 2，异常退出码 1）。
 *
 * 用法：
 *   node bin/mcp-stdio.mjs --port 3000
 *   node bin/mcp-stdio.mjs --url http://127.0.0.1:3099/taskboard/mcp
 *   node bin/mcp-stdio.mjs wait t-1637 --url http://127.0.0.1:3000/taskboard/mcp
 *   DSH_TASKBOARD_MCP_URL=http://127.0.0.1:3099/taskboard/mcp dsh-taskboard-mcp wait t-1637
 */

import { createInterface } from 'node:readline'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const DEFAULT_PORT = 3000
const DEFAULT_PATH = '/taskboard/mcp'
// wait_tasks 服务端最长等待 600s，stdio 桥接客户端超时略长于服务端，避免正常长等待被提前掐断。
const DEFAULT_TIMEOUT_MS = 660000
// `wait` 子命令默认总等待上限 10 分钟（支持 --timeout 自定义到最长 1 小时）。
export const DEFAULT_WAIT_TOTAL_TIMEOUT_MS = 600000
export const MAX_WAIT_TOTAL_TIMEOUT_MS = 3600000
// 单次 HTTP wait_tasks 分片上限 120s：远低于 Node undici 默认 300s headersTimeout，且服务端事件驱动秒醒无额外延迟。
export const DEFAULT_WAIT_CHUNK_MS = 120000
const MAX_WAIT_CHUNK_MS = 240000
const MIN_WAIT_CHUNK_MS = 100

function pushWaitIds(target, raw) {
  if (typeof raw !== 'string') return
  for (const part of raw.split(',')) {
    const id = part.trim()
    if (id !== '' && !target.includes(id)) target.push(id)
  }
}

export function parseCliArgs(argv = []) {
  const opts = {
    command: 'stdio',
    waitIds: [],
    mode: 'all',
    json: false,
    url: '',
    port: '',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    timeoutExplicit: false,
    chunkMs: DEFAULT_WAIT_CHUNK_MS,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? '')
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === 'wait' && opts.command === 'stdio' && opts.waitIds.length === 0) {
      opts.command = 'wait'
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '--mode' && i + 1 < argv.length) {
      const m = String(argv[++i]).trim().toLowerCase()
      if (m === 'all' || m === 'any') opts.mode = m
    } else if (arg.startsWith('--mode=')) {
      const m = arg.slice('--mode='.length).trim().toLowerCase()
      if (m === 'all' || m === 'any') opts.mode = m
    } else if (arg === '--url' && i + 1 < argv.length) {
      opts.url = String(argv[++i]).trim()
    } else if (arg.startsWith('--url=')) {
      opts.url = arg.slice('--url='.length).trim()
    } else if (arg === '--port' && i + 1 < argv.length) {
      opts.port = String(argv[++i]).trim()
    } else if (arg.startsWith('--port=')) {
      opts.port = arg.slice('--port='.length).trim()
    } else if (arg === '--timeout' && i + 1 < argv.length) {
      const n = Number(argv[++i])
      if (Number.isFinite(n) && n >= 100) {
        opts.timeoutMs = Math.round(n)
        opts.timeoutExplicit = true
      }
    } else if (arg.startsWith('--timeout=')) {
      const n = Number(arg.slice('--timeout='.length))
      if (Number.isFinite(n) && n >= 100) {
        opts.timeoutMs = Math.round(n)
        opts.timeoutExplicit = true
      }
    } else if (arg === '--chunk' && i + 1 < argv.length) {
      const n = Number(argv[++i])
      if (Number.isFinite(n) && n >= MIN_WAIT_CHUNK_MS) {
        opts.chunkMs = Math.min(Math.round(n), MAX_WAIT_CHUNK_MS)
      }
    } else if (arg.startsWith('--chunk=')) {
      const n = Number(arg.slice('--chunk='.length))
      if (Number.isFinite(n) && n >= MIN_WAIT_CHUNK_MS) {
        opts.chunkMs = Math.min(Math.round(n), MAX_WAIT_CHUNK_MS)
      }
    } else if (opts.command === 'wait' && !arg.startsWith('-')) {
      pushWaitIds(opts.waitIds, arg)
    }
  }
  if (opts.command === 'wait' && !opts.timeoutExplicit) {
    opts.timeoutMs = DEFAULT_WAIT_TOTAL_TIMEOUT_MS
  }
  if (opts.command === 'wait' && opts.timeoutMs > MAX_WAIT_TOTAL_TIMEOUT_MS) {
    opts.timeoutMs = MAX_WAIT_TOTAL_TIMEOUT_MS
  }
  return opts
}

export function resolveMcpUrl(cliOpts = {}, env = process.env) {
  const rawUrl = (cliOpts.url || (env && env.DSH_TASKBOARD_MCP_URL) || '').trim()
  if (rawUrl !== '') {
    try {
      const parsed = new URL(rawUrl)
      if (!parsed.pathname || parsed.pathname === '/') parsed.pathname = DEFAULT_PATH
      return parsed.toString()
    } catch {
      return rawUrl
    }
  }
  const rawPort = (cliOpts.port || (env && env.DSH_PORT) || '').trim()
  const portNum = Number(rawPort)
  const port = Number.isInteger(portNum) && portNum > 0 && portNum <= 65535 ? portNum : DEFAULT_PORT
  return `http://127.0.0.1:${port}${DEFAULT_PATH}`
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } }
}

/**
 * 转发单行 JSON-RPC 2.0 文本到 Streamable HTTP MCP 端点。
 * 返回需要写回 stdout 的序列化字符串数组（通知消息返回空数组）。
 */
export async function forwardJsonRpcLine(line, mcpUrl, options = {}) {
  const trimmed = typeof line === 'string' ? line.trim() : ''
  if (trimmed === '') return []

  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return [JSON.stringify(jsonRpcError(null, -32700, 'Parse error: invalid JSON'))]
  }

  const isBatch = Array.isArray(parsed)
  const requestId = !isBatch && parsed && typeof parsed === 'object' ? parsed.id : undefined
  const isNotification = !isBatch && (requestId === undefined || requestId === null)

  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`MCP HTTP timeout after ${timeoutMs}ms`)), timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()

  try {
    const res = await fetchImpl(mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: trimmed,
      signal: controller.signal,
    })

    if (res.status === 202 || res.status === 204) return []

    const text = await res.text()
    if (!res.ok) {
      if (isNotification) return []
      return [
        JSON.stringify(
          jsonRpcError(
            requestId,
            -32000,
            `DSH Taskboard MCP HTTP ${res.status} (${mcpUrl}): ${text.slice(0, 300) || res.statusText}`,
          ),
        ),
      ]
    }
    if (text.trim() === '') return []

    try {
      const json = JSON.parse(text)
      return [JSON.stringify(json)]
    } catch {
      if (isNotification) return []
      return [JSON.stringify(jsonRpcError(requestId, -32000, `Invalid JSON response from ${mcpUrl}: ${text.slice(0, 200)}`))]
    }
  } catch (err) {
    if (isNotification) return []
    const reason = err instanceof Error ? err.message : String(err)
    return [
      JSON.stringify(
        jsonRpcError(
          requestId,
          -32000,
          `无法连接 DSH Taskboard MCP（${mcpUrl}）：${reason}。请确认 DeepSeek Harness 正在运行，并通过 --port / --url 或 DSH_TASKBOARD_MCP_URL 指定实际端口。`,
        ),
      ),
    ]
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 分片事件驱动等待一个或多个任务到达终态（供 `wait` 后台子命令调用）。
 * 每次请求最长挂起 `chunkMs`（默认 120s），规避 Node fetch 默认 300s headersTimeout；
 * 任务完成瞬间服务端即刻返回，不会白等满整个分片。
 */
export async function waitTasksViaHttp(rawIds, mcpUrl, options = {}) {
  const ids = Array.isArray(rawIds)
    ? rawIds.map((id) => String(id || '').trim()).filter((id, idx, arr) => id !== '' && arr.indexOf(id) === idx)
    : []
  if (ids.length === 0) throw new Error('wait 子命令至少需要提供一个任务 id（例如: wait t-1637）')

  const mode = options.mode === 'any' ? 'any' : 'all'
  const totalTimeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.min(Math.max(Math.round(options.timeoutMs), MIN_WAIT_CHUNK_MS), MAX_WAIT_TOTAL_TIMEOUT_MS)
    : DEFAULT_WAIT_TOTAL_TIMEOUT_MS
  const chunkLimitMs = Number.isFinite(options.chunkMs)
    ? Math.min(Math.max(Math.round(options.chunkMs), MIN_WAIT_CHUNK_MS), MAX_WAIT_CHUNK_MS)
    : DEFAULT_WAIT_CHUNK_MS
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now
  const sleepFn =
    typeof options.sleepFn === 'function'
      ? options.sleepFn
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  const deadline = nowFn() + totalTimeoutMs
  let seq = 0
  let consecutiveErrors = 0
  let lastSnapshot = null

  while (true) {
    const remaining = deadline - nowFn()
    if (remaining <= 0) {
      return lastSnapshot
        ? { ...lastSnapshot, done: false, timedOut: true }
        : { done: false, timedOut: true, mode, tasks: [] }
    }
    const thisChunkMs = Math.max(MIN_WAIT_CHUNK_MS, Math.min(remaining, chunkLimitMs))
    seq += 1
    const reqPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: `wait-${seq}`,
      method: 'tools/call',
      params: {
        name: 'wait_tasks',
        arguments: { ids, mode, timeoutMs: thisChunkMs },
      },
    })

    const outs = await forwardJsonRpcLine(reqPayload, mcpUrl, {
      timeoutMs: thisChunkMs + 15000,
      fetchImpl,
    })
    if (outs.length === 0) {
      throw new Error(`DSH Taskboard MCP 未返回 wait_tasks 响应（${mcpUrl}）`)
    }
    const msg = JSON.parse(outs[0])
    if (msg.error) {
      consecutiveErrors += 1
      const errMsg = msg.error.message || JSON.stringify(msg.error)
      // 瞬时连接抖动最多重试 2 次（且仅在仍有余量时）
      if (consecutiveErrors <= 2 && deadline - nowFn() > 2500) {
        await sleepFn(2000)
        continue
      }
      throw new Error(errMsg)
    }
    consecutiveErrors = 0

    const result = msg.result
    if (!result || typeof result !== 'object') {
      throw new Error('DSH Taskboard MCP 返回了格式异常的 wait_tasks 结果')
    }
    if (result.isError === true) {
      const errText =
        (Array.isArray(result.content) && result.content[0] && typeof result.content[0].text === 'string'
          ? result.content[0].text
          : '') || 'wait_tasks 执行失败'
      throw new Error(errText)
    }

    const structured = result.structuredContent
    if (structured && typeof structured === 'object') {
      lastSnapshot = {
        done: structured.done === true,
        timedOut: structured.timedOut === true,
        mode: structured.mode === 'any' ? 'any' : mode,
        tasks: Array.isArray(structured.tasks) ? structured.tasks : [],
      }
      if (lastSnapshot.done) {
        return { ...lastSnapshot, timedOut: false }
      }
      // 本分片超时但总预算未用尽：继续下一分片事件驱动等待
      if (deadline - nowFn() > 0) continue
      return { ...lastSnapshot, done: false, timedOut: true }
    }

    // 兜底：旧版未返回 structuredContent 时直接按文本返回
    const fallbackText =
      Array.isArray(result.content) && result.content[0] && typeof result.content[0].text === 'string'
        ? result.content[0].text
        : ''
    return { done: true, timedOut: false, mode, tasks: [], text: fallbackText }
  }
}

/** 格式化 `wait` 子命令输出（默认人类与大模型均易读的紧凑 Markdown 摘要，--json 输出原始 JSON）。 */
export function formatWaitOutput(outcome, options = {}) {
  if (options && options.json === true) {
    return JSON.stringify(outcome, null, 2)
  }
  const tasks = Array.isArray(outcome && outcome.tasks) ? outcome.tasks : []
  if (tasks.length === 0 && outcome && typeof outcome.text === 'string' && outcome.text !== '') {
    return outcome.text
  }
  const header = outcome && outcome.timedOut
    ? `[dsh-taskboard] 等待超时（mode=${outcome.mode || 'all'}，部分任务仍在执行）：`
    : `[dsh-taskboard] 等待完成（mode=${(outcome && outcome.mode) || 'all'}，共 ${tasks.length} 条）：`
  const lines = [header]
  for (const t of tasks) {
    if (!t || t.missing) {
      lines.push(`\n## ${(t && t.id) || '?'} [missing] 任务不存在或已被清理`)
      continue
    }
    const stateTag = t.status + (t.workerRunState ? '/' + t.workerRunState : '')
    lines.push(`\n## ${t.id} [${stateTag}] ${t.title || ''}`.trimEnd())
    if (t.workerSessionId) lines.push(`- 会话: ${t.workerSessionId}`)
    if (t.worktreePath) {
      lines.push(`- 隔离工作树: ${t.worktreePath}${t.worktreeBranch ? ` (${t.worktreeBranch})` : ''}`)
    }
    if (t.needsUser) {
      lines.push(`- 待用户确认: ${t.question || '（未提供问题正文）'}`)
    }
    if (t.lastError) {
      lines.push(`- 异常: ${t.lastError}`)
    }
    if (typeof t.result === 'string' && t.result.trim() !== '') {
      lines.push(`- 结论:\n${t.result.trim()}`)
    } else if (!t.lastError && !t.needsUser) {
      lines.push('- 结论: （无结论）')
    }
  }
  return lines.join('\n')
}

function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === pathToFileURL(realpathSync(new URL(import.meta.url))).href
  } catch {
    return pathToFileURL(process.argv[1]).href === import.meta.url
  }
}

async function runWaitCli(opts, mcpUrl) {
  if (!opts.waitIds || opts.waitIds.length === 0) {
    process.stderr.write(
      'Usage: dsh-taskboard-mcp wait <task-id...> [--mode all|any] [--timeout <ms>] [--port <port>] [--url <mcpUrl>] [--json]\n',
    )
    process.exit(1)
  }
  try {
    const outcome = await waitTasksViaHttp(opts.waitIds, mcpUrl, {
      mode: opts.mode,
      timeoutMs: opts.timeoutMs,
      chunkMs: opts.chunkMs,
    })
    process.stdout.write(formatWaitOutput(outcome, { json: opts.json }) + '\n')
    process.exit(outcome.done ? 0 : 2)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    process.stderr.write('[dsh-taskboard-mcp wait] ' + reason + '\n')
    process.exit(1)
  }
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help) {
    process.stderr.write(
      'Usage:\n' +
        '  dsh-taskboard-mcp [--port <port>] [--url <http://127.0.0.1:port/taskboard/mcp>] [--timeout <ms>]\n' +
        '  dsh-taskboard-mcp wait <task-id...> [--mode all|any] [--timeout <ms>] [--port <port>] [--url <mcpUrl>] [--json]\n' +
        'Env:   DSH_TASKBOARD_MCP_URL | DSH_PORT (default port: 3000)\n',
    )
    process.exit(0)
  }

  const mcpUrl = resolveMcpUrl(opts, process.env)
  if (opts.command === 'wait') {
    await runWaitCli(opts, mcpUrl)
    return
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const pending = new Set()

  rl.on('line', (line) => {
    const job = forwardJsonRpcLine(line, mcpUrl, { timeoutMs: opts.timeoutMs })
      .then((outputs) => {
        for (const out of outputs) {
          process.stdout.write(out + '\n')
        }
      })
      .catch((err) => {
        process.stderr.write('[dsh-taskboard-mcp] unexpected error: ' + (err instanceof Error ? err.message : String(err)) + '\n')
      })
      .finally(() => {
        pending.delete(job)
      })
    pending.add(job)
  })

  rl.on('close', () => {
    Promise.allSettled([...pending]).then(() => {
      process.exit(0)
    })
  })
}

if (isMainModule()) {
  runCli()
}
