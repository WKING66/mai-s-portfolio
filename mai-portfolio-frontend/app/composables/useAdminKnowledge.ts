import { ref, shallowRef } from 'vue'
import { useBlogApi, type Blog, type BlogRevisionInput } from '../api/blogs'
import {
  KNOWLEDGE_ADMIN_HTTP_STATUS,
  useKnowledgeAdminApi,
  type KnowledgeBackfillResult,
  type KnowledgeDashboard,
  type KnowledgeDocumentIndex,
  type KnowledgeDocumentPage,
  type KnowledgeDocumentStatus,
  type KnowledgeFailedCleanup,
  type KnowledgeFailedCleanupPage,
  type KnowledgeIndexStatus,
  type KnowledgeReconcileResult,
  type KnowledgeVectorOverview,
  type KnowledgeVisibilityLevel,
} from '../api/knowledgeAdmin'
import { ApiRequestError } from '../api/request'
import { ADMIN_DEFAULT_PAGE_SIZE, ADMIN_PAGE_SIZES } from '../constants/admin'
import { assertPublishableDraft, blogDeletionBlocker } from '../utils/blog/lifecycle'
import { createBlogPersistence } from '../utils/editor/session/blogPersistence'
import { visibilityOptionByLevel } from '../utils/knowledge/presentation'
import { useFeedback } from './useFeedback'

export type KnowledgePublishStatusFilter = 'ALL' | KnowledgeDocumentStatus
export type KnowledgeVisibilityFilter = 'ALL' | KnowledgeVisibilityLevel
export type KnowledgeIndexStatusFilter = 'ALL' | KnowledgeIndexStatus
export type KnowledgeBlogAction = 'publish' | 'restore' | 'unpublish'

export type KnowledgeSyncActionKind =
  'reconcile-dry' | 'reconcile-exec' | 'backfill-dry' | 'backfill-exec'

export type KnowledgeSyncActionSummary =
  | {
      kind: 'reconcile'
      dryRun: boolean
      result: KnowledgeReconcileResult
      completedAt: string
    }
  | {
      kind: 'backfill'
      dryRun: boolean
      result: KnowledgeBackfillResult
      completedAt: string
    }

const FIRST_PAGE = 1
const FAILED_CLEANUPS_PAGE_SIZE = 12

const BLOG_ACTION_SUCCESS_MESSAGES: Record<KnowledgeBlogAction, string> = {
  publish: '当前版本已公开；可在列表查看当前 AI 索引状态。',
  restore: '已恢复最近正式正文，文章已重新上架。',
  unpublish: '文章已下架。',
}

/**
 * 协调 `/admin/knowledge` 总览统计、只读向量状态、失败清理任务、同步队列运维、
 * 文档分页列表以及合并后的博客生命周期操作（发布草稿、恢复上架、下架与删除）。
 * 总览刷新与独立向量刷新共用同一向量请求序号，防止迟到的总览响应覆盖较新的向量结果或 503 错误。
 */
