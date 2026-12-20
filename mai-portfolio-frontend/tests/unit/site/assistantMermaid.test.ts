import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import * as Vue from 'vue'
import { compileTemplate, parse } from 'vue/compiler-sfc'
import { describe, expect, it, vi } from 'vitest'
import { detectMermaidDiagramLabel } from '../../../app/utils/markdown/blogMermaid'
import {
  claimMermaidFullscreen,
  isMermaidFullscreenOwner,
  releaseMermaidFullscreen,
} from '../../../app/utils/markdown/mermaidFullscreen'
import {
  formatMermaidFailure,
  shouldIgnoreDesktopMermaidEscape,
} from '../../../app/utils/site/assistantMermaid'
import * as assistantCitationsModule from '../../../app/utils/site/assistantCitations'
import * as assistantMarkdownModule from '../../../app/utils/site/assistantMarkdown'

interface HeadlessNode {
  kind: 'element' | 'text' | 'comment'
  tag?: string
  text: string
  props: Record<string, unknown>
  children: HeadlessNode[]
  parent: HeadlessNode | null
}

function createHeadlessRenderer() {
  const createNode = (kind: HeadlessNode['kind'], tag?: string, text = ''): HeadlessNode => ({
    kind,
    tag,
    text,
    props: {},
    children: [],
    parent: null,
  })
  const bodyNode = createNode('element', 'body')
  const remove = (node: HeadlessNode) => {
    if (!node?.parent) {
      return
    }
    const index = node.parent.children.indexOf(node)
    if (index >= 0) {
      node.parent.children.splice(index, 1)
    }
    node.parent = null
  }
  const insert = (child: HeadlessNode, parent: HeadlessNode, anchor: HeadlessNode | null) => {
    remove(child)
    child.parent = parent
    if (!anchor) {
      parent.children.push(child)
      return
    }
    const index = parent.children.indexOf(anchor)
    if (index >= 0) {
      parent.children.splice(index, 0, child)
    } else {
      parent.children.push(child)
    }
  }
  const renderer = Vue.createRenderer<HeadlessNode, HeadlessNode>({
    createElement: (tag) => createNode('element', tag),
    createText: (text) => createNode('text', undefined, text),
    createComment: (text) => createNode('comment', undefined, text),
    setText: (node, text) => {
      node.text = text
    },
    setElementText: (node, text) => {
      node.children = text ? [createNode('text', undefined, text)] : []
    },
    patchProp: (node, key, _prev, next) => {
      if (next === null || next === undefined) {
        Reflect.deleteProperty(node.props, key)
      } else {
        node.props[key] = next
      }
    },
    insert,
    remove,
    parentNode: (node) => node?.parent ?? null,
    nextSibling: (node) => {
      if (!node?.parent) {
        return null
      }
      const index = node.parent.children.indexOf(node)
      return index >= 0 ? (node.parent.children[index + 1] ?? null) : null
    },
    querySelector: () => bodyNode,
  })
  return { renderer, createRoot: () => createNode('element', 'root'), bodyNode }
}

function collectText(node: HeadlessNode): string {
  if (node.kind === 'text') {
    return node.text
  }
  return node.children.map(collectText).join('')
}

function findNodes(root: HeadlessNode, predicate: (node: HeadlessNode) => boolean): HeadlessNode[] {
  const matched: HeadlessNode[] = []
  const visit = (node: HeadlessNode) => {
    if (predicate(node)) {
      matched.push(node)
    }
    for (const child of node.children) {
      visit(child)
    }
  }
  visit(root)
  return matched
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Vue.nextTick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await Vue.nextTick()
}

function compileSfcModule(
  relativePath: string,
  transformScript: (src: string) => string,
  bindingMetadata?: Record<string, 'setup-const'>,
) {
  const descriptor = parse(readFileSync(new URL(relativePath, import.meta.url), 'utf8')).descriptor
  const stripped = descriptor
    .scriptSetup!.content.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\r?\n/gm, '')
  const script = transpileModule(transformScript(stripped), {
    compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
  }).outputText
  const { code: templateCode, errors } = compileTemplate({
    source: descriptor.template!.content,
    filename: relativePath,
    id: relativePath.replace(/[^\w-]/g, '_'),
    compilerOptions: {
      mode: 'function',
      bindingMetadata: bindingMetadata as never,
    },
  })
  if (errors.length) {
    throw new Error(`${relativePath} 模板编译失败: ${errors.join('; ')}`)
  }
  return {
    script,
    render: new Function('Vue', templateCode)(Vue) as Vue.RenderFunction,
  }
}

