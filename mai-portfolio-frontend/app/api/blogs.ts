import { createError, useFetch, useNuxtApp } from '#app'
import { toValue, type MaybeRefOrGetter } from 'vue'
import { useAuthState } from '../composables/useAuthState'
import {
  ApiRequestError,
  LONG_API_TIMEOUT_MS,
  publicFetchTimeoutMs,
  requestDownload,
  requestApi,
} from './request'
import type { ApiResponse } from './types'
import { AUTH_ACCESS } from '../constants/auth'
import type { KnowledgeVisibilityCode } from './knowledgeAdmin'
import { invalidateBlogPublicCache } from '../utils/blog/publicCache'
import { hasUnresolvedPublicResource } from '../utils/blog/publicResourceGuard'
import {
  BLOG_DOWNLOAD_URL_RELEASE_DELAY_MS,
  BLOG_PAGE_SIZE,
  BLOG_FIRST_PAGE,
  BLOG_VIEW,
  BLOG_PUBLIC_CACHE_PREFIX,
} from '../constants/blogs'
export const BLOG_PATH = '/api/v1/blogs'
const BLOG_HTTP_STATUS = {
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  REQUEST_TIMEOUT: 408,
  CONFLICT: 409,
} as const
/** 文档导入协议码与状态收口在 API 层，供导入重试策略判断是否可安全更换 requestId。 */
export const BLOG_IMPORT_PROTOCOL = {
  CONFLICT_CODE: 'DATA_CONFLICT',
  REQUEST_TIMEOUT_STATUS: BLOG_HTTP_STATUS.REQUEST_TIMEOUT,
  CONFLICT_STATUS: BLOG_HTTP_STATUS.CONFLICT,
} as const

function publicArticlePath(slug: string): string {
  return BLOG_PATH + '/by-slug/' + encodeURIComponent(slug)
}

/** 公开文章缓存校验所需的最小 Nuxt 上下文。 */
export interface PublicBlogCacheContext {
  isHydrating?: boolean
  payload: { data: Record<string, unknown> }
}

/** 公开文章详情的 Nuxt 缓存键。 */
export function publicBlogCacheKey(slug: string): string {
  return BLOG_PUBLIC_CACHE_PREFIX + 'article:' + slug
}

/**
 * 仅在首次 SSR 水合时复用已校验的公开文章；
 * 客户端再次导航进入文章页时返回 undefined，强制向公开接口复核文章可见性，
 * 避免已下架或撤回的历史来源继续展示旧正文。
 */
export function getPublicBlogCachedData(
  cacheKey: string,
  nuxtApp: PublicBlogCacheContext,
): ApiResponse<PublicBlog> | undefined {
  if (!nuxtApp.isHydrating) {
    return undefined
  }
  return nuxtApp.payload.data[cacheKey] as ApiResponse<PublicBlog> | undefined
}

/** 公开文章详情返回 404/403 时生成对应的致命路由错误配置。 */
export function toPublicBlogVisibilityError(error: { statusCode?: number } | null | undefined): {
  statusCode: (typeof BLOG_HTTP_STATUS)[keyof typeof BLOG_HTTP_STATUS]
  statusMessage: string
  fatal: true
} | null {
  if (error?.statusCode === BLOG_HTTP_STATUS.NOT_FOUND) {
    return {
      statusCode: BLOG_HTTP_STATUS.NOT_FOUND,
      statusMessage: '文章不存在或未公开',
      fatal: true,
    }
  }
  if (error?.statusCode === BLOG_HTTP_STATUS.FORBIDDEN) {
    return {
      statusCode: BLOG_HTTP_STATUS.FORBIDDEN,
      statusMessage: '你没有访问此文章的权限',
      fatal: true,
    }
  }
  return null
}

/**
 * 读取公开博客正文。
 * 保留首次 SSR 水合的数据复用；客户端再次访问时向公开接口重新校验可见性。
 */
export function usePublicBlogArticle(articleSlug: MaybeRefOrGetter<string>) {
  return useFetch<ApiResponse<PublicBlog>>(() => publicArticlePath(toValue(articleSlug)), {
    key: () => publicBlogCacheKey(toValue(articleSlug)),
    transform(response) {
      // 草稿、缺失正文或泄漏未解析内部资源目标在进入 SSR payload 前拦截，避免错误投影落入公开渲染或缓存；
      // 仅按 Markdown AST 检查真实链接/图片/引用定义，不误杀正文、代码块、行内代码或公式中的协议字面量。
      if (
        response.data?.status !== 'PUBLISHED' ||
        response.data.stage !== 'PUBLISHED' ||
        'resources' in response.data ||
        typeof response.data.content !== 'string' ||
        hasUnresolvedPublicResource(response.data.content)
      ) {
        throw createError({ statusCode: BLOG_HTTP_STATUS.NOT_FOUND })
      }
      return response
    },
    getCachedData: (cacheKey, nuxtApp, { cause }) =>
      cause === 'initial' ? getPublicBlogCachedData(cacheKey, nuxtApp) : undefined,
    // 每次客户端进入都向公开端点复核；绕开浏览器 HTTP 缓存并限制 SSR 等待。
    $fetch: globalThis.$fetch,
    credentials: 'omit',
    cache: 'no-store',
    timeout: publicFetchTimeoutMs(),
    retry: 0,
  })
}

