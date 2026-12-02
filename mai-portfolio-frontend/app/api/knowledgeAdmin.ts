import { useNuxtApp } from '#app'
import { useAuthState } from '../composables/useAuthState'
import { AUTH_ACCESS, type AuthAccess } from '../constants/auth'
import { invalidateBlogPublicCache } from '../utils/blog/publicCache'

export const KNOWLEDGE_ADMIN_PATH = '/api/v1/admin/knowledge'

/** 文档在站内的发布状态，与后端 DocumentPublishStatus 枚举一致。 */
export type KnowledgeDocumentStatus = 'UNPUBLISHED' | 'PUBLISHED' | 'OFFLINE'

/** 文档可见等级枚举：L1 可引可看，L2 仅讨论不露链接，L3 禁止进入 AI。 */
export type KnowledgeVisibilityLevel = 'L1' | 'L2' | 'L3'

/** 博客属性写入接口使用的可见等级数值编码（1=L1，2=L2，3=L3）。 */
export type KnowledgeVisibilityCode = 1 | 2 | 3

/** 同步构建调度模式：IMMEDIATE 立即入队，OFF_PEAK 离峰延迟处理。 */
export type KnowledgeBuildMode = 'IMMEDIATE' | 'OFF_PEAK'

/** 博客属性写入接口使用的构建时机数值编码（1=立即，2=离峰）。 */
export type KnowledgeBuildModeCode = 1 | 2

/** 管理端展示的文档索引状态，失败与排队状态均来自真实同步队列。 */
export type KnowledgeIndexStatus =
  'DISABLED' | 'NOT_QUEUED' | 'PENDING' | 'DEFERRED' | 'SYNCING' | 'RETRYING' | 'SYNCED' | 'FAILED'

/** 同步队列记录的失败原因分类。 */
export type KnowledgeFailureReason = 'TRANSPORT' | 'VENDOR' | 'PROJECTION' | 'LEASE_TIMEOUT'

/** 失败清理任务对应的同步动作类型：WITHDRAW 撤回授权，PURGE 彻底清理向量。 */
export type KnowledgeSyncAction = 'WITHDRAW' | 'PURGE'

/** 同步队列真实任务状态键，缺失状态由后端补零。 */
export type KnowledgeQueueStatus = 'PENDING' | 'LEASED' | 'RETRY' | 'COMPLETED' | 'TERMINAL'

/** 向量空间健康与匹配状态，由 AI Server 聚合真实配置与入库数据返回。 */
export type KnowledgeVectorStatus =
  | 'DISABLED'
  | 'NO_CONFIGURATION'
  | 'INVALID_CONFIGURATION'
  | 'MODEL_UNAVAILABLE'
  | 'EMPTY'
  | 'AVAILABLE'
  | 'CONFIGURATION_CHANGED'

/** Java 侧文档统计快照。 */
export interface KnowledgeDocumentCounts {
  totalDocuments: number
  syncedDocuments: number
  prohibitedDocuments: number
}

/** 向量空间配置摘要，fingerprint 为配置指纹。 */
export interface KnowledgeSpaceConfiguration {
  fingerprint: string
  modelId: number
  modelRevision: number
  modelKey: string
  dimensions: number
  preprocessVersion: string
}

/** AI Server 本地已入库空间及活跃文档计数。 */
export interface KnowledgeStoredSpace {
  fingerprint: string
  documents: number
}

/** AI Server 返回的只读向量空间总览；不可用时 `/overview` 中该字段为 null。 */
export interface KnowledgeVectorOverview {
  ragEnabled: boolean
  status: KnowledgeVectorStatus
  configuredSpace: KnowledgeSpaceConfiguration | null
  activeSpace: KnowledgeSpaceConfiguration | null
  storedSpaces: KnowledgeStoredSpace[]
  retrievableDocuments: number
}

/** 知识索引总览响应，包含 Java 侧文档/队列计数和可选的向量空间状态。 */
export interface KnowledgeDashboard {
  documents: KnowledgeDocumentCounts
  queueCounts: Record<KnowledgeQueueStatus, number>
  vectors: KnowledgeVectorOverview | null
}