const answerSfc = compileSfcModule(
  '../../../app/components/site/AssistantTurnAnswer.vue',
  (src) => src.replace("import('./AssistantMermaidCard.vue')", '__loadMermaidCard()'),
  { MarkdownAnswerContent: 'setup-const' },
)

const cardSfc = compileSfcModule(
  '../../../app/components/site/AssistantMermaidCard.vue',
  (src) => src,
  { BlogMermaidCanvas: 'setup-const' },
)

function mountAnswerWithRealPipeline(options: {
  initialText: string
  streaming?: boolean
  loadMermaidCard: () => Promise<unknown>
}) {
  const text = Vue.ref(options.initialText)
  const streaming = Vue.ref(options.streaming ?? true)
  const layoutChanges = vi.fn()
  const { renderer, createRoot } = createHeadlessRenderer()
  const root = createRoot()

  const AnswerComponent = Vue.defineComponent({
    name: 'TestAssistantTurnAnswer',
    props: {
      text: { type: String, required: true },
      sources: { type: Array as Vue.PropType<readonly string[]>, required: true },
      titles: { type: Object as Vue.PropType<Readonly<Record<string, string>>>, required: true },
      streaming: { type: Boolean, default: false },
      showCaret: { type: Boolean, default: undefined },
    },
    emits: ['navigate', 'layoutChange'],
    setup(props, { emit }) {
      return runInNewContext(
        answerSfc.script +
          '\n;({ markdownNodes, caretVisible, visibleCitations, highlightedIndex, setSourceRowRef, handleSourceClick, MarkdownAnswerContent })',
        {
          ...Vue,
          __loadMermaidCard: options.loadMermaidCard,
          defineProps: () => props,
          defineEmits: () => emit,
          ...assistantCitationsModule,
          ...assistantMarkdownModule,
        },
      ) as Record<string, unknown>
    },
    render: answerSfc.render,
  })

  const app = renderer.createApp(
    Vue.defineComponent({
      setup() {
        return () =>
          Vue.h(AnswerComponent, {
            text: text.value,
            sources: [],
            titles: {},
            streaming: streaming.value,
            onLayoutChange: layoutChanges,
          })
      },
    }),
  )
  app.component(
    'NuxtLink',
    Vue.defineComponent({
      name: 'NuxtLink',
      setup(_p, { slots }) {
        return () => Vue.h('a', {}, slots.default?.())
      },
    }),
  )
  app.mount(root)
  return { app, root, text, streaming, layoutChanges }
}

