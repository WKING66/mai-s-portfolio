import { describe, expect, it, vi } from 'vitest'
import { checkBackendReadiness } from '../../../server/utils/healthReady'

describe('checkBackendReadiness', () => {
  it('returns 200 ok only when backend /api/v1/profile responds with HTTP 200, code OK and valid profile fields', async () => {
    const rawFetchMock = vi.fn().mockResolvedValue({
      status: 200,
      _data: {
        code: 'OK',
        data: { displayName: '阿霾', headline: 'Java 与 AI', intro: '个人介绍' },
      },
    })
    const result = await checkBackendReadiness('http://127.0.0.1:9333/', rawFetchMock, 2000)
    expect(result).toEqual({ ok: true, statusCode: 200, body: { status: 'ok' } })
    expect(rawFetchMock).toHaveBeenCalledWith('http://127.0.0.1:9333/api/v1/profile', {
      timeout: 2000,
      retry: 0,
      ignoreResponseError: true,
    })
  })

  it.each([202, 204, 302, 500, 503])(
    'rejects non-200 HTTP status %i even when payload looks valid',
    async (status) => {
      const rawFetchMock = vi.fn().mockResolvedValue({
        status,
        _data: { code: 'OK', data: { displayName: '阿霾', headline: 'Java 与 AI' } },
      })
      const result = await checkBackendReadiness('http://internal-backend:9333', rawFetchMock)
      expect(result).toEqual({
        ok: false,
        statusCode: 503,
        body: { status: 'unavailable', reason: 'backend_invalid_response' },
      })
      expect(JSON.stringify(result.body)).not.toContain('internal-backend')
    },
  )

  it.each([
    { code: 'INTERNAL_ERROR', data: null },
    { code: 'OK', data: null },
    { code: 'OK', data: [] },
    { code: 'OK', data: {} },
    { code: 'OK', data: { displayName: '   ' } },
    { code: 'OK', data: { displayName: 123 } },
    { code: 'OK', data: { displayName: '阿霾', headline: 42 } },
    { code: 'OK', data: { displayName: '阿霾', intro: { nested: true } } },
    null,
  ])('returns 503 unavailable when profile envelope or fields are invalid: %o', async (payload) => {
    const rawFetchMock = vi.fn().mockResolvedValue({ status: 200, _data: payload })
    const result = await checkBackendReadiness('http://internal-backend:9333', rawFetchMock)
    expect(result).toEqual({
      ok: false,
      statusCode: 503,
      body: { status: 'unavailable', reason: 'backend_invalid_response' },
    })
    expect(JSON.stringify(result.body)).not.toContain('internal-backend')
  })

  it('returns 503 backend_timeout on timeout without leaking backend URL or stack trace', async () => {
    const timeoutError = new Error('Request to http://secret-backend:9333 timed out')
    timeoutError.name = 'TimeoutError'
    const rawFetchMock = vi.fn().mockRejectedValue(timeoutError)
    const result = await checkBackendReadiness('http://secret-backend:9333', rawFetchMock)
    expect(result).toEqual({
      ok: false,
      statusCode: 503,
      body: { status: 'unavailable', reason: 'backend_timeout' },
    })
    expect(JSON.stringify(result.body)).not.toContain('secret-backend')
  })

  it('returns 503 backend_unreachable on network failure without leaking upstream details', async () => {
    const rawFetchMock = vi
      .fn()
      .mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.9:9333 token=abc'))
    const result = await checkBackendReadiness('http://10.0.0.9:9333', rawFetchMock)
    expect(result).toEqual({
      ok: false,
      statusCode: 503,
      body: { status: 'unavailable', reason: 'backend_unreachable' },
    })
    expect(JSON.stringify(result.body)).not.toMatch(/10\.0\.0\.9|token=abc|ECONNREFUSED/)
  })
})
