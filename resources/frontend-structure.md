# 前端代码结构

应用源码位于 `mai-portfolio-frontend/`。本文说明当前入口与职责归属；后续开发和 Review 执行 [前端编码规范](../docs/development/frontend-coding-style.md)，不在此维护另一套规则。

```text
app/
  components/    # account、admin、auth、blog、editor、profile、project、site、ui
  composables/   # 页面与编辑会话状态
  utils/
    markdown/    # 共享解析、公式、Mermaid、code 高亮
    blog/        # 章节、资源身份、slug
    editor/
      code/        # CodeMirror、格式化、代码选区
      interaction/ # 多块选择、拖拽、章节、表格、剪贴板
      markdown/    # 画布导入导出、语义校验及 Worker 客户端
      session/     # 初始化、资源、保存契约与博客持久化
      math/        # 公式预览调度及布局
      diagnostics/ # 手动开启的性能采样
    account/ assets/ project/ site/
  workers/       # Markdown、代码高亮、代码格式化、编辑校验入口
scripts/         # 包管理器校验、Shiki 语言元数据生成
tests/
  unit/          # 按领域组织的功能测试
  fixtures/      # 固定输入
  support/       # 仅测试使用的上传、保存与校验适配
```

## 编辑会话的职责

- `components/blog/BlogEditor.vue` 持有实际文章会话，连接 API、资源上传和正文／属性保存。
- `components/editor/ImmersiveWorkbench.client.vue` 组织画布、目录和设置交互。属性保存与正文保存保持独立。
- `composables/useCanvasDocument.ts` 管理画布文档、初始化、后台校验及保存准备；必须注入真实持久化入口。
- `utils/editor/session/types.ts` 统一保存快照、文章属性和持久化接口，避免类型分散或互相引用实现。
- `utils/editor/markdown/validation.ts` 是 Worker 与测试共用的画布校验入口，复用当前导入、导出及完整语义校验。已移除旧源码双栏协议及其独立解析链。

公开阅读页与编辑器共享 Markdown 和阅读内容块能力；编辑器仍使用自己的 ProseMirror 文档和节点视图。多块选区、拖拽、表格多选、撤销和公式预览调度保留现有实现。历史单行／单列表格辅助入口不再作为另一套交互保留。

## 共享渲染与按需加载边界