function mountMermaidCard(options: {
  code: string
  closed: boolean
  streaming?: boolean
  innerWidth?: number
  renderBlogMermaid: ReturnType<typeof vi.fn>
  preloadBlogMermaid?: ReturnType<typeof vi.fn>
}) {
  const code = Vue.ref(options.code)
  const closed = Vue.ref(options.closed)
  const streaming = Vue.ref(options.streaming ?? false)
  const theme = Vue.ref<'light' | 'dark'>('light')
  const layoutChanges = vi.fn()
  const copy = vi.fn()
  const preloadBlogMermaid =
    options.preloadBlogMermaid ?? vi.fn().mockResolvedValue({ mermaid: {}, purify: {} })
  const documentListeners = new Map<string, Set<EventListener>>()
  const windowListeners = new Map<string, Set<EventListener>>()

  const fakeRoot = {
    getBoundingClientRect: () => ({ height: 140 }),
    style: { height: '' },
    offsetHeight: 140,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }
  const canvasFocus = vi.fn()
  const svgBoxFocus = vi.fn()
  const fakeModalRoot = {
    querySelectorAll: () => [],
  }
  const fakeDocument = {
    activeElement: null as unknown,
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      const bucket = documentListeners.get(type) ?? new Set<EventListener>()
      bucket.add(fn)
      documentListeners.set(type, bucket)
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      documentListeners.get(type)?.delete(fn)
    }),
  }
  const fakeWindow = {
    innerWidth: options.innerWidth ?? 1280,
    matchMedia: () => ({ matches: true }),
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      const bucket = windowListeners.get(type) ?? new Set<EventListener>()
      bucket.add(fn)
      windowListeners.set(type, bucket)
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      windowListeners.get(type)?.delete(fn)
    }),
  }

  let exposedVm!: {
    phase: Vue.Ref<string>
    svg: Vue.Ref<string>
    errorMessage: Vue.Ref<string>
    showSource: Vue.Ref<boolean>
    fullscreen: Vue.Ref<boolean>
    openFullscreen: () => void
    closeFullscreen: (restore: boolean) => void
    retryRender: () => void
    toggleSourceDrawer: () => void
  }

  const CardComponent = Vue.defineComponent({
    name: 'TestAssistantMermaidCard',
    props: {
      code: { type: String, required: true },
      closed: { type: Boolean, required: true },
      streaming: { type: Boolean, default: false },
    },
    emits: ['layoutChange'],
    setup(props, { emit }) {
      const vm = runInNewContext(
        cardSfc.script +
          '\n;({ phase, svg, errorMessage, showSource, retrying, stageStyle, isTweening, svgEntering, fullscreen, isMobileFullscreen, fullscreenStyle, fullscreenSvg, diagramLabel, cardTitle, diagramAriaLabel, isBusy, modalTitleId, copied, copy, toggleSourceDrawer, openFullscreen, closeFullscreen, retryRender, BlogMermaidCanvas })',
        {
          ...Vue,
          defineProps: () => props,
          withDefaults: (p: object) => p,
          defineEmits: () => emit,
          useId: () => 'test-card',
          useSiteTheme: () => ({ theme }),
          useClipboard: () => ({ copy, copied: Vue.ref(false) }),
          useTemplateRef: (name: string) => {
            const templateRefs: Record<string, unknown> = {
              fullscreenCanvas: { focus: canvasFocus },
              svgBox: { focus: svgBoxFocus },
              modalRoot: fakeModalRoot,
            }
            return { value: templateRefs[name] ?? fakeRoot }
          },
          cloneMermaidSvg: (markup: string, prefix: string) =>
            markup.replace('<svg', `<svg data-cloned="${prefix}"`),
          detectMermaidDiagramLabel,
          preloadBlogMermaid,
          renderBlogMermaid: options.renderBlogMermaid,
          claimMermaidFullscreen,
          releaseMermaidFullscreen,
          ASSISTANT_MOBILE_BREAKPOINT: 900,
          formatMermaidFailure,
          prefersReducedMotion: () => true,
          readMermaidFullscreenStyle: () => ({ '--ui-bg': '#ffffff' }),
          readMermaidThemePalette: () => ({
            background: '#f4f7f6',
            surface: '#ffffff',
            text: '#1f2d2b',
            primary: '#36776d',
            border: '#d8e2dd',
          }),
          shouldIgnoreDesktopMermaidEscape,
          document: fakeDocument,
          window: fakeWindow,
          HTMLElement: function HTMLElement() {},
          Element: function Element() {},
          BlogMermaidCanvas: Vue.defineComponent({
            name: 'BlogMermaidCanvas',
            props: { svg: String, fullscreen: Boolean },
            setup(canvasProps) {
              return () => Vue.h('div', { class: 'mock-canvas', 'data-svg': canvasProps.svg })
            },
          }),
        },
      ) as Record<string, unknown>
      exposedVm = vm as typeof exposedVm
      return vm
    },
    render: cardSfc.render,
  })

  const { renderer, createRoot, bodyNode } = createHeadlessRenderer()
  const root = createRoot()
  const app = renderer.createApp(
    Vue.defineComponent({
      setup() {
        return () =>
          Vue.h(CardComponent, {
            code: code.value,
            closed: closed.value,
            streaming: streaming.value,
            onLayoutChange: layoutChanges,
          })
      },
    }),
  )
  app.component(
    'UIcon',
    Vue.defineComponent({
      name: 'UIcon',
      setup() {
        return () => Vue.h('span')
      },
    }),
  )
  app.component(
    'UButton',
    Vue.defineComponent({
      name: 'UButton',
      props: { ariaLabel: String },
      emits: ['click'],
      setup(_p, { emit }) {
        return () => Vue.h('button', { onClick: () => emit('click') })
      },
    }),
  )
  app.mount(root)

  const dispatchDocumentKeydown = (event: {
    key: string
    defaultPrevented?: boolean
    target?: unknown
    shiftKey?: boolean
  }) => {
    const preventDefault = vi.fn(() => {
      eventObj.defaultPrevented = true
    })
    const stopPropagation = vi.fn()
    const eventObj = {
      key: event.key,
      defaultPrevented: Boolean(event.defaultPrevented),
      target: event.target ?? null,
      shiftKey: Boolean(event.shiftKey),
      preventDefault,
      stopPropagation,
    }
    for (const listener of documentListeners.get('keydown') ?? []) {
      listener(eventObj as unknown as Event)
    }
    return eventObj
  }

  return {
    app,
    root,
    bodyNode,
    code,
    closed,
    streaming,
    theme,
    vm: exposedVm,
    layoutChanges,
    preloadBlogMermaid,
    canvasFocus,
    fakeWindow,
    dispatchDocumentKeydown,
  }
}

