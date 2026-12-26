import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import * as Vue from 'vue'
import { compileTemplate, parse } from 'vue/compiler-sfc'
import { describe, expect, it, vi } from 'vitest'
import { createCitationTitleMap, hasVisibleBody } from '../../../app/utils/site/assistantCitations'
import * as assistantHistoryModule from '../../../app/utils/site/assistantHistory'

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
  const remove = (node: HeadlessNode) => {
    if (!node.parent) {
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
    parentNode: (node) => node.parent,
    nextSibling: (node) => {
      if (!node.parent) {
        return null
      }
      const index = node.parent.children.indexOf(node)
      return index >= 0 ? (node.parent.children[index + 1] ?? null) : null
    },
  })
  return { renderer, createRoot: () => createNode('element', 'root') }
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

const assistantDescriptor = parse(
  readFileSync(new URL('../../../app/components/site/HomeAssistant.vue', import.meta.url), 'utf8'),
).descriptor

// 仅把四个异步子组件的动态 import 指向测试注入函数，
// 其余 defineAsyncComponent、loader、onError、降级与恢复逻辑均运行真实生产源码。
const assistantScript = transpileModule(
  assistantDescriptor
    .scriptSetup!.content.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\r?\n?/gm, '')
    .replace("import('./AssistantTurnAnswer.vue')", '__loadAnswerModule()')
    .replace("import('./AssistantHistoryMenu.vue')", '__loadHistoryMenuModule()')
    .replace("import('./AssistantReplyProgress.vue')", '__loadProgressModule()')
    .replace("import('./AssistantTurnQuestion.vue')", '__loadQuestionModule()'),
  { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } },
).outputText

const headBlockMatch = assistantDescriptor.template!.content.match(
  /<header class="assistant-head">[\s\S]*?<\/div>\s*<div class="assistant-head-actions">/,
)
if (!headBlockMatch) {
  throw new Error('未能从 HomeAssistant.vue 提取头部历史菜单与降级模板片段。')
}
const { code: compiledHeadCode, errors: headErrors } = compileTemplate({
  source: headBlockMatch[0].replace(/<div class="assistant-head-actions">$/, '</header>'),
  filename: 'HomeAssistant.vue',
  id: 'assistant-async-history-real',
  compilerOptions: { mode: 'function' },
})
if (headErrors.length) {
  throw new Error('HomeAssistant.vue 头部模板编译失败: ' + headErrors.join('; '))
}
const renderHeadBlock = new Function('Vue', compiledHeadCode)(Vue) as Vue.RenderFunction

const turnBlockMatch = assistantDescriptor.template!.content.match(
  /<AssistantTurnQuestion[\s\S]*?<AssistantTurnAnswer/,
)
if (!turnBlockMatch) {
  throw new Error('未能从 HomeAssistant.vue 提取提问与进度降级模板片段。')
}
const { code: compiledTurnCode, errors: turnErrors } = compileTemplate({
  source: `<div>${turnBlockMatch[0].replace(/<AssistantTurnAnswer$/, '</div>')}</div>`,
  filename: 'HomeAssistant.vue',
  id: 'assistant-async-turn-real',
  compilerOptions: { mode: 'function' },
})
if (turnErrors.length) {
  throw new Error('HomeAssistant.vue 提问/进度模板编译失败: ' + turnErrors.join('; '))
}
const renderTurnMetaBlock = new Function('Vue', compiledTurnCode)(Vue) as Vue.RenderFunction

const answerBlockMatch = assistantDescriptor.template!.content.match(
  /<AssistantTurnAnswer[\s\S]*?<\/div>\s*<\/div>/,
)
if (!answerBlockMatch) {
  throw new Error('未能从 HomeAssistant.vue 提取异步回答与回退模板片段。')
}
const { code: compiledBlockCode, errors: templateErrors } = compileTemplate({
  source: `<div>${answerBlockMatch[0]}</div>`,
  filename: 'HomeAssistant.vue',
  id: 'assistant-async-answer-real',
  compilerOptions: { mode: 'function' },
})
if (templateErrors.length) {
  throw new Error('HomeAssistant.vue 模板编译失败: ' + templateErrors.join('; '))
}
const renderAnswerBlock = new Function('Vue', compiledBlockCode)(Vue) as Vue.RenderFunction

