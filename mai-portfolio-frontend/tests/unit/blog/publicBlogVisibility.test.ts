import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import type { ApiResponse } from '../../../app/api/types'
import {
  getPublicBlogCachedData,
  publicBlogCacheKey,
  toPublicBlogVisibilityError,
  usePublicBlogArticle,
  type Blog,
} from '../../../app/api/blogs'

const mocks = vi.hoisted(() => ({
  useFetch: vi.fn(),
  clearNuxtData: vi.fn(),
}))

vi.mock('#app', () => ({
  useFetch: mocks.useFetch,
  createError: (options: { statusCode: number }) => Object.assign(new Error(), options),
  clearNuxtData: mocks.clearNuxtData,
  useNuxtApp: () => ({
    runWithContext: (fn: () => unknown) => fn(),
    payload: { data: {} },
    static: { data: {} },
  }),
}))

function sampleBlogResponse(resources: Blog['resources'] = []): ApiResponse<Blog> {
  return {
    code: 'OK',
    message: '',
    details: [],
    data: {
      id: 11,
      documentId: 101,
      slug: 'withdrawn-article',
      title: '即将下架的文章',
      summary: '摘要',
      status: 'PUBLISHED',
      revision: 3,
      contentId: 201,
      stage: 'PUBLISHED',
      hasDraft: false,
      hasPublished: true,
      viewCount: 0,
      publishedAt: '2026-12-01T10:00:00Z',
      updatedAt: '2026-12-01T10:00:00Z',
      resourcesReady: true,
      tags: [],
      content: '正文内容',
      previewIssue: null,
      resources,
      allowDownload: false,
    },
  }
}

beforeEach(() => {
  mocks.useFetch.mockReset()
  mocks.clearNuxtData.mockReset()
})

describe('公开博客文章缓存与下架复核', () => {
  it('rejects a draft projection before Nuxt can serialize the response', () => {
    usePublicBlogArticle('withdrawn-article')
    const transform = mocks.useFetch.mock.calls[0]![1].transform
    const published = sampleBlogResponse()
    expect(transform(published)).toEqual(published)
    expect(() =>
      transform({ ...published, data: { ...published.data, stage: 'DRAFT' } }),
    ).toThrow(expect.objectContaining({ statusCode: 404 }))
  })

  it('首次 SSR 水合复用携带稳定媒体地址的公开 payload', () => {
    const slug = 'withdrawn-article'
    const cacheKey = publicBlogCacheKey(slug)
    const freshPayload = sampleBlogResponse([
      {
        key: 'img-1',
        type: 'IMAGE',
        status: 'READY',
        assetId: 9,
        resourceUrl: '/api/v1/media/public/9/' + 'a'.repeat(32),
        originalUri: null,
      },
    ])
    expect(
      getPublicBlogCachedData(cacheKey, {
        isHydrating: true,
        payload: { data: { [cacheKey]: freshPayload } },
      }),
    ).toEqual(freshPayload)
  })

  it('读文章回首页后文章下架，再点击历史来源链接时跳过旧缓存并按 404/403 报错', async () => {
    const slug = ref('withdrawn-article')
    const cacheKey = publicBlogCacheKey(slug.value)
    const stalePayload = sampleBlogResponse([])
    const payloadStore: Record<string, unknown> = { [cacheKey]: stalePayload }

    mocks.useFetch.mockImplementation((urlFactory: () => string, options) => {
      const resolvedKey = options.key()
      const cached = options.getCachedData(
        resolvedKey,
        {
          isHydrating: false,
          payload: { data: payloadStore },
        },
        { cause: 'initial' },
      )
      // 客户端再次进入文章页时不得命中旧缓存，必须发请求向公开接口确认可见性。
      expect(cached).toBeUndefined()
      expect(
        options.getCachedData(
          resolvedKey,
          {
            isHydrating: true,
            payload: { data: payloadStore },
          },
          { cause: 'refresh:manual' },
        ),
      ).toBeUndefined()
      expect(options.credentials).toBe('omit')
      expect(options.cache).toBe('no-store')
      expect(urlFactory()).toBe('/api/v1/blogs/by-slug/withdrawn-article')
      return Promise.resolve({
        data: ref(undefined),
        error: ref({ statusCode: 404 }),
        refresh: vi.fn(),
      })
    })

    const result = await usePublicBlogArticle(slug)
    expect(result.data.value).toBeUndefined()
    expect(toPublicBlogVisibilityError(result.error.value)).toEqual({
      statusCode: 404,
      statusMessage: '文章不存在或未公开',
      fatal: true,
    })
    expect(toPublicBlogVisibilityError({ statusCode: 403 })).toEqual({
      statusCode: 403,
      statusMessage: '你没有访问此文章的权限',
      fatal: true,
    })
    expect(toPublicBlogVisibilityError({ statusCode: 500 })).toBeNull()
  })
})
