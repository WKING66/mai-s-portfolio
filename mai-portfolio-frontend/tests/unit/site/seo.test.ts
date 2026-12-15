import { describe, expect, it, vi } from 'vitest'
import { createHead, renderSSRHead } from 'unhead/server'
import {
  createBlogArticleStructuredData,
  createLlmsText,
  createProfileStructuredData,
  createProjectStructuredData,
  createRobotsText,
  createSitemapXml,
  extractPlainTextExcerpt,
  getAuthorEntityId,
  getBlogArticleCanonicalPath,
  getBlogListCanonicalPath,
  getCanonicalUrl,
  getProjectCanonicalPath,
  getSafeSiteOrigin,
  getSiteOrigin,
  getWebsiteEntityId,
  isValidPublicBlogSlug,
  SEO_NOINDEX_FOLLOW,
} from '../../../shared/utils/seo'
import { fetchAllPublicBlogs } from '../../../server/utils/publicContent'
import {
  HOME_ABOUT,
  HOME_INTRO,
  resolveProfileHeadline,
  resolveProfileIntro,
} from '../../../app/constants/home'

const siteOrigin = 'https://portfolio.test'
const profile = {
  displayName: '测试作者',
  headline: '公开定位',
  intro: '公开介绍',
  githubUrl: 'https://github.com/test-author',
  email: 'contact@example.test',
}

