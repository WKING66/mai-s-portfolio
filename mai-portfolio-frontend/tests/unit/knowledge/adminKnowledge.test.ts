import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  KnowledgeDashboard,
  KnowledgeDocumentIndex,
  KnowledgeDocumentPage,
  KnowledgeFailedCleanup,
  KnowledgeFailedCleanupPage,
  KnowledgeVectorOverview,
} from '../../../app/api/knowledgeAdmin'
import { ApiRequestError } from '../../../app/api/request'
import { useAdminKnowledge } from '../../../app/composables/useAdminKnowledge'

const api = vi.hoisted(() => ({
  overview: vi.fn(),
  vectorSpace: vi.fn(),
  documents: vi.fn(),
  document: vi.fn(),
  failedCleanups: vi.fn(),
  updateVisibility: vi.fn(),
  retry: vi.fn(),
  reconcile: vi.fn(),
  backfill: vi.fn(),
}))

const feedback = vi.hoisted(() => ({
  success: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}))

vi.mock('../../../app/api/knowledgeAdmin', () => ({ useKnowledgeAdminApi: () => api }))
vi.mock('../../../app/composables/useFeedback', () => ({ useFeedback: () => feedback }))

function sampleDoc(overrides: Partial<KnowledgeDocumentIndex> = {}): KnowledgeDocumentIndex {
  return {
    id: 101,
    blogId: 12,
    title: '混合检索与召回调优笔记',
    summary: '语义召回与授权复核实践',
    status: 'PUBLISHED',
    revision: 4,
    slug: 'hybrid-search-notes',
    visibilityLevel: 'L1',
    aiIndexEnabled: true,
    indexBuildMode: 'IMMEDIATE',
    indexStatus: 'SYNCED',
    failureReason: null,
    updatedAt: '2026-12-01T10:00:00Z',
    ...overrides,
  }
}

function sampleCleanup(overrides: Partial<KnowledgeFailedCleanup> = {}): KnowledgeFailedCleanup {
  return {
    sourceId: 502,
    sourceType: 'DOCUMENT',
    action: 'PURGE',
    sourceDeleted: true,
    failureReason: 'VENDOR',
    attemptCount: 3,
    updatedAt: '2026-12-02T03:20:00Z',
    ...overrides,
  }
}

function sampleVectors(overrides: Partial<KnowledgeVectorOverview> = {}): KnowledgeVectorOverview {
  return {
    ragEnabled: true,
    status: 'AVAILABLE',
    configuredSpace: {
      fingerprint: 'aaaa1111bbbb2222',
      modelId: 1,
      modelRevision: 1,
      modelKey: 'text-embedding-3-small',
      dimensions: 1536,
      preprocessVersion: 'v1',
    },
    activeSpace: {
      fingerprint: 'aaaa1111bbbb2222',
      modelId: 1,
      modelRevision: 1,
      modelKey: 'text-embedding-3-small',
      dimensions: 1536,
      preprocessVersion: 'v1',
    },
    storedSpaces: [{ fingerprint: 'aaaa1111bbbb2222', documents: 8 }],
    retrievableDocuments: 8,
    ...overrides,
  }
}

function sampleDashboard(
  vectors: KnowledgeVectorOverview | null = sampleVectors(),
  overrides: Partial<KnowledgeDashboard> = {},
): KnowledgeDashboard {
  return {
    documents: { totalDocuments: 10, syncedDocuments: 8, prohibitedDocuments: 1 },
    queueCounts: { PENDING: 1, LEASED: 0, RETRY: 0, COMPLETED: 8, TERMINAL: 1 },
    vectors,
    ...overrides,
  }
}

function samplePage(items: KnowledgeDocumentIndex[] = [sampleDoc()]): KnowledgeDocumentPage {
  return { page: 1, size: 10, total: items.length, items }
}

function sampleCleanupsPage(
  items: KnowledgeFailedCleanup[] = [],
  page = 1,
  total = items.length,
): KnowledgeFailedCleanupPage {
  return { page, size: 12, total, items }
}

beforeEach(() => {
  vi.clearAllMocks()
  api.overview.mockResolvedValue(sampleDashboard())
  api.vectorSpace.mockResolvedValue(sampleVectors())
  api.failedCleanups.mockResolvedValue(sampleCleanupsPage())
  api.documents.mockResolvedValue(samplePage())
  api.updateVisibility.mockResolvedValue({ id: 101, revision: 5, visibilityLevel: 'L2' })
  api.retry.mockResolvedValue({ changeSeq: 9, status: 0, dueAt: '2026-12-01T10:05:00Z' })
  api.reconcile.mockResolvedValue({ checked: 10, mismatched: 2, repaired: 0 })
  api.backfill.mockResolvedValue({ scanned: 10, enqueued: 1, skipped: 9 })
})

