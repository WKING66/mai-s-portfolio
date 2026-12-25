import type { ApiResponse } from './types'

export const BLOG_WRITE_PROTOCOL = {
  conflict: 409,
  slugConflict: 'BLOG_SLUG_CONFLICT',
  clientErrorStart: 400,
  serverErrorStart: 500,
} as const

const SUCCESS_CODE = 'OK'

/** 普通 JSON 接口的默认有界超时，避免后端挂起时请求长期占满连接；流式请求不经由此入口。 */
export const DEFAULT_API_TIMEOUT_MS = 10_000

/** 长耗时管理操作（文件上传、博客创建与正文保存、文档导入、模型连通探测、知识索引对账与补录）的独立超时上限。 */
export const LONG_API_TIMEOUT_MS = 120_000

/** 公开页 SSR 读取的短超时上限，防止首屏渲染被慢上游拖死；超时按失败处理而非伪装为空数据。 */
export const SSR_PUBLIC_FETCH_TIMEOUT_MS = 3_000

export function publicFetchTimeoutMs(): number {
  return import.meta.server ? SSR_PUBLIC_FETCH_TIMEOUT_MS : DEFAULT_API_TIMEOUT_MS
}

/** 保留稳定状态和业务码供鉴权处理，不向界面暴露原始 FetchError。 */
export class ApiRequestError extends Error {
  constructor(
    message: string,
    public readonly status: number | null,
    public readonly code: string | null,
    public readonly taskId?: number,
  ) {
    super(message)
    this.name = 'ApiRequestError'
  }
}

function hasResponseCode(value: unknown): value is { code: string } {
  return (
    typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string'
  )
}

function responseCode(value: unknown): string | null {
  return hasResponseCode(value) && 'details' in value && Array.isArray(value.details)
    ? value.code
    : null
}

/** 只展示服务端统一响应中的业务提示，网络错误不向界面泄露请求地址等细节。 */
function responseMessage(value: unknown, fallbackMessage: string): string {
  if (
    hasResponseCode(value) &&
    'message' in value &&
    typeof value.message === 'string' &&
    value.message.trim() &&
    'details' in value &&
    Array.isArray(value.details)
  ) {
    return value.message
  }
  return fallbackMessage
}

function importTaskId(payload: unknown) {
  if (!hasResponseCode(payload) || !('taskId' in payload)) {
    return
  }
  const id = payload.taskId
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : undefined
}

function fetchErrorStatus(error: unknown): number | null {
  return typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    typeof error.statusCode === 'number'
    ? error.statusCode
    : null
}

/** Nuxt 内置请求入口：同时处理非 2xx 的 FetchError 和统一响应中的业务失败。 */
export async function requestApi<T>(
  path: string,
  options: Parameters<typeof $fetch>[1],
  fallbackMessage: string,
): Promise<ApiResponse<T>> {
  // 1. 使用统一请求入口且关闭自动重试并附加默认有界超时，避免写操作重复执行或长挂起。
  let response: ApiResponse<T>
  try {
    response = await $fetch<ApiResponse<T>>(path, {
      timeout: DEFAULT_API_TIMEOUT_MS,
      ...options,
      retry: 0,
    })
  } catch (error: unknown) {
    // 2. 提取稳定 HTTP 状态与业务码；界面只显示统一错误提示。
    const errorPayload =
      typeof error === 'object' && error !== null && 'data' in error ? error.data : undefined
    const status = fetchErrorStatus(error)
    throw new ApiRequestError(
      responseMessage(errorPayload, fallbackMessage),
      status,
      responseCode(errorPayload),
      importTaskId(errorPayload),
    )
  }
  // 3. HTTP 成功仍须核对业务码，再交给调用方使用响应数据。
  if (response.code !== SUCCESS_CODE) {
    throw new ApiRequestError(
      responseMessage(response, fallbackMessage),
      null,
      responseCode(response),
    )
  }
  return response
}

function plainFilename(disposition: string) {
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"])*)"|([^;]*))/i.exec(disposition)
  return (plain?.[1] ?? plain?.[2])?.replace(/\\(["\\])/g, '$1')
}

function dispositionFilename(disposition: string) {
  const filename = plainFilename(disposition)
  const extended = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(disposition)?.[1]
  if (extended) {
    try {
      return decodeURIComponent(extended.trim())
    } catch {
      // 无效扩展参数不阻断下载，继续使用普通文件名或容器类型兜底。
    }
  }
  return filename
}

function isDownloadFilename(filename: string | undefined): filename is string {
  return (
    !!filename?.trim() &&
    filename !== '.' &&
    filename !== '..' &&
    !Array.from(filename).some(
      (character) =>
        character === '/' ||
        character === '\\' ||
        character.charCodeAt(0) < 32 ||
        character.charCodeAt(0) === 127,
    )
  )
}

/** 优先读取 RFC 5987 的 UTF-8 文件名；普通 filename 仅作兼容，不能把编码文本当成用户文件名。 */
function downloadFilename(headers: Headers): string {
  const disposition = headers.get('content-disposition') || ''
  const filename = dispositionFilename(disposition)
  if (isDownloadFilename(filename)) {
    return filename
  }
  return headers.get('content-type')?.includes('zip') ? 'article.zip' : 'article.md'
}

/** 二进制下载仍保留统一错误码，供同一个会话拦截器处理 401/403。 */
export async function requestDownload(
  path: string,
  options: Parameters<typeof $fetch>[1],
  fallbackMessage: string,
) {
  // 1. 按 Blob 接收下载响应；错误仍由统一认证层判断。
  let response
  try {
    response = await $fetch.raw<Blob>(path, {
      ...options,
      responseType: 'blob',
      ignoreResponseError: true,
      retry: 0,
    })
  } catch {
    throw new ApiRequestError(fallbackMessage, null, null)
  }
  // 2. 下载失败时尝试读取统一 JSON 错误，无法解码则保留兜底提示。
  if (!response.ok) {
    // 错误响应也以 Blob 接收，先解码统一 JSON 错误，再交给认证层处理 401/403。
    let errorPayload: unknown
    try {
      errorPayload = JSON.parse(await response._data!.text())
    } catch {
      errorPayload = undefined
    }
    throw new ApiRequestError(
      responseMessage(errorPayload, fallbackMessage),
      response.status,
      responseCode(errorPayload),
      importTaskId(errorPayload),
    )
  }
  // 3. 校验实际文件数据并读取下载文件名，不把错误 Blob 当正文保存。
  if (!response._data) {
    throw new ApiRequestError(fallbackMessage, response.status, null)
  }
  return { blob: response._data, filename: downloadFilename(response.headers) }
}