describe('AI 助手 Mermaid 辅助规则与全屏互斥协调', () => {
  it('按首条有效语句识别中文图表类型名，忽略注释行', () => {
    expect(detectMermaidDiagramLabel('%% comment\nflowchart TD\nA --> B')).toBe('流程图')
    expect(detectMermaidDiagramLabel('sequenceDiagram\nA->>B: hi')).toBe('时序图')
    expect(detectMermaidDiagramLabel('stateDiagram-v2\n[*] --> Active')).toBe('状态图')
    expect(detectMermaidDiagramLabel('unknownSyntax')).toBe('图表')
    expect(detectMermaidDiagramLabel('')).toBe('图表')
  })

  it('规范化安全限额、网络分包失败与底层语法错误提示', () => {
    expect(formatMermaidFailure(new Error('图表超过安全渲染限额，请查看源码。'))).toBe(
      '图表超过安全渲染限额，请查看源码。',
    )
    expect(formatMermaidFailure(new Error('Failed to fetch dynamically imported module'))).toBe(
      '图表引擎加载失败，请检查网络后重试。',
    )
    expect(formatMermaidFailure(new Error('Syntax error in text\nmermaid version 11.0.0'))).toBe(
      '图表语法解析失败，已保留源码。',
    )
    expect(formatMermaidFailure(null)).toBe('图表暂时无法渲染，已保留源码。')
  })

  it('全屏互斥协调器在文章与 AI 助手图表切换时静默关闭旧持有者', () => {
    const closeArticle = vi.fn()
    const closeAssistant = vi.fn()

    claimMermaidFullscreen('article-1', closeArticle)
    expect(isMermaidFullscreenOwner('article-1')).toBe(true)

    claimMermaidFullscreen('assistant-1', closeAssistant)
    expect(closeArticle).toHaveBeenCalledTimes(1)
    expect(isMermaidFullscreenOwner('article-1')).toBe(false)
    expect(isMermaidFullscreenOwner('assistant-1')).toBe(true)

    // 释放过期持有者不会影响当前活动全屏实例。
    releaseMermaidFullscreen('article-1')
    expect(isMermaidFullscreenOwner('assistant-1')).toBe(true)

    releaseMermaidFullscreen('assistant-1')
    expect(isMermaidFullscreenOwner('assistant-1')).toBe(false)
  })

  it('桌面端 Esc 保护识别 AI 侧边栏与弹出菜单作用域', () => {
    const FakeElement = function FakeElement() {}
    const originalElement = globalThis.Element
    // @ts-expect-error -- 无 DOM 单测环境注入轻量 Element 构造器验证 closest 判定。
    globalThis.Element = FakeElement
    try {
      const insideSidebar = Object.assign(Object.create(FakeElement.prototype), {
        closest: (selector: string) => (selector.includes('.assistant-panel') ? {} : null),
      })
      const outsideSidebar = Object.assign(Object.create(FakeElement.prototype), {
        closest: () => null,
      })
      expect(shouldIgnoreDesktopMermaidEscape(insideSidebar)).toBe(true)
      expect(shouldIgnoreDesktopMermaidEscape(outsideSidebar)).toBe(false)
      expect(shouldIgnoreDesktopMermaidEscape(null)).toBe(false)
    } finally {
      globalThis.Element = originalElement
    }
  })
})

