import { validList } from '../../../app/utils/site/publicPageSsr'
import { SSR_PUBLIC_FETCH_TIMEOUT_MS } from '../../../app/api/request'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { computed, createSSRApp, defineComponent, h, reactive, ref, watch } from 'vue'
import { compileTemplate, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
  SEO_INDEX,
  SEO_NOINDEX_FOLLOW,
  SEO_SITE_URL_UNCONFIGURED,
} from '../../../shared/utils/seo'
import { fetchAllPublicBlogs, PUBLIC_BLOG_PAGE_SIZE } from '../../../server/utils/publicContent'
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

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

function makePublishedBlog(index: number) {
  return {
    slug: `post-${index}`,
    title: `文章 ${index}`,
    summary: `摘要 ${index}`,
    status: 'PUBLISHED' as const,
    stage: 'PUBLISHED' as const,
  }
}

async function runNitroRouteHandler(
  routePath: string,
  runtimeConfig: { backendUrl: string; public: { siteUrl: string } },
  fetchMock: ReturnType<typeof vi.fn>,
) {
  let statusCode = 200
  const headers: Record<string, string | number> = {}
  vi.stubGlobal('defineEventHandler', (handler: (event: unknown) => unknown) => handler)
  vi.stubGlobal('useRuntimeConfig', () => runtimeConfig)
  vi.stubGlobal('setResponseStatus', (_event: unknown, code: number) => {
    statusCode = code
  })
  vi.stubGlobal('setHeader', (_event: unknown, name: string, value: string | number) => {
    headers[name] = value
  })
  vi.stubGlobal('$fetch', fetchMock)

  const routeSource = readFileSync(new URL(routePath, import.meta.url), 'utf8')
  const stripped = routeSource
    .replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\r?\n/gm, '')
    .replace('export default ', 'const handler = ')
  const transpiled = transpileModule(stripped, {
    compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
  }).outputText

  const handler = runInNewContext(`(function () { ${transpiled}; return handler; })()`, {
    defineEventHandler: (fn: (event: unknown) => unknown) => fn,
    useRuntimeConfig: () => runtimeConfig,
    setResponseStatus: (_event: unknown, code: number) => {
      statusCode = code
    },
    setHeader: (_event: unknown, name: string, value: string | number) => {
      headers[name] = value
    },
    createSitemapXml,
    createLlmsText,
    getSafeSiteOrigin,
    SEO_SITE_URL_UNCONFIGURED,
    fetchAllPublicBlogs: (url: string) => fetchAllPublicBlogs(url, fetchMock),
    fetchPublicProfile: async (url: string) => {
      const res = (await fetchMock(`${url}/api/v1/profile`, { retry: 0 })) as {
        code: string
        data: unknown
      }
      if (!res || res.code !== 'OK' || !res.data) {
        throw new Error('Invalid profile')
      }
      return res.data
    },
    fetchPublicFeaturedProjects: async (url: string) => {
      const res = (await fetchMock(`${url}/api/v1/projects`, {
        query: { view: 'PUBLIC', page: 1, size: 6 },
        retry: 0,
      })) as { code: string; data: { view: string; items: unknown[] } }
      if (!res || res.code !== 'OK' || res.data?.view !== 'PUBLIC') {
        throw new Error('Invalid projects')
      }
      return res.data.items
    },
  }) as (event: unknown) => Promise<unknown>

  const body = await handler({})
  return { statusCode, headers, body }
}

