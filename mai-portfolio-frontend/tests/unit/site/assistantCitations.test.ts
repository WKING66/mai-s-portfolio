import { describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import {
  useAssistantCitations,
  type AssistantCitationResolverDeps,
} from '../../../app/composables/useAssistantCitations'
import {
  buildCitationHref,
  formatCitationFallbackTitle,
  formatCitationIndex,
  normalizeCitationSources,
  parseAnswerCitationSegments,
  resolveCitationItems,
} from '../../../app/utils/site/assistantCitations'

describe('来源引用组装与脚注解析', () => {
  it('规范化 sources 时去重保序并兜底旧记录缺省值', () => {
    expect(normalizeCitationSources(undefined)).toEqual([])
    expect(normalizeCitationSources(null)).toEqual([])
    expect(normalizeCitationSources('not-an-array')).toEqual([])
    expect(
      normalizeCitationSources([
        ' mai-portfolio-architecture ',
        '',
        '   ',
        123,
        'hybrid-search-tuning-notes',
        'mai-portfolio-architecture',
      ]),
    ).toEqual(['mai-portfolio-architecture', 'hybrid-search-tuning-notes'])
  })

  it('按 slug 组装站内博客路由、两位序号与降级标题', () => {
    expect(buildCitationHref('mai-portfolio-architecture')).toBe('/blog/mai-portfolio-architecture')
    expect(buildCitationHref('notes/v1 调优')).toBe('/blog/notes%2Fv1%20%E8%B0%83%E4%BC%98')
    expect(formatCitationIndex(1)).toBe('01')
    expect(formatCitationIndex(12)).toBe('12')
    expect(formatCitationFallbackTitle('distributed-lock-archive')).toBe('distributed-lock-archive')
    expect(formatCitationFallbackTitle('  ')).toBe('站内文章')
  })

  it('仅高亮匹配 1..sources.length 的正文脚注，越界或无来源保持纯文本', () => {
    const sources = ['arch-guide', 'rag-notes']

    expect(parseAnswerCitationSegments('没有来源时的 [1] 说明。', [])).toEqual([
      { kind: 'text', text: '没有来源时的 [1] 说明。' },
    ])

    expect(
      parseAnswerCitationSegments(
        '架构设计见 [1]，检索调优见 [2][1]。无效编号 [0]、[01]、[3]、[abc] 保持原样。',
        sources,
      ),
    ).toEqual([
      { kind: 'text', text: '架构设计见 ' },
      { kind: 'citation', index: 1, slug: 'arch-guide', label: '[1]' },
      { kind: 'text', text: '，检索调优见 ' },
      { kind: 'citation', index: 2, slug: 'rag-notes', label: '[2]' },
      { kind: 'citation', index: 1, slug: 'arch-guide', label: '[1]' },
      { kind: 'text', text: '。无效编号 [0]、[01]、[3]、[abc] 保持原样。' },
    ])
  })

  it('结合标题缓存生成有序来源项，缺失标题时平滑降级', () => {
    expect(
      resolveCitationItems(['arch-guide', 'revoked-old-post'], {
        'arch-guide': '从零构建个人作品集全栈架构',
      }),
    ).toEqual([
      {
        index: 1,
        displayIndex: '01',
        slug: 'arch-guide',
        href: '/blog/arch-guide',
        title: '从零构建个人作品集全栈架构',
        typeLabel: '博客',
      },
      {
        index: 2,
        displayIndex: '02',
        slug: 'revoked-old-post',
        href: '/blog/revoked-old-post',
        title: 'revoked-old-post',
        typeLabel: '博客',
      },
    ])
  })
})

describe('来源标题缓存与撤回降级', () => {
  function createDeps(
    overrides: Partial<AssistantCitationResolverDeps> = {},
  ): AssistantCitationResolverDeps {
    return {
      fetchPublicPage: vi.fn().mockResolvedValue({ items: [], total: 0 }),
      fetchPublicArticle: vi.fn().mockResolvedValue({ status: 'unavailable' }),
      ...overrides,
    }
  }

  it('命中初始缓存时不额外请求网络', async () => {
    const deps = createDeps()
    const scope = effectScope()
    const resolver = scope.run(() => useAssistantCitations({ 'arch-guide': '全栈架构笔记' }, deps))!

    await resolver.ensureTitles(['arch-guide'])
    expect(deps.fetchPublicPage).not.toHaveBeenCalled()
    expect(deps.fetchPublicArticle).not.toHaveBeenCalled()
    expect(resolver.titles.value['arch-guide']).toBe('全栈架构笔记')
    scope.stop()
  })

  it('首次未命中时用公开列表批量预热，仅对列表外 slug 补查并缓存 404/403', async () => {
    const fetchPublicPage = vi.fn().mockResolvedValue({
      items: [
        { slug: 'arch-guide', title: '从零构建个人作品集全栈架构' },
        { slug: 'rag-notes', title: '混合检索与召回调优笔记' },
      ],
      total: 2,
    })
    const fetchPublicArticle = vi
      .fn<AssistantCitationResolverDeps['fetchPublicArticle']>()
      .mockImplementation(async (slug) => {
        if (slug === 'older-published') {
          return { status: 'ok', title: '早期公开文章' }
        }
        return { status: 'unavailable' }
      })
    const scope = effectScope()
    const resolver = scope.run(() =>
      useAssistantCitations({}, { fetchPublicPage, fetchPublicArticle }),
    )!

    const historySources = ['arch-guide', 'older-published', 'revoked-article']
    await resolver.ensureTitles(historySources)

    expect(fetchPublicPage).toHaveBeenCalledTimes(1)
    expect(fetchPublicArticle).toHaveBeenCalledTimes(2)
    expect(resolver.titles.value).toEqual({
      'arch-guide': '从零构建个人作品集全栈架构',
      'rag-notes': '混合检索与召回调优笔记',
      'older-published': '早期公开文章',
    })
    // 历史 sources 数组保持原样不被清理；已判定 404/403 的 slug 不重复请求。
    expect(historySources).toEqual(['arch-guide', 'older-published', 'revoked-article'])
    await resolver.ensureTitles(['revoked-article'])
    expect(fetchPublicArticle).toHaveBeenCalledTimes(2)
    scope.stop()
  })

  it('临时网络错误不会永久屏蔽后续重试，且卸载后中止在途请求', async () => {
    let observedSignal: AbortSignal | undefined
    const fetchPublicPage = vi
      .fn<AssistantCitationResolverDeps['fetchPublicPage']>()
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(async (signal) => {
        observedSignal = signal
        return {
          items: [{ slug: 'recovered-post', title: '恢复后的标题' }],
          total: 1,
        }
      })
    const fetchPublicArticle = vi
      .fn<AssistantCitationResolverDeps['fetchPublicArticle']>()
      .mockResolvedValueOnce({ status: 'error' })
    const scope = effectScope()
    const resolver = scope.run(() =>
      useAssistantCitations({}, { fetchPublicPage, fetchPublicArticle }),
    )!

    await resolver.ensureTitles(['recovered-post'])
    expect(resolver.titles.value['recovered-post']).toBeUndefined()

    await resolver.ensureTitles(['recovered-post'])
    expect(resolver.titles.value['recovered-post']).toBe('恢复后的标题')
    expect(observedSignal?.aborted).toBe(false)

    scope.stop()
    expect(observedSignal?.aborted).toBe(true)
  })
})
