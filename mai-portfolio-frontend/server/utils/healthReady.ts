import { HEALTH_READY_TIMEOUT_MS, normalizeBackendUrl, type ServerFetchLike } from './publicContent'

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
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    /timeout|aborted/i.test(message)
  )
}

function isValidProfileEnvelope(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') {
    return false
  }
  const envelope = payload as ProfileEnvelope
  return (
    envelope.code === 'OK' &&
    typeof envelope.data === 'object' &&
    envelope.data !== null &&
    !Array.isArray(envelope.data)
  )
}

/**
 * 校验 Nuxt 进程与后端公开接口的连通及响应有效性：
 * 仅接受 HTTP 200、code === 'OK' 且 data 非空对象；异常与超时一律返回脱敏 503，绝不泄露后端地址或堆栈。
 */
export async function checkBackendReadiness(
  backendUrl: string,
  fetchImpl: ServerFetchLike = $fetch,
  timeoutMs = HEALTH_READY_TIMEOUT_MS,
): Promise<HealthReadyResult> {
  const baseUrl = normalizeBackendUrl(backendUrl)
  if (!baseUrl) {
    return { ok: false, statusCode: 503, body: { status: 'unavailable', reason: 'backend_unreachable' } }
  }
  try {
    const payload = await fetchImpl<unknown>(`${baseUrl}/api/v1/profile`, {
      timeout: timeoutMs,
      retry: 0,
    })
    if (!isValidProfileEnvelope(payload)) {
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