describe('portfolio SEO & GEO', () => {
  it('leaves the public origin unset and disables discovery before deployment', () => {
    expect(getSiteOrigin('')).toBe('')
    expect(getSafeSiteOrigin('')).toBe('')
    expect(getSafeSiteOrigin('https://user:secret@portfolio.test')).toBe('')
    expect(getCanonicalUrl('', '/')).toBeUndefined()
    expect(createProfileStructuredData('', profile)).toBeNull()
    expect(createSitemapXml('')).toBeNull()
    expect(createLlmsText('', { profile, projects: [], articles: [] })).toBeNull()
    expect(createRobotsText('')).toBe('User-agent: *\nDisallow: /\n')
  })

  it.each([
    'ftp://portfolio.test',
    '//portfolio.test',
    'portfolio.test',
    'https://user:secret@portfolio.test',
    'https://portfolio.test/path',
    'https://portfolio.test/?query=1',
    'https://portfolio.test/#fragment',
    'https://portfolio.test/?',
    'https://portfolio.test/#',
    'not a URL',
  ])('rejects unsafe or non-origin configuration without echoing it: %s', (value) => {
    expect(() => getSiteOrigin(value)).toThrow('NUXT_PUBLIC_SITE_URL must be an HTTP(S) origin')
    try {
      getSiteOrigin(value)
    } catch (error) {
      expect(error instanceof Error && error.message.includes(value)).toBe(false)
    }
  })

  it('normalizes root origins and keeps valid deployment ports', () => {
    expect(getSiteOrigin(' https://PORTFOLIO.test/ ')).toBe(siteOrigin)
    expect(getSiteOrigin('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000')
  })

  it('gives project and blog pages clean self-canonical paths and exposes noindex,follow for search', () => {
    expect(getCanonicalUrl(siteOrigin, getProjectCanonicalPath(1))).toBe(siteOrigin + '/projects')
    expect(getCanonicalUrl(siteOrigin, getProjectCanonicalPath(2))).toBe(
      siteOrigin + '/projects?page=2',
    )
    expect(getCanonicalUrl(siteOrigin, getBlogListCanonicalPath(1))).toBe(siteOrigin + '/blog')
    expect(getCanonicalUrl(siteOrigin, getBlogListCanonicalPath(3))).toBe(
      siteOrigin + '/blog?page=3',
    )
    expect(SEO_NOINDEX_FOLLOW).toBe('noindex,follow')
    expect(getBlogArticleCanonicalPath('spring-boot-notes')).toBe('/blog/spring-boot-notes')
    expect(getBlogArticleCanonicalPath('中文 笔记')).toBe('/blog/%E4%B8%AD%E6%96%87%20%E7%AC%94%E8%AE%B0')
    expect(getBlogArticleCanonicalPath('../secret')).toBeUndefined()
    expect(isValidPublicBlogSlug('a/b')).toBe(false)
    expect(isValidPublicBlogSlug('slug?x=1')).toBe(false)
  })

  it.each(['https://evil.test', '//evil.test', '/\\evil.test', '/\n/evil.test'])(
    'rejects external canonical paths: %s',
    (path) => {
      expect(() => getCanonicalUrl(siteOrigin, path)).toThrow(
        'Canonical path must be a local absolute path',
      )
    },
  )

  it('publishes WebSite (#website), unique Person (#author) and ProfilePage without leaking private fields', () => {
    const structuredData = createProfileStructuredData(siteOrigin, profile)
    expect(structuredData?.['@graph']).toHaveLength(3)
    const [website, profilePage, person] = structuredData!['@graph'] as Record<string, unknown>[]
    expect(website).toMatchObject({
      '@type': 'WebSite',
      '@id': getWebsiteEntityId(siteOrigin),
      url: siteOrigin + '/',
      publisher: { '@id': getAuthorEntityId(siteOrigin) },
    })
    expect(profilePage).toMatchObject({
      '@type': 'ProfilePage',
      isPartOf: { '@id': getWebsiteEntityId(siteOrigin) },
      mainEntity: { '@id': getAuthorEntityId(siteOrigin) },
    })
    expect(person).toEqual({
      '@type': 'Person',
      '@id': getAuthorEntityId(siteOrigin),
      name: profile.displayName,
      description: profile.intro,
      url: siteOrigin + '/',
      sameAs: [profile.githubUrl],
    })
    expect(JSON.stringify(structuredData)).not.toContain(profile.email)
    const withoutGithub = createProfileStructuredData(siteOrigin, { ...profile, githubUrl: null })
    expect((withoutGithub!['@graph'][2] as Record<string, unknown>)).not.toHaveProperty('sameAs')
    expect(createProfileStructuredData(siteOrigin, null)).toBeNull()
  })

  it('renders profile JSON-LD safely through the installed head renderer', () => {
    const intro = '</script><script>alert(1)</script>'
    const structuredData = createProfileStructuredData(siteOrigin, { ...profile, intro })
    const head = createHead()
    head.push({
      script: [{ type: 'application/ld+json', textContent: JSON.stringify(structuredData) }],
    })
    const html = renderSSRHead(head).headTags
    expect(html).not.toContain('<script>alert(1)</script>')
    const scriptContent = html.match(/<script type="application\/ld\+json">([^]*?)<\/script>/)?.[1]
    expect(scriptContent).toBeDefined()
    expect(JSON.parse(scriptContent || '{}')['@graph'][2].description).toBe(intro)
  })

  it('describes the same public project page with actual positions and external links', () => {
    const projects = {
      view: 'PUBLIC' as const,
      page: 2,
      size: 12,
      items: [
        {
          title: '公开项目 A',
          summary: '真实摘要 A',
          links: [{ url: 'https://github.com/test-author/project-a' }],
        },
        { title: '公开项目 B', summary: '真实摘要 B', links: [] },
      ],
    }
    const structuredData = createProjectStructuredData(siteOrigin, projects)
    expect(structuredData?.url).toBe(siteOrigin + '/projects?page=2')
    expect(structuredData?.itemListElement).toEqual([
      {
        '@type': 'ListItem',
        position: 13,
        item: {
          '@type': 'CreativeWork',
          name: '公开项目 A',
          description: '真实摘要 A',
          url: ['https://github.com/test-author/project-a'],
        },
      },
      {
        '@type': 'ListItem',
        position: 14,
        item: { '@type': 'CreativeWork', name: '公开项目 B', description: '真实摘要 B' },
      },
    ])
    expect(JSON.stringify(structuredData)).not.toMatch(/datePublished|image|projects\/project-a/)
    expect(createProjectStructuredData(siteOrigin, { ...projects, view: 'MANAGE' })).toBeNull()
    expect(createProjectStructuredData(siteOrigin, { ...projects, items: [] })).toBeNull()
    expect(createProjectStructuredData(siteOrigin, null)).toBeNull()
    expect(createProjectStructuredData('', projects)).toBeNull()
  })

  it('builds BlogPosting (#article) and BreadcrumbList only for published articles and omits unknown fields', () => {
    const graph = createBlogArticleStructuredData(
      siteOrigin,
      {
        slug: 'rag-practice',
        title: '混合检索实践',
        summary: '总结向量与关键词召回策略',
        status: 'PUBLISHED',
        publishedAt: '2026-11-01T08:00:00Z',
        updatedAt: '2026-11-05T10:00:00Z',
      },
      { authorName: '阿霾' },
    )
    expect(graph?.['@graph']).toHaveLength(2)
    const [posting, breadcrumb] = graph!['@graph'] as Record<string, unknown>[]
    expect(posting).toMatchObject({
      '@type': 'BlogPosting',
      '@id': siteOrigin + '/blog/rag-practice#article',
      headline: '混合检索实践',
      inLanguage: 'zh-CN',
      datePublished: '2026-11-01T08:00:00Z',
      dateModified: '2026-11-05T10:00:00Z',
      isPartOf: { '@id': getWebsiteEntityId(siteOrigin) },
      author: {
        '@type': 'Person',
        '@id': getAuthorEntityId(siteOrigin),
        name: '阿霾',
        url: siteOrigin + '/#about',
      },
    })
    expect(posting).not.toHaveProperty('image')
    expect(breadcrumb).toEqual({
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: '首页', item: siteOrigin + '/' },
        { '@type': 'ListItem', position: 2, name: '博客笔记', item: siteOrigin + '/blog' },
        {
          '@type': 'ListItem',
          position: 3,
          name: '混合检索实践',
          item: siteOrigin + '/blog/rag-practice',
        },
      ],
    })

    // 非公开文章或缺失时间不编造字段
    expect(
      createBlogArticleStructuredData(siteOrigin, {
        slug: 'draft-only',
        title: '草稿文章',
        status: 'DRAFT',
      }),
    ).toBeNull()
    const minimal = createBlogArticleStructuredData(siteOrigin, {
      slug: 'minimal',
      title: '最小文章',
      status: 'PUBLISHED',
    })
    expect(minimal?.['@graph'][0]).not.toHaveProperty('datePublished')
    expect(minimal?.['@graph'][0]).not.toHaveProperty('dateModified')
  })

  it('extracts first visible plain-text paragraph while skipping code blocks and math formulas', () => {
    const markdown = [
      '# 标题不应作为首段',
      '```ts',
      'const secret = "skip code"',
      '```',
      '$$',
      'E = mc^2',
      '$$',
      '![封面](https://example.test/cover.png)',
      '',
      '这是**第一段**包含 `inlineCode` 和 $x^2$ 以及 [链接](https://example.test) 的可见正文。',
      '',
      '这是第二段，不应拼进首段摘要。',
    ].join('\n')
    const excerpt = extractPlainTextExcerpt(markdown)
    expect(excerpt).toBe('这是第一段包含 和 以及 链接 的可见正文。')
    expect(excerpt).not.toContain('skip code')
    expect(excerpt).not.toContain('mc^2')
  })

  it('generates sitemap XML with deduplicated encoded public blog slugs and omits fabricated dates', () => {
    const baseXml = createSitemapXml(siteOrigin)
    expect(baseXml?.match(/<loc>[^<]+<\/loc>/g)).toEqual([
      '<loc>' + siteOrigin + '/</loc>',
      '<loc>' + siteOrigin + '/projects</loc>',
    ])
    expect(baseXml).not.toMatch(/admin|blog|lastmod|priority|changefreq/)

    const fullXml = createSitemapXml(siteOrigin, {
      includeBlogList: true,
      blogSlugs: ['hello-world', 'hello-world', 'a&b', '../bad', '中文 笔记'],
    })
    expect(fullXml?.match(/<loc>[^<]+<\/loc>/g)).toEqual([
      '<loc>' + siteOrigin + '/</loc>',
      '<loc>' + siteOrigin + '/projects</loc>',
      '<loc>' + siteOrigin + '/blog</loc>',
      '<loc>' + siteOrigin + '/blog/hello-world</loc>',
      '<loc>' + siteOrigin + '/blog/a%26b</loc>',
      '<loc>' + siteOrigin + '/blog/%E4%B8%AD%E6%96%87%20%E7%AC%94%E8%AE%B0</loc>',
    ])
    expect(fullXml).not.toMatch(/lastmod|priority|changefreq|\.\./)
    expect(createSitemapXml('https://a&b.test')).toContain('https://a&amp;b.test/')
  })

  it('paginates anonymous PUBLIC blogs for sitemap/llms and rejects drafts, view mismatch or upstream errors', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        code: 'OK',
        data: {
          view: 'PUBLIC',
          page: 1,
          size: 12,
          total: 13,
          items: [
            { slug: 'post-1', title: '文章 1', summary: '摘要 1', status: 'PUBLISHED', stage: 'PUBLISHED' },
            { slug: 'draft-leak', title: '草稿', summary: '', status: 'DRAFT', stage: 'DRAFT' },
          ],
        },
      })
      .mockResolvedValueOnce({
        code: 'OK',
        data: {
          view: 'PUBLIC',
          page: 2,
          size: 12,
          total: 13,
          items: [
            { slug: 'post-2', title: '文章 2', summary: '摘要 2', status: 'PUBLISHED', stage: 'PUBLISHED' },
          ],
        },
      })

    const articles = await fetchAllPublicBlogs('http://127.0.0.1:9333/', fetchMock)
    expect(articles.map((item) => item.slug)).toEqual(['post-1', 'post-2'])
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:9333/api/v1/blogs',
      expect.objectContaining({ query: { view: 'PUBLIC', page: 1, size: 12 }, retry: 0 }),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:9333/api/v1/blogs',
      expect.objectContaining({ query: { view: 'PUBLIC', page: 2, size: 12 }, retry: 0 }),
    )

    // 视图不符（MANAGE）或分页异常时抛出错误，由路由返回可重试 503 拒绝吐残缺地图
    const wrongViewFetch = vi.fn().mockResolvedValue({
      code: 'OK',
      data: { view: 'MANAGE', page: 1, size: 12, total: 1, items: [] },
    })
    await expect(fetchAllPublicBlogs('http://127.0.0.1:9333', wrongViewFetch)).rejects.toThrow()

    const upstreamFailFetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))
    await expect(fetchAllPublicBlogs('http://127.0.0.1:9333', upstreamFailFetch)).rejects.toThrow()
  })

  it('builds /llms.txt with only anonymous PUBLIC profile, projects and published articles', () => {
    const llms = createLlmsText(siteOrigin, {
      profile,
      projects: [
        {
          title: 'Mai Portfolio',
          summary: '全栈作品集与知识库系统',
          links: [{ url: 'https://github.com/test-author/mai-portfolio' }],
        },
      ],
      articles: [
        { slug: 'rag-guide', title: 'RAG 架构笔记', summary: '混合检索实践', status: 'PUBLISHED' },
        { slug: 'private-draft', title: '私有草稿', summary: '不可公开', status: 'DRAFT' },
      ],
    })
    expect(llms).toContain('# 测试作者')
    expect(llms).toContain('> 公开定位')
    expect(llms).toContain(`[Mai Portfolio](https://github.com/test-author/mai-portfolio): 全栈作品集与知识库系统`)
    expect(llms).toContain(`[RAG 架构笔记](${siteOrigin}/blog/rag-guide): 混合检索实践`)
    expect(llms).not.toContain('private-draft')
    expect(llms).not.toContain('私有草稿')
  })

  it('keeps noindex HTML crawlable and declares the configured sitemap', () => {
    const robots = createRobotsText(siteOrigin)
    expect(robots).toContain('Sitemap: ' + siteOrigin + '/sitemap.xml')
    expect(robots).toContain('Disallow: /api/v1/')
    expect(robots).not.toContain('Disallow: /admin')
    expect(robots).not.toMatch(/Disallow: \/\n/)
  })

  it('prefers backend profile headline/intro and falls back to default constants only when blank', () => {
    expect(resolveProfileHeadline({ headline: '后端维护定位' })).toBe('后端维护定位')
    expect(resolveProfileHeadline({ headline: '   ' })).toBe(HOME_INTRO)
    expect(resolveProfileHeadline(null)).toBe(HOME_INTRO)
    expect(resolveProfileIntro({ intro: '后端维护简介' })).toBe('后端维护简介')
    expect(resolveProfileIntro({ intro: '' })).toBe(HOME_ABOUT)
    expect(resolveProfileIntro(undefined)).toBe(HOME_ABOUT)
  })
})
