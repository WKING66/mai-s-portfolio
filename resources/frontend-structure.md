# 前端代码结构

应用源码位于 `mai-portfolio-frontend/`。本文说明当前入口与职责归属；后续开发和 Review 执行 [前端编码规范](../docs/development/frontend-coding-style.md)，不在此维护另一套规则。

```text
app/
  components/    # account、admin、auth、blog、editor、profile、project、site、ui
  composables/   # 页面与编辑会话状态
  utils/
    markdown/    # 共享解析、公式、Mermaid、code 高亮
    blog/        # 章节、资源身份、slug、阅读进度与移动端目录几何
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
- **Prose 与正文热路径轻量化**：`nuxt.config.ts` 的 `components:extend` 将 Nuxt UI Prose 组件改为非全局注册，避免入口全局懒加载预取未使用的 `ProseImg`（含 `motion-v`）；正文阅读器 `components/blog/BlogRenderer.vue` 通过 `utils/blog/proseElements.ts` 的零 Proxy 函数式原语输出静态正文标签（类名与 `@nuxt/ui` Prose 主题保持一致，无类名的 `strong`/`em`/`tbody` 由 Comark 直出原生标签），`components/blog/BlogChapter.vue` 与 `components/blog/BlogCodeBlock.vue` 使用原生 `<button>`、`<select>`、`<pre>` 及内联 SVG 替代重型 `<UButton>`、`<USelect>` 与 `<ProsePre>`，显著降低 `/blog/:slug` SSR 组件实例化开销；`BlogLink` 与编辑器图片模板仍按需复用。
- **代码块与 Mermaid 异步组件**：`components/blog/BlogRenderer.vue` 仅在 AST 命中对应节点时通过 `defineAsyncReadingComponent` 加载 `BlogCodeBlock.vue` 与 `BlogMermaid.vue`；分块请求失败时回退 `utils/blog/readingFallbacks.ts` 中的静态只读组件，以 Vue 文本节点转义展示完整源码并支持复制，不执行源码且不阻断正文。`BlogCodeBlock.vue` 在组件挂载且确实需要补色时才动态导入 `utils/markdown/code/codeHighlightClient.ts` 并初始化 `workers/codeHighlight.ts`，高亮客户端或 Worker 失败时保留完整纯文本代码；纯文本文章不预载/下载高亮 Worker、Shiki/WASM/语言包、代码主题选择器或图表全屏弹层。Mermaid 组件仍在接近阅读位置时才动态加载渲染库并输出经安全检查的 SVG；全屏查看采用非模态 `<Teleport to="body">` 放大层（`.blog-mermaid-modal`，`z-index: 34`，`inset-inline-end: var(--site-assistant-offset, 0px)`），在桌面端与 AI 侧边栏开合/拖拽调宽实时联动且不遮挡或阻塞 `.assistant-panel`，`Esc` 退出并恢复正文画布焦点（焦点位于侧边栏或菜单内时不拦截），文章内容变更时统一经 `closeFullscreen()` 清理状态与焦点引用。
- **`blogMarkdown` Web Worker 延迟加载**：`components/blog/BlogRenderer.vue` 在 SSR 阶段直接于服务端解析 Markdown；客户端仅在正文变化或实际触发客户端解析时才动态导入 `utils/markdown/parseClient.ts` 并初始化 `workers/blogMarkdown.ts`，避免 SSR 直达页面首屏预载解析 Worker。
- **站点助手回答异步渲染、并排侧边栏与历史菜单**：`components/site/HomeAssistant.vue` 采用桌面并排推挤 / 移动端底部抽屉模式，将 `AssistantHistoryMenu.vue`、`AssistantReplyProgress.vue`、`AssistantTurnQuestion.vue` 与 `AssistantTurnAnswer.vue` 统一改为 `defineAsyncComponent` 延迟加载（历史菜单在首次打开抽屉前不挂载，开启后经 `loggedIn && drawerActivated` 保留实例状态以维持搜索与展开状态，详见 [站点助手](homepage-agent.md#回答渲染与分块加载降级)），侧边栏未打开时不将历史菜单、对话气泡与回答 Markdown 渲染依赖及样式打入首屏；全部异步分包加载失败时均提供纯文本/状态降级与整页刷新恢复入口。
- **站点助手 Mermaid 流式图表按需渲染与全屏互斥**：`utils/site/assistantMarkdown.ts` 通过随机占位符提取流式/闭合 `mermaid` 围栏，`components/site/AssistantTurnAnswer.vue` 仅在命中图表节点时异步加载 `components/site/AssistantMermaidCard.vue`（辅以 `utils/site/assistantMermaid.ts`）；卡片复用 `utils/markdown/blogMermaid.ts` 的 `preloadBlogMermaid`、串行安全队列与 SVG 消毒克隆链路实现方案 A 统一卡片高度补间，并经 `utils/markdown/mermaidFullscreen.ts` 与 `components/blog/BlogMermaid.vue` 保持全屏互斥与 `--site-assistant-offset` 避让协同。
- **文章目录、移动端单行吸顶条与查找协同**：
  - **桌面端与受挤压回落（`>= 1200px`）**：`components/blog/BlogToc.vue` 与 `components/blog/BlogTocTree.vue` 配合 `utils/blog/chapters.ts`（`countTocDescendants`、`visibleToc`）实现整行渐变高亮贴合左侧导轨、行尾折叠箭头与子项数徽标；在 `app/assets/css/blog-reading.css` 中，仅当桌面视口 `>= 1200px` 且 AI 并排侧栏挤压主内容容器至 `@container site (max-width: 960px)` 时，回落原有左侧抽屉紧凑按钮（`.blog-toc-compact-toggle` / `USlideover`）并保留独立 `.blog-reading-find` 查找入口，不混用移动端吸顶条。
  - **移动端滚动触发固定吸顶条、桌宠过渡跳转与单一进度（`<= 1199px`）**：`components/blog/BlogTocMobile.vue` 配合纯几何/状态模块 `utils/blog/mobileToc.ts` 取代旧抽屉。`<= 1199px` 下目录条脱离文档流固定吸附于 `.site-header` 正下方（`position: fixed; left: 0; right: var(--site-assistant-offset, 0px)`，`--blog-mobile-toc-height: 2.75rem`，`.blog-reading-toc` 高度归零不插入文章头部与正文之间），由 `shouldShowMobileTocBar` 在首屏 `BlogArticleIntro` 区域保持隐藏与 `inert`，向下滚动越过文章头部进入正文后平滑吸附显现，滚回文章头部时自动收起浮层并隐藏，同时按显现态动态补偿 `measureStickyHeaderOffset` 与标题 `scroll-margin-top`。策略 3A：`<= 1199px` 且存在移动目录条时隐藏页面顶沿 2px 线性 `.blog-reading-meter`，仅保留目录条内的 30×30 环形百分比进度环（复用 `computeReadingProgress` 与 `computeMobileTocRing`，`>= 98%` 切为完成勾选），桌面端 `>= 1200px` 保持线性进度条正常显示。展开浮层包含标题筛选（`buildMobileTocEntries`）、基于 `buildSteppedRailVertices`/`sliceRailVerticesByY`/`computeMobileRailState` 单一纵向单调向下 45° 阶梯折线切片的双态 SVG 导轨、正文折叠态标记及「上一节 / 下一节 / 回顶」底栏；点击目录项或「上一节 / 下一节」时经 `computeMobileTocNavDelay` 先更新预览高亮与导轨并等待像素桌宠完成位移跳跃动画（`MOBILE_TOC_PET_NAV_DELAY_MS`）后再关闭浮层、滚动定位并恢复焦点，延迟期间连续点击或手动关闭/`Esc`/点外部/滚回头部立即取消前一次待执行跳转，开启 `prefers-reduced-motion: reduce` 或桌宠未启用/隐藏时直跳 0ms。浮层 `maxHeight` 由 `computeMobileDropdownMaxHeight` 结合 `visualViewport` 可见高度、目录条底边与可见右下角 `.assistant-launch` 悬浮按钮顶边动态计算（默认上限 `416px`，未检测到按钮时按底部 `88px` 余量退让）。
  - **篇内查找入口迁移与互斥联动**：`<= 1199px` 且存在目录时，`blog-reading.css` 隐藏独立 `.blog-reading-find`，`components/blog/BlogRenderer.vue` 通过 `BlogToc.vue` 的 `searchOpen`/`searchDisabled` 与 `toggleSearch`/`closeSearch` 将入口收纳进 `BlogTocMobile.vue` 的 `.mtoc-find-btn`（无目录文章与桌面端保留原位置）。`BlogRenderer.vue` 向 `components/blog/DocumentSearch.vue` 传入 `mobileTop`、`mobileAnchor`（仅锚定可见态 `.blog-toc-mobile.is-visible .mtoc-bar-row`）、`fallbackFocus`（`<= 1199px` 优先回焦可见 `.mtoc-find-btn`）与 `closeOnAssistantOpen`；`DocumentSearch.vue` 依 `visualViewport`、顶栏底边与目录条底边动态约束 `top`、`maxHeight` 与拖拽上界（`measureDockableMobileAnchorBottom` 在目录条未显示、离屏或下方可用空间不足时退回顶栏安全位置，极端矮视口仍保留至少 `88px` 可见高度），桌面与移动端宽度均按 `--site-assistant-offset` 避让 AI 并排侧栏。目录与查找、顶栏移动菜单（经 `constants/navigation.ts` 的 `SITE_MOBILE_NAV_EVENT` / `BLOG_MOBILE_TOC_EVENT`）双向互斥；`Esc`/点击遮罩关闭目录并恢复触发按钮焦点，导航跳转关闭浮层后将焦点移至目标标题，键盘触发「回顶」后回焦目录触发按钮，滚回头部隐藏时自动失焦收起，窗口拉回桌面隐藏态时自动收起浮层。与 AI 助手的跨层互斥统一订阅 `utils/site/assistantHistory.ts` 的 `SITE_ASSISTANT_DRAWER_EVENT`（详见 [站点助手](homepage-agent.md#并排推挤侧边栏历史菜单与联动交互)）：`BlogToc.vue` 在 `open && innerWidth <= 1199` 时关闭移动目录浮层；`DocumentSearch.vue` 仅在移动端覆盖抽屉（`< 900px`）开启时静默关闭且不抢焦点、拦截该态打开请求与快捷键，`900–1199px` 与 `>= 1200px` 并排侧栏下保持查找可用。
  - **目录桌宠配置与降级行为**：`nuxt.config.ts` 新增公共运行时配置 `runtimeConfig.public.tocPetUrl`，默认 `'/images/toc-pet.svg'`（对应 `public/images/toc-pet.svg` 的 `36×30` 像素 SVG，按 Nuxt 约定可通过 `NUXT_PUBLIC_TOC_PET_URL` 运行时覆盖）。`normalizeTocPetUrl` 按优先级解析：`BlogToc`/`BlogTocMobile` 的显式 `petSrc` prop（传空串或纯空白可局部禁用）→ `runtimeConfig.public.tocPetUrl` → `DEFAULT_TOC_PET_URL`。桌宠由 `computePetPosition` 定位在当前高亮目录项行尾并随章节切换轻跳（遵守 `prefers-reduced-motion`）；当解析结果为空时直接不渲染 `<img>` 且移除 `.mtoc-item` 右侧 `44px` 预留间距（`.is-pet-hidden`），图片加载触发 `@error` 时静默隐藏槽位、零破图占位且不阻断目录交互，切换 `resolvedPetUrl` 后重置错误态。
- **Shiki 语言目录纯元数据清单**：`utils/markdown/code/codeLanguages.ts` 读取静态生成的 `utils/markdown/code/shikiLanguageMetadata.ts`（仅含 `id`、`name`、`aliases`，不含动态 `import()` 闭包），避免主线程与高亮 Worker 重复打包 Shiki 语法。升级 `shiki` 后在 `mai-portfolio-frontend/` 运行 `node scripts/generate-shiki-languages.mjs` 重新生成。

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
