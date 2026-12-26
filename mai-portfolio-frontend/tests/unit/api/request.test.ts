import { afterEach, describe, expect, it, vi } from 'vitest'
import { ofetch } from 'ofetch'
import {
  ApiRequestError,
  DEFAULT_API_TIMEOUT_MS,
  LONG_API_TIMEOUT_MS,
  requestApi,
} from '../../../app/api/request'
import { useAssetApi } from '../../../app/api/assets'
import { useBlogApi } from '../../../app/api/blogs'
import { shouldRefreshCatalog, useAgentSettingsApi } from '../../../app/api/agentSettings'
import { createKnowledgeAdminApi } from '../../../app/api/knowledgeAdmin'

const authRequestMock = vi.hoisted(() => vi.fn())

vi.mock('#app', () => ({
  useNuxtApp: () => ({ runWithContext: (fn: () => unknown) => fn() }),
  useFetch: vi.fn(),
  clearNuxtData: vi.fn(),
}))

vi.mock('../../../app/composables/useAuthState', () => ({
  useAuthState: () => ({
    request: authRequestMock,
    download: vi.fn(),
    ensureSession: vi.fn(),
    canAccess: () => true,
  }),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  authRequestMock.mockReset()
})

describe('requestApi', () => {
  it.each([
    ['deleteProvider', 'providers'],
    ['deleteModel', 'models'],
  ] as const)('通过管理员目录接口执行 %s', async (method, resource) => {
    await useAgentSettingsApi()[method](17)
    expect(authRequestMock).toHaveBeenCalledWith(
      '/api/v1/admin/agent/settings/catalog/' + resource + '/17',
      { method: 'DELETE' },
      'owner',
      expect.any(String),
    )
  })

  it.each([
    [null, 'AI_SETTINGS_MODEL_IN_ROUTE', true],
    [null, 'AI_SETTINGS_PROVIDER_HAS_MODELS', true],
    [409, 'AI_SETTINGS_CONFLICT', true],
    [404, 'AI_SETTINGS_NOT_FOUND', true],
    [503, 'AI_SETTINGS_UNAVAILABLE', false],
  ] as const)('按目录删除错误 %s %s 判断是否刷新', (status, code, refresh) => {
    expect(shouldRefreshCatalog(new ApiRequestError('删除失败', status, code))).toBe(refresh)
  })

  it.each([401, 403, 429])(
    'extracts a business message from a real rejected HTTP %i response',
    async (status) => {
      const message = `业务错误-${status}`
      vi.stubGlobal(
        '$fetch',
        ofetch.create(
          {},
          {
            fetch: async () =>
              new Response(JSON.stringify({ code: 'REJECTED', message, data: null, details: [] }), {
                status,
                headers: { 'Content-Type': 'application/json' },
              }),
          },
        ),
      )
      await expect(requestApi('/api/v1/auth/session', { method: 'GET' }, '请求失败')).rejects.toThrow(
        message,
      )
      await expect(
        requestApi('/api/v1/auth/session', { method: 'GET' }, '请求失败'),
      ).rejects.toMatchObject({ status, code: 'REJECTED' })
    },
  )

  it('uses a safe fallback for network and non-envelope errors', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockRejectedValue(new Error('private upstream address')))
    await expect(requestApi('/api/v1/auth/session', {}, '服务暂时不可用')).rejects.toThrow(
      '服务暂时不可用',
    )
    vi.stubGlobal(
      '$fetch',
      vi.fn().mockRejectedValue({ data: { message: 'private exception details' } }),
    )
    await expect(requestApi('/api/v1/auth/session', {}, '服务暂时不可用')).rejects.toThrow(
      '服务暂时不可用',
    )
  })

  it('does not automatically retry rejected writes', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            code: 'INTERNAL_ERROR',
            message: '服务暂时不可用',
            data: null,
            details: [],
          }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        ),
    )
    vi.stubGlobal('$fetch', ofetch.create({}, { fetch }))
    await expect(requestApi('/api/v1/auth/session', { method: 'POST' }, '请求失败')).rejects.toThrow(
      '服务暂时不可用',
    )
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('exposes typed status and code without exposing upstream error details', () => {
    const error = new ApiRequestError('请求失败', 403, 'CSRF_INVALID')
    expect(error).toBeInstanceOf(Error)
    expect(error.status).toBe(403)
    expect(error.code).toBe('CSRF_INVALID')
  })

  it('applies bounded default timeout and honors long-running timeout without premature abort', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ code: 'OK', data: { ok: true }, details: [] })
    vi.stubGlobal('$fetch', fetchSpy)
    await requestApi('/api/v1/profile', { method: 'GET' }, '读取失败')
    expect(fetchSpy).toHaveBeenLastCalledWith(
      '/api/v1/profile',
      expect.objectContaining({ timeout: DEFAULT_API_TIMEOUT_MS, retry: 0 }),
    )

    // 真实 ofetch 延迟响应：显式传入 LONG_API_TIMEOUT_MS 时延迟响应可正常完成，不被短超时截断。
    vi.stubGlobal(
      '$fetch',
      ofetch.create(
        {},
        {
          fetch: async () => {
            await new Promise((resolve) => setTimeout(resolve, 40))
            return new Response(
              JSON.stringify({ code: 'OK', message: 'ok', data: { done: true }, details: [] }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            )
          },
        },
      ),
    )
    const delayed = await requestApi<{ done: boolean }>(
      '/api/v1/admin/knowledge/sync/reconcile',
      { method: 'POST', timeout: LONG_API_TIMEOUT_MS },
      '对账失败',
    )
    expect(delayed.data).toEqual({ done: true })
  })

  it('passes LONG_API_TIMEOUT_MS for upload, blog import, model test, reconcile and backfill', async () => {
    authRequestMock.mockResolvedValue({ id: 1 })
    const file = new File(['hello'], 'note.md', { type: 'text/markdown' })

    await useAssetApi().upload(file, 'IMAGE')
    expect(authRequestMock).toHaveBeenLastCalledWith(
      '/api/v1/assets',
      expect.objectContaining({ method: 'POST', timeout: LONG_API_TIMEOUT_MS }),
      expect.any(String),
      expect.any(String),
    )

    await useBlogApi().importDocument(file, [], false, 'req-long-1')
    expect(authRequestMock).toHaveBeenLastCalledWith(
      '/api/v1/blogs/imports',
      expect.objectContaining({ method: 'POST', timeout: LONG_API_TIMEOUT_MS }),
      expect.any(String),
      expect.any(String),
    )

    await useAgentSettingsApi().testModel(9)
    expect(authRequestMock).toHaveBeenLastCalledWith(
      '/api/v1/admin/agent/settings/catalog/models/9/test',
      expect.objectContaining({ method: 'POST', timeout: LONG_API_TIMEOUT_MS }),
      expect.any(String),
      expect.any(String),
    )

    const knowledgeApi = createKnowledgeAdminApi(authRequestMock)
    await knowledgeApi.reconcile({ dryRun: false })
    expect(authRequestMock).toHaveBeenLastCalledWith(
      '/api/v1/admin/knowledge/sync/reconcile',
      expect.objectContaining({ method: 'POST', timeout: LONG_API_TIMEOUT_MS }),
      expect.any(String),
      expect.any(String),
    )

    await knowledgeApi.backfill({ dryRun: false })
    expect(authRequestMock).toHaveBeenLastCalledWith(
      '/api/v1/admin/knowledge/sync/backfill',
      expect.objectContaining({ method: 'POST', timeout: LONG_API_TIMEOUT_MS }),
      expect.any(String),
      expect.any(String),
    )
  })

  it('passes LONG_API_TIMEOUT_MS for blog create and saveContent', async () => {
    authRequestMock.mockResolvedValue({ id: 42 })
    const blogApi = useBlogApi()

    const createBody = {
      requestId: 'req-create-1',
      tagIds: [1],
      slug: 'remote-images-post',
      title: '含外链图片的文章',
      summary: '摘要',
      content: '![图](https://example.com/a.png)',
      allowDownload: true,
      remoteRightsConfirmed: true,
    }
    await blogApi.create(createBody)
    expect(authRequestMock).toHaveBeenLastCalledWith(
      '/api/v1/blogs',
      expect.objectContaining({
        method: 'POST',
        body: createBody,
        timeout: LONG_API_TIMEOUT_MS,
      }),
      expect.any(String),
      expect.any(String),
    )

    const saveBody = {
      revision: 2,
      requestId: 'req-save-1',
      content: '![图](https://example.com/b.png)',
      remoteRightsConfirmed: true,
    }
    await blogApi.saveContent(42, saveBody)
    expect(authRequestMock).toHaveBeenLastCalledWith(
      '/api/v1/blogs/42',
      expect.objectContaining({
        method: 'PATCH',
        body: saveBody,
        timeout: LONG_API_TIMEOUT_MS,
      }),
      expect.any(String),
      expect.any(String),
    )
  })
})
