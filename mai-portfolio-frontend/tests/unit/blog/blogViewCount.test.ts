import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { computed, createSSRApp, nextTick, reactive, ref, shallowRef, triggerRef, watch } from 'vue'
import { compileTemplate, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validArticle, validProfile } from '../../../app/utils/site/publicPageSsr'
import { reportBlogView } from '../../../app/api/blogs'
import { DEFAULT_API_TIMEOUT_MS } from '../../../app/api/request'

vi.mock('#app', () => ({}))

afterEach(() => vi.unstubAllGlobals())

function readComponent(path: string) {
  return parse(readFileSync(new URL('../../../app/' + path, import.meta.url), 'utf8')).descriptor
}

const page = readComponent('pages/blog/[slug].vue')
const pageScript = transpileModule(
  page
    .scriptSetup!.content.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\n/gm, '')
    .replaceAll('import.meta.server', '!isClient')
    .replaceAll('import.meta.client', 'isClient'),
  { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } },
).outputText

async function openArticle({ slug = 'a', isClient = true, initialError = false } = {}) {
  const route = reactive({ params: { slug } })
  const article = (slug: string) => ({ data: { slug, viewCount: 0 } })
  const data = shallowRef(article(slug))
  const error = ref<Error | null>(initialError ? new Error('unavailable') : null)
  const refresh = vi.fn(async () => {
    data.value = article(route.params.slug)
    error.value = null
  })
  const report = vi.fn<(slug: string) => Promise<number | null>>().mockResolvedValue(null)
  const feedback = { success: vi.fn(), error: vi.fn() }
  const state: { viewCount: { value: number } } = await runInNewContext(
    '(async () => { ' + pageScript + '; return { viewCount }; })()',
    {
      isClient,
      validArticle,
      validProfile,
      markPublicPage: vi.fn(),
      ref,
      computed,
      watch,
      nextTick,
      triggerRef,
      useTemplateRef: () => ({ value: null }),
      onMounted: vi.fn(),
      onBeforeUnmount: vi.fn(),
      onScopeDispose: vi.fn(),
      requestAnimationFrame: vi.fn(),
      cancelAnimationFrame: vi.fn(),
      computeReadingProgress: vi.fn(() => 0),
      estimateReadingMinutes: vi.fn(() => 1),
      shouldUseJsReadingProgress: vi.fn(() => false),
      useRoute: () => route,
      usePublicBlogArticle: async () => ({
        data,
        error,
        status: computed(() => (error.value ? 'error' : 'success')),
        refresh,
      }),
      useSiteProfile: async () => ({ data: shallowRef(null), error: ref(null), refresh: vi.fn() }),
      toPublicBlogVisibilityError: () => null,
      reportBlogView: report,
      useFeedback: () => feedback,
      useBlogApi: vi.fn(),
      useReadErrorFeedback: vi.fn(),
      usePortfolioSeo: vi.fn(() => ({ siteOrigin: '' })),
      useHead: vi.fn(),
      createBlogArticleStructuredData: vi.fn(() => null),
      extractPlainTextExcerpt: vi.fn(() => ''),
      getBlogArticleCanonicalPath: vi.fn((value: string) => '/blog/' + value),
    },
  )
  return { route, data, error, refresh, report, feedback, state }
}

describe('博客浏览量', () => {
  it('以同源 POST 请求一次，返回计数或空值', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ code: 'OK', data: 4 })
      .mockResolvedValueOnce({ code: 'OK', data: null })
    vi.stubGlobal('$fetch', fetch)

    await expect(reportBlogView('文章/示例')).resolves.toBe(4)
    await expect(reportBlogView('文章/示例')).resolves.toBeNull()
    expect(fetch.mock.calls).toEqual(
      Array.from({ length: 2 }, () => [
        '/api/v1/blogs/by-slug/%E6%96%87%E7%AB%A0%2F%E7%A4%BA%E4%BE%8B/views',
        { method: 'POST', credentials: 'same-origin', retry: 0, timeout: DEFAULT_API_TIMEOUT_MS },
      ]),
    )
  })

  it('仅在客户端对已经成功读取的当前文章上报，续签不重复上报', async () => {
    const ssr = await openArticle({ isClient: false })
    expect(ssr.report).not.toHaveBeenCalled()

    const { refresh, report, state } = await openArticle({ initialError: true })
    expect(report).not.toHaveBeenCalled()
    report.mockResolvedValue(3)
    await refresh()
    await nextTick()
    await vi.waitFor(() => expect(state.viewCount.value).toBe(3))
    await refresh()
    await nextTick()
    expect(report.mock.calls).toEqual([['a']])
  })

  it('切换文章时等待匹配的正文，忽略旧请求并允许回访重新上报', async () => {
    const { route, refresh, data, report, state } = await openArticle({ initialError: true })
    let resolveOld: (count: number) => void = () => {}
    report.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve
        }),
    )
    await refresh()
    expect(report.mock.calls).toEqual([['a']])

    route.params.slug = 'b'
    await nextTick()
    expect(report.mock.calls).toEqual([['a']])
    report.mockResolvedValueOnce(5)
    await refresh()
    await vi.waitFor(() => expect(state.viewCount.value).toBe(5))
    resolveOld(99)
    await nextTick()
    expect(data.value.data).toEqual({ slug: 'b', viewCount: 5 })

    route.params.slug = 'a'
    await refresh()
    expect(report.mock.calls).toEqual([['a'], ['b'], ['a']])
  })

  it('上报失败静默保留详情计数，下一次刷新不会重试', async () => {
    const { refresh, report, feedback, state } = await openArticle({ initialError: true })
    report.mockRejectedValueOnce(new Error('network down'))
    await refresh()
    await nextTick()
    await refresh()
    expect(state.viewCount.value).toBe(0)
    expect(report).toHaveBeenCalledOnce()
    expect(feedback.error).not.toHaveBeenCalled()
  })

  it('详情只在有计数时显示浏览数，并保留零值', async () => {
    const intro = readComponent('components/blog/BlogArticleIntro.vue')
    const { code, errors } = compileTemplate({
      source: intro.template!.content,
      filename: 'BlogArticleIntro.vue',
      id: 'blog-view-count',
      compilerOptions: { mode: 'function' },
    })
    expect(errors).toEqual([])
    const Vue = await import('vue')
    const render = new Function('Vue', code)(Vue)
    const html = (viewCount?: number | null) =>
      renderToString(
        createSSRApp({
          setup: () => ({
            titleId: 'blog',
            title: '文章',
            authorName: null,
            authorInitial: '',
            readingMinutes: null,
            viewCount,
            shareable: false,
            summary: null,
            publishedAt: null,
            updatedAt: null,
          }),
          render,
        })
          .component('UButton', { render: () => null })
          .component('NuxtLink', { render: () => null }),
      )
    await expect(html(0)).resolves.toContain('0 次浏览')
    await expect(html(null)).resolves.not.toContain('次浏览')
    await expect(html()).resolves.not.toContain('article-intro-footer')
  })
})
