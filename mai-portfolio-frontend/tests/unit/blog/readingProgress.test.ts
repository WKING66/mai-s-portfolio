import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { computed, nextTick, reactive, ref, shallowRef, triggerRef, watch } from 'vue'
import { parse } from 'vue/compiler-sfc'
import { describe, expect, it, vi } from 'vitest'
import {
  computeReadingProgress,
  estimateReadingMinutes,
  shouldUseJsReadingProgress,
} from '../../../app/utils/blog/readingProgress'

const slugPage = parse(
  readFileSync(new URL('../../../app/pages/blog/[slug].vue', import.meta.url), 'utf8'),
).descriptor
const slugPageScript = transpileModule(
  slugPage
    .scriptSetup!.content.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\n/gm, '')
    .replaceAll('import.meta.server', 'false')
    .replaceAll('import.meta.client', 'true'),
  { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } },
).outputText

async function mountSlugProgress({
  supportsScrollTimeline,
  prefersReducedMotion,
}: {
  supportsScrollTimeline: boolean
  prefersReducedMotion: boolean
}) {
  const addWindowListener = vi.fn()
  const removeWindowListener = vi.fn()
  let mountedCb: (() => void) | undefined
  let unmountCb: (() => void) | undefined
  const route = reactive({ params: { slug: 'demo' } })
  const data = shallowRef({
    data: { slug: 'demo', contentId: 'c1', content: '正文', status: 'PUBLISHED' },
  })
  const error = ref<Error | null>(null)
  const motionListeners = new Set<() => void>()
  const motionQuery = {
    matches: prefersReducedMotion,
    addEventListener: (_type: string, cb: () => void) => motionListeners.add(cb),
    removeEventListener: (_type: string, cb: () => void) => motionListeners.delete(cb),
  }

  await runInNewContext('(async () => { ' + slugPageScript + ' })()', {
    ref,
    computed,
    watch,
    nextTick,
    triggerRef,
    useTemplateRef: () => ({ value: null }),
    onMounted: (cb: () => void) => {
      mountedCb = cb
    },
    onBeforeUnmount: (cb: () => void) => {
      unmountCb = cb
    },
    onScopeDispose: vi.fn(),
    useRoute: () => route,
    usePublicBlogArticle: async () => ({ data, error, status: ref('success'), refresh: vi.fn() }),
    useSiteProfile: async () => ({ data: shallowRef(null), error: ref(null), refresh: vi.fn() }),
    toPublicBlogVisibilityError: () => null,
    reportBlogView: vi.fn(async () => null),
    useFeedback: () => ({ success: vi.fn(), error: vi.fn() }),
    useBlogApi: vi.fn(),
    useReadErrorFeedback: vi.fn(),
    usePortfolioSeo: vi.fn(() => ({ siteOrigin: '' })),
    useHead: vi.fn(),
    createBlogArticleStructuredData: vi.fn(() => null),
    extractPlainTextExcerpt: vi.fn(() => ''),
    getBlogArticleCanonicalPath: vi.fn((value: string) => '/blog/' + value),
    computeReadingProgress,
    estimateReadingMinutes,
    shouldUseJsReadingProgress,
    CSS: { supports: () => supportsScrollTimeline },
    window: {
      scrollY: 0,
      innerHeight: 800,
      matchMedia: () => motionQuery,
      addEventListener: addWindowListener,
      removeEventListener: removeWindowListener,
    },
    document: { documentElement: { scrollHeight: 2000 } },
    requestAnimationFrame: vi.fn(() => 1),
    cancelAnimationFrame: vi.fn(),
  })

  mountedCb?.()
  return {
    addWindowListener,
    removeWindowListener,
    unmount: () => unmountCb?.(),
  }
}

describe('阅读进度与阅读时长计算', () => {
  it('将滚动进度归一化并钳制在 0 至 1', () => {
    expect(computeReadingProgress(0, 2000, 800)).toBe(0)
    expect(computeReadingProgress(600, 2000, 800)).toBe(0.5)
    expect(computeReadingProgress(1200, 2000, 800)).toBe(1)
    expect(computeReadingProgress(-50, 2000, 800)).toBe(0)
    expect(computeReadingProgress(1800, 2000, 800)).toBe(1)
  })

  it('页面高度未超出视口或参数异常时稳定返回 0', () => {
    expect(computeReadingProgress(0, 600, 800)).toBe(0)
    expect(computeReadingProgress(100, 800, 800)).toBe(0)
    expect(computeReadingProgress(Number.NaN, 2000, 800)).toBe(0)
  })

  it('按中英文字数估算阅读时长并至少返回 1 分钟', () => {
    expect(estimateReadingMinutes('')).toBe(1)
    expect(estimateReadingMinutes('短文测试')).toBe(1)
    expect(estimateReadingMinutes('字'.repeat(1200))).toBe(3)
    expect(estimateReadingMinutes('word '.repeat(600))).toBe(3)
  })

  it('支持原生 scroll-timeline 且非减少动态效果时跳过 JS 滚动监听，不支持时按需挂载并清理', async () => {
    expect(shouldUseJsReadingProgress(true, false)).toBe(false)
    expect(shouldUseJsReadingProgress(true, true)).toBe(true)
    expect(shouldUseJsReadingProgress(false, false)).toBe(true)

    const nativeEnv = await mountSlugProgress({
      supportsScrollTimeline: true,
      prefersReducedMotion: false,
    })
    expect(nativeEnv.addWindowListener).not.toHaveBeenCalled()
    nativeEnv.unmount()

    const fallbackEnv = await mountSlugProgress({
      supportsScrollTimeline: false,
      prefersReducedMotion: false,
    })
    expect(fallbackEnv.addWindowListener).toHaveBeenCalledWith('scroll', expect.any(Function), {
      passive: true,
    })
    fallbackEnv.unmount()
    expect(fallbackEnv.removeWindowListener).toHaveBeenCalledWith('scroll', expect.any(Function))
  })
})