export function useAdminKnowledge() {
  const api = useKnowledgeAdminApi()
  const blogApi = useBlogApi()
  const feedback = useFeedback()

  const dashboard = shallowRef<KnowledgeDashboard | null>(null)
  const latestVectors = shallowRef<KnowledgeVectorOverview | null>(null)
  const overviewPending = ref(false)
  const overviewError = ref('')
  const vectorRefreshing = ref(false)
  const vectorError = ref('')

  const failedCleanupsPage = shallowRef<KnowledgeFailedCleanupPage | null>(null)
  const failedCleanupsPending = ref(false)
  const failedCleanupsError = ref('')
  const failedCleanupsPageNumber = ref(FIRST_PAGE)
  const retryingCleanupIds = ref<number[]>([])

  const documentsPage = shallowRef<KnowledgeDocumentPage | null>(null)
  const listPending = ref(false)
  const listError = ref('')
  const page = ref(FIRST_PAGE)
  const pageSize = ref<number>(ADMIN_DEFAULT_PAGE_SIZE)

  const keyword = ref('')
  const appliedKeyword = ref('')
  const publishStatusFilter = ref<KnowledgePublishStatusFilter>('ALL')
  const appliedPublishStatus = ref<KnowledgePublishStatusFilter>('ALL')
  const visibilityFilter = ref<KnowledgeVisibilityFilter>('ALL')
  const appliedVisibility = ref<KnowledgeVisibilityFilter>('ALL')
  const indexStatusFilter = ref<KnowledgeIndexStatusFilter>('ALL')
  const appliedIndexStatus = ref<KnowledgeIndexStatusFilter>('ALL')

  const updatingVisibilityIds = ref<number[]>([])
  const retryingDocumentIds = ref<number[]>([])
  const mutatingBlogIds = ref<number[]>([])
  const syncPending = ref<KnowledgeSyncActionKind | null>(null)
  const lastSyncResult = shallowRef<KnowledgeSyncActionSummary | null>(null)

  const blogSessions = new Map<number, ReturnType<typeof createBlogPersistence>>()
  const blogDeletions = new Map<number, BlogRevisionInput>()

  let overviewGeneration = 0
  let vectorSequence = 0
  let failedCleanupsGeneration = 0
  let listGeneration = 0

  function addId(target: { value: number[] }, id: number) {
    if (!target.value.includes(id)) {
      target.value = [...target.value, id]
    }
  }

  function removeId(target: { value: number[] }, id: number) {
    target.value = target.value.filter((item) => item !== id)
  }

  async function loadOverview() {
    const currentOverview = ++overviewGeneration
    const currentVector = ++vectorSequence
    overviewPending.value = true
    overviewError.value = ''
    try {
      const result = await api.overview()
      if (currentOverview !== overviewGeneration) {
        return
      }
      if (currentVector === vectorSequence) {
        latestVectors.value = result.vectors
        if (result.vectors !== null) {
          vectorError.value = ''
        }
        dashboard.value = result
      } else {
        // 期间已有更新的向量刷新请求启动，仅更新 Java 侧文档与队列计数，保留较新的向量状态与错误。
        dashboard.value = {
          documents: result.documents,
          queueCounts: result.queueCounts,
          vectors: latestVectors.value,
        }
      }
    } catch (cause) {
      if (currentOverview !== overviewGeneration) {
        return
      }
      overviewError.value = cause instanceof Error ? cause.message : '知识索引总览读取失败。'
    } finally {
      if (currentOverview === overviewGeneration) {
        overviewPending.value = false
      }
    }
  }

  async function refreshVectorSpace() {
    if (vectorRefreshing.value) {
      return
    }
    const currentVector = ++vectorSequence
    vectorRefreshing.value = true
    vectorError.value = ''
    try {
      const vectors = await api.vectorSpace()
      if (currentVector !== vectorSequence) {
        return
      }
      latestVectors.value = vectors
      if (dashboard.value) {
        dashboard.value = { ...dashboard.value, vectors }
      }
      feedback.success('向量空间状态已刷新。')
    } catch (cause) {
      if (currentVector !== vectorSequence) {
        return
      }
      const message = cause instanceof Error ? cause.message : '向量空间状态暂不可用，请稍后重试。'
      vectorError.value = message
      latestVectors.value = null
      if (dashboard.value) {
        dashboard.value = { ...dashboard.value, vectors: null }
      }
      feedback.error(message)
    } finally {
      vectorRefreshing.value = false
    }
  }
  async function loadFailedCleanups(nextPage = failedCleanupsPageNumber.value) {
    const current = ++failedCleanupsGeneration
    failedCleanupsPending.value = true
    failedCleanupsPageNumber.value = nextPage
    failedCleanupsError.value = ''
    try {
      let result = await api.failedCleanups({
        page: nextPage,
        size: FAILED_CLEANUPS_PAGE_SIZE,
      })
      if (current !== failedCleanupsGeneration) {
        return
      }
      // 并发处理或对账导致当前页落空且前序仍有数据时，仅回退重拉一次尾页，避免停在空页且无分页入口。
      const lastPage = cleanupFallback(result, nextPage)
      if (lastPage !== undefined) {
        failedCleanupsPageNumber.value = lastPage
        result = await api.failedCleanups({
          page: lastPage,
          size: FAILED_CLEANUPS_PAGE_SIZE,
        })
        if (current !== failedCleanupsGeneration) {
          return
        }
      }
      failedCleanupsPage.value = result
    } catch (cause) {
      if (current !== failedCleanupsGeneration) {
        return
      }
      failedCleanupsError.value = readErrorMessage(cause, '失败清理任务列表读取失败。')
    } finally {
      if (current === failedCleanupsGeneration) {
        failedCleanupsPending.value = false
      }
    }
  }

  function readErrorMessage(cause: unknown, fallback: string) {
    return cause instanceof Error ? cause.message : fallback
  }

  function cleanupFallback(result: KnowledgeFailedCleanupPage, nextPage: number) {
    const lastPage = Math.max(FIRST_PAGE, Math.ceil(result.total / FAILED_CLEANUPS_PAGE_SIZE))
    return result.items.length === 0 && result.total > 0 && lastPage < nextPage
      ? lastPage
      : undefined
  }

  async function loadDocuments(nextPage = page.value) {
    const current = ++listGeneration
    listPending.value = true
    page.value = nextPage
    listError.value = ''
    try {
      const result = await readDocumentPage(nextPage, current)
      if (!result || current !== listGeneration) {
        return
      }
      documentsPage.value = result
      reconcileBlogActions(result)
    } catch (cause) {
      if (current !== listGeneration) {
        return
      }
      documentsPage.value = null
      listError.value = readErrorMessage(cause, '文档索引列表读取失败。')
    } finally {
      if (current === listGeneration) {
        listPending.value = false
      }
    }
  }

  async function readDocumentPage(nextPage: number, current: number) {
    const baseQuery = documentFilters()
    let result = await api.documents({
      page: nextPage,
      ...baseQuery,
    })
    if (current !== listGeneration) {
      return
    }
    // 删除或筛选结果缩减导致当前页落空或页码越界时，统一回退重拉一次最后一页非空页。
    const lastPage = Math.max(FIRST_PAGE, Math.ceil(result.total / pageSize.value))
    if (result.total === 0 && nextPage > FIRST_PAGE) {
      page.value = FIRST_PAGE
      result = { ...result, page: FIRST_PAGE }
    } else if (result.total > 0 && lastPage < nextPage) {
      page.value = lastPage
      result = await api.documents({
        page: lastPage,
        ...baseQuery,
      })
    }
    return result
  }

  function documentFilters() {
    return {
      size: pageSize.value,
      keyword: appliedKeyword.value,
      ...(appliedPublishStatus.value === 'ALL'
        ? {}
        : { publishStatus: appliedPublishStatus.value }),
      ...(appliedVisibility.value === 'ALL' ? {} : { visibilityLevel: appliedVisibility.value }),
      ...(appliedIndexStatus.value === 'ALL' ? {} : { indexStatus: appliedIndexStatus.value }),
    }
  }

  function reconcileBlogActions(result: KnowledgeDocumentPage) {
    for (const [blogId, deletion] of blogDeletions) {
      if (
        result.items.some((item) => item.blogId === blogId && item.revision !== deletion.revision)
      ) {
        blogDeletions.delete(blogId)
      }
    }
    for (const [blogId, session] of blogSessions) {
      // 重读确认新修订号或已冲突时清理旧会话，避免阻塞后续基于最新修订的状态操作。
      const currentDoc = result.items.find((item) => item.blogId === blogId)
      if (
        session.conflicted.value ||
        (currentDoc && currentDoc.revision !== session.post.value?.revision)
      ) {
        blogSessions.delete(blogId)
      }
    }
  }

  async function refreshAll() {
    await Promise.all([
      loadOverview(),
      loadFailedCleanups(failedCleanupsPageNumber.value),
      loadDocuments(page.value),
    ])
  }

  async function search() {
    keyword.value = keyword.value.trim()
    appliedKeyword.value = keyword.value
    appliedPublishStatus.value = publishStatusFilter.value
    appliedVisibility.value = visibilityFilter.value
    appliedIndexStatus.value = indexStatusFilter.value
    await loadDocuments(FIRST_PAGE)
  }

  async function clearFilters() {
    keyword.value = ''
    publishStatusFilter.value = 'ALL'
    visibilityFilter.value = 'ALL'
    indexStatusFilter.value = 'ALL'
    appliedKeyword.value = ''
    appliedPublishStatus.value = 'ALL'
    appliedVisibility.value = 'ALL'
    appliedIndexStatus.value = 'ALL'
    await loadDocuments(FIRST_PAGE)
  }

  async function changeSize(size: number) {
    if (!ADMIN_PAGE_SIZES.some((value) => value === size)) {
      return
    }
    pageSize.value = size
    await loadDocuments(FIRST_PAGE)
  }

  async function updateVisibility(
    doc: KnowledgeDocumentIndex,
    nextLevel: KnowledgeVisibilityLevel,
  ): Promise<boolean> {
    if (doc.visibilityLevel === nextLevel || updatingVisibilityIds.value.includes(doc.id)) {
      return false
    }
    addId(updatingVisibilityIds, doc.id)
    try {
      await api.updateVisibility(doc.id, {
        revision: doc.revision,
        requestId: crypto.randomUUID(),
        visibilityLevel: nextLevel,
      })
      const label = visibilityOptionByLevel(nextLevel).shortLabel
      feedback.success(`已将「${doc.title || '未命名文档'}」调整为 ${label}。`)
      await refreshAll()
      return true
    } catch (cause) {
      feedback.error(cause, '修改文档可见等级失败，请重试。')
      // 乐观锁冲突时回源刷新，确保列表持有最新修订号。
      if (
        cause instanceof ApiRequestError &&
        cause.status === KNOWLEDGE_ADMIN_HTTP_STATUS.CONFLICT
      ) {
        await loadDocuments(page.value)
      }
      return false
    } finally {
      removeId(updatingVisibilityIds, doc.id)
    }
  }

  async function retryDocument(doc: KnowledgeDocumentIndex): Promise<boolean> {
    if (retryingDocumentIds.value.includes(doc.id)) {
      return false
    }
    addId(retryingDocumentIds, doc.id)
    try {
      await api.retry(doc.id)
      feedback.success(`已重新排队同步「${doc.title || '未命名文档'}」。`)
      await refreshAll()
      return true
    } catch (cause) {
      feedback.error(cause, '重试同步任务失败，请重试。')
      if (
        cause instanceof ApiRequestError &&
        (cause.status === KNOWLEDGE_ADMIN_HTTP_STATUS.NOT_FOUND ||
          cause.status === KNOWLEDGE_ADMIN_HTTP_STATUS.CONFLICT)
      ) {
        await refreshAll()
      }
      return false
    } finally {
      removeId(retryingDocumentIds, doc.id)
    }
  }

  async function retryFailedCleanup(item: KnowledgeFailedCleanup): Promise<boolean> {
    if (retryingCleanupIds.value.includes(item.sourceId)) {
      return false
    }
    const nextCleanupPage =
      failedCleanupsPage.value?.items.length === 1 && failedCleanupsPageNumber.value > FIRST_PAGE
        ? failedCleanupsPageNumber.value - 1
        : failedCleanupsPageNumber.value
    addId(retryingCleanupIds, item.sourceId)
    try {
      await api.retry(item.sourceId)
      feedback.success(`已重新排队处理文档 #${item.sourceId} 的清理任务。`)
      failedCleanupsPageNumber.value = nextCleanupPage
      await refreshAll()
      return true
    } catch (cause) {
      await handleCleanupFailure(cause, item, nextCleanupPage)
      return false
    } finally {
      removeId(retryingCleanupIds, item.sourceId)
    }
  }

  async function handleCleanupFailure(
    cause: unknown,
    item: KnowledgeFailedCleanup,
    nextCleanupPage: number,
  ) {
    const code = cause instanceof ApiRequestError ? cause.code : undefined
    if (code === 'SOURCE_NOT_QUEUED') {
      feedback.info(`文档 #${item.sourceId} 的清理任务已完成或已移出队列，正在刷新列表。`)
      failedCleanupsPageNumber.value = nextCleanupPage
      await refreshAll()
    } else if (code === 'SOURCE_NOT_TERMINAL') {
      feedback.info(`文档 #${item.sourceId} 的清理任务已在重新处理中，正在刷新列表。`)
      await refreshAll()
    } else {
      feedback.error(cause, '重试清理任务失败，请重试。')
      if (
        cause instanceof ApiRequestError &&
        (cause.status === KNOWLEDGE_ADMIN_HTTP_STATUS.NOT_FOUND ||
          cause.status === KNOWLEDGE_ADMIN_HTTP_STATUS.CONFLICT)
      ) {
        await refreshAll()
      }
    }
  }

  async function runReconcile(dryRun: boolean): Promise<boolean> {
    if (syncPending.value !== null) {
      return false
    }
    syncPending.value = dryRun ? 'reconcile-dry' : 'reconcile-exec'
    try {
      const result = await api.reconcile({ dryRun })
      lastSyncResult.value = {
        kind: 'reconcile',
        dryRun,
        result,
        completedAt: new Date().toISOString(),
      }
      if (dryRun) {
        feedback.info(
          `一致性预演完成：已检查 ${result.checked} 篇，发现差异 ${result.mismatched} 篇。`,
        )
      } else {
        feedback.success(
          `一致性修复完成：已检查 ${result.checked} 篇，发现差异 ${result.mismatched} 篇，已修复 ${result.repaired} 篇。`,
        )
        await refreshAll()
      }
      return true
    } catch (cause) {
      feedback.error(cause, dryRun ? '一致性预演失败，请重试。' : '执行一致性修复失败，请重试。')
      return false
    } finally {
      syncPending.value = null
    }
  }

  async function runBackfill(dryRun: boolean): Promise<boolean> {
    if (syncPending.value !== null) {
      return false
    }
    syncPending.value = dryRun ? 'backfill-dry' : 'backfill-exec'
    try {
      const result = await api.backfill({ dryRun })
      lastSyncResult.value = {
        kind: 'backfill',
        dryRun,
        result,
        completedAt: new Date().toISOString(),
      }
      if (dryRun) {
        feedback.info(
          `回填预演完成：已扫描 ${result.scanned} 篇，可补录 ${result.enqueued} 篇，跳过 ${result.skipped} 篇。`,
        )
      } else {
        feedback.success(
          `回填补录完成：已扫描 ${result.scanned} 篇，已入队 ${result.enqueued} 篇，跳过 ${result.skipped} 篇。`,
        )
        await refreshAll()
      }
      return true
    } catch (cause) {
      feedback.error(cause, dryRun ? '回填预演失败，请重试。' : '执行回填补录失败，请重试。')
      return false
    } finally {
      syncPending.value = null
    }
  }

  async function transitionBlog(
    doc: KnowledgeDocumentIndex,
    action: KnowledgeBlogAction,
  ): Promise<boolean> {
    if (doc.blogId === null) {
      throw new Error('非博客文档不支持文章发布状态操作。')
    }
    if (listPending.value || mutatingBlogIds.value.includes(doc.id)) {
      return false
    }
    const blogId = doc.blogId
    addId(mutatingBlogIds, doc.id)
    try {
      let session = blogSessions.get(blogId)
      if (!session) {
        const post = await blogApi.get(blogId)
        if (post.revision !== doc.revision) {
          throw new Error('文章已被更新，请刷新列表并核对后再操作。')
        }
        if (action === 'publish') {
          assertPublishableDraft(post)
        }
        assertStatusTransition(post, action)
        session = createBlogPersistence(blogApi, post, () => {})
        blogSessions.set(blogId, session)
      }
      await session.transition(action)
      blogSessions.delete(blogId)
      feedback.success(BLOG_ACTION_SUCCESS_MESSAGES[action])
    } finally {
      removeId(mutatingBlogIds, doc.id)
    }
    await refreshAll()
    return true
  }

  function assertStatusTransition(
    post: Pick<Blog, 'status' | 'hasPublished'>,
    action: KnowledgeBlogAction,
  ) {
    if (action === 'restore' && (!post.hasPublished || post.status === 'PUBLISHED')) {
      throw new Error('当前文章不满足恢复上架条件，请刷新列表后核对。')
    }
    if (action === 'unpublish' && post.status !== 'PUBLISHED') {
      throw new Error('文章当前未处于已发布状态，请刷新列表后核对。')
    }
  }

  async function removeBlog(doc: KnowledgeDocumentIndex): Promise<boolean> {
    if (doc.blogId === null) {
      throw new Error('非博客文档不支持在此删除。')
    }
    if (listPending.value || mutatingBlogIds.value.includes(doc.id)) {
      return false
    }
    const blocker = blogDeletionBlocker(doc)
    if (blocker) {
      throw new Error(blocker)
    }
    const blogId = doc.blogId
    const body = deletionRequest(blogId, doc)
    addId(mutatingBlogIds, doc.id)
    try {
      await blogApi.remove(blogId, body)
      blogDeletions.delete(blogId)
      blogSessions.delete(blogId)
      feedback.success('文章已删除。')
    } catch (cause) {
      if (isClientError(cause)) {
        blogDeletions.delete(blogId)
      }
      throw cause
    } finally {
      removeId(mutatingBlogIds, doc.id)
    }
    // 按当前最新筛选与当前页刷新；若当前页落空或越界，由 loadDocuments 统一回退到最后一页非空页。
    await refreshAll()
    return true
  }

  function deletionRequest(blogId: number, doc: KnowledgeDocumentIndex) {
    const previous = blogDeletions.get(blogId)
    const body =
      previous?.revision === doc.revision
        ? previous
        : { revision: doc.revision, requestId: crypto.randomUUID() }
    blogDeletions.set(blogId, body)
    return body
  }

  function isClientError(cause: unknown) {
    return (
      cause instanceof ApiRequestError && cause.status && cause.status >= 400 && cause.status < 500
    )
  }

  function dismissSyncResult() {
    lastSyncResult.value = null
  }

  return {
    dashboard,
    overviewPending,
    overviewError,
    vectorRefreshing,
    vectorError,
    failedCleanupsPage,
    failedCleanupsPending,
    failedCleanupsError,
    retryingCleanupIds,
    documentsPage,
    listPending,
    listError,
    page,
    pageSize,
    keyword,
    publishStatusFilter,
    visibilityFilter,
    indexStatusFilter,
    updatingVisibilityIds,
    retryingDocumentIds,
    mutatingBlogIds,
    syncPending,
    lastSyncResult,
    loadOverview,
    refreshVectorSpace,
    loadFailedCleanups,
    loadDocuments,
    refreshAll,
    search,
    clearFilters,
    changeSize,
    updateVisibility,
    retryDocument,
    retryFailedCleanup,
    runReconcile,
    runBackfill,
    transitionBlog,
    removeBlog,
    dismissSyncResult,
  }
}