export async function reportBlogView(slug: string): Promise<number | null> {
  const response = await requestApi<number>(
    publicArticlePath(slug) + '/views',
    { method: 'POST', credentials: 'same-origin' },
    '文章浏览量上报失败',
  )
  return response.data
}
/** resourceUrl 是同源访问入口，正文仅引用稳定 UUID。 */
export interface DocumentResource {
  bindingStatus: DocumentResource['status']
  key: string
  type: 'IMAGE' | 'ATTACHMENT'
  status: 'READY' | 'INVALID' | 'FETCH_FAILED'
  assetId: number | null
  resourceUrl: string | null
  originalUri: string | null
  /** 管理端资源诊断；历史记录可能为空，公开投影不返回原因。 */
  errorMessage?: string | null
  filename?: string | null
  contentType?: string | null
}
export interface BlogTag {
  id: number
  name: string
  slug: string
  kind: 'TOPIC' | 'TECH'
}
export interface BlogCard {
  id: number
  slug: string | null
  title: string | null
  summary: string | null
  status: 'DRAFT' | 'PUBLISHED'
  revision: number | null
  contentId: number
  stage: 'DRAFT' | 'PUBLISHED'
  hasDraft: boolean | null
  hasPublished: boolean
  viewCount: number
  publishedAt: string | null
}
/** 管理投影为草稿 Markdown，公开投影为已发布 Markdown；资源地址只作展示投影。 */
export interface Blog extends BlogCard {
  documentId: number
  resourcesReady: boolean
  tags: BlogTag[]
  content: string
  previewIssue: string | null
  resources: DocumentResource[]
  allowDownload: boolean
  updatedAt: string
}
export interface BlogRevisionInput {
  revision: number
  requestId: string
  /** 下架文章时可选指定是否通过同步队列彻底清理历史向量。 */
  purgeVectorPayload?: boolean
}
export interface BlogManageQuery {
  page?: number
  size?: number
  keyword?: string
  status?: BlogCard['status']
}
export interface BlogPage {
  view: string
  page: number
  size: number
  total: number
  items: BlogCard[]
}
export type PublicBlog = Pick<
  Blog,
  | 'status'
  | 'stage'
  | 'id'
  | 'slug'
  | 'contentId'
  | 'title'
  | 'summary'
  | 'content'
  | 'tags'
  | 'viewCount'
  | 'publishedAt'
  | 'updatedAt'
  | 'allowDownload'
>

export type ResourceBinding = { key: string; type: DocumentResource['type'] } & (
  { kind: 'ASSET' | 'REMOTE'; uri: string } | { kind: 'UNRESOLVED'; hint?: string }
)

