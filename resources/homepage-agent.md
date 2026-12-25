# 站点助手 · 从发送到回填

浏览器只访问 Spring 的 `/api/agent/v1`。会话决定谁能读写，`requestId` 标识一次提交，`executionId` 指向可续订的 Python 执行。三者不能互换。先看[本地联调](site-guide-ai-local.md)和[聊天契约](site-guide-chat-contract.md)。

```mermaid
sequenceDiagram
  participant B as 浏览器
  participant J as Spring
  participant A as AI 服务
  B->>J: 初始化会话并提交 turns
  J->>J: 归属、去重、个人额度、规则
  alt 黑名单或 FAQ
    J->>J: 保存静态终态
    J-->>B: accepted、snapshot、terminal
  else 模型请求
    J->>J: 全站许可、保存 PENDING
    J->>A: POST executions
    A-->>J: executionId
    J-->>B: accepted
    J->>A: 订阅已有执行
    A-->>J: 快照、进度、来源与正文
    J-->>B: SSE
    opt 连接中断且已知执行
      B->>J: GET events 续订
    end
    J->>J: 保存正式结果
    J-->>B: terminal
  end
```

## 谁可以发送

[useSiteAssistant.ts](../mai-portfolio-frontend/app/composables/useSiteAssistant.ts) 的 `initialize`、`open` 和 `send` 管理抽屉、当前会话和临时气泡。[agentChat.ts](../mai-portfolio-frontend/app/api/agentChat.ts) 的 `createAgentChatApi` 负责同源请求和流解析。`GET /status` 提供开关、离线文案与当前身份的个人额度。匿名首次 `POST /conversations` 时，[AgentConversationOwnerResolver.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-agent/mai-portfolio-module-agent-service/src/main/java/dev/amai/portfolio/agent/component/AgentConversationOwnerResolver.java) 通过 HttpOnly Cookie `portfolio_agent_visitor` 标识访客。浏览器记住会话编号，正文由 Java 保存。重复初始化可找回当前会话，知道编号不能代替 Cookie。登录后 `POST /conversations/claim` 用原 Cookie 认领，账号可列出历史。

`POST /conversations/{id}/turns` 携带 UUID、问题和可选摘录。[AgentConversationController.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-agent/mai-portfolio-module-agent-service/src/main/java/dev/amai/portfolio/agent/controller/AgentConversationController.java) 解析身份，[AgentConversationServiceImpl.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-agent/mai-portfolio-module-agent-service/src/main/java/dev/amai/portfolio/agent/service/impl/AgentConversationServiceImpl.java) 的 `submit` 检查站点开关，`storeSubmission` 在事务内锁定所有者、确认会话归属并查原请求。同 ID 要匹配原会话和输入，已有执行走恢复。新问题还要排除同会话在途轮次。

## 哪些请求会调用模型

