import { describe, expect, it, vi } from 'vitest'
import {
  createKnowledgeAdminApi,
  KNOWLEDGE_ADMIN_PATH,
  type KnowledgeBackfillResult,
  type KnowledgeDashboard,
  type KnowledgeDocumentIndex,
  type KnowledgeDocumentPage,
  type KnowledgeReconcileResult,
  type KnowledgeRetryResult,
  type KnowledgeVectorOverview,
  type KnowledgeVisibilityResult,
} from '../../../app/api/knowledgeAdmin'
import { AUTH_ACCESS } from '../../../app/constants/auth'

vi.mock('../../../app/composables/useAuthState', () => ({
  useAuthState: vi.fn(),
}))

describe('知识索引管理 API 封装', () => {
  it('按后端精确路径与 OWNER 权限发起查询并清理空白筛选参数', async () => {
    const page: KnowledgeDocumentPage = { page: 2, size: 20, total: 1, items: [] }
    const dashboard: KnowledgeDashboard = {
      documents: { totalDocuments: 5, syncedDocuments: 3, prohibitedDocuments: 1 },
      queueCounts: { PENDING: 1, LEASED: 0, RETRY: 0, COMPLETED: 3, TERMINAL: 1 },
      vectors: null,
    }
    const vectors: KnowledgeVectorOverview = {
      ragEnabled: true,
      status: 'AVAILABLE',
      configuredSpace: null,
      activeSpace: null,
      storedSpaces: [],
      retrievableDocuments: 3,
    }
    const doc: KnowledgeDocumentIndex = {
      id: 42,
      blogId: 9,
      title: '测试文章',
      summary: '摘要',
      status: 'PUBLISHED',
      revision: 3,
      slug: 'test-post',
      visibilityLevel: 'L1',
      aiIndexEnabled: true,
      indexBuildMode: 'IMMEDIATE',
      indexStatus: 'SYNCED',
      failureReason: null,
      updatedAt: '2026-12-01T12:00:00Z',
    }

    const request = vi
      .fn()
      .mockResolvedValueOnce(dashboard)
      .mockResolvedValueOnce(vectors)
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce(doc)

    const api = createKnowledgeAdminApi(request)

    expect(await api.overview()).toEqual(dashboard)
    expect(request).toHaveBeenNthCalledWith(
      1,
      `${KNOWLEDGE_ADMIN_PATH}/overview`,
      {},
      AUTH_ACCESS.OWNER,
      expect.any(String),
    )

    expect(await api.vectorSpace()).toEqual(vectors)
    expect(request).toHaveBeenNthCalledWith(
      2,
      `${KNOWLEDGE_ADMIN_PATH}/vector-space`,
      {},
      AUTH_ACCESS.OWNER,
      expect.any(String),
    )

    await api.documents({ page: 2, size: 20, keyword: '   ' })
    expect(request).toHaveBeenNthCalledWith(
      3,
      `${KNOWLEDGE_ADMIN_PATH}/documents`,
      { query: { page: 2, size: 20 } },
      AUTH_ACCESS.OWNER,
      expect.any(String),
    )

    await api.documents({
      page: 1,
      size: 10,
      keyword: '  rag  ',
      visibilityLevel: 'L2',
      indexStatus: 'FAILED',
    })
    expect(request).toHaveBeenNthCalledWith(
      4,
      `${KNOWLEDGE_ADMIN_PATH}/documents`,
      {
        query: {
          page: 1,
          size: 10,
          keyword: 'rag',
          visibilityLevel: 'L2',
          indexStatus: 'FAILED',
        },
      },
      AUTH_ACCESS.OWNER,
      expect.any(String),
    )

    expect(await api.document(42)).toEqual(doc)
    expect(request).toHaveBeenNthCalledWith(
      5,
      `${KNOWLEDGE_ADMIN_PATH}/documents/42`,
      {},
      AUTH_ACCESS.OWNER,
      expect.any(String),
    )
  })

  it('按契约发起可见等级更新、重试、对账与补录写请求', async () => {
    const visibilityResult: KnowledgeVisibilityResult = {
      id: 42,
      revision: 4,
      visibilityLevel: 'L2',
    }
    const retryResult: KnowledgeRetryResult = {
      changeSeq: 8,
      status: 0,
      dueAt: '2026-12-01T12:05:00Z',
    }
    const reconcileResult: KnowledgeReconcileResult = { checked: 10, mismatched: 2, repaired: 0 }
    const backfillResult: KnowledgeBackfillResult = { scanned: 10, enqueued: 3, skipped: 7 }

    const request = vi
      .fn()
      .mockResolvedValueOnce(visibilityResult)
      .mockResolvedValueOnce(retryResult)
      .mockResolvedValueOnce(reconcileResult)
      .mockResolvedValueOnce(backfillResult)

    const api = createKnowledgeAdminApi(request)
    const requestId = '41e842ae-242a-4e73-86ad-8734bbef38e5'

    expect(
      await api.updateVisibility(42, { revision: 3, requestId, visibilityLevel: 'L2' }),
    ).toEqual(visibilityResult)
    expect(request).toHaveBeenNthCalledWith(
      1,
      `${KNOWLEDGE_ADMIN_PATH}/documents/42/visibility`,
      { method: 'PATCH', body: { revision: 3, requestId, visibilityLevel: 'L2' } },
      AUTH_ACCESS.OWNER,
      expect.any(String),
    )

    expect(await api.retry(42)).toEqual(retryResult)
    expect(request).toHaveBeenNthCalledWith(
      2,
      `${KNOWLEDGE_ADMIN_PATH}/documents/42/retry`,
      { method: 'POST' },
      AUTH_ACCESS.OWNER,
      expect.any(String),
    )

    expect(await api.reconcile({ dryRun: true })).toEqual(reconcileResult)
    expect(request).toHaveBeenNthCalledWith(
      3,
      `${KNOWLEDGE_ADMIN_PATH}/sync/reconcile`,
      { method: 'POST', body: { dryRun: true } },
      AUTH_ACCESS.OWNER,
      expect.any(String),
    )

    expect(await api.backfill({ documentIds: [1, 2], dryRun: false })).toEqual(backfillResult)
    expect(request).toHaveBeenNthCalledWith(
      4,
      `${KNOWLEDGE_ADMIN_PATH}/sync/backfill`,
      { method: 'POST', body: { documentIds: [1, 2], dryRun: false } },
      AUTH_ACCESS.OWNER,
      expect.any(String),
    )
  })

  it('响应数据为空时抛出明确中文错误，不返回空对象伪装成功', async () => {
    const request = vi.fn().mockResolvedValue(null)
    const api = createKnowledgeAdminApi(request)
    await expect(api.overview()).rejects.toThrow('读取知识索引总览失败')
  })
})
