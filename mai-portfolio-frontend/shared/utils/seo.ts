export const SEO_SITE_NAME = '阿霾 · 个人作品集'
export const SEO_NOINDEX = 'noindex,nofollow'
export const SEO_NOINDEX_FOLLOW = 'noindex,follow'
export const SEO_INDEX = 'index,follow'
export const SEO_SITE_URL_UNCONFIGURED = 'Site URL is not configured'

const SITE_ORIGIN_ERROR =
  'NUXT_PUBLIC_SITE_URL must be an HTTP(S) origin without credentials, path, query or fragment'
const CANONICAL_PATH_ERROR = 'Canonical path must be a local absolute path'
const PROJECT_LIST_NAME = '项目作品'
const BLOG_LIST_NAME = '博客笔记'
const PUBLIC_SEO_PATHS = ['/', '/projects'] as const
const DEFAULT_EXCERPT_MAX_LENGTH = 160

/** 正式域名由部署配置提供，不信任请求 Host，也不把本地地址当公开地址。 */
export function getSiteOrigin(siteUrl: string): string {
  const siteUrlValue = siteUrl.trim()
  if (!siteUrlValue) {
    return ''
  }
  // 先校验原始输入只包含 http(s)://authority 与可选尾斜杠，防止 new URL 对 /blog/.. 等路径归一化绕过。
  if (!/^https?:\/\/[^/?#@\s]+\/?$/i.test(siteUrlValue)) {
    throw new Error(SITE_ORIGIN_ERROR)
  }
  let url: URL
  try {
    url = new URL(siteUrlValue)
  } catch {
    // URL 构造异常可能带回原值，统一提示避免配置凭据进入日志或响应。
    throw new Error(SITE_ORIGIN_ERROR)
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.href.includes('?') ||
    url.href.includes('#')
  ) {
    throw new Error(SITE_ORIGIN_ERROR)
  }
  return url.origin
}

/** 服务端路由（robots/sitemap/llms）统一 Fail-Closed 解析域名，非法配置回退为空而非 500。 */
export function getSafeSiteOrigin(siteUrl: string): string {
  try {
    return getSiteOrigin(siteUrl)
  } catch {
    return ''
  }
}

export function getCanonicalUrl(siteOrigin: string, path: string): string | undefined {
  if (!siteOrigin) {
    return undefined
  }
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
    throw new Error(CANONICAL_PATH_ERROR)
  }
  const url = new URL(path, siteOrigin)
  // URL 解析会去掉控制字符，必须再校验结果，防止路径变为外站地址。
  if (url.origin !== siteOrigin) {
    throw new Error(CANONICAL_PATH_ERROR)
  }
  return url.href
}

/** 分页内容不同，每页规范到自身；第一页不保留冗余 page=1 参数。 */
export function getProjectCanonicalPath(page: number): string {
  return page > 1 ? '/projects?page=' + page : '/projects'
}

/** 博客列表分页规范地址：第一页省略 page=1，后续页自规范；搜索页不复用此地址。 */
export function getBlogListCanonicalPath(page: number): string {
  return page > 1 ? '/blog?page=' + page : '/blog'
}

/** 公开文章 slug 必须为合法单路径段，拒绝路径穿越、控制字符与查询片段注入。 */
export function isValidPublicBlogSlug(slug: unknown): slug is string {
  if (typeof slug !== 'string') {
    return false
  }
  const value = slug.trim()
  if (!value || value !== slug || value === '.' || value === '..') {
    return false
  }
  return !Array.from(value).some((character) => {
    const code = character.charCodeAt(0)
    return (
      character === '/' ||
      character === '\\' ||
      character === '?' ||
      character === '#' ||
      code < 32 ||
      code === 127
    )
  })
}

export function getBlogArticleCanonicalPath(slug: string): string | undefined {
  if (!isValidPublicBlogSlug(slug)) {
    return undefined
  }
  return '/blog/' + encodeURIComponent(slug)
}

export function getWebsiteEntityId(siteOrigin: string): string {
  return siteOrigin + '/#website'
}

export function getAuthorEntityId(siteOrigin: string): string {
  return siteOrigin + '/#author'
}

/**
 * 首页结构化数据：输出站点级 WebSite (#website)、全站唯一 Person (#author) 与 ProfilePage，
 * 供文章页 BlogPosting 通过 @id 引用同一作者与站点实体，避免多页重复定义冲突身份。
 */