describe('知识与索引管理状态协调', () => {
  it('总览在 AI 向量不可用时保留 Java 计数，独立刷新 503 时清空陈旧向量并提示错误', async () => {
    const knowledge = useAdminKnowledge()
    await knowledge.loadOverview()
    expect(knowledge.dashboard.value?.vectors?.retrievableDocuments).toBe(8)

    api.vectorSpace.mockRejectedValueOnce(
      new ApiRequestError('向量服务暂不可用', 503, 'KNOWLEDGE_UNAVAILABLE'),
    )
    await knowledge.refreshVectorSpace()
    expect(knowledge.dashboard.value?.vectors).toBeNull()
    expect(knowledge.dashboard.value?.documents.totalDocuments).toBe(10)
    expect(knowledge.vectorError.value).toBe('向量服务暂不可用')
    expect(feedback.error).toHaveBeenCalledWith('向量服务暂不可用')
  })

  it('总览刷新与独立向量刷新共用向量序号：迟到的总览仅更新 Java 计数，不覆盖较新的 503 错误或最新向量状态', async () => {
    const knowledge = useAdminKnowledge()
    let resolveSlowOverview!: (value: KnowledgeDashboard) => void
    api.overview.mockReturnValueOnce(
      new Promise<KnowledgeDashboard>((resolve) => {
        resolveSlowOverview = resolve
      }),
    )

    // 1. 先发起慢总览，再发起独立向量刷新并快速 503 失败
    const slowOverviewPromise = knowledge.loadOverview()
    api.vectorSpace.mockRejectedValueOnce(
      new ApiRequestError('向量服务不可用', 503, 'KNOWLEDGE_UNAVAILABLE'),
    )
    await knowledge.refreshVectorSpace()

    expect(knowledge.vectorError.value).toBe('向量服务不可用')

    // 2. 迟到的总览返回：必须更新文档与队列计数，但保留 503 错误且不回填陈旧向量
    resolveSlowOverview(
      sampleDashboard(sampleVectors({ retrievableDocuments: 99 }), {
        documents: { totalDocuments: 15, syncedDocuments: 11, prohibitedDocuments: 2 },
      }),
    )
    await slowOverviewPromise

    expect(knowledge.dashboard.value?.documents.totalDocuments).toBe(15)
    expect(knowledge.dashboard.value?.vectors).toBeNull()
    expect(knowledge.vectorError.value).toBe('向量服务不可用')

    // 3. 反向竞态：先发起慢独立向量刷新，随后新总览成功；迟到的独立向量失败必须被丢弃且复位 loading
    let rejectSlowVector!: (reason: Error) => void
    api.vectorSpace.mockReturnValueOnce(
      new Promise<KnowledgeVectorOverview>((_, reject) => {
        rejectSlowVector = reject
      }),
    )
    const slowVectorPromise = knowledge.refreshVectorSpace()
    const freshVectors = sampleVectors({ retrievableDocuments: 12 })
    api.overview.mockResolvedValueOnce(sampleDashboard(freshVectors))
    await knowledge.loadOverview()

    rejectSlowVector(new ApiRequestError('过期的 503', 503, 'KNOWLEDGE_UNAVAILABLE'))
    await slowVectorPromise

    expect(knowledge.dashboard.value?.vectors?.retrievableDocuments).toBe(12)
    expect(knowledge.vectorError.value).toBe('')
    expect(knowledge.vectorRefreshing.value).toBe(false)
  })

  it('支持读取与重试已永久删除文档的失败清理任务，并处理 404/409 状态联动刷新', async () => {
    const orphanPurge = sampleCleanup({ sourceId: 502, action: 'PURGE', sourceDeleted: true })
    api.failedCleanups.mockResolvedValueOnce(sampleCleanupsPage([orphanPurge], 2, 13))

    const knowledge = useAdminKnowledge()
    await knowledge.loadFailedCleanups(2)
    expect(api.failedCleanups).toHaveBeenLastCalledWith({ page: 2, size: 12 })
    expect(knowledge.failedCleanupsPage.value?.items).toEqual([orphanPurge])

    // 重试第 2 页最后一条后，应回退到第 1 页并联动刷新总览与列表
    expect(await knowledge.retryFailedCleanup(orphanPurge)).toBe(true)
    expect(api.retry).toHaveBeenCalledWith(502)
    expect(api.failedCleanups).toHaveBeenLastCalledWith({ page: 1, size: 12 })
    expect(api.overview).toHaveBeenCalledTimes(1)
    expect(api.documents).toHaveBeenCalledTimes(1)

    // 404 SOURCE_NOT_QUEUED（已完成并移除）应温和提示并刷新
    api.retry.mockRejectedValueOnce(new ApiRequestError('任务已移除', 404, 'SOURCE_NOT_QUEUED'))
    expect(await knowledge.retryFailedCleanup(orphanPurge)).toBe(false)
    expect(feedback.info).toHaveBeenCalledWith(expect.stringContaining('#502'))
    expect(api.overview).toHaveBeenCalledTimes(2)

    // 409 SOURCE_NOT_TERMINAL（已在处理中）应温和提示并刷新
    api.retry.mockRejectedValueOnce(new ApiRequestError('任务非终止态', 409, 'SOURCE_NOT_TERMINAL'))
    expect(await knowledge.retryFailedCleanup(orphanPurge)).toBe(false)
    expect(feedback.info).toHaveBeenCalledWith(expect.stringContaining('重新处理中'))
    expect(api.overview).toHaveBeenCalledTimes(3)
  })

  it('按关键词、可见等级与索引状态提交查询，支持分页尺寸切换与重置筛选', async () => {
    const knowledge = useAdminKnowledge()
    knowledge.keyword.value = '  检索  '
    knowledge.visibilityFilter.value = 'L1'
    knowledge.indexStatusFilter.value = 'FAILED'

    await knowledge.search()
    expect(api.documents).toHaveBeenLastCalledWith({
      page: 1,
      size: 10,
      keyword: '检索',
      visibilityLevel: 'L1',
      indexStatus: 'FAILED',
    })

    await knowledge.changeSize(20)
    expect(api.documents).toHaveBeenLastCalledWith({
      page: 1,
      size: 20,
      keyword: '检索',
      visibilityLevel: 'L1',
      indexStatus: 'FAILED',
    })

    await knowledge.clearFilters()
    expect(knowledge.keyword.value).toBe('')
    expect(knowledge.visibilityFilter.value).toBe('ALL')
    expect(knowledge.indexStatusFilter.value).toBe('ALL')
    expect(api.documents).toHaveBeenLastCalledWith({
      page: 1,
      size: 20,
      keyword: '',
    })
  })

  it('行内切换可见等级携带 revision 与 UUID requestId，成功后刷新总览、清理任务和列表', async () => {
    const knowledge = useAdminKnowledge()
    const doc = sampleDoc()

    expect(await knowledge.updateVisibility(doc, 'L1')).toBe(false)
    expect(api.updateVisibility).not.toHaveBeenCalled()

    expect(await knowledge.updateVisibility(doc, 'L2')).toBe(true)
    expect(api.updateVisibility).toHaveBeenCalledWith(101, {
      revision: 4,
      requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
      visibilityLevel: 'L2',
    })
    expect(api.overview).toHaveBeenCalledTimes(1)
    expect(api.failedCleanups).toHaveBeenCalledTimes(1)
    expect(api.documents).toHaveBeenCalledTimes(1)
    expect(feedback.success).toHaveBeenCalled()
  })

  it('可见等级遇到 409 修订冲突时提示错误并回源刷新列表', async () => {
    api.updateVisibility.mockRejectedValueOnce(
      new ApiRequestError('文档已被修改，请重新读取后操作', 409, 'DOCUMENT_REVISION_CONFLICT'),
    )
    const knowledge = useAdminKnowledge()
    expect(await knowledge.updateVisibility(sampleDoc(), 'L3')).toBe(false)
    expect(feedback.error).toHaveBeenCalled()
    expect(api.documents).toHaveBeenCalledTimes(1)
  })

  it('失败项重试成功后刷新总览、失败清理和列表', async () => {
    const knowledge = useAdminKnowledge()
    const failedDoc = sampleDoc({ indexStatus: 'FAILED', failureReason: 'VENDOR' })
    expect(await knowledge.retryDocument(failedDoc)).toBe(true)
    expect(api.retry).toHaveBeenCalledWith(101)
    expect(api.overview).toHaveBeenCalledTimes(1)
    expect(api.failedCleanups).toHaveBeenCalledTimes(1)
    expect(api.documents).toHaveBeenCalledTimes(1)
  })

  it('对账与补录区分预演和执行：预演不触发刷新，执行后自动刷新统计与列表', async () => {
    const knowledge = useAdminKnowledge()

    expect(await knowledge.runReconcile(true)).toBe(true)
    expect(api.reconcile).toHaveBeenLastCalledWith({ dryRun: true })
    expect(knowledge.lastSyncResult.value?.kind).toBe('reconcile')
    expect(knowledge.lastSyncResult.value?.dryRun).toBe(true)
    expect(api.overview).not.toHaveBeenCalled()

    api.reconcile.mockResolvedValueOnce({ checked: 10, mismatched: 2, repaired: 2 })
    expect(await knowledge.runReconcile(false)).toBe(true)
    expect(api.reconcile).toHaveBeenLastCalledWith({ dryRun: false })
    expect(api.overview).toHaveBeenCalledTimes(1)
    expect(api.failedCleanups).toHaveBeenCalledTimes(1)
    expect(api.documents).toHaveBeenCalledTimes(1)

    expect(await knowledge.runBackfill(true)).toBe(true)
    expect(api.backfill).toHaveBeenLastCalledWith({ dryRun: true })
    expect(knowledge.lastSyncResult.value?.kind).toBe('backfill')
    expect(api.overview).toHaveBeenCalledTimes(1)

    api.backfill.mockResolvedValueOnce({ scanned: 10, enqueued: 1, skipped: 9 })
    expect(await knowledge.runBackfill(false)).toBe(true)
    expect(api.backfill).toHaveBeenLastCalledWith({ dryRun: false })
    expect(api.overview).toHaveBeenCalledTimes(2)
    expect(api.failedCleanups).toHaveBeenCalledTimes(2)
    expect(api.documents).toHaveBeenCalledTimes(2)
  })
})
