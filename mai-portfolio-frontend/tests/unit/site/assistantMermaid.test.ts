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

const blogMermaidSfc = compileSfcModule(
  '../../../app/components/blog/BlogMermaid.vue',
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
  const reloadRequests = vi.fn()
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
    emits: ['navigate', 'layoutChange', 'reloadRenderer'],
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
            onReloadRenderer: reloadRequests,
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
  return { app, root, text, streaming, layoutChanges, reloadRequests }
}

function mountMermaidCard(options: {
  code: string
  closed: boolean
  streaming?: boolean
  innerWidth?: number
  reducedMotion?: boolean
  measureStageHeight?: (styleHeight: string) => number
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
  const stageListeners = new Map<string, Set<EventListener>>()
  let rafSeq = 0
  const rafCallbacks = new Map<number, FrameRequestCallback>()
  const requestAnimationFrameMock = vi.fn((cb: FrameRequestCallback) => {
    const id = ++rafSeq
    rafCallbacks.set(id, cb)
    return id
  })
  const cancelAnimationFrameMock = vi.fn((id: number) => {
    rafCallbacks.delete(id)
  })
  const flushAnimationFrames = (maxSteps = 1) => {
    for (let step = 0; step < maxSteps; step++) {
      const batch = [...rafCallbacks.entries()]
      rafCallbacks.clear()
      for (const [, cb] of batch) {
        cb(step * 16)
      }
    }
  }

  const fakeRoot = {
    style: { height: '' },
    offsetHeight: 140,
    getBoundingClientRect() {
      const measured = options.measureStageHeight
        ? options.measureStageHeight(this.style.height)
        : 140
      return { height: measured }
    },
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      const bucket = stageListeners.get(type) ?? new Set<EventListener>()
      bucket.add(fn)
      stageListeners.set(type, bucket)
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      stageListeners.get(type)?.delete(fn)
    }),
  }
  const dispatchStageTransitionEnd = (propertyName = 'height') => {
    const event = { target: fakeRoot, propertyName } as unknown as Event
    for (const listener of [...(stageListeners.get('transitionend') ?? [])]) {
      listener(event)
    }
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
    matchMedia: () => ({ matches: options.reducedMotion ?? true }),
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
    stageStyle: Vue.ComputedRef<{ height: string } | undefined>
    isTweening: Vue.Ref<boolean>
    svgEntering: Vue.Ref<boolean>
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
          prefersReducedMotion: () => options.reducedMotion ?? true,
          readMermaidFullscreenStyle: () => ({ '--ui-bg': '#ffffff' }),
          readMermaidThemePalette: () =>
            theme.value === 'dark'
              ? {
                  background: '#101010',
                  surface: '#181818',
                  text: '#ededed',
                  primary: '#b4c9bb',
                  border: '#333333',
                }
              : {
                  background: '#f4f7f6',
                  surface: '#ffffff',
                  text: '#1f2d2b',
                  primary: '#36776d',
                  border: '#d8e2dd',
                },
          shouldIgnoreDesktopMermaidEscape,
          requestAnimationFrame: requestAnimationFrameMock,
          cancelAnimationFrame: cancelAnimationFrameMock,
          setTimeout,
          clearTimeout,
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
    dispatchStageTransitionEnd,
    flushAnimationFrames,
    rafCallbacks,
    cancelAnimationFrameMock,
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

  it('真实挂载 BlogMermaid + AssistantMermaidCard 双向全屏互斥、避让侧栏与 Esc/焦点恢复', async () => {
    // 校验两侧非模态放大层样式均声明 --site-assistant-offset 桌面侧栏避让，确保文章放大后右侧助手仍可直接点击。
    const blogCss = readFileSync(
      new URL('../../../app/assets/css/blog-reading.css', import.meta.url),
      'utf8',
    )
    const assistantCardSource = readFileSync(
      new URL('../../../app/components/site/AssistantMermaidCard.vue', import.meta.url),
      'utf8',
    )
    expect(blogCss).toMatch(/\.blog-mermaid-modal[\s\S]*?inset-inline-end:\s*var\(--site-assistant-offset,\s*0px\)/)
    expect(assistantCardSource).toMatch(
      /\.assistant-mermaid-modal[\s\S]*?inset-inline-end:\s*var\(--site-assistant-offset,\s*0px\)/,
    )

    const FakeElement = function FakeElement() {}
    const originalElement = globalThis.Element
    // @ts-expect-error -- 无 DOM 单测环境提供轻量 Element 供两侧组件 closest 检测。
    globalThis.Element = FakeElement

    const documentCaptureListeners = new Set<EventListener>()
    const documentBubbleListeners = new Set<EventListener>()
    const windowListeners = new Set<EventListener>()
    const fakeDocument = {
      activeElement: null as unknown,
      addEventListener: vi.fn((type: string, fn: EventListener, opts?: { capture?: boolean } | boolean) => {
        if (type !== 'keydown') {
          return
        }
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
        ;(capture ? documentCaptureListeners : documentBubbleListeners).add(fn)
      }),
      removeEventListener: vi.fn((type: string, fn: EventListener, opts?: { capture?: boolean } | boolean) => {
        if (type !== 'keydown') {
          return
        }
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
        ;(capture ? documentCaptureListeners : documentBubbleListeners).delete(fn)
      }),
    }
    const fakeWindow = {
      innerWidth: 1280,
      matchMedia: () => ({ matches: true }),
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        if (type === 'keydown') {
          windowListeners.add(fn)
        }
      }),
      removeEventListener: vi.fn((type: string, fn: EventListener) => {
        if (type === 'keydown') {
          windowListeners.delete(fn)
        }
      }),
    }
    const dispatchEscape = (insideSidebar: boolean) => {
      const target = Object.assign(Object.create(FakeElement.prototype), {
        closest: (selector: string) =>
          insideSidebar && selector.includes('.assistant-panel') ? {} : null,
      })
      let stopped = false
      const eventObj = {
        key: 'Escape',
        defaultPrevented: false,
        target,
        preventDefault() {
          this.defaultPrevented = true
        },
        stopPropagation() {
          stopped = true
        },
      }
      for (const listener of [...documentCaptureListeners]) {
        listener(eventObj as unknown as Event)
      }
      if (!stopped) {
        for (const listener of [...documentBubbleListeners]) {
          listener(eventObj as unknown as Event)
        }
        for (const listener of [...windowListeners]) {
          listener(eventObj as unknown as Event)
        }
      }
      return eventObj
    }

    const blogInlineFocus = vi.fn()
    const blogFullscreenFocus = vi.fn()
    const assistantSvgBoxFocus = vi.fn()
    const assistantFullscreenFocus = vi.fn()
    const fakeElementBox = {
      style: { height: '' },
      offsetHeight: 160,
      getBoundingClientRect: () => ({ height: 160 }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }
    const fakeComputedStyle = () => ({
      getPropertyValue: (prop: string) => (prop.startsWith('--ui-') ? '#ffffff' : '#36776d'),
    })
    class ImmediateIntersectionObserver {
      callback: IntersectionObserverCallback
      constructor(cb: IntersectionObserverCallback) {
        this.callback = cb
      }
      observe() {
        this.callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
      }
      disconnect() {}
    }

    const CanvasStub = Vue.defineComponent({
      name: 'BlogMermaidCanvas',
      props: { svg: String, fullscreen: Boolean },
      setup(canvasProps) {
        return () =>
          Vue.h('div', {
            class: canvasProps.fullscreen ? 'mock-canvas-full' : 'mock-canvas-inline',
            'data-svg': canvasProps.svg,
          })
      },
    })

    const RealBlogMermaid = Vue.defineComponent({
      name: 'RealBlogMermaid',
      props: { content: { type: String, required: true } },
      setup(props) {
        return runInNewContext(
          blogMermaidSfc.script +
            '\n;({ svg, error, loading, showSource, fullscreen, fullscreenStyle, fullscreenSvg, modalTitleId, copied, copy, openFullscreen, closeFullscreen, BlogMermaidCanvas })',
          {
            ...Vue,
            defineOptions: vi.fn(),
            defineProps: () => props,
            useSiteTheme: () => ({ theme: Vue.ref('light') }),
            useId: () => 'article-1',
            useClipboard: () => ({ copy: vi.fn(), copied: Vue.ref(false) }),
            useTemplateRef: (name: string) => {
              const refs: Record<string, unknown> = {
                inlineCanvas: { focus: blogInlineFocus },
                fullscreenCanvas: { focus: blogFullscreenFocus },
                root: fakeElementBox,
              }
              return { value: refs[name] ?? fakeElementBox }
            },
            renderBlogMermaid: vi.fn().mockResolvedValue('<svg id="article-svg"><g /></svg>'),
            cloneMermaidSvg: (markup: string, prefix: string) =>
              markup.replace('<svg', `<svg data-cloned="${prefix}"`),
            claimMermaidFullscreen,
            releaseMermaidFullscreen,
            getComputedStyle: fakeComputedStyle,
            IntersectionObserver: ImmediateIntersectionObserver,
            document: fakeDocument,
            window: fakeWindow,
            HTMLElement: FakeElement,
            Element: FakeElement,
            BlogMermaidCanvas: CanvasStub,
          },
        ) as Record<string, unknown>
      },
      render: blogMermaidSfc.render,
    })

    const RealAssistantMermaidCard = Vue.defineComponent({
      name: 'RealAssistantMermaidCard',
      props: {
        code: { type: String, required: true },
        closed: { type: Boolean, required: true },
        streaming: { type: Boolean, default: false },
      },
      emits: ['layoutChange'],
      setup(props, { emit }) {
        return runInNewContext(
          cardSfc.script +
            '\n;({ phase, svg, errorMessage, showSource, retrying, stageStyle, isTweening, svgEntering, fullscreen, isMobileFullscreen, fullscreenStyle, fullscreenSvg, diagramLabel, cardTitle, diagramAriaLabel, isBusy, modalTitleId, copied, copy, toggleSourceDrawer, openFullscreen, closeFullscreen, retryRender, BlogMermaidCanvas })',
          {
            ...Vue,
            defineProps: () => props,
            withDefaults: (p: object) => p,
            defineEmits: () => emit,
            useId: () => 'assistant-1',
            useSiteTheme: () => ({ theme: Vue.ref('light') }),
            useClipboard: () => ({ copy: vi.fn(), copied: Vue.ref(false) }),
            useTemplateRef: (name: string) => {
              const refs: Record<string, unknown> = {
                fullscreenCanvas: { focus: assistantFullscreenFocus },
                svgBox: { focus: assistantSvgBoxFocus },
                modalRoot: { querySelectorAll: () => [] },
              }
              return { value: refs[name] ?? fakeElementBox }
            },
            cloneMermaidSvg: (markup: string, prefix: string) =>
              markup.replace('<svg', `<svg data-cloned="${prefix}"`),
            detectMermaidDiagramLabel,
            preloadBlogMermaid: vi.fn().mockResolvedValue({ mermaid: {}, purify: {} }),
            renderBlogMermaid: vi.fn().mockResolvedValue('<svg id="assistant-svg"><rect /></svg>'),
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
            setTimeout,
            clearTimeout,
            document: fakeDocument,
            window: fakeWindow,
            HTMLElement: FakeElement,
            Element: FakeElement,
            BlogMermaidCanvas: CanvasStub,
          },
        ) as Record<string, unknown>
      },
      render: cardSfc.render,
    })

    const { renderer, createRoot, bodyNode } = createHeadlessRenderer()
    const root = createRoot()
    const app = renderer.createApp(
      Vue.defineComponent({
        setup() {
          return () =>
            Vue.h('div', { class: 'dual-mermaid-host' }, [
              Vue.h(RealBlogMermaid, { content: 'flowchart LR\n  A --> B' }),
              Vue.h(RealAssistantMermaidCard, {
                code: 'sequenceDiagram\n  U->>S: ping',
                closed: true,
                streaming: false,
              }),
            ])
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
        setup(btnProps, { emit, slots }) {
          return () =>
            Vue.h(
              'button',
              { 'aria-label': btnProps.ariaLabel, onClick: () => emit('click') },
              slots.default?.(),
            )
        },
      }),
    )
    app.mount(root)

    try {
      await flushMicrotasks()

      const findDialogs = () =>
        findNodes(bodyNode, (node) => node.props.role === 'dialog')
      const clickButtonByAriaLabel = (label: string) => {
        const button = findNodes(
          root,
          (node) => node.tag === 'button' && node.props['aria-label'] === label,
        )[0]
        expect(button).toBeDefined()
        ;(button!.props.onClick as () => void)()
      }

      // 1. 文章图表先放大：渲染单个非模态 .blog-mermaid-modal（不阻断右侧助手），侧栏内 Esc 不误关。
      clickButtonByAriaLabel('全屏查看图表')
      await flushMicrotasks()
      expect(findDialogs()).toHaveLength(1)
      expect(findDialogs()[0]!.props.class).toBe('blog-mermaid-modal')
      expect(findDialogs()[0]!.props['aria-modal']).toBe('false')
      expect(blogFullscreenFocus).toHaveBeenCalledTimes(1)

      const sidebarEscOnArticle = dispatchEscape(true)
      expect(sidebarEscOnArticle.defaultPrevented).toBe(false)
      expect(findDialogs()).toHaveLength(1)

      // 2. 正向切换（文章图表 → 对话图表）：直接点击右侧助手卡片放大按钮互斥接管，全程仅 1 个放大层，文章不抢焦。
      blogInlineFocus.mockClear()
      clickButtonByAriaLabel('放大查看图表')
      await flushMicrotasks()
      expect(findDialogs()).toHaveLength(1)
      expect(findDialogs()[0]!.props.class).toBe('assistant-mermaid-modal')
      expect(findDialogs()[0]!.props['aria-modal']).toBe('false')
      expect(assistantFullscreenFocus).toHaveBeenCalledTimes(1)
      expect(blogInlineFocus).not.toHaveBeenCalled()

      // 对话图表放大期间，桌面侧栏内 Esc 同样不误关左侧放大层。
      const sidebarEscOnAssistant = dispatchEscape(true)
      expect(sidebarEscOnAssistant.defaultPrevented).toBe(false)
      expect(findDialogs()).toHaveLength(1)

      // 3. 反向切换（对话图表 → 文章图表）：再次点击文章放大按钮互斥接管，全程仅 1 个放大层，对话卡片不抢焦。
      assistantSvgBoxFocus.mockClear()
      clickButtonByAriaLabel('全屏查看图表')
      await flushMicrotasks()
      expect(findDialogs()).toHaveLength(1)
      expect(findDialogs()[0]!.props.class).toBe('blog-mermaid-modal')
      expect(assistantSvgBoxFocus).not.toHaveBeenCalled()

      // 4. 文章图表正常 Esc 关闭：关闭放大层并恢复文章内联画布焦点。
      const normalArticleEsc = dispatchEscape(false)
      await flushMicrotasks()
      expect(normalArticleEsc.defaultPrevented).toBe(true)
      expect(findDialogs()).toHaveLength(0)
      expect(blogInlineFocus).toHaveBeenCalledTimes(1)

      // 5. 对话图表正常 Esc 关闭：关闭放大层并恢复对话卡片焦点。
      clickButtonByAriaLabel('放大查看图表')
      await flushMicrotasks()
      expect(findDialogs()).toHaveLength(1)
      const normalAssistantEsc = dispatchEscape(false)
      await flushMicrotasks()
      expect(normalAssistantEsc.defaultPrevented).toBe(true)
      expect(findDialogs()).toHaveLength(0)
      expect(assistantSvgBoxFocus).toHaveBeenCalledTimes(1)
    } finally {
      app.unmount()
      globalThis.Element = originalElement
    }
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

  it('图表卡片分块加载失败时优雅降级为源码展示且提供「刷新页面恢复」入口，不破坏正文', async () => {
    const loadMermaidCard = vi.fn(() => Promise.reject(new Error('ChunkLoadError')))
    const { app, root, reloadRequests } = mountAnswerWithRealPipeline({
      initialText: '正文保留。\n\n```mermaid\nflowchart TD\n  A --> B\n```',
      streaming: false,
      loadMermaidCard,
    })

    await flushMicrotasks()
    expect(collectText(root)).toContain('正文保留。')
    expect(collectText(root)).toContain('flowchart TD')
    expect(collectText(root)).toContain('图表组件加载失败')

    const reloadBtn = findNodes(
      root,
      (node) => node.tag === 'button' && collectText(node).trim() === '刷新页面恢复',
    )[0]
    expect(reloadBtn).toBeDefined()
    ;(reloadBtn!.props.onClick as () => void)()
    expect(reloadRequests).toHaveBeenCalledTimes(1)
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

  it('非减弱动态效果下：同高切换正常完成 SVG 入场不卡透明；变高补间逐帧同步跟底并在结束/卸载时停止', async () => {
    // 1. 同高切换（fromHeight === toHeight === 140）
    const sameHeightRender = vi.fn().mockResolvedValue('<svg id="same-h"><rect /></svg>')
    const sameCard = mountMermaidCard({
      code: 'flowchart TD\n  A --> B',
      closed: true,
      streaming: false,
      reducedMotion: false,
      measureStageHeight: () => 140,
      renderBlogMermaid: sameHeightRender,
    })

    await flushMicrotasks()
    expect(sameCard.vm.phase.value).toBe('ready')
    expect(sameCard.vm.isTweening.value).toBe(false)
    expect(sameCard.vm.stageStyle.value).toBeUndefined()
    // 同高切换保留入场帧，下一帧执行后 svgEntering 必须变为 false（绝不卡在 opacity: 0）。
    sameCard.flushAnimationFrames(1)
    expect(sameCard.vm.svgEntering.value).toBe(false)
    sameCard.app.unmount()

    // 2. 变高补间（140 -> 200 -> 280）
    let currentMeasuredHeight = 140
    const growRender = vi.fn().mockResolvedValue('<svg id="grow-h"><rect /></svg>')
    const growCard = mountMermaidCard({
      code: 'flowchart TD\n  A --> B',
      closed: true,
      streaming: false,
      reducedMotion: false,
      measureStageHeight: (styleHeight) => (styleHeight === 'auto' ? 280 : currentMeasuredHeight),
      renderBlogMermaid: growRender,
    })

    await flushMicrotasks()
    expect(growCard.vm.phase.value).toBe('ready')
    expect(growCard.vm.isTweening.value).toBe(true)
    expect(growCard.vm.stageStyle.value).toEqual({ height: '280px' })

    // 补间中间帧高度变化触发连续 layoutChange 通知，SVG 同步完成入场。
    growCard.layoutChanges.mockClear()
    currentMeasuredHeight = 200
    growCard.flushAnimationFrames(1)
    expect(growCard.vm.svgEntering.value).toBe(false)
    expect(growCard.layoutChanges).toHaveBeenCalledTimes(1)

    currentMeasuredHeight = 280
    growCard.flushAnimationFrames(1)
    expect(growCard.layoutChanges).toHaveBeenCalledTimes(2)

    // transitionend 触发后释放固定高度并停止跟随循环。
    growCard.dispatchStageTransitionEnd('height')
    expect(growCard.vm.isTweening.value).toBe(false)
    expect(growCard.vm.stageStyle.value).toBeUndefined()
    expect(growCard.rafCallbacks.size).toBe(0)
    growCard.app.unmount()

    // 3. 补间进行中组件卸载时立即取消跟随动画帧，避免泄漏。
    const unmountCard = mountMermaidCard({
      code: 'flowchart TD\n  A --> B',
      closed: true,
      streaming: false,
      reducedMotion: false,
      measureStageHeight: (styleHeight) => (styleHeight === 'auto' ? 280 : 140),
      renderBlogMermaid: vi.fn().mockResolvedValue('<svg id="unmount-h"><rect /></svg>'),
    })
    await flushMicrotasks()
    expect(unmountCard.vm.isTweening.value).toBe(true)
    expect(unmountCard.rafCallbacks.size).toBeGreaterThan(0)
    unmountCard.app.unmount()
    expect(unmountCard.rafCallbacks.size).toBe(0)
    expect(unmountCard.cancelAnimationFrameMock).toHaveBeenCalled()
  })

  it('卡片从已闭合回到未闭合流式态时作废在途旧渲染，迟到结果不覆盖当前预览', async () => {
    let resolveFirst!: (svg: string) => void
    let resolveSecond!: (svg: string) => void
    const renderBlogMermaid = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveSecond = resolve
          }),
      )

    const { app, code, closed, vm } = mountMermaidCard({
      code: 'flowchart TD\n  A --> B',
      closed: true,
      streaming: true,
      renderBlogMermaid,
    })

    await flushMicrotasks()
    expect(vm.phase.value).toBe('rendering')

    // 下一批流式内容令围栏重新变为未闭合，作废在途旧任务。
    code.value = 'flowchart TD\n  A --> B\n  B --> C'
    closed.value = false
    await flushMicrotasks()
    expect(vm.phase.value).toBe('streaming')

    // 旧渲染迟到返回时被 revision 拦截，不能覆写流式预览态。
    resolveFirst('<svg id="stale-svg" />')
    await flushMicrotasks()
    expect(vm.phase.value).toBe('streaming')
    expect(vm.svg.value).toBe('')

    // 真正闭合后渲染新源码并输出新图。
    closed.value = true
    await flushMicrotasks()
    resolveSecond('<svg id="fresh-svg" />')
    await flushMicrotasks()
    expect(vm.phase.value).toBe('ready')
    expect(vm.svg.value).toContain('fresh-svg')
    app.unmount()
  })

  it('首次渲染与重试期间切换主题时作废旧配色任务，最终展示新主题 SVG', async () => {
    // 1. 首次冷加载渲染期间从 light 切至 dark
    const resolvers: Array<(svg: string) => void> = []
    const renderInitial = vi.fn(
      (_source: string, palette: { background: string }) =>
        new Promise<string>((resolve) => {
          resolvers.push((tag) => resolve(`<svg data-bg="${palette.background}" id="${tag}" />`))
        }),
    )
    const firstCard = mountMermaidCard({
      code: 'flowchart LR\n  A --> B',
      closed: true,
      streaming: true,
      renderBlogMermaid: renderInitial,
    })

    await flushMicrotasks()
    expect(renderInitial).toHaveBeenCalledTimes(1)
    expect(firstCard.vm.phase.value).toBe('rendering')

    // 首次渲染尚未结束时切换深色主题，应立即按深色配色重排渲染。
    firstCard.theme.value = 'dark'
    await flushMicrotasks()
    expect(renderInitial).toHaveBeenCalledTimes(2)

    // 即使旧 light 任务后返回或先返回，最终结果仍必须为 dark 配色。
    resolvers[0]!('light-stale')
    await flushMicrotasks()
    expect(firstCard.vm.svg.value).toBe('')

    resolvers[1]!('dark-fresh')
    await flushMicrotasks()
    expect(firstCard.vm.phase.value).toBe('ready')
    expect(firstCard.vm.svg.value).toContain('data-bg="#101010"')

    // 流式结束时复用已匹配当前主题的深色 SVG，不回退不重绘。
    firstCard.streaming.value = false
    await flushMicrotasks()
    expect(renderInitial).toHaveBeenCalledTimes(2)
    firstCard.app.unmount()

    // 2. 失败后点击重试渲染期间切换主题
    let resolveRetryLight!: (svg: string) => void
    let resolveRetryDark!: (svg: string) => void
    const renderRetry = vi
      .fn()
      .mockRejectedValueOnce(new Error('Failed to fetch dynamically imported module'))
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveRetryLight = resolve
          }),
      )
      .mockImplementationOnce(
        (_source: string, palette: { background: string }) =>
          new Promise<string>((resolve) => {
            resolveRetryDark = (tag) =>
              resolve(`<svg data-bg="${palette.background}" id="${tag}" />`)
          }),
      )

    const retryCard = mountMermaidCard({
      code: 'flowchart LR\n  A --> B',
      closed: true,
      streaming: false,
      renderBlogMermaid: renderRetry,
    })
    await flushMicrotasks()
    expect(retryCard.vm.phase.value).toBe('failed')

    retryCard.vm.retryRender()
    await flushMicrotasks()
    retryCard.theme.value = 'dark'
    await flushMicrotasks()
    expect(renderRetry).toHaveBeenCalledTimes(3)
    expect(renderRetry.mock.calls[2]?.[3]).toEqual({ bypassCache: true })

    resolveRetryLight('<svg data-bg="#f4f7f6" id="stale-retry" />')
    await flushMicrotasks()
    expect(retryCard.vm.svg.value).toBe('')

    resolveRetryDark('dark-retry')
    await flushMicrotasks()
    expect(retryCard.vm.phase.value).toBe('ready')
    expect(retryCard.vm.svg.value).toContain('data-bg="#101010"')
    retryCard.app.unmount()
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
