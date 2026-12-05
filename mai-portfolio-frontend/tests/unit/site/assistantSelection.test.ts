import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transpileModule } from 'typescript'
import { computed, createSSRApp, defineComponent, nextTick, ref, watch } from 'vue'
import * as vueRuntime from 'vue'
import { compileTemplate, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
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
  ASSISTANT_QUOTE_LIMIT,
  ASSISTANT_SOURCE_FIELD_LIMIT,
  formatAssistantQuestion,
  formatAssistantQuoteSource,
  normalizeAssistantQuoteSource,
  parseAssistantQuestion,
  prepareAssistantQuote,
  shouldCollapseAssistantQuote,
} from '../../../app/utils/site/assistantQuestion'

function fakeElement(
  matchedSelectors: readonly string[],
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
  }
  return self
}

function renderAssistantTurnQuestion(rawQuestion: string) {
  const source = readFileSync(
    new URL('../../../app/components/site/AssistantTurnQuestion.vue', import.meta.url),
    'utf8',
  )
  const { descriptor } = parse(source, { filename: 'AssistantTurnQuestion.vue' })
  const compiled = compileTemplate({
    source: descriptor.template!.content,
    filename: 'AssistantTurnQuestion.vue',
    id: 'assistant-turn-question',
  })
  const renderCode = compiled.code
    .replace(/import\s+\{([^}]+)\}\s+from\s+["']vue["']/g, (_match, names: string) => {
      return `const {${names.replace(/\bas\b/g, ':')}} = vue`
    })
    .replace('export function render', 'return function render')
  const render = new Function('vue', renderCode)(vueRuntime) as (...args: unknown[]) => unknown

  const component = defineComponent({
    setup() {
      const parsed = computed(() => parseAssistantQuestion(rawQuestion))
      const collapsible = computed(() =>
        Boolean(parsed.value.quote && shouldCollapseAssistantQuote(parsed.value.quote)),
      )
      const expanded = ref(false)
      return { parsed, collapsible, expanded }
    },
    render,
  })
  return renderToString(createSSRApp(component))
}

describe('划词容器匹配与排除规则（ATDD #6）', () => {
  it('允许公开页 main、正文代码与超链接划词，仅排除助手自身区域、表单/交互控件、导航与 /admin', () => {
    expect(ASSISTANT_SELECTION_SCOPE).toContain('main')
    expect(ASSISTANT_SELECTION_SCOPE).toContain('[data-home-content]')
    expect(ASSISTANT_SELECTION_SCOPE).toContain('[data-assistant-content]')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('button')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('input')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('textarea')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('select')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('[contenteditable]')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('nav')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('[data-assistant-selection-ignore]')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('.assistant-shell')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('.assistant-drawer')
    expect(ASSISTANT_SELECTION_EXCLUDED).not.toContain('a[href]')
    expect(ASSISTANT_SELECTION_EXCLUDED).not.toContain('pre')
    expect(ASSISTANT_SELECTION_EXCLUDED).not.toContain('code')

    expect(isEligibleSelectionElement(null)).toBe(false)
    // 普通公开页 <main> 即使未手写 data-assistant-content 也允许划词。
    expect(isEligibleSelectionElement(fakeElement(['main']))).toBe(true)
    expect(isEligibleSelectionElement(fakeElement(['[data-home-content]']))).toBe(true)
    expect(isEligibleSelectionElement(fakeElement(['[data-assistant-content]']))).toBe(true)
    // 博客正文中的行内 code、代码块 pre 与正文超链接 a[href] 均放行。
    expect(isEligibleSelectionElement(fakeElement(['main', 'a[href]']))).toBe(true)
    expect(isEligibleSelectionElement(fakeElement(['main', 'pre']))).toBe(true)
    expect(isEligibleSelectionElement(fakeElement(['main', 'code']))).toBe(true)

    // 仅排除 AI 助手自身界面与交互/导航/编辑控件。
    expect(isEligibleSelectionElement(fakeElement(['main', 'button']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['main', 'input']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['main', 'textarea']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['main', 'select']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['main', '[contenteditable]']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['main', 'nav']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['main', 'form']))).toBe(false)
    expect(
      isEligibleSelectionElement(fakeElement(['main', '[data-assistant-selection-ignore]'])),
    ).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['main', '.assistant-shell']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['.assistant-drawer']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['.assistant-launch']))).toBe(false)
  })

  it('真实 Range 允许框选代码/链接正文，拦截端点落入排除控件或 /admin 路由的选区', () => {
    const prose = fakeElement(['main'])
    const codeBlock = fakeElement(['main', 'pre', 'code'])
    const articleLink = fakeElement(['main', 'a[href]'])
    const navBar = fakeElement(['main', 'nav'])
    const actionButton = fakeElement(['main', 'button'])

    expect(isEligibleSelectionRange(null)).toBe(false)
    expect(
      isEligibleSelectionRange(
        {
          commonAncestorContainer: prose,
          startContainer: { parentElement: prose },
          endContainer: { parentElement: codeBlock },
        },
        { pathname: '/blog/ts-notes' },
      ),
    ).toBe(true)
    expect(
      isEligibleSelectionRange(
        {
          commonAncestorContainer: prose,
          startContainer: { parentElement: articleLink },
          endContainer: { parentElement: prose },
        },
        { pathname: '/projects' },
      ),
    ).toBe(true)

    // 端点落入导航或按钮时拦截。
    expect(
      isEligibleSelectionRange(
        {
          commonAncestorContainer: prose,
          startContainer: { parentElement: navBar },
          endContainer: { parentElement: prose },
        },
        { pathname: '/' },
      ),
    ).toBe(false)
    expect(
      isEligibleSelectionRange(
        {
          commonAncestorContainer: prose,
          startContainer: { parentElement: prose },
          endContainer: { parentElement: actionButton },
        },
        { pathname: '/' },
      ),
    ).toBe(false)

    // 后台管理页 /admin/** 一律禁用划词。
    expect(
      isEligibleSelectionRange(
        {
          commonAncestorContainer: prose,
          startContainer: { parentElement: prose },
          endContainer: { parentElement: prose },
        },
        { pathname: '/admin/blogs/1' },
      ),
    ).toBe(false)
  })
})

