import { isValidPublicBlogSlug } from '../../shared/utils/seo'

const PUBLIC_BLOG_PAGE_SIZE = 12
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
): ServerPublicBlogPage {
  if (!response || response.code !== 'OK' || !response.data) {
    throw new Error('Invalid blog page envelope')
  }
  const pageData = response.data
  const validShape =
    pageData.view === 'PUBLIC' &&
    pageData.page === expectedPage &&
    Number.isSafeInteger(pageData.size) &&
    pageData.size > 0 &&
    Number.isSafeInteger(pageData.total) &&
    pageData.total >= 0 &&
    Array.isArray(pageData.items)
  if (!validShape) {
    throw new Error('Unexpected blog page view or pagination metadata')
  }
  return pageData
}

function isPublishedPublicBlogItem(item: ServerPublicBlogItem): boolean {
  const publishedStage = item.stage === undefined || item.stage === 'PUBLISHED'
  return item.status === 'PUBLISHED' && publishedStage && isValidPublicBlogSlug(item.slug)
}

/**
 * 匿名翻页拉取全部公开文章（强制 `view=PUBLIC`、无凭据、不走 AI 目录接口）。
 * 任何上游失败、视图不符或分页异常直接抛出，由调用方返回可重试 503，避免吐出残缺结果。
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

  while (page <= MAX_PUBLIC_BLOG_PAGES) {
    const response = await fetchImpl<ApiEnvelope<ServerPublicBlogPage>>(`${baseUrl}/api/v1/blogs`, {
      query: { view: 'PUBLIC', page, size: PUBLIC_BLOG_PAGE_SIZE },
      timeout: timeoutMs,
      retry: 0,
    })
    const pageData = assertValidPublicBlogPage(response, page)
    if (expectedTotal === null) {
      expectedTotal = pageData.total
    }
    const totalPages = Math.ceil(pageData.total / pageData.size)
    if (totalPages > MAX_PUBLIC_BLOG_PAGES) {
      throw new Error('Public blog pagination exceeded safety cap')
    }
    if (totalPages === 0) {
      return []
    }
    if (pageData.items.length === 0) {
      throw new Error('Empty page encountered before pagination completed')
    }
    collected.push(...pageData.items.filter(isPublishedPublicBlogItem))
    if (page >= totalPages) {
      return collected
    }
    page += 1
  }
  throw new Error('Public blog pagination did not terminate within safety cap')
}

/** 匿名读取公开资料；用于 `/llms.txt` 身份说明与就绪检查。 */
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