async function renderBlogListPageSsr(query: Record<string, string>, total = 25) {
  const sfc = parse(
    readFileSync(new URL('../../../app/pages/blog/index.vue', import.meta.url), 'utf8'),
  ).descriptor
  const pageScript = transpileModule(
    sfc
      .scriptSetup!.content.replaceAll('import.meta.server', 'true')
      .replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"]\r?\n/gm, ''),
    { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } },
  ).outputText

  const seoCaptured: Record<string, unknown> = {}
  const route = reactive({ query })
  const items = Array.from({ length: 12 }, (_, idx) => ({
    id: idx + 1,
    slug: `post-${idx + 1}`,
    title: `测试文章 ${idx + 1}`,
    summary: `文章摘要 ${idx + 1}`,
    publishedAt: '2026-11-01T08:00:00Z',
    viewCount: 10 + idx,
  }))
  const data = ref({
    code: 'OK',
    data: { view: 'PUBLIC', page: Number(query.page ?? 1), size: 12, total, items },
  })

  const setupResult = (await runInNewContext(
    `(async () => { ${pageScript}; return {
      keyword, searchDraft, currentPage, search, resetSearch,
      blogListResponse, blogListError, status, refreshBlogPosts,
      items, isLoading, articleCount, displayDate, totalPages, pageHref,
      BLOG_FIRST_PAGE, BLOG_PUBLIC_PAGE_SIZE,
    }; })()`,
    {
      ref,
      computed,
      watch,
      useRoute: () => route,
      useRouter: () => ({ replace: vi.fn() }),
      publicFetchTimeoutMs: () => SSR_PUBLIC_FETCH_TIMEOUT_MS,
      validList,
      markPublicPage: vi.fn(),
      useFetch: async () => ({
        data,
        error: ref(null),
        status: ref('success'),
        refresh: vi.fn(),
      }),
      useBlogDate: () => (value: string) => value.slice(0, 10),
      usePortfolioSeo: (opts: {
        title: () => string
        description: () => string
        canonicalPath: () => string | undefined
        robots?: () => string | undefined
        available: () => boolean
      }) => {
        const canonicalPath = opts.canonicalPath()
        seoCaptured.title = opts.title()
        seoCaptured.canonical = canonicalPath ? getCanonicalUrl(siteOrigin, canonicalPath) : undefined
        seoCaptured.robots = opts.robots?.() ?? (opts.available() ? SEO_INDEX : 'noindex,nofollow')
        return { siteOrigin }
      },
      BLOG_PATH: '/api/v1/blogs',
      BLOG_FIRST_PAGE: 1,
      BLOG_MAX_PAGE_NUMBER: 1000,
      BLOG_PUBLIC_PAGE_SIZE: 12,
      BLOG_PUBLIC_CACHE_PREFIX: 'blog:public:',
      BLOG_VIEW: { PUBLIC: 'PUBLIC', MANAGE: 'MANAGE' },
      getBlogListCanonicalPath,
      SEO_NOINDEX_FOLLOW,
      URLSearchParams,
    },
  )) as Record<string, unknown>

  const { code, errors } = compileTemplate({
    source: sfc.template!.content,
    filename: 'blog-index.vue',
    id: 'blog-index-ssr',
    compilerOptions: { mode: 'function' },
  })
  expect(errors).toEqual([])
  const Vue = await import('vue')
  const render = new Function('Vue', code)(Vue)
  const app = createSSRApp({
    setup: () => setupResult,
    render,
  })
    .component(
      'NuxtLink',
      defineComponent({
        props: { to: { type: String, default: undefined }, rel: { type: String, default: undefined } },
        setup(props, { slots }) {
          return () => h('a', { href: props.to, rel: props.rel }, slots.default?.())
        },
      }),
    )
    .component('UInput', { render: () => h('input') })
    .component('UButton', { render: () => h('button') })
    .component('UAlert', { render: () => null })
    .component('UIcon', { render: () => null })
    .component('UPagination', { render: () => h('div', { class: 'pagination-stub' }) })

  const html = await renderToString(app)
  return { html, seo: seoCaptured }
}

