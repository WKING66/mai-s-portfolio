import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transpileModule } from 'typescript'
import { computed, nextTick, ref, watch } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import * as assistantCitationsModule from '../../../app/utils/site/assistantCitations'
import * as assistantQuestionModule from '../../../app/utils/site/assistantQuestion'
import * as assistantSelectionModule from '../../../app/utils/site/assistantSelection'
import {
  ASSISTANT_SELECTION_EXCLUDED,
  ASSISTANT_SELECTION_SCOPE,
  ASSISTANT_SOURCE_SELECTOR,
  computeSelectionToolsPosition,
  isEligibleSelectionElement,
  isEligibleSelectionRange,
  resolveSelectionSource,
  resolveSelectionViewport,
} from '../../../app/utils/site/assistantSelection'
import {
  ASSISTANT_QUESTION_LIMIT,
  formatAssistantQuestion,
  formatAssistantQuoteSource,
  prepareAssistantQuote,
  resolveAssistantQuoteLimit,
} from '../../../app/utils/site/assistantQuestion'

function fakeElement(
  matchedSelectors: readonly string[],
  excludedDescendants: readonly unknown[] = [],
  attrs: Readonly<Record<string, string>> = {},
) {
  const self = {
    closest(selector: string) {
      const candidates = selector.split(',').map((item) => item.trim())
      if (candidates.includes(ASSISTANT_SOURCE_SELECTOR) && attrs['data-assistant-source-type']) {
        return self
      }
      return candidates.some((candidate) => matchedSelectors.includes(candidate)) ? self : null
    },
    getAttribute(name: string) {
      return attrs[name] ?? null
    },
    querySelectorAll(selector: string) {
      return selector === ASSISTANT_SELECTION_EXCLUDED ? excludedDescendants : []
    },
  }
  return self
}

describe('划词容器匹配与排除规则', () => {
  it('允许首页、公开内容页和聊天记录容器内的选区，并排除交互控件、链接与代码块', () => {
    expect(ASSISTANT_SELECTION_SCOPE).toContain('[data-home-content]')
    expect(ASSISTANT_SELECTION_SCOPE).toContain('[data-assistant-content]')
    expect(ASSISTANT_SELECTION_SCOPE).toContain('.assistant-log')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('button')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('input')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('textarea')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('a[href]')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('pre')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('code')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('nav')

    expect(isEligibleSelectionElement(null)).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['[data-home-content]']))).toBe(true)
    expect(isEligibleSelectionElement(fakeElement(['[data-assistant-content]']))).toBe(true)
    expect(isEligibleSelectionElement(fakeElement(['.assistant-log']))).toBe(true)
    expect(isEligibleSelectionElement(fakeElement(['main']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['[data-assistant-content]', 'button']))).toBe(
      false,
    )
    expect(isEligibleSelectionElement(fakeElement(['[data-assistant-content]', 'input']))).toBe(
      false,
    )
    expect(isEligibleSelectionElement(fakeElement(['.assistant-log', 'textarea']))).toBe(false)
    expect(
      isEligibleSelectionElement(
        fakeElement(['[data-assistant-content]', '[contenteditable="true"]']),
      ),
    ).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['[data-assistant-content]', 'a[href]']))).toBe(
      false,
    )
    expect(isEligibleSelectionElement(fakeElement(['[data-assistant-content]', 'pre']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['[data-assistant-content]', 'code']))).toBe(
      false,
    )
    expect(isEligibleSelectionElement(fakeElement(['[data-assistant-content]', 'nav']))).toBe(false)
  })

  it('真实 Range 检查起止端点及 intersectsNode 是否撞到链接、按钮或代码块', () => {
    const prose = fakeElement(['[data-assistant-content]'])
    const backLink = fakeElement(['[data-assistant-content]', 'a[href]'])
    const inlineCode = fakeElement(['[data-assistant-content]', 'code'])
    const containerWithControls = fakeElement(['[data-assistant-content]'], [backLink, inlineCode])

    expect(isEligibleSelectionRange(null)).toBe(false)
    expect(
      isEligibleSelectionRange({
        commonAncestorContainer: containerWithControls,
        startContainer: { parentElement: prose },
        endContainer: { parentElement: prose },
        intersectsNode: () => false,
      }),
    ).toBe(true)

    // 选区从正文跨进返回链接：即使公共祖先是容器，端点检查也应拒绝。
    expect(
      isEligibleSelectionRange({
        commonAncestorContainer: containerWithControls,
        startContainer: { parentElement: backLink },
        endContainer: { parentElement: prose },
        intersectsNode: () => false,
      }),
    ).toBe(false)

    // 起止端点都在正文文本节点，但选区中间横跨了 <code>：intersectsNode 应拦截。
    expect(
      isEligibleSelectionRange({
        commonAncestorContainer: containerWithControls,
        startContainer: { parentElement: prose },
        endContainer: { parentElement: prose },
        intersectsNode: (node) => node === inlineCode,
      }),
    ).toBe(false)
  })
})

