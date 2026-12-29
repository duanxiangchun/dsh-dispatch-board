# dsh-dispatch-board — 内部契约 v1（Host ⇄ Client ⇄ Preset 单一事实来源）

本文件是 Host 半（`lib/index.js`）、Client 半（`lib/client.js`）与预设声明
（`presets/taskboard.patch.yml`）之间的**唯一契约**。任何一方想改字段/端点/状态机，先改本文件，再改代码。
本文档当前描述 **v0.2.0「工作区组长模式」**：默认 `dispatchMode='workspace-lead'`，用户只与主会话对话，
每个工作区一个常驻工作区组长；旧模式 `new` / `creator` / `auto` 保留兼容（见 §1.7）。

- 插件包名（= Client bundle id）：`dsh-dispatch-board`
- 运行时内部标识保持 `taskboard`：存储 `~/.dsh/storages/dsh-taskboard/`、RPC `/taskboard`、右栏 tab 类型 `dsh-taskboard`、预设 `taskboard-dispatch`/`taskboard-worker`、工具 `taskboard_*`（改包名不影响老数据）
- RPC 通道前缀：`/taskboard`
- Host loader row id：`taskboard`
- 模式声明：`presets/taskboard.patch.yml`（bundle patch 里的两条 `@deepseek-ai/dsh-agent-preset` 行，
  id 分别是 `taskboard-dispatch` 与 `taskboard-worker`；0.2.2 起 preset **不是**目录）
- 目标运行时：dsh 0.2.2-rc.1（Web profile）
- 契约版本：v0.2.0（`board.json` 的 `version` 仍为 `1`，不因新增 config / 任务字段升版）

---

## 0. 目录与文件职责

```
package.json            Lead：manifest（dsh.bundle.patch / dsh.client / exports / files）
cordis.patch.yml        Lead：插入一行 Host loader row（id: taskboard）
lib/index.js            host-core：Cordis 插件（ESM；路由 / 轮询 / 工具 / 存储 / 模式状态读取）
lib/client.js           client-ui：浏览器 bundle（window.__ModuleLoader__.load）
presets/taskboard.patch.yml  preset-dev：两个模式的声明行（persona + 工具 + 委派 + agentPreset）
locale/zh.json,en.json  Lead：插件元数据
icon.svg / icon 变体     Lead：原创图标
test/*.test.mjs         host-core：node:test 纯函数单测
docs/architecture.md    本文件（契约）
README.md               Lead：安装 / 使用 / 排障
```

禁止：Client 半 `require` 任何 `@deepseek-ai/*`（只允许 `react`）；Host 半 import 任何
`@deepseek-ai/*`（profile node_modules 里没有）；写 `$DSH_HOME` 之外的路径。

---

## 1. 概念与状态机

### 1.1 角色模型（默认）

三个角色，各管一段；**看板是唯一事实源与汇报通道**，三方都只通过看板交换状态：

| 角色 | 是什么 | 职责 | 交互路径 |
| --- | --- | --- | --- |
| **主会话**（main session） | 用户正在用的**普通对话**，不绑定特殊预设 | 用全局 `taskboard_*` 工具加任务、查进度；收到完成回执后向用户汇总 | 用户 ⇄ 主会话 |
| **工作区组长**（workspace lead） | 每个工作区一个**常驻会话**，预设 `taskboard-dispatch` | 接收本工作区任务 → 置 `doing` → 派 worker → 审核 → 写回看板 | 插件轮询 → 组长 |
| **执行者**（worker） | 组长用 `subagent` 派出的子 Agent，预设 `taskboard-worker` | 后台干具体活（读写文件、跑命令），按模板回报 | 组长 ⇄ worker |

- 用户只和主会话对话；工作区组长**不直接面对用户**（用户也能在 UI 里打开它的会话，但正常汇报路径是看板 + 主会话）。
- 一个工作区最多一个组长会话，由 `config.workspaceLeads` 持久化映射、按需懒创建；**绝不**「每个任务新建一个会话」。
- 主会话绑定在 `config.mainSessionId`（UI「把当前对话设为主会话」→ `bind-main-session`，§3.1.1）；
  未绑定时不发完成回执，任务照样会被组长做完。
- 任务在哪个工作区，就投给哪个工作区的组长；跨工作区派活由主会话用 `taskboard_add` 的 `workspace` 参数指定（§4.4）。
- 旧模式（`new` / `creator` / `auto`）不使用组长，见 §1.7。

### 1.2 任务（Task）

一条看板任务。**四个状态，单向 + 可回退**：

| status | 中文列 | 含义 | 谁改成它 |
| --- | --- | --- | --- |
| `todo` | 待开始 | 用户 / 主会话 / 组长新建，尚未派发 | 用户新建；组长或主 Agent 打回重做 |
| `doing` | 进行中 | 已派发，worker 在干 | **宿主投递成功后自动置**（组长也可再调 `taskboard_update` 置 doing） |
| `done` | 已完成 | 组长（或旧模式主 Agent）审核通过 | 组长 `taskboard_update`；旧模式主 Agent 同 |
| `archived` | 已归档 | 用户 / 组长归档，不再参与轮询 | 用户点归档；组长 / 主 Agent `taskboard_update` |

合法迁移：`todo→doing`、`doing→done|todo`（打回）、`done→archived|doing`（返工）、
`archived→todo`（重新打开）。**轮询只扫 `todo`。**

**`needsUser`（v0.2.2，不新增 status）**：任务上有一个「等待用户回复」标记 `needsUser`（§1.9）。
它**不改变** `status`（仍为 `todo` / `doing`），但会让轮询跳过该任务，并在看板的「待你处理」区显示；
用户回答后宿主把回答 followup 给组长会话并清掉标记，任务继续。

**归档生命周期（可配置保留期，默认 30 分钟；v0.3.6 起可在看板「设置」中配置）**：`archived` 任务在归档满保留期
（`config.archiveRetentionMinutes`，默认 **30 分钟**，取值范围 `0..10080` 分钟；设为 `0` 表示**不自动删除**）
后由宿主自动从看板删除（从 `board.json` 的 `tasks[]` 移除），用户不必手动点「删除」。判定是纯函数
`pruneArchivedTasks(state, now, retentionMs)`（`ARCHIVE_RETENTION_MS = 30 * 60 * 1000`，省略第 3 参时优先读 `state.config.archiveRetentionMinutes`）：

1. 只处理 `status === 'archived'` 的任务；`todo` / `doing` / `done` 一律不动；当保留期设为 `0` 分钟时直接跳过（不自动删除）。
2. 归档时间优先 `archivedAt`，缺失 / 不可解析时回退 `updatedAt` → `createdAt`；三个字段都解析不出来
   则**保守保留**（宁可留一条，也不误删时间坏掉的任务）。
3. `now - 归档时间 >= 保留期` 即删除（边界即删）。
4. 删除后 `revision` +1（走 `commitBoard` 落盘）；`nextId` **不回退**——已删除任务的 id 不复用，
   避免旧引用指到新任务上。
5. 清理时机：每次 tick 在 `pollEnabled` 判断**之前**（暂停轮询时照常清理，§1.4），
   插件 `apply()` 启动时清理一次（宿主停机期间到期的归档不必等第一个 tick），以及 `set-config`
   更新配置时立即清理一次。没有任务过期时不写盘、不改 `revision`。
6. 删除是**物理删除**：之后按该 id 调 `update-task` / 模型工具会得到 `not-found`（任务已不在看板上）。

### 1.3 派单闭环（本插件存在的理由）

默认链路（`dispatchMode='workspace-lead'`）：

1. 用户对**主会话**说需求；主会话用 `taskboard_add` 加任务（跨工作区时带 `workspace`），
   或在右侧栏看板 / 平台看板手动加。任务归属一个工作区（`task.cwd`）。
2. Host 轮询器每 `pollIntervalMs` 扫 `todo`：按任务工作区解析 key，查 `config.workspaceLeads`
   复用该工作区的常驻组长；没有就懒创建（`sessionController.create({workspaceId?, cwd?, agentPreset:'taskboard-dispatch'})`）。
   组长空闲 → 用 `agent.followup()` 推一条「【任务看板 · 待开始】…」的 user 角色消息（`source.kind='dispatch-board'`，
   v0.3.0 起用插件自有 kind、不再用内建 `'user'`——DSH 客户端把它当注入而不是用户发言，
   界面只折叠成一条「收到执行请求」通知，不再铺满对话窗口，§9），
   给任务打 `notifiedAt` 并**自动置 `doing`**。路由细节见 §1.5。
3. 工作区组长收到后：**默认** `subagent` 派一个 `taskboard-worker` 子 Agent 后台执行（prompt 带任务 id /
   标题 / 备注（验收标准）/ 工作目录 / 回报模板），然后结束本轮，**不自己干活**。
   如果任务能拆成 ≥2 个**写域不相交**的独立片，按 §6 第 6c 条在同一轮 **fan-out 多个 worker**：
   切片 worker 的 `description` 带父任务 id，**prompt 不出现父任务 id / 标题**（否则 lead-intent 会把父卡
   认领走），父卡保持 `doing`，每片各拿一张宿主自动卡。
4. 子 Agent 干完 → 运行时把完成通知送回组长 → 组长开新一轮审核（对工作区取证）：
   - 单 worker：通过 `taskboard_update status=done result=<Markdown 结论>`；不通过 `send_message` 打回；
   - fan-out 批次：先 `taskboard_list` 确认本批切片都完成，合并/验证后再把**父任务**置 `done`；
     任何一片失败只打回该片，父任务保持 `doing`。
5. 任务 `done` 且 `reportedAt=null` → Host 把一批未汇报的完成任务合并成一条
   「【任务看板 · 汇报】…」followup 投给**主会话**（要求主会话 live 且 idle），成功后在每条任务上写 `reportedAt`（§1.6）。
6. 主会话收到回执 → 向用户汇总（不再执行任务本身）；主会话忙则等下一轮 / 下次 flush，不丢回执。
7. 用户在看板归档（`archived`），闭环结束；归档任务不参与轮询。

旧模式（`new` / `creator` / `auto`，§1.7）没有组长这一跳：通知直接投给主 Agent / 创建会话 / 任意空闲会话，
由那个会话自己派子 Agent 并写回看板；完成回执同样适用（回执只依赖主会话绑定，不依赖 `dispatchMode`）。

**旁路入口（用户直接对组长说话）**：用户也可以打开工作区组长会话，直接要求它派活（不经过轮询投递）。
这种情况下看板上本来没有任务，闭环会断；宿主因此在 `subagent` **启动 worker 之前**强制建卡
（建不出来就不派发），见 §1.8。

### 1.4 轮询器的边界

- 只在**目标 Agent 空闲**（`agent.status === 'idle'`）时投递；运行中不打扰（下次轮询再试）。
  workspace-lead 模式下目标 Agent = 该工作区的组长；旧模式 = §1.7 解析出的会话。
  **投递成功即自动把任务置为 `doing`**（写 `startedAt`、清 `lastError`）：看板立刻反映「已派发」，
  不再依赖组长 / 主 Agent 记得调 `taskboard_update`（再调一次 doing 也合法）。
- **`needsUser` 任务不投递**（v0.2.2，§1.9）：`selectDispatchCandidates` / tick 过滤
  `needsUser === true` 的任务——问题没回答前不重复派发、也不占用「每轮 1 条」的派发名额；
  `dispatch-now` 显式指向这类任务直接 `conflict`。回答后标记清除，任务照常回到候选列表。
- 每个任务同一时刻最多一条未失效通知：`notifiedAt` 之后 `min(2×intervalMs, 120s)` 内不重复投递；
  超过冷却且仍未变化则重投（`notificationCount++`），`notificationCount >= 5` 后停手：任务留在 `todo`、
  不再自动投递（卡片与详情浮层都没有「派发超时」标记，需人工处理）。
- **每轮全局最多投递 1 条**：所有工作区共用一个 tick；多个工作区都有待派任务时按候选顺序逐条试，
  第一条投递成功即结束本轮（下一个工作区下一轮再服务）。
- **workspace-lead 模式的失败分支**：组长忙 → 任务留 `todo`、写 `lastError` 并试下一条候选；
  组长离线 / 唤醒失败 → 跳过并写「工作区组长不可用」；**绝不**新建「每任务一个」会话，也绝不跨工作区改派（§1.5）。
- 完成回执与派发共用 tick：每次 tick 末尾都尝试 flush 一次完成回执（§1.6）；回执投递不占用派发名额。
- `pollEnabled=false` 时**派发完全停止**（UI 顶部开关）；`dispatch-now`（立即派发）不受轮询开关与冷却限制。
- **完成回执 flush 不受 `pollEnabled` 限制**：tick 末尾仍会尝试 flush（§1.6）——回执是汇报不是派发，
  只在主会话已绑定、live 且 idle 时真正发送；未绑定 / 离线 / 忙时是 no-op（不抛错、不写 `lastError`）。
  这样暂停派发期间已经 done 的任务仍能汇总给用户。
- **归档清理也不受 `pollEnabled` 限制**：tick 在任何派发判断**之前**先跑 `pruneArchivedTasks()`
  （归档满 30 分钟自动删除，§1.2），有删除才落盘并 `revision` +1；轮询暂停时归档照样按时消失。

### 1.5 工作区组长路由（`dispatchMode='workspace-lead'`）

v0.2.0 的默认派发方式。目标不是「某个会话」，而是**任务所属工作区的常驻组长**（§1.1）。

1. **候选顺序**：沿用 §1.4 的候选选择（`todo`、提醒次数未达上限、冷却外、按 `createdAt` / id 排序）；
   逐个候选试路由，**一旦投递成功即结束本轮**（每轮全局最多 1 条）。
2. **解析任务工作区**：`task.cwd` 优先；缺省用创建会话的 cwd 兜底（`task.sessionId` → live agent
   `header.cwd` / live session `header.cwd` / `sessionQuery.listSessions()`）。解析出的 cwd 写回 `task.cwd`。
   仍解析不到 → 跳过并写 `lastError`（下表 `lead-no-workspace`）。
3. **计算工作区 key**：`workspaceIdForCwd(ctx, cwd)` 命中（`workspaceRegistry.list()` 的 path 归一化比较）时
   用工作区 id；否则用 `normalizePathForCompare(cwd)`。key 同时是 `config.workspaceLeads` 的键与
   `snapshot.leads.workspaces[].key`。
4. **复用已有组长**：`config.workspaceLeads[key]` 存在 → 取 `sessionId`：
   - `agents.get(sessionId)` 拿到 live agent 且 `status === 'idle'`，同时该工作区**没有正在后台跑 worker 或待组长验收/合并的任务**（`hasActiveWorkspaceExecution` 为 `false`，v0.3.9；`needsUser` 挂起任务与已 `failed` 的孤立自动卡不阻塞）→ 投递；
   - live agent 但 `status === 'running'` → 跳过该任务（保持 `todo`、写 `lastError`、
     `poll.lastSkipReason='lead-busy'`），继续试下一条候选；
   - live agent `idle` 但该工作区仍有后台 worker 正在运行或待组长验收（`hasActiveWorkspaceExecution` 为 `true`，`options.force !== true`）→ 跳过该任务（保持 `todo`、写 `lastError`、`poll.lastSkipReason='lead-worker-busy'`），等前一条做完再自动派下一条，防止同工作区多任务连环撞车；
   - 没有 live agent → 尝试 `sessionController.resolveAgent(sessionId)` 唤醒：成功则按上两条判忙闲；
     失败 → 跳过（`lead-unavailable`）。**tick 里不自动重建已有映射**，修复走 `ensure-workspace-lead`（§3.1.1）。
5. **懒创建**：没有映射 → 先算 `workspaceId = workspaceIdForCwd(cwd)`，非空时
   `sessionController.create({workspaceId, agentPreset:'taskboard-dispatch'})`；**这次 create 抛错**
   （例如工作区创建被拒）就退回 `{cwd, agentPreset:'taskboard-dispatch'}` 再 create 一次；解析不到
   workspaceId 时直接按 `{cwd}` create。**两次 create 都失败、`sessionController` 不可用或拿不到
   `sessionId`** → 跳过（`lead-unavailable`），不写映射、不丢任务。
   拿到 `sessionId` 后**先尝试 `resolveAgent(sessionId)` 取 live Agent，再写映射**：
   `{sessionId,title,cwd,createdAt}` 写进 `config.workspaceLeads[key]` 并 `commitBoard`——
   `title` 取 live Agent 的会话标题，**取不到 Agent 时写 `''` 也照样写映射**（超过 32 条时按 §2
   的运行时淘汰规则，新映射不会被立刻截断）。
   - 创建后立刻拿到 live agent → 按第 4 步判忙闲投递；
   - **拿到 sessionId 但 live agent 尚未物化**（新建会话的 live agent 是异步出现的）→ 本轮记
     `lead-unavailable` 跳过，但**映射已写入（title=''）**；下一轮按第 4 步复用该 sessionId 并尝试
     `resolveAgent` 唤醒，**不会重复创建组长**。`ensure-workspace-lead` 遇到同样情况返回
     `LeadRef{live:false}`，**不算 `internal`**（`internal` 仅限 `sessionController` 不可用 /
     两次 `create` 都失败 / 连 `sessionId` 都没拿到）。
6. **投递**：与旧模式相同，`agent.followup(createBoardUserMessage(buildDispatchText(task)))` + `sessions.flush`
   （`createBoardUserMessage` 的 `source.kind='dispatch-board'`，v0.3.0 起不再冒充 `'user'`）；
   成功后任务自动置 `doing`（写 `startedAt`）、`notifiedAt` / `notificationCount++`、记录
   `dispatchedSessionId` / `dispatchedSessionTitle`、清 `lastError`、更新 `poll.lastDispatch*`；
   `followup` 失败 → `followup-failed`，任务保持 `todo`。
7. **绝不**在 workspace-lead 模式下调用「每任务新建会话」的旧 `new` 逻辑（`createDispatchSession`），
   也**绝不**把任务投到别的组长的会话里。
8. **`dispatch-now`（立即派发）**：仍按本路由；`force:true` 时组长忙也把消息排进它的下一轮（任务照常置
   `doing` 并记账），与旧模式对 `creator-busy` 的 force 语义一致；组长离线时仍先尝试唤醒，
   唤醒失败返回 `{dispatched:false, reason:'lead-unavailable'}`，不改派别的工区。
9. **跳过原因与提示**（`poll.lastSkipReason` / `task.lastError`；Client 用 `poll.skip.<reason>` 做 i18n）：

| reason | 场景 | `lastError` 文案（宿主写入，详情浮层「最近错误」显示） |
| --- | --- | --- |
| `lead-busy` | 组长会话正在跑 | `工作区组长正在运行，等它空下来再派` |
| `lead-worker-busy` | 组长对话空闲，但该工作区已有任务正在跑后台 worker 或待组长验收/合并（v0.3.9） | `本工作区已有任务正在执行或待组长验收，完成后再自动派发下一条` |
| `lead-unavailable` | 组长离线 / 唤醒失败 / 创建失败 | `工作区组长不可用：稍后重试，或在看板点「创建组长」` |
| `lead-no-workspace` | 任务解析不出工作区 | `无法解析任务的工作区：请从目标工作区的会话里重新加这条任务` |

> 提醒次数、冷却、提醒上限沿用 §1.4；`notificationCount` 在投递成功后累加，与旧模式一致。

10. **组长会话被归档（归档兜底）**：若 `config.workspaceLeads[key]` 指向的会话出现在
    `workspaceRegistry.archivedSessionIds` 里（用户把组长会话归档了），归档门会拒绝它跑模型步进，
    tick **视为失效映射**：删除该映射、把 `dispatchedSessionId` 等于该会话且仍为 `doing` 的任务
    重排回 `todo`（清 `startedAt`/`notifiedAt`/`notificationCount`/`assignee`/`dispatchedSession*`，
    写 `lastError`「工作区组长会话已归档，任务已重新排队，将投给新的组长」），然后**本轮直接走懒创建**
    换一个新组长。**绝不 unarchive**（尊重用户的归档动作）。`ensure-workspace-lead` 对归档映射做同样的
    修复替换；组长条对归档会话显示「已归档」并提供「创建组长」按钮（§5.5）。

11. **派发会话接管（v0.3.2）**：工作区**没有组长映射**，或映射指向的组长会话**已归档**时，第一个在该
    工作区派 worker 的 `taskboard-dispatch` 会话会被登记为该工作区组长（写 `config.workspaceLeads`）。
    归档映射先删除、把它名下 `doing` 任务重排回 `todo`（正在派发的这张卡除外，并改绑到当前会话），
    再写新映射。**已有未归档的组长映射时不抢**；只打开派单会话、不派 worker 不会自动接管。
    触发点是 §1.8 的派发闸门（卡片准备成功后、worker 启动前），只认 root 会话（`agents.roots()`），
    子 Agent 即使带 `taskboard-dispatch` 预设也不接管。

### 1.6 完成回执（主会话汇报）

任务完成后由宿主主动把结论推给**主会话**（`config.mainSessionId`），主会话负责向用户汇总。
它与 `dispatchMode` 无关：只要绑定了主会话、任务进入 `done` 且未汇报，就会发。

- **任务字段**：`reportedAt: string|null`（ISO 时间；`null` = 尚未推送回执）。UI / 快照可见，
  **绝不进工具输出 `taskBrief`**（§4.4 封闭 schema 硬规则）。
- **候选**：`status === 'done' && reportedAt === null`，且排除 `autoDispatch === 'lead-dispatch'` 同时
  `parentTaskId !== null` 的内部子卡（v0.3.5：组长 fan-out 切片 / 合并 / 验证子 Agent 卡只用于组长内部协调与进度留痕，
  不单独向主会话发送完成回执，等父任务最终 `done` 时向主会话发一次汇总回执）；按 `updatedAt` 升序（相同按 id 数字序），
  **每批最多 10 条**，其余下一轮。
- **前置条件**：`config.mainSessionId` 非空；主会话**未被归档**（不在 `workspaceRegistry.archivedSessionIds`
  里——归档门会拒绝它跑模型步进）；`agents.get(mainSessionId)` 拿得到 live agent；
  `agent.status === 'idle'`。主会话离线或忙 → 本轮不发、不主动唤醒，任务保持 `reportedAt=null`；
  主会话被归档 → 返回 `{sent:false, reason:'main-archived'}`，不投递、不记账；未绑定主会话 → 不发
  （用户可自己看板 / 问主会话）。`snapshot.leads.main.archived=true`，组长条显示「已归档」并提示换绑。
- **投递**：合并成**一条** `agent.followup()` user 角色消息（`source.kind='dispatch-board'`，v0.3.0 起；
  客户端折叠为一条「收到执行请求」通知，不再像用户发言），随后 `sessions.flush`。
  文本以 `【任务看板 · 汇报】` 开头，逐条 `- <id> <title>：<result 压成单行后的前 200 字，空结论写「（无结论）」>`，
  结尾要求主会话「向用户汇总以上结论，不要重复执行任务」，并附
  `看板时间：<宿主本地时间 YYYY-MM-DD HH:mm:ss ±HH:MM>`（v0.2.6 起人读文案用带 UTC 偏移量的
  本地时间，避免 +08:00 等时区用户把 ISO UTC 误读成差 8 小时；board.json / 任务字段里的
  时间戳仍是 ISO UTC，协议口径不变）。派发文本（§1.3 第 2 步）结尾的「看板时间」同口径。
- **记账**：`followup` 成功后，给本批每条任务写 `reportedAt=iso(now)` 并 `commitBoard` 一次；
  投递失败只 `console.warn`，不写 `reportedAt`，下一轮重试。
- **flush 时机**：每次 tick 末尾、`update-task` RPC 之后、`taskboard_update` 工具执行之后（同一 flush 函数）；
  `bind-main-session` / `clear-main-session` 之后不必立即 flush，等到上述时机即可。
- **重置（精确规则）**：只要任务**离开过 `done`** 就置 `reportedAt=null`——`done→doing`、`done→todo`，
  以及 `done→archived→todo`（`archived→todo` 时清空）。这样「再次 `done` 时 `reportedAt` 必为 `null`」，
  不会漏发回执。`done→archived` 本身不改 `reportedAt`（归档不重发历史回执）。
- **只由宿主维护**：`reportedAt` **不是** `taskboard_update` / `update-task` 的可 patch 字段，
  客户端与模型都不能直接改；只由宿主的状态迁移（上面的重置规则）和回执 flush（写时间戳）维护。

### 1.7 目标 Agent 解析（兼容模式 `new` / `creator` / `auto`）

`dispatchMode` 取 `workspace-lead`（默认）时走 §1.5；取以下兼容模式时按本节的旧路由解析目标 Agent
（看板顶部「派发到」可选全部四个值）：

| 模式 | 行为 |
| --- | --- |
| `workspace-lead`（默认） | 不使用主 Agent 路由；按任务工作区分派给该工作区的常驻组长会话（§1.5） |
| `new` | 在任务所属工作区**新建一个派单模式的对话**，任务投给它——不会挤进别人的对话。创建时先用 `workspaceIdForCwd` 把 cwd 映射成工作区 id，走 `sessionController.create({workspaceId, agentPreset:'taskboard-dispatch'})`，**新对话会落在那条工作区的分组里**（而不是「未分组」）；映射不到工作区时退回 `{cwd}`。**旧模式下每个任务可能新建一个会话，与工作区组长模式互斥** |
| `creator` | 派回**创建它的那个对话**（忙则等、冷会话尝试唤醒、唤醒不了就等） |
| `auto` | 忽略创建者，按「同工作区空闲 → 派单模式空闲 → 任意空闲」挑一个会话 |

旧模式下：`new` 模式失败（没有 sessionController、解析不到工作区、工作区创建被拒、预设不可用）会自动退回 `auto` 的挑法，不丢任务。
创建成功时还会把 `task.dispatchedSessionId` / `dispatchedSessionTitle` 记到任务上（详情里「组长对话」直接跳过去）。

旧模式下，任务同时**绑定创建它的对话与工作区**。解析顺序：

1. 任务带 `sessionId`（从某个对话的右栏加的）且该会话在线：
   - 会话空闲 → **派回创建它的那个对话**（`creator-session`），子 Agent 在同一个工作区里干活；
   - 会话正在跑 → 本轮跳过（`creator-busy`），**绝不改派别的会话**，等它空下来；
   - 用户手动点「立即派发」（`force`）时例外：即使它正忙，也把消息排进它的下一轮。
2. 任务带 `cwd` 但没有 `sessionId`（平台看板创建的）→ 优先找**同一工作区**的空闲 root 会话
   （`workspace-session`，路径归一化比较）；同工作区没有空闲会话 →
   `workspace-busy`（有会话在跑）/ `workspace-offline`（一个都没有），**本轮不派**，也不改派到别的工作区；
   只有手动「立即派发」（`force`）才允许退化到第 4 步的挑法；
3. 创建它的会话没有 live agent（历史/冷会话）→ 先尝试**唤醒它**：Web 端走
   `ctx.get('sessionController').resolveAgent(sessionId)`（与 UI 打开会话时的物化同一路径，带并发去重）。
   成功就按第 1 步回派；失败（实测历史会话被 UI 持有 writer 时会返回 `session/writer-held`）记 5 分钟负缓存；
4. 唤醒不成功 → **本轮不派**（`creator-cold`）：任务留在待开始并显示
   「创建这条任务的对话还没激活（历史会话）：在那边发一条消息，任务就会回到该对话执行；急的话点『立即派发』」。
   **绝不**把工作区绑定的任务偷偷派到别的会话/工作区；
5. 只有手动「立即派发」（`force`）才允许退化：优先 `session.header.agentPreset === 'taskboard-dispatch'`
   的空闲 root Agent，再退化到最近注册的空闲 root Agent；
6. 都没有（没有任何空闲会话）→ 本轮跳过，UI 显示跳过原因（`agent-busy` / `no-live-agent`）。

一次轮询会**逐条**试候选任务：某个任务的目标会话正忙时跳过它继续看下一条，
不会让「一个忙会话」挡住整列任务（每个任务按自己的创建者判断）。

`task.sessionId` = 创建这条任务的对话（右栏创建时记录，决定默认派发归属）；
`task.cwd` = 任务所属工作区（右栏创建时由会话解析；平台看板创建时由用户选择，直接取 `workspaceRegistry.list()` 的 `path`）。
三个解析时机：`add-task` 时先查 live Agent/Session 的 `header.cwd`；查不到用
`sessionQuery.listSessions()` 从会话列表兜底（冷会话也能拿到）；仍没有就在投递前从目标会话补一次。
`cwd` 会写进派发文本的「工作目录」一行，也是详情浮层「工作区」字段与工作区过滤的依据。

注意：子 Agent 不是 root，`roots()` 天然不含它们，不需要额外过滤。

### 1.8 组长派活 → 强制建看板任务（v0.2.0；v0.2.4 起「无卡不得派发」）

§1.3 的闭环靠轮询投递启动；但用户也可以**直接打开工作区组长会话**要求它派活（「把 X 改成 Y」），
组长直接 `subagent` 派 worker——此时看板上没有任何任务，用户看不到进度、主会话也收不到回执。
v0.2.0 起宿主把这种派发补成一条看板任务；**v0.2.4 起建卡提前到 worker 启动之前，并且是硬约束**：
`subagent` 调用在 `tools/pre-execute` 阶段要么认领到已有卡片、要么新建一张并**同步写盘**；写盘失败
→ 工具调用被 `deny`，worker 不会启动（模型看到可操作错误）。**没有卡片就不能派发。**

**事故背景（t-69）**：0.2.3 的实现只在 `tools/result`（worker 已经启动之后）观察，并用
`findLeadInFlightTask` 把「组长名下任意一条未陈旧的轮询任务」当成这次 `subagent` 的归属。组长正在
处理轮询任务 t-68（`doing`、`notifiedAt` 非空）时，用户在直聊里再要求派新活，第二次 `subagent` 仍被
误判成「t-68 的 worker」而跳过建卡——worker 跑了、看板没有卡片。0.2.4 改为按「显式任务 id / 组长置
doing 的一次性意图 / 同参数预建卡片」精确认领，认领不到就建卡，彻底去掉「按 in-flight 盲目去重」。

**挂钩点（三条，都是事件监听，不改任何工具定义）**

| 事件 | 来源 | 用途 |
| --- | --- | --- |
| `tools/pre-execute` | `@deepseek-ai/dsh-tools` 的**派发前** allow/deny 瀑布（`(exec, next)`） | **强制建卡闸门**：只拦 `exec.name === 'subagent'` 且调用方预设是 `taskboard-dispatch` 的调用；认领 / 新建卡片，失败返回 `{kind:'deny', reason, info:{name:'TaskboardDispatchError', code}}`（worker 不启动） |
| `tools/result` | 工具调用结束后的**观察事件**（emit，监听器异常被宿主隔离） | worker 真的启动后把 worker 信息挂到闸门准备的卡片上：**总是**写 `workerRunState='running'` 和本次 worker 的 `assignee`；`workerSessionId` 有 `result.value.subagentId` 时直接写，没有时（当前 dsh 的 `subagent` 只返回 `{kind:'activation', name}`）按 `name` 从子 Agent 目录异步回填（§2）。**`kind==='activation'` 即视为已启动**——不再因为缺 `subagentId` 把卡片降级；只有非 activation / 错误 / 取消 / `post-execute` block / 返回形状不是 activation 时才降级为 `todo` + `lastError='派发未启动：…'`（不删卡）。**v0.5.10 起同一监听器也观察 `send_message` 成功结果**（`{messageId}`）：组长复用 worker 对话处理新任务时，把目标会话写进新卡片的 `workerSessionId`（§2） |
| `subagent/end` | `@deepseek-ai/dsh-subagent` 生命周期事件（`{runId, provider, parentSessionId, id, local, stopReason, lastAssistantMessage}`） | worker 结束 → 给**带标记的自动任务**写回 `done` + `result`（轮询任务交给组长审核）；`id` 还没回填时按 `parentSessionId` + doing 自动卡（`workerSessionId` 为空或等于本次 `childId`，不再要求 `workerRunState==='running'`，v0.5.2）+ `info.name` 精确匹配兜底认领 |

- 监听器以 `{ global: true }` 注册：不受 scope 过滤（`tools/*` 的 carrier 按调用 Agent 过滤），
  宿主插件自身在 handler 里先按预设过滤，不会误伤别的 Agent。
- **标准 tool-call 与 PTC 完全等价**：PTC（`run_code`）的程序化子调用走的是同一个
  `ToolExecutionPipeline`（`prepare` → `tools/pre-execute` → `tools/execute` → `tools/post-execute` →
  `tools/result`），因此两种模式下闸门与挂钩的命中方式一致。
- **不覆盖**：绕过 tools 管线、直接调用 `ctx.subagents.startActivation()` 的第三方插件；以及
  非 `spawn` 的 provider 若返回的 activation 没有 `name`：无法回填 `workerSessionId`
  （卡片仍保持 `doing`、不会重复派发，但自动收尾和「对话」链接可能缺失）。
- **接管组长（v0.3.2）**：闸门在卡片准备成功之后、`next()` 之前调用 `adoptWorkspaceLead()`；工作区
  没有组长映射 / 映射指向的组长已归档时，把当前 `taskboard-dispatch` 会话登记为该工作区组长
  （§1.5 第 11 条），避免轮询下一轮再新建一个组长窗口。接管失败只告警，不阻断派发。
- **fan-out 切片与子卡关联（v0.3.3；v0.3.5 起引入 `parentTaskId`）**：组长对一个可拆任务 fan-out（或派合并 /
  验证子 Agent）时，**每片 worker 各建一张宿主自动子卡**（`source='agent'` + `autoDispatch='lead-dispatch'` +
  `parentTaskId='<父卡 id>'`），父卡保持 `doing`；子卡 prompt 推荐在行首写 `父任务：t-N`（`description` 带
  `t-N 切片 A · …`），宿主正向识别为子卡，跳过父卡认领、绝不误吞父卡，也不再依赖「prompt 严禁提父卡 id/标题」的
  文字禁区。子卡由 `subagent/end` 同步完成 `done` 落盘，但**不单独触发主会话完成回执**（§1.6）；父卡由组长用
  `taskboard_list {parentTaskId}` 核对子卡进度、完成合并与全量测试后 `taskboard_update done` 触发唯一一次汇总回执。
  组长会话被归档触发 `requeueTasksOfLead` 时，旧组长名下未完成的内部自动子卡直接归档（不重排为独立 `todo`），只把顶层父任务重排回 `todo`。

**闸门判定顺序（`prepareLeadDispatch`，worker 启动前）**

1. 只处理 `exec.name === 'subagent'`、`exec.agent` 存在、且预设是 `taskboard-dispatch` 的调用；
   其它工具 / worker 预设 / 普通会话的 `subagent` 调用一律 `next()` 放行（不拦截、不建卡）。
2. **一次性消费**「组长把轮询投递任务置 doing」的意图（`noteLeadDispatchIntent`，进程内 Map）：
   即使这次靠显式任务 id 认领也清掉——否则陈旧意图会在下一次无关的直聊派活里把旧任务认领走。
2b. **显式子卡声明与失败子卡复用（v0.3.5；v0.3.9 加固）**：若 prompt 行首同时或单独显式声明 `任务 id：t-K`（且 `t-K` 不等于 `父任务：t-N`），说明组长明确指定复用/接管既有卡或失败子卡 `t-K` → 直接进入第 3 步复用 `t-K`（不另建僵尸卡）；否则若行首显式声明 `父任务：t-N` / `父卡：t-N` 且 `t-N` 存在未归档，本次派发判定为 `t-N` 的新建子卡（跳过第 3 / 3b / 4 步的父卡认领，进入第 5 步同参幂等去重或第 6 步新建带 `parentTaskId='t-N'` 的自动子卡）。
3. prompt 行首显式声明 `任务 id：t-N` / `- 任务 id: \`t-N\``，且该任务存在、状态不是 `archived`
   → **复用**这条卡片（正常「轮询 → 组长 → worker」链路、返工重派都靠它）。
   **任务 id 行接受 markdown 强调 / 反引号 / 半角冒号等常见变体**（0.2.4，t-78 事故）：匹配前逐行归一
   （去掉 `*` `_` `` ` `` `~`、全角 `：` 归一为半角 `:`、压缩连续空白、去掉行首缩进与列表 / 标题 / 引用符号），
   所以 `**任务 id：t-78**`、`` `任务 id：t-78` ``、`__任务 id：t-78__`、`任务ID：t-78`、`任务 ID : t-78`、
   `- **任务 id：t-78**` 都能认出 `t-78`。**严格性不放宽**：标签必须在行首（去掉列表符号后）；同一行写出
   两个任务 id（`任务 id：t-3 或 t-4`）= 归属不明 → **不认领**；正文段落里顺带提到的 t-N
   （「上次那个 t-3」「见 t-7」）依旧不算。
3b. prompt 以「看板任务：t-N」/「看板任务 \`t-N\`」形式引用卡片，且那张卡是 `todo` / `doing`、
   **名下没有未归档子卡**（防止已拆片的父卡被后续合并/验证子 Agent 误抢占）、
   **当前没有 running 状态的 worker**（`workerRunState !== 'running'`）且**还没挂真实 worker 会话 id**
   （UUID / `session-…`；自由文本 `taskboard-worker` 不算）→ **复用**
   （组长直聊时先手动建卡、prompt 这么写：实测 t-70 的 worker prompt 就是「看板任务：**t-70…**」）。
   同样容忍 markdown 形态：`**看板任务：t-N**`、`` 看板任务：`t-N` ``、半角冒号，以及中间夹着 `任务 id：`
   标签的「看板任务：**任务 id：t-78**『标题』」（t-78 事故原话——行首是正文，行首规则不认，
   旧正则也不认中间夹的标签）。
   已拆出子卡、已挂 running worker（含 v0.3.1 起 `assignee` 为 worker 名字、`workerRunState==='running'` 的卡）或真实会话 id 的卡不被引用认领——验证子 Agent / 合并 worker / 第二个 worker 会拿到自己的子卡，原任务的
   `assignee` / `workerSessionId` 不被覆盖。
4. 有意图（任务 `doing`、未挂 running worker 且 `needsUser !== true`）、且这次 prompt 真的提到意图任务
   （任务 id 出现在 prompt 里；或 `description` 未单独声明父任务 id 且标题出现在 prompt 里——若 `description`
   带了父任务 id 而 prompt 没带，属于 fan-out 切片，不按标题子串误认父卡）→ **复用**该卡片。
5. 同一组长、同 title + note、`autoDispatch` 且还没挂 worker（`assignee === ''` 且 `workerRunState === null`）、创建时间在
   `LEAD_DISPATCH_DEDUPE_MS`（2 分钟）内的卡片 → **复用**（同一次派发被重复调用不重复建卡）。
6. 以上都没命中 → **新建**一条 `doing` + `autoDispatch` 卡片（若 `父任务：t-N`、`description` 中的 `t-N` 或未能复用的 `看板任务：t-N` 指向板内未归档任务，则自动写入 `parentTaskId='t-N'`）并 `commitBoard` 同步写盘。
7. 同一个 `exec` 对象第二次进闸门（PTC 嵌套 / 重试）→ 直接返回第一次结果，不再建卡。

**边界（有意收紧）**：组长在审核阶段派**验证子 Agent**（`subagent` 跑命令 / 取证）通常也会先建一张
`doing` + `autoDispatch` 卡片，验证结束自动 done——0.2.3 会把这类派发当成「正在处理轮询任务」而吞掉，
用户看不到。现在「每次派发都有卡片」，这是 v0.2.4 的语义；例外是 prompt 用「看板任务：t-N」引用了
一条**待做 / 进行中且还没挂真实 worker** 的卡片（见 3b），这时复用那张卡。worker 预设 / 普通会话的
子 Agent 调用不受影响（闸门只认 `taskboard-dispatch`）。

**建任务字段**（`source='agent'`，闸门阶段直接落 `doing`）

| 字段 | 取值 |
| --- | --- |
| `title` | `subagent` 入参的 `description`；为空取 `prompt` 第一行（去掉行首 `# > - *`）；仍为空用 `worker` |
| `note` | `prompt` 原文（截 4000 字符），详情浮层能看到实际派了什么活 |
| `cwd` | 组长会话的 `session.header.cwd`（= 当前工作区）；取不到用 sessions 服务兜底，再取不到用 `subagent` 入参的 `cwd`。命中 `workspaceRegistry` 时用注册表里的规范 `path`（`workspaceIdForCwd` → `workspacePathForCwd`，看板工作区过滤与注册表一致） |
| `status` | `doing`（`startedAt` = 建卡时间；自动任务不参与轮询——轮询只扫 `todo`——`notifiedAt` 保持 `null`，`notificationCount` 为 `0`） |
| `assignee` | 闸门阶段为空；`tools/result` 确认 worker 启动后写 worker 标识：有 `subagentId` 写 id，没有时写 activation 的 `name`（自动卡片总是覆盖为当前 worker；轮询任务只在为空时补，组长审核的对象不被覆盖）。**组长也可以把它写成 subagent 的 label / 名字**（自由文本，模型工具允许）：这种值不保证是会话 id，跳转一律以 `workerSessionId` 为准 |
| `workerSessionId` / `workerRunState` | **v0.2.9 宿主独占**：闸门建卡 `null`；`tools/result` **总是**把 `workerRunState` 写 `'running'`，`workerSessionId` 有 `subagentId` 时直接写，没有时（v0.3.1：当前 dsh 的 `subagent` 只有 `{kind:'activation', name}`）先置 `null`、按 `name` 从子 Agent 目录回填；`subagent/end` 结束标 `'ended'` / `'failed'`（保留 id），回到 `todo` 清空。**重派总是刷新 worker 字段**——不看 `autoDispatch`、不看现有 `assignee`，所以重派后不会再指向旧 worker（§2） |
| `sessionId` / `dispatchedSessionId` | 组长会话 id（「发起对话」/「组长对话」都指向它；真正执行的 worker 会话 id 另记在 `assignee` / `workerSessionId`） |
| `dispatchedSessionTitle` | 组长会话标题 |
| `autoDispatch` | 持久化标记 `'lead-dispatch'`（§2）：**只有带这个标记的任务**才会被 `subagent/end` 自动置 `done`。任务回到 `todo`（人工 / 组长打回、组长归档重排）时清空——重新排队后由轮询投递、归组长审核，不再算「宿主自动任务」 |

**认领已有卡片时不改的字段**：认领（`task-id` / `task-id-mention` / `lead-intent` / `pending-duplicate`）
不新建任务、不写 `autoDispatch`；轮询投递任务保持 `autoDispatch=null`，`subagent/end` 绝不自动置 done
（§1.8 完成回写）。

**完成回写（`subagent/end`）**

前置：任务必须带 `autoDispatch === 'lead-dispatch'` 标记（轮询投递任务 / 人工任务恒不带标记，见下表）。
`stopReason` **只认精确的 `'completed'`**：缺字段、空串、未知值一律按非 completed 处理（绝不静默置 done）。

| 条件 | 行为 |
| --- | --- |
| `stopReason === 'completed'` 且任务 `doing` | 置 `done`、`finishedAt`；`result` = `lastAssistantMessage` 里 `text` 块拼接（截 4000 字符，空则不写）；`leadAuto.completed++`（**只算这一次真正的 `doing→done`**）；随后 `flushReceipts()`（§1.6 链路不变，主会话照常收到「【任务看板 · 汇报】」） |
| 任务已是 `done` 且 `stopReason === 'completed'`（组长先审完 / 同一 worker 再次结束） | 只更新 `result`（非空时），不改状态、**不计 `completed`**、不重发回执（`reportedAt` 不变）。注意：这会**覆盖**组长已审的 `result`——取的是最后一次回报（worker 返工后的最终结论）；组长若在 worker 完全结束前就写了结论，后续结束会以 worker 的汇报为准 |
| 其它 / 缺省 `stopReason`（`error` / `aborted` / `max-tokens` / `refusal` / 缺字段 / 未知值）且任务 `doing` | 任务**保持 `doing`**，`lastError` = `worker 结束（<stopReason>）：<结论首行或「没有返回结论」>`，交给组长 / 用户处理；**不写** `leadAuto.lastError`（那只记挂钩自身异常）。`stopReason` 缺失时文案里的 `<stopReason>` 写 `unknown`。v0.2.9 起**保留 `workerSessionId` 与 `assignee`**，只把 `workerRunState='failed'`——看板「对话」仍会先试这个 worker 会话，打不开时给可见回退提示（§5.3）。**v0.5.2 起这个 `lastError` 同时对模型与用户可见**：`taskBrief` 带 `lastError`（`taskboard_list` / `taskboard_update` 渲染成「最近异常：…」，§4.4），看板卡片挂小红点、详情浮层基本信息有「最近异常」行（§5.2） |
| 其它 / 缺省 `stopReason` 且任务已是 `done` | 不动（组长已审；worker 的失败不推翻结论），`leadAuto.skipped++` |
| 任务 `archived` / `todo` | 不动（不改状态、不写结论），`leadAuto.skipped++` |
| 任务没有 `autoDispatch === 'lead-dispatch'` 标记（= 轮询投递任务 / 人工任务，`notifiedAt` 非空） | **绝不自动置 `done`**：返回 `reason='not-auto'` / `no-task`，组长审核后自己 `taskboard_update`；但若该卡 `workerRunState === 'running'` 且匹配结束的 worker（v0.3.9），宿主会同步将其 `workerRunState` 收敛为 `'ended'` / `'failed'`（任务进入 `done` / `archived` 或读盘归一化时同样将残留 `'running'` 收敛为 `'ended'`） |
| 找不到任务（且 `parentSessionId` 兜底不唯一 / 没有 parent） | 忽略（无关子 Agent） |

**找不到任务时的兜底（v0.3.1；v0.5.2 放宽 + 不再静默）**：worker 的 `workerSessionId` 可能还没回填（当前 dsh 的
activation 没有 id）。`subagent/end` 先按 `workerSessionId → assignee` 找（`findTaskByWorker` 优先真实字段、
老 board 回退 `assignee`）；找不到时，在「`autoDispatch='lead-dispatch'` + `doing` + `sessionId` 等于
`info.parentSessionId` + `workerSessionId` 为空**或等于本次 `childId`**」的候选卡里（v0.5.2 起**不再要求**
`workerRunState === 'running'`——卡片可能已是 `'ended'` / `'failed'` / `null`，旧条件会让结束事件永远
认领不到卡、卡片停在 `doing` 而外部毫无提示），尝试用 `info.name`（或从
`subagents.listDescendants(parentSessionId)` 反查本次 `id` 对应的 `name`）匹配 `candidate.assignee`
（v0.3.3 fan-out 多切片并发时据此精确认领对应切片卡）；仍无法区分时，只有「`info.name` 为空且恰好一条候选」
或「名字对不上但只剩一条且 `assignee` 还没写」才认领（多于一条不猜，交给组长审核）。
**认领不到、但该 `parentSessionId` 名下确实还有 `doing` 的自动卡** → **不再静默 return**：
用 `recordLeadAutoError` 记一条明确告警（含 `childId` / `name` / `parentId` / `stopReason` 与仍停在
`doing` 的卡 id，同时 `console.warn`，并进 `Snapshot.leadAuto.lastError` 供排障）。
`backfillWorkerSessionId()` 从 `listDescendants` 按 `name` 回填时逆序优先最新且未被其它卡片占用的子会话。
认领后照常按 `stopReason` 收尾；`workerSessionId` 缺则补本次 `id`。

**失败处理（v0.2.4 起：闸门失败 = 派发失败）**

- **建卡 / 写盘失败 → 拒绝派发**：`prepareLeadDispatch` 回滚内存里的半成品卡片，返回
  `{ok:false, reason:'write-failed'|'error'}`；`tools/pre-execute` 返回 `{kind:'deny'}`，工具体不执行
  （worker 不启动）。`leadAuto.aborted++`、`leadAuto.lastError` 写原因；模型看到的错误是
  「派发已中止：没有看板卡片就不能启动 worker（§1.8）…请修复 board.json 写权限后重试，或先用
  `taskboard_add` 建卡、再把卡号写进 prompt（任务 id：t-N）重试」。
- **`kind==='activation'` 就算 worker 已启动（v0.3.1）**：当前 dsh 的 `subagent` 成功结果
  只有 `{kind:'activation', name}`，没有 `subagentId`。`tools/result` 必须按 activation 放行，
  **不能**用「缺 subagentId」判定派发失败——否则闸门刚建的 `doing` 卡会被降级回 `todo`，轮询器
  下一轮再派一次（同一任务两个 worker；2026-11-17 t-107 的真实事故）。`workerSessionId` 由
  `backfillWorkerSessionId()` 从 `subagents.listDescendants(parentSessionId)` 按 `name` 异步回填
  （同父级 name 唯一）；`subagent/end` 在 id 还没回填时按 `parentSessionId` + 唯一 running 自动卡
  兜底认领（见「完成回写」）。
- **预建卡片后 worker 没起来 / 无法确认已启动**（被其它策略拒绝 / `subagent` 启动失败 / 取消 /
  `tools/post-execute` 返回 `block` / provider 返回形状**不是 activation**）：`tools/result` 收到非 activation 结果
  → `releasePreparedDispatch` **绝不删除**卡片，而是降级为可见的待开始记录：`status='todo'`、
  `assignee` / `autoDispatch`（回到 todo 自动清空）/ `dispatchedSessionId` / `dispatchedSessionTitle`
  清空，`lastError='派发未启动：<原因摘要>'`，title / note / cwd / sessionId 保留并落盘；
  `leadAuto.aborted++`。卡片回到待做队列，组长 / 用户能看到并重新处置。
  **为什么不删**：非 activation 结果无法 100% 证明 worker 没启动——`block` 发生在工具体执行之后、
  取消可能发生在启动之后、返回形状也可能变化；删卡会抹掉一张 worker 可能正在使用的卡，重新制造
  「有活没卡」（与 t-70 加固的初衷相反）。复用来的卡片（轮询任务 / 显式 taskId）照旧完全不动。
  若这时写盘失败，卡片留在内存、盘上是旧值，只记 `leadAuto.lastError`。
- **worker 已启动、卡片 worker 字段写盘失败**（`tools/result` 阶段的 `commitBoard`）：worker 无法回退，
  但卡片在启动前已经落盘，所以不会出现「跑了但没记录」；只记 `leadAuto.lastError`。
- `handleSubagentEnd` 的写盘是 **best-effort**：失败只由 `commitBoard` 内部 `console.warn`，
  不写 `leadAuto.lastError`，内存任务保留。
- `handleSubagentDispatch` 的旧兜底路径（闸门没留下 prepared 句柄，例如老宿主 / 单测直调）保持
  0.2.3 的语义：建卡失败只记 `leadAuto.lastError`、不阻断——真正的硬约束在闸门，不在这条观察路径。
- 只有挂钩自身抛出的异常（外层 try/catch）才记 `leadAuto.lastError`。

**运行时视图（不落盘）**：`Snapshot.leadAuto`（§3.2）暴露 `enabled` / `created` / `deduped` /
`completed` / `skipped` / `aborted` / `lastError` / `lastErrorAt` / `lastTaskId` / `lastWorkerSessionId`，
供排障与真实设备验证读取；UI 可以不展示。
`created` = 闸门新建的卡片数；`deduped` = 闸门认领已有卡片（显式 taskId / 意图 / 同参数预建）的次数；
`aborted` = 闸门拒绝派发 + 降级预建卡片的次数；`skipped` 只统计「handler 走到了但没有动作」的次数
（非组长预设、找不到带标记的任务、状态不适用、无变化）；`tools/result` 里**不是派发结果**的事件
（别的工具、失败的 `subagent` 调用）在监听器入口就 return，不计数——这类事件量太大，计数没有意义。

### 1.9 待你处理（`needsUser`，v0.2.2）

组长在派活 / 审核过程中遇到**必须由用户决策**的问题（选方案、确认范围、补凭据……）时，
不应该把它塞进 `lastError`、也不应该只在聊天里问——聊天消息会被历史淹没，用户也看不到。
改为在任务上打 `needsUser` 标记并写 `question`：看板把这条任务提升到「待处理」列的提问卡
（v0.2.2 叫「待你处理」，v0.5.3 起同列还收阻塞卡）；用户回答后宿主把回答 followup 给组长会话，
清掉标记，任务继续。**全程不新增 status。**

**闭环**

1. 组长 `taskboard_update {id, needsUser:true, question, questionOptions?, status?}`。
   - `question` 必填（trim 后非空，≤500 字符），否则 `bad-request`；
     `questionOptions` 可选，最多 4 个、每个 ≤80 字符，非法项被过滤。
   - 宿主补 `askedAt`（已是 flagged 的重复更新保留最早的 `askedAt`，用它可以按「谁等得久」排序），
     `askedBy` = 提问的会话：`taskboard_update` 工具取 `exec.agent.session.id`（拿不到为 `null`），
     正常由工具自动填。`add-task` / `update-task` 也接受可选的 `askedBy`（本机 loopback RPC；工具
     参数里没有这个字段，模型不能伪造别的会话），但**只在同一次调用里同时设置 `question` /
     `needsUser:true` 时生效**；单独传 `askedBy` 会被忽略（没有新问题就没有「谁在问」，不该改写已有
     `askedBy`）。
   - **重设问题必须重传选项**：`question` 变了但没带 `questionOptions` → 清空旧选项，避免用户看到
     与新闻题不对应的按钮；只想补/换选项而不改问题就只传 `questionOptions`。
   - 任务 `status` 不变（`todo` / `doing` 都能 flag；`done` 后返工前也可以先问）。
2. **轮询跳过**（§1.4）：`selectDispatchCandidates` / tick 过滤 `needsUser === true` 的任务；
   `dispatch-now` 也拒绝（`conflict`）。问题没回答前不重复投递，也不占用每轮 1 条的派发名额。
3. **看板派生「待处理」**（v0.2.2 的「待你处理」；v0.5.3 扩成两类卡；v0.5.4 两块看板统一成列）：
   平台看板最左列 + 右栏看板（wide 的 `.tb-board` 与窄的 `.tb-lanes`）最前一块都是「待处理」
   （提问卡 + 阻塞卡，§5.1.1 / §5.2）；这些任务**不重复**出现在普通状态列。列内提问在前、阻塞在后，
   各自按 `updatedAt` 倒序（v0.2.2 那条只在右栏顶部、按 `askedAt` 升序的固定条已在 v0.5.4 随列化删除）。
4. **用户回答** → RPC `answer-task {id, answer}`（§3.1）：
   宿主按 `task.dispatchedSessionId` → `task.askedBy` → `task.sessionId` 依次找目标会话（去重、
   跳过空值；已归档的候选跳过），复用 `agents.get` / `sessionController.resolveAgent`，
   followup 一条「【任务看板 · 用户回复】…」（user 角色，`source.kind='dispatch-board'`，§1.3）；
   `sessions.flush` **成功后才**清 `needsUser` / `question` / `questionOptions` / `askedAt` /
   `askedBy`，写 `lastAnswer` / `answeredAt` / `updatedAt`（`sessions` 服务缺失时与派发路径一致：
   只做 followup、不阻塞清标记）。
   失败（候选会话都不可用 / 投递异常）**保留标记**、把原因写进任务 `lastError`，用户可以重试。
5. 组长收到回复消息后继续原任务（任务仍在原状态）：能直接收尾的就 `taskboard_update status=done`，
   还要干的继续派 worker；用户不需要重新加任务。

**字段（§2）**：`needsUser` / `question` / `questionOptions` / `askedAt` / `askedBy` /
`lastAnswer` / `answeredAt`。`lastAnswer` / `answeredAt` 是留档：回答成功后写入，之后再次 flag
**不清空**（详情浮层能显示「最近回答」）；`needsUser:false` 只清问题相关的四个字段。
任务进入 `archived`（`update-task {status:'archived'}` 或 `archive-done`）时**同样清问题四字段**、
保留 `lastAnswer` / `answeredAt`——归档是终态，不该再留着「等待用户回答」的标记。
**归档任务上不能提问（v0.2.3）**：`update-task` / `taskboard_update` 在不改 `status` 的
patch 里设置提问（`needsUser:true`，或带 `question`）→ `conflict`「任务已归档，不能在归档任务上提问；
请新建一条任务或先重开该任务」，校验先于任何字段写入（不写盘、不留部分修改）。原因：看板「待你处理」
派生明确排除 `archived`（§5.1.1），问题挂上去用户永远看不到。`needsUser:false` 取消提问仍幂等成功；
同一次调用里改 `status`（`{status:'todo', needsUser:true, question}` 重开，或 `{status:'archived', …}`
归档优先分支）不受这条限制。归档任务落字段后宿主还会再兜底清一次问题四字段，防历史脏数据 / 其它路径
留下会误导人的 flag。
**归档优先**：`update-task {status:'archived', needsUser:true}` 即使漏了 `question` 也照样归档
（跳过 needsUser / question / options 校验，标记直接清空），不返回 `bad-request`；模型漏参数不该
让任务卡住无法归档。已归档任务再调 `answer-task` 直接 `conflict`（「任务已归档，不能再回答」），
不投递、不写 `lastAnswer`——正常路径走不到（归档已清标记），属纵深防御。
`requeueTasksOfLead`（组长归档、任务退回 `todo`）也清问题四字段：任务改由新组长接单，
旧的问题 / 提问者不再有效。

**与 `lastError` 的分工**：`lastError` 是故障（派发失败 / 组长不可用 / worker 异常），
`needsUser` 是待决策。组长 persona 要求决策类问题必须走 `needsUser`（§6），
不要把问题塞进 `lastError`——`lastError` 只写「为什么没做成」。反过来，`doing` + `lastError`
非空的卡（合入冲突 / worker 结束异常 / 执行会话失联）会被看板自动收进「待处理」派生列
（**不是**新 status、不改 `needsUser`、不迁移任务数据），给用户一个「这条卡卡住了」的入口（v0.5.3）。

### 1.10 与 Agent Teams 的分工（v0.2.8）

DSH 的 Agent Teams（`team_task_create` / `team_task_get` / `team_task_list` / `team_task_update`）与本插件
的看板是两套东西：看板是用户可见的工单流，team 板是**会话内的临时协调板**。组长与 worker 都可能拿到
这批工具，所以 persona 里写死分工边界，避免把用户该看到的活记进用户看不到的板里。

**① 双条件可用性。** 只有 profile 加载 `agent-team` 插件**且** root 会话开启 Team 模式时才会注入
`team_task_*`（Team 模式 `defaultEnabled=false`，默认关闭）。因此同一个插件版本、同一个会话池里，
有的会话有这批工具、有的没有——所有 Agent Teams 条款都必须带「没有 `team_task_*` 就整段忽略、
全部走看板」的条件句。

**② 两套任务板的语义对照**

| 维度 | 看板（`taskboard_*`） | team 任务板（`team_task_*`） |
| --- | --- | --- |
| 定位 | 用户可见工单流（四列 + 待你处理） | 会话内协调（一张大卡拆给多个并行 worker） |
| 用户可见 | 是（右栏 / 平台侧边栏两份看板副本） | 否（纯会话内，用户看不到） |
| revision | 由宿主维护（`commitBoard` 写盘 + `reloadBoardIfStale` 比对） | 由模型 CAS（`claim` 必须带 revision） |
| 完成回执 | 有（`done` → `flushReceipts()` 汇总给主会话，§1.6；失败原因写 `lastError`） | 无回执、无汇报通道 |
| 问答闭环 | 有（`needsUser` → 用户回答 followup 给组长，§1.9） | 无（不能当提问 / 验收通道） |

**③ `任务 id：t-N` 必须写在行首，这决定「一卡多 worker」能否成立。** 闸门认领已有卡片有两条路径：
`dispatchTaskIdFromPrompt` 归一后要求「任务 id:」在行首（`lib/index.js:3197-3202`），命中后只要卡片不是
`archived` 就复用（不看是否已挂 worker，返工 / 同卡第 2 个并行 worker 都靠它）；而 `看板任务：t-N`
引用写法（`dispatchReferencedTaskId`）还要过 `canReuseMentionedTask`（`lib/index.js:3205-3209`、
`lib/index.js:3033-3037`），只认 `todo` / `doing` **且未挂真实 worker 会话 id** 的卡片。所以第 2 个 worker
起，prompt 若只写「看板任务：t-N」会认领失败、每人都新建一张重复卡；必须写行首「任务 id：t-N」。

**④ 第 2..N 个 worker 与看板卡没有关联，失败原因记不到卡上。** 宿主自动收尾（`subagent/end` → `done`
+ `result`）只认 `findTaskByWorker`（`lib/index.js:2821-2833`）找到的任务，而它要求任务带 `autoDispatch`
标记——那是宿主建卡时打的。同一张卡上的其它并行 worker 不满足这个条件，宿主既不会替它们写回、也不会
把失败记到卡上；组长必须在自己的 `result` 里写清分工与各 worker 的产出 / 失败原因，不能假设宿主会补。

**⑤ team 板以 root 会话为 owner，组长会话重建即全新空板。** team 子任务的生命周期跟着 root 会话走；
组长会话（`config.workspaceLeads` 映射的那个会话）被归档 / 重建后，旧子任务自动作废、旧 `tm-N` 不能
再 claim，必须重新 `team_task_create` 再派 worker。看板卡片在 `board.json` 里，不受影响。

**⑥ `write_scopes` 只报警不阻止。** `team_task_create` / `team_task_update` 的 `write_scopes` 是
**建议性**字段：重叠只会给出提示、不会加锁。worker 带 bash / pwsh，格式化、代码生成、脚本运行不受文件
版本保护。因此并行 worker 的文件集必须由组长在派发前切成严格不相交的集合（同一文件、同一目录禁止
并行），做不到就用 `blocked_by` 串行。

**分工口径**：卡内协调（谁做哪块、依赖顺序）用 team 板；状态、结论、提问、验收只写看板。组长
**不使用 `wait_agent`**——这是对宿主 `team:policy`「root must wait」的明确例外，冲突时以 persona 为准
（见 §8）。

---

## 2. 持久化

路径：`$DSH_HOME/storages/dsh-taskboard/board.json`（`$DSH_HOME` 取 `process.env.DSH_HOME`，缺省 `~/.dsh`）。
测试/多实例可用 `DSH_TASKBOARD_PATH` 直接指定 board.json 路径（例如
`$env:DSH_TASKBOARD_PATH='C:\Users\duan\.dsh-taskboard-test\board.json'`），避免两个进程抢同一个文件。
所有读写前都会比对 revision（`reloadBoardIfStale`），盘上更新就采用盘上状态。

```jsonc
{
  "version": 1,
  "nextId": 12,                 // 单调递增，任务 id = "t-<n>"
  "revision": 37,               // 每次 commitBoard +1（写盘失败那次也已 +1，只是没落盘；见下文「revision 口径」）
  "updatedAt": "2026-11-11T02:00:00.000Z",
  "config": {
    "pollEnabled": true,
    "pollIntervalMs": 15000,      // 5000..300000
    "maxNotifications": 5,
    "notifyCooldownMs": 120000,   // 由 interval 派生，写盘只作观测
    "dispatchMode": "workspace-lead", // workspace-lead | new | creator | auto；v0.2.0 缺省/非法 = workspace-lead
    "mainSessionId": "…" | null,  // 主会话（完成回执收件人）；null = 未绑定
    "mainSessionTitle": "",       // 主会话展示标题（≤200 字符，可为空串）
    "workspaceLeads": {           // 工作区 key → 常驻组长映射；最多 32 条，非法条目丢弃
      "ws-1": { "sessionId": "…", "title": "…", "cwd": "C:\\work\\demo", "createdAt": "…ISO…" }
    },
    "workspaceFilter": "",        // v0.2.3：看板「工作区」过滤选择（工作区路径；"" = 全部工作区，默认）
    "workspaceDraft": "",         // v0.2.3：平台看板「新建行 → 任务所属工作区」选择
                                  // （工作区路径；"" = 未选择，提交保持禁用）
    "archiveRetentionMinutes": 30,// v0.3.6：归档自动删除分钟数（0..10080；0 = 不自动删除）
    "worktreeIsolation": true,    // v0.5.0：Git Worktree 隔离总开关（兼容字段，与 worktreeIsolationMode !== 'off' 同步）
    "worktreeIsolationMode": "auto", // v0.12.0：auto（按需隔离：仅并发写任务时切树，默认）| always | off
    "worktreeMergeMode": "apply", // v0.12.0：apply（合入工作区不提交，默认）| commit（一卡一提交）| manual（留分支待审核）
    "longRunningCheckMinutes": 10 // v0.12.1：耗时提醒巡检阈值（分钟；0 = 关闭，默认 10 分钟；运行/重试超过即提醒组长核查）
  },
  "tasks": [
    {
      "id": "t-1",
      "title": "把 X 改成 Y",
      "note": "验收标准：…",     // 可空串
      "status": "todo",          // todo | doing | done | archived
      "source": "user",          // user | agent | poller
      "sessionId": "…" | null,   // 创建这条任务的对话（cwd 兜底来源；旧模式下决定派发归属）
      "cwd": "C:\\…" | null,     // 任务所属工作区（workspace-lead 路由的 key 来源）
      "dispatchedSessionId": "…" | null, // 最近一次投给哪个会话（组长 / 主 Agent）
      "dispatchedSessionTitle": "",
      "reportedAt": "…ISO…" | null,      // v0.2.0：完成回执推给主会话的时间；null = 未推送
      "autoDispatch": "lead-dispatch" | null, // v0.2.0：宿主挂钩自动建的任务标记（§1.8）；null = 普通任务
      "parentTaskId": "t-1" | null,      // v0.3.5：所属父任务 id（fan-out 切片 / 合并 / 验证子卡）；顶层任务为 null
      "dependsOn": ["t-0"],              // v0.4.0：前置依赖任务 id 列表（≤16 条；空为 []）
      "worktreePath": "C:\\…" | null,    // v0.5.0：隔离 Git Worktree 目录路径（无隔离时为 null）
      "worktreeBranch": "taskboard/t-1" | null, // v0.5.0：隔离临时分支名（无隔离时为 null）
      "worktreeBaseCommit": "…" | null,  // v0.5.0：创建 Worktree 时的主仓 HEAD commit（宿主内部字段）
      "worktreeLinks": ["node_modules"], // v0.5.0：自动挂载进 Worktree 的依赖 Junction 相对路径（宿主内部字段）
      "needsUser": false,                // v0.2.2：等待用户回复（不新增 status，§1.9）
      "question": "",                    // needsUser=true 时必填（≤500）
      "questionOptions": [],             // 可选选项（≤4 个，每个 ≤80）
      "askedAt": "…ISO…" | null,         // 提问时间（「待你处理」按它排序）
      "askedBy": "…" | null,             // 提问的组长会话 id
      "lastAnswer": "",                  // 用户最近一次回答（≤1000，留档）
      "answeredAt": "…ISO…" | null,      // 最近一次回答时间
      "assignee": "…",           // 子 Agent 的 label / 名字（组长写的自由文本，**不保证是会话 id**）
      "workerSessionId": "…" | null, // v0.2.9：宿主独占的「执行会话 id」；有 subagentId 时直接写，否则按 name 从子 Agent 目录回填（v0.3.1）；模型不可写
      "workerRunState": "running" | "failed" | "ended" | null, // v0.2.9：执行状态，宿主独占
      "result": "…",             // 审核结论 / 子 Agent 汇报摘要
      "createdAt": "…ISO…",
      "updatedAt": "…ISO…",
      "startedAt": "…ISO…" | null,
      "finishedAt": "…ISO…" | null,
      "archivedAt": "…ISO…" | null,
      "notifiedAt": "…ISO…" | null,
      "notificationCount": 0,
      "lastError": ""            // 最近一次派发/失败原因：详情浮层 + 卡片小红点 + taskBrief（v0.5.2）都可见
    }
  ]
}
```

**`revision` 口径**：`commitBoard()`（`lib/index.js` 导出）**先** `revision + 1`、刷新 `updatedAt`，**再**尝试写盘；
写盘失败不抛错、也**不**回滚这次 `+1`（内存仍是真源，只是没落盘）。所以准确说法是「**每次 `commitBoard` +1**」，
不是「每次成功写盘 +1」。`set-workspace-filter` / `set-workspace-draft` 写盘失败后同值重试仍会再调
`commitBoard`、`revision` 再 +1（§3.3）；只有「值未变且已落盘」的幂等路径不调用 `commitBoard`，`revision` 才不变。
Client 不拿它做增量渲染，只作快照字段透传；`reloadBoardIfStale` 用「盘上 revision > 内存 revision」判断是否
采用盘上状态（§3.2 / §5）。

**`config` 规范化（`normalizeConfig`，v0.2.0 新增字段）：**

- `dispatchMode`：合法值 `'workspace-lead' | 'new' | 'creator' | 'auto'`；缺省或非法 → `'workspace-lead'`。
  **已持久化的合法旧值（`new` / `creator` / `auto`）原样保留**，不做自动迁移。
- `mainSessionId`：仅非空字符串采用，否则 `null`；`mainSessionTitle`：trim 后截 200 字符，缺省 `''`。
- `workspaceLeads`：普通对象（非数组）；key 为工作区 id 或归一化 cwd（§1.5 第 3 步）。
  每个条目要求 `sessionId`、`cwd` 均为非空字符串；`title` trim 截 200（缺省 `''`）、`createdAt` 为字符串（缺省 `''`）。
  非法条目丢弃；**最多 32 条**。
  - 读取（`normalizeConfig`）：按对象键顺序保留前 32 条。
  - 运行时新增映射（`putWorkspaceLead`，§1.5 第 5 步 / `ensure-workspace-lead`）：超过 32 条时淘汰
    对象键顺序**末尾的旧条目**（新写入的映射必须保留）。不能反过来把新映射截掉，否则下一次
    `normalizeConfig` 会丢掉它、tick 每轮重复创建组长。
- 旧字段（`pollEnabled` / `pollIntervalMs` / `maxNotifications`）行为不变。
- `archiveRetentionMinutes`（v0.3.6）：归档任务自动删除保留分钟数，整数 `0..10080`（默认 `30`；`0` = 不自动删除；非法 / 超界值回退 `30`）。
- `workspaceFilter`（v0.2.3）：平台看板「工作区」过滤选择的持久化值，`''` = 全部工作区（默认）。
  只接受 trim 后非空、长度 ≤ **1024** 的字符串；非字符串 / 全空白 / 超长一律归一化为 `''`，**不抛错**
  （UI 偏好坏值只回退默认，不该让看板白屏）。写入走 `set-workspace-filter`（§3.1）；是否仍指向现存
  工作区由 Client 用 `snapshot.workspaces` 判定（§5.1.1 第 3 条，`resolveWorkspaceSelection`）。
- `workspaceDraft`（**v0.2.3**）：平台看板**新建行**「任务所属工作区」下拉的持久化值，
  `''` = 未选择（= 首次打开时的默认，提交按钮保持禁用）。归一化规则与 `workspaceFilter` 完全相同
  （同一个 `normalizeWorkspaceSelection`：trim、≤ 1024、坏值 → `''`，**不抛错**），但**独立一个字段**——
  两个下拉各自记忆、互不串值（改过滤器不会改新建行的选择，反之亦然）。写入走 `set-workspace-draft`
  （§3.1）；是否仍指向现存工作区同样由 Client 用 `snapshot.workspaces` 判定（§5.1.1 第 2 条）。

**任务字段 `reportedAt`**：完成回执记账（§1.6）。`null` = 未推送；离开 `done` 后再次 done 必为 `null`（§1.6）。
它不是 `taskboard_update` / `update-task` 的可 patch 字段，只由宿主维护；出现在 `board.json`、
`Snapshot.tasks`，以及返回**完整任务对象**的 UI RPC 响应（`add-task` / `update-task` /
`dispatch-now` 的 `value.task`），**绝不出现在 `taskBrief()` / 模型工具输出**（§4.4）。

**任务字段 `autoDispatch`**：§1.8 的持久化标记，合法值 `'lead-dispatch' | null`（其它值规范化成 `null`）。
只有 `tools/result` 挂钩自动建的任务带 `'lead-dispatch'`；轮询投递任务 / 人工任务恒为 `null`。
`subagent/end` 只自动收尾带标记的任务（轮询任务永远交给组长审核）。任务回到 `todo`
（`applyTaskUpdate` 的 `→todo` 迁移、`requeueTasksOfLead` 的组长归档重排）时清空——重新排队后它会
被轮询投递，归组长审核，不再是「宿主自动任务」。`done→doing`（组长打回返工）**保留**标记：返工后的
结束仍按 §1.8 自动写回（组长每次 done 后都能看到结论并决定是否再打回）。只由宿主维护，不是
`taskboard_update` / `update-task` 的可 patch 字段，也**不进 `taskBrief()`**（§4.4）。

**任务字段 `workerSessionId` / `workerRunState`（v0.2.9，宿主独占）**：`assignee` 是组长写的**自由文本**
（label / subagent 名字都正常，实测有 `"assignee": "session-jump-bug"`），不能当作跳转目标。真正在跑的
worker 会话 id 由宿主单独记在 `workerSessionId`：有 `result.value.subagentId` 时直接写；当前 dsh 的
`subagent` 成功结果只有 `{kind:'activation', name}`，先写 `assignee=name`，`workerSessionId` 由
`backfillWorkerSessionId()` 从 `subagents.listDescendants(parentSessionId)` 按 name 回填（同父级唯一）；
`workerRunState` 描述这次执行最后怎么样：`'running'`（`tools/result` 写入）/ `'failed'`（`subagent/end`
非 `completed`）/ `'ended'`（`completed`）/ `null`（还没派过，或老 board.json 缺字段，不做迁移）。
写入规则（`lib/index.js`）：

| 时点 | `workerSessionId` | `workerRunState` |
| --- | --- | --- |
| 闸门建卡（worker 启动前） | `null`（未知） | `null` |
| `tools/result` 的 `prepared` 分支 / 兜底建卡（worker 已启动） | 有 `childId` 时**总是覆盖**；没有时置 `null`、等待按 name 回填（不看 `autoDispatch`、不看已有 `assignee`） | `'running'` |
| `subagent/end` 且 `stopReason === 'completed'` | 保留（缺则补本次 `childId`） | `'ended'` |
| `subagent/end` 且非 `completed`（`error` / `aborted` / 缺字段…） | 保留（缺则补） | `'failed'`（照旧写 `lastError`，**不清** `assignee`） |
| `applyTaskUpdate` 的 `→todo` 迁移 / `requeueTasksOfLead`（组长归档重排） | `null` | `null` |

`subagent/end` 找不到 worker 时（id 还没回填），按 `info.parentSessionId` 在该组长名下找
「`autoDispatch='lead-dispatch'` + `doing` + `workerSessionId` 为空**或等于本次 `childId`**」的卡，
再用 `info.name` / `assignee` 精确匹配认领（v0.5.2 起不再要求 `workerRunState='running'`——`'ended'` /
`'failed'` / `null` 的卡同样可被认领）；仍多于一条且无法区分时不猜（§1.8 完成回写）。
认领不到、但该组长名下确实还有 `doing` 的自动卡时，宿主记一条含 `childId` / `name` / `parentId` /
`stopReason` 的告警（`leadAuto.lastError` + `console.warn`），不再静默。

两个字段都是**宿主独占**：不在 `taskboard_update` 的参数白名单里（`additionalProperties:false` 的封闭
契约，模型传了会在入参校验阶段被拒），`applyTaskUpdate` / `update-task` 的 patch 也不读这两个键
（未知键静默忽略、不抛错）。它们**不进 `taskBrief()` / 模型工具输出**（§4.4），只出现在 `board.json`、
`Snapshot.tasks` 与返回完整任务对象的 UI RPC 响应里；Client 的「对话」跳转优先读 `workerSessionId`（§5.3）。
**v0.5.10：复用 worker 对话（`send_message`）的绑定口径**。v0.5.5 的「复用优先」提示词让组长用
`send_message` 把同一批文件的后续小步发回原 worker；这条路径没有 `subagent` 调用、不经过派发闸门，
以前新卡片的 `workerSessionId` 永远是空（卡片「对话」只能回退到组长会话）。现在：

- **触发**：`tools/result` 观察到 `send_message` 成功（`{messageId}`），且调用方是 `taskboard-dispatch`
  组长；目标名先用 `subagents.resolveName(caller, name)` 解析（与工具本身同一套，支持 `reviewer/checker`
  路径），老 Host 回退 `listDescendants(parentSessionId)` 按 `name` / `path` 精确匹配。发给根（`lead`）/
  自己 / 解析不到目标 → 不绑。
- **选卡**（`findReusedWorkerCard`）：消息里的显式「任务 id：t-N」/「看板任务：t-N」→ 卡片
  `assignee === 目标名字` → 消息正文包含卡片标题 → 该组长名下唯一可绑卡片 → 本次 send 之后新建的
  唯一一张（覆盖先发消息、后建卡）。多个候选都对不上时**不绑**，绝不张冠李戴。
- **可绑条件**：`doing` + `workerSessionId` 为空 + `workerRunState !== 'running'` + 没挂 `needsUser` +
  属于该组长（`dispatchedSessionId` / `sessionId`）。只写宿主独占字段，**不覆盖已有 worker**。
- **写什么**：`workerSessionId = targetId`、`workerRunState = 'running'`；`assignee` 为空时用目标名补齐
  （仍是自由文本）；`dispatchedSessionId` 为空时补组长会话，worker 会话打不开时「对话」还能回退组长。
- **时序**：`send_message` 先于建卡时记一条进程内意图（TTL `LEAD_SEND_BIND_TTL_MS = 10 分钟`），
  `taskboard_add` / `taskboard_update` 置 doing / 轮询投递建卡后由 `applyLeadSendIntentToTask()` 补绑。
- **收尾**：`subagent/end` 先按 `findDoingTaskByWorker()` 认领**还在 doing** 的同会话卡片（最新在前），
  再回退原来的 auto 卡查找；避免同一个 `childId` 同时挂在旧 done 卡和新 doing 卡时，新结论覆盖旧卡。

v0.5.7 起快照另带运行时视图 `runningSessions`（此刻 running 的会话 id，含 running 的 worker；§3.2 / §5.2），
它**不落盘**、也不写进任务对象——只是给卡片「执行中」动画用的瞬时值。

**任务字段 `needsUser` / `question` / `questionOptions` / `askedAt` / `askedBy` / `lastAnswer` / `answeredAt`（v0.2.2，§1.9）**：
`needsUser` 只认 `true`（其它 → `false`）；`question` trim 截 500；`questionOptions` 过滤非字符串 /
空串并逐个截 80，最多保留 4 个（去重）；`askedAt` / `answeredAt` / `askedBy` 非字符串 → `null`；
`lastAnswer` trim 截 1000。**`needsUser=true` 但 `question` 为空**：写入端（`add-task` /
`update-task` / `taskboard_update`）抛 `bad-request`（不写盘）；
读盘端（`normalizeTask`）保守降级为 `needsUser=false` 并清空问题字段（不丢整条任务）。
**`status='archived'` 的旧数据**在读盘时也降级为 `needsUser=false`（归档是终态，§1.9）。
`needsUser:false` 清空 `question` / `questionOptions` / `askedAt` / `askedBy`，**保留**
`lastAnswer` / `answeredAt`；`lastAnswer` / `answeredAt` 只由 `answer-task` 写。
`askedAt` / `askedBy` 由宿主 / 工具设置：`taskboard_update` 工具固定取 `exec.agent.session.id`，
`add-task` / `update-task` 也接受可选的 `askedBy`（本机 loopback RPC；UI 不传），但它**只在同一次
调用里同时设置 `question` / `needsUser:true` 时生效**，单独传会被忽略（`applyTaskUpdate` 只在
needsTouched 分支读它）；正常由 `taskboard_update` 工具自动填当前组长会话。
`update-task` 在**未 flag** 的任务上单独传 `questionOptions`（既没有 `question` 也没有
`needsUser:true`）→ `bad-request`，不静默丢选项（已 flagged 的任务只补选项是合法更新）；
**重设 `question` 但没带 `questionOptions` → 清空旧选项**（旧按钮与新闻题无关）；显式传
`questionOptions` 才更新/保留。任务进入 `archived` 时清问题四字段（保留 `lastAnswer` /
`answeredAt`），且**归档优先**：`{status:'archived', needsUser:true}` 即使漏 `question` 也照样归档，
跳过 needsUser / question / options 校验。
**`status='archived'` 的任务上不能新设提问**（v0.2.3）：不改 `status` 却设置 `needsUser:true` /
`question` → `conflict`，不写盘；`needsUser:false` 仍幂等清字段（§1.9）。
`Snapshot.tasks` 与 `board.json` 都带这些字段；`taskBrief()` 只暴露 `needsUser` / `question` /
`questionOptions`（§4.4），`askedBy` / `lastAnswer` / `answeredAt` 不进模型工具输出。

**归档清理（30 分钟保留期，§1.2）**：`pruneArchivedTasks(state, now, ARCHIVE_RETENTION_MS)` 把归档满 30 分钟的
任务从 `tasks[]` 里**物理删除**并 `commitBoard()`（`revision` +1、`updatedAt` 刷新）；没有过期任务时
**不写盘、不改 revision**。`nextId` 不回退（删掉的 `t-<n>` 不复用）；`archivedAt` / `updatedAt` / `createdAt`
都不可解析的任务保守保留。清理点：tick 在 `pollEnabled` 判断之前（§1.4）+ `apply()` 启动时一次。
清理是 best-effort：纯函数异常 / 写盘失败只 `console.warn`，绝不影响派发与完成回执（§1.2 / §1.4）。

- 原子写：同目录 `board.json.tmp` → `rename`；失败只记 `console.warn`，内存状态不丢。
- 读坏文件：`console.warn` + 从空板开始（坏文件改名 `board.json.corrupt-<ts>` 保留现场）。
- 内存状态是唯一真源；每次变更立即落盘（任务量小，不需要节流）。

### 2.1 附件存储（v0.2.0 新增，粘贴图片）

- **优先复用 DSH 附件服务**：宿主软取 `ctx.attachments`（`@deepseek-ai/dsh-attachment`，Web profile 默认由
  `@deepseek-ai/dsh-attachment-local` 提供），图片经 `attachments.saveImages()` 校验 / 归一化 / 落盘
  （对象在 `$DSH_HOME/attachments/v1/`）。本插件只在 `$DSH_HOME/storages/dsh-taskboard/attachments/index.json`
  记录「随机 id → 附件服务引用（`ImageAttachmentRef`）」。**不 import 任何 `@deepseek-ai/*`**，只走 `ctx.get`。
- **服务不可用时的后退（非 Web profile / 单测）**：自建存储，文件写到
  `$DSH_HOME/storages/dsh-taskboard/attachments/<uuid>.<png|jpg|webp|gif>`；同一 `index.json` 记录
  `backend:'local'` 与文件名。读取按索引里的文件名拼路径，并做 `path.resolve` 前缀校验防穿越。
- **测试 / 多实例隔离**：`DSH_TASKBOARD_PATH` 覆盖 `board.json` 路径时，附件目录 =
  `<board.json 所在目录>/attachments/`（与 board 一起隔离，不污染真实 `$DSH_HOME`；默认路径仍严格在
  `$DSH_HOME/storages/dsh-taskboard/` 下）。
- **id 与引用**：每次上传生成 `crypto.randomUUID()`（v4，不可猜）。note 里的引用格式固定为
  `![image](attachment://<uuid>)`；客户端只存短引用，**绝不**把 base64 / data URL 写进 note——
  note 会随派单消息投给组长 / worker，原始图片数据会撑爆 prompt。
- **校验**（上传时）：仅 `image/png` / `image/jpeg` / `image/webp` / `image/gif`；解码后单张
  **≤ 5 MB**；文件头（PNG / JPEG / GIF / WebP magic bytes）必须与声明 MIME 一致；空图拒绝。
  单条任务 note 里最多 **8** 个不同附件引用（`add-task` / `update-task` RPC 与 `taskboard_add` /
  `taskboard_update` 工具都校验）；客户端一次粘贴最多 **4** 张（超出部分不读取、提示用户分次粘贴）。
  DSH 附件服务可能按部署策略归一化格式（例如带 alpha 的 PNG 转 WebP），`upload-attachment` 的
  `mime` / `size` 以服务返回的 ref 为准，读取时也用这个 MIME 生成 data URL。
- **note / result 的 4000 字符截断口径**（`add-task` / `update-task` RPC、两个工具、以及
  `subagent` 自动建任务都走同一个 `truncateNote()`）：截断**不得切出半截 `attachment://` 引用**——
  截断点落在某个引用内部（`![...](attachment://<uuid>` 没有收尾 `)`）时，退到该引用开头再截，
  宁可少保留最后一个引用，也不留坏链接（详情浮层仍能渲染其余完整引用）。没有图片语法的裸引用
  （只有 `attachment://<uuid>`）同样不切半截：UUID 不完整就整段丢掉，完整 UUID 保留。截断在附件数校验之后
  （校验用调用方传入的原文，计数只会因截断变少，不会放行超限 note）。
- **读取**（`attachment` RPC）只按索引里的随机 UUID 查：id 格式非法 → `bad-request`；格式合法但索引里
  没有 / 文件缺失 → `not-found`；索引损坏 / 读取失败 → `internal`。复用服务时读取**不经过任何用户输入
  拼出的文件路径**，只按本插件索引里的 ref 调 `attachments.readImage()`（等价于「只读本插件上传过的
  附件」）；自建后端还会校验解析后的绝对路径必须位于附件目录内（防御性检查，正常路径不依赖用户输入
  拼文件名）。
- 附件目前**不随任务删除自动回收**（可能被多条任务引用；同一内容在 DSH 存储里也只落一份），暂不提供清理端点。

---

## 3. RPC（沿用 dsh-ollama-statistical 已实测的 0.2.x 信封）

```
POST /taskboard/<endpoint>
Content-Type: application/json
{ "type": "client-request", "rpcId": "<string>", "method": "<endpoint>", "payload": { ... } }

200 → { "type": "server-response", "rpcId": "<string>",
        "result": { "ok": true, "value": ... } }
      或 result: { "ok": false, "error": { "code": "...", "message": "...", "details": {} } }
```

- `error.details` 必须是对象（客户端解析器要求）。
- 非 POST → **405**、`Content-Type` 不含 `application/json` → **415**（都是纯文本）；非 loopback Host → **403**；
  非法信封 / 路径端点与信封 `method` 不一致 → 200 + `bad-request`。
- 客户端调用：`connection.rpc.call('/taskboard', endpoint, payload)`。

### 3.1 端点表

| endpoint | payload | value | 说明 |
| --- | --- | --- | --- |
| `snapshot` | `{}` | `Snapshot` | 全量看板 + 运行时状态，client 每 2s 轮一次 |
| `add-task` | `{title, note?, sessionId?, cwd?, needsUser?, question?, questionOptions?, askedBy?}` | `{task}` | 新建到 `todo`，`source='user'`；右栏传 `sessionId`（宿主解析 cwd），平台看板传 `cwd`（用户选的工作区）。v0.2.2 起也接受可选的 `needsUser` / `question` / `questionOptions`（宿主 / 测试建「待你处理」任务用；UI 新建行不传），`askedBy` 可显式指定提问会话（仅与 `needsUser:true` / `question` 同传时生效） |
| `update-task` | `{id, status?, title?, note?, result?, assignee?, lastError?, needsUser?, question?, questionOptions?, askedBy?}` | `{task}` | 局部更新；非法状态迁移 → `conflict`；`needsUser:true` 缺 `question` → `bad-request`；只传 `questionOptions` 不带 `question` / `needsUser:true` → `bad-request`；重设 `question` 不带 `questionOptions` → 清空旧选项；`askedBy` 仅在同时设置 `question` / `needsUser:true` 时生效；校验全部在写字段之前完成（失败不留部分修改）；`status:'archived'` **优先**：跳过 needsUser / question / options 校验并清问题四字段（§1.9）；任务已归档且本次**没有**同时改 `status` 时设置提问（`needsUser:true` 或带 `question`）→ `conflict`（v0.2.3，§1.9） |
| `answer-task` | `{id, answer}` | `{task, sessionId}` | **v0.2.2**：回答 `needsUser` 问题（§1.9）。`answer` 非空 ≤1000；任务已归档 → `conflict`（「任务已归档，不能再回答」，不投递、不写回答）；目标会话按 `dispatchedSessionId` → `askedBy` → `sessionId` 依次尝试（跳过已归档 / 不在线的候选）；followup + `sessions.flush` 成功后清标记并写 `lastAnswer` / `answeredAt`；全部候选不可用 → `conflict`（错误信息列出尝试过的会话），失败**保留**标记与问题，任务 `lastError` 写原因 |
| `delete-task` | `{id}` | `{deleted:true,id}` | 物理删除（仅限 UI 手动） |
| `dispatch-now` | `{id}` | `{dispatched, sessionId, task}` | 立即投递一次（不等轮询、无视冷却）；路由按当前 `dispatchMode` |
| `set-config` | `{pollEnabled?, pollIntervalMs?, dispatchMode?, archiveRetentionMinutes?, staleCheckMinutes?, longRunningCheckMinutes?, worktreeIsolation?, worktreeIsolationMode?, worktreeMergeMode?}` | `{config}` | 开关 / 间隔 / 派发去处 / 归档保留 / 闲置巡检 / 耗时提醒巡检（v0.12.1，默认 10 分钟）/ Worktree 隔离策略与合入方式（v0.12.0） |
| `archive-done` | `{}` | `{archived:n}` | 一键把全部 `done` 归档 |
| `bind-main-session` | `{sessionId}` | `{main: MainSessionRef}` | **v0.2.0**：把会话绑定为主会话（完成回执收件人），持久化 `config.mainSessionId` / `mainSessionTitle` |
| `clear-main-session` | `{}` | `{ok:true}` | **v0.2.0**：解除主会话绑定（幂等，未绑定也成功） |
| `set-workspace-filter` | `{path}` | `{workspaceFilter, changed, saved}` | **v0.2.3**：记住平台看板「工作区」过滤选择（§5.1.1 第 3 条）。`path` = 工作区路径，`''` = 全部工作区；归一化见 §2（坏值 → `''`，不报错）。写前 `reloadBoardIfStale` 对齐盘上状态、只改 `config.workspaceFilter` 一个字段（**合并写**保留任务 / 组长映射 / 主会话绑定）；值未变且上次已落盘 → 不写盘（`changed:false, saved:true`）；写盘失败只 `console.warn`，仍返回成功（`saved:false`，UI 不受影响）；**写失败后同值重试仍会重试写盘**（`changed:false` + 真实 `saved`，见 §3.3） |
| `set-workspace-draft` | `{path}` | `{workspaceDraft, changed, saved}` | **v0.2.3**：记住平台看板**新建行**「任务所属工作区」选择（§5.1.1 第 2 条）。`path` = 工作区路径，`''` = 未选择；归一化与写入语义与 `set-workspace-filter` 完全一致（坏值 → `''`、合并写到 `config.workspaceDraft`、值未变不写盘、写失败 `saved:false`、写失败后同值重试仍会重试写盘），但只动 `workspaceDraft` 一个字段——与 `workspaceFilter` **互不影响** |
| `ensure-workspace-lead` | `{cwd}` | `{lead: LeadRef}` | **v0.2.0**：确保 `cwd` 所属工作区有可用常驻组长（复用 → 唤醒 → 必要时创建并修复映射） |
| `session-info` | `{sessionId}` | `{sessionId, cwd}` | 给 client 兜底：冷会话（历史会话）不在 `agents[]` 里时也能拿到工作区，用于提示文案 |
| `upload-attachment` | `{dataUrl, name?}` | `{id, ref, mime, size, name?}` | **v0.2.0**：粘贴图片上传。`dataUrl` = `data:image/<png\|jpeg\|webp\|gif>;base64,…`（解码后 ≤5 MB）；返回随机 id 与短引用 `attachment://<uuid>`（note 只存这个引用，§2.1） |
| `attachment` | `{id}` | `{id, mime, size, dataUrl}` | **v0.2.0**：按随机 UUID 读取本插件附件，返回可直接给 `<img src>` 的 data URL；错误分支见 §3.3 |
| `install-preset` | `{}` | `PresetStatus + {action:'none'}` | **兼容端点**：0.2.2 起模式随 bundle patch 声明，这里只强制刷新 registry 状态 |
| `dispatch-worker` | `{title, prompt, cwd, note?, isolateWorktree?, autoMerge?, parentTaskId?, dependsOn?}` | `{task, taskId, workerSessionId, worktreePath, worktreeBranch, autoMerge}` | **v0.6.0（直连 Worker，绕过 DSH 组长）**：建 `doing` 自动卡（`autoDispatch='direct-worker'`），按需创建隔离 Git Worktree 并软链 `node_modules`/`.venv`，直接用 `sessionController.create({cwd, agentPreset:'taskboard-worker'})` 启动纯执行 Worker；Worker 结束由 `session/event` + `agent/status` 自动收敛写回 `result`、默认自动三路合入（`autoMerge !== false`）并置 `done` |
| `followup-worker` | `{id, message}` | `{task, taskId, workerSessionId}` | **v0.6.0**：往已有直连任务关联的 `workerSessionId` 追发返工或补充指令（复用原对话上下文与原 Worktree），任务置回 `doing` + `workerRunState='running'` |
| `wait-tasks` | `{ids, mode?, timeoutMs?}` | `{done, timedOut, mode, tasks}` | **v0.6.0**：服务端事件驱动长等待（`mode='all'|'any'`，默认 `'all'`；`timeoutMs` 范围 `1000..600000`，默认 `300000`），避免外部大脑反复空轮询 |
| `merge-worktree` | `{id, cleanup?, discardOnly?}` | `MergeWorktreeResult` | **v0.6.0**：经 RPC 显式调用 `mergeAndCleanupTaskWorktree` 做逐文件三路合入或丢弃清理 |
| `mcp` | Streamable HTTP JSON-RPC 2.0（非标准 RPC 信封） | JSON-RPC 2.0 响应 | **v0.6.0 / v0.7.0 / v0.8.1 / v0.10.0 / v0.13.4**：内置 MCP Server 端点（`POST /taskboard/mcp`，仅限 loopback），暴露 `dispatch_worker` / `wait_tasks` / `get_task` / `list_tasks` / `followup_worker` / `merge_worktree` / `update_task` / `delete_task` / `switch_worker_model` / `stop_worker` / `list_sops` / `get_sop` / `save_sop` / `delete_sop` / `list_schedules` / `save_schedule` / `delete_schedule` / `run_schedule` 18 个工具；同时附带零依赖 stdio 桥接脚本 `bin/mcp-stdio.mjs` |
| `list-models` | `{}` | `{groups: ModelGroup[], current: WorkerModel\|null}` | **v0.7.0 / v0.7.1**：读取 `ctx.llm.listProviders()` / `listModels()` / `resolveModelInfo()` 返回当前 DSH 可用模型目录（按 provider 分组，含各模型可选思考强度 `reasoning.efforts` / `defaultEffort`）以及看板当前配置的 `config.workerModel` |
| `switch-worker-model` | `{provider?, model?, reasoningEffort?, clear?, taskId?, interruptRunning?}` | `{workerModel, applied, interrupted, totalLive, errors}` | **v0.7.0**：设置/清除看板全局 `config.workerModel`，并立即同步到所有在跑 Worker（含组长派出的 `subagent` 与直连 Worker）；正常在跑的 Worker 下一步请求自动切过去，正在 `llm/retry` 重试卡死的 Worker（或传入 `interruptRunning:true` 时全部在跑 Worker）自动 `cancel({keepInbox:true}) + followup` 原地无缝续跑 |
| `add-schedule` | `{title, steps?, verify?, onVerifyFail?, note?, cwd?, sessionId?, kind?, intervalMinutes?, dailyTime?, executionMode?, enabled?, skipIfActive?}` | `{schedule}` | **v0.8.0 / v0.8.1**：新建定时 SOP 任务（支持结构化 `steps` 执行流程 + `verify` 独立验证标准 + `onVerifyFail` 验证失败策略 `'needs-user'\|'retry-once'\|'record-error'`，并兼容自由文本 `note`；支持 `interval` 每隔 N 分钟 / `daily` 每天固定 `HH:MM`、`lead` 组长派单 / `direct-worker` 直连纯 Worker、以及 `skipIfActive` 防堆积开关） |
| `update-schedule` | `{id, patch \| ...fields}` | `{schedule}` | **v0.8.0 / v0.8.1**：修改定时 SOP 的标题、执行流程（`steps`）、独立验证标准（`verify`）、失败策略（`onVerifyFail`）、补充备注（`note`）、周期、启用/暂停状态、防堆积开关或执行方式，自动重算 `nextRunAt` |
| `delete-schedule` | `{id}` | `{deleted}` | **v0.8.0**：删除指定定时 SOP（不影响已经生成的历史任务卡） |
| `run-schedule` | `{id}` | `{schedule, task, skipped?, reason?}` | **v0.8.0**：无视下次触发时间与暂停状态，立即按该 SOP 触发一次建卡/直连执行，并刷新 `lastRunAt` / `nextRunAt` / `runCount` |
| `check-stale-cards` | `{cwd?}` | `{checked, idle, nudged, leadsNotified, taskIds, skippedBusyLeads}` | **v0.8.2**：立即巡检当前所有处于 `doing` 状态但没有在跑 worker / 在跑子卡 / 等待用户回复（`needsUser`）的闲置卡片，汇总提醒对应工作区组长核查实际进展并更新卡片状态 |
| `add-sop` | `{title, when?, steps?, verify?, onVerifyFail?, cwd?, sessionId?, global?, enabled?}` | `{sop}` | **v0.10.0**：在独立 SOP 流程库新建一条标准作业流程（`sop-N`）；`global:true` 或空 `cwd` 表示全局通用 SOP，否则绑定所属工作区 |
| `update-sop` | `{id, patch \| ...fields}` | `{sop}` | **v0.10.0**：修改 SOP 流程的名称、适用场景（`when`）、执行步骤（`steps`）、独立验证标准（`verify`）、验证失败策略（`onVerifyFail`）、作用域或启停状态 |
| `delete-sop` | `{id}` | `{deleted}` | **v0.10.0**：删除指定 SOP（已引用该 `sopId` 的定时任务不受破坏，可继续按自身备注运行或重新关联） |
| `stop-worker` | `{id}` | `{task, stopped, workerSessionId}` | **v0.10.0**：安全中止指定「进行中」任务当前在跑或重试卡死的 Worker（调 `agent.cancel({kind:'user'})`，清重试状态，将 `workerRunState` 收敛为 `'failed'` 并写 `lastError` 留痕，保留现有文件改动与 Worktree） |

### 3.1.1 主会话 / 工作区组长端点（v0.2.0）

两种返回结构：

```ts
MainSessionRef = { sessionId: string, title: string, live: boolean, busy: boolean, archived: boolean }
LeadRef        = { key: string, cwd: string, sessionId: string, title: string, live: boolean, busy: boolean, archived: boolean }
```

- `live` = `agents.get(sessionId)` 能拿到 live Agent；`busy` = `live && agent.status === 'running'`。
- `archived` = 该会话在 `workspaceRegistry.archivedSessionIds` 中（v0.2.0 归档兜底）：归档门会拒绝它跑
  模型步进，因此**归档的组长不可调度、归档的主会话收不到回执**（§1.5 第 10 条 / §1.6）。
- `title` = live Agent 的会话标题（`session.header.title`，截 200）；取不到时用持久化映射里的 title
  （主会话用 `config.mainSessionTitle`，组长用 `config.workspaceLeads[key].title`）；仍为空则 `''`。

**`bind-main-session {sessionId}`**

1. `sessionId` 必须是非空字符串，否则 `bad-request`；不要求该会话当前在线（历史会话也能先绑）。
2. 写 `config.mainSessionId=sessionId`；`config.mainSessionTitle` 尽力取 live Agent 标题（取不到保留原值 / 空串）。
3. 已有绑定直接被覆盖（换绑）；返回 `{main: MainSessionRef}`。

**`clear-main-session {}`**

1. `config.mainSessionId=null`、`config.mainSessionTitle=''`；幂等，未绑定也返回成功。
2. 返回 `{ok:true}`。

**`ensure-workspace-lead {cwd}`**

1. `cwd` 必须是非空字符串，否则 `bad-request`；按 §1.5 第 3 步算 key。
2. 已有映射且能拿到 live Agent → 直接用（顺手修复映射里为空的 `title` / `cwd`）；返回 `LeadRef`。
3. 已有映射但无 live Agent → 尝试 `sessionController.resolveAgent(sessionId)` 唤醒；成功则用。
4. 唤醒失败或没有映射 → `sessionController.create({workspaceId?, agentPreset:'taskboard-dispatch'})`：
   按 cwd 所属工作区创建；**该次 create 抛错时退回按 `{cwd}` create**，解析不到 workspaceId 时直接
   按 `{cwd}` create。成功后写映射（`createdAt=iso(now)`）并 commit——取不到 live Agent 时
   `title` 写 `''`，映射照样落盘。
5. `sessionController` 不可用、两次 `create` 都失败或拿不到 sessionId → `internal`
   （消息「无法创建工作区组长：…」）。
6. 不要求该工作区有任务；这是 UI「创建组长」按钮的修复入口。返回 `{lead: LeadRef}`。

### 3.2 `Snapshot` 形状

```jsonc
{
  "version": 1,
  "revision": 37,
  "updatedAt": "…ISO…",
  "config": {                               // = normalizeConfig(board.config)，含 v0.2.0 新字段
    "pollEnabled": true, "pollIntervalMs": 15000, "maxNotifications": 5,
    "dispatchMode": "workspace-lead",       // workspace-lead | new | creator | auto
    "mainSessionId": "…" | null,            // 主会话（完成回执收件人）；null = 未绑定
    "mainSessionTitle": "",
    "workspaceLeads": {                     // 工作区 key → 常驻组长映射（≤32 条）
      "<key>": { "sessionId": "…", "title": "…", "cwd": "C:\\work\\demo", "createdAt": "…ISO…" }
    },
    "workspaceFilter": "",                  // v0.2.3：看板「工作区」过滤选择（"" = 全部工作区）
    "workspaceDraft": "",                   // v0.2.3：新建行「任务所属工作区」选择（"" = 未选择）
    "workerModel": null                     // v0.7.0：全局 Worker 模型（null = 跟随组长/默认；或 {provider, model, reasoningEffort?}）
  },
  "tasks": [ Task… ],                       // 全部状态，client 自己分组
  "sops": [ Sop… ],                         // v0.10.0：独立 SOP 流程库（持久化于 board.json）
  "schedules": [ Schedule… ],               // v0.8.0 / v0.10.0：定时触发器列表（可关联 sopId 或自定义任务内容）
  "poll": {
    "running": true,                        // 定时器是否在跑
    "lastRunAt": "…ISO…" | null,
    "lastDispatchAt": "…ISO…" | null,
    "lastDispatchTaskId": "t-3" | null,      // 最近一次成功投递的任务 id（「组长对话」兜底归属判断）
    "lastDispatchSessionId": "…" | null,     // 会话 id（展示用尾 8 位）
    "lastDispatchSessionTitle": "…" | null,  // 会话标题（有则优先展示）
    "lastSkipReason": "no-live-agent" | "agent-busy" | "creator-busy" | "creator-cold" |
                      "workspace-busy" | "workspace-offline" | "agent-offline" | "no-agents-service" |
                      "followup-failed" | "lead-busy" | "lead-unavailable" | "lead-no-workspace" |
                      "poll-disabled" | null   // 完整映射见 §1.5 / §1.7
  },
  "workspaces": [                           // 工作区注册表（平台看板的新建下拉/过滤用）
    { "id": "…", "path": "C:\\work\\demo", "title": "demo", "status": "ok" }
  ],
  "agents": [                               // 在线会话快照（client 用它显示「当前工作区」提示；不提供会话选择器）
    { "sessionId": "…", "status": "idle"|"running", "cwd": "…"|null, "title": "…"|null,
      "preset": "taskboard-dispatch"|"standard"|…|null, "root": true }
  ],
  "runningSessions": ["…"],                 // v0.5.7：此刻真正在跑的会话 id（根会话 + 任务的 worker 会话；纯运行时视图，不落盘）
  "retryingSessions": {                     // v0.7.0：此刻处于 llm/retry 重试退避的会话运行时视图（sessionId → {retry, maxRetries, provider, message, updatedAt}，不落盘）
    "<sessionId>": { "retry": 3, "maxRetries": null, "provider": "…", "message": "…", "updatedAt": "…ISO…" }
  },
  "sessionModels": {                        // v0.10.0：任务关联在跑/在线会话当前生效模型运行时视图（sessionId → {provider, model, reasoningEffort?}，不落盘）
    "<sessionId>": { "provider": "…", "model": "…", "reasoningEffort": "…" }
  },
  "leads": {                                // v0.2.0：组长 / 主会话运行时视图（client 组长条用）
    "main": { "sessionId": "…", "title": "…", "live": true, "busy": false, "archived": false },  // 未绑定 = null
    "workspaces": [                         // 按 config.workspaceLeads 的对象键顺序
      { "key": "<key>", "label": "demo", "cwd": "C:\\work\\demo",
        "sessionId": "…", "title": "…", "live": true, "busy": false, "archived": false }
    ]
  },
  "preset": {
    "installed": true,                       // agentPresets.list() 里 taskboard-dispatch 存在且无 broken
    "version": "0.1.0",
    "path": "bundle:presets/taskboard.patch.yml",
    "restartRequired": false,                // bundle 声明的模式随启动加载，无「装完要重启」语义
    "broken": "",                            // 挂载失败诊断（非空 = 该模式不可用）
    "presets": [ { "id": "taskboard-dispatch", "name": "任务看板 · 工作区组长（自动）", "description": "…", "broken": "" },
                 { "id": "taskboard-worker", "name": "任务看板 · 执行者（自动派发）", "description": "…", "broken": "" } ],
    "reason": ""                             // 读不到 registry 时的原因
  },
  "leadAuto": {                              // v0.2.0：组长派活 / 建卡的运行时视图（不落盘，§1.8）
    "enabled": true,                         // registerLeadAutoHooks 的**两条观察挂钩**（tools/result + subagent/end）是否注册成功；
                                             // tools/pre-execute 闸门由 registerLeadDispatchGate 独立注册，不参与这个字段
    "created": 1,                            // 本次运行闸门新建的卡片数（0.2.4 起建卡在派发前）
    "deduped": 0,                            // 闸门认领已有卡片的次数（显式 taskId / 组长置 doing 的意图 / 同参数预建卡片）
    "completed": 1,                          // worker 结束把自动任务真正 doing→done 的次数（不重复计数）
    "skipped": 3,                            // handler 走到但没有动作的次数（非组长 / 找不到带 autoDispatch 标记的任务 / 状态不适用 / 无变化）；非派发结果在监听器入口就返回，不计数
    "aborted": 0,                            // 0.2.4：闸门拒绝派发 + 降级预建卡片的次数（建卡写盘失败 / 派发未启动 / 无法确认启动）
    "lastError": "",                         // 最近一次**挂钩自身**的异常（建卡 / 回写失败）；worker 的 stopReason 只写任务 lastError，成功回写也不清空这里
    "lastErrorAt": null,                     // 「…ISO…」| null
    "lastTaskId": "t-7" | null,              // 最近一次自动建 / 回写的任务
    "lastWorkerSessionId": "…" | null,       // 最近一次自动建任务对应的 worker 会话 id
    "updatedAt": "…ISO…"
  },
  "boardPath": "C:\\Users\\…\\.dsh\\storages\\dsh-taskboard\\board.json",
  "mcp": {                                   // v0.6.1：运行时自动识别的 MCP 接入元信息（看板「设置」一键复制用）
    "endpointPath": "/taskboard/mcp",
    "port": 3000,                            // Host 从真实 HTTP 请求 `req.socket.localPort` 捕获到的监听端口（未捕获时为 null）
    "url": "http://127.0.0.1:3000/taskboard/mcp",
    "stdioBinPath": "C:/Users/…/bin/mcp-stdio.mjs"
  },
  "pluginVersion": "0.6.1",                 // 宿主从自身 package.json 读到的版本（Client 页脚展示）
  "now": "…ISO…"
}
```

`agents[].title`：会话头里的标题（未命名时为空串）。
`agents[].preset`：**`ctx.get('agentPresets').presetForSession(agent.session)`**（Session 的 agentPreset 投影，
反映创建后切换过的模式；`session.header.agentPreset` 只是创建时的值，实测新建派单模式会话后仍是 `standard`，不能用作判据）。
宿主用它决定「优先派给哪个空闲会话」，client 不再展示会话选择器。
`runningSessions`（v0.5.7）= 此刻 status 为 `running` 的会话 id 去重列表，来源两处：
① `agents.roots()` 里 running 的根会话；② 所有任务里 `workerSessionId` 非空、且
`agents.get(workerSessionId).status === 'running'` 的 worker 会话（worker 是子 Agent，**不在**
`agents[]` 里，只能按 id 查）。worker idle / 查不到 / 任务没 `workerSessionId` 时都不进列表；
没装 agents 服务时是 `[]`。它**只**是快照顶层的运行时视图：不写进任务对象、不落盘、不改状态机，
Client 用它给卡片渲染「执行中」动画（§5.2）。旧 Host 没有该字段时 Client 按空集处理。

`Snapshot.config` 是 `normalizeConfig()` 的结果（含全部 config 字段）；`Snapshot.tasks` 是完整任务对象
（含 `reportedAt`、`dispatchedSessionId`、v0.2.9 的 `workerSessionId` / `workerRunState` 等 UI 字段），
与工具输出的 `taskBrief` 不同。
`leads.main` 为 `null` ⇔ `config.mainSessionId` 为空；`main` / `workspaces[]` 的 `title` / `live` / `busy`
定义见 §3.1.1。`leads.workspaces` 来自 `config.workspaceLeads`，按对象键顺序；`label` = 工作区注册表里
该工作区 id/path 的 `title`，取不到时用 cwd 尾段（`baseName`），best-effort 可为 `''`。
`leads` 是**运行时视图**，`revision` 不变时也会变（组长启停 / 忙闲）——Client 不能只用 `revision`
判断是否更新组长条。
`pluginVersion` = 宿主读自身 `package.json` 的 `version`（Client 页脚展示）；`poll.lastDispatchTaskId` =
最近一次成功投递的任务 id，供 Client 在任务缺 `dispatchedSessionId` 时判断
`poll.lastDispatchSessionId` 兜底是否属于该任务（§5.2）。
`leadAuto` = §1.8「组长派活 → 强制建卡」的**运行时计数与最近错误**，纯观测字段：不落盘、不影响任务
状态机、Client 可选择展示或不展示（缺字段时 Client 不应报错）。`Snapshot.tasks` 里的任务对象额外带
持久化的 `autoDispatch` 标记（`'lead-dispatch' | null`，§2），它是 `subagent/end` 能否自动收尾的唯一判据；
该标记不进 `taskBrief()`（§4.4）。v0.2.9 起任务对象还带宿主独占的 `workerSessionId` / `workerRunState`
（§2），Client 的「对话」跳转优先用它；两者同样不进 `taskBrief()`。

### 3.3 错误码

| code | 场景 |
| --- | --- |
| `bad-request` | 信封/端点/字段不合法（title 空、status 不在枚举、id 不存在时的格式错） |
| `not-found` | `id` 不存在 |
| `conflict` | 状态迁移非法 / 标题重复 / 并发 revision 冲突 / 在归档任务上提问（§1.9） |
| `internal` | 读写盘、未知异常 |

v0.2.0 新增端点的错误分支：

- `bind-main-session`：`sessionId` 缺失 / 非字符串 / 空串 → `bad-request`。
- `clear-main-session`：无错误分支（幂等）。
- `ensure-workspace-lead`：`cwd` 缺失 / 非字符串 / 空串 → `bad-request`；创建组长优先按 cwd 所属
  `workspaceId` 调 `sessionController.create`，**这次 create 抛错时退回按 `{cwd}` create**；
  `sessionController` 不可用、两次 create 都失败或拿不到 sessionId → `internal`。
- `upload-attachment`（§2.1）：`dataUrl` 缺失 / 非字符串 / 不是标准 `data:image/...;base64,` 形式 →
  `bad-request`；MIME 不在四个白名单 → `bad-request`；解码后空图 / >5 MB / 文件头与声明 MIME 不符 →
  `bad-request`；DSH 附件服务以稳定图片准入错误码拒绝（`isImageAdmissionError`）→ `bad-request`；
  附件服务 / 索引写盘失败 → `internal`。请求体上限单独放宽到约 7 MB（base64 膨胀 + data URL 前缀），
  其它端点仍是 512 KB。
- `attachment`：`id` 缺失 / 非字符串 / 不是 UUID → `bad-request`；UUID 不在索引 / 文件缺失 → `not-found`；
  索引损坏 / 读取失败 → `internal`。
- `add-task` / `update-task`：note 中不同 `attachment://<uuid>` 引用超过 8 个 → `bad-request`（§2.1）。
- `add-task` / `update-task` / `taskboard_update` 的 `needsUser:true` 缺 `question`（或 `question`
  非法 / 空串）→ `bad-request`，不写盘（§1.9 / §2）。`update-task` / `taskboard_update` 在**未 flag**
  的任务上只给 `questionOptions`、既不 `flag` 也不带 `question` → `bad-request`（已 flagged 的任务
  只补选项合法；不静默丢选项）；`update-task` 抛错前已完成全部校验，不会留下部分字段修改。
- `answer-task`（v0.2.2，§1.9）：`answer` 缺失 / 非字符串 / trim 后为空 / 超过 1000 字符 →
  `bad-request`；`id` 不存在 → `not-found`；任务没有 `needsUser` 标记 → `conflict`；
  候选会话（`dispatchedSessionId` → `askedBy` → `sessionId`，去重）全部不可用
  （都已归档 / `agents.get` 与 `sessionController.resolveAgent` 都拿不到 live Agent / 三个字段都为空）
  → `conflict`，错误信息列出尝试过的会话；followup / `sessions.flush` 抛错 → `internal`。
  **候选不可用与投递失败这两种情况都保留标记**、把原因写进任务 `lastError`（用户可以重试）。
- `update-task` / `taskboard_update`（v0.2.3，§1.9）：目标任务 `status='archived'` 且 patch
  **没有**同时改 `status`，却试图设置提问（`needsUser:true` 或带 `question`）→ `conflict`（「任务已归档，
  不能在归档任务上提问；请新建一条任务或先重开该任务」），校验先于任何字段写入、不写盘；
  `needsUser:false`（取消提问）在归档任务上仍幂等成功；`{status:'archived', …}` 归档优先分支不受影响。
- `dispatch-now` 指向 `needsUser === true` 的任务 → `conflict`（等用户回答；回答后自动恢复派发）。
- `set-workspace-filter`（v0.2.3，§3.1）：**无错误分支**——`path` 非字符串 / 全空白 / 超长一律
  归一化为 `''`（全部工作区）并返回成功；写盘失败也只 `console.warn`（`saved:false`），
  RPC 仍是成功响应（UI 偏好是 best-effort，不该弹错误条）。
- `set-workspace-draft`（**v0.2.3**，§3.1）：**无错误分支**——与 `set-workspace-filter` 同口径：
  `path` 非字符串 / 全空白 / 超长一律归一化为 `''`（未选择）并返回成功；写盘失败只 `console.warn`
  （`saved:false`），RPC 仍是成功响应。
- **`set-workspace-filter` / `set-workspace-draft` 的 `{changed, saved}` 最终语义**（**v0.2.3**，
  t-67 加固；两个端点完全一致）：
  - `changed` = **本次调用是否改变了内存里的 `config[field]`**。值未变 → `false`（同值重试重写盘时也是
    `false`，因为它描述的是值、不是这次有没有碰盘）。
  - `saved` = **本次调用结束时该偏好是否已落盘**：本次写盘成功 → `true`；值未变且上次写盘成功
    （本次无需写盘）→ `true`；写盘失败 → `false`。
  - **`saved:false` 会被记住**（Host 进程内存级，`WeakMap<state, Set<field>>`，**不写进 `board.json`**）：
    写盘失败后内存里已经是新值，同值再调**不会**因为「内存值没变」而谎报 `{changed:false, saved:true}`，
    而是**再试一次写盘**并返回真实的 `saved`——仍失败 → 仍 `saved:false`；盘恢复可写 → 落盘并
    `saved:true`（此时 `changed:false`）。写成功即清除标记，之后同值调用回到「无需写盘、不 bump
    revision」的幂等路径（值未变且已落盘时**不**调用 `commitBoard`，`revision` 不变）。注意别把
    「不 bump」推广到失败路径：`revision` 随**每次 `commitBoard`** +1，而 `commitBoard` 是**先** +1
    **再**尝试写盘——写盘失败那次也已经 +1（只是没落盘，§2）。因此上面「同值重试 → 仍失败」的路径
    每调一次 `revision` 就再 +1 一次，只有幂等路径才完全不 bump。
  - 自愈路径：`reloadBoardIfStale` 若替换了 `rt.state`，旧 state 上的标记随 `WeakMap` 自然失效，
    新 state 的 `config[field]` 回到盘上旧值，下一次调用走正常「值不同 → 写盘」分支；不需要人工清理。
    其它路径成功整份写盘（如 `add-task`）后标记会保守保留：最多多一次冗余重写，不丢数据、不误报
    `saved:true`。
  - 缺省字段（`board.json` 里没有该键）经 `normalizeConfig` 归一化后等于请求值（`''`）时按「已落盘」
    处理——盘上的**有效值**与请求值一致，不需要写。
- 工具 `taskboard_add` 的 `workspace` 解析失败是**工具调用错误**（不是 RPC 错误码），错误文本 `未知工作区：<入参>`。

---

## 3.5 视觉层（Apple 风格皮肤）

- 样式集中在 `lib/client.js` 的 `CSS` 数组里，最后一段是覆盖式「皮肤」：基础规则在上，皮肤规则在下（同优先级后者胜），只改观感、不改结构。
- 皮肤令牌挂在 **`body`** 上而不是 `:root`：宿主的 `--dsw-alias-*` 定义在 body 作用域，`:root` 取不到（`var()` 会静默失效，背景变透明）。
- 画布色用 `color-mix(in srgb, var(--dsw-alias-bg-base) 94%, #000)` 派生：浅色下是浅灰、深色下是更深的灰；白卡片在两种模式下都比画布亮，深色模式自动跟随。
- 主区看板用 `@media` 做列数降级（≤1180px 两列、≤620px 一列）；右栏看板用面板宽度测量（`data-layout`）。

## 4. Host 行为细节

### 4.1 服务注入

```js
export const inject = ['timer']   // 唯一硬依赖：轮询定时器
// webServer 是 Web profile 才有的服务 → ctx.inject(['webServer'], cb) 等它就绪再注册路由；
// 缺失时插件仍加载（工具与轮询可用），不会整包 PENDING。
// agents / sessions / tools / agentPresets 全部用 ctx.get / ctx.inject 软取。
```

### 4.2 路由

```js
ctx.effect(() => ctx.webServer.register({
  kind: 'prefix',
  path: '/taskboard',
  handler: (req, res) => { handleHttp(rt, req, res).catch(...) },
}), 'taskboard: rpc bridge')
```

### 4.3 轮询器

`ctx.interval(fn, pollIntervalMs)`（用 `ctx.effect` 包住，卸载自动清）。`set-config` 改间隔时
销毁并重建定时器。每次 tick 先读内存状态（不重读盘），异常只 `console.warn`。
`dispatchMode='workspace-lead'` 的路由细节见 §1.5；完成回执的 flush 时机见 §1.6。

**卡住自动卡提醒（v0.5.2）**：tick 的 `reconcileOrphanedDoingTasks` 巡检在原有「失联 running 卡」之外，
还识别「worker 已经结束、卡片却还停在 `doing`」的自动卡（`doing` + `autoDispatch='lead-dispatch'` +
`workerRunState ∈ {'ended','failed'}` + 超过 `ORPHAN_GRACE_MS` 未更新，例如 `aborted` 中断、
隔离工作树合入冲突、兜底认领失败）：**绝不自动改状态**（收尾与合入必须由组长判断），只在所属组长会话
在线且 `idle` 时发一条**一次性**「卡住提醒」（卡 id / 卡在哪一步 / `lastError` 摘要 / 提示
`taskboard_update` 置 done 或先 `taskboard_merge_worktree` 处理合入）。用 rt 上的内存 Set
（键 = 任务 id + `updatedAt`，不落盘）去重防刷屏；组长忙 / 离线时不发、也不标记已提醒，下次 idle 仍会提醒。

### 4.4 工具（模型侧，全局注册）

全部用 `ctx.tools.register({ name, description, parameters, output: { schema, render }, execute })`
直接注册（**不用** `defineTool`，避免 import `@deepseek-ai/dsh-tools`；`parameters` 用标准 JSON Schema，
`required` 数组放对象层）。注册在 `ctx.get('tools')` 存在时执行，缺失则跳过并告警。

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `taskboard_list` | `{status?, parentTaskId?}` | 返回文本清单（id / 状态 / 父任务 / 依赖 / 标题 / 备注 / assignee / worktreePath / result / 待回答的问题 / 最近异常）+ 结构化 `tasks[]`；v0.2.2 起 `tasks[]` 带 `needsUser` / `question` / `questionOptions`，v0.3.5 起带 `parentTaskId` 并支持按 `parentTaskId` 过滤，v0.4.0 起带 `dependsOn`，v0.5.0 起带 `worktreePath` / `worktreeBranch`，v0.5.2 起带 `lastError`（渲染为「最近异常：…」） |
| `taskboard_add` | `{title, note?, workspace?, parentTaskId?, dependsOn?}` | 新建任务（`source='agent'`，`sessionId=exec.agent.session.id`）；`workspace` v0.2.0 新增，`parentTaskId` v0.3.5 可选关联父任务，`dependsOn` v0.4.0 可选声明前置依赖 |
| `taskboard_update` | `{id, status?, result?, assignee?, note?, lastError?, needsUser?, question?, questionOptions?, dependsOn?}` | 更新任务（模型工具执行前均调 `reloadBoardIfStale` 对齐磁盘状态）；`status` 非法迁移返回错误文本；`lastError` 供组长记录故障或阻塞原因（派发失败 / 缺工作目录 / worker 异常；不写向用户的提问）；**`assignee` 语义（v0.2.9）**：写子 Agent 的 label / 名字（自由文本）即可，**不要写会话 id**——会话 id 由宿主记在 `workerSessionId`（宿主独占、模型不可写、不进 `taskBrief`，§2）；v0.2.2 起 `needsUser:true` + `question` 用来「问用户」（§1.9），`needsUser:false` 取消提问，`askedBy` 取 `exec.agent.session.id`；任务已归档且未同时改 `status` 时设置 `needsUser:true` / `question` → 工具报 `conflict`（不写盘，§1.9）；v0.2.4 起**组长**（`taskboard-dispatch`）把轮询投递任务置 `doing` 时，宿主额外记一条一次性「即将派 worker」意图（进程内，不落盘；派发闸门据此复用原卡片，§1.8） |
| `taskboard_merge_worktree` | `{id, cleanup?, discardOnly?}` | 将任务关联的隔离 Git Worktree（`task.worktreePath`）改动**逐文件三方合并**进主工作区，成功后清理 Worktree 目录与临时分支 `taskboard/<id>`。先卸载所有依赖 Junction 软链，把 Worktree 内未提交文件快照提交至临时分支，且**快照后 `git status --porcelain --untracked-files=all` 必须为空**（软链没卸干净 / 快照后仍脏 → 放弃合入、保留工作树、返回 `conflict:true`）。**v0.5.11（误删事故根因：v0.5.2 的 `git diff` + 按文件 `git apply` 区分不了「用户未提交 WIP / 前序切片改动 / 工作树快照遗漏」，删除动作直接落到主工作区未提交文件上）**：合入改为**逐文件三方合并** —— base = `merge-base(主仓 HEAD, 工作树 HEAD)`（失败回退 `task.worktreeBaseCommit`），ours = **主工作区当前工作树文件内容**，theirs = 工作树快照 HEAD，改动清单 = `git diff --name-status -z --no-renames <base>..<theirs>`（含 A/M/D/T）；预检阶段算好全部动作，任一冲突 → 整次放弃、主工作区零写入：主工作区内容已与 theirs 逐字节相同 → alreadyApplied 跳过（摘要「N 个文件已在主工作区存在」）；worker 侧新增遇到主工作区同路径已有文件（内容不同）→ 冲突、绝不覆盖；worker 侧删除只在「主仓 HEAD 有该文件且主工作区仍逐字节等于 HEAD」时执行，主工作区有改动或是未跟踪文件 → 冲突、永不删除；双方都改 → `git merge-file -p` 文本三方合并（二进制 / `T` 类型变化 / merge-file 报错 → 冲突）；依赖软链目录（`task.worktreeLinks` 里的 `node_modules` / `.venv` / `venv`）下的路径一律冲突。只对本次 worker 改动路径定点 `writeFileSync` / `unlinkSync`（Buffer 原样写、best-effort 保留 `100755`），**绝不** `git apply` / `checkout` / `reset --hard` / `stash` / `clean`；删除 / 覆盖前再确认文件仍逐字节等于预检内容（被并发修改 → 放弃本次合入并回滚已写文件）。**v0.5.12（用户反馈：冲突应组长介入而不是整段放弃）**：存在冲突文件时**不整段放弃** —— 无冲突文件先合入（同样走写入前 drift 复核、失败回滚），冲突文件在主工作区保持原样绝不写入，**不做 cleanup、不删工作树、恢复依赖软链**，返回 `{merged:false, conflict:true, cleaned:false, conflictFiles}` + 摘要「已合入 N 个无冲突文件；M 个文件冲突需组长处理：…；冲突文件在主工作区保持原样，隔离工作树保留在 …」；一个文件都没写过时仍沿用旧句式「合入主工作区检测到冲突（主工作区未被修改）」；组长手工处理冲突文件后**重跑本工具**即可完成合入与回收；传 `discardOnly:true` 则不合入改动、直接卸载软链并回收 Worktree 与临时分支 |
| `taskboard_schedule_list` | `{enabledOnly?, allWorkspaces?}` | **v0.8.1**：列出定时 SOP 列表（含 id、名称、周期、执行方式、启停、`steps`、`verify`、`onVerifyFail`、下次执行时间与最近任务）。默认仅返回当前会话所在工作区的 SOP（`allWorkspaces:true` 返回全部）；**拦截 `taskboard-worker` 预设调用**，仅允许组长与主对话使用 |
| `taskboard_schedule_save` | `{id?, title?, steps?, verify?, onVerifyFail?, note?, kind?, intervalMinutes?, dailyTime?, executionMode?, enabled?, skipIfActive?, workspace?}` | **v0.8.1**：创建或按 `id` 修改定时 SOP（省略 `id` 时 `title` 必填，默认绑定当前会话 `cwd` 或按 `workspace` 解析）。拦截 `taskboard-worker` 调用；保存后立即落盘 `board.json` 并同步到看板「定时」页 |
| `taskboard_schedule_delete` | `{id}` | **v0.8.1**：删除指定定时 SOP（不影响已生成的历史任务卡）；拦截 `taskboard-worker` 调用 |
| `taskboard_schedule_run` | `{id}` | **v0.8.1**：立即试跑一次指定定时任务（建卡交组长或直连纯 Worker）；拦截 `taskboard-worker` 调用 |
| `taskboard_sop_list` | `{enabledOnly?, allWorkspaces?}` | **v0.10.0**：列出 SOP 流程库目录（id、名称、适用场景 `when`、作用域与是否含独立验证），供组长按任务类型检索匹配 SOP；拦截 `taskboard-worker` 调用 |
| `taskboard_sop_get` | `{id}` | **v0.10.0**：读取单条 SOP 的完整执行步骤（`steps`）、独立验证标准（`verify`）与验证失败策略（`onVerifyFail`）；组长日常任务命中 SOP 时按需拉取（平时零 Token 开销） |
| `taskboard_sop_save` | `{id?, title?, when?, steps?, verify?, onVerifyFail?, enabled?, workspace?, global?}` | **v0.10.0**：创建或按 `id` 修改 SOP 流程库条目（支持全局通用或指定工作区）；拦截 `taskboard-worker` 调用 |
| `taskboard_sop_delete` | `{id}` | **v0.10.0**：删除指定 SOP 流程库条目；拦截 `taskboard-worker` 调用 |

**`taskboard_add.workspace`（v0.2.0，可选）**：工作区 id / 名称 / 绝对路径，用于主会话往任意工作区派任务。

1. 省略或空串 → 沿用原行为：`cwd` 取调用 Agent 会话的 `header.cwd`（可能为 `null`，由轮询按创建会话兜底）。
2. 绝对路径（`/`、`\`、`X:\` 开头）→ 原样作为 `cwd`，不查注册表。
3. 其它字符串 → `workspaceRegistry.list()` 依次匹配：`id` 精确、`title` 精确（大小写不敏感）、`path` 归一化比较；
   取第一个命中的 `path` 作为 `cwd`。
4. 解析不到 → 抛错 `未知工作区：<入参>`（工具调用失败，不建任务）；`workspaceRegistry` 不可用也按解析不到处理。
5. 解析成功时 `sessionId` 仍记调用会话；任务归属由 `cwd` 决定，`dispatchMode='workspace-lead'` 会投给该工作区的组长。

工具输出统一 `output.schema = { type:'object', … }`，`render` 返回 `[{type:'text', text}]`。
`execute(args, exec)` 中 `exec.agent` 可能为空（非 agent 调用）→ 直接 `throw`。

**硬规则（0.1.3 起）：工具输出是封闭契约，宿主在 `execute()` 之后才校验。**

- dsh tools 管线在 `execute()` **成功返回之后**才校验 canonical output（`validateJsonSchemaValue` →
  `ToolOutputError` / `INVALID_TOOL_OUTPUT`）。`output.schema` 的对象层都是
  `additionalProperties:false`，返回值夹带未声明字段 → 模型侧只看到调用失败，**而 `execute()` 的
  副作用（board.json 写入、状态迁移）已经生效**，表现为「看板变了但工具报错」。
- 因此 `execute()` 的返回值必须逐字段落在 `output.schema` 声明内，工具里不要返回任务完整对象。
- UI 专用字段（`dispatchedSessionId`、`sessionId`、`cwd`、`startedAt` 等）只走 `buildSnapshot()`
  里的完整任务对象（Client 的跳转读的是 snapshot，不读工具输出），**不进 `taskBrief()`**。
- 改工具输出形状的顺序：**先改本文档 / `output.schema` → 再改 `execute()` → 补
  `test/host.test.mjs` 的封闭性回归**（`TASK_LIST_OUTPUT_SCHEMA` / `TASK_ONE_OUTPUT_SCHEMA` /
  `taskBrief` 已 export 供单测）。v0.1.2 的 `dispatchedSessionId` 事故就是跳过了第一步。
- v0.2.0 新增的任务字段 `reportedAt` 是 UI / 回执记账字段：出现在 `board.json`、`Snapshot.tasks`
  与返回完整任务的 UI RPC 响应（`add-task` / `update-task` / `dispatch-now` / `answer-task`
  的 `value.task`），**绝不进 `taskBrief` / 模型工具输出**。
- v0.2.2 起 `taskBrief` 有 10 个已声明键，v0.3.5 新增 `parentTaskId`，v0.4.0 新增 `dependsOn`，v0.5.0 新增
  `worktreePath` / `worktreeBranch`，v0.5.2 新增 `lastError`（共 **15 个已声明键**）：
  id / title / status / parentTaskId / dependsOn / note / assignee / result / updatedAt +
  `needsUser` / `question` / `questionOptions` + `worktreePath` / `worktreeBranch` + `lastError`
  （`parentTaskId`、`worktreePath`、`worktreeBranch`、`lastError` 为空时返回 `''`；flagged 任务、
  隔离工作树路径与最近异常必须在模型工具输出里可见——组长才能确认自己在等什么、是否需要调
  `taskboard_merge_worktree`，以及「worker 结束了但卡片还在 doing」到底为什么；`taskboard_list` 渲染成
  「最近异常：…」，`taskboard_update` 同样多一行「最近异常：…」。`askedBy` / `askedAt` / `lastAnswer` / `answeredAt` / `worktreeBaseCommit` / `worktreeLinks` 仍只出现在
  `board.json` 与 `Snapshot.tasks`，不进工具输出）。

### 4.5 模式状态（预设声明 + 读回）

0.2.2 起 preset **不是目录**：`$DSH_HOME/.agent-presets/` 已没有宿主代码读取。preset 是 bundle
patch 里的一条 `@deepseek-ai/dsh-agent-preset` 声明行（config: `id/name/description/order/plugins`）。
因此本插件不写盘、不复制文件，只在 `presets/taskboard.patch.yml` 里声明两个模式：

| 模式 id | 名称 | 用途 |
| --- | --- | --- |
| `taskboard-dispatch` | 任务看板 · 工作区组长（自动）（工作区组长口径） | **工作区组长**：只处理本工作区任务；只读文件工具 + 派单/审核/看板，无 shell、无写文件 |
| `taskboard-worker` | 任务看板 · 执行者（自动派发） | 子 Agent：完整执行工具集；由组长的 `subagent` 行用 `agentPreset: taskboard-worker` 指定 |

- 子 Agent 的 preset 只能由 **spawn** provider 指定（fork 会继承父级 preset），因此派单模式只挂
  `subagent` 行，不挂 `subagent_fork`；`maxDepth: 1` 是递归硬上限。
- 宿主侧只做「读回状态」：`ctx.inject(['agentPresets'], …)` 里调用 `agentPresets.list()`，把
  `taskboard-dispatch`/`taskboard-worker` 的 `broken` 诊断放进 `Snapshot.preset`（15s 缓存，
  因为 `list()` 会重新审计挂载树）。
- 预设行激活是异步的，启动时读不到属于正常：apply 内最多重试 3 次（2.5s 间隔）再告警。
- `install-preset` 端点保留为兼容：只强制刷新状态，不做任何写入。
- v0.2.0 起 `taskboard-dispatch` 在 `dispatchMode='workspace-lead'` 下由宿主**按工作区自动创建 / 维护**
  （`config.workspaceLeads`），persona 已改写为「工作区组长」口径；用户通常不需要手动选择该模式。
  旧 `new` 模式下它仍作为「每任务新建的派单会话」使用，行为按同一 persona（收到投递先置 doing 再派 worker）。

### 4.6 派发前强制建卡闸门 + 派发挂钩（§1.8 实现）

`apply()` 里在工具注册之后调用两个注册函数，只挂事件监听、不依赖任何服务就绪：

```js
// 0.2.4 硬约束：派发前必须已有卡片。deny 时工具体不执行（worker 不会启动）。
ctx.on('tools/pre-execute', (exec, next) => { … }, { global: true })
// 观察事件：监听器异常被 tools 管线（notifyResult）隔离，绝不影响工具返回值。
ctx.on('tools/result', (exec, result) => { … }, { global: true })
// 生命周期：subagent/end 的监听器异常由 dsh-subagent 的发射器隔离。
ctx.on('subagent/end', (info) => { … }, { global: true })
```

- `{ global: true }` 让监听器跳过 Cordis 的 scope 过滤（`tools/*` 的 carrier 按调用 Agent 过滤，
  `subagent/*` 按委派父 Agent 过滤）；宿主插件在 handler 里先按预设 / `assignee` 过滤，
  所以看到的事件多、落到看板的少。该选项在 cordis 的 `_resolve` 里是显式读取的；
  万一将来取消，退化结果是「按 scope 过滤」，不会报错。**单测必须断言各次 `ctx.on` 的第三参都是
  `{global:true}`**：假 ctx 丢掉第三参时测试仍然会绿，真机却收不到事件。
- **闸门**（`registerLeadDispatchGate` → `prepareLeadDispatch`）：`tools/pre-execute` 只拦
  `exec.name === 'subagent'` 且预设是 `taskboard-dispatch` 的调用；其它调用必须 `return next()`
  （waterfall 里不调用 next 会截断后面的策略）。判定顺序见 §1.8：显式任务 id → 「看板任务：t-N」引用
  （只认待做 / 进行中且未挂真实 worker 的卡）→ 组长置 doing 的意图（prompt 必须真的提到该任务）→
  同参数预建卡片 → 新建 `doing` + `autoDispatch` 卡片并同步写盘。
  新建失败（`commitBoard` 返回 `saved:false`）→ 回滚内存卡片 + `{kind:'deny'}`；worker 不会启动。
  同一 `exec` 对象重复进闸门直接复用第一次结果（PTC / 重试幂等）。卡片准备成功后、`next()` 之前
  调用 `adoptWorkspaceLead()`：工作区无组长 / 组长已归档时把当前会话登记为组长（§1.5 第 11 条）；
  已有活组长不抢，接管失败只告警、不阻断派发。
- **观察挂钩**：`tools/result` 只负责把 `exec → 卡片` 句柄（`preparedDispatches`，WeakMap）里的卡片
  补上本次 worker 的 `assignee`（`handleSubagentDispatch` 的 `prepared` 分支；有 `subagentId` 用它，
  没有时用 activation 的 `name`），并**总是**写 `workerRunState='running'`；`workerSessionId` 有
  `subagentId` 时直接写，没有时置 `null` 并交给 `backfillWorkerSessionId()` 从
  `subagents.listDescendants(parentSessionId)` 按 name 回填（v0.3.1；v0.2.9 宿主独占字段，§2——模型写的
  `assignee` 名字不影响它）。**`kind==='activation'` 即已启动**；只有非 activation / 错误 / 取消 /
  `tools/post-execute` block / 返回形状不是 activation 才 `releasePreparedDispatch` **不删卡**，
  把**闸门预建**的卡片降级为 `todo` + `lastError='派发未启动：<原因摘要>'`（清派发字段；复用来的
  轮询任务不动）。闸门没留下句柄时（老宿主 / 单测直调）退回 0.2.3 的观察后补建路径兜底。
- 命中条件（§1.8）：`tools/result` 要求 `exec.name === 'subagent'`、`result.isError !== true`、
  `result.value.kind === 'activation'`（**不再要求 `subagentId` 非空**）；`subagent/end` 只收「带
  `autoDispatch === 'lead-dispatch'` 标记」的任务，轮询投递任务绝不被自动置 `done`。id 还没回填时
  `subagent/end` 按 `parentSessionId` + 唯一 running 自动卡兜底认领（§1.8 / §2）。
- handler 抽成**可单测的导出函数**（`prepareLeadDispatch` / `releasePreparedDispatch` /
  `dispatchAbortSummary` / `handleSubagentDispatch` / `handleSubagentEnd`），单测直接调用，不需要起
  DSH 进程。`discardPreparedDispatch` 保留为 `releasePreparedDispatch` 的兼容别名（0.2.4 起不再删卡）。
- 建任务走 `addTask()` + `applyTaskUpdate({status:'doing'})` + 打 `autoDispatch` 标记 +
  `commitBoard()`（与 RPC / 工具同一条写盘路径，`revision` 正常递增）；闸门在 worker 启动前写盘，
  因此「worker 跑了但看板没记录」不可能发生。
- 完成回写走 `applyTaskUpdate()` + `flushReceipts()`，与 `taskboard_update` 工具完全一致
  （flush 只在真正的 `doing→done` 时发生；任务已 `done` 的第二次结束只刷 `result`，不重发回执）；
  `stopReason` 只认精确的 `'completed'`（缺省 / 未知一律按非 completed，保持 `doing` + 写任务
  `lastError`），`leadAuto.completed` 只在真正的 `doing→done` 时 +1。

---

## 5. Client 半要求（两个看板）

同一个数据文件、两套视图：

| 视图 | 位置 | 范围 | 新建任务 |
| --- | --- | --- | --- |
| **本工作区看板** | 右侧栏 tab（`sidebarRightTabs` + `sidebar.right.pane.tab`）+ 会话 header 入口按钮 | `task.cwd === 当前会话工作区` **或** `task.sessionId === 当前会话` 的任务（后者兜住 cwd 为空的旧任务/早期任务，避免「任务凭空消失」）；另有「未绑定工作区的任务」提示指向平台看板 | 默认绑定当前对话/工作区（sessionId 交给宿主解析 cwd） |
| **任务看板（全部工作区）** | 左侧栏面板（`sidebar.panellist` + `main` 整页） | 全部任务（含 `cwd=null` 的老任务）；**卡片显示标题 + 一行工作区标签 + 操作按钮**（工作区标签见 §5.1.1 第 4 条；备注 / 结论 / 时间 / 组长 / 执行者仍在详情浮层），可按工作区过滤 | **必须选工作区**（下拉来自 `snapshot.workspaces`），传 `cwd`、不传 sessionId |

两个视图共用同一套卡片/列组件与 RPC；左栏面板图标带 `todo+doing` 角标。

### 5.0 右栏集成契约（0.2.2-rc.1 实测）

| 用途 | API |
| --- | --- |
| 声明 tab 类型（静态） | `ctx.inject(['sidebarRightTabs'], s => s.effect(() => s.sidebarRightTabs.register({ id, kind, priority:'extension', title: () => string, guide:[…] })))` |
| tab 正文 | `ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name:'sidebar.right.pane.tab', key: <定义 id> }, Body))`；`Body` 收到 slot 级 `useTabInfo` prop |
| tab chip | `sidebar.right.pane.tab.title` 同 key 注册；不注册则用打开时捕获的标题 |
| 打开 tab | `ctx.inject(['sidebarRight'], s => handle = s.sidebarRight)` → `handle.openTab(kind)` |
| 收起已展开的看板 | `handle.isExpanded() === true && handle.active()?.kind === TAB_KIND` → `handle.hide(handle.active().id)`：docked 折叠整列、floating 关闭浮层，tab 记录保留（下次展开还在） |
| 会话 header 入口 | `ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({ name:'conversation.session.header.actions', id:'taskboard', order:40, label }, HeaderAction))`（list 槽） |

- 本插件：`TAB_TYPE_ID='dsh-taskboard'`（= tab 系统身份，也是正文/title 的 key），`TAB_KIND='taskboard'`（openTab 参数）。
- `TabRecord`（`active()` 的返回）实测形状 `{ id, kind, title, contentId }`，`kind` 即 `openTab` 用的页类型。
- header 按钮是 **toggle**：看板已展开且就是活动 tab → `hide(tabId)` 收起；其它情况（没开 / 已收起 / 活动 tab 是别的）→ `openTab(TAB_KIND)` 打开并聚焦。`active` / `isExpanded` / `hide` 任一 API 缺失或抛错都退回 `openTab`，不挡打开主路径。
- `useTabInfo()` 返回 `{ sidebar:{expanded, fullscreen}, panel:{id,isFloating}, tab:{title,visible,navigation,actions,…} }`。
- 右栏服务缺失时（非 web-app 部署）插件不崩：header 按钮保留但点击只在 console 警告，body/title 注册由 `slots.inject` 自然等待。
- 引导页入口：类型的 `guide` 数组给右栏引导页贡献一张卡片（`{ id, order, title, description, icon }`），
  点它即 `openTab(kind)`。

### 5.1 槽位汇总

| 槽位 | 注册参数 | 内容 |
| --- | --- | --- |
| `conversation.session.header.actions` | `{ name, id:'taskboard', order:40, label: () => t('panel.label') }` | 会话 header 右侧的看板按钮（`.tb-headbtn`），带本工作区 `todo` 数量角标（`.tb-badge`，>99 显示 99+，6s 刷新）+ **待你处理数量角标**（`.tb-badge.tb-badge-needs`，红点样式的独立 badge，v0.2.2）。两个角标与右栏看板用**同一过滤**（`tasksForWorkspace`：cwd 属于本工作区，或任务创建于本对话），不会出现「banner 有、角标为 0」；看板已展开且是活动 tab 时**再点一次收起**（`sidebarRight.hide`） |
| `sidebar.right.pane.tab` | `{ name, key:'dsh-taskboard' }` | 本工作区看板正文 `BoardTab` |
| `sidebar.right.pane.tab.title` | `{ name, key:'dsh-taskboard' }` | chip：看板 glyph + 标题 |
| `sidebar.panellist` | `{ name:'sidebar.panellist', id:'taskboard-platform', order:25, label: () => t('platform.label'), locale }` | 左侧栏「任务看板」图标（全部工作区），带 `todo+doing` 角标 + **待你处理角标**（`.tb-badge-needs`，v0.2.2） |
| `main` | `{ name:'main', key:'taskboard-platform', locale }` | 平台任务看板整页 `PlatformBoard` |

> `label` 必须是 thunk（`string | (() => string)`），语言切换后无需重注册。

### 5.1.1 平台看板页（`main`）

自上而下：

1. **头部**：标题「任务看板」+ 轮询开关 + 立即刷新 + 一键归档已完成 + **显示 / 隐藏归档开关**
   （v0.5.4，见第 6 条）+ **设置按钮**；
   preset 异常 banner；页脚（数据文件路径 + 版本）；以及**组长条**（§5.5）。
   点击「设置」按钮展开 `.tb-settings` 设置面板，收纳低频配置项：轮询间隔选择（5s/15s/30s/60s）、「派发到」选择器
   （`workspace-lead` / `new` / `creator` / `auto`，默认 `workspace-lead`）与「归档任务自动删除时间」（快捷预设 + 自定义分钟数）。
2. **新建行**：标题输入（Enter 提交）+ 备注展开 + **工作区选择（必选）**：
   下拉 `placeholder = 选择工作区`，options 来自 `snapshot.workspaces`（title，空则路径尾段）；
   未选时「添加到待开始」禁用并提示「先选择任务所属的工作区」。提交 `add-task {title, note?, cwd: 工作区 path}`。
   **选择会被记住（v0.2.3）**：切换后立即 `set-workspace-draft {path}` 持久化到
   `board.json` 的 `config.workspaceDraft`（§3.1）。打开看板（刷新页面 / 去别的会话再点回来 / 重启 Host）
   用 `snapshot.config.workspaceDraft` 恢复，判定与过滤器同一纯函数
   `resolveWorkspaceSelection(stored, snapshot.workspaces)`：命中 → 选中注册表规范路径；
   字段缺失 / 脏值 / 工作区被删或改名 → 回退 `选择工作区` 占位、提交保持禁用（不把无效值当选中项）；
   `snapshot.workspaces` 还没就绪（返回 `null`）→ 等下一条 snapshot 再判定。
   与第 3 条的过滤器**各自独立记忆、互不串值**（两个下拉分别写 `workspaceDraft` / `workspaceFilter`）。
   **粘贴图片（v0.2.0）**：与右栏看板同一套逻辑——备注 `textarea` 的 `paste` 事件识别 `image/*` →
   `upload-attachment` → note 追加短引用 `![image](attachment://<uuid>)` + 缩略图列表；普通文本粘贴不拦截。
   上传前先按 `file.size` 预检单图 ≤5 MB（超限直接提示、**不发请求**）；`uploading` 是**计数**，
   连续粘贴时计数 > 0，提交按钮与标题 Enter 都不提交；提交前统计 note 里不同引用数，> 8 时给具体提示
   （与服务端文案同源，§2.1）。提交时 note 只带短引用，`cwd` 仍必选。
3. **工作区过滤**：`全部工作区`（默认）/ 单个工作区——只影响显示；**选择会被记住**（v0.2.3）。
   切换后立即 `set-workspace-filter {path}` 持久化到 `board.json` 的 `config.workspaceFilter`（§3.1）。
   打开看板时用 `snapshot.config.workspaceFilter` 恢复，Client 纯函数
   `resolveWorkspaceSelection(stored, snapshot.workspaces)`：命中当前工作区（`samePath` 归一化比较）→
   选中注册表里的规范路径；字段缺失 / 脏值 → `全部工作区`；工作区列表为空（注册表还没就绪）→
   `null`，等下一条 snapshot 再判定；持久化路径已不在列表里（工作区被删 / 改名）→ 回退 `全部工作区`，
   **不把无效值当选中项**。写失败只 `console.warn`，不影响看板显示。
4. **状态列看板**：复用 `Col`（宽度足够时按可见列数铺开：默认待开始 / 进行中 / 已完成三列，
   点「显示归档」后追加「已归档」列）；卡片显示**标题 + 一行工作区标签 + 操作按钮**
   （v0.2.4；备注 / 结论 / 时间 / 组长 / 执行者仍在详情浮层）；
   `cwd=null` 的老任务也显示（详情里工作区为空）。
   **工作区标签**（`.tb-card-workspace`）：副标题位（标题之后、操作行之前）一行小字，单行省略、
   `title` 属性兜完整 `cwd` 路径；文本由纯函数 `taskWorkspaceLabel(snapshot.workspaces, task)` 给出——
   `cwd` 命中 `snapshot.workspaces` 用该工作区的 `title`，未注册 / `title` 为空回退 `baseName(cwd)`，
   `cwd` 为空（老任务 / 没归属）显示 `—` 占位（不抛错、不渲染 `undefined`）。
   标签只加在**平台看板**：`Col` / `NeedsColumn` 收到 `workspaceLabel` 才渲染，右栏看板不传，
   卡片结构仍是「标题 + 操作按钮」（§5.2）；≤1180px / ≤620px 降列时标签照常单行省略，
   不换行、不挤压标题的 2 行高度。「待处理」列的两类卡（提问 / 阻塞）同样带这一行标签（这一列也是全局视角）。
   整卡因此比 t-33 时高约 20px（一行 10px 小字，行高 1.45 ≈ 15px + `gap:5px`），但**同列卡片仍等高**：
   每张平台看板卡片都有这一行，1 行 / 2 行标题的等高规则（标题块固定 2 行高度）不变。
   **未归档的 `needsUser` 任务不在状态列里重复显示**（见下一条）；已归档的 flagged 任务照常留在「已归档」列。
   但**不要挂在归档任务上提问**：Host 会拒绝（`conflict`，§1.9），归档任务上的历史残留 flag 在更新 / 读盘时清除。
   **v0.5.3**：`doing` 且 `lastError` 非空的阻塞卡同样只进「待处理」列、不在「进行中」列重复。
   **v0.5.4**：「已归档」列默认不渲染，列数按可见状态列裁剪（见第 6 条）。
5. **「待处理」列（v0.2.2「待你处理」，v0.5.3 扩成两类卡，v0.5.4 两块看板统一，§1.9）**：有提问卡或
   阻塞卡时在「待开始」**之前**插入 `待处理 N` 列（`.tb-board[data-needs="true"]`，
   `.tb-col[data-status="needsUser"]`）；两类都没有时**整列不渲染**。
   列内两类卡，提问在前、阻塞在后，各自按 `updatedAt` 倒序：
   - **提问卡**（`needsUser === true` 且未归档，`.tb-needs-card`）：标题 + 问题**最多两行**
     （`.tb-needs-card-q` 的 `-webkit-line-clamp:2`，截断）+「处理」按钮：点标题或按钮都打开
     详情浮层的「需要你处理」区（交互与 v0.2.2 完全一致）。
   - **阻塞卡**（`status === 'doing'` 且 `lastError` 非空：合入冲突 / worker 结束异常 /
     执行会话失联）：完整卡片（原有操作按钮不丢）+ `data-attention="blocked"` 警示色左缘 +
     `attention.blocked`（阻塞）角标 + `lastError` **首行摘要**（`.tb-card-attn-text` 单行省略，
     `title` 兜全文）；点标题 / 「详情」打开详情浮层，完整异常看基本信息「最近异常」行（§5.3）。
   列头带总数角标；这两类卡都**不重复**出现在普通状态列（提问卡按 v0.2.2 语义、阻塞卡 v0.5.3 起）。
   **v0.5.4**：右栏看板同样渲染这一列（wide 的 `.tb-board` 与窄的 `.tb-lanes` 都有，排在最前、
   仅非空时渲染），v0.2.2 的顶部固定条 `.tb-needs`（只列提问卡）随之删除——提问卡只在「待处理」列里
   处理（列内「处理」按钮与回答流程不变，§5.2）。
6. **「已归档」列默认隐藏（v0.5.4）**：顶部操作栏提供「显示归档（N）」/「隐藏归档（N）」开关
   （i18n `archive.show` / `archive.hide`，带当前归档条数，`aria-expanded` 表达展开状态；
   状态只在本组件，**不写 config**）。默认只渲染「待处理? + 待开始 + 进行中 + 已完成」，
   点开后追加「已归档」列（原有「重新打开 / 删除」照旧）。`.tb-board[data-archive="false"]`
   驱动网格按可见列数收缩（无待处理 3 列 / 有待处理 4 列；展开后对应 4 / 5 列），
   `.tb-platform` 窄屏仍按既有 2 列 / 1 列响应式降列，**不留空列、不横向溢出**。
7. **空态**：「没有任务。选个工作区加一条，主 Agent 会自动接手。」

派发：`workspace-lead`（默认）下平台任务按 `cwd` 投给该工作区的常驻组长（§1.5）；旧模式下
宿主优先找同工作区的空闲会话（`workspace-session`），找不到就等（`workspace-offline` / `workspace-busy`），
手动「立即派发」才允许改派（§1.7）。

### 5.2 右栏看板布局

| 条件 | 布局 |
| --- | --- |
| `useTabInfo().sidebar.fullscreen === true` 或实测宽度 ≥ **900px** | 网格 `.tb-board`（待处理? / 待开始 / 进行中 / 已完成 / 已归档? 横排；v0.5.4 归档列默认不渲染） |
| 宽度 560–900px | 两列网格 `.tb-board[data-layout="medium"]`（2×2，可见列数变化时自动换行） |
| 更窄（普通右栏） | 纵向 lane `.tb-lanes`：可见状态区块依次堆叠（待处理? 在最前、归档默认隐藏），根节点 `data-layout="narrow"` |

宽度用 `ResizeObserver` 量（`ResizeObserver` 不可用时按窄栏渲染，测试环境即此路径）。
窄栏下隐藏：footer 的数据路径/说明（只留版本号）、轮询间隔标签、上次派发信息（`.tb-optional`）。

自上而下内容（两种布局共用）：

1. **头部**：标题「任务看板」+
   轮询开关 + 「刷新」按钮 + **「显示归档（N）/ 隐藏归档（N）」开关**（v0.5.4，见第 4 条）+
   **「设置」按钮** + **组长条**（§5.5）；点击「设置」展开 `.tb-settings` 面板（收纳间隔选择
   5s/15s/30s/60s、「派发到」选择器与归档自动删除保留期配置）。
   - 「派发到」选项：`workspace-lead`（显示「工作区组长（推荐）」，默认）/ `new`（新对话）/
     `creator`（回发起对话）/ `auto`（空闲会话）；值直接取 `snapshot.config.dispatchMode`，
     缺省回退 `'workspace-lead'`（不要回退 `new`）。
   - `Snapshot.preset.broken` 非空 → 红色 banner 显示挂载诊断；
   - `Snapshot.preset.installed === false` → 黄色 banner 显示原因（没有 agentPresets 服务 / 名单里没有本模式）。
2. **新建任务行**：输入框（Enter 提交）+ 备注展开（可选）+ 「添加到待开始」按钮；
   下方一行只有「加备注」链接和一句提示——**没有「派发给」选择器**（派发全自动，产品决策）：
   - 本会话在 `agents[]` 里能查到 cwd（或 `session-info` 兜底）→
     「…任务会交给该工作区的组长执行（工作区：name）。」（旧模式仍是「回到本对话执行」）
   - 查不到（冷会话/历史会话）→ 挂载时调一次 `session-info` 拿 cwd，同样显示工作区；
   - 实在拿不到 → 通用文案「…你只管加任务和看结论。」
   新建时把 `props.sessionId` 一并交给 `add-task`，宿主据此解析 cwd，决定任务所属工作区。
   - **粘贴图片（v0.2.0）**：备注 `textarea` 监听 `paste`；`clipboardData.items` 含 `image/*` 时
     `preventDefault`，读取为 data URL → `upload-attachment`，把短引用 `![image](attachment://<id>)`
     追加进备注；同一 `paste` 最多 4 张（超出提示分次粘贴）。**普通文本粘贴不拦截**，保持浏览器默认行为。
     粘贴前按 `file.size` 预检单图 ≤5 MB（超限提示、不发请求，避免撞 7 MB 请求体上限后只剩「网络错误」）；
     同一批里单个文件读取失败**不丢弃**已上传成功的图片（逐项 catch）。待提交图片以缩略图列表显示在
     备注下方（`img.tb-attach-thumb`），可逐张移除（同时删掉 note 里的引用）；上传中禁用提交
     （`uploading` 为计数，连续粘贴不会提前解除禁用）。提交前统计 note 里不同引用数 > 8 时给具体提示
     （与服务端同源，§2.1）。提交时只把含短引用的 note 交给 `add-task`，不传 base64。左侧栏平台看板
     用同一逻辑（§5.1.1 第 2 条）。
3. **「待处理」列（v0.2.2 顶部「待你处理」条 → v0.5.4 改成列，§1.9）**：右栏看板（wide 的
   `.tb-board` 与窄的 `.tb-lanes` 两套布局）在「待开始」**之前**渲染 `NeedsColumn`
   （`.tb-col[data-status="needsUser"]`，标题 `column.attention`「待处理 N」），**仅非空时渲染**：
   提问卡（`needsUser`，带问题两行 + 「处理」按钮，点标题 / 按钮打开详情回答区）+ 阻塞卡
   （`doing` + `lastError`，完整卡片 + 警示色左缘 + 首行异常摘要，`data-attention="blocked"`），
   提问在前、阻塞在后。这两类卡**不重复**出现在状态 lane / 列里（已归档的 flagged 留在归档列）；
   顶部固定条 `.tb-needs` 在 v0.5.4 删除（两块看板口径一致）。窄栏下这一列也是 compact lane。
4. **看板主体**（布局见上）：待开始（蓝）/ 进行中（黄）/ 已完成（绿）/ 已归档（灰）。
   **v0.5.4：归档列默认隐藏**——顶部「显示归档（N）」/「隐藏归档（N）」开关（`aria-expanded`，
   状态只在组件内，不写 config）展开后才追加「已归档」块（原有重新打开 / 删除照旧）；
   `.tb-lanes` 隐藏时整块不渲染，宽栏 `.tb-board` 用 `.tb-board[data-archive="false"]` 收缩网格
   （3 / 4 列，与 `data-needs` 组合时 4 / 5 列）。
   - 每块头部：列名 + 计数 + 快捷动作（待开始：`全部派发`；已完成：`全部归档`）。
   - 卡片（t-33 起）：**只有标题 + 操作按钮**。标题可点打开**任务详情浮层**，2 行截断、`title` 兜全文；
     备注（note）/ result / 工作区 / `#t-3` / 相对时间 / 组长 / 执行者 / `lastError` 全部收进详情浮层，
     看板上不再展示（宽度不足时靠标题辨认任务）。**v0.5.2 异常可见化**：`lastError` 非空时卡片挂
     `data-lasterror="true"`，CSS 用 `.tb-card[data-lasterror=true]::after` 在右上角画一枚 6px 小红点
     （`position:absolute`、`pointer-events:none`，**不改卡片结构 / 高度**）——异常全文仍只在详情浮层，
     看板只给「这张卡有问题，去看详情」的一眼警示。右栏看板**没有**卡片工作区标签：整块看板本来就绑定
     单个工作区，重复标名没有信息量（工作区只出现在新建提示与详情浮层）；那一行标签只在平台看板出现，
     见 §5.1.1 第 4 条。
   - **卡片高度 / 等高（t-42）**：整卡**没有固定高度**——`.tb-card-fixed` 不再有 `min-height:108px`
     （`--tb-card-h` 变量已删），操作行也不再 `margin-top:auto` 贴底。等高改由**标题固定 2 行高度**
     实现：`.tb-card-fixed .tb-card-title` 用 `min-height:2.8em`（12.5px × 1.4 × 2 = 35px）配合
     `-webkit-line-clamp:2`，1 行标题与 2 行标题的标题块同高；标题与操作行之间只留
     `.tb-card-fixed` 的 `gap:5px`（`.tb-card-actions` 在该类下 `padding-top:0`），不再有整块空行。
     2 行标题 + 单行按钮的卡片约 **81px**（9+35+5+22+8 + 1px 上下边框），同列同按钮行数的卡片等高。
     1 行标题的卡片里，标题文字下方仍留着第 2 行的高度（这是「1 / 2 行标题等高」的代价：文字到按钮
     约 22px = 17.5px 预留行 + 5px gap；2 行标题的卡片就是 5px，即原来那块空行已消失）。
     窄栏下按钮换 2 行时卡片会自然变高（实测 5 按钮换 2 行时 81 → 106px，按钮不裁）——
     「不裁按钮」的取舍，**不为强行等高裁掉按钮**。
    - **执行中动画（v0.5.7；v0.5.8 换六角星）**：任务的 worker 对话正在跑时，卡片标题文字前显示一枚旋转的六角星
      （`.tb-card-spinner`，SVG 11px、`viewBox="0 0 16 16"`、`fill: currentColor`、
      `animation:tb-spin 1.1s linear infinite`、`margin-right:5px`、`vertical-align:-2px`，
      `role="status"` + `aria-label` = i18n `card.running`）。判定条件（两块看板同一口径）：
      `task.status === 'doing'` **且** 宿主独占的 `task.workerSessionId` 非空 **且** 它在
      `snapshot.runningSessions` 里；worker 对话停止后下一次 2s 轮询即消失。
      **不活跃时完全不渲染**（不占位），动画只在标题行内、不改卡片高度 / 布局；
      `prefers-reduced-motion: reduce` 下动画放慢到 3s（不停，仍能看出「在跑」）。
   - 卡片动作（按状态）：
     - todo：`开始`（→doing）、`立即派发`（`dispatch-now`）、`编辑`、`删除`
     - doing：`完成`（→done）、`打回`（→todo）、`编辑`
     - done：`归档`（→archived）、`返工`（→doing）
     - archived：`重新打开`（→todo）、`删除`
   - **已归档列会自动淘汰**：归档满 30 分钟的任务由宿主动删除（§1.2），用户不必逐个点 `删除`；
     UI 目前没有额外的倒计时提示（删除是静默的）。
   - 编辑用行内表单（标题 + 备注），保存调 `update-task`。
   - **跳到关联对话**（v0.2.9 收紧）：卡片动作里「对话」的跳转目标是一条**候选链**：
     **宿主记的执行会话** `task.workerSessionId` → worker 子会话（旧 Host：从 `task.assignee` 提取，
     且只在它形如 `session-<数字 / UUID / hex>` 或裸 UUID 时算会话；`worker-42` / `main` 这类普通标签
     **以及 subagent 名字**（`session-jump-bug` / `session-worker1111`）都不算会话）→
     组长会话（`task.dispatchedSessionId`）→ 发起对话（`task.sessionId`）→ 老 Host 的 `poll` 兜底；
     去重后按顺序试，按钮 `title` 写链首（首选目标）的会话 id。
     详情浮层「关联对话」区块分别给出且各自可点：「发起对话 · <尾8>」= `task.sessionId`、
     「执行对话 · <尾8>」= `task.workerSessionId`（老 Host 回退 `assignee`；**两者都取不到真会话 id 时
     整块按钮不渲染**，不放必然报错的假按钮）、「组长对话 · <尾8>」= `task.dispatchedSessionId`（与
     worker / 发起会话相同则不重复显示）；都没有时显示「（这条任务还没有关联对话）」。宿主在
     `tools/result` 时把 worker 的 `subagentId`（没有时按 activation 的 `name` 从子 Agent 目录回填）
     记进 `workerSessionId`（§1.8 / §2），所以「执行对话」
     指向真正干活的子会话，不再用组长会话冒充、也不受组长写的 `assignee` 名字影响。
     点击**按候选链依次**调用客户端服务 `uiWorkspace.openSession(sessionId)`（官方导航 API，同步 void），
     第一个能打开的立即跳转：worker 子会话是子 Agent 会话，客户端此刻可能解析不到
     （`sessions.retain: unknown session <id>`，同步抛错），此时自动回退组长 / 发起会话，
     不让整次点击失效（v0.2.4，t-71）。**v0.2.9：回退必须可见**——首选打不开、回退到别的会话时
     照样出 `tone:'warn'` 横幅（i18n `openSession.fallback`：「执行对话不可用（worker 会话已中断或丢失），
     已打开组长对话 · <尾8>」）；候选链里**只剩当前会话**时（`openSession` 是同步 void，打开当前会话 =
     界面毫无变化）**不调用** `openSession`，出中性提示 `openSession.current`「这张任务就在当前对话里，
     无需跳转」（v0.5.10：组长复用对话自己处理时这是正常状态，不再误报「执行对话已失效」）；
     只有候选链为空时才出 `openSession.stale`「这条任务的执行对话已失效，没有可跳转的会话」。
     整条链都打不开（会话已关闭 / 不存在）或
     `uiWorkspace` 未注入时，出 `tone:'warn'` 横幅（i18n `openSession.failed` /
     `openSession.unavailable`），`console.warn` 保留作诊断——**不再静默**。**详情浮层开着时横幅
     渲染在浮层内部**（`Detail` 的 `.tb-detail-banner`）：`.tb-detail-mask` 是
     `position:fixed;z-index:9000` 的全屏遮罩，看板顶部横幅会被它盖住，用户看起来仍是「点了没反应」；
     浮层关闭后仍走看板顶部横幅。成功跳转会清掉上一次的会话失败提示（notice 带 `kind:'session'`
     标记，只清这一种，不误清「派发成功」「已归档」等其它通知）。详情浮层的会话按钮与组长条「打开」
     走同一条反馈路径。宿主在投递时把 `dispatchedSessionId` / Title 记到任务上。
     老版本 Host 派发的进行中任务没有这个字段时，client 用 `snapshot.poll.lastDispatchSessionId` 兜底：
     仅当 `poll.lastDispatchTaskId` 命中该任务、或全局只有一条 `doing` 任务时才显示「组长对话」
     （兜底会话是「派发到的会话」，语义上是组长会话，不冒充 worker，避免张冠李戴）。
   - **任务详情浮层**（`Detail`，两块看板共用）：点卡片标题或「详情」按钮打开，展示完整标题 / 状态 /
     工作区 / 创建·开始·完成·归档时间 / 组长 / 执行者 / 创建来源 / 任务 id / 完整备注 /
     完整结论（含 done 但没写结论时的提示）/ 最近错误（`detail.error`；v0.5.2 起基本信息里还多一行
     「最近异常」`detail.lastError`，`lastError` 非空时才有），并提供按状态的主操作（开始 / 完成 / 归档 / 重新打开）
     与关闭；点遮罩或 × 关闭。备注 / 结论里的 `![alt](attachment://<id>)` 由 `renderRichText` 渲染为
     `<img class="tb-rich-img">`（打开浮层时按 id 调 `attachment` RPC，内存缓存，`max-width:100%;height:auto`），
     加载中 / 失败显示占位文本，不阻塞其它 Markdown 块。
   - 空块显示空态文案（如「没有待开始的任务。加一条，工作区组长会自动派发。」）。
4. **页脚**：宽栏显示数据文件路径 + 「看板数据存储在本机」 + 版本号；窄栏只显示版本号。

**任务详情浮层里的「需要你处理」区（v0.2.2，§1.9）**：`task.needsUser === true` 时，详情浮层在
「完成结论」之前插入一块回答区（`.tb-detail-needs`）：

1. 问题正文（`task.question`，自动换行）；
2. `questionOptions` 非空时先列选项按钮（点一下把该选项填入输入框，不直接提交）；
3. 自由输入 `textarea`（`needsUser.answerPlaceholder`，≤1000 字符）+「回复并继续」按钮
   （空回答禁用）；
4. 点提交 → `answer-task {id, answer}`：成功后关闭浮层并刷新（任务从「待你处理」消失、回到原列）；
   失败**不关闭、不丢输入**，浮层内显示错误（`bad-request` / `conflict` / `internal` 文案同源），
   用户可以改答案重试。

「最近回答」（`task.lastAnswer`，留档见 §1.9）**不在 flagged 分支里**：只要字段非空，
详情浮层就显示一块「最近回答」（`.tb-detail-answer` / `.tb-detail-lastanswer`）——
回答成功后 `needsUser` 已清，用户 / 组长回看任务时仍要能看到上次拍板的答案。

草稿 / 错误 / 提交中状态放在看板组件里、经 `bind` 传给浮层（浮层本身不调 hooks），
关闭浮层时清空草稿。

### 5.3 数据与交互

- 挂载后立即 `snapshot`，之后每 **2000ms** 轮询一次；页面不可见（`document.visibilityState!=='visible'`）
  时**整个 tick 直接跳过、不发请求**，回到可见后立即补一次，卸载清理（`POLL_HIDDEN_MS` 常量
  目前未使用）。轮询失败保留旧数据，头部显示小错误条，连续 5 次失败显示「连接断开，重试中」。
- Client **没有**「`revision` 未变化就跳过重渲染」的逻辑：每次 `snapshot` 成功都用返回值直接
  `setSnap` 替换看板状态（2s 一次），`revision` 只作为快照字段透传。
  - `snapshot.leads`（组长 / 主会话在线与忙闲）是运行时视图，`revision` 不变也可能变化；
    因为每次都整包替换快照，组长条天然跟随最新值——不能改成只看 `revision` 的增量渲染。
- 所有写操作：乐观更新不做，等 RPC 返回后用返回值替换该任务（简单、无回滚逻辑）。
- 键盘可达：按钮有 focus ring；新建输入 Enter 提交、Esc 清空；编辑表单 Enter 保存、Esc 取消。
- i18n：`ctx.get('locale')` 注册 `taskboard` 命名空间，zh/en 两套；locale 不可用则内置中文。
  v0.2.2 新增「待你处理」文案：`needsUser.title` /
  `needsUser.question` / `needsUser.answerPlaceholder` / `needsUser.submit` /
  `needsUser.badge` / `needsUser.open` / `needsUser.lastAnswer` / `needsUser.answerOk` /
  `needsUser.answerFailed` / `needsUser.answerEmpty` / `needsUser.answerTooLong` /
  `needsUser.pickOption`，中英双份（没有空态文案键：列空时整列不渲染）。
  v0.5.2 新增 `detail.lastError`（最近异常 / Recent issue），中英双份（详情浮层基本信息行用；
  卡片小红点不写字，靠 `data-lasterror` 属性 + CSS，无需新文案）。
  v0.5.3 新增「待处理」列文案：`column.attention`（待处理 / Needs attention，列标题与
  aria-label）与 `attention.blocked`（阻塞 / Blocked，阻塞卡警示角标），中英双份。
  v0.5.4 新增归档开关文案 `archive.show` / `archive.hide`（显示归档（{n}） / 隐藏归档（{n}） /
  Show archived ({n}) / Hide archived ({n})，带条数占位符，中英双份）；右栏顶部固定条删除后
  `column.needsUser`（待你处理 / Needs you）已无引用，随组件一并移除（`needsUser.badge` 角标文案保留）。
  v0.5.7 新增 `card.running`（执行中 / Running），中英双份：卡片执行中转圈圆环的 `aria-label`（§5.2），
  不写字、不占布局。

### 5.4 样式

- 只用 `--dsw-*` 主题变量（背景/边框/文字/圆角/字号/状态色），亮暗主题自动成立；
  状态强调色用 `--dsw-alias-state-*`；唯一允许的硬编码色是列头小圆点（4 个状态的固定色，
  见 `docs/client-notes.md` 的调色板建议）。
- CSS 通过 `<style data-plugin-css="dsh-taskboard/client.css">` 幂等注入一次。
- 左侧栏「任务看板」入口图标（`.tb-icon`）：`position:relative + inline-flex + line-height:0`
  让字形盒子收紧到 `svg` 并与条目垂直居中（不写死宽高——宿主传的 `size` 展开时 16 / 收起时 18，
  写死会撑宽图标列），`.tb-icon>svg` 用 `display:block` 去掉基线间隙。
- 侧栏两枚角标收在一个 `.tb-badges` 组里（t-89）：蓝「未完成」+ 红「待你处理」，12px、
  `pointer-events:none`（不挡行按钮点击）。宿主契约 `sidebar.panellist` 只给
  `{ size, active }`（`SidebarPanelIconOwnerProps`，没有 badge / count / trailing 挂载点），
  文字标签 `span.panelTitle` 由宿主渲染在图标后面，所以位置靠量：`PlatformPanelIcon` 用
  `.tb-icon.closest('button')` 找到宿主行、取行里「不含图标 + 有文字」的子节点当标签，
  把标签 rect 换算成相对 `.tb-icon` 的 `--tb-badge-x/--tb-badge-y`（纯函数 `labelBadgeAnchor`：
  左缘 = 文字右缘 − 1px、上缘 = 文字上缘 − 6px），`data-badge-anchor=label` 时整组贴到
  「任务看板」文字右上角；量不到标签（侧栏收起成 36px 图标列 / 宿主结构变化）→
  `data-badge-anchor=icon`，退回图标右上角，不跑位。窗口 resize / ResizeObserver（图标、行、标签）
  + 2s 兜底轮询重算，亚像素抖动不触发重渲染。会话 header 的 `.tb-badge` 仍走自己的绝对定位，不受影响。

### 5.5 组长条与主会话绑定（v0.2.0）

两个看板共用一条「组长条」，数据来自 `snapshot.leads`（§3.2），RPC 见 §3.1.1。

1. **主会话**
   - 未绑定（`leads.main === null`）：显示「未绑定主会话」+ 按钮「把当前对话设为主会话」→
     `bind-main-session {sessionId}`（当前会话 id；拿不到 → 按钮禁用并提示）→ 成功后重新拉 `snapshot`。
   - 已绑定：显示「主会话 · <title 尾 8 字符，title 空则「主会话」>」+ 状态点
     （`live=false` 灰「离线」/ `busy=true` 黄「忙」/ 否则绿「在线」）+「打开」按钮
     （复用 `openSession(leads.main.sessionId)`）+「换绑」按钮（把**当前**会话再 `bind-main-session` 一次）。
   - 「解除绑定」（`clear-main-session`）可实现（放菜单里，非契约必需）；不实现也不影响契约。
2. **工作区组长**
   - 完整看板（`main`）：列出 `leads.workspaces` 全部条目；右栏看板：只列当前看板可见任务涉及的 key
     （取 `task.cwd` 的归一化值 / 工作区 id 比对，兼容两者）。
   - 每个条目：`组长 · <label 或 cwd 尾段>` + 状态点（同 `live` / `busy` 规则；`archived=true` 时状态为
  「已归档」）+「打开」；归档条目把「打开」换成「创建组长」（`ensure-workspace-lead` 会替换失效映射）。
  主会话 `archived=true` 时同样显示「已归档」；换绑 / 重建走上面的「换绑」/工作区的「创建组长」按钮。
   - 当前工作区没有组长条目：显示「创建组长」按钮 → `ensure-workspace-lead {cwd}`（cwd = 当前会话工作区
     或该任务的 `task.cwd`）；成功后重新拉 `snapshot`。
   - 条目缺失 / 离线不阻塞看板其它功能；RPC 失败只 `console.warn` + 顶部错误条，不崩。
3. **任务卡片 / 详情**：卡片只有标题 + 操作按钮（t-33）；「组长」=
   `task.dispatchedSessionTitle || task.dispatchedSessionId`（详情里可点打开）、「执行者」= `task.assignee`
   （worker 的 label / sessionId）都在详情浮层。详情沿用 §5.2 的「发起对话 / 执行对话 / 组长对话」。
4. **「派发到」选择器**：选项 `workspace-lead`（显示「工作区组长（推荐）」，默认）/ `new` / `creator` / `auto`；
   值直接取 `snapshot.config.dispatchMode`，缺省回退 `'workspace-lead'`（不要回退 `new`）。
5. **i18n**：组长条文案、三个状态点、新 RPC 错误提示都要 zh/en 双份（`locale` 命名空间 `taskboard`）；
   skip reason 用 `poll.skip.<reason>`，新增 `lead-busy` / `lead-unavailable` / `lead-no-workspace` 三条映射。

---

## 6. 预设（模式）要求

- 文件：`presets/taskboard.patch.yml`，`package.json` 的 `dsh.bundle.patch` 是数组：
  `["./cordis.patch.yml", "./presets/taskboard.patch.yml"]`。
- 两个声明行（`@deepseek-ai/dsh-agent-preset`）：
  - `taskboard-dispatch`（order 40）：persona（**工作区组长口径**）+ agent-instructions + time-context +
    **只读** tool-fs（read/readImage=true，write/edit/applyPatch=false）+ tool-fs-search + tool-jobs +
    planning(realm: planMode，**必须给非空 section**) + compaction(realm) +
    delegation(realm: workflowEngine) = tool-subagent-control + tool-subagent(spawn, agentPreset=taskboard-worker, maxDepth=1) +
    tool-ask-user + tool-todo(**必须给 allowParallelInProgress**) + present +
    tool-executor-ptc（v0.2.8，按用户要求开；**不推荐 / 自担风险**，见 PTC 条与 §8）。
  - `taskboard-worker`（order 41）：worker persona + agent-instructions + time-context + bash/pwsh（按平台 disabled）+
    完整 tool-fs + tool-fs-search + tool-jobs + skill-filesystem + tool-skill + compaction + tool-ask-user +
    tool-todo(allowParallelInProgress) + tool-web + tool-executor-ptc（v0.2.8，PTC 执行器，见下条）+ present。
    **不含**任何委派工具。
- persona（`taskboard-dispatch`）必须写清「**工作区组长**」口径：
  1. 你是本工作区的常驻组长，只处理本工作区（当前工作目录）的任务；用户只和主会话对话，
     你不直接面对用户，也不做面向用户的汇报；
  2. 收到「【任务看板 · 待开始】」→ 先 `taskboard_update` 置 `doing` → **默认** `subagent` 派一个 worker
     （`taskboard-worker` 预设，后台；prompt 自包含任务 id / 标题 / 工作目录 / 验收标准 / 回报模板）→ 结束本轮；
     可拆任务按 6c 在同一轮 fan-out 多个 worker；
  3. 子 Agent 回报 → **对工作区取证审核**（读文件、对照验收标准；要跑命令就派验证子 Agent，不看摘要）：
     通过则 `taskboard_update status=done result=<Markdown>`（插件会把完成回执汇总给主会话）；
     不通过则 `send_message` 打回同一个 worker，`doing` 不变；
  4. 不自己执行：不写文件、不跑命令、不做调查；缺工作目录 / 不属于本工作区 / 需要跨工作区拆分时，
     写 `lastError` 或回退 `todo` 说明，不臆造、不跨工作区硬做；
  5. 保留：每轮只处理投递来的一条、结束本轮不等待不轮询、`result` 用结构化 Markdown。
  6. v0.2.0 补充：用户在**直聊**里直接要求你派活时，照常先 `subagent` 派 worker 即可——宿主会**在 worker
     启动前**强制建一条 `doing` 任务（带 `autoDispatch` 标记），worker 结束时自动写回 `done` + `result`
     （§1.8）；**不要**为了记录再手动 `taskboard_add` 一条（会与自动任务重复）。只有真正需要另立任务
     （别的后续安排、跨工作区拆分记账）才用 `taskboard_add`。注意自动收尾**只对宿主自动建的任务生效**：
     轮询投递来的任务（`autoDispatch` 为 `null`）始终由组长 `taskboard_update` 写回 `done` / 打回 `doing`。
  6b. v0.2.4 补充（**无卡不得派发**）：派发闸门在 `subagent` 启动前建卡 / 认领卡；建卡写盘失败会**拒绝
     派发**并返回「派发已中止：没有看板卡片就不能启动 worker（§1.8）」——这时按错误提示修复
     `$DSH_HOME/storages/dsh-taskboard/board.json` 的写权限，或先 `taskboard_add` 建卡并把卡号按
     「任务 id：t-N」写进 worker prompt 再重试，**不要绕过闸门**。轮询投递任务的 worker prompt 必须带
     「任务 id：t-N」与标题（persona 已要求），宿主据此复用原卡片而不是新建；组长收到投递后
     `taskboard_update {status:'doing'}` 也会记一条一次性派发意图，供 prompt 没写任务 id 的 worker 认领。
  6c. v0.3.3 可拆任务的并行 fan-out：任务能拆成 ≥2 个**写域不相交**的独立片时，组长先出切片表，
     在**同一轮**为每片各派一个 `subagent`（`description` 互不相同、带父任务 id）；切片 worker 的
     **prompt 不得出现父任务 id / 标题**，也不得写行首「任务 id：t-N」/「看板任务：t-N」——宿主
     lead-intent 是全文匹配，第一片会把父卡认领走；全部回报后（`taskboard_list` 核对）合并/验证，
     再 `taskboard_update` 父任务 `done`。需要写文件合并就派 merge worker；写域重叠 / 不可拆时退回单 worker。
  7. v0.2.2（需要用户决策时）：**不要**把问题写进 `lastError`、也不要只在聊天里问。改用
     `taskboard_update {id, needsUser:true, question:"…", questionOptions?:["A","B"]}` 在任务上提一个
     具体问题（`question` ≤500 字、选项 ≤4 个 / 每个 ≤80 字），任务 `status` 保持原样；
     看板会把这条任务提到「待你处理」（§1.9），用户回答后宿主把回答 followup 给你，你继续原任务。
     任务已 `done` 又被用户打回、或发现验收标准需要用户确认时同样适用。`lastError` 只写故障原因
     （派发失败 / 组长不可用 / worker 异常），**不写提问**。
  8. v0.2.3 补充（提问与审核的三条硬规则，`presets/taskboard.patch.yml` persona 同步）：
     - **提问前先看 status**：归档（`archived`）是终态，看板「待你处理」不显示归档任务；Host 现在会
       直接返回 `conflict`（§1.9）。任务已完成 / 已归档但还需要用户拍板 → 用 `taskboard_add` 新建一条
       `todo` 任务（标题写清要确认什么），再在新任务上 `needsUser:true` 提问。
     - **问题写进看板，聊天只留一句指路**：question / questionOptions / 背景全部写进 `question` 与 `note`；
       对用户的说明只写「已在看板提问 t-XX」，不要把问题正文只放在聊天或 `lastError` 里。
     - **审核结论必须落看板**：直聊派活的任务由宿主自动置 `done`，组长审核后仍要用
       `taskboard_update {id, result:"…"}` 把审核结论写回该任务；写不进去就 `taskboard_add` 新建一条
       记录任务，不能只留在聊天里。
  9. v0.2.8（Agent Teams 协作边界，`presets/taskboard.patch.yml` persona 同步）：**仅当本会话出现
     `team_task_*` 工具时适用**（profile 加载 `agent-team` 且 root 会话开启 Team 模式才注入；没有就整段
     忽略、全部走看板）。team 板只用于「一张大卡拆给多个并行 worker」的卡内协调：先 `team_task_create`
     建子任务拿 id 再派 worker，worker prompt 同时写行首「任务 id：t-N」与「team 任务：tm-N」；结论 /
     提问 / 验收只写看板。**本模式不使用 `wait_agent`**（对宿主 `team:policy`「root must wait」的明确
     例外，冲突以 persona 为准）。并行 worker 的文件集必须严格不相交，`write_scopes` 只提示不加锁。
- **worker 与组长预设都启用 PTC 执行器（v0.2.8 起，v0.9.0 适配 DSH 0.3.0-rc.1 改为 `@deepseek-ai/dsh-tool-registry-ptc`）**：dsh **0.3.0-rc.1+** 将原 `@deepseek-ai/dsh-tool-executor-ptc` 重命名为 `@deepseek-ai/dsh-tool-registry-ptc`；在 preset 的 `plugins:` 里列一行（`- id: tool-registry-ptc` +
  `name: '@deepseek-ai/dsh-tool-registry-ptc'`）就是 `ptc` 模式相对 `standard` 的核心差别——模型从此只看到
  `run_code` + 按自身工具集生成的 SDK（`bash` / `pwsh` / `fs` / `skill` 都变成 SDK 绑定，多步取证一个
  程序跑完、中间结果不进历史）。**worker 与组长都启用 PTC（v0.2.8，用户决定）**：`taskboard-worker` 的
  `plugins:` 末尾（`present` 之前）与 `taskboard-dispatch` 的 `plugins:` 末尾（`present` 之后）各一行。
  **风险登记（组长侧）**：`run_code` 是 Node 子进程、能 `import('node:fs/promises')` 直接读写工作区，
  权限等于会话沙箱（默认 workspace-write，本机 taskboard profile 是 danger-full-access）——**「只读组长」的
  安全边界被打破**。组长开 PTC 属**不推荐、自担风险**的配置，仅以 persona 用法限制（只读取证；禁止用程序
  写文件 / 改代码 / 跑命令 / 安装依赖 / 执行格式化）与评审纪律兜底；需要严格只读时删掉 dispatch 侧
  `tool-executor-ptc` 两行即恢复 native（见 README 警告与 §8）。宿主缺 `ptcRuntime` 时这一行挂载失败
  （pending），运行时**静默回落到 native** 工具形态，派发与看板语义不受影响。
- **PTC 呈现与看板挂钩等价（v0.2.8）**：worker 换成 `run_code` 形态后，程序化子调用仍走同一个
  `ToolExecutionPipeline`，闸门（`tools/pre-execute`）/ `tools/result` / `subagent/end` 的命中方式与
  native 工具形态完全一致（结论见 §1.8「标准 tool-call 与 PTC 完全等价」，此处不重复）——开 PTC
  **不改变**看板语义：派发前照样建卡 / 认领、worker 启动后照样挂 `assignee`、结束后照样写回 `done`。
  `test/host.test.mjs` 补了一条 PTC 形态（`exec.callId` 形如 `call-1:ptc:1`、带 `rootCallId`）的闸门用例。
- 不在预设里写死 `agentOptions.provider/model`（可移植性）：子 Agent 继承主 Agent 路由。
- 已知坑（都已在 patch 里修掉，改预设时别踩）：`dsh-plan-mode` 的 `section` 必填；
  `dsh-tool-todo` 的 `allowParallelInProgress` 必填；`tool-subagent` 的 `persona/toolFilter/backgroundMode`
  字段在 0.2.2 已移除（用 `agentPreset` 替代）；`dsh-tool-subagent-control/list-agents` 子路径已不存在。

---

## 7. 验证清单

1. `node --check lib/index.js`、`node --check lib/client.js`、`node --test` 全绿。
2. 安装到测试 profile（`dsh plugin --profile taskboard add C:\Users\duan\Code\dsh-taskboard`），
   `dsh --profile taskboard --port 3099 --no-open` 起服务，无启动报错；启动日志出现
   `[taskboard] 派单模式已就绪：任务看板 · 工作区组长（自动）(taskboard-dispatch) / 任务看板 · 执行者（自动派发）(taskboard-worker)`。
3. HTTP 探针（`.dev/verify-rpc.mjs <baseUrl>`）：snapshot / add-task / update-task / dispatch-now /
   set-config / archive-done / install-preset / **bind-main-session / clear-main-session /
   ensure-workspace-lead / upload-attachment / attachment** 全通；错误分支（bad id、非法 status、
   空 title、空 sessionId、空 cwd、非法图片 MIME、路径穿越 id、未知附件 id）返回对应错误码。
4. Playwright（右侧栏）：会话 header 出现「任务看板」按钮（带角标）→ 点击 → 右栏打开看板 tab →
   **再点一次 header 按钮 → 右栏收起**（docked 折叠整列 / floating 关闭浮层，tab 记录保留）→ 再点开仍在 →
   窄栏四个纵向 lane 渲染 → 加任务出现在待开始 → 切换轮询开关/间隔 → 编辑/开始/完成/归档/删除各走一遍 →
   全屏/加宽到 ≥680px 切四列 → 刷新页面状态保持 → 左侧菜单没有看板项。
5. 端到端派单（真实模型，v0.2.0 核心验收）：普通会话绑定主会话 → 加任务 → 插件自动创建该工作区
   组长并投递 → 组长置 doing、派 worker → worker 完成后组长审核写 done + result → 主会话收到
   「【任务看板 · 汇报】」回执并汇总。**这是本插件唯一不可省的验收项。** 旧模式（new/creator/auto）
   的「主 Agent 自己派子 Agent」链路另测一条，确认兼容。
6. 预设：`Snapshot.preset.installed === true` 且两个模式 `broken` 为空；模式选择器出现
   「任务看板 · 工作区组长（自动）」与「任务看板 · 执行者（自动派发）」；选中工作区组长模式后对话一轮，确认主 Agent 只派发不自己干活，
   且子 Agent 实际能读写文件（worker preset 生效）。
7. 安全：RPC 只回 loopback；无绝对路径泄漏出 `boardPath`（允许，本机工具）。
8. 工作区组长模式边界：第二个工作区加任务 → 各自组长独立、互不混用（绝不为第二个任务新建会话）；
   组长忙时任务留待开始、下轮再派；主会话忙时回执不投递、空闲后补投；未绑定主会话时任务仍完成但不发回执；
   `snapshot.leads` / 组长条状态点与真实会话状态一致。
9. 新端点 / 参数：`bind-main-session` / `clear-main-session` / `ensure-workspace-lead` 返回结构与
   §3.1.1 一致；`taskboard_add` 带 `workspace`（id / 名称 / 路径各一次）落到正确工作区，未知工作区报错；
   `reportedAt` 不出现在工具输出里（封闭 schema 回归测试仍绿）。
10. 组长派活 / 强制建卡（§1.8，v0.2.4）：`node --test` 覆盖「无卡派发 → 闸门建 doing 卡片（`autoDispatch`、
    `assignee` 由 tools/result 补）」「有卡派发（显式任务 id / 组长置 doing 意图）→ 复用不重复建」
    「**t-69 事故回归：组长名下已有 in-flight 轮询任务时，无关直聊派发仍会新建卡片**」
    「同一次派发重复调用 / 同 exec 二次进闸门 → 不重复建卡」「建卡写盘失败 → deny + 回滚卡片 + `leadAuto.aborted`」
    「worker 没启动 / 无法确认启动 → 预建卡片**不删**，降级为 `todo` + `lastError`；复用来的轮询卡片不动」「worker 完成 → done + result + 回执」
    「同一 worker 只有一条」「非组长预设 / worker 预设不拦」；解析层另有变体表 / 反例表
    （加粗、反引号、下划线、半角冒号、`任务ID`、列表符号 / 缩进、「看板任务：**任务 id：t-N**」事故原话，
    以及正文提及 / 同一行两个 id / 空 id 一律不认，t-78 → t-79 重复卡回归）。v0.2.0 的回归同样保留：
    **「组长把轮询任务的 assignee 设成 worker id，worker completed 结束后任务仍 doing、不写 result、
    不 flush 回执」**、「`exec.name` / `value.kind === 'activation'` 缺一不命中；有 `subagentId` 写 id、
    没有时用 `name` 占位并回填 / end 兜底」、
    「`stopReason` 缺省 / 未知一律不置 done（保持 doing + `lastError` 写 `unknown`）」、
    「`ctx.on` 的第三参都是 `{global:true}`」；in-flight 陈旧窗口与 `autoDispatch` 标记也有单测。
    真实设备上再加一条端到端：打开工作区组长会话 → 直接要求它派活 → 看板**在 worker 启动前**出现
    `doing` 任务（`assignee` = worker 名字 / 会话 id，`workerSessionId` = 子会话 id）→ worker 结束后变为 `done` + `result`，
    `snapshot.leadAuto.created/completed` 递增；**同时确认轮询投递任务在 worker 结束后仍保持 `doing`**
    （等组长审核）。**标准 tool-call 与 PTC（`run_code`）各测一次**：两者都走 `tools/pre-execute` +
    `tools/result`，预期行为一致。另测失败分支：把 `board.json` 临时设为不可写 → `subagent` 调用被拒、
    worker 不启动、看板无残卡（`leadAuto.aborted` +1）。
11. 粘贴图片（v0.2.0）：两个看板的新建备注 textarea 粘贴 PNG → 出现缩略图 → 提交 → 详情浮层渲染
    `<img>`；删除待提交图片后引用消失；普通文本粘贴不受影响。Host 单测覆盖上传成功 / 非法 MIME /
    超 5 MB / 路径穿越 / 未知 id / 非 loopback 与错误码；真实设备验证需要宿主重启加载新 RPC 后进行。
12. 待你处理（v0.2.2，§1.9）：`taskboard_update {id, needsUser:true, question:"…"}` → 任务字段落盘
    （`askedAt` / `askedBy` 由宿主补）、`taskboard_list` 能看到 `needsUser` / `question`、轮询
    **不再派发**这条任务（`tick` 候选为空、`dispatch-now` 返回 `conflict`）→ 看板右栏出现
    「待你处理」条、平台看板出现第五列，且普通四列里**没有**它 → 详情浮层选选项 / 输入答案 →
    点「回复并继续」→ `answer-task` 成功：标记清空、`lastAnswer` / `answeredAt` 写入、组长会话收到
    「【任务看板 · 用户回复】」followup → 任务回到候选列表并被正常派发。
    失败分支：把目标会话关掉（无 live Agent）时回答 → `conflict`、标记**保留**、`lastError` 有原因，
    重试可成功。Host 单测覆盖字段规范化 / 缺 question 拒绝 / tick 跳过 / 清 flag 后可派发 /
    answer-task 成功与两类失败 / answer 空与超长；Client 单测覆盖「待你处理」条与第五列的渲染、
    不在普通列、回答调用与成功清空、错误提示、两处角标。
13. 工作区过滤持久化（v0.2.3，§5.1.1 第 3 条）：平台看板切到工作区 B → 刷新页面 → 过滤器仍是 B；
    重启 Host 进程 → 仍是 B；切回「全部工作区」或工作区 A → 刷新 → 仍是它。
    `board.json` 的 `config.workspaceFilter` 在每次切换后立即变化（B 的路径 / `""` / A 的路径），
    且同一次写盘**不丢**任务、`workspaceLeads`、`mainSessionId` 等字段。手工把 `workspaceFilter`
    改成不存在的路径（伪造工作区 id / 路径）→ 看板正常打开、过滤器回退「全部工作区」、控制台无报错。
    `node --test` 覆盖 `normalizeWorkspaceSelection`（有效路径 / 空串 / 非字符串 / 超长）、
    `setWorkspaceFilter`（合并写 / 幂等不 bump revision / 写盘失败只告警）、
    `resolveWorkspaceSelection`（有效值命中 / 脏值回退 / 「全部」空串 / 字段缺失 / 列表未就绪）。
14. 新建行「任务所属工作区」持久化（**v0.2.3**，§5.1.1 第 2 条）：平台看板在新建行选中
    工作区 B → `board.json` 的 `config.workspaceDraft` 立即变成 B（同一次写盘不丢 `workspaceFilter` /
    任务 / `workspaceLeads` / `mainSessionId`）→ 去别的会话再点回「任务看板」（组件重新挂载）→ 下拉仍是 B、
    「添加到待开始」可用 → 刷新页面 / 重启 Host → 仍是 B。切回 `选择工作区` 占位 → `workspaceDraft`
    变回 `""`、提交重新禁用；切到工作区 A → 过滤器**不受影响**（两个下拉互不串值，反之亦然）。
    手工把 `workspaceDraft` 改成不存在的路径 → 看板正常打开、下拉回退占位、提交禁用、控制台无
    `console.error`。`node --test` 覆盖 `normalizeConfig.workspaceDraft`、`setWorkspaceDraft`
    （合并写 / 幂等 / 空串 / 写盘失败 / 与 `setWorkspaceFilter` 互不影响）、`set-workspace-draft` 端点
    落盘 + 重启读回，以及 PlatformBoard 渲染层「恢复选中 / 切换写盘 / 失效回退占位 + 提交禁用」。

---

## 8. 已知风险 / 待验证

| 风险 | 缓解 |
| --- | --- |
| 右栏 tab 契约（tab 类型/keyed 正文/`useTabInfo`）与官方示例不一致 | 已从安装包源码取证（`sidebar-right/lib/types/client/*`、`sidebar-right` 自身与 `ui-deliverables`/`ui-sidebar-files` 的注册实现），e2e 用真实页面复核 |
| 用户环境没启用右侧栏（非 web-app 部署 / 关闭了 ui-sidebar-right） | 服务缺失时插件不崩：header 按钮点击只在 console 警告；body 注册由 slots.inject 等待 |
| 创建任务的对话是历史会话（无 live agent），且被 UI 持有 writer 无法唤醒 | 任务留在待开始并显示 `creator-cold` 原因；用户在那边发条消息即可回派；手动「立即派发」是唯一逃生口 |
| 第三方 bundle 声明 preset 的行为与官方是否一致（无官方先例） | 已在 0.2.2-rc.1 实测：两条声明行都出现在 `agentPresets.list()`，`broken` 为空；`dsh --dump-config` 可见两行 |
| `agent.followup()` 的 user 角色消息手工构造被会话解码器拒绝（source.kind 未知） | v0.3.0 起用插件自有 kind `'dispatch-board'`：会话格式 v4 只要求 `source.kind` 是非空字符串（仅拒绝字面量 `'plugin'`，见 `dsh-session-format-v3-to-v4` 的 `source()` 与 JSONL worker 同名校验），未知 producer kind 原样保留。升级 dsh 后重跑 `node --test` 的 `createBoardUserMessage` 用例 + e2e 必须验证「重启后会话可恢复、触发通知正常折叠」 |
| 轮询把用户手动对话打断 | 只在 idle 投递；每轮最多 1 条；冷却 + 上限 |
| 多窗口/多会话重复派发 | 任务级 `notifiedAt` + 冷却 + `notificationCount` 上限；不做跨进程锁（单进程部署） |
| 卡片按钮「点了没反应」（归档/删除/开始/完成全失效） | 0.1.0 修过一个真实 bug：双看板重构时局部数组变量 `actions` 遮蔽了 `bind.actions`，按钮回调里 `actions.updateTask` 全是 undefined，点击直接抛异常。UI 级回归必须**真点按钮**，且点完重新查询节点再点第二次 |
| **两个 dsh 进程共用同一个 board.json**（例如同时开着正式实例和测试实例） | 每个 RPC/tick 前 `reloadBoardIfStale`：盘上 revision 更大就采用盘上状态（读也重载，否则界面显示旧内存、点归档像没生效）；测试实例用 `DSH_TASKBOARD_PATH` 指向自己的 board.json 彻底隔离。**这不是真正的并发锁**，两个进程同一毫秒写仍可能丢一次更新 |
| 工作区组长会话被用户关掉 / 变成冷会话 / 被归档 | 冷会话：tick 里 `resolveAgent` 尝试唤醒，失败只跳过并提示（**不自动重建**已有映射）；**被归档**（在 `workspaceRegistry.archivedSessionIds` 里）：tick/`ensure-workspace-lead` 删除失效映射、把该组长名下 `doing` 任务重排 `todo`、懒创建新组长，不 unarchive 用户的归档动作（§1.5 第 10 条）。主会话被归档则回执暂停（`main-archived`），等换绑 / 取消归档 |
| 主会话离线 / 忙时完成回执堆积 | done 任务保持 `reportedAt=null`；主会话 live 且 idle 后合并补投（≤10 条/批）；未绑定则不发，不丢任务状态 |
| 工作区映射无限增长 | `workspaceLeads` 最多 32 条，超出按 key 顺序截断；非法条目在 `normalizeConfig` 丢弃 |
| 用户把工作区组长会话误绑成主会话 | 回执仍会投递，但组长 persona 不面向用户、不会主动汇总；文档建议主会话用普通会话（不做硬校验，避免误伤） |
| 手动在模式选择器里开的「任务看板 · 工作区组长（自动）」会话不会被自动接管 | 看板只认 `config.workspaceLeads`（懒创建 / `ensure-workspace-lead` 修复）。**v0.3.2 起**：工作区没有组长、或映射的组长已归档时，该会话第一次派 worker（闸门通过）会被登记为组长（§1.5 第 11 条）；已有活组长不抢；只打开不派活不会接管。 |
| 可拆任务 fan-out 的写域隔离只是 persona 约束，不是文件锁 | §6 第 6c 条要求切片 worker prompt 写死写域、同一文件/目录禁止并行；做不到就退回单 worker 或串行。切片自动卡各自会发完成回执，**父卡结论才是最终**；需要抑制中间回执时后续加 `batchParent` 字段。 |
| §1.8 的闸门 / 挂钩依赖 dsh 的 `subagent` 工具名、`tools/pre-execute` 事件与输出形状（v0.3.0 之前是 `{kind:'activation', subagentId}`；当前是 `{kind:'activation', name}`）、`subagent/end` 事件字段（含 `parentSessionId`） | **闸门是 fail-open 的**：只认 `exec.name === 'subagent'`；dsh 改了工具名 / 不再发 `tools/pre-execute` 时它不会拦截，派发退化成 0.2.3 的「观察后补建」（直聊派活可能再次漏卡），但不会误拦正常调用。**v0.3.1 起 `tools/result` 只要求 `result.isError !== true` + `value.kind === 'activation'`**：有 `subagentId` 直接写 `workerSessionId`，没有时用 `name` 占位并从 `subagents.listDescendants(parentSessionId)` 按 name 回填；**缺 id 不再判失败**（否则闸门卡被降级回 todo、轮询重复派发——t-107 事故）。只有非 activation / `post-execute` block / 取消才不删卡（fail-safe）：把闸门预建的卡降级为 `todo` 并写 `lastError='派发未启动：…'`。`subagent/end` 缺 `lastAssistantMessage` 时 `result` 留空、任务照样置 done；缺 `stopReason` 时按非 completed 处理（保持 doing）；id 未回填时按 `parentSessionId` + 唯一 running 自动卡兜底认领。升级 dsh 后跑 `node --test` 的闸门 / 回填回归（`registerLeadDispatchGate` + name-only activation + catalog 回填 + end 兜底）与 §7 第 10 项真实链路 |
| 组长在直聊里「先 `taskboard_add` 再 `subagent`」会造成两条任务 | persona 已写明「直聊派活不需要手动 add」（§6）；如果 worker prompt 带「任务 id：t-N」或标题，闸门会复用那条卡片（不会多一条）；prompt 完全没提任务时才会各自建卡，属预期（用户可见、可删） |
| Team 模式与 `team:policy` 的 wait 例外 | 组长不使用 `wait_agent`，与宿主 policy「root must wait」有意偏离，冲突时以 persona 为准（组长靠 worker 完成通知开新一轮；占住会话等待会让轮询对其它任务持续报「组长忙」，§1.10） |
| 组长启用 PTC（v0.2.8） | `run_code` 是 Node 子进程，可绕开「只读组长」边界直接读写工作区文件（权限=会话沙箱）；**不推荐、自担风险**，仅靠 persona 用法限制与评审纪律兜底 |

---

## 9. 变更记录

- v0.1.0（首个版本）：看板 + 轮询派单 + 两个模式声明（dispatch / worker）+ 三个模型工具。
  预设机制已按 0.2.2 的 bundle-patch 声明式实现（`presets/taskboard.patch.yml`），不再写
  `$DSH_HOME/.agent-presets` 目录。
- v0.1.0 修订（冷会话兜底）：`session-info` 端点 + `sessionQuery` 解析冷会话 cwd；派发前尝试
  `sessionController.resolveAgent` 唤醒创建者，唤醒不了就停在待开始（`creator-cold`）不改派，
  只有「立即派发」是逃生口。
- v0.1.0 修订（工作区绑定）：任务在右栏创建时记录 `sessionId`/工作区，轮询优先派回创建它的对话
  （忙则等、关掉才退化）；一次轮询逐条试候选，忙会话不再挡住整列；卡片显示工作区 tag。
- v0.1.0 修订：看板从左侧面板（`sidebar.panellist` + `main`）迁到**右侧栏 tab**
  （`sidebarRightTabs` + `sidebar.right.pane.tab`），入口按钮放会话 header；窄栏纵向 lane、
  宽栏/全屏四列；左侧菜单不再有看板项。
- v0.1.3（修复工具输出契约）：`taskBrief()` 不再返回 UI 专用的 `dispatchedSessionId`，三个模型工具
  （`taskboard_add` / `taskboard_list` / `taskboard_update`）的输出严格落在
  `TASK_LIST_OUTPUT_SCHEMA` / `TASK_ONE_OUTPUT_SCHEMA` 的封闭声明内。该字段由 v0.1.2 的
  commit ad4852c 引入工具返回值却未在 schema 声明，dsh 在 `execute()` 返回后校验时抛
  `INVALID_TOOL_OUTPUT`——看板写入已落盘、模型却看到三个工具全部失败。新增 `test/host.test.mjs`
  回归（`taskBrief` 输出键集合 ⊆ schema `properties`，含 list `items`），并在 §4.4 补
  「execute 之后再校验、副作用已生效、改输出先改 schema」的硬规则。
- v0.2.0（工作区组长模式）：新增 `dispatchMode='workspace-lead'` 并成为默认（已持久化的 `new`/`creator`/`auto`
  原样保留）；`config` 增加 `mainSessionId` / `mainSessionTitle` / `workspaceLeads`，任务增加 `reportedAt`；
  轮询按任务工作区复用 / 懒创建常驻组长（`taskboard-dispatch` 预设，persona 改写为工作区组长口径），
  组长派 `taskboard-worker` 子 Agent 干活并审核写回；任务 `done` 后把未汇报任务合并成
  「【任务看板 · 汇报】」回执投给主会话并写 `reportedAt`；`Snapshot` 增加 `leads`；
  RPC 增加 `bind-main-session` / `clear-main-session` / `ensure-workspace-lead`；
  `taskboard_add` 增加可选 `workspace` 参数；README 增加「工作区组长模式怎么用」。
- v0.2.0 补充（组长直聊派活自动建任务，§1.8 / §4.6）：宿主新增两条事件挂钩——`tools/result` 在
  `subagent` 工具成功返回 `{kind:'activation', subagentId}` 时，若调用方预设是 `taskboard-dispatch`，
  就按 `description` / `prompt` 第一行自动建一条 `doing` 任务（`assignee` = worker 会话 id，
  `dispatchedSessionId` = 组长会话，`cwd` = 组长当前工作区）；`subagent/end` 在 worker 结束后按
  `assignee` 找回任务置 `done` + `result`（`lastAssistantMessage` 的 text 块）并 `flushReceipts()`，
  非 `completed` 的结束只写 `lastError`、任务保持 `doing`。去重：同一 worker 只建一条；组长名下已有
  轮询投递的 `doing` 任务时不重复建。失败只记 `Snapshot.leadAuto.lastError`，**不阻断派发**。
  两种工具调用模式（标准 tool-call / PTC `run_code`）走同一个 `ToolExecutionPipeline`，挂钩等价命中；
  直接调 `ctx.subagents.startActivation()` 的第三方插件不覆盖。`Snapshot` 增加运行时字段 `leadAuto`
  （不落盘）。
- v0.2.0 修复（直聊派活挂钩只收尾自己的任务）：`subagent/end` 原先只按 `assignee === info.id` 找任务，
  组长把**轮询投递任务**的 assignee 写成 worker 会话 id 后，worker 一 `completed` 宿主就抢先置 `done` +
  `flushReceipts()`，组长来不及取证审核、也无法打回。改为：自动建任务带持久化标记
  `task.autoDispatch='lead-dispatch'`（`normalizeTask` 规范化；`findTaskByWorker` / `handleSubagentEnd`
  只认带标记的任务；任务回 `todo` / 组长归档重排时清空标记），轮询任务**绝不**被自动置 done。
  同时收紧命中条件（`exec.name === 'subagent'` + `result.value.kind === 'activation'`）、
  `stopReason` 缺省 / 未知一律按非 completed 处理（`unknown` 写进任务 `lastError`）、
  `leadAuto.completed` 只在真正 `doing→done` 时 +1、`leadAuto.lastError` 只记挂钩自身异常
  （worker 的 stopReason 不写、成功也不清空）、in-flight 去重加 30 分钟陈旧窗口
  （`LEAD_IN_FLIGHT_TTL_MS`，避免长期卡住的轮询任务吞掉直聊派活）、`skipped` 口径在 §3.2 写清
  （非派发结果在监听器入口返回、不计数）。单测补 `{global:true}` 第三参断言。§1.8 / §2 / §3.2 / §4.6 同步更新。
- v0.2.0 修复（会话标题常量）：`sessionTitle()` 引用了未定义的 `SESSION_TITLE_MAX` 常量（v0.1.3 遗留），
  会话标题非空时 tick（投递记账 / 快照）会抛 `ReferenceError`；本版补上常量定义（= 200，与
  `mainSessionTitle` / `workspaceLeads[].title` 的截断长度一致）。
- v0.2.0 修复（列头/卡片不平齐）：只有「已完成」列的列头带「全部归档」按钮（24px 高、外框约
  26px），其它列列头只有文字（行高 14px）。列头不固定高度时 flex 行高被按钮撑大 ~10px，于是
  「已完成」的标题比别的列低、整列卡片也跟着低一截。给 `.tb-colhead` 固定 `height:31px`
  （`box-sizing:border-box`，窄栏 29px），所有列头的标题、卡片起点同一水平线。
  本地 2x 复现实测：改前列头 20 / 27px、卡片顶 38 / 45px；改后统一 31px、卡片顶 49px。
- v0.2.0 修复（右栏 tab 标题被挡）：宿主 dockkit chrome 在 tab hover / active 时，会用标题右侧
  30px 的渐隐遮罩给关闭按钮让位；本插件 tab 默认只有内容宽（图标 + 「任务看板」≈71px，tab ≈100px），
  遮罩从标题 50px 处开始，「板」被一起吃掉、看起来像被关闭按钮挡住。修法不是拉宽 tab，而是
  **给关闭按钮让出内边距 + 关掉遮罩**：`[data-dockkit-tab]:has(.tb-tabtitle)` 设
  `min-width:0;padding-right:24px`，并给 `[data-dockkit-tab-title]` 设 `mask-image:none`。
  本地 2x 复现实测：tab 宽 100→105（只 +5px，标题区不变），标题内容右缘 81、关闭按钮左缘 81，
  不再重叠（改前是 81 vs 76，重叠 5px）。
- v0.2.0 修复（看板页底部错乱）：`.tb-page` 是唯一的滚动容器（`height:100%;overflow-y:auto`），
  但看板/ lane 子项沿用 `flex:1 1 auto`，内容超高时 flex 先把它们压到 `min-height`，卡片从容器里
  溢出、盖住页脚（页面自身反而没有滚动条）。改为 `.tb-page > *{flex-shrink:0}` +
  `.tb-board`/`.tb-lanes` 用 `flex:1 0 auto`：内容超高时页面正常滚动、页脚永远在内容之后；
  中/宽布局空列占位改为在剩余高度内垂直居中（`.tb-page[data-narrow=false] .tb-col > .tb-empty`）。
  本地复现实测：改前 `scrollHeight==clientHeight`、页脚与最后一张卡重叠；改后
  `scrollHeight>clientHeight`（840→903）、页脚在卡片下方。
- v0.2.0 修复（组长条基线）：组长条里的 ghost 按钮沿用 `.tb-btn` 的 500 字重 + 独立字体族 +
  `line-height:1`，与同行文字的字号/行高不一致，视觉上比「组长 · xxx」「忙」等文字低约 1px。
  改为 `.tb-leads .tb-lead-btn` 完全继承组长条正文排版（字体族 / 字号 / 字重 / 行高）；
  本地 2x 渲染实测：改前按钮墨迹中心低 2 设备像素，改后与标签/状态文字一致。
- v0.2.0 修复（归档组长 / 主会话兜底）：新增 `workspaceRegistry.archivedSessionIds` 检测。
  组长会话被归档时 tick / `ensure-workspace-lead` 删除失效映射、把该组长名下 `doing` 任务重排
  `todo`、懒创建新组长（不 unarchive 用户的归档动作）；主会话被归档时回执暂停
  （`{sent:false, reason:'main-archived'}`）；`MainSessionRef` / `LeadRef` 增加 `archived`，
  组长条对归档会话显示「已归档」并提供「创建组长」。
- v0.2.0 调整（模式显示名）：`taskboard-dispatch` 的显示名由「派单看板模式」改为
  「任务看板 · 工作区组长（自动）」，`taskboard-worker` 改为「任务看板 · 执行者（自动派发）」。
  这两个预设由插件自动使用，显示名带「自动」是为了在模式选择器里表明**通常不需要手动选择**；
  preset id 不变，已有会话、`config.workspaceLeads` 与脚本引用都不受影响。dsh 的 preset 声明
  （`@deepseek-ai/dsh-agent-preset` 的 Config：id/name/description/order/plugins）没有 hidden
  字段，注册的预设必然出现在选择器里，无法从插件侧隐藏。
- v0.2.0 新增（粘贴图片附件）：两个看板的新建备注 textarea 支持从剪贴板粘贴 png/jpeg/webp/gif，
  上传后 note 只写短引用 `![image](attachment://<uuid>)`（绝不写 base64），详情浮层按引用渲染 `<img>`。
  Host 新增 RPC `upload-attachment` / `attachment`：优先复用 `ctx.attachments`（DSH 附件服务，
  对象在 `$DSH_HOME/attachments/v1/`）；服务不可用时自建存储到
  `$DSH_HOME/storages/dsh-taskboard/attachments/<uuid>.<ext>`。id 用 `randomUUID`（不可猜）；
  单图解码后 ≤5 MB、note 每任务 ≤8 个引用、一次粘贴 ≤4 张；读取只按索引 id 查，非法 id → `bad-request`、
  未知 id → `not-found`；`upload-attachment` 请求体上限单独放宽到约 7 MB。客户端待提交图片有缩略图 /
  删除；普通文本粘贴不拦截。§2.1 / §3.1 / §3.3 / §5.1.1 / §5.2 / §7 同步更新。
- v0.2.0 文档同步（t-33 卡片精简）：§5.2「看板主体」原先仍写卡片显示备注 / `#t-3` / 工作区 tag /
  相对时间 / 组长 / 执行者 / result / `lastError`；t-33 已把卡片改为「标题 + 操作按钮」，
  这些信息只在详情浮层展示，本次按实现同步该段；同时删掉详情段里的「提醒次数」（实现从未展示，
  单测也断言不出现）。
- v0.2.0 文档同步（§1.8 写盘失败口径）：`handleSubagentEnd` 实际不检查 `commitBoard` 返回值
  （写盘 best-effort，失败只 `console.warn`），原文「end 路径写盘失败也记 `leadAuto.lastError`」与代码
  不一致；改为写清 dispatch / end 两条路径的差异（只有 dispatch 检查返回值并记 `leadAuto.lastError`）。
- v0.2.0 收尾（t-34：文档漂移 + 附件边界）：§5.1 表与 §5.1.1 第 4 条原先仍写卡片带「工作区 tag」，
  t-33 后 `Card` 只渲染标题 + 操作按钮（`tb-card-tag` 已不存在），按实现改为「卡片只显示标题 + 操作按钮，
  工作区等信息在详情浮层」；`lib/client.js` 文件头注释与 `test/client-render.test.mjs` 的用例标题同源修正。
  删除无引用的 locale 键（`card.notified` / `card.assignee` / `card.result` / `card.workspace` / `card.lead`，
  以及同批审计出的 `card.deleteConfirm` / `page.subtitle` / `detail.status` / `lead.archivedHint`）
  与两块看板里只为卡片相对时间服务的 `bind.now` + 30s `setNow` 定时器（t-33 后是纯重渲染死状态；
  `fmtAgo` 作为纯函数测试口保留）。同批修掉 §5.5 两处同源漂移（卡片不再显示「组长 / 执行者」；
  主会话归档只显示「已归档」，不再声称有换绑提示）。附件边界：粘贴前按 `file.size` 预检单图 5 MB（超限提示、不发请求）、
  `uploading` 改成计数（连续粘贴不会提前解除提交禁用）、提交前统计 note 引用 > 8 给具体提示
  （与服务端文案同源）、同批上传单个读取 / 上传失败不丢已成功图片（逐项 catch）、详情附件缓存只淘汰
  已就绪的最旧项；Host 新增 `truncateNote()`：4000 字符截断不切出半截 `attachment://` 引用（§2.1 同步口径），
  `bodyLimitFor()` 明确只有 `upload-attachment` 放宽请求体上限。单测补 12 条（截断 / 请求体上限 /
  handleHttp 405·415·403 / 5 MB 预检 / 上传计数与 Enter / 8 引用预检 / 缓存淘汰 / 加载失败占位 / 部分失败）。
- v0.2.0 收尾补充（t-34：裸引用截断兜底）：`stripPartialAttachmentRef` 原先只清理「半个 `attachment://`
  协议前缀」，裸引用 `attachment://<uuid>` 的 UUID 被 4000 字符边界切断时会残留半截 id（坏链接 / 死文本）。
  增加第 4 条兜底：前缀完整但 id 不是完整 UUID → 整段丢掉；完整 UUID 照常保留（§2.1 同步口径），
  补 1 条单测（含 `add-task` / `update-task` 同口径断言）。
- v0.2.0 修复（t-40：header 图标再点一次关闭）：会话 header 的看板按钮原先无论右栏状态都
  `openTab('taskboard')`，看板已打开时再点没有反应。改为 toggle：`sidebarRight.isExpanded() === true`
  且 `sidebarRight.active().kind === TAB_KIND` 时调 `sidebarRight.hide(active().id)`——0.2.2-rc.1 实测
  docked 折叠整列、floating 关闭浮层，tab 记录保留供下次展开；其它情况（没开 / 已收起 / 活动 tab 是别的）
  仍 `openTab` 打开并聚焦。`active` / `isExpanded` / `hide` 任一缺失或抛错都退回 `openTab`，右栏服务缺失时
  仍只 `console.warn`、不抛错（打开路径的「会话刚切过来重试一次」保留）。header 的 `onClick` 改成箭头函数，
  避免把事件对象当 `retry` 传进 `openBoard`（原先重试实际不生效）。§5.0 / §5.1 / §7 同步；
  `test/client-render.test.mjs` 扩 `sidebarRight` 桩（`active` / `isExpanded` / `hide`）并补 3 条用例。
- v0.2.0 新增（t-38：归档满 30 分钟自动删除）：`archived` 任务归档满 30 分钟后由宿主自动从
  `board.json` 的 `tasks[]` 里**物理删除**，用户不必手动点「删除」。新增导出常量
  `ARCHIVE_RETENTION_MS = 30 * 60 * 1000` 与纯函数 `pruneArchivedTasks(state, now, retentionMs)`：
  只处理 `status==='archived'`；归档时间优先 `archivedAt`，缺失 / 不可解析时回退 `updatedAt` → `createdAt`，
  三者都不可解析时**保守保留**（不误删时间坏掉的任务）；`now - 归档时间 >= 30 分钟` 即删（满 30 分钟，边界即删）；
  删除后 `revision` +1（`commitBoard`），**`nextId` 不回退**（已删除任务的 id 不复用）；未过期任务保持原顺序
  （原地改写 `state.tasks`，数组引用不变）。清理点：`runTick` 在 `pollEnabled` 判断**之前**
  （暂停轮询也清理，且不阻塞派发 / 完成回执）+ `apply()` 启动时一次（宿主停机期间到期的归档不必等第一个 tick）；
  没有过期任务时**不写盘、不改 revision**；清理异常 / 写盘失败只 `console.warn`（best-effort）。
  UI 侧**没有**加「归档 30 分钟后自动删除」提示：`lib/client.js` 同期由 t-40 改 header 图标 toggle，
  避免同文件并发冲突，留待后续单独补（不影响功能）。§1.2 增加「归档生命周期」段，§1.4 / §2 同步；
  `test/host.test.mjs` 补 3 条：纯函数删除窗口（31 分钟删 / 29 分钟留 / 正好 30 分钟删 / 非 archived 不删 /
  `nextId` 不回退）、时间字段回退与不可解析保留、`pollEnabled=false` 时 tick 仍清理并落盘且无过期不写盘。
- v0.2.0 修复（t-39：任务「对话」打开真正执行任务的 worker 会话）：原先卡片「对话」与详情「执行对话」
  都优先 `task.dispatchedSessionId`（= 任务被投递到的组长会话），点进去是组长对话，不是真正干活的子会话。
  现在新增纯函数 `workerSessionOf(task)`：只有 `task.assignee` 非空且形如 `session-…` 或裸 UUID
  （宿主 `subagentId`）时才算 worker 会话；`worker-42` / `main` 这类普通标签不算会话（详情「执行者」行照常显示标签）。
  `sessionOf(task)` 重构为 worker → `dispatchedSessionId`（组长）→ `sessionId`（发起）→ 老 Host 的
  `poll.lastDispatchSessionId` 兜底（§5.2）；卡片「对话」按钮 `title` 写实际跳转的会话 id。
  详情「关联对话」拆成三个各自可点的按钮：「发起对话」= `task.sessionId`、「执行对话」= worker
  `assignee`、「组长对话」= `dispatchedSessionId`（新增 i18n key `detail.leadSession`，zh「组长对话」/
  en「Lead conversation」；与 worker / 发起会话相同则不重复显示），都没有时保留「（这条任务还没有关联对话）」。
  poll 兜底语义不变，但按新语义显示为「组长对话」（兜底会话是派发到的组长会话，不再冒充 worker）；
  发起对话与 doing 兜底 A/C/D 的既有行为保留。只改 Client 半（`lib/client.js`）+ 渲染测试，Host 不动。
  `test/client-render.test.mjs` 更新卡片用例（worker 优先 / 只有 assignee / 非会话标签不出按钮）与详情用例
  （三按钮 / dispatched-only 只显示组长对话 / 无会话 muted），补 1 条 `workerSessionOf` 纯函数用例；
  §1.3 / §2 / §5.2 / §5.5 同步。
- v0.2.0 修复（t-42：任务卡片标题与按钮之间多出一整块空行）：t-33 的等高靠
  `.tb-card-fixed{min-height:var(--tb-card-h,108px)}` + `.tb-card-fixed .tb-card-actions{margin-top:auto}`，
  但 2 行标题 + 单行按钮的内容只有约 79px，卡片被 108px 撑高后 `margin-top:auto` 把多出来的约 29px
  全变成标题与操作行之间的空行。现在**去掉整卡 `min-height`（连同无写入方的死变量 `--tb-card-h`）与
  操作行 `margin-top:auto`**，等高改为给标题固定 2 行高度（`.tb-card-fixed .tb-card-title` 加
  `min-height:2.8em`，保留 `-webkit-line-clamp:2` / `line-height:1.4`）：1 行与 2 行标题的标题块同高，
  标题与操作行之间只剩 `gap:5px`，卡片高度由内容决定（2 行标题 + 单行按钮约 81px，含边框）。
  窄栏按钮换 2 行时卡片自然变高——不裁按钮的取舍，不用整卡固定高度硬压。行内编辑态照旧不带
  `.tb-card-fixed`、高度自适应（实测 142px）。浏览器实测（3080 右栏看板，13 张卡片）：改后
  全部 81px、标题块到操作行一律 5px、操作行 `margin-top` 为 0；把旧规则在页面上重新套回同一张
  卡片则是 108px / `margin-top:27px` / 标题块到操作行 32px。5 个按钮在窄列换 2 行时卡片 81 → 106px、
  间距仍是 5px（按钮不裁）。`test/client-render.test.mjs` 把原先断言 `min-height:var(--tb-card-h,108px)`
  与 `margin-top:auto` 的两条改为：整卡规则无 `min-height`、无 `--tb-card-h`、操作行无 `margin-top`、
  标题 `min-height:2.8em`；`test/` 全绿。§5.2「看板主体」补「卡片高度 / 等高」段。只改 Client 半 + 文档，
  Host 不动。
- v0.2.1（发布汇总）：本批集中发布列头 / 会话 header / 卡片 / 对话跳转 / 归档清理与 t-34 收尾，
  `node --test` 189 pass / 0 fail。主要内容：
  - 列头高度 CSS：`.tb-colhead` 固定 `height:31px`（`box-sizing:border-box`，窄栏 29px），
    「全部归档」按钮不再把「已完成」列头撑高；四列标题与卡片起点对齐。
  - header 图标再点收起：看板已展开且是活动 tab 时，header 按钮调 `sidebarRight.hide()` 收起
    （docked 折叠整列 / floating 关闭浮层，tab 记录保留）；其它情况仍 `openTab`，API 缺失或异常时
    回退 `openTab`，不挡打开主路径。
  - 卡片 2 行标题等高 / 去掉空行：去掉整卡 `min-height`（含 `--tb-card-h`）与操作行 `margin-top:auto`，
    标题块固定 `min-height:2.8em`，1 行 / 2 行标题的标题块同高，标题与操作行之间只留 `gap:5px`；
    窄栏按钮换 2 行时卡片自然增高、不裁按钮。
  - 对话优先跳 worker 会话：卡片「对话」与详情「执行对话」优先 `task.assignee` 中形如
    `session-…` / UUID 的 worker 子会话；详情拆为「发起对话 / 执行对话 / 组长对话」三个可点按钮，
    普通标签不算会话，老 Host 的 poll 兜底按「组长对话」展示。
  - 归档满 30 分钟自动清理：`pruneArchivedTasks()` 物理删除归档满 30 分钟的任务，清理点在 tick
    的 `pollEnabled` 判断之前（暂停轮询也清理）与 `apply()` 启动时；`nextId` 不回退，时间字段
    不可解析时保守保留，无过期任务不写盘、不改 revision。
  - t-34 文档 / 附件边界收尾：§5.1 / §5.1.1 的卡片字段与实现对齐；删除无引用 locale 键与
    卡片相对时间的死定时器；补齐 5 MB 预检、8 引用上限、单批 4 张、上传计数、部分失败保留，
    以及 `truncateNote()` 不切断 `attachment://` 引用的文档与回归测试。
- v0.2.2 新增（t-51：看板「待你处理」闭环，组长提问 + 用户回复继续）：组长在需要用户决策时用
  任务上的 `needsUser` 标记 + `question` / `questionOptions` 提问，看板派生「待你处理」区
  （右栏顶部条 + 平台看板最左第五列，不重复出现在普通四列），用户回答后宿主 followup 给组长会话、
  清标记、任务继续；**不新增 status**，`todo` / `doing` 保持原样。
  - 任务字段（§2）：`needsUser` / `question`（≤500）/ `questionOptions`（≤4 个、每个 ≤80）/
    `askedAt` / `askedBy` / `lastAnswer`（≤1000）/ `answeredAt`。`needsUser:true` 缺 `question`
    写入端 `bad-request`、读盘端降级为未 flag；`needsUser:false` 清问题四字段、保留回答留档。
  - Host：`selectDispatchCandidates` / tick 过滤 flagged 任务（`dispatch-now` 返回 `conflict`）；
    新 RPC `answer-task {id, answer}`（目标会话 `dispatchedSessionId` → `askedBy` → `sessionId`
    逐个尝试、跳过归档候选，复用 `agents.get` / `sessionController.resolveAgent`，followup +
    `sessions.flush` 成功后才清标记，全部不可用 / 投递失败保留标记并把原因写进 `lastError`）；
    `taskboard_update` 支持 `needsUser` / `question` / `questionOptions` 并补 `askedBy`；
    `applyTaskUpdate` 先做完全部校验再写字段（失败不留部分修改），只传 `questionOptions` 不 flag →
    `bad-request`；任务进入 archived / `archiveDoneTasks` / `requeueTasksOfLead` 都清问题四字段；
    **归档优先**：`{status:'archived', needsUser:true}` 漏 `question` 也照样归档（跳过 needsUser /
    question / options 校验，标记清空）；**重设 `question` 不带 `questionOptions` 清空旧选项**；
    `askedBy` 只在同一次调用里同时设置 `question` / `needsUser:true` 时生效，单独传被忽略；
    `answer-task` 对已归档任务直接 `conflict`「任务已归档，不能再回答」（不投递、不写 `lastAnswer`）；
    `buildDispatchText` 带 `用户最近回答：…`；`taskboard_list` / `taskBrief` 暴露
    `needsUser` / `question` / `questionOptions`（`taskBrief` 从 7 个键扩到 10 个已声明键，
    `TASK_LIST_OUTPUT_SCHEMA` / `TASK_ONE_OUTPUT_SCHEMA` 同步）；`add-task` / `update-task`
    接受同名可选字段（含 `askedBy`）。
  - Client：`needsUserTasks()` 派生列表（排除 archived、`askedAt` 最旧优先）不再进普通列；
    右栏顶部「待你处理 N」条、平台看板第五列「待你处理」（问题最多两行）、详情浮层「需要你处理」区
    （选项按钮 + 自由输入 + 「回复并继续」+ 错误提示不丢输入；「最近回答」在 flagged 分支外，
    `lastAnswer` 非空即显示）；header `.tb-headbtn` 与左侧栏图标增加独立 needsUser 红点角标
    （与右栏看板同一 `tasksForWorkspace` 过滤）；i18n zh/en 新增 `column.needsUser`
    与 `needsUser.*`（无 `needsUser.empty` 死键）；CSS 适配窄栏。
  - 文档：§1.2 / §1.4 / 新增 §1.9 / §2 / §3.1 / §3.3 / §4.4 / §5.1 / §5.1.1 / §5.2 / §5.3 /
    §6 / §7 第 12 项同步；`presets/taskboard.patch.yml` 组长 persona 增加第 7 条
    「需要用户决策时用 needsUser + question/options，不要只写 lastError 或聊天」。
    `package.json` 版本号不在本任务里 bump（发布流程统一处理）。
- v0.2.2（发布汇总）：发布「待你处理（needsUser）」闭环——组长需要用户决策时不再只能写 `lastError`
  或停在对话里，而是把问题挂到任务上、由看板收集回答、宿主 followup 回组长会话继续干活。
  `node --test` **218 pass / 0 fail**（v0.2.1 基线 189，+29）；真机链路已验证（t-51：组长设置
  needsUser → 看板「待你处理」→ 用户回答「发」→ 组长收到「【任务看板 · 用户回复】」继续）。
  主要内容：
  - 新增字段：`needsUser` / `question`（≤500）/ `questionOptions`（≤4 个、每个 ≤80）/ `askedAt` /
    `askedBy` / `lastAnswer`（≤1000）/ `answeredAt`；**不新增 status**，flagged 任务仍是 `todo` /
    `doing`，只是带标记（§2 / §1.9）。
  - 提问与回答：`taskboard_update` 支持 `needsUser` / `question` / `questionOptions`（同时补
    `askedBy`）；宿主新增 RPC `answer-task {id, answer}`，把回答 followup 给组长会话、投递成功后才清标记。
  - 轮询跳过：`selectDispatchCandidates` / tick 过滤 flagged 任务，`dispatch-now` 返回 `conflict`，
    用户没回答前不会把问题任务当普通 todo 重新派发（§3.1 / §3.3）。
  - 看板：右栏顶部「待你处理 N」条 + 平台看板最左第五列「待你处理」+ 详情浮层回答区（选项 / 自由输入 /
    「回复并继续」）+ header 与侧栏图标的红点角标；flagged 任务不进普通四列（§5.1 / §5.1.1 / §5.2 / §5.3）。
  - 边界：写入端先校验后落字段——`needsUser:true` 缺 `question` → `bad-request` 且**零修改**、不留
    部分字段；`answer-task` 目标会话按 `dispatchedSessionId` → `askedBy` → `sessionId` **回退**、
    跳过归档候选；归档（`archiveDoneTasks`）与组长重排（`requeueTasksOfLead`）都清问题四字段，且
    **归档优先**——`{status:'archived', needsUser:true}` 漏 `question` 也照样归档；**重设 `question` 不带
    `questionOptions` 时清空旧选项**；`lastAnswer` **随派发文本**（`buildDispatchText` 带
    「用户最近回答：…」）交给下一个执行者。
  - 测试与文档：`node --test` 218/0（+29 条 host / client / render 回归）；§1.2 / §1.4 / §1.9 / §2 /
    §3.1 / §3.3 / §4.4 / §5.1 / §5.1.1 / §5.2 / §5.3 / §6 / §7 与 `presets/taskboard.patch.yml`
    组长 persona 同步。
- v0.2.3（工作区过滤选择持久化）：左侧栏「任务看板（全部工作区）」的工作区过滤器原先不持久化，
  每次打开都回到「全部工作区」。现在切换后**立即**走新 RPC `set-workspace-filter {path}` 写入
  `board.json` 的 `config.workspaceFilter`（工作区路径；`''` = 全部工作区；归一化见 §2），
  下次打开（刷新页面 / 重开 Harness / 重启 Host）用 `snapshot.config.workspaceFilter` 恢复选择；
  持久化路径已不在 `snapshot.workspaces` 里（工作区被删 / 改名）时回退「全部工作区」，
  **不把无效值当选中项**；字段缺失 / 脏数据 / 工作区列表未就绪都不会抛错或白屏。
  Host 写入是**合并写**（写前 `reloadBoardIfStale` 对齐盘上状态，只改这一个字段，任务 / 组长映射 /
  主会话绑定都保留），值未变不写盘，写盘失败只 `console.warn`（响应 `saved:false`，UI 不受影响）。
  Client 新增纯函数 `resolveWorkspaceSelection(stored, workspaces)`（返回 `null` = 工作区列表未就绪，
  等下一条 snapshot 再判定），平台看板首次 snapshot 到达后恢复、用户手动切换后不再被覆盖。
  `node --test` **228 pass / 0 fail**（v0.2.2 基线 218，+10：host 7 / client 1 / render 2）。
  §2 / §3.1 / §3.3 / §3.2 / §5.1.1 / §7 同步；`package.json` 版本号不在本任务里 bump（发布流程统一处理）。
- v0.2.3（归档任务禁止承载提问 + 组长口径固化）：修复真实事故——组长在一条**已归档**
  任务上 `taskboard_update {id, needsUser:true, question}`，Host 静默成功，但看板「待你处理」派生明确
  排除 `archived`，问题永远不会被用户看到；同时组长的「审核结论」在直聊派活（宿主自动置 done）场景
  没有写回看板的固定动作。
  - Host（`applyTaskUpdate`）：目标任务 `status='archived'` 且本次 patch **没有**同时改 `status`，却设置
    提问（`needsUser:true` 或带 `question`）→ `conflict`「任务已归档，不能在归档任务上提问；请新建一条
    任务或先重开该任务」，**校验先于任何字段写入**（不写盘、不留部分修改）。`needsUser:false`（取消提问）
    在归档任务上仍幂等成功；`{status:'archived', …}` 归档优先分支不回归；同一次调用里重开 + 提问允许。
    落字段后对 `archived` 任务再兜底清问题四字段，防历史脏数据 / 其它路径留下会误导人的 flag。
  - 测试：`test/host.test.mjs` 新增 8 条——归档任务上提问 `conflict` 且 `board.json` 零改动、只给
    `question` / 只给 `needsUser:true`、归档优先不回归、取消提问幂等且不动其它字段、归档任务历史脏 flag
    被清理、`todo` / `doing` 正常提问不回归、归档任务同一次调用重开 + 提问、`taskboard_update` 工具路径
    `conflict` 且不 commit；本次改动 **+8 host 用例全绿**（落地时全量 **236 pass / 0 fail**，基线 228）。
  - 组长口径：`presets/taskboard.patch.yml` 组长 persona 增加三条硬规则（提问前先看 status；问题写进
    看板、聊天只留一句指路；审核结论必须落看板）；`AGENTS.md` 新增「看板工作流约定（组长 / worker 必读）」
    一节；§1.9 / §2 / §3.1 / §3.3 / §5.1.1 / §6 同步。`package.json` 版本号不在本任务里 bump
    （发布流程统一处理）。
- v0.2.3（新建行「任务所属工作区」选择持久化，t-65）：用户报告「左侧菜单去别的会话、再点
  『任务看板』，之前选的工作区被清理掉」。根因是平台看板**新建行**的「任务所属工作区」下拉只存在
  React 组件本地 state（`lib/client.js` 的 `const [workspaceCwd, setWorkspaceCwd] = useState('')`），
  主视图切到会话时 `main` 槽位卸载、组件重新挂载后 state 回到 `''`（= `选择工作区` 占位），
  提交按钮重新被禁用，也没有任何持久化介质。顶部「工作区」过滤器（t-60 / `config.workspaceFilter`）
  已经持久化，所以本次只补新建行这一路，且**两个下拉各自独立记忆**。
  - 协议（§2 / §3.1 / §3.2 / §3.3）：`config` 增加 `workspaceDraft`（工作区路径；`''` = 未选择），
    归一化复用 `normalizeWorkspaceSelection`（trim / ≤1024 / 坏值 → `''`，不抛错）；新增 RPC
    `set-workspace-draft {path}` → `{workspaceDraft, changed, saved}`，语义与 `set-workspace-filter` 一致
    （`reloadBoardIfStale` 后**合并写**只改这一个字段、值未变不写盘、写盘失败只 `console.warn` 且
    `saved:false`），**无错误分支**。
  - Host（`lib/index.js`）：`createEmptyBoard().config.workspaceDraft=''`、`normalizeConfig` 归一化、
    导出 `setWorkspaceDraft(rt, raw)`（与 `setWorkspaceFilter` 共用内部 `writeWorkspacePreference`
    合并写助手），`dispatchRpc` 增加 `set-workspace-draft` 分支；`snapshot.config.workspaceDraft` 随
    `normalizeConfig` 透出，无需改 `buildSnapshot`。
  - Client（`lib/client.js`）：PlatformBoard 首次 snapshot 到达后用
    `resolveWorkspaceSelection(snapshot.config.workspaceDraft, snapshot.workspaces)` 恢复新建行选择
    （列表未就绪 `null` → 等下一轮；`''` / 脏值 / 工作区被删 → 占位），用户手动切换后不再被 snapshot
    覆盖；切换即 `set-workspace-draft`；渲染与提交都用校验后的 `activeWorkspaceCwd`（被删的工作区
    不会留在选中态，`add-task` 也不会带一个已不存在的 cwd）。
  - 测试：`test/host.test.mjs` 覆盖 `normalizeConfig.workspaceDraft`（缺省 / 合法 / 脏值 / 与其它字段
    互不影响）、`setWorkspaceDraft`（合并写保留任务 / 主会话 / 组长映射 / `workspaceFilter`、幂等不
    bump revision、空串、写盘失败 `saved:false`、与 `setWorkspaceFilter` 互不串值）、
    `set-workspace-draft` 端点落盘 + 重新读盘 + snapshot（+5 条）；
    `test/client-render.test.mjs` 覆盖「恢复持久化选择并可直接提交」「切换即写盘（含回到占位）」
    「失效工作区回退占位 + 提交禁用 + 不抛错」「两个下拉互不串值」「组件卸载后重新挂载（= 去别的会话
    再点回看板）仍恢复上次选择并可提交」（+4 条）。
    `node --test` **245 pass / 0 fail**（基线 236，+9：host 5 / render 4）。
    `package.json` 版本号不在本任务里 bump。
- v0.2.3（工作区偏好持久化的 `saved` 语义修正 + 测试加固，t-67）：`writeWorkspacePreference`
  写盘失败后内存里已是新值，旧实现下一次**同值**调用命中「内存值没变」直接返回
  `{changed:false, saved:true}`，而盘上并没有该字段——`saved:true` 在撒谎。
  - Host（`lib/index.js`）：模块级 `WeakMap<state, Set<field>>`（`dirtyWorkspacePrefs`）记住
    「该字段上次写盘失败 / 尚未落盘」，写成功清除、写失败登记；值没变但标记为脏时**仍重试写盘**，
    返回 `changed:false` + 真实 `saved`（仍失败 → `saved:false`；盘恢复可写 → 落盘并 `saved:true`）。
    标记只在进程内存、**不进 `board.json`**；`reloadBoardIfStale` 替换 `rt.state` 后旧标记自然失效
    （新 state 的字段回到盘上旧值，下次调用走正常写盘分支）。值未变且已落盘时行为不变：不写盘、
    不 bump `revision`；写失败仍只 `console.warn`、不抛错。
  - 文档（§3.1 / §3.3）：两个端点的 `{changed, saved}` 最终语义写进 §3.3（含「`saved:false` 会记忆、
    同值重试会重试写盘」与自愈路径）；并校准 §2 / §3.3 的 `revision` 口径——随**每次 `commitBoard`**
    +1，写盘失败那次也已 +1（只是没落盘），只有「值未变且已落盘」的幂等路径不 bump。
  - 测试：`test/host.test.mjs` 新增「写盘失败 → 同值再调 → 仍 `saved:false` 且确实重试写盘（`console.warn`
    再次触发）→ 盘恢复可写后落盘 → 干净后同值调用不再 bump revision」1 条；既有 `setWorkspaceDraft`
    写失败用例补 `console.warn` 断言（`[taskboard] 看板写盘失败：…`）。
    `test/client-render.test.mjs` 新增「用户选 B 之后才返回的旧 snapshot（`config.workspaceDraft` = A）
    不得覆盖选择」1 条（覆盖 `draftTouchedRef` / `draftRestoredRef` 恢复守卫——两者由用户切换同时置位，
    用例断言旧 snapshot 确实落地（工作区选项 / 任务正常更新）但选择仍是 B）；原「去别的会话再点回
    看板」用例改为**真正卸载**（执行组件 effect cleanup）后再挂载，名字与内容一致。
    `node --test` **247 pass / 0 fail**（基线 245，+2：host 1 / render 1）。
    `package.json` 版本号不在本任务里 bump。
- v0.2.3（发布汇总）：发布工作区偏好持久化（`config.workspaceFilter` / `config.workspaceDraft` 两个字段 +
  `set-workspace-filter` / `set-workspace-draft` 两个 RPC）、归档任务禁止承载提问（`conflict`）+ 组长口径
  固化（`presets/taskboard.patch.yml` persona / `AGENTS.md` 看板工作流约定）、写盘 `saved` 语义修正与
  恢复守卫 / 竞态测试加固。`node --test` **247 pass / 0 fail**（v0.2.2 基线 218，+29：host 21 /
  client 1 / render 7）；§1.9 / §2 / §3.1 / §3.3 / §5.1.1 / §6 / §7 同步。
- v0.2.4——全局看板卡片显示任务所属工作区：左侧栏「任务看板（全部工作区）」的卡片
  原先只有标题 + 操作按钮，**看不出任务属于哪个工作区**（工作区只在详情浮层里看）。现在每张卡片在
  标题与操作行之间多一行工作区标签（`.tb-card-workspace`）：文本优先取 `snapshot.workspaces` 里该
  `cwd` 的 `title`，`title` 为空 / 工作区未注册时回退路径尾段 `baseName(cwd)`，`cwd` 为空
  （老任务 / 没归属）显示 `—` 占位。纯函数 `taskWorkspaceLabel(workspaces, task)` 导出到 `__test`。
  标签单行省略、`title` 属性兜完整 `cwd` 路径，夹在标题与操作行之间（不挤压标题的 2 行高度），
  ≤1180px / ≤620px 降列时照常单行省略、不换行。
  - 作用范围：只有平台看板的 `Col` / `NeedsColumn` 收到 `workspaceLabel` 才渲染；**右栏看板不显示**
    （整块看板绑定单个工作区，重复标名没有信息量），卡片结构仍是「标题 + 操作按钮」（t-33 的
    `children.length === 2` 断言不放宽）。平台看板第五列「待你处理」的卡片同样带这一行标签。
  - 不改协议：没有新增字段 / RPC / i18n key（标签文本是工作区名或路径，不是 UI 文案）；
    `activeFilter` 过滤结果、顶部「工作区」过滤器、详情浮层都不变。
  - 测试：`test/client.test.mjs` 补 `taskWorkspaceLabel` 纯函数 1 条（命中 `title` /
    斜杠·大小写归一化 / `title` 空与未注册回退 `baseName` / 空 `cwd` 与非法 task 用 `—`、
    不抛错且不出现 `undefined`）；`test/client-render.test.mjs` 补 2 条（平台看板 5 张卡片都带标签、
    `title` 优先、`title` 为空回退目录名、无 `cwd` 用 `—`、标签位置在标题与操作行之间、
    「待你处理」列同样带标签、右栏卡片仍是标题 + 操作行；未注册 `cwd` 回退目录名 + 空 `cwd`
    不抛错、不渲染 `undefined` / `null`）。`node --test` 全量 **268 pass / 0 fail**（v0.2.3 发布基线
    247 → 268：本任务 +3（client 1 / render 2）、并行 t-70 +13 host、t-71 +5 render；本任务刚落地时
    是 250）。`package.json` 版本号不在本任务里 bump（发布流程统一处理）。

- v0.2.4——派发强制建卡（无卡不得派发）：事故背景是 t-69 直聊派活时看板没有出现任何卡片。
  根因在旧 §1.8 实现：`lib/index.js` 的 `handleSubagentDispatch` 只在 `tools/result`（worker 已启动之后）
  观察派发，并用 `findLeadInFlightTask`（`status='doing'` + `dispatchedSessionId=组长` + `notifiedAt` 非空，
  30 分钟 TTL）把「组长名下任意一条未陈旧的轮询任务」当成本次 `subagent` 的归属。组长处理 t-68
  （轮询投递、07:49:12 置 doing）后，07:50:27 用户在直聊里再要求派新活，第二次 `subagent` 仍被误判成
  「t-68 的 worker」→ `reason='lead-task-in-flight'` 跳过建卡：worker 跑了、看板只有 t-68。
  修法：新增 `tools/pre-execute` **派发闸门**（`registerLeadDispatchGate` / `prepareLeadDispatch`），在
  worker 启动**之前**按「显式 `任务 id：t-N` → 「看板任务：t-N」引用（只认待做 / 进行中且未挂真实
  worker 的卡；t-70 手动建卡后的派发就是这种写法）→ 组长置 doing 的一次性意图（且 prompt 必须真的
  提到该任务）→ 同参数预建卡片（2 分钟窗口）」认领已有卡片，认领不到就新建 `doing` + `autoDispatch` 卡片并**同步
  `commitBoard`**；写盘失败 → 回滚内存卡片 + `{kind:'deny'}`，`subagent` 工具体不执行（worker 不会启动），
  错误文案给出「修 board.json 写权限 / 先 taskboard_add 建卡并把任务 id 写进 prompt」。`tools/result` 只
  负责把 `subagentId` 挂到闸门准备的卡片（`preparedDispatches` WeakMap，exec 对象身份贯穿
  pre-execute → result）；worker 没启动 / **无法确认已启动**（被其它策略拒绝 / 启动失败 / 取消 /
  `post-execute` block / 返回形状变化）→ `releasePreparedDispatch` **不删卡**，只把**闸门预建**的卡片
  降级为 `todo` + `lastError='派发未启动：…'`（复用来的轮询卡片完全不动）。同一个 exec 二次进闸门 /
  同参数重复调用都幂等。
  边界：只拦 `taskboard-dispatch` 预设的 `subagent` 调用；worker 预设 / 普通会话的子 Agent 调用
  `next()` 放行；轮询任务仍不自动收尾（`autoDispatch=null`）。副作用：组长审核时派验证子 Agent 也会
  各有一条可见卡片（以前会被 in-flight 去重吞掉），worker 结束自动 done；这是「每次派发都可见」的
  有意收紧。
  - 打回加固（verifier P1，t-70）：初版在非 activation 结果上 `discardPreparedDispatch` 删除预建卡片，
    风险是 `tools/post-execute` 返回 `block`、worker 启动后被取消、provider 返回形状变化时都会走到
    「非 activation」分支——删掉一张 worker 可能正在使用的卡 = 重新制造「有活没卡」。改为
    `releasePreparedDispatch`：只降级（`status='todo'`、清 `assignee` / `dispatchedSessionId` /
    `autoDispatch`、`lastError='派发未启动：<原因摘要>'`、保留 title / note / cwd / sessionId），
    WeakMap 句柄 + WeakSet 标记保证同一 exec / 同一任务只降级一次；原因摘要由 `dispatchAbortSummary`
    从 `error.message` / `content` 的 text 块 / `value.kind` 提取。顺带修文档漂移：§3.2 的
    `leadAuto.enabled` 注释改为实际语义（只反映 `registerLeadAutoHooks` 的 tools/result +
    subagent/end 两条观察挂钩，`tools/pre-execute` 闸门独立注册、不参与），并加单测断言
    「只注册闸门时 enabled 仍为 false，注册观察挂钩后才 true」。
  - 协议 / 代码：`Snapshot.leadAuto` 新增 `aborted`（闸门拒绝 + 降级计数）；`created` = 闸门新建卡片数、
    `deduped` = 闸门认领次数；`taskboard_update {status:'doing'}` 由组长调用时记一次性派发意图（进程内
    Map，不落盘）。没有新增 RPC / board.json 字段 / `taskBrief` 字段。
  - 测试：`test/host.test.mjs` 新增 13 条——`dispatchTaskIdFromPrompt` / `dispatchReferencedTaskId` 解析、
    无卡派发自动建卡 + 同 exec 幂等 + tools/result 挂 assignee、显式任务 id 复用轮询卡片（正常链路不回归）、
    **「看板任务：t-N」引用复用待做卡片（t-70 手动卡场景）且已挂真实 worker 的卡不被验证子 Agent 抢**、
    **t-69 事故回归（in-flight 轮询任务存在时无关直聊派发仍建卡；并先断言旧路径确实返回 lead-task-in-flight
    证明不是空跑）**、组长置 doing 意图认领（一次性 + prompt 必须提到任务 + 真实 `taskboard_update` 工具路径）、
    显式 id 消费意图后下一次直聊仍建卡、同参数重复调用窗口内外、写盘失败 deny + 回滚 + `aborted`、
    `tools/pre-execute` 闸门注册/放行/拒绝 + 降级/不降级、闸门建卡 → worker 完成自动 done + result、
    **非 activation（`post-execute` block / 未知返回形状）不删卡：卡保留 + `status='todo'` + `lastError`
    含原因 + `assignee` 清空 + 任务数不变 + 盘上仍在（复跑不重复降级）**。
    `node --test` 全量 **268 pass / 0 fail**（v0.2.3 发布基线 247 → 268：t-69 +3、本任务 +13 host、
    t-71 +5 render 含补修 2 条）。§1.8 / §3.2 / §4.6 / §6 / §7 / README / preset persona 同步；
    `package.json` 版本号不在本任务里 bump（发布流程统一处理）。

- v0.2.4——看板「对话」按钮静默失败（t-71）：用户反馈「有的卡片任务的对话，点击没有反应」
  （例：t-68「提交github发版吧」）。真机复现（测试 profile + 临时 board）：`main` 槽位**拿得到**
  `uiWorkspace`（点 t-68 卡片能正常切到组长会话），根因不在服务注入；问题出在
  `lib/client.js` 的 `openSessionById`：只把 `uiWorkspace.openSession` 包在 try/catch 里，服务缺失
  或同步抛错时**只有 `console.warn`**。worker 子会话（`assignee` 里的 UUID）在客户端解析不到时
  `sessions.retain` 抛 `unknown session <id>`，整次点击没有任何 UI 反馈——URL 不变、看板不动、
  没有提示，看起来就是「点了没反应」。
  修法（只改 Client 半，Host 不动）：卡片「对话」改成候选链（worker → 组长 → 发起 → poll 兜底）
  依次尝试，第一个能打开的立即跳转；整条链都打不开（会话已关闭 / 不存在）或 `uiWorkspace` 未注入时，
  出 `tone:'warn'` 横幅（i18n `openSession.failed` / `openSession.unavailable`，带目标会话
  尾 8 位），`console.warn` 保留作诊断。详情浮层的「发起 / 执行 / 组长对话」按钮与组长条「打开」
  复用同一反馈路径。没有新增 RPC / board.json 字段 / Snapshot 字段。
  - 补修（verifier P1，详情浮层提示被遮罩盖住）：浮层开着时失败横幅改为渲染在浮层内部
    （`Detail` 的 `.tb-detail-banner`，与 `.tb-detail-mask` 同一子树），因为遮罩是
    `position:fixed;z-index:9000` 的全屏层——原先写进看板顶部的横幅在它下面，
    `elementFromPoint(横幅中心)` 实测命中 `tb-detail-mask`，用户仍看到「点了没反应」。
    浮层关闭后仍走看板顶部横幅。
  - 补修（verifier P2，成功后不清旧警告）：成功跳转顺带清掉上一次的会话失败提示；notice 增加
    `kind:'session'` 标记，只清这一种，不误清「派发成功」「已归档」等其它通知。
  - 测试：`test/client-render.test.mjs` 新增 3 + 2 条（main 槽位卡片可打开时用 worker 会话 id 且无提示 /
    worker 打不开时回退组长会话 / 全部打不开时出「无法打开对话」提示且不白屏；**详情浮层失败提示
    渲染在 `.tb-detail` 内部、成功跳转后消失** / **成功后清旧 warn 但不误清 ok 通知**），并把既有
    「uiWorkspace 缺失只 warn」用例升级为断言 `tone:'warn'` 横幅（`tb-banner`）且横幅位于浮层内部。
    `node --test` 全量 **268 pass / 0 fail**（v0.2.3 发布基线 247 → 268：t-69 +3、t-70 +13 host、
    本任务 +5 render（3 条主用例 + 2 条补修）；既有「只 warn」用例升级不增条数）。§5.2 同步。

- v0.2.4——派发闸门解析宽容：加粗 / 反引号 / 半角冒号的「任务 id：t-N」也要识别（t-78 → t-79
  重复卡事故）。事故现场：2026-11-12T09:16 组长给 t-78 派 worker，prompt 第一行写成
  「你是 dsh-taskboard 仓库的 worker 子 Agent。看板任务：**任务 id：t-78**「发版前文档收尾…」」。
  旧 `dispatchTaskIdFromPrompt` 的正则是 `(?:^|\n)[\t ]*(?:[-*+][\t ]+)?任务[\t ]*id[\t ]*[:：]…`——
  要求「任务 id」在**行首**（列表符号只认「符号 + 空格」），这一行行首是正文，且 `**` 紧贴「任务」不构成
  列表符号 → 不匹配；`dispatchReferencedTaskId` 的 ``看板任务[\t ]*[:：]?[\t ]*[*`_]*[\t ]*(t-N)`` 又要求
  id 紧跟「看板任务：」，中间夹着「**任务 id：**」→ 也不匹配。两条认领路径全落空 → 闸门另建了重复卡 t-79。
  修法（只改 `lib/index.js` 解析层 + 测试/文档，闸门判定顺序与协议不变）：新增 `normalizeDispatchLines`
  逐行归一（去掉 `*` `_` `` ` `` `~`、全角 `：`→`:`、全角/不换行空格→普通空格、压缩连续空白、去掉行首缩进与
  列表 / 标题 / 引用符号）后再匹配：
  - `dispatchTaskIdFromPrompt`：归一后要求行首是「任务 id:」标签（`任务ID` / `任务 ID :` / 多余空格都认），
    id 限定 `t-<数字>`（统一小写）；同一行还出现**另一个**任务 id（`任务 id：t-3 或 t-4`）= 归属不明 →
    跳过该行（不认领，也不猜），括号 / 引号里的标题内容（`任务 id：t-81「…（t-71）…」`）不算第二个 id。
  - `dispatchReferencedTaskId`：`看板任务` 与 id 之间允许夹 `任务 id:` 标签，`**看板任务：t-N**` /
    `` 看板任务：`t-N` `` / 半角冒号 / 全角冒号都认；复用仍要过 `canReuseMentionedTask`（`todo`/`doing`
    且未挂真实 worker），已挂 worker 的卡不被抢的语义不变。
  - **严格性边界不变**：正文段落里顺带提到的 t-N（「上次那个 t-3」「见 t-7」）、非 `t-<数字>` 的值、
    空 id 一律返回空串；只有行首标签 / 「看板任务」引用能认领。
  - 测试：`test/host.test.mjs` 新增 5 条——`dispatchTaskIdFromPrompt` 宽容变体表（17 种：加粗 / 反引号 /
    下划线 / 半角冒号 / `任务ID` / `任务 ID :` / 全角空格 / 行内多余空格 / 缩进 / 列表符号 / 有序列表 /
    引用块 / 文档结构内 / 标题里含别的 t-N）、严格性反例表（正文提及 / 两个 id / 空 id / 非 t-N /
    只写「看板任务：」）、`dispatchReferencedTaskId` 变体表（含 t-78 事故原话整行与第一行）、
    **加粗「看板任务：**任务 id：t-1**」派发复用已有卡片（任务数不增，`reused='task-id-mention'`，
    tools/result 后 assignee 挂原卡）**、**加粗列表行「- **任务 id：t-1**」（id 套反引号）走 `task-id`
    复用 + 正文提到 t-1 的验证派发仍建新卡（严格性对照）**。
    `node --test` 全量 **273 pass / 0 fail**（v0.2.3 发布基线 247 → 268 之后本任务 +5 host）。
    `package.json` 版本号不在本任务里 bump（发布流程统一处理）。
- v0.2.4（发布汇总）：发布 ① 全局看板卡片显示任务所属工作区（`.tb-card-workspace` + `taskWorkspaceLabel`）、
  ② 派发强制建卡「无卡不得派发」（`tools/pre-execute` 闸门：建卡写盘失败 `deny`、非 activation 降级
  `todo` + `lastError`）、③ 看板「对话」不再静默失败（候选链 + `warn` 横幅 + 详情浮层内提示）、
  ④ 派发闸门「任务 id：t-N」解析宽容（加粗 / 反引号 / 半角冒号）。`node --test` **273 pass / 0 fail**
  （v0.2.3 发布基线 247 → 273：t-69 +3、t-70 +13 host、t-71 +5 render、t-81 +5 host）；
  §1.8 / §3.2 / §4.6 / §5.2 / §6 / §7 / README / AGENTS.md / preset persona 同步。
  发布流程：`package.json` bump 到 `0.2.4` → 与 `main` 一起推送 annotated tag `v0.2.4`，触发
  `.github/workflows/publish.yml`（校验 tag 与 `package.json` 版本一致 → `node --test`
  → `npm publish --access public --provenance` → 建 GitHub Release）；push `main` 触发 `ci.yml`（Node 20/22）。

- v0.2.5——左侧栏「任务看板」入口图标上下不居中（t-87）：用户反馈入口图标在条目里没对齐
  （截图 2026-11-12）。真机复现（测试 profile `taskboard` + 临时 `DSH_HOME` / `DSH_TASKBOARD_PATH` +
  Playwright、1280 与 1600 宽）：`.tb-icon` 在整份 CSS 里**没有任何规则**，宿主 `.hHd-Xa_panelGlyph` 是
  `inline-flex`，会把 `span.tb-icon` 块级化；里面的内联 `<svg>` 按行盒基线排布、继承条目的
  `line-height:22px`，行盒底部留下 6px 的 strut 下降部 → 16px 字形贴行盒顶：字形中心 205 /
  条目（`.hHd-Xa_panelRow`）中心 208，**偏高 3px**；同排宿主图标（插件 / 自动化任务 / 更多）都是 208。
  注意 `span.tb-icon` 自身的 rect 高 22px、中心恰好 208 —— 偏移被行盒吸收进盒子高度，所以按 span 盒子量
  `deltaCenterY` 是 0，只有按可见 `svg` 量才暴露。同一根因还有第二个可见缺陷：`.tb-badge` 是
  `position:absolute` 但当时没有任何定位祖先，两枚角标被钉到视口右上 / 右下
  （rect `x=1265`/`1585`、`y=-3`/`889`），侧栏里根本看不见。
  修法（只改 Client 半 `lib/client.js` 的 `CSS` 数组）：`.tb-icon` 照 `.tb-headbtn` 的做法改成
  `position:relative;display:inline-flex;align-items:center;justify-content:center;line-height:0`
  （**不写死宽高**：宿主传的 `size` 展开时 16、侧栏收起时 18，写死会撑宽图标列 / 裁字），
  `.tb-icon>svg` 加 `display:block`；角标改为相对 `.tb-icon` 定位——侧栏图标只有 16px，宿主
  `.tb-badge` 的内容盒会撑到 20px 宽、盖住大半个字形，故 `.tb-icon .tb-badge` 收成
  `box-sizing:border-box` 的 12px 贴右上，`.tb-icon .tb-badge-needs` 贴右下。宿主样式 / 组件结构不做改动。
  真机复测（同一组测量）：字形与图标中心 208 == 条目中心 208，`deltaCenterY_icon = deltaCenterY_svg = 0`
  （修复前 svg -3），`deltaCenterX = 0`（对宿主 `.hHd-Xa_panelGlyph` 图标列）；1280 / 1600 宽、
  展开 / 收起侧栏、有角标 / 无角标全部为 0；角标固定在图标右上（右缘 +6、上缘 -4）/ 右下（右缘 +6、下缘 +4），
  不再跑到视口角。
  测试：`test/client-render.test.mjs` 新增 1 条 CSS 形状守卫（`.tb-icon` 规则含 `inline-flex` /
  `align-items:center` / `line-height:0` / `position:relative`，svg `display:block`，侧栏角标
  `border-box` 12px）；VM + React 桩没有 CSS 引擎，**真实几何以真机测量为准**，不在单测里写假几何断言。
  `node --test` 全量 **274 pass / 0 fail**（v0.2.4 发布基线 273 → 274）；§5.4 同步。
  `package.json` 版本号不在本任务里 bump（发布流程统一处理）。

- v0.2.5——侧栏角标应在「任务看板」**文字**右上角（t-89）：用户验收 t-87 时反馈
  「那个信息应该在任务看板文字的右上角，但是你现在好像放在了左侧图标的右上角」（t-87 把 `.tb-badge`
  锚到图标右上 / 右下）。先查宿主能力：`dsh-client-ui-sidebar` 的槽位契约
  （`SidebarPanelIconOwnerProps = { size, active }`，见该包 `src/client/contract/slots.ts`）**没有**
  badge / count / trailing 挂载点；宿主 `PanelRow` 的 DOM 是
  `button[aria-label=面板名] > span.panelGlyph > [data-slot] > span.tb-icon` + 同级 `span.panelTitle`，
  rc.1（npm 全局 0.2.2-rc.1）行 36px / `panelTitle` (42,197,56×22)，rc.2（桌面 runtime）行 32px /
  `panelTitle` (42,189,56×22) + `div.panelEntry{position:relative}`；两个版本的标签相对图标偏移一致
  （右缘 +78、上缘 −3），但**插件拿不到标签槽位**，只能自己量。
  修法（只改 `lib/client.js`）：两枚角标并进 `.tb-badges` 组（`position:absolute`、默认
  `top:-4px;right:-6px` 贴图标右上角＝折叠态降级，`pointer-events:none`）；`PlatformPanelIcon` 用
  `useRef` 拿 `.tb-icon`，`closest('button')` 找宿主行、按「不含图标 + 有文字」（先认 `*_panelTitle`）
  找标签节点，纯函数 `labelBadgeAnchor(labelRect, iconRect)` 算出相对图标的
  `--tb-badge-x/--tb-badge-y`（左缘 = 文字右缘 − 1px、上缘 = 文字上缘 − 6px），
  `data-badge-anchor=label` 时整组贴到文字右上角；量不到标签（侧栏收起 / 宿主改结构 / rect 为 0）
  返回 null → `data-badge-anchor=icon` 退回图标角，不报错。重算时机：`size` 变化（展开↔收起）、
  window resize、ResizeObserver（图标 / 行 / 标签）、2s 兜底轮询；亚像素抖动（<0.5px）不重渲染。
  真机验证（测试 profile `taskboard` + 临时 `DSH_HOME` / `DSH_TASKBOARD_PATH` + 临时 board：1 todo +
  1 needsUser；Playwright + 显式 chromium 1243；端口 3087 = npm 0.2.2-rc.1、3088 = 桌面 runtime
  0.2.2-rc.2；1280 / 1600 宽）：**4/4 场景 PASS**——展开态 badge (97,191) 12×12，
  `label.right=98 / label.top=197`（rc.1）与 (97,183) / 98 / 189（rc.2），`dx = dy = 0`，
  与文字 rect 重叠 6px²（只压住右上角 1×6px 的一条）、与文字 ink 5px²，两枚角标间距 2px；
  2 位数（"12" 14×12）仍左缘 97 向右生长、不压字；图标 ΔcenterY = 0（t-87 不回归）；
  折叠态无标签 → `data-badge-anchor=icon`，角标 (31,215)/(31,229) 贴 18px 图标右上（不跑视口角），
  ΔcenterY = 0；`pageerror` / console error 全空；展开→收起→再展开后 dx/dy 仍 0。
  测试：`test/client-render.test.mjs` 更新 t-87 守卫 + 新增 `.tb-badges` / `data-badge-anchor=label`
  形状守卫与 `.tb-badges` 组渲染断言；`test/client.test.mjs` 新增 2 条纯函数用例
  （`labelBadgeAnchor` 三组 rect 换算、`hostLabelNode` 展开 / 折叠 / 异常结构）。
  `node --test` 全量 **276 pass / 0 fail**（v0.2.4 发布基线 273 → 274(t-87) → 276）；§5.4 同步。
  `package.json` 版本号不在本任务里 bump（发布流程统一处理）。

- v0.2.5（发布汇总）：发布 ① 左侧栏「任务看板」入口图标垂直居中（`.tb-icon`
  `position:relative;display:inline-flex;align-items:center;justify-content:center;line-height:0` +
  `.tb-icon>svg{display:block}`，修掉此前无任何规则、内联 svg 按行盒基线排布导致的字形偏高 3px）、
  ② 两枚数量角标定位到「任务看板」**文字**右上角（`.tb-badges` 组 + `labelBadgeAnchor` 测量写
  `--tb-badge-x/--tb-badge-y`，`left = label.right − icon.left − 1` / `top = label.top − icon.top − 6`；
  折叠态无标签自动降级回图标右上角，纯函数 `labelBadgeAnchor` / `hostLabelNode` 有单测）。
  `node --test` **276 pass / 0 fail**（v0.2.4 发布基线 273 → +1 t-87 渲染/CSS 守卫 = 274 → +2 t-89
  纯函数用例 = 276）；§5.4 同步。发布流程：`package.json` bump 到 `0.2.5` → 与 `main` 一起推送 annotated tag
  `v0.2.5`，触发 `.github/workflows/publish.yml`（校验 tag 与 `package.json` 版本一致 → `node --test`
  → `npm publish --access public --provenance` → 建 GitHub Release）；push `main` 触发 `ci.yml`（Node 20/22）。
- v0.2.6（时区文案修复）：派发文本（【任务看板 · 待开始】）、完成回执（【任务看板 · 汇报】）与
  `taskboard_list` / `taskboard_update` 工具输出的「更新时间」此前直接输出 ISO UTC
  （如 `2026-11-16T00:53:50.946Z`），+08:00 用户看起来像差了 8 小时。新增 `localStamp(ms)`
  （宿主本地时区 `YYYY-MM-DD HH:mm:ss ±HH:MM`，带 UTC 偏移量、解析失败返回空串），三处人读文案
  改用它；**存储口径不变**——board.json / 任务字段（`createdAt` / `updatedAt` / `notifiedAt` /
  `reportedAt`…）仍是 ISO UTC。测试：`test/host.test.mjs` 新增 `localStamp` 单测（本地墙上时间 +
  偏移量 + NaN → ''），派发 / 回执用例断言「看板时间」为本地格式且无 ISO `T` 写法；§1.6 同步。

- v0.2.7（修复平台侧边栏看板「待你处理」回答框打不进字，t-92）：v0.2.5 把看板拆成「对话侧（右栏）」
  与「平台侧边栏」两份副本时，侧边栏副本的 bind 回写块漏抄 3 行（`needsUserTasks` / `answerDraft` /
  `answerError`）。回答框是受控组件，草稿存在看板组件 state、经共享 `bind` 对象传给 Detail 浮层；
  侧边栏不回写 → `bind.answerDraft` 永远 `undefined`、浮层回退 `''` → 每次按键被 React 复位、
  点选项不填入、「回复并继续」恒禁用。修法（只改 `lib/client.js` 侧边栏看板回写块）：在
  `boardBindRef.current.leadActions = leadActions` 之后补齐与对话侧逐字对齐的 3 字段（每次渲染刷新，
  注释标明回归来源）。测试：新增 `test/client-bind-writeback.test.mjs` 源文本守卫——三个 bind 字段在
  `lib/client.js` 里各出现 ≥2 次（对话侧 + 侧边栏两份副本各一），某份漏回写直接红。
  `node --test` 全量 **278 pass / 0 fail**（v0.2.4 发布基线 273 → 274(t-87) → 276(t-89) → 278）；
  §1–§8 协议章节无变化（字段 / 端点未动）。

- v0.2.8（与 Agent Teams 的分工 + worker 与组长预设启用 PTC 执行器；**`lib/` 零改动**）：`presets/taskboard.patch.yml`
  两个 persona 各追加一段 Agent Teams 边界条款（条件句：仅当本会话出现 `team_task_*` 工具时适用，没有就
  整段忽略、全部走看板；team 板只做「一张大卡拆给多个并行 worker」的卡内协调，结论 / 提问 / 验收只写
  看板；并行 worker 文件集严格不相交、`write_scopes` 只是提示；组长不使用 `wait_agent`，对宿主
  `team:policy`「root must wait」明确例外）；`docs/architecture.md` 新增 §1.10 与 §6 第 9 条、§8 wait 例外
  一行、本条变更记录；`AGENTS.md`「看板工作流约定」补第 5 条；`package.json` 0.2.7 → 0.2.8。
  追加（同一未发布版本，PTC 执行器）：`taskboard-worker` 预设的 `plugins:` 末尾（`present` 之前）加一行
  `- id: tool-executor-ptc` / `name: '@deepseek-ai/dsh-tool-executor-ptc'`——dsh 0.2.2+ 的 PTC 执行器，
  模型只看到 `run_code` + 按自身工具集生成的 SDK，多步取证一个程序跑完、中间结果不进历史；
  起初只给 worker 开，组长 `taskboard-dispatch` 保持 native（理由 = 只读边界：`run_code` 是 Node 子进程、
  能 `import('node:fs/promises')`，权限等于会话沙箱）；宿主缺 `ptcRuntime` 时该行 pending → 静默回落 native。
  **组长 `taskboard-dispatch` 也启用 PTC**（用户要求；文档登记为不推荐/自担风险，见 §8）：同一对行插在
  dispatch 的 `plugins:` 末尾（`present` 之后、`taskboard-worker` 声明之前）；组长 persona 增加 PTC 用法边界
  （只读取证、禁止写文件/跑命令）；测试仍 279/279。
  §6 新增 PTC 条（本次按「worker 与组长都启用 + 组长侧风险登记」改写）与「PTC 呈现与看板挂钩等价」条；
  `test/host.test.mjs` 新增 1 条 PTC 形态闸门用例
  （`callId: 'call-1:ptc:1'` + `rootCallId`：建卡 / `autoDispatch` / `assignee` / `subagent/end` 收尾与
  native 形态等价）；`README.md` 补 dsh ≥ 0.2.2-rc.1 的兼容性说明与「组长开 PTC = 不推荐开关」的醒目警告。
  `lib/index.js` / `lib/client.js` **零改动**。测试：`node --test` 全量 **279 pass / 0 fail**（v0.2.7 基线
  278 → 279；新增的是 PTC 形态闸门用例）。

- v0.2.9（修复「任务卡片的对话在 worker 中断后跳不进去」）：根因是**组长把 subagent 名字写进 `assignee`**
  （真实 board.json 里 `"assignee": "session-jump-bug"` / `"session-jump-fix"`），而 Client 的会话 id
  正则（`session-[A-Za-z0-9_-]+`）把名字当会话 id → 卡片「对话」的首选目标必失败 → 回退到组长会话
  （往往就是用户当前所在会话）→ `reportSessionFailure` 在 `result.ok === true` 时只清提示、**不说已回退**
  → 用户看到的是「点了没反应」。修法（Host + Client + 测试 + 文档）：
  ① Host 新增**宿主独占**字段 `workerSessionId` / `workerRunState`（§2）：闸门建卡 `null`，
  `tools/result` 的 `prepared` 分支与兜底建卡**总是**写本次 `subagentId` + `'running'`（不看
  `autoDispatch`、不看已有 `assignee`），`subagent/end` 结束标 `'ended'` / `'failed'`（保留 id，
  非 `completed` 不清 `assignee` 只写 `lastError`），回到 `todo`（`applyTaskUpdate` 的 `→todo`、
  `requeueTasksOfLead`）清空；模型工具 / `update-task` 的 patch 都写不进去，也不进 `taskBrief()`。
  ② Host `looksLikeSessionId` 与 Client `SESSION_ID_PATTERN` / `SESSION_TOKEN_PATTERN` 同步收紧：
  `session-` 后必须是纯数字 / UUID / hex，`session-jump-bug` / `session-worker1111` / `dsh-agent-teams`
  不再算会话 id（`canReuseMentionedTask` 与看板跳转同时修好；`session-<uuid>` / `session-<时间戳>` /
  裸 UUID 照旧通过）。
  ③ Client 候选链改为 `workerSessionId → workerSessionOf(assignee) → dispatchedSessionId → sessionId →
  poll 兜底`（去重）；**回退必须可见**：首选失败回退到别的会话时出 `openSession.fallback` warn，
  候选里只剩当前会话时**不调用** `openSession`（同步 void，打开当前会话等于没反应）并出
  `openSession.stale` warn；详情「执行对话」在 `workerSessionId` / `assignee` 都取不到真会话 id 时
  不渲染按钮。`taskboard_update` 的 `assignee` 语义改为「子 Agent 的 label / 名字，不要写会话 id」
  （工具描述 + 参数说明 + §4.4 同步）。
  测试：`test/host.test.mjs` **+8**（旧 board normalize → null / `looksLikeSessionId` 收紧 + 认领判定 /
  闸门建卡 → tools/result 写 childId + running / 轮询任务重派总是刷新（旧 assignee 不阻挡）/
  非 `completed` 保留 id + `failed` / `completed` 保留 id + `ended` / `requeueTasksOfLead` 清空 /
  模型工具与 `update-task` patch 都写不进去），`test/client-render.test.mjs` **+2**（宿主字段优先于
  `assignee` 名字、详情同源 / 唯一候选 = 当前会话不跳转、给「执行对话已失效」提示），并按新语义
  **修正 5 条旧用例**（`extractSessionId` 纯函数表：`session-worker1111` / `session-abc-123` 改为
  hex `session-aaaa1111` 并把名字类加入反例；卡片「对话」与详情「关联对话」的 worker 夹具由
  `session-worker1111` 换成 UUID；平台看板回退用例由「回退不出提示」改为「回退必须出
  `openSession.fallback` warn」；详情浮层会话按钮用例的 worker 夹具换成 UUID）。
  `node --test` 全量 **289 pass / 0 fail**（v0.2.8 基线 279 → 289）；§1.8 / §2 / §3.2 / §4.4 / §4.6 /
  §5.3 同步。`package.json` 0.2.8 → 0.2.9。`presets/taskboard.patch.yml` **未改**：persona 里没有
  提到 `assignee`（不需要补措辞），两个预设的 PTC 行与 Agent Teams 段也未动。
  附：真实 board.json 里那两张卡 `autoDispatch: null` 不是闸门建卡链丢的——它们是**轮询投递**的卡片
  （`notifiedAt` 非空），按 §2 设计轮询任务恒为 `null`；闸门建卡 / 兜底建卡两处仍照旧写
  `'lead-dispatch'`，只有回 `todo`（打回 / 归档重排）才清空。

- v0.3.0（注入消息不再冒充用户发言；看板通知在聊天页折叠成一条「收到执行请求」通知）：此前派单 /
  用户回复 / 完成回执三条 followup 注入都手工构造 `source.kind='user'`，DSH 客户端按真人发言把它
  渲染成用户气泡——几 KB 的任务备注原样铺开，用户在工作区组长会话里看到「自己往窗口里发了一堆消息」。
  本版 Host 新增 `BOARD_MESSAGE_SOURCE_KIND = 'dispatch-board'`（`lib/index.js`），
  `createBoardUserMessage()` 改用它，三条注入路径（`deliverBoardTask` / `answerTask` /
  `flushReceipts`）一并生效：
  ① 客户端把 `source.kind !== 'user'` 的 user 角色消息归为「注入/触发」，唤醒本轮时只渲染一条可折叠的
     「收到执行请求」通知（`dsh-client-ui-chat` 的 `turn-trigger`），正文点开才看到；不展开时聊天流里
     不再出现大段用户消息，Trajectory 仍可查看完整原文。
  ② 模型侧零变化：消息仍是 role `user`、内容不变，派单 / 派 worker / 审核 / 回执链路不变。
  ③ 语义修正：DSH 要求插件、调度器等非人类生产方使用自己的 source（省略或写 `'user'` 会被当成真人
     直接消息，goal 等人类权限判定据此放行）；会话格式 v4 只要求 `source.kind` 为非空字符串
     （仅拒绝字面量 `'plugin'`），未知 producer kind 原样保留，老会话无需迁移、重启后可正常解码。
  测试：`test/host.test.mjs` 的 `createBoardUserMessage` 用例改为断言 `'dispatch-board'`（且非
  `'user'`）；`node --check lib\index.js` / `lib/client.js` + `node --test` 全量
  **289 pass / 0 fail**（与 v0.2.9 基线一致，无新增用例）。文档：§1.3 / §1.5 / §1.6 / §1.9 / §8 同步，
  `README.md` 轮询规则加一条，`docs/verification.md` / `docs/host-notes.md` 更新；
  `lib/client.js`、`presets/taskboard.patch.yml` **未改**（persona 仍按 user 角色叙述，模型侧无感）。
  真实验证：`dsh taskboard --port 3099` 旁路实例 + Playwright 已确认「收到执行请求」折叠行、
  展开正文完整、组长派 worker / 审核链路照常（`docs/verification.md` §2.7，截图
  `.dev/e2e/shots/v030-trigger-*.png`）。
  `package.json` 0.2.9 → 0.3.0。升级后需**重启一次 dsh 进程**（Host 半改动）再刷新页面。

- v0.3.1（修复「同一条任务被派了两次：子 Agent + 新建的组长窗口」）：根因是 **dsh 的 `subagent` 成功结果
  形状变了**——v0.3.0 之前是 `{kind:'activation', subagentId}`，当前是 `{kind:'activation', name}`
  （`dsh-tool-subagent` 的 output schema 只有 `kind` / `name`，childId 在父会话的 `subagent/catalog`
  事件里）。v0.2.9 的 `tools/result` 仍要求 `subagentId` 非空，于是直聊派活时：
  ① 闸门先建好 `doing` + `autoDispatch` 卡；② `tools/result` 收到 activation 但没 id → 误判
  「派发未启动」→ `releasePreparedDispatch` 把卡降级 `todo`；③ 轮询只扫 `todo`，下一轮把同一条卡
  投给该工作区懒创建的**新组长会话** → 新组长再派一个 worker。2026-11-17 的 t-107 就是实例：
  `386cf0ce`（手动切到派单模式的会话）派了 `wharttest-base-w1`（8209c7f8），轮询新建 `ea1b96a2`
  又派了 `wharttest-base-r1`（66fc96a3），两个 worker 同时写 `wharttest/`。
  修法（Host 半 + 单测 + 文档）：
  ① `tools/result` **按 `kind === 'activation'` 放行**，不再要求 `subagentId`；只有非 activation /
    错误 / 取消 / `post-execute` block 才走 `releasePreparedDispatch` 降级（不删卡）。
  ② `handleSubagentDispatch` 接受空 `childId` + `workerName`：prepared 卡保持 `doing`，`assignee`
    先用 name 占位，`workerRunState='running'`，`workerSessionId` 置 null（清掉旧 worker）。
  ③ 新增 `backfillWorkerSessionId()`：从 `subagents.listDescendants(parentSessionId)` 按 name 找
     childId 回填 `workerSessionId`（同父级 name 唯一）；best-effort，失败只 `console.warn`，
     **绝不**因此把卡回退 todo。
  ④ `findTaskByWorker()` 改为**优先认 `workerSessionId`**、老 board 才回退 `assignee`（此前只认
     assignee；name-only 激活时 assignee 是名字，end 找不到卡）。
  ⑤ `subagent/end` 的 `info.parentSessionId` 兜底：id 还没回填时，在该组长名下找唯一一条
    「`autoDispatch='lead-dispatch'` + `doing` + `workerRunState='running'` + `workerSessionId` 为空」
    的卡认领；多于一条不猜。
  测试：`test/host.test.mjs` **+2**（① 当前 dsh 的 name-only activation 保持 doing + catalog 回填 +
  end 收尾；② 无 `subagents` 服务时 end 按 `parentSessionId` 唯一自动卡兜底），`node --test`
  **291 pass / 0 fail**（v0.3.0 基线 289 → 291）。文档：§1.8 / §2 / §4.6 / §5.3 / §8 兼容性行 / §9 同步；
  `lib/client.js` / `presets/taskboard.patch.yml` **未改**（字段口径不变，Client 仍优先读
  `workerSessionId`）。`package.json` 0.3.0 → 0.3.1。升级后需**重启一次 dsh 进程**（Host 半改动）。
  真实验证：重启后跑一条「组长会话直聊 → 派 worker」链路，确认看板卡保持 `doing`、只有一个 worker、
  `workerSessionId` 在 worker 运行期间回填、结束后自动 `done`；t-107 这种**已经**重复的历史卡需要人工
  停掉其中一个 worker 并把 `assignee` / `result` 对齐到保留的那个（代码只管以后不再发生）。

- v0.3.2（组长认定补漏：工作区没有组长 / 组长已归档时，第一个派 worker 的派单会话接管组长）：
  此前 `config.workspaceLeads` 只由轮询懒创建 / `ensure-workspace-lead` 写；用户手动开的
  `taskboard-dispatch` 会话首次直聊派活时不会被登记。于是「工作区没有组长」或「组长已归档」时，
  轮询下一轮仍会新建一个组长窗口——同一个工作区出现两个组长，t-107 的双 worker 事故里也有这一跳。
  修法（Host 半 + 单测 + 文档）：
  ① 派发闸门在卡片准备成功之后、`next()` 之前调用新增的 `adoptWorkspaceLead()`（§1.5 第 11 条）：
    工作区没有映射，或映射指向的组长会话已归档 → 把当前派单会话写进 `config.workspaceLeads`；
    已有未归档的组长映射不抢。
  ② 归档映射接管：先 `dropWorkspaceLeadMapping` + `requeueTasksOfLead(state, oldLead, now, taskId)`
    把旧组长名下 `doing` 任务重排回 `todo`，**正在派发的这张卡除外**（`requeueTasksOfLead` 新增
    `exceptTaskId` 参数），再写新映射；当前卡的 `dispatchedSessionId` / `dispatchedSessionTitle`
    改绑到接管会话。
  ③ 只认 root 会话（`agents.roots()`）：dispatch 预设的子 Agent 即使派活也不接管工作区。
  ④ 接管是 best-effort：失败只 `console.warn`，不阻断派发；只打开派单会话、不派 worker 不会接管。
  测试：`test/host.test.mjs` **+4**（无映射 → 首个派发者成为组长；归档映射 → 替换 + 旧任务重排 +
  当前卡改绑；活组长 → 不抢；非 root 派单子 Agent → 不接管），`node --test` **295 pass / 0 fail**
  （v0.3.1 基线 291 → 295）。文档：§1.5 / §1.8 / §4.6 / §8 手动会话风险行 / README 同步；
  `lib/client.js` / `presets/taskboard.patch.yml` **未改**（纯 Host 行为）。
  `package.json` 0.3.1 → 0.3.2。升级后需**重启一次 dsh 进程**。
  真实验证：重启后在一个没有组长的测试工作区手动开「任务看板 · 工作区组长（自动）」会话 → 直聊派活
  → 看板卡保持 `doing`、组长条显示该会话、轮询不再新建组长窗口；归档旧组长后再派一次 → 映射替换、
  旧任务回到待开始、当前卡改绑到新组长。

- v0.3.3（可拆任务的并行 fan-out：组长可以一次派多个 worker，最后合并）：
  此前组长对一条任务默认只派一个 worker，任务再可拆也是串行；单 worker 的墙钟已经压不动。
  本版把「先拆片、再并行、最后合并」写进组长 persona 与派发文本：
  ① 收到任务后先判断是否可拆成 ≥2 个**写域不相交**的独立片；可拆则出切片表（片名 / 写域 /
     验收标准 / 依赖），在**同一轮**为每片各派一个 `subagent`；不可拆 / 写域重叠则回到单 worker。
  ② 切片 worker 的 `description` 互不相同并带父任务 id（例如「t-107 切片 A · 内核 Context」）；
     **prompt 不得出现父任务 id / 标题**，也不得写行首「任务 id：t-N」/「看板任务：t-N」——
     宿主 lead-intent 是全文匹配，第一片会被误认成父卡 worker。切片靠片名 / 写域 / 验收标准自包含。
  ③ 父卡保持 `doing`；每片各拿一张宿主自动卡（`source='agent'` + `autoDispatch='lead-dispatch'`），
     由 `subagent/end` 自动 done。收到切片完成通知先 `taskboard_list` 核对本批是否都完成；全部完成后
     再做一次合并/验证：只读能收尾的自己复核；需要写文件集成 / 解冲突 / 跑全量测试就派 merge worker；
     合并/测试通过后再 `taskboard_update` 父任务 done + result。任何一片失败只打回该片，父卡保持 doing。
  ④ 并发 2–4 个，只并行最长路径上的片，切片别太碎（每片至少几分钟）；写域不相交是硬条件。
  ⑤ 派发文本 `buildDispatchText()` 同步加了一句 fan-out 提示（可拆任务一次派多个、切片 prompt
     不要出现父任务 id / 标题），轮询投递的组长也能看到。
  测试：`test/host.test.mjs` **+1**（切片 `description` 带父 id、prompt 不含父 id/title 时，
  lead-intent 不会把父卡认领走；另在 `buildDispatchText` 用例里断言 fan-out 提示），
  `node --test` **296 pass / 0 fail**（v0.3.2 基线 295 → 296）。文档：§1.3 / §1.8 / §6 第 6c 条 /
  §8 fan-out 风险行 / README 同步；`lib/client.js` **未改**；`presets/taskboard.patch.yml` 只改 persona。
  `package.json` 0.3.2 → 0.3.3。升级后需**重启一次 dsh 进程**（persona + Host 派发文本都是启动期加载）。
  已知边界：写域隔离只是 persona 约束（不是文件锁），切片自动卡会各自触发完成回执（父卡结论才是最终）；
  没有硬性的 `dependsOn` / `batchParent` 字段。真实验证：重启后拿一个可拆任务，确认组长在同一轮
  派 ≥2 个 worker、父卡保持 doing、切片各自 done、合并/验证后父卡 done；对比 1 vs 3 worker 的墙钟
  与合并耗时，再决定并发上限。

- v0.3.4（逻辑加固 + 看板视觉与交互升级）：
  ① **派发闸门防误认领**：`canReuseMentionedTask`、`noteLeadDispatchIntent` / `takeLeadDispatchIntent`、
    `findPendingDispatchCard` 均增加 `workerRunState` 守卫（`workerRunState === 'running'` 或 `needsUser === true`
    的任务不可被后续验证子 Agent 或其它派发抢占；`workerRunState === 'failed'` 重派仍允许复用原卡）。
  ② **并发 fan-out 切片防误吞与精确结算**：`dispatchMentionsTask` 在 `description` 含 `t-N` 且 `prompt` 不含
    `t-N` 时直接返回 `false`（防止短父标题子串触发 `lead-intent` 吞掉切片卡）；`backfillWorkerSessionId` 改为倒序
    查找同名 child 并优先选未绑定的 `childId`；`handleSubagentEnd` 在 `workerSessionId` 尚未回填时先按
    `info.name` 或 `subagents.listDescendants(parentId)` 反查 `workerName` 匹配 `candidate.assignee`，支持多张
    并发切片自动卡各自精确置 `done`。
  ③ **模型工具同步与 `lastError` 开放**：`taskboard_update` 开放 `lastError` 字段（传空串可清空）；三个模型工具
    `execute()` 入口统一调用 `reloadBoardIfStale(rt)`；`deliverBoardTask`、`answerTask`、`flushReceipts`
    在 `await` 之后重新按 ID 从 `rt.state` 取任务引用；对齐 `presets/taskboard.patch.yml` 中并发切片与
    `team_task_*` 的提示词规则。
  ④ **客户端交互与视觉优化**：待开始列「全部派发」支持依次派发列内全部 `todo` 任务；手动「刷新」按钮补齐
    `busy='refresh'` 状态；右栏 `BoardTab` 组长条计入 `needsUser` 任务的工作区；升级看板泳道底槽、卡片左侧
    `3px` 状态色条、新建区卡片化表面与亮/暗色主题自适应样式。
  测试：`test/host.test.mjs` **+4**、`test/client-render.test.mjs` **+1**，`node --test` **301 pass / 0 fail**
  （v0.3.3 基线 296 → 301）。`package.json` 0.3.3 → 0.3.4。

- v0.3.5（重构组长任务拆分闭环：`parentTaskId` 子卡关联 + 抑制切片回执轰炸 + 只读探查与同目录隔离纪律）：
  ① **子卡关系与正向识别（`parentTaskId`）**：任务模型与 `taskBrief` 新增 `parentTaskId`（顶层任务 `null` / `''`），
    `taskboard_list` 支持 `{parentTaskId}` 过滤、`taskboard_add` 支持可选 `{parentTaskId}`。派发闸门新增
    `父任务：t-N` / `父卡：t-N` 显式子卡前缀识别，并在新建自动卡时从 `父任务`、`description` 或未复用的
    `看板任务：t-N` 自动关联 `parentTaskId`；已拥有未归档子卡的父卡不再被 `看板任务：t-N` 引用抢占，彻底移除
    「切片 prompt 严禁出现父任务 id / 标题」的脆弱文字禁区。
  ② **抑制切片回执轰炸 + 归档接管防重**：`selectReceiptTasks` 排除 `autoDispatch==='lead-dispatch' && parentTaskId`
    非空的内部自动子卡，子卡完成不再反复唤醒主会话，只在父卡最终 `done` 时发一次汇总回执；`requeueTasksOfLead`
    在组长归档失效时直接归档未完成的内部自动子卡，仅把顶层父任务重排回 `todo`，防止新组长把旧切片当独立任务重复执行。
  ③ **消除唤醒竞态**：`registerLeadAutoHooks` 的 `subagent/end` 改为同步执行 `handleSubagentEnd` 前半段
    （`done` 状态与落盘在事件发射期同步完成），消除父会话唤醒后 `taskboard_list` 读到旧 `doing` 状态导致漏收尾的竞态；
    组长合并阶段通过 `parentTaskId` 子卡查询与父卡 `assignee='merging'` 幂等防重。
  ④ **修正组长与 Worker 拆分纪律**：组长拆片前允许并要求先用只读工具摸清目录与共享契约文件，按依赖分波次（Wave）
    并行同层无依赖切片；明确同目录并行切片禁止 git 写操作、禁止装依赖、禁止全仓格式化/全量构建（留给合并验证阶段）；
    统一直聊 fan-out 先建总父卡再派切片的落账闭环。
  ⑤ **看板 UI 父子联动**：子卡带虚线左缘次级卡片样式，详情浮层头部支持一键跳回父任务，父任务详情展示子任务完成进度与跳转列表。
  `package.json` 0.3.4 → 0.3.5。

- v0.3.6（新增看板「设置」按钮与面板 + 归档自动删除分钟数可配置化）：
  ① **Host 配置与清理逻辑**：`config` 新增 `archiveRetentionMinutes`（默认 `30` 分钟，范围 `0..10080` 分钟，`0` = 不自动删除）；
    `pruneArchivedTasks(state, now, retentionMs)` 默认读取 `state.config.archiveRetentionMinutes`，`set-config` 更新该值时立即执行一次过期归档清理并落盘。
  ② **Client 设置按钮与面板**：右栏看板（`BoardTab`）与左栏平台看板（`PlatformBoard`）顶部操作栏新增「设置」按钮，点击展开设置面板，支持一键选择常用保留期（不自动删除 / 5 / 15 / 30 / 60 / 120 / 360 / 1440 分钟）或输入自定义分钟保存。
  `package.json` 0.3.5 → 0.3.6。

- v0.3.7（将顶部「间隔」与「派发到」选择器统一收纳进「设置」面板）：
  精简右栏看板与平台看板的顶部操作栏（仅保留轮询启停、刷新、一键归档与「设置」按钮），把「轮询间隔」与「派发到」两个低频下拉配置一并移入 `.tb-settings` 设置面板，与「归档任务自动删除时间」同处管理。
  `package.json` 0.3.6 → 0.3.7。

- v0.3.8（精简顶部标题区：移除标题下方的轮询状态副标题）：
  移除右栏看板（`BoardTab`）与平台看板（`PlatformBoard`）顶部标题「任务看板」下方的 `.tb-sub` 轮询状态副标题（`· 工作区 · 每 15s 轮询 · 上次检查 ...`），使看板顶栏更加干净利落。
  `package.json` 0.3.7 → 0.3.8。

- v0.3.9（修复实战派发串行度、轮询任务 `workerRunState` 残留与失败子卡接管）：
  ① **同工作区后台执行串行保护（`hasActiveWorkspaceExecution` + `lead-worker-busy`）**：`routeWorkspaceLead` 在组长对话 `idle` 时继续检查该工作区是否已有 `doing` 任务正在跑后台 worker 或处于组长待验收/合并阶段（排除 `needsUser` 等待回复任务与已 `failed` 自动卡，带 30 分钟陈旧兜底）；若有则保持后续 `todo` 任务在待开始列排队（写 `lead-worker-busy`），防止组长一结束派单轮次就把同工作区多条任务连环强塞进 `doing` 撞车（手动「立即派发 `force:true`」仍可强插）。
  ② **轮询任务与终态 `workerRunState` 收敛**：`handleSubagentEnd` 对不带 `autoDispatch` 的轮询/人工任务仍不自动置 `done`，但会同步将其匹配的 `workerRunState:'running'` 收敛为 `'ended'` / `'failed'`；`applyTaskUpdate(done/archived)`、`archiveDoneTasks` 与 `normalizeTask` 读盘归一化同步将终态任务上残留的 `'running'` 收敛为 `'ended'`。
  ③ **失败子卡续做直接复用接管（消除僵尸 `doing` 子卡）**：`prepareLeadDispatch` 允许显式 `任务 id：t-子卡`（即使同时带 `父任务：t-N`）优先复用并覆盖接管失败子卡；`presets/taskboard.patch.yml` 补充「worker 会话爆上下文/报错不可恢复需换新 worker 续做时，行首写 `任务 id：t-子卡` 复用原卡或先归档废卡，且超大文件点名行区间读取」纪律。
  `package.json` 0.3.8 → 0.3.9。

- v0.4.0（架构演进第一步：`dependsOn` 显式任务依赖 + 组长轻写快慢分流 + 失联 `doing` 卡自动巡检自愈）：
  ① **显式任务依赖（`dependsOn: string[]`）**：任务模型、`taskBrief`、`taskboard_add` / `taskboard_update` / `add-task` / `update-task` 新增 `dependsOn`（最多 16 条，建/改时校验目标存在且用 `hasDependencyCycle` 拒绝自环与传递环 → `conflict`；已被归档自动淘汰清理的历史前置 id 视为已满足，不死锁后置任务）。`selectDispatchCandidates` 自动过滤存在未完成前置依赖（`todo` / `doing`）的任务，`dispatch-now` 指向未满足前置依赖的任务返回 `conflict`；客户端新建区、编辑框与详情浮层支持设置、展示并点击跳转前置依赖卡。
  ② **组长轻写模式与快慢分流（Fast-path vs Worker-path）**：`presets/taskboard.patch.yml` 为 `taskboard-dispatch` 开放 `write: true, edit: true`（继续不挂 `pwsh`/`bash` 终端）；组长对 ≤2 个文件且无需终端测试/构建的纯文档/配置/胶水小活直接 `edit/write` 当轮置 `done`（直聊小活先 `taskboard_add` 建卡留痕），需跑命令验证或大范围改代码的重活物理强制走 `subagent` worker。
  ③ **失联 `doing` 卡自动巡检自愈（`reconcileOrphanedDoingTasks`）**：启动期（`apply`）与轮询 `tick`（带 `ORPHAN_GRACE_MS = 60s` 启动宽限）巡检 `doing + workerRunState==='running'` 任务（启动期额外回收超时无 worker 的陈旧顶层 `doing` 卡）：发现执行会话已失联不存在时，**顶层任务自动回退 `todo` 重新排队接单**（保留原备注与结论），**内部切片子卡（`autoDispatch==='lead-dispatch' && parentTaskId` 非空）标 `workerRunState='failed'` + `lastError` 并在组长空闲时自动发恢复提醒交组长续做**。
  `package.json` 0.3.9 → 0.4.0。

- v0.5.0（架构演进第二步：Git Worktree 物理隔离真并发 + 自动软链依赖 + `taskboard_merge_worktree` 三路合入）：
  ① **Git Worktree 物理级并发隔离（`config.worktreeIsolation`，默认 `true`）**：在看板「设置」面板可随时开关。开启且目标工作区为拥有 `HEAD` 提交的 Git 仓库时：
    - 派发闸门（`tools/pre-execute`）自动在 `$DSH_HOME/storages/dsh-taskboard/worktrees/<repoSlug>/<taskId>` 创建独立 Git Worktree 与临时分支 `taskboard/<taskId>`（记录 `worktreeBaseCommit`），并将主仓存在的 `node_modules` / `.venv` / `venv` 通过目录 Junction 自动软链进 Worktree（免重装依赖即可在隔离目录内直接跑单测与类型检查）；自动改写 `subagent` 的 `cwd` 参数并注入隔离工作树说明（合并验证 worker `assignee==='merging'` 及只读审查 worker 自动跳过隔离、直接在主工作区执行）。
    - 同工作区无 `dependsOn` 依赖的多条顶层 `todo` 任务与同一父任务的多个并行切片均支持各自独占独立 Worktree **真并发执行**（单工作区最多 `MAX_CONCURRENT_WORKTREES = 4` 路并发 worker）；非 Git 目录或关闭开关时自动无感回退单目录串行保护。
  ② **无损三路合入与自动回收（`taskboard_merge_worktree` 工具 + 自动收尾/清理）**：
    - 新增第 4 个模型工具 `taskboard_merge_worktree {id, cleanup?, discardOnly?}`：先安全卸载 Junction 软链（绝不触碰主仓依赖文件），将 Worktree 内未提交改动快照提交至临时分支后，以 `git diff --binary --full-index -U1 <base>..<wtHead>` + `git apply --check` 原子预检并 `git apply` 无损合入主工作区（兼容主工作区含未暂存改动或前序切片改动，不污染主分支 commit 历史、不留冲突标记），成功后自动移除 Worktree 目录与临时分支；若遇真实代码冲突则主工作区毫发无损并返回 `conflict:true` 及冲突文件列表供合并 worker 处理。
    - 直聊顶层自动卡在 `subagent/end (completed)` 时自动尝试三路合入并回收 Worktree；任务归档、回退 `todo`、删除或过期清理时自动兜底回收残留 Worktree 与临时分支。
  `package.json` 0.4.0 → 0.5.0。

- v0.5.1（优化组长与 Worker 沟通汇报风格：去八股表格与内部黑话，强制极简“说人话”）：
  ① **组长对话与看板 `result` 去八股化（`presets/taskboard.patch.yml` + `lib/index.js` `buildDispatchText` / `buildReceiptText`）**：
    - 移除旧提示词中诱发模型画大表格与自证邀功的表述（如“一段大白话在详情里很难读”“强制小标题 + `| 表格 |`”“用户不看你对话”）；
    - 新增「沟通与汇报铁律」：**中间派单与切片过渡轮次对话限 1～2 句自然人话**（只说哪块已完成、下一步干什么，禁画表格、禁列行数）；读文件核验静默完成，**严禁输出「我已做的取证」等自证流水账及 `W1/W2/assignee=merging/worktreePath` 等内部调度黑话**；
    - 看板 `result` 统一改为 **「第 1 行一句话人话结论 + 3～5 条精炼要点」**（非必要不画表格，确保主会话回执前 200 字截取直接是清晰人话）。
  ② **Worker 回报限流减重**：`taskboard-worker` 回报限制在 5～10 行内（首行结果与测试通过数 + 改动文件与退出码），禁止贴整屏 PASS 日志与长篇推导，大幅降低多轮上下文 Token 消耗。
  `package.json` 0.5.0 → 0.5.1。

- v0.5.2（修复「worker 结束但卡片没动、外部完全看不出原因」的完成回写可见性）：
  ① **异常可见化**：`taskBrief` 新增 `lastError`（`TASK_LIST_OUTPUT_SCHEMA` / `TASK_ONE_OUTPUT_SCHEMA` 同步，
    共 **15 个已声明键**），`taskboard_list` / `taskboard_update` 渲染「最近异常：…」；看板卡片在 `lastError` 非空时挂
    `data-lasterror="true"` 小红点（纯 CSS `::after` 绝对定位，不改卡片结构 / 高度），详情浮层基本信息新增
    「最近异常」行（i18n `detail.lastError`，中英双份）。aborted 中断、直聊卡合入冲突、兜底认领失败这类
    「卡片停在 doing + 只有 lastError」的异常，从此对组长与用户都一眼可见。
  ② **兜底认领放宽 + 不再静默**：`handleSubagentEnd` 的兜底候选不再要求 `workerRunState==='running'`，
    改为「`autoDispatch='lead-dispatch'` + `doing` + `sessionId===parentSessionId` + `workerSessionId` 为空或等于
    本次 `childId`」，再按 `info.name` / `assignee` 精确匹配（多候选无法区分时仍不猜）；匹配不到卡片、但该组长名下
    确实还有 `doing` 的自动卡时，用 `recordLeadAutoError` 记一条含 `childId` / `name` / `parentId` / `stopReason` /
    卡 id 的明确告警（`console.warn` + `Snapshot.leadAuto.lastError`），不再静默 return。
  ③ **卡住自动卡一次性提醒**：`reconcileOrphanedDoingTasks` 新增识别「`doing` + `autoDispatch='lead-dispatch'` +
    `workerRunState ∈ {'ended','failed'}` + 超过 `ORPHAN_GRACE_MS` 未更新」的自动卡；所属组长会话在线且 `idle` 时
    发一条「卡住提醒」（卡 id / 卡在哪一步 / `lastError` 摘要 / 提示 `taskboard_update` 置 done 或先
    `taskboard_merge_worktree` 处理合入），**绝不自动改状态**；rt 内存 Set（键 = 任务 id + `updatedAt`）去重防刷屏，
    组长忙 / 离线时不发也不标记，下次 idle 仍会提醒。
  ④ **尊重显式主工作区指令**：`shouldSkipWorktreeForDispatch` 识别 `不建隔离工作树` / `不要建隔离工作树` /
    `不要隔离工作树` / `不要使用隔离工作树` / `直接改主工作区` / `在主工作区执行` / `[主工作区]` 等措辞（正则容错；
    「不要删除隔离工作树里的文件」这类否定对象不同的句子不会误命中，仍按隔离执行）。
  ⑤ **隔离工作树合入改为逐文件判定（t-209 事故根因：`pages/system-management.html` 被前序切片改过，整份补丁一次判定就误判冲突、卡片停在 doing）**：
    `mergeAndCleanupTaskWorktree` 不再对整份补丁一次性 `git apply --check`，改为把补丁按 `diff --git` 头切成文件级
    补丁（保留 binary / rename 段，空 diff / 单文件不退化），逐文件先跑 `git apply --check --reverse`：通过 = 主工作区
    已存在该改动（alreadyApplied）→ 跳过、不重复应用；其余文件拼成子集补丁，`git apply --check` 通过才应用，成功
    后照旧清理工作树并返回 `merged:true`，summary 注明「N 个文件已在主工作区存在，仅补入 M 个」；子集里仍有文件
    失败 → 维持原冲突语义（主工作区不动、保留工作树、返回 `conflict:true` + `conflictFiles`），摘要标出哪些文件其实
    已在主工作区；全部 alreadyApplied → 视为成功合入（`merged:true`）只回收工作树，卡片不再留在 doing。
  测试：`test/host.test.mjs` **+7**（taskBrief/渲染 lastError、卡住一次性提醒、显式主工作区措辞、宽松兜底认领、
  逐文件合入 3 条：全已应用 / 部分已应用 / 真冲突）、`test/client-render.test.mjs` **+1**（卡片小红点 + 详情「最近异常」行）；
  `node --test` **325 pass / 0 fail**（v0.5.1 基线 317 → 325：`host.test.mjs` 204 → 211、`client-render.test.mjs` 98 → 99）。
  `package.json` 0.5.1 → 0.5.2（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.5.3（「待处理」派生列：用户提问 + 阻塞卡，t-149）：
  ① **看板「待你处理」第五列升级为「待处理」派生列**（`lib/client.js`；仍然不是 status，任务数据不迁移）：
    判定集合 = 提问卡（`needsUser === true` 且未归档）+ 阻塞卡（`status === 'doing'` 且 `lastError` 非空：
    合入冲突 / worker 结束异常 / 执行会话失联）。平台看板最左列标题改 `column.attention`
    （待处理 / Needs attention，i18n 中英双份），`data-needs="true"` 仍驱动五列网格；两类都没有时
    整列不渲染（看板回四列）。列内提问在前、阻塞在后，各自按 `updatedAt` 倒序。
  ② **两类卡视觉可区分、交互不丢**：提问卡沿用 v0.2.2 的 `.tb-needs-card`（问题两行 + 「处理」按钮 +
    红点），行为不变；阻塞卡复用 `Card`（原有操作按钮 / 「详情」/「对话」全保留），加
    `data-attention="blocked"` 警示色左缘 + `attention.blocked`（阻塞）角标 + `lastError` 首行摘要
    （`.tb-card-attn-text` 单行省略、`title` 兜全文；完整文本仍看详情「最近异常」行，v0.5.2 已实现）。
    两类卡都不在普通四列里重复；右栏看板没有第五列，顶部固定条（`.tb-needs`）保持只列提问卡、
    不混入阻塞卡，阻塞卡在右栏仍留在「进行中」并保留 v0.5.2 小红点。
  ③ **纯函数**：`attentionTaskKind` / `attentionTasks` / `withoutAttention` / `lastErrorSummary`
    （导出到 `__test`；`needsUserTasks` / `withoutNeedsUser` 行为不变，供右栏条 / 角标沿用）。
  ④ **样式**：阻塞卡警示色左缘 + 摘要单行省略；`@media (max-width:1180px / 620px)` 沿用现有降列规则
    （五列 → 2 列 → 1 列），不引入横向溢出。
  测试：`test/client-render.test.mjs` **+4**（只有提问卡 / 只有阻塞卡 / 都没有 / 两类同时存在时
  提问在前），并同步更新受影响的列数断言（默认夹具含 doing + `lastError` 的 t-3 → 平台看板 5 列）；
  `node --test` **329 pass / 0 fail**。
  `package.json` 0.5.2 → 0.5.3（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.5.4（看板 UI 精简：归档列默认隐藏 + 右栏看板接入「待处理」列）：
  ① **「已归档」列默认隐藏**（`lib/client.js` / `docs/architecture.md` §5.1.1 第 6 条 / §5.2 第 4 条）：
    两块看板顶部操作栏各加一个「显示归档（N）」/「隐藏归档（N）」开关（i18n `archive.show` /
    `archive.hide`，中英双份、带当前归档条数，`aria-expanded` 表达展开状态），默认不渲染归档列
    （含原有重新打开 / 删除操作，点开后照旧）；开关状态只存组件本地 state，**不写 config**。
    网格按可见列数收缩：`.tb-board[data-archive="false"]` → 3 列，与 `data-needs="true"` 组合 → 4 列；
    平台看板 `≤1180px` / `≤620px` 的 2 列 / 1 列响应式把新属性组合一并覆盖；右栏 `data-layout="medium"`
    （560–900px）补一条同级 `.tb-page[data-layout=medium] .tb-board[data-needs=true][data-archive=false]`
    保持 2 列——**不留空列、不横向溢出**。
  ② **右栏看板「待处理」列**（§1.9 第 3 条 / §5.2 第 3 条）：`NeedsColumn` 接进右栏 `BoardTab` 的
    wide `.tb-board` 与窄 `.tb-lanes` 两套布局，排在最前、仅非空时渲染；提问卡 + 阻塞卡
    （`doing` + `lastError`）都不再出现在普通列——右栏原先用 `withoutNeedsUser`，改 `withoutAttention`。
    顶部固定条 `NeedsBanner`（`.tb-needs`，唯一读 `bind.needsUserTasks` 的组件）随之删除，
    提问卡统一在列内「处理」按钮 / 详情浮层处理（回答流程不变）；`column.needsUser` 文案键与
    `bind.needsUserTasks` 字段一并移除（`needsUser.badge` 角标文案保留）。
  ③ **列数组合**：平台看板最多 4 列（待处理 + 待开始 + 进行中 + 已完成，归档隐藏）/ 5 列（展开归档）；
    右栏 wide 同口径，窄 `.tb-lanes` 最多 5 条 lane；列头仍是单行省略，不挤爆。
    测试：`test/client-render.test.mjs` **+4**（归档开关默认隐藏→展开→收起、右栏待处理列/阻塞卡不在进行中、
    无待处理卡时退回普通列、归档网格与中英开关文案），并同步更新受影响的列数 / 文案断言
    （右栏 4→3 lane / wide 4→3 列、平台 5→4 列、归档卡默认不渲染等）；
    `test/client-bind-writeback.test.mjs` 去掉已删除的 `needsUserTasks` bind 字段；
    `node --test` **333 pass / 0 fail**（v0.5.3 基线 329 → 333）。
  ④ `package.json` 0.5.3 → 0.5.4（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）；README 同步一句。
- v0.5.5（组长提示词补「复用优先」的 token 经济规则）：
  ① `presets/taskboard.patch.yml` 增加一段：同一张卡的返工、补充要求、同一批文件的后续小步，优先 `send_message`
    复用原 worker（省一次重读；本仓库对照实验：同一段代码的追问答，复用组成本约为新开组的 1/8，整条任务约省 40%）；
    独立任务 / 并行切片 / 原 worker 上下文过载时才新开。
  ② `package.json` 0.5.4 → 0.5.5（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。
- v0.5.6（窄栏看板头部一行化）：右栏看板在窄布局（`data-narrow=true`）下不再把标题与操作按钮拆成两行——
  `.tb-head` 保持单行 flex（`align-items:center`），`.tb-head-side` 按钮间距收紧到 6px，空间不够时自动折行；
  平台看板头部不变。`package.json` 0.5.5 → 0.5.6（`PLUGIN_VERSION` 兜底值同步）。
- v0.5.7（卡片「执行中」加载动画）：
  ① **Host**（`lib/index.js`）：`buildSnapshot()` 新增运行时字段 `runningSessions`（§3.2）——
    `collectRunningSessions(agents, state)` 收集此刻 `status === 'running'` 的会话 id 去重列表：
    `agents.roots()` 里 running 的根会话 + 所有任务里 `workerSessionId` 非空且
    `agents.get(id)` 为 running 的 worker 会话（worker 不在 `agents[]` 里，必须按 id 查）。
    纯运行时视图：不落盘、不改任务模型、不改状态机 / RPC 语义；无 agents 服务时是 `[]`。
  ② **Client**（`lib/client.js`）：两块看板（`BoardTab` / `PlatformBoard`）把
    `snapshot.runningSessions` 转成 Set 放进共享 `bind`，`Card` 判定
    `status === 'doing' && task.workerSessionId 在 runningSessions 里` 时在标题文字前渲染
    `span.tb-card-spinner`（`role="status"`、`aria-label` = `card.running`）；不活跃时**完全不渲染**
    （不占位、不改卡片高度）。CSS：10px 圆环 + `.8s` 线性旋转，
    `prefers-reduced-motion: reduce` 放慢到 2.4s。i18n 新增 `card.running`（执行中 / Running）。
    旧 Host 没有该字段 → 空集，不渲染也不报错。
  测试：`test/host.test.mjs` **+1**（根会话 running 进列表、worker running / idle / 查不到 /
  无 `workerSessionId` / 同 worker 去重 / 无 agents 服务 / get 抛错降级）、
  `test/client-render.test.mjs` **+2**（右栏看板与平台看板各一条：doing + worker 在 runningSessions
  才有 spinner、不活跃不占位；`runningSessions` 为空 / 缺字段时都没有），
  `node --test` **336 pass / 0 fail**（v0.5.4 基线 333 → 336）。
  `package.json` 0.5.6 → 0.5.7（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.5.8（执行中动画换成旋转六角星）：
  ① 卡片「执行中」指示从 10px 圆环改为 11px SVG 六角星（`viewBox="0 0 16 16"`、`fill: currentColor`、
     `animation:tb-spin 1.1s linear infinite`）；`prefers-reduced-motion: reduce` 放慢到 3s。
  ② 判定条件不变（`doing` + `workerSessionId` 在 `snapshot.runningSessions` 里）；测试同步更新 CSS 断言。
  `package.json` 0.5.7 → 0.5.8（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。
- v0.5.9（执行中六角星改为跟随文字色）：
  ① `.tb-card-spinner` 的 `color` 从主题强调色改为 `currentColor`——浅色主题下是黑、深色主题下是白，跟卡片标题文字一致；
     动画、尺寸、判定条件都不变。
  ② `package.json` 0.5.8 → 0.5.9（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。
- v0.5.10（组长复用 worker 对话时新卡片也能绑定对话）：
  ① **Host 观察 `send_message`**（§1.8 / §2）：v0.5.5 的复用优先提示词让组长用 `send_message` 把后续小步发回原
     worker；这条路径不经过 `subagent` 闸门，以前新卡片的 `workerSessionId` 永远为空，卡片「对话」只能回退到
     组长会话（在组长对话里看板时更会报「执行对话已失效」）。现在 `tools/result` 在 `send_message` 成功后用
     `subagents.resolveName` 解析目标会话，按「显式任务 id → assignee → 标题 → 唯一可绑卡 → send 后新建的唯一卡」
     选一张 doing 卡绑定；多个候选含糊时不绑。`send_message` 先于建卡时记进程内意图
     （`LEAD_SEND_BIND_TTL_MS = 10 分钟`），`taskboard_add` / `taskboard_update` 置 doing / 轮询投递后补绑。
  ② **`subagent/end` 收尾优先级**：先认领还在 doing 的同会话卡片（`findDoingTaskByWorker`），再回退原来的
     auto 卡查找；避免同一个 worker 既挂在旧 done 卡、又绑着新 doing 卡时，新结论把旧卡结论覆盖。
  ③ **Client 当前会话提示**：候选链只剩当前会话时不再出 `openSession.stale`「执行对话已失效」，改为中性提示
     `openSession.current`「这张任务就在当前对话里，无需跳转」（`data-tone=ok`）；只有候选链为空才是 stale。
  ④ **提示词**：复用同一 worker 处理**新任务**时，要求组长先 `taskboard_add` 建新卡并置 doing、消息带
     「任务 id：t-N」或卡片标题，宿主据此绑定复用的 worker 会话。
  测试：`test/host.test.mjs` **+5**（send_message 绑定 / 显式任务 id 只绑指定卡 / 先发消息后建卡补绑 /
  复用结束不污染旧卡 / 同级对话不误绑）；`test/client-render.test.mjs` 更新当前会话用例
  （`openSession.current`，不再断言 stale）。`node --test` **341 pass / 0 fail**。
  `package.json` 0.5.9 → 0.5.10（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.5.11（合入改为逐文件三方合并：绝不覆盖或删除主工作区未提交文件）：
  ① **事故背景**：`taskboard_merge_worktree` 旧实现（v0.5.0 → v0.5.2）用 `git diff <base>..<wtHead>` 生成补丁、
    再按文件 `git apply` 盖到主工作区，区分不了「用户未提交 WIP / 前序切片改动 / 工作树快照遗漏」，
    删除 hunk 会直接落到主工作区未提交文件上（用户两次被误删后手工恢复）。
  ② **新算法（`mergeAndCleanupTaskWorktree` 重写为逐文件三方合并）**：
    base = `git -C <repoRoot> merge-base <ours> <theirs>`（失败回退 `task.worktreeBaseCommit`，再失败按冲突）；
    ours = 主仓 HEAD（仅用于判断主工作区是否仍等于 HEAD）；**合并的「我方内容」取主工作区当前工作树文件内容**
    （前序合入改动与用户 WIP 都参与合并）；theirs = 工作树快照 HEAD；改动清单 =
    `git -C <wtPath> diff --name-status -z --no-renames <base>..<theirs>`（含 A/M/D/T）。
    预检阶段先算好全部动作，任一冲突 → 整次放弃、主工作区零写入：
    - 主工作区文件内容与 theirs 逐字节相同 → alreadyApplied，跳过写入（摘要沿用「N 个文件已在主工作区存在」）；
    - worker 侧新增：主工作区同路径已有文件且内容不同（用户未跟踪文件）→ 冲突、绝不覆盖，不存在才写入；
    - worker 侧删除：仅当主仓 HEAD 有该文件、且主工作区该文件仍逐字节等于 HEAD（干净）才删除；
      主工作区有改动或是未跟踪文件 → 冲突、永不删除（误删回归用例锁死）；
    - 双方都改：`git merge-file -p`（临时文件：ours = 主工作区内容 / base / theirs）文本三方合并，exit 0 写结果；
      冲突 / 二进制（含 NUL）/ `T` 类型变化 / merge-file 报错 → 冲突；
    - 任何落在依赖软链目录（`task.worktreeLinks`，如 `node_modules/` / `.venv/`）下的路径一律按冲突处理，
      绝不读写 / 删除；
    - 写入用 Buffer 原样写（避免换行转换）、best-effort 保留 `100755` 可执行位；本次新增路径（worker 新建文件
      落在主工作区还不存在的新目录，如 `src/newdir/deep.js`）在写入前 `mkdirSync(dirname, {recursive:true})`
      补建父目录，回滚时按「由深到浅」`rmdirSync` best-effort 清掉本次新建的空目录；删除 / 覆盖前再确认文件仍等于
      预检内容，若已变化则回滚已写文件并放弃本次合入（避免覆盖并发写入）。
    严禁整体 `git checkout` / `reset --hard` / `stash` / `clean`，只对本次 worker 改动路径定点
    `writeFileSync` / `unlinkSync`。
  ③ **快照可靠性**：`git add -A` + commit 前确认所有 Junction 已卸载（`task.worktreeLinks` 里仍有 symlink →
    放弃合入、返回 `conflict:true`）；快照提交后在 worktree 内跑 `git status --porcelain --untracked-files=all`，
    非空 → 放弃合入、保留工作树、返回 `conflict:true` + 摘要；冲突 / 失败路径恢复
    `linkWorktreeDependencies`，成功才 `cleanupTaskWorktree`。
  ④ **清理加固（防再次误删）**：`cleanupTaskWorktree` 仅在能证明目录是本仓注册 Worktree 时才
    `git worktree remove --force` / `rmSync`（凭 `<wt>/.git` 指向 `<repo>/.git/worktrees/<name>`
    —— `inferRepoRootFromWorktreeDotGit`，或路径位于名为 `worktrees` 的目录下）；证明不了就只清任务字段
    （`worktreePath` / `worktreeBranch` / `worktreeBaseCommit` / `worktreeLinks`），不删目录。
  ⑤ **契约不变**：`TASK_MERGE_WORKTREE_OUTPUT_SCHEMA` 9 个字段不动，`merged` / `noChanges` / `conflict` /
    `cleaned` / `branch` / `worktreePath` / `conflictFiles` / `summary` 语义不变；`discardOnly`、
    `cleanup:false`、`options.commit!==false` 落盘、冲突时保留工作树全部保留；既有摘要片段
    （「N 个文件已在主工作区存在，仅补入 M 个」、冲突摘要含冲突文件名与「主工作区未被修改」）保持不变。
    工具描述改写为三方合并语义：逐文件三方合并、绝不覆盖 / 删除主工作区未提交文件、冲突时主工作区逐字节不变。
  测试：新增 `test/worktree-merge.test.mjs` **+8**（自带临时 Git 仓库 fixture：无关未提交改动 + 未跟踪文件
  合入后逐字节不变 / 同一文件不重叠改动三方合并两处都在 / 同一文件重叠 → conflict 且主工作区逐字节不变 +
  工作树保留 / worker 删除撞上主工作区未提交改动 → 不删除、conflict（误删回归）/ worker 新增撞上同路径
  未跟踪文件 → 不覆盖、conflict / 全新目录下新增 `src/newdir/deep.js` → 自动补建父目录并合入成功 /
  成功后回收工作树并清空 board 字段 / 干净的已跟踪文件按意图删除）；
  `node --test` **349 pass / 0 fail**（v0.5.10 基线 341 → 349）。
  `package.json` 0.5.10 → 0.5.11（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.5.12（冲突改为「部分合入 + 组长介入」，不再整段放弃）：
  ① **用户反馈**：只要有一个文件冲突就完全不写入，连无冲突文件也被挡掉——冲突应由组长介入处理冲突文件，
    而不是整次放弃。
  ② **新语义（`mergeAndCleanupTaskWorktree`）**：预检后若存在冲突，先把全部无冲突动作应用掉（同样做写入前
    逐字节 drift 复核、写入失败回滚已写文件），冲突文件保持主工作区原样、绝不写入；冲突路径**绝不 cleanup**
    （即使调用方 `cleanup !== false`）、不删工作树、恢复依赖软链，返回 `merged:false` / `conflict:true` /
    `cleaned:false` / `conflictFiles=[...]` / `worktreePath=<wt>`。摘要两种句式：
    - 已合入无冲突文件（N > 0）：`已合入 N 个无冲突文件；M 个文件冲突需组长处理：<列表>；冲突文件在主工作区
      保持原样，隔离工作树保留在 <wt>（手工处理冲突文件后可重跑本工具，或直接 discardOnly:true 回收）`；
    - 一个文件都没写过（N = 0，含「全部文件其实已在主工作区」）：保留原句式
      `合入主工作区检测到冲突（主工作区未被修改）：…；隔离工作树保留在 …`。
    写入失败 / drift 回滚后**不再声称「主工作区未被修改」**，改为「已合入 0 个无冲突文件」+「冲突文件保持原样」。
    无冲突路径完全不变（apply → cleanup → `merged:true`）。组长处理完冲突文件后重跑本工具即可完成合入与回收
    （文件内容已与工作树版本一致 → alreadyApplied → 幂等成功并回收工作树）。
  ③ 工具描述与 §4.4 工具表同步为「冲突时无冲突文件先合入，冲突文件保持主工作区原样并保留工作树，交组长处理」。
  测试：`test/worktree-merge.test.mjs` **+2**（一个文件干净 + 一个文件冲突 → 干净文件已合入、冲突文件逐字节不变、
  `conflict:true` / `cleaned:false`、工作树保留、摘要含「已合入 1 个无冲突文件」与「冲突需组长处理」；
  冲突后模拟组长处理冲突文件 → 重跑 `merged:true` / `cleaned:true` 并回收工作树）；
  `node --test` **351 pass / 0 fail**（v0.5.11 基线 349 → 351）。
  `package.json` 0.5.11 → 0.5.12（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.6.0（直连 Worker 执行模式 + 内置 MCP Server `/taskboard/mcp` + 零依赖 stdio 桥接脚本 `bin/mcp-stdio.mjs`）：
  ① **直连 Worker 引擎（绕过 DSH 组长，消灭双大脑，供 Claude Code / 反重力直接当执行手脚）**：
    - `autoDispatch` 扩展支持 `'direct-worker'`（`DIRECT_WORKER_AUTO_MARK`），新增任务字段 `autoMerge`（默认 `true`）；
    - 新增 `dispatchDirectWorkerTask` / `followupDirectWorkerTask` / `settleDirectWorker` / `waitDirectTasks` / `registerDirectWorkerHooks`：
      建卡后按需自动挂载 Git Worktree 与依赖 Junction 软链，直接通过 `sessionController.create({cwd: worktreePath || cwd, agentPreset:'taskboard-worker'})` 启动纯执行者会话（无 `subagent` 工具、零套娃风险）；
      监听全局 `session/event`（抓取最后一条非空 `assistant/message` 与 `turn/end`）+ `agent/status`（`idle`）+ `agent/error` + `agent/disposed`（辅以 `whenIdle()` 兜底），Worker 结束自动写回 `result`、按 `autoMerge`（默认 `true`）执行逐文件三方合入并清理 Worktree，再置 `done`（若遇真实冲突则无冲突文件先合入、冲突文件保持原样并保留 Worktree、卡停在 `doing` + 写 `lastError`）；
    - `selectReceiptTasks` 自动排除 `direct-worker` 卡（不打扰 DSH 主会话），`reconcileOrphanedDoingTasks` 对失联 `direct-worker` 卡标 `failed` 而不回退 `todo`（绝不让 DSH 组长抢单）。
  ② **内置 Streamable HTTP MCP Server（`POST /taskboard/mcp`）+ stdio 桥接（`bin/mcp-stdio.mjs`）**：
    - 在现有 `/taskboard` loopback HTTP 路由内直接提供零依赖 MCP JSON-RPC 2.0 端点（支持 `initialize` / `notifications/*` / `ping` / `tools/list` / `tools/call`），暴露 `dispatch_worker`、`wait_tasks`、`get_task`、`list_tasks`、`followup_worker`、`merge_worktree` 6 个工具；
    - 同步开放 `dispatch-worker`、`followup-worker`、`wait-tasks`、`merge-worktree` 四个标准 RPC 端点，并在 `package.json` 暴露 `dsh-taskboard-mcp` CLI（`bin/mcp-stdio.mjs`）供只支持 stdio 的 MCP 客户端一键接入。
  `package.json` 0.5.12 → 0.6.0（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.6.1（看板「设置」内新增 MCP 配置一键复制，自动探测当前 DSH 端口与本机桥接脚本路径）：
  ① Host：`handleHttp` 自动从真实请求 `req.socket.localPort`（及 `Host` 头端口兜底）捕获运行时监听端口并存入 `rt.mcpPort`；`buildSnapshot` 新增只读元信息 `mcp: { endpointPath, port, url, stdioBinPath }`（纯运行时视图，不落盘）。
  ② Client：`SettingsPanel`（右侧栏看板与平台看板共用）新增「MCP 接入」区块，自动回填当前在线的 `/taskboard/mcp` 地址与本机 `bin/mcp-stdio.mjs` 绝对路径，支持切换 **HTTP JSON（Antigravity / 通用）**、**Claude Code 命令**、**stdio 桥接 JSON** 三种配置模板，提供「复制地址」与「复制配置」一键复制按钮（`navigator.clipboard` + `textarea` 回退）。
  `package.json` 0.6.0 → 0.6.1（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.7.0（看板全局 Worker 模型热切换 + 重试卡死秒级自救）：
  ① **根因解决**：DSH `dsh-agent-loop` 在单步 `while(true)` 重试循环里锁死旧模型，`dsh-llm-retry` 遇不可用模型时会反复死磕旧模型。现新增持久化配置 `config.workerModel`（`null` = 跟随组长/默认，或 `{provider, model, reasoningEffort?}`），支持在看板「设置」随时切换全部 Worker 模型：
    - 切换后立即向所有在跑 Worker（含组长派出的 `subagent` 与 MCP 直连 Worker）执行 `worker.model.select(selection)`，正常在跑的 Worker 下一步请求自动无缝切过去；
    - 监听 `session/event` 的 `llm/retry` / `assistant/message` / `turn/end`，实时跟踪 `retryingSessions`；遇到正在重试卡死的 Worker（或用户点击「立即中断在跑生效」传 `interruptRunning:true`），自动执行 `worker.cancel({kind:'user'}, {keepInbox:true})` + 同步 `worker.followup(...)`，借助 DSH 原生 `wakingAfterAbort` 原地保留上下文与 Git Worktree 立即换新模型续跑（`direct-worker` 增加 `switchingModel` / `inbox.hasPending` 保护，绝不误判为 `aborted` 收尾）；
    - 新启动的 `subagent`（`subagent/start`）与直连 Worker（`dispatchDirectWorkerTask`）自动继承 `config.workerModel`；当 `config.workerModel === null` 时，若用户在对话中切换了工作区组长模型（`model/selection`），宿主也自动同步到该组长名下的在跑 Worker 并解救重试卡死任务。
  ② **协议与看板 UI**：
    - 新增 `list-models`、`switch-worker-model` 两个 RPC 端点，快照新增纯运行时字段 `retryingSessions`，MCP 新增 `switch_worker_model` 工具（共 7 个）；
    - 看板「设置」面板新增「Worker 模型」分组下拉框（按 provider 分组加载 DSH 全部可用模型）与「立即中断在跑生效」按钮；「进行中」卡片对处于重试退避的 Worker 显示醒目的橙色 `重试 ×N` 警示标签。
  `package.json` 0.6.1 → 0.7.0（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.7.1（看板「Worker 模型」新增「思考强度」联动选择）：
  ① Host：`listAvailableModels` 通过 `ctx.llm.resolveModelInfo(providerId, modelId)` 补齐每个模型的 `reasoning: { efforts: [{id, name, description?}], defaultEffort? }`；`workerModelLabel` 在指定思考强度时带出强度标签。
  ② Client：看板「设置」的「Worker 模型」旁在选中支持推理强度的模型时自动显示 **「思考强度」** 下拉框（支持「默认」及模型全部可选档位），切换模型自动清空不兼容旧档位，切换思考强度立即调 `switch-worker-model` 同步到所有在跑 Worker（含「立即中断在跑生效」保留当前所选思考强度）。
  `package.json` 0.7.0 → 0.7.1（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.7.2（操作反馈提示升级为悬浮自动消失 Toast 弹窗）：
  - 看板顶部操作反馈提示（如「已归档 N 个任务」「已保存设置」「Worker 模型已切换」等）从原先占文档流且需手动点 `×` 的横幅升级为顶部居中悬浮 Toast（`.tb-toast-wrap` + `.tb-toast`，`position: sticky` + 零高度占位不挤动下方布局，带弹出动效与毛玻璃阴影，仍保留手动关闭 `×`）；
  - 新增自动消失定时器（`ok` 2.8s、`warn` 4s、`error` 5s，连续触发自动重置，持久化状态告警横幅仍保留静态显示）。
  `package.json` 0.7.1 → 0.7.2（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.7.3（精简新建任务输入区：移除「加备注」按钮与下方说明文案，主输入框原生支持粘贴图片）：
  - 右侧栏看板与平台看板的新建任务区域移除「加备注」展开按钮、展开备注框以及后方的「加进『待开始』后由主 Agent 自动接手…」说明文字，默认收紧为单行输入框 + 提交按钮；
  - 将图片粘贴上传能力（`onPaste: onNotePaste`）直接挂到主输入框上，截图/剪贴板贴图自动上传并在输入框下方展示缩略图预览与移除按钮，提交时自动写入任务 `note`（任务卡片编辑与详情里的备注/前置依赖/图片展示保持不变）。
  `package.json` 0.7.2 → 0.7.3（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.7.4（移除看板「主会话」UI 栏，组长状态内嵌到标题栏省出一整行空间）：
  - `LeadBar` 不再渲染「主会话」（未绑定 / 把当前对话设为主会话 / 换绑 / 解除绑定）单元格，只保留真正高频使用的工作区组长状态（在线/离线/已归档 + 打开/创建组长）；
  - 右侧栏看板把本工作区组长胶囊（`.tb-leads-inline`）直接合并到顶部「任务看板」标题旁边，省去整行独立状态栏；平台看板仅在存在工作区组长时展示精简组长条（后端 `bind-main-session` / `clear-main-session` RPC 保持兼容不破坏）。
  `package.json` 0.7.3 → 0.7.4（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.8.0（定时 SOP 任务调度中心 + 独立「设置 / 定时」全页视图）：
  ① **定时 SOP 引擎（`lib/index.js`）**：
    - `board.json` 顶层新增 `nextScheduleId` 与 `schedules[]`，任务卡新增可选 `scheduleId` 与 `source: 'schedule'`；
    - 支持两种触发周期：**每隔 N 分钟**（`kind: 'interval'`，1..10080 分钟）与 **每天固定时间**（`kind: 'daily'`，本地时区 `HH:MM`），以及两种执行方式（默认 `lead` 建卡交工作区组长派单，`direct-worker` 直连纯 Worker 执行）；
    - 内置 `skipIfActive` 防堆积保护（上轮任务仍在 `todo`/`doing` 时跳过本轮并顺延周期）与休眠/重启单次防风暴补跑（错过多个周期只触发 1 次并重锚未来 `nextRunAt`）；
    - 新增 4 个标准 RPC 端点：`add-schedule`、`update-schedule`、`delete-schedule`、`run-schedule`（支持手动「立即执行」调试 SOP），并在 `tick()` 周期中自动驱动到期计划。
  ② **独立页面视图（`lib/client.js`）**：
    - 看板顶栏引入页面视图切换（`board` / `schedules` / `settings`）：点击「设置」或「定时」进入**独立完整页面**（不再把看板列挤到下面），提供「← 返回看板」按钮或再次点击高亮按钮返回；
    - 「看板设置」页重新梳理为三大独立区块卡片（调度与 Worker 执行、归档自动清理、MCP 接入）；
    - 新增「定时 SOP」独立管理页，支持新建/编辑定时 SOP（快捷周期预设、固定时间选择、执行方式选择、完整 SOP 文本编辑并支持贴图、防堆积开关）、一键立即执行、暂停/启用、查看下次执行时间与跳转最近一次生成的任务详情。
  `package.json` 0.7.4 → 0.8.0（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.8.1（结构化定时 SOP「执行流程 + 独立验证 + 失败门禁」+ 组长 / MCP 自建自改 SOP 工具）：
  ① **结构化 SOP 模型与执行验收门禁（`lib/index.js`）**：
    - `Schedule` 新增三项结构化字段（完全兼容 v0.8.0 的自由文本 `note`）：
      - `steps`（执行流程步骤）、`verify`（独立验证标准 / 校验命令）、`onVerifyFail`（验证不通过策略：`'needs-user'` 进「待你处理」告警 [默认] / `'retry-once'` 自动返工重试 1 次后仍失败则进「待你处理」 / `'record-error'` 仅记录异常到 `lastError` 不打扰人）；
    - `executeScheduleOnce` 通过 `buildScheduleTaskNote(schedule, { directWorker })` 自动拼装结构化 SOP 任务指令（包含「执行流程」「独立验证标准」「验证不通过处理策略」）；
    - 直连纯 Worker 模式下若 SOP 定义了 `verify`，提示词要求末尾输出 `VERIFY_STATUS: PASS` 或 `VERIFY_STATUS: FAIL：<原因>`，`settleDirectWorker` 经 `parseSopVerifyOutcome` 自动执行验收门禁：`FAIL` 时按 `onVerifyFail` 自动进入「待你处理」带预设选项、触发 1 次自动返工重试、或记录 `lastError` 留档。
  ② **组长与 MCP 定时 SOP 工具集（`lib/index.js` + `presets/taskboard.patch.yml`）**：
    - 模型侧全局新增 4 个工具：`taskboard_schedule_list`、`taskboard_schedule_save`（按 `id` 新建或更新）、`taskboard_schedule_delete`、`taskboard_schedule_run`，均内置 `taskboard-worker` 权限拦截（仅工作区组长与主对话可读写定时 SOP，防止 worker 擅自改写或套娃创建定时计划）；
    - 内置 MCP Server 同步新增 `list_schedules` / `save_schedule` / `delete_schedule` / `run_schedule`（共 11 个 MCP 工具）；
    - 更新 `taskboard-dispatch` 组长人设（`presets/taskboard.patch.yml`）：明确收到定时 SOP 任务时必须严格执行「先执行、再独立验证、未通过按 `onVerifyFail` 处置」的闭环，并说明何时可代用户创建/迭代定时 SOP（需用户明确提出或确认）。
  ③ **定时 SOP 表单与卡片升级（`lib/client.js`）**：
    - 「定时 SOP」表单拆分为「执行流程（steps）」「独立验证标准（verify）」「验证不通过时（onVerifyFail）」三段清晰输入，卡片同步预览流程与验证摘要及失败策略徽章。
  `package.json` 0.8.0 → 0.8.1（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.8.2（闲置「进行中」卡片定时巡检 Watchdog + 组长自查移卡提醒）：
  ① **闲置卡片自动巡检（`lib/index.js`）**：
    - `config` 新增 `staleCheckMinutes`（默认 `5` 分钟，范围 `0..1440`，`0` = 关闭），通过 `set-config` 持久化；
    - 新增 `inspectIdleDoingCards(rt, { now, force, cwd })` 并接入 `runTick()`：巡检所有 `status === 'doing'`、`needsUser !== true`、无活跃子卡、无在跑/重试中 Worker 且对应工作区组长空闲的卡片——若距离上次状态变更已超过 `staleCheckMinutes` 分钟（涵盖轮询卡、直聊卡、小活直办卡、定时 SOP 卡与子卡全部完结却忘移的父卡），自动把同工作区闲置卡片合并为一条「【任务看板 · 闲置卡片巡检】」消息提醒组长核查实际进展（该置 `done` 补移卡、未完继续派单、需确认改提问、已废则归档）；
    - 内置防刷屏冷却机制：同一张未变更（`updatedAt` 不变）的卡片每隔一个巡检周期最多自动提醒 3 次，状态一旦变更自动清零；绝不打扰正在运行中的 Worker 或忙碌中的组长；
    - 新增 `check-stale-cards` RPC 端点支持在设置页一键「立即巡检」。
  ② **看板设置页接入（`lib/client.js`）**：
    - 「看板设置 → 调度与 Worker 执行」新增「闲置卡片巡检」阈值下拉（关闭 / 3 / 5 / 10 / 15 / 30 分钟）与「立即巡检」按钮。
  `package.json` 0.8.1 → 0.8.2（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.8.3（闲置卡片巡检省 Token 收紧：严格仅在异常卡片时单次触发组长）：
  - 巡检扫描全程在宿主纯 JS 内存完成，**无异常卡片直接跳过、零模型调用、零 Token**；
  - 同一未变更卡片状态（`updatedAt` 不变）最多提醒组长 **1 次**（`MAX_STALE_NUDGES_PER_VERSION = 1`），且与 `reconcileOrphanedDoingTasks` 的 `stuckAlertedSet` 去重，绝不重复提醒；
  - 跳过 `direct-worker`（MCP 直连）卡片、跳过所属组长仍有在跑子 Agent 的未绑定 `workerSessionId` 卡片；自动巡检不冷启动离线组长（仅手动「立即巡检」允许唤醒离线组长）。
  `package.json` 0.8.2 → 0.8.3（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.9.0（双向兼容 DeepSeek Harness `0.3.0-rc.1` 与 `0.2.2`）：
  - `presets/taskboard.patch.yml` 中工作区组长与 Worker 预设的 PTC 执行器改为运行时自动探测：DSH `0.3.0-rc.1+` 自动启用新包 `@deepseek-ai/dsh-tool-registry-ptc`、DSH `0.2.2` 自动回退启用 `@deepseek-ai/dsh-tool-executor-ptc`，一份插件同时兼容 0.2.2 与 0.3.0-rc.1；
  - 修复 `taskboard_schedule_*` 工具输出 Schema 中的联合类型数组（`type: ['string', 'null']` / `type: ['object', 'null']`）改为单一类型字符串（`type: 'string'` + 空串兜底），通过 DSH `0.3.0-rc.1` `assertSupportedJsonSchema` 严格校验；
  - 实机启动 DSH `0.3.0-rc.1` 验证 Host 服务（`sessions` / `agents` / `agentPresets` / `llm` / `subagents` / `webServer`）、全部模型工具注册、预设加载、看板 RPC 与 MCP 全链路兼容。
  `package.json` 0.8.3 → 0.9.0（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.10.0（SOP 流程库与定时任务彻底解耦 + 卡片一键停止 Worker + Office 文档工具 + 详情实时模型 + 定时结果徽章）：
  ① **独立 SOP 流程库与定时触发器解耦（`lib/index.js` + `presets/taskboard.patch.yml`）**：
    - `board.json` 新增顶层 `nextSopId` 与 `sops[]`（`sop-N`），每条 SOP 独立保存 `title`、`when`（适用场景/触发条件）、`steps`（执行流程）、`verify`（独立验证标准）、`onVerifyFail`（验证失败策略）、`cwd`（空=全局通用，非空=工作区专属）与 `enabled`；
    - `Schedule` 回归纯定时触发器职责，新增可选 `sopId` 引用 SOP 库条目：关联后定时触发自动实时读取目标 SOP 的最新 `steps`/`verify`/`onVerifyFail`（一处维护，日常任务与定时任务同时生效），仍向后兼容无 `sopId` 的自定义定时任务；
    - 轮询派发普通任务（`buildDispatchText`）时，若存在适用的启用 SOP，仅附带极简一行目录（名称 + 适用场景），组长判断任务类型命中时再按需调用 `taskboard_sop_get` 拉取完整流程与验证标准执行（无 SOP 或未命中时零冗余 Token）；
    - 新增 4 个 SOP 模型工具（`taskboard_sop_list` / `taskboard_sop_get` / `taskboard_sop_save` / `taskboard_sop_delete`）、3 个 SOP RPC（`add-sop` / `update-sop` / `delete-sop`）及对应 MCP 工具（`list_sops` / `get_sop` / `save_sop` / `delete_sop`）。
  ② **「进行中」卡片一键停止在跑 Worker（`lib/index.js` + `lib/client.js`）**：
    - 新增 `stopTaskWorker(rt, id)`、`stop-worker` RPC 与 MCP `stop_worker` 工具：一键安全中止在跑或重试卡死的 Worker（`agent.cancel({kind:'user'})`），清重试状态并写入「已由用户手动停止执行」留痕，保留现有文件改动与 Worktree；
    - 看板「进行中」卡片（正在运行或重试中时）与任务详情浮层新增「停止」按钮。
  ③ **DSH `0.3.0-rc.1` Worker 文档工具 + 观测体验升级（`presets/taskboard.patch.yml` + `lib/index.js` + `lib/client.js`）**：
    - `taskboard-worker` 预设按 `!!js` 自动探测挂载 `@deepseek-ai/dsh-tool-document`（DSH `0.3.0-rc.1+` 自动启用 Office 文档渲染/转换/重算，`0.2.2` 自动跳过）；
    - 看板顶栏入口整合为单按钮「SOP / 定时」，进入全页后以双页签清晰切换 **`SOP 流程库`** 与 **`定时任务`**；定时任务表单支持直接下拉关联 SOP 库条目，卡片「最近任务」旁新增实时执行结果色标徽章（待开始 / 进行中 / 已完成 / 待你处理 / 异常）；
    - `Snapshot` 新增 `sessionModels` 运行时视图，任务详情浮层直接显示该卡 Worker 当前实际生效的模型与思考强度。
  `package.json` 0.9.0 → 0.10.0（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.11.0（可视化 SOP 流程图编辑器：可拖拽节点卡片 + SVG 贝塞尔连线 + 文本双向同步）：
  ① **SOP 流程图持久化与拓扑编译（`lib/index.js`）**：
    - `Sop` 新增可选 `graph: { nodes: SopNode[], edges: SopEdge[] }`（最多 30 节点 / 60 连线，节点类型 `trigger` 触发条件 / `step` 执行步骤 / `verify` 独立验证 / `fail` 失败处理，含画布坐标 `x`/`y`、标题 `title`、说明 `body` 与带标签有向边）；
    - 新增 `normalizeSopGraph`、`buildDefaultSopGraph`（旧纯文本 SOP 或组长工具新建的 SOP 自动按步骤排布成可视化节点与连线）、`compileSopGraphToFields`（按图拓扑序自动编译为精简的 `when` / `steps` / `verify` 文本）；
    - 模型工具（`taskboard_sop_get` 等）只接收编译后的结构化文本步骤与验证标准，不传画布坐标 `x/y`，保持零冗余 Token。
  ② **零依赖交互式流程图画布（`lib/client.js`）**：
    - 在「SOP 流程库」编辑区新增 **可视化流程图画布**（纯 React + SVG，零第三方依赖），支持：
      - 自由鼠标拖拽卡片移动位置，所有连接的 SVG 贝塞尔曲线与箭头实时跟随；
      - 点击/拖出卡片右侧输出端口 → 点击目标卡片左侧输入端口建立有向连线（带实时虚线预览），点击连线中点可切换分支标签（无 / 通过 / 不通过）或一键断开连线；
      - 工具栏支持一键新增 4 类节点、一键「自动排版」、以及在「流程图画布 / 表单视图」间自由切换；选中节点可在下方即时编辑标题、正文（支持贴图）与类型；
      - SOP 列表卡片同步渲染紧凑型流程链条预览条，扫一眼即看清完整节点流转。
  `package.json` 0.10.0 → 0.11.0（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.11.1（修复 SOP 流程图拖拽连线坐标错位与子页面底部遮挡）：
  - 修复 `.tb-flow-svg` 在宽屏下受 `width:100%` 与默认 `preserveAspectRatio` 影响导致拖动节点时其余贝塞尔连线偏移/错位的问题：`<svg>` 改为 1:1 严格锁定 `stageW × stageH` 像素尺寸（`left:0;top:0` + `preserveAspectRatio="none"`），确保所有连线端点与节点端口像素级对齐；
  - 修复独立子页面（`.tb-subpage`）缺少 `overflow-y:auto` 导致 SOP 编辑器「保存 / 取消」按钮溢出并遮挡底部页脚的问题，同时移除 SOP / 定时列表下方冗余提示文案，整体留白更清爽。
  `package.json` 0.11.0 → 0.11.1（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.11.2（修复闲置「进行中」卡片巡检 4 处漏检逻辑缺陷）：
  - **父卡子卡全 `done` 却被永久跳过（核心修复）**：`inspectIdleDoingCards` 原先误用 `taskHasActiveSubtasks`（把 `status !== 'archived'` 含 `done` 的子卡都算作「活跃」），导致并行拆片子卡全部完成进入「已完成」但未归档时，卡在「进行中」的父卡会被自动与手动巡检永久跳过。新增 `taskHasInFlightSubtasks`（仅把 `todo` / `doing` 子卡视为在途），并在巡检文案中明确提示「名下 N 张子卡已全部完成但父卡未收尾」；
  - **工作区组长兜底查找**：`inspectIdleDoingCards` 解析组长时新增按归一化 `cwd` 匹配 `config.workspaceLeads` 以及扫描在线 `taskboard-dispatch` 根会话的兜底逻辑，避免工作区 key 不一致或 `dispatchedSessionId` 指向旧归档会话时漏掉在线组长；
  - **未绑定卡片不被其他卡片的在跑 Worker 遮蔽**：检查未绑定 `workerSessionId` 的 `doing` 卡片时，排除已明确绑定到其他 `doing` 卡片的子 Agent，防止并行执行时掩盖闲置卡；
  - **补齐 30 秒卡住提醒与 5 分钟巡检衔接 + 平台看板手动巡检修复**：若 `reconcileOrphanedDoingTasks` 在 30 秒时提醒过但卡片静置超过 `staleCheckMinutes` 仍未变动，允许闲置巡检再跟进 1 次；修复平台看板 `checkStaleCards` 误引用不存在的 `cwdForHint` 变量，并在手动「立即巡检」发现闲置卡但组长离线时返回 `offlineLeads` 明确提示。
  `package.json` 0.11.1 → 0.11.2（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.11.3（任务卡片与详情实时显示运行耗时 / 完成总耗时）：
  - 「进行中（`doing`）」卡片操作行右侧实时展示已运行时长（如 `已运行 1分24秒` / `已运行 1小时05分`），仅当存在进行中任务时启轻量 1 秒本地时钟刷新（走 `ctx.interval`，零额外 RPC，无进行中任务时不启定时器）；
  - 「已完成（`done`）」与「已归档（`archived`）」卡片（具备 `startedAt` 与 `finishedAt` 时）在操作行右侧展示总耗时（如 `耗时 2分18秒`），复用操作行右侧留白，不增加卡片高度；
  - 任务详情浮层时间线同步增加「运行时长 / 总耗时」行。
  `package.json` 0.11.2 → 0.11.3（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.12.0（Git Worktree 全生命周期优化：防丢代码护栏 + UI 合入/丢弃按钮 + 按需隔离 + 一卡一提交/留分支审核 + 孤儿清理）：
  ① **未合入防丢代码护栏与 UI 显式操作（`lib/index.js` + `lib/client.js`）**：
    - `applyTaskUpdate` 拦截「仍有非空 `worktreePath` 的任务直接 `doing → done`」（报 `conflict` 提示先合入或丢弃），避免组长忘了调 `taskboard_merge_worktree` 就置完成并在归档时静默丢代码；
    - 非归档卡片只要 `worktreePath` 非空就在卡片上挂 **`未合入`** / **`合入冲突`** 状态条（`worktreePath` 为空时零占位）；任务详情浮层新增 **「合入主工作区」** 与 **「丢弃工作树」** 一键按钮（复用 `merge-worktree` RPC）。
  ② **隔离策略升级为三档 `config.worktreeIsolationMode`（`'auto' | 'always' | 'off'`，默认 `'auto'`）**：
    - `auto`（按需隔离）：组长派发单任务且同工作区无其他在跑任务时直接在主工作区执行（看得到未提交 WIP、零额外开销）；出现并发任务时自动切独立 Worktree 隔离（兼容旧布尔 `worktreeIsolation`：`false → 'off'`、`true → 'always'`）。
    - 直连 Worker（MCP）仍默认隔离并发任务（显式 `isolateWorktree:false` 或 `worktreeIsolationMode==='off'` 除外）。
  ③ **合入方式升级为三档 `config.worktreeMergeMode`（`'apply' | 'commit' | 'manual'`，默认 `'apply'`）**：
    - `apply`：合入主工作区不提交（与旧版一致）；
    - `commit`：**一卡一提交**——无冲突合入后仅 `git add` + `git commit --only` 该任务改到的文件（`taskboard(<id>): <title>`），绝不误吞主工作区未提交 WIP，解决多任务并行堆积超大未提交 diff 问题；
    - `manual`：**留分支待审核**——任务完成后保留独立 `taskboard/<id>` 分支不自动合入，卡片标 `未合入`，在详情页按需逐个合入或丢弃。
  ④ **单卡自动合入收口统一 & 孤儿工作树清理**：
    - 顶层轮询单卡（`parentTaskId` 为空、非 `manual` 模式）在 Worker 正常结束时也会自动尝试三方合入（仍保持 `doing` 等组长审核置 `done`），消除「聊天派的自动合、看板加的不合」的不一致；
    - 新增 `pruneOrphanWorktrees(rt)`：清理 `worktrees/` 下不再被任何任务引用且超过 24 小时的孤儿目录与残留分支。
  `package.json` 0.11.3 → 0.12.0（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.12.1（长耗时任务主动巡检：运行 / 重试超阈值自动提醒组长核查）：
  - `config` 新增 `longRunningCheckMinutes`（默认 `10` 分钟，范围 `0..1440`，`0` = 关闭），设置页新增 **`耗时提醒巡检`** 下拉（关闭 / 5 / 10 / 15 / 30 / 60 分钟）；
  - 复用现有 `session/event` 全局监听记录各 Worker 最后活跃时间与首次重试时间（纯内存、零额外开销）；
  - 新增 `inspectLongRunningDoingCards(rt, { now, cwd })` 并接入 `runTick()` 与手动「立即巡检」：正在运行或重试中的卡片（排除 MCP 直连 Worker、`needsUser` 及仍有在途子卡的父卡）一旦已运行时间 ≥ 阈值，即向空闲的工作区组长发送核查提醒（含已运行时长、距上次活跃时长、重试次数/报错摘要与当前生效模型），由组长决定放行、纠偏、停掉或提问；
  - 严格省 Token：无超时卡零模型调用；同一轮运行最多自动提醒 `MAX_LONG_RUNNING_NUDGES_PER_RUN = 2` 次（间隔 ≥ 1 个阈值周期），不冷启动离线组长。
  `package.json` 0.12.0 → 0.12.1（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.12.2（根治合入冲突卡片静默卡死数小时 + 组长即时唤醒与阶梯升级 + 阻塞耗时文案修正）：
  - **冲突瞬间即时唤醒组长**：自动三方合入遇冲突或异常时（`handleSubagentEnd` / `settleNonAutoWorkerRunState`），新增 `notifyLeadOfWorktreeConflict` 立即通知当前在线且空闲的工作区组长（走 `resolveLeadIdForIdleTask` 多级兜底）；
  - **30 秒失联/卡住提醒统一走多级组长兜底**：`reconcileOrphanedDoingTasks` 不再仅依赖 `dispatchedSessionId || sessionId`，改为复用 `resolveLeadIdForIdleTask`（跳过已归档会话并匹配 `workspaceLeads`）；
  - **冲突/未合入卡阶梯跟进与自动升级用户**：普通闲置卡保持 `MAX_STALE_NUDGES_PER_VERSION = 1` 省 Token；但存在未合入工作树冲突的卡最多阶梯提醒 `MAX_CONFLICT_NUDGES_PER_VERSION = 2` 次（间隔 `CONFLICT_RENUDGE_INTERVAL_MS = 30 分钟`），2 次后仍未解决自动置 `needsUser:true` 并附预设决策选项升级提醒用户，彻底杜绝静默卡住 8 小时无人发现；
  - **修正阻塞卡片耗时文案**：当 `doing` 卡片的 Worker 已结束（`ended`/`failed`）或存在 `lastError` 时，操作行右侧不再误导显示 `已运行 X小时Y分`，改为警示色 **`已阻塞 X小时Y分`**（`data-blocked="true"`）。
  `package.json` 0.12.1 → 0.12.2（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.13.0（全面适配 DeepSeek Harness `0.4.0-rc.1`，同时保持 `0.2.2` / `0.3.x` / `0.4.x` 向下兼容）：
  - **修复 `timer` → `std:timer` 更名导致 Host 与 Client 均无法激活（核心修复）**：DSH `0.4.0-rc.1`（`@deepseek-ai/cordis-plugin-timer@1.4.0`）将服务名由 `timer` 改为 `std:timer`，导致原顶层声明 `inject: ['timer']` 的 Host 与 Client 在 0.4 上永久处于 `pending (waiting for service: timer)`。现移除顶层 `timer` 硬依赖（Host `inject = []`、Client `inject = ['slots', 'connection', 'locale']`），定时器优先读取 `ctx.get('std:timer') || ctx.get('timer')` 并回退 `ctx.interval` / 原生定时器（由 `ctx.effect` / `useEffect` 托管清理），在 0.2.2 / 0.3.x / 0.4.x 上均零告警激活；
  - **适配 `Workspace.path` 移除与 Environment 模型（核心修复）**：DSH `0.4.0-rc.1` 的 `Workspace` 记录不再携带 `path`，改由 `workspace.defaultEnvironmentId` 指向 `workspaceRegistry.environments`。新增 `workspaceMainPath` / `workspaceDirectoryPaths` 并在 `listWorkspaces`、`workspaceIdForCwd`、`workspacePathForCwd` 全面接入：优先读旧版 `workspace.path`，缺失时读 `environments.mainDirectory(defaultEnvironmentId)` 与 `environments.get(defaultEnvironmentId).resources`（同时支持 0.4 多目录环境匹配）；
  - **修复 `agents.roots()` 移除导致在线根会话视图缺失**：DSH `0.3.x` / `0.4.x` 移除了 `AgentRegistry.roots()` 仅保留 `list()`，导致 `snapshot.agents`、`collectRunningSessions`、组长接管校验与闲置巡检组长兜底失效。新增 `isSubagentSession` 与 `listRootAgents`（优先 `agents.roots()`，缺失时用 `agents.list()` 过滤 `origin === 'subagent'` / `delegationDepth > 0`），同步覆盖全部 5 处调用；
  - **修复 `/taskboard/mcp` 在 DSH 0.3/0.4 Web 鉴权下的 401 拦截**：`webServer.register` 补充 `auth` 规则，仅对 `/taskboard/mcp` 返回 `'anonymous'`（由 `handleHttp` 的 `isLoopbackRequest` 严格校验 TCP 对端 loopback），其余浏览器 RPC 保持 `'required'`；
  - **同步 0.4 预设结构**：`presets/taskboard.patch.yml` 移除 DSH `0.4.0-rc.1` 已废弃的 `workflowEngine` 隔离组包裹，直接挂载 `tool-subagent-control` 与 `tool-subagent`（与官方 `ptc` / `standard` 预设一致）。
  `package.json` 0.12.2 → 0.13.0（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.13.1（MCP 后台无阻塞等待子命令 `wait` + 自动返回 `waitCommand`，释放主会话且零额外 Token）：
  - `bin/mcp-stdio.mjs` 新增 `wait <task-id...> [--mode all|any] [--timeout <ms>] [--chunk <ms>] [--port <port>] [--url <mcpUrl>] [--json]` 子命令：以 ≤120s 分片循环调用服务端事件驱动 `wait_tasks`（既秒级响应任务终态，又彻底规避 Node undici 300s `headersTimeout` 超时断连），支持最长 1 小时等待；终态退出码 `0` 并输出完整任务结论，超时退出码 `2`，错误退出码 `1`；
  - `lib/index.js` 新增 `buildBackgroundWaitCommand(rt, taskIds)`，并在 MCP `dispatch_worker` 与 `followup_worker` 的返回文本与 `structuredContent.waitCommand` 中直接给出可执行的后台等待命令（自动带当前捕获的本机端口 URL 与 `bin/mcp-stdio.mjs` 路径）；
  - 更新 `dispatch_worker` 与 `wait_tasks` 的 MCP 工具说明：引导支持后台终端与事件驱动唤醒的宿主（如 Antigravity `run_command` / Claude Code `run_in_background`）优先将 `waitCommand` 丢入后台终端执行并立即结束本轮释放主对话，仅在无后台终端能力或需同步阻塞时直接调用 `wait_tasks`。
  `package.json` 0.13.0 → 0.13.1（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.13.2（内置主智能体分工规范与一键发给 Agent 完整配置提示词 + MCP `initialize.instructions`）：
  - **看板设置 → MCP 接入升级（`lib/client.js`）**：新增「`发给 Agent 一键配置`」页签与「`复制发给 Agent（MCP + 规范记忆）`」主按钮，将当前所选传输模式的 MCP 配置（HTTP JSON / Claude Code 命令 / stdio JSON，自动带实时端口 URL）与「主智能体指挥 + DSH Worker 执行 + 后台 `waitCommand` 无阻塞等待 + 写入 `AGENTS.md` / 记忆」规范打包成一段可直接发给 Antigravity / Claude Code / Cursor 的完整提示词（中英双语），无需再手动补讲分工规则；
  - **MCP 协议内置 `instructions`（`lib/index.js`）**：`initialize` 握手响应新增标准 `instructions` 字段（`MCP_SERVER_INSTRUCTIONS`），即便只手工粘贴了裸 MCP JSON，支持 MCP `instructions` 的客户端也会在建连后自动获知分工与无阻塞等待规范。
  `package.json` 0.13.1 → 0.13.2（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.13.3（MCP 直连 Worker 任务归档/删除联动自动归档对应对话 + 对话自动命名）：
  - **任务归档联动对话归档（`lib/index.js`）**：新增 `archiveDirectWorkerSessions(rt, tasks, extraSessionIds)`，接入单卡归档（`update-task` / `taskboard_update`）、一键归档已完成（`archive-done`）、删除任务（`delete-task`）、到期归档清理（`pruneArchivedBoard` / `set-config`）以及启动期 `workspaceRegistry` 就绪补归档（自动清理升级前已归档的残留直连对话）；调用 `workspaceRegistry.archiveSession(sessionId, { stopActivity: true })`；
  - **严格安全护栏**：仅作用于 `autoDispatch === 'direct-worker'` 任务，绝不误归档主会话（`mainSessionId`）、任何工作区常驻组长（`workspaceLeads`）、仍被其他未归档任务引用的会话或已归档会话；若任务重开后再调用 `followup_worker`，会自动先调 `workspaceRegistry.unarchiveSession(sessionId)` 恢复；
  - **直连 Worker 对话自动命名**：`dispatchDirectWorkerTask` 创建会话后尽力调用 `sessionController.rename({ sessionId, title: 't-N <任务标题>' })`（回退 `sessionTitle.rename`），在运行期间左侧栏直接显示任务编号与标题而不再满屏「未命名」。
  `package.json` 0.13.2 → 0.13.3（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。

- v0.13.4（MCP 完整卡片管理能力 + `merge_worktree` 自动结卡 + 根治 monorepo 嵌套 `node_modules` 软链假冲突）：
  - **新增 MCP 工具 `update_task` 与 `delete_task`（`lib/index.js`）**：外部主智能体可直接经 MCP 修改看板任务状态（`todo`/`doing`/`done`/`archived`）、更新标题/备注/结论（`result`）、清除阻塞报错（`lastError:""`）或删除废卡；仍受未合入工作树防丢护栏约束，归档/删除直连任务时同步自动归档对应 DSH Worker 对话；
  - **`merge_worktree` 支持自动收尾结卡（`lib/index.js`）**：对已结束的直连 Worker 卡（`doing` + `ended`），干净合入并回收工作树后默认自动置 `done` 并清除阻塞报错；`discardOnly:true` 新增可选 `markDone:true` 参数支持一步回收并结卡，返回体同步附带最新 `task` 快照；
  - **根治 monorepo 嵌套 `node_modules` 软链假冲突（`lib/index.js`）**：
    - `linkWorktreeDependencies` 与 `unlinkWorktreeJunctions` 升级为有界多级目录扫描（深度 5～6 层，跳过 `.git` / 构建产物目录、绝不递归进符号链接），既在创建工作树时自动为 `apps/web/node_modules`、`bundled-plugins/.../frontend/node_modules` 等子项目建软链，也在快照提交前自动卸载任意深度的依赖软链（含 Worker 临时自建软链）；
    - `mergeAndCleanupTaskWorktree` 补充兜底：若历史快照中已混入 `120000` 模式的 `node_modules`/`.venv`/`venv` 符号链接，自动忽略而不报假冲突、也不触碰主工作区依赖；
  - **同步更新 MCP 规范提示词**：`MCP_SERVER_INSTRUCTIONS`（`lib/index.js`）与 `buildMcpAgentRules`（`lib/client.js`）补充 `update_task` / `delete_task` 与 `merge_worktree(markDone:true)` 使用说明。
  `package.json` 0.13.3 → 0.13.4（`lib/client.js` 的 `PLUGIN_VERSION` 兜底值同步）。