export interface BlogInput {
  revision?: number
  requestId: string
  tagIds: number[]
  slug: string
  title: string
  summary: string
  content: string
  allowDownload: boolean
  resourceBindings: ResourceBinding[]
  remoteRightsConfirmed: boolean
}
export interface BlogContentInput {
  revision: number
  requestId: string
  content: string
  resourceBindings: ResourceBinding[]
  remoteRightsConfirmed: boolean
}
export interface BlogPropertiesInput {
  revision: number
  requestId: string
  slug: string
  title: string
  summary: string
  tagIds: number[]
  allowDownload: boolean
  /** 可见等级数值编码（1=L1，2=L2，3=L3）；省略时后端保留当前等级。 */
  visibilityLevel?: KnowledgeVisibilityCode
  /** 是否允许 AI 检索本文；省略时后端保留当前开关。 */
  aiIndexEnabled?: boolean
  /** 本次失去索引资格时是否彻底清理向量数据。 */
  purgeVectorPayload?: boolean
}
/** path 是相对所选 Markdown 正文的资源路径，由选择界面明确提供。 */
export interface BlogImportResource {
  file: File
  path: string
}
/** 管理、导入和公开下载复用现有 Blog API；角色差异只交给统一认证入口处理。 */
export function useBlogApi() {
  const authState = useAuthState()
  const nuxtApp = useNuxtApp()
  async function request<T>(path: string, options: Parameters<typeof $fetch>[1] = {}) {
    const requestResult = await authState.request<T>(
      path,
      options,
      AUTH_ACCESS.OWNER,
      '博客操作失败，请重试。',
    )
    if (requestResult === null) {
      throw new Error('博客操作失败，请重试。')
    }
    return requestResult
  }
  function invalidate() {
    // 写入后清理当前 Nuxt 应用的公开投影；不引入双请求或旧接口兼容层。
    invalidateBlogPublicCache(nuxtApp)
  }
  async function create(body: BlogInput) {
    // 正文含多张外链图片时后端会同步抓取并转存资产，超出默认短超时，需使用长超时避免前端提前中断。
    const blogPost = await request<Blog>(BLOG_PATH, {
      method: 'POST',
      body,
      timeout: LONG_API_TIMEOUT_MS,
    })
    invalidate()
    return blogPost
  }
  async function saveContent(id: number, body: BlogContentInput) {
    // 正文保存同样可能触发多张外链图片同步抓取与上传，沿用长超时以匹配后端处理预算。
    const post = await request<Blog>(BLOG_PATH + '/' + id, {
      method: 'PATCH',
      body,
      timeout: LONG_API_TIMEOUT_MS,
    })
    invalidate()
    return post
  }
  async function saveProperties(id: number, body: BlogPropertiesInput) {
    const post = await request<Blog>(BLOG_PATH + '/' + id + '/properties', {
      method: 'PATCH',
      body,
    })
    invalidate()
    return post
  }
  async function transition(
    id: number,
    action: 'publish' | 'unpublish' | 'restore' | 'draft',
    body: BlogRevisionInput,
  ) {
    const blogPost = await request<Blog>(BLOG_PATH + '/' + id + '/' + action, {
      method: action === 'draft' ? 'DELETE' : 'POST',
      body,
    })
    invalidate()
    return blogPost
  }
  async function remove(id: number, body: BlogRevisionInput) {
    // 删除成功是 data=null，不能使用要求非空数据的详情请求适配。
    try {
      await authState.request<null>(
        BLOG_PATH + '/' + id,
        { method: 'DELETE', body },
        AUTH_ACCESS.OWNER,
        '文章删除失败，请重试。',
      )
    } catch (cause) {
      // 删除响应丢失后重试可能为404：目标已不存在，同样清理旧公开缓存。
      if (!(cause instanceof ApiRequestError && cause.status === BLOG_HTTP_STATUS.NOT_FOUND)) {
        throw cause
      }
    }
    invalidate()
  }
  async function importDocument(
    file: File,
    resources: BlogImportResource[],
    rights: boolean,
    requestId: string,
  ) {
    // 1. file 是正文；每个 resources part 的 filename 是相对正文目录的路径，不能只发叶子名称。
    const body = new FormData()
    body.append('file', file)
    body.append('requestId', requestId)
    body.append('remoteRightsConfirmed', String(rights))
    // 2. HTTP 层只序列化已确定的路径，不猜文件夹层级；服务端负责安全校验和资源绑定。
    resources.forEach(({ file, path }) => body.append('resources', file, path))
    return request<Blog>(BLOG_PATH + '/imports', {
      method: 'POST',
      body,
      timeout: LONG_API_TIMEOUT_MS,
    })
  }
  async function download(id: number, includeResources: boolean, manage = false) {
    // 公开下载无需会话，管理导出仍交给统一 OWNER 拦截器。
    const path = BLOG_PATH + '/' + id + '/export'
    const options = {
      query: { includeResources, view: manage ? BLOG_VIEW.MANAGE : BLOG_VIEW.PUBLIC },
    }
    const message = '文章导出失败，请重试。'
    const requestResult = manage
      ? await authState.download(path, options, AUTH_ACCESS.OWNER, message)
      : await requestDownload(path, options, message)
    // 2. 当前浏览器先接收完整 Blob 再触发保存；后端流式输出不等于前端边接收边落盘。
    const downloadUrl = URL.createObjectURL(requestResult.blob)
    const downloadLink = document.createElement('a')
    downloadLink.href = downloadUrl
    downloadLink.download = requestResult.filename
    // 3. 将下载链接接入文档再触发，兼容不处理游离节点点击的浏览器；隐藏节点不影响布局。
    downloadLink.hidden = true
    document.body.append(downloadLink)
    try {
      downloadLink.click()
    } finally {
      downloadLink.remove()
      setTimeout(() => URL.revokeObjectURL(downloadUrl), BLOG_DOWNLOAD_URL_RELEASE_DELAY_MS)
    }
  }
  return {
    list: ({
      page = BLOG_FIRST_PAGE,
      size = BLOG_PAGE_SIZE,
      keyword = '',
      status,
    }: BlogManageQuery = {}) =>
      request<BlogPage>(BLOG_PATH, {
        query: {
          view: BLOG_VIEW.MANAGE,
          page,
          size,
          ...(keyword.trim() ? { keyword: keyword.trim() } : {}),
          ...(status ? { status } : {}),
        },
      }),
    get: (id: number) => request<Blog>(BLOG_PATH + '/' + id + '?view=MANAGE'),
    create,
    saveContent,
    saveProperties,
    transition,
    remove,
    tags: () => request<BlogTag[]>('/api/v1/tags'),
    importDocument,
    download,
  }
}