describe('划词摘录来源解析与格式化', () => {
  it('优先解析最近实体或容器的 data-assistant-source-*，无标注时按聊天容器与路由兜底', () => {
    const blogNode = fakeElement(['[data-assistant-content]'], [], {
      'data-assistant-source-type': 'blog',
      'data-assistant-source-title': '喜欢的食物',
      'data-assistant-source-slug': 'food-liked',
    })
    expect(resolveSelectionSource({ commonAncestorContainer: blogNode })).toEqual({
      type: 'blog',
      title: '喜欢的食物',
      slug: 'food-liked',
    })

    const projectNode = fakeElement(['[data-assistant-content]'], [], {
      'data-assistant-source-type': 'project',
      'data-assistant-source-title': 'Mai Portfolio',
    })
    expect(resolveSelectionSource({ commonAncestorContainer: projectNode })).toEqual({
      type: 'project',
      title: 'Mai Portfolio',
    })

    const assistantReplyNode = fakeElement(['.assistant-log', '.stream-content'], [], {
      'data-assistant-source-type': 'assistant',
      'data-assistant-source-title': 'AI对话回复',
    })
    expect(resolveSelectionSource({ commonAncestorContainer: assistantReplyNode })).toEqual({
      type: 'assistant',
      title: 'AI对话回复',
    })

    const assistantSourceSectionNode = fakeElement(['.assistant-log', '.source-section'], [], {
      'data-assistant-source-type': 'assistant',
      'data-assistant-source-title': '参考来源',
    })
    expect(resolveSelectionSource({ commonAncestorContainer: assistantSourceSectionNode })).toEqual(
      {
        type: 'assistant',
        title: '参考来源',
      },
    )

    // 无属性标注时按 `.source-section` 兜底识别为参考来源，而非 AI 回复正文。
    const untaggedSourceSectionNode = fakeElement(['.assistant-log', '.source-section'])
    expect(resolveSelectionSource({ commonAncestorContainer: untaggedSourceSectionNode })).toEqual({
      type: 'assistant',
      title: '参考来源',
    })

    const assistantQuestionNode = fakeElement(['.assistant-log', '.assistant-question'], [], {
      'data-assistant-source-type': 'assistant',
      'data-assistant-source-title': '用户提问',
    })
    expect(resolveSelectionSource({ commonAncestorContainer: assistantQuestionNode })).toEqual({
      type: 'assistant',
      title: '用户提问',
    })

    const assistantWelcomeNode = fakeElement(['.assistant-log', '.assistant-welcome'], [], {
      'data-assistant-source-type': 'assistant',
      'data-assistant-source-title': '向导欢迎语',
    })
    expect(resolveSelectionSource({ commonAncestorContainer: assistantWelcomeNode })).toEqual({
      type: 'assistant',
      title: '向导欢迎语',
    })

    const crossRoleLogNode = fakeElement(['.assistant-log'])
    expect(resolveSelectionSource({ commonAncestorContainer: crossRoleLogNode })).toEqual({
      type: 'assistant',
      title: '对话记录',
    })

    const plainPageNode = fakeElement(['[data-assistant-content]'])
    expect(
      resolveSelectionSource(
        { commonAncestorContainer: plainPageNode },
        { pathname: '/blog/food-liked', documentTitle: '喜欢的食物 · 阿霾' },
      ),
    ).toEqual({
      type: 'blog',
      title: '喜欢的食物',
      slug: 'food-liked',
    })
    expect(
      resolveSelectionSource(
        { commonAncestorContainer: plainPageNode },
        { pathname: '/projects', documentTitle: '项目作品 · 阿霾' },
      ),
    ).toEqual({
      type: 'page',
      title: '项目作品',
    })
    expect(
      resolveSelectionSource(
        { commonAncestorContainer: fakeElement(['[data-home-content]']) },
        { pathname: '/' },
      ),
    ).toEqual({
      type: 'page',
      title: '首页',
    })
  })

  it('将精炼来源标识格式化进发送内容，完整保留 160 字符博客 slug 并按预算裁剪摘录与标题', () => {
    expect(
      formatAssistantQuoteSource({ type: 'blog', title: '喜欢的食物', slug: 'food-liked' }),
    ).toBe('博客文章《喜欢的食物》 / slug: food-liked')
    expect(formatAssistantQuoteSource({ type: 'project', title: '个人作品集' })).toBe(
      '项目《个人作品集》',
    )
    expect(formatAssistantQuoteSource({ type: 'page', title: '首页' })).toBe('网页内容·首页')
    expect(formatAssistantQuoteSource({ type: 'assistant', title: 'AI对话回复' })).toBe(
      'AI对话回复',
    )
    expect(formatAssistantQuoteSource({ type: 'assistant', title: '参考来源' })).toBe(
      '对话记录·参考来源',
    )
    expect(formatAssistantQuoteSource({ type: 'assistant', title: '用户提问' })).toBe(
      '对话记录·用户提问',
    )
    expect(formatAssistantQuoteSource({ type: 'assistant', title: '向导欢迎语' })).toBe(
      '对话记录·向导欢迎语',
    )
    expect(formatAssistantQuoteSource({ type: 'assistant', title: '对话记录' })).toBe('对话记录')

    const blogQuote = prepareAssistantQuote('平时很能吃辣', {
      type: 'blog',
      title: '喜欢的食物',
      slug: 'food-liked',
    })
    expect(blogQuote).toEqual({
      text: '平时很能吃辣',
      truncated: false,
      source: { type: 'blog', title: '喜欢的食物', slug: 'food-liked' },
      sourceLabel: '博客文章《喜欢的食物》 / slug: food-liked',
    })
    expect(formatAssistantQuestion('解释这段', blogQuote)).toBe(
      '参考以下摘录（博客文章《喜欢的食物》 / slug: food-liked）：\n平时很能吃辣\n\n解释这段',
    )

    // 博客契约允许最长 160 字符 slug：完整保留 slug 不丢弃，通过收紧标题与摘录预算保证快捷动作不超过 300 码元。
    const longSlug = 'long-slug-'.repeat(16)
    expect(longSlug).toHaveLength(160)
    const longSlugSource = {
      type: 'blog' as const,
      title: '超长博客标题测试'.repeat(6),
      slug: longSlug,
    }
    const longSlugLabel = formatAssistantQuoteSource(longSlugSource)
    expect(longSlugLabel).toContain(`/ slug: ${longSlug}`)
    const dynamicLimit = resolveAssistantQuoteLimit(longSlugSource)
    expect(dynamicLimit).toBeLessThan(200)
    const maxedQuote = prepareAssistantQuote(
      '摘'.repeat(dynamicLimit - 1) + '😀后续内容',
      longSlugSource,
    )
    expect(maxedQuote.truncated).toBe(true)
    expect(maxedQuote.text).toBe('摘'.repeat(dynamicLimit - 1))
    expect(formatAssistantQuestion('解释这段', maxedQuote).length).toBeLessThanOrEqual(
      ASSISTANT_QUESTION_LIMIT,
    )
  })
})