/** 单篇文档索引投影，用于管理列表及博客属性弹窗回显。 */
export interface KnowledgeDocumentIndex {
  id: number
  blogId: number | null
  title: string | null
  summary: string | null
  status: KnowledgeDocumentStatus
  revision: number
  slug: string | null
  /** 是否存在尚未发布的工作草稿；旧版后端未返回时按无草稿处理。 */
  hasDraft?: boolean | null
  /** 是否存在已正式发布过的正文版本；用于判断是否支持从已下架恢复上架及删除限制。 */
  hasPublished?: boolean
  visibilityLevel: KnowledgeVisibilityLevel
  aiIndexEnabled: boolean
  indexBuildMode: KnowledgeBuildMode
  indexStatus: KnowledgeIndexStatus
  failureReason: KnowledgeFailureReason | null
  updatedAt: string
}

/** 文档索引管理列表分页响应。 */
export interface KnowledgeDocumentPage {
  page: number
  size: number
  total: number
  items: KnowledgeDocumentIndex[]
}

/** 文档索引列表查询参数；全部状态通过省略对应枚举字段表达。 */
export interface KnowledgeDocumentQuery {
  page?: number
  size?: number
  keyword?: string
  publishStatus?: KnowledgeDocumentStatus
  visibilityLevel?: KnowledgeVisibilityLevel
  indexStatus?: KnowledgeIndexStatus
}

/** 修改文档可见等级请求，携带乐观锁修订号与唯一请求标识。 */
export interface KnowledgeVisibilityInput {
  revision: number
  requestId: string
  visibilityLevel: KnowledgeVisibilityLevel
}

/** 修改文档可见等级结果。 */
export interface KnowledgeVisibilityResult {
  id: number
  revision: number
  visibilityLevel: KnowledgeVisibilityLevel
}

/** 重试单篇同步任务结果。 */
export interface KnowledgeRetryResult {
  changeSeq: number
  status: number
  dueAt: string
}

/** 已终止的撤回或彻底清理任务投影；包含源文档已永久删除的孤儿清理任务。 */
export interface KnowledgeFailedCleanup {
  sourceId: number
  sourceType: 'DOCUMENT'
  action: KnowledgeSyncAction
  sourceDeleted: boolean
  failureReason: KnowledgeFailureReason | null
  attemptCount: number
  updatedAt: string
}

/** 已终止清理任务分页响应。 */
export interface KnowledgeFailedCleanupPage {
  page: number
  size: number
  total: number
  items: KnowledgeFailedCleanup[]
}

/** 已终止清理任务分页查询参数。 */
export interface KnowledgeFailedCleanupQuery {
  page?: number
  size?: number
}

/** 对账与补录操作的统一请求体。 */
export interface KnowledgeSyncOperationInput {
  documentIds?: number[]
  dryRun?: boolean
}

/** 一致性对账返回统计；预演模式下 repaired 固定为 0。 */
export interface KnowledgeReconcileResult {
  checked: number
  mismatched: number
  repaired: number
}

/** 缺漏补录返回统计；预演模式下 enqueued 表示预计可补录篇数。 */
export interface KnowledgeBackfillResult {
  scanned: number
  enqueued: number
  skipped: number
}

type KnowledgeRequestOptions = NonNullable<Parameters<typeof $fetch>[1]>

type KnowledgeRequester = <T>(
  path: string,
  options: KnowledgeRequestOptions,
  access: AuthAccess,
  fallbackMessage: string,
) => Promise<T | null>

export interface KnowledgeAdminApiHooks {
  /** 文档可见等级变更成功后触发，用于清理浏览器中的公开博客缓存。 */
  onVisibilityUpdated?: () => void
}

/**
 * 构建站长知识索引管理 API 客户端。
 * 所有请求经统一认证拦截器发送，写操作自动附带会话 Cookie 与 CSRF 令牌。
 */
