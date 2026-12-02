import { describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import {
  useAssistantCitations,
  type AssistantCitationResolverDeps,
} from '../../../app/composables/useAssistantCitations'
import {
  buildCitationHref,
  createCitationTitleMap,
  filterReferencedCitations,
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

  it('合法 slug 为 constructor、toString 等原型属性名时不触发 TypeError', () => {
    const protoSlugs = ['constructor', 'toString', 'valueOf', '__proto__']
    expect(resolveCitationItems(protoSlugs, {})).toEqual([
      {
        index: 1,
        displayIndex: '01',
        slug: 'constructor',
        href: '/blog/constructor',
        title: 'constructor',
        typeLabel: '博客',
      },
      {
        index: 2,
        displayIndex: '02',
        slug: 'toString',
        href: '/blog/toString',
        title: 'toString',
        typeLabel: '博客',
      },
      {
        index: 3,
        displayIndex: '03',
        slug: 'valueOf',
        href: '/blog/valueOf',
        title: 'valueOf',
        typeLabel: '博客',
      },
      {
        index: 4,
        displayIndex: '04',
        slug: '__proto__',
        href: '/blog/__proto__',
        title: '__proto__',
        typeLabel: '博客',
      },
    ])

    const map = createCitationTitleMap({ constructor: 'Java 构造器笔记' })
    expect(resolveCitationItems(['constructor', 'toString'], map)).toEqual([
      {
        index: 1,
        displayIndex: '01',
        slug: 'constructor',
        href: '/blog/constructor',
        title: 'Java 构造器笔记',
        typeLabel: '博客',
      },
      {
        index: 2,
        displayIndex: '02',
        slug: 'toString',
        href: '/blog/toString',
        title: 'toString',
        typeLabel: '博客',
      },
    ])
  })

  it('流式输出期间隐藏底部来源，完成后仅展示正文中实际被引用的来源并保持原始序号', () => {
    const sources = ['unused-candidate', 'arch-guide', 'rag-notes']
    const titles = {
      'unused-candidate': '未被引用的候选文章',
      'arch-guide': '全栈架构设计',
      'rag-notes': '混合检索调优',
    }
    const citations = resolveCitationItems(sources, titles)

    // 流式阶段即使已有 [2] 和候选 sources，也暂不展示底部来源列表。
    const streamingSegments = parseAnswerCitationSegments('架构实践参考 [2]', sources)
    expect(filterReferencedCitations(streamingSegments, citations, true)).toEqual([])

    // 完成后仅展示实际被引用的 [2] 与 [3]，忽略未引用的 [1]，且保留 02/03 序号对应正文脚注。
    const completedSegments = parseAnswerCitationSegments(
      '架构实践参考 [2]，检索调优见 [3]。',
      sources,
    )
    expect(filterReferencedCitations(completedSegments, citations, false)).toEqual([
      {
        index: 2,
        displayIndex: '02',
        slug: 'arch-guide',
        href: '/blog/arch-guide',
        title: '全栈架构设计',
        typeLabel: '博客',
      },
      {
        index: 3,
        displayIndex: '03',
        slug: 'rag-notes',
        href: '/blog/rag-notes',
        title: '混合检索调优',
        typeLabel: '博客',
      },
    ])

    // 旧记录中 sources 非空但正文没有任何有效 [N] 脚注时，不误展示候选来源。
    const unreferencedSegments = parseAnswerCitationSegments(
      '这是没有引用脚注的普通回答。',
      sources,
    )
    expect(filterReferencedCitations(unreferencedSegments, citations, false)).toEqual([])
    expect(filterReferencedCitations([], citations, false)).toEqual([])
    expect(filterReferencedCitations(completedSegments, [], false)).toEqual([])
  })
})

