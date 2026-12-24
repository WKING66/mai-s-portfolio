import { HEALTH_READY_TIMEOUT_MS, normalizeBackendUrl } from './publicContent'

export type HealthReadyResult =
  | { ok: true; statusCode: 200; body: { status: 'ok' } }
  | {
      ok: false
      statusCode: 503
      body: {
        status: 'unavailable'
        reason: 'backend_timeout' | 'backend_unreachable' | 'backend_invalid_response'
      }
    }

export interface ServerRawResponseLike {
  status: number
  _data?: unknown
}

export type ServerRawFetchLike = (
  url: string,
  options?: {
    timeout?: number
    retry?: number
    ignoreResponseError?: boolean
  },
) => Promise<ServerRawResponseLike>

interface ProfileEnvelope {
  code?: unknown
  data?: unknown
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false
  }
  const name = 'name' in error && typeof error.name === 'string' ? error.name : ''
  const message = 'message' in error && typeof error.message === 'string' ? error.message : ''
  return name === 'TimeoutError' || name === 'AbortError' || /timeout|aborted/i.test(message)
}

function hasValidProfileFields(data: Record<string, unknown>): boolean {
  const displayName = data.displayName
  if (typeof displayName !== 'string' || !displayName.trim()) {
    return false
  }
  const validHeadline = data.headline === undefined || typeof data.headline === 'string'
  const validIntro = data.intro === undefined || typeof data.intro === 'string'
  return validHeadline && validIntro
}

function isValidProfileEnvelope(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') {
    return false
  }
  const envelope = payload as ProfileEnvelope
  if (
    envelope.code !== 'OK' ||
    typeof envelope.data !== 'object' ||
    envelope.data === null ||
    Array.isArray(envelope.data)
  ) {
    return false
  }
  return hasValidProfileFields(envelope.data as Record<string, unknown>)
}

/**
 * 校验 Nuxt 进程与后端公开接口的连通及响应有效性：
 * 必须读取原始 HTTP 状态码并仅接受 HTTP 200、`code === 'OK'` 且 `data` 含有效公开资料字段；
 * 任何非 200、空对象、字段异常或超时一律返回脱敏 503，绝不泄露后端地址或堆栈。
 */
export async function checkBackendReadiness(
  backendUrl: string,
  rawFetchImpl: ServerRawFetchLike = (url, options) => $fetch.raw(url, options),
  timeoutMs = HEALTH_READY_TIMEOUT_MS,
): Promise<HealthReadyResult> {
  const baseUrl = normalizeBackendUrl(backendUrl)
  if (!baseUrl) {
    return {
      ok: false,
      statusCode: 503,
      body: { status: 'unavailable', reason: 'backend_unreachable' },
    }
  }
  try {
    const response = await rawFetchImpl(`${baseUrl}/api/v1/profile`, {
      timeout: timeoutMs,
      retry: 0,
      ignoreResponseError: true,
    })
    if (response.status !== 200 || !isValidProfileEnvelope(response._data)) {
      return {
        ok: false,
        statusCode: 503,
        body: { status: 'unavailable', reason: 'backend_invalid_response' },
      }
    }
    return { ok: true, statusCode: 200, body: { status: 'ok' } }
  } catch (error) {
    const reason = isTimeoutError(error) ? 'backend_timeout' : 'backend_unreachable'
    return { ok: false, statusCode: 503, body: { status: 'unavailable', reason } }
  }
}
