import { afterEach, describe, expect, it, vi } from 'vitest'
import { ofetch } from 'ofetch'
import { ApiRequestError, DEFAULT_API_TIMEOUT_MS, requestApi } from '../../../app/api/request'

afterEach(() => vi.unstubAllGlobals())

describe('requestApi', () => {
  it.each([401, 403, 429])('extracts a business message from a real rejected HTTP %i response', async (status) => {
    const message = `业务错误-${status}`
    vi.stubGlobal('$fetch', ofetch.create({}, {
      fetch: async () => new Response(JSON.stringify({ code: 'REJECTED', message, data: null, details: [] }), {
        status, headers: { 'Content-Type': 'application/json' },
      }),
    }))
    await expect(requestApi('/api/v1/auth/session', { method: 'GET' }, '请求失败'))
      .rejects.toThrow(message)
    await expect(requestApi('/api/v1/auth/session', { method: 'GET' }, '请求失败'))
      .rejects.toMatchObject({ status, code: 'REJECTED' })
  })

  it('uses a safe fallback for network and non-envelope errors', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockRejectedValue(new Error('private upstream address')))
    await expect(requestApi('/api/v1/auth/session', {}, '服务暂时不可用')).rejects.toThrow('服务暂时不可用')
    vi.stubGlobal('$fetch', vi.fn().mockRejectedValue({ data: { message: 'private exception details' } }))
    await expect(requestApi('/api/v1/auth/session', {}, '服务暂时不可用')).rejects.toThrow('服务暂时不可用')
  })

  it('does not automatically retry rejected writes', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      code: 'INTERNAL_ERROR', message: '服务暂时不可用', data: null, details: [],
    }), { status: 500, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('$fetch', ofetch.create({}, { fetch }))
    await expect(requestApi('/api/v1/auth/session', { method: 'POST' }, '请求失败')).rejects.toThrow('服务暂时不可用')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('exposes typed status and code without exposing upstream error details', () => {
    const error = new ApiRequestError('请求失败', 403, 'CSRF_INVALID')
    expect(error).toBeInstanceOf(Error)
    expect(error.status).toBe(403)
    expect(error.code).toBe('CSRF_INVALID')
  })

  it('applies a bounded default timeout and preserves explicit caller timeout overrides', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ code: 'OK', data: { ok: true }, details: [] })
    vi.stubGlobal('$fetch', fetchSpy)
    await requestApi('/api/v1/profile', { method: 'GET' }, '读取失败')
    expect(fetchSpy).toHaveBeenLastCalledWith(
      '/api/v1/profile',
      expect.objectContaining({ timeout: DEFAULT_API_TIMEOUT_MS, retry: 0 }),
    )
    await requestApi('/api/v1/profile', { method: 'GET', timeout: 2500 }, '读取失败')
    expect(fetchSpy).toHaveBeenLastCalledWith(
      '/api/v1/profile',
      expect.objectContaining({ timeout: 2500, retry: 0 }),
    )
  })
})