export function createKnowledgeAdminApi(
  request: KnowledgeRequester,
  hooks: KnowledgeAdminApiHooks = {},
) {
  async function requireData<T>(
    path: string,
    options: KnowledgeRequestOptions,
    fallbackMessage: string,
  ): Promise<T> {
    const result = await request<T>(path, options, AUTH_ACCESS.OWNER, fallbackMessage)
    if (result === null) {
      throw new Error(fallbackMessage)
    }
    return result
  }

  return {
    /** 读取知识索引总览（文档计数、队列计数与向量空间状态）。 */
    overview: () =>
      requireData<KnowledgeDashboard>(
        `${KNOWLEDGE_ADMIN_PATH}/overview`,
        {},
        '读取知识索引总览失败，请重试。',
      ),

    /** 独立读取向量空间状态；AI 服务不可用时返回 503。 */
    vectorSpace: () =>
      requireData<KnowledgeVectorOverview>(
        `${KNOWLEDGE_ADMIN_PATH}/vector-space`,
        {},
        '读取向量空间状态失败，请稍后重试。',
      ),

    /** 分页检索文档索引列表，自动清理空白关键词并省略未选筛选项。 */
    documents: ({
      page = 1,
      size = 10,
      keyword = '',
      publishStatus,
      visibilityLevel,
      indexStatus,
    }: KnowledgeDocumentQuery = {}) => {
      const trimmedKeyword = keyword.trim()
      return requireData<KnowledgeDocumentPage>(
        `${KNOWLEDGE_ADMIN_PATH}/documents`,
        {
          query: {
            page,
            size,
            ...(trimmedKeyword ? { keyword: trimmedKeyword } : {}),
            ...(publishStatus ? { publishStatus } : {}),
            ...(visibilityLevel ? { visibilityLevel } : {}),
            ...(indexStatus ? { indexStatus } : {}),
          },
        },
        '读取文档索引列表失败，请重试。',
      )
    },

    /** 按文档 ID 读取单篇文档的索引属性，供博客属性弹窗回显。 */
    document: (id: number) =>
      requireData<KnowledgeDocumentIndex>(
        `${KNOWLEDGE_ADMIN_PATH}/documents/${id}`,
        {},
        '读取文档索引属性失败，请重试。',
      ),

    /** 快捷调整单篇文档的可见等级（L1 / L2 / L3），成功后清理公开博客缓存。 */
    updateVisibility: async (id: number, body: KnowledgeVisibilityInput) => {
      const result = await requireData<KnowledgeVisibilityResult>(
        `${KNOWLEDGE_ADMIN_PATH}/documents/${id}/visibility`,
        { method: 'PATCH', body },
        '修改文档可见等级失败，请重试。',
      )
      hooks.onVisibilityUpdated?.()
      return result
    },

    /** 重新排队处于失败终止态的单篇同步或清理任务（支持已删除文档的 sourceId）。 */
    retry: (id: number) =>
      requireData<KnowledgeRetryResult>(
        `${KNOWLEDGE_ADMIN_PATH}/documents/${id}/retry`,
        { method: 'POST' },
        '重试同步任务失败，请重试。',
      ),

    /** 分页读取处于终止状态的撤回/彻底清理任务（含文档已永久删除的孤儿任务）。 */
    failedCleanups: ({ page = 1, size = 12 }: KnowledgeFailedCleanupQuery = {}) =>
      requireData<KnowledgeFailedCleanupPage>(
        `${KNOWLEDGE_ADMIN_PATH}/sync/failed-cleanups`,
        { query: { page, size } },
        '读取失败清理任务列表失败，请重试。',
      ),

    /** 核对文档与同步队列目标一致性；dryRun 为 true 时仅预演不写入。 */
    reconcile: (body: KnowledgeSyncOperationInput = {}) =>
      requireData<KnowledgeReconcileResult>(
        `${KNOWLEDGE_ADMIN_PATH}/sync/reconcile`,
        { method: 'POST', body },
        body.dryRun ? '一致性预演失败，请重试。' : '执行一致性修复失败，请重试。',
      ),

    /** 扫描并补录尚未登记的文档；dryRun 为 true 时仅统计可补录篇数。 */
    backfill: (body: KnowledgeSyncOperationInput = {}) =>
      requireData<KnowledgeBackfillResult>(
        `${KNOWLEDGE_ADMIN_PATH}/sync/backfill`,
        { method: 'POST', body },
        body.dryRun ? '回填预演失败，请重试。' : '执行回填补录失败，请重试。',
      ),
  }
}

export type KnowledgeAdminApi = ReturnType<typeof createKnowledgeAdminApi>

/** 绑定当前 Nuxt 应用会话的知识索引管理 API 入口。 */
export function useKnowledgeAdminApi(): KnowledgeAdminApi {
  const authState = useAuthState()
  const nuxtApp = useNuxtApp()
  return createKnowledgeAdminApi(
    (path, options, access, fallbackMessage) =>
      authState.request(path, options, access, fallbackMessage),
    {
      onVisibilityUpdated: () => invalidateBlogPublicCache(nuxtApp),
    },
  )
}
