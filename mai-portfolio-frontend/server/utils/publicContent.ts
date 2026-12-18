import { isValidPublicBlogSlug } from '../../shared/utils/seo'

export const PUBLIC_BLOG_PAGE_SIZE = 12
const MAX_PUBLIC_BLOG_PAGES = 500
export const SERVER_PUBLIC_FETCH_TIMEOUT_MS = 3_000
export const HEALTH_READY_TIMEOUT_MS = 2_000

interface ApiEnvelope<T> {
  code: string
  data: T | null
}

export interface ServerPublicBlogItem {
  slug: string | null
  title: string | null
  summary: string | null
  status: 'DRAFT' | 'PUBLISHED'
  stage?: 'DRAFT' | 'PUBLISHED'
}

interface ServerPublicBlogPage {
  view: string
  page: number
  size: number
  total: number
  items: ServerPublicBlogItem[]
}

export interface ServerPublicProfile {
  displayName: string
  headline: string
  intro: string
}

export interface ServerPublicProjectItem {
  title: string
  summary: string
  links: { url: string }[]
}

interface ServerPublicProjectPage {
  view: string
  page: number
  size: number
  total: number
  items: ServerPublicProjectItem[]
}

export type ServerFetchLike = <T>(
  url: string,
  options?: {
    query?: Record<string, string | number>
    timeout?: number
    retry?: number
  },
) => Promise<T>

/** 规范化后端内网基地址，去除末尾斜杠。 */
export function normalizeBackendUrl(backendUrl: string): string {
  return backendUrl.trim().replace(/\/+$/, '')
}

function assertValidPublicBlogPage(
  response: ApiEnvelope<ServerPublicBlogPage> | null | undefined,
  expectedPage: number,
  expectedTotal: number | null,
): ServerPublicBlogPage {
  if (!response || response.code !== 'OK' || !response.data) {
    throw new Error('Invalid blog page envelope')
  }
  const pageData = response.data
  const validShape =
    pageData.view === 'PUBLIC' &&
    pageData.page === expectedPage &&
    pageData.size === PUBLIC_BLOG_PAGE_SIZE &&
    Number.isSafeInteger(pageData.total) &&
    pageData.total >= 0 &&
    Array.isArray(pageData.items)
  if (!validShape) {
    throw new Error('Unexpected blog page view or pagination metadata')
  }
  if (expectedTotal !== null && pageData.total !== expectedTotal) {
    throw new Error('Public blog total changed during pagination')
  }
  return pageData
}

function assertCompletePageCount(
  pageData: ServerPublicBlogPage,
  page: number,
  totalPages: number,
  seenRawCount: number,
): void {
  const isLastPage = page === totalPages
  if (!isLastPage && pageData.items.length !== PUBLIC_BLOG_PAGE_SIZE) {
    throw new Error('Incomplete intermediate blog page')
  }
  if (isLastPage && seenRawCount + pageData.items.length !== pageData.total) {
    throw new Error('Final blog page did not match expected total')
  }
}

function isPublishedPublicBlogItem(item: ServerPublicBlogItem): boolean {
  const publishedStage = item.stage === undefined || item.stage === 'PUBLISHED'
  return item.status === 'PUBLISHED' && publishedStage && isValidPublicBlogSlug(item.slug)
}

/**
 * 匿名翻页拉取全部公开文章（强制 `view=PUBLIC`、无凭据、不走 AI 目录接口）。
 * 严格核对固定页大小、跨页 `total` 一致性与每页完整条数；任何上游失败或残缺分页直接抛出，
 * 确保 `/sitemap.xml` 与 `/llms.txt` 返回可重试 503 而绝不以 200 发布残缺结果。
 */
export async function fetchAllPublicBlogs(
  backendUrl: string,
  fetchImpl: ServerFetchLike = $fetch,
  timeoutMs = SERVER_PUBLIC_FETCH_TIMEOUT_MS,
): Promise<ServerPublicBlogItem[]> {
  const baseUrl = normalizeBackendUrl(backendUrl)
  const collected: ServerPublicBlogItem[] = []
  let page = 1
  let expectedTotal: number | null = null
  let seenRawCount = 0

  while (page <= MAX_PUBLIC_BLOG_PAGES) {
    const response = await fetchImpl<ApiEnvelope<ServerPublicBlogPage>>(`${baseUrl}/api/v1/blogs`, {
      query: { view: 'PUBLIC', page, size: PUBLIC_BLOG_PAGE_SIZE },
      timeout: timeoutMs,
      retry: 0,
    })
    const pageData = assertValidPublicBlogPage(response, page, expectedTotal)
    expectedTotal = pageData.total
    const totalPages = Math.ceil(pageData.total / PUBLIC_BLOG_PAGE_SIZE)
    if (totalPages > MAX_PUBLIC_BLOG_PAGES) {
      throw new Error('Public blog pagination exceeded safety cap')
    }
    if (totalPages === 0) {
      if (pageData.items.length !== 0) {
        throw new Error('Non-empty items returned for zero total')
      }
      return []
    }
    assertCompletePageCount(pageData, page, totalPages, seenRawCount)
    seenRawCount += pageData.items.length
    collected.push(...pageData.items.filter(isPublishedPublicBlogItem))
    if (page >= totalPages) {
      return collected
    }
    page += 1
  }
  throw new Error('Public blog pagination did not terminate within safety cap')
}

/** 匿名读取公开资料；用于 `/llms.txt` 身份说明。 */
export async function fetchPublicProfile(
  backendUrl: string,
  fetchImpl: ServerFetchLike = $fetch,
  timeoutMs = SERVER_PUBLIC_FETCH_TIMEOUT_MS,
): Promise<ServerPublicProfile> {
  const baseUrl = normalizeBackendUrl(backendUrl)
  const response = await fetchImpl<ApiEnvelope<ServerPublicProfile>>(`${baseUrl}/api/v1/profile`, {
    timeout: timeoutMs,
    retry: 0,
  })
  if (!response || response.code !== 'OK' || !response.data || typeof response.data !== 'object') {
    throw new Error('Invalid profile response')
  }
  return response.data
}

/** 匿名读取首页代表公开项目（强制 `view=PUBLIC`）。 */
export async function fetchPublicFeaturedProjects(
  backendUrl: string,
  fetchImpl: ServerFetchLike = $fetch,
  timeoutMs = SERVER_PUBLIC_FETCH_TIMEOUT_MS,
): Promise<ServerPublicProjectItem[]> {
  const baseUrl = normalizeBackendUrl(backendUrl)
  const response = await fetchImpl<ApiEnvelope<ServerPublicProjectPage>>(
    `${baseUrl}/api/v1/projects`,
    {
      query: { view: 'PUBLIC', page: 1, size: 6 },
      timeout: timeoutMs,
      retry: 0,
    },
  )
  if (
    !response ||
    response.code !== 'OK' ||
    !response.data ||
    response.data.view !== 'PUBLIC' ||
    !Array.isArray(response.data.items)
  ) {
    throw new Error('Invalid public projects response')
  }
  return response.data.items
}