describe('来源标题缓存、懒加载与撤回降级', () => {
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
    const resolver = scope.run(() =>
      useAssistantCitations({
        initialTitles: { 'arch-guide': '全栈架构笔记' },
        deps,
      }),
    )!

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
        if (slug === 'constructor') {
          return { status: 'ok', title: '构造器实践' }
        }
        return { status: 'unavailable' }
      })
    const scope = effectScope()
    const resolver = scope.run(() =>
      useAssistantCitations({ deps: { fetchPublicPage, fetchPublicArticle } }),
    )!

    const historySources = ['arch-guide', 'older-published', 'constructor', 'revoked-article']
    await resolver.ensureTitles(historySources)

    expect(fetchPublicPage).toHaveBeenCalledTimes(1)
    expect(fetchPublicArticle).toHaveBeenCalledTimes(3)
    expect(resolver.titles.value['arch-guide']).toBe('从零构建个人作品集全栈架构')
    expect(resolver.titles.value['rag-notes']).toBe('混合检索与召回调优笔记')
    expect(resolver.titles.value['older-published']).toBe('早期公开文章')
    expect(resolver.titles.value['constructor']).toBe('构造器实践')
    // 历史 sources 数组保持原样不被清理；已判定 404/403 的 slug 不重复请求。
    expect(historySources).toEqual([
      'arch-guide',
      'older-published',
      'constructor',
      'revoked-article',
    ])
    await resolver.ensureTitles(['revoked-article'])
    expect(fetchPublicArticle).toHaveBeenCalledTimes(3)
    scope.stop()
  })

  it('抽屉关闭时不触发列表或详情拉取，打开后按有界并发按需补查', async () => {
    const drawerOpen = ref(false)
    let inFlight = 0
    let peakInFlight = 0
    const deferred = new Map<string, () => void>()

    const fetchPublicPage = vi.fn().mockResolvedValue({
      items: [{ slug: 'cached-in-catalog', title: '公开列表文章' }],
      total: 100,
    })
    const fetchPublicArticle = vi
      .fn<AssistantCitationResolverDeps['fetchPublicArticle']>()
      .mockImplementation(async (slug) => {
        inFlight++
        peakInFlight = Math.max(peakInFlight, inFlight)
        await new Promise<void>((resolve) => {
          deferred.set(slug, resolve)
        })
        inFlight--
        return { status: 'ok', title: `标题:${slug}` }
      })

    const scope = effectScope()
    const resolver = scope.run(() =>
      useAssistantCitations({
        initialTitles: { 'home-post': '首页已缓存文章' },
        active: drawerOpen,
        maxConcurrency: 2,
        deps: { fetchPublicPage, fetchPublicArticle },
      }),
    )!

    // 恢复历史会话时抽屉未打开：完全不发起网络请求。
    const slugs = ['home-post', 'cached-in-catalog', 's1', 's2', 's3', 's4', 's5']
    await resolver.ensureTitles(slugs)
    expect(fetchPublicPage).not.toHaveBeenCalled()
    expect(fetchPublicArticle).not.toHaveBeenCalled()
    expect(resolver.titles.value['home-post']).toBe('首页已缓存文章')

    // 打开抽屉后，先 1 次列表预热，再以并发上限 2 拉取列表外详情。
    drawerOpen.value = true
    await nextTick()
    await vi.waitFor(() => expect(fetchPublicArticle).toHaveBeenCalledTimes(2))
    expect(fetchPublicPage).toHaveBeenCalledTimes(1)
    expect(peakInFlight).toBe(2)

    // 放行前 2 篇后继续拉取下一批，峰值并发始终不超过 2。
    deferred.get('s1')?.()
    deferred.get('s2')?.()
    await vi.waitFor(() => expect(fetchPublicArticle).toHaveBeenCalledTimes(4))
    expect(peakInFlight).toBe(2)

    // 中途关闭抽屉：停止继续启动剩余未开始的 s5。
    drawerOpen.value = false
    await nextTick()
    deferred.get('s3')?.()
    deferred.get('s4')?.()
    await vi.waitFor(() => expect(resolver.titles.value['s4']).toBe('标题:s4'))
    expect(fetchPublicArticle).toHaveBeenCalledTimes(4)
    expect(resolver.titles.value['s5']).toBeUndefined()

    // 再次打开抽屉后补查剩余的 s5。
    drawerOpen.value = true
    await nextTick()
    await vi.waitFor(() => expect(fetchPublicArticle).toHaveBeenCalledTimes(5))
    deferred.get('s5')?.()
    await vi.waitFor(() => expect(resolver.titles.value['s5']).toBe('标题:s5'))
    expect(peakInFlight).toBe(2)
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
      useAssistantCitations({ deps: { fetchPublicPage, fetchPublicArticle } }),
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
