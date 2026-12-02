import { ref, shallowRef } from 'vue'
import {
  useKnowledgeAdminApi,
  type KnowledgeBackfillResult,
  type KnowledgeDashboard,
  type KnowledgeDocumentIndex,
  type KnowledgeDocumentPage,
  type KnowledgeFailedCleanup,
  type KnowledgeFailedCleanupPage,
  type KnowledgeIndexStatus,
  type KnowledgeReconcileResult,
  type KnowledgeVectorOverview,
  type KnowledgeVisibilityLevel,
} from '../api/knowledgeAdmin'
import { ApiRequestError } from '../api/request'
import { ADMIN_DEFAULT_PAGE_SIZE, ADMIN_PAGE_SIZES } from '../constants/admin'
import { visibilityOptionByLevel } from '../utils/knowledge/presentation'
import { useFeedback } from './useFeedback'

export type KnowledgeWorkspaceSection = 'overview' | 'list'
export type KnowledgeVisibilityFilter = 'ALL' | KnowledgeVisibilityLevel
export type KnowledgeIndexStatusFilter = 'ALL' | KnowledgeIndexStatus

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

/**
 * 协调 `/admin/knowledge` 总览统计、只读向量状态、失败清理任务、同步队列运维和文档分页列表。
 * 总览刷新与独立向量刷新共用同一向量请求序号，防止迟到的总览响应覆盖较新的向量结果或 503 错误。
 */
export function useAdminKnowledge() {
  const api = useKnowledgeAdminApi()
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
  const visibilityFilter = ref<KnowledgeVisibilityFilter>('ALL')
  const appliedVisibility = ref<KnowledgeVisibilityFilter>('ALL')
  const indexStatusFilter = ref<KnowledgeIndexStatusFilter>('ALL')
  const appliedIndexStatus = ref<KnowledgeIndexStatusFilter>('ALL')

  const updatingVisibilityIds = ref<number[]>([])
  const retryingDocumentIds = ref<number[]>([])
  const syncPending = ref<KnowledgeSyncActionKind | null>(null)
  const lastSyncResult = shallowRef<KnowledgeSyncActionSummary | null>(null)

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
      if (result.items.length === 0 && result.total > 0 && nextPage > FIRST_PAGE) {
        const lastPage = Math.max(FIRST_PAGE, Math.ceil(result.total / FAILED_CLEANUPS_PAGE_SIZE))
        if (lastPage < nextPage) {
          failedCleanupsPageNumber.value = lastPage
          result = await api.failedCleanups({
            page: lastPage,
            size: FAILED_CLEANUPS_PAGE_SIZE,
          })
          if (current !== failedCleanupsGeneration) {
            return
          }
        }
      }
      failedCleanupsPage.value = result
    } catch (cause) {
      if (current !== failedCleanupsGeneration) {
        return
      }
      failedCleanupsError.value =
        cause instanceof Error ? cause.message : '失败清理任务列表读取失败。'
    } finally {
      if (current === failedCleanupsGeneration) {
        failedCleanupsPending.value = false
      }
    }
  }

  async function loadDocuments(nextPage = page.value) {
    const current = ++listGeneration
    listPending.value = true
    page.value = nextPage
    listError.value = ''
    try {
      const baseQuery = {
        size: pageSize.value,
        keyword: appliedKeyword.value,
        ...(appliedVisibility.value === 'ALL' ? {} : { visibilityLevel: appliedVisibility.value }),
        ...(appliedIndexStatus.value === 'ALL' ? {} : { indexStatus: appliedIndexStatus.value }),
      }
      let result = await api.documents({
        page: nextPage,
        ...baseQuery,
      })
      if (current !== listGeneration) {
        return
      }
      // 筛选结果缩减导致当前页落空且仍有数据时，回退重拉一次尾页保持列表可见。
      if (result.items.length === 0 && result.total > 0 && nextPage > FIRST_PAGE) {
        const lastPage = Math.max(FIRST_PAGE, Math.ceil(result.total / pageSize.value))
        if (lastPage < nextPage) {
          page.value = lastPage
          result = await api.documents({
            page: lastPage,
            ...baseQuery,
          })
          if (current !== listGeneration) {
            return
          }
        }
      }
      documentsPage.value = result
    } catch (cause) {
      if (current !== listGeneration) {
        return
      }
      documentsPage.value = null
      listError.value = cause instanceof Error ? cause.message : '文档索引列表读取失败。'
    } finally {
      if (current === listGeneration) {
        listPending.value = false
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
    appliedVisibility.value = visibilityFilter.value
    appliedIndexStatus.value = indexStatusFilter.value
    await loadDocuments(FIRST_PAGE)
  }

  async function clearFilters() {
    keyword.value = ''
    visibilityFilter.value = 'ALL'
    indexStatusFilter.value = 'ALL'
    appliedKeyword.value = ''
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
      if (cause instanceof ApiRequestError && cause.status === 409) {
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
      if (cause instanceof ApiRequestError && (cause.status === 404 || cause.status === 409)) {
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
      if (cause instanceof ApiRequestError && cause.code === 'SOURCE_NOT_QUEUED') {
        feedback.info(`文档 #${item.sourceId} 的清理任务已完成或已移出队列，正在刷新列表。`)
        failedCleanupsPageNumber.value = nextCleanupPage
        await refreshAll()
      } else if (cause instanceof ApiRequestError && cause.code === 'SOURCE_NOT_TERMINAL') {
        feedback.info(`文档 #${item.sourceId} 的清理任务已在重新处理中，正在刷新列表。`)
        await refreshAll()
      } else {
        feedback.error(cause, '重试清理任务失败，请重试。')
        if (cause instanceof ApiRequestError && (cause.status === 404 || cause.status === 409)) {
          await refreshAll()
        }
      }
      return false
    } finally {
      removeId(retryingCleanupIds, item.sourceId)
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
    visibilityFilter,
    indexStatusFilter,
    updatingVisibilityIds,
    retryingDocumentIds,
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
    dismissSyncResult,
  }
}