export function createProfileStructuredData(
  siteOrigin: string,
  profile: {
    displayName: string
    headline: string
    intro: string
    githubUrl: string | null
  } | null,
) {
  if (!siteOrigin || !profile) {
    return null
  }
  const homeUrl = getCanonicalUrl(siteOrigin, '/')
  const websiteId = getWebsiteEntityId(siteOrigin)
  const authorId = getAuthorEntityId(siteOrigin)
  const personEntity = {
    '@type': 'Person',
    '@id': authorId,
    name: profile.displayName,
    description: profile.intro,
    url: homeUrl,
    ...(profile.githubUrl ? { sameAs: [profile.githubUrl] } : {}),
  }
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': websiteId,
        url: homeUrl,
        name: SEO_SITE_NAME,
        inLanguage: 'zh-CN',
        publisher: { '@id': authorId },
      },
      {
        '@type': 'ProfilePage',
        '@id': siteOrigin + '/#profile-page',
        url: homeUrl,
        name: profile.displayName + ' · ' + profile.headline,
        description: profile.intro,
        inLanguage: 'zh-CN',
        isPartOf: { '@id': websiteId },
        mainEntity: { '@id': authorId },
      },
      personEntity,
    ],
  }
}

/** 只消费 PUBLIC 快照；分页位置按实际响应计算，不补造站内项目详情。 */
export function createProjectStructuredData(
  siteOrigin: string,
  projects: {
    view: 'PUBLIC' | 'MANAGE'
    page: number
    size: number
    items: { title: string; summary: string; links: { url: string }[] }[]
  } | null,
) {
  if (!siteOrigin || !projects || projects.view !== 'PUBLIC' || !projects.items.length) {
    return null
  }
  return {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: PROJECT_LIST_NAME,
    url: getCanonicalUrl(siteOrigin, getProjectCanonicalPath(projects.page)),
    itemListElement: projects.items.map((project, index) => ({
      '@type': 'ListItem',
      position: (projects.page - 1) * projects.size + index + 1,
      item: {
        '@type': 'CreativeWork',
        name: project.title,
        description: project.summary,
        ...(project.links.length ? { url: project.links.map((link) => link.url) } : {}),
      },
    })),
  }
}

export interface BlogArticleSeoInput {
  slug: string | null
  title: string | null
  summary?: string | null
  status: 'DRAFT' | 'PUBLISHED'
  publishedAt?: string | null
  updatedAt?: string | null
  coverImageUrl?: string | null
}

/**
 * 文章详情页结构化数据：输出 BlogPosting (#article) 与 BreadcrumbList（与页面可见面包屑一致）。
 * 非公开文章、非法 slug 或缺少标题时返回 null，未知时间/图片字段直接省略不编造。
 */
export function createBlogArticleStructuredData(
  siteOrigin: string,
  article: BlogArticleSeoInput | null,
  options?: { authorName?: string | null; description?: string },
) {
  if (!siteOrigin || !article || article.status !== 'PUBLISHED') {
    return null
  }
  const title = article.title?.trim()
  if (!title) {
    return null
  }
  const articlePath = article.slug ? getBlogArticleCanonicalPath(article.slug) : undefined
  if (!articlePath) {
    return null
  }
  const articleUrl = getCanonicalUrl(siteOrigin, articlePath)
  const homeUrl = getCanonicalUrl(siteOrigin, '/')
  const blogListUrl = getCanonicalUrl(siteOrigin, '/blog')
  const description = (options?.description ?? article.summary ?? '').trim()
  const authorName = options?.authorName?.trim()
  const coverImageUrl = article.coverImageUrl?.trim()
  const publishedAt = article.publishedAt?.trim()
  const updatedAt = article.updatedAt?.trim()

  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'BlogPosting',
        '@id': articleUrl + '#article',
        mainEntityOfPage: { '@type': 'WebPage', '@id': articleUrl },
        url: articleUrl,
        headline: title,
        inLanguage: 'zh-CN',
        isPartOf: { '@id': getWebsiteEntityId(siteOrigin) },
        author: {
          '@type': 'Person',
          '@id': getAuthorEntityId(siteOrigin),
          ...(authorName ? { name: authorName } : {}),
          url: siteOrigin + '/#about',
        },
        ...(description ? { description } : {}),
        ...(publishedAt ? { datePublished: publishedAt } : {}),
        ...(updatedAt ? { dateModified: updatedAt } : {}),
        ...(coverImageUrl && /^https?:\/\//i.test(coverImageUrl) ? { image: coverImageUrl } : {}),
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: '首页', item: homeUrl },
          { '@type': 'ListItem', position: 2, name: BLOG_LIST_NAME, item: blogListUrl },
          { '@type': 'ListItem', position: 3, name: title, item: articleUrl },
        ],
      },
    ],
  }
}