describe('AssistantTurnAnswer 按需加载与多图表实例稳定性', () => {
  it('普通无 Mermaid 回答不触发图表卡片异步加载器（零增量）', async () => {
    const loadMermaidCard = vi.fn()
    const { app, root } = mountAnswerWithRealPipeline({
      initialText: '普通回答，仅包含 **加粗** 与 `代码`。',
      streaming: false,
      loadMermaidCard,
    })

    await flushMicrotasks()
    expect(loadMermaidCard).not.toHaveBeenCalled()
    expect(collectText(root)).toContain('普通回答')
    app.unmount()
  })

  it('后续正文与第二张图持续流式输出时，第一张 Mermaid 卡片零卸载、零重建', async () => {
    let mountCount = 0
    let unmountCount = 0
    const CardStub = Vue.defineComponent({
      name: 'TrackedMermaidCard',
      props: {
        code: { type: String, required: true },
        closed: { type: Boolean, required: true },
        streaming: { type: Boolean, default: false },
      },
      setup(props) {
        mountCount++
        Vue.onBeforeUnmount(() => {
          unmountCount++
        })
        return () =>
          Vue.h(
            'div',
            { class: 'tracked-mermaid-card', 'data-closed': String(props.closed) },
            props.code,
          )
      },
    })
    const loadMermaidCard = vi.fn().mockResolvedValue({
      [Symbol.toStringTag]: 'Module',
      default: CardStub,
    })

    const { app, root, text, streaming } = mountAnswerWithRealPipeline({
      initialText: '架构如下：\n\n```mermaid\nflowchart TD\n  A --> B',
      streaming: true,
      loadMermaidCard,
    })
    await flushMicrotasks()
    expect(loadMermaidCard).toHaveBeenCalledTimes(1)
    expect(mountCount).toBe(1)
    expect(unmountCount).toBe(0)

    // 第一张图闭合 + 后续正文持续流式追加。
    text.value =
      '架构如下：\n\n```mermaid\nflowchart TD\n  A --> B\n```\n\n补充说明正在流式输出中……'
    await flushMicrotasks()
    expect(mountCount).toBe(1)
    expect(unmountCount).toBe(0)

    // 同一回答继续流式输出第二张图并完成整轮回答。
    text.value += '\n\n```mermaid\nsequenceDiagram\n  U->>S: ping\n```'
    streaming.value = false
    await flushMicrotasks()

    expect(findNodes(root, (node) => node.props.class === 'tracked-mermaid-card')).toHaveLength(2)
    expect(mountCount).toBe(2)
    expect(unmountCount).toBe(0)
    app.unmount()
  })

  it('图表卡片分块加载失败时优雅降级为源码展示且不破坏正文', async () => {
    const loadMermaidCard = vi.fn(() => Promise.reject(new Error('ChunkLoadError')))
    const { app, root } = mountAnswerWithRealPipeline({
      initialText: '正文保留。\n\n```mermaid\nflowchart TD\n  A --> B\n```',
      streaming: false,
      loadMermaidCard,
    })

    await flushMicrotasks()
    expect(collectText(root)).toContain('正文保留。')
    expect(collectText(root)).toContain('flowchart TD')
    expect(collectText(root)).toContain('图表组件加载失败')
    app.unmount()
  })
})