1. `checkPersonalQuota` 通过 [AgentTurnMapper.xml](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-agent/mai-portfolio-module-agent-service/src/main/resources/mapper/AgentTurnMapper.xml) 按所有者统计最近 24 小时 `quota_at`，访客与账号上限来自 `site_config`。清空、停止、失败不退还已登记额度。同一请求恢复不再扣一次。状态接口复用此窗口和身份口径，在无访客 Cookie 时直接返回零用量。助手抽屉在输入区显示剩余次数，收到受理收据、轮次结算（含限额拒绝）、停止、身份切换及认领成功后重新查询。额度读取失败时隐藏提示，旧请求的结果不会覆盖新身份的额度。
2. [AgentProtectionSnapshot.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-agent/mai-portfolio-module-agent-service/src/main/java/dev/amai/portfolio/agent/component/AgentProtectionSnapshot.java) 的 `match` 先规范化问题并检查黑名单，再做 FAQ 精确匹配。含摘录或规范化后超过 80 个码点跳过 FAQ。命中时 `insertStatic` 将答复、类型及零 token 写入 `agent_turn`，占个人额度，跳过全站模型许可。可以收到空执行编号的收据，直接读快照和终态。OWNER 通过 [AgentProtectionController.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-agent/mai-portfolio-module-agent-service/src/main/java/dev/amai/portfolio/agent/controller/AgentProtectionController.java) 的 `/api/v1/admin/agent/settings/protection` 管理 `templates` 与 `blocks`，对应 `site_static_template` 和 `agent_match_rule`。
3. 未命中时 [AgentGlobalQuota.java](../mai-portfolio-backend/mai-portfolio-modules/mai-portfolio-module-agent/mai-portfolio-module-agent-service/src/main/java/dev/amai/portfolio/agent/component/AgentGlobalQuota.java) 的 `requirePermit` 先申请滚动窗口许可。[RedisRateLimiter.java](../mai-portfolio-backend/mai-portfolio-framework/mai-portfolio-spring-boot-starter-redis/src/main/java/dev/amai/portfolio/redis/rate/RedisRateLimiter.java) 用 [RedisKeys.java](../mai-portfolio-backend/mai-portfolio-framework/mai-portfolio-spring-boot-starter-redis/src/main/java/dev/amai/portfolio/redis/define/cache/RedisKeys.java) 的 `rateLimit("sliding", "site-guide:chat")` 构造键，事件为请求编号。耗尽看 429，窗口不可用看 503，恢复见[Redis 说明](site-guide-ai-local.md)。随后 `insertPending` 登记，事务外 `sendStoredSubmission` 调 Python `POST /internal/v1/executions`，`attach` 绑定执行。[模型与工具](model-execution.md)可返回[文章引用](knowledge.md)。
4. 离线文案由 `system_offline` 提供。`isOfflineFallbackCode` 识别 `AGENT_OFFLINE`、`MODEL_UNAVAILABLE`。展示无需再调用模型，但上游可能已尝试执行，不能凭离线提示判定未扣额度。

## 断流、刷新与主动停止

- `runTurn` 处理 accepted，snapshot 覆盖旧正文，progress 只解释首字前阶段，sources 替换来源，delta 追加。Java `events` 通过 `reconcile/saveTerminal` 提交正式结果再发 terminal。浏览器失联时 Java 还可通过 `recoverTurn` 对账。打开面板后才读 `GET /conversations/{id}` 恢复最近一页，已完成的直接回填，活动执行按编号续订。
- `streamWithRetry` 每次重试重新检查是否已收到执行编号。有则 `GET /executions/{id}/events`，否则保留原请求体重发。缺 terminal 的 EOF 按断线处理。收到收据但未收到终态且未超时时，`restoreAfterReceipt` 限时 3 秒查一次详情，按 requestId 找终态。仍无法确认且已有正文时保留文本并提示中断。
- 首字预算从发送算 10 秒，及时收到 thinking 或 tool 可延至总计 20 秒，queued 不延期。首字前超时或网络失败会撤回临时气泡并尝试取消。主动 `stop` 先中止本地读取，未出字用 `POST /conversations/{id}/turns/{requestId}/cancel`，已有正文和执行编号则 `POST /executions/{id}/stop`。通知失败时以后续详情为准。

## 回答渲染与分块加载降级

