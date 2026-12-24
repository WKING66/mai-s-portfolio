import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Blog } from '../../../app/api/blogs'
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
import { ADMIN_NAVIGATION, ADMIN_PATHS } from '../../../app/constants/admin'
import { blogDeletionBlocker } from '../../../app/utils/blog/lifecycle'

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

const blogApi = vi.hoisted(() => ({
  get: vi.fn(),
  create: vi.fn(),
  saveContent: vi.fn(),
  saveProperties: vi.fn(),
  transition: vi.fn(),
  remove: vi.fn(),
}))

const feedback = vi.hoisted(() => ({
  success: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}))

vi.mock('../../../app/api/knowledgeAdmin', () => ({
  KNOWLEDGE_ADMIN_HTTP_STATUS: { NOT_FOUND: 404, CONFLICT: 409 },
  useKnowledgeAdminApi: () => api,
}))
vi.mock('../../../app/api/blogs', () => ({ useBlogApi: () => blogApi }))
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
    hasDraft: false,
    hasPublished: true,
    visibilityLevel: 'L1',
    aiIndexEnabled: true,
    indexStatus: 'SYNCED',
    failureReason: null,
    updatedAt: '2026-12-01T10:00:00Z',
    ...overrides,
  }
}

function sampleBlog(overrides: Partial<Blog> = {}): Blog {
  return {
    id: 12,
    viewCount: 0,
    documentId: 101,
    contentId: 21,
    revision: 4,
    stage: 'PUBLISHED',
    hasDraft: false,
    hasPublished: true,
    resourcesReady: true,
    title: '混合检索与召回调优笔记',
    slug: 'hybrid-search-notes',
    summary: '语义召回与授权复核实践',
    status: 'PUBLISHED',
    publishedAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T10:00:00Z',
    content: '# 正文内容',
    previewIssue: null,
    resources: [],
    tags: [],
    allowDownload: true,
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
  blogApi.get.mockResolvedValue(sampleBlog())
  blogApi.transition.mockResolvedValue(sampleBlog({ revision: 5 }))
  blogApi.remove.mockResolvedValue(undefined)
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

  it('第 2 页清理任务刷新落空或 409 刷新落空时自动回退并仅重拉一次尾页', async () => {
    const page1Item = sampleCleanup({ sourceId: 101 })
    const page2Item = sampleCleanup({ sourceId: 202 })
    const knowledge = useAdminKnowledge()

    // 1. 停留在第 2 页时点击刷新，服务端返回第 2 页为空但总数仍有 12 条 -> 自动回退重拉第 1 页一次
    api.failedCleanups
      .mockResolvedValueOnce(sampleCleanupsPage([], 2, 12))
      .mockResolvedValueOnce(sampleCleanupsPage([page1Item], 1, 12))

    await knowledge.loadFailedCleanups(2)
    expect(api.failedCleanups).toHaveBeenNthCalledWith(1, { page: 2, size: 12 })
    expect(api.failedCleanups).toHaveBeenNthCalledWith(2, { page: 1, size: 12 })
    expect(knowledge.failedCleanupsPage.value?.page).toBe(1)
    expect(knowledge.failedCleanupsPage.value?.items).toEqual([page1Item])

    // 2. 再次进入第 2 页后，重试触发 409 SOURCE_NOT_TERMINAL，刷新返回第 2 页落空 -> 自动回退到第 1 页
    api.failedCleanups.mockResolvedValueOnce(sampleCleanupsPage([page2Item], 2, 13))
    await knowledge.loadFailedCleanups(2)

    api.retry.mockRejectedValueOnce(
      new ApiRequestError('任务已在处理中', 409, 'SOURCE_NOT_TERMINAL'),
    )
    api.failedCleanups
      .mockResolvedValueOnce(sampleCleanupsPage([], 2, 12))
      .mockResolvedValueOnce(sampleCleanupsPage([page1Item], 1, 12))

    expect(await knowledge.retryFailedCleanup(page2Item)).toBe(false)
    expect(knowledge.failedCleanupsPage.value?.page).toBe(1)
    expect(knowledge.failedCleanupsPage.value?.items).toEqual([page1Item])

    // 3. 即使尾页仍异常返回空数组，也只回退重拉一次，绝不死循环
    const callsBefore = api.failedCleanups.mock.calls.length
    api.failedCleanups
      .mockResolvedValueOnce(sampleCleanupsPage([], 3, 12))
      .mockResolvedValueOnce(sampleCleanupsPage([], 1, 12))
    await knowledge.loadFailedCleanups(3)
    expect(api.failedCleanups.mock.calls.length - callsBefore).toBe(2)
    expect(knowledge.failedCleanupsPage.value?.page).toBe(1)
  })

  it('文档列表停留在空尾页且仍有数据时同样自动回退重拉尾页一次', async () => {
    const firstPageDoc = sampleDoc({ id: 301 })
    const knowledge = useAdminKnowledge()
    api.documents
      .mockResolvedValueOnce({ page: 2, size: 10, total: 10, items: [] })
      .mockResolvedValueOnce({ page: 1, size: 10, total: 10, items: [firstPageDoc] })

    await knowledge.loadDocuments(2)
    expect(api.documents).toHaveBeenNthCalledWith(1, { page: 2, size: 10, keyword: '' })
    expect(api.documents).toHaveBeenNthCalledWith(2, { page: 1, size: 10, keyword: '' })
    expect(knowledge.page.value).toBe(1)
    expect(knowledge.documentsPage.value?.items).toEqual([firstPageDoc])
  })

  it('按关键词、发布状态、可见等级与索引状态提交查询，支持分页尺寸切换与重置筛选', async () => {
    const knowledge = useAdminKnowledge()
    knowledge.keyword.value = '  检索  '
    knowledge.publishStatusFilter.value = 'OFFLINE'
    knowledge.visibilityFilter.value = 'L1'
    knowledge.indexStatusFilter.value = 'FAILED'

    await knowledge.search()
    expect(api.documents).toHaveBeenLastCalledWith({
      page: 1,
      size: 10,
      keyword: '检索',
      publishStatus: 'OFFLINE',
      visibilityLevel: 'L1',
      indexStatus: 'FAILED',
    })

    await knowledge.changeSize(20)
    expect(api.documents).toHaveBeenLastCalledWith({
      page: 1,
      size: 20,
      keyword: '检索',
      publishStatus: 'OFFLINE',
      visibilityLevel: 'L1',
      indexStatus: 'FAILED',
    })

    await knowledge.clearFilters()
    expect(knowledge.keyword.value).toBe('')
    expect(knowledge.publishStatusFilter.value).toBe('ALL')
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

  it('支持在知识索引列表中发布草稿、恢复上架与下架，并在成功后联动刷新总览与列表', async () => {
    const knowledge = useAdminKnowledge()

    // 1. 发布草稿
    const draftDoc = sampleDoc({
      status: 'UNPUBLISHED',
      hasDraft: true,
      hasPublished: false,
      revision: 2,
    })
    blogApi.get.mockResolvedValueOnce(
      sampleBlog({ status: 'DRAFT', hasDraft: true, hasPublished: false, revision: 2 }),
    )
    blogApi.transition.mockResolvedValueOnce(
      sampleBlog({ status: 'PUBLISHED', hasDraft: false, hasPublished: true, revision: 3 }),
    )

    expect(await knowledge.transitionBlog(draftDoc, 'publish')).toBe(true)
    expect(blogApi.transition).toHaveBeenLastCalledWith(12, 'publish', {
      revision: 2,
      requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
    })
    expect(feedback.success).toHaveBeenLastCalledWith(
      '当前版本已公开；可在列表查看当前 AI 索引状态。',
    )
    expect(api.overview).toHaveBeenCalledTimes(1)
    expect(api.documents).toHaveBeenCalledTimes(1)

    // 2. 已下架且已有正式正文：一键恢复上架（restore）
    const offlineDoc = sampleDoc({
      status: 'OFFLINE',
      hasDraft: false,
      hasPublished: true,
      revision: 5,
    })
    blogApi.get.mockResolvedValueOnce(
      sampleBlog({ status: 'DRAFT', hasDraft: false, hasPublished: true, revision: 5 }),
    )
    blogApi.transition.mockResolvedValueOnce(
      sampleBlog({ status: 'PUBLISHED', hasDraft: false, hasPublished: true, revision: 6 }),
    )

    expect(await knowledge.transitionBlog(offlineDoc, 'restore')).toBe(true)
    expect(blogApi.transition).toHaveBeenLastCalledWith(12, 'restore', {
      revision: 5,
      requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
    })
    expect(feedback.success).toHaveBeenLastCalledWith('已恢复最近正式正文，文章已重新上架。')
    expect(api.overview).toHaveBeenCalledTimes(2)

    // 3. 已发布文章下架（unpublish）
    const publishedDoc = sampleDoc({
      status: 'PUBLISHED',
      hasDraft: false,
      hasPublished: true,
      revision: 6,
    })
    blogApi.get.mockResolvedValueOnce(sampleBlog({ status: 'PUBLISHED', revision: 6 }))
    blogApi.transition.mockResolvedValueOnce(sampleBlog({ status: 'DRAFT', revision: 7 }))

    expect(await knowledge.transitionBlog(publishedDoc, 'unpublish')).toBe(true)
    expect(blogApi.transition).toHaveBeenLastCalledWith(12, 'unpublish', {
      revision: 6,
      requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
    })
    expect(feedback.success).toHaveBeenLastCalledWith('文章已下架。')
    expect(api.overview).toHaveBeenCalledTimes(3)
  })

  it('博客状态流转校验修订号、资源就绪与幂等键复用，拒绝非博客文档', async () => {
    const knowledge = useAdminKnowledge()

    await expect(knowledge.transitionBlog(sampleDoc({ blogId: null }), 'publish')).rejects.toThrow(
      '非博客文档',
    )

    const draftDoc = sampleDoc({ status: 'UNPUBLISHED', hasDraft: true, revision: 4 })
    blogApi.get.mockResolvedValueOnce(sampleBlog({ revision: 9, hasDraft: true }))
    await expect(knowledge.transitionBlog(draftDoc, 'publish')).rejects.toThrow('文章已被更新')
    expect(blogApi.transition).not.toHaveBeenCalled()

    blogApi.get.mockResolvedValueOnce(
      sampleBlog({ revision: 4, hasDraft: true, resourcesReady: false }),
    )
    await expect(knowledge.transitionBlog(draftDoc, 'publish')).rejects.toThrow('未就绪资源')
    expect(blogApi.transition).not.toHaveBeenCalled()

    // 空标题（title: null）草稿发布应返回明确中文校验提示，不得抛出 TypeError
    blogApi.get.mockResolvedValueOnce(
      sampleBlog({ revision: 4, hasDraft: true, resourcesReady: true, title: null }),
    )
    await expect(knowledge.transitionBlog(draftDoc, 'publish')).rejects.toThrow(
      '请先保存完整的标题、文章地址和正文',
    )
    expect(blogApi.transition).not.toHaveBeenCalled()

    // 不确定网络失败后重试必须复用同一幂等 requestId
    const offlineDoc = sampleDoc({ status: 'OFFLINE', hasPublished: true, revision: 4 })
    blogApi.get.mockResolvedValueOnce(
      sampleBlog({ status: 'DRAFT', hasPublished: true, revision: 4 }),
    )
    blogApi.transition.mockRejectedValueOnce(new Error('network'))
    await expect(knowledge.transitionBlog(offlineDoc, 'restore')).rejects.toThrow('network')
    const firstBody = blogApi.transition.mock.calls[0]![2]

    blogApi.transition.mockResolvedValueOnce(sampleBlog({ status: 'PUBLISHED', revision: 5 }))
    expect(await knowledge.transitionBlog(offlineDoc, 'restore')).toBe(true)
    expect(blogApi.transition.mock.calls[1]![2]).toEqual(firstBody)
  })

  it('删除文章遵守生命周期禁删规则，删除尾页最后一条自动回退上一页并刷新总览', async () => {
    const knowledge = useAdminKnowledge()

    // 已发布 / 已下架且含工作草稿不可删除
    await expect(
      knowledge.removeBlog(sampleDoc({ status: 'PUBLISHED', hasPublished: true, hasDraft: false })),
    ).rejects.toThrow('先下架')
    await expect(
      knowledge.removeBlog(sampleDoc({ status: 'OFFLINE', hasPublished: true, hasDraft: true })),
    ).rejects.toThrow('工作草稿')
    expect(blogApi.remove).not.toHaveBeenCalled()

    // 停留在第 2 页且仅剩 1 条可删记录，删除成功后由统一分页加载回退到第 1 页并刷新总览
    const removableDoc = sampleDoc({
      status: 'OFFLINE',
      hasPublished: true,
      hasDraft: false,
      revision: 4,
    })
    const remainingFirstPageDoc = sampleDoc({ id: 201, blogId: 22 })
    api.documents
      .mockResolvedValueOnce({ page: 2, size: 10, total: 11, items: [removableDoc] })
      .mockResolvedValueOnce({ page: 2, size: 10, total: 10, items: [] })
      .mockResolvedValueOnce({ page: 1, size: 10, total: 10, items: [remainingFirstPageDoc] })
    await knowledge.loadDocuments(2)

    expect(await knowledge.removeBlog(removableDoc)).toBe(true)
    expect(blogApi.remove).toHaveBeenCalledWith(12, {
      revision: 4,
      requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
    })
    expect(api.documents).toHaveBeenLastCalledWith({ page: 1, size: 10, keyword: '' })
    expect(knowledge.page.value).toBe(1)
    expect(knowledge.documentsPage.value?.items).toEqual([remainingFirstPageDoc])
    expect(api.overview).toHaveBeenCalledTimes(1)
    expect(api.failedCleanups).toHaveBeenCalledTimes(1)
    expect(feedback.success).toHaveBeenCalledWith('文章已删除。')
  })

  it('第 3 页发起延迟删除期间用户触发无结果新筛选回到第 1 页，删除返回后保持第 1 页共 0 条不被覆盖', async () => {
    const knowledge = useAdminKnowledge()
    const page3Doc = sampleDoc({
      id: 303,
      blogId: 33,
      status: 'OFFLINE',
      hasPublished: true,
      hasDraft: false,
      revision: 7,
    })

    // 1. 停留在第 3 页且仅剩 1 条记录
    api.documents.mockResolvedValueOnce({ page: 3, size: 10, total: 21, items: [page3Doc] })
    await knowledge.loadDocuments(3)
    expect(knowledge.page.value).toBe(3)

    // 2. 发起延迟删除
    let resolveRemove!: () => void
    blogApi.remove.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveRemove = resolve
      }),
    )
    const removePromise = knowledge.removeBlog(page3Doc)

    // 3. 删除等待期间，用户输入无匹配关键词筛选并回到第 1 页（共 0 条）
    api.documents.mockResolvedValueOnce({ page: 1, size: 10, total: 0, items: [] })
    knowledge.keyword.value = '不存在的文章关键词'
    await knowledge.search()
    expect(knowledge.page.value).toBe(1)
    expect(knowledge.documentsPage.value).toEqual({ page: 1, size: 10, total: 0, items: [] })

    // 4. 删除完成：必须按当前最新筛选与第 1 页刷新，不得回退覆盖成旧的第 2/3 页
    api.documents.mockResolvedValueOnce({ page: 1, size: 10, total: 0, items: [] })
    resolveRemove()
    expect(await removePromise).toBe(true)

    expect(api.documents).toHaveBeenLastCalledWith({
      page: 1,
      size: 10,
      keyword: '不存在的文章关键词',
    })
    expect(knowledge.page.value).toBe(1)
    expect(knowledge.documentsPage.value).toEqual({ page: 1, size: 10, total: 0, items: [] })
  })

  it('删除遇到不确定网络错误时保留幂等键，并兼容未返回 hasPublished 的已下架文档禁删规则', async () => {
    const knowledge = useAdminKnowledge()
    const draftDoc = sampleDoc({
      status: 'UNPUBLISHED',
      hasPublished: undefined,
      hasDraft: true,
      revision: 3,
    })
    expect(blogDeletionBlocker(draftDoc)).toBe('')
    expect(
      blogDeletionBlocker(
        sampleDoc({ status: 'OFFLINE', hasPublished: undefined, hasDraft: true, revision: 3 }),
      ),
    ).toContain('工作草稿')

    blogApi.remove.mockRejectedValueOnce(new Error('network'))
    await expect(knowledge.removeBlog(draftDoc)).rejects.toThrow('network')
    const firstBody = blogApi.remove.mock.calls[0]![1]

    expect(await knowledge.removeBlog(draftDoc)).toBe(true)
    expect(blogApi.remove.mock.calls[1]![1]).toEqual(firstBody)
  })

  it('侧边栏导航已合并博客管理入口，仅保留知识与索引并保留编辑路由常量', () => {
    const navPaths: readonly string[] = ADMIN_NAVIGATION.map((item) => item.to)
    expect(ADMIN_PATHS.blogs).toBe('/admin/blogs')
    expect(navPaths).toContain(ADMIN_PATHS.knowledge)
    expect(navPaths).not.toContain(ADMIN_PATHS.blogs)
  })
})
