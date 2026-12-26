import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transpileModule } from 'typescript'
import { computed, nextTick, ref, watch } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import * as assistantCitationsModule from '../../../app/utils/site/assistantCitations'
import * as assistantHistoryModule from '../../../app/utils/site/assistantHistory'
import {
  ASSISTANT_HISTORY_INITIAL_VISIBLE,
  ASSISTANT_PANEL_DEFAULT_WIDTH,
  ASSISTANT_PANEL_MAX_WIDTH,
  ASSISTANT_PANEL_MIN_WIDTH,
  ASSISTANT_PANEL_WIDTH_STORAGE_KEY,
  buildHistoryMenuGroups,
  clampAssistantPanelWidth,
  computeFallbackPopoverPosition,
  formatHistoryTimeLabel,
  resolveCurrentConversationTitle,
  resolveHistoryGroupLabel,
} from '../../../app/utils/site/assistantHistory'
import * as assistantQuestionModule from '../../../app/utils/site/assistantQuestion'
import { formatAssistantQuestion } from '../../../app/utils/site/assistantQuestion'
import * as assistantSelectionModule from '../../../app/utils/site/assistantSelection'

describe('AI 侧边栏宽度约束、历史分组与标题解析', () => {
  it('按视口宽度与主站最小阅读宽度安全钳制侧边栏宽度', () => {
    expect(clampAssistantPanelWidth(420, 1440)).toBe(420)
    expect(clampAssistantPanelWidth(200, 1440)).toBe(ASSISTANT_PANEL_MIN_WIDTH)
    expect(clampAssistantPanelWidth(900, 1440)).toBe(ASSISTANT_PANEL_MAX_WIDTH)
    // 980px 视口下扣除主站最小 420px，侧边栏上限自动收敛为 560px。
    expect(clampAssistantPanelWidth(620, 980)).toBe(560)
  })

  it('按上海时区日历日分组并格式化紧凑时间标签', () => {
    // 固定当前时间：2026-12-16 18:00:00+08:00
    const now = Date.parse('2026-12-16T18:00:00+08:00')
    expect(resolveHistoryGroupLabel('2026-12-16T17:59:40+08:00', now)).toBe('今天')
    expect(formatHistoryTimeLabel('2026-12-16T17:59:40+08:00', now)).toBe('刚刚')
    expect(formatHistoryTimeLabel('2026-12-16T17:35:00+08:00', now)).toBe('25分钟前')
    expect(formatHistoryTimeLabel('2026-12-16T15:00:00+08:00', now)).toBe('3小时前')

    expect(resolveHistoryGroupLabel('2026-12-15T21:18:00+08:00', now)).toBe('昨天')
    expect(formatHistoryTimeLabel('2026-12-15T21:18:00+08:00', now)).toBe('昨天 21:18')

    expect(resolveHistoryGroupLabel('2026-12-12T10:00:00+08:00', now)).toBe('最近 7 天')
    expect(formatHistoryTimeLabel('2026-12-12T10:00:00+08:00', now)).toBe('12月12日')

    expect(resolveHistoryGroupLabel('2025-11-08T09:00:00+08:00', now)).toBe('更早')
    expect(formatHistoryTimeLabel('2025-11-08T09:00:00+08:00', now)).toBe('2025年11月8日')
    expect(resolveHistoryGroupLabel('invalid-date', now)).toBe('更早')
    expect(formatHistoryTimeLabel('invalid-date', now)).toBe('')
  })

  it('历史会话默认折叠展示前 6 条，支持展开更早与忽略大小写关键词检索', () => {
    const now = Date.parse('2026-12-16T18:00:00+08:00')
    const items = [
      { conversationId: '1', title: 'Nuxt 4 首屏优化', updatedAt: '2026-12-16T17:50:00+08:00' },
      { conversationId: '2', title: 'Java 后端鉴权', updatedAt: '2026-12-16T15:00:00+08:00' },
      { conversationId: '3', title: 'pgvector 检索', updatedAt: '2026-12-15T20:00:00+08:00' },
      { conversationId: '4', title: 'LRU 缓存设计', updatedAt: '2026-12-14T11:00:00+08:00' },
      { conversationId: '5', title: 'Redis 限流方案', updatedAt: '2026-12-13T11:00:00+08:00' },
      { conversationId: '6', title: 'Spring Boot 部署', updatedAt: '2026-12-12T11:00:00+08:00' },
      { conversationId: '7', title: '更早的 Nuxt 笔记', updatedAt: '2026-12-01T11:00:00+08:00' },
      { conversationId: '8', title: '去年架构归档', updatedAt: '2025-10-01T11:00:00+08:00' },
    ]

    const collapsed = buildHistoryMenuGroups(items, { query: '', showAll: false, now })
    expect(collapsed.filteredCount).toBe(8)
    expect(collapsed.hiddenCount).toBe(8 - ASSISTANT_HISTORY_INITIAL_VISIBLE)
    expect(collapsed.groups.map((group) => group.label)).toEqual(['今天', '昨天', '最近 7 天'])

    const expanded = buildHistoryMenuGroups(items, { query: '', showAll: true, now })
    expect(expanded.hiddenCount).toBe(0)
    expect(expanded.groups.map((group) => group.label)).toEqual([
      '今天',
      '昨天',
      '最近 7 天',
      '更早',
    ])

    // 搜索关键词忽略大小写且跨越折叠上限命中更早记录。
    const searched = buildHistoryMenuGroups(items, { query: 'nuxt', showAll: false, now })
    expect(searched.filteredCount).toBe(2)
    expect(searched.hiddenCount).toBe(0)
    expect(
      searched.groups.flatMap((group) => group.items.map((item) => item.conversationId)),
    ).toEqual(['1', '7'])
  })

  it('解析当前激活会话标题时优先读取历史标题，无标题时回退首轮纯问题摘要', () => {
    expect(
      resolveCurrentConversationTitle(
        [{ conversationId: 'c1', title: '个人站架构拆解', updatedAt: '2026-12-16T10:00:00Z' }],
        'c1',
        [{ question: '第一问' }],
      ),
    ).toBe('个人站架构拆解')

    const quotedRaw = formatAssistantQuestion(
      '请详细解释这段关于并发锁与事务隔离的工程取舍',
      '摘录原文',
      {
        type: 'blog',
        title: '并发笔记',
      },
    )
    expect(resolveCurrentConversationTitle([], 'c2', [{ question: quotedRaw }])).toBe(
      '请详细解释这段关于并发锁与事务隔离的…',
    )
    expect(resolveCurrentConversationTitle([], undefined, [])).toBe('新对话')
  })

  it('回退菜单坐标在存在非视口包含块时扣除包含块偏移，防止菜单定位到屏幕外', () => {
    // 桌面右侧 420px 侧栏位于 x=1020；若存在 transform 包含块，需扣除 1020 避免二次叠加飞出 1440px 视口。
    expect(
      computeFallbackPopoverPosition(
        { left: 1034, top: 10, bottom: 44 },
        { width: 340, height: 280 },
        { width: 1440, height: 900 },
        { left: 1020, top: 0 },
      ),
    ).toEqual({ left: 14, top: 50 })

    // 无非视口包含块且贴近底边时自动向上翻转并钳制到视口边界内。
    expect(
      computeFallbackPopoverPosition(
        { left: 1200, top: 820, bottom: 854 },
        { width: 340, height: 280 },
        { width: 1440, height: 900 },
        null,
      ),
    ).toEqual({ left: 1090, top: 534 })
  })
})