- [HomeAssistant.vue](../mai-portfolio-frontend/app/components/site/HomeAssistant.vue) 通过 `defineAsyncComponent` 延迟异步加载 [AssistantTurnAnswer.vue](../mai-portfolio-frontend/app/components/site/AssistantTurnAnswer.vue)，仅在侧边栏打开且渲染器未失败时挂载，避免未打开侧边栏时将 `marked`、`dompurify`、`htmlparser2` 等富文本渲染依赖拉入全站首屏。
- [assistantMarkdown.ts](../mai-portfolio-frontend/app/utils/site/assistantMarkdown.ts) 在 `DOMPurify` 消毒与 DOM 转换后的非代码、非链接文本节点中识别合法无协议头域名（如 `github.com/WKING66`、`zh.wikipedia.org/wiki/人工智能`）：采用常见公开顶级域名白名单（排除 `.cc` 等源码后缀；`.app`/`.dev`/`.io`/`.net` 要求显式带路径以避免误伤 `ASP.NET`、`java.io`、`com.example.app`），支持 Unicode 路径并在空白、中英文句末标点与未配对右括号处截断，最终统一经 `sanitizeAnswerHref` 校验后输出带 `target="_blank" rel="noopener noreferrer"` 的外链。
- 异步回答组件首次挂载完成（`@vue:mounted`）时，仅当侧边栏处于打开态且滚动处于底部跟随态（`follow`）才在 `nextTick` 后滚动到最新回复，不打断用户向上回看历史记录。
- 若静态 ESM 分块加载失败（例如弱网命中浏览器失败缓存或站点发版后旧哈希 404），`onError` 会将 `answerRendererFailed` 置为 `true` 并结束本次异步加载，界面自动降级为纯文本展示当前轮次正文，同时在状态栏提供“刷新页面恢复”按钮；点击后执行 `window.location.reload()` 拉取最新构建清单与分块资源以恢复富文本渲染。
- **Mermaid 流式图表按需渲染（方案 A）**：[assistantMarkdown.ts](../mai-portfolio-frontend/app/utils/site/assistantMarkdown.ts) 在 `marked` 围栏代码 token 层以本次解析独有的高熵占位符提取 ` ```mermaid ` 围栏，在流式态下等待闭合围栏行换行确认（或流结束）后再判定闭合并保持源码不被 HTML 实体改写，同时隔离非 `mermaid` 代码与正文伪造占位符。仅当回答包含 Mermaid 节点时，[AssistantTurnAnswer.vue](../mai-portfolio-frontend/app/components/site/AssistantTurnAnswer.vue) 才通过 `defineAsyncComponent` 按需加载 [AssistantMermaidCard.vue](../mai-portfolio-frontend/app/components/site/AssistantMermaidCard.vue) 并以稳定序列 key 挂载，普通回答保持零额外分包开销，后续文本或第二张图继续流式输出时已渲染图表不销毁、不闪烁。卡片挂载即后台静默调用 [blogMermaid.ts](../mai-portfolio-frontend/app/utils/markdown/blogMermaid.ts) 的 `preloadBlogMermaid` 预载分包；围栏闭合后复用全局串行 `renderQueue`、`validateMermaidSource`、`safeSvg` 与 `cloneMermaidSvg` 输出安全 SVG，并以 260ms 平滑高度补间（遵循 `prefers-reduced-motion`，补间期间按帧通知贴底跟随并在上翻或卸载时立即停止）与轻位移淡入替换预览态，同时保留用户中途点开的源码抽屉；首次渲染或重试期间切换明暗主题时自动作废旧配色任务并按新主题重绘。两类异常分别降级恢复：卡片分块自身加载失败时由 `AssistantTurnAnswer.vue` 原位展示源码并通过「刷新页面恢复」复用整页刷新恢复链路；Mermaid 引擎分包失败、语法错误或触发安全限额时由卡片自身原位降级展示源码与「重试渲染」入口（跳过旧失败缓存重新入队）。全屏查看复用 [BlogMermaidCanvas.vue](../mai-portfolio-frontend/app/components/blog/BlogMermaidCanvas.vue)，通过 [mermaidFullscreen.ts](../mai-portfolio-frontend/app/utils/markdown/mermaidFullscreen.ts) 与文章正文 `BlogMermaid` 互斥，桌面端遵守 `--site-assistant-offset` 避让侧边栏且不拦截侧栏内 `Esc`，移动端全屏独立消费 `Esc`/`Tab` 防止双关底抽屉。
- **LaTeX/KaTeX 数学公式按需渲染**：[assistantMarkdown.ts](../mai-portfolio-frontend/app/utils/site/assistantMarkdown.ts) 在 `marked` 块级与行内词法扩展层识别 `$...$`、`\(...\)`、`$$...$$` 与 `\[...\]`（尊重行内反引号代码跨度与围栏代码块边界，避免未闭合 `$$` 跨围栏吞并代码块或抢占行内代码中的 `$`；跳过 `$10 - $20` 等货币金额，流式输出下未闭合公式及位于整段末尾且右边界未明的单 `$` 均暂缓判定直至右边界到达或流结束，公式内 `[n]` 还原为普通 LaTeX 不误计引用），并以独立高熵随机占位符保护源码穿过 `DOMPurify` 与白名单 DOM 转换，按文档顺序执行共享 `MATH_LIMITS`（单条字符、整条回答数量与累计字符防 DoS 上限）。仅当回答存在未超限的数学公式节点时，[AssistantTurnAnswer.vue](../mai-portfolio-frontend/app/components/site/AssistantTurnAnswer.vue) 才通过 `defineAsyncComponent` 按需加载 [AssistantMath.vue](../mai-portfolio-frontend/app/components/site/AssistantMath.vue)（仅此组件引入 `katex/dist/katex.min.css`），调用 [katexRender.ts](../mai-portfolio-frontend/app/utils/markdown/katexRender.ts) 的 `renderSafeKatexHtml`（动态 `import('katex')`、`trust: false`、独立宏环境、白名单标签/属性过滤与轻量 LRU 缓存），经 Vue `createStaticVNode` 挂载而不使用 `v-html`；语法错误、超限或分块加载失败均优雅降级为转义后的 LaTeX 原文，块级公式在抽屉窄栏内支持横向滚动且不撑破布局。

## 并排推挤侧边栏、历史菜单与联动交互

首页 SSR 直接输出 [首页提问区](../mai-portfolio-frontend/app/components/site/HomeAsk.vue) 和浮动入口。会话确认或助手开关返回前可编辑草稿，提交和快捷建议保持禁用。首次确认身份保留首帧草稿，后续切换账号清理旧草稿。助手关闭或状态查询失败后，提问区原位提供项目与笔记链接，保留已经输入的文字。

页头首帧用中性「账户」按钮占位。首页共享既有登录态请求确认 Cookie 后，才展示登录入口或个人账号；浏览器展示快照单独标记，避免旧昵称、头像或登录身份出现在确认前。认证和助手开关都在浏览器初始化，公开页面 SSR 不等待这两项。

- **桌面端并排推挤 / 移动端底部抽屉**：[HomeAssistant.vue](../mai-portfolio-frontend/app/components/site/HomeAssistant.vue) 在视口宽度 `>= 900px` 时以非阻塞 `<aside>` 停靠右侧并通过 `--site-assistant-offset` 协同 [app.vue](../mai-portfolio-frontend/app/app.vue) 的 `.site-stage`（`container: site / inline-size`）推挤主站宽度，不锁 `document.body` 滚动，支持左缘拖拽调宽（330–640px，双击恢复 420px）；用户拖拽偏好宽度与当前视口限宽分离维护并持久化到 `localStorage`，临时缩窄再放宽窗口自动恢复原偏好宽度。视口 `< 900px` 时自动切换为底部 82dvh 模态抽屉（`role="dialog"`、`aria-modal="true"`），打开期间锁定滚动并将 `#__nuxt` 置为 `inert`、在抽屉内循环 `Tab` 焦点，关闭时先解除 `inert` 再还原焦点。抽屉开合、在展开态跨越移动端断点以及展开态卸载时，统一派发 `SITE_ASSISTANT_DRAWER_EVENT`（`site-assistant:drawer-state`，定义于 [assistantHistory.ts](../mai-portfolio-frontend/app/utils/site/assistantHistory.ts)，携带 `{ open, mobile }`）：阅读页移动端目录（`<= 1199px`）据此收起浮层，篇内查找（`DocumentSearch.vue` 开启 `closeOnAssistantOpen` 时）仅在移动端覆盖抽屉（`< 900px`）开启时静默关闭且拦截打开，而在 `900–1199px` 与 `>= 1200px` 并排侧栏下保持可用（详见[前端结构](frontend-structure.md#共享渲染与按需加载边界)）。
- **动态高度输入框与快捷键**：侧边栏输入区使用 `<textarea>`，优先依赖 CSS `field-sizing: content`（`min-height: 32px`、`max-height: 144px`、超限内部滚动）并在不支持浏览器中以 `scrollHeight` 回退同步，随输入、粘贴、删减、清空发送及侧栏调宽自动伸缩；`Enter` 提交、`Shift+Enter` 换行，并结合 `isComposing`、`compositionstart/end` 与 `keyCode === 229` 防止中文等 IME 组合态误发送；既有 `ASSISTANT_QUESTION_LIMIT` 字数上限校验保持不变。
- **历史会话菜单**：已登录态由 [AssistantHistoryMenu.vue](../mai-portfolio-frontend/app/components/site/AssistantHistoryMenu.vue) 与 [assistantHistory.ts](../mai-portfolio-frontend/app/utils/site/assistantHistory.ts) 提供原生 Popover 下拉菜单，支持关键词筛选、上海时区时间分桶（今天 / 昨天 / 最近 7 天 / 更早）、当前项勾选、展开更早条目、游标分页加载更多及新建会话；清空当前对话仍经二次确认条调用 `POST /conversations/{id}/clear`。
- **单会话正文分页**。登录身份确认后立即用访客 Cookie 认领，服务端尚未确认结果时仅原账号可以重试。打开面板或发起快捷提问才读取会话正文，失败后重开可重试。列表每页 20 个会话。详情按轮次 ID 的逆序读取最新 10 轮，响应内按正序展示。向上滚动接近顶部或点击「加载更早的对话」时，将 `olderCursor` 作为排他 `before` 参数发送，直至读完已保留且未删除的轮次。数据库沿用会话轮次索引，仍按当前身份检查会话归属。
- 前端按请求号去重并将更早页面追加到当前显示内容上方，用原第一轮的 DOM 位置保持阅读位置。标题采用会话元信息，翻页时保持稳定。切换会话、清空或切换账号会取消旧分页请求。面板关闭时已在途的回答仍继续接收，重新打开复用当前会话。显示分页与模型上下文采用各自的查询和限制。
- 收到收据后断流时，`GET /conversations/{id}/turns/{requestId}` 单独读取该轮的落库结果。这样即使其他标签页已经追加多轮，原轮次仍可按请求号确认。归属检查和逻辑删除过滤同样适用。
- **来源跳转与划词放开**：桌面并排模式下点击回答来源链接（`/blog/<slug>`）在左侧主站跳转且保持右侧侧边栏展开不中断，行内脚注仍定位高亮对应来源行；移动端跳转时收起底部抽屉。桌面并排展开期间同步放开左侧主内容区划词引用，沿用 [assistantSelection.ts](../mai-portfolio-frontend/app/utils/site/assistantSelection.ts) 与 [assistantQuestion.ts](../mai-portfolio-frontend/app/utils/site/assistantQuestion.ts) 全栈校验与结构化摘录协议，并按左侧可用宽度钳制划词工具栏防止越界覆盖侧边栏；按 `Esc` 收起划词工具栏时调用 `event.preventDefault()` 消费事件，避免同时关闭文章详情页的 Mermaid 放大层。

## 排障演练 · 首段正文后网络断开

保留浏览器网络记录，短暂断网再恢复。先查 accepted 的执行编号和续订 GET，确认快照覆盖旧文本且没有新 requestId。若续订失败，刷新并对比详情与网站 `agent_turn`。库中完成而页面重复，查 `runTurn` 事件应用。网站仍活动则按执行编号查 Python 快照和 Java `recoverTurn`。若 Python 也已失败，转查[供应商断流](model-execution.md)。前端目录运行 `pnpm test tests/unit/site/agentChat.test.ts tests/unit/site/siteAssistant.test.ts tests/unit/site/assistantAsyncAnswer.test.ts tests/unit/site/assistantMermaid.test.ts`。真实代理重连和 Cookie 归属另按上述步骤验证。