- **SSR 外部样式表与 KaTeX 按需加载**：`nuxt.config.ts` 设置 `features: { inlineStyles: false }`，避免每次文章回源 SSR 重复内联组件与 KaTeX `<style>`，改由 `<head>` 中阻塞渲染且带 1 年 `immutable` 缓存的外链样式表交付（不引入 FOUC）。全局样式入口 `app/assets/css/main.css` 不再引入 `katex/dist/katex.min.css`。共享安全 KaTeX 渲染与标签/属性白名单过滤收拢在 `utils/markdown/katexRender.ts`（零 Comark 依赖，供 `utils/markdown/blogMath.ts` 与 AI 助手共用 `MATH_LIMITS`、独立宏环境与 `trust: false`）。样式归属 `components/blog/BlogMath.vue` 与 `components/site/AssistantMath.vue`，分别由阅读页 `components/blog/BlogRenderer.vue`、编辑器 `components/editor/ImmersiveMath.vue` 与 AI 助手 `components/site/AssistantTurnAnswer.vue` 通过 `defineAsyncComponent` 按需加载；编辑器在异步公式组件首次挂载后递增修订计数重新绑定尺寸观察器，避免无公式页面与普通对话首屏加载 KaTeX 样式与字体声明。
- **公共阅读图片渲染**：`components/blog/BlogImage.vue` 直接渲染原生 `<img loading="lazy" decoding="async">`，不再通过 `ProseImg` 引入 `motion-v`。
- **正文链接**：`components/blog/BlogLink.vue` 通过 `utils/blog/resources.ts` 分类。优先使用配置的 siteUrl 的 origin，否则取首屏请求或浏览器 origin 并在水合时复用。站内普通链接禁止 /api、/admin 和上级目录穿越；asset、resource 引用仅允许当前文章清单中 READY 的安全地址，用原生 a[download] 请求授权下载 API，避免 ProseA 把下载请求交给页面路由而显示 404。外站 HTTP(S) 链接弹窗展示完整地址，可复制；取消或关闭留在原页，确认后隔离 opener 在新窗口打开。
- **Prose 与正文热路径轻量化**：`nuxt.config.ts` 的 `components:extend` 将 Nuxt UI Prose 组件改为非全局注册，避免入口全局懒加载预取未使用的 `ProseImg`（含 `motion-v`）；正文阅读器 `components/blog/BlogRenderer.vue` 通过 `utils/blog/proseElements.ts` 的零 Proxy 函数式原语输出静态正文标签（类名与 `@nuxt/ui` Prose 主题保持一致，无类名的 `strong`/`em`/`tbody` 由 Comark 直出原生标签），`components/blog/BlogChapter.vue` 与 `components/blog/BlogCodeBlock.vue` 使用原生 `<button>`、`<select>`、`<pre>` 及内联 SVG 替代重型 `<UButton>`、`<USelect>` 与 `<ProsePre>`，显著降低 `/blog/:slug` SSR 组件实例化开销；`BlogLink` 与编辑器图片模板仍按需复用。
- **代码块与 Mermaid 异步组件**：`components/blog/BlogRenderer.vue` 仅在 AST 命中对应节点时通过 `defineAsyncReadingComponent` 加载 `BlogCodeBlock.vue` 与 `BlogMermaid.vue`；分块请求失败时回退 `utils/blog/readingFallbacks.ts` 中的静态只读组件，以 Vue 文本节点转义展示完整源码并支持复制，不执行源码且不阻断正文。`BlogCodeBlock.vue` 在组件挂载且确实需要补色时才动态导入 `utils/markdown/code/codeHighlightClient.ts` 并初始化 `workers/codeHighlight.ts`，高亮客户端或 Worker 失败时保留完整纯文本代码；纯文本文章不预载/下载高亮 Worker、Shiki/WASM/语言包、代码主题选择器或图表全屏弹层。Mermaid 组件仍在接近阅读位置时才动态加载渲染库并输出经安全检查的 SVG；全屏查看采用非模态 `<Teleport to="body">` 放大层（`.blog-mermaid-modal`，`z-index: 34`，`inset-inline-end: var(--site-assistant-offset, 0px)`），在桌面端与 AI 侧边栏开合/拖拽调宽实时联动且不遮挡或阻塞 `.assistant-panel`，`Esc` 退出并恢复正文画布焦点（焦点位于侧边栏或菜单内时不拦截），文章内容变更时统一经 `closeFullscreen()` 清理状态与焦点引用。
- **`blogMarkdown` Web Worker 延迟加载**：`components/blog/BlogRenderer.vue` 在 SSR 阶段直接于服务端解析 Markdown；客户端仅在正文变化或实际触发客户端解析时才动态导入 `utils/markdown/parseClient.ts` 并初始化 `workers/blogMarkdown.ts`，避免 SSR 直达页面首屏预载解析 Worker。
- **站点助手回答异步渲染、并排侧边栏与历史菜单**：`components/site/HomeAssistant.vue` 采用桌面并排推挤 / 移动端底部抽屉模式，将 `AssistantHistoryMenu.vue`、`AssistantReplyProgress.vue`、`AssistantTurnQuestion.vue` 与 `AssistantTurnAnswer.vue` 统一改为 `defineAsyncComponent` 延迟加载（历史菜单在首次打开抽屉前不挂载，开启后经 `loggedIn && drawerActivated` 保留实例状态以维持搜索与展开状态，详见 [站点助手](homepage-agent.md#回答渲染与分块加载降级)），侧边栏未打开时不将历史菜单、对话气泡与回答 Markdown 渲染依赖及样式打入首屏；全部异步分包加载失败时均提供纯文本/状态降级与整页刷新恢复入口。
- **站点助手 Mermaid 流式图表按需渲染与全屏互斥**：`utils/site/assistantMarkdown.ts` 通过随机占位符提取流式/闭合 `mermaid` 围栏，`components/site/AssistantTurnAnswer.vue` 仅在命中图表节点时异步加载 `components/site/AssistantMermaidCard.vue`（辅以 `utils/site/assistantMermaid.ts`）；卡片复用 `utils/markdown/blogMermaid.ts` 的 `preloadBlogMermaid`、串行安全队列与 SVG 消毒克隆链路实现方案 A 统一卡片高度补间，并经 `utils/markdown/mermaidFullscreen.ts` 与 `components/blog/BlogMermaid.vue` 保持全屏互斥与 `--site-assistant-offset` 避让协同。
- **文章目录全宽高亮与行尾折叠**：`components/blog/BlogToc.vue` 与 `components/blog/BlogTocTree.vue` 配合 `utils/blog/chapters.ts`（`countTocDescendants`）实现整行渐变高亮贴合左侧导轨、行尾折叠箭头与折叠后子项数徽标、以及受 AI 侧边栏挤压时的容器查询自适应收起。
- **窄屏移动端吸顶目录条（`BlogMobileToc.vue`）**：在 `< 1200px`（`useMediaQuery('(width < 1200px)')`）公开阅读页中，`components/blog/BlogToc.vue` 经 `#compact` 插槽渲染 `components/blog/BlogMobileToc.vue` 并 `<Teleport to="body">`；页面初始（`y === 0`）隐藏，滚入正文（`y > 0`）后固定吸顶于顶栏下方（`height: 45px`、`z-25`），`BlogToc` 高亮边界与标题 `scroll-margin-top` 同步为 `headerHeight + 60`。采用策略 3A 单一进度指示：隐藏 `.blog-reading-meter`，仅保留吸顶条左侧圆形进度环（进度由触发按钮的无障碍文本播报，100% 时显示 `✓`）。面板与工具条同宽，最高 416px，提供章节筛选、层级轨迹、上下节及回顶；跳转前展开折叠祖先，桌宠跟随激活标题实际文字末端。桌面 `>= 1200px` 与传入 `scrollRoot` 的编辑器预览均保持隔离，编辑器继续在独立画布内滚动并沿用 `<USlideover>` 抽屉。浮层层级为吸顶条 `z-25`、目录 `UPopover` `z-[36]`、`SiteHeader` 移动端菜单 `z-50`；目录弹窗与 `DocumentSearch` 双向互斥，`BlogRenderer.vue` 与 `HomeAssistant.vue` 共享 `useState('site-assistant-open', () => false)`（助手卸载时复位），窄屏助手抽屉展开时隐藏吸顶目录并关闭/禁用篇内查找。点击章节使用 VueUse `useTimeoutFn` 延迟约 `350ms` 跳转（连点重置计时、收起/卸载清 timer 并复位目标），当 `prefers-reduced-motion: reduce`、未配置或图标加载失败时改为直跳。装饰图标由 `runtimeConfig.public.tocPetUrl`（`NUXT_PUBLIC_TOC_PET_URL`，默认 `/images/toc-pet.svg`，支持 `petSrc` 覆盖）提供，加载失败静默隐藏。
- **Shiki 语言目录纯元数据清单**：`utils/markdown/code/codeLanguages.ts` 读取静态生成的 `utils/markdown/code/shikiLanguageMetadata.ts`（仅含 `id`、`name`、`aliases`，不含动态 `import()` 闭包），避免主线程与高亮 Worker 重复打包 Shiki 语法。升级 `shiki` 后在 `mai-portfolio-frontend/` 运行 `node scripts/generate-shiki-languages.mjs` 重新生成。

## 管理端数字人配置中心

- `components/admin/AgentSettingsEditor.vue` 组织 5-Tab 工作台：**供应商与模型**（`providers`）、**执行链**（`routes`）、**钱包**（`wallets`，`KeepAlive` 缓存）、**Prompt**（`prompts`）、**站点与保护**（`site`，同 Tab 挂载 `AgentSiteSettings.vue` 与 `AgentProtectionEditor.vue`，站点限额与保护规则各自保持独立保存）。
- **执行链**：`AgentExecutionChain.vue` 按供应商分组筛选候选，右栏按主备顺序展示故障转移。Chat 和 Embedding 独立保留草稿、顺位数及未保存标记，加入、设为主用、调整顺序、移出均需显式保存。撤销只影响当前场景，保存空链会暂停该能力。
- **受保护删除与状态同步**：`api/agentSettings.ts` 提供 `deleteProvider` / `deleteModel` 与 `shouldRefreshCatalog`。删除前弹出 `UModal` 二次确认（删除中禁用关闭与按钮）；后端受保护校验拒绝被执行链引用的模型或仍有模型的供应商，错误提示保留具体原因，返回 `409`、`404` 或相关错误码（`AI_SETTINGS_MODEL_IN_ROUTE`、`AI_SETTINGS_PROVIDER_HAS_MODELS`、`AI_SETTINGS_CONFLICT`、`AI_SETTINGS_NOT_FOUND`）时自动刷新目录。
- **未保存离开保护**：汇总所有表单 `dirty` 与 `pending`（含删除中状态）；`UTabs` 采用 `activation-mode="manual"`，有未保存变更时切换 Tab 经 `AdminDiscardChanges` 确认放弃后才卸载原面板，取消则保留原表单与版本基线；路由离开由 `useAdminFormLeave` 统一保护。
- **字段帮助提示**：`components/admin/AgentFormField.vue` 将说明放入 `UFormField` label 旁的 `#hint` 插槽，使用非受控 `UPopover`（`mode="hover"`、`:open-delay="150"`、`:enable-touch="true"`），保证同排控件起点对齐。

演示路由、模拟保存与模拟上传不进入正式运行路径。固定测试数据和测试替身放在 `tests/`，手动性能采样保留在编辑工具栏，默认不开启。

## 公开数据、正文和媒体

- Nuxt 首次水合直接读取本次 SSR 的 payload。公开资料可由浏览器 Pinia 跨页复用，管理端写入成功后按修订世代失效。首页代表作和项目分页每次回访均重新核实匿名公开投影，等待或失败时隐藏旧项目。公开正文首屏后每次进入也重新请求匿名详情，只有该路由当前投影通过复核才挂载阅读器。客户端 SPA 导航继续用 `cache: 'no-store'` 复核文章和项目，独立 payload 不进页面缓存。
- **公开 HTML 缓存**。无参匿名 GET 的 `/`（资料、项目、笔记）、`/blog`、`/projects` 和 `/blog/<slug>`（已发布正文及作者资料）通过 `app/utils/site/publicPageSsr.ts` 登记全部依赖的业务成功与投影完整性。Nitro 的 `server/plugins/publicPageCacheHeaders.ts` 复核原始路径、身份、旁路、状态和响应 Cookie，仅完整 200 HTML 返回 `X-Accel-Expires: 480`、`Cache-Control: public, no-cache` 与全文弱 ETag。网关缓存 8 分钟，浏览器每次协商，文章下架需立即生效时执行 `sudo mai cache --bypass`。降级、错误、登录态、带参及其他页面返回 `X-Accel-Expires: 0` 和 `private, no-store`，直接发送的 JSON 错误由 `server/pageError.ts` 补齐。网关剥离主题 Cookie 后，首绘脚本和顶栏双图标按根主题显示，压缩和 Vary 由网关负责。
- `utils/markdown/publicParseCache.ts` 按完全相同的正文复用已通过公开详情复核的 AST。每个 SSR 进程及每个浏览器页面各最多保留 64 篇、合计 60 万字符，按最近使用淘汰，解析失败出缓存。首次水合的 AST 也可用于同一浏览器内的回访。草稿预览在自己的组件和 Worker 任务内解析，资源投影从本次授权响应单独注入。
- 资料、封面、文章资源和账号头像使用响应提供的同源 `/api/v1/media/public/{id}/{tag}` 或 `/api/v1/media/private/{id}`。正文与编辑器仍保存 `resource://` 或 `asset://` 引用。账号本地快照只接受同源私有头像路径，历史外链快照会重新读取账号资料。
- `proxy` 模式的媒体缓存由部署网关和后端响应头控制。`direct` 模式先旁路网关缓存，后端对 GET 鉴权后返回带 `no-store` 的 OSS 302，浏览器自然跟随。HEAD 用于探测，验收切换用 GET 检查重定向。Nuxt 本地备用代理也透传此重定向。部署 CSP 的 `img-src` 须允许实际的 OSS 源。媒体附件作为链接打开，文章 Markdown／ZIP 导出则继续从同源鉴权端点获取 Blob；导出的 Markdown 资源链接受原站访问权限约束。

## 开发与验证

使用 Node.js 24 与 pnpm。在应用目录执行：

```sh
pnpm dev
pnpm typecheck
pnpm test -- tests/unit/editor/canvasDocument.test.ts --maxWorkers=2
pnpm build
```

`pnpm typecheck` 同时检查应用和独立测试目录。测试移出 `app/`，避免被 Nuxt 当成运行时代码；`tsconfig.tests.json` 保留测试的类型检查。

按改动范围选择验证；类型、单元测试和构建不能替代真实浏览器的输入、选择与拖拽验收。
