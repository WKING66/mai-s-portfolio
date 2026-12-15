import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { computed, createSSRApp, defineComponent, h, nextTick, ref, watch } from 'vue'
import { compileTemplate, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import { describe, expect, it, vi } from 'vitest'
import { createCitationTitleMap, hasVisibleBody } from '../../../app/utils/site/assistantCitations'

const assistantDescriptor = parse(
  readFileSync(new URL('../../../app/components/site/HomeAssistant.vue', import.meta.url), 'utf8'),
).descriptor
const assistantScript = transpileModule(
  assistantDescriptor.scriptSetup!.content.replace(
    /^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\n/gm,
    '',
  ),
  { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } },
).outputText

describe('HomeAssistant 异步回答分包回退、刷新恢复与挂载跟随', () => {
  it('异步加载成功渲染富文本，失败降级纯文本插值并经刷新页面恢复；挂载完成且跟随开启时补滚到底部', async () => {
    let lastAsyncOptions:
      | {
          loader: () => Promise<unknown>
          onError?: (error: Error, retry: () => void, fail: () => void) => void
        }
      | undefined
    const defineAsyncComponentMock = vi.fn((options) => {
      lastAsyncOptions = options
      return defineComponent({
        name: 'AssistantTurnAnswer',
        props: { text: { type: String, default: '' } },
        setup(props) {
          return () => h('div', { class: 'rich-answer-rendered' }, props.text)
        },
      })
    })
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
        '\n;({ AssistantTurnAnswer, answerRendererFailed, reloadAnswerRenderer, onAnswerMounted, follow, drawerOpen })',
      {
        computed,
        ref,
        watch,
        nextTick,
        defineAsyncComponent: defineAsyncComponentMock,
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
        useAssistantCitations: () => ({ titles: ref({}), ensureTitles: vi.fn() }),
        useSiteAssistant: () => ({
          enabled: ref(true),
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
          clearing: ref(false),
          canClearContent: ref(false),
          histories: ref([]),
          nextCursor: ref(null),
          conversationId: ref('conv-1'),
          loggedIn: ref(false),
          accountKey: ref('anon'),
          bootstrap: vi.fn().mockResolvedValue(undefined),
          send: vi.fn(),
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
      AssistantTurnAnswer: ReturnType<typeof defineComponent>
      answerRendererFailed: { value: boolean }
      reloadAnswerRenderer: () => void
      onAnswerMounted: () => void
      follow: { value: boolean }
      drawerOpen: { value: boolean }
    }

    // 1. 验证真实模板在正常加载与失败降级两种状态下的渲染结果。
    const answerBlockMatch = assistantDescriptor.template!.content.match(
      /<AssistantTurnAnswer[\s\S]*?<\/div>\s*<\/div>/,
    )
    expect(answerBlockMatch).not.toBeNull()
    const { code, errors } = compileTemplate({
      source: `<div>${answerBlockMatch![0]}</div>`,
      filename: 'HomeAssistant.vue',
      id: 'assistant-async-fallback',
      compilerOptions: { mode: 'function' },
    })
    expect(errors).toEqual([])
    const Vue = await import('vue')
    const renderBlock = new Function('Vue', code)(Vue)
    const renderAnswer = (failed: boolean, text: string) =>
      renderToString(
        createSSRApp({
          components: { AssistantTurnAnswer: vm.AssistantTurnAnswer },
          setup: () => ({
            drawerOpen: true,
            answerRendererFailed: failed,
            turn: { requestId: 'r1', text, sources: [], status: 'completed' },
            citationTitles: {},
            progress: undefined,
            isActiveTurnStatus: () => false,
            hasVisibleBody,
            onAnswerMounted: vm.onAnswerMounted,
            close: () => {},
            reloadAnswerRenderer: vm.reloadAnswerRenderer,
          }),
          render: renderBlock,
        }),
      )

    const richHtml = await renderAnswer(false, '**加粗回答**')
    expect(richHtml).toContain('rich-answer-rendered')
    expect(richHtml).toContain('**加粗回答**')

    // 2. 模拟异步分包加载失败：进入纯文本可读回退，文本插值自动转义 HTML 并展示整页刷新入口。
    const fail = vi.fn()
    lastAsyncOptions?.onError?.(new Error('ChunkLoadError'), vi.fn(), fail)
    expect(fail).toHaveBeenCalledOnce()
    expect(vm.answerRendererFailed.value).toBe(true)

    const fallbackHtml = await renderAnswer(true, '纯文本回答 <script>alert(1)</script>')
    expect(fallbackHtml).toContain('assistant-answer-plain')
    expect(fallbackHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(fallbackHtml).toContain('刷新页面恢复')

    // 3. 点击恢复按钮：触发整页重载以重新拉取最新清单与分包。
    vm.reloadAnswerRenderer()
    expect(reload).toHaveBeenCalledOnce()

    // 4. 异步回答挂载后，若抽屉开启且处于跟随模式则补滚到底部；取消跟随时不再强行拉回。
    vm.follow.value = true
    vm.drawerOpen.value = true
    vm.onAnswerMounted()
    await nextTick()
    expect(logElement.scrollTo).toHaveBeenCalledWith({ top: logElement.scrollHeight })

    logElement.scrollTo.mockClear()
    vm.follow.value = false
    vm.onAnswerMounted()
    await nextTick()
    expect(logElement.scrollTo).not.toHaveBeenCalled()
  })
})