describe('划词工具栏视口自适应定位与 visualViewport 适配', () => {
  const viewport = { width: 1280, height: 800 }
  const toolbar = { width: 240, height: 44 }

  it('resolveSelectionViewport 优先读取 visualViewport 偏移与宽高，缺省回退布局视口', () => {
    expect(
      resolveSelectionViewport(
        {
          innerWidth: 1000,
          innerHeight: 800,
          visualViewport: { width: 420, height: 320, offsetLeft: 180, offsetTop: 140 },
        },
        { width: 980, height: 780 },
      ),
    ).toEqual({
      width: 420,
      height: 320,
      offsetLeft: 180,
      offsetTop: 140,
    })

    expect(
      resolveSelectionViewport(
        { innerWidth: 1000, innerHeight: 800, visualViewport: null },
        { width: 980, height: 780 },
      ),
    ).toEqual({
      width: 980,
      height: 780,
      offsetLeft: 0,
      offsetTop: 0,
    })
  })

  it('视口中部选区默认落在选区下方并与左缘对齐', () => {
    expect(
      computeSelectionToolsPosition(
        { left: 200, right: 360, top: 300, bottom: 324, width: 160, height: 24 },
        viewport,
        toolbar,
      ),
    ).toEqual({
      x: 200,
      y: 332,
      maxWidth: 1264,
      placement: 'bottom',
    })
  })

  it('靠近视口底部时自动翻转到选区上方，避免遮挡所选正文', () => {
    expect(
      computeSelectionToolsPosition(
        { left: 200, right: 360, top: 740, bottom: 764, width: 160, height: 24 },
        viewport,
        toolbar,
      ),
    ).toEqual({
      x: 200,
      y: 688,
      maxWidth: 1264,
      placement: 'top',
    })
  })

  it('靠近视口右缘或右下角时同时翻转横向与纵向并钳制在边距内', () => {
    expect(
      computeSelectionToolsPosition(
        { left: 1120, right: 1260, top: 750, bottom: 774, width: 140, height: 24 },
        viewport,
        toolbar,
      ),
    ).toEqual({
      x: 1020,
      y: 698,
      maxWidth: 1264,
      placement: 'top',
    })
  })

  it('双指缩放下按 visualViewport 偏移与可见宽度计算翻转、钳制与 maxWidth', () => {
    const zoomedViewport = { width: 320, height: 260, offsetLeft: 200, offsetTop: 150 }
    // 可见区域 x ∈ [200, 520]，y ∈ [150, 410]，maxWidth = 304。
    expect(
      computeSelectionToolsPosition(
        { left: 380, right: 500, top: 360, bottom: 384, width: 120, height: 24 },
        zoomedViewport,
        toolbar,
      ),
    ).toEqual({
      x: 260,
      y: 308,
      maxWidth: 304,
      placement: 'top',
    })

    // 位于布局视口内但已滚出 visualViewport 可见区时隐藏工具栏。
    expect(
      computeSelectionToolsPosition(
        { left: 50, right: 180, top: 200, bottom: 224, width: 130, height: 24 },
        zoomedViewport,
        toolbar,
      ),
    ).toBeNull()
  })

  it('左缘越界与超长跨屏选区都会安全钳制在视口内', () => {
    expect(
      computeSelectionToolsPosition(
        { left: -40, right: 120, top: 200, bottom: 220, width: 160, height: 20 },
        viewport,
        toolbar,
      ),
    ).toEqual({
      x: 8,
      y: 228,
      maxWidth: 1264,
      placement: 'bottom',
    })

    const tallResult = computeSelectionToolsPosition(
      { left: 100, right: 400, top: 10, bottom: 790, width: 300, height: 780 },
      viewport,
      toolbar,
    )
    expect(tallResult).not.toBeNull()
    expect(tallResult!.y).toBeGreaterThanOrEqual(8)
    expect(tallResult!.y + toolbar.height).toBeLessThanOrEqual(viewport.height - 8)
  })

  it('空选区或完全滚出视口时返回 null 以隐藏工具栏', () => {
    expect(
      computeSelectionToolsPosition(
        { left: 100, right: 100, top: 100, bottom: 100, width: 0, height: 0 },
        viewport,
        toolbar,
      ),
    ).toBeNull()
    expect(
      computeSelectionToolsPosition(
        { left: 100, right: 200, top: -50, bottom: -10, width: 100, height: 40 },
        viewport,
        toolbar,
      ),
    ).toBeNull()
    expect(
      computeSelectionToolsPosition(
        { left: 100, right: 200, top: 820, bottom: 860, width: 100, height: 40 },
        viewport,
        toolbar,
      ),
    ).toBeNull()
  })
})

