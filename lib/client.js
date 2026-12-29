/**
 * dsh-dispatch-board —— 浏览器端 bundle（经 window.__ModuleLoader__ 加载）。
 *
 * 两块看板：
 *  1. 右侧栏「本工作区看板」—— sidebarRightTabs 注册 kind=taskboard 的页类型，
 *     sidebar.right.pane.tab / .title 提供正文与 chip，conversation.session.header.actions
 *     提供会话 header 入口按钮；只显示 cwd 与当前会话工作区相同的任务（窄栏 lane / 宽栏四列）。
 *  2. 左侧栏「平台任务看板」—— sidebar.panellist 入口图标（todo+doing 角标）+ main
 *     (key: taskboard-platform) 页面；显示全部工作区的任务（卡片显示标题 + 一行工作区标签 +
 *     操作按钮，备注 / 结论等信息都在详情浮层；右栏看板没有这行标签，工作区只在详情里看），
 *     新建任务必须选工作区（add-task 传 cwd，不传 sessionId）。
 *
 * 数据通道：Host 在 webServer 注册的 /taskboard 前缀路由，经 Connection RPC 信封调用
 * （snapshot / session-info / add-task / update-task / delete-task / dispatch-now /
 *   set-config / archive-done / install-preset）。
 * v0.2.0 新增：bind-main-session / clear-main-session / ensure-workspace-lead，
 * 以及两块看板共用的「组长条」（snapshot.leads：主会话绑定状态 + 各工作区常驻组长）。
 * v0.2.0 粘贴图片：新建备注 textarea 监听 paste → upload-attachment → note 只写短引用
 * `![image](attachment://<uuid>)`；详情浮层按 id 调 attachment 渲染 <img>（不把 base64 写进 note）。
 * snapshot 带 tasks / agents / workspaces / leads；leads 是运行时视图（组长启停 / 忙闲变化
 * 不 bump revision），所以不能只比 revision 跳过重渲染。契约见 docs/architecture.md。
 *
 * 呈现层：手写 <style> 幂等注入，颜色 / 字体 / 圆角 / 焦点环全部来自官方 --dsw-* 主题变量，
 * 亮暗主题自动成立。唯一硬编码色是四列状态强调色（可视化用途）。
 *
 * 约束：只 require('react')；禁止 require 任何 @deepseek-ai/* 包（会崩槽位）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-dispatch-board',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement
    const useState = React.useState
    const useEffect = React.useEffect
    const useRef = React.useRef
    const useCallback = React.useCallback

    const BUNDLE_ID = 'dsh-dispatch-board'
    const RPC_CHANNEL = '/taskboard'
    const CSS_TAG_ID = BUNDLE_ID + '/client.css'
    const PLUGIN_VERSION = '0.13.4' // 兜底值：正常走 snapshot.pluginVersion（宿主读 package.json）
    const ARCHIVE_RETENTION_PRESETS = [0, 5, 15, 30, 60, 120, 360, 1440]
    const STALE_CHECK_PRESETS = [0, 3, 5, 10, 15, 30]
    const LONG_RUN_CHECK_PRESETS = [0, 5, 10, 15, 30, 60]
    const SCHEDULE_INTERVAL_PRESETS = [5, 15, 30, 60, 360, 1440]
    const POLL_VISIBLE_MS = 2000
    const POLL_HIDDEN_MS = 10000
    const ICON_POLL_MS = 6000

    // 右侧栏 tab 类型的身份：tab 系统里唯一（用包名），kind 是 openTab() 的参数。
    const TAB_TYPE_ID = 'dsh-taskboard'
    const TAB_KIND = 'taskboard'

    const STATUS_ORDER = ['todo', 'doing', 'done', 'archived']
    const STATUS_ACCENT = {
      todo: '#4f8ff7',
      doing: '#f0a24a',
      done: '#22b573',
      archived: '#98a2b3',
      // v0.2.2：「待你处理」不是 status，只作为第五列的强调色（红）。
      needsUser: '#e5484d',
    }

    /* ══════════════════════════════════════════════════════════════
     * 样式（幂等注入；只引用 --dsw-* 主题变量）
     * ══════════════════════════════════════════════════════════════ */

    const CSS = [
      // ── 页面骨架 ───────────────────────────────────────────────
      '.tb-page{display:flex;flex-direction:column;gap:12px;height:100%;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:14px 18px 18px;width:100%;max-width:none;margin:0;box-sizing:border-box;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-13)}',
      '.tb-page *{box-sizing:border-box}',
      '.tb-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.tb-head-main{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.tb-title{margin:0;font:var(--dsw-font-s-14);font-size:18px;font-weight:600;letter-spacing:-.005em}',
      '.tb-sub{margin:0;font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-label-tertiary);display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.tb-head-side{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end}',
      '.tb-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-success-primary);flex:0 0 auto}',
      '.tb-dot[data-on=false]{background:var(--dsw-alias-label-tertiary)}',

      // ── 按钮 / 徽标 / 输入 ─────────────────────────────────────
      '.tb-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:28px;padding:0 11px;color:var(--dsw-alias-label-primary);background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);font:var(--dsw-font-xxs-strong-12);font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .15s ease,border-color .15s ease,color .15s ease,opacity .15s ease}',
      '.tb-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.tb-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active)}',
      '.tb-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.tb-btn:disabled{opacity:.5;cursor:not-allowed}',
      '.tb-btn-primary{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-foreground)}',
      '.tb-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}',
      '.tb-btn-sm{height:24px;padding:0 8px;font:var(--dsw-font-xxxs-strong-11)}',
      '.tb-btn-ghost{border-color:transparent}',
      '.tb-btn-danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,transparent);color:var(--dsw-alias-state-error-primary)}',
      '.tb-input,.tb-textarea{width:100%;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);padding:0 10px;font:var(--dsw-font-xs-13);outline:none}',
      '.tb-input{height:32px}',
      '.tb-textarea{height:56px;padding:7px 10px;resize:vertical;font:var(--dsw-font-xxs-12)}',
      '.tb-input:focus,.tb-textarea:focus{border-color:var(--dsw-alias-state-business-primary)}',
      '.tb-input::placeholder,.tb-textarea::placeholder{color:var(--dsw-alias-label-tertiary)}',

      // ── 新建区 ─────────────────────────────────────────────────
      '.tb-composer{display:flex;flex-direction:column;gap:8px;padding:10px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md)}',
      '.tb-composer-row{display:flex;align-items:center;gap:8px;min-width:0}',
      '.tb-composer-row .tb-input{flex:1 1 auto}',
      '.tb-composer-meta{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-label-tertiary)}',
      '.tb-attach-strip{display:flex;flex-wrap:wrap;gap:8px}',
      '.tb-attach-item{position:relative;width:64px;height:64px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);overflow:hidden;background:var(--dsw-alias-bg-base)}',
      '.tb-attach-thumb{display:block;width:100%;height:100%;object-fit:cover}',
      '.tb-attach-remove{position:absolute;top:2px;right:2px;width:18px;height:18px;display:inline-flex;align-items:center;justify-content:center;padding:0;border:0;border-radius:50%;background:rgba(0,0,0,.58);color:#fff;font-size:12px;line-height:1;cursor:pointer}',
      '.tb-attach-remove:hover{background:rgba(0,0,0,.75)}',
      '.tb-select{height:28px;max-width:290px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);padding:0 6px;font:var(--dsw-font-xxxs-11);outline:none}',
      '.tb-select:focus-visible{border-color:var(--dsw-alias-state-business-primary)}',
      '.tb-linkbtn{display:inline-flex;align-items:center;gap:4px;border:0;background:transparent;color:var(--dsw-alias-link);cursor:pointer;padding:0;font:inherit}',
      '.tb-linkbtn:hover{text-decoration:underline}',

      // ── 看板 ───────────────────────────────────────────────────
      '.tb-board{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;align-items:stretch;min-width:0;flex:1 0 auto;min-height:240px}',
      '.tb-col{display:flex;flex-direction:column;gap:8px;min-width:0;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);padding:9px 9px 11px;min-height:220px;height:100%}',
      '.tb-col[data-status=archived]{opacity:.92}',
      '.tb-colhead{display:flex;align-items:center;gap:7px;padding:1px 1px 5px;border-bottom:1px solid var(--dsw-alias-border-l1);height:31px;box-sizing:border-box}',
      // 列头高度固定：只有「已完成」列带「全部归档」按钮（24px 高），其它列只有文字（14px 行高）。
      // 不固定时 flex 行高被按钮撑大 ~10px，导致「已完成」标题和整列卡片都比别的列低一截。
      '.tb-page[data-narrow=true] .tb-colhead{height:29px}',
      '.tb-coldot{width:8px;height:8px;border-radius:50%;flex:0 0 auto;background:var(--tb-accent)}',
      // 列名可能比状态名长（「待处理」/「Needs attention」）：单行省略，不撑破列头（v0.5.3）。
      '.tb-colname{font:var(--dsw-font-xxs-strong-12);font-weight:600;letter-spacing:.01em;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.tb-colcount{min-width:18px;height:18px;padding:0 5px;display:inline-flex;align-items:center;justify-content:center;border-radius:999px;background:color-mix(in srgb,var(--tb-accent) 16%,transparent);color:var(--tb-accent);font:var(--dsw-font-xxxs-strong-11);font-variant-numeric:tabular-nums}',
      '.tb-colhead-actions{margin-left:auto;display:flex;align-items:center;gap:4px}',
      '.tb-cards{display:flex;flex-direction:column;gap:8px;min-height:0}',
      '.tb-empty{border:1px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);padding:14px 10px;text-align:center;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxxs-11);line-height:1.6}',

      // ── 卡片 ───────────────────────────────────────────────────
      // 卡片正文只有标题 + 操作按钮：note / result / lastError / meta 全部收进详情浮层，
      // 看板上只靠标题辨认任务（完整信息点标题看详情）。
      // 唯一例外：全局平台看板多一行工作区标签（.tb-card-workspace，v0.2.4），
      // 右栏看板不传 workspaceLabel，卡片结构维持「标题 + 操作按钮」不变。
      '.tb-card{display:flex;flex-direction:column;gap:6px;padding:9px 10px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-left:3px solid var(--tb-accent);border-radius:var(--dsw-radius-sm);min-width:0;box-sizing:border-box}',
      // v0.5.2：lastError 非空时卡片右上角一枚小红点（绝对定位，不参与布局、不改卡片高度）：
      // 「worker 结束但状态没动 / 合入冲突」这类异常在看板上必须一眼可见，完整原因去详情浮层看。
      '.tb-card[data-lasterror=true]{position:relative}',
      '.tb-card[data-lasterror=true]::after{content:"";position:absolute;top:6px;right:6px;width:6px;height:6px;border-radius:50%;background:var(--tb-danger,var(--dsw-alias-state-error-primary,#d97706));box-shadow:0 0 0 2px var(--dsw-alias-bg-base);pointer-events:none}',
      '.tb-card-title{font:var(--dsw-font-xxs-strong-12);font-weight:600;line-height:1.45;word-break:break-word}',
      // 平台看板卡片上的一行工作区标签（v0.2.4）：单行、超长省略，标题仍是第一眼信息。
      // 只有全局看板的 Col 传入 workspaceLabel 时才渲染（右栏看板绑定单个工作区，不重复显示）。
      '.tb-card-workspace{display:block;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-label-tertiary);letter-spacing:0}',
      '.tb-card-workspace[data-empty=true]{opacity:.65}',
      '.tb-card-actions{display:flex;align-items:center;gap:4px;flex-wrap:wrap;padding-top:2px}',
      '.tb-edit{display:flex;flex-direction:column;gap:6px}',
      '.tb-edit-actions{display:flex;align-items:center;gap:6px;justify-content:flex-end}',

      // ── 页脚 / 提示 ────────────────────────────────────────────
      '.tb-foot{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-label-tertiary)}',
      '.tb-foot code{font:var(--dsw-font-xxxs-11);padding:1px 5px;border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-bg-skeleton);word-break:break-all}',
      '.tb-banner{display:flex;align-items:flex-start;gap:8px;padding:7px 10px;border-radius:var(--dsw-radius-sm);font:var(--dsw-font-xxxs-11);line-height:1.55}',
      '.tb-banner[data-tone=error]{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);color:var(--dsw-alias-state-error-primary)}',
      '.tb-banner[data-tone=warn]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent);color:var(--dsw-alias-state-warn-primary)}',
      '.tb-banner[data-tone=ok]{background:var(--dsw-alias-state-success-tertiary);color:var(--dsw-alias-state-success-primary)}',
      '.tb-banner-close{margin-left:auto;border:0;background:transparent;color:inherit;cursor:pointer;font-size:13px;line-height:1;padding:2px 4px;border-radius:var(--dsw-radius-xs)}',
      '.tb-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}',

      // ── 会话 header 入口按钮 / 右栏 tab chip ───────────────────
      '.tb-headbtn{position:relative;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;line-height:0}',
      '.tb-headbtn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.tb-headbtn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.tb-badge{position:absolute;top:-3px;right:-5px;min-width:14px;height:14px;padding:0 3px;display:inline-flex;align-items:center;justify-content:center;border-radius:999px;background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-foreground);font:var(--dsw-font-xxxs-strong-11);font-size:9px;line-height:1;font-variant-numeric:tabular-nums}',
      // 左侧栏「任务看板」面板入口图标。宿主 .hHd-Xa_panelGlyph 是 inline-flex，会把 span.tb-icon
      // 块级化；里面的内联 <svg> 按行盒基线排布，继承条目的 line-height:22px 后在行盒底部留下
      // strut 下降部 → 字形比条目中心高 3px（真机 1280 宽实测：svg 中心 205 / 条目中心 208，而
      // 同排宿主图标都是 208）。照 .tb-headbtn 的做法用 inline-flex + line-height:0 让盒子收紧到
      // svg；position:relative 同时给角标组（t-89 的 .tb-badges）提供定位上下文——此前没有定位祖先时，
      // 角标被钉到视口右上 / 右下角。
      '.tb-icon{position:relative;display:inline-flex;align-items:center;justify-content:center;line-height:0}',
      '.tb-icon>svg{display:block}',
      // t-89：两枚角标并成一组（上=未完成、红=待你处理）。组的默认位置是图标右上角——侧栏收起
      // 成 36px 图标列时宿主不渲染文字标签，这里就是降级位置；能量到宿主标签时
      // （PlatformPanelIcon 量标签 rect），data-badge-anchor=label 把整组移到「任务看板」文字的
      // 右上角：角标左缘 = 文字右缘 - 1px、上缘 = 文字上缘 - 6px，只压住字形右上角 1px 宽的一条。
      '.tb-badges{position:absolute;top:-4px;right:-6px;display:inline-flex;flex-direction:column;align-items:flex-end;gap:2px;pointer-events:none}',
      '.tb-icon[data-badge-anchor=label] .tb-badges{top:var(--tb-badge-y);left:var(--tb-badge-x);right:auto;flex-direction:row;align-items:center}',
      // 侧栏图标只有 16/18px，14px 角标会盖住大半个字形：收成 border-box 的 12px；定位交给
      // .tb-badges 排（这里 position:static 覆盖 .tb-badge 的绝对定位，宿主头部角标不受影响）。
      '.tb-icon .tb-badge{position:static;box-sizing:border-box;min-width:12px;height:12px;padding:0 2px;font-size:9px}',
      '.tb-tabtitle{display:inline-flex;align-items:center;gap:5px;min-width:0}',
      // 右栏 tab 的关闭按钮由宿主 dockkit chrome 渲染（本插件只提供正文与 chip）：宿主 CSS 会在
      // tab active / focus-within 时强制显示关闭按钮。这里只收紧带本插件标题(.tb-tabtitle)的 tab——
      // 非悬停且非键盘聚焦时隐藏，悬停/聚焦时仍由宿主规则显示；:has 不被支持时整条规则被忽略，退回宿主行为。
      '[data-dockkit-tab]:has(.tb-tabtitle):not(:hover):not(:focus-within) [data-dockkit-tab-close]{opacity:0!important;pointer-events:none!important}',
      // 宿主在 hover / active 时用「标题右侧 30px 渐隐遮罩」给关闭按钮让位，而本插件 tab
      // 只有内容宽（图标 + 任务看板 ≈ 71px）——遮罩从标题 41px 处开始，会把「板」吃掉。
      // 比拉宽 tab 更省空间的做法：给 tab 右侧留出关闭按钮的 26px，并关掉这个遮罩；
      // tab 只比原宽 +7px（≈100→107），标题完整、× 落在右侧留白里。
      // 同时把宿主给 tab 的 min-width:80 放开（content-box 下它会让 tab 至少 80+padding 宽）。
      '[data-dockkit-tab]:has(.tb-tabtitle){min-width:0;padding-right:24px}',
      '[data-dockkit-tab]:has(.tb-tabtitle) [data-dockkit-tab-title]{mask-image:none!important}',

      // ── 右栏窄面板：lane 纵向堆叠 ──────────────────────────────
      '.tb-lanes{display:flex;flex-direction:column;gap:10px;min-height:0;flex:1 0 auto}',
      '.tb-page{position:relative}',
      // 页面是唯一滚动容器：flex 子项默认 flex-shrink:1 会把看板压到 min-height，
      // 内容从里面溢出、盖住页脚；这里统一禁止收缩，让 .tb-page 的 overflow-y:auto 生效。
      '.tb-page > *{flex-shrink:0}',
      '.tb-card-titlebtn{cursor:pointer}',
      '.tb-card-titlebtn:hover{text-decoration:underline}',
      // ── 任务详情浮层 ─────────────────────────────────────────
      '.tb-detail-mask{position:fixed;inset:0;z-index:9000;background:rgba(8,12,20,.55);backdrop-filter:blur(2px);display:flex;align-items:center;justify-content:center;padding:24px;overflow:auto;animation:tb-fade-in .12s ease-out}',
      '@keyframes tb-fade-in{from{opacity:0}to{opacity:1}}',
      '.tb-detail{width:100%;max-width:900px;max-height:calc(100vh - 48px);display:flex;flex-direction:column;overflow:hidden;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:14px;box-shadow:0 28px 72px rgba(0,0,0,.42);animation:tb-pop-in .14s ease-out}',
      '@keyframes tb-pop-in{from{transform:translateY(6px) scale(.99);opacity:.6}to{transform:none;opacity:1}}',
      '.tb-detail-head{display:flex;align-items:flex-start;gap:10px;padding:13px 16px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:0 0 auto}',
      // 浮层内提示条（t-71）：遮罩 z-index:9000 会盖住看板顶部横幅，跳转失败必须就近显示在浮层里。
      '.tb-detail-banner{flex:0 0 auto;padding:10px 16px 0}',
      '.tb-detail-headline{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:6px}',
      '.tb-detail-badges{display:flex;flex-wrap:wrap;align-items:center;gap:5px}',
      '.tb-detail-title{margin:0;font:var(--dsw-font-sm-13);font-weight:600;line-height:1.4;color:var(--dsw-alias-label-primary);word-break:break-word}',
      '.tb-detail-close{flex:0 0 auto;width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#68707d);font-size:18px;line-height:1;cursor:pointer}',
      '.tb-detail-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.tb-statusbadge{display:inline-flex;align-items:center;gap:4px;padding:1px 8px 1px 6px;border-radius:999px;font:var(--dsw-font-xxxs-11);font-weight:500;background:var(--dsw-alias-bg-skeleton);color:var(--dsw-alias-label-secondary,#667085)}',
      '.tb-statusbadge::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.9}',
      '.tb-statusbadge[data-status=todo]{color:var(--dsw-alias-state-business-primary,#3b82f6)}',
      '.tb-statusbadge[data-status=doing]{color:var(--dsw-alias-state-warn-primary,#d97706)}',
      '.tb-statusbadge[data-status=done]{color:var(--dsw-alias-state-success-primary,#16a34a)}',
      '.tb-statusbadge[data-status=archived]{color:var(--dsw-alias-label-tertiary,#98a2b3)}',
      '.tb-detail-chip{padding:1px 7px;border-radius:5px;background:var(--dsw-alias-bg-skeleton);color:var(--dsw-alias-label-secondary,#667085);font:var(--dsw-font-xxxs-11);white-space:nowrap}',
      '.tb-detail-row-wide{grid-column:1 / -1;align-items:center}',
      '.tb-detail-row-wide .tb-detail-sessions{margin:0}',
      '.tb-timeline{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:0;padding:7px 10px;border-radius:8px;background:var(--dsw-alias-bg-skeleton)}',
      '.tb-timeline-item{display:flex;flex-direction:column;gap:2px;min-width:0;padding:0 4px;border-left:1px solid var(--dsw-alias-border-l1)}',
      '.tb-timeline-item:first-child{border-left:0;padding-left:0}',
      '.tb-timeline-label{font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-label-secondary,#68707d)}',
      '.tb-timeline-value{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-primary);white-space:nowrap}',
      '@media (max-width: 760px){.tb-timeline{grid-template-columns:repeat(2,minmax(0,1fr));row-gap:7px}.tb-timeline-item{padding-left:0;border-left:0}}',
      '.tb-detail-body{padding:11px 16px 4px;overflow:auto;display:flex;flex-direction:column;gap:11px;flex:1 1 auto}',
      '.tb-detail-section{display:flex;flex-direction:column;gap:4px}',
      '.tb-detail-sub{margin:0;font:var(--dsw-font-xxxs-11);font-weight:600;color:var(--dsw-alias-label-secondary,#68707d);letter-spacing:.02em}',
      '.tb-detail-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:18px;row-gap:0;margin:0;font:var(--dsw-font-xxs-12)}',
      '.tb-detail-row{display:grid;grid-template-columns:74px minmax(0,1fr);gap:8px;align-items:baseline;padding:3px 0;min-width:0}',
      '@media (max-width: 760px){.tb-detail-grid{grid-template-columns:minmax(0,1fr)}.tb-detail-row{border-bottom:1px dashed var(--dsw-alias-border-l1)}.tb-detail-row:last-child{border-bottom:0}}',
      '.tb-detail-grid dt{color:var(--dsw-alias-label-secondary,#68707d);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.tb-detail-grid dd{margin:0;word-break:break-all;min-width:0;line-height:1.55}',
      '.tb-detail-text{margin:0;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-skeleton);font:var(--dsw-font-xs-12);line-height:1.7;white-space:pre-wrap;word-break:break-word;max-height:200px;overflow:auto;color:var(--dsw-alias-label-primary)}',
      '.tb-rich > :first-child{margin-top:0}',
      '.tb-rich > :last-child{margin-bottom:0}',
      '.tb-rich p{margin:0 0 8px}',
      '.tb-rich .tb-rich-h{margin:10px 0 6px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.tb-rich .tb-rich-h[data-level="1"]{font-size:13px}',
      '.tb-rich .tb-rich-list{margin:2px 0 8px;padding-left:18px;display:flex;flex-direction:column;gap:3px}',
      '.tb-rich .tb-rich-list li{line-height:1.6}',
      '.tb-rich .tb-rich-code{margin:6px 0 8px;padding:8px 10px;border-radius:7px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);font:var(--dsw-font-xxxs-11);line-height:1.6;overflow:auto;max-height:180px;white-space:pre}',
      '.tb-rich code{padding:1px 4px;border-radius:4px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);font:var(--dsw-font-xxxs-11)}',
      '.tb-rich .tb-rich-code code{padding:0;border:0;background:transparent}',
      '.tb-rich .tb-rich-quote{margin:6px 0;padding:6px 10px;border-left:2px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary,#68707d)}',
      '.tb-rich .tb-rich-hr{margin:8px 0;border:0;border-top:1px dashed var(--dsw-alias-border-l1)}',
      '.tb-rich a{color:var(--dsw-alias-state-business-primary,#3b82f6);text-decoration:underline}',
      '.tb-rich .tb-rich-tablewrap{margin:6px 0 10px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;max-height:260px}',
      '.tb-rich .tb-rich-table{width:100%;border-collapse:collapse;font:var(--dsw-font-xxs-12)}',
      '.tb-rich .tb-rich-table th{position:sticky;top:0;background:var(--dsw-alias-bg-base);padding:7px 10px;text-align:left;font-weight:600;border-bottom:1px solid var(--dsw-alias-border-l1);white-space:nowrap}',
      '.tb-rich .tb-rich-table td{padding:6px 10px;border-bottom:1px dashed var(--dsw-alias-border-l1);vertical-align:top;line-height:1.55}',
      '.tb-rich .tb-rich-table tr:last-child td{border-bottom:0}',
      '.tb-rich .tb-rich-img{display:block;max-width:100%;height:auto;margin:6px 0;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base)}',
      '.tb-rich .tb-rich-attachment{display:inline-block;padding:1px 7px;border:1px dashed var(--dsw-alias-border-l2);border-radius:4px;color:var(--dsw-alias-label-secondary,#68707d);font:var(--dsw-font-xxxs-11)}',
      '.tb-detail-result{max-height:360px}',
      '.tb-detail-result-filled{border-left:3px solid var(--dsw-alias-state-success-primary,#16a34a)}',
      '.tb-detail-result[data-status=doing]{border-left:3px solid var(--dsw-alias-state-warn-primary,#d97706)}',
      '.tb-detail-muted{color:var(--dsw-alias-label-secondary,#68707d);font-style:normal}',
      '.tb-detail-error{color:var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-state-warn-tertiary,rgba(217,119,6,.12))}',
      '.tb-detail-sessions{display:flex;flex-wrap:wrap;gap:8px}',
      '.tb-detail-sessions .tb-btn{border-radius:8px}',
      '.tb-detail-actions{display:flex;justify-content:flex-end;gap:8px;padding:9px 16px;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);flex:0 0 auto}',
      '.tb-page[data-narrow=true]{padding:10px 10px 12px;gap:9px}',
      '.tb-page[data-narrow=true] .tb-title{font-size:16px}',
      // v0.5.6：窄栏也把标题与操作按钮放在同一行；空间不够时由 flex-wrap 自动折行。
      '.tb-page[data-narrow=true] .tb-head{align-items:center;gap:8px}',
      '.tb-page[data-narrow=true] .tb-head-side{gap:6px;flex-wrap:wrap;row-gap:6px}',
      '.tb-page[data-narrow=true] .tb-optional{display:none}',
      '.tb-page[data-narrow=true] .tb-board{grid-template-columns:minmax(0,1fr)}',
      '.tb-page[data-layout=medium] .tb-board{grid-template-columns:repeat(2,minmax(0,1fr))}',
      '.tb-page[data-narrow=true] .tb-col{min-height:0;height:auto;padding:8px 8px 9px}',
      // 中/宽布局的空列占位在剩余高度里垂直居中（窄栏 lane 保持紧凑，不加高）。
      '.tb-page[data-narrow=false] .tb-col > .tb-empty{flex:1 1 auto;display:flex;align-items:center;justify-content:center}',
      '.tb-page[data-narrow=true] .tb-empty{padding:8px}',
      '.tb-page[data-narrow=true] .tb-select{max-width:100%}',
      '.tb-page[data-narrow=true] .tb-foot{font-size:10px}',

      // ── 平台看板 / 工作区 ──────────────────────────────────────
      '.tb-wsname{color:var(--dsw-alias-label-tertiary)}',
      '.tb-notice{display:flex;align-items:center;gap:8px;padding:7px 10px;border:1px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-label-tertiary)}',
      '.tb-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;min-width:0}',
      '.tb-toolbar-filter{display:inline-flex;align-items:center;gap:6px;font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-label-tertiary)}',
      '.tb-toolbar-count{font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-label-tertiary)}',
      '.tb-workspace-select{max-width:220px}',
      '.tb-platform-empty{margin-top:2px}',

      // ── 组长条（主会话 / 工作区组长，v0.2.0）────────────────────
      '.tb-leads{display:flex;align-items:center;gap:2px 10px;flex-wrap:wrap;padding:7px 10px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);font:var(--dsw-font-xxxs-11);min-width:0}',
      '.tb-lead{display:inline-flex;align-items:center;gap:5px;min-width:0;flex-wrap:wrap}',
      '.tb-lead + .tb-lead{padding-left:10px;border-left:1px solid var(--dsw-alias-border-l1)}',
      '.tb-lead-dot{width:7px;height:7px;border-radius:50%;flex:0 0 auto;background:var(--dsw-alias-state-success-primary)}',
      '.tb-lead-dot[data-status=busy]{background:var(--dsw-alias-state-warn-primary)}',
      '.tb-lead-dot[data-status=offline],.tb-lead-dot[data-status=missing],.tb-lead-dot[data-status=archived]{background:var(--dsw-alias-label-tertiary)}',
      '.tb-lead-label{color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:230px}',
      '.tb-lead-state{color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
      '.tb-lead-hint{flex-basis:100%;color:var(--dsw-alias-label-tertiary);line-height:1.45}',
      '.tb-lead-btn{height:22px;padding:0 8px}',
      '.tb-page[data-narrow=true] .tb-leads{padding:5px 8px;gap:2px 8px}',
      '.tb-page[data-narrow=true] .tb-lead-label{max-width:160px}',


      // ── 待处理列（v0.2.2 顶部条 → v0.5.4 起两块看板统一用派生列，顶部条已删）──
      // 平台看板「待处理」派生列（放在「待开始」之前；v0.5.3 起列里除提问卡还有阻塞卡，
      // 两类都没有时整列不渲染）。
      '.tb-board[data-needs=true]{grid-template-columns:repeat(5,minmax(0,1fr))}',
      // v0.5.4：「已归档」列默认隐藏（data-archive=false 表示未渲染）→ 网格按可见列数收缩，
      // 不留空列；待处理 + 归档同时出现时最多 5 列（4 个状态列 + 待处理）。
      '.tb-board[data-archive=false]{grid-template-columns:repeat(3,minmax(0,1fr))}',
      '.tb-board[data-needs=true][data-archive=false]{grid-template-columns:repeat(4,minmax(0,1fr))}',
      // 右栏 medium（560–900px 两列）里「待处理 + 隐藏归档」仍是 2 列：这条选择器与上面组合规则同级，
      // 必须写在后面，否则会被顶成 4 列（右栏宽度不够，会溢出 / 挤爆列头）。
      '.tb-page[data-layout=medium] .tb-board[data-needs=true][data-archive=false]{grid-template-columns:repeat(2,minmax(0,1fr))}',
      '.tb-col[data-status=needsUser]{border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 30%,transparent);border-radius:var(--dsw-radius-md);padding:9px 9px 11px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 5%,var(--dsw-alias-bg-layer-1))}',
      '.tb-needs-card-q{margin:4px 0 0;font:var(--dsw-font-xxxs-11);line-height:1.5;color:var(--dsw-alias-label-secondary);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}',
      '.tb-needs-card .tb-card-actions{margin-top:6px}',
      // 阻塞卡（doing + lastError，v0.5.3）：左缘警示色 + 一行首行异常摘要（单行省略，全文在详情「最近异常」）。
      '.tb-card[data-attention=blocked]{border-left-color:var(--tb-danger,var(--dsw-alias-state-error-primary,#d97706));background:color-mix(in srgb,var(--tb-danger,var(--dsw-alias-state-error-primary,#d97706)) 4%,var(--dsw-alias-bg-base))}',
      '.tb-card[data-attention=blocked]:hover{border-left-color:var(--tb-danger,var(--dsw-alias-state-error-primary,#d97706))}',
      '.tb-card-attn{display:flex;align-items:center;gap:5px;min-width:0;font:var(--dsw-font-xxxs-11)}',
      '.tb-card-attn-label{flex:0 0 auto;padding:0 5px;border-radius:999px;background:color-mix(in srgb,var(--tb-danger,var(--dsw-alias-state-error-primary,#d97706)) 16%,transparent);color:var(--tb-danger,var(--dsw-alias-state-error-primary,#d97706));font-weight:600}',
      '.tb-card-attn-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}',
      // 详情浮层的「需要你处理」区（问题 / 选项 / 自由输入 / 回复并继续 / 最近回答）。
      '.tb-detail-needs{border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,transparent);border-radius:var(--dsw-radius-md);padding:9px 11px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 6%,transparent);gap:7px}',
      '.tb-needs-question{margin:0;font:var(--dsw-font-xs-12);line-height:1.6;white-space:pre-wrap;word-break:break-word}',
      '.tb-needs-options{display:flex;flex-wrap:wrap;gap:6px}',
      '.tb-answer{min-height:60px;height:auto}',
      '.tb-detail-needs-actions{display:flex;justify-content:flex-end;gap:8px}',
      '.tb-needs-error{margin:0;font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-state-error-primary)}',
      '.tb-needs-hint{margin:0;font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-label-tertiary)}',
      '.tb-detail-lastanswer{margin:0;padding:6px 8px;border-radius:6px;background:var(--dsw-alias-bg-skeleton);font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word}',
      // 独立红色角标：与 todo 角标同一形状，放在按钮 / 图标的另一角，不抢 todo 数字。
      '.tb-badge-needs{top:auto;bottom:-3px;right:-5px;background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-primary-foreground)}',

      // ── Apple 风格皮肤（最后追加，覆盖上面的基础样式）──────────
      // 设计参照 macOS / Linear：层次分明的画布 + 泳道底槽 + 状态色左缘卡片、发丝分隔线、胶囊按钮、柔和阴影。
      // 颜色全部走宿主主题 token，亮色 / 深色模式自动跟随。
      // 令牌挂在 body 上：宿主主题的 --dsw-alias-* 就定义在 body 作用域（:root 上取不到）。
      'body{--tb-surface:var(--dsw-alias-bg-base);--tb-canvas:color-mix(in srgb,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)) 78%,var(--dsw-alias-bg-base));--tb-col-bg:color-mix(in srgb,var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base)) 46%,var(--dsw-alias-bg-base));--tb-tint:color-mix(in srgb,var(--dsw-alias-bg-skeleton,var(--dsw-alias-bg-base)) 65%,var(--dsw-alias-bg-base));--tb-hairline:var(--dsw-alias-border-l2);--tb-hairline-soft:var(--dsw-alias-border-l1);--tb-text:var(--dsw-alias-label-primary);--tb-text-2:var(--dsw-alias-label-secondary);--tb-text-3:var(--dsw-alias-label-tertiary);--tb-accent:var(--dsw-alias-state-business-primary,#0071e3);--tb-danger:var(--dsw-alias-state-error-primary,#ec1313);--tb-pill:980px;--tb-shadow-1:0 1px 2px rgba(15,17,21,.04),0 4px 14px rgba(15,17,21,.05);--tb-shadow-2:0 8px 24px rgba(15,17,21,.11),0 2px 6px rgba(15,17,21,.05)}',
      // 页面：柔和画布底座 + 细滚动条
      '.tb-page{gap:11px;background:var(--tb-canvas);border:1px solid var(--tb-hairline-soft);border-radius:16px;padding:15px 18px 16px;width:calc(100% - 20px);height:calc(100% - 20px);margin:10px;scrollbar-width:thin}',
      '.tb-page[data-narrow=true]{width:calc(100% - 12px);height:calc(100% - 12px);margin:6px;padding:11px 11px 13px;border-radius:13px;gap:9px}',
      // 主区看板：窗口变窄时自动降列（平台页不经过面板宽度测量）
      '@media (max-width:1180px){.tb-platform .tb-board,.tb-platform .tb-board[data-needs=true],.tb-platform .tb-board[data-archive=false],.tb-platform .tb-board[data-needs=true][data-archive=false]{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      '@media (max-width:820px){.tb-platform .tb-optional{display:none}.tb-platform .tb-head{flex-direction:column;align-items:stretch}.tb-platform .tb-head-side{justify-content:flex-start}}',
      '@media (max-width:620px){.tb-platform .tb-board,.tb-platform .tb-board[data-needs=true],.tb-platform .tb-board[data-archive=false],.tb-platform .tb-board[data-needs=true][data-archive=false]{grid-template-columns:minmax(0,1fr)}}',
      '.tb-title{font:600 17px/1.3 var(--dsh-font-family-text-default,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif);color:var(--tb-text);letter-spacing:-.015em}',
      '.tb-sub{color:var(--tb-text-2);font-size:11.5px;line-height:1.4}',
      '.tb-dot{box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary) 18%,transparent)}',
      '.tb-dot[data-on=false]{box-shadow:none}',
      '.tb-head{gap:10px;padding-bottom:9px;border-bottom:1px solid var(--tb-hairline-soft);align-items:center}',
      '.tb-head-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}',
      '.tb-head-side{gap:6px}',
      // 输入 / 下拉
      '.tb-input,.tb-select{height:29px;border-radius:8px;border:1px solid var(--tb-hairline);background:var(--tb-surface);color:var(--tb-text);font-size:12px;padding:0 10px;box-shadow:none;transition:border-color .15s ease,box-shadow .15s ease,background-color .15s ease}',
      '.tb-select{height:27px;font-size:11.5px;padding:0 8px;cursor:pointer}',
      '.tb-select:hover:not(:disabled){border-color:color-mix(in srgb,var(--tb-text-2) 45%,var(--tb-hairline))}',
      '.tb-input:focus,.tb-select:focus,.tb-textarea:focus{outline:0;border-color:var(--tb-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--tb-accent) 18%,transparent)}',
      '.tb-input::placeholder,.tb-textarea::placeholder{color:var(--tb-text-3)}',
      '.tb-textarea{border-radius:8px;border:1px solid var(--tb-hairline);background:var(--tb-surface);transition:border-color .15s ease,box-shadow .15s ease}',
      // 新建区（与组长条、卡片统一表面质感）
      '.tb-composer{background:var(--tb-surface);border:1px solid var(--tb-hairline-soft);border-radius:12px;padding:10px 12px;gap:8px;box-shadow:var(--tb-shadow-1);transition:border-color .18s ease,box-shadow .18s ease}',
      '.tb-composer:focus-within{border-color:color-mix(in srgb,var(--tb-accent) 42%,var(--tb-hairline))}',
      '.tb-linkbtn{font-weight:500;color:var(--tb-accent);text-decoration:none}',
      '.tb-linkbtn:hover{text-decoration:underline}',
      // 胶囊按钮
      '.tb-btn{height:27px;padding:0 12px;border:1px solid var(--tb-hairline-soft);border-radius:var(--tb-pill);background:var(--tb-surface);color:var(--tb-text);font:500 11.5px/1 var(--dsh-font-family-text-default,-apple-system,sans-serif);letter-spacing:0;box-shadow:0 1px 1px rgba(15,17,21,.03);transition:background .15s ease,border-color .15s ease,color .15s ease,opacity .15s ease,transform .1s ease,box-shadow .15s ease}',
      '.tb-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);border-color:var(--tb-hairline);color:var(--tb-text)}',
      '.tb-btn:active:not(:disabled){transform:scale(.98)}',
      '.tb-btn:disabled{opacity:.42;cursor:not-allowed;box-shadow:none}',
      '.tb-btn-sm{height:24px;padding:0 9px;font-size:11px;box-shadow:none}',
      '.tb-btn-primary{background:var(--tb-accent);color:var(--dsw-alias-label-primary-foreground,#fff);border-color:transparent;box-shadow:0 1px 2px color-mix(in srgb,var(--tb-accent) 30%,transparent)}',
      '.tb-btn-primary:hover:not(:disabled){background:var(--tb-accent);border-color:transparent;filter:brightness(1.05);color:var(--dsw-alias-label-primary-foreground,#fff)}',
      '.tb-btn-active{border-color:color-mix(in srgb,var(--tb-accent) 45%,var(--tb-hairline));background:color-mix(in srgb,var(--tb-accent) 12%,var(--tb-surface));color:var(--tb-accent)}',
      // 设置面板 & 定时 SOP 独立页面（v0.3.6 / v0.8.0）
      '.tb-subpage{display:flex;flex-direction:column;gap:12px;flex:1 1 auto;min-height:0;overflow-y:auto;padding-bottom:12px}',
      '.tb-subpage-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-bottom:6px;border-bottom:1px solid var(--tb-hairline-soft)}',
      '.tb-subpage-head-left{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.tb-settings{display:flex;flex-direction:column;gap:12px}',
      '.tb-settings-card{display:flex;flex-direction:column;gap:10px;padding:13px 15px;background:var(--tb-surface);border:1px solid var(--tb-hairline-soft);border-radius:12px;box-shadow:var(--tb-shadow-1)}',
      '.tb-settings-head{display:flex;align-items:center;gap:8px;justify-content:space-between}',
      '.tb-settings-title{margin:0;font:600 13.5px/1.35 var(--dsh-font-family-text-default,-apple-system,sans-serif);color:var(--tb-text)}',
      '.tb-settings-card-title{margin:0;font:600 12.5px/1.35 var(--dsh-font-family-text-default,-apple-system,sans-serif);color:var(--tb-text)}',
      '.tb-settings-badge{padding:2px 8px;border-radius:var(--tb-pill);background:color-mix(in srgb,var(--tb-accent) 12%,var(--tb-surface));color:var(--tb-accent);font-size:10.5px;font-weight:500}',
      '.tb-settings-body{display:flex;flex-direction:column;gap:10px}',
      '.tb-settings-row{display:flex;align-items:center;gap:14px;flex-wrap:wrap;padding-bottom:8px;border-bottom:1px solid var(--tb-hairline-soft)}',
      '.tb-settings-field{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--tb-text-2)}',
      '.tb-settings-label{font-weight:600;font-size:11.5px;color:var(--tb-text)}',
      '.tb-settings-hint{margin:0;font-size:11px;color:var(--tb-text-3);line-height:1.45}',
      '.tb-settings-presets{display:flex;flex-wrap:wrap;gap:5px;align-items:center}',
      '.tb-settings-custom{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-top:2px}',
      '.tb-settings-input{width:88px;height:26px;font-variant-numeric:tabular-nums}',
      '.tb-settings-unit{font-size:11px;color:var(--tb-text-2)}',
      // v0.8.0：定时 SOP 列表与表单卡片
      '.tb-schedule-form{display:flex;flex-direction:column;gap:10px;padding:13px 15px;background:var(--tb-surface);border:1px solid color-mix(in srgb,var(--tb-accent) 32%,var(--tb-hairline-soft));border-radius:12px;box-shadow:var(--tb-shadow-1);flex-shrink:0}',
      '.tb-schedule-list{display:flex;flex-direction:column;gap:9px}',
      '.tb-schedule-card{display:flex;flex-direction:column;gap:7px;padding:12px 14px;background:var(--tb-surface);border:1px solid var(--tb-hairline-soft);border-radius:12px;box-shadow:var(--tb-shadow-1)}',
      '.tb-schedule-card[data-enabled=false]{opacity:.72}',
      '.tb-schedule-top{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.tb-schedule-title-wrap{display:flex;align-items:center;gap:7px;min-width:0;flex-wrap:wrap}',
      '.tb-schedule-title{font-weight:600;font-size:13px;color:var(--tb-text)}',
      '.tb-schedule-pill{padding:2px 7px;border-radius:var(--tb-pill);background:var(--dsw-alias-bg-skeleton);color:var(--tb-text-2);font-size:10.5px;font-weight:500}',
      '.tb-schedule-pill[data-accent=true]{background:color-mix(in srgb,var(--tb-accent) 12%,var(--tb-surface));color:var(--tb-accent)}',
      '.tb-schedule-note{margin:0;font-size:11.5px;color:var(--tb-text-2);line-height:1.5;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-wrap}',
      '.tb-schedule-field-group{display:flex;flex-direction:column;gap:4px}',
      '.tb-schedule-block{margin:0;padding:6px 9px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-bg-skeleton) 55%,var(--tb-surface));font-size:11.5px;color:var(--tb-text-2);line-height:1.5;white-space:pre-wrap;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}',
      '.tb-schedule-block[data-kind=verify]{border-left:2px solid var(--tb-accent)}',
      '.tb-schedule-block-tag{display:inline-block;margin-right:6px;font-weight:600;color:var(--tb-text)}',
      '.tb-schedule-hint{margin:0;font-size:11.5px;color:var(--tb-text-3)}',
      '.tb-subpage-tabs{display:inline-flex;align-items:center;gap:4px;padding:3px;border-radius:10px;background:var(--dsw-alias-bg-skeleton)}',
      '.tb-subpage-tab{border:none;background:transparent;color:var(--tb-text-2);font-size:12px;font-weight:500;padding:4px 11px;border-radius:7px;cursor:pointer;transition:background .15s,color .15s}',
      '.tb-subpage-tab[data-active=true]{background:var(--tb-surface);color:var(--tb-text);font-weight:600;box-shadow:var(--tb-shadow-1)}',
      '.tb-schedule-status{display:inline-flex;align-items:center;padding:1px 6px;border-radius:var(--tb-pill);font-size:10.5px;font-weight:600}',
      '.tb-schedule-status[data-tone=ok]{background:color-mix(in srgb,var(--tb-success,#10b981) 14%,var(--tb-surface));color:var(--tb-success,#10b981)}',
      '.tb-schedule-status[data-tone=doing]{background:color-mix(in srgb,var(--tb-accent) 14%,var(--tb-surface));color:var(--tb-accent)}',
      '.tb-schedule-status[data-tone=warn]{background:color-mix(in srgb,var(--tb-warn,#f59e0b) 16%,var(--tb-surface));color:var(--tb-warn,#b45309)}',
      '.tb-schedule-status[data-tone=error]{background:color-mix(in srgb,var(--tb-danger) 14%,var(--tb-surface));color:var(--tb-danger)}',
      '.tb-schedule-status[data-tone=muted]{background:var(--dsw-alias-bg-skeleton);color:var(--tb-text-3)}',
      '.tb-schedule-meta{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--tb-text-3)}',
      '.tb-schedule-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.tb-schedule-check{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--tb-text-2);cursor:pointer;user-select:none}',
      '.tb-schedule-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:36px 20px;background:var(--tb-surface);border:1px dashed var(--tb-hairline);border-radius:12px;color:var(--tb-text-3);font-size:12px;text-align:center}',
      // v0.11.0：可视化 SOP 流程图编辑器（拖拽卡片 + SVG 贝塞尔连线 + 列表迷你流预览）
      '.tb-flow-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.tb-flow-bar{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap}',
      '.tb-flow-bar-left{display:flex;align-items:center;gap:5px;flex-wrap:wrap}',
      '.tb-flow-add-btn{display:inline-flex;align-items:center;gap:5px}',
      '.tb-flow-dot{display:inline-block;width:7px;height:7px;border-radius:50%;flex:0 0 auto}',
      '.tb-flow-dot[data-kind=trigger]{background:#3b82f6}',
      '.tb-flow-dot[data-kind=step]{background:var(--tb-accent)}',
      '.tb-flow-dot[data-kind=verify]{background:#10b981}',
      '.tb-flow-dot[data-kind=fail]{background:#f59e0b}',
      '.tb-flow-hint{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 9px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-bg-skeleton) 55%,var(--tb-surface));font-size:11px;color:var(--tb-text-3)}',
      '.tb-flow-hint[data-connecting=true]{background:color-mix(in srgb,var(--tb-accent) 12%,var(--tb-surface));color:var(--tb-accent);font-weight:500}',
      '.tb-flow-canvas{position:relative;width:100%;height:310px;overflow:auto;border-radius:12px;border:1px solid var(--tb-hairline-soft);background-color:color-mix(in srgb,var(--dsw-alias-bg-skeleton) 34%,var(--tb-surface));background-image:radial-gradient(color-mix(in srgb,var(--tb-text-3) 26%,transparent) 1px,transparent 1px);background-size:18px 18px;user-select:none}',
      '.tb-flow-stage{position:relative;min-width:100%;min-height:296px}',
      '.tb-flow-svg{position:absolute;left:0;top:0;pointer-events:none;overflow:visible}',
      '.tb-flow-edge-hit{fill:none;stroke:transparent;stroke-width:14;pointer-events:stroke;cursor:pointer}',
      '.tb-flow-edge{fill:none;stroke:color-mix(in srgb,var(--tb-text-3) 68%,var(--tb-accent));stroke-width:2;pointer-events:none;transition:stroke .12s}',
      '.tb-flow-edge[data-tone=pass]{stroke:#10b981}',
      '.tb-flow-edge[data-tone=fail]{stroke:#f59e0b;stroke-dasharray:5 3}',
      '.tb-flow-edge-preview{fill:none;stroke:var(--tb-accent);stroke-width:2;stroke-dasharray:5 4;pointer-events:none}',
      '.tb-flow-edge-pill{position:absolute;transform:translate(-50%,-50%);display:inline-flex;align-items:center;gap:2px;padding:1px 5px;border-radius:999px;background:var(--tb-surface);border:1px solid var(--tb-hairline);box-shadow:var(--tb-shadow-1);font-size:10px;line-height:1.35;z-index:4;white-space:nowrap}',
      '.tb-flow-edge-pill[data-tone=pass]{border-color:color-mix(in srgb,#10b981 55%,var(--tb-hairline));color:#059669}',
      '.tb-flow-edge-pill[data-tone=fail]{border-color:color-mix(in srgb,#f59e0b 55%,var(--tb-hairline));color:#d97706}',
      '.tb-flow-edge-label{border:none;background:transparent;color:inherit;font:500 10px/1.3 inherit;padding:1px 3px;cursor:pointer}',
      '.tb-flow-edge-label:hover{text-decoration:underline}',
      '.tb-flow-edge-del{border:none;background:transparent;color:var(--tb-text-3);font-size:11px;line-height:1;padding:0 2px;cursor:pointer;border-radius:4px}',
      '.tb-flow-edge-del:hover{color:var(--tb-danger);background:color-mix(in srgb,var(--tb-danger) 12%,transparent)}',
      '.tb-flow-node{position:absolute;width:196px;min-height:88px;border-radius:11px;background:var(--tb-surface);border:1.5px solid var(--tb-hairline-soft);border-top-width:3px;box-shadow:var(--tb-shadow-1);display:flex;flex-direction:column;z-index:2;transition:border-color .12s,box-shadow .12s}',
      '.tb-flow-node[data-kind=trigger]{border-top-color:#3b82f6}',
      '.tb-flow-node[data-kind=step]{border-top-color:var(--tb-accent)}',
      '.tb-flow-node[data-kind=verify]{border-top-color:#10b981}',
      '.tb-flow-node[data-kind=fail]{border-top-color:#f59e0b}',
      '.tb-flow-node[data-selected=true]{border-color:var(--tb-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--tb-accent) 18%,transparent),var(--tb-shadow-2);z-index:3}',
      '.tb-flow-node[data-connect-target=true]{border-style:dashed;border-color:#10b981;cursor:crosshair}',
      '.tb-flow-node[data-connect-target=true]:hover{box-shadow:0 0 0 3px color-mix(in srgb,#10b981 22%,transparent),var(--tb-shadow-2)}',
      '.tb-flow-node-head{display:flex;align-items:center;gap:5px;padding:7px 9px 5px;border-bottom:1px solid var(--tb-hairline-soft);cursor:grab}',
      '.tb-flow-node-head:active{cursor:grabbing}',
      '.tb-flow-node-kind{padding:1px 5px;border-radius:5px;font-size:9.5px;font-weight:600;flex:0 0 auto}',
      '.tb-flow-node-kind[data-kind=trigger]{background:color-mix(in srgb,#3b82f6 14%,var(--tb-surface));color:#2563eb}',
      '.tb-flow-node-kind[data-kind=step]{background:color-mix(in srgb,var(--tb-accent) 14%,var(--tb-surface));color:var(--tb-accent)}',
      '.tb-flow-node-kind[data-kind=verify]{background:color-mix(in srgb,#10b981 14%,var(--tb-surface));color:#059669}',
      '.tb-flow-node-kind[data-kind=fail]{background:color-mix(in srgb,#f59e0b 16%,var(--tb-surface));color:#d97706}',
      '.tb-flow-node-title{font-weight:600;font-size:12px;color:var(--tb-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 auto;min-width:0}',
      '.tb-flow-node-del{border:none;background:transparent;color:var(--tb-text-3);font-size:12px;line-height:1;padding:1px 4px;border-radius:5px;cursor:pointer;flex:0 0 auto}',
      '.tb-flow-node-del:hover{color:var(--tb-danger);background:color-mix(in srgb,var(--tb-danger) 12%,transparent)}',
      '.tb-flow-node-body{padding:6px 9px 8px;font-size:11px;color:var(--tb-text-2);line-height:1.45;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-wrap;min-height:38px;cursor:pointer}',
      '.tb-flow-node-body[data-empty=true]{color:var(--tb-text-3);font-style:italic}',
      '.tb-flow-port{position:absolute;top:44px;width:13px;height:13px;border-radius:50%;border:2px solid var(--tb-surface);background:color-mix(in srgb,var(--tb-text-3) 65%,var(--tb-accent));box-shadow:0 0 0 1px var(--tb-hairline);transform:translateY(-50%);cursor:crosshair;padding:0;z-index:5;transition:transform .12s,background .12s}',
      '.tb-flow-port:hover{transform:translateY(-50%) scale(1.22);background:var(--tb-accent)}',
      '.tb-flow-port-in{left:-7px}',
      '.tb-flow-port-out{right:-7px}',
      '.tb-flow-port[data-active=true]{background:var(--tb-accent);transform:translateY(-50%) scale(1.28);box-shadow:0 0 0 3px color-mix(in srgb,var(--tb-accent) 26%,transparent)}',
      '.tb-flow-port[data-target=true]{background:#10b981;box-shadow:0 0 0 3px color-mix(in srgb,#10b981 26%,transparent)}',
      '.tb-flow-inspector{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-bg-skeleton) 46%,var(--tb-surface));border:1px solid var(--tb-hairline-soft)}',
      '.tb-flow-inspector-row{display:flex;align-items:center;gap:7px;flex-wrap:wrap}',
      '.tb-flow-strip{display:flex;align-items:center;gap:4px;overflow-x:auto;padding:7px 9px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-bg-skeleton) 42%,var(--tb-surface));border:1px solid var(--tb-hairline-soft);cursor:pointer}',
      '.tb-flow-strip:hover{border-color:color-mix(in srgb,var(--tb-accent) 38%,var(--tb-hairline-soft))}',
      '.tb-flow-chip{display:inline-flex;flex-direction:column;gap:2px;min-width:96px;max-width:156px;padding:5px 8px;border-radius:8px;background:var(--tb-surface);border:1px solid var(--tb-hairline-soft);border-left:3px solid var(--tb-accent);flex:0 0 auto}',
      '.tb-flow-chip[data-kind=trigger]{border-left-color:#3b82f6}',
      '.tb-flow-chip[data-kind=step]{border-left-color:var(--tb-accent)}',
      '.tb-flow-chip[data-kind=verify]{border-left-color:#10b981}',
      '.tb-flow-chip[data-kind=fail]{border-left-color:#f59e0b}',
      '.tb-flow-chip-head{display:flex;align-items:center;gap:4px;font-size:10px;font-weight:600;color:var(--tb-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.tb-flow-chip-sub{font-size:10px;color:var(--tb-text-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.tb-flow-arrow{display:inline-flex;flex-direction:column;align-items:center;justify-content:center;gap:1px;color:var(--tb-text-3);flex:0 0 auto;padding:0 1px}',
      '.tb-flow-arrow-lbl{font-size:9px;font-weight:600;color:var(--tb-text-2);line-height:1}',
      '.tb-flow-arrow-lbl[data-tone=fail]{color:#d97706}',
      '.tb-flow-arrow-lbl[data-tone=pass]{color:#059669}',
      // v0.6.1：设置内 MCP 配置一键复制区
      '.tb-settings-section{display:flex;flex-direction:column;gap:7px;padding-top:9px;border-top:1px solid var(--tb-hairline-soft)}',
      '.tb-mcp-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.tb-mcp-url{font:500 10.5px/1.3 ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--tb-accent);background:color-mix(in srgb,var(--tb-accent) 10%,var(--tb-surface));padding:2px 7px;border-radius:var(--tb-pill);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.tb-mcp-code{margin:0;padding:8px 10px;border-radius:8px;border:1px solid var(--tb-hairline-soft);background:color-mix(in srgb,var(--dsw-alias-bg-skeleton) 55%,var(--tb-surface));font:400 11px/1.45 ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--tb-text);overflow:auto;max-height:140px;white-space:pre;user-select:all}',
      '.tb-mcp-actions{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.tb-mcp-status{font-size:11px;color:var(--tb-accent);font-weight:500}',
      // v0.7.0：设置内 Worker 模型切换行 + 卡片重试中警示条
      '.tb-settings-model-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.tb-settings-model-select{min-width:190px;max-width:100%}',
      '.tb-settings-effort-select{min-width:96px}',
      '.tb-card-retry{display:flex;align-items:center;gap:5px;margin-top:3px;padding:2px 6px;border-radius:6px;background:color-mix(in srgb,#f0a24a 15%,var(--tb-surface));border:1px solid color-mix(in srgb,#f0a24a 40%,transparent);font-size:10.5px;line-height:1.35;color:#b45309;overflow:hidden}',
      '.tb-card-retry-label{flex:0 0 auto;font-weight:600;white-space:nowrap}',
      '.tb-card-retry-text{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.9}',
      '.tb-btn-ghost{background:transparent;border-color:transparent;color:var(--tb-text-2);box-shadow:none}',
      '.tb-btn-ghost:hover:not(:disabled){background:var(--dsw-alias-bg-skeleton);border-color:transparent;color:var(--tb-text)}',
      '.tb-btn-danger{background:transparent;border-color:transparent;color:var(--tb-danger);box-shadow:none}',
      '.tb-btn-danger:hover:not(:disabled){background:color-mix(in srgb,var(--tb-danger) 12%,transparent);border-color:color-mix(in srgb,var(--tb-danger) 28%,transparent);color:var(--tb-danger)}',
      // 提示条
      '.tb-banner{border:1px solid var(--tb-hairline-soft);border-radius:11px;background:var(--tb-surface);box-shadow:var(--tb-shadow-1);font-size:11.5px;color:var(--tb-text-2);padding:8px 11px;align-items:center}',
      '.tb-banner[data-tone=error]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 32%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,var(--tb-surface));color:var(--dsw-alias-state-error-primary)}',
      '.tb-banner[data-tone=warn]{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 34%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 9%,var(--tb-surface));color:var(--dsw-alias-state-warn-primary)}',
      '.tb-banner[data-tone=ok]{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 32%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,var(--tb-surface));color:var(--dsw-alias-state-success-primary)}',
      // v0.7.2：操作反馈悬浮 Toast（零高度占位不挤动下方内容，顶部居中弹出并自动消失）
      '.tb-toast-wrap{position:sticky;top:6px;z-index:45;height:0;overflow:visible;display:flex;justify-content:center;pointer-events:none;margin:0 0 -11px 0}',
      '.tb-page[data-narrow=true] .tb-toast-wrap{margin-bottom:-9px}',
      '.tb-toast{pointer-events:auto;align-self:flex-start;max-width:min(460px,calc(100% - 12px));padding:7px 11px 7px 14px;border-radius:999px;font-size:12px;font-weight:500;box-shadow:0 8px 24px rgba(15,23,42,.14),0 2px 6px rgba(15,23,42,.08);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);animation:tb-toast-in .2s cubic-bezier(.16,1,.3,1)}',
      '.tb-toast[data-tone=ok]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,var(--tb-surface));border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 38%,transparent)}',
      '.tb-toast[data-tone=warn]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,var(--tb-surface));border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 42%,transparent)}',
      '.tb-toast[data-tone=error]{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,var(--tb-surface));border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 42%,transparent)}',
      '@keyframes tb-toast-in{from{opacity:0;transform:translateY(-8px) scale(.97)}to{opacity:1;transform:translateY(0) scale(1)}}',
      '@media (prefers-reduced-motion: reduce){.tb-toast{animation:none}}',
      '.tb-notice{border:1px dashed var(--tb-hairline);border-radius:11px;background:var(--tb-surface);color:var(--tb-text-2)}',
      // 看板：泳道底槽 + 白色卡片（五列与四列保持完全一致的内边距与圆角）
      '.tb-board{gap:11px;min-height:0}',
      '.tb-col{background:var(--tb-col-bg);border:1px solid var(--tb-hairline-soft);border-radius:13px;padding:9px 9px 11px;gap:8px;box-shadow:inset 0 1px 0 rgba(255,255,255,.04)}',
      '.tb-col[data-status=needsUser]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 28%,var(--tb-hairline-soft));border-radius:13px;padding:9px 9px 11px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 5%,var(--tb-col-bg))}',
      '.tb-page[data-narrow=true] .tb-col{padding:8px 8px 10px;border-radius:11px}',
      '.tb-colhead{gap:6px;padding:1px 2px 6px;border-bottom:1px solid var(--tb-hairline-soft)}',
      '.tb-coldot{width:7px;height:7px;border-radius:50%;box-shadow:0 0 0 2px color-mix(in srgb,var(--tb-accent) 20%,transparent)}',
      '.tb-colname{font:600 12px/1.3 var(--dsh-font-family-text-default,-apple-system,sans-serif);color:var(--tb-text);letter-spacing:0}',
      '.tb-colcount{background:color-mix(in srgb,var(--tb-accent) 14%,var(--dsw-alias-bg-skeleton));color:var(--tb-accent);border-radius:999px;padding:0 6px;font:600 10px/16px var(--dsh-font-family-text-default,-apple-system,sans-serif);height:16px;min-width:16px;text-align:center}',
      '.tb-cards{gap:8px}',
      // 卡片：保留左侧状态色条（3px），悬停轻微上浮并加亮左缘；子卡（data-subtask=true）用虚线左缘与略浅表面区分
      '.tb-card{background:var(--tb-surface);border:1px solid var(--tb-hairline-soft);border-left:3px solid color-mix(in srgb,var(--tb-accent) 76%,var(--tb-hairline));border-radius:var(--dsw-radius-md,11px);padding:10px 11px;box-shadow:var(--tb-shadow-1);transition:box-shadow .18s ease,transform .18s ease,border-color .18s ease}',
      '.tb-card[data-subtask=true]{border-left-style:dashed;background:color-mix(in srgb,var(--tb-surface) 92%,var(--tb-canvas))}',
      '.tb-card:hover{box-shadow:var(--tb-shadow-2);border-color:var(--tb-hairline);border-left-color:var(--tb-accent);transform:translateY(-1px)}',
      // v0.5.3 阻塞卡在 Apple 皮肤下同样保持警示色左缘（悬停也不被状态色覆盖）。
      '.tb-card[data-attention=blocked]{border-left-color:var(--tb-danger);background:color-mix(in srgb,var(--tb-danger) 5%,var(--tb-surface))}',
      '.tb-card[data-attention=blocked]:hover{border-left-color:var(--tb-danger)}',
      '.tb-card-title{font:600 12.5px/1.45 var(--dsh-font-family-text-default,-apple-system,sans-serif);color:var(--tb-text);letter-spacing:0}',
      '.tb-card-titlebtn:hover{color:var(--dsw-alias-state-business-primary,#0071e3);text-decoration:none}',
      '.tb-card-workspace{color:var(--tb-text-2);font-size:10px;line-height:1.4;background:var(--tb-tint);padding:1px 6px;border-radius:5px;align-self:flex-start}',
      '.tb-empty{color:var(--tb-text-3);font-size:11px;padding:16px 8px;text-align:center;border:1px dashed var(--tb-hairline-soft);border-radius:9px;background:color-mix(in srgb,var(--tb-surface) 45%,transparent)}',
      '.tb-foot{color:var(--tb-text-3);font-size:10.5px;padding-top:4px;border-top:1px solid var(--tb-hairline-soft);flex-shrink:0}',
      '.tb-foot code{background:var(--dsw-alias-bg-skeleton);border-radius:5px;padding:1px 6px;font-size:10px}',
      '.tb-wsname{color:var(--tb-text-2);font-size:11px;font-weight:500}',
      '.tb-toolbar{padding:2px 2px 0}',
      '.tb-toolbar-filter{color:var(--tb-text-2);font-size:11px;font-weight:500}',
      '.tb-toolbar-count{color:var(--tb-text-3);font-size:11px;background:var(--tb-surface);border:1px solid var(--tb-hairline-soft);border-radius:var(--tb-pill);padding:2px 9px}',
      // v0.5.4：顶部「待你处理」粘性横幅已删（提问卡统一进「待处理」列），相关皮肤规则一并去掉。
      // 组长条：与卡片同一套表面（颜色全部走官方 --dsw-* 主题变量）
      '.tb-leads{background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:7px 11px;box-shadow:var(--tb-shadow-1);gap:4px 10px}',
      '.tb-leads.tb-leads-inline{padding:3px 9px;border-radius:999px;background:var(--tb-surface);border:1px solid var(--tb-hairline-soft);box-shadow:none;gap:4px 8px}',
      '.tb-lead + .tb-lead{border-left-color:var(--dsw-alias-border-l1)}',
      '.tb-lead-label{color:var(--dsw-alias-label-secondary);font-weight:500}',
      '.tb-lead-state,.tb-lead-hint{color:var(--dsw-alias-label-tertiary)}',
      // 组长条按钮与同行文字统一字体/字号/行高/字重：按钮默认 500 字重 + 另一套
      // 字体族 + line-height:1，会让「打开」「把当前对话设为主会话」比「组长 · xxx」
      // 低约 1px（上下不齐）。这里改成完全继承组长条正文排版。
      '.tb-leads .tb-lead-btn{font-family:inherit;font-size:inherit;font-weight:400;line-height:inherit}',
      // 详情浮层：灰色画布 + 白色分组卡片
      '.tb-detail-mask{background:rgba(15,17,21,.34);backdrop-filter:blur(12px) saturate(140%);padding:20px}',
      '.tb-detail{background:var(--tb-surface);border:1px solid var(--tb-hairline);border-radius:18px;box-shadow:0 30px 90px rgba(15,17,21,.28)}',
      '.tb-detail-head{padding:16px 18px 12px;border-bottom:1px solid var(--tb-hairline-soft);background:var(--tb-surface)}',
      '.tb-detail-title{font:600 15px/1.35 var(--dsh-font-family-text-default,-apple-system,sans-serif);color:var(--tb-text)}',
      '.tb-detail-close{border-radius:50%;color:var(--tb-text-2);background:var(--dsw-alias-bg-skeleton)}',
      '.tb-detail-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--tb-text)}',
      '.tb-detail-body{background:var(--tb-canvas);padding:12px 14px;gap:10px}',
      '.tb-detail-section{background:var(--tb-surface);border:1px solid var(--tb-hairline-soft);border-radius:var(--dsw-radius-md,12px);padding:10px 12px;gap:6px;box-shadow:0 1px 2px rgba(15,17,21,.02)}',
      '.tb-detail-sub{font:600 10.5px/1.4 var(--dsh-font-family-text-default,-apple-system,sans-serif);color:var(--tb-text-3);letter-spacing:.03em;text-transform:none}',
      '.tb-detail-row:not(:last-child){border-bottom:1px dashed var(--tb-hairline-soft)}',
      '.tb-detail-grid dt{color:var(--tb-text-3)}',
      '.tb-detail-grid dd{color:var(--tb-text)}',
      '.tb-detail-text{background:transparent;padding:0;border-radius:0;color:var(--tb-text);font-size:12px;line-height:1.65;max-height:none;overflow:visible}',
      '.tb-detail-result{max-height:none;overflow:visible;border-left:0;background:transparent;padding:0}',
      '.tb-detail-result-filled{border-left:0}',
      '.tb-detail-result[data-status=doing]{border-left:0}',
      '.tb-detail-muted{color:var(--tb-text-3)}',
      '.tb-detail-error{color:var(--tb-danger);background:transparent;padding:0}',
      '.tb-detail-sessions .tb-btn{border-radius:var(--tb-pill)}',
      '.tb-detail-chip{background:var(--dsw-alias-bg-skeleton);border-radius:6px;color:var(--tb-text-2);font-size:10px;padding:2px 7px;font-variant-numeric:tabular-nums}',
      '.tb-detail-parent{border:1px solid color-mix(in srgb,var(--tb-accent) 28%,transparent);background:color-mix(in srgb,var(--tb-accent) 10%,var(--tb-surface));color:var(--tb-accent);cursor:pointer;font-family:inherit;line-height:inherit}',
      '.tb-detail-parent:hover{background:color-mix(in srgb,var(--tb-accent) 18%,var(--tb-surface))}',
      '.tb-subtasks{display:flex;flex-direction:column;gap:5px}',
      '.tb-subtask-item{display:flex;align-items:center;gap:7px;width:100%;padding:5px 8px;border:1px solid var(--tb-hairline-soft);border-radius:8px;background:var(--tb-canvas);color:var(--tb-text);cursor:pointer;text-align:left;font:var(--dsw-font-xxs-12);transition:background .14s ease,border-color .14s ease}',
      '.tb-subtask-item:hover{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--tb-hairline)}',
      '.tb-subtask-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.tb-statusbadge{border-radius:var(--tb-pill);font-size:10px;font-weight:600;padding:2px 9px 2px 7px;background:var(--dsw-alias-bg-skeleton);color:var(--tb-text-2)}',
      '.tb-statusbadge[data-status=todo]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent);color:var(--dsw-alias-state-business-primary)}',
      '.tb-statusbadge[data-status=doing]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 16%,transparent);color:var(--dsw-alias-state-warn-primary)}',
      '.tb-statusbadge[data-status=done]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 15%,transparent);color:var(--dsw-alias-state-success-primary)}',
      '.tb-statusbadge[data-status=archived]{background:var(--dsw-alias-bg-skeleton);color:var(--tb-text-3)}',
      '.tb-timeline{background:transparent;padding:2px 0 0;border-radius:0}',
      '.tb-timeline-label{color:var(--tb-text-3);font-size:10px}',
      '.tb-timeline-value{color:var(--tb-text);font-size:12px;font-variant-numeric:tabular-nums}',
      '.tb-timeline-item{border-left:1px solid var(--tb-hairline-soft);padding:0 8px}',
      '.tb-timeline-item:first-child{border-left:0;padding-left:0}',
      '.tb-detail-actions{background:var(--tb-surface);border-top:1px solid var(--tb-hairline-soft);padding:10px 16px}',
      // 富文本：Apple 风格的表格 / 代码
      '.tb-rich .tb-rich-tablewrap{border:1px solid var(--tb-hairline-soft);border-radius:10px;background:var(--tb-surface);max-height:none}',
      '.tb-rich .tb-rich-table th{background:var(--tb-tint);color:var(--tb-text-2);border-bottom:1px solid var(--tb-hairline);font-weight:600}',
      '.tb-rich .tb-rich-table td{border-bottom:1px solid var(--tb-hairline-soft)}',
      '.tb-rich code{background:var(--tb-tint);border:0;border-radius:5px;color:var(--tb-text);padding:1px 5px}',
      '.tb-rich .tb-rich-code{background:var(--tb-tint);border:1px solid var(--tb-hairline-soft);border-radius:10px;color:var(--tb-text)}',
      '.tb-rich .tb-rich-code code{background:transparent;padding:0}',
      '.tb-rich .tb-rich-h{color:var(--tb-text);font-weight:600}',
      '.tb-rich .tb-rich-quote{border-left:3px solid var(--tb-hairline);color:var(--tb-text-2);background:transparent;padding:2px 10px}',
      '.tb-rich .tb-rich-hr{border-top:1px solid var(--tb-hairline-soft)}',
      '.tb-rich a{color:var(--dsw-alias-link,var(--tb-accent));text-decoration:none}',
      '.tb-rich a:hover{text-decoration:underline}',

      // ── 卡片精简 + 等高（t-33 / t-42）────────────────────────────
      // 卡片正文只剩标题，高度由内容决定（t-42 去掉了整卡 min-height:108px + 操作行
      // margin-top:auto——那两条会把 2 行标题的卡片撑高，多余高度全变成标题与按钮之间的空行）。
      // 等高改用「标题固定 2 行高度」：1 行标题与 2 行标题的标题块都是 2.8em（12.5px × 1.4 × 2
      // = 35px），标题与操作行之间只留 .tb-card-fixed 的 gap:5px，不再有整块空行。
      // 窄栏按钮换 2 行时卡片会变高（不裁按钮的取舍）；标题 2 行截断（line-clamp），
      // 全文放 title 属性；行内编辑态不带 .tb-card-fixed，高度自适应。
      '.tb-card-fixed{gap:5px;padding:9px 10px 8px}',
      '.tb-card-fixed .tb-card-title{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;min-height:2.8em;line-height:1.4;word-break:break-word}',
      '.tb-card-fixed .tb-card-actions{gap:4px;padding-top:2px;border-top:1px solid color-mix(in srgb,var(--tb-hairline-soft) 65%,transparent)}',
      '.tb-card-fixed .tb-card-actions .tb-btn{height:22px;padding:0 7px;font-size:10.5px;background:var(--tb-tint);border-color:transparent}',
      '.tb-card-fixed .tb-card-actions .tb-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);border-color:var(--tb-hairline-soft)}',
      '.tb-card-fixed .tb-card-actions .tb-btn-primary{background:color-mix(in srgb,var(--tb-accent) 15%,var(--tb-surface));color:var(--tb-accent);border-color:color-mix(in srgb,var(--tb-accent) 32%,transparent);font-weight:600}',
      '.tb-card-fixed .tb-card-actions .tb-btn-primary:hover:not(:disabled){background:var(--tb-accent);color:var(--dsw-alias-label-primary-foreground,#fff);border-color:transparent;filter:none}',
      '.tb-card-fixed .tb-card-actions .tb-btn-danger{background:transparent;color:var(--tb-danger)}',
      '.tb-card-fixed .tb-card-actions .tb-btn-danger:hover:not(:disabled){background:color-mix(in srgb,var(--tb-danger) 12%,transparent);border-color:transparent}',

      // ── v0.5.8：卡片「执行中」六角星转圈（worker 会话 running）─────────────
      // 11px 六角星挂在标题文字前；不活跃时**完全不渲染**（不占位），
      // inline-block + vertical-align 只作用于标题行内，不改卡片高度 / 布局。
      '.tb-card-spinner{display:inline-block;width:11px;height:11px;margin-right:5px;vertical-align:-2px;color:currentColor;animation:tb-spin 1.1s linear infinite;transform-origin:50% 50%}',
      '@keyframes tb-spin{to{transform:rotate(360deg)}}',
      // 减少动效偏好：放慢到 3s（不停，仍能看出「在跑」）。
      '@media (prefers-reduced-motion: reduce){.tb-card-spinner{animation-duration:3s}}',
      // v0.11.3：卡片操作行右侧实时运行耗时 / 完成总耗时（tabular-nums 防跳动，不增卡片高度）。
      '.tb-card-duration{margin-left:auto;display:inline-flex;align-items:center;gap:4px;font:500 10.5px/1 var(--dsh-font-family-text-default,-apple-system,sans-serif);font-variant-numeric:tabular-nums;color:var(--tb-text-3);white-space:nowrap;flex:0 0 auto}',
      '.tb-card-duration[data-running=true]{color:var(--tb-accent);font-weight:600}',
      '.tb-card-duration[data-blocked=true]{color:var(--tb-danger);font-weight:600}',
      '.tb-card-duration-dot{width:5px;height:5px;border-radius:50%;background:currentColor;opacity:.85;flex:0 0 auto}',
      // v0.12.0：未合入隔离工作树状态条（仅 worktreePath 非空时渲染，正常卡片零占位）与详情页合入/丢弃按钮区。
      '.tb-card-wt{display:flex;align-items:center;gap:5px;min-width:0;font:var(--dsw-font-xxxs-11);cursor:pointer}',
      '.tb-card-wt-label{flex:0 0 auto;padding:0 5px;border-radius:999px;background:color-mix(in srgb,var(--tb-warn,#f59e0b) 16%,transparent);color:var(--tb-warn,#b45309);font-weight:600}',
      '.tb-card-wt[data-conflict=true] .tb-card-wt-label{background:color-mix(in srgb,var(--tb-danger) 16%,transparent);color:var(--tb-danger)}',
      '.tb-card-wt-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--tb-text-3)}',
      '.tb-detail-wt-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:9px 11px;border-radius:9px;background:color-mix(in srgb,var(--tb-warn,#f59e0b) 9%,var(--tb-surface));border:1px solid color-mix(in srgb,var(--tb-warn,#f59e0b) 34%,transparent)}',
      '.tb-detail-wt-meta{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 180px}',
      '.tb-detail-wt-title{font-size:11.5px;font-weight:600;color:var(--tb-text)}',
      '.tb-detail-wt-path{font:500 10.5px/1.35 ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--tb-text-2);word-break:break-all}',
      '.tb-detail-wt-actions{display:flex;align-items:center;gap:6px;flex:0 0 auto;flex-wrap:wrap}',
    ].join('\n')

    function injectCss() {
      if (typeof document === 'undefined') return null
      const existing = document.querySelector('style[data-plugin-css="' + CSS_TAG_ID + '"]')
      if (existing) return existing
      const tag = document.createElement('style')
      tag.setAttribute('data-plugin-css', CSS_TAG_ID)
      tag.textContent = CSS
      ;(document.head || document.documentElement).appendChild(tag)
      return tag
    }

    /* ══════════════════════════════════════════════════════════════
     * i18n（locale 服务可用就注册字典，否则用内置中文）
     * ══════════════════════════════════════════════════════════════ */

    const DICT_ZH = {
      'panel.label': '任务看板',
      'guide.description': '看板在右侧栏里：待开始 / 进行中 / 已完成 / 已归档，主 Agent 会自动挑待开始的任务派发。',
      'action.openBoard': '打开任务看板（右侧栏）',
      'page.title': '任务看板',
      'page.refresh': '刷新',
      'page.refreshing': '刷新中…',
      'settings.button': '设置',
      'settings.title': '看板设置',
      'settings.backToBoard': '← 返回看板',
      'settings.sectionDispatch': '调度与 Worker 执行',
      'settings.sectionArchive': '归档自动清理',
      'schedules.button': 'SOP / 定时',
      'schedules.buttonCount': 'SOP / 定时（{n}）',
      'schedules.title': 'SOP 流程库与定时任务',
      'schedules.tabSops': 'SOP 流程库（{n}）',
      'schedules.tabSchedules': '定时任务（{n}）',
      'schedules.new': '+ 新建定时任务',
      'schedules.newTitle': '新建定时任务',
      'schedules.editTitle': '编辑定时任务',
      'schedules.empty': '还没有定时任务。你可以关联 SOP 流程库里的标准流程，配置每隔 N 分钟或每天固定时间自动触发执行。',
      'schedules.sopLink': '关联 SOP 流程',
      'schedules.sopNone': '不关联（填写自定义内容）',
      'schedules.sopLinkedHint': '已关联 SOP 流程：到点触发时自动读取该 SOP 的最新执行流程、独立验证标准与失败策略（一处修改两边生效）。',
      'schedules.sopBadge': 'SOP：{title}',
      'schedules.status.todo': '待开始',
      'schedules.status.doing': '执行中',
      'schedules.status.done': '已完成',
      'schedules.status.archived': '已归档',
      'schedules.status.needsUser': '待你处理',
      'schedules.status.error': '异常',
      'sops.new': '+ 新建 SOP',
      'sops.newTitle': '新建 SOP 流程',
      'sops.editTitle': '编辑 SOP 流程',
      'sops.empty': 'SOP 流程库还是空的。把高频排查、巡检、发版流程沉淀到这里——日常任务命中会自动照办，定时任务也能直接引用。',
      'sops.titlePlaceholder': 'SOP 名称，如：线上接口 5xx 排查流程',
      'sops.whenLabel': '适用场景 / 触发条件（组长据此自动判断是否命中）',
      'sops.whenPlaceholder': '例如：接口报错、502/503 告警排查、或用户要求做发版前检查',
      'sops.scopeGlobal': '全局通用（所有工作区都可命中此 SOP）',
      'sops.scopeGlobalPill': '全局通用',
      'sops.whenTag': '适用',
      'sops.save': '保存 SOP',
      'sops.saved': 'SOP 流程已保存',
      'sops.deleted': '已删除 SOP 流程',
      'sops.titleRequired': '请填写 SOP 名称',
      'sops.leadHint': '提示：日常任务若命中适用场景，工作区组长会自动拉取完整 SOP 执行并验证；你也可以直接在对话里让组长帮你沉淀或修改 SOP。',
      'sops.modeFlow': '流程图',
      'sops.modeForm': '表单',
      'sops.autoLayout': '自动排版',
      'sops.nodeKind.trigger': '触发',
      'sops.nodeKind.step': '步骤',
      'sops.nodeKind.verify': '验证',
      'sops.nodeKind.fail': '失败',
      'sops.nodeKindFull.trigger': '触发条件',
      'sops.nodeKindFull.step': '执行步骤',
      'sops.nodeKindFull.verify': '独立验证',
      'sops.nodeKindFull.fail': '失败处理',
      'sops.addNode.trigger': '+ 触发',
      'sops.addNode.step': '+ 步骤',
      'sops.addNode.verify': '+ 验证',
      'sops.addNode.fail': '+ 失败',
      'sops.flowHint': '拖拽卡片移动位置 · 点击右侧圆点拉出连线 · 点击连线标签切换分支或断开',
      'sops.flowConnectHint': '正在从「{title}」连线：点击目标卡片或左侧圆点完成连接',
      'sops.flowConnectCancel': '取消连线',
      'sops.edgeLabelNone': '连线',
      'sops.edgeCycleTitle': '点击切换分支标签（无 / 通过 / 不通过）',
      'sops.edgeDeleteTitle': '断开这条连线',
      'sops.portInTitle': '输入端口（点击完成连线）',
      'sops.portOutTitle': '输出端口（点击开始连线）',
      'sops.nodeBodyEmpty': '点击选中并在下方填写内容…',
      'sops.inspectorKind': '节点类型',
      'sops.inspectorTitle': '节点标题',
      'sops.inspectorBodyPlaceholder': '填写该节点的具体步骤、命令或判定标准（支持粘贴截图）…',
      'sops.inspectorConnect': '连出线',
      'sops.inspectorDelete': '删节点',
      'sops.inspectorEmpty': '点击画布中的任意卡片即可编辑节点内容。',
      'sops.openVisual': '点击进入可视化流程编辑',
      'card.stop': '停止',
      'detail.stopWorker': '停止执行',
      'detail.stoppedOk': '已中止当前在跑 Worker（改动与工作树已保留）',
      'detail.currentModel': '当前模型',
      'schedules.titlePlaceholder': 'SOP 名称，如：每 30 分钟巡检日志与告警',
      'schedules.notePlaceholder': '填写 SOP 具体步骤、检查项、异常判定标准与处理方式…（支持粘贴图片）',
      'schedules.stepsLabel': '执行流程（到点后按步骤执行）',
      'schedules.stepsPlaceholder': '例如：\n1. 拉取最近 30 分钟错误日志并归类\n2. 排查新增报错原因与影响范围\n3. 整理简明巡检结论…（支持粘贴图片）',
      'schedules.verifyLabel': '独立验证标准（执行完后必须逐项核验）',
      'schedules.verifyPlaceholder': '例如：\n- 运行测试/巡检命令退出码为 0\n- 核心接口健康检查全部 200\n- 若存在未解决严重报错则判定验证不通过',
      'schedules.onVerifyFail': '验证不通过时',
      'schedules.failPolicy.needs-user': '进「待你处理」告警（推荐）',
      'schedules.failPolicy.retry-once': '自动重试 1 次，仍失败再告警',
      'schedules.failPolicy.record-error': '仅记录异常到卡片',
      'schedules.stepsTag': '流程',
      'schedules.verifyTag': '验证',
      'schedules.leadHint': '提示：也可以直接在对话里让工作区组长帮你创建、调整或迭代定时 SOP。',
      'schedules.kind': '触发方式',
      'schedules.kind.interval': '每隔 N 分钟',
      'schedules.kind.daily': '每天固定时间',
      'schedules.intervalUnit': '分钟（1 - 10080）',
      'schedules.dailyTime': '每天执行时间',
      'schedules.execMode': '执行方式',
      'schedules.execMode.lead': '工作区组长派单（推荐）',
      'schedules.execMode.direct-worker': '直连纯 Worker',
      'schedules.skipIfActive': '上一轮任务仍在「待开始 / 进行中」时自动跳过本轮（防堆积）',
      'schedules.save': '保存定时任务',
      'schedules.cancel': '取消',
      'schedules.runNow': '立即执行',
      'schedules.pause': '暂停',
      'schedules.enable': '启用',
      'schedules.edit': '编辑',
      'schedules.delete': '删除',
      'schedules.everyMinutes': '每 {m} 分钟',
      'schedules.everyHours': '每 {h} 小时',
      'schedules.dailyAt': '每天 {time}',
      'schedules.nextRun': '下次：{time}',
      'schedules.paused': '已暂停',
      'schedules.runCount': '已执行 {n} 次',
      'schedules.lastTask': '最近任务 {id}',
      'schedules.skippedActive': '上轮未完成已跳过',
      'schedules.saved': '定时 SOP 已保存',
      'schedules.deleted': '已删除定时 SOP',
      'schedules.triggered': '已触发执行：{id}',
      'schedules.titleRequired': '请填写定时 SOP 名称',
      'schedules.intervalInvalid': '请输入 1 到 10080 之间的整数分钟数',
      'schedules.workspaceRequired': '请选择所属工作区',
      'settings.archiveRetention': '归档任务自动删除时间',
      'settings.archiveRetentionHint': '已归档的任务在保留满指定分钟数后自动从看板彻底删除（设为 0 则永不自动删除）。',
      'settings.archiveCurrent': '当前：{m} 分钟后自动删除',
      'settings.archiveCurrentNever': '当前：不自动删除',
      'settings.archiveNever': '不自动删除',
      'settings.minutes': '{m} 分钟',
      'settings.minutesUnit': '分钟（0 = 不自动删除，最多 10080）',
      'settings.save': '保存设置',
      'settings.saved': '已更新归档保留时间设置',
      'settings.archiveInvalid': '请输入 0 到 10080 之间的整数分钟数',
      'settings.worktreeIsolation': 'Git Worktree 隔离策略',
      'settings.worktreeHint': '按需隔离（推荐）：单任务直接改主工作区（看得到未提交改动、零开销），并发写任务或切片才自动切独立工作树。',
      'settings.worktreeOn': '已启用（真并发隔离）',
      'settings.worktreeOff': '已关闭（同目录串行）',
      'settings.worktreeMode.auto': '按需隔离（推荐）',
      'settings.worktreeMode.always': '始终隔离（沙箱）',
      'settings.worktreeMode.off': '关闭隔离（串行）',
      'settings.worktreeMergeMode': '工作树合入方式',
      'settings.worktreeMergeHint': '决定隔离工作树完成后如何回到主分支：合入不提交 / 一卡一提交（推荐多任务并发，每卡一条独立 commit）/ 留分支待手动审核。',
      'settings.worktreeMerge.apply': '合入工作区（不提交）',
      'settings.worktreeMerge.commit': '一卡一提交（独立 commit）',
      'settings.worktreeMerge.manual': '留分支待审核（不自动合入）',
      'card.worktreeUnmerged': '未合入',
      'card.worktreeConflict': '合入冲突',
      'card.worktreeUnmergedHint': '该任务有未合入的隔离工作树（{branch}），点击打开详情合入或丢弃',
      'detail.mergeWorktree': '合入主工作区',
      'detail.discardWorktree': '丢弃工作树',
      'detail.worktreeMerged': '已合入主工作区并清理临时分支',
      'detail.worktreeDiscarded': '已丢弃隔离工作树改动并回收临时分支',
      'detail.worktreeBanner': '存在未合入的隔离工作树',
      'settings.staleCheck': '闲置卡片巡检',
      'settings.staleCheckOff': '关闭',
      'settings.staleCheckNow': '立即巡检',
      'settings.staleCheckHint': '宿主定时静默检查（不耗 Token）：仅发现进行中卡片超过该时间且无在跑 worker 时才单次提醒组长核查，无异常直接跳过。',
      'settings.staleCheckNudged': '巡检完成：已提醒组长核查 {n} 张闲置进行中卡片',
      'settings.staleCheckClean': '巡检完成：当前没有闲置未移的进行中卡片',
      'settings.staleCheckBusy': '巡检完成：发现 {n} 张闲置卡片，对应组长当前正忙，稍后会自动提醒',
      'settings.staleCheckOffline': '巡检完成：发现 {n} 张闲置卡片，但对应工作区组长离线或不可用，请打开或重建组长后处理',
      'settings.longRunCheck': '耗时提醒巡检',
      'settings.longRunCheckOff': '关闭',
      'settings.longRunCheckHint': '正在运行或重试中的卡片超过该耗时时，自动提醒工作区组长主动查看进展（无超时任务零 Token）。',
      'settings.mcpTitle': 'MCP 接入（外部大脑直连 Worker）',
      'settings.mcpHint': '供 Claude Code / Antigravity / Cursor 等外部 AI 直接驱动 DSH 纯执行 Worker（绕过组长大脑，自动 Worktree 隔离与三方合入）。点下方「复制发给 Agent」可一键带走 MCP 配置与指挥/执行分工规范，让主智能体自动写好配置与 AGENTS.md 记忆。',
      'settings.mcpTab.http': 'HTTP JSON（通用/反重力）',
      'settings.mcpTab.claude': 'Claude Code 命令',
      'settings.mcpTab.stdio': 'stdio 桥接 JSON',
      'settings.mcpTab.prompt': '发给 Agent 一键配置',
      'settings.mcpCopy': '复制配置',
      'settings.mcpCopyUrl': '复制地址',
      'settings.mcpCopyPrompt': '复制发给 Agent（MCP + 规范记忆）',
      'settings.mcpCopied': '已复制到剪贴板 ✓',
      'settings.mcpCopyFailed': '复制失败，请手动选中上方配置复制',
      'settings.workerModel': 'Worker 模型',
      'settings.workerModelHint': '切换后全部在跑 Worker 下次请求自动生效；正在报错重试的会自动中断并原地续跑，之后新派任务也默认用该模型。',
      'settings.workerModelFollow': '跟随组长 / 默认',
      'settings.workerModelInterrupt': '立即中断在跑生效',
      'settings.workerModelInterruptHint': '若某个 Worker 正卡在旧接口超时等待还没开始重试，点此立即中断并用新模型原地续跑（不丢上下文与改动）。',
      'settings.workerModelApplied': 'Worker 模型已切为 {model}（同步 {applied} 个在跑，立即续跑 {interrupted} 个）',
      'settings.workerModelCleared': '已恢复 Worker 模型为「跟随组长 / 默认」',
      'settings.reasoningEffort': '思考强度',
      'settings.reasoningDefault': '默认',
      'settings.reasoningDefaultWith': '默认（{name}）',
      'card.retrying': '重试 ×{n}',
      'card.retryingHint': '模型请求失败正在重试（{msg}），可在右上角「设置」切换 Worker 模型立即解救',
      'detail.worktree': '隔离工作树',
      'poll.on': '每 {interval} 轮询',
      'poll.off': '轮询已暂停',
      'poll.lastRun': '上次检查 {time}',
      'poll.never': '尚未检查',
      'poll.lastDispatch': '上次派发 {time} → {session}',
      'poll.pause': '暂停轮询',
      'poll.resume': '恢复轮询',
      'poll.interval': '间隔',
      'dispatch.mode': '派发到',
      'dispatch.mode.workspace-lead': '工作区组长（推荐）',
      'dispatch.mode.new': '新对话',
      'dispatch.mode.creator': '回发起对话',
      'dispatch.mode.auto': '空闲会话',
      'dispatch.modeHint': '工作区组长：任务交给所属工作区的常驻组长执行（推荐）；新对话：每个任务在它自己的工作区新开一个对话执行；回发起对话：派回创建它的那个对话；空闲会话：自动挑一个空闲会话。',
      'poll.skip.poll-disabled': '轮询已暂停',
      'poll.skip.agent-busy': '目标会话正在运行，稍后自动重试',
      'poll.skip.agent-offline': '任务指定的会话不在线',
      'poll.skip.no-live-agent': '没有在线的会话，打开一个会话即可派发',
      'poll.skip.no-agents-service': 'agents 服务不可用',
      'poll.skip.followup-failed': '投递消息失败',
      'composer.title': '添加任务',
      'composer.placeholder': '一句话说清要做什么，回车添加（支持粘贴图片）…',
      'composer.note': '补充备注（背景 / 范围 / 验收标准）',
      'composer.addNote': '加备注',
      'composer.hideNote': '收起备注',
      'composer.submit': '添加到待开始',
      'composer.uploading': '图片上传中…',
      'composer.removeImage': '移除图片',
      'composer.imageTooMany': '一次最多粘贴 {n} 张图片，请分次粘贴',
      'composer.imageTooLarge': '单张图片不能超过 {mb} MB，已跳过 {n} 张',
      'composer.attachmentTooMany': '一条任务最多 {max} 个图片附件（当前 {n} 个）',
      'composer.imageFailed': '读取剪贴板图片失败',
      'composer.autoHint': '加进「待开始」后由主 Agent 自动接手，你只管加任务和看结论。',
      'composer.autoHintWorkspace': '加进「待开始」后由主 Agent 自动接手；任务会回到本对话执行（工作区：{name}）。',
      'composer.empty': '先写任务标题',
      'detail.imageLoading': '图片加载中…',
      'detail.imageFailed': '图片不可用',
      'column.todo': '待开始',
      'column.doing': '进行中',
      'column.done': '已完成',
      'column.archived': '已归档',
      'column.empty.todo': '没有待开始的任务。加一条，主 Agent 会自动派发。',
      'column.empty.doing': '没有正在执行的任务。',
      'column.empty.done': '还没有完成的任务。',
      'column.empty.archived': '归档区是空的。',
      'column.dispatchAll': '全部派发',
      'column.archiveAll': '全部归档',
      'card.start': '开始',
      'card.dispatchNow': '立即派发',
      'card.complete': '完成',
      'card.reopen': '打回',
      'card.archive': '归档',
      'card.unarchive': '重新打开',
      'card.edit': '编辑',
      'card.delete': '删除',
      'card.save': '保存',
      'card.cancel': '取消',
      'card.deleteConfirmShort': '确认删除',
      'card.detail': '详情',
      'card.openChat': '对话',
      // v0.5.7：卡片标题前的「执行中」转圈动画（worker 会话 running 时显示，纯视觉无按钮）。
      'card.running': '执行中',
      'card.elapsed': '已运行 {time}',
      'card.elapsedTitle': '当前已运行 {time}',
      'card.blockedElapsed': '已阻塞 {time}',
      'card.blockedElapsedTitle': 'Worker 已结束或存在异常，已阻塞 {time}',
      'card.duration': '耗时 {time}',
      'card.durationTitle': '总耗时 {time}',
      'time.sec': '{s}秒',
      'time.minSec': '{m}分{s}秒',
      'time.hourMin': '{h}小时{m}分',
      'detail.duration': '运行耗时',
      // v0.2.4：点「对话」失败不再静默（服务缺失 / 目标会话已关闭或不存在）。
      'openSession.failed': '无法打开对话：会话 {session} 已关闭或不存在',
      'openSession.unavailable': '无法打开对话：会话导航服务未就绪，请稍后重试',
      // v0.2.9：回退 / 目标就是当前会话时必须说出来（否则看起来就是「点了没反应」）。
      'openSession.fallback': '执行对话不可用（worker 会话已中断或丢失），已打开组长对话 · {session}',
      'openSession.stale': '这条任务的执行对话已失效，没有可跳转的会话',
      // v0.5.10：候选链只剩当前会话（组长在复用自己的对话直接处理，或卡片本来就绑在当前对话）
      // 不是「失效」——打开当前会话是空操作，给一句准确的中性提示，别吓用户。
      'openSession.current': '这张任务就在当前对话里，无需跳转',
      'detail.sessions': '关联对话',
      'detail.creatorSession': '发起对话',
      'detail.runSession': '执行对话',
      'detail.leadSession': '组长对话',
      'detail.noSession': '（这条任务还没有关联对话）',
      'detail.basicInfo': '基本信息',
      'detail.timeline': '时间线',
      'detail.workspace': '工作区',
      'detail.created': '创建时间',
      'detail.updated': '最后更新',
      'detail.started': '开始时间',
      'detail.finished': '完成时间',
      'detail.archived': '归档时间',
      'detail.assignee': '执行者',
      'detail.assigneeAuto': '主 Agent（自动派发）',
      'detail.source': '创建来源',
      'detail.sourceUser': '用户（看板 / 对话）',
      'detail.sourceAgent': '主 Agent（模型工具）',
      'detail.id': '任务 id',
      'detail.parentTask': '↳ 父任务 {id}',
      'detail.subtasks': '拆分子任务（{done}/{total} 已完成）',
      'detail.dependsOn': '前置依赖（{done}/{total} 已满足）',
      'detail.dependsPruned': '已归档清理',
      'composer.dependsOn': '前置依赖（可选，逗号分隔，如 t-1, t-2）',
      'detail.note': '备注 / 验收标准',
      'detail.result': '完成结论',
      'detail.error': '最近错误',
      'detail.lastError': '最近异常',
      'detail.emptyNote': '（没有备注）',
      'detail.emptyResult': '任务已完成，但主 Agent 还没有写结论。',
      'detail.emptyResultPending': '任务还没完成，完成后主 Agent 会把结论写在这里。',
      'detail.close': '关闭',
      'card.ago.now': '刚刚',
      'card.ago.min': '{n} 分钟前',
      'card.ago.hour': '{n} 小时前',
      'card.ago.day': '{n} 天前',
      'banner.presetMissing': '没有找到「任务看板 · 工作区组长（自动）」：{reason}',
      'banner.presetBroken': '任务看板 · 工作区组长（自动）加载失败：{reason}',
      'banner.error': '连接看板服务失败：{message}',
      'banner.retrying': '连接断开，正在重试…',
      'action.archived': '已归档 {n} 个任务',
      'action.dispatched': '已派发给会话 {session}',
      'footer.path': '数据文件',
      'footer.tip': '看板数据保存在本机，不随会话结束丢失。',
      'footer.version': 'v{version}',
      'badge.label': '{n} 个待开始任务',
      'error.bad-request': '请求不合法',
      'error.not-found': '任务不存在',
      'error.conflict': '{message}',
      'error.internal': '服务内部错误',
      'error.network': '网络错误',

      // 平台看板（左侧栏）
      'platform.label': '任务看板',
      'platform.title': '任务看板',
      'platform.total': '共 {n} 条',
      'platform.filter': '工作区',
      'platform.filterAll': '全部工作区',
      'platform.workspace': '任务所属工作区',
      'platform.workspacePlaceholder': '选择工作区',
      'platform.workspaceRequired': '先选择任务所属的工作区',
      'platform.refresh': '立即刷新',
      'platform.archiveDone': '一键归档已完成',
      'platform.empty': '没有任务。选个工作区加一条，主 Agent 会自动接手。',

      // 右栏「本工作区看板」
      'board.workspaceUnknown': '无法确定当前工作区（历史会话），这里只显示已绑定本工作区的任务。',
      'board.workspaceSuffix': '· {name}',
      'board.unboundHint': '另有 {n} 条任务没有绑定工作区（旧任务或别的会话创建的），在左侧栏「任务看板」可见。',
      'badge.open': '{n} 条待处理',

      // 新增派发 reason
      'poll.skip.workspace-session': '已派发给本工作区的会话',
      'poll.skip.workspace-busy': '这条任务所属工作区的对话正在忙，等它空下来再派',
      'poll.skip.workspace-offline': '这条任务所属工作区没有打开的对话：先在那个工作区开一个对话，或点「立即派发」改派',
      'poll.skip.creator-busy': '创建这条任务的对话正在运行，等它空下来再派',
      'poll.skip.creator-cold': '创建这条任务的对话还没激活（历史会话）：在那边发一条消息，任务就会回到该对话执行；急的话点「立即派发」',
      // v0.2.0 workspace-lead 路由的跳过原因（poll.lastSkipReason）
      'poll.skip.lead-busy': '工作区组长正在运行，等它空下来再派',
      'poll.skip.lead-worker-busy': '本工作区已有任务正在执行或待组长验收，完成后再自动派发下一条',
      'poll.skip.lead-unavailable': '工作区组长不可用：稍后重试，或在看板点「创建组长」',
      'poll.skip.lead-no-workspace': '无法解析任务的工作区：请从目标工作区的会话里重新加这条任务',

      // v0.2.0 组长条 / 主会话绑定
      'lead.barLabel': '组长条',
      'lead.mainLabel': '主会话 · {title}',
      'lead.mainFallback': '主会话',
      'lead.unbound': '未绑定主会话',
      'lead.bind': '把当前对话设为主会话',
      'lead.rebind': '换绑',
      'lead.clear': '解除绑定',
      'lead.open': '打开',
      'lead.wsLabel': '组长 · {label}',
      'lead.wsFallback': '工作区',
      'lead.create': '创建组长',
      'lead.status.online': '在线',
      'lead.status.busy': '忙',
      'lead.status.offline': '离线',
      'lead.status.missing': '未创建',
      'lead.status.archived': '已归档',
      'lead.noCurrentSession': '拿不到当前会话 id：先在这个对话里打开右侧栏看板，再绑定主会话',
      'lead.bindOk': '已把当前对话设为主会话',
      'lead.clearOk': '已解除主会话绑定',
      'lead.ensureOk': '已创建工作区组长',
      'detail.lead': '组长',
      'detail.noLead': '（还没有组长）',

      // v0.2.2「待你处理」（§1.9）：组长提问 → 看板提示 → 用户回答 → 任务继续
      'needsUser.title': '需要你处理',
      'needsUser.question': '需要你回答的问题',
      'needsUser.answerPlaceholder': '输入你的回答（≤{max} 字）…',
      'needsUser.submit': '回复并继续',
      'needsUser.badge': '{n} 条待你处理',
      'needsUser.open': '处理',
      'needsUser.lastAnswer': '最近回答',
      'needsUser.answerOk': '已回复，任务继续处理',
      'needsUser.answerFailed': '回复发送失败：{message}',
      'needsUser.answerEmpty': '先写回答再提交',
      'needsUser.answerTooLong': '回答不能超过 {max} 字',
      'needsUser.pickOption': '点上面的选项可以填入输入框，也可以自己写。',

      // v0.5.3「待处理」派生列（§5.1.1）：提问卡（needsUser）+ 阻塞卡（doing + lastError）共用一列
      'column.attention': '待处理',
      'attention.blocked': '阻塞',

      // v0.5.4：「已归档」列默认隐藏，顶部按钮切换（带当前归档条数，aria-expanded 表达状态）
      'archive.show': '显示归档（{n}）',
      'archive.hide': '隐藏归档（{n}）',
    }

    const DICT_EN = {
      'panel.label': 'Task board',
      'guide.description': 'The board lives in this right sidebar: todo / in progress / done / archived, and the main agent dispatches todo tasks for you.',
      'action.openBoard': 'Open task board (right sidebar)',
      'page.title': 'Task board',
      'page.refresh': 'Refresh',
      'page.refreshing': 'Refreshing…',
      'settings.button': 'Settings',
      'settings.title': 'Board settings',
      'settings.backToBoard': '← Back to board',
      'settings.sectionDispatch': 'Dispatch & Worker execution',
      'settings.sectionArchive': 'Archive auto-cleanup',
      'schedules.button': 'SOP / Cron',
      'schedules.buttonCount': 'SOP / Cron ({n})',
      'schedules.title': 'SOP Playbooks & Schedules',
      'schedules.tabSops': 'SOP Playbooks ({n})',
      'schedules.tabSchedules': 'Schedules ({n})',
      'schedules.new': '+ New schedule',
      'schedules.newTitle': 'New schedule',
      'schedules.editTitle': 'Edit schedule',
      'schedules.empty': 'No scheduled triggers yet. Link a reusable SOP playbook or define a custom recurring task.',
      'schedules.sopLink': 'Linked SOP',
      'schedules.sopNone': 'None (custom task)',
      'schedules.sopLinkedHint': 'Linked to SOP playbook: each run loads the latest steps, verification criteria, and failure policy from that SOP.',
      'schedules.sopBadge': 'SOP: {title}',
      'schedules.status.todo': 'Todo',
      'schedules.status.doing': 'Running',
      'schedules.status.done': 'Done',
      'schedules.status.archived': 'Archived',
      'schedules.status.needsUser': 'Needs you',
      'schedules.status.error': 'Error',
      'sops.new': '+ New SOP',
      'sops.newTitle': 'New SOP playbook',
      'sops.editTitle': 'Edit SOP playbook',
      'sops.empty': 'No SOP playbooks yet. Document repeatable workflows here so both everyday tasks and schedules follow the same steps & verification.',
      'sops.titlePlaceholder': 'SOP title, e.g. API 5xx incident triage',
      'sops.whenLabel': 'When to apply (trigger criteria)',
      'sops.whenPlaceholder': 'e.g. API 502/503 alerts, release readiness check, log inspection',
      'sops.scopeGlobal': 'Global (available across all workspaces)',
      'sops.scopeGlobalPill': 'Global',
      'sops.whenTag': 'When',
      'sops.save': 'Save SOP',
      'sops.saved': 'SOP saved',
      'sops.deleted': 'SOP deleted',
      'sops.titleRequired': 'SOP title is required',
      'sops.leadHint': 'Tip: Matching everyday tasks automatically pull the full SOP; you can also ask the workspace lead in chat to create or update SOPs.',
      'sops.modeFlow': 'Flow',
      'sops.modeForm': 'Form',
      'sops.autoLayout': 'Auto layout',
      'sops.nodeKind.trigger': 'Trigger',
      'sops.nodeKind.step': 'Step',
      'sops.nodeKind.verify': 'Verify',
      'sops.nodeKind.fail': 'Fail',
      'sops.nodeKindFull.trigger': 'Trigger',
      'sops.nodeKindFull.step': 'Step',
      'sops.nodeKindFull.verify': 'Verification',
      'sops.nodeKindFull.fail': 'On Fail',
      'sops.addNode.trigger': '+ Trigger',
      'sops.addNode.step': '+ Step',
      'sops.addNode.verify': '+ Verify',
      'sops.addNode.fail': '+ On Fail',
      'sops.flowHint': 'Drag cards to reposition · Click right dot to wire · Click edge badge to label or remove',
      'sops.flowConnectHint': 'Connecting from "{title}": click a target card or its left dot to link',
      'sops.flowConnectCancel': 'Cancel',
      'sops.edgeLabelNone': 'Link',
      'sops.edgeCycleTitle': 'Click to cycle branch label (none / pass / fail)',
      'sops.edgeDeleteTitle': 'Remove connection',
      'sops.portInTitle': 'Input port (click to connect)',
      'sops.portOutTitle': 'Output port (click to start wire)',
      'sops.nodeBodyEmpty': 'Select card to edit details below…',
      'sops.inspectorKind': 'Kind',
      'sops.inspectorTitle': 'Node title',
      'sops.inspectorBodyPlaceholder': 'Describe commands, checks, or actions for this node (paste images supported)…',
      'sops.inspectorConnect': 'Wire out',
      'sops.inspectorDelete': 'Delete node',
      'sops.inspectorEmpty': 'Select any card on the canvas to edit its details.',
      'sops.openVisual': 'Click to edit in visual flow canvas',
      'card.stop': 'Stop',
      'detail.stopWorker': 'Stop worker',
      'detail.stoppedOk': 'Stopped running worker (edits & worktree preserved)',
      'detail.currentModel': 'Active model',
      'schedules.titlePlaceholder': 'SOP title, e.g. 30-min service health check',
      'schedules.notePlaceholder': 'Describe exact SOP steps, checklist, and acceptance criteria… (paste images supported)',
      'schedules.stepsLabel': 'Execution steps',
      'schedules.stepsPlaceholder': 'e.g.\n1. Inspect recent error logs\n2. Identify root cause of new errors\n3. Summarize findings… (paste images supported)',
      'schedules.verifyLabel': 'Independent verification criteria',
      'schedules.verifyPlaceholder': 'e.g.\n- Test / health command exits 0\n- No unresolved critical errors remain',
      'schedules.onVerifyFail': 'If verification fails',
      'schedules.failPolicy.needs-user': 'Escalate to Needs you (recommended)',
      'schedules.failPolicy.retry-once': 'Auto-retry once, then escalate',
      'schedules.failPolicy.record-error': 'Record error on card only',
      'schedules.stepsTag': 'Steps',
      'schedules.verifyTag': 'Verify',
      'schedules.leadHint': 'Tip: You can also ask the workspace lead in chat to create or update scheduled SOPs.',
      'schedules.kind': 'Trigger',
      'schedules.kind.interval': 'Every N minutes',
      'schedules.kind.daily': 'Daily at time',
      'schedules.intervalUnit': 'minutes (1 - 10080)',
      'schedules.dailyTime': 'Daily time',
      'schedules.execMode': 'Execution',
      'schedules.execMode.lead': 'Workspace lead (recommended)',
      'schedules.execMode.direct-worker': 'Direct worker',
      'schedules.skipIfActive': 'Skip run if previous task is still todo/doing',
      'schedules.save': 'Save schedule',
      'schedules.cancel': 'Cancel',
      'schedules.runNow': 'Run now',
      'schedules.pause': 'Pause',
      'schedules.enable': 'Enable',
      'schedules.edit': 'Edit',
      'schedules.delete': 'Delete',
      'schedules.everyMinutes': 'Every {m}m',
      'schedules.everyHours': 'Every {h}h',
      'schedules.dailyAt': 'Daily {time}',
      'schedules.nextRun': 'Next: {time}',
      'schedules.paused': 'Paused',
      'schedules.runCount': 'Ran {n}×',
      'schedules.lastTask': 'Last {id}',
      'schedules.skippedActive': 'Skipped (previous active)',
      'schedules.saved': 'Schedule saved',
      'schedules.deleted': 'Schedule deleted',
      'schedules.triggered': 'Triggered: {id}',
      'schedules.titleRequired': 'Schedule title is required',
      'schedules.intervalInvalid': 'Enter an integer between 1 and 10080 minutes',
      'schedules.workspaceRequired': 'Please select a workspace',
      'settings.archiveRetention': 'Auto-delete archived tasks after',
      'settings.archiveRetentionHint': 'Archived tasks are permanently removed after the configured minutes (set 0 to never auto-delete).',
      'settings.archiveCurrent': 'Current: delete after {m} min',
      'settings.archiveCurrentNever': 'Current: never auto-delete',
      'settings.archiveNever': 'Never',
      'settings.minutes': '{m} min',
      'settings.minutesUnit': 'minutes (0 = never, max 10080)',
      'settings.save': 'Save',
      'settings.saved': 'Updated archive retention setting',
      'settings.archiveInvalid': 'Enter an integer between 0 and 10080 minutes',
      'settings.worktreeIsolation': 'Worktree isolation',
      'settings.worktreeHint': 'Auto (recommended): single task runs directly in main workspace; concurrent write tasks or slices automatically get isolated worktrees.',
      'settings.worktreeOn': 'Enabled (isolated)',
      'settings.worktreeOff': 'Disabled (serial)',
      'settings.worktreeMode.auto': 'Auto (on concurrency)',
      'settings.worktreeMode.always': 'Always isolate',
      'settings.worktreeMode.off': 'Off (serial)',
      'settings.worktreeMergeMode': 'Worktree merge mode',
      'settings.worktreeMergeHint': 'How completed worktrees land back on your branch: apply uncommitted / one commit per task / keep branch for review.',
      'settings.worktreeMerge.apply': 'Apply (uncommitted)',
      'settings.worktreeMerge.commit': 'One commit per task',
      'settings.worktreeMerge.manual': 'Keep branch (manual)',
      'card.worktreeUnmerged': 'Unmerged',
      'card.worktreeConflict': 'Conflict',
      'card.worktreeUnmergedHint': 'Unmerged isolated worktree ({branch}). Click to review, merge, or discard.',
      'detail.mergeWorktree': 'Merge to workspace',
      'detail.discardWorktree': 'Discard worktree',
      'detail.worktreeMerged': 'Merged into workspace and cleaned up temp branch',
      'detail.worktreeDiscarded': 'Discarded worktree edits and removed temp branch',
      'detail.worktreeBanner': 'Unmerged isolated worktree',
      'settings.staleCheck': 'Idle card check',
      'settings.staleCheckOff': 'Off',
      'settings.staleCheckNow': 'Check now',
      'settings.staleCheckHint': 'Silent host check (0 tokens when clean): only nudges the workspace lead once if a doing card is idle past this threshold with no running worker.',
      'settings.staleCheckNudged': 'Checked: nudged lead to inspect {n} idle doing card(s)',
      'settings.staleCheckClean': 'Checked: no idle doing cards found',
      'settings.staleCheckBusy': 'Checked: {n} idle card(s) found; lead is busy and will be nudged shortly',
      'settings.staleCheckOffline': 'Checked: {n} idle card(s) found, but the workspace lead is offline or unavailable',
      'settings.longRunCheck': 'Long-running check',
      'settings.longRunCheckOff': 'Off',
      'settings.longRunCheckHint': 'Automatically nudge the workspace lead to check running or retrying cards once elapsed time exceeds this threshold (0 tokens otherwise).',
      'settings.mcpTitle': 'MCP Integration (Direct Worker)',
      'settings.mcpHint': 'Connect Claude Code, Antigravity, or Cursor directly to DSH workers (bypasses workspace lead, auto worktree isolation & 3-way merge). Use "Copy Agent Setup Prompt" to send both the MCP config and delegation rules so your main agent configures MCP + AGENTS.md automatically.',
      'settings.mcpTab.http': 'HTTP JSON',
      'settings.mcpTab.claude': 'Claude Code CLI',
      'settings.mcpTab.stdio': 'stdio Bridge JSON',
      'settings.mcpTab.prompt': 'Agent Setup Prompt',
      'settings.mcpCopy': 'Copy config',
      'settings.mcpCopyUrl': 'Copy URL',
      'settings.mcpCopyPrompt': 'Copy Agent Setup Prompt (MCP + Rules)',
      'settings.mcpCopied': 'Copied ✓',
      'settings.mcpCopyFailed': 'Copy failed — please select and copy manually',
      'settings.workerModel': 'Worker model',
      'settings.workerModelHint': 'Applies to all running workers on their next request; retrying workers are interrupted & resumed immediately, and new workers inherit it.',
      'settings.workerModelFollow': 'Follow lead / default',
      'settings.workerModelInterrupt': 'Interrupt running now',
      'settings.workerModelInterruptHint': 'Force-interrupt all currently running workers to switch immediately without losing context or worktree edits.',
      'settings.workerModelApplied': 'Worker model set to {model} ({applied} synced, {interrupted} resumed immediately)',
      'settings.workerModelCleared': 'Worker model reset to follow lead / default',
      'settings.reasoningEffort': 'Reasoning',
      'settings.reasoningDefault': 'Default',
      'settings.reasoningDefaultWith': 'Default ({name})',
      'card.retrying': 'Retry ×{n}',
      'card.retryingHint': 'Model request retrying ({msg}). Switch Worker model in Settings to rescue immediately.',
      'detail.worktree': 'Worktree',
      'poll.on': 'Polling every {interval}',
      'poll.off': 'Polling paused',
      'poll.lastRun': 'Last check {time}',
      'poll.never': 'Not checked yet',
      'poll.lastDispatch': 'Last dispatch {time} → {session}',
      'poll.pause': 'Pause polling',
      'poll.resume': 'Resume polling',
      'poll.interval': 'Interval',
      'dispatch.mode': 'Dispatch to',
      'dispatch.mode.workspace-lead': 'Workspace lead (recommended)',
      'dispatch.mode.new': 'New chat',
      'dispatch.mode.creator': 'Creator chat',
      'dispatch.mode.auto': 'Idle chat',
      'dispatch.modeHint': 'Workspace lead: hand the task to the resident lead of its workspace (recommended); New chat: start a fresh conversation in the task workspace; Creator chat: reuse the conversation that created it; Idle chat: pick any idle conversation.',
      'poll.skip.poll-disabled': 'Polling paused',
      'poll.skip.agent-busy': 'Target session is busy; retrying later',
      'poll.skip.agent-offline': 'The task session is offline',
      'poll.skip.no-live-agent': 'No live session; open a session to dispatch',
      'poll.skip.no-agents-service': 'agents service unavailable',
      'poll.skip.followup-failed': 'Failed to deliver the message',
      'composer.title': 'Add a task',
      'composer.placeholder': 'Describe the task in one line, press Enter (paste images supported)…',
      'composer.note': 'Notes (background / scope / acceptance criteria)',
      'composer.addNote': 'Add notes',
      'composer.hideNote': 'Hide notes',
      'composer.submit': 'Add to todo',
      'composer.uploading': 'Uploading image…',
      'composer.removeImage': 'Remove image',
      'composer.imageTooMany': 'At most {n} images per paste; paste them in smaller batches',
      'composer.imageTooLarge': 'Each image must be {mb} MB or smaller; skipped {n}',
      'composer.attachmentTooMany': 'At most {max} image attachments per task (currently {n})',
      'composer.imageFailed': 'Could not read the clipboard image',
      'composer.autoHint': 'The main agent picks up new todo tasks automatically — just add tasks and read the results.',
      'composer.autoHintWorkspace': 'The main agent picks this up automatically and runs it back in this conversation (workspace: {name}).',
      'composer.empty': 'Title is required',
      'detail.imageLoading': 'Loading image…',
      'detail.imageFailed': 'Image unavailable',
      'column.todo': 'Todo',
      'column.doing': 'In progress',
      'column.done': 'Done',
      'column.archived': 'Archived',
      'column.empty.todo': 'No todo tasks. Add one and the main agent dispatches it automatically.',
      'column.empty.doing': 'Nothing in progress.',
      'column.empty.done': 'Nothing completed yet.',
      'column.empty.archived': 'Archive is empty.',
      'column.dispatchAll': 'Dispatch all',
      'column.archiveAll': 'Archive all',
      'card.start': 'Start',
      'card.dispatchNow': 'Dispatch now',
      'card.complete': 'Complete',
      'card.reopen': 'Send back',
      'card.archive': 'Archive',
      'card.unarchive': 'Reopen',
      'card.edit': 'Edit',
      'card.delete': 'Delete',
      'card.save': 'Save',
      'card.cancel': 'Cancel',
      'card.deleteConfirmShort': 'Confirm delete',
      'card.detail': 'Details',
      'card.openChat': 'Chat',
      // v0.5.7: spinner in front of the card title while the worker session is running.
      'card.running': 'Running',
      'card.elapsed': 'Running {time}',
      'card.elapsedTitle': 'Elapsed {time}',
      'card.blockedElapsed': 'Blocked {time}',
      'card.blockedElapsedTitle': 'Worker ended or errored; blocked for {time}',
      'card.duration': 'Took {time}',
      'card.durationTitle': 'Total duration {time}',
      'time.sec': '{s}s',
      'time.minSec': '{m}m {s}s',
      'time.hourMin': '{h}h {m}m',
      'detail.duration': 'Duration',
      // Unreleased (0.2.4 candidate): a failed 对话 click must never be silent.
      'openSession.failed': 'Cannot open conversation: session {session} is closed or unavailable',
      'openSession.unavailable': 'Cannot open conversation: session navigation is not ready yet, please retry',
      // v0.2.9: a fallback (or a target equal to the current conversation) must be visible too.
      'openSession.fallback': 'Worker conversation is gone (interrupted or removed); opened the lead conversation · {session}',
      'openSession.stale': 'This task has no reachable conversation; nothing to open',
      // v0.5.10: the only candidate is the current conversation (the lead reuses its own chat) —
      // that is not a stale link; opening it would be a no-op, so say so plainly.
      'openSession.current': 'This task lives in the current conversation; no jump needed',
      'detail.sessions': 'Linked conversations',
      'detail.creatorSession': 'Created in',
      'detail.runSession': 'Dispatched to',
      'detail.leadSession': 'Lead conversation',
      'detail.noSession': '(this task has no linked conversation yet)',
      'detail.basicInfo': 'Details',
      'detail.timeline': 'Timeline',
      'detail.workspace': 'Workspace',
      'detail.created': 'Created',
      'detail.updated': 'Last updated',
      'detail.started': 'Started',
      'detail.finished': 'Finished',
      'detail.archived': 'Archived',
      'detail.assignee': 'Runner / assignee',
      'detail.assigneeAuto': 'Main agent (auto dispatch)',
      'detail.source': 'Created by',
      'detail.sourceUser': 'User (board or chat)',
      'detail.sourceAgent': 'Main agent (model tool)',
      'detail.id': 'Task id',
      'detail.parentTask': '↳ Parent {id}',
      'detail.subtasks': 'Subtasks ({done}/{total} done)',
      'detail.dependsOn': 'Dependencies ({done}/{total} satisfied)',
      'detail.dependsPruned': 'Archived & pruned',
      'composer.dependsOn': 'Depends on (optional, e.g. t-1, t-2)',
      'detail.note': 'Note / acceptance',
      'detail.result': 'Result',
      'detail.error': 'Last error',
      'detail.lastError': 'Recent issue',
      'detail.emptyNote': '(no note)',
      'detail.emptyResult': 'Task is done but the main agent has not written a result yet.',
      'detail.emptyResultPending': 'Not finished yet; the main agent writes the result here when done.',
      'detail.close': 'Close',
      'card.ago.now': 'just now',
      'card.ago.min': '{n} min ago',
      'card.ago.hour': '{n} h ago',
      'card.ago.day': '{n} d ago',
      'banner.presetMissing': 'Task-board workspace-lead mode not found: {reason}',
      'banner.presetBroken': 'Task-board workspace-lead mode failed to load: {reason}',
      'banner.error': 'Cannot reach the task board service: {message}',
      'banner.retrying': 'Connection lost, retrying…',
      'action.archived': 'Archived {n} tasks',
      'action.dispatched': 'Dispatched to session {session}',
      'footer.path': 'Data file',
      'footer.tip': 'Board data lives on this machine and survives session end.',
      'footer.version': 'v{version}',
      'badge.label': '{n} todo tasks',
      'error.bad-request': 'Invalid request',
      'error.not-found': 'Task not found',
      'error.conflict': '{message}',
      'error.internal': 'Internal error',
      'error.network': 'Network error',

      // Platform board (left sidebar)
      'platform.label': 'Task board',
      'platform.title': 'Task board',
      'platform.total': '{n} tasks',
      'platform.filter': 'Workspace',
      'platform.filterAll': 'All workspaces',
      'platform.workspace': 'Task workspace',
      'platform.workspacePlaceholder': 'Choose a workspace',
      'platform.workspaceRequired': 'Choose the workspace first',
      'platform.refresh': 'Refresh now',
      'platform.archiveDone': 'Archive all done',
      'platform.empty': 'No tasks yet. Pick a workspace, add one, and the main agent picks it up automatically.',

      // Right-column board (this workspace)
      'board.workspaceUnknown': 'Cannot determine the current workspace (legacy session); only tasks bound to this workspace are shown.',
      'board.workspaceSuffix': '· {name}',
      'board.unboundHint': '{n} task(s) have no workspace (legacy or created in another conversation); they are visible in the left sidebar task board.',
      'badge.open': '{n} pending',

      // New dispatch reasons
      'poll.skip.workspace-session': 'Dispatched to a session in this workspace',
      'poll.skip.workspace-busy': 'A conversation in the task workspace is busy; retrying later',
      'poll.skip.workspace-offline': 'No open conversation in the task workspace: open one there, or click Dispatch now',
      'poll.skip.creator-busy': 'The conversation that created this task is running; retrying later',
      'poll.skip.creator-cold': 'The creating conversation is not active yet (legacy session): send a message there to receive the task, or click Dispatch now',
      // v0.2.0 workspace-lead routing skip reasons (poll.lastSkipReason)
      'poll.skip.lead-busy': 'The workspace lead is running; it will retry once it is idle',
      'poll.skip.lead-worker-busy': 'Another task in this workspace is still running or awaiting lead review; retrying once it finishes',
      'poll.skip.lead-unavailable': 'The workspace lead is unavailable: retry later, or click Create lead on the board',
      'poll.skip.lead-no-workspace': 'Cannot resolve the task workspace: re-add this task from a conversation inside the target workspace',

      // v0.2.0 lead bar / main-session binding
      'lead.barLabel': 'Team leads',
      'lead.mainLabel': 'Main · {title}',
      'lead.mainFallback': 'Main',
      'lead.unbound': 'Main session not bound',
      'lead.bind': 'Set this chat as main session',
      'lead.rebind': 'Rebind',
      'lead.clear': 'Unbind',
      'lead.open': 'Open',
      'lead.wsLabel': 'Lead · {label}',
      'lead.wsFallback': 'workspace',
      'lead.create': 'Create lead',
      'lead.status.online': 'online',
      'lead.status.busy': 'busy',
      'lead.status.offline': 'offline',
      'lead.status.missing': 'not created',
      'lead.status.archived': 'archived',
      'lead.noCurrentSession': 'Current session id is unavailable: open this board from a conversation first, then bind the main session',
      'lead.bindOk': 'This conversation is now the main session',
      'lead.clearOk': 'Main session unbound',
      'lead.ensureOk': 'Workspace lead created',
      'detail.lead': 'Lead',
      'detail.noLead': '(no lead yet)',

      // v0.2.2 needs-user loop (§1.9)
      'needsUser.title': 'Needs your answer',
      'needsUser.question': 'Question for you',
      'needsUser.answerPlaceholder': 'Type your answer (≤{max} chars)…',
      'needsUser.submit': 'Reply and continue',
      'needsUser.badge': '{n} waiting for you',
      'needsUser.open': 'Answer',
      'needsUser.lastAnswer': 'Last answer',
      'needsUser.answerOk': 'Answer sent; the task continues',
      'needsUser.answerFailed': 'Could not send the answer: {message}',
      'needsUser.answerEmpty': 'Write an answer first',
      'needsUser.answerTooLong': 'The answer must be at most {max} chars',
      'needsUser.pickOption': 'Click an option to fill the box, or write your own answer.',

      // v0.5.3 attention column (§5.1.1): question cards + blocked cards (doing + lastError)
      'column.attention': 'Needs attention',
      'attention.blocked': 'Blocked',

      // v0.5.4: the archived column is hidden by default; header button toggles it.
      'archive.show': 'Show archived ({n})',
      'archive.hide': 'Hide archived ({n})',
    }

    function detectLang(locale) {
      try {
        if (locale && typeof locale.getLocale === 'function') {
          const active = locale.getLocale()
          const code = active && typeof active.active === 'string' ? active.active : ''
          return code.toLowerCase().startsWith('zh') ? 'zh' : 'en'
        }
      } catch (e) {
        /* fall through */
      }
      return 'zh'
    }

    function interpolate(text, params) {
      if (!params) return text
      return text.replace(/\{(\w+)\}/g, (match, name) =>
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
      )
    }

    function createTranslator(locale) {
      let lang = detectLang(locale)
      const dictOf = (code) => (code === 'zh' ? DICT_ZH : DICT_EN)
      return {
        t(key, params) {
          const dict = dictOf(lang)
          const fallback = dictOf('zh')
          const raw = Object.prototype.hasOwnProperty.call(dict, key)
            ? dict[key]
            : Object.prototype.hasOwnProperty.call(fallback, key)
              ? fallback[key]
              : key
          return interpolate(raw, params)
        },
        lang() {
          lang = detectLang(locale)
          return lang
        },
      }
    }

    function registerDictionaries(locale) {
      if (!locale || typeof locale.register !== 'function') return null
      try {
        locale.register('taskboard', 'zh', DICT_ZH)
        locale.register('taskboard', 'en', DICT_EN)
        return () => {
          try {
            if (typeof locale.unregister === 'function') locale.unregister('taskboard')
          } catch (e) {
            /* best-effort */
          }
        }
      } catch (e) {
        return null
      }
    }

    /* ══════════════════════════════════════════════════════════════
     * 纯函数小工具
     * ══════════════════════════════════════════════════════════════ */

    function fmtClock(iso, lang) {
      if (!iso) return ''
      const ms = Date.parse(iso)
      if (!Number.isFinite(ms)) return ''
      try {
        return new Date(ms).toLocaleTimeString(lang === 'zh' ? 'zh-CN' : 'en-US', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        })
      } catch (e) {
        return new Date(ms).toISOString().slice(11, 19)
      }
    }

    function fmtAgo(t, iso, now) {
      if (!iso) return ''
      const ms = Date.parse(iso)
      if (!Number.isFinite(ms)) return ''
      const diff = Math.max(0, (now || Date.now()) - ms)
      const minutes = Math.floor(diff / 60000)
      if (minutes < 1) return t('card.ago.now')
      if (minutes < 60) return t('card.ago.min', { n: minutes })
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return t('card.ago.hour', { n: hours })
      return t('card.ago.day', { n: Math.floor(hours / 24) })
    }

    function fmtInterval(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return '–'
      if (ms % 1000 !== 0) return ms + 'ms'
      const seconds = ms / 1000
      if (seconds < 60) return seconds + 's'
      return Math.round(seconds / 60) + 'min'
    }

    /** 路径取尾段作为工作区展示名（兼容 Windows 反斜杠）。 */
    function baseName(path) {
      if (typeof path !== 'string' || path === '') return ''
      const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/)
      return parts.length > 0 ? parts[parts.length - 1] : path
    }

    /** 路径比较用归一化：统一反斜杠、去尾斜杠（大小写在 samePath 里按平台处理）。 */
    function normalizePath(path) {
      if (typeof path !== 'string' || path === '') return ''
      return path.replace(/[\\/]+$/, '').replace(/\//g, '\\')
    }

    /** 是否 Windows 风格路径（盘符或反斜杠）：只有它们才忽略大小写。 */
    function isWindowsPath(path) {
      return /^[A-Za-z]:[\\/]/.test(path) || path.includes('\\')
    }

    /**
     * 两个工作区路径是否指向同一个目录：反斜杠统一、去尾斜杠，
     * Windows 风格路径忽略大小写；任一方为空一律视为不同。
     */
    function samePath(a, b) {
      const left = normalizePath(a)
      const right = normalizePath(b)
      if (left === '' || right === '') return false
      if (isWindowsPath(left) || isWindowsPath(right)) return left.toLowerCase() === right.toLowerCase()
      return left === right
    }

    /** 按路径在工作区列表里找展示名：命中用 title，缺失回退路径尾段。 */
    function workspaceTitleOf(workspaces, path) {
      const list = Array.isArray(workspaces) ? workspaces : []
      if (typeof path !== 'string' || path === '') return ''
      const hit = list.find((workspace) => workspace && samePath(workspace.path, path))
      if (hit && typeof hit.title === 'string' && hit.title !== '') return hit.title
      return baseName(path)
    }

    /** 卡片工作区标签的兜底占位：任务没有 cwd（老任务 / 没归属）时显示。 */
    const WORKSPACE_LABEL_NONE = '\u2014'

    /**
     * 平台看板卡片上的一行工作区标签（v0.2.4）：只给**全局看板**用，
     * 右栏看板不调用（那块看板绑定单个工作区，再标一遍是重复信息）。
     *  - `cwd` 命中 `snapshot.workspaces` → 用该工作区的 `title`；
     *  - `cwd` 未注册 / `title` 为空 → 回退路径尾段 `baseName(cwd)`（与下拉选项同一规则）；
     *  - `cwd` 为空 / 非字符串 → `—` 占位（不抛错，渲染里不会出现 undefined）。
     */
    function taskWorkspaceLabel(workspaces, task) {
      const cwd = task && typeof task.cwd === 'string' ? task.cwd : ''
      if (cwd === '') return WORKSPACE_LABEL_NONE
      const label = workspaceTitleOf(workspaces, cwd)
      return label !== '' ? label : WORKSPACE_LABEL_NONE
    }

    /**
     * 右栏「本工作区看板」的过滤：
     *  - cwd 与当前工作区相同的任务；或
     *  - 创建于本对话的任务（sessionId 相同）——旧任务/模型工具建的任务可能没有 cwd，
     *    但它们确实属于这个对话，不能凭空消失。
     * 工作区路径拿不到时，只按「创建于本对话」兜底。
     */
    function tasksForWorkspace(tasks, workspacePath, sessionId) {
      const list = Array.isArray(tasks) ? tasks : []
      const path = typeof workspacePath === 'string' ? workspacePath : ''
      const session = typeof sessionId === 'string' ? sessionId : ''
      if (path === '' && session === '') return []
      return list.filter((task) => {
        if (!task) return false
        if (path !== '' && samePath(task.cwd, path)) return true
        if (session !== '' && task.sessionId === session) return true
        return false
      })
    }

    /** 平台看板的工作区过滤：空字符串 = 全部工作区。 */
    function tasksForFilter(tasks, filterPath) {
      const list = Array.isArray(tasks) ? tasks : []
      if (typeof filterPath !== 'string' || filterPath === '') return list
      return list.filter((task) => task && samePath(task.cwd, filterPath))
    }

    /**
     * 恢复平台看板的工作区选择（两处共用：顶部「工作区」过滤 = `config.workspaceFilter`，
     * 新建行「任务所属工作区」= `config.workspaceDraft`；各自独立持久化、互不串值）：
     *  - `stored` 为空 / 字段缺失 / 脏数据（非字符串）→ `''`（过滤 = 全部工作区、新建行 = 未选择，
     *    都是未持久化时的默认选择）；
     *  - `stored` 命中当前工作区列表（`samePath` 归一化比较）→ 返回注册表里的规范 path；
     *  - `stored` 非空但已不在列表里（工作区被删 / 改名）→ `''`（回退默认，不把无效值当选中项）；
     *  - 工作区列表为空（注册表还没就绪）→ `null`，调用方应等下一条 snapshot 再判定，
     *    别把「列表暂时为空」误判成「工作区已删除」而覆盖用户选择。
     */
    function resolveWorkspaceSelection(stored, workspaces) {
      const value = typeof stored === 'string' ? stored.trim() : ''
      if (value === '') return ''
      const list = (Array.isArray(workspaces) ? workspaces : []).filter(
        (item) => item && typeof item.path === 'string' && item.path !== '',
      )
      if (list.length === 0) return null
      const hit = list.find((item) => samePath(item.path, value))
      return hit ? hit.path : ''
    }

    // 会话 id 形如 session-xxxxxxxx…：取尾部更可区分（头部对每个会话都一样）。
    function shortSession(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return '–'
      return sessionId.length > 8 ? sessionId.slice(-8) : sessionId
    }

    // 会话 id 只认三种形态（v0.2.9 收紧）：`session-<纯数字>`（历史时间戳 id）、`session-<uuid>`
    // （当前宿主）、裸 UUID（宿主 `subagentId` 就是会话 UUID）；另外兼容 `session-<hex 8+>`（历史 hex id）。
    // **`session-` 后不能是任意字母串**：组长会把 subagent 名字写进 `assignee`（实测 `session-jump-bug` /
    // `session-worker1111`），旧规则把它们当会话 id，看板「对话」点开必失败后静默回退到当前会话——
    // 用户看到的就是「点了没反应」。真正在跑的 worker 会话 id 由宿主记在 `workerSessionId`（§2）。
    const SESSION_ID_PATTERN =
      /^(?:session-(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f][0-9a-f-]{7,}|\d+)|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
    // 从自由文本里找会话 id token 用：不带锚点，但两侧边界不能是 `[A-Za-z0-9_-]`（见 extractSessionId）。
    // 形态与 SESSION_ID_PATTERN 完全一致（同一口径，别只收紧一半）；alternative 顺序必须是
    // **长的在前**——不带锚点时 `\d+` 会先把 `session-6a5f0f02-…` 截成 `session-6`，边界判定随后把它丢掉。
    const SESSION_TOKEN_PATTERN =
      /session-(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f][0-9a-f-]{7,}|\d+)|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
    const SESSION_TOKEN_EDGE = /[A-Za-z0-9_-]/

    /** 整串就是会话 id（严格判定，不做提取）。 */
    function looksLikeSessionId(value) {
      return typeof value === 'string' && SESSION_ID_PATTERN.test(value.trim())
    }

    /**
     * 从 `assignee` 这类自由文本里提取第一个会话 id（t-39 增量）：
     * 组长常把 id 写成 `5a6b…（worker）` / `… (worker)` / `…@worker` / `worker: …`，
     * 整串严格匹配会漏掉 → 卡片回退组长会话。这里按 token 扫描，返回 id 本身（保留原始大小写）。
     * 边界：token 前后不能紧邻 `[A-Za-z0-9_-]`，所以 `worker-42` / `main` / 中文标签 /
     * `session-`（dash 后没有 id）/ 被别的词粘住的片段都不算会话，返回空串。
     */
    function extractSessionId(value) {
      if (typeof value !== 'string') return ''
      const text = value.trim()
      if (text === '') return ''
      if (looksLikeSessionId(text)) return text
      SESSION_TOKEN_PATTERN.lastIndex = 0
      let match = SESSION_TOKEN_PATTERN.exec(text)
      while (match !== null) {
        const end = match.index + match[0].length
        const before = match.index > 0 ? text.charAt(match.index - 1) : ''
        const after = end < text.length ? text.charAt(end) : ''
        if (!SESSION_TOKEN_EDGE.test(before) && !SESSION_TOKEN_EDGE.test(after)) return match[0]
        match = SESSION_TOKEN_PATTERN.exec(text)
      }
      return ''
    }

    /**
     * 任务真正的「执行对话」（worker 子会话）：组长直聊派活时把 worker 会话 id 写进 `task.assignee`（§1.8），
     * 但 `assignee` 也可能是普通标签 —— 只有文本里能提取到会话 id 时才返回，否则返回空串（不当会话打开）。
     */
    function workerSessionOf(task) {
      if (!task || typeof task !== 'object') return ''
      return extractSessionId(task.assignee)
    }

    /**
     * 宿主独占的执行会话 id（v0.2.9，§2）：`task.workerSessionId`。
     * 这个字段只由宿主写（`tools/result` 拿到 `subagentId` 时**总是**覆盖），模型改不了，
     * 所以它比 `assignee` 可信——后者是组长随手写的 label / 名字，可能根本不是会话 id。
     */
    function workerSessionIdOf(task) {
      if (!task || typeof task !== 'object') return ''
      return extractSessionId(task.workerSessionId)
    }

    /** 执行会话：宿主字段 `workerSessionId` 优先，老 Host（没有该字段）回退 `assignee` 文本。 */
    function taskWorkerSession(task) {
      const hostWritten = workerSessionIdOf(task)
      return hostWritten !== '' ? hostWritten : workerSessionOf(task)
    }

    /**
     * v0.5.7：`snapshot.runningSessions` → Set（卡片「执行中」动画用）。
     * 旧 Host 没有这个字段 → 空集：不渲染动画，也不报错（字段纯运行时视图，不落盘，§3.2）。
     */
    function runningSessionSet(snapshot) {
      const list = snapshot && Array.isArray(snapshot.runningSessions) ? snapshot.runningSessions : []
      const out = new Set()
      for (const id of list) {
        if (typeof id === 'string' && id !== '') out.add(id)
      }
      return out
    }

    /**
     * 卡片「执行中」判定（v0.5.7）：doing + 宿主记的 `workerSessionId` 非空 + 该会话此刻 running。
     * 只用宿主独占字段 `workerSessionId`（`assignee` 是组长写的自由文本，不能当会话 id）。
     */
    function isWorkerRunning(task, runningSessions) {
      if (!task || task.status !== 'doing') return false
      if (!(runningSessions instanceof Set)) return false
      const workerId = typeof task.workerSessionId === 'string' ? task.workerSessionId.trim() : ''
      return workerId !== '' && runningSessions.has(workerId)
    }

    /* ── v0.2.0 组长条（主会话 / 工作区组长）纯展示函数 ───────── */

    // 「派发到」的四个合法值：v0.2.0 起默认 workspace-lead（缺省 / 未知一律回退它，不要回退 new）。
    const DISPATCH_MODES = ['workspace-lead', 'new', 'creator', 'auto']

    function dispatchModeOf(config) {
      const mode = config && typeof config.dispatchMode === 'string' ? config.dispatchMode : ''
      return DISPATCH_MODES.indexOf(mode) >= 0 ? mode : 'workspace-lead'
    }

    /** 组长 / 主会话状态点：missing（没有会话/未创建）/ offline（离线）/ busy（忙）/ online（在线）。 */
    function leadStatusKey(lead) {
      if (!lead || typeof lead !== 'object') return 'missing'
      const sessionId = typeof lead.sessionId === 'string' ? lead.sessionId : ''
      if (sessionId === '') return 'missing'
      // 会话被归档：dsh 的归档门会拒绝它跑模型步进，任何调度都无效（v0.2.1）。
      if (lead.archived === true) return 'archived'
      // 没有 live 字段（旧 Host / 数据不完整）按离线处理，不误报绿点。
      if (lead.live !== true) return 'offline'
      if (lead.busy === true) return 'busy'
      return 'online'
    }

    /** 主会话 / 组长展示名：title 取尾部 8 个字符，空串用 fallback（主会话的回退文案是「主会话」）。 */
    function leadTitleTail(title, fallback) {
      const text = typeof title === 'string' ? title.trim() : ''
      const tail = text === '' ? '' : text.length > 8 ? text.slice(-8) : text
      if (tail !== '') return tail
      return typeof fallback === 'string' ? fallback : ''
    }

    /** 组长条的主会话一行：未绑定（leads.main 为 null）返回 null。 */
    function leadMainRow(leads) {
      const main = leads && typeof leads === 'object' ? leads.main : null
      if (!main || typeof main !== 'object') return null
      const sessionId = typeof main.sessionId === 'string' ? main.sessionId : ''
      if (sessionId === '') return null
      return {
        sessionId,
        title: typeof main.title === 'string' ? main.title : '',
        status: leadStatusKey(main),
      }
    }

    /** 任务卡片 / 详情的「组长」文案：优先 dispatchedSessionTitle，其次会话 id 尾 8；都没有返回空串。 */
    function taskLeadLabel(task) {
      if (!task || typeof task !== 'object') return ''
      const title = typeof task.dispatchedSessionTitle === 'string' ? task.dispatchedSessionTitle.trim() : ''
      if (title !== '') return title
      const sessionId = typeof task.dispatchedSessionId === 'string' ? task.dispatchedSessionId : ''
      return sessionId !== '' ? shortSession(sessionId) : ''
    }

    /** 看板可见任务涉及的工作区路径（去重；当前会话工作区排最前，保证没有任务也能「创建组长」）。 */
    function taskWorkspaceCwds(tasks, currentCwd) {
      const out = []
      const push = (cwd) => {
        if (typeof cwd !== 'string' || cwd === '') return
        if (out.some((item) => samePath(item, cwd))) return
        out.push(cwd)
      }
      push(currentCwd)
      for (const task of Array.isArray(tasks) ? tasks : []) {
        if (task) push(task.cwd)
      }
      return out
    }

    /**
     * 组长条的工作区行（数据来自 Snapshot.leads，运行时视图）：
     *  - all=true（完整看板）：列出 snapshot.leads.workspaces 全部条目；
     *  - all=false（右栏本工作区看板）：只列当前看板可见任务涉及的工作区
     *    （task.cwd 归一化 / 工作区 id 与组长条目的 cwd / key 比对，兼容两者），
     *    没有组长的补一行 missing，让用户能点「创建组长」（ensure-workspace-lead）。
     */
    function workspaceLeadRows(leads, cwds, options) {
      const all = !!(options && options.all)
      const list = leads && Array.isArray(leads.workspaces) ? leads.workspaces : []
      const wanted = (Array.isArray(cwds) ? cwds : []).filter((cwd) => typeof cwd === 'string' && cwd !== '')
      const rows = []
      const seen = []
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue
        const key = typeof entry.key === 'string' ? entry.key : ''
        const cwd = typeof entry.cwd === 'string' ? entry.cwd : ''
        if (!all) {
          const matches = wanted.some(
            (want) => samePath(want, cwd) || (key !== '' && samePath(want, key)),
          )
          if (!matches) continue
        }
        const status = leadStatusKey(entry)
        rows.push({
          key: key !== '' ? key : cwd,
          label: typeof entry.label === 'string' && entry.label !== '' ? entry.label : baseName(cwd),
          cwd,
          sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : '',
          title: typeof entry.title === 'string' ? entry.title : '',
          status,
          missing: status === 'missing',
        })
        if (cwd !== '') seen.push(cwd)
      }
      if (!all) {
        for (const cwd of wanted) {
          if (seen.some((item) => samePath(item, cwd))) continue
          rows.push({
            key: normalizePath(cwd),
            label: baseName(cwd),
            cwd,
            sessionId: '',
            title: '',
            status: 'missing',
            missing: true,
          })
          seen.push(cwd)
        }
      }
      return rows
    }

    /** 绝对时间（本地时区，YYYY-MM-DD HH:mm:ss）：详情浮层用，空值显示破折号。 */
    function fmtWhen(value) {
      if (typeof value !== 'string' || value === '') return '—'
      const ms = Date.parse(value)
      if (!Number.isFinite(ms)) return value
      const date = new Date(ms)
      const pad = (n) => String(n).padStart(2, '0')
      return (
        date.getFullYear() +
        '-' + pad(date.getMonth() + 1) +
        '-' + pad(date.getDate()) +
        ' ' + pad(date.getHours()) +
        ':' + pad(date.getMinutes()) +
        ':' + pad(date.getSeconds())
      )
    }

    /* ── 粘贴图片附件（v0.2.0）纯函数 ─────────────────────────── */

    // note 里的短引用固定为 ![image](attachment://<uuid>)（契约见 docs/architecture.md §2.1）。
    const ATTACHMENT_ID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
    const ATTACHMENT_REF_PATTERN = new RegExp('!\\[[^\\]]*\\]\\(attachment:\\/\\/(' + ATTACHMENT_ID_SOURCE + ')\\)', 'g')
    const MAX_PASTE_IMAGES = 4
    /** 详情浮层的附件 data URL 缓存上限（单任务最多 8 个引用；超出按插入顺序淘汰最旧的）。 */
    const MAX_ATTACHMENT_CACHE = 8
    /** 单张图片上限（与服务端 MAX_ATTACHMENT_BYTES 同值，§2.1）：粘贴前按 file.size 预检，超限不发请求。 */
    const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024
    const MAX_ATTACHMENT_MB = MAX_ATTACHMENT_BYTES / (1024 * 1024)
    /** 单条任务 note 里最多几个不同附件引用（与服务端 MAX_TASK_ATTACHMENTS 同值，§2.1）。 */
    const MAX_NOTE_ATTACHMENTS = 8

    function attachmentRef(id) {
      return '![image](attachment://' + String(id) + ')'
    }

    /** 从若干段文本里按出现顺序取出去重的附件 id。 */
    function attachmentIdsIn() {
      const ids = []
      for (let i = 0; i < arguments.length; i += 1) {
        const text = arguments[i]
        if (typeof text !== 'string' || text === '') continue
        ATTACHMENT_REF_PATTERN.lastIndex = 0
        let match
        while ((match = ATTACHMENT_REF_PATTERN.exec(text)) !== null) {
          if (ids.indexOf(match[1]) === -1) ids.push(match[1])
        }
      }
      return ids
    }

    /** 在备注末尾追加短引用（不重复追加同一 id）。 */
    function insertAttachmentRef(note, id) {
      const text = typeof note === 'string' ? note : ''
      const ref = attachmentRef(id)
      if (text.indexOf(ref) !== -1) return text
      const head = text.replace(/\s+$/, '')
      return head === '' ? ref : head + '\n' + ref
    }

    /** 删除备注里的某个短引用（用于移除待提交图片）。 */
    function removeAttachmentRef(note, id) {
      const text = typeof note === 'string' ? note : ''
      const ref = attachmentRef(id)
      const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return text
        .replace(new RegExp(escaped, 'g'), '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    }

    /**
     * 粘贴图片预算：先按单图大小上限（file.size 预检）剔除超限图片——超限的图不上传、不发请求，
     * 免得撞上 7 MB 请求体上限后只显示「网络错误」；再按一次粘贴最多 MAX_PASTE_IMAGES 张截断。
     * 返回 { accepted, tooLarge, skipped }。
     */
    function splitPasteImages(files) {
      const list = Array.isArray(files) ? files : []
      const withinSize = []
      let tooLarge = 0
      for (const file of list) {
        const size = file && typeof file.size === 'number' && Number.isFinite(file.size) ? file.size : 0
        if (size > MAX_ATTACHMENT_BYTES) {
          tooLarge += 1
          continue
        }
        withinSize.push(file)
      }
      const accepted = withinSize.slice(0, MAX_PASTE_IMAGES)
      return { accepted, tooLarge, skipped: withinSize.length - accepted.length }
    }

    /** 上传计数 > 0：连续多次粘贴时只有全部结束才解除禁用（§5.2）。 */
    function isUploading(count) {
      return typeof count === 'number' && Number.isFinite(count) && count > 0
    }

    /** 提交闸门：Enter 与提交按钮共用（上传中 / 忙 / 标题空 / 平台看板未选工作区都不提交）。 */
    function submitBlocked(flags) {
      const value = flags || {}
      if (isUploading(value.uploading)) return true
      if (value.busy) return true
      if (typeof value.title !== 'string' || value.title.trim() === '') return true
      return value.workspaceRequired === true
    }

    /** note 里不同附件引用数超限时的具体提示（与服务端 bad-request 文案同源，§2.1）；未超限返回 ''。 */
    function noteAttachmentLimitText(t, note) {
      const count = attachmentIdsIn(note).length
      if (count <= MAX_NOTE_ATTACHMENTS) return ''
      return t('composer.attachmentTooMany', { max: MAX_NOTE_ATTACHMENTS, n: count })
    }

    /** 剪贴板事件里的图片文件（没有图片时返回空数组，调用方保持浏览器默认粘贴行为）。 */
    function clipboardImageFiles(event) {
      const clipboard = event && event.clipboardData
      const files = []
      const items = clipboard && clipboard.items
      if (items && typeof items.length === 'number') {
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i]
          if (!item || item.kind !== 'file' || !/^image\//i.test(typeof item.type === 'string' ? item.type : '')) continue
          const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null
          if (file) files.push(file)
        }
      }
      // 部分浏览器只填 clipboardData.files（没有 items）：补一条兜底。
      if (files.length === 0 && clipboard && clipboard.files && typeof clipboard.files.length === 'number') {
        for (let i = 0; i < clipboard.files.length; i += 1) {
          const file = clipboard.files[i]
          if (file && /^image\//i.test(typeof file.type === 'string' ? file.type : '')) files.push(file)
        }
      }
      return files
    }

    /** File → data URL（优先 FileReader；测试 / 极简环境退回 arrayBuffer + btoa）。 */
    function fileToDataUrl(file) {
      return new Promise((resolve, reject) => {
        if (typeof FileReader === 'function') {
          try {
            const reader = new FileReader()
            reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
            reader.onerror = () => reject(reader.error || new Error('read failed'))
            reader.readAsDataURL(file)
          } catch (error) {
            reject(error)
          }
          return
        }
        if (file && typeof file.arrayBuffer === 'function' && typeof btoa === 'function') {
          Promise.resolve(file.arrayBuffer()).then((buffer) => {
            const bytes = new Uint8Array(buffer)
            let binary = ''
            const step = 0x8000
            for (let i = 0; i < bytes.length; i += step) {
              binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step))
            }
            resolve('data:' + (typeof file.type === 'string' && file.type !== '' ? file.type : 'image/png') + ';base64,' + btoa(binary))
          }, reject)
          return
        }
        reject(new Error('FileReader unavailable'))
      })
    }

    /**
     * 把纯文本结论/备注渲染成有层级的节点：标题、列表、代码块、引用、分隔线、段落、行内粗体/代码。
     * 主 Agent 和子 Agent 写回的内容常见这些结构，直接堆成一段大白话很难读。
     */
    /** 一整段没有结构的密集文本：按分号拆成条目，避免结论糊成一坨。 */
    function splitLooseSegments(line) {
      const text = typeof line === 'string' ? line.trim() : ''
      if (text.length < 60) return []
      const marks = (text.match(/[；;]/g) || []).length
      if (marks < 2) return []
      const parts = text
        .split(/[；;]/)
        .map((part) => part.trim())
        .filter((part) => part !== '')
      return parts.length >= 2 ? parts : []
    }

    /** 轻量 Markdown 解析：标题 / 列表 / 代码块 / 引用 / 分隔线 / 表格 / 段落（含密集文本兜底拆分）。 */
    function parseRichText(text) {
      const source = typeof text === 'string' ? text.replace(/\r\n?/g, '\n') : ''
      if (source.trim() === '') return []
      const lines = source.split('\n')
      const blocks = []
      let paragraph = []
      let list = null
      let code = null

      const flushParagraph = () => {
        if (paragraph.length === 0) return
        if (paragraph.length === 1) {
          const segments = splitLooseSegments(paragraph[0])
          if (segments.length >= 2) {
            blocks.push({ type: 'list', ordered: false, items: segments })
            paragraph = []
            return
          }
        }
        blocks.push({ type: 'p', lines: paragraph.slice() })
        paragraph = []
      }
      const flushList = () => {
        if (!list) return
        blocks.push({ type: 'list', ordered: list.ordered, items: list.items.slice() })
        list = null
      }
      const flushCode = () => {
        if (!code) return
        blocks.push({ type: 'code', lang: code.lang, lines: code.lines.slice() })
        code = null
      }
      const flushAll = () => {
        flushParagraph()
        flushList()
        flushCode()
      }
      const splitRow = (line) =>
        line
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((cell) => cell.trim())
      const isTableRow = (line) => /^\s*\|.*\|\s*$/.test(line || '')

      let i = 0
      while (i < lines.length) {
        const rawLine = lines[i]
        const line = rawLine.replace(/\s+$/, '')
        if (code) {
          if (/^\x60\x60\x60/.test(line.trim())) flushCode()
          else code.lines.push(rawLine)
          i += 1
          continue
        }
        const fence = line.trim().match(/^\x60\x60\x60(.*)$/)
        if (fence) {
          flushParagraph()
          flushList()
          code = { lang: (fence[1] || '').trim(), lines: [] }
          i += 1
          continue
        }
        if (line.trim() === '') {
          flushParagraph()
          flushList()
          i += 1
          continue
        }
        // 表格：首行 | a | b |，次行是 |---|:--:| 分隔
        if (isTableRow(line) && i + 1 < lines.length && /-/.test(lines[i + 1]) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
          flushParagraph()
          flushList()
          const header = splitRow(line)
          const aligns = splitRow(lines[i + 1]).map((cell) => {
            const left = cell.startsWith(':')
            const right = cell.endsWith(':')
            return left && right ? 'center' : right ? 'right' : 'left'
          })
          i += 2
          const rows = []
          while (i < lines.length && isTableRow(lines[i])) {
            rows.push(splitRow(lines[i]))
            i += 1
          }
          blocks.push({ type: 'table', header, aligns, rows })
          continue
        }
        const heading = line.match(/^(#{1,4})\s+(.*)$/)
        if (heading) {
          flushParagraph()
          flushList()
          blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] })
          i += 1
          continue
        }
        if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
          flushParagraph()
          flushList()
          blocks.push({ type: 'hr' })
          i += 1
          continue
        }
        const quote = line.match(/^\s*>\s?(.*)$/)
        if (quote) {
          flushParagraph()
          flushList()
          blocks.push({ type: 'quote', text: quote[1] })
          i += 1
          continue
        }
        const bullet = line.match(/^\s*[-*+]\s+(.*)$/)
        const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/)
        if (bullet || numbered) {
          flushParagraph()
          const ordered = Boolean(numbered)
          if (!list || list.ordered !== ordered) {
            flushList()
            list = { ordered, items: [] }
          }
          list.items.push((bullet || numbered)[1])
          i += 1
          continue
        }
        flushList()
        paragraph.push(line)
        i += 1
      }
      flushAll()
      return blocks
    }

    /**
     * 行内格式：**粗体**、`代码`、[链接](url)、![图片](attachment://<id>)。
     * options.attachment(id) 返回 {status:'ready',src} / {status:'loading'|'failed'}；
     * 图片引用由详情浮层按需拉取，加载中 / 失败显示占位文本。
     */
    function renderInline(text, keyPrefix, options) {
      const nodes = []
      const pattern = /(!\[[^\]]*\]\(attachment:\/\/[0-9a-f-]{36}\)|\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/
      const parts = String(text).split(pattern)
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]
        if (part === '') continue
        if (part.startsWith('![') && part.includes('](') && part.endsWith(')')) {
          const close = part.indexOf('](')
          const alt = part.slice(2, close)
          const href = part.slice(close + 2, -1)
          const id = href.slice('attachment://'.length)
          const hit = options && typeof options.attachment === 'function' ? options.attachment(id) : null
          if (hit && typeof hit.src === 'string' && hit.src !== '') {
            nodes.push(h('img', { key: keyPrefix + 'i' + i, className: 'tb-rich-img', src: hit.src, alt: alt || '', loading: 'lazy' }))
          } else {
            const failed = hit && hit.status === 'failed'
            nodes.push(
              h(
                'span',
                { key: keyPrefix + 'i' + i, className: 'tb-rich-attachment' },
                (failed ? options && options.attachmentFailedText : options && options.attachmentLoadingText) || '',
              ),
            )
          }
        } else if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
          nodes.push(h('strong', { key: keyPrefix + 'b' + i }, part.slice(2, -2)))
        } else if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
          nodes.push(h('code', { key: keyPrefix + 'c' + i }, part.slice(1, -1)))
        } else if (part.startsWith('[') && part.includes('](') && part.endsWith(')')) {
          const close = part.indexOf('](')
          const label = part.slice(1, close)
          const href = part.slice(close + 2, -1)
          nodes.push(
            /^https?:\/\//i.test(href)
              ? h('a', { key: keyPrefix + 'a' + i, href, target: '_blank', rel: 'noreferrer' }, label)
              : h('span', { key: keyPrefix + 'x' + i }, label),
          )
        } else {
          nodes.push(part)
        }
      }
      return nodes
    }

    /** 把解析结果渲染成 React 节点（两块看板的详情浮层共用）。 */
    function renderRichText(text, options) {
      const blocks = parseRichText(text)
      return blocks.map((block, index) => {
        const key = 'b' + index
        if (block.type === 'heading') {
          return h(
            'h4',
            { key, className: 'tb-rich-h', 'data-level': String(block.level) },
            renderInline(block.text, key + '_', options),
          )
        }
        if (block.type === 'hr') return h('hr', { key, className: 'tb-rich-hr' })
        if (block.type === 'quote') {
          return h('blockquote', { key, className: 'tb-rich-quote' }, renderInline(block.text, key + '_', options))
        }
        if (block.type === 'code') {
          return h('pre', { key, className: 'tb-rich-code' }, h('code', null, block.lines.join('\n')))
        }
        if (block.type === 'list') {
          return h(
            block.ordered ? 'ol' : 'ul',
            { key, className: 'tb-rich-list' },
            block.items.map((item, itemIndex) => h('li', { key: key + '_' + itemIndex }, renderInline(item, key + '_' + itemIndex + '_', options))),
          )
        }
        if (block.type === 'table') {
          return h(
            'div',
            { key, className: 'tb-rich-tablewrap' },
            h(
              'table',
              { className: 'tb-rich-table' },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  block.header.map((cell, cellIndex) =>
                    h(
                      'th',
                      { key: key + 'h' + cellIndex, style: { textAlign: block.aligns[cellIndex] || 'left' } },
                      renderInline(cell, key + 'h' + cellIndex + '_', options),
                    ),
                  ),
                ),
              ),
              h(
                'tbody',
                null,
                block.rows.map((row, rowIndex) =>
                  h(
                    'tr',
                    { key: key + 'r' + rowIndex },
                    row.map((cell, cellIndex) =>
                      h('td', { key: key + 'c' + cellIndex }, renderInline(cell, key + 'r' + rowIndex + 'c' + cellIndex + '_', options)),
                    ),
                  ),
                ),
              ),
            ),
          )
        }
        // 段落：多行之间用 <br>，保留原有换行
        const children = []
        block.lines.forEach((lineText, lineIndex) => {
          if (lineIndex > 0) children.push(h('br', { key: key + 'br' + lineIndex }))
          if (lineText.trim() !== '') children.push(h('span', { key: key + 'l' + lineIndex }, renderInline(lineText, key + 'l' + lineIndex + '_', options)))
        })
        return h('p', { key }, children)
      })
    }

    /** 紧凑时间：MM-DD HH:mm（详情时间线用，完整时间放 title）。 */
    function fmtShortWhen(value) {
      if (typeof value !== 'string' || value === '') return '—'
      const ms = Date.parse(value)
      if (!Number.isFinite(ms)) return value
      const date = new Date(ms)
      const pad = (n) => String(n).padStart(2, '0')
      return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    function groupTasks(tasks) {
      const groups = { todo: [], doing: [], done: [], archived: [] }
      for (const task of Array.isArray(tasks) ? tasks : []) {
        if (!groups[task.status]) continue
        groups[task.status].push(task)
      }
      return groups
    }

    /**
     * v0.2.2（§1.9）派生「待你处理」列表——`needsUser === true`、排除已归档，
     * 按 `askedAt` 升序（等得最久的排最前；缺 / 坏 `askedAt` 的排最后，再按 id）。
     * v0.5.4 起看板改用「待处理」列（`attentionTasks`），这个纯函数只保留给 `__test` 与兼容调用。
     */
    function needsUserTasks(tasks) {
      return (Array.isArray(tasks) ? tasks : [])
        .filter((task) => task && task.needsUser === true && task.status !== 'archived')
        .slice()
        .sort((a, b) => {
          const at = Date.parse(typeof a.askedAt === 'string' ? a.askedAt : '')
          const bt = Date.parse(typeof b.askedAt === 'string' ? b.askedAt : '')
          const aOk = Number.isFinite(at)
          const bOk = Number.isFinite(bt)
          if (aOk && bOk && at !== bt) return at - bt
          if (aOk !== bOk) return aOk ? -1 : 1
          return String(a.id).localeCompare(String(b.id))
        })
    }

    /**
     * v0.2.2：普通四列 / lane 用的任务——未归档的 flagged 任务只在「待你处理」区出现，不重复；
     * 已归档的 flagged 任务不在「待你处理」派生列表里（needsUserTasks 排除 archived），
     * 所以照常留在「已归档」列，避免任务凭空消失。
     */
    function withoutNeedsUser(tasks) {
      return (Array.isArray(tasks) ? tasks : []).filter(
        (task) => !task || task.needsUser !== true || task.status === 'archived',
      )
    }

    /**
     * v0.5.3（§1.9 / §5.1.1）：「待处理」派生列的卡片分类——仍然不新增 status、不迁移任务数据。
     * 提问卡（红点 / 可回答）优先：`needsUser === true` 且未归档；
     * 阻塞卡：`status === 'doing'` 且 `lastError` 非空（合入冲突 / worker 结束异常 / 执行会话失联）。
     * 已归档任务一律不进「待处理」（归档是终态，§1.9）。
     */
    function attentionTaskKind(task) {
      if (!task || typeof task !== 'object') return ''
      if (task.needsUser === true && task.status !== 'archived') return 'question'
      if (task.status === 'doing' && typeof task.lastError === 'string' && task.lastError.trim() !== '') return 'blocked'
      return ''
    }

    /**
     * v0.5.3：派生「待处理」列——提问卡在前、阻塞卡在后，各自 `updatedAt` 倒序
     * （缺 / 坏时间排最后，再按 id）。返回 `{ task, kind: 'question' | 'blocked' }` 列表。
     */
    function attentionTasks(tasks) {
      const questions = []
      const blocked = []
      for (const task of Array.isArray(tasks) ? tasks : []) {
        const kind = attentionTaskKind(task)
        if (kind === 'question') questions.push(task)
        else if (kind === 'blocked') blocked.push(task)
      }
      const byUpdatedDesc = (a, b) => {
        const at = Date.parse(typeof a.updatedAt === 'string' ? a.updatedAt : '')
        const bt = Date.parse(typeof b.updatedAt === 'string' ? b.updatedAt : '')
        const aOk = Number.isFinite(at)
        const bOk = Number.isFinite(bt)
        if (aOk && bOk && at !== bt) return bt - at
        if (aOk !== bOk) return aOk ? -1 : 1
        return String(a.id).localeCompare(String(b.id))
      }
      return questions
        .slice()
        .sort(byUpdatedDesc)
        .map((task) => ({ task, kind: 'question' }))
        .concat(blocked.slice().sort(byUpdatedDesc).map((task) => ({ task, kind: 'blocked' })))
    }

    /**
     * v0.5.3：普通四列用的任务——「待处理」列里的卡（提问卡 + 阻塞卡）不重复出现。
     * 已归档的 flagged 任务仍留在「已归档」列（attentionTaskKind 对 archived 返回空）。
     */
    function withoutAttention(tasks) {
      return (Array.isArray(tasks) ? tasks : []).filter((task) => attentionTaskKind(task) === '')
    }

    /**
     * v0.5.3：阻塞卡上的异常摘要——取 `lastError` 首行（空白折叠）、超长截断；
     * 完整文本仍只在详情浮层「最近异常」行。
     */
    function lastErrorSummary(error, max = 88) {
      const text = typeof error === 'string' ? error : ''
      const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '') || ''
      const flat = firstLine.replace(/\s+/g, ' ')
      const limit = Number.isFinite(max) && max > 1 ? Math.floor(max) : 88
      if (flat.length <= limit) return flat
      return flat.slice(0, limit - 1) + '…'
    }

    function errorText(t, error) {
      if (!error || typeof error !== 'object') return t('error.internal')
      const code = error.code || 'internal'
      if (code === 'conflict') return t('error.conflict', { message: error.message || '' })
      const known = 'error.' + code
      const text = t(known)
      return text === known ? error.message || t('error.internal') : text
    }

    /* 侧栏角标贴「任务看板」文字（t-89）。
     *
     * 宿主契约（dsh-client-ui-sidebar `SidebarPanelIconOwnerProps`）只给插件 { size, active }，
     * 没有 badge / count / trailing 之类的挂载点：`sidebar.panellist` 的行按钮（button[aria-label]
     * = 面板名）由宿主渲染，图标在 `span.panelGlyph` 里，文字标签是同一按钮里的另一个子节点
     * `span.panelTitle`，两者是同级兄弟。所以「角标贴文字右上角」只能自己量：
     * 把标签 rect 换算成相对 .tb-icon 的偏移，写进 CSS 变量，整组角标绝对定位到 .tb-icon 上。
     * 量不到标签（侧栏收起成 36px 图标列 / 宿主结构变化 / 元素不在文档里）→ 返回 null，
     * CSS 退回图标右上角（data-badge-anchor=icon），不报错、不跑位。
     */
    const BADGE_LABEL_GAP_X = 1
    const BADGE_LABEL_LIFT_Y = 6

    /**
     * 纯函数：标签 rect → 角标组左上角（相对 .tb-icon 左上角，px）。
     * @param {{right:number, top:number}} labelRect 宿主标签节点的 getBoundingClientRect()
     * @param {{left:number, top:number}} iconRect 本插件 .tb-icon 的 getBoundingClientRect()
     * @returns {{left:number, top:number}}
     */
    function labelBadgeAnchor(labelRect, iconRect) {
      const round = (n) => Math.round(n * 100) / 100
      return {
        left: round(labelRect.right - iconRect.left - BADGE_LABEL_GAP_X),
        top: round(labelRect.top - iconRect.top - BADGE_LABEL_LIFT_Y),
      }
    }

    /**
     * 宿主行里的文字标签节点（不是包着图标的那一支、且有文字）。
     * 先认宿主 CSS Module 类名里的 `panelTitle`（rc.1 / rc.2 都是 `*_panelTitle`），
     * 识别不到再按「不含图标 + 有文字」兜底；宿主改结构时最坏返回 null（角标退回图标角）。
     * @param {Element|null} row 宿主行按钮
     * @param {Element|null} iconEl 本插件 .tb-icon
     * @returns {Element|null}
     */
    function hostLabelNode(row, iconEl) {
      if (!row || !iconEl || !row.children) return null
      const kids = Array.prototype.slice.call(row.children)
      const hasText = (node) => !!node && typeof node.textContent === 'string' && node.textContent.trim() !== ''
      const titled = kids.find((node) => /panelTitle/.test(String(node.className || '')) && hasText(node))
      if (titled) return titled
      return kids.find((node) => !(typeof node.contains === 'function' && node.contains(iconEl)) && hasText(node)) || null
    }

    /** 量一次角标锚点；拿不到标签 / 元素不在文档里（rect 全 0）返回 null。 */
    function measureLabelBadgeAnchor(iconEl) {
      if (!iconEl || typeof iconEl.getBoundingClientRect !== 'function') return null
      const row = typeof iconEl.closest === 'function' ? iconEl.closest('button') : null
      const label = hostLabelNode(row, iconEl)
      if (!label || typeof label.getBoundingClientRect !== 'function') return null
      const iconRect = iconEl.getBoundingClientRect()
      const labelRect = label.getBoundingClientRect()
      if (!iconRect || !labelRect || !(labelRect.width > 0) || !(labelRect.height > 0)) return null
      return labelBadgeAnchor(labelRect, iconRect)
    }

    /** 两次测量的角标锚点是否等价（亚像素抖动不触发重渲染）。 */
    function sameBadgeAnchor(a, b) {
      if (!a || !b) return a === b
      return Math.abs(a.left - b.left) < 0.5 && Math.abs(a.top - b.top) < 0.5
    }

    /* ══════════════════════════════════════════════════════════════
     * 插件主体
     * ══════════════════════════════════════════════════════════════ */

    function apply(ctx) {
      const slots = ctx.get('slots')
      if (slots === undefined || slots === null) return

      const connection = ctx.get('connection')

      let locale = null
      try {
        locale = ctx.get('locale')
      } catch (e) {
        locale = null
      }

      // 样式与 locale 字典是插件资源：在 ctx.effect 里注册，卸载时移除。
      const registerClientResources = () => {
        const styleTag = injectCss()
        const disposeDictionary = registerDictionaries(locale)
        return () => {
          try {
            if (styleTag && styleTag.parentNode) styleTag.parentNode.removeChild(styleTag)
          } catch (e) {
            /* style tag may already be detached */
          }
          if (typeof disposeDictionary === 'function') {
            try {
              disposeDictionary()
            } catch (e) {
              /* best-effort */
            }
          }
        }
      }
      let resourceEffectRegistered = false
      try {
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => registerClientResources(), 'dsh-taskboard: client resources')
          resourceEffectRegistered = true
        }
      } catch (e) {
        resourceEffectRegistered = false
      }
      if (!resourceEffectRegistered) {
        try {
          registerClientResources()
        } catch (e) {
          /* resources are best-effort; rendering must still work */
        }
      }

      const translator = createTranslator(locale)
      const t = (key, params) => translator.t(key, params)
      const lang = () => translator.lang()

      /** Connection RPC 调用：失败统一转成 {ok:false,error}，绝不 reject。 */
      function callRpc(endpoint, payload) {
        if (connection === undefined || connection === null || !connection.rpc || typeof connection.rpc.call !== 'function') {
          return Promise.resolve({ ok: false, error: { code: 'internal', message: 'connection service unavailable' } })
        }
        let pending
        try {
          const signal =
            typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
              ? AbortSignal.timeout(15000)
              : undefined
          pending = connection.rpc.call(RPC_CHANNEL, endpoint, payload || {}, signal)
        } catch (e) {
          return Promise.resolve({ ok: false, error: { code: 'internal', message: String((e && e.message) || e) } })
        }
        return Promise.resolve(pending).then(
          (result) => {
            if (result !== null && typeof result === 'object' && typeof result.ok === 'boolean') return result
            return { ok: false, error: { code: 'internal', message: 'malformed RPC response' } }
          },
          (error) => ({ ok: false, error: { code: 'network', message: String((error && error.message) || error) } }),
        )
      }

      /** 附件上传错误：bad-request 保留宿主的具体原因（MIME / 大小上限），其它走通用 i18n。 */
      function attachmentErrorText(t, error) {
        if (error && error.code === 'bad-request' && typeof error.message === 'string' && error.message !== '') return error.message
        return errorText(t, error)
      }

      /**
       * 备注 textarea 的 paste 处理：有图片就上传并把短引用插进备注；没有图片返回 false，
       * 调用方不 preventDefault，普通文本粘贴保持浏览器默认行为。
       * opts: { t, setNote, setPending, beginUpload, endUpload, setNotice }
       *
       * 三条边界（§5.2）：
       *  1. `file.size` 预检——单图 > 5 MB 直接提示、不发请求（避免撞 7 MB 请求体后只剩「网络错误」）；
       *  2. 上传用计数（beginUpload / endUpload）——连续多次粘贴时不会提前解除提交禁用；
       *  3. 逐项 catch——单个文件读取 / 上传失败不丢弃同批已成功的图片（否则会留孤儿附件 + 丢用户输入）。
       */
      function handleNotePaste(event, opts) {
        const files = clipboardImageFiles(event)
        if (files.length === 0) return false
        if (event && typeof event.preventDefault === 'function') event.preventDefault()
        const budget = splitPasteImages(files)
        if (budget.tooLarge > 0) {
          opts.setNotice({
            tone: 'warn',
            text: opts.t('composer.imageTooLarge', { mb: MAX_ATTACHMENT_MB, n: budget.tooLarge }),
          })
        }
        if (budget.accepted.length === 0) return true
        if (typeof opts.beginUpload === 'function') opts.beginUpload()
        const uploads = budget.accepted.map((file) =>
          fileToDataUrl(file).then(
            (dataUrl) =>
              callRpc('upload-attachment', {
                dataUrl,
                name: typeof file.name === 'string' ? file.name : '',
              }).then((res) => ({ res, dataUrl })),
            (error) => ({ res: null, error }),
          ),
        )
        Promise.all(uploads)
          .then(
            (pairs) => {
              const uploaded = []
              let firstError = null
              for (const pair of pairs) {
                if (pair.error) {
                  if (!firstError) firstError = { code: 'internal', message: String((pair.error && pair.error.message) || pair.error) }
                  continue
                }
                const res = pair.res
                if (res && res.ok === true && res.value && typeof res.value.id === 'string' && res.value.id !== '') {
                  uploaded.push(Object.assign({}, res.value, { preview: pair.dataUrl }))
                } else if (!firstError) {
                  firstError = (res && res.error) || { code: 'internal', message: 'malformed upload response' }
                }
              }
              if (uploaded.length > 0) {
                opts.setPending((prev) => prev.concat(uploaded))
                opts.setNote((prev) => uploaded.reduce((text, item) => insertAttachmentRef(text, item.id), prev))
              }
              if (firstError) opts.setNotice({ tone: 'error', text: attachmentErrorText(opts.t, firstError) })
              else if (budget.tooLarge === 0 && budget.skipped > 0) {
                opts.setNotice({ tone: 'warn', text: opts.t('composer.imageTooMany', { n: MAX_PASTE_IMAGES }) })
              }
            },
            (error) => {
              opts.setNotice({
                tone: 'error',
                text: opts.t('composer.imageFailed') + (error && error.message ? '：' + error.message : ''),
              })
            },
          )
          .then(() => {
            if (typeof opts.endUpload === 'function') opts.endUpload()
          })
        return true
      }

      /** 详情浮层按需拉取 note / result 里的附件（同一 id 只请求一次；失败下次打开再试）。 */
      function loadTaskAttachments(task, sourcesRef, setSources) {
        const ids = attachmentIdsIn(task && task.note, task && task.result)
        if (ids.length === 0) return
        const current = sourcesRef.current || {}
        const loading = []
        const next = Object.assign({}, current)
        for (const id of ids) {
          const existing = current[id]
          if (existing && existing.status !== 'failed') continue
          next[id] = { status: 'loading' }
          loading.push(id)
        }
        if (loading.length === 0) return
        sourcesRef.current = next
        setSources(next)
        for (const id of loading) {
          callRpc('attachment', { id }).then((res) => {
            const value = res && res.ok === true ? res.value : null
            const entry =
              value && typeof value.dataUrl === 'string' && value.dataUrl !== ''
                ? { status: 'ready', src: value.dataUrl }
                : { status: 'failed' }
            const updated = Object.assign({}, sourcesRef.current, { [id]: entry })
            // 上限淘汰（§5.2）：只淘汰已就绪的最旧条目——刚更新的这张不能挤掉自己，
            // 还在飞的 loading 占位也不能删（删了会重复发请求，且占位会闪成「加载中」）。
            let overflow = Object.keys(updated).length - MAX_ATTACHMENT_CACHE
            if (overflow > 0) {
              for (const key of Object.keys(updated)) {
                if (overflow <= 0) break
                const item = updated[key]
                if (key === id || !item || item.status === 'loading') continue
                delete updated[key]
                overflow -= 1
              }
            }
            sourcesRef.current = updated
            setSources(updated)
          })
        }
      }

      /** 定时器：优先 Cordis std:timer / timer 服务或 ctx.interval，退化 window.setInterval。返回停止函数。 */
      function every(fn, ms) {
        try {
          if (ctx && typeof ctx.get === 'function') {
            const timerSvc = ctx.get('std:timer') || ctx.get('timer')
            if (timerSvc && typeof timerSvc.interval === 'function') {
              const dispose = timerSvc.interval(fn, ms)
              if (typeof dispose === 'function') return dispose
            }
          }
          if (ctx && typeof ctx.interval === 'function') {
            const dispose = ctx.interval(fn, ms)
            if (typeof dispose === 'function') return dispose
          }
        } catch (e) {
          /* fall through */
        }
        if (typeof window === 'undefined' || typeof window.setInterval !== 'function') return () => {}
        const id = window.setInterval(fn, ms)
        return () => {
          window.clearInterval(id)
        }
      }

      function isDocVisible() {
        try {
          return typeof document === 'undefined' || document.visibilityState === 'visible'
        } catch (e) {
          return true
        }
      }

      /* ── 右侧栏入口 ─────────────────────────────────────────── */

      // 由 ctx.inject(['sidebarRight']) 在服务就绪后赋值；缺失时按钮安静降级。
      let sidebarRightService = null
      // 客户端导航服务：用于「跳到对应对话」。
      let uiWorkspaceService = null
      // 最近一次渲染过的对话会话 id：根作用域的平台看板（main）拿不到 session 绑定，
      // 用会话 header / 右栏看板渲染时记下的值当「当前对话」；拿不到就禁用主会话绑定并提示。
      let lastConversationSessionId = ''

      /**
       * 在看板里直接跳到某个会话（发起对话 / 执行对话 / 组长对话）。
       * 返回 `{ ok, reason, sessionId }`，调用方据此给用户**可见**反馈——跳转失败绝不静默：
       *  - `invalid`：没有目标 id；
       *  - `unavailable`：宿主没注入 `uiWorkspace`（或它没有 `openSession`）；
       *  - `error`：`openSession` 同步抛错。典型是 `sessions.retain: unknown session <id>`
       *    （目标会话已被移除 / 客户端此刻解析不到），也可能来自会话控制器已销毁。
       *    `uiWorkspace.openSession` 是同步 void：能抛错就说明这次导航没有发生。
       */
      function openSessionById(sessionId) {
        if (typeof sessionId !== 'string' || sessionId === '') return { ok: false, reason: 'invalid', sessionId: '' }
        if (!uiWorkspaceService || typeof uiWorkspaceService.openSession !== 'function') {
          console.warn('[dsh-dispatch-board] uiWorkspace 不可用，无法跳转会话：' + sessionId)
          return { ok: false, reason: 'unavailable', sessionId }
        }
        try {
          uiWorkspaceService.openSession(sessionId)
          return { ok: true, sessionId }
        } catch (error) {
          console.warn('[dsh-dispatch-board] 跳转会话失败：' + describeErr(error))
          return { ok: false, reason: 'error', sessionId, error }
        }
      }

      /**
       * 按顺序尝试多个候选会话（worker → 组长 → 发起 → poll 兜底）：
       * 第一个能打开的立即返回；`unavailable` 时后面的目标必然同样打不开，直接停。
       */
      function openFirstAvailable(candidates) {
        const list = Array.isArray(candidates) ? candidates : []
        let last = { ok: false, reason: 'invalid', sessionId: '' }
        for (const sessionId of list) {
          if (typeof sessionId !== 'string' || sessionId === '') continue
          const result = openSessionById(sessionId)
          if (result.ok) return result
          last = result
          if (result.reason === 'unavailable') break
        }
        return last
      }

      /**
       * 卡片「对话」一次点击的判定（v0.2.9，两块看板共用；行为在 test/client-render.test.mjs
       * 里通过两块看板的真实渲染验证）：
       *  - 候选链里只剩**当前会话**：`uiWorkspace.openSession` 是同步 void，打开当前会话 = 界面毫无变化
       *    （旧行为看起来就是「点了没反应」）→ 不调用它，直接按 `reason:'stale'` 出提示；
       *  - 首选能打开 → `{result, fallback:false}`；
       *  - 首选打不开、回退到别的会话 → `{result, fallback:true}`，调用方**必须**把回退说出来；
       *  - 全都打不开（会话已关闭 / 不存在）→ 原样返回失败结果（走 `openSession.failed` 文案）。
       */
      function chatOpenOutcome(candidates, currentSessionId) {
        const list = (Array.isArray(candidates) ? candidates : []).filter(
          (id) => typeof id === 'string' && id !== '',
        )
        const primary = list.length > 0 ? list[0] : ''
        const current = typeof currentSessionId === 'string' ? currentSessionId : ''
        // 当前会话本身作为跳转目标是空操作：先摘掉它再试。剩下的一个都打不开时：
        //  - 候选链全是当前会话（组长复用对话直接处理）→ reason:'current'，中性提示「就在当前对话」；
        //  - 候选链为空（没有关联会话）→ 仍是 stale。
        const openable = current === '' ? list : list.filter((id) => id !== current)
        if (openable.length === 0) {
          const onlyCurrent = current !== '' && list.length > 0 && list.every((id) => id === current)
          return {
            result: { ok: false, reason: onlyCurrent ? 'current' : 'stale', sessionId: primary },
            fallback: false,
          }
        }
        const result = openFirstAvailable(openable)
        return { result, fallback: result.ok === true && primary !== '' && result.sessionId !== primary }
      }

      /** 跳转失败的顶部提示文案（两块看板共用；`t` 由组件传入，保持纯函数可测）。 */
      function sessionFailureText(t, result, candidates, options) {
        // v0.2.9：回退到别的会话（首选 worker 打不开 / 目标就是当前会话）也必须说出来——
        // 「打开成功但界面没变」是最容易让人以为按钮坏了的情况。
        if (options && options.fallback === true && result && result.ok === true) {
          return t('openSession.fallback', { session: shortSession(result.sessionId) })
        }
        if (result && result.reason === 'current') return t('openSession.current')
        if (result && result.reason === 'stale') return t('openSession.stale')
        if (result && result.reason === 'unavailable') return t('openSession.unavailable')
        const list = Array.isArray(candidates) ? candidates : []
        const first = list.find((id) => typeof id === 'string' && id !== '') || ''
        return t('openSession.failed', { session: shortSession(first) })
      }

      function openBoard(retry = 0) {
        if (!sidebarRightService) {
          console.warn('[dsh-dispatch-board] 打开右侧看板失败：右侧栏服务不可用（需要部署里的 ui-sidebar-right）')
          return
        }
        try {
          sidebarRightService.openTab(TAB_KIND)
        } catch (error) {
          // 会话刚切过来时右栏 store 可能还没 adopt，openTab 会抛；隔一拍重试一次再认输。
          if (retry < 1 && typeof setTimeout === 'function') {
            setTimeout(() => openBoard(retry + 1), 180)
            return
          }
          console.warn('[dsh-dispatch-board] 打开右侧看板失败：' + (error && error.message ? error.message : error))
        }
      }

      /**
       * 「再点一次收起」的判定：右栏已展开、且当前活动 tab 就是本插件的看板页时，返回该 TabRecord
       * （用它的 id 调 hide），否则返回 null。
       *
       * 只看右栏公开 API（0.2.2-rc.1 的 `ISidebarRight`：`active()` / `isExpanded()` / `hide(tabId)`）；
       * 任一 API 缺失或抛错都当作「没开」，让点击继续走 openBoard —— 收起是锦上添花，
       * 绝不能把打开这条主路径挡掉。`TabRecord` 的形状实测为 `{ id, kind, title, contentId }`，
       * 本插件注册的页类型 kind 就是 TAB_KIND（见 §5.0）。
       */
      function expandedBoardTab() {
        if (!sidebarRightService) return null
        if (typeof sidebarRightService.active !== 'function') return null
        if (typeof sidebarRightService.isExpanded !== 'function') return null
        try {
          if (sidebarRightService.isExpanded() !== true) return null
        } catch (error) {
          return null
        }
        try {
          const tab = sidebarRightService.active()
          if (tab && typeof tab === 'object' && tab.kind === TAB_KIND && typeof tab.id === 'string') return tab
        } catch (error) {
          /* 读不到活动 tab 就按「没开」处理 */
        }
        return null
      }

      /**
       * header 图标：看板已展开且在眼前 → 收起（docked 折叠整列 / floating 关闭浮层，tab 本身保留，
       * 下次点开还在）；其它情况（没开 / 已收起 / 活动 tab 是别的）→ 照常 openTab 打开并聚焦。
       */
      function toggleBoard(retry = 0) {
        const tab = expandedBoardTab()
        if (tab && sidebarRightService && typeof sidebarRightService.hide === 'function') {
          try {
            sidebarRightService.hide(tab.id)
            return
          } catch (error) {
            // 收起失败不该变成「点了没反应」：下面照常打开。
            console.warn('[dsh-dispatch-board] 收起右侧看板失败：' + (error && error.message ? error.message : error))
          }
        }
        openBoard(retry)
      }

      /* ── 图标 ───────────────────────────────────────────────── */

      /** 看板 glyph：会话 header 按钮、右栏 tab chip、引导页入口共用。 */
      function BoardGlyph(props) {
        const size = typeof props.size === 'number' && props.size > 0 ? props.size : 16
        return h(
          'svg',
          { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': 'true' },
          h('rect', {
            x: 2.4,
            y: 3.4,
            width: 15.2,
            height: 13.2,
            rx: 2.6,
            stroke: 'currentColor',
            strokeWidth: 1.3,
            opacity: 0.9,
          }),
          h('rect', { x: 4.7, y: 6.4, width: 2.7, height: 7.3, rx: 0.9, fill: 'currentColor' }),
          h('rect', { x: 8.6, y: 6.4, width: 2.7, height: 4.4, rx: 0.9, fill: 'currentColor', opacity: 0.68 }),
          h('rect', { x: 12.5, y: 6.4, width: 2.7, height: 6.1, rx: 0.9, fill: 'currentColor', opacity: 0.85 }),
        )
      }

      /* ── 会话 header 里的入口按钮（任务看板就在右侧栏里） ───── */

      function HeaderBoardAction(props) {
        const sessionId = props && typeof props.sessionId === 'string' ? props.sessionId : ''
        // 顺手记下当前对话 id（幂等赋值）：根作用域的平台看板靠它绑定主会话，拿不到就禁用按钮。
        if (sessionId !== '') lastConversationSessionId = sessionId
        const [pending, setPending] = useState(-1)
        // v0.2.2（§1.9）：待你处理数量单独一个红色角标（与 todo 角标并存、互不干扰）。
        const [needsCount, setNeedsCount] = useState(-1)
        // 按钮打开的是「本工作区看板」，角标也按本工作区数；拿不到工作区（冷会话）时退回全平台数。
        const cwdRef = useRef('')

        useEffect(() => {
          if (sessionId === '') return undefined
          let alive = true
          callRpc('session-info', { sessionId })
            .then((res) => {
              if (!alive || !res.ok || !res.value) return
              if (typeof res.value.cwd === 'string' && res.value.cwd !== '') cwdRef.current = res.value.cwd
            })
            .catch(() => {})
          return () => {
            alive = false
          }
        }, [sessionId])

        useEffect(() => {
          let alive = true
          const read = () => {
            if (!isDocVisible()) return
            callRpc('snapshot', {}).then((res) => {
              if (!alive) return
              if (!res.ok || !res.value || !Array.isArray(res.value.tasks)) return
              // 与右栏看板（banner / 四列）用同一个过滤：cwd 属于本工作区，或任务创建于本对话。
              // 只按 cwd 过滤会让「banner 有、header 角标为 0」——旧任务 / 工具建的任务可能没有 cwd。
              // sessionId 缺失（理论上宿主不会这样渲染）时退回全量，与旧行为一致。
              const visible =
                sessionId === '' ? res.value.tasks : tasksForWorkspace(res.value.tasks, cwdRef.current, sessionId)
              let count = 0
              let needs = 0
              for (const task of visible) {
                // flagged 任务算「待你处理」，不算 todo 待办（两枚角标不重复计数）。
                if (task.needsUser === true && task.status !== 'archived') {
                  needs += 1
                  continue
                }
                if (task.status !== 'todo') continue
                count += 1
              }
              setPending(count)
              setNeedsCount(needs)
            })
          }
          read()
          const stop = every(read, ICON_POLL_MS)
          return () => {
            alive = false
            stop()
          }
        }, [])

        const badge = pending > 0 ? (pending > 99 ? '99+' : String(pending)) : null
        const needsBadge = needsCount > 0 ? (needsCount > 99 ? '99+' : String(needsCount)) : null
        const tip =
          t('panel.label') +
          (pending > 0 ? ' · ' + t('badge.label', { n: pending }) : '') +
          (needsCount > 0 ? ' · ' + t('needsUser.badge', { n: needsCount }) : '')

        return h(
          'button',
          {
            type: 'button',
            className: 'tb-headbtn',
            title: tip,
            'aria-label': t('action.openBoard'),
            // 不用 openBoard 直连：onClick 会把事件对象当第一个参数传进去（retry 失效），
            // 而且这里要走「已展开就收起」的 toggle。
            onClick: () => toggleBoard(),
          },
          h(BoardGlyph, { size: 16 }),
          badge === null ? null : h('span', { className: 'tb-badge', 'aria-hidden': 'true' }, badge),
          needsBadge === null
            ? null
            : h('span', { className: 'tb-badge tb-badge-needs', 'aria-hidden': 'true' }, needsBadge),
        )
      }

      /** 右栏 tab 的 chip：图标 + 当前标题。 */
      function BoardTabTitle(props) {
        const useTabInfo = props ? props.useTabInfo : undefined
        let title = t('panel.label')
        if (typeof useTabInfo === 'function') {
          try {
            const info = useTabInfo()
            if (info && info.tab && typeof info.tab.title === 'string' && info.tab.title !== '') title = info.tab.title
          } catch (error) {
            /* 取不到就退回本地文案 */
          }
        }
        return h('span', { className: 'tb-tabtitle' }, h(BoardGlyph, { size: 14 }), h('span', null, title))
      }

      // v0.11.3：任务运行耗时 / 完成总耗时纯函数（卡片右侧与详情时间线共用）
      function formatElapsedDuration(ms, t) {
        const totalSec = Math.max(0, Math.floor(ms / 1000))
        if (totalSec < 60) return t('time.sec', { s: totalSec })
        const totalMin = Math.floor(totalSec / 60)
        if (totalMin < 60) {
          const remSec = totalSec % 60
          return t('time.minSec', { m: totalMin, s: remSec < 10 ? '0' + remSec : String(remSec) })
        }
        const hours = Math.floor(totalMin / 60)
        const remMin = totalMin % 60
        return t('time.hourMin', { h: hours, m: remMin < 10 ? '0' + remMin : String(remMin) })
      }

      function taskDurationInfo(task, nowMs, t) {
        if (!task) return null
        if (task.status === 'doing') {
          const startIso = task.startedAt || task.updatedAt || task.createdAt
          const startMs = startIso ? Date.parse(startIso) : NaN
          if (!Number.isFinite(startMs)) return null
          const ms = Math.max(0, (Number.isFinite(nowMs) ? nowMs : Date.now()) - startMs)
          const rawTime = formatElapsedDuration(ms, t)
          const isBlocked =
            task.workerRunState === 'ended' ||
            task.workerRunState === 'failed' ||
            (typeof task.lastError === 'string' && task.lastError.trim() !== '')
          if (isBlocked) {
            return {
              running: false,
              blocked: true,
              ms,
              rawTime,
              text: t('card.blockedElapsed', { time: rawTime }),
              title: t('card.blockedElapsedTitle', { time: rawTime }),
            }
          }
          return {
            running: true,
            blocked: false,
            ms,
            rawTime,
            text: t('card.elapsed', { time: rawTime }),
            title: t('card.elapsedTitle', { time: rawTime }),
          }
        }
        if (task.status === 'done' || task.status === 'archived') {
          const startMs = task.startedAt ? Date.parse(task.startedAt) : NaN
          const endMs = task.finishedAt ? Date.parse(task.finishedAt) : NaN
          if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null
          const ms = endMs - startMs
          const rawTime = formatElapsedDuration(ms, t)
          return {
            running: false,
            ms,
            rawTime,
            text: t('card.duration', { time: rawTime }),
            title: t('card.durationTitle', { time: rawTime }),
          }
        }
        return null
      }

      // v0.11.0：可视化 SOP 流程图纯函数（前后端同构，零第三方依赖，供双看板与 SchedulesPanel 共用）
      const SOP_FLOW_NODE_W = 196
      const SOP_FLOW_NODE_H = 88
      const SOP_FLOW_KINDS = ['trigger', 'step', 'verify', 'fail']
      const SOP_EDGE_LABEL_CYCLE = ['', '通过', '不通过']

      function cloneSopGraph(graph) {
        if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) return null
        return {
          nodes: graph.nodes.map((n) => ({
            id: String(n.id || ''),
            kind: SOP_FLOW_KINDS.includes(n.kind) ? n.kind : 'step',
            title: String(n.title || ''),
            body: String(n.body || ''),
            x: Number.isFinite(Number(n.x)) ? Math.max(0, Math.round(Number(n.x))) : 32,
            y: Number.isFinite(Number(n.y)) ? Math.max(0, Math.round(Number(n.y))) : 48,
          })),
          edges: Array.isArray(graph.edges)
            ? graph.edges.map((e) => ({
                id: String(e.id || ''),
                from: String(e.from || ''),
                to: String(e.to || ''),
                label: String(e.label || ''),
              }))
            : [],
        }
      }

      function buildStarterSopGraph() {
        return {
          nodes: [
            { id: 'n-trigger', kind: 'trigger', title: '触发条件', body: '', x: 28, y: 52 },
            { id: 'n-step-1', kind: 'step', title: '步骤 1', body: '', x: 268, y: 52 },
            { id: 'n-verify', kind: 'verify', title: '独立验证', body: '', x: 508, y: 52 },
            {
              id: 'n-fail',
              kind: 'fail',
              title: '失败处理',
              body: '验证不通过时进入「待你处理」向用户汇报',
              x: 508,
              y: 196,
            },
          ],
          edges: [
            { id: 'e-1', from: 'n-trigger', to: 'n-step-1', label: '' },
            { id: 'e-2', from: 'n-step-1', to: 'n-verify', label: '' },
            { id: 'e-3', from: 'n-verify', to: 'n-fail', label: '不通过' },
          ],
        }
      }

      function clientBuildDefaultSopGraph(sop) {
        const src = sop && typeof sop === 'object' ? sop : {}
        const whenText = String(src.when || '').trim()
        const stepsText = String(src.steps || '').trim()
        const verifyText = String(src.verify || '').trim()
        const failPolicy = src.onVerifyFail || 'needs-user'

        const nodes = []
        const edges = []
        let x = 28
        const mainY = 52
        const dx = 240

        nodes.push({ id: 'n-trigger', kind: 'trigger', title: '触发条件', body: whenText, x, y: mainY })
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
          const merged =
            rawLines.length <= maxStepNodes
              ? rawLines
              : rawLines.slice(0, maxStepNodes - 1).concat([rawLines.slice(maxStepNodes - 1).join('\n')])
          merged.forEach((line, idx) => {
            const m = /^([^：:\n]{2,20})[：:]\s*([\s\S]+)$/.exec(line)
            if (m) stepItems.push({ title: m[1].trim(), body: m[2].trim() })
            else if (line.length <= 20 && !line.includes('\n')) stepItems.push({ title: line, body: '' })
            else stepItems.push({ title: '步骤 ' + String(idx + 1), body: line })
          })
        }

        let prevId = 'n-trigger'
        stepItems.forEach((item, idx) => {
          const id = 'n-step-' + String(idx + 1)
          nodes.push({ id, kind: 'step', title: item.title, body: item.body, x, y: mainY })
          edges.push({ id: 'e-' + String(edges.length + 1), from: prevId, to: id, label: '' })
          prevId = id
          x += dx
        })

        if (verifyText !== '') {
          nodes.push({ id: 'n-verify', kind: 'verify', title: '独立验证', body: verifyText, x, y: mainY })
          edges.push({ id: 'e-' + String(edges.length + 1), from: prevId, to: 'n-verify', label: '' })
          const failDesc =
            failPolicy === 'retry-once'
              ? '自动返工重验 1 次，仍不通过则进「待你处理」'
              : failPolicy === 'record-error'
                ? '记录异常原因后结束，不打扰用户'
                : '验证不通过时进入「待你处理」向用户汇报'
          nodes.push({ id: 'n-fail', kind: 'fail', title: '失败处理', body: failDesc, x, y: mainY + 144 })
          edges.push({ id: 'e-' + String(edges.length + 1), from: 'n-verify', to: 'n-fail', label: '不通过' })
        }

        return { nodes, edges }
      }

      function sopGraphDisplayOrder(graph) {
        if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) return []
        const byId = new Map(graph.nodes.map((n) => [n.id, n]))
        const indeg = new Map(graph.nodes.map((n) => [n.id, 0]))
        const outgoing = new Map(graph.nodes.map((n) => [n.id, []]))
        for (const edge of Array.isArray(graph.edges) ? graph.edges : []) {
          if (!byId.has(edge.from) || !byId.has(edge.to) || edge.from === edge.to) continue
          outgoing.get(edge.from).push(edge)
          indeg.set(edge.to, (indeg.get(edge.to) || 0) + 1)
        }
        const cmpNode = (a, b) => a.x - b.x || a.y - b.y || String(a.id).localeCompare(String(b.id))
        const ready = graph.nodes.filter((n) => indeg.get(n.id) === 0).sort(cmpNode)
        const ordered = []
        const visited = new Set()
        while (ready.length > 0) {
          const cur = ready.shift()
          if (!cur || visited.has(cur.id)) continue
          visited.add(cur.id)
          ordered.push(cur)
          for (const edge of outgoing.get(cur.id) || []) {
            const nextDeg = (indeg.get(edge.to) || 0) - 1
            indeg.set(edge.to, nextDeg)
            if (nextDeg === 0 && !visited.has(edge.to)) ready.push(byId.get(edge.to))
          }
          ready.sort(cmpNode)
        }
        for (const n of graph.nodes.filter((item) => !visited.has(item.id)).sort(cmpNode)) ordered.push(n)
        return ordered
      }

      function clientCompileSopGraph(graph) {
        const ordered = sopGraphDisplayOrder(graph)
        if (ordered.length === 0) return { when: '', steps: '', verify: '' }
        const byId = new Map(ordered.map((n) => [n.id, n]))
        const outgoing = new Map(ordered.map((n) => [n.id, []]))
        for (const edge of Array.isArray(graph.edges) ? graph.edges : []) {
          if (byId.has(edge.from) && byId.has(edge.to) && edge.from !== edge.to) outgoing.get(edge.from).push(edge)
        }
        const formatText = (node, genericRe) => {
          const title = String(node.title || '').trim()
          const body = String(node.body || '').trim()
          const isGeneric = genericRe.test(title)
          if (isGeneric && body !== '') return body
          if (title !== '' && body !== '') return title + '：' + body
          return body || (isGeneric ? '' : title)
        }
        const branchSuffix = (node) => {
          const outs = (outgoing.get(node.id) || []).filter((e) => String(e.label || '').trim() !== '')
          if (outs.length === 0) return ''
          return (
            '（分支：' +
            outs
              .map((e) => {
                const target = byId.get(e.to)
                return String(e.label).trim() + ' → ' + (target ? target.title : e.to)
              })
              .join('；') +
            '）'
          )
        }
        const triggers = []
        const steps = []
        const verifies = []
        const fails = []
        for (const node of ordered) {
          if (node.kind === 'trigger') {
            const txt = formatText(node, /^(?:触发条件|Trigger)$/i)
            if (txt) triggers.push(txt)
          } else if (node.kind === 'step') {
            const txt = (formatText(node, /^(?:步骤\s*\d+|执行步骤|Step\s*\d*)$/i) || node.title) + branchSuffix(node)
            if (txt.trim()) steps.push(txt)
          } else if (node.kind === 'verify') {
            const txt = (formatText(node, /^(?:独立验证|Verify)$/i) || node.title) + branchSuffix(node)
            if (txt.trim()) verifies.push(txt)
          } else if (node.kind === 'fail') {
            const txt = (formatText(node, /^(?:失败处理|On Fail)$/i) || '') + branchSuffix(node)
            if (txt.trim()) fails.push(txt)
          }
        }
        return {
          when: triggers.join('；'),
          steps: steps.map((line, idx) => String(idx + 1) + '. ' + line).join('\n'),
          verify: verifies.concat(fails.map((line) => '失败处理：' + line)).join('\n'),
        }
      }

      function clientAutoLayoutSopGraph(graph) {
        const cloned = cloneSopGraph(graph)
        if (!cloned) return buildStarterSopGraph()
        const ordered = sopGraphDisplayOrder(cloned)
        const byId = new Map(cloned.nodes.map((n) => [n.id, n]))
        const incoming = new Map(cloned.nodes.map((n) => [n.id, []]))
        for (const edge of cloned.edges) {
          if (byId.has(edge.from) && byId.has(edge.to) && edge.from !== edge.to) incoming.get(edge.to).push(edge)
        }
        const layerOf = new Map()
        for (const node of ordered) {
          const ins = incoming.get(node.id) || []
          if (node.kind === 'fail' && ins.length > 0) {
            const srcLayer = layerOf.get(ins[0].from)
            if (srcLayer !== undefined) {
              layerOf.set(node.id, srcLayer)
              continue
            }
          }
          let maxPrev = -1
          for (const e of ins) {
            const l = layerOf.get(e.from)
            if (l !== undefined && l > maxPrev) maxPrev = l
          }
          layerOf.set(node.id, maxPrev + 1)
        }
        const cols = new Map()
        for (const node of ordered) {
          const col = layerOf.get(node.id) || 0
          if (!cols.has(col)) cols.set(col, [])
          cols.get(col).push(node)
        }
        const nextNodes = []
        for (const [col, list] of cols.entries()) {
          list.sort((a, b) => (a.kind === 'fail' ? 1 : 0) - (b.kind === 'fail' ? 1 : 0))
          list.forEach((node, rowIdx) => {
            nextNodes.push(
              Object.assign({}, node, {
                x: 28 + col * 240,
                y: 48 + rowIdx * 144,
              }),
            )
          })
        }
        return { nodes: nextNodes, edges: cloned.edges }
      }

      function sopEdgeTone(label) {
        const clean = String(label || '').trim()
        if (clean === '通过' || clean.toLowerCase() === 'pass') return 'pass'
        if (clean === '不通过' || clean.toLowerCase() === 'fail') return 'fail'
        return 'default'
      }

      function sopBezierGeometry(x1, y1, x2, y2) {
        let cx1
        let cy1
        let cx2
        let cy2
        if (x2 >= x1 + 28) {
          const dx = Math.max(46, Math.min(160, (x2 - x1) * 0.5))
          cx1 = x1 + dx
          cy1 = y1
          cx2 = x2 - dx
          cy2 = y2
        } else {
          // 纵向分支（如验证→正下方失败处理）或回流环路：平滑向右/下外拱，避免折线重叠。
          const dy = y2 - y1
          const swing = Math.max(56, Math.min(130, Math.abs(x1 - x2) * 0.45 + 64))
          cx1 = x1 + swing
          cy1 = y1 + (dy >= 0 ? 44 : -44)
          cx2 = x2 - swing
          cy2 = y2 + (dy >= 0 ? -44 : 44)
        }
        const d = 'M ' + x1 + ' ' + y1 + ' C ' + cx1 + ' ' + cy1 + ', ' + cx2 + ' ' + cy2 + ', ' + x2 + ' ' + y2
        const mx = Math.round(0.125 * x1 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * x2)
        const my = Math.round(0.125 * y1 + 0.375 * cy1 + 0.375 * cy2 + 0.125 * y2)
        return { d, mx, my }
      }

      function createSopFlowHandlers(opts) {
        const {
          getDraft,
          setSopDraft,
          setSopEditorMode,
          setSopSelectedNodeId,
          setSopConnectFrom,
          setSopConnectCursor,
          sopDragRef,
          getSelectedNodeId,
          getConnectFrom,
          t,
          setUploadingCount,
          setNotice,
        } = opts

        const ensureGraph = (draft) =>
          draft && draft.graph && Array.isArray(draft.graph.nodes) && draft.graph.nodes.length > 0
            ? draft.graph
            : clientBuildDefaultSopGraph(draft || {})

        const switchSopEditorMode = (nextMode) => {
          const mode = nextMode === 'form' ? 'form' : 'flow'
          setSopConnectFrom('')
          setSopConnectCursor(null)
          if (sopDragRef && sopDragRef.current) sopDragRef.current = null
          setSopDraft((prev) => {
            if (!prev) return prev
            if (mode === 'form') {
              const g = ensureGraph(prev)
              const compiled = clientCompileSopGraph(g)
              return Object.assign({}, prev, compiled, { graph: g })
            }
            const nextGraph = clientBuildDefaultSopGraph(prev)
            if (nextGraph.nodes[0]) setSopSelectedNodeId(nextGraph.nodes[0].id)
            return Object.assign({}, prev, { graph: nextGraph })
          })
          setSopEditorMode(mode)
        }

        const selectSopNode = (nodeId) => {
          setSopSelectedNodeId(String(nodeId || ''))
        }

        const addSopNode = (kind) => {
          const safeKind = SOP_FLOW_KINDS.includes(kind) ? kind : 'step'
          let createdId = ''
          setSopDraft((prev) => {
            if (!prev) return prev
            const cur = cloneSopGraph(ensureGraph(prev))
            if (cur.nodes.length >= 30) return prev
            const used = new Set(cur.nodes.map((n) => n.id))
            let seq = cur.nodes.length + 1
            while (used.has('n-' + safeKind + '-' + seq)) seq += 1
            createdId = 'n-' + safeKind + '-' + seq
            const stepCount = cur.nodes.filter((n) => n.kind === 'step').length
            const defaultTitle =
              safeKind === 'step'
                ? '步骤 ' + String(stepCount + 1)
                : safeKind === 'trigger'
                  ? '触发条件'
                  : safeKind === 'verify'
                    ? '独立验证'
                    : '失败处理'
            const selId = typeof getSelectedNodeId === 'function' ? getSelectedNodeId() : ''
            const anchor = cur.nodes.find((n) => n.id === selId) || cur.nodes[cur.nodes.length - 1]
            const nx = anchor ? (safeKind === 'fail' ? anchor.x : anchor.x + 240) : 28
            const ny = anchor ? (safeKind === 'fail' ? anchor.y + 144 : anchor.y) : 52
            cur.nodes.push({ id: createdId, kind: safeKind, title: defaultTitle, body: '', x: nx, y: ny })
            if (anchor) {
              const edgeId = 'e-' + String(Date.now()) + '-' + String(cur.edges.length + 1)
              cur.edges.push({
                id: edgeId,
                from: anchor.id,
                to: createdId,
                label: safeKind === 'fail' ? '不通过' : '',
              })
            }
            const compiled = clientCompileSopGraph(cur)
            return Object.assign({}, prev, compiled, { graph: cur })
          })
          if (createdId) setSopSelectedNodeId(createdId)
        }

        const updateSopNode = (nodeId, patch) => {
          setSopDraft((prev) => {
            if (!prev) return prev
            const cur = cloneSopGraph(ensureGraph(prev))
            let changed = false
            cur.nodes = cur.nodes.map((n) => {
              if (n.id !== nodeId) return n
              changed = true
              return Object.assign({}, n, patch)
            })
            if (!changed) return prev
            const compiled = clientCompileSopGraph(cur)
            return Object.assign({}, prev, compiled, { graph: cur })
          })
        }

        const deleteSopNode = (nodeId) => {
          let nextSel = ''
          setSopDraft((prev) => {
            if (!prev) return prev
            const cur = cloneSopGraph(ensureGraph(prev))
            if (cur.nodes.length <= 1) return prev
            cur.nodes = cur.nodes.filter((n) => n.id !== nodeId)
            cur.edges = cur.edges.filter((e) => e.from !== nodeId && e.to !== nodeId)
            nextSel = cur.nodes[0] ? cur.nodes[0].id : ''
            const compiled = clientCompileSopGraph(cur)
            return Object.assign({}, prev, compiled, { graph: cur })
          })
          setSopConnectFrom((prev) => (prev === nodeId ? '' : prev))
          setSopSelectedNodeId((prev) => (prev === nodeId ? nextSel : prev))
        }

        const startDragSopNode = (nodeId, event) => {
          if (!event || (event.button !== undefined && event.button !== 0)) return
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
          const fromId = typeof getConnectFrom === 'function' ? getConnectFrom() : ''
          if (fromId && fromId !== nodeId) {
            finishConnectSopNode(nodeId)
            return
          }
          setSopSelectedNodeId(nodeId)
          const draft = typeof getDraft === 'function' ? getDraft() : null
          const graph = draft && draft.graph ? draft.graph : null
          const node = graph && Array.isArray(graph.nodes) ? graph.nodes.find((n) => n.id === nodeId) : null
          if (!node || !sopDragRef) return
          sopDragRef.current = {
            nodeId,
            startClientX: Number(event.clientX) || 0,
            startClientY: Number(event.clientY) || 0,
            origX: node.x,
            origY: node.y,
          }
        }

        const startConnectSopNode = (nodeId, event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          if (event && typeof event.preventDefault === 'function') event.preventDefault()
          const curFrom = typeof getConnectFrom === 'function' ? getConnectFrom() : ''
          if (curFrom === nodeId) {
            setSopConnectFrom('')
            setSopConnectCursor(null)
            return
          }
          setSopSelectedNodeId(nodeId)
          setSopConnectFrom(nodeId)
          setSopConnectCursor(null)
        }

        const finishConnectSopNode = (targetId, event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          const fromId = typeof getConnectFrom === 'function' ? getConnectFrom() : ''
          if (!fromId || fromId === targetId) {
            setSopConnectFrom('')
            setSopConnectCursor(null)
            return
          }
          setSopDraft((prev) => {
            if (!prev) return prev
            const cur = cloneSopGraph(ensureGraph(prev))
            const exists = cur.edges.some((e) => e.from === fromId && e.to === targetId)
            if (exists || cur.edges.length >= 60) return prev
            const targetNode = cur.nodes.find((n) => n.id === targetId)
            cur.edges.push({
              id: 'e-' + String(Date.now()) + '-' + String(cur.edges.length + 1),
              from: fromId,
              to: targetId,
              label: targetNode && targetNode.kind === 'fail' ? '不通过' : '',
            })
            const compiled = clientCompileSopGraph(cur)
            return Object.assign({}, prev, compiled, { graph: cur })
          })
          setSopConnectFrom('')
          setSopConnectCursor(null)
        }

        const cancelConnectSop = () => {
          setSopConnectFrom('')
          setSopConnectCursor(null)
        }

        const moveSopCanvasCursor = (event) => {
          const fromId = typeof getConnectFrom === 'function' ? getConnectFrom() : ''
          if (!fromId || !event || !event.currentTarget || typeof event.currentTarget.getBoundingClientRect !== 'function') return
          const rect = event.currentTarget.getBoundingClientRect()
          setSopConnectCursor({
            x: Math.max(0, Math.round(event.clientX - rect.left + (event.currentTarget.scrollLeft || 0))),
            y: Math.max(0, Math.round(event.clientY - rect.top + (event.currentTarget.scrollTop || 0))),
          })
        }

        const cycleSopEdgeLabel = (edgeId, event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          setSopDraft((prev) => {
            if (!prev) return prev
            const cur = cloneSopGraph(ensureGraph(prev))
            cur.edges = cur.edges.map((e) => {
              if (e.id !== edgeId) return e
              const idx = SOP_EDGE_LABEL_CYCLE.indexOf(e.label || '')
              const nextLabel = SOP_EDGE_LABEL_CYCLE[(idx + 1) % SOP_EDGE_LABEL_CYCLE.length]
              return Object.assign({}, e, { label: nextLabel })
            })
            const compiled = clientCompileSopGraph(cur)
            return Object.assign({}, prev, compiled, { graph: cur })
          })
        }

        const deleteSopEdge = (edgeId, event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          setSopDraft((prev) => {
            if (!prev) return prev
            const cur = cloneSopGraph(ensureGraph(prev))
            cur.edges = cur.edges.filter((e) => e.id !== edgeId)
            const compiled = clientCompileSopGraph(cur)
            return Object.assign({}, prev, compiled, { graph: cur })
          })
        }

        const autoLayoutSopGraph = () => {
          setSopDraft((prev) => {
            if (!prev) return prev
            const laidOut = clientAutoLayoutSopGraph(ensureGraph(prev))
            const compiled = clientCompileSopGraph(laidOut)
            return Object.assign({}, prev, compiled, { graph: laidOut })
          })
        }

        const onSopNodeBodyPaste = (event) => {
          const targetId = typeof getSelectedNodeId === 'function' ? getSelectedNodeId() : ''
          if (!targetId) return undefined
          return handleNotePaste(event, {
            t,
            setNote: (updater) =>
              setSopDraft((prev) => {
                if (!prev) return prev
                const cur = cloneSopGraph(ensureGraph(prev))
                cur.nodes = cur.nodes.map((n) => {
                  if (n.id !== targetId) return n
                  const nextBody = typeof updater === 'function' ? updater(n.body || '') : updater
                  return Object.assign({}, n, { body: nextBody })
                })
                const compiled = clientCompileSopGraph(cur)
                return Object.assign({}, prev, compiled, { graph: cur })
              }),
            setPending: () => {},
            beginUpload: () => setUploadingCount((n) => n + 1),
            endUpload: () => setUploadingCount((n) => Math.max(0, n - 1)),
            setNotice,
          })
        }

        return {
          switchSopEditorMode,
          selectSopNode,
          addSopNode,
          updateSopNode,
          deleteSopNode,
          startDragSopNode,
          startConnectSopNode,
          finishConnectSopNode,
          cancelConnectSop,
          moveSopCanvasCursor,
          cycleSopEdgeLabel,
          deleteSopEdge,
          autoLayoutSopGraph,
          onSopNodeBodyPaste,
        }
      }

      /**
       * 生成一块看板共用的子组件（Banner / 四列 + 卡片 + 编辑态）。
       * 左侧平台看板与右栏「本工作区看板」只在数据与动作上不同，列头与卡片完全复用。
       */
      function createBoardPieces(bind) {
        // bind 是**稳定的可变对象**：看板每次渲染只改它的字段，组件在每次渲染时读当前值。
        // 组件身份因此保持不变，2s 轮询刷新不会卸载重建它们（否则详情浮层会闪、滚动位置/编辑态会丢）。

        /**
         * 老版本 Host 派发的进行中任务没记 dispatchedSessionId，用 snapshot.poll 的最近派发兜底
         * （仅当同时只有一条 doing 任务时，避免张冠李戴）。兜底会话是「派发到哪个会话」，即组长会话。
         */
        function pollFallbackSessionOf(task) {
          if (!task) return ''
          const fallback = typeof bind.fallbackDispatchSessionId === 'string' ? bind.fallbackDispatchSessionId : ''
          if (fallback === '') return ''
          if (task.status !== 'doing') return ''
          const lastDispatchTaskId = typeof bind.lastDispatchTaskId === 'string' ? bind.lastDispatchTaskId : ''
          if (lastDispatchTaskId === '' || lastDispatchTaskId === task.id) return fallback
          return ''
        }

        /** 组长会话：`dispatchedSessionId`，其次老 Host 的 poll 兜底。 */
        function leadSessionOf(task) {
          if (!task) return ''
          const dispatched = typeof task.dispatchedSessionId === 'string' ? task.dispatchedSessionId : ''
          return dispatched !== '' ? dispatched : pollFallbackSessionOf(task)
        }

        /**
         * 任务关联的会话（卡片「对话」按钮的跳转目标），优先级（v0.2.9）：
         * **宿主记的执行会话** `workerSessionId` → worker 子会话（旧 Host：从 `assignee` 提取，
         * 用收紧后的正则，subagent 名字不再算会话）→ 组长会话（dispatchedSessionId）
         * → 发起对话（sessionId）→ 老 Host 的 poll 兜底（doing）。
         *
         * 返回**去重后的候选链**（v0.2.4）：worker 子会话是子 Agent 会话，客户端未必解析得到
         * （侧栏隐藏、依赖父会话 catalog），打不开时不能连累整次点击——调用方按顺序试到第一个能打开的。
         */
        function sessionCandidatesOf(task) {
          if (!task) return []
          const out = []
          const push = (value) => {
            if (typeof value === 'string' && value !== '' && out.indexOf(value) < 0) out.push(value)
          }
          push(workerSessionIdOf(task))
          push(workerSessionOf(task))
          push(task.dispatchedSessionId)
          push(task.sessionId)
          push(pollFallbackSessionOf(task))
          return out
        }

        /** 卡片「对话」按钮显示的目标（候选链首个）；没有关联会话返回空串（不渲染按钮）。 */
        function sessionOf(task) {
          const candidates = sessionCandidatesOf(task)
          return candidates.length > 0 ? candidates[0] : ''
        }

        /* ── 子组件 ───────────────────────────────────────────── */

        function Banner(props) {
          if (!props.item || !props.item.text) return null
          const card = h(
            'div',
            {
              className: props.toast ? 'tb-banner tb-toast' : 'tb-banner',
              'data-tone': props.item.tone || 'warn',
              role: props.item.tone === 'error' ? 'alert' : 'status',
            },
            h('span', null, props.item.text),
            props.onClose
              ? h('button', { type: 'button', className: 'tb-banner-close', onClick: props.onClose, 'aria-label': 'close' }, '\u00d7')
              : null,
          )
          if (props.toast) return h('div', { className: 'tb-toast-wrap', 'aria-live': 'polite' }, card)
          return card
        }

        /**
         * 平台看板卡片上的一行工作区标签（v0.2.4）：纯展示，不调 hooks。
         * 文本由调用方算好（`taskWorkspaceLabel`）；`title` 兜完整工作区路径（过长时单行省略），
         * `data-empty` 让「没有 cwd」的占位（—）弱化一点。右栏看板不传 label → 整块不渲染。
         */
        function WorkspaceTag(props) {
          const label = props && typeof props.label === 'string' ? props.label : ''
          if (label === '') return null
          return h(
            'div',
            {
              className: 'tb-card-workspace',
              'data-empty': props.empty === true ? 'true' : 'false',
              title: typeof props.path === 'string' && props.path !== '' ? props.path : undefined,
            },
            label,
          )
        }

        function Col(props) {
          const t = bind.t
          const busy = bind.busy
          const actions = bind.actions
          const status = props.status
          const list = props.tasks
          const compact = props.compact === true
          // 只有平台看板传 workspaceLabel（(task) => 展示名）；右栏看板不传 → 卡片不带工作区标签。
          const workspaceLabelOf = typeof props.workspaceLabel === 'function' ? props.workspaceLabel : null
          return h(
            'section',
            {
              className: 'tb-col',
              'data-status': status,
              'data-compact': compact ? 'true' : 'false',
              'aria-label': t('column.' + status),
            },
            h(
              'header',
              { className: 'tb-colhead', style: { '--tb-accent': STATUS_ACCENT[status] } },
              h('span', { className: 'tb-coldot', 'aria-hidden': 'true' }),
              h('span', { className: 'tb-colname' }, t('column.' + status)),
              h('span', { className: 'tb-colcount' }, String(list.length)),
              h(
                'div',
                { className: 'tb-colhead-actions' },
                status === 'todo' && list.length > 0
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'tb-btn tb-btn-sm tb-btn-ghost',
                        disabled: busy !== '',
                        onClick: () => {
                          const todos = list.filter((task) => task && task.status === 'todo')
                          if (todos.length === 0) return
                          if (typeof actions.dispatchAll === 'function') {
                            actions.dispatchAll(todos)
                          } else {
                            actions.dispatchNow(todos[0])
                          }
                        },
                      },
                      t('column.dispatchAll'),
                    )
                  : null,
                status === 'done' && list.length > 0
                  ? h(
                      'button',
                      { type: 'button', className: 'tb-btn tb-btn-sm tb-btn-ghost', disabled: busy !== '', onClick: actions.archiveDone },
                      t('column.archiveAll'),
                    )
                  : null,
              ),
            ),
            list.length === 0
              ? h('div', { className: 'tb-empty' }, t('column.empty.' + status))
              : h(
                  'div',
                  { className: 'tb-cards' },
                  list.map((task) =>
                    h(Card, {
                      key: task.id,
                      task,
                      workspaceLabel: workspaceLabelOf ? workspaceLabelOf(task) : '',
                    }),
                  ),
                ),
          )
        }

        /**
         * 平台看板的「待处理」派生列（v0.2.2 第五列「待你处理」，v0.5.3 扩成两类卡）：
         * 放在「待开始」之前，仅非空时由调用方渲染（空时整列消失，看板回四列）。
         *  - 提问卡（needsUser）：标题 + 问题两行 + 「处理」按钮，点标题 / 按钮都打开详情回答区；
         *  - 阻塞卡（doing + lastError）：完整 Card（原有操作按钮不丢）+ 警示色左缘 + 首行异常摘要，
         *    点标题 / 「详情」打开详情浮层（完整文本在「最近异常」行）。
         * 提问在前、阻塞在后（由 attentionTasks 排好）。第五列也是全局视角，卡片照常带工作区标签。
         */
        function NeedsColumn(props) {
          const t = bind.t
          const items = Array.isArray(props && props.items)
            ? props.items
            : (props && Array.isArray(props.tasks) ? props.tasks : []).map((task) => ({ task, kind: 'question' }))
          const actions = bind.actions
          const workspaceLabelOf = props && typeof props.workspaceLabel === 'function' ? props.workspaceLabel : null
          const labelOf = (task) => (workspaceLabelOf ? workspaceLabelOf(task) : '')
          return h(
            'section',
            {
              className: 'tb-col tb-needs-col',
              'data-status': 'needsUser',
              'data-compact': props && props.compact === true ? 'true' : 'false',
              'data-attention': items.length > 0 ? 'true' : 'false',
              'aria-label': t('column.attention'),
            },
            h(
              'header',
              { className: 'tb-colhead', style: { '--tb-accent': STATUS_ACCENT.needsUser } },
              h('span', { className: 'tb-coldot', 'aria-hidden': 'true' }),
              h('span', { className: 'tb-colname' }, t('column.attention')),
              h('span', { className: 'tb-colcount' }, String(items.length)),
            ),
            h(
              'div',
              { className: 'tb-cards' },
              items.map((item) =>
                item.kind === 'blocked'
                  ? h(Card, {
                      key: 'blocked:' + item.task.id,
                      task: item.task,
                      workspaceLabel: labelOf(item.task),
                      attention: 'blocked',
                    })
                  : h(
                      'article',
                      {
                        key: 'question:' + item.task.id,
                        className: 'tb-card tb-card-fixed tb-needs-card',
                        'data-attention': 'question',
                        style: { '--tb-accent': STATUS_ACCENT.needsUser },
                      },
                      h(
                        'div',
                        {
                          className: 'tb-card-title tb-card-titlebtn',
                          role: 'button',
                          tabIndex: 0,
                          title: item.task.title,
                          onClick: () => actions.openDetail(item.task),
                          onKeyDown: (event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              actions.openDetail(item.task)
                            }
                          },
                        },
                        item.task.title,
                      ),
                      h('div', { className: 'tb-needs-card-q', title: item.task.question || '' }, item.task.question || ''),
                      h(WorkspaceTag, {
                        label: labelOf(item.task),
                        empty: !(typeof item.task.cwd === 'string' && item.task.cwd !== ''),
                        path: typeof item.task.cwd === 'string' ? item.task.cwd : '',
                      }),
                      h(
                        'div',
                        { className: 'tb-card-actions' },
                        h(
                          'button',
                          { type: 'button', className: 'tb-btn tb-btn-sm tb-btn-primary', onClick: () => actions.openDetail(item.task) },
                          t('needsUser.open'),
                        ),
                      ),
                    ),
              ),
            ),
          )
        }

        function Card(props) {
          const t = bind.t
          const busy = bind.busy
          const editing = bind.editing
          const actions = bind.actions
          const task = props.task
          const status = task.status
          // 工作区标签（v0.2.4）：只有平台看板的 Col 传值；右栏看板传空串 → 不渲染。
          const workspaceLabel = typeof props.workspaceLabel === 'string' ? props.workspaceLabel : ''
          // v0.5.3：阻塞卡（doing + lastError）在「待处理」列里多一行警示条 + 首行异常摘要；
          // 普通四列里的卡片完全不变（异常全文只在详情浮层「最近异常」行）。
          const attention = props && props.attention === 'blocked'
          const hasCwd = typeof task.cwd === 'string' && task.cwd !== ''
          const isEditing = editing !== null && editing.id === task.id
          const busyKey = 'update:' + task.id
          // v0.5.7：worker 会话正在跑 → 标题前挂转圈动画（纯视觉，不改状态机 / RPC）。
          const workerRunning = isWorkerRunning(task, bind.runningSessions)
          // 行内二次确认：不用 window.confirm（浏览器可能已勾选「阻止此页面的其它对话框」，那样确认永远为 false，
          // 表现就是「点了删除没反应」）。状态放在看板组件里，Card 保持纯展示。
          const confirmingDelete = typeof actions.isConfirmingDelete === 'function' && actions.isConfirmingDelete(task.id)

          if (isEditing) {
            return h(
              'article',
              { className: 'tb-card', style: { '--tb-accent': STATUS_ACCENT[status] } },
              h(
                'div',
                { className: 'tb-edit' },
                h('input', {
                  className: 'tb-input',
                  value: editing.title,
                  'aria-label': t('card.edit'),
                  onChange: (event) => actions.setEditing(Object.assign({}, editing, { title: event.target.value })),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      actions.saveEdit()
                    } else if (event.key === 'Escape') {
                      actions.setEditing(null)
                    }
                  },
                }),
                h('textarea', {
                  className: 'tb-textarea',
                  value: editing.note,
                  placeholder: t('composer.note'),
                  onChange: (event) => actions.setEditing(Object.assign({}, editing, { note: event.target.value })),
                }),
                h('input', {
                  className: 'tb-input',
                  value: typeof editing.dependsOn === 'string' ? editing.dependsOn : '',
                  placeholder: t('composer.dependsOn'),
                  'aria-label': t('composer.dependsOn'),
                  onChange: (event) => actions.setEditing(Object.assign({}, editing, { dependsOn: event.target.value })),
                }),
                h(
                  'div',
                  { className: 'tb-edit-actions' },
                  h('button', { type: 'button', className: 'tb-btn tb-btn-sm', onClick: () => actions.setEditing(null) }, t('card.cancel')),
                  h('button', { type: 'button', className: 'tb-btn tb-btn-sm tb-btn-primary', disabled: busy !== '', onClick: () => actions.saveEdit() }, t('card.save')),
                ),
              ),
            )
          }

          const requestDelete = () => actions.requestDelete(task)

          // 注意：不能叫 actions —— 会遮蔽 bind.actions，按钮回调里的 actions.updateTask 全变成 undefined
          // （表现为「点归档/删除没反应」）。
          const cardActions = []
          if (status === 'todo') {
            cardActions.push(['start', () => actions.updateTask(task.id, { status: 'doing' }), true])
            cardActions.push(['dispatchNow', () => actions.dispatchNow(task), false])
            cardActions.push(['edit', () => actions.startEdit(task), false])
            cardActions.push([confirmingDelete ? 'deleteConfirmShort' : 'delete', requestDelete, false])
          } else if (status === 'doing') {
            cardActions.push(['complete', () => actions.updateTask(task.id, { status: 'done' }), true])
            cardActions.push(['reopen', () => actions.updateTask(task.id, { status: 'todo' }), false])
            cardActions.push(['edit', () => actions.startEdit(task), false])
          } else if (status === 'done') {
            cardActions.push(['archive', () => actions.updateTask(task.id, { status: 'archived' }), true])
            cardActions.push(['reopen', () => actions.updateTask(task.id, { status: 'doing' }), false])
            cardActions.push(['edit', () => actions.startEdit(task), false])
          } else {
            cardActions.push(['unarchive', () => actions.updateTask(task.id, { status: 'todo' }), true])
            cardActions.push([confirmingDelete ? 'deleteConfirmShort' : 'delete', requestDelete, false])
          }

          // 卡片只留标题 + 操作按钮：note / result / lastError / id / 时间 /
          // 执行者 / 组长这些背景信息都在详情浮层里看（点标题或「详情」）。
          // 唯一例外是全局平台看板多一行工作区标签（WorkspaceTag，由 props.workspaceLabel 控制）。
          // 少这一整段后卡片高度由内容决定（.tb-card-fixed 的标题固定 2 行高度 +
          // 标题/按钮之间只留 gap，不再用整卡 min-height + 操作行 margin-top:auto 撑空行）。

          cardActions.unshift(['detail', () => actions.openDetail(task), false])
          // 卡片「对话」的目标：宿主记的执行会话 workerSessionId 优先（v0.2.9），老 Host 回退 worker /
          // 组长 / 发起对话；title 用实际目标 id 便于辨认。assignee 里的 subagent 名字不再当会话 id。
          // 点击走 actions.openChat(task)：worker 打不开时自动回退组长 / 发起会话，全部失败 / 回退都出提示（不静默）。
          const cardSessionId = sessionOf(task)
          if (cardSessionId !== '') {
            const openChatAction = () => (typeof actions.openChat === 'function' ? actions.openChat(task) : actions.openSession(cardSessionId))
            cardActions.push(['openChat', openChatAction, false, cardSessionId])
          }
          // v0.7.0：若该 doing 任务的 Worker 正在 llm/retry 重试退避，展示橙色警示条提醒可去设置切模型解救。
          const retryMap = bind.retryingSessions && typeof bind.retryingSessions === 'object' ? bind.retryingSessions : null
          const workerSid = typeof task.workerSessionId === 'string' ? task.workerSessionId.trim() : ''
          const retryInfo = status === 'doing' && workerSid !== '' && retryMap ? retryMap[workerSid] || null : null
          // v0.10.0：进行中且正在跑或重试卡死的 Worker 卡片提供一键「停止」按钮。
          if (status === 'doing' && (workerRunning || retryInfo) && typeof actions.stopWorker === 'function') {
            cardActions.push(['stop', () => actions.stopWorker(task.id), false])
          }

          const durationInfo = taskDurationInfo(task, bind.clockMs, t)

          return h(
            'article',
            {
              className: 'tb-card tb-card-fixed',
              'data-subtask': typeof task.parentTaskId === 'string' && task.parentTaskId !== '' ? 'true' : undefined,
              // v0.5.2：异常可见化——lastError 非空时挂小红点（纯 CSS ::after，不改卡片布局）。
              'data-lasterror': typeof task.lastError === 'string' && task.lastError !== '' ? 'true' : undefined,
              // v0.5.3：阻塞卡在「待处理」列里带警示色左缘 + 异常摘要（data-attention=blocked）。
              'data-attention': attention ? 'blocked' : undefined,
              style: { '--tb-accent': STATUS_ACCENT[status] },
            },
            h(
              'div',
              {
                className: 'tb-card-title tb-card-titlebtn',
                role: 'button',
                tabIndex: 0,
                // 标题 2 行截断，title 属性兜住全文（鼠标悬停可看完整标题）
                title: task.title,
                onClick: () => actions.openDetail(task),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    actions.openDetail(task)
                  }
                },
              },
              // v0.5.8：执行中动画（六角星转圈；不活跃时完全不渲染，不占位）。
              workerRunning
                ? h(
                    'svg',
                    {
                      className: 'tb-card-spinner',
                      viewBox: '0 0 16 16',
                      role: 'status',
                      'aria-label': t('card.running'),
                      focusable: 'false',
                    },
                    h('path', {
                      d: 'M8 1.4 L9.4 5.58 L13.72 4.7 L10.8 8 L13.72 11.3 L9.4 10.42 L8 14.6 L6.6 10.42 L2.28 11.3 L5.2 8 L2.28 4.7 L6.6 5.58 Z',
                      fill: 'currentColor',
                    }),
                  )
                : null,
              task.title,
            ),
            // v0.5.3 阻塞卡：警示标签 + lastError 首行摘要（单行省略，title 兜全文，完整文本看详情「最近异常」）。
            attention
              ? h(
                  'div',
                  { className: 'tb-card-attn' },
                  h('span', { className: 'tb-card-attn-label' }, t('attention.blocked')),
                  h('span', { className: 'tb-card-attn-text', title: task.lastError || '' }, lastErrorSummary(task.lastError)),
                )
              : null,
            // v0.7.0：Worker 模型请求失败重试警示条（仅重试时渲染，不占正常卡片高度）。
            retryInfo
              ? h(
                  'div',
                  { className: 'tb-card-retry', title: t('card.retryingHint', { msg: retryInfo.message || '' }) },
                  h('span', { className: 'tb-card-retry-label' }, t('card.retrying', { n: retryInfo.retry || 1 })),
                  h('span', { className: 'tb-card-retry-text' }, retryInfo.message || ''),
                )
              : null,
            // v0.12.0：未合入隔离工作树提示条（仅非归档且 worktreePath 非空时渲染，正常卡片零占位）。
            status !== 'archived' && typeof task.worktreePath === 'string' && task.worktreePath !== ''
              ? (() => {
                  const isWtConflict = /冲突|conflict/i.test(String(task.lastError || ''))
                  const wtLabel = task.worktreeBranch || task.worktreePath
                  return h(
                    'div',
                    {
                      className: 'tb-card-wt',
                      'data-conflict': isWtConflict ? 'true' : 'false',
                      title: t('card.worktreeUnmergedHint', { branch: wtLabel }),
                      onClick: () => actions.openDetail(task),
                    },
                    h('span', { className: 'tb-card-wt-label' }, isWtConflict ? t('card.worktreeConflict') : t('card.worktreeUnmerged')),
                    h('span', { className: 'tb-card-wt-text' }, wtLabel),
                  )
                })()
              : null,
            // 工作区标签放在标题与操作行之间（副标题位）：不挤标题的 2 行高度，
            // 单行省略；cwd 为空时显示「—」占位。
            h(WorkspaceTag, { label: workspaceLabel, empty: !hasCwd, path: hasCwd ? task.cwd : '' }),
            h(
              'div',
              { className: 'tb-card-actions' },
              cardActions.map((entry) =>
                h(
                  'button',
                  {
                    key: entry[0],
                    type: 'button',
                    className:
                      'tb-btn tb-btn-sm' +
                      (entry[2] ? ' tb-btn-primary' : '') +
                      (entry[0] === 'delete' || entry[0] === 'stop' ? ' tb-btn-danger tb-btn-ghost' : ''),
                    // 可选第 4 项：按钮 title（「对话」按钮用实际跳转的会话 id）。
                    title: entry[3],
                    disabled: busy === busyKey || busy === 'dispatch:' + task.id || busy === 'delete:' + task.id,
                    onClick: entry[1],
                  },
                  t('card.' + entry[0]),
                ),
              ),
              durationInfo
                ? h(
                    'span',
                    {
                      className: 'tb-card-duration',
                      'data-running': durationInfo.running ? 'true' : 'false',
                      'data-blocked': durationInfo.blocked ? 'true' : undefined,
                      title: durationInfo.title,
                    },
                    durationInfo.running || durationInfo.blocked
                      ? h('span', { className: 'tb-card-duration-dot', 'aria-hidden': 'true' })
                      : null,
                    durationInfo.text,
                  )
                : null,
            ),
          )
        }


        /** 任务详情浮层：看板上一次看不全的字段（完整结论/备注/时间线/派给谁）都在这里。 */
        function Detail(props) {
          const t = bind.t
          const task = props.task
          if (!task) return null
          const richOptions = {
            attachment: (id) => (typeof bind.attachmentOf === 'function' ? bind.attachmentOf(id) : null),
            attachmentLoadingText: t('detail.imageLoading'),
            attachmentFailedText: t('detail.imageFailed'),
          }
          // v0.2.2「待你处理」：回答区读看板组件的草稿 / 错误 / 忙态（浮层不持有 state）。
          const needsOptions = task.needsUser === true && Array.isArray(task.questionOptions) ? task.questionOptions : []
          const answerDraft = typeof bind.answerDraft === 'string' ? bind.answerDraft : ''
          const answerError = typeof bind.answerError === 'string' ? bind.answerError : ''
          const answerBusyKey = 'answer:' + task.id
          const boardAllTasks = Array.isArray(bind.allTasks) ? bind.allTasks : []
          const parentTaskId = typeof task.parentTaskId === 'string' ? task.parentTaskId : ''
          const parentTask =
            parentTaskId !== '' ? boardAllTasks.find((item) => item && item.id === parentTaskId) || null : null
          const subtasks = boardAllTasks.filter((item) => item && item.parentTaskId === task.id)
          const subtasksDone = subtasks.filter(
            (item) => item.status === 'done' || item.status === 'archived',
          ).length
          const dependsList = Array.isArray(task.dependsOn) ? task.dependsOn : []
          const dependsItems = dependsList.map((depId) => {
            const found = boardAllTasks.find((item) => item && item.id === depId) || null
            return {
              id: depId,
              task: found,
              satisfied: !found || found.status === 'done' || found.status === 'archived',
            }
          })
          const dependsDone = dependsItems.filter((entry) => entry.satisfied).length
          // v0.10.0：读取该卡关联会话当前实际生效模型（workerSessionId 优先，回退 dispatchedSessionId）。
          const sessionModelsMap = bind.sessionModels && typeof bind.sessionModels === 'object' ? bind.sessionModels : {}
          const workerSidDetail = typeof task.workerSessionId === 'string' ? task.workerSessionId.trim() : ''
          const dispSidDetail = typeof task.dispatchedSessionId === 'string' ? task.dispatchedSessionId.trim() : ''
          const activeModelObj = (workerSidDetail && sessionModelsMap[workerSidDetail]) || (dispSidDetail && sessionModelsMap[dispSidDetail]) || null
          const activeModelLabel = activeModelObj
            ? activeModelObj.provider + ' / ' + activeModelObj.model + (activeModelObj.reasoningEffort ? ' (' + activeModelObj.reasoningEffort + ')' : '')
            : ''
          const runningSetDetail = bind.runningSessions instanceof Set ? bind.runningSessions : null
          const retryMapDetail = bind.retryingSessions && typeof bind.retryingSessions === 'object' ? bind.retryingSessions : null
          const detailCanStop =
            task.status === 'doing' &&
            workerSidDetail !== '' &&
            Boolean((runningSetDetail && runningSetDetail.has(workerSidDetail)) || (retryMapDetail && retryMapDetail[workerSidDetail]))
          const detailDuration = taskDurationInfo(task, bind.clockMs, t)
          const metaRows = [
            [t('detail.workspace'), task.cwd || '—'],
            ...(detailDuration ? [[t('detail.duration'), detailDuration.rawTime]] : []),
            ...(activeModelLabel !== '' ? [[t('detail.currentModel'), activeModelLabel]] : []),
            ...(typeof task.worktreePath === 'string' && task.worktreePath !== ''
              ? [[t('detail.worktree'), (task.worktreeBranch ? task.worktreeBranch + ' · ' : '') + task.worktreePath]]
              : []),
            // v0.5.2：基本信息里也给出「最近异常」（完整文本仍在下方「最近错误」区）。
            ...(typeof task.lastError === 'string' && task.lastError !== ''
              ? [[t('detail.lastError'), task.lastError]]
              : []),
            [t('detail.lead'), taskLeadLabel(task) || t('detail.noLead')],
            [t('detail.assignee'), task.assignee || t('detail.assigneeAuto')],
            [t('detail.source'), task.source === 'agent' ? t('detail.sourceAgent') : t('detail.sourceUser')],
            [t('detail.id'), task.id],
          ]
          const timeRows = [
            [t('detail.created'), fmtShortWhen(task.createdAt), fmtWhen(task.createdAt)],
            [t('detail.updated'), fmtShortWhen(task.updatedAt), fmtWhen(task.updatedAt)],
            [t('detail.started'), fmtShortWhen(task.startedAt), fmtWhen(task.startedAt)],
            [t('detail.finished'), fmtShortWhen(task.finishedAt), fmtWhen(task.finishedAt)],
            [t('detail.archived'), fmtShortWhen(task.archivedAt), fmtWhen(task.archivedAt)],
          ]
          const resultEmpty = task.status === 'done' && !task.result
          // 「关联对话」：发起（sessionId）/ 执行（宿主 workerSessionId，老 Host 回退 assignee）/
          // 组长（dispatchedSessionId / poll 兜底），各自可点；同一个会话只显示一次
          // （worker 可能等于发起会话，组长会话也可能等于发起会话）。
          const creatorSession = typeof task.sessionId === 'string' ? task.sessionId : ''
          const workerSession = taskWorkerSession(task)
          const leadSession = leadSessionOf(task)
          const detailSessions = []
          if (creatorSession !== '') {
            detailSessions.push({ key: 'creator', label: t('detail.creatorSession'), sessionId: creatorSession })
          }
          if (workerSession !== '' && workerSession !== creatorSession) {
            detailSessions.push({ key: 'worker', label: t('detail.runSession'), sessionId: workerSession })
          }
          if (leadSession !== '' && leadSession !== workerSession && leadSession !== creatorSession) {
            detailSessions.push({ key: 'lead', label: t('detail.leadSession'), sessionId: leadSession })
          }
          const quick =
            task.status === 'todo'
              ? ['doing', t('card.start')]
              : task.status === 'doing'
                ? ['done', t('card.complete')]
                : task.status === 'done'
                  ? ['archived', t('card.archive')]
                  : ['todo', t('card.unarchive')]
          return h(
            'div',
            {
              className: 'tb-detail-mask',
              role: 'dialog',
              'aria-modal': 'true',
              onClick: (event) => {
                if (event.target === event.currentTarget) props.onClose()
              },
            },
            h(
              'section',
              { className: 'tb-detail' },
              h(
                'header',
                { className: 'tb-detail-head' },
                h(
                  'div',
                  { className: 'tb-detail-headline' },
                  h(
                    'div',
                    { className: 'tb-detail-badges' },
                    h('span', { className: 'tb-statusbadge', 'data-status': task.status }, t('column.' + task.status)),
                    h('span', { className: 'tb-detail-chip' }, task.id),
                    parentTaskId !== ''
                      ? parentTask
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'tb-detail-chip tb-detail-parent',
                              title: parentTask.title || parentTaskId,
                              onClick: () => bind.actions.openDetail(parentTask),
                            },
                            t('detail.parentTask', { id: parentTaskId }),
                          )
                        : h('span', { className: 'tb-detail-chip' }, t('detail.parentTask', { id: parentTaskId }))
                      : null,
                    h(
                      'span',
                      { className: 'tb-detail-chip' },
                      task.source === 'agent' ? t('detail.sourceAgent') : t('detail.sourceUser'),
                    ),
                  ),
                  h('h2', { className: 'tb-detail-title' }, task.title),
                ),
                h(
                  'button',
                  { type: 'button', className: 'tb-detail-close', onClick: props.onClose, 'aria-label': t('detail.close') },
                  '\u00d7',
                ),
              ),
              // t-71：浮层内会话按钮失败时，提示条渲染在浮层内部——`.tb-detail-mask` 是 z-index:9000
              // 的全屏遮罩，看板顶部的 notice 横幅会被它盖住，用户看起来仍是「点了没反应」。
              props.notice && props.notice.text
                ? h('div', { className: 'tb-detail-banner' }, h(Banner, { item: props.notice, onClose: props.onDismissNotice }))
                : null,
              h(
                'div',
                { className: 'tb-detail-body' },
                // v0.2.2「待你处理」：问题 / 选项 / 自由输入 / 回复并继续 / 最近回答（§1.9）。
                // 草稿与错误状态放在看板组件里（经 bind 传入），浮层本身不调 hooks。
                task.needsUser
                  ? h(
                      'section',
                      { className: 'tb-detail-section tb-detail-needs' },
                      h('h3', { className: 'tb-detail-sub' }, t('needsUser.title')),
                      h('p', { className: 'tb-needs-question', 'aria-label': t('needsUser.question') }, task.question || ''),
                      needsOptions.length > 0
                        ? h(
                            'div',
                            { className: 'tb-needs-options' },
                            needsOptions.map((option) =>
                              h(
                                'button',
                                {
                                  key: option,
                                  type: 'button',
                                  className: 'tb-btn tb-btn-sm',
                                  disabled: bind.busy === answerBusyKey,
                                  onClick: () => bind.actions.setAnswerDraft(option),
                                },
                                option,
                              ),
                            ),
                          )
                        : null,
                      h('textarea', {
                        className: 'tb-textarea tb-answer',
                        placeholder: t('needsUser.answerPlaceholder', { max: 1000 }),
                        'aria-label': t('needsUser.answerPlaceholder', { max: 1000 }),
                        value: answerDraft,
                        onChange: (event) => bind.actions.setAnswerDraft(event.target.value),
                      }),
                      answerError ? h('p', { className: 'tb-needs-error', role: 'alert' }, answerError) : null,
                      h('p', { className: 'tb-needs-hint' }, t('needsUser.pickOption')),
                      h(
                        'div',
                        { className: 'tb-detail-needs-actions' },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'tb-btn tb-btn-sm tb-btn-primary',
                            disabled: bind.busy === answerBusyKey || answerDraft.trim() === '',
                            onClick: () => bind.actions.submitAnswer(task.id),
                          },
                          t('needsUser.submit'),
                        ),
                      ),
                    )
                  : null,
                // v0.2.2：回答留档不依赖当前是否 flagged——回答成功后 needsUser 已清，
                // 详情仍要能看到「最近回答」（组长 / 用户回看任务时的重要上下文）。
                task.lastAnswer
                  ? h(
                      'section',
                      { className: 'tb-detail-section tb-detail-answer' },
                      h('h3', { className: 'tb-detail-sub' }, t('needsUser.lastAnswer')),
                      h('p', { className: 'tb-detail-lastanswer' }, task.lastAnswer),
                    )
                  : null,
                h(
                  'section',
                  { className: 'tb-detail-section' },
                  h('h3', { className: 'tb-detail-sub' }, t('detail.result')),
                  h(
                    'div',
                    {
                      className:
                        'tb-detail-text tb-rich tb-detail-result' +
                        (resultEmpty ? ' tb-detail-muted' : '') +
                        (task.result ? ' tb-detail-result-filled' : ''),
                      'data-status': task.status,
                    },
                    task.result
                      ? renderRichText(task.result, richOptions)
                      : task.status === 'done'
                        ? t('detail.emptyResult')
                        : t('detail.emptyResultPending'),
                  ),
                ),
                h(
                  'section',
                  { className: 'tb-detail-section' },
                  h('h3', { className: 'tb-detail-sub' }, t('detail.note')),
                  h(
                    'div',
                    { className: 'tb-detail-text tb-rich' + (task.note ? '' : ' tb-detail-muted') },
                    task.note ? renderRichText(task.note, richOptions) : t('detail.emptyNote'),
                  ),
                ),
                dependsItems.length > 0
                  ? h(
                      'section',
                      { className: 'tb-detail-section tb-detail-depends' },
                      h(
                        'h3',
                        { className: 'tb-detail-sub' },
                        t('detail.dependsOn', { done: dependsDone, total: dependsItems.length }),
                      ),
                      h(
                        'div',
                        { className: 'tb-subtasks' },
                        dependsItems.map((entry) =>
                          entry.task
                            ? h(
                                'button',
                                {
                                  key: entry.id,
                                  type: 'button',
                                  className: 'tb-subtask-item',
                                  title: entry.task.title || entry.id,
                                  onClick: () => bind.actions.openDetail(entry.task),
                                },
                                h(
                                  'span',
                                  { className: 'tb-statusbadge', 'data-status': entry.task.status },
                                  t('column.' + entry.task.status),
                                ),
                                h('span', { className: 'tb-detail-chip' }, entry.id),
                                h('span', { className: 'tb-subtask-title' }, entry.task.title || ''),
                              )
                            : h(
                                'div',
                                { key: entry.id, className: 'tb-subtask-item' },
                                h('span', { className: 'tb-statusbadge', 'data-status': 'archived' }, t('detail.dependsPruned')),
                                h('span', { className: 'tb-detail-chip' }, entry.id),
                              ),
                        ),
                      ),
                    )
                  : null,
                subtasks.length > 0
                  ? h(
                      'section',
                      { className: 'tb-detail-section tb-detail-subtasks' },
                      h(
                        'h3',
                        { className: 'tb-detail-sub' },
                        t('detail.subtasks', { done: subtasksDone, total: subtasks.length }),
                      ),
                      h(
                        'div',
                        { className: 'tb-subtasks' },
                        subtasks.map((sub) =>
                          h(
                            'button',
                            {
                              key: sub.id,
                              type: 'button',
                              className: 'tb-subtask-item',
                              title: sub.title || sub.id,
                              onClick: () => bind.actions.openDetail(sub),
                            },
                            h('span', { className: 'tb-statusbadge', 'data-status': sub.status }, t('column.' + sub.status)),
                            h('span', { className: 'tb-detail-chip' }, sub.id),
                            h('span', { className: 'tb-subtask-title' }, sub.title || ''),
                          ),
                        ),
                      ),
                    )
                  : null,
                h(
                  'section',
                  { className: 'tb-detail-section' },
                  h('h3', { className: 'tb-detail-sub' }, t('detail.basicInfo')),
                  h(
                    'dl',
                    { className: 'tb-detail-grid' },
                    metaRows.map((row) =>
                      h('div', { key: row[0], className: 'tb-detail-row' }, h('dt', null, row[0]), h('dd', null, row[1])),
                    ),
                    h(
                      'div',
                      { className: 'tb-detail-row' },
                      h('dt', null, t('detail.sessions')),
                      h(
                        'dd',
                        null,
                        h(
                          'div',
                          { className: 'tb-detail-sessions' },
                          detailSessions.length === 0
                            ? h('span', { className: 'tb-detail-muted' }, t('detail.noSession'))
                            : detailSessions.map((entry) =>
                                h(
                                  'button',
                                  {
                                    key: entry.key,
                                    type: 'button',
                                    className: 'tb-btn tb-btn-sm',
                                    title: entry.sessionId,
                                    onClick: () => props.openSession(entry.sessionId),
                                  },
                                  entry.label + ' · ' + shortSession(entry.sessionId),
                                ),
                              ),
                        ),
                      ),
                    ),
                  ),
                ),
                h(
                  'section',
                  { className: 'tb-detail-section' },
                  h('h3', { className: 'tb-detail-sub' }, t('detail.timeline')),
                  h(
                    'div',
                    { className: 'tb-timeline' },
                    timeRows.map((row) =>
                      h(
                        'div',
                        { key: row[0], className: 'tb-timeline-item' },
                        h('span', { className: 'tb-timeline-label' }, row[0]),
                        h('span', { className: 'tb-timeline-value', title: row[2] || '' }, row[1]),
                      ),
                    ),
                  ),
                ),
                // v0.12.0：未合入隔离工作树一键「合入主工作区 / 丢弃工作树」操作条
                typeof task.worktreePath === 'string' &&
                task.worktreePath !== '' &&
                bind.actions &&
                typeof bind.actions.mergeWorktree === 'function'
                  ? h(
                      'section',
                      { className: 'tb-detail-wt-bar' },
                      h(
                        'div',
                        { className: 'tb-detail-wt-meta' },
                        h('span', { className: 'tb-detail-wt-title' }, t('detail.worktreeBanner')),
                        h(
                          'span',
                          { className: 'tb-detail-wt-path' },
                          (task.worktreeBranch ? task.worktreeBranch + ' · ' : '') + task.worktreePath,
                        ),
                      ),
                      h(
                        'div',
                        { className: 'tb-detail-wt-actions' },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'tb-btn tb-btn-sm tb-btn-primary',
                            disabled: bind.busy !== '',
                            onClick: () => bind.actions.mergeWorktree(task.id, false),
                          },
                          t('detail.mergeWorktree'),
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'tb-btn tb-btn-sm tb-btn-danger',
                            disabled: bind.busy !== '',
                            onClick: () => bind.actions.mergeWorktree(task.id, true),
                          },
                          t('detail.discardWorktree'),
                        ),
                      ),
                    )
                  : null,
                task.lastError
                  ? h(
                      'section',
                      { className: 'tb-detail-section' },
                      h('h3', { className: 'tb-detail-sub' }, t('detail.error')),
                      h('p', { className: 'tb-detail-text tb-detail-error' }, task.lastError),
                    )
                  : null,
              ),
              h(
                'footer',
                { className: 'tb-detail-actions' },
                h('button', { type: 'button', className: 'tb-btn tb-btn-sm', onClick: props.onClose }, t('detail.close')),
                detailCanStop && bind.actions && typeof bind.actions.stopWorker === 'function'
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'tb-btn tb-btn-sm tb-btn-danger',
                        disabled: bind.busy !== '',
                        onClick: () => bind.actions.stopWorker(task.id),
                      },
                      t('detail.stopWorker'),
                    )
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tb-btn tb-btn-sm tb-btn-primary',
                    onClick: () => props.onStatus(quick[0]),
                  },
                  quick[1],
                ),
              ),
            ),
          )
        }

        /**
         * 组长条（两块看板共用，v0.2.0）：主会话绑定状态 + 当前看板涉及的工作区组长。
         * 数据来自 snapshot.leads（运行时视图：组长启停 / 忙闲变化不 bump revision，所以每次渲染都读最新快照）；
         * 动作走 v0.2.0 RPC：bind-main-session / clear-main-session / ensure-workspace-lead。
         */
        /** 工作区组长状态条（v0.7.4：移除「主会话」控件，只保留工作区组长状态；右侧栏可 inline 嵌进标题行省出一整行）。 */
        function LeadBar(props) {
          const t = bind.t
          const busy = typeof bind.busy === 'string' ? bind.busy : ''
          const busyNow = busy !== ''
          const rows = Array.isArray(bind.leadRows) ? bind.leadRows : []
          if (rows.length === 0) return null
          const actions = bind.leadActions || {}
          const inline = !!(props && props.inline)
          const dot = (status) =>
            h('span', { key: 'dot', className: 'tb-lead-dot', 'data-status': status, 'aria-hidden': 'true' })
          const stateText = (status) =>
            h('span', { key: 'state', className: 'tb-lead-state' }, t('lead.status.' + status))

          const cells = []
          rows.forEach((row) => {
            const bits = [
              dot(row.status),
              h(
                'span',
                { key: 'label', className: 'tb-lead-label', title: row.cwd || row.sessionId || '' },
                t('lead.wsLabel', { label: row.label || t('lead.wsFallback') }),
              ),
              stateText(row.status),
            ]
            if (row.missing || row.status === 'archived') {
              bits.push(
                h(
                  'button',
                  {
                    key: 'create',
                    type: 'button',
                    className: 'tb-btn tb-btn-sm tb-btn-ghost tb-lead-btn',
                    disabled: busyNow || row.cwd === '',
                    title: row.cwd,
                    onClick: () => {
                      if (typeof actions.ensureLead === 'function') actions.ensureLead(row.cwd)
                    },
                  },
                  t('lead.create'),
                ),
              )
            } else {
              bits.push(
                h(
                  'button',
                  {
                    key: 'open',
                    type: 'button',
                    className: 'tb-btn tb-btn-sm tb-btn-ghost tb-lead-btn',
                    disabled: row.sessionId === '',
                    title: row.sessionId,
                    onClick: () => {
                      if (typeof actions.openSession === 'function') actions.openSession(row.sessionId)
                    },
                  },
                  t('lead.open'),
                ),
              )
            }
            cells.push(
              h('div', { key: 'ws:' + row.key, className: 'tb-lead tb-lead-ws', 'data-status': row.status }, bits),
            )
          })
          return h(
            'div',
            { className: inline ? 'tb-leads tb-leads-inline' : 'tb-leads', role: 'group', 'aria-label': t('lead.barLabel') },
            cells,
          )
        }

        /** 解析当前实时 MCP 端点地址与本机 stdio 桥接路径（优先用 Host 真实端口，兜底当前页面 origin）。 */
        function resolveClientMcpInfo(mcpSnapshot) {
          const endpointPath =
            mcpSnapshot && typeof mcpSnapshot.endpointPath === 'string' && mcpSnapshot.endpointPath !== ''
              ? mcpSnapshot.endpointPath
              : RPC_CHANNEL + '/mcp'
          let url = mcpSnapshot && typeof mcpSnapshot.url === 'string' ? mcpSnapshot.url.trim() : ''
          if (url === '') {
            try {
              const loc = typeof window !== 'undefined' && window && window.location ? window.location : null
              if (loc && (loc.protocol === 'http:' || loc.protocol === 'https:')) {
                const host = loc.hostname === 'localhost' ? '127.0.0.1' : loc.hostname
                const portPart = loc.port ? ':' + loc.port : ''
                if (host) url = loc.protocol + '//' + host + portPart + endpointPath
              }
            } catch {
              /* ignore */
            }
          }
          if (url === '') url = 'http://127.0.0.1:3000' + endpointPath
          const stdioBinPath =
            mcpSnapshot && typeof mcpSnapshot.stdioBinPath === 'string' && mcpSnapshot.stdioBinPath.trim() !== ''
              ? mcpSnapshot.stdioBinPath.trim().replace(/\\/g, '/')
              : 'dsh-taskboard-mcp'
          return { url, stdioBinPath }
        }

        /** 生成主智能体分工与无阻塞调用规范（可持久化到 AGENTS.md / CLAUDE.md / Agent 记忆）。 */
        function buildMcpAgentRules(info, langCode) {
          const waitBin =
            info && typeof info.stdioBinPath === 'string' && info.stdioBinPath !== ''
              ? info.stdioBinPath
              : 'dsh-taskboard-mcp'
          const useNode = waitBin.endsWith('.mjs') || waitBin.endsWith('.js')
          const waitExample =
            (useNode ? 'node "' + waitBin + '"' : waitBin) +
            ' wait <task-id...> --url ' +
            ((info && info.url) || 'http://127.0.0.1:3000/taskboard/mcp')
          if (langCode === 'en') {
            return [
              '## DSH Taskboard MCP Delegation Rules (Main Agent Leads, DSH Worker Executes)',
              '',
              '1. **Division of Labor**: You act as the main orchestrator (brain) — responsible for requirements, design, task decomposition, review, and reporting to the user. Delegate medium/large implementation, multi-file edits, debugging, builds, and test runs to DSH workers via `dsh-taskboard` MCP `dispatch_worker` (handle quick Q&A, tiny read-only checks, or trivial edits yourself).',
              '2. **Self-Contained Dispatch**: Always pass the current workspace absolute path as `cwd` and a self-contained `prompt` (context, scope, acceptance criteria, and verification commands). Independent non-overlapping subtasks can be dispatched in parallel in one turn (Git repos auto-isolate via worktrees and 3-way merge on completion).',
              '3. **Non-Blocking Wait (Critical)**: **Do NOT call `wait_tasks` directly in the main conversation** (it blocks the chat turn while the worker runs). Instead, run the returned `waitCommand` (e.g. `' +
                waitExample +
                '`; combine multiple IDs as `wait t-1 t-2 ...`) as a **background terminal command** and end your turn immediately to keep the main chat responsive. When the worker finishes, the background process exits and wakes you up with the full result. Only fall back to `wait_tasks` or `get_task` / `list_tasks` if you have no background shell tool.',
              '4. **Review, Card Management & Cleanup**: Inspect worker outputs and diffs before reporting; use `followup_worker` to send revisions back to the same worker/worktree, `merge_worktree` to finish or discard conflicted worktrees (clean merges auto-complete finished direct cards; pass `markDone:true` with `discardOnly:true` to close in one step), `stop_worker` to abort stuck workers, and `update_task` / `delete_task` to resolve blocked cards, update status/result, or archive finished cards (which also auto-archives their worker conversations).',
            ].join('\n')
          }
          return [
            '## DSH 任务看板 MCP 分工与调用规范（主智能体指挥，DSH Worker 执行）',
            '',
            '1. **角色分工**：你作为主智能体（大脑/指挥官），负责需求理解、方案拍板、任务拆解、结果审核与向用户汇报；凡涉及中大型代码编写、多文件改造、Bug 排查修复、构建或跑测试等具体执行任务，优先通过 `dsh-taskboard` MCP 的 `dispatch_worker` 派发给 DSH 纯执行 Worker 落地（简单问答、小范围只读查询或几行微调直接自己完成）。',
            '2. **派发要求**：调用 `dispatch_worker` 时，`cwd` 必填当前工作区绝对路径，`prompt` 必须自包含（写清背景、改动范围、验收标准与验证命令）。多个写域互不重叠的子任务可在同一轮并发派发（Git 仓库默认自动启用独立 Worktree 隔离，完成后自动三方合入主工作区）。',
            '3. **后台无阻塞等待（核心）**：**不要在主会话直接阻塞调用 `wait_tasks`**（会占住当前对话轮次导致用户无法继续交互）。派发后会返回 `waitCommand`（例如 `' +
              waitExample +
              '`；多路并行可合并为 `wait t-1 t-2 ...`），**优先将其丢入后台终端运行**（如 Antigravity 的 `run_command` 设短 `WaitMsBeforeAsync`、Claude Code 的 `run_in_background`）**并立刻结束本轮回复释放主对话**；待 Worker 跑完后后台进程自动退出并唤醒主会话验收汇总（零额外子 Agent Token）。仅在无后台终端工具时，才退化为直接调 `wait_tasks` 或按需调 `get_task` / `list_tasks` 查询。',
            '4. **验收、状态管理与收尾**：收到结果后复核结论与改动再汇报；不通过优先用 `followup_worker` 复用原 Worker 对话与 Worktree 返工；遇合入冲突处理后调 `merge_worktree` 收尾（干净合入会自动结卡，`discardOnly:true` 可传 `markDone:true` 一并结卡）；卡住或需中止时用 `stop_worker`；需修改阻塞卡状态、写回结论、清除报错或归档任务（同步自动归档对应对话）直接调 `update_task`，作废清理调 `delete_task`。',
          ].join('\n')
        }

        /** 生成可直接发给外部主 Agent（Antigravity / Claude Code / Cursor）的一键配置提示词（含 MCP 配置 + AGENTS.md/记忆规则）。 */
        function buildMcpAgentPrompt(mode, info, langCode) {
          const transportMode = mode === 'claude' || mode === 'stdio' ? mode : 'http'
          const configSnippet = buildMcpSnippet(transportMode, info)
          const codeFence = transportMode === 'claude' ? 'bash' : 'json'
          const rulesText = buildMcpAgentRules(info, langCode)
          if (langCode === 'en') {
            return [
              'Please help me set up the `dsh-taskboard` MCP server and persist its delegation rules in one go:',
              '',
              '### Step 1: Configure the `dsh-taskboard` MCP server',
              transportMode === 'claude'
                ? 'Run the following CLI command (or add the equivalent Streamable HTTP entry in your MCP config):'
                : 'Add the following entry to your MCP client configuration (keep existing servers intact):',
              '',
              '```' + codeFence,
              configSnippet,
              '```',
              '',
              '### Step 2: Save the delegation & non-blocking wait rules into persistent memory / rules',
              'Append the following section to my persistent agent rules / memory (e.g. `AGENTS.md`, `CLAUDE.md`, or your global user rules/memory — do not overwrite existing rules):',
              '',
              '```markdown',
              rulesText,
              '```',
              '',
              '### Step 3: Verify & Confirm',
              'After configuring both, tell me where the MCP config and rules were saved, and call `list_tasks` once (if MCP is already active without restart) to verify connectivity.',
            ].join('\n')
          }
          return [
            '请帮我一次性完成 `dsh-taskboard` MCP 接入配置，并把主智能体分工规范持久化到规则/记忆里：',
            '',
            '### 第一步：配置 `dsh-taskboard` MCP 服务',
            transportMode === 'claude'
              ? '请执行以下命令（或将对应的 Streamable HTTP 配置写入你的 MCP 配置文件，保留已有配置）：'
              : '请将以下配置合并写入你的 MCP 配置文件（保留其它已配置的 MCP 服务）：',
            '',
            '```' + codeFence,
            configSnippet,
            '```',
            '',
            '### 第二步：将以下「指挥/执行分工与无阻塞等待规范」写入长期规则或记忆',
            '请把下面这段规范追加写入我的持久化规则文件或全局记忆（例如项目/全局 `AGENTS.md`、`CLAUDE.md` 或你的用户级 Rules/Memory，不要覆盖已有规则）：',
            '',
            '```markdown',
            rulesText,
            '```',
            '',
            '### 第三步：确认生效',
            '完成后告诉我 MCP 配置与规范分别写入了哪个路径；如果 MCP 无需重启即已生效，顺便调一次 `list_tasks` 验证连通性。',
          ].join('\n')
        }

        /** 按所选客户端格式生成可直接粘贴的 MCP 配置文本。 */
        function buildMcpSnippet(mode, info, langCode) {
          if (mode === 'prompt') {
            return buildMcpAgentPrompt('http', info, langCode)
          }
          if (mode === 'claude') {
            return 'claude mcp add --transport http dsh-taskboard ' + info.url
          }
          if (mode === 'stdio') {
            const useNode = info.stdioBinPath.endsWith('.mjs') || info.stdioBinPath.endsWith('.js')
            const cfg = useNode
              ? { command: 'node', args: [info.stdioBinPath, '--url', info.url] }
              : { command: info.stdioBinPath, args: ['--url', info.url] }
            return JSON.stringify({ mcpServers: { 'dsh-taskboard': cfg } }, null, 2)
          }
          return JSON.stringify(
            {
              mcpServers: {
                'dsh-taskboard': {
                  serverUrl: info.url,
                },
              },
            },
            null,
            2,
          )
        }

        /** 复制纯文本到剪贴板（优先 navigator.clipboard，不可用时回退 textarea + execCommand）。 */
        function copyTextToClipboard(text) {
          try {
            if (typeof navigator !== 'undefined' && navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
              return Promise.resolve(navigator.clipboard.writeText(text)).then(() => true, () => fallbackCopy(text))
            }
          } catch {
            /* fall through */
          }
          return Promise.resolve(fallbackCopy(text))
        }

        function fallbackCopy(text) {
          try {
            if (typeof document === 'undefined' || !document || !document.body) return false
            const el = document.createElement('textarea')
            el.value = text
            el.setAttribute('readonly', '')
            el.style.position = 'fixed'
            el.style.opacity = '0'
            el.style.pointerEvents = 'none'
            document.body.appendChild(el)
            if (typeof el.select === 'function') el.select()
            const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
            document.body.removeChild(el)
            return !!ok
          } catch {
            return false
          }
        }

        /** 独立「设置」全页视图（v0.8.0：不再把看板挤下去，拆为三大清爽卡片；纯渲染组件，不含 hooks）。 */
        function SettingsPanel() {
          if (!bind.showSettings) return null
          const t = bind.t
          const busyNow = bind.busy !== ''
          const actions = bind.actions
          const cfg = bind.config || {}
          const currentMinutes =
            typeof cfg.archiveRetentionMinutes === 'number' && Number.isFinite(cfg.archiveRetentionMinutes)
              ? cfg.archiveRetentionMinutes
              : 30
          const draft = typeof bind.retentionDraft === 'string' ? bind.retentionDraft : String(currentMinutes)
          const mcpMode =
            bind.mcpMode === 'claude' || bind.mcpMode === 'stdio' || bind.mcpMode === 'prompt' ? bind.mcpMode : 'http'
          const mcpCopyState = typeof bind.mcpCopyState === 'string' ? bind.mcpCopyState : ''
          const mcpInfo = resolveClientMcpInfo(bind.mcp)
          const currentLang = typeof lang === 'function' ? lang() : 'zh'
          const mcpSnippet = buildMcpSnippet(mcpMode, mcpInfo, currentLang)
          const mcpAgentPrompt = buildMcpAgentPrompt(mcpMode, mcpInfo, currentLang)
          const workerModel = cfg.workerModel && typeof cfg.workerModel === 'object' ? cfg.workerModel : null
          const workerModelValue =
            workerModel && workerModel.provider && workerModel.model
              ? JSON.stringify([workerModel.provider, workerModel.model])
              : ''
          const modelCatalog = Array.isArray(bind.modelCatalog) ? bind.modelCatalog : []
          let selectedModelEntry = null
          if (workerModelValue !== '') {
            for (const group of modelCatalog) {
              if (!group || group.id !== workerModel.provider || !Array.isArray(group.models)) continue
              const hit = group.models.find((m) => m && m.id === workerModel.model)
              if (hit) {
                selectedModelEntry = hit
                break
              }
            }
          }
          const workerModelInCatalog = workerModelValue === '' || selectedModelEntry !== null
          const reasoningMeta =
            selectedModelEntry && selectedModelEntry.reasoning && typeof selectedModelEntry.reasoning === 'object'
              ? selectedModelEntry.reasoning
              : null
          const reasoningEfforts =
            reasoningMeta && Array.isArray(reasoningMeta.efforts) ? reasoningMeta.efforts : []
          const currentEffort =
            workerModel && typeof workerModel.reasoningEffort === 'string' ? workerModel.reasoningEffort.trim() : ''
          const currentEffortInList =
            currentEffort === '' || reasoningEfforts.some((e) => e && e.id === currentEffort)
          const defaultEffortId =
            reasoningMeta && typeof reasoningMeta.defaultEffort === 'string' ? reasoningMeta.defaultEffort : ''
          const defaultEffortEntry =
            defaultEffortId !== '' ? reasoningEfforts.find((e) => e && e.id === defaultEffortId) : null
          const defaultEffortLabel = defaultEffortEntry
            ? t('settings.reasoningDefaultWith', { name: defaultEffortEntry.name || defaultEffortEntry.id })
            : defaultEffortId !== ''
              ? t('settings.reasoningDefaultWith', { name: defaultEffortId })
              : t('settings.reasoningDefault')
          const showEffortSelect = workerModelValue !== '' && (reasoningEfforts.length > 0 || currentEffort !== '')
          const handleCopyMcp = (text, okTag) => {
            copyTextToClipboard(text).then((ok) => {
              if (actions && typeof actions.notifyMcpCopy === 'function') actions.notifyMcpCopy(ok ? okTag : 'error')
            })
          }
          return h(
            'section',
            { className: 'tb-subpage tb-settings', role: 'region', 'aria-label': t('settings.title') },
            h(
              'div',
              { className: 'tb-subpage-head' },
              h(
                'div',
                { className: 'tb-subpage-head-left' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tb-btn tb-btn-sm',
                    onClick: () => actions.setShowSettings(false),
                  },
                  t('settings.backToBoard'),
                ),
                h('h2', { className: 'tb-settings-title' }, t('settings.title')),
                h(
                  'span',
                  { className: 'tb-settings-badge' },
                  currentMinutes === 0 ? t('settings.archiveCurrentNever') : t('settings.archiveCurrent', { m: currentMinutes }),
                ),
              ),
            ),
            h(
              'div',
              { className: 'tb-settings-card' },
              h('h3', { className: 'tb-settings-card-title' }, t('settings.sectionDispatch')),
              h(
                'div',
                { className: 'tb-settings-row' },
                h(
                  'label',
                  { className: 'tb-settings-field' },
                  h('span', { className: 'tb-settings-label' }, t('poll.interval')),
                  h(
                    'select',
                    {
                      className: 'tb-select',
                      value: String(cfg.pollIntervalMs || 15000),
                      disabled: busyNow,
                      'aria-label': t('poll.interval'),
                      onChange: (event) => actions.setConfig({ pollIntervalMs: Number(event.target.value) }),
                    },
                    [5000, 15000, 30000, 60000].map((ms) => h('option', { key: ms, value: String(ms) }, fmtInterval(ms))),
                  ),
                ),
                h(
                  'label',
                  { className: 'tb-settings-field' },
                  h('span', { className: 'tb-settings-label' }, t('dispatch.mode')),
                  h(
                    'select',
                    {
                      className: 'tb-select',
                      value: dispatchModeOf(cfg),
                      disabled: busyNow,
                      title: t('dispatch.modeHint'),
                      'aria-label': t('dispatch.mode'),
                      onChange: (event) => actions.setConfig({ dispatchMode: event.target.value }),
                    },
                    DISPATCH_MODES.map((mode) => h('option', { key: mode, value: mode }, t('dispatch.mode.' + mode))),
                  ),
                ),
                h(
                  'label',
                  { className: 'tb-settings-field' },
                  h('span', { className: 'tb-settings-label' }, t('settings.worktreeIsolation')),
                  h(
                    'select',
                    {
                      className: 'tb-select',
                      value: cfg.worktreeIsolationMode || (cfg.worktreeIsolation === false ? 'off' : 'auto'),
                      disabled: busyNow,
                      title: t('settings.worktreeHint'),
                      'aria-label': t('settings.worktreeIsolation'),
                      onChange: (event) => {
                        const mode = event.target.value
                        actions.setConfig({ worktreeIsolationMode: mode, worktreeIsolation: mode !== 'off' })
                      },
                    },
                    ['auto', 'always', 'off'].map((mode) =>
                      h('option', { key: mode, value: mode }, t('settings.worktreeMode.' + mode)),
                    ),
                  ),
                ),
                h(
                  'label',
                  { className: 'tb-settings-field' },
                  h('span', { className: 'tb-settings-label' }, t('settings.worktreeMergeMode')),
                  h(
                    'select',
                    {
                      className: 'tb-select',
                      value: cfg.worktreeMergeMode || 'apply',
                      disabled: busyNow,
                      title: t('settings.worktreeMergeHint'),
                      'aria-label': t('settings.worktreeMergeMode'),
                      onChange: (event) => actions.setConfig({ worktreeMergeMode: event.target.value }),
                    },
                    ['apply', 'commit', 'manual'].map((mode) =>
                      h('option', { key: mode, value: mode }, t('settings.worktreeMerge.' + mode)),
                    ),
                  ),
                ),
                h(
                  'div',
                  { className: 'tb-settings-field' },
                  h('span', { className: 'tb-settings-label' }, t('settings.staleCheck')),
                  h(
                    'select',
                    {
                      className: 'tb-select',
                      value: String(cfg.staleCheckMinutes !== undefined ? cfg.staleCheckMinutes : 5),
                      disabled: busyNow,
                      title: t('settings.staleCheckHint'),
                      'aria-label': t('settings.staleCheck'),
                      onChange: (event) => actions.setConfig({ staleCheckMinutes: Number(event.target.value) }),
                    },
                    STALE_CHECK_PRESETS.map((m) =>
                      h('option', { key: String(m), value: String(m) }, m === 0 ? t('settings.staleCheckOff') : t('settings.minutes', { m })),
                    ),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'tb-btn tb-btn-sm',
                      disabled: busyNow,
                      title: t('settings.staleCheckHint'),
                      onClick: () => {
                        if (actions && typeof actions.checkStaleCards === 'function') actions.checkStaleCards()
                      },
                    },
                    t('settings.staleCheckNow'),
                  ),
                ),
                h(
                  'label',
                  { className: 'tb-settings-field' },
                  h('span', { className: 'tb-settings-label' }, t('settings.longRunCheck')),
                  h(
                    'select',
                    {
                      className: 'tb-select',
                      value: String(cfg.longRunningCheckMinutes !== undefined ? cfg.longRunningCheckMinutes : 10),
                      disabled: busyNow,
                      title: t('settings.longRunCheckHint'),
                      'aria-label': t('settings.longRunCheck'),
                      onChange: (event) => actions.setConfig({ longRunningCheckMinutes: Number(event.target.value) }),
                    },
                    LONG_RUN_CHECK_PRESETS.map((m) =>
                      h('option', { key: String(m), value: String(m) }, m === 0 ? t('settings.longRunCheckOff') : t('settings.minutes', { m })),
                    ),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'tb-settings-model-row' },
                h(
                  'label',
                  { className: 'tb-settings-field' },
                  h('span', { className: 'tb-settings-label' }, t('settings.workerModel')),
                  h(
                    'select',
                    {
                      className: 'tb-select tb-settings-model-select',
                      value: workerModelValue,
                      disabled: busyNow,
                      'aria-label': t('settings.workerModel'),
                      onChange: (event) => {
                        if (actions && typeof actions.switchWorkerModel === 'function') {
                          actions.switchWorkerModel(event.target.value, false, '')
                        }
                      },
                    },
                    h('option', { value: '' }, t('settings.workerModelFollow')),
                    !workerModelInCatalog && workerModel
                      ? h('option', { value: workerModelValue }, workerModel.provider + ' / ' + workerModel.model)
                      : null,
                    modelCatalog.map((group) =>
                      h(
                        'optgroup',
                        { key: group.id, label: group.name || group.id },
                        (group.models || []).map((m) =>
                          h(
                            'option',
                            { key: group.id + '/' + m.id, value: JSON.stringify([group.id, m.id]) },
                            m.name || m.id,
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
                showEffortSelect
                  ? h(
                      'label',
                      { className: 'tb-settings-field' },
                      h('span', { className: 'tb-settings-label' }, t('settings.reasoningEffort')),
                      h(
                        'select',
                        {
                          className: 'tb-select tb-settings-effort-select',
                          value: currentEffort,
                          disabled: busyNow,
                          'aria-label': t('settings.reasoningEffort'),
                          onChange: (event) => {
                            if (actions && typeof actions.switchWorkerModel === 'function') {
                              actions.switchWorkerModel(workerModelValue, false, event.target.value)
                            }
                          },
                        },
                        h('option', { value: '' }, defaultEffortLabel),
                        !currentEffortInList && currentEffort !== ''
                          ? h('option', { value: currentEffort }, currentEffort)
                          : null,
                        reasoningEfforts.map((effort) =>
                          h(
                            'option',
                            { key: effort.id, value: effort.id, title: effort.description || '' },
                            effort.name || effort.id,
                          ),
                        ),
                      ),
                    )
                  : null,
                workerModelValue !== ''
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'tb-btn tb-btn-sm',
                        disabled: busyNow,
                        title: t('settings.workerModelInterruptHint'),
                        onClick: () => {
                          if (actions && typeof actions.switchWorkerModel === 'function') {
                            actions.switchWorkerModel(workerModelValue, true, currentEffort)
                          }
                        },
                      },
                      t('settings.workerModelInterrupt'),
                    )
                  : null,
              ),
              h('p', { className: 'tb-settings-hint' }, t('settings.workerModelHint')),
            ),
            h(
              'div',
              { className: 'tb-settings-card' },
              h('h3', { className: 'tb-settings-card-title' }, t('settings.sectionArchive')),
              h('p', { className: 'tb-settings-hint' }, t('settings.archiveRetentionHint')),
              h(
                'div',
                { className: 'tb-settings-presets' },
                ARCHIVE_RETENTION_PRESETS.map((m) =>
                  h(
                    'button',
                    {
                      key: String(m),
                      type: 'button',
                      className: 'tb-btn tb-btn-sm' + (currentMinutes === m ? ' tb-btn-primary' : ''),
                      disabled: busyNow,
                      onClick: () => actions.saveArchiveRetention(m),
                    },
                    m === 0 ? t('settings.archiveNever') : t('settings.minutes', { m }),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'tb-settings-custom' },
                h('input', {
                  type: 'number',
                  min: 0,
                  max: 10080,
                  className: 'tb-input tb-settings-input',
                  value: draft,
                  'aria-label': t('settings.archiveRetention'),
                  onChange: (event) => actions.setRetentionDraft(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      actions.saveArchiveRetention()
                    }
                  },
                }),
                h('span', { className: 'tb-settings-unit' }, t('settings.minutesUnit')),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tb-btn tb-btn-sm tb-btn-primary',
                    disabled: busyNow || String(draft).trim() === '',
                    onClick: () => actions.saveArchiveRetention(),
                  },
                  t('settings.save'),
                ),
              ),
            ),
            h(
              'div',
              { className: 'tb-settings-card' },
              h(
                'div',
                { className: 'tb-mcp-head' },
                h('h3', { className: 'tb-settings-card-title' }, t('settings.mcpTitle')),
                h('span', { className: 'tb-mcp-url', title: mcpInfo.url }, mcpInfo.url),
              ),
              h('p', { className: 'tb-settings-hint' }, t('settings.mcpHint')),
              h(
                'div',
                { className: 'tb-settings-presets' },
                ['http', 'claude', 'stdio', 'prompt'].map((mode) =>
                  h(
                    'button',
                    {
                      key: mode,
                      type: 'button',
                      className: 'tb-btn tb-btn-sm' + (mcpMode === mode ? ' tb-btn-primary' : ''),
                      onClick: () => {
                        if (actions && typeof actions.setMcpMode === 'function') actions.setMcpMode(mode)
                      },
                    },
                    t('settings.mcpTab.' + mode),
                  ),
                ),
              ),
              h('pre', { className: 'tb-mcp-code' }, mcpSnippet),
              h(
                'div',
                { className: 'tb-mcp-actions' },
                h(
                  'span',
                  { className: 'tb-mcp-status' },
                  mcpCopyState === 'error'
                    ? t('settings.mcpCopyFailed')
                    : mcpCopyState !== ''
                      ? t('settings.mcpCopied')
                      : '',
                ),
                h(
                  'div',
                  { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'tb-btn tb-btn-sm',
                      onClick: () => handleCopyMcp(mcpInfo.url, 'url'),
                    },
                    mcpCopyState === 'url' ? t('settings.mcpCopied') : t('settings.mcpCopyUrl'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'tb-btn tb-btn-sm',
                      onClick: () => handleCopyMcp(mcpSnippet, 'snippet'),
                    },
                    mcpCopyState === 'snippet' ? t('settings.mcpCopied') : t('settings.mcpCopy'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'tb-btn tb-btn-sm tb-btn-primary',
                      onClick: () => handleCopyMcp(mcpAgentPrompt, 'prompt'),
                    },
                    mcpCopyState === 'prompt' ? t('settings.mcpCopied') : t('settings.mcpCopyPrompt'),
                  ),
                ),
              ),
            ),
          )
        }

        function formatScheduleCycle(t, schedule) {
          if (schedule.kind === 'daily') return t('schedules.dailyAt', { time: schedule.dailyTime || '09:00' })
          const m = Number(schedule.intervalMinutes) || 30
          if (m >= 60 && m % 60 === 0) return t('schedules.everyHours', { h: m / 60 })
          return t('schedules.everyMinutes', { m })
        }

        function formatClockShort(isoText) {
          if (!isoText) return ''
          const ms = Date.parse(isoText)
          if (!Number.isFinite(ms)) return ''
          const d = new Date(ms)
          const pad = (n) => String(n).padStart(2, '0')
          const now = new Date()
          const sameDay =
            d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
          const hm = pad(d.getHours()) + ':' + pad(d.getMinutes())
          return sameDay ? hm : pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + hm
        }

        function lastTaskStatusInfo(t, taskObj) {
          if (!taskObj) return null
          if (taskObj.needsUser) return { tone: 'warn', text: t('schedules.status.needsUser') }
          if (taskObj.lastError) return { tone: 'error', text: t('schedules.status.error') }
          if (taskObj.status === 'done') return { tone: 'ok', text: t('schedules.status.done') }
          if (taskObj.status === 'doing') return { tone: 'doing', text: t('schedules.status.doing') }
          if (taskObj.status === 'archived') return { tone: 'muted', text: t('schedules.status.archived') }
          return { tone: 'muted', text: t('schedules.status.todo') }
        }

        /** 独立「SOP 流程库 / 定时任务」双页签全页视图（v0.10.0，两块看板共用；纯渲染组件，不含 hooks）。 */
        function SchedulesPanel() {
          if (!bind.showSchedules) return null
          const t = bind.t
          const busyNow = bind.busy !== ''
          const actions = bind.actions
          const sops = Array.isArray(bind.sops) ? bind.sops : []
          const schedules = Array.isArray(bind.schedules) ? bind.schedules : []
          const activeTab = bind.sopTab === 'schedules' ? 'schedules' : 'sops'
          const draft = bind.scheduleDraft && typeof bind.scheduleDraft === 'object' ? bind.scheduleDraft : null
          const sopDraft = bind.sopDraft && typeof bind.sopDraft === 'object' ? bind.sopDraft : null
          const isPlatform = bind.isPlatform === true
          const workspaceOptions = Array.isArray(bind.workspaceOptions) ? bind.workspaceOptions : []
          const allTasks = Array.isArray(bind.allTasks) ? bind.allTasks : []
          const sopById = new Map(sops.map((item) => [item.id, item]))

          const renderSopForm = () => {
            if (!sopDraft) return null
            const patchSop = (patch) => {
              if (actions && typeof actions.patchSopDraft === 'function') actions.patchSopDraft(patch)
            }
            const editorMode = bind.sopEditorMode === 'form' ? 'form' : 'flow'
            const graph =
              sopDraft.graph && Array.isArray(sopDraft.graph.nodes) && sopDraft.graph.nodes.length > 0
                ? sopDraft.graph
                : clientBuildDefaultSopGraph(sopDraft)
            const selectedId =
              bind.sopSelectedNodeId && graph.nodes.some((n) => n.id === bind.sopSelectedNodeId)
                ? bind.sopSelectedNodeId
                : graph.nodes[0]
                  ? graph.nodes[0].id
                  : ''
            const selectedNode = graph.nodes.find((n) => n.id === selectedId) || null
            const connectFromId = typeof bind.sopConnectFrom === 'string' ? bind.sopConnectFrom : ''
            const connectFromNode = connectFromId ? graph.nodes.find((n) => n.id === connectFromId) || null : null
            const connectCursor = bind.sopConnectCursor && typeof bind.sopConnectCursor === 'object' ? bind.sopConnectCursor : null

            const nodeById = new Map(graph.nodes.map((n) => [n.id, n]))
            let maxX = 520
            let maxY = 200
            for (const n of graph.nodes) {
              if (n.x > maxX) maxX = n.x
              if (n.y > maxY) maxY = n.y
            }
            const stageW = Math.max(740, maxX + SOP_FLOW_NODE_W + 72)
            const stageH = Math.max(320, maxY + SOP_FLOW_NODE_H + 64)
            const markerPrefix = isPlatform ? 'tb-flow-arr-p' : 'tb-flow-arr-s'

            const edgeVisuals = (Array.isArray(graph.edges) ? graph.edges : [])
              .map((edge) => {
                const fromNode = nodeById.get(edge.from)
                const toNode = nodeById.get(edge.to)
                if (!fromNode || !toNode) return null
                const x1 = fromNode.x + SOP_FLOW_NODE_W
                const y1 = fromNode.y + Math.round(SOP_FLOW_NODE_H / 2)
                const x2 = toNode.x
                const y2 = toNode.y + Math.round(SOP_FLOW_NODE_H / 2)
                const geom = sopBezierGeometry(x1, y1, x2, y2)
                const tone = sopEdgeTone(edge.label)
                return { edge, geom, tone }
              })
              .filter(Boolean)

            const previewPath =
              connectFromNode && connectCursor
                ? sopBezierGeometry(
                    connectFromNode.x + SOP_FLOW_NODE_W,
                    connectFromNode.y + Math.round(SOP_FLOW_NODE_H / 2),
                    connectCursor.x,
                    connectCursor.y,
                  ).d
                : ''

            return h(
              'div',
              { className: 'tb-schedule-form' },
              h(
                'div',
                { className: 'tb-flow-head' },
                h('h3', { className: 'tb-settings-card-title' }, sopDraft.id ? t('sops.editTitle') : t('sops.newTitle')),
                h(
                  'div',
                  { className: 'tb-subpage-tabs', role: 'tablist' },
                  h(
                    'button',
                    {
                      type: 'button',
                      role: 'tab',
                      className: 'tb-subpage-tab',
                      'aria-selected': editorMode === 'flow',
                      'data-active': editorMode === 'flow' ? 'true' : 'false',
                      onClick: () => {
                        if (actions && typeof actions.switchSopEditorMode === 'function') actions.switchSopEditorMode('flow')
                      },
                    },
                    t('sops.modeFlow'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      role: 'tab',
                      className: 'tb-subpage-tab',
                      'aria-selected': editorMode === 'form',
                      'data-active': editorMode === 'form' ? 'true' : 'false',
                      onClick: () => {
                        if (actions && typeof actions.switchSopEditorMode === 'function') actions.switchSopEditorMode('form')
                      },
                    },
                    t('sops.modeForm'),
                  ),
                ),
              ),
              h('input', {
                className: 'tb-input',
                placeholder: t('sops.titlePlaceholder'),
                'aria-label': t('sops.titlePlaceholder'),
                value: sopDraft.title || '',
                onChange: (event) => patchSop({ title: event.target.value }),
              }),
              h(
                'div',
                { className: 'tb-settings-row', style: { paddingBottom: '4px' } },
                h(
                  'label',
                  { className: 'tb-schedule-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: sopDraft.global === true,
                    onChange: (event) => patchSop({ global: event.target.checked }),
                  }),
                  h('span', null, t('sops.scopeGlobal')),
                ),
                isPlatform && sopDraft.global !== true
                  ? h(
                      'label',
                      { className: 'tb-settings-field' },
                      h('span', { className: 'tb-settings-label' }, t('platform.workspace')),
                      h(
                        'select',
                        {
                          className: 'tb-select',
                          value: sopDraft.cwd || '',
                          'aria-label': t('platform.workspace'),
                          onChange: (event) => patchSop({ cwd: event.target.value }),
                        },
                        h('option', { value: '' }, t('sops.scopeGlobalPill')),
                        workspaceOptions.map((opt) => h('option', { key: opt.path, value: opt.path }, opt.title)),
                      ),
                    )
                  : null,
                h(
                  'label',
                  { className: 'tb-settings-field' },
                  h('span', { className: 'tb-settings-label' }, t('schedules.onVerifyFail')),
                  h(
                    'select',
                    {
                      className: 'tb-select',
                      value: sopDraft.onVerifyFail || 'needs-user',
                      'aria-label': t('schedules.onVerifyFail'),
                      onChange: (event) => patchSop({ onVerifyFail: event.target.value }),
                    },
                    h('option', { value: 'needs-user' }, t('schedules.failPolicy.needs-user')),
                    h('option', { value: 'retry-once' }, t('schedules.failPolicy.retry-once')),
                    h('option', { value: 'record-error' }, t('schedules.failPolicy.record-error')),
                  ),
                ),
              ),
              editorMode === 'flow'
                ? [
                    h(
                      'div',
                      { key: 'flow-bar', className: 'tb-flow-bar' },
                      h(
                        'div',
                        { className: 'tb-flow-bar-left' },
                        SOP_FLOW_KINDS.map((kind) =>
                          h(
                            'button',
                            {
                              key: kind,
                              type: 'button',
                              className: 'tb-btn tb-btn-sm tb-flow-add-btn',
                              onClick: () => {
                                if (actions && typeof actions.addSopNode === 'function') actions.addSopNode(kind)
                              },
                            },
                            h('span', { className: 'tb-flow-dot', 'data-kind': kind, 'aria-hidden': 'true' }),
                            t('sops.addNode.' + kind),
                          ),
                        ),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'tb-btn tb-btn-sm',
                          onClick: () => {
                            if (actions && typeof actions.autoLayoutSopGraph === 'function') actions.autoLayoutSopGraph()
                          },
                        },
                        t('sops.autoLayout'),
                      ),
                    ),
                    h(
                      'div',
                      { key: 'flow-hint', className: 'tb-flow-hint', 'data-connecting': connectFromNode ? 'true' : 'false' },
                      h(
                        'span',
                        null,
                        connectFromNode ? t('sops.flowConnectHint', { title: connectFromNode.title }) : t('sops.flowHint'),
                      ),
                      connectFromNode
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'tb-btn tb-btn-sm',
                              onClick: () => {
                                if (actions && typeof actions.cancelConnectSop === 'function') actions.cancelConnectSop()
                              },
                            },
                            t('sops.flowConnectCancel'),
                          )
                        : null,
                    ),
                    h(
                      'div',
                      {
                        key: 'flow-canvas',
                        className: 'tb-flow-canvas',
                        onMouseMove: (event) => {
                          if (actions && typeof actions.moveSopCanvasCursor === 'function') actions.moveSopCanvasCursor(event)
                        },
                        onClick: () => {
                          if (connectFromId && actions && typeof actions.cancelConnectSop === 'function') actions.cancelConnectSop()
                        },
                      },
                      h(
                        'div',
                        {
                          className: 'tb-flow-stage',
                          style: { width: stageW + 'px', height: stageH + 'px' },
                        },
                        h(
                          'svg',
                          {
                            className: 'tb-flow-svg',
                            width: stageW,
                            height: stageH,
                            viewBox: '0 0 ' + stageW + ' ' + stageH,
                            preserveAspectRatio: 'none',
                            style: { width: stageW + 'px', height: stageH + 'px' },
                          },
                          h(
                            'defs',
                            null,
                            h(
                              'marker',
                              {
                                id: markerPrefix + '-default',
                                viewBox: '0 0 10 10',
                                refX: '8',
                                refY: '5',
                                markerWidth: '6',
                                markerHeight: '6',
                                orient: 'auto-start-reverse',
                              },
                              h('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: '#94a3b8' }),
                            ),
                            h(
                              'marker',
                              {
                                id: markerPrefix + '-pass',
                                viewBox: '0 0 10 10',
                                refX: '8',
                                refY: '5',
                                markerWidth: '6',
                                markerHeight: '6',
                                orient: 'auto-start-reverse',
                              },
                              h('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: '#10b981' }),
                            ),
                            h(
                              'marker',
                              {
                                id: markerPrefix + '-fail',
                                viewBox: '0 0 10 10',
                                refX: '8',
                                refY: '5',
                                markerWidth: '6',
                                markerHeight: '6',
                                orient: 'auto-start-reverse',
                              },
                              h('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: '#f59e0b' }),
                            ),
                          ),
                          edgeVisuals.map((item) =>
                            h(
                              'g',
                              { key: item.edge.id },
                              h('path', {
                                className: 'tb-flow-edge-hit',
                                d: item.geom.d,
                                onClick: (event) => {
                                  if (actions && typeof actions.cycleSopEdgeLabel === 'function') actions.cycleSopEdgeLabel(item.edge.id, event)
                                },
                              }),
                              h('path', {
                                className: 'tb-flow-edge',
                                'data-tone': item.tone,
                                d: item.geom.d,
                                markerEnd: 'url(#' + markerPrefix + '-' + item.tone + ')',
                              }),
                            ),
                          ),
                          previewPath
                            ? h('path', {
                                className: 'tb-flow-edge-preview',
                                d: previewPath,
                              })
                            : null,
                        ),
                        edgeVisuals.map((item) =>
                          h(
                            'div',
                            {
                              key: 'pill-' + item.edge.id,
                              className: 'tb-flow-edge-pill',
                              'data-tone': item.tone,
                              style: { left: item.geom.mx + 'px', top: item.geom.my + 'px' },
                            },
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'tb-flow-edge-label',
                                title: t('sops.edgeCycleTitle'),
                                onClick: (event) => {
                                  if (actions && typeof actions.cycleSopEdgeLabel === 'function') actions.cycleSopEdgeLabel(item.edge.id, event)
                                },
                              },
                              item.edge.label || t('sops.edgeLabelNone'),
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'tb-flow-edge-del',
                                title: t('sops.edgeDeleteTitle'),
                                'aria-label': t('sops.edgeDeleteTitle'),
                                onClick: (event) => {
                                  if (actions && typeof actions.deleteSopEdge === 'function') actions.deleteSopEdge(item.edge.id, event)
                                },
                              },
                              '×',
                            ),
                          ),
                        ),
                        graph.nodes.map((node) => {
                          const isSelected = node.id === selectedId
                          const isConnectTarget = Boolean(connectFromId && connectFromId !== node.id)
                          return h(
                            'div',
                            {
                              key: node.id,
                              className: 'tb-flow-node',
                              'data-node-id': node.id,
                              'data-kind': node.kind,
                              'data-selected': isSelected ? 'true' : 'false',
                              'data-connect-target': isConnectTarget ? 'true' : 'false',
                              style: { left: node.x + 'px', top: node.y + 'px' },
                              onClick: (event) => {
                                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                                if (isConnectTarget) {
                                  if (actions && typeof actions.finishConnectSopNode === 'function') actions.finishConnectSopNode(node.id, event)
                                  return
                                }
                                if (actions && typeof actions.selectSopNode === 'function') actions.selectSopNode(node.id)
                              },
                              onMouseUp: (event) => {
                                if (isConnectTarget && actions && typeof actions.finishConnectSopNode === 'function') {
                                  actions.finishConnectSopNode(node.id, event)
                                }
                              },
                            },
                            h('button', {
                              type: 'button',
                              className: 'tb-flow-port tb-flow-port-in',
                              title: t('sops.portInTitle'),
                              'aria-label': t('sops.portInTitle'),
                              'data-target': isConnectTarget ? 'true' : 'false',
                              onClick: (event) => {
                                if (actions && typeof actions.finishConnectSopNode === 'function') actions.finishConnectSopNode(node.id, event)
                              },
                              onMouseDown: (event) => {
                                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                              },
                            }),
                            h(
                              'div',
                              {
                                className: 'tb-flow-node-head',
                                onMouseDown: (event) => {
                                  if (actions && typeof actions.startDragSopNode === 'function') actions.startDragSopNode(node.id, event)
                                },
                              },
                              h('span', { className: 'tb-flow-node-kind', 'data-kind': node.kind }, t('sops.nodeKind.' + node.kind)),
                              h('span', { className: 'tb-flow-node-title', title: node.title }, node.title),
                              graph.nodes.length > 1
                                ? h(
                                    'button',
                                    {
                                      type: 'button',
                                      className: 'tb-flow-node-del',
                                      title: t('sops.inspectorDelete'),
                                      'aria-label': t('sops.inspectorDelete'),
                                      onMouseDown: (event) => {
                                        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                                      },
                                      onClick: (event) => {
                                        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                                        if (actions && typeof actions.deleteSopNode === 'function') actions.deleteSopNode(node.id)
                                      },
                                    },
                                    '×',
                                  )
                                : null,
                            ),
                            h(
                              'div',
                              {
                                className: 'tb-flow-node-body',
                                'data-empty': !node.body ? 'true' : 'false',
                              },
                              node.body || t('sops.nodeBodyEmpty'),
                            ),
                            h('button', {
                              type: 'button',
                              className: 'tb-flow-port tb-flow-port-out',
                              title: t('sops.portOutTitle'),
                              'aria-label': t('sops.portOutTitle'),
                              'data-active': connectFromId === node.id ? 'true' : 'false',
                              onMouseDown: (event) => {
                                if (actions && typeof actions.startConnectSopNode === 'function') actions.startConnectSopNode(node.id, event)
                              },
                              onClick: (event) => {
                                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                              },
                            }),
                          )
                        }),
                      ),
                    ),
                    selectedNode
                      ? h(
                          'div',
                          { key: 'flow-inspector', className: 'tb-flow-inspector' },
                          h(
                            'div',
                            { className: 'tb-flow-inspector-row' },
                            h(
                              'select',
                              {
                                className: 'tb-select',
                                value: selectedNode.kind,
                                'aria-label': t('sops.inspectorKind'),
                                onChange: (event) => {
                                  if (actions && typeof actions.updateSopNode === 'function') {
                                    actions.updateSopNode(selectedNode.id, { kind: event.target.value })
                                  }
                                },
                              },
                              SOP_FLOW_KINDS.map((kind) => h('option', { key: kind, value: kind }, t('sops.nodeKindFull.' + kind))),
                            ),
                            h('input', {
                              className: 'tb-input',
                              style: { flex: '1 1 180px' },
                              placeholder: t('sops.inspectorTitle'),
                              'aria-label': t('sops.inspectorTitle'),
                              value: selectedNode.title || '',
                              onChange: (event) => {
                                if (actions && typeof actions.updateSopNode === 'function') {
                                  actions.updateSopNode(selectedNode.id, { title: event.target.value })
                                }
                              },
                            }),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'tb-btn tb-btn-sm',
                                onClick: (event) => {
                                  if (actions && typeof actions.startConnectSopNode === 'function') actions.startConnectSopNode(selectedNode.id, event)
                                },
                              },
                              t('sops.inspectorConnect'),
                            ),
                            graph.nodes.length > 1
                              ? h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'tb-btn tb-btn-sm tb-btn-danger',
                                    onClick: () => {
                                      if (actions && typeof actions.deleteSopNode === 'function') actions.deleteSopNode(selectedNode.id)
                                    },
                                  },
                                  t('sops.inspectorDelete'),
                                )
                              : null,
                          ),
                          h('textarea', {
                            className: 'tb-textarea',
                            rows: 3,
                            placeholder: t('sops.inspectorBodyPlaceholder'),
                            'aria-label': t('sops.inspectorBodyPlaceholder'),
                            value: selectedNode.body || '',
                            onChange: (event) => {
                              if (actions && typeof actions.updateSopNode === 'function') {
                                actions.updateSopNode(selectedNode.id, { body: event.target.value })
                              }
                            },
                            onPaste: actions && typeof actions.onSopNodeBodyPaste === 'function' ? actions.onSopNodeBodyPaste : undefined,
                          }),
                        )
                      : h('p', { key: 'flow-inspector-empty', className: 'tb-schedule-hint' }, t('sops.inspectorEmpty')),
                  ]
                : [
                    h(
                      'div',
                      { key: 'sop-when', className: 'tb-schedule-field-group' },
                      h('span', { className: 'tb-settings-label' }, t('sops.whenLabel')),
                      h('input', {
                        className: 'tb-input',
                        placeholder: t('sops.whenPlaceholder'),
                        'aria-label': t('sops.whenLabel'),
                        value: sopDraft.when || '',
                        onChange: (event) => patchSop({ when: event.target.value }),
                      }),
                    ),
                    h(
                      'div',
                      { key: 'sop-steps', className: 'tb-schedule-field-group' },
                      h('span', { className: 'tb-settings-label' }, t('schedules.stepsLabel')),
                      h('textarea', {
                        className: 'tb-textarea',
                        rows: 4,
                        placeholder: t('schedules.stepsPlaceholder'),
                        'aria-label': t('schedules.stepsLabel'),
                        value: sopDraft.steps || '',
                        onChange: (event) => patchSop({ steps: event.target.value }),
                        onPaste: actions && typeof actions.onSopStepsPaste === 'function' ? actions.onSopStepsPaste : undefined,
                      }),
                    ),
                    h(
                      'div',
                      { key: 'sop-verify', className: 'tb-schedule-field-group' },
                      h('span', { className: 'tb-settings-label' }, t('schedules.verifyLabel')),
                      h('textarea', {
                        className: 'tb-textarea',
                        rows: 3,
                        placeholder: t('schedules.verifyPlaceholder'),
                        'aria-label': t('schedules.verifyLabel'),
                        value: sopDraft.verify || '',
                        onChange: (event) => patchSop({ verify: event.target.value }),
                      }),
                    ),
                  ],
              h(
                'div',
                { className: 'tb-schedule-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tb-btn tb-btn-sm tb-btn-primary',
                    disabled: busyNow || String(sopDraft.title || '').trim() === '',
                    onClick: () => {
                      if (actions && typeof actions.saveSop === 'function') actions.saveSop()
                    },
                  },
                  t('sops.save'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tb-btn tb-btn-sm',
                    onClick: () => {
                      if (actions && typeof actions.cancelSopDraft === 'function') actions.cancelSopDraft()
                    },
                  },
                  t('schedules.cancel'),
                ),
              ),
            )
          }

          const renderScheduleForm = () => {
            if (!draft) return null
            const kind = draft.kind === 'daily' ? 'daily' : 'interval'
            const execMode = draft.executionMode === 'direct-worker' ? 'direct-worker' : 'lead'
            const linkedSopId = typeof draft.sopId === 'string' ? draft.sopId : ''
            const patchDraft = (patch) => {
              if (actions && typeof actions.patchScheduleDraft === 'function') actions.patchScheduleDraft(patch)
            }
            return h(
              'div',
              { className: 'tb-schedule-form' },
              h('h3', { className: 'tb-settings-card-title' }, draft.id ? t('schedules.editTitle') : t('schedules.newTitle')),
              h('input', {
                className: 'tb-input',
                placeholder: t('schedules.titlePlaceholder'),
                'aria-label': t('schedules.titlePlaceholder'),
                value: draft.title || '',
                onChange: (event) => patchDraft({ title: event.target.value }),
              }),
              h(
                'label',
                { className: 'tb-settings-field' },
                h('span', { className: 'tb-settings-label' }, t('schedules.sopLink')),
                h(
                  'select',
                  {
                    className: 'tb-select',
                    value: linkedSopId,
                    'aria-label': t('schedules.sopLink'),
                    onChange: (event) => {
                      const nextId = event.target.value
                      const hit = sopById.get(nextId)
                      const nextPatch = { sopId: nextId }
                      if (hit && String(draft.title || '').trim() === '') nextPatch.title = hit.title
                      patchDraft(nextPatch)
                    },
                  },
                  h('option', { value: '' }, t('schedules.sopNone')),
                  sops.map((s) => h('option', { key: s.id, value: s.id }, s.id + ' · ' + s.title)),
                ),
              ),
              h(
                'div',
                { className: 'tb-settings-row', style: { paddingBottom: '6px' } },
                h(
                  'div',
                  { className: 'tb-settings-field' },
                  h('span', { className: 'tb-settings-label' }, t('schedules.kind')),
                  ['interval', 'daily'].map((k) =>
                    h(
                      'button',
                      {
                        key: k,
                        type: 'button',
                        className: 'tb-btn tb-btn-sm' + (kind === k ? ' tb-btn-primary' : ''),
                        onClick: () => patchDraft({ kind: k }),
                      },
                      t('schedules.kind.' + k),
                    ),
                  ),
                ),
                h(
                  'label',
                  { className: 'tb-settings-field' },
                  h('span', { className: 'tb-settings-label' }, t('schedules.execMode')),
                  h(
                    'select',
                    {
                      className: 'tb-select',
                      value: execMode,
                      'aria-label': t('schedules.execMode'),
                      onChange: (event) => patchDraft({ executionMode: event.target.value }),
                    },
                    h('option', { value: 'lead' }, t('schedules.execMode.lead')),
                    h('option', { value: 'direct-worker' }, t('schedules.execMode.direct-worker')),
                  ),
                ),
                isPlatform
                  ? h(
                      'label',
                      { className: 'tb-settings-field' },
                      h('span', { className: 'tb-settings-label' }, t('platform.workspace')),
                      h(
                        'select',
                        {
                          className: 'tb-select',
                          value: draft.cwd || '',
                          'aria-label': t('platform.workspace'),
                          onChange: (event) => patchDraft({ cwd: event.target.value }),
                        },
                        h('option', { value: '' }, t('platform.workspacePlaceholder')),
                        workspaceOptions.map((opt) => h('option', { key: opt.path, value: opt.path }, opt.title)),
                      ),
                    )
                  : null,
              ),
              kind === 'interval'
                ? h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                    h(
                      'div',
                      { className: 'tb-settings-presets' },
                      SCHEDULE_INTERVAL_PRESETS.map((m) =>
                        h(
                          'button',
                          {
                            key: String(m),
                            type: 'button',
                            className:
                              'tb-btn tb-btn-sm' + (String(draft.intervalMinutes) === String(m) ? ' tb-btn-primary' : ''),
                            onClick: () => patchDraft({ intervalMinutes: String(m) }),
                          },
                          m >= 60 && m % 60 === 0 ? t('schedules.everyHours', { h: m / 60 }) : t('schedules.everyMinutes', { m }),
                        ),
                      ),
                    ),
                    h(
                      'div',
                      { className: 'tb-settings-custom' },
                      h('input', {
                        type: 'number',
                        min: 1,
                        max: 10080,
                        className: 'tb-input tb-settings-input',
                        value: String(draft.intervalMinutes || '30'),
                        'aria-label': t('schedules.kind.interval'),
                        onChange: (event) => patchDraft({ intervalMinutes: event.target.value }),
                      }),
                      h('span', { className: 'tb-settings-unit' }, t('schedules.intervalUnit')),
                    ),
                  )
                : h(
                    'label',
                    { className: 'tb-settings-field' },
                    h('span', { className: 'tb-settings-label' }, t('schedules.dailyTime')),
                    h('input', {
                      type: 'time',
                      className: 'tb-input',
                      style: { width: '124px', height: '28px' },
                      value: draft.dailyTime || '09:00',
                      'aria-label': t('schedules.dailyTime'),
                      onChange: (event) => patchDraft({ dailyTime: event.target.value }),
                    }),
                  ),
              linkedSopId !== ''
                ? h('p', { className: 'tb-schedule-hint' }, t('schedules.sopLinkedHint'))
                : [
                    h(
                      'div',
                      { key: 'steps', className: 'tb-schedule-field-group' },
                      h('span', { className: 'tb-settings-label' }, t('schedules.stepsLabel')),
                      h('textarea', {
                        className: 'tb-textarea',
                        rows: 4,
                        placeholder: t('schedules.stepsPlaceholder'),
                        'aria-label': t('schedules.stepsLabel'),
                        value: draft.steps || '',
                        onChange: (event) => patchDraft({ steps: event.target.value }),
                        onPaste: actions && typeof actions.onScheduleNotePaste === 'function' ? actions.onScheduleNotePaste : undefined,
                      }),
                    ),
                    h(
                      'div',
                      { key: 'verify', className: 'tb-schedule-field-group' },
                      h('span', { className: 'tb-settings-label' }, t('schedules.verifyLabel')),
                      h('textarea', {
                        className: 'tb-textarea',
                        rows: 3,
                        placeholder: t('schedules.verifyPlaceholder'),
                        'aria-label': t('schedules.verifyLabel'),
                        value: draft.verify || '',
                        onChange: (event) => patchDraft({ verify: event.target.value }),
                      }),
                    ),
                    h(
                      'label',
                      { key: 'policy', className: 'tb-settings-field' },
                      h('span', { className: 'tb-settings-label' }, t('schedules.onVerifyFail')),
                      h(
                        'select',
                        {
                          className: 'tb-select',
                          value: draft.onVerifyFail || 'needs-user',
                          'aria-label': t('schedules.onVerifyFail'),
                          onChange: (event) => patchDraft({ onVerifyFail: event.target.value }),
                        },
                        h('option', { value: 'needs-user' }, t('schedules.failPolicy.needs-user')),
                        h('option', { value: 'retry-once' }, t('schedules.failPolicy.retry-once')),
                        h('option', { value: 'record-error' }, t('schedules.failPolicy.record-error')),
                      ),
                    ),
                  ],
              h(
                'label',
                { className: 'tb-schedule-check' },
                h('input', {
                  type: 'checkbox',
                  checked: draft.skipIfActive !== false,
                  onChange: (event) => patchDraft({ skipIfActive: event.target.checked }),
                }),
                h('span', null, t('schedules.skipIfActive')),
              ),
              h(
                'div',
                { className: 'tb-schedule-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tb-btn tb-btn-sm tb-btn-primary',
                    disabled: busyNow || String(draft.title || '').trim() === '',
                    onClick: () => {
                      if (actions && typeof actions.saveSchedule === 'function') actions.saveSchedule()
                    },
                  },
                  t('schedules.save'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tb-btn tb-btn-sm',
                    onClick: () => {
                      if (actions && typeof actions.cancelScheduleDraft === 'function') actions.cancelScheduleDraft()
                    },
                  },
                  t('schedules.cancel'),
                ),
              ),
            )
          }

          return h(
            'section',
            { className: 'tb-subpage tb-schedules', role: 'region', 'aria-label': t('schedules.title') },
            h(
              'div',
              { className: 'tb-subpage-head' },
              h(
                'div',
                { className: 'tb-subpage-head-left' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tb-btn tb-btn-sm',
                    onClick: () => {
                      if (actions && typeof actions.closeSubpage === 'function') actions.closeSubpage()
                    },
                  },
                  t('settings.backToBoard'),
                ),
                h(
                  'div',
                  { className: 'tb-subpage-tabs', role: 'tablist' },
                  h(
                    'button',
                    {
                      type: 'button',
                      role: 'tab',
                      'aria-selected': activeTab === 'sops' ? 'true' : 'false',
                      className: 'tb-subpage-tab',
                      'data-active': activeTab === 'sops' ? 'true' : 'false',
                      onClick: () => {
                        if (actions && typeof actions.setSopTab === 'function') actions.setSopTab('sops')
                      },
                    },
                    t('schedules.tabSops', { n: sops.length }),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      role: 'tab',
                      'aria-selected': activeTab === 'schedules' ? 'true' : 'false',
                      className: 'tb-subpage-tab',
                      'data-active': activeTab === 'schedules' ? 'true' : 'false',
                      onClick: () => {
                        if (actions && typeof actions.setSopTab === 'function') actions.setSopTab('schedules')
                      },
                    },
                    t('schedules.tabSchedules', { n: schedules.length }),
                  ),
                ),
              ),
              activeTab === 'sops'
                ? !sopDraft
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'tb-btn tb-btn-sm tb-btn-primary',
                        disabled: busyNow,
                        onClick: () => {
                          if (actions && typeof actions.startNewSop === 'function') actions.startNewSop()
                        },
                      },
                      t('sops.new'),
                    )
                  : null
                : !draft
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'tb-btn tb-btn-sm tb-btn-primary',
                        disabled: busyNow,
                        onClick: () => {
                          if (actions && typeof actions.startNewSchedule === 'function') actions.startNewSchedule()
                        },
                      },
                      t('schedules.new'),
                    )
                  : null,
            ),
            activeTab === 'sops'
              ? [
                  renderSopForm(),
                  sops.length === 0 && !sopDraft
                    ? h(
                        'div',
                        { key: 'sop-empty', className: 'tb-schedule-empty' },
                        h('span', null, t('sops.empty')),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'tb-btn tb-btn-sm tb-btn-primary',
                            onClick: () => {
                              if (actions && typeof actions.startNewSop === 'function') actions.startNewSop()
                            },
                          },
                          t('sops.new'),
                        ),
                      )
                    : h(
                        'div',
                        { key: 'sop-list', className: 'tb-schedule-list' },
                        sops.map((item) =>
                          h(
                            'article',
                            { key: item.id, className: 'tb-schedule-card', 'data-enabled': item.enabled ? 'true' : 'false' },
                            h(
                              'div',
                              { className: 'tb-schedule-top' },
                              h(
                                'div',
                                { className: 'tb-schedule-title-wrap' },
                                h('span', {
                                  className: 'tb-lead-dot',
                                  'data-status': item.enabled ? 'online' : 'offline',
                                  'aria-hidden': 'true',
                                }),
                                h('span', { className: 'tb-schedule-title' }, item.title),
                                h('span', { className: 'tb-schedule-pill', 'data-accent': 'true' }, item.id),
                                h(
                                  'span',
                                  { className: 'tb-schedule-pill', title: item.cwd || '' },
                                  item.cwd ? baseName(item.cwd) : t('sops.scopeGlobalPill'),
                                ),
                                item.verify
                                  ? h('span', { className: 'tb-schedule-pill' }, t('schedules.failPolicy.' + (item.onVerifyFail || 'needs-user')))
                                  : null,
                              ),
                              h(
                                'div',
                                { className: 'tb-schedule-actions' },
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'tb-btn tb-btn-sm',
                                    disabled: busyNow,
                                    onClick: () => actions.toggleSopEnabled(item),
                                  },
                                  item.enabled ? t('schedules.pause') : t('schedules.enable'),
                                ),
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'tb-btn tb-btn-sm',
                                    disabled: busyNow,
                                    onClick: () => actions.editSop(item),
                                  },
                                  t('schedules.edit'),
                                ),
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'tb-btn tb-btn-sm tb-btn-danger',
                                    disabled: busyNow,
                                    onClick: () => actions.deleteSop(item.id),
                                  },
                                  t('schedules.delete'),
                                ),
                              ),
                            ),
                            (() => {
                              const previewGraph =
                                item.graph && Array.isArray(item.graph.nodes) && item.graph.nodes.length > 0
                                  ? item.graph
                                  : clientBuildDefaultSopGraph(item)
                              const ordered = sopGraphDisplayOrder(previewGraph)
                              const edgeLookup = new Map()
                              for (const edge of Array.isArray(previewGraph.edges) ? previewGraph.edges : []) {
                                edgeLookup.set(edge.from + '->' + edge.to, edge)
                              }
                              const chain = []
                              ordered.forEach((node, idx) => {
                                if (idx > 0) {
                                  const prev = ordered[idx - 1]
                                  const directEdge = edgeLookup.get(prev.id + '->' + node.id)
                                  const anyInEdge =
                                    directEdge ||
                                    (Array.isArray(previewGraph.edges)
                                      ? previewGraph.edges.find((e) => e.to === node.id)
                                      : null)
                                  const lbl = anyInEdge && anyInEdge.label ? String(anyInEdge.label) : ''
                                  const tone = sopEdgeTone(lbl)
                                  chain.push(
                                    h(
                                      'span',
                                      { key: 'arr-' + node.id, className: 'tb-flow-arrow', 'aria-hidden': 'true' },
                                      lbl ? h('span', { className: 'tb-flow-arrow-lbl', 'data-tone': tone }, lbl) : null,
                                      h(
                                        'svg',
                                        { width: 22, height: 12, viewBox: '0 0 22 12' },
                                        h('path', {
                                          d: 'M 1 6 L 17 6 M 13 2 L 18 6 L 13 10',
                                          fill: 'none',
                                          stroke: tone === 'fail' ? '#f59e0b' : tone === 'pass' ? '#10b981' : 'currentColor',
                                          strokeWidth: '1.6',
                                          strokeLinecap: 'round',
                                          strokeLinejoin: 'round',
                                        }),
                                      ),
                                    ),
                                  )
                                }
                                chain.push(
                                  h(
                                    'div',
                                    {
                                      key: node.id,
                                      className: 'tb-flow-chip',
                                      'data-kind': node.kind,
                                      title: node.body ? node.title + '：' + node.body : node.title,
                                    },
                                    h(
                                      'div',
                                      { className: 'tb-flow-chip-head' },
                                      h('span', { className: 'tb-flow-dot', 'data-kind': node.kind, 'aria-hidden': 'true' }),
                                      h('span', null, node.title),
                                    ),
                                    node.body
                                      ? h('div', { className: 'tb-flow-chip-sub' }, node.body)
                                      : null,
                                  ),
                                )
                              })
                              return h(
                                'div',
                                {
                                  className: 'tb-flow-strip',
                                  title: t('sops.openVisual'),
                                  onClick: () => {
                                    if (!busyNow && actions && typeof actions.editSop === 'function') actions.editSop(item)
                                  },
                                },
                                chain,
                              )
                            })(),
                          ),
                        ),
                      ),
                ]
              : [
                  renderScheduleForm(),
                  schedules.length === 0 && !draft
                    ? h(
                        'div',
                        { key: 'sched-empty', className: 'tb-schedule-empty' },
                        h('span', null, t('schedules.empty')),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'tb-btn tb-btn-sm tb-btn-primary',
                            onClick: () => {
                              if (actions && typeof actions.startNewSchedule === 'function') actions.startNewSchedule()
                            },
                          },
                          t('schedules.new'),
                        ),
                      )
                    : h(
                        'div',
                        { key: 'sched-list', className: 'tb-schedule-list' },
                        schedules.map((item) => {
                          const lastTaskObj =
                            item.lastTaskId ? allTasks.find((tk) => tk && tk.id === item.lastTaskId) || null : null
                          const lastStatus = lastTaskStatusInfo(t, lastTaskObj)
                          const linkedSop = item.sopId ? sopById.get(item.sopId) || null : null
                          const effectiveSteps = (linkedSop && linkedSop.steps) || item.steps || item.note || ''
                          const effectiveVerify = (linkedSop && linkedSop.verify) || item.verify || ''
                          const effectivePolicy = (linkedSop && linkedSop.onVerifyFail) || item.onVerifyFail || 'needs-user'
                          return h(
                            'article',
                            { key: item.id, className: 'tb-schedule-card', 'data-enabled': item.enabled ? 'true' : 'false' },
                            h(
                              'div',
                              { className: 'tb-schedule-top' },
                              h(
                                'div',
                                { className: 'tb-schedule-title-wrap' },
                                h('span', {
                                  className: 'tb-lead-dot',
                                  'data-status': item.enabled ? 'online' : 'offline',
                                  'aria-hidden': 'true',
                                }),
                                h('span', { className: 'tb-schedule-title' }, item.title),
                                h('span', { className: 'tb-schedule-pill', 'data-accent': 'true' }, formatScheduleCycle(t, item)),
                                h('span', { className: 'tb-schedule-pill' }, t('schedules.execMode.' + (item.executionMode || 'lead'))),
                                linkedSop
                                  ? h('span', { className: 'tb-schedule-pill', 'data-accent': 'true' }, t('schedules.sopBadge', { title: linkedSop.title }))
                                  : null,
                                effectiveVerify
                                  ? h('span', { className: 'tb-schedule-pill' }, t('schedules.failPolicy.' + effectivePolicy))
                                  : null,
                                isPlatform && item.cwd
                                  ? h('span', { className: 'tb-schedule-pill', title: item.cwd }, baseName(item.cwd))
                                  : null,
                              ),
                              h(
                                'div',
                                { className: 'tb-schedule-actions' },
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'tb-btn tb-btn-sm tb-btn-primary',
                                    disabled: busyNow,
                                    onClick: () => actions.runScheduleNow(item.id),
                                  },
                                  t('schedules.runNow'),
                                ),
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'tb-btn tb-btn-sm',
                                    disabled: busyNow,
                                    onClick: () => actions.toggleScheduleEnabled(item),
                                  },
                                  item.enabled ? t('schedules.pause') : t('schedules.enable'),
                                ),
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'tb-btn tb-btn-sm',
                                    disabled: busyNow,
                                    onClick: () => actions.editSchedule(item),
                                  },
                                  t('schedules.edit'),
                                ),
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'tb-btn tb-btn-sm tb-btn-danger',
                                    disabled: busyNow,
                                    onClick: () => actions.deleteSchedule(item.id),
                                  },
                                  t('schedules.delete'),
                                ),
                              ),
                            ),
                            effectiveSteps
                              ? h(
                                  'p',
                                  { className: 'tb-schedule-block' },
                                  h('span', { className: 'tb-schedule-block-tag' }, t('schedules.stepsTag')),
                                  effectiveSteps,
                                )
                              : null,
                            effectiveVerify
                              ? h(
                                  'p',
                                  { className: 'tb-schedule-block', 'data-kind': 'verify' },
                                  h('span', { className: 'tb-schedule-block-tag' }, t('schedules.verifyTag')),
                                  effectiveVerify,
                                )
                              : null,
                            h(
                              'div',
                              { className: 'tb-schedule-meta' },
                              h(
                                'span',
                                null,
                                item.enabled && item.nextRunAt
                                  ? t('schedules.nextRun', { time: formatClockShort(item.nextRunAt) })
                                  : t('schedules.paused'),
                              ),
                              h('span', null, t('schedules.runCount', { n: Number(item.runCount) || 0 })),
                              item.lastTaskId
                                ? lastTaskObj
                                  ? h(
                                      'button',
                                      {
                                        type: 'button',
                                        className: 'tb-linkbtn',
                                        onClick: () => actions.openDetail(lastTaskObj),
                                      },
                                      t('schedules.lastTask', { id: item.lastTaskId }),
                                    )
                                  : h('span', null, t('schedules.lastTask', { id: item.lastTaskId }))
                                : null,
                              lastStatus
                                ? h('span', { className: 'tb-schedule-status', 'data-tone': lastStatus.tone }, lastStatus.text)
                                : null,
                              item.lastSkipReason === 'active-task'
                                ? h('span', null, t('schedules.skippedActive'))
                                : item.lastSkipReason
                                  ? h('span', null, item.lastSkipReason)
                                  : null,
                            ),
                          )
                        }),
                      ),
                ],
          )
        }

        return { Banner, Col, Detail, LeadBar, NeedsColumn, SettingsPanel, SchedulesPanel, sessionCandidatesOf }
      }

      /* ── 看板页 ─────────────────────────────────────────────── */

      /**
       * 右侧栏里的看板 tab。窄栏（普通右栏）用「按状态分组的纵向 lane」，
       * 宽栏（全屏 / 拖宽）用四列看板；宽度用 ResizeObserver 量，量不到就按窄栏渲染。
       */
      function BoardTab(props) {
        const useTabInfo = props ? props.useTabInfo : undefined
        // 右栏 tab 是 session scope，宿主会传当前会话 id：任务记下它，派发时回到这个对话。
        // 同一个 id 也是「把当前对话设为主会话」（bind-main-session）的入参。
        const sessionId = props && typeof props.sessionId === 'string' ? props.sessionId : ''
        if (sessionId !== '') lastConversationSessionId = sessionId
        const tabInfo = (() => {
          if (typeof useTabInfo !== 'function') return null
          try {
            return useTabInfo()
          } catch (error) {
            return null
          }
        })()
        const [panelWidth, setPanelWidth] = useState(0)
        const rootRef = useRef(null)
        const [snap, setSnap] = useState(null)
        const [error, setError] = useState(null)
        const [failures, setFailures] = useState(0)
        const [busy, setBusy] = useState('')
        const [confirmDeleteId, setConfirmDeleteId] = useState(null)
        const [detailId, setDetailId] = useState(null)
        // t-71：详情浮层内的会话跳转失败提示（渲染在浮层内部；顶部横幅会被 .tb-detail-mask 遮住）。
        const [detailNotice, setDetailNotice] = useState(null)
        // v0.2.2「待你处理」：回答草稿 / 行内错误（详情浮层只读，不持有 state）。
        const [answerDraft, setAnswerDraft] = useState('')
        const [answerError, setAnswerError] = useState('')
        // createBoardPieces 的稳定 bind / 组件缓存（避免轮询刷新时组件重建导致浮层闪烁）
        const boardBindRef = useRef(null)
        const boardPiecesRef = useRef(null)
        const [notice, setNotice] = useState(null)
        // v0.7.2：操作反馈 Toast 自动消失（连续触发自动重置定时，不误清更新的提示）。
        useEffect(() => {
          if (!notice || !notice.text) return
          const ms = notice.tone === 'error' ? 5000 : notice.tone === 'warn' ? 4000 : 2800
          const timer = window.setTimeout(() => {
            setNotice((curr) => (curr === notice ? null : curr))
          }, ms)
          return () => {
            try {
              window.clearTimeout(timer)
            } catch {
              /* ignore */
            }
          }
        }, [notice])
        const [title, setTitle] = useState('')
        const [note, setNote] = useState('')
        const [dependsDraft, setDependsDraft] = useState('')
        const [showNote, setShowNote] = useState(false)
        const [activeView, setActiveView] = useState('board')
        const showSettings = activeView === 'settings'
        const showSchedules = activeView === 'schedules'
        const setShowSettings = (open) => setActiveView(open ? 'settings' : 'board')
        const closeSubpage = () => setActiveView('board')
        const [sopTab, setSopTab] = useState('sops')
        const [sopDraft, setSopDraft] = useState(null)
        const [sopEditorMode, setSopEditorMode] = useState('flow')
        const [sopSelectedNodeId, setSopSelectedNodeId] = useState('')
        const [sopConnectFrom, setSopConnectFrom] = useState('')
        const [sopConnectCursor, setSopConnectCursor] = useState(null)
        const sopDragRef = useRef(null)
        const sopDraftActive = sopDraft !== null
        useEffect(() => {
          if (!sopDraftActive || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
          const onMove = (event) => {
            const drag = sopDragRef.current
            if (!drag) return
            const dx = (Number(event.clientX) || 0) - drag.startClientX
            const dy = (Number(event.clientY) || 0) - drag.startClientY
            const nx = Math.max(12, Math.min(4000, Math.round(drag.origX + dx)))
            const ny = Math.max(12, Math.min(4000, Math.round(drag.origY + dy)))
            setSopDraft((prev) => {
              if (!prev || !prev.graph || !Array.isArray(prev.graph.nodes)) return prev
              let moved = false
              const nextNodes = prev.graph.nodes.map((n) => {
                if (n.id !== drag.nodeId) return n
                if (n.x === nx && n.y === ny) return n
                moved = true
                return Object.assign({}, n, { x: nx, y: ny })
              })
              if (!moved) return prev
              return Object.assign({}, prev, { graph: { nodes: nextNodes, edges: prev.graph.edges } })
            })
          }
          const onUp = () => {
            if (sopDragRef.current) sopDragRef.current = null
          }
          const onKey = (event) => {
            if (event && event.key === 'Escape') {
              setSopConnectFrom('')
              setSopConnectCursor(null)
            }
          }
          window.addEventListener('mousemove', onMove)
          window.addEventListener('mouseup', onUp)
          window.addEventListener('keydown', onKey)
          return () => {
            window.removeEventListener('mousemove', onMove)
            window.removeEventListener('mouseup', onUp)
            window.removeEventListener('keydown', onKey)
          }
        }, [sopDraftActive])
        const [scheduleDraft, setScheduleDraft] = useState(null)
        const [retentionDraft, setRetentionDraft] = useState('30')
        const [mcpMode, setMcpModeState] = useState('http')
        const [mcpCopyState, setMcpCopyState] = useState('')
        const mcpCopyTimerRef = useRef(0)
        // v0.7.0：DSH 可用模型目录（展开「设置」时懒加载）。
        const [modelCatalog, setModelCatalog] = useState([])
        // v0.5.4：「已归档」列默认隐藏，顶部按钮切换（组件本地 state，不写 config）。
        const [showArchive, setShowArchive] = useState(false)
        // v0.2.0：待提交的粘贴图片（{id, preview, ...}）与详情浮层的附件 data URL 缓存。
        const [attachments, setAttachments] = useState([])
        // 上传中的请求计数（不是布尔）：连续多次粘贴时，只有全部结束才解除提交禁用。
        const [uploadingCount, setUploadingCount] = useState(0)
        const [attachmentSources, setAttachmentSources] = useState({})
        const attachmentSourcesRef = useRef({})
        const [editing, setEditing] = useState(null)
        // v0.11.3：仅当前工作区存在 doing 卡片时启 1 秒本地时钟刷新运行耗时（走 ctx.interval，零额外 RPC）。
        const [clockMs, setClockMs] = useState(() => Date.now())
        const aliveRef = useRef(true)

        // 量右栏宽度：ResizeObserver 不可用（测试/老浏览器）时保持窄栏布局。
        useEffect(() => {
          const node = rootRef.current
          if (!node || typeof ResizeObserver === 'undefined') return undefined
          let alive = true
          const observer = new ResizeObserver((entries) => {
            if (!alive) return
            const entry = entries && entries[0]
            const width = entry && entry.contentRect ? entry.contentRect.width : node.clientWidth
            if (typeof width === 'number' && width > 0) setPanelWidth(Math.round(width))
          })
          observer.observe(node)
          if (typeof node.clientWidth === 'number' && node.clientWidth > 0) setPanelWidth(Math.round(node.clientWidth))
          return () => {
            alive = false
            try {
              observer.disconnect()
            } catch (error) {
              /* ignore */
            }
          }
        }, [])

        const refresh = useCallback(() => {
          return callRpc('snapshot', {}).then((res) => {
            if (!aliveRef.current) return res
            if (res.ok && res.value) {
              setSnap(res.value)
              setError(null)
              setFailures(0)
            } else {
              setError(res.error || { code: 'internal', message: 'no value' })
              setFailures((value) => value + 1)
            }
            return res
          })
        }, [])

        useEffect(() => {
          aliveRef.current = true
          refresh()
          return () => {
            aliveRef.current = false
          }
        }, [refresh])

        // 轮询：页面可见 2s，隐藏时跳过（回到可见会马上补一次）。
        useEffect(() => {
          let wasVisible = isDocVisible()
          const stop = every(() => {
            const visible = isDocVisible()
            if (!visible && wasVisible) {
              wasVisible = false
              return
            }
            wasVisible = visible
            if (!visible) return
            refresh()
          }, POLL_VISIBLE_MS)
          return () => stop()
        }, [refresh])

        const config = (snap && snap.config) || { pollEnabled: true, pollIntervalMs: 15000 }
        const allTasks = (snap && snap.tasks) || []
        const poll = (snap && snap.poll) || {}
        const agents = (snap && snap.agents) || []
        // v0.5.7：此刻 running 的会话（卡片「执行中」动画，宿主运行时视图）。
        const runningSessions = runningSessionSet(snap)
        const workspaces = (snap && snap.workspaces) || []
        const currentAgent = sessionId === '' ? null : agents.find((agent) => agent && agent.sessionId === sessionId) || null
        // 冷会话（历史会话）不在 agents 里：挂载后问宿主要一次它的工作区，提示才有「工作区：xxx」。
        const [sessionCwd, setSessionCwd] = useState('')
        const askedCwd = useRef(false)
        useEffect(() => {
          if (askedCwd.current || sessionId === '') return
          askedCwd.current = true
          callRpc('session-info', { sessionId })
            .then((res) => {
              const info = res && res.ok === true ? res.value : null
              if (info && typeof info.cwd === 'string' && info.cwd !== '') setSessionCwd(info.cwd)
            })
            .catch(() => {})
        }, [sessionId])
        const cwdForHint = (currentAgent && currentAgent.cwd) || sessionCwd
        const currentWorkspace = cwdForHint ? baseName(cwdForHint) : ''
        // 右栏 = 本工作区看板：只显示 cwd 与当前工作区相同（归一化比较）的任务；
        // 工作区未知（历史会话 / 缺 cwd）时给说明条并显示空看板。
        const workspaceTitle = cwdForHint ? workspaceTitleOf(workspaces, cwdForHint) : ''
        // v0.2.2（§1.9）/ v0.5.4：提问卡 + 阻塞卡统一进「待处理」列（与平台看板同一口径），
        // 不再有顶部固定条，也不在普通状态列 / lane 里重复。
        const workspaceTasks = tasksForWorkspace(allTasks, cwdForHint, sessionId)
        const hasDoingForClock = workspaceTasks.some(
          (item) => item && item.status === 'doing' && (item.startedAt || item.updatedAt || item.createdAt),
        )
        useEffect(() => {
          if (!hasDoingForClock) return undefined
          setClockMs(Date.now())
          return every(() => {
            if (aliveRef.current) setClockMs(Date.now())
          }, 1000)
        }, [hasDoingForClock])
        const attention = attentionTasks(workspaceTasks)
        const attentionPlain = withoutAttention(workspaceTasks)
        // v0.5.4：「已归档」列默认隐藏，顶部按钮切换（状态只在本组件，不写 config）。
        const archivedCount = attentionPlain.filter((task) => task && task.status === 'archived').length
        const tasks = showArchive
          ? attentionPlain
          : attentionPlain.filter((task) => !task || task.status !== 'archived')
        // 这里的 plainTasks 只服务「组长对话」兜底与「无归属任务」提示，不是渲染用的列数据
        // （列数据是上面的 attention / tasks，已按「待处理」列口径扣掉提问卡 + 阻塞卡）。
        const plainTasks = withoutNeedsUser(allTasks)
        // 有些旧任务/别的会话建的任务没有 cwd，本面板按设计不显示；给个去处，避免「任务凭空消失」。
        const detailTask = detailId ? allTasks.find((task) => task && task.id === detailId) || null : null
        const doingAll = plainTasks.filter((task) => task && task.status === 'doing')
        const fallbackDispatchSessionId =
          poll && poll.lastDispatchSessionId && (poll.lastDispatchTaskId || doingAll.length === 1) ? poll.lastDispatchSessionId : ''
        const unboundElsewhere = plainTasks.filter(
          (task) => task && !task.cwd && task.status !== 'archived' && task.sessionId !== sessionId,
        ).length
        const groups = groupTasks(tasks)
        // v0.5.4：隐藏归档时连「已归档」列一起不渲染（不留空列）。
        const visibleStatuses = showArchive ? STATUS_ORDER : STATUS_ORDER.filter((status) => status !== 'archived')
        const preset = (snap && snap.preset) || null
        // v0.2.0 组长条：leads 是运行时视图（组长启停 / 忙闲不 bump revision），每次渲染都读最新值；
        // 右栏只列当前看板可见任务（含待你处理）涉及的工作区，没组长的补「创建组长」入口。
        const leads = (snap && snap.leads) || null
        const leadRows = workspaceLeadRows(leads, taskWorkspaceCwds(workspaceTasks, cwdForHint), { all: false })

        /** 统一执行一次写操作：忙态 + 错误提示 + 成功后刷新。 */
        const run = useCallback(
          async (key, call, successText) => {
            setBusy(key)
            try {
              const res = await call()
              if (!res.ok) {
                setNotice({ tone: 'error', text: errorText(t, res.error) })
                return null
              }
              setNotice(successText ? { tone: 'ok', text: successText } : null)
              await refresh()
              return res.value
            } finally {
              if (aliveRef.current) setBusy('')
            }
          },
          [refresh],
        )

        function submitTask() {
          // 上传中（计数 > 0）不提交：Enter 与按钮共用同一闸门，避免 note 里只有一半附件引用。
          if (isUploading(uploadingCount)) return
          const trimmedTitle = title.trim()
          if (trimmedTitle === '') {
            setNotice({ tone: 'warn', text: t('composer.empty') })
            return
          }
          // 客户端预检：note 里不同附件引用 > 8 时给具体提示（与服务端 bad-request 文案同源，§2.1）。
          const limitText = noteAttachmentLimitText(t, note)
          if (limitText !== '') {
            setNotice({ tone: 'error', text: limitText })
            return
          }
          const payload = { title: trimmedTitle }
          if (note.trim() !== '') payload.note = note.trim()
          if (dependsDraft.trim() !== '') payload.dependsOn = dependsDraft.trim()
          if (sessionId !== '') payload.sessionId = sessionId
          run('add', () => callRpc('add-task', payload)).then((value) => {
            if (!value) return
            setTitle('')
            setNote('')
            setDependsDraft('')
            setShowNote(false)
            setAttachments([])
          })
        }

        function updateTask(id, patch, successText) {
          run('update:' + id, () => callRpc('update-task', Object.assign({ id }, patch)), successText)
        }

        function removeTask(task) {
          // 二次确认由卡片上的按钮承担（见 Card 的 confirmingDelete），这里不再弹原生 confirm。
          setConfirmDeleteId(null)
          run('delete:' + task.id, () => callRpc('delete-task', { id: task.id }))
        }

        /** 第一次点「删除」只把按钮变成「确认删除」，再点一次才真删。 */
        function requestDelete(task) {
          if (confirmDeleteId === task.id) {
            removeTask(task)
            return
          }
          setConfirmDeleteId(task.id)
        }

        function dispatchNow(task) {
          run('dispatch:' + task.id, () => callRpc('dispatch-now', { id: task.id })).then((value) => {
            if (!value) return
            if (value.dispatched) {
              setNotice({ tone: 'ok', text: t('action.dispatched', { session: shortSession(value.sessionId) }) })
            } else {
              const reason = (poll && poll.lastSkipReason) || value.reason || ''
              setNotice({ tone: 'warn', text: t('poll.skip.' + reason) === 'poll.skip.' + reason ? reason : t('poll.skip.' + reason) })
            }
          })
        }

        function dispatchAll(todos) {
          const items = Array.isArray(todos) ? todos.filter((task) => task && task.status === 'todo') : []
          if (items.length === 0) return
          if (items.length === 1) {
            dispatchNow(items[0])
            return
          }
          run('dispatchAll', async () => {
            let lastRes = { ok: true, value: null }
            let lastDispatched = null
            for (const task of items) {
              const res = await callRpc('dispatch-now', { id: task.id })
              lastRes = res
              if (!res.ok) return res
              if (res.value && res.value.dispatched) lastDispatched = res.value
            }
            return lastDispatched ? { ok: true, value: lastDispatched } : lastRes
          }).then((value) => {
            if (!value) return
            if (value.dispatched) {
              setNotice({ tone: 'ok', text: t('action.dispatched', { session: shortSession(value.sessionId) }) })
            } else {
              const reason = (poll && poll.lastSkipReason) || value.reason || ''
              setNotice({ tone: 'warn', text: t('poll.skip.' + reason) === 'poll.skip.' + reason ? reason : t('poll.skip.' + reason) })
            }
          })
        }

        function refreshNow() {
          setBusy('refresh')
          refresh().finally(() => {
            if (aliveRef.current) setBusy('')
          })
        }

        /**
         * v0.2.2（§1.9）：提交回答。不用 run()：错误要显示在详情浮层的回答区（而不是顶部条），
         * 失败时不关闭浮层、不丢输入；成功后关闭浮层、清草稿并刷新看板。
         */
        function submitAnswer(taskId) {
          const answer = String(answerDraft || '').trim()
          if (answer === '') {
            setAnswerError(t('needsUser.answerEmpty'))
            return
          }
          if (answer.length > 1000) {
            setAnswerError(t('needsUser.answerTooLong', { max: 1000 }))
            return
          }
          setAnswerError('')
          setBusy('answer:' + taskId)
          callRpc('answer-task', { id: taskId, answer }).then((res) => {
            if (!aliveRef.current) return
            setBusy('')
            if (!res.ok) {
              setAnswerError(t('needsUser.answerFailed', { message: errorText(t, res.error) }))
              return
            }
            setAnswerDraft('')
            setAnswerError('')
            setDetailId(null)
            setNotice({ tone: 'ok', text: t('needsUser.answerOk') })
            refresh()
          })
        }

        function setConfig(patch) {
          run('config', () => callRpc('set-config', patch))
        }

        function loadModelCatalog() {
          callRpc('list-models', {})
            .then((res) => {
              if (!aliveRef.current) return
              if (res && res.ok && res.value && Array.isArray(res.value.groups)) setModelCatalog(res.value.groups)
            })
            .catch(() => {
              /* list-models 不可用时静默保持空目录 */
            })
        }

        function switchWorkerModel(encodedValue, interruptRunning, reasoningEffort) {
          const raw = typeof encodedValue === 'string' ? encodedValue.trim() : ''
          if (raw === '') {
            run('config', () => callRpc('switch-worker-model', { clear: true }), t('settings.workerModelCleared'))
            return
          }
          let pair = null
          try {
            pair = JSON.parse(raw)
          } catch {
            return
          }
          if (!Array.isArray(pair) || pair.length < 2) return
          const provider = String(pair[0] || '').trim()
          const model = String(pair[1] || '').trim()
          if (provider === '' || model === '') return
          const effort = typeof reasoningEffort === 'string' ? reasoningEffort.trim() : ''
          const payload = {
            provider,
            model,
            interruptRunning: interruptRunning === true,
          }
          if (effort !== '') payload.reasoningEffort = effort
          run('config', () => callRpc('switch-worker-model', payload)).then((value) => {
            if (!aliveRef.current || !value) return
            const label = effort !== '' ? provider + '/' + model + ' (' + effort + ')' : provider + '/' + model
            setNotice({
              tone: 'ok',
              text: t('settings.workerModelApplied', {
                model: label,
                applied: Number(value.applied) || 0,
                interrupted: Number(value.interrupted) || 0,
              }),
            })
          })
        }

        function toggleSettings() {
          const currentMinutes =
            config && typeof config.archiveRetentionMinutes === 'number' ? config.archiveRetentionMinutes : 30
          if (!showSettings) {
            setRetentionDraft(String(currentMinutes))
            loadModelCatalog()
          }
          setActiveView(showSettings ? 'board' : 'settings')
        }

        function toggleSchedules() {
          setActiveView(showSchedules ? 'board' : 'schedules')
        }

        function startNewSchedule(defaultCwd) {
          setScheduleDraft({
            id: '',
            title: '',
            sopId: '',
            steps: '',
            verify: '',
            onVerifyFail: 'needs-user',
            note: '',
            cwd: typeof defaultCwd === 'string' ? defaultCwd : '',
            kind: 'interval',
            intervalMinutes: '30',
            dailyTime: '09:00',
            executionMode: 'lead',
            skipIfActive: true,
          })
        }

        function editSchedule(item) {
          if (!item) return
          setScheduleDraft({
            id: item.id || '',
            title: item.title || '',
            sopId: item.sopId || '',
            steps: item.steps || item.note || '',
            verify: item.verify || '',
            onVerifyFail: item.onVerifyFail || 'needs-user',
            note: item.steps ? item.note || '' : '',
            cwd: item.cwd || '',
            kind: item.kind === 'daily' ? 'daily' : 'interval',
            intervalMinutes: String(item.intervalMinutes || 30),
            dailyTime: item.dailyTime || '09:00',
            executionMode: item.executionMode === 'direct-worker' ? 'direct-worker' : 'lead',
            skipIfActive: item.skipIfActive !== false,
          })
        }

        function startNewSop(defaultCwd) {
          const starter = buildStarterSopGraph()
          setSopEditorMode('flow')
          setSopSelectedNodeId(starter.nodes[0] ? starter.nodes[0].id : '')
          setSopConnectFrom('')
          setSopConnectCursor(null)
          sopDragRef.current = null
          setSopDraft({
            id: '',
            title: '',
            when: '',
            steps: '',
            verify: '',
            onVerifyFail: 'needs-user',
            global: !defaultCwd,
            cwd: typeof defaultCwd === 'string' ? defaultCwd : '',
            graph: starter,
          })
        }

        function editSop(item) {
          if (!item) return
          const g =
            item.graph && Array.isArray(item.graph.nodes) && item.graph.nodes.length > 0
              ? cloneSopGraph(item.graph)
              : clientBuildDefaultSopGraph(item)
          setSopEditorMode('flow')
          setSopSelectedNodeId(g && g.nodes[0] ? g.nodes[0].id : '')
          setSopConnectFrom('')
          setSopConnectCursor(null)
          sopDragRef.current = null
          setSopDraft({
            id: item.id || '',
            title: item.title || '',
            when: item.when || '',
            steps: item.steps || '',
            verify: item.verify || '',
            onVerifyFail: item.onVerifyFail || 'needs-user',
            global: !item.cwd,
            cwd: item.cwd || '',
            graph: g,
          })
        }

        function patchSopDraft(patch) {
          setSopDraft((prev) => (prev ? Object.assign({}, prev, patch) : prev))
        }

        function cancelSopDraft() {
          setSopDraft(null)
          setSopConnectFrom('')
          setSopConnectCursor(null)
          sopDragRef.current = null
        }

        const sopFlowActions = createSopFlowHandlers({
          getDraft: () => sopDraft,
          setSopDraft,
          setSopEditorMode,
          setSopSelectedNodeId,
          setSopConnectFrom,
          setSopConnectCursor,
          sopDragRef,
          getSelectedNodeId: () => sopSelectedNodeId,
          getConnectFrom: () => sopConnectFrom,
          t,
          setUploadingCount,
          setNotice,
        })

        function onSopStepsPaste(event) {
          return handleNotePaste(event, {
            t,
            setNote: (updater) =>
              setSopDraft((prev) => {
                if (!prev) return prev
                const nextSteps = typeof updater === 'function' ? updater(prev.steps || '') : updater
                return Object.assign({}, prev, { steps: nextSteps })
              }),
            setPending: () => {},
            beginUpload: () => setUploadingCount((n) => n + 1),
            endUpload: () => setUploadingCount((n) => Math.max(0, n - 1)),
            setNotice,
          })
        }

        function toggleSopEnabled(item) {
          if (!item) return
          run('sop', () => callRpc('update-sop', { id: item.id, enabled: !item.enabled }), t('sops.saved'))
        }

        function deleteSopAction(id) {
          run('sop', () => callRpc('delete-sop', { id }), t('sops.deleted'))
        }

        function stopWorkerAction(id) {
          run('stop:' + id, () => callRpc('stop-worker', { id }), t('detail.stoppedOk'))
        }

        function mergeWorktreeAction(id, discardOnly) {
          run(
            'wt:' + id,
            () => callRpc('merge-worktree', { id, cleanup: true, discardOnly: discardOnly === true }),
          ).then((value) => {
            if (!aliveRef.current || !value) return
            if (value.conflict) {
              const msg = { tone: 'warn', text: value.summary || t('card.worktreeConflict') }
              setNotice(msg)
              setDetailNotice(msg)
            } else {
              setDetailNotice(null)
              setNotice({
                tone: 'ok',
                text: value.summary || (discardOnly ? t('detail.worktreeDiscarded') : t('detail.worktreeMerged')),
              })
            }
          })
        }

        function patchScheduleDraft(patch) {
          setScheduleDraft((prev) => (prev ? Object.assign({}, prev, patch) : prev))
        }

        function cancelScheduleDraft() {
          setScheduleDraft(null)
        }

        function onScheduleNotePaste(event) {
          return handleNotePaste(event, {
            t,
            setNote: (updater) =>
              setScheduleDraft((prev) => {
                if (!prev) return prev
                const nextSteps = typeof updater === 'function' ? updater(prev.steps || '') : updater
                return Object.assign({}, prev, { steps: nextSteps })
              }),
            setPending: () => {},
            beginUpload: () => setUploadingCount((n) => n + 1),
            endUpload: () => setUploadingCount((n) => Math.max(0, n - 1)),
            setNotice,
          })
        }

        function toggleScheduleEnabled(item) {
          if (!item) return
          run('schedule', () => callRpc('update-schedule', { id: item.id, enabled: !item.enabled }), t('schedules.saved'))
        }

        function runScheduleNow(id) {
          run('schedule', () => callRpc('run-schedule', { id })).then((value) => {
            if (!aliveRef.current || !value) return
            const taskId = value.task && value.task.id ? value.task.id : id
            setNotice({ tone: 'ok', text: t('schedules.triggered', { id: taskId }) })
          })
        }

        function deleteScheduleAction(id) {
          run('schedule', () => callRpc('delete-schedule', { id }), t('schedules.deleted'))
        }

        function saveArchiveRetention(rawMinutes) {
          const raw = rawMinutes !== undefined ? String(rawMinutes) : String(retentionDraft || '').trim()
          const parsed = Number(raw)
          if (raw === '' || !Number.isFinite(parsed) || parsed < 0 || parsed > 10080) {
            setNotice({ tone: 'warn', text: t('settings.archiveInvalid') })
            return
          }
          const minutes = Math.round(parsed)
          setRetentionDraft(String(minutes))
          run('config', () => callRpc('set-config', { archiveRetentionMinutes: minutes }), t('settings.saved'))
        }

        function checkStaleCards() {
          const scopeCwd =
            typeof cwdForHint === 'string' && cwdForHint !== ''
              ? cwdForHint
              : typeof filterPath === 'string' && filterPath !== ''
                ? filterPath
                : ''
          const payload = scopeCwd !== '' ? { cwd: scopeCwd } : {}
          run('staleCheck', () => callRpc('check-stale-cards', payload)).then((value) => {
            if (!aliveRef.current || !value) return
            if (value.nudged > 0) {
              setNotice({ tone: 'ok', text: t('settings.staleCheckNudged', { n: value.nudged }) })
            } else if (value.idle > 0 && value.skippedBusyLeads > 0) {
              setNotice({ tone: 'warn', text: t('settings.staleCheckBusy', { n: value.idle }) })
            } else if (value.idle > 0 && value.offlineLeads > 0) {
              setNotice({ tone: 'warn', text: t('settings.staleCheckOffline', { n: value.idle }) })
            } else {
              setNotice({ tone: 'ok', text: t('settings.staleCheckClean') })
            }
          })
        }

        function archiveDone() {
          run('archiveDone', () => callRpc('archive-done', {})).then((value) => {
            if (value && value.archived > 0) setNotice({ tone: 'ok', text: t('action.archived', { n: value.archived }) })
          })
        }

        function startEdit(task) {
          const initialDependsOn = Array.isArray(task.dependsOn) ? task.dependsOn.join(', ') : ''
          setEditing({
            id: task.id,
            title: task.title,
            note: task.note || '',
            dependsOn: initialDependsOn,
            initialDependsOn,
          })
        }

        function saveEdit() {
          if (!editing) return
          const trimmedTitle = String(editing.title || '').trim()
          if (trimmedTitle === '') {
            setNotice({ tone: 'warn', text: t('composer.empty') })
            return
          }
          // 编辑备注同样受单任务 8 个附件引用的限制（文本里手写的引用也算）。
          const limitText = noteAttachmentLimitText(t, editing.note)
          if (limitText !== '') {
            setNotice({ tone: 'error', text: limitText })
            return
          }
          const patch = { title: trimmedTitle, note: String(editing.note || '').trim() }
          const rawDeps = String(editing.dependsOn || '').trim()
          const initDeps = String(editing.initialDependsOn || '').trim()
          if (rawDeps !== initDeps) {
            patch.dependsOn = rawDeps === '' ? [] : rawDeps
          }
          updateTask(editing.id, patch)
          setEditing(null)
        }

        /** 备注粘贴：有图片就走上传 + 短引用；没有图片返回 false（保持默认文本粘贴）。 */
        function onNotePaste(event) {
          return handleNotePaste(event, {
            t,
            setNote,
            setPending: setAttachments,
            beginUpload: () => setUploadingCount((value) => value + 1),
            endUpload: () => setUploadingCount((value) => Math.max(0, value - 1)),
            setNotice,
          })
        }

        /** 移除一张待提交图片：缩略图与 note 里的引用一起删。 */
        function removePendingAttachment(id) {
          setAttachments((prev) => prev.filter((item) => item.id !== id))
          setNote((prev) => removeAttachmentRef(prev, id))
        }

        /* ── 跳到关联会话（v0.2.4）：失败不再静默 ─────────── */
        /**
         * 统一反馈：能打开就跳转，打不开就出 warn 横幅（`setNotice`，§5.2）。
         * 返回底层结果，便于把纯逻辑与 UI 拆开测试。
         *
         * t-71：浮层开着时把提示交给浮层（`detailNotice`）渲染——`.tb-detail-mask` 是 z-index:9000
         * 的全屏遮罩，看板顶部横幅在它下面，用户看不见。成功跳转顺带清掉上一次的会话失败提示；
         * `kind:'session'` 标记保证只清自己设的提示，不误清「派发成功」「已归档」等其它通知。
         * v0.2.9：回退到别的会话（`options.fallback`）算成功但不静默——照样出 warn。
         */
        function reportSessionFailure(result, candidates, options) {
          if (result && result.ok && !(options && options.fallback === true)) {
            setNotice((prev) => (prev && prev.kind === 'session' ? null : prev))
            setDetailNotice((prev) => (prev && prev.kind === 'session' ? null : prev))
            return result
          }
          // v0.5.10：只剩当前会话不是失败（不用警告色），给中性 info 色；其它失败仍 warn。
          const tone = result && result.reason === 'current' ? 'ok' : 'warn'
          const item = { tone, text: sessionFailureText(t, result, candidates, options), kind: 'session' }
          if (detailId !== null) {
            setDetailNotice(item)
            setNotice((prev) => (prev && prev.kind === 'session' ? null : prev))
          } else {
            setNotice(item)
          }
          return result
        }

        /** 单个会话 id 的跳转（组长条 / 详情「关联对话」用）。 */
        function openSessionAction(sessionId) {
          return reportSessionFailure(openSessionById(sessionId), [sessionId])
        }

        /**
         * 任务卡片的「对话」：按候选链（workerSessionId → worker → 组长 → 发起 → poll 兜底）
         * 试到第一个能打开的；回退 / 只剩当前会话时都给可见提示（v0.2.9）。
         * 当前会话用本看板绑定的 `sessionId`（右栏 tab 的会话 scope）。
         */
        function openChatAction(task) {
          const pieces = boardPiecesRef.current
          const candidates = pieces && typeof pieces.sessionCandidatesOf === 'function' ? pieces.sessionCandidatesOf(task) : []
          const outcome = chatOpenOutcome(candidates, sessionId)
          return reportSessionFailure(outcome.result, candidates, { fallback: outcome.fallback })
        }

        /* ── 组长条动作（v0.2.0）────────────────────────────────── */
        // 三个新 RPC：bind-main-session {sessionId} / clear-main-session {} / ensure-workspace-lead {cwd}。
        // 失败走 run() 的顶部错误条（errorText），不乐观更新、不崩。
        const leadActions = {
          bindMain: () => {
            if (sessionId === '') return
            run('lead:bind', () => callRpc('bind-main-session', { sessionId }), t('lead.bindOk'))
          },
          clearMain: () => run('lead:clear', () => callRpc('clear-main-session', {}), t('lead.clearOk')),
          ensureLead: (cwd) => {
            if (typeof cwd !== 'string' || cwd === '') return
            run('lead:ensure', () => callRpc('ensure-workspace-lead', { cwd }), t('lead.ensureOk'))
          },
          openSession: (sessionIdToOpen) => openSessionAction(sessionIdToOpen),
        }

        /* ── 子组件（与平台看板共用）──────────────────────────── */
        // 组件身份保持稳定：bind 存在 ref 里，每次渲染只更新字段；pieces 只创建一次。
        // 否则轮询每 2s 刷新都会换掉组件类型 → React 卸载重建 → 详情浮层闪一下、滚动位置丢。
        const boardActions = {
            updateTask,
            dispatchNow,
            dispatchAll,
            removeTask,
            requestDelete,
            isConfirmingDelete: (id) => confirmDeleteId === id,
            openDetail: (task) => {
              if (task) loadTaskAttachments(task, attachmentSourcesRef, setAttachmentSources)
              // v0.2.2：换一条任务就清掉上一条的回答草稿 / 错误，避免答案串台。
              setAnswerDraft('')
              setAnswerError('')
              // t-71：上一条任务的会话失败提示也不带到新浮层。
              setDetailNotice(null)
              setDetailId(task.id)
            },
            // 「对话」按钮传目标会话 id；仍兼容传任务对象的旧调用（取 dispatched → creator）。
            // 失败（目标会话已关闭 / 服务缺失）出 warn 提示，不再只 console.warn（v0.2.4）。
            openSession: (target) => {
              if (typeof target === 'string') return openSessionAction(target)
              const candidates = target ? [target.dispatchedSessionId, target.sessionId] : []
              return reportSessionFailure(openFirstAvailable(candidates), candidates)
            },
            // 卡片「对话」专用：worker 打不开时回退组长 / 发起会话（候选链见 sessionCandidatesOf）。
            openChat: (task) => openChatAction(task),
            startEdit,
            saveEdit,
            setEditing,
            archiveDone,
            // v0.2.2「待你处理」：回答草稿由看板持有，浮层通过 bind.actions 读写。
            setAnswerDraft,
            submitAnswer,
            setConfig,
            toggleSettings,
            setShowSettings,
            setRetentionDraft,
            saveArchiveRetention,
            checkStaleCards,
            stopWorker: stopWorkerAction,
            mergeWorktree: mergeWorktreeAction,
            setSopTab,
            editSop,
            patchSopDraft,
            cancelSopDraft,
            onSopStepsPaste,
            toggleSopEnabled,
            deleteSop: deleteSopAction,
            ...sopFlowActions,
            switchWorkerModel,
            setMcpMode: (mode) => {
              setMcpModeState(mode)
              setMcpCopyState('')
            },
            notifyMcpCopy: (tag) => {
              setMcpCopyState(tag)
              try {
                if (mcpCopyTimerRef.current) window.clearTimeout(mcpCopyTimerRef.current)
                mcpCopyTimerRef.current = window.setTimeout(() => setMcpCopyState(''), 2000)
              } catch {
                /* ignore */
              }
            },
            closeSubpage,
            startNewSchedule: () => startNewSchedule(cwdForHint || ''),
            startNewSop: () => startNewSop(cwdForHint || ''),
            saveSop: () => {
              if (!sopDraft) return
              const cleanTitle = String(sopDraft.title || '').trim()
              if (cleanTitle === '') {
                setNotice({ tone: 'warn', text: t('sops.titleRequired') })
                return
              }
              const useGraph =
                sopEditorMode === 'flow' &&
                sopDraft.graph &&
                Array.isArray(sopDraft.graph.nodes) &&
                sopDraft.graph.nodes.length > 0
              const compiled = useGraph ? clientCompileSopGraph(sopDraft.graph) : null
              const payload = {
                title: cleanTitle,
                when: compiled ? compiled.when : String(sopDraft.when || ''),
                steps: compiled ? compiled.steps : String(sopDraft.steps || ''),
                verify: compiled ? compiled.verify : String(sopDraft.verify || ''),
                onVerifyFail: sopDraft.onVerifyFail || 'needs-user',
                global: sopDraft.global === true,
              }
              if (useGraph) payload.graph = sopDraft.graph
              if (sopDraft.id) {
                if (!payload.global) payload.cwd = sopDraft.cwd || cwdForHint || null
                run('sop', () => callRpc('update-sop', Object.assign({ id: sopDraft.id }, payload)), t('sops.saved')).then((ok) => {
                  if (aliveRef.current && ok) cancelSopDraft()
                })
              } else {
                if (!payload.global && cwdForHint) payload.cwd = cwdForHint
                if (!payload.global && sessionId) payload.sessionId = sessionId
                run('sop', () => callRpc('add-sop', payload), t('sops.saved')).then((ok) => {
                  if (aliveRef.current && ok) cancelSopDraft()
                })
              }
            },
            editSchedule,
            patchScheduleDraft,
            cancelScheduleDraft,
            onScheduleNotePaste,
            toggleScheduleEnabled,
            runScheduleNow,
            deleteSchedule: deleteScheduleAction,
            saveSchedule: () => {
              if (!scheduleDraft) return
              const cleanTitle = String(scheduleDraft.title || '').trim()
              if (cleanTitle === '') {
                setNotice({ tone: 'warn', text: t('schedules.titleRequired') })
                return
              }
              const kind = scheduleDraft.kind === 'daily' ? 'daily' : 'interval'
              const mins = Number(scheduleDraft.intervalMinutes)
              if (kind === 'interval' && (!Number.isFinite(mins) || mins < 1 || mins > 10080)) {
                setNotice({ tone: 'warn', text: t('schedules.intervalInvalid') })
                return
              }
              const payload = {
                title: cleanTitle,
                sopId: String(scheduleDraft.sopId || '').trim(),
                steps: String(scheduleDraft.steps || ''),
                verify: String(scheduleDraft.verify || ''),
                onVerifyFail: scheduleDraft.onVerifyFail || 'needs-user',
                note: String(scheduleDraft.note || ''),
                kind,
                intervalMinutes: kind === 'interval' ? Math.round(mins) : 30,
                dailyTime: String(scheduleDraft.dailyTime || '09:00'),
                executionMode: scheduleDraft.executionMode === 'direct-worker' ? 'direct-worker' : 'lead',
                skipIfActive: scheduleDraft.skipIfActive !== false,
              }
              if (scheduleDraft.id) {
                run('schedule', () => callRpc('update-schedule', Object.assign({ id: scheduleDraft.id }, payload)), t('schedules.saved')).then((ok) => {
                  if (aliveRef.current && ok) setScheduleDraft(null)
                })
              } else {
                if (cwdForHint) payload.cwd = cwdForHint
                if (sessionId) payload.sessionId = sessionId
                run('schedule', () => callRpc('add-schedule', payload), t('schedules.saved')).then((ok) => {
                  if (aliveRef.current && ok) setScheduleDraft(null)
                })
              }
            },
        }
        const allSops = Array.isArray(snap && snap.sops) ? snap.sops : []
        const visibleSops =
          cwdForHint === ''
            ? allSops
            : allSops.filter((item) => item && (!item.cwd || samePath(item.cwd, cwdForHint)))
        const allSchedules = Array.isArray(snap && snap.schedules) ? snap.schedules : []
        const visibleSchedules =
          cwdForHint === ''
            ? allSchedules
            : allSchedules.filter((item) => item && (!item.cwd || samePath(item.cwd, cwdForHint)))
        const enabledScheduleCount = visibleSchedules.filter((item) => item && item.enabled !== false).length
        if (boardBindRef.current === null) {
          boardBindRef.current = {
            t,
            busy: '',
            editing: null,
            actions: boardActions,
            fallbackDispatchSessionId: '',
            lastDispatchTaskId: '',
            leads: null,
            leadRows: [],
            currentSessionId: '',
            leadActions,
          }
        }
        boardBindRef.current.t = t
        boardBindRef.current.busy = busy
        boardBindRef.current.editing = editing
        boardBindRef.current.actions = boardActions
        boardBindRef.current.attachmentOf = (id) => attachmentSources[id] || null
        boardBindRef.current.fallbackDispatchSessionId = fallbackDispatchSessionId
        boardBindRef.current.lastDispatchTaskId = (poll && poll.lastDispatchTaskId) || ''
        // 组长条字段每次都刷新：leads 是运行时视图，revision 不变也会变。
        boardBindRef.current.leads = leads
        boardBindRef.current.leadRows = leadRows
        boardBindRef.current.currentSessionId = sessionId
        boardBindRef.current.leadActions = leadActions
        // v0.2.2「待处理」：回答草稿（每次渲染都刷新；v0.5.4 起无顶部条，任务列表直接从 bind.allTasks 派生）。
        boardBindRef.current.allTasks = allTasks
        boardBindRef.current.config = config
        boardBindRef.current.showSettings = showSettings
        boardBindRef.current.showSchedules = showSchedules
        boardBindRef.current.sops = visibleSops
        boardBindRef.current.sopTab = sopTab
        boardBindRef.current.sopDraft = sopDraft
        boardBindRef.current.sopEditorMode = sopEditorMode
        boardBindRef.current.sopSelectedNodeId = sopSelectedNodeId
        boardBindRef.current.sopConnectFrom = sopConnectFrom
        boardBindRef.current.sopConnectCursor = sopConnectCursor
        boardBindRef.current.schedules = visibleSchedules
        boardBindRef.current.scheduleDraft = scheduleDraft
        boardBindRef.current.isPlatform = false
        boardBindRef.current.workspaceOptions = []
        boardBindRef.current.retentionDraft = retentionDraft
        boardBindRef.current.answerDraft = answerDraft
        boardBindRef.current.answerError = answerError
        // v0.5.7：卡片「执行中」动画的 running 会话集合（每次渲染刷新，2s 轮询跟上状态）。
        boardBindRef.current.runningSessions = runningSessions
        // v0.6.1：运行时自动探测的 MCP 接入元信息（设置面板一键复制用）。
        boardBindRef.current.mcp = snap && snap.mcp ? snap.mcp : null
        boardBindRef.current.mcpMode = mcpMode
        boardBindRef.current.mcpCopyState = mcpCopyState
        // v0.7.0：全局 Worker 模型目录与重试中会话视图（设置面板 + 卡片警示条用）。
        boardBindRef.current.modelCatalog = modelCatalog
        boardBindRef.current.retryingSessions =
          snap && snap.retryingSessions && typeof snap.retryingSessions === 'object' ? snap.retryingSessions : {}
        boardBindRef.current.sessionModels =
          snap && snap.sessionModels && typeof snap.sessionModels === 'object' ? snap.sessionModels : {}
        boardBindRef.current.clockMs = clockMs
        if (boardPiecesRef.current === null) boardPiecesRef.current = createBoardPieces(boardBindRef.current)
        const Banner = boardPiecesRef.current.Banner
        const Col = boardPiecesRef.current.Col
        const Detail = boardPiecesRef.current.Detail
        const LeadBar = boardPiecesRef.current.LeadBar
        const NeedsColumn = boardPiecesRef.current.NeedsColumn
        const SettingsPanel = boardPiecesRef.current.SettingsPanel
        const SchedulesPanel = boardPiecesRef.current.SchedulesPanel

        /* ── 顶部状态文案 ─────────────────────────────────────── */

        const intervalText = fmtInterval(config.pollIntervalMs)
        const busyNow = busy !== ''
        const skipReason = poll.lastSkipReason || ''
        const skipKey = 'poll.skip.' + skipReason
        const skipText = skipReason === '' ? '' : t(skipKey) === skipKey ? skipReason : t(skipKey)

        // 三档布局：窄栏纵向 lane / 中等宽度两列 / 宽敞（全屏或拖宽）四列。
        const fullscreen = !!(tabInfo && tabInfo.sidebar && tabInfo.sidebar.fullscreen)
        const layout = fullscreen ? 'wide' : panelWidth >= 900 ? 'wide' : panelWidth >= 560 ? 'medium' : 'narrow'
        const wide = layout !== 'narrow'

        const presetBanner = (() => {
          if (!preset) return null
          if (preset.broken) return { tone: 'error', text: t('banner.presetBroken', { reason: preset.broken }) }
          if (preset.installed === false) {
            return { tone: 'warn', text: t('banner.presetMissing', { reason: preset.reason || preset.path || '' }) }
          }
          return null
        })()

        return h(
          'div',
          {
            className: 'tb-page',
            'data-layout': layout,
            'data-narrow': wide ? 'false' : 'true',
            ref: rootRef,
          },
          notice ? h(Banner, { item: notice, onClose: () => setNotice(null), toast: true }) : null,
          h(
            'header',
            { className: 'tb-head' },
            h(
              'div',
              { className: 'tb-head-main' },
              h(
                'div',
                { className: 'tb-head-title-row' },
                h('h1', { className: 'tb-title' }, t('page.title')),
                h(LeadBar, { key: 'leads', inline: true }),
              ),
              unboundElsewhere > 0
                ? h('p', { className: 'tb-sub tb-unbound' }, t('board.unboundHint', { n: unboundElsewhere }))
                : null,
            ),
            h(
              'div',
              { className: 'tb-head-side' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'tb-btn',
                  disabled: busyNow,
                  onClick: () => setConfig({ pollEnabled: !config.pollEnabled }),
                },
                config.pollEnabled ? t('poll.pause') : t('poll.resume'),
              ),
              h(
                'button',
                { type: 'button', className: 'tb-btn', disabled: busyNow || busy === 'refresh', onClick: refreshNow },
                busy === 'refresh' ? t('page.refreshing') : t('page.refresh'),
              ),
              // v0.5.4：归档列默认隐藏，按钮切换（带归档条数；aria-expanded 表达当前是否展开）。
              h(
                'button',
                {
                  type: 'button',
                  className: 'tb-btn' + (showArchive ? ' tb-btn-active' : ''),
                  'aria-expanded': showArchive ? 'true' : 'false',
                  onClick: () => setShowArchive(!showArchive),
                },
                t(showArchive ? 'archive.hide' : 'archive.show', { n: archivedCount }),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'tb-btn' + (showSchedules ? ' tb-btn-active' : ''),
                  'aria-expanded': showSchedules ? 'true' : 'false',
                  onClick: toggleSchedules,
                },
                enabledScheduleCount > 0 ? t('schedules.buttonCount', { n: enabledScheduleCount }) : t('schedules.button'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'tb-btn' + (showSettings ? ' tb-btn-active' : ''),
                  'aria-expanded': showSettings ? 'true' : 'false',
                  onClick: toggleSettings,
                },
                t('settings.button'),
              ),
            ),
          ),

          showSettings
            ? h(SettingsPanel, { key: 'settings' })
            : showSchedules
              ? h(SchedulesPanel, { key: 'schedules' })
              : [
                  presetBanner ? h(Banner, { key: 'preset', item: presetBanner }) : null,
                  failures > 0 && error
                    ? h(Banner, {
                        key: 'neterr',
                        item: {
                          tone: 'error',
                          text: failures >= 5 ? t('banner.retrying') : t('banner.error', { message: errorText(t, error) }),
                        },
                      })
                    : null,
                  cwdForHint === ''
                    ? h('div', { key: 'unknown', className: 'tb-notice', role: 'status' }, t('board.workspaceUnknown'))
                    : null,

                  h(
                    'div',
                    { key: 'composer', className: 'tb-composer' },
                    h(
                      'div',
                      { className: 'tb-composer-row' },
                      h('input', {
                        className: 'tb-input',
                        placeholder: t('composer.placeholder'),
                        value: title,
                        'aria-label': t('composer.title'),
                        onChange: (event) => setTitle(event.target.value),
                        onPaste: onNotePaste,
                        onKeyDown: (event) => {
                          if (event.key === 'Enter' && !event.shiftKey) {
                            event.preventDefault()
                            submitTask()
                          } else if (event.key === 'Escape') {
                            setTitle('')
                          }
                        },
                      }),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'tb-btn tb-btn-primary',
                          disabled: submitBlocked({ busy: busyNow, uploading: uploadingCount, title }),
                          onClick: submitTask,
                        },
                        t('composer.submit'),
                      ),
                    ),
                    attachments.length > 0
                      ? h(
                          'div',
                          { className: 'tb-attach-strip' },
                          attachments.map((item) =>
                            h(
                              'div',
                              { key: item.id, className: 'tb-attach-item' },
                              h('img', {
                                className: 'tb-attach-thumb',
                                src: item.preview,
                                alt: typeof item.name === 'string' ? item.name : '',
                                title: t('composer.removeImage'),
                              }),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'tb-attach-remove',
                                  onClick: () => removePendingAttachment(item.id),
                                  'aria-label': t('composer.removeImage'),
                                  title: t('composer.removeImage'),
                                },
                                '\u00d7',
                              ),
                            ),
                          ),
                        )
                      : null,
                    isUploading(uploadingCount)
                      ? h(
                          'div',
                          { className: 'tb-composer-meta' },
                          h('span', { className: 'tb-hint' }, t('composer.uploading')),
                        )
                      : null,
                  ),

                  // v0.5.4：提问卡 + 阻塞卡统一进「待处理」列（排在最前、仅非空时渲染），
                  // 不再有顶部固定条；「已归档」列默认隐藏，由顶部按钮切出来（两种布局一致）。
                  wide
                    ? h(
                        'div',
                        {
                          key: 'board',
                          className: 'tb-board',
                          'data-layout': layout,
                          'data-needs': attention.length > 0 ? 'true' : 'false',
                          'data-archive': showArchive ? 'true' : 'false',
                        },
                        attention.length > 0 ? h(NeedsColumn, { key: 'attention', items: attention, compact: !wide }) : null,
                        visibleStatuses.map((status) => h(Col, { key: status, status, tasks: groups[status], compact: false })),
                      )
                    : h(
                        'div',
                        {
                          key: 'lanes',
                          className: 'tb-lanes',
                          'data-needs': attention.length > 0 ? 'true' : 'false',
                          'data-archive': showArchive ? 'true' : 'false',
                        },
                        attention.length > 0 ? h(NeedsColumn, { key: 'attention', items: attention, compact: true }) : null,
                        visibleStatuses.map((status) => h(Col, { key: status, status, tasks: groups[status], compact: true })),
                      ),
                ],

          h(
            'footer',
            { className: 'tb-foot' },
            wide ? h('span', null, t('footer.path') + ':') : null,
            wide ? h('code', null, (snap && snap.boardPath) || '') : null,
            wide ? h('span', null, '·') : null,
            wide ? h('span', null, t('footer.tip')) : null,
            h('span', { style: { marginLeft: 'auto' } }, t('footer.version', { version: (snap && snap.pluginVersion) || PLUGIN_VERSION })),
          ),
          detailTask
            ? h(Detail, {
                task: detailTask,
                onClose: () => {
                  setDetailId(null)
                  setDetailNotice(null)
                  setAnswerDraft('')
                  setAnswerError('')
                },
                onStatus: (status) => {
                  setDetailId(null)
                  setDetailNotice(null)
                  updateTask(detailTask.id, { status })
                },
                // t-71：浮层内会话按钮失败时，提示条渲染在浮层内部（遮罩盖住顶部的 notice 横幅）。
                notice: detailNotice,
                onDismissNotice: () => setDetailNotice(null),
                openSession: (sessionId) => openSessionAction(sessionId),
              })
            : null,
        )
      }

      /* ── 平台看板（左侧栏：全部工作区）────────────────────────── */

      /** 左侧栏入口图标：整平台未完成（todo+doing）任务数角标。 */
      function PlatformPanelIcon(props) {
        const size = props && typeof props.size === 'number' && props.size > 0 ? props.size : 18
        const [openCount, setOpenCount] = useState(-1)
        // v0.2.2（§1.9）：待你处理数量单独一个红色角标。
        const [needsCount, setNeedsCount] = useState(-1)
        const iconRef = useRef(null)
        // t-89：角标组相对 .tb-icon 的偏移（null = 还没量到宿主标签 → CSS 退回图标右上角）。
        const [badgeAnchor, setBadgeAnchor] = useState(null)

        useEffect(() => {
          let alive = true
          const read = () => {
            if (!isDocVisible()) return
            callRpc('snapshot', {}).then((res) => {
              if (!alive) return
              if (!res.ok || !res.value || !Array.isArray(res.value.tasks)) return
              let count = 0
              let needs = 0
              for (const task of res.value.tasks) {
                // flagged 任务算「待你处理」，不算未完成待办（两枚角标不重复计数）。
                if (task.needsUser === true && task.status !== 'archived') {
                  needs += 1
                  continue
                }
                if (task.status === 'todo' || task.status === 'doing') count += 1
              }
              setOpenCount(count)
              setNeedsCount(needs)
            })
          }
          read()
          const stop = every(read, ICON_POLL_MS)
          return () => {
            alive = false
            stop()
          }
        }, [])

        // t-89：把「任务看板」文字标签的 rect 换算成角标组坐标。侧栏展开 / 收起（size 16↔18）、
        // 侧栏宽度拖拽、语言切换、字体加载都会让标签位置变化，所以监听 window resize +
        // ResizeObserver（图标 / 行 / 标签）+ 2s 兜底轮询；拿不到标签时 setState(null) 退回图标角。
        // VM 测试没有真实 DOM（ref.current 为 null），effect 直接返回，不排任何定时器。
        useEffect(() => {
          const el = iconRef.current
          if (!el || typeof el.getBoundingClientRect !== 'function') return
          if (typeof window === 'undefined') return
          let alive = true
          let frame = 0
          const apply = () => {
            if (!alive) return
            const next = measureLabelBadgeAnchor(el)
            setBadgeAnchor((prev) => (sameBadgeAnchor(prev, next) ? prev : next))
          }
          const schedule = () => {
            if (!alive) return
            if (typeof window.requestAnimationFrame === 'function') {
              if (frame) return
              frame = window.requestAnimationFrame(() => {
                frame = 0
                apply()
              })
              return
            }
            apply()
          }
          apply()
          if (typeof window.addEventListener === 'function') window.addEventListener('resize', schedule)
          let observer = null
          try {
            if (typeof window.ResizeObserver === 'function') {
              observer = new window.ResizeObserver(schedule)
              observer.observe(el)
              const row = typeof el.closest === 'function' ? el.closest('button') : null
              if (row) observer.observe(row)
              const label = hostLabelNode(row, el)
              if (label) observer.observe(label)
            }
          } catch (e) {
            observer = null
          }
          const stop = every(schedule, 2000)
          return () => {
            alive = false
            stop()
            if (observer) {
              try {
                observer.disconnect()
              } catch (e) {
                /* ignore */
              }
            }
            if (typeof window.removeEventListener === 'function') window.removeEventListener('resize', schedule)
            if (frame && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(frame)
          }
        }, [size])

        const badge = openCount > 0 ? (openCount > 99 ? '99+' : String(openCount)) : null
        const needsBadge = needsCount > 0 ? (needsCount > 99 ? '99+' : String(needsCount)) : null
        const tip =
          t('platform.label') +
          (openCount > 0 ? ' · ' + t('badge.open', { n: openCount }) : '') +
          (needsCount > 0 ? ' · ' + t('needsUser.badge', { n: needsCount }) : '')
        return h(
          'span',
          {
            className: 'tb-icon',
            title: tip,
            ref: iconRef,
            'data-badge-anchor': badgeAnchor ? 'label' : 'icon',
            style: badgeAnchor
              ? { '--tb-badge-x': badgeAnchor.left + 'px', '--tb-badge-y': badgeAnchor.top + 'px' }
              : undefined,
          },
          h(BoardGlyph, { size }),
          badge === null && needsBadge === null
            ? null
            : h(
                'span',
                { className: 'tb-badges', 'aria-hidden': 'true' },
                badge === null ? null : h('span', { className: 'tb-badge' }, badge),
                needsBadge === null ? null : h('span', { className: 'tb-badge tb-badge-needs' }, needsBadge),
              ),
        )
      }

      /** 平台看板：左侧栏独立页面，显示全部工作区的任务（可按工作区过滤）。 */
      function PlatformBoard() {
        const [snap, setSnap] = useState(null)
        const [error, setError] = useState(null)
        const [failures, setFailures] = useState(0)
        const [busy, setBusy] = useState('')
        const [confirmDeleteId, setConfirmDeleteId] = useState(null)
        const [detailId, setDetailId] = useState(null)
        // t-71：详情浮层内的会话跳转失败提示（渲染在浮层内部；顶部横幅会被 .tb-detail-mask 遮住）。
        const [detailNotice, setDetailNotice] = useState(null)
        // v0.2.2「待你处理」：回答草稿 / 行内错误（详情浮层只读，不持有 state）。
        const [answerDraft, setAnswerDraft] = useState('')
        const [answerError, setAnswerError] = useState('')
        // createBoardPieces 的稳定 bind / 组件缓存（避免轮询刷新时组件重建导致浮层闪烁）
        const boardBindRef = useRef(null)
        const boardPiecesRef = useRef(null)
        const [notice, setNotice] = useState(null)
        // v0.7.2：操作反馈 Toast 自动消失（连续触发自动重置定时，不误清更新的提示）。
        useEffect(() => {
          if (!notice || !notice.text) return
          const ms = notice.tone === 'error' ? 5000 : notice.tone === 'warn' ? 4000 : 2800
          const timer = window.setTimeout(() => {
            setNotice((curr) => (curr === notice ? null : curr))
          }, ms)
          return () => {
            try {
              window.clearTimeout(timer)
            } catch {
              /* ignore */
            }
          }
        }, [notice])
        const [title, setTitle] = useState('')
        const [note, setNote] = useState('')
        const [dependsDraft, setDependsDraft] = useState('')
        const [showNote, setShowNote] = useState(false)
        const [activeView, setActiveView] = useState('board')
        const showSettings = activeView === 'settings'
        const showSchedules = activeView === 'schedules'
        const setShowSettings = (open) => setActiveView(open ? 'settings' : 'board')
        const closeSubpage = () => setActiveView('board')
        const [sopTab, setSopTab] = useState('sops')
        const [sopDraft, setSopDraft] = useState(null)
        const [sopEditorMode, setSopEditorMode] = useState('flow')
        const [sopSelectedNodeId, setSopSelectedNodeId] = useState('')
        const [sopConnectFrom, setSopConnectFrom] = useState('')
        const [sopConnectCursor, setSopConnectCursor] = useState(null)
        const sopDragRef = useRef(null)
        const sopDraftActive = sopDraft !== null
        useEffect(() => {
          if (!sopDraftActive || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
          const onMove = (event) => {
            const drag = sopDragRef.current
            if (!drag) return
            const dx = (Number(event.clientX) || 0) - drag.startClientX
            const dy = (Number(event.clientY) || 0) - drag.startClientY
            const nx = Math.max(12, Math.min(4000, Math.round(drag.origX + dx)))
            const ny = Math.max(12, Math.min(4000, Math.round(drag.origY + dy)))
            setSopDraft((prev) => {
              if (!prev || !prev.graph || !Array.isArray(prev.graph.nodes)) return prev
              let moved = false
              const nextNodes = prev.graph.nodes.map((n) => {
                if (n.id !== drag.nodeId) return n
                if (n.x === nx && n.y === ny) return n
                moved = true
                return Object.assign({}, n, { x: nx, y: ny })
              })
              if (!moved) return prev
              return Object.assign({}, prev, { graph: { nodes: nextNodes, edges: prev.graph.edges } })
            })
          }
          const onUp = () => {
            if (sopDragRef.current) sopDragRef.current = null
          }
          const onKey = (event) => {
            if (event && event.key === 'Escape') {
              setSopConnectFrom('')
              setSopConnectCursor(null)
            }
          }
          window.addEventListener('mousemove', onMove)
          window.addEventListener('mouseup', onUp)
          window.addEventListener('keydown', onKey)
          return () => {
            window.removeEventListener('mousemove', onMove)
            window.removeEventListener('mouseup', onUp)
            window.removeEventListener('keydown', onKey)
          }
        }, [sopDraftActive])
        const [scheduleDraft, setScheduleDraft] = useState(null)
        const [retentionDraft, setRetentionDraft] = useState('30')
        const [mcpMode, setMcpModeState] = useState('http')
        const [mcpCopyState, setMcpCopyState] = useState('')
        const mcpCopyTimerRef = useRef(0)
        // v0.7.0：DSH 可用模型目录（展开「设置」时懒加载）。
        const [modelCatalog, setModelCatalog] = useState([])
        // v0.5.4：「已归档」列默认隐藏，顶部按钮切换（组件本地 state，不写 config）。
        const [showArchive, setShowArchive] = useState(false)
        // v0.2.0：与右栏看板同一套粘贴图片 / 详情附件缓存。
        const [attachments, setAttachments] = useState([])
        // 上传中的请求计数（不是布尔）：连续多次粘贴时，只有全部结束才解除提交禁用。
        const [uploadingCount, setUploadingCount] = useState(0)
        const [attachmentSources, setAttachmentSources] = useState({})
        const attachmentSourcesRef = useRef({})
        const [editing, setEditing] = useState(null)
        // v0.11.3：仅存在 doing 卡片时启 1 秒本地时钟刷新运行耗时（走 ctx.interval，零额外 RPC）。
        const [clockMs, setClockMs] = useState(() => Date.now())
        const hasDoingForClock = Boolean(
          snap &&
            Array.isArray(snap.tasks) &&
            snap.tasks.some((item) => item && item.status === 'doing' && (item.startedAt || item.updatedAt || item.createdAt)),
        )
        useEffect(() => {
          if (!hasDoingForClock) return undefined
          setClockMs(Date.now())
          return every(() => {
            if (aliveRef.current) setClockMs(Date.now())
          }, 1000)
        }, [hasDoingForClock])
        const [filterPath, setFilterPath] = useState('')
        const [workspaceCwd, setWorkspaceCwd] = useState('')
        const aliveRef = useRef(true)
        // v0.2.3：工作区过滤选择的恢复只做一次；用户手动切换后不再被 snapshot 覆盖。
        const filterRestoredRef = useRef(false)
        const filterTouchedRef = useRef(false)
        // v0.2.3：新建行「任务所属工作区」选择同样只恢复一次、用户改过就不再被覆盖。
        const draftRestoredRef = useRef(false)
        const draftTouchedRef = useRef(false)

        const refresh = useCallback(() => {
          return callRpc('snapshot', {}).then((res) => {
            if (!aliveRef.current) return res
            if (res.ok && res.value) {
              // 恢复持久化的「工作区」过滤选择（config.workspaceFilter）：
              // resolveWorkspaceSelection 返回 null 表示工作区列表还没就绪，留到下一次 snapshot 再判定。
              if (!filterRestoredRef.current && !filterTouchedRef.current) {
                const value = res.value
                const stored = value.config ? value.config.workspaceFilter : ''
                const resolved = resolveWorkspaceSelection(stored, value.workspaces)
                if (resolved !== null) {
                  filterRestoredRef.current = true
                  if (resolved !== '') setFilterPath(resolved)
                }
              }
              // v0.2.3：恢复新建行「任务所属工作区」选择（config.workspaceDraft）。
              // 同样只在工作区列表就绪后判定一次；'' = 未选择（占位，提交保持禁用）。
              if (!draftRestoredRef.current && !draftTouchedRef.current) {
                const value = res.value
                const storedDraft = value.config ? value.config.workspaceDraft : ''
                const resolvedDraft = resolveWorkspaceSelection(storedDraft, value.workspaces)
                if (resolvedDraft !== null) {
                  draftRestoredRef.current = true
                  if (resolvedDraft !== '') setWorkspaceCwd(resolvedDraft)
                }
              }
              setSnap(res.value)
              setError(null)
              setFailures(0)
            } else {
              setError(res.error || { code: 'internal', message: 'no value' })
              setFailures((value) => value + 1)
            }
            return res
          })
        }, [])

        useEffect(() => {
          aliveRef.current = true
          refresh()
          return () => {
            aliveRef.current = false
          }
        }, [refresh])

        // 轮询：可见时 2s，隐藏跳过（与右栏一致）。
        useEffect(() => {
          let wasVisible = isDocVisible()
          const stop = every(() => {
            const visible = isDocVisible()
            if (!visible && wasVisible) {
              wasVisible = false
              return
            }
            wasVisible = visible
            if (!visible) return
            refresh()
          }, POLL_VISIBLE_MS)
          return () => stop()
        }, [refresh])

        const config = (snap && snap.config) || { pollEnabled: true, pollIntervalMs: 15000 }
        const allTasks = (snap && snap.tasks) || []
        const workspaces = (snap && snap.workspaces) || []
        const poll = (snap && snap.poll) || {}
        const preset = (snap && snap.preset) || null
        // v0.5.7：此刻 running 的会话（卡片「执行中」动画，两块看板同一口径）。
        const runningSessions = runningSessionSet(snap)

        // 工作区选项：同一路径只列一次（保持注册顺序）。
        const workspaceOptions = []
        for (const item of Array.isArray(workspaces) ? workspaces : []) {
          if (!item || typeof item.path !== 'string' || item.path === '') continue
          if (workspaceOptions.some((option) => samePath(option.path, item.path))) continue
          workspaceOptions.push({
            path: item.path,
            title: typeof item.title === 'string' && item.title !== '' ? item.title : baseName(item.path),
          })
        }

        // v0.2.3：选中的工作区可能在页面打开期间被删 / 改名——不在当前列表里就不再当成选中项。
        const activeFilter = resolveWorkspaceSelection(filterPath, workspaces) || ''
        // v0.2.3：新建行的「任务所属工作区」同样按 snapshot.workspaces 校验——
        // 选中的工作区在页面打开期间被删 / 改名 → 回退占位（提交重新禁用），不拿失效路径建任务。
        const activeWorkspaceCwd = resolveWorkspaceSelection(workspaceCwd, workspaces) || ''
        // v0.2.4：平台看板卡片上的工作区标签——title 优先、目录名回退、无 cwd 用「—」。
        // 只传给平台看板的 Col / NeedsColumn；右栏看板本来就绑定单个工作区，不重复显示。
        const workspaceLabelOf = (task) => taskWorkspaceLabel(workspaces, task)
        const visibleAll = tasksForFilter(allTasks, activeFilter)
        // v0.2.2（§1.9）：flagged 任务只进最左第五列，不重复出现在普通四列。
        // v0.5.3（§5.1.1）：第五列升级为「待处理」派生列——提问卡（needsUser）+ 阻塞卡
        // （doing + lastError）；两类都没有时整列不渲染（看板回四列）。
        // v0.5.4：「已归档」列默认隐藏，顶部按钮切出来（组件本地 state，不写 config）。
        const attention = attentionTasks(visibleAll)
        const attentionPlain = withoutAttention(visibleAll)
        const archivedCount = attentionPlain.filter((task) => task && task.status === 'archived').length
        const visibleTasks = showArchive
          ? attentionPlain
          : attentionPlain.filter((task) => !task || task.status !== 'archived')
        const groups = groupTasks(visibleTasks)
        // v0.5.4：隐藏归档时连「已归档」列一起不渲染（不留空列）。
        const visibleStatuses = showArchive ? STATUS_ORDER : STATUS_ORDER.filter((status) => status !== 'archived')
        const doingAll = withoutNeedsUser(allTasks).filter((task) => task && task.status === 'doing')
        const fallbackDispatchSessionId =
          poll && poll.lastDispatchSessionId && (poll.lastDispatchTaskId || doingAll.length === 1) ? poll.lastDispatchSessionId : ''
        const detailTask = detailId ? allTasks.find((task) => task && task.id === detailId) || null : null
        // v0.2.0 组长条：完整看板列出全部工作区组长（leads 是运行时视图，每次渲染都读最新值）。
        // 根作用域的 main 页拿不到 session 绑定：用最近渲染过的对话 id 当「当前对话」，没有就禁用绑定按钮。
        const leads = (snap && snap.leads) || null
        const leadRows = workspaceLeadRows(leads, [], { all: true })
        const currentSessionId = lastConversationSessionId

        /** 统一执行一次写操作：忙态 + 错误提示 + 成功后刷新。 */
        const run = useCallback(
          async (key, call, successText) => {
            setBusy(key)
            try {
              const res = await call()
              if (!res.ok) {
                setNotice({ tone: 'error', text: errorText(t, res.error) })
                return null
              }
              setNotice(successText ? { tone: 'ok', text: successText } : null)
              await refresh()
              return res.value
            } finally {
              if (aliveRef.current) setBusy('')
            }
          },
          [refresh],
        )

        function submitTask() {
          // 上传中（计数 > 0）不提交：Enter 与按钮共用同一闸门，避免 note 里只有一半附件引用。
          if (isUploading(uploadingCount)) return
          const trimmedTitle = title.trim()
          if (trimmedTitle === '') {
            setNotice({ tone: 'warn', text: t('composer.empty') })
            return
          }
          if (activeWorkspaceCwd === '') {
            setNotice({ tone: 'warn', text: t('platform.workspaceRequired') })
            return
          }
          // 客户端预检：note 里不同附件引用 > 8 时给具体提示（与服务端 bad-request 文案同源，§2.1）。
          const limitText = noteAttachmentLimitText(t, note)
          if (limitText !== '') {
            setNotice({ tone: 'error', text: limitText })
            return
          }
          // 平台看板不绑会话：任务归属由所选工作区决定（cwd），派发由宿主自动挑会话。
          // 用校验后的 activeWorkspaceCwd：选中的工作区被删 / 改名时不会把失效路径写进任务。
          const payload = { title: trimmedTitle, cwd: activeWorkspaceCwd }
          if (note.trim() !== '') payload.note = note.trim()
          if (dependsDraft.trim() !== '') payload.dependsOn = dependsDraft.trim()
          run('add', () => callRpc('add-task', payload)).then((value) => {
            if (!value) return
            setTitle('')
            setNote('')
            setDependsDraft('')
            setShowNote(false)
            setAttachments([])
          })
        }

        function updateTask(id, patch, successText) {
          run('update:' + id, () => callRpc('update-task', Object.assign({ id }, patch)), successText)
        }

        /**
         * v0.2.3：切换「工作区」过滤 → **立即**持久化（不等到卸载，刷新页面 / 重启 Host 后仍是它）。
         * 写失败只 console.warn，不影响看板显示（set-workspace-filter 是 best-effort，§3.1）。
         */
        function changeWorkspaceFilter(next) {
          filterTouchedRef.current = true
          filterRestoredRef.current = true
          setFilterPath(next)
          callRpc('set-workspace-filter', { path: next }).then((res) => {
            if (!res || res.ok !== true) {
              const reason = res && res.error && res.error.message ? res.error.message : 'unknown'
              console.warn('[taskboard] 保存工作区选择失败：' + reason)
              return
            }
            if (res.value && res.value.saved === false) console.warn('[taskboard] 工作区选择未落盘（内存已更新）')
          })
        }

        /**
         * v0.2.3：切换新建行「任务所属工作区」→ **立即**持久化
         * （去别的会话再点回看板 / 刷新页面 / 重启 Host 后仍是它）。
         * 写失败只 console.warn，不影响看板显示（set-workspace-draft 是 best-effort，§3.1）。
         */
        function changeWorkspaceCwd(next) {
          draftTouchedRef.current = true
          draftRestoredRef.current = true
          setWorkspaceCwd(next)
          callRpc('set-workspace-draft', { path: next }).then((res) => {
            if (!res || res.ok !== true) {
              const reason = res && res.error && res.error.message ? res.error.message : 'unknown'
              console.warn('[taskboard] 保存任务所属工作区失败：' + reason)
              return
            }
            if (res.value && res.value.saved === false) console.warn('[taskboard] 任务所属工作区未落盘（内存已更新）')
          })
        }

        function removeTask(task) {
          // 二次确认由卡片上的按钮承担（见 Card 的 confirmingDelete），这里不再弹原生 confirm。
          setConfirmDeleteId(null)
          run('delete:' + task.id, () => callRpc('delete-task', { id: task.id }))
        }

        /** 第一次点「删除」只把按钮变成「确认删除」，再点一次才真删。 */
        function requestDelete(task) {
          if (confirmDeleteId === task.id) {
            removeTask(task)
            return
          }
          setConfirmDeleteId(task.id)
        }

        function dispatchNow(task) {
          run('dispatch:' + task.id, () => callRpc('dispatch-now', { id: task.id })).then((value) => {
            if (!value) return
            if (value.dispatched) {
              setNotice({ tone: 'ok', text: t('action.dispatched', { session: shortSession(value.sessionId) }) })
            } else {
              const reason = (poll && poll.lastSkipReason) || value.reason || ''
              setNotice({ tone: 'warn', text: t('poll.skip.' + reason) === 'poll.skip.' + reason ? reason : t('poll.skip.' + reason) })
            }
          })
        }

        function dispatchAll(todos) {
          const items = Array.isArray(todos) ? todos.filter((task) => task && task.status === 'todo') : []
          if (items.length === 0) return
          if (items.length === 1) {
            dispatchNow(items[0])
            return
          }
          run('dispatchAll', async () => {
            let lastRes = { ok: true, value: null }
            let lastDispatched = null
            for (const task of items) {
              const res = await callRpc('dispatch-now', { id: task.id })
              lastRes = res
              if (!res.ok) return res
              if (res.value && res.value.dispatched) lastDispatched = res.value
            }
            return lastDispatched ? { ok: true, value: lastDispatched } : lastRes
          }).then((value) => {
            if (!value) return
            if (value.dispatched) {
              setNotice({ tone: 'ok', text: t('action.dispatched', { session: shortSession(value.sessionId) }) })
            } else {
              const reason = (poll && poll.lastSkipReason) || value.reason || ''
              setNotice({ tone: 'warn', text: t('poll.skip.' + reason) === 'poll.skip.' + reason ? reason : t('poll.skip.' + reason) })
            }
          })
        }

        function refreshNow() {
          setBusy('refresh')
          refresh().finally(() => {
            if (aliveRef.current) setBusy('')
          })
        }

        /**
         * v0.2.2（§1.9）：提交回答。不用 run()：错误要显示在详情浮层的回答区（而不是顶部条），
         * 失败时不关闭浮层、不丢输入；成功后关闭浮层、清草稿并刷新看板。
         */
        function submitAnswer(taskId) {
          const answer = String(answerDraft || '').trim()
          if (answer === '') {
            setAnswerError(t('needsUser.answerEmpty'))
            return
          }
          if (answer.length > 1000) {
            setAnswerError(t('needsUser.answerTooLong', { max: 1000 }))
            return
          }
          setAnswerError('')
          setBusy('answer:' + taskId)
          callRpc('answer-task', { id: taskId, answer }).then((res) => {
            if (!aliveRef.current) return
            setBusy('')
            if (!res.ok) {
              setAnswerError(t('needsUser.answerFailed', { message: errorText(t, res.error) }))
              return
            }
            setAnswerDraft('')
            setAnswerError('')
            setDetailId(null)
            setNotice({ tone: 'ok', text: t('needsUser.answerOk') })
            refresh()
          })
        }

        function setConfig(patch) {
          run('config', () => callRpc('set-config', patch))
        }

        function loadModelCatalog() {
          callRpc('list-models', {})
            .then((res) => {
              if (!aliveRef.current) return
              if (res && res.ok && res.value && Array.isArray(res.value.groups)) setModelCatalog(res.value.groups)
            })
            .catch(() => {
              /* list-models 不可用时静默保持空目录 */
            })
        }

        function switchWorkerModel(encodedValue, interruptRunning, reasoningEffort) {
          const raw = typeof encodedValue === 'string' ? encodedValue.trim() : ''
          if (raw === '') {
            run('config', () => callRpc('switch-worker-model', { clear: true }), t('settings.workerModelCleared'))
            return
          }
          let pair = null
          try {
            pair = JSON.parse(raw)
          } catch {
            return
          }
          if (!Array.isArray(pair) || pair.length < 2) return
          const provider = String(pair[0] || '').trim()
          const model = String(pair[1] || '').trim()
          if (provider === '' || model === '') return
          const effort = typeof reasoningEffort === 'string' ? reasoningEffort.trim() : ''
          const payload = {
            provider,
            model,
            interruptRunning: interruptRunning === true,
          }
          if (effort !== '') payload.reasoningEffort = effort
          run('config', () => callRpc('switch-worker-model', payload)).then((value) => {
            if (!aliveRef.current || !value) return
            const label = effort !== '' ? provider + '/' + model + ' (' + effort + ')' : provider + '/' + model
            setNotice({
              tone: 'ok',
              text: t('settings.workerModelApplied', {
                model: label,
                applied: Number(value.applied) || 0,
                interrupted: Number(value.interrupted) || 0,
              }),
            })
          })
        }

        function toggleSettings() {
          const currentMinutes =
            config && typeof config.archiveRetentionMinutes === 'number' ? config.archiveRetentionMinutes : 30
          if (!showSettings) {
            setRetentionDraft(String(currentMinutes))
            loadModelCatalog()
          }
          setActiveView(showSettings ? 'board' : 'settings')
        }

        function toggleSchedules() {
          setActiveView(showSchedules ? 'board' : 'schedules')
        }

        function startNewSchedule(defaultCwd) {
          setScheduleDraft({
            id: '',
            title: '',
            sopId: '',
            steps: '',
            verify: '',
            onVerifyFail: 'needs-user',
            note: '',
            cwd: typeof defaultCwd === 'string' ? defaultCwd : '',
            kind: 'interval',
            intervalMinutes: '30',
            dailyTime: '09:00',
            executionMode: 'lead',
            skipIfActive: true,
          })
        }

        function editSchedule(item) {
          if (!item) return
          setScheduleDraft({
            id: item.id || '',
            title: item.title || '',
            sopId: item.sopId || '',
            steps: item.steps || item.note || '',
            verify: item.verify || '',
            onVerifyFail: item.onVerifyFail || 'needs-user',
            note: item.steps ? item.note || '' : '',
            cwd: item.cwd || '',
            kind: item.kind === 'daily' ? 'daily' : 'interval',
            intervalMinutes: String(item.intervalMinutes || 30),
            dailyTime: item.dailyTime || '09:00',
            executionMode: item.executionMode === 'direct-worker' ? 'direct-worker' : 'lead',
            skipIfActive: item.skipIfActive !== false,
          })
        }

        function startNewSop(defaultCwd) {
          const starter = buildStarterSopGraph()
          setSopEditorMode('flow')
          setSopSelectedNodeId(starter.nodes[0] ? starter.nodes[0].id : '')
          setSopConnectFrom('')
          setSopConnectCursor(null)
          sopDragRef.current = null
          setSopDraft({
            id: '',
            title: '',
            when: '',
            steps: '',
            verify: '',
            onVerifyFail: 'needs-user',
            global: !defaultCwd,
            cwd: typeof defaultCwd === 'string' ? defaultCwd : '',
            graph: starter,
          })
        }

        function editSop(item) {
          if (!item) return
          const g =
            item.graph && Array.isArray(item.graph.nodes) && item.graph.nodes.length > 0
              ? cloneSopGraph(item.graph)
              : clientBuildDefaultSopGraph(item)
          setSopEditorMode('flow')
          setSopSelectedNodeId(g && g.nodes[0] ? g.nodes[0].id : '')
          setSopConnectFrom('')
          setSopConnectCursor(null)
          sopDragRef.current = null
          setSopDraft({
            id: item.id || '',
            title: item.title || '',
            when: item.when || '',
            steps: item.steps || '',
            verify: item.verify || '',
            onVerifyFail: item.onVerifyFail || 'needs-user',
            global: !item.cwd,
            cwd: item.cwd || '',
            graph: g,
          })
        }

        function patchSopDraft(patch) {
          setSopDraft((prev) => (prev ? Object.assign({}, prev, patch) : prev))
        }

        function cancelSopDraft() {
          setSopDraft(null)
          setSopConnectFrom('')
          setSopConnectCursor(null)
          sopDragRef.current = null
        }

        const sopFlowActions = createSopFlowHandlers({
          getDraft: () => sopDraft,
          setSopDraft,
          setSopEditorMode,
          setSopSelectedNodeId,
          setSopConnectFrom,
          setSopConnectCursor,
          sopDragRef,
          getSelectedNodeId: () => sopSelectedNodeId,
          getConnectFrom: () => sopConnectFrom,
          t,
          setUploadingCount,
          setNotice,
        })

        function onSopStepsPaste(event) {
          return handleNotePaste(event, {
            t,
            setNote: (updater) =>
              setSopDraft((prev) => {
                if (!prev) return prev
                const nextSteps = typeof updater === 'function' ? updater(prev.steps || '') : updater
                return Object.assign({}, prev, { steps: nextSteps })
              }),
            setPending: () => {},
            beginUpload: () => setUploadingCount((n) => n + 1),
            endUpload: () => setUploadingCount((n) => Math.max(0, n - 1)),
            setNotice,
          })
        }

        function toggleSopEnabled(item) {
          if (!item) return
          run('sop', () => callRpc('update-sop', { id: item.id, enabled: !item.enabled }), t('sops.saved'))
        }

        function deleteSopAction(id) {
          run('sop', () => callRpc('delete-sop', { id }), t('sops.deleted'))
        }

        function stopWorkerAction(id) {
          run('stop:' + id, () => callRpc('stop-worker', { id }), t('detail.stoppedOk'))
        }

        function mergeWorktreeAction(id, discardOnly) {
          run(
            'wt:' + id,
            () => callRpc('merge-worktree', { id, cleanup: true, discardOnly: discardOnly === true }),
          ).then((value) => {
            if (!aliveRef.current || !value) return
            if (value.conflict) {
              const msg = { tone: 'warn', text: value.summary || t('card.worktreeConflict') }
              setNotice(msg)
              setDetailNotice(msg)
            } else {
              setDetailNotice(null)
              setNotice({
                tone: 'ok',
                text: value.summary || (discardOnly ? t('detail.worktreeDiscarded') : t('detail.worktreeMerged')),
              })
            }
          })
        }

        function patchScheduleDraft(patch) {
          setScheduleDraft((prev) => (prev ? Object.assign({}, prev, patch) : prev))
        }

        function cancelScheduleDraft() {
          setScheduleDraft(null)
        }

        function onScheduleNotePaste(event) {
          return handleNotePaste(event, {
            t,
            setNote: (updater) =>
              setScheduleDraft((prev) => {
                if (!prev) return prev
                const nextSteps = typeof updater === 'function' ? updater(prev.steps || '') : updater
                return Object.assign({}, prev, { steps: nextSteps })
              }),
            setPending: () => {},
            beginUpload: () => setUploadingCount((n) => n + 1),
            endUpload: () => setUploadingCount((n) => Math.max(0, n - 1)),
            setNotice,
          })
        }

        function toggleScheduleEnabled(item) {
          if (!item) return
          run('schedule', () => callRpc('update-schedule', { id: item.id, enabled: !item.enabled }), t('schedules.saved'))
        }

        function runScheduleNow(id) {
          run('schedule', () => callRpc('run-schedule', { id })).then((value) => {
            if (!aliveRef.current || !value) return
            const taskId = value.task && value.task.id ? value.task.id : id
            setNotice({ tone: 'ok', text: t('schedules.triggered', { id: taskId }) })
          })
        }

        function deleteScheduleAction(id) {
          run('schedule', () => callRpc('delete-schedule', { id }), t('schedules.deleted'))
        }

        function saveArchiveRetention(rawMinutes) {
          const raw = rawMinutes !== undefined ? String(rawMinutes) : String(retentionDraft || '').trim()
          const parsed = Number(raw)
          if (raw === '' || !Number.isFinite(parsed) || parsed < 0 || parsed > 10080) {
            setNotice({ tone: 'warn', text: t('settings.archiveInvalid') })
            return
          }
          const minutes = Math.round(parsed)
          setRetentionDraft(String(minutes))
          run('config', () => callRpc('set-config', { archiveRetentionMinutes: minutes }), t('settings.saved'))
        }

        function checkStaleCards() {
          const scopeCwd =
            typeof cwdForHint === 'string' && cwdForHint !== ''
              ? cwdForHint
              : typeof filterPath === 'string' && filterPath !== ''
                ? filterPath
                : ''
          const payload = scopeCwd !== '' ? { cwd: scopeCwd } : {}
          run('staleCheck', () => callRpc('check-stale-cards', payload)).then((value) => {
            if (!aliveRef.current || !value) return
            if (value.nudged > 0) {
              setNotice({ tone: 'ok', text: t('settings.staleCheckNudged', { n: value.nudged }) })
            } else if (value.idle > 0 && value.skippedBusyLeads > 0) {
              setNotice({ tone: 'warn', text: t('settings.staleCheckBusy', { n: value.idle }) })
            } else if (value.idle > 0 && value.offlineLeads > 0) {
              setNotice({ tone: 'warn', text: t('settings.staleCheckOffline', { n: value.idle }) })
            } else {
              setNotice({ tone: 'ok', text: t('settings.staleCheckClean') })
            }
          })
        }

        function archiveDone() {
          run('archiveDone', () => callRpc('archive-done', {})).then((value) => {
            if (value && value.archived > 0) setNotice({ tone: 'ok', text: t('action.archived', { n: value.archived }) })
          })
        }

        function startEdit(task) {
          const initialDependsOn = Array.isArray(task.dependsOn) ? task.dependsOn.join(', ') : ''
          setEditing({
            id: task.id,
            title: task.title,
            note: task.note || '',
            dependsOn: initialDependsOn,
            initialDependsOn,
          })
        }

        function saveEdit() {
          if (!editing) return
          const trimmedTitle = String(editing.title || '').trim()
          if (trimmedTitle === '') {
            setNotice({ tone: 'warn', text: t('composer.empty') })
            return
          }
          // 编辑备注同样受单任务 8 个附件引用的限制（文本里手写的引用也算）。
          const limitText = noteAttachmentLimitText(t, editing.note)
          if (limitText !== '') {
            setNotice({ tone: 'error', text: limitText })
            return
          }
          const patch = { title: trimmedTitle, note: String(editing.note || '').trim() }
          const rawDeps = String(editing.dependsOn || '').trim()
          const initDeps = String(editing.initialDependsOn || '').trim()
          if (rawDeps !== initDeps) {
            patch.dependsOn = rawDeps === '' ? [] : rawDeps
          }
          updateTask(editing.id, patch)
          setEditing(null)
        }

        /** 备注粘贴：有图片就走上传 + 短引用；没有图片返回 false（保持默认文本粘贴）。 */
        function onNotePaste(event) {
          return handleNotePaste(event, {
            t,
            setNote,
            setPending: setAttachments,
            beginUpload: () => setUploadingCount((value) => value + 1),
            endUpload: () => setUploadingCount((value) => Math.max(0, value - 1)),
            setNotice,
          })
        }

        /** 移除一张待提交图片：缩略图与 note 里的引用一起删。 */
        function removePendingAttachment(id) {
          setAttachments((prev) => prev.filter((item) => item.id !== id))
          setNote((prev) => removeAttachmentRef(prev, id))
        }

        /* ── 跳到关联会话（v0.2.4）：失败不再静默 ─────────── */
        /**
         * 与右栏看板同一套反馈：能打开就跳转，打不开就出 warn 横幅。
         * t-71：浮层开着时提示渲染在浮层内部（`detailNotice`），否则看板顶部横幅会被遮罩盖住；
         * 成功跳转只清 `kind:'session'` 的旧提示（不误清派发 / 归档等其它通知）。
         * v0.2.9：回退到别的会话（`options.fallback`）算成功但不静默——照样出 warn。
         */
        function reportSessionFailure(result, candidates, options) {
          if (result && result.ok && !(options && options.fallback === true)) {
            setNotice((prev) => (prev && prev.kind === 'session' ? null : prev))
            setDetailNotice((prev) => (prev && prev.kind === 'session' ? null : prev))
            return result
          }
          // v0.5.10：只剩当前会话不是失败（不用警告色），给中性 info 色；其它失败仍 warn。
          const tone = result && result.reason === 'current' ? 'ok' : 'warn'
          const item = { tone, text: sessionFailureText(t, result, candidates, options), kind: 'session' }
          if (detailId !== null) {
            setDetailNotice(item)
            setNotice((prev) => (prev && prev.kind === 'session' ? null : prev))
          } else {
            setNotice(item)
          }
          return result
        }

        /** 单个会话 id 的跳转（组长条 / 详情「关联对话」用）。 */
        function openSessionAction(sessionId) {
          return reportSessionFailure(openSessionById(sessionId), [sessionId])
        }

        /**
         * 任务卡片的「对话」：按候选链（workerSessionId → worker → 组长 → 发起 → poll 兜底）
         * 试到第一个能打开的；回退 / 只剩当前会话时都给可见提示（v0.2.9）。
         * 平台看板没有 session scope：当前会话取 `lastConversationSessionId`（宿主渲染过的最近对话）。
         */
        function openChatAction(task) {
          const pieces = boardPiecesRef.current
          const candidates = pieces && typeof pieces.sessionCandidatesOf === 'function' ? pieces.sessionCandidatesOf(task) : []
          const outcome = chatOpenOutcome(candidates, lastConversationSessionId)
          return reportSessionFailure(outcome.result, candidates, { fallback: outcome.fallback })
        }

        /* ── 组长条动作（v0.2.0，与右栏看板同一套 RPC）──────────── */
        const leadActions = {
          bindMain: () => {
            if (currentSessionId === '') return
            run('lead:bind', () => callRpc('bind-main-session', { sessionId: currentSessionId }), t('lead.bindOk'))
          },
          clearMain: () => run('lead:clear', () => callRpc('clear-main-session', {}), t('lead.clearOk')),
          ensureLead: (cwd) => {
            if (typeof cwd !== 'string' || cwd === '') return
            run('lead:ensure', () => callRpc('ensure-workspace-lead', { cwd }), t('lead.ensureOk'))
          },
          openSession: (sessionIdToOpen) => openSessionAction(sessionIdToOpen),
        }

        // 组件身份保持稳定（同右栏看板）：bind 存 ref、只改字段，pieces 只创建一次。
        const boardActions = {
            updateTask,
            dispatchNow,
            dispatchAll,
            removeTask,
            requestDelete,
            isConfirmingDelete: (id) => confirmDeleteId === id,
            openDetail: (task) => {
              if (task) loadTaskAttachments(task, attachmentSourcesRef, setAttachmentSources)
              // v0.2.2：换一条任务就清掉上一条的回答草稿 / 错误，避免答案串台。
              setAnswerDraft('')
              setAnswerError('')
              // t-71：上一条任务的会话失败提示也不带到新浮层。
              setDetailNotice(null)
              setDetailId(task.id)
            },
            // 「对话」按钮传目标会话 id；仍兼容传任务对象的旧调用（取 dispatched → creator）。
            // 失败（目标会话已关闭 / 服务缺失）出 warn 提示，不再只 console.warn（v0.2.4）。
            openSession: (target) => {
              if (typeof target === 'string') return openSessionAction(target)
              const candidates = target ? [target.dispatchedSessionId, target.sessionId] : []
              return reportSessionFailure(openFirstAvailable(candidates), candidates)
            },
            // 卡片「对话」专用：worker 打不开时回退组长 / 发起会话（候选链见 sessionCandidatesOf）。
            openChat: (task) => openChatAction(task),
            startEdit,
            saveEdit,
            setEditing,
            archiveDone,
            // v0.2.2「待你处理」：回答草稿由看板持有，浮层通过 bind.actions 读写。
            setAnswerDraft,
            submitAnswer,
            setConfig,
            toggleSettings,
            setShowSettings,
            setRetentionDraft,
            saveArchiveRetention,
            checkStaleCards,
            stopWorker: stopWorkerAction,
            mergeWorktree: mergeWorktreeAction,
            setSopTab,
            editSop,
            patchSopDraft,
            cancelSopDraft,
            onSopStepsPaste,
            toggleSopEnabled,
            deleteSop: deleteSopAction,
            ...sopFlowActions,
            switchWorkerModel,
            setMcpMode: (mode) => {
              setMcpModeState(mode)
              setMcpCopyState('')
            },
            notifyMcpCopy: (tag) => {
              setMcpCopyState(tag)
              try {
                if (mcpCopyTimerRef.current) window.clearTimeout(mcpCopyTimerRef.current)
                mcpCopyTimerRef.current = window.setTimeout(() => setMcpCopyState(''), 2000)
              } catch {
                /* ignore */
              }
            },
            closeSubpage,
            startNewSchedule: () => startNewSchedule(activeWorkspaceCwd || ''),
            startNewSop: () => startNewSop(activeWorkspaceCwd || ''),
            saveSop: () => {
              if (!sopDraft) return
              const cleanTitle = String(sopDraft.title || '').trim()
              if (cleanTitle === '') {
                setNotice({ tone: 'warn', text: t('sops.titleRequired') })
                return
              }
              const useGraph =
                sopEditorMode === 'flow' &&
                sopDraft.graph &&
                Array.isArray(sopDraft.graph.nodes) &&
                sopDraft.graph.nodes.length > 0
              const compiled = useGraph ? clientCompileSopGraph(sopDraft.graph) : null
              const isGlobal = sopDraft.global === true || String(sopDraft.cwd || '').trim() === ''
              const payload = {
                title: cleanTitle,
                when: compiled ? compiled.when : String(sopDraft.when || ''),
                steps: compiled ? compiled.steps : String(sopDraft.steps || ''),
                verify: compiled ? compiled.verify : String(sopDraft.verify || ''),
                onVerifyFail: sopDraft.onVerifyFail || 'needs-user',
                global: isGlobal,
                cwd: isGlobal ? null : String(sopDraft.cwd || '').trim(),
              }
              if (useGraph) payload.graph = sopDraft.graph
              if (sopDraft.id) {
                run('sop', () => callRpc('update-sop', Object.assign({ id: sopDraft.id }, payload)), t('sops.saved')).then((ok) => {
                  if (aliveRef.current && ok) cancelSopDraft()
                })
              } else {
                run('sop', () => callRpc('add-sop', payload), t('sops.saved')).then((ok) => {
                  if (aliveRef.current && ok) cancelSopDraft()
                })
              }
            },
            editSchedule,
            patchScheduleDraft,
            cancelScheduleDraft,
            onScheduleNotePaste,
            toggleScheduleEnabled,
            runScheduleNow,
            deleteSchedule: deleteScheduleAction,
            saveSchedule: () => {
              if (!scheduleDraft) return
              const cleanTitle = String(scheduleDraft.title || '').trim()
              if (cleanTitle === '') {
                setNotice({ tone: 'warn', text: t('schedules.titleRequired') })
                return
              }
              const kind = scheduleDraft.kind === 'daily' ? 'daily' : 'interval'
              const mins = Number(scheduleDraft.intervalMinutes)
              if (kind === 'interval' && (!Number.isFinite(mins) || mins < 1 || mins > 10080)) {
                setNotice({ tone: 'warn', text: t('schedules.intervalInvalid') })
                return
              }
              const execMode = scheduleDraft.executionMode === 'direct-worker' ? 'direct-worker' : 'lead'
              const cleanCwd = String(scheduleDraft.cwd || '').trim()
              if (execMode === 'direct-worker' && cleanCwd === '') {
                setNotice({ tone: 'warn', text: t('schedules.workspaceRequired') })
                return
              }
              const payload = {
                title: cleanTitle,
                sopId: String(scheduleDraft.sopId || '').trim(),
                steps: String(scheduleDraft.steps || ''),
                verify: String(scheduleDraft.verify || ''),
                onVerifyFail: scheduleDraft.onVerifyFail || 'needs-user',
                note: String(scheduleDraft.note || ''),
                cwd: cleanCwd || null,
                kind,
                intervalMinutes: kind === 'interval' ? Math.round(mins) : 30,
                dailyTime: String(scheduleDraft.dailyTime || '09:00'),
                executionMode: execMode,
                skipIfActive: scheduleDraft.skipIfActive !== false,
              }
              if (scheduleDraft.id) {
                run('schedule', () => callRpc('update-schedule', Object.assign({ id: scheduleDraft.id }, payload)), t('schedules.saved')).then((ok) => {
                  if (aliveRef.current && ok) setScheduleDraft(null)
                })
              } else {
                run('schedule', () => callRpc('add-schedule', payload), t('schedules.saved')).then((ok) => {
                  if (aliveRef.current && ok) setScheduleDraft(null)
                })
              }
            },
        }
        const visibleSops = Array.isArray(snap && snap.sops) ? snap.sops : []
        const visibleSchedules = Array.isArray(snap && snap.schedules) ? snap.schedules : []
        const enabledScheduleCount = visibleSchedules.filter((item) => item && item.enabled !== false).length
        if (boardBindRef.current === null) {
          boardBindRef.current = {
            t,
            busy: '',
            editing: null,
            actions: boardActions,
            fallbackDispatchSessionId: '',
            lastDispatchTaskId: '',
            leads: null,
            leadRows: [],
            currentSessionId: '',
            leadActions,
          }
        }
        boardBindRef.current.t = t
        boardBindRef.current.busy = busy
        boardBindRef.current.editing = editing
        boardBindRef.current.actions = boardActions
        boardBindRef.current.attachmentOf = (id) => attachmentSources[id] || null
        boardBindRef.current.fallbackDispatchSessionId = fallbackDispatchSessionId
        boardBindRef.current.lastDispatchTaskId = (poll && poll.lastDispatchTaskId) || ''
        // 组长条字段每次都刷新：leads 是运行时视图，revision 不变也会变。
        boardBindRef.current.leads = leads
        boardBindRef.current.leadRows = leadRows
        boardBindRef.current.currentSessionId = currentSessionId
        boardBindRef.current.leadActions = leadActions
        // v0.2.2「待处理」：回答草稿（每次渲染都刷新）。
        // 缺了会让平台侧边栏详情浮层的回答框永远读到 ''：打字被复位、选项不填、
        // 「回复并继续」恒禁用（t-92，v0.2.5 拆分双看板时漏抄的回归）。
        boardBindRef.current.allTasks = allTasks
        boardBindRef.current.config = config
        boardBindRef.current.showSettings = showSettings
        boardBindRef.current.showSchedules = showSchedules
        boardBindRef.current.sops = visibleSops
        boardBindRef.current.sopTab = sopTab
        boardBindRef.current.sopDraft = sopDraft
        boardBindRef.current.sopEditorMode = sopEditorMode
        boardBindRef.current.sopSelectedNodeId = sopSelectedNodeId
        boardBindRef.current.sopConnectFrom = sopConnectFrom
        boardBindRef.current.sopConnectCursor = sopConnectCursor
        boardBindRef.current.schedules = visibleSchedules
        boardBindRef.current.scheduleDraft = scheduleDraft
        boardBindRef.current.isPlatform = true
        boardBindRef.current.workspaceOptions = workspaceOptions
        boardBindRef.current.retentionDraft = retentionDraft
        boardBindRef.current.answerDraft = answerDraft
        boardBindRef.current.answerError = answerError
        // v0.5.7：卡片「执行中」动画的 running 会话集合（平台看板与右栏同口径）。
        boardBindRef.current.runningSessions = runningSessions
        // v0.6.1：运行时自动探测的 MCP 接入元信息（设置面板一键复制用）。
        boardBindRef.current.mcp = snap && snap.mcp ? snap.mcp : null
        boardBindRef.current.mcpMode = mcpMode
        boardBindRef.current.mcpCopyState = mcpCopyState
        // v0.7.0：全局 Worker 模型目录与重试中会话视图（设置面板 + 卡片警示条用）。
        boardBindRef.current.modelCatalog = modelCatalog
        boardBindRef.current.retryingSessions =
          snap && snap.retryingSessions && typeof snap.retryingSessions === 'object' ? snap.retryingSessions : {}
        boardBindRef.current.sessionModels =
          snap && snap.sessionModels && typeof snap.sessionModels === 'object' ? snap.sessionModels : {}
        boardBindRef.current.clockMs = clockMs
        if (boardPiecesRef.current === null) boardPiecesRef.current = createBoardPieces(boardBindRef.current)
        const Banner = boardPiecesRef.current.Banner
        const Col = boardPiecesRef.current.Col
        const Detail = boardPiecesRef.current.Detail
        const LeadBar = boardPiecesRef.current.LeadBar
        const NeedsColumn = boardPiecesRef.current.NeedsColumn
        const SettingsPanel = boardPiecesRef.current.SettingsPanel
        const SchedulesPanel = boardPiecesRef.current.SchedulesPanel

        const intervalText = fmtInterval(config.pollIntervalMs)
        const busyNow = busy !== ''
        const skipReason = poll.lastSkipReason || ''
        const skipKey = 'poll.skip.' + skipReason
        const skipText = skipReason === '' ? '' : t(skipKey) === skipKey ? skipReason : t(skipKey)
        const workspaceRequired = activeWorkspaceCwd === ''

        const presetBanner = (() => {
          if (!preset) return null
          if (preset.broken) return { tone: 'error', text: t('banner.presetBroken', { reason: preset.broken }) }
          if (preset.installed === false) {
            return { tone: 'warn', text: t('banner.presetMissing', { reason: preset.reason || preset.path || '' }) }
          }
          return null
        })()

        return h(
          'div',
          { className: 'tb-page tb-platform', 'data-layout': 'wide', 'data-narrow': 'false' },
          notice ? h(Banner, { item: notice, onClose: () => setNotice(null), toast: true }) : null,
          h(
            'header',
            { className: 'tb-head' },
            h(
              'div',
              { className: 'tb-head-main' },
              h('h1', { className: 'tb-title' }, t('platform.title')),
            ),
            h(
              'div',
              { className: 'tb-head-side' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'tb-btn',
                  disabled: busyNow,
                  onClick: () => setConfig({ pollEnabled: !config.pollEnabled }),
                },
                config.pollEnabled ? t('poll.pause') : t('poll.resume'),
              ),
              h(
                'button',
                { type: 'button', className: 'tb-btn', disabled: busyNow || busy === 'refresh', onClick: refreshNow },
                busy === 'refresh' ? t('page.refreshing') : t('platform.refresh'),
              ),
              h(
                'button',
                { type: 'button', className: 'tb-btn', disabled: busyNow || busy === 'archiveDone', onClick: archiveDone },
                t('platform.archiveDone'),
              ),
              // v0.5.4：归档列默认隐藏，按钮切换（带归档条数；aria-expanded 表达当前是否展开）。
              h(
                'button',
                {
                  type: 'button',
                  className: 'tb-btn' + (showArchive ? ' tb-btn-active' : ''),
                  'aria-expanded': showArchive ? 'true' : 'false',
                  onClick: () => setShowArchive(!showArchive),
                },
                t(showArchive ? 'archive.hide' : 'archive.show', { n: archivedCount }),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'tb-btn' + (showSchedules ? ' tb-btn-active' : ''),
                  'aria-expanded': showSchedules ? 'true' : 'false',
                  onClick: toggleSchedules,
                },
                enabledScheduleCount > 0 ? t('schedules.buttonCount', { n: enabledScheduleCount }) : t('schedules.button'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'tb-btn' + (showSettings ? ' tb-btn-active' : ''),
                  'aria-expanded': showSettings ? 'true' : 'false',
                  onClick: toggleSettings,
                },
                t('settings.button'),
              ),
            ),
          ),

          showSettings
            ? h(SettingsPanel, { key: 'settings' })
            : showSchedules
              ? h(SchedulesPanel, { key: 'schedules' })
              : [
                  h(LeadBar, { key: 'leads' }),
                  presetBanner ? h(Banner, { key: 'preset', item: presetBanner }) : null,
                  failures > 0 && error
                    ? h(Banner, {
                        key: 'neterr',
                        item: {
                          tone: 'error',
                          text: failures >= 5 ? t('banner.retrying') : t('banner.error', { message: errorText(t, error) }),
                        },
                      })
                    : null,

                  h(
                    'div',
                    { key: 'composer', className: 'tb-composer' },
                    h(
                      'div',
                      { className: 'tb-composer-row' },
                      h('input', {
                        className: 'tb-input',
                        placeholder: t('composer.placeholder'),
                        value: title,
                        'aria-label': t('composer.title'),
                        onChange: (event) => setTitle(event.target.value),
                        onPaste: onNotePaste,
                        onKeyDown: (event) => {
                          if (event.key === 'Enter' && !event.shiftKey) {
                            event.preventDefault()
                            submitTask()
                          } else if (event.key === 'Escape') {
                            setTitle('')
                          }
                        },
                      }),
                      h(
                        'select',
                        {
                          className: 'tb-select tb-workspace-select',
                          'aria-label': t('platform.workspace'),
                          title: t('platform.workspaceRequired'),
                          // v0.2.3：下拉值用校验后的 activeWorkspaceCwd——上次选的工作区被删 /
                          // 改名时回退占位，不把失效值当选中项（选择本身由 config.workspaceDraft 持久化）。
                          value: activeWorkspaceCwd,
                          onChange: (event) => changeWorkspaceCwd(event.target.value),
                        },
                        h('option', { value: '' }, t('platform.workspacePlaceholder')),
                        workspaceOptions.map((option) => h('option', { key: option.path, value: option.path }, option.title)),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'tb-btn tb-btn-primary',
                          disabled: submitBlocked({ busy: busyNow, uploading: uploadingCount, title, workspaceRequired }),
                          onClick: submitTask,
                        },
                        t('composer.submit'),
                      ),
                    ),
                    attachments.length > 0
                      ? h(
                          'div',
                          { className: 'tb-attach-strip' },
                          attachments.map((item) =>
                            h(
                              'div',
                              { key: item.id, className: 'tb-attach-item' },
                              h('img', {
                                className: 'tb-attach-thumb',
                                src: item.preview,
                                alt: typeof item.name === 'string' ? item.name : '',
                                title: t('composer.removeImage'),
                              }),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'tb-attach-remove',
                                  onClick: () => removePendingAttachment(item.id),
                                  'aria-label': t('composer.removeImage'),
                                  title: t('composer.removeImage'),
                                },
                                '\u00d7',
                              ),
                            ),
                          ),
                        )
                      : null,
                    isUploading(uploadingCount) || workspaceRequired
                      ? h(
                          'div',
                          { className: 'tb-composer-meta' },
                          isUploading(uploadingCount) ? h('span', { className: 'tb-hint' }, t('composer.uploading')) : null,
                          workspaceRequired ? h('span', { className: 'tb-hint' }, t('platform.workspaceRequired')) : null,
                        )
                      : null,
                  ),

                  h(
                    'div',
                    { key: 'toolbar', className: 'tb-toolbar' },
                    h(
                      'label',
                      { className: 'tb-toolbar-filter' },
                      h('span', null, t('platform.filter')),
                      h(
                        'select',
                        {
                          className: 'tb-select',
                          'aria-label': t('platform.filter'),
                          value: activeFilter,
                          onChange: (event) => changeWorkspaceFilter(event.target.value),
                        },
                        h('option', { value: '' }, t('platform.filterAll')),
                        workspaceOptions.map((option) => h('option', { key: option.path, value: option.path }, option.title)),
                      ),
                    ),
                    h('span', { className: 'tb-toolbar-count' }, t('platform.total', { n: visibleAll.length })),
                  ),

                  allTasks.length === 0
                    ? h('div', { key: 'empty', className: 'tb-empty tb-platform-empty' }, t('platform.empty'))
                    : null,

                  h(
                    'div',
                    {
                      key: 'board',
                      className: 'tb-board',
                      'data-layout': 'wide',
                      'data-needs': attention.length > 0 ? 'true' : 'false',
                      'data-archive': showArchive ? 'true' : 'false',
                    },
                    // 「待处理」列放最左（在「待开始」之前），仅非空时渲染（提问卡在前、阻塞卡在后）。
                    attention.length > 0
                      ? h(NeedsColumn, { key: 'attention', items: attention, workspaceLabel: workspaceLabelOf })
                      : null,
                    visibleStatuses.map((status) =>
                      h(Col, { key: status, status, tasks: groups[status], compact: false, workspaceLabel: workspaceLabelOf }),
                    ),
                  ),
                ],

          h(
            'footer',
            { className: 'tb-foot' },
            h('span', null, t('footer.path') + ':'),
            h('code', null, (snap && snap.boardPath) || ''),
            h('span', null, '·'),
            h('span', null, t('footer.tip')),
            h('span', { style: { marginLeft: 'auto' } }, t('footer.version', { version: (snap && snap.pluginVersion) || PLUGIN_VERSION })),
          ),
          detailTask
            ? h(Detail, {
                task: detailTask,
                onClose: () => {
                  setDetailId(null)
                  setDetailNotice(null)
                  setAnswerDraft('')
                  setAnswerError('')
                },
                onStatus: (status) => {
                  setDetailId(null)
                  setDetailNotice(null)
                  updateTask(detailTask.id, { status })
                },
                // t-71：浮层内会话按钮失败时，提示条渲染在浮层内部（遮罩盖住顶部的 notice 横幅）。
                notice: detailNotice,
                onDismissNotice: () => setDetailNotice(null),
                openSession: (sessionId) => openSessionAction(sessionId),
              })
            : null,
        )
      }

      /* ── 槽位与右栏 tab 注册 ────────────────────────────────── */

      const describeErr = (error) => (error && error.message ? error.message : String(error))

      // 1) 右栏 tab 类型：任务看板是一个「页类型」（无资源地址，按 kind 打开）。
      //    引导页也会出现一个入口卡片，方便第一次发现。
      try {
        ctx.inject(['sidebarRightTabs'], (scope) => {
          scope.effect(
            () =>
              scope.sidebarRightTabs.register({
                id: TAB_TYPE_ID,
                kind: TAB_KIND,
                priority: 'extension',
                title: () => t('panel.label'),
                guide: [
                  {
                    id: 'taskboard',
                    order: 20,
                    title: () => t('panel.label'),
                    description: () => t('guide.description'),
                    icon: BoardGlyph,
                  },
                ],
              }),
            'dsh-taskboard: sidebar-right tab type',
          )
        })
      } catch (error) {
        console.warn('[dsh-dispatch-board] 右栏 tab 类型注册失败：' + describeErr(error))
      }

      // 2) 会话导航：看板里「对话 / 发起对话 / 执行对话」用它跳到对应会话。
      try {
        ctx.inject(['uiWorkspace'], (scope) => {
          uiWorkspaceService = scope.uiWorkspace
        })
      } catch (error) {
        console.warn('[dsh-dispatch-board] 会话导航服务注入失败：' + describeErr(error))
      }

      // 2b) 右栏导航：header 按钮用它 openTab。
      try {
        ctx.inject(['sidebarRight'], (scope) => {
          sidebarRightService = scope.sidebarRight
          scope.effect(
            () => () => {
              sidebarRightService = null
            },
            'dsh-taskboard: sidebarRight handle',
          )
        })
      } catch (error) {
        console.warn('[dsh-dispatch-board] 右栏服务注入失败：' + describeErr(error))
      }

      // 3) tab 正文与 chip。key = 类型定义里的 id。
      slots.inject('sidebar.right.pane.tab', () =>
        slots.register({ name: 'sidebar.right.pane.tab', key: TAB_TYPE_ID }, BoardTab),
      )
      slots.inject('sidebar.right.pane.tab.title', () =>
        slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_TYPE_ID }, BoardTabTitle),
      )

      // 4) 会话 header 里的入口按钮（带待开始数量角标）。看板本体在右侧栏，不占左侧菜单。
      slots.inject('conversation.session.header.actions', () =>
        slots.register(
          {
            name: 'conversation.session.header.actions',
            id: 'taskboard',
            order: 40,
            label: () => t('panel.label'),
          },
          HeaderBoardAction,
        ),
      )

      // 5) 左侧栏：任务看板（全部工作区，独立页面 + 待处理数量角标）。
      slots.inject('sidebar.panellist', () =>
        slots.register(
          {
            name: 'sidebar.panellist',
            id: 'taskboard-platform',
            order: 25,
            label: () => t('platform.label'),
            locale: 'taskboard',
          },
          PlatformPanelIcon,
        ),
      )
      slots.inject('main', () =>
        slots.register(
          { name: 'main', key: 'taskboard-platform', label: () => t('platform.label'), locale: 'taskboard' },
          PlatformBoard,
        ),
      )
    }

    exports.apply = apply
    // 不硬依赖 timer / std:timer：DSH 0.4.0-rc.1 将 timer 更名为 std:timer；
    // every() 优先 ctx.interval 并在不可用时自动退化为 window.setInterval（随 React useEffect 清理），
    // 一份客户端 bundle 同时兼容 DSH 0.2.2 / 0.3.x / 0.4.x。
    exports.inject = ['slots', 'connection', 'locale']

    /** 纯函数测试口（test/client.test.mjs 用 node:vm 加载后断言）。 */
    exports.__test = {
      DICT_ZH,
      DICT_EN,
      interpolate,
      fmtAgo,
      fmtClock,
      fmtInterval,
      shortSession,
      // v0.2.0 任务关联对话：worker 会话判定（assignee 只在能提取到会话 id 时算会话）
      workerSessionOf,
      extractSessionId,
      // v0.2.9：宿主独占的 workerSessionId（优先）+ 卡片「对话」的执行会话判定
      workerSessionIdOf,
      taskWorkerSession,
      groupTasks,
      statusAccent: STATUS_ACCENT,
      statusOrder: STATUS_ORDER,
      baseName,
      normalizePath,
      samePath,
      workspaceTitleOf,
      // v0.2.4：平台看板卡片的工作区标签（title 优先 / 目录名回退 / 空 cwd 占位）
      taskWorkspaceLabel,
      workspaceLabelNone: WORKSPACE_LABEL_NONE,
      tasksForWorkspace,
      tasksForFilter,
      // v0.2.3：看板「工作区」过滤选择的恢复 / 脏值回退
      resolveWorkspaceSelection,
      parseRichText,
      splitLooseSegments,
      renderInline,
      // v0.2.0 粘贴图片附件纯函数
      attachmentRef,
      attachmentIdsIn,
      insertAttachmentRef,
      removeAttachmentRef,
      clipboardImageFiles,
      splitPasteImages,
      isUploading,
      submitBlocked,
      noteAttachmentLimitText,
      maxPasteImages: MAX_PASTE_IMAGES,
      maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
      maxAttachmentMb: MAX_ATTACHMENT_MB,
      maxAttachmentCache: MAX_ATTACHMENT_CACHE,
      maxNoteAttachments: MAX_NOTE_ATTACHMENTS,
      // v0.2.0 组长条 / 派发模式纯展示函数
      dispatchModes: DISPATCH_MODES,
      dispatchModeOf,
      leadStatusKey,
      leadTitleTail,
      leadMainRow,
      taskLeadLabel,
      taskWorkspaceCwds,
      workspaceLeadRows,
      // v0.2.2「待你处理」（§1.9）派生列表
      needsUserTasks,
      withoutNeedsUser,
      // v0.5.3「待处理」派生列（§5.1.1）：提问卡 + 阻塞卡
      attentionTaskKind,
      attentionTasks,
      withoutAttention,
      lastErrorSummary,
      // t-89：侧栏角标贴「任务看板」文字右上角（标签 rect → 相对图标坐标 / 找宿主标签节点）
      labelBadgeAnchor,
      hostLabelNode,
    }

    return module.exports
  },
})