function isSkippableMarkdownLine(trimmed: string): boolean {
  return (
    /^#{1,6}\s/.test(trimmed) ||
    /^(-{3,}|\*{3,}|_{3,})$/.test(trimmed) ||
    /^!\[[^\]]*\]\([^)]*\)$/.test(trimmed) ||
    /^\|?[\s:-]+\|[\s|:-]*$/.test(trimmed)
  )
}

interface MarkdownScanState {
  fenceChar: '' | '`' | '~'
  fenceLength: number
  inMathBlock: boolean
}

function isClosingFence(rawLine: string, state: MarkdownScanState): boolean {
  if (!state.fenceChar) {
    return false
  }
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(rawLine)
  return Boolean(match && match[1]![0] === state.fenceChar && match[1]!.length >= state.fenceLength)
}

function advanceBlockMarker(rawLine: string, trimmed: string, state: MarkdownScanState): boolean {
  if (state.fenceChar) {
    if (isClosingFence(rawLine, state)) {
      state.fenceChar = ''
      state.fenceLength = 0
    }
    return true
  }
  const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(rawLine)
  if (fenceMatch) {
    state.fenceChar = fenceMatch[1]![0] as '`' | '~'
    state.fenceLength = fenceMatch[1]!.length
    return true
  }
  if (trimmed.startsWith('$$')) {
    if (trimmed === '$$' || !trimmed.slice(2).includes('$$')) {
      state.inMathBlock = !state.inMathBlock
    }
    return true
  }
  return state.inMathBlock
}

function isIndentedCodeLine(rawLine: string, hasParagraph: boolean): boolean {
  return !hasParagraph && /^(?: {4}|\t)/.test(rawLine)
}

/**
 * 文章无摘要时从正文提取首段可见纯文本作为分享描述兜底：
 * 跳过缩进代码块、任意长度围栏代码块、块级公式、标题与纯图片行，清理行内代码/公式与 Markdown 语法标记。
 */
export function extractPlainTextExcerpt(
  markdown: string,
  maxLength = DEFAULT_EXCERPT_MAX_LENGTH,
): string {
  if (!markdown.trim()) {
    return ''
  }
  const state: MarkdownScanState = { fenceChar: '', fenceLength: 0, inMathBlock: false }
  const paragraphLines: string[] = []

  for (const rawLine of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = rawLine.trim()
    const shouldSkip =
      advanceBlockMarker(rawLine, trimmed, state) ||
      !trimmed ||
      isIndentedCodeLine(rawLine, paragraphLines.length > 0) ||
      isSkippableMarkdownLine(trimmed)
    if (shouldSkip) {
      if (paragraphLines.length) {
        break
      }
      continue
    }
    const cleaned = cleanInlineMarkdown(trimmed)
    if (cleaned) {
      paragraphLines.push(cleaned)
    }
  }

  const excerpt = paragraphLines.join(' ').replace(/\s+/g, ' ').trim()
  if (excerpt.length <= maxLength) {
    return excerpt
  }
  return excerpt.slice(0, Math.max(1, maxLength - 1)).trimEnd() + '…'
}