describe('HomeAssistant 并排推挤模式、来源点击与划词放开回归', () => {
  function mountPushSidebar(
    initialViewportWidth: number,
    options: {
      storage?: Map<string, string>
      restoringInitial?: boolean
    } = {},
  ) {
    const source = readFileSync(
      new URL('../../../app/components/site/HomeAssistant.vue', import.meta.url),
      'utf8',
    )
    const rawScript = source.split('<script setup lang="ts">')[1]!.split('</script>')[0]!
    const scriptBody = rawScript.replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '').trim()
    const compiled = transpileModule(scriptBody, {}).outputText

    const storage = options.storage ?? new Map<string, string>()
    const cssProps = new Map<string, string>()
    const rootDataset: Record<string, string> = {}
    const bodyStyle = { overflow: '' }
    const nuxtRoot = { inert: false }
    const loadHistoryMock = vi.fn().mockResolvedValue(undefined)
    const stopMock = vi.fn().mockResolvedValue(undefined)
    const restoring = ref(Boolean(options.restoringInitial))
    const canStop = ref(false)
    const canCancelWait = ref(false)
    const canClearContent = ref(false)
    const latest = ref<{ requestId: string } | undefined>(undefined)

    class FakeDomNode {
      focus = vi.fn()
      scrollTo = vi.fn()
      close = vi.fn()
      hiddenAttr = false
      ariaHidden: string | null = null
      disabled = false
      isConnected = true
      className = ''
      parent: FakeDomNode | null = null
      children: FakeDomNode[] = []

      hasAttribute(name: string) {
        return name === 'hidden' && this.hiddenAttr
      }
      getAttribute(name: string) {
        return name === 'aria-hidden' ? this.ariaHidden : null
      }
      closest(selector?: string): FakeDomNode | null {
        if (selector !== '.assistant-history-popover') {
          return null
        }
        if (this.className.includes('assistant-history-popover')) {
          return this
        }
        return this.parent?.closest(selector) ?? null
      }
      contains(target: unknown): boolean {
        return target === this || this.children.includes(target as FakeDomNode)
      }
      querySelectorAll() {
        return this.children
      }
    }

    const firstControl = new FakeDomNode()
    const hiddenControl = new FakeDomNode()
    hiddenControl.hiddenAttr = true
    const inputEl = new FakeDomNode()
    const lastControl = new FakeDomNode()
    const panelEl = new FakeDomNode()
    panelEl.children = [firstControl, hiddenControl, inputEl, lastControl]
    const openerEl = new FakeDomNode()
    const launchButtonEl = new FakeDomNode()
    const pageLinkEl = new FakeDomNode()
    const bodyEl = Object.assign(new FakeDomNode(), { style: bodyStyle })

    const winState = { innerWidth: initialViewportWidth, innerHeight: 800 }
    const docListeners = new Map<string, Set<(event: unknown) => void>>()
    const docStub = {
      activeElement: openerEl as unknown,
      body: bodyEl,
      getElementById: (id: string) => (id === '__nuxt' ? nuxtRoot : null),
      documentElement: {
        get clientWidth() {
          return winState.innerWidth
        },
        clientHeight: 800,
        dataset: rootDataset,
        style: {
          setProperty: (key: string, val: string) => cssProps.set(key, val),
          removeProperty: (key: string) => cssProps.delete(key),
        },
      },
      addEventListener: vi.fn((type: string, listener: (event: unknown) => void) => {
        const set = docListeners.get(type) ?? new Set()
        set.add(listener)
        docListeners.set(type, set)
      }),
      removeEventListener: vi.fn((type: string, listener: (event: unknown) => void) => {
        docListeners.get(type)?.delete(listener)
      }),
    }

    const dispatchDocKeyDown = (event: {
      key: string
      shiftKey?: boolean
      defaultPrevented?: boolean
      preventDefault: ReturnType<typeof vi.fn>
    }) => {
      for (const listener of docListeners.get('keydown') ?? []) {
        listener(event)
      }
    }

    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    })

    const vm = runInNewContext(
      compiled +
        ';({ open, close, onSourceNavigate, onKeyDown, onResize, handleStop, drawerOpen, drawerWidth, preferredDrawerWidth, isMobileViewport, canShowSelectionTools, canAbortReply, abortActionLabel, isStoppingCurrent, moreMenuOpen, moreMenuItems, tools, currentViewportSize, resetWidth, setWidth });',
      {
        computed,
        ref,
        watch,
        nextTick,
        defineAsyncComponent: vi.fn(),
        defineProps: () => ({ name: '阿霾' }),
        withDefaults: (props: object, defaults: object) => ({ ...defaults, ...props }),
        useState: () => ref(false),
        useNuxtApp: () => ({ payload: {}, static: {} }),
        useFeedback: () => ({ error: vi.fn(), info: vi.fn(), success: vi.fn() }),
        useTemplateRef: (name: string) => {
          const refs: Record<string, unknown> = {
            panel: panelEl,
            input: inputEl,
            launchButton: launchButtonEl,
          }
          return { value: refs[name] ?? { focus: vi.fn(), scrollTo: vi.fn(), close: vi.fn() } }
        },
        onMounted: (cb: () => void) => cb(),
        onBeforeUnmount: vi.fn(),
        requestAnimationFrame: vi.fn(),
        cancelAnimationFrame: vi.fn(),
        matchMedia: () => ({ matches: false }),
        window: {
          get innerWidth() {
            return winState.innerWidth
          },
          get innerHeight() {
            return winState.innerHeight
          },
          getSelection: () => null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        document: docStub,
        HTMLElement: FakeDomNode,
        Element: FakeDomNode,
        Node: FakeDomNode,
        useAssistantCitations: () => ({ titles: ref({}), ensureTitles: vi.fn() }),
        useSiteAssistant: () => ({
          enabled: ref(true),
          offlineText: ref(''),
          welcomePlayed: ref(true),
          turns: ref([]),
          generating: ref(false),
          progress: ref(undefined),
          finishedProgress: new WeakMap(),
          restoring,
          latest,
          error: ref(''),
          canStop,
          canCancelWait,
          histories: ref([]),
          conversationId: ref('c1'),
          nextCursor: ref(null),
          loggedIn: ref(true),
          accountKey: ref('account:alice'),
          bootstrap: vi.fn().mockResolvedValue(undefined),
          loadStatus: vi.fn().mockResolvedValue(undefined),
          closeHistory: vi.fn(),
          loadOlderTurns: vi.fn(),
          conversationTitle: ref(undefined),
          olderCursor: ref(null),
          loadingOlder: ref(false),
          sendWhenReady: vi.fn(),
          stop: stopMock,
          clearing: ref(false),
          canClearContent,
          clearContent: vi.fn(),
          newConversation: vi.fn(),
          open: vi.fn(),
          loadHistory: loadHistoryMock,
          registerDrawerHost: () => () => undefined,
        }),
        isOfflineFallbackCode: () => false,
        ASSISTANT_NETWORK_ERROR_MESSAGE: '网络异常',
        ASSISTANT_TIMEOUT_ERROR_MESSAGE: '超时',
        isActiveTurnStatus: () => false,
        BLOG_PUBLIC_CACHE_PREFIX: 'blog:PUBLIC:',
        createCitationTitleMap: assistantCitationsModule.createCitationTitleMap,
        hasVisibleBody: assistantCitationsModule.hasVisibleBody,
        ...assistantHistoryModule,
        ASSISTANT_QUESTION_LIMIT: assistantQuestionModule.ASSISTANT_QUESTION_LIMIT,
        ASSISTANT_QUOTE_LIMIT: assistantQuestionModule.ASSISTANT_QUOTE_LIMIT,
        prepareAssistantQuote: assistantQuestionModule.prepareAssistantQuote,
        computeSelectionToolsPosition: assistantSelectionModule.computeSelectionToolsPosition,
        DEFAULT_SELECTION_TOOLS_SIZE: assistantSelectionModule.DEFAULT_SELECTION_TOOLS_SIZE,
        isEligibleSelectionRange: assistantSelectionModule.isEligibleSelectionRange,
        resolveSelectionSource: assistantSelectionModule.resolveSelectionSource,
        resolveSelectionViewport: assistantSelectionModule.resolveSelectionViewport,
      },
    )

    return {
      vm,
      cssProps,
      bodyStyle,
      nuxtRoot,
      winState,
      docStub,
      storage,
      source,
      firstControl,
      inputEl,
      lastControl,
      openerEl,
      launchButtonEl,
      pageLinkEl,
      bodyEl,
      FakeDomNode,
      dispatchDocKeyDown,
      loadHistoryMock,
      stopMock,
      canStop,
      canCancelWait,
      canClearContent,
      latest,
    }
  }

  it('桌面端推挤模式展开时设置右侧推挤偏移、不锁 body 或 inert、点击来源不关闭侧边栏且放开左侧划词', () => {
    const { vm, cssProps, bodyStyle, nuxtRoot, source } = mountPushSidebar(1440)
    try {
      expect(vm.isMobileViewport.value).toBe(false)

      vm.open()
      expect(vm.drawerOpen.value).toBe(true)
      expect(cssProps.get('--site-assistant-offset')).toBe(`${ASSISTANT_PANEL_DEFAULT_WIDTH}px`)
      expect(bodyStyle.overflow).toBe('')
      expect(nuxtRoot.inert).toBe(false)

      // 方案 A：桌面并排模式下点击来源链接，右侧侧边栏保持打开不关闭。
      vm.onSourceNavigate()
      expect(vm.drawerOpen.value).toBe(true)

      // 并排展开时左侧划词工具栏放行，且可见宽度自动扣除侧边栏宽度防止越界遮挡。
      vm.tools.value = { x: 120, y: 240, maxWidth: 900, placement: 'bottom' }
      expect(vm.canShowSelectionTools.value).toBe(true)
      expect(vm.currentViewportSize().width).toBe(1440 - ASSISTANT_PANEL_DEFAULT_WIDTH)

      vm.close()
      expect(vm.drawerOpen.value).toBe(false)
      expect(cssProps.has('--site-assistant-offset')).toBe(false)

      // 确认未引入未批准的「引用当前页」功能，且面板展开态使用 transform: none 避免污染 fixed 包含块。
      expect(source).not.toContain('引用当前页')
      expect(source).toMatch(/\.assistant-panel\s*\{[^}]*transform:\s*none;/)
      expect(source).toMatch(/\.assistant-panel\.is-mobile\s*\{[^}]*transform:\s*none;/)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('临时缩窄窗口后放宽自动恢复用户拖拽偏好宽度，且刷新后从本地存储还原', () => {
    const sharedStorage = new Map<string, string>()
    const first = mountPushSidebar(1440, { storage: sharedStorage })
    try {
      first.vm.open()
      first.vm.setWidth(640)
      expect(first.vm.preferredDrawerWidth.value).toBe(640)
      expect(first.vm.drawerWidth.value).toBe(640)
      expect(sharedStorage.get(ASSISTANT_PANEL_WIDTH_STORAGE_KEY)).toBe('640')

      // 临时缩窄至 900px：生效宽度自动收敛为 480px，但不覆写用户偏好 640px。
      first.winState.innerWidth = 900
      first.vm.onResize()
      expect(first.vm.drawerWidth.value).toBe(480)
      expect(first.vm.preferredDrawerWidth.value).toBe(640)

      // 窗口放宽回 1440px：自动还原为用户设定的 640px。
      first.winState.innerWidth = 1440
      first.vm.onResize()
      expect(first.vm.drawerWidth.value).toBe(640)

      // 模拟刷新页面重新挂载：直接恢复 640px 偏好宽度，而非回退 420px。
      const reloaded = mountPushSidebar(1440, { storage: sharedStorage })
      expect(reloaded.vm.preferredDrawerWidth.value).toBe(640)
      expect(reloaded.vm.drawerWidth.value).toBe(640)

      reloaded.vm.resetWidth()
      expect(reloaded.vm.drawerWidth.value).toBe(ASSISTANT_PANEL_DEFAULT_WIDTH)
      expect(sharedStorage.get(ASSISTANT_PANEL_WIDTH_STORAGE_KEY)).toBe(
        String(ASSISTANT_PANEL_DEFAULT_WIDTH),
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('初始化恢复期间打开侧栏不并发重复触发首屏历史请求', () => {
    const { vm, loadHistoryMock } = mountPushSidebar(1440, { restoringInitial: true })
    try {
      vm.open()
      expect(loadHistoryMock).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('移动端抽屉模式置背景主树为 inert、在 document 级拦截 Tab 循环焦点并在关闭时先解除 inert 再还原焦点', () => {
    const {
      vm,
      cssProps,
      bodyStyle,
      nuxtRoot,
      docStub,
      firstControl,
      lastControl,
      openerEl,
      dispatchDocKeyDown,
      source,
    } = mountPushSidebar(390)
    try {
      expect(vm.isMobileViewport.value).toBe(true)
      expect(source).toContain(':role="isMobileViewport ? \'dialog\' : undefined"')
      expect(source).toContain(
        ':aria-modal="isMobileViewport && drawerOpen ? \'true\' : undefined"',
      )

      vm.open()
      expect(vm.drawerOpen.value).toBe(true)
      expect(cssProps.has('--site-assistant-offset')).toBe(false)
      expect(bodyStyle.overflow).toBe('hidden')
      expect(nuxtRoot.inert).toBe(true)

      // 焦点到达末尾按钮继续按 Tab：阻止穿透背景并回绕至首个可见控件（跳过 hidden 控件）。
      docStub.activeElement = lastControl
      const forwardTab = { key: 'Tab', shiftKey: false, preventDefault: vi.fn() }
      dispatchDocKeyDown(forwardTab)
      expect(forwardTab.preventDefault).toHaveBeenCalledOnce()
      expect(firstControl.focus).toHaveBeenCalledOnce()

      // 焦点在首个控件按 Shift+Tab：回绕至末尾控件。
      docStub.activeElement = firstControl
      const backwardTab = { key: 'Tab', shiftKey: true, preventDefault: vi.fn() }
      dispatchDocKeyDown(backwardTab)
      expect(backwardTab.preventDefault).toHaveBeenCalledOnce()
      expect(lastControl.focus).toHaveBeenCalledOnce()

      vm.tools.value = { x: 40, y: 120, maxWidth: 360, placement: 'bottom' }
      expect(vm.canShowSelectionTools.value).toBe(false)

      // 关闭前记录 inert 状态，确认先解除背景 inert 再向原触发按钮还原焦点。
      let inertWhenFocused: boolean | undefined
      openerEl.focus.mockImplementation(() => {
        inertWhenFocused = nuxtRoot.inert
      })
      vm.onSourceNavigate()
      expect(vm.drawerOpen.value).toBe(false)
      expect(bodyStyle.overflow).toBe('')
      expect(nuxtRoot.inert).toBe(false)
      expect(inertWhenFocused).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('桌面展开缩窄到移动端时自动把焦点迁入抽屉、焦点掉到 body 仍拦截 Tab 且原触发禁用时回退浮动入口', async () => {
    const {
      vm,
      nuxtRoot,
      winState,
      docStub,
      firstControl,
      inputEl,
      lastControl,
      openerEl,
      launchButtonEl,
      pageLinkEl,
      dispatchDocKeyDown,
    } = mountPushSidebar(1440)
    try {
      vm.open()
      await nextTick()
      inputEl.focus.mockClear()

      // 桌面端焦点停留在正文链接上，此时缩窄视口进入移动端抽屉。
      // 第一次 nextTick 触发 watch -> lockMobileBackground，第二次 nextTick 执行 DOM 更新后的 focusMobilePanelEntry。
      docStub.activeElement = pageLinkEl
      winState.innerWidth = 390
      vm.onResize()
      await nextTick()
      await nextTick()

      expect(vm.isMobileViewport.value).toBe(true)
      expect(nuxtRoot.inert).toBe(true)
      expect(inputEl.focus).toHaveBeenCalledWith({ preventScroll: true })

      // 即使焦点掉到 document.body（如手柄卸载），document 级 Tab 监听仍能把焦点拉回抽屉内。
      docStub.activeElement = docStub.body
      const tabFromBody = { key: 'Tab', shiftKey: false, preventDefault: vi.fn() }
      dispatchDocKeyDown(tabFromBody)
      expect(tabFromBody.preventDefault).toHaveBeenCalledOnce()
      expect(firstControl.focus).toHaveBeenCalledOnce()

      const shiftTabFromBody = { key: 'Tab', shiftKey: true, preventDefault: vi.fn() }
      dispatchDocKeyDown(shiftTabFromBody)
      expect(shiftTabFromBody.preventDefault).toHaveBeenCalledOnce()
      expect(lastControl.focus).toHaveBeenCalledOnce()

      // 模拟通过首页推荐问题按钮打开后，生成期间原按钮被禁用，关闭抽屉应回退聚焦浮动入口按钮。
      openerEl.disabled = true
      vm.close()
      await nextTick()

      expect(openerEl.focus).not.toHaveBeenCalled()
      expect(launchButtonEl.focus).toHaveBeenCalledWith({ preventScroll: true })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('旧浏览器历史菜单通过 Teleport 脱离侧栏 transform 包含块，并在侧栏滑入动画结束后重算定位', async () => {
    const menuSource = readFileSync(
      new URL('../../../app/components/site/AssistantHistoryMenu.vue', import.meta.url),
      'utf8',
    )
    expect(menuSource).toContain('<Teleport to="body" :disabled="!isMounted || hasNativePopover">')

    const rawScript = menuSource.split('<script setup lang="ts">')[1]!.split('</script>')[0]!
    const scriptBody = rawScript.replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '').trim()
    const compiled = transpileModule(scriptBody, {}).outputText

    class LegacyElement {
      readonly nodeType = 1
    }
    const panelListeners = new Map<string, Set<(event: unknown) => void>>()
    const panelEl = Object.assign(new LegacyElement(), {
      addEventListener: vi.fn((type: string, listener: (event: unknown) => void) => {
        const set = panelListeners.get(type) ?? new Set()
        set.add(listener)
        panelListeners.set(type, set)
      }),
      removeEventListener: vi.fn(),
    })

    const triggerRect = { left: 1280, top: 14, bottom: 48 }
    const triggerEl = Object.assign(new LegacyElement(), {
      closest: (selector: string) => (selector === '.assistant-panel' ? panelEl : null),
      getBoundingClientRect: () => ({ ...triggerRect }),
      contains: () => false,
      focus: vi.fn(),
    })

    const docBody = new LegacyElement()
    const popoverEl = Object.assign(new LegacyElement(), {
      offsetWidth: 340,
      offsetHeight: 280,
      offsetParent: docBody,
      style: { left: '', top: '' },
      contains: () => false,
    })

    const menuVm = runInNewContext(
      compiled + ';({ isMounted, hasNativePopover, menuOpen, toggleFallback });',
      {
        computed,
        nextTick,
        onMounted: (cb: () => void) => cb(),
        onBeforeUnmount: vi.fn(),
        ref,
        useId: () => 'test-id',
        useTemplateRef: (name: string) => {
          const refs: Record<string, unknown> = {
            triggerEl,
            popoverEl,
          }
          return { value: refs[name] ?? { focus: vi.fn() } }
        },
        defineProps: () => ({
          histories: [],
          conversationId: undefined,
          currentTitle: '当前对话',
          nextCursor: null,
          disabled: false,
        }),
        withDefaults: (props: object, defaults: object) => ({ ...defaults, ...props }),
        defineEmits: () => vi.fn(),
        defineExpose: vi.fn(),
        HTMLElement: LegacyElement,
        CSS: { supports: () => false },
        window: {
          innerWidth: 1440,
          innerHeight: 900,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        document: {
          body: docBody,
          documentElement: new LegacyElement(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        ...assistantHistoryModule,
      },
    )

    expect(menuVm.isMounted.value).toBe(true)
    expect(menuVm.hasNativePopover.value).toBe(false)

    // 1. 侧栏滑入动画中打开历史菜单：按视口坐标钳制定位（不会因侧栏包含块双重偏移）。
    menuVm.toggleFallback()
    await nextTick()
    expect(menuVm.menuOpen.value).toBe(true)
    expect(popoverEl.style.left).toBe('1090px')
    expect(popoverEl.style.top).toBe('54px')

    // 2. 子图标的 transitionend 不触发误重算。
    triggerRect.left = 1040
    for (const listener of panelListeners.get('transitionend') ?? []) {
      listener({ propertyName: 'transform', target: triggerEl })
    }
    expect(popoverEl.style.left).toBe('1090px')

    // 3. 侧栏自身 transform 滑入动画结束后自动重算到触发按钮最终视口坐标。
    for (const listener of panelListeners.get('transitionend') ?? []) {
      listener({ propertyName: 'transform', target: panelEl })
    }
    expect(popoverEl.style.left).toBe('1040px')
    expect(popoverEl.style.top).toBe('54px')
  })

  it('输入框集成取消等待与停止生成按钮，防重复点击且不阻塞下一轮取消', async () => {
    const { vm, source, stopMock, canStop, canCancelWait, latest } = mountPushSidebar(1440)
    try {
      // 不再在输入框外独立渲染浮出停止条，统一集成在输入框右侧主操作按钮位。
      expect(source).not.toContain('class="assistant-actions"')
      expect(source).not.toContain('class="stop-button"')
      expect(source).toContain('class="assistant-form-action is-stop"')
      expect(source).toContain(':disabled="isStoppingCurrent"')

      expect(vm.canAbortReply.value).toBe(false)

      // 1. 首字未出等待态：按钮切换为「取消等待」。
      latest.value = { requestId: 'req-1' }
      canCancelWait.value = true
      expect(vm.canAbortReply.value).toBe(true)
      expect(vm.abortActionLabel.value).toBe('取消等待')

      // 2. 流式输出态：按钮切换为「停止生成」，提交停止期间禁用防连点。
      canCancelWait.value = false
      canStop.value = true
      expect(vm.abortActionLabel.value).toBe('停止生成')

      let resolveStop!: () => void
      stopMock.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          resolveStop = resolve
        }),
      )
      const firstStop = vm.handleStop()
      expect(vm.isStoppingCurrent.value).toBe(true)

      // 同一轮次连点应被拦截。
      await vm.handleStop()
      expect(stopMock).toHaveBeenCalledTimes(1)

      // 若用户立刻发起新提问（requestId 变化），旧停止请求不应锁死新轮次的取消按钮。
      latest.value = { requestId: 'req-2' }
      expect(vm.isStoppingCurrent.value).toBe(false)

      resolveStop()
      await firstStop
      expect(vm.isStoppingCurrent.value).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('顶栏更多按钮始终显示且菜单层级高于侧边栏，关闭抽屉时收起菜单', () => {
    const { vm, source, canClearContent } = mountPushSidebar(1440)
    try {
      // 回归：移除 v-if="moreMenuItems.length" 防止空会话/默认宽度下图标消失，并显式设置 z-[80] 防止被 z-40 侧栏遮挡。
      expect(source).not.toContain('v-if="moreMenuItems.length"')
      expect(source).toContain('v-model:open="moreMenuOpen"')
      expect(source).toContain("content: 'z-[80] w-48 rounded-xl p-1'")

      // 默认宽度且空会话时菜单仍有稳定条目（均标为 disabled），不会隐藏按钮。
      expect(vm.moreMenuItems.value).toHaveLength(2)
      expect(vm.moreMenuItems.value[0]?.disabled).toBe(true)
      expect(vm.moreMenuItems.value[1]?.disabled).toBe(true)

      // 调整宽度且允许清空后，两项均自动变为可点击。
      vm.setWidth(560)
      canClearContent.value = true
      expect(vm.moreMenuItems.value[0]?.disabled).toBe(false)
      expect(vm.moreMenuItems.value[1]?.disabled).toBe(false)

      vm.open()
      vm.moreMenuOpen.value = true
      vm.close()
      expect(vm.moreMenuOpen.value).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('打开前焦点在 body 时关闭抽屉不聚焦 body 而是回退浮动入口，且移动端历史菜单 Tab 可回到抽屉', async () => {
    const {
      vm,
      docStub,
      bodyEl,
      firstControl,
      lastControl,
      launchButtonEl,
      FakeDomNode,
      dispatchDocKeyDown,
    } = mountPushSidebar(390)
    try {
      // 1. 模拟正文划词打开前 activeElement 为 document.body，关闭时不应调用 body.focus()，应回退聚焦浮动入口。
      docStub.activeElement = bodyEl
      vm.open()
      await nextTick()

      // 2. 模拟旧浏览器历史菜单被 Teleport 到 body，焦点在菜单内按 Tab/Shift+Tab 能回到抽屉控件。
      const popover = new FakeDomNode()
      popover.className = 'history-popover assistant-history-popover'
      const menuSearch = new FakeDomNode()
      menuSearch.parent = popover
      const menuNewBtn = new FakeDomNode()
      menuNewBtn.parent = popover
      popover.children = [menuSearch, menuNewBtn]

      docStub.activeElement = menuNewBtn
      const forwardFromMenu = { key: 'Tab', shiftKey: false, preventDefault: vi.fn() }
      dispatchDocKeyDown(forwardFromMenu)
      expect(forwardFromMenu.preventDefault).toHaveBeenCalledOnce()
      expect(firstControl.focus).toHaveBeenCalledOnce()

      docStub.activeElement = menuSearch
      const backwardFromMenu = { key: 'Tab', shiftKey: true, preventDefault: vi.fn() }
      dispatchDocKeyDown(backwardFromMenu)
      expect(backwardFromMenu.preventDefault).toHaveBeenCalledOnce()
      expect(lastControl.focus).toHaveBeenCalledOnce()

      // 3. 子菜单已消费的 Escape（defaultPrevented=true）不应再触发外层抽屉关闭。
      const consumedEscape = { key: 'Escape', defaultPrevented: true, preventDefault: vi.fn() }
      dispatchDocKeyDown(consumedEscape)
      expect(vm.drawerOpen.value).toBe(true)

      // 4. 正常关闭抽屉：body 不被当成有效恢复目标，焦点回退至浮动入口按钮。
      vm.close()
      await nextTick()
      expect(bodyEl.focus).not.toHaveBeenCalled()
      expect(launchButtonEl.focus).toHaveBeenCalledWith({ preventScroll: true })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('旧浏览器历史菜单按 Escape 关闭时阻断冒泡并还原焦点到触发按钮', async () => {
    const menuSource = readFileSync(
      new URL('../../../app/components/site/AssistantHistoryMenu.vue', import.meta.url),
      'utf8',
    )
    const rawScript = menuSource.split('<script setup lang="ts">')[1]!.split('</script>')[0]!
    const scriptBody = rawScript.replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '').trim()
    const compiled = transpileModule(scriptBody, {}).outputText

    class LegacyElement {
      readonly nodeType = 1
    }
    const triggerEl = Object.assign(new LegacyElement(), {
      closest: () => null,
      getBoundingClientRect: () => ({ left: 100, top: 10, bottom: 44 }),
      contains: () => false,
      focus: vi.fn(),
    })
    const docBody = new LegacyElement()
    const popoverEl = Object.assign(new LegacyElement(), {
      offsetWidth: 320,
      offsetHeight: 260,
      offsetParent: docBody,
      style: { left: '', top: '' },
      contains: () => false,
    })

    const menuVm = runInNewContext(
      compiled + ';({ menuOpen, toggleFallback, onSearchKeyDown, onPopoverKeyDown });',
      {
        computed,
        nextTick,
        onMounted: (cb: () => void) => cb(),
        onBeforeUnmount: vi.fn(),
        ref,
        useId: () => 'escape-test',
        useTemplateRef: (name: string) => {
          const refs: Record<string, unknown> = { triggerEl, popoverEl }
          return { value: refs[name] ?? { focus: vi.fn() } }
        },
        defineProps: () => ({
          histories: [],
          conversationId: undefined,
          currentTitle: '当前对话',
          nextCursor: null,
          disabled: false,
        }),
        withDefaults: (props: object, defaults: object) => ({ ...defaults, ...props }),
        defineEmits: () => vi.fn(),
        defineExpose: vi.fn(),
        HTMLElement: LegacyElement,
        CSS: { supports: () => false },
        window: {
          innerWidth: 390,
          innerHeight: 844,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        document: {
          body: docBody,
          documentElement: new LegacyElement(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        ...assistantHistoryModule,
      },
    )

    menuVm.toggleFallback()
    await nextTick()
    expect(menuVm.menuOpen.value).toBe(true)

    const escapeEvent = {
      key: 'Escape',
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    }
    menuVm.onSearchKeyDown(escapeEvent)
    expect(escapeEvent.preventDefault).toHaveBeenCalledOnce()
    expect(escapeEvent.stopPropagation).toHaveBeenCalledOnce()
    expect(menuVm.menuOpen.value).toBe(false)
    expect(triggerEl.focus).toHaveBeenCalledWith({ preventScroll: true })
  })

  it('首页保持原列宽与 AI 向导区块尺寸，仅替换右侧头像旁白并接入标准 favicon', () => {
    const heroSource = readFileSync(
      new URL('../../../app/components/profile/ProfileHero.vue', import.meta.url),
      'utf8',
    )
    expect(heroSource).toContain("profile.avatarUrl || '/images/home/avatar.jpg'")
    expect(heroSource).toContain('写一点代码，记一些笔记。')
    expect(heroSource).toContain('屏幕之外，也会弹电吉他。')
    expect(heroSource).toContain('grid-template-columns: 1.36fr 1fr;')
    expect(heroSource).not.toContain('<svg')

    const homeAskSource = readFileSync(
      new URL('../../../app/components/site/HomeAsk.vue', import.meta.url),
      'utf8',
    )
    expect(homeAskSource).toContain('min-height: 152px;')
    expect(homeAskSource).toContain('padding: 30px 0;')

    const nuxtConfig = readFileSync(new URL('../../../nuxt.config.ts', import.meta.url), 'utf8')
    expect(nuxtConfig).toContain("href: '/favicon.ico'")

    const faviconBytes = readFileSync(new URL('../../../public/favicon.ico', import.meta.url))
    // 标准 ICO 文件头：reserved=0x0000, type=0x0001 (ICO)。
    expect(faviconBytes.readUInt16LE(0)).toBe(0)
    expect(faviconBytes.readUInt16LE(2)).toBe(1)
    expect(faviconBytes.readUInt16LE(4)).toBeGreaterThanOrEqual(4)
  })
})