describe('portfolio SEO & GEO', () => {
  it('leaves the public origin unset and disables discovery before deployment', () => {
    expect(getSiteOrigin('')).toBe('')
    expect(getSafeSiteOrigin('')).toBe('')
    expect(getSafeSiteOrigin('https://user:secret@portfolio.test')).toBe('')
    expect(getSafeSiteOrigin('https://portfolio.test/blog/..')).toBe('')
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
    'https://portfolio.test/blog/..',
    'https://portfolio.test/a/../',
    'https://portfolio.test/.',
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
    expect(getBlogArticleCanonicalPath('中文 笔记')).toBe(
      '/blog/%E4%B8%AD%E6%96%87%20%E7%AC%94%E8%AE%B0',
    )
    expect(getBlogArticleCanonicalPath('../secret')).toBeUndefined()
    expect(isValidPublicBlogSlug('a/b')).toBe(false)
    expect(isValidPublicBlogSlug('slug?x=1')).toBe(false)
  })

  it('renders crawlable hrefs, canonical and robots consistently for blog page 1, page 2 and keyword search SSR', async () => {
    const page1 = await renderBlogListPageSsr({}, 25)
    expect(page1.seo).toEqual({
      title: '博客笔记',
      canonical: siteOrigin + '/blog',
      robots: SEO_INDEX,
    })
    expect(page1.html).toContain('href="/blog?page=2"')
    expect(page1.html).not.toContain('rel="prev"')

    const page2 = await renderBlogListPageSsr({ page: '2' }, 25)
    expect(page2.seo).toEqual({
      title: '博客笔记 · 第 2 页',
      canonical: siteOrigin + '/blog?page=2',
      robots: SEO_INDEX,
    })
    expect(page2.html).toContain('href="/blog"')
    expect(page2.html).toContain('href="/blog?page=3"')

    const searchPage = await renderBlogListPageSsr({ keyword: 'spring' }, 25)
    expect(searchPage.seo).toEqual({
      title: '搜索：spring · 博客笔记',
      canonical: undefined,
      robots: SEO_NOINDEX_FOLLOW,
    })
    expect(searchPage.html).toContain('href="/blog?keyword=spring&amp;page=2"')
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
    expect(withoutGithub!['@graph'][2] as Record<string, unknown>).not.toHaveProperty('sameAs')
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

  it('extracts first visible plain-text paragraph while skipping indented code, 4-backtick fences and math formulas', () => {
    const markdown = [
      '# 标题不应作为首段',
      '    const indentedCode = "skip indented 4 spaces"',
      '\tconst tabIndented = "skip tab"',
      '````markdown',
      '```ts',
      'const nestedFence = "should stay inside 4-backtick fence"',
      '```',
      'still inside 4-backtick fence',
      '````',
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
    expect(excerpt).not.toMatch(/indentedCode|tabIndented|nestedFence|still inside|mc\^2/)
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

  it('paginates complete anonymous PUBLIC blogs and rejects incomplete pages, total drift or view mismatch', async () => {
    const page1Items = Array.from({ length: PUBLIC_BLOG_PAGE_SIZE }, (_, i) =>
      i === 1
        ? { slug: 'draft-leak', title: '草稿', summary: '', status: 'DRAFT' as const, stage: 'DRAFT' as const }
        : makePublishedBlog(i + 1),
    )
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        code: 'OK',
        data: { view: 'PUBLIC', page: 1, size: PUBLIC_BLOG_PAGE_SIZE, total: 13, items: page1Items },
      })
      .mockResolvedValueOnce({
        code: 'OK',
        data: {
          view: 'PUBLIC',
          page: 2,
          size: PUBLIC_BLOG_PAGE_SIZE,
          total: 13,
          items: [makePublishedBlog(13)],
        },
      })

    const articles = await fetchAllPublicBlogs('http://127.0.0.1:9333/', fetchMock)
    expect(articles).toHaveLength(12)
    expect(articles.map((item) => item.slug)).not.toContain('draft-leak')
    expect(articles[articles.length - 1]?.slug).toBe('post-13')

    // 验证匿名请求：不附带任何 Cookie / Authorization 头
    for (const call of fetchMock.mock.calls) {
      const options = call[1] as Record<string, unknown>
      expect(options).not.toHaveProperty('headers')
      expect(options).not.toHaveProperty('credentials')
    }

    // 中间页条数不足（残缺分页）直接抛错
    const incompleteMidPage = vi.fn().mockResolvedValueOnce({
      code: 'OK',
      data: {
        view: 'PUBLIC',
        page: 1,
        size: PUBLIC_BLOG_PAGE_SIZE,
        total: 13,
        items: [makePublishedBlog(1)],
      },
    })
    await expect(fetchAllPublicBlogs('http://127.0.0.1:9333', incompleteMidPage)).rejects.toThrow(
      'Incomplete intermediate blog page',
    )

    // 跨页 total 漂移直接抛错
    const driftingTotal = vi
      .fn()
      .mockResolvedValueOnce({
        code: 'OK',
        data: {
          view: 'PUBLIC',
          page: 1,
          size: PUBLIC_BLOG_PAGE_SIZE,
          total: 13,
          items: Array.from({ length: PUBLIC_BLOG_PAGE_SIZE }, (_, i) => makePublishedBlog(i + 1)),
        },
      })
      .mockResolvedValueOnce({
        code: 'OK',
        data: {
          view: 'PUBLIC',
          page: 2,
          size: PUBLIC_BLOG_PAGE_SIZE,
          total: 14,
          items: [makePublishedBlog(13), makePublishedBlog(14)],
        },
      })
    await expect(fetchAllPublicBlogs('http://127.0.0.1:9333', driftingTotal)).rejects.toThrow(
      'Public blog total changed during pagination',
    )

    // 末页未补齐 expectedTotal 直接抛错
    const shortLastPage = vi
      .fn()
      .mockResolvedValueOnce({
        code: 'OK',
        data: {
          view: 'PUBLIC',
          page: 1,
          size: PUBLIC_BLOG_PAGE_SIZE,
          total: 14,
          items: Array.from({ length: PUBLIC_BLOG_PAGE_SIZE }, (_, i) => makePublishedBlog(i + 1)),
        },
      })
      .mockResolvedValueOnce({
        code: 'OK',
        data: {
          view: 'PUBLIC',
          page: 2,
          size: PUBLIC_BLOG_PAGE_SIZE,
          total: 14,
          items: [makePublishedBlog(13)],
        },
      })
    await expect(fetchAllPublicBlogs('http://127.0.0.1:9333', shortLastPage)).rejects.toThrow(
      'Final blog page did not match expected total',
    )

    // 视图不符（MANAGE）或上游失败直接抛错
    const wrongViewFetch = vi.fn().mockResolvedValue({
      code: 'OK',
      data: { view: 'MANAGE', page: 1, size: PUBLIC_BLOG_PAGE_SIZE, total: 1, items: [] },
    })
    await expect(fetchAllPublicBlogs('http://127.0.0.1:9333', wrongViewFetch)).rejects.toThrow()
  })

  it('returns retryable 503 on production /sitemap.xml and /llms.txt routes when pagination is incomplete or upstream fails', async () => {
    const incompleteFetch = vi.fn().mockResolvedValue({
      code: 'OK',
      data: {
        view: 'PUBLIC',
        page: 1,
        size: PUBLIC_BLOG_PAGE_SIZE,
        total: 13,
        items: [makePublishedBlog(1)],
      },
    })
    const sitemapRes = await runNitroRouteHandler(
      '../../../server/routes/sitemap.xml.ts',
      { backendUrl: 'http://127.0.0.1:9333', public: { siteUrl: siteOrigin } },
      incompleteFetch,
    )
    expect(sitemapRes.statusCode).toBe(503)
    expect(sitemapRes.headers['Retry-After']).toBe(60)
    expect(String(sitemapRes.body)).not.toContain('127.0.0.1')

    const llmsRes = await runNitroRouteHandler(
      '../../../server/routes/llms.txt.ts',
      { backendUrl: 'http://127.0.0.1:9333', public: { siteUrl: siteOrigin } },
      vi.fn().mockRejectedValue(new Error('ECONNREFUSED 127.0.0.1:9333')),
    )
    expect(llmsRes.statusCode).toBe(503)
    expect(llmsRes.headers['Retry-After']).toBe(60)
    expect(String(llmsRes.body)).not.toContain('127.0.0.1')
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
    expect(llms).toContain(
      `[Mai Portfolio](https://github.com/test-author/mai-portfolio): 全栈作品集与知识库系统`,
    )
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
