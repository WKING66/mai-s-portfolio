import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import contract from '../../../../resources/contracts/markdown-math.json'
import type { ApiResponse } from '../../../app/api/types'
import {
  getPublicBlogCachedData,
  publicBlogCacheKey,
  toPublicBlogVisibilityError,
  usePublicBlogArticle,
  type PublicBlog,
} from '../../../app/api/blogs'
import { hasUnresolvedPublicResource } from '../../../app/utils/blog/publicResourceGuard'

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

function sampleBlogResponse(content = '正文内容'): ApiResponse<PublicBlog> {
  return {
    code: 'OK',
    message: '',
    details: [],
    data: {
      id: 11,
      slug: 'withdrawn-article',
      title: '即将下架的文章',
      summary: '摘要',
      status: 'PUBLISHED',
      contentId: 201,
      stage: 'PUBLISHED',
      viewCount: 0,
      publishedAt: '2026-12-01T10:00:00Z',
      updatedAt: '2026-12-01T10:00:00Z',
      tags: [],
      content,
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
    expect(() => transform({ ...published, data: { ...published.data, stage: 'DRAFT' } })).toThrow(
      expect.objectContaining({ statusCode: 404 }),
    )
  })

  it('允许技术文章在正文、代码块、行内代码与公式中讨论 resource:// 与 asset:// 字面量', () => {
    usePublicBlogArticle('document-pipeline-notes')
    const transform = mocks.useFetch.mock.calls[0]![1].transform
    const technicalArticle = sampleBlogResponse(
      [
        '本文介绍文档资源管线中的 resource:// 与 asset:// 协议设计。',
        '',
        '行内示例：`![封面](resource://hero)` 与 `[附件](asset://7)`。',
        '',
        '```markdown',
        '![示意图](resource://hero)',
        '[下载](asset://7)',
        '```',
        '',
        '~~~txt',
        'resource://tilde-block',
        '~~~',
        '',
        '    ![缩进代码块](asset://42)',
        '',
        '行内公式 $[fake](resource://math)$ 与块公式：',
        '',
        '$$',
        '![fake](resource://math-block)',
        '$$',
      ].join('\n'),
    )
    expect(transform(technicalArticle)).toEqual(technicalArticle)
  })

  it.each([
    ['未解析图片 resource://', '![封面](resource://hero)'],
    ['未解析图片 asset://', '![封面](asset://7)'],
    ['未解析链接 resource://', '[附件](resource://doc-1)'],
    ['未解析链接 asset://', '[附件](asset://7)'],
    ['自动链接 resource://', '<resource://hero>'],
    ['自动链接 asset://', '<asset://7>'],
    ['引用式链接定义', '[附件][ref]\n\n[ref]: resource://doc-1'],
    ['嵌套在链接里的未解析图片', '[![封面](resource://hero)](https://example.com)'],
    ['表格单元格内的未解析链接', '| 项 |\n|---|\n| [附件](asset://7) |'],
    ['引用块内的未解析图片', '> ![封面](resource://hero)'],
    ['列表项内的未解析链接', '- [附件](asset://7)'],
  ])('拦截真正泄漏的内部资源目标：%s', (_label, markdown) => {
    usePublicBlogArticle('leaked-article')
    const transform = mocks.useFetch.mock.calls[0]![1].transform
    expect(() => transform(sampleBlogResponse(markdown))).toThrow(
      expect.objectContaining({ statusCode: 404 }),
    )
  })

  it('与前后端数学与资源交换契约对齐，公式与代码隔离边界一致', () => {
    for (const item of contract.cases) {
      // reference-in-math 含顶层未清理引用定义，后端公开投影会拒绝任何残留 LinkReferenceDefinition。
      const expectedBlocked = item.targets.length > 0 || item.id === 'reference-in-math'
      expect(hasUnresolvedPublicResource(item.source), item.id).toBe(expectedBlocked)
    }
  })

  it('首次 SSR 水合复用携带稳定媒体地址的公开 payload', () => {
    const slug = 'withdrawn-article'
    const cacheKey = publicBlogCacheKey(slug)
    const freshPayload = sampleBlogResponse('![图](/api/v1/media/public/9/' + 'a'.repeat(32) + ')')
    expect(freshPayload.data).not.toHaveProperty('resources')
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
    const stalePayload = sampleBlogResponse()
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