describe('HomeAssistant 选区手柄刷新与快捷动作实时读取', () => {
  it('selectionchange 在有效选区变动时调度 rAF 刷新定位，且 selectAction 优先读取最新有效选区', async () => {
    const source = readFileSync(
      new URL('../../../app/components/site/HomeAssistant.vue', import.meta.url),
      'utf8',
    )
    const rawScript = source.split('<script setup lang="ts">')[1]!.split('</script>')[0]!
    const scriptBody = rawScript.replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '').trim()
    const compiled = transpileModule(scriptBody, {}).outputText

    let queuedFrame: (() => void) | undefined
    const send = vi.fn().mockResolvedValue({ status: 'completed' })
    const prose = fakeElement(['[data-assistant-content]'])
    let liveText = '初始选区文本'
    let liveRect = { left: 220, right: 340, top: 200, bottom: 224, width: 120, height: 24 }
    const removeAllRanges = vi.fn()
    const selectionState = {
      isCollapsed: false,
      rangeCount: 1,
      toString: () => liveText,
      getRangeAt: () => ({
        commonAncestorContainer: prose,
        startContainer: { parentElement: prose },
        endContainer: { parentElement: prose },
        intersectsNode: () => false,
        getBoundingClientRect: () => liveRect,
      }),
      removeAllRanges,
    }
    const dialogStub = {
      open: false,
      showModal() {
        this.open = true
      },
      close() {
        this.open = false
      },
    }
    const selectionToolsRef = {
      getBoundingClientRect: () => ({ width: 210, height: 40 }),
    }
    const listeners = new Map<string, (...args: unknown[]) => void>()
    const winStub = {
      innerWidth: 800,
      innerHeight: 600,
      visualViewport: {
        width: 320,
        height: 260,
        offsetLeft: 200,
        offsetTop: 150,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      getSelection: () => selectionState,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }

    function resolveTemplateRef(name: string) {
      if (name === 'drawer') {
        return dialogStub
      }
      if (name === 'selectionTools') {
        return selectionToolsRef
      }
      return { focus: vi.fn(), scrollTo: vi.fn() }
    }
    const FakeElement = function FakeElement() {}

    const vm = runInNewContext(
      compiled +
        ';({ onSelectionChange, selectAction, submit, selectedText, tools, quote, draft, quotedLength, actionError });',
      {
        computed,
        ref,
        watch,
        nextTick,
        defineProps: () => ({ name: '站长' }),
        withDefaults: (props: object, defaults: object) => ({ ...defaults, ...props }),
        useNuxtApp: () => ({ payload: {}, static: {} }),
        useFeedback: () => ({ error: vi.fn(), info: vi.fn(), success: vi.fn() }),
        useTemplateRef: (name: string) => ({ value: resolveTemplateRef(name) }),
        onMounted: (cb: () => void) => cb(),
        onBeforeUnmount: vi.fn(),
        requestAnimationFrame: (cb: () => void) => {
          queuedFrame = cb
          return 1
        },
        cancelAnimationFrame: () => {
          queuedFrame = undefined
        },
        matchMedia: () => ({ matches: false }),
        window: winStub,
        document: {
          activeElement: null,
          body: { style: { overflow: '' } },
          documentElement: { clientWidth: 800, clientHeight: 600 },
          addEventListener: (name: string, fn: (...args: unknown[]) => void) => {
            listeners.set(name, fn)
          },
          removeEventListener: vi.fn(),
        },
        HTMLElement: FakeElement,
        Element: FakeElement,
        useAssistantCitations: () => ({
          titles: ref({}),
          ensureTitles: vi.fn(),
        }),
        useSiteAssistant: () => ({
          enabled: ref(true),
          welcomePlayed: ref(false),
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
          conversationId: ref(undefined),
          nextCursor: ref(null),
          loggedIn: ref(false),
          accountKey: ref('anonymous'),
          bootstrap: vi.fn().mockResolvedValue(undefined),
          send,
          stop: vi.fn(),
          clearing: ref(false),
          canClearContent: ref(false),
          clearContent: vi.fn(),
          newConversation: vi.fn(),
          open: vi.fn(),
          loadHistory: vi.fn(),
          registerDrawerHost: () => () => undefined,
        }),
        ASSISTANT_NETWORK_ERROR_MESSAGE: '网络异常，请稍后再试',
        isActiveTurnStatus: (status: string) =>
          status === 'pending' || status === 'accepted' || status === 'running',
        BLOG_PUBLIC_CACHE_PREFIX: 'blog:PUBLIC:',
        createCitationTitleMap: assistantCitationsModule.createCitationTitleMap,
        ASSISTANT_QUESTION_LIMIT: assistantQuestionModule.ASSISTANT_QUESTION_LIMIT,
        formatAssistantQuestion: assistantQuestionModule.formatAssistantQuestion,
        prepareAssistantQuote: assistantQuestionModule.prepareAssistantQuote,
        resolveAssistantQuoteLimit: assistantQuestionModule.resolveAssistantQuoteLimit,
        computeSelectionToolsPosition: assistantSelectionModule.computeSelectionToolsPosition,
        DEFAULT_SELECTION_TOOLS_SIZE: assistantSelectionModule.DEFAULT_SELECTION_TOOLS_SIZE,
        isEligibleSelectionRange: assistantSelectionModule.isEligibleSelectionRange,
        resolveSelectionSource: assistantSelectionModule.resolveSelectionSource,
        resolveSelectionViewport: assistantSelectionModule.resolveSelectionViewport,
      },
    )

    // 1. 移动端拖拽手柄触发 selectionchange -> 调度 rAF 并按 visualViewport 定位。
    vm.onSelectionChange()
    expect(queuedFrame).toBeTypeOf('function')
    queuedFrame?.()
    await nextTick()
    expect(vm.selectedText.value).toBe('初始选区文本')
    expect(vm.tools.value).toEqual({
      x: 220,
      y: 232,
      maxWidth: 304,
      placement: 'bottom',
    })

    // 2. 手柄继续移动，即使 rAF 尚未执行，点击快捷动作也优先读取最新有效选区文本。
    liveText = '拖动手柄后的完整段落'
    liveRect = { left: 360, right: 500, top: 360, bottom: 384, width: 140, height: 24 }
    vm.onSelectionChange()
    vm.selectAction('解释这段')
    expect(vm.selectedText.value).toBe('拖动手柄后的完整段落')
    expect(vm.quote.value).toBeUndefined()
    expect(send).toHaveBeenCalledWith('参考以下摘录：\n拖动手柄后的完整段落\n\n解释这段')
    expect(removeAllRanges).toHaveBeenCalledOnce()

    // 3. 选区位于带来源标注的文章容器时，quotedLength 与实际发送内容完全一致。
    const blogProse = fakeElement(['[data-assistant-content]'], [], {
      'data-assistant-source-type': 'blog',
      'data-assistant-source-title': '喜欢的食物',
      'data-assistant-source-slug': 'food-liked',
    })
    selectionState.getRangeAt = () => ({
      commonAncestorContainer: blogProse,
      startContainer: { parentElement: blogProse },
      endContainer: { parentElement: blogProse },
      intersectsNode: () => false,
      getBoundingClientRect: () => liveRect,
    })
    liveText = '我很喜欢吃辣'
    vm.selectAction('就这段提问')
    expect(vm.quote.value?.sourceLabel).toBe('博客文章《喜欢的食物》 / slug: food-liked')
    vm.draft.value = '具体喜欢哪些菜？'
    const expectedPayload =
      '参考以下摘录（博客文章《喜欢的食物》 / slug: food-liked）：\n我很喜欢吃辣\n\n具体喜欢哪些菜？'
    expect(vm.quotedLength.value).toBe(expectedPayload.length)

    // 4. 含来源标签与补充平面字符（代理对 😀 占 2 个 UTF-16 码元）：恰好 300 码元放行，301 码元拦截。
    const baseWithoutQuestionLength = formatAssistantQuestion('问', vm.quote.value).length - 1
    const remainingBudget = ASSISTANT_QUESTION_LIMIT - baseWithoutQuestionLength
    const emojiCount = Math.floor(remainingBudget / 2)
    const exact300Question = '😀'.repeat(emojiCount) + '问'.repeat(remainingBudget - emojiCount * 2)
    const exact300Payload = formatAssistantQuestion(exact300Question, vm.quote.value)
    expect(exact300Payload).toHaveLength(ASSISTANT_QUESTION_LIMIT)

    send.mockClear()
    await vm.submit(exact300Question + '超', 'draft')
    expect(send).not.toHaveBeenCalled()
    expect(vm.actionError.value).toContain('301')

    await vm.submit(exact300Question, 'draft')
    expect(send).toHaveBeenCalledWith(exact300Payload)
    expect(vm.draft.value).toBe('')
    expect(vm.quote.value).toBeUndefined()
    expect(vm.actionError.value).toBe('')
  })
})
