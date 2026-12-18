import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const clientSource = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

/* ══════════════════════════════════════════════════════════════
 * t-92 回归守卫：bind 回写字段在两份看板副本（对话侧 + 平台侧边栏）里都要有
 * 回答框是受控组件，草稿存在看板组件 state 里、经共享 bind 对象传给 Detail
 * 浮层；某份副本漏回写 → bind.answerDraft 永远 undefined → 每次按键被复位、
 * 选项不填入、「回复并继续」恒禁用。v0.2.5 拆分双看板时侧边栏漏抄过一次。
 * ══════════════════════════════════════════════════════════════ */

test('t-92 回归守卫：answerDraft / answerError 等 bind 字段在两份看板副本的 bind 回写里各出现 ≥2 次', () => {
  // v0.5.4：提问卡 + 阻塞卡统一进「待处理」列，顶部固定条（唯一读 needsUserTasks 的组件）已删，
  // 该 bind 字段一并移除；回答框相关字段仍然必须两份副本都回写。
  const fields = [
    'boardBindRef.current.allTasks',
    'boardBindRef.current.config',
    'boardBindRef.current.showSettings',
    'boardBindRef.current.showSchedules',
    'boardBindRef.current.sops',
    'boardBindRef.current.sopTab',
    'boardBindRef.current.sopDraft',
    'boardBindRef.current.sopEditorMode',
    'boardBindRef.current.sopSelectedNodeId',
    'boardBindRef.current.sopConnectFrom',
    'boardBindRef.current.sopConnectCursor',
    'boardBindRef.current.schedules',
    'boardBindRef.current.scheduleDraft',
    'boardBindRef.current.retentionDraft',
    'boardBindRef.current.mcp',
    'boardBindRef.current.mcpMode',
    'boardBindRef.current.mcpCopyState',
    'boardBindRef.current.modelCatalog',
    'boardBindRef.current.retryingSessions',
    'boardBindRef.current.sessionModels',
    'boardBindRef.current.clockMs',
    'boardBindRef.current.answerDraft',
    'boardBindRef.current.answerError',
  ]
  for (const field of fields) {
    const occurrences = clientSource.split(field).length - 1
    assert.ok(
      occurrences >= 2,
      `${field} 只出现 ${occurrences} 次（应 ≥2：对话侧 + 平台侧边栏各一份）。` +
        '某份看板副本漏回写，会导致回答框打不进字（t-92）',
    )
  }
})