function cleanInlineMarkdown(line: string): string {
  return line
    .replace(/^>\s*/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+\.\s+/, '')
    .replace(/`[^`]*`/g, ' ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .replace(/\$[^$\n]+\$/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function escapeXml(xmlText: string): string {
  return xmlText
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export interface SitemapXmlOptions {
  includeBlogList?: boolean
  blogSlugs?: readonly string[]
}

/**
 * 生成站点地图 XML：固定收录 `/` 与 `/projects`，按实际公开内容收录 `/blog` 与去重后的公开文章路径，
 * 省略不可核实的 `<lastmod>`、`<priority>` 与 `<changefreq>`。
 */
export function createSitemapXml(
  siteOrigin: string,
  options?: SitemapXmlOptions,
): string | null {
  if (!siteOrigin) {
    return null
  }
  const paths: string[] = [...PUBLIC_SEO_PATHS]
  const validArticlePaths: string[] = []
  const seenSlugs = new Set<string>()
  for (const slug of options?.blogSlugs ?? []) {
    if (!isValidPublicBlogSlug(slug) || seenSlugs.has(slug)) {
      continue
    }
    seenSlugs.add(slug)
    const articlePath = getBlogArticleCanonicalPath(slug)
    if (articlePath) {
      validArticlePaths.push(articlePath)
    }
  }
  if (options?.includeBlogList || validArticlePaths.length > 0) {
    paths.push('/blog')
  }
  paths.push(...validArticlePaths)

  const urls = paths.map((path) => '<url><loc>' + escapeXml(siteOrigin + path) + '</loc></url>')
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.join('\n') +
    '\n</urlset>\n'
  )
}

export function createRobotsText(siteOrigin: string): string {
  if (!siteOrigin) {
    return 'User-agent: *\nDisallow: /\n'
  }
  // 管理 HTML 壳允许抓取以读取 noindex；数据访问权限继续由后端核验。
  return 'User-agent: *\nAllow: /\nDisallow: /api/v1/\n\nSitemap: ' + siteOrigin + '/sitemap.xml\n'
}

export interface LlmsTextInput {
  profile: {
    displayName: string
    headline?: string | null
    intro?: string | null
  } | null
  projects: readonly {
    title: string
    summary: string
    links?: readonly { url: string }[]
  }[]
  articles: readonly {
    slug: string | null
    title: string | null
    summary?: string | null
    status: 'DRAFT' | 'PUBLISHED'
  }[]
}

/**
 * 生成纯文本 `/llms.txt` 站点导览：仅收录匿名 PUBLIC 公开资料、代表项目与公开文章规范链接，
 * 不与 `ai_index_enabled` 耦合，也不输出任何草稿或受保护路径。
 */
export function createLlmsText(siteOrigin: string, input: LlmsTextInput): string | null {
  if (!siteOrigin) {
    return null
  }
  const displayName = input.profile?.displayName?.trim() || SEO_SITE_NAME
  const headline = input.profile?.headline?.trim() || ''
  const intro = input.profile?.intro?.trim() || ''
  const lines: string[] = [`# ${displayName}`]
  if (headline) {
    lines.push('', `> ${headline}`)
  }
  if (intro && intro !== headline) {
    lines.push('', intro)
  }

  lines.push(
    '',
    '## 站点入口',
    `- [首页](${siteOrigin}/): 个人简介、技术栈与代表项目`,
    `- [项目作品](${siteOrigin}/projects): 公开项目实践与成果`,
    `- [博客笔记](${siteOrigin}/blog): 公开技术实践、项目复盘与学习笔记`,
  )

  if (input.projects.length > 0) {
    lines.push('', '## 代表项目')
    for (const project of input.projects) {
      const title = project.title.trim()
      if (!title) {
        continue
      }
      const summary = project.summary.replace(/\s+/g, ' ').trim()
      const primaryLink = project.links?.[0]?.url?.trim()
      const label = primaryLink ? `[${title}](${primaryLink})` : title
      lines.push(summary ? `- ${label}: ${summary}` : `- ${label}`)
    }
  }

  const publicArticles = input.articles.filter(
    (article) =>
      article.status === 'PUBLISHED' &&
      Boolean(article.title?.trim()) &&
      isValidPublicBlogSlug(article.slug),
  )
  if (publicArticles.length > 0) {
    lines.push('', '## 公开文章')
    const seenSlugs = new Set<string>()
    for (const article of publicArticles) {
      const slug = article.slug!
      if (seenSlugs.has(slug)) {
        continue
      }
      seenSlugs.add(slug)
      const articlePath = getBlogArticleCanonicalPath(slug)
      if (!articlePath) {
        continue
      }
      const title = article.title!.trim()
      const summary = (article.summary ?? '').replace(/\s+/g, ' ').trim()
      const url = siteOrigin + articlePath
      lines.push(summary ? `- [${title}](${url}): ${summary}` : `- [${title}](${url})`)
    }
  }

  return lines.join('\n') + '\n'
}
