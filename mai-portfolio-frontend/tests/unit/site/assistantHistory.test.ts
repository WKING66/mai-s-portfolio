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
  buildHistoryMenuGroups,
  clampAssistantPanelWidth,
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
})

describe('HomeAssistant 并排推挤模式、来源点击与划词放开回归', () => {
  function mountPushSidebar(viewportWidth: number) {
    const source = readFileSync(
      new URL('../../../app/components/site/HomeAssistant.vue', import.meta.url),
      'utf8',
    )
    const rawScript = source.split('<script setup lang="ts">')[1]!.split('</script>')[0]!
    const scriptBody = rawScript.replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '').trim()
    const compiled = transpileModule(scriptBody, {}).outputText

    const cssProps = new Map<string, string>()
    const rootDataset: Record<string, string> = {}
    const bodyStyle = { overflow: '' }
    const FakeElement = function FakeElement() {}

    const vm = runInNewContext(
      compiled +
        ';({ open, close, onSourceNavigate, drawerOpen, drawerWidth, isMobileViewport, canShowSelectionTools, tools, currentViewportSize, resetWidth, setWidth });',
      {
        computed,
        ref,
        watch,
        nextTick,
        defineAsyncComponent: vi.fn(),
        defineProps: () => ({ name: '阿霾' }),
        withDefaults: (props: object, defaults: object) => ({ ...defaults, ...props }),
        useNuxtApp: () => ({ payload: {}, static: {} }),
        useFeedback: () => ({ error: vi.fn(), info: vi.fn(), success: vi.fn() }),
        useTemplateRef: () => ({ value: { focus: vi.fn(), scrollTo: vi.fn(), close: vi.fn() } }),
        onMounted: (cb: () => void) => cb(),
        onBeforeUnmount: vi.fn(),
        requestAnimationFrame: vi.fn(),
        cancelAnimationFrame: vi.fn(),
        matchMedia: () => ({ matches: false }),
        window: {
          innerWidth: viewportWidth,
          innerHeight: 800,
          getSelection: () => null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        document: {
          activeElement: null,
          body: { style: bodyStyle },
          documentElement: {
            clientWidth: viewportWidth,
            clientHeight: 800,
            dataset: rootDataset,
            style: {
              setProperty: (key: string, val: string) => cssProps.set(key, val),
              removeProperty: (key: string) => cssProps.delete(key),
            },
          },
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        HTMLElement: FakeElement,
        Element: FakeElement,
        Node: FakeElement,
        useAssistantCitations: () => ({ titles: ref({}), ensureTitles: vi.fn() }),
        useSiteAssistant: () => ({
          enabled: ref(true),
          offlineText: ref(''),
          welcomePlayed: ref(true),
          turns: ref([]),
          generating: ref(false),
          progress: ref(undefined),
          finishedProgress: new WeakMap(),
          restoring: ref(false),
          latest: ref(undefined),
          error: ref(''),
          canStop: ref(false),
          canCancelWait: ref(false),
          histories: ref([]),
          conversationId: ref('c1'),
          nextCursor: ref(null),
          loggedIn: ref(true),
          accountKey: ref('account:alice'),
          bootstrap: vi.fn().mockResolvedValue(undefined),
          send: vi.fn(),
          stop: vi.fn(),
          clearing: ref(false),
          canClearContent: ref(false),
          clearContent: vi.fn(),
          newConversation: vi.fn(),
          open: vi.fn(),
          loadHistory: vi.fn().mockResolvedValue(undefined),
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

    return { vm, cssProps, bodyStyle, source }
  }

  it('桌面端推挤模式展开时设置右侧推挤偏移、不锁 body 滚动、点击来源不关闭侧边栏且放开左侧划词', () => {
    const { vm, cssProps, bodyStyle, source } = mountPushSidebar(1440)
    expect(vm.isMobileViewport.value).toBe(false)

    vm.open()
    expect(vm.drawerOpen.value).toBe(true)
    expect(cssProps.get('--site-assistant-offset')).toBe(`${ASSISTANT_PANEL_DEFAULT_WIDTH}px`)
    expect(bodyStyle.overflow).toBe('')

    // 方案 A：桌面并排模式下点击来源链接，右侧侧边栏保持打开不关闭。
    vm.onSourceNavigate()
    expect(vm.drawerOpen.value).toBe(true)

    // 并排展开时左侧划词工具栏放行，且可见宽度自动扣除侧边栏宽度防止越界遮挡。
    vm.tools.value = { x: 120, y: 240, maxWidth: 900, placement: 'bottom' }
    expect(vm.canShowSelectionTools.value).toBe(true)
    expect(vm.currentViewportSize().width).toBe(1440 - ASSISTANT_PANEL_DEFAULT_WIDTH)

    // 调宽与恢复默认宽度实时同步偏移变量。
    vm.setWidth(520)
    expect(vm.drawerWidth.value).toBe(520)
    vm.resetWidth()
    expect(vm.drawerWidth.value).toBe(ASSISTANT_PANEL_DEFAULT_WIDTH)

    vm.close()
    expect(vm.drawerOpen.value).toBe(false)
    expect(cssProps.has('--site-assistant-offset')).toBe(false)

    // 确认未引入未批准的「引用当前页」功能。
    expect(source).not.toContain('引用当前页')
  })

  it('移动端抽屉模式不设置横向推挤、锁定并恢复背景滚动，点击来源时自动收起抽屉', () => {
    const { vm, cssProps, bodyStyle } = mountPushSidebar(390)
    expect(vm.isMobileViewport.value).toBe(true)

    vm.open()
    expect(vm.drawerOpen.value).toBe(true)
    expect(cssProps.has('--site-assistant-offset')).toBe(false)
    expect(bodyStyle.overflow).toBe('hidden')

    vm.tools.value = { x: 40, y: 120, maxWidth: 360, placement: 'bottom' }
    expect(vm.canShowSelectionTools.value).toBe(false)

    vm.onSourceNavigate()
    expect(vm.drawerOpen.value).toBe(false)
    expect(bodyStyle.overflow).toBe('')
  })

  it('首页头像旁白与站点 favicon 配置符合验收约束', () => {
    const heroSource = readFileSync(
      new URL('../../../app/components/profile/ProfileHero.vue', import.meta.url),
      'utf8',
    )
    expect(heroSource).toContain("profile.avatarUrl || '/images/home/avatar.jpg'")
    expect(heroSource).toContain('写一点代码，记一些笔记。')
    expect(heroSource).toContain('屏幕之外，也会弹电吉他。')
    expect(heroSource).not.toContain('<svg')

    const nuxtConfig = readFileSync(new URL('../../../nuxt.config.ts', import.meta.url), 'utf8')
    expect(nuxtConfig).toContain("href: '/favicon.ico'")

    const faviconBytes = readFileSync(new URL('../../../public/favicon.ico', import.meta.url))
    // 标准 ICO 文件头：reserved=0x0000, type=0x0001 (ICO)。
    expect(faviconBytes.readUInt16LE(0)).toBe(0)
    expect(faviconBytes.readUInt16LE(2)).toBe(1)
    expect(faviconBytes.readUInt16LE(4)).toBeGreaterThanOrEqual(4)
  })
})