function mountAssistantAnswer(options: {
  loadAnswerModule: () => Promise<unknown>
  loadHistoryMenuModule?: () => Promise<unknown>
  loadProgressModule?: () => Promise<unknown>
  loadQuestionModule?: () => Promise<unknown>
  turnText: string
  followInitial?: boolean
}) {
  const reload = vi.fn()
  const logElement = {
    scrollTop: 0,
    scrollHeight: 960,
    clientHeight: 400,
    scrollTo: vi.fn(),
    focus: vi.fn(),
  }
  const FakeElement = function FakeElement() {}

  const vm = runInNewContext(
    assistantScript +
      '\n;({ AssistantTurnAnswer, answerRendererFailed, reloadAnswerRenderer, onAnswerMounted, onAnswerLayoutChange, onSourceNavigate, follow, drawerOpen, citationTitles, progress, close })',
    {
      ...Vue,
      __loadAnswerModule: options.loadAnswerModule,
      __loadHistoryMenuModule:
        options.loadHistoryMenuModule ?? (() => Promise.resolve({ default: () => null })),
      __loadProgressModule:
        options.loadProgressModule ?? (() => Promise.resolve({ default: () => null })),
      __loadQuestionModule:
        options.loadQuestionModule ?? (() => Promise.resolve({ default: () => null })),
      defineProps: () => ({ name: '阿霾' }),
      withDefaults: (props: object, defaults: object) => ({ ...defaults, ...props }),
      useState: () => Vue.ref(false),
      useNuxtApp: () => ({ payload: {}, static: {} }),
      useFeedback: () => ({ error: vi.fn(), info: vi.fn(), success: vi.fn() }),
      useTemplateRef: (name: string) => ({
        value:
          name === 'log'
            ? logElement
            : { open: true, showModal: vi.fn(), close: vi.fn(), focus: vi.fn() },
      }),
      onMounted: vi.fn(),
      onBeforeUnmount: vi.fn(),
      requestAnimationFrame: vi.fn(),
      cancelAnimationFrame: vi.fn(),
      matchMedia: () => ({ matches: false }),
      window: {
        innerWidth: 1280,
        innerHeight: 800,
        location: { reload },
        getSelection: () => null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      document: {
        activeElement: null,
        body: { style: { overflow: '' } },
        documentElement: { clientWidth: 1280, clientHeight: 800 },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      HTMLElement: FakeElement,
      Element: FakeElement,
      Node: FakeElement,
      useAssistantCitations: () => ({ titles: Vue.ref({}), ensureTitles: vi.fn() }),
      useSiteAssistant: () => ({
        enabled: Vue.ref(true),
        welcomePlayed: Vue.ref(true),
        turns: Vue.ref([]),
        generating: Vue.ref(false),
        progress: Vue.ref(undefined),
        finishedProgress: new WeakMap(),
        restoring: Vue.ref(false),
        latest: Vue.ref(undefined),
        error: Vue.ref(''),
        canStop: Vue.ref(false),
        canCancelWait: Vue.ref(false),
        clearing: Vue.ref(false),
        canClearContent: Vue.ref(false),
        histories: Vue.ref([]),
        nextCursor: Vue.ref(null),
        conversationId: Vue.ref('conv-1'),
        loggedIn: Vue.ref(false),
        accountKey: Vue.ref('anon'),
        bootstrap: vi.fn().mockResolvedValue(undefined),
        loadStatus: vi.fn().mockResolvedValue(undefined),
        closeHistory: vi.fn(),
        loadOlderTurns: vi.fn(),
        conversationTitle: Vue.ref(undefined),
        olderCursor: Vue.ref(null),
        loadingOlder: Vue.ref(false),
        sendWhenReady: vi.fn(),
        stop: vi.fn(),
        clearContent: vi.fn(),
        newConversation: vi.fn(),
        open: vi.fn(),
        loadHistory: vi.fn(),
        registerDrawerHost: () => () => undefined,
      }),
      isOfflineFallbackCode: () => false,
      ASSISTANT_NETWORK_ERROR_MESSAGE: '网络错误',
      ASSISTANT_TIMEOUT_ERROR_MESSAGE: '请求超时',
      isActiveTurnStatus: () => false,
      BLOG_PUBLIC_CACHE_PREFIX: 'blog:public:',
      createCitationTitleMap,
      hasVisibleBody,
      ...assistantHistoryModule,
      ASSISTANT_QUESTION_LIMIT: 300,
      ASSISTANT_QUOTE_LIMIT: 200,
      prepareAssistantQuote: vi.fn(),
      computeSelectionToolsPosition: vi.fn(),
      DEFAULT_SELECTION_TOOLS_SIZE: { width: 220, height: 38 },
      isEligibleSelectionRange: () => false,
      resolveSelectionSource: () => undefined,
      resolveSelectionViewport: () => ({ width: 1280, height: 800 }),
    },
  ) as {
    AssistantTurnAnswer: Vue.Component
    answerRendererFailed: Vue.Ref<boolean>
    reloadAnswerRenderer: () => void
    onAnswerMounted: () => void
    onAnswerLayoutChange: () => void
    onSourceNavigate: () => void
    follow: Vue.Ref<boolean>
    drawerOpen: Vue.Ref<boolean>
    citationTitles: Vue.Ref<Record<string, string>>
    progress: Vue.Ref<unknown>
    close: () => void
  }

  vm.follow.value = options.followInitial ?? true
  vm.drawerOpen.value = true

  const { renderer, createRoot } = createHeadlessRenderer()
  const root = createRoot()
  const app = renderer.createApp(
    Vue.defineComponent({
      components: { AssistantTurnAnswer: vm.AssistantTurnAnswer },
      setup() {
        return {
          drawerOpen: vm.drawerOpen,
          answerRendererFailed: vm.answerRendererFailed,
          turn: { requestId: 'r1', text: options.turnText, sources: [], status: 'completed' },
          citationTitles: vm.citationTitles,
          progress: vm.progress,
          isActiveTurnStatus: () => false,
          hasVisibleBody,
          onAnswerMounted: vm.onAnswerMounted,
          onAnswerLayoutChange: vm.onAnswerLayoutChange,
          onSourceNavigate: vm.onSourceNavigate,
          close: vm.close,
          reloadAnswerRenderer: vm.reloadAnswerRenderer,
        }
      },
      render: renderAnswerBlock,
    }),
  )
  app.mount(root)
  return { app, root, vm, logElement, reload }
}

async function flushAsyncMount() {
  await Promise.resolve()
  await Vue.nextTick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await Vue.nextTick()
}

describe('HomeAssistant 异步回答真实 loader、纯文本回退与按钮刷新回归', () => {
  it('正常异步分支：真实 loader resolve 后渲染富文本回答，并经 @vue:mounted 触发自动跟随滚底', async () => {
    let resolveChunk!: (mod: { [Symbol.toStringTag]: 'Module'; default: Vue.Component }) => void
    const loadAnswerModule = vi.fn(
      () =>
        new Promise<{ [Symbol.toStringTag]: 'Module'; default: Vue.Component }>((resolve) => {
          resolveChunk = resolve
        }),
    )

    const { app, root, vm, logElement } = mountAssistantAnswer({
      loadAnswerModule,
      turnText: '富文本异步回答内容',
      followInitial: true,
    })

    // 抽屉打开后立即触发真实生产 loader，尚未 resolve 前未滚底也未进入失败态。
    expect(loadAnswerModule).toHaveBeenCalledTimes(1)
    expect(vm.answerRendererFailed.value).toBe(false)
    expect(logElement.scrollTo).not.toHaveBeenCalled()

    // 异步分包 resolve 后，真实 defineAsyncComponent 挂载子组件并通过模板 @vue:mounted 触发滚底。
    resolveChunk({
      [Symbol.toStringTag]: 'Module',
      default: Vue.defineComponent({
        name: 'LoadedAssistantTurnAnswer',
        props: { text: { type: String, default: '' } },
        setup(props) {
          return () => Vue.h('div', { class: 'assistant-rich-loaded' }, props.text)
        },
      }),
    })
    await flushAsyncMount()

    expect(vm.answerRendererFailed.value).toBe(false)
    expect(findNodes(root, (node) => node.props.class === 'assistant-rich-loaded')).toHaveLength(1)
    expect(collectText(root)).toContain('富文本异步回答内容')
    expect(logElement.scrollTo).toHaveBeenCalledWith({ top: logElement.scrollHeight })
    app.unmount()
  })

  it('取消跟随分支：followInitial 为 false 时异步回答挂载完成不调用 scrollTo', async () => {
    let resolveChunk!: (mod: { [Symbol.toStringTag]: 'Module'; default: Vue.Component }) => void
    const loadAnswerModule = vi.fn(
      () =>
        new Promise<{ [Symbol.toStringTag]: 'Module'; default: Vue.Component }>((resolve) => {
          resolveChunk = resolve
        }),
    )

    const { app, root, vm, logElement } = mountAssistantAnswer({
      loadAnswerModule,
      turnText: '用户已上滑查看历史时的回答',
      followInitial: false,
    })

    resolveChunk({
      [Symbol.toStringTag]: 'Module',
      default: Vue.defineComponent({
        name: 'LoadedAssistantTurnAnswerNoFollow',
        props: { text: { type: String, default: '' } },
        setup(props) {
          return () => Vue.h('div', { class: 'assistant-rich-loaded' }, props.text)
        },
      }),
    })
    await flushAsyncMount()

    expect(vm.answerRendererFailed.value).toBe(false)
    expect(findNodes(root, (node) => node.props.class === 'assistant-rich-loaded')).toHaveLength(1)
    expect(logElement.scrollTo).not.toHaveBeenCalled()
    app.unmount()
  })

  it('失败分支：真实 loader reject 驱动模板切入纯文本安全回退，点击「刷新页面恢复」按钮触发页面重载', async () => {
    const loadAnswerModule = vi.fn(() => Promise.reject(new Error('ChunkLoadError')))
    const payload = '纯文本回答 <script>alert(1)</script>'

    const { app, root, vm, reload } = mountAssistantAnswer({
      loadAnswerModule,
      turnText: payload,
    })

    await flushAsyncMount()

    // 由真实 defineAsyncComponent onError 自动切换失败态，而非手工注值。
    expect(loadAnswerModule).toHaveBeenCalledTimes(1)
    expect(vm.answerRendererFailed.value).toBe(true)

    // 回答正文以文本节点渲染，不产生任何 <script> 元素节点。
    const plainNodes = findNodes(root, (node) => node.props.class === 'assistant-answer-plain')
    expect(plainNodes).toHaveLength(1)
    expect(collectText(plainNodes[0]!)).toBe(payload)
    expect(findNodes(root, (node) => node.tag === 'script')).toHaveLength(0)

    // 真实触发模板中「刷新页面恢复」按钮的点击事件。
    const reloadButton = findNodes(
      root,
      (node) => node.tag === 'button' && collectText(node).trim() === '刷新页面恢复',
    )[0]
    expect(reloadButton).toBeDefined()
    expect(typeof reloadButton!.props.onClick).toBe('function')
    ;(reloadButton!.props.onClick as () => void)()
    expect(reload).toHaveBeenCalledTimes(1)

    app.unmount()
  })

  it('父组件真实链路：layout-change 仅在 follow 为 true 时跟底，reload-renderer 触发整页刷新恢复', async () => {
    let emitLayoutChange!: () => void
    let emitReloadRenderer!: () => void
    const loadAnswerModule = vi.fn().mockResolvedValue({
      [Symbol.toStringTag]: 'Module',
      default: Vue.defineComponent({
        name: 'InteractiveAnswerStub',
        emits: ['layoutChange', 'reloadRenderer'],
        setup(_props, { emit }) {
          emitLayoutChange = () => emit('layoutChange')
          emitReloadRenderer = () => emit('reloadRenderer')
          return () => Vue.h('div', { class: 'assistant-rich-loaded' }, '含 Mermaid 回答')
        },
      }),
    })

    const { app, vm, logElement, reload } = mountAssistantAnswer({
      loadAnswerModule,
      turnText: '含 Mermaid 回答',
      followInitial: true,
    })
    await flushAsyncMount()
    logElement.scrollTo.mockClear()

    // 贴底态下图表高度变化持续跟底。
    logElement.scrollHeight = 1240
    emitLayoutChange()
    expect(logElement.scrollTo).toHaveBeenCalledTimes(1)
    expect(logElement.scrollTo).toHaveBeenLastCalledWith({ top: 1240 })

    // 用户上翻脱离底部（follow = false）后，高度变化不再强拉滚底。
    vm.follow.value = false
    logElement.scrollHeight = 1480
    emitLayoutChange()
    expect(logElement.scrollTo).toHaveBeenCalledTimes(1)

    // 卡片分块失败触发 reload-renderer 时复用宿主整页刷新恢复路径。
    emitReloadRenderer()
    expect(reload).toHaveBeenCalledTimes(1)

    app.unmount()
  })
})

function createAssistantVm(options: {
  loggedIn?: boolean
  loadHistoryMenuModule?: () => Promise<unknown>
  loadProgressModule?: () => Promise<unknown>
  loadQuestionModule?: () => Promise<unknown>
  activeProgress?: {
    requestId: string
    current: { kind: string; label: string } | null
    stages: Array<{ kind: string; label: string }>
    outputStarted: boolean
  }
  finishedProgress?: WeakMap<object, Array<{ kind: string; label: string }>>
}) {
  const reload = vi.fn()
  const FakeElement = function FakeElement() {}
  const loggedIn = Vue.ref(options.loggedIn ?? true)
  const progress = Vue.ref(options.activeProgress)
  const finishedProgress = options.finishedProgress ?? new WeakMap()
  const historyMenuRef = Vue.ref<{ close?: () => void } | null>(null)

  const vm = runInNewContext(
    assistantScript +
      '\n;({ AssistantHistoryMenu, AssistantReplyProgress, AssistantTurnQuestion, historyMenuFailed, progressRendererFailed, questionRendererFailed, drawerOpen, drawerActivated, loggedIn, open, close, reloadAnswerRenderer, turnProgressFallbackLabel, assistantDisplayName, histories, conversationId, currentConversationTitle, nextCursor, submitLocked, onHistoryMenuOpen, onSelectConversation, onLoadMoreHistory, startConversation, progress, finishedProgress })',
    {
      ...Vue,
      __loadAnswerModule: () => Promise.resolve({ default: () => null }),
      __loadHistoryMenuModule:
        options.loadHistoryMenuModule ?? (() => Promise.resolve({ default: () => null })),
      __loadProgressModule:
        options.loadProgressModule ?? (() => Promise.resolve({ default: () => null })),
      __loadQuestionModule:
        options.loadQuestionModule ?? (() => Promise.resolve({ default: () => null })),
      defineProps: () => ({ name: '阿霾' }),
      withDefaults: (props: object, defaults: object) => ({ ...defaults, ...props }),
      useState: () => Vue.ref(false),
      useNuxtApp: () => ({ payload: {}, static: {} }),
      useFeedback: () => ({ error: vi.fn(), info: vi.fn(), success: vi.fn() }),
      useTemplateRef: (name: string) =>
        name === 'historyMenu' ? historyMenuRef : Vue.ref({ focus: vi.fn() }),
      onMounted: vi.fn(),
      onBeforeUnmount: vi.fn(),
      requestAnimationFrame: vi.fn(),
      cancelAnimationFrame: vi.fn(),
      matchMedia: () => ({ matches: false }),
      window: {
        innerWidth: 1280,
        innerHeight: 800,
        location: { reload },
        getSelection: () => null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      document: {
        activeElement: null,
        body: { style: { overflow: '' } },
        documentElement: {
          clientWidth: 1280,
          clientHeight: 800,
          style: { setProperty: vi.fn(), removeProperty: vi.fn() },
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      HTMLElement: FakeElement,
      Element: FakeElement,
      Node: FakeElement,
      useAssistantCitations: () => ({ titles: Vue.ref({}), ensureTitles: vi.fn() }),
      useSiteAssistant: () => ({
        enabled: Vue.ref(true),
        welcomePlayed: Vue.ref(true),
        turns: Vue.ref([]),
        generating: Vue.ref(false),
        progress,
        finishedProgress,
        restoring: Vue.ref(false),
        latest: Vue.ref(undefined),
        error: Vue.ref(''),
        canStop: Vue.ref(false),
        canCancelWait: Vue.ref(false),
        clearing: Vue.ref(false),
        canClearContent: Vue.ref(false),
        histories: Vue.ref([]),
        nextCursor: Vue.ref(null),
        conversationId: Vue.ref('conv-1'),
        loggedIn,
        accountKey: Vue.ref('user:1'),
        bootstrap: vi.fn().mockResolvedValue(undefined),
        loadStatus: vi.fn().mockResolvedValue(undefined),
        closeHistory: vi.fn(),
        loadOlderTurns: vi.fn(),
        conversationTitle: Vue.ref(undefined),
        olderCursor: Vue.ref(null),
        loadingOlder: Vue.ref(false),
        sendWhenReady: vi.fn(),
        stop: vi.fn(),
        clearContent: vi.fn(),
        newConversation: vi.fn(),
        open: vi.fn(),
        loadHistory: vi.fn(),
        registerDrawerHost: () => () => undefined,
      }),
      isOfflineFallbackCode: () => false,
      ASSISTANT_NETWORK_ERROR_MESSAGE: '网络错误',
      ASSISTANT_TIMEOUT_ERROR_MESSAGE: '请求超时',
      isActiveTurnStatus: (status: string) => status === 'running' || status === 'accepted',
      BLOG_PUBLIC_CACHE_PREFIX: 'blog:public:',
      createCitationTitleMap,
      hasVisibleBody,
      ...assistantHistoryModule,
      ASSISTANT_QUESTION_LIMIT: 300,
      ASSISTANT_QUOTE_LIMIT: 200,
      prepareAssistantQuote: vi.fn(),
      computeSelectionToolsPosition: vi.fn(),
      DEFAULT_SELECTION_TOOLS_SIZE: { width: 220, height: 38 },
      isEligibleSelectionRange: () => false,
      resolveSelectionSource: () => undefined,
      resolveSelectionViewport: () => ({ width: 1280, height: 800 }),
    },
  ) as Record<string, unknown>

  return { vm, reload, historyMenuRef }
}

describe('HomeAssistant 历史菜单、提问与进度异步分包降级及抽屉重开状态保留', () => {
  it('三个异步分包加载失败时不静默缺失：提问保留安全纯文本、历史与进度展示降级提示与刷新恢复入口', async () => {
    const loadHistoryMenuModule = vi.fn(() => Promise.reject(new Error('ChunkLoadError')))
    const loadQuestionModule = vi.fn(() => Promise.reject(new Error('ChunkLoadError')))
    const loadProgressModule = vi.fn(() => Promise.reject(new Error('ChunkLoadError')))

    const { vm, reload } = createAssistantVm({
      loggedIn: true,
      loadHistoryMenuModule,
      loadQuestionModule,
      loadProgressModule,
      activeProgress: {
        requestId: 'r-active',
        current: { kind: 'tool', label: '正在检索站内文章' },
        stages: [{ kind: 'tool', label: '正在检索站内文章' }],
        outputStarted: false,
      },
    })

    const { renderer, createRoot } = createHeadlessRenderer()
    const headRoot = createRoot()
    const headApp = renderer.createApp(
      Vue.defineComponent({
        components: {
          AssistantHistoryMenu: vm.AssistantHistoryMenu as Vue.Component,
          UIcon: Vue.defineComponent({ render: () => Vue.h('span') }),
        },
        setup() {
          return vm
        },
        render: renderHeadBlock,
      }),
    )
    headApp.mount(headRoot)

    // 首次打开前不触发历史菜单分包加载。
    expect(loadHistoryMenuModule).not.toHaveBeenCalled()

    // 打开抽屉触发历史菜单加载并命中失败降级，提供刷新恢复入口，且关闭抽屉不抛异常。
    ;(vm.open as () => void)()
    await flushAsyncMount()
    expect(loadHistoryMenuModule).toHaveBeenCalledTimes(1)
    expect((vm.historyMenuFailed as Vue.Ref<boolean>).value).toBe(true)
    const headFallback = findNodes(
      headRoot,
      (node) => node.props.class === 'assistant-head-fallback',
    )
    expect(headFallback).toHaveLength(1)
    expect(collectText(headFallback[0]!)).toContain('历史菜单加载失败')
    const headReloadBtn = findNodes(headFallback[0]!, (node) => node.tag === 'button')[0]
    ;(headReloadBtn!.props.onClick as () => void)()
    expect(reload).toHaveBeenCalledTimes(1)
    expect(() => (vm.close as () => void)()).not.toThrow()
    headApp.unmount()

    // 提问与进度分包失败时，提问以安全纯文本保留，活跃轮次显示进度文案与刷新恢复入口。
    const turnRoot = createRoot()
    const unsafeQuestion = '如何排查 <script>alert(1)</script> 问题？'
    const activeTurn = {
      requestId: 'r-active',
      question: unsafeQuestion,
      text: '',
      sources: [],
      status: 'running',
    }
    const turnApp = renderer.createApp(
      Vue.defineComponent({
        components: {
          AssistantTurnQuestion: vm.AssistantTurnQuestion as Vue.Component,
          AssistantReplyProgress: vm.AssistantReplyProgress as Vue.Component,
        },
        setup() {
          return { ...vm, turn: activeTurn }
        },
        render: renderTurnMetaBlock,
      }),
    )
    turnApp.mount(turnRoot)
    await flushAsyncMount()

    expect(loadQuestionModule).toHaveBeenCalledTimes(1)
    expect(loadProgressModule).toHaveBeenCalledTimes(1)
    expect((vm.questionRendererFailed as Vue.Ref<boolean>).value).toBe(true)
    expect((vm.progressRendererFailed as Vue.Ref<boolean>).value).toBe(true)

    const questionFallback = findNodes(
      turnRoot,
      (node) => node.props.class === 'assistant-question-fallback',
    )
    expect(questionFallback).toHaveLength(1)
    expect(collectText(questionFallback[0]!)).toContain(unsafeQuestion)
    expect(findNodes(turnRoot, (node) => node.tag === 'script')).toHaveLength(0)

    const progressFallback = findNodes(
      turnRoot,
      (node) =>
        typeof node.props.class === 'string' &&
        node.props.class.includes('assistant-progress-fallback'),
    )
    expect(progressFallback).toHaveLength(1)
    expect(collectText(progressFallback[0]!)).toContain('正在检索站内文章')
    const progressReloadBtn = findNodes(progressFallback[0]!, (node) => node.tag === 'button')[0]
    ;(progressReloadBtn!.props.onClick as () => void)()
    expect(reload).toHaveBeenCalledTimes(2)

    // 无进度记录的已完成历史轮次不重复刷出多余进度错误条。
    const completedTurn = {
      requestId: 'r-old',
      question: '旧问',
      text: '旧答',
      status: 'completed',
    }
    expect(
      (vm.turnProgressFallbackLabel as (t: unknown) => string | null)(completedTurn),
    ).toBeNull()
    turnApp.unmount()
  })

  it('历史菜单在首次打开前不挂载，首次打开后关闭并重开抽屉时保留筛选与展开状态', async () => {
    let mounts = 0
    let unmounts = 0
    const menuClose = vi.fn()
    let searchState!: Vue.Ref<string>
    let showAllState!: Vue.Ref<boolean>

    const StatefulHistoryMenu = Vue.defineComponent({
      name: 'StatefulHistoryMenuStub',
      setup(_props, { expose }) {
        searchState = Vue.ref('')
        showAllState = Vue.ref(false)
        mounts++
        Vue.onUnmounted(() => {
          unmounts++
        })
        expose({ close: menuClose })
        return () =>
          Vue.h(
            'div',
            { class: 'stateful-history-menu' },
            `${searchState.value}|${String(showAllState.value)}`,
          )
      },
    })

    const loadHistoryMenuModule = vi.fn().mockResolvedValue({
      [Symbol.toStringTag]: 'Module',
      default: StatefulHistoryMenu,
    })

    const { vm, historyMenuRef } = createAssistantVm({
      loggedIn: true,
      loadHistoryMenuModule,
    })

    const { renderer, createRoot } = createHeadlessRenderer()
    const root = createRoot()
    const app = renderer.createApp(
      Vue.defineComponent({
        components: {
          AssistantHistoryMenu: vm.AssistantHistoryMenu as Vue.Component,
          UIcon: Vue.defineComponent({ render: () => Vue.h('span') }),
        },
        setup() {
          return { ...vm, historyMenu: historyMenuRef }
        },
        render: renderHeadBlock,
      }),
    )
    app.mount(root)

    // 首次打开前不加载、不挂载历史菜单。
    expect(loadHistoryMenuModule).not.toHaveBeenCalled()
    expect(mounts).toBe(0)

    // 首次打开抽屉后加载并挂载历史菜单。
    ;(vm.open as () => void)()
    await flushAsyncMount()
    expect(loadHistoryMenuModule).toHaveBeenCalledTimes(1)
    expect(mounts).toBe(1)
    expect(unmounts).toBe(0)

    // 模拟用户输入搜索词并展开更早会话，随后关闭抽屉再重新打开。
    searchState.value = 'nuxt'
    showAllState.value = true
    await Vue.nextTick()

    ;(vm.close as () => void)()
    await Vue.nextTick()
    expect(unmounts).toBe(0)
    expect(menuClose).toHaveBeenCalledTimes(1)

    ;(vm.open as () => void)()
    await Vue.nextTick()
    expect(loadHistoryMenuModule).toHaveBeenCalledTimes(1)
    expect(mounts).toBe(1)
    expect(unmounts).toBe(0)
    expect(searchState.value).toBe('nuxt')
    expect(showAllState.value).toBe(true)
    expect(collectText(root)).toContain('nuxt|true')

    app.unmount()
  })
})
