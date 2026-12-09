#!/usr/bin/env node
/**
 * dsh-dispatch-board 零依赖 stdio ↔ Streamable HTTP MCP 桥接器（v0.6.0）。
 *
 * 将支持 stdio MCP 的客户端（Claude Code、Antigravity、Cursor 等）的换行分隔 JSON-RPC 2.0
 * 消息直接转发到运行中的 DeepSeek Harness 宿主 `POST http://127.0.0.1:<port>/taskboard/mcp`。
 *
 * 用法：
 *   node bin/mcp-stdio.mjs --port 3000
 *   node bin/mcp-stdio.mjs --url http://127.0.0.1:3099/taskboard/mcp
 *   DSH_TASKBOARD_MCP_URL=http://127.0.0.1:3099/taskboard/mcp dsh-taskboard-mcp
 */

import { createInterface } from 'node:readline'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const DEFAULT_PORT = 3000
const DEFAULT_PATH = '/taskboard/mcp'
// wait_tasks 服务端最长等待 600s，客户端超时略长于服务端，避免正常长等待被提前掐断。
const DEFAULT_TIMEOUT_MS = 660000

export function parseCliArgs(argv = []) {
  const opts = { url: '', port: '', timeoutMs: DEFAULT_TIMEOUT_MS, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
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
      if (Number.isFinite(n) && n >= 1000) opts.timeoutMs = Math.round(n)
    } else if (arg.startsWith('--timeout=')) {
      const n = Number(arg.slice('--timeout='.length))
      if (Number.isFinite(n) && n >= 1000) opts.timeoutMs = Math.round(n)
    }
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

function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === pathToFileURL(realpathSync(new URL(import.meta.url))).href
  } catch {
    return pathToFileURL(process.argv[1]).href === import.meta.url
  }
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help) {
    process.stderr.write(
      'Usage: dsh-taskboard-mcp [--port <port>] [--url <http://127.0.0.1:port/taskboard/mcp>] [--timeout <ms>]\n' +
        'Env:   DSH_TASKBOARD_MCP_URL | DSH_PORT (default port: 3000)\n',
    )
    process.exit(0)
  }

  const mcpUrl = resolveMcpUrl(opts, process.env)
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
