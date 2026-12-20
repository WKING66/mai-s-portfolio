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

// 仅把动态 import('./AssistantTurnAnswer.vue') 指向测试注入的异步加载函数，
// 其余 defineAsyncComponent、loader、onError、onAnswerMounted 与 reloadAnswerRenderer 均运行真实生产源码。
const assistantScript = transpileModule(
  assistantDescriptor
    .scriptSetup!.content.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\n/gm, '')
    .replace("import('./AssistantTurnAnswer.vue')", '__loadAnswerModule()'),
  { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } },
).outputText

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
      defineProps: () => ({ name: '阿霾' }),
      withDefaults: (props: object, defaults: object) => ({ ...defaults, ...props }),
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