describe('划词摘录来源解析、独立额度与可逆解析', () => {
  it('优先解析最近实体或容器的 data-assistant-source-*（含项目 slug），无标注时按路由兜底', () => {
    const blogNode = fakeElement(['main'], {
      'data-assistant-source-type': 'blog',
      'data-assistant-source-title': '喜欢的食物',
      'data-assistant-source-slug': 'food-liked',
    })
    expect(resolveSelectionSource({ commonAncestorContainer: blogNode })).toEqual({
      type: 'blog',
      title: '喜欢的食物',
      slug: 'food-liked',
    })

    const projectNode = fakeElement(['main'], {
      'data-assistant-source-type': 'project',
      'data-assistant-source-title': 'Mai Portfolio',
      'data-assistant-source-slug': 'mai-portfolio',
    })
    expect(resolveSelectionSource({ commonAncestorContainer: projectNode })).toEqual({
      type: 'project',
      title: 'Mai Portfolio',
      slug: 'mai-portfolio',
    })

    // 确认 ProjectCard.vue 已携带 data-assistant-source-slug。
    const projectCardSource = readFileSync(
      new URL('../../../app/components/project/ProjectCard.vue', import.meta.url),
      'utf8',
    )
    expect(projectCardSource).toContain('data-assistant-source-type="project"')
    expect(projectCardSource).toContain(':data-assistant-source-slug="project.slug || undefined"')

    const plainPageNode = fakeElement(['main'])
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

  it('来源展示标签绝不包含 / slug: xxx，quote 独立 200 字且 source 字段独立裁剪至 120 字', () => {
    expect(
      formatAssistantQuoteSource({ type: 'blog', title: '喜欢的食物', slug: 'food-liked' }),
    ).toBe('博客文章《喜欢的食物》')
    expect(
      formatAssistantQuoteSource({ type: 'project', title: '个人作品集', slug: 'mai-portfolio' }),
    ).toBe('项目《个人作品集》')
    expect(formatAssistantQuoteSource({ type: 'page', title: '首页' })).toBe('网页内容 · 首页')
    expect(formatAssistantQuoteSource({ type: 'assistant', title: 'AI对话回复' })).toBe('对话记录')

    const longSlug = 'long-slug-'.repeat(16)
    const longTitle = '超长标题'.repeat(40)
    const normalized = normalizeAssistantQuoteSource({
      type: 'blog',
      title: longTitle,
      slug: longSlug,
    })
    expect(normalized?.title?.length).toBeLessThanOrEqual(ASSISTANT_SOURCE_FIELD_LIMIT)
    expect(normalized?.slug?.length).toBeLessThanOrEqual(ASSISTANT_SOURCE_FIELD_LIMIT)

    // 即使 slug 很长，quote 仍拥有完整独立的 200 字额度，不再被来源标签挤占。
    const raw200 = '摘'.repeat(ASSISTANT_QUOTE_LIMIT)
    const prepared = prepareAssistantQuote(raw200 + '多出内容', {
      type: 'blog',
      title: '喜欢的食物',
      slug: longSlug,
    })
    expect(prepared.truncated).toBe(true)
    expect(prepared.text).toHaveLength(ASSISTANT_QUOTE_LIMIT)
    expect(prepared.sourceLabel).toBe('博客文章《喜欢的食物》')
    expect(prepared.sourceLabel).not.toContain('slug:')
  })

  it('新 > 引用块格式可无损保留多行与空行，且 parseAssistantQuestion 100% 可逆并兼容旧历史', () => {
    const multiLineQuote = '第一行摘录\n\n> 摘录里的引用行\n第四行摘录'
    const multiLineQuestion = '第一段提问\n\n> 提问里以大于号开头的行'
    const formatted = formatAssistantQuestion(multiLineQuestion, multiLineQuote, {
      type: 'blog',
      title: 'TS 实践',
      slug: 'ts-practice',
    })

    expect(formatted).toBe(
      [
        '参考以下摘录（博客文章《TS 实践》）：',
        '> 第一行摘录',
        '>',
        '> > 摘录里的引用行',
        '> 第四行摘录',
        '',
        '第一段提问',
        '',
        '> 提问里以大于号开头的行',
      ].join('\n'),
    )
    expect(formatted).not.toContain('slug:')

    expect(parseAssistantQuestion(formatted)).toEqual({
      sourceLabel: '博客文章《TS 实践》',
      quote: multiLineQuote,
      question: multiLineQuestion,
    })

    // 向下兼容旧历史：自动剔除首行 `/ slug: xxx`，非 `> ` 块按首个 `\n\n` 拆解。
    const legacyRecord =
      '参考以下摘录（博客文章《喜欢的食物》 / slug: food-liked）：\n第一行旧摘录\n第二行旧摘录\n\n解释这段'
    expect(parseAssistantQuestion(legacyRecord)).toEqual({
      sourceLabel: '博客文章《喜欢的食物》',
      quote: '第一行旧摘录\n第二行旧摘录',
      question: '解释这段',
    })

    const legacyPageRecord = '参考以下摘录（网页内容·首页）：\n旧页摘录\n\n展开讲讲'
    expect(parseAssistantQuestion(legacyPageRecord)).toEqual({
      sourceLabel: '网页内容 · 首页',
      quote: '旧页摘录',
      question: '展开讲讲',
    })

    // 无摘录前缀原样作为纯文本问题返回。
    expect(parseAssistantQuestion('普通提问\n第二行')).toEqual({
      question: '普通提问\n第二行',
    })
  })

  it('气泡摘录折叠阈值与真实 SFC 渲染：短摘录不折叠，超 3 行或超 80 字默认折叠，旧历史去 slug 一致回放', async () => {
    expect(shouldCollapseAssistantQuote('一行短摘录')).toBe(false)
    expect(shouldCollapseAssistantQuote('第一行\n第二行\n第三行')).toBe(false)
    expect(shouldCollapseAssistantQuote('第一行\n第二行\n第三行\n第四行')).toBe(true)
    expect(shouldCollapseAssistantQuote('摘'.repeat(80))).toBe(false)
    expect(shouldCollapseAssistantQuote('摘'.repeat(81))).toBe(true)

    const plainHtml = await renderAssistantTurnQuestion('普通问题')
    expect(plainHtml).toContain('普通问题')
    expect(plainHtml).not.toContain('question-quote')

    const shortHtml = await renderAssistantTurnQuestion(
      formatAssistantQuestion('解释这段', '短摘录', {
        type: 'project',
        title: '个人作品集',
        slug: 'mai-portfolio',
      }),
    )
    expect(shortHtml).toContain('项目《个人作品集》')
    expect(shortHtml).not.toContain('mai-portfolio')
    expect(shortHtml).not.toContain('展开摘录')

    const longHtml = await renderAssistantTurnQuestion(
      formatAssistantQuestion('详细解释', '第1行\n第2行\n第3行\n第4行', {
        type: 'blog',
        title: '架构设计',
        slug: 'arch-guide',
      }),
    )
    expect(longHtml).toContain('博客文章《架构设计》')
    expect(longHtml).not.toContain('slug:')
    expect(longHtml).toContain('is-collapsed')
    expect(longHtml).toContain('aria-expanded="false"')
    expect(longHtml).toContain('展开摘录')

    const legacyHtml = await renderAssistantTurnQuestion(
      '参考以下摘录（博客文章《喜欢的食物》 / slug: food-liked）：\n' +
        '摘'.repeat(90) +
        '\n\n历史提问',
    )
    expect(legacyHtml).toContain('博客文章《喜欢的食物》')
    expect(legacyHtml).not.toContain('food-liked')
    expect(legacyHtml).toContain('is-collapsed')
    expect(legacyHtml).toContain('展开摘录')
    expect(legacyHtml).toContain('历史提问')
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

describe('HomeAssistant 选区手柄刷新与独立 quote/source 提交', () => {
  it('selectionchange 调度 rAF 刷新定位，且 200 字摘录 + 300 字提问可作为独立字段正常提交', async () => {
    const source = readFileSync(
      new URL('../../../app/components/site/HomeAssistant.vue', import.meta.url),
      'utf8',
    )
    const rawScript = source.split('<script setup lang="ts">')[1]!.split('</script>')[0]!
    const scriptBody = rawScript.replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '').trim()
    const compiled = transpileModule(scriptBody, {}).outputText

    let queuedFrame: (() => void) | undefined
    const send = vi.fn().mockResolvedValue({ status: 'completed' })
    const prose = fakeElement(['main'])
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
    const winStub = {
      innerWidth: 800,
      innerHeight: 600,
      location: { pathname: '/blog/food-liked' },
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
        ';({ onSelectionChange, selectAction, submit, selectedText, tools, quote, draft, actionError });',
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
          title: '喜欢的食物 · 阿霾',
          activeElement: null,
          body: { style: { overflow: '' } },
          documentElement: { clientWidth: 800, clientHeight: 600 },
          addEventListener: vi.fn(),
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
        ASSISTANT_QUOTE_LIMIT: assistantQuestionModule.ASSISTANT_QUOTE_LIMIT,
        prepareAssistantQuote: assistantQuestionModule.prepareAssistantQuote,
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

    // 2. 手柄继续移动，点击快捷动作时优先读取最新有效选区，并作为独立 quote/source 传给 send。
    liveText = '拖动手柄后的完整段落'
    liveRect = { left: 360, right: 500, top: 360, bottom: 384, width: 140, height: 24 }
    vm.onSelectionChange()
    vm.selectAction('解释这段')
    expect(vm.selectedText.value).toBe('拖动手柄后的完整段落')
    expect(vm.quote.value).toBeUndefined()
    expect(send).toHaveBeenCalledWith('解释这段', {
      quote: '拖动手柄后的完整段落',
      source: { type: 'blog', title: '喜欢的食物', slug: 'food-liked' },
    })
    expect(removeAllRanges).toHaveBeenCalledOnce()

    // 3. 选区位于博客正文容器：待发送预览条去 slug，且 200 字摘录 + 300 字提问可正常发送，301 字提问拦截。
    const blogProse = fakeElement(['main'], {
      'data-assistant-source-type': 'blog',
      'data-assistant-source-title': '喜欢的食物',
      'data-assistant-source-slug': 'food-liked',
    })
    selectionState.getRangeAt = () => ({
      commonAncestorContainer: blogProse,
      startContainer: { parentElement: blogProse },
      endContainer: { parentElement: blogProse },
      getBoundingClientRect: () => liveRect,
    })
    liveText = '摘'.repeat(ASSISTANT_QUOTE_LIMIT)
    vm.selectAction('就这段提问')
    expect(vm.quote.value?.sourceLabel).toBe('博客文章《喜欢的食物》')
    expect(vm.quote.value?.sourceLabel).not.toContain('slug:')
    expect(vm.quote.value?.text).toHaveLength(ASSISTANT_QUOTE_LIMIT)

    const exact300Question = '问'.repeat(ASSISTANT_QUESTION_LIMIT)
    send.mockClear()
    await vm.submit(exact300Question + '超', 'draft')
    expect(send).not.toHaveBeenCalled()
    expect(vm.actionError.value).toContain('301')

    await vm.submit(exact300Question, 'draft')
    expect(send).toHaveBeenCalledWith(exact300Question, {
      quote: '摘'.repeat(ASSISTANT_QUOTE_LIMIT),
      source: { type: 'blog', title: '喜欢的食物', slug: 'food-liked' },
    })
    expect(vm.draft.value).toBe('')
    expect(vm.quote.value).toBeUndefined()
    expect(vm.actionError.value).toBe('')
  })
})
