import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { parse } from 'vue/compiler-sfc'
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

describe('HomeAssistant 异步回答分包回退与挂载跟随', () => {
  it('分包加载失败进入纯文本回退状态，点击重试可重建异步组件并恢复；挂载完成且抽屉跟随开启时补滚到底部', async () => {
    let lastAsyncOptions:
      | {
          loader: () => Promise<unknown>
          onError?: (error: Error, retry: () => void, fail: () => void) => void
        }
      | undefined
    const defineAsyncComponentMock = vi.fn((options) => {
      lastAsyncOptions = options
      return { __asyncStub: true, id: defineAsyncComponentMock.mock.calls.length }
    })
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
        '\n;({ answerRendererFailed, answerRendererRetryCount, retryAnswerRenderer, onAnswerMounted, follow, drawerOpen })',
      {
        computed,
        ref,
        shallowRef,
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
      answerRendererFailed: { value: boolean }
      answerRendererRetryCount: { value: number }
      retryAnswerRenderer: () => void
      onAnswerMounted: () => void
      follow: { value: boolean }
      drawerOpen: { value: boolean }
    }

    // 1. 模拟异步分包加载失败：进入可读纯文本回退。
    const fail = vi.fn()
    lastAsyncOptions?.onError?.(new Error('ChunkLoadError'), vi.fn(), fail)
    expect(fail).toHaveBeenCalledOnce()
    expect(vm.answerRendererFailed.value).toBe(true)

    // 2. 点击重试加载：复位失败态、递增 key 并重新创建异步组件定义。
    vm.retryAnswerRenderer()
    expect(vm.answerRendererFailed.value).toBe(false)
    expect(vm.answerRendererRetryCount.value).toBe(1)
    expect(defineAsyncComponentMock).toHaveBeenCalledTimes(2)

    // 3. 异步回答挂载后，若抽屉开启且处于跟随模式则补滚到底部。
    vm.follow.value = true
    vm.drawerOpen.value = true
    vm.onAnswerMounted()
    await nextTick()
    expect(logElement.scrollTo).toHaveBeenCalledWith({ top: logElement.scrollHeight })

    // 4. 取消跟随时不再强行拉回底部。
    logElement.scrollTo.mockClear()
    vm.follow.value = false
    vm.onAnswerMounted()
    await nextTick()
    expect(logElement.scrollTo).not.toHaveBeenCalled()
  })
})