describe('AssistantMermaidCard 方案 A 生命周期、降级重试与全屏键盘隔离', () => {
  it('未闭合流式阶段预载分包不提前渲染；闭合后渲染 SVG，且保留用户中途展开的源码抽屉', async () => {
    let resolveSvg!: (svg: string) => void
    const renderBlogMermaid = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveSvg = resolve
        }),
    )
    const { app, closed, streaming, vm, preloadBlogMermaid, layoutChanges } = mountMermaidCard({
      code: 'flowchart TD\n  A --> B',
      closed: false,
      streaming: true,
      renderBlogMermaid,
    })

    await flushMicrotasks()
    expect(preloadBlogMermaid).toHaveBeenCalledTimes(1)
    expect(vm.phase.value).toBe('streaming')
    expect(renderBlogMermaid).not.toHaveBeenCalled()

    // 模拟慢网等待期间用户主动点开「查看源码」。
    vm.toggleSourceDrawer()
    expect(vm.showSource.value).toBe(true)

    // 围栏闭合后开始渲染。
    closed.value = true
    await flushMicrotasks()
    expect(vm.phase.value).toBe('rendering')
    expect(renderBlogMermaid).toHaveBeenCalledTimes(1)

    resolveSvg('<svg id="m1"><g /></svg>')
    await flushMicrotasks()
    expect(vm.phase.value).toBe('ready')
    expect(vm.svg.value).toContain('<svg')
    expect(layoutChanges).toHaveBeenCalled()
    // SVG 就绪后不强行收起用户已打开的源码抽屉。
    expect(vm.showSource.value).toBe(true)

    // 后续流式结束时，已渲染的相同代码不再重复触发渲染。
    streaming.value = false
    await flushMicrotasks()
    expect(renderBlogMermaid).toHaveBeenCalledTimes(1)

    app.unmount()
  })

  it('渲染失败优雅降级为源码，点击重试渲染跳过失败缓存并成功恢复 SVG', async () => {
    const renderBlogMermaid = vi
      .fn()
      .mockRejectedValueOnce(new Error('Failed to fetch dynamically imported module'))
      .mockResolvedValueOnce('<svg id="recovered"><rect /></svg>')

    const { app, vm } = mountMermaidCard({
      code: 'flowchart LR\n  A --> B',
      closed: true,
      streaming: false,
      renderBlogMermaid,
    })

    await flushMicrotasks()
    expect(vm.phase.value).toBe('failed')
    expect(vm.errorMessage.value).toBe('图表引擎加载失败，请检查网络后重试。')

    vm.retryRender()
    await flushMicrotasks()
    expect(renderBlogMermaid).toHaveBeenCalledTimes(2)
    expect(renderBlogMermaid.mock.calls[1]?.[3]).toEqual({ bypassCache: true })
    expect(vm.phase.value).toBe('ready')
    expect(vm.svg.value).toContain('recovered')

    app.unmount()
  })

  it('全屏查看遵守桌面端侧栏 Esc 隔离、移动端防双关及跨组件互斥', async () => {
    const renderBlogMermaid = vi.fn().mockResolvedValue('<svg id="full-1"><rect /></svg>')
    const { app, vm, fakeWindow, dispatchDocumentKeydown } = mountMermaidCard({
      code: 'flowchart LR\n  A --> B',
      closed: true,
      streaming: false,
      innerWidth: 1280,
      renderBlogMermaid,
    })

    await flushMicrotasks()
    expect(vm.phase.value).toBe('ready')

    // 文章图表原本全屏打开，AI 图表打开全屏时自动互斥关闭文章图表。
    const closeArticleFullscreen = vi.fn()
    claimMermaidFullscreen('blog-article-mermaid', closeArticleFullscreen)

    vm.openFullscreen()
    await flushMicrotasks()
    expect(closeArticleFullscreen).toHaveBeenCalledTimes(1)
    expect(vm.fullscreen.value).toBe(true)

    // 桌面端焦点位于 AI 侧边栏内时按 Esc，不误关左侧图表。
    const FakeElement = function FakeElement() {}
    const originalElement = globalThis.Element
    // @ts-expect-error -- 无 DOM 测试环境注入 Element 供 closest 检测。
    globalThis.Element = FakeElement
    try {
      const sidebarTarget = Object.assign(Object.create(FakeElement.prototype), {
        closest: () => ({}),
      })
      const ignored = dispatchDocumentKeydown({ key: 'Escape', target: sidebarTarget })
      expect(ignored.defaultPrevented).toBe(false)
      expect(vm.fullscreen.value).toBe(true)

      // 移动端视口按 Esc 时仅关闭全屏图表并标记 defaultPrevented，避免底层移动端抽屉被双关。
      fakeWindow.innerWidth = 390
      const mobileEsc = dispatchDocumentKeydown({ key: 'Escape', target: sidebarTarget })
      expect(mobileEsc.defaultPrevented).toBe(true)
      expect(vm.fullscreen.value).toBe(false)
    } finally {
      globalThis.Element = originalElement
    }

    app.unmount()
  })
})
