import type {
  KnowledgeBuildMode,
  KnowledgeBuildModeCode,
  KnowledgeDocumentStatus,
  KnowledgeFailureReason,
  KnowledgeIndexStatus,
  KnowledgeQueueStatus,
  KnowledgeVectorStatus,
  KnowledgeVisibilityCode,
  KnowledgeVisibilityLevel,
} from '../../api/knowledgeAdmin'

/** 语义徽标颜色，严格对齐 Nuxt UI UBadge 颜色集。 */
export type KnowledgeBadgeColor = 'primary' | 'success' | 'info' | 'warning' | 'error' | 'neutral'

export interface KnowledgeStatusPresentation {
  label: string
  color: KnowledgeBadgeColor
  description?: string
}

export interface KnowledgeVisibilityOption {
  level: KnowledgeVisibilityLevel
  code: KnowledgeVisibilityCode
  label: string
  shortLabel: string
  tag: string
  color: KnowledgeBadgeColor
  description: string
}

export interface KnowledgeBuildModeOption {
  mode: KnowledgeBuildMode
  code: KnowledgeBuildModeCode
  label: string
  description: string
}

/** 可见等级展示规则的单一来源，供管理列表和文章属性弹窗共同使用。 */
export const KNOWLEDGE_VISIBILITY_OPTIONS: readonly KnowledgeVisibilityOption[] = [
  {
    level: 'L1',
    code: 1,
    label: 'L1 · 可引可看',
    shortLabel: 'L1 · 可引可看',
    tag: '公开',
    color: 'success',
    description: '访客可阅读正文，AI 回答时会在底部列出这篇文章的来源入口。',
  },
  {
    level: 'L2',
    code: 2,
    label: 'L2 · 仅讨论',
    shortLabel: 'L2 · 仅讨论',
    tag: '不露链接',
    color: 'info',
    description: '允许 AI 作为背景资料参考，但不在回答中暴露正文链接与来源行。',
  },
  {
    level: 'L3',
    code: 3,
    label: 'L3 · 禁止进 AI',
    shortLabel: 'L3 · 禁止进 AI',
    tag: '隔离',
    color: 'error',
    description: '完全不进入 AI 知识库并立即撤销检索授权；切回 L1 或 L2 时仍按原检索开关判断。',
  },
] as const

/** 单次构建时机选项，与后端 1=立即 / 2=离峰 编码对齐。 */
export const KNOWLEDGE_BUILD_MODE_OPTIONS: readonly KnowledgeBuildModeOption[] = [
  {
    mode: 'IMMEDIATE',
    code: 1,
    label: '立即更新',
    description: '本次保存后立即登记或调整同步队列，尽快进入可检索状态。',
  },
  {
    mode: 'OFF_PEAK',
    code: 2,
    label: '离峰延迟更新',
    description: '本次排入离峰时段统一处理，适合仍在频繁修订的文章。',
  },
] as const

/** 列表筛选：可见等级下拉项。 */
export const KNOWLEDGE_VISIBILITY_FILTERS: readonly {
  label: string
  value: 'ALL' | KnowledgeVisibilityLevel
}[] = [
  { label: '全部可见等级', value: 'ALL' },
  { label: 'L1 · 可引可看', value: 'L1' },
  { label: 'L2 · 仅讨论', value: 'L2' },
  { label: 'L3 · 禁止进 AI', value: 'L3' },
] as const

/** 列表筛选：索引状态下拉项。 */
export const KNOWLEDGE_INDEX_STATUS_FILTERS: readonly {
  label: string
  value: 'ALL' | KnowledgeIndexStatus
}[] = [
  { label: '全部索引状态', value: 'ALL' },
  { label: '已同步', value: 'SYNCED' },
  { label: '待同步', value: 'PENDING' },
  { label: '离峰排队', value: 'DEFERRED' },
  { label: '同步中', value: 'SYNCING' },
  { label: '自动重试中', value: 'RETRYING' },
  { label: '同步失败', value: 'FAILED' },
  { label: '未入队', value: 'NOT_QUEUED' },
  { label: '未索引', value: 'DISABLED' },
] as const

/** 文档索引状态展示映射。 */
export const KNOWLEDGE_INDEX_STATUS_META: Record<
  KnowledgeIndexStatus,
  KnowledgeStatusPresentation
> = {
  SYNCED: { label: '已同步', color: 'success' },
  PENDING: { label: '待同步', color: 'info' },
  DEFERRED: { label: '离峰排队', color: 'warning' },
  SYNCING: { label: '同步中', color: 'info' },
  RETRYING: { label: '自动重试中', color: 'warning' },
  FAILED: { label: '同步失败', color: 'error' },
  NOT_QUEUED: { label: '未入队', color: 'neutral' },
  DISABLED: { label: '未索引', color: 'neutral' },
}

/** 文档发布状态展示映射。 */
export const KNOWLEDGE_DOCUMENT_STATUS_META: Record<
  KnowledgeDocumentStatus,
  KnowledgeStatusPresentation
> = {
  PUBLISHED: { label: '已发布', color: 'success' },
  UNPUBLISHED: { label: '未发布', color: 'neutral' },
  OFFLINE: { label: '已下架', color: 'warning' },
}

/** 同步失败原因的面向业务中文说明，不暴露底层枚举名。 */
export const KNOWLEDGE_FAILURE_REASON_LABELS: Record<KnowledgeFailureReason, string> = {
  TRANSPORT: '同步网络通信异常，可点击重试重新排队',
  VENDOR: '向量模型服务暂时不可用或触发限流',
  PROJECTION: '文档内容解析或切片处理失败',
  LEASE_TIMEOUT: '同步任务处理超时，可重新排队',
}

/** 同步队列五个真实状态的中文标签与排序。 */
export const KNOWLEDGE_QUEUE_STATUS_ORDER: readonly {
  key: KnowledgeQueueStatus
  label: string
  color: KnowledgeBadgeColor
}[] = [
  { key: 'PENDING', label: '待处理', color: 'info' },
  { key: 'LEASED', label: '处理中', color: 'primary' },
  { key: 'RETRY', label: '待重试', color: 'warning' },
  { key: 'COMPLETED', label: '已完成', color: 'success' },
  { key: 'TERMINAL', label: '已终止', color: 'error' },
] as const

/** 向量空间状态展示映射，严格反映后端只读诊断结论。 */
export const KNOWLEDGE_VECTOR_STATUS_META: Record<
  KnowledgeVectorStatus,
  KnowledgeStatusPresentation
> = {
  AVAILABLE: {
    label: '当前可用',
    color: 'success',
    description: '当前首选向量配置与线上活动索引空间一致，可正常提供语义检索。',
  },
  CONFIGURATION_CHANGED: {
    label: '配置已变更',
    color: 'warning',
    description:
      '首选向量配置已与现有已入库空间不同；重建与切换能力开放前，线上问答将继续优先使用仍可用的已入库空间。',
  },
  EMPTY: {
    label: '暂无入库数据',
    color: 'neutral',
    description: '向量配置已就绪，但当前尚未入库可检索的文档向量，可先检查同步队列或执行补录。',
  },
  DISABLED: {
    label: '检索未开启',
    color: 'neutral',
    description: '站内知识检索当前处于关闭状态，问答不会调用向量索引。',
  },
  NO_CONFIGURATION: {
    label: '尚未配置模型',
    color: 'warning',
    description: '尚未在数字人配置中设置可用的向量模型执行链。',
  },
  INVALID_CONFIGURATION: {
    label: '配置待修正',
    color: 'error',
    description: '当前向量模型配置参数无效，请前往数字人配置核对模型与维度设置。',
  },
  MODEL_UNAVAILABLE: {
    label: '模型暂不可用',
    color: 'error',
    description: '向量模型服务暂不可用或未能建立连接，请稍后刷新状态。',
  },
}

/** 将可见等级枚举转换为博客属性提交所需的数值编码。 */
export function visibilityLevelToCode(level: KnowledgeVisibilityLevel): KnowledgeVisibilityCode {
  if (level === 'L1') {
    return 1
  }
  if (level === 'L2') {
    return 2
  }
  return 3
}

/** 将博客属性数值编码转换为可见等级枚举。 */
export function visibilityCodeToLevel(code: KnowledgeVisibilityCode): KnowledgeVisibilityLevel {
  if (code === 1) {
    return 'L1'
  }
  if (code === 2) {
    return 'L2'
  }
  return 'L3'
}

/** 将构建调度枚举转换为博客属性提交所需的数值编码。 */
export function buildModeToCode(mode: KnowledgeBuildMode): KnowledgeBuildModeCode {
  return mode === 'OFF_PEAK' ? 2 : 1
}

/** 将博客属性调度数值编码转换为枚举。 */
export function buildModeCodeToMode(code: KnowledgeBuildModeCode): KnowledgeBuildMode {
  return code === 2 ? 'OFF_PEAK' : 'IMMEDIATE'
}

/** 按等级查找完整展示配置。 */
export function visibilityOptionByLevel(
  level: KnowledgeVisibilityLevel,
): KnowledgeVisibilityOption {
  return (
    KNOWLEDGE_VISIBILITY_OPTIONS.find((item) => item.level === level) ??
    KNOWLEDGE_VISIBILITY_OPTIONS[0]!
  )
}

/** 按数值编码查找可见等级展示配置。 */
export function visibilityOptionByCode(code: KnowledgeVisibilityCode): KnowledgeVisibilityOption {
  return visibilityOptionByLevel(visibilityCodeToLevel(code))
}

/** 将后端 ISO 8601 时间格式化为本地简明日期时间。 */
export function formatKnowledgeTimestamp(value: string | null | undefined): string {
  if (!value) {
    return '暂无时间记录'
  }
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) {
    return value
  }
  const year = parsed.getFullYear()
  const month = String(parsed.getMonth() + 1).padStart(2, '0')
  const day = String(parsed.getDate()).padStart(2, '0')
  const hour = String(parsed.getHours()).padStart(2, '0')
  const minute = String(parsed.getMinutes()).padStart(2, '0')
  return `${year}-${month}-${day} ${hour}:${minute}`
}

/** 截断空间指纹供界面快速对比，避免展示冗长十六进制散列。 */
export function shortVectorFingerprint(fingerprint: string | null | undefined): string {
  if (!fingerprint) {
    return '未生成'
  }
  const trimmed = fingerprint.trim()
  if (trimmed.length <= 10) {
    return trimmed
  }
  return trimmed.slice(0, 8)
}

export interface BlogKnowledgeEffectInput {
  visibilityLevel: KnowledgeVisibilityCode
  aiIndexEnabled: boolean
  indexBuildMode: KnowledgeBuildModeCode
  purgeVectorPayload: boolean
  documentStatus?: KnowledgeDocumentStatus
}

export interface BlogKnowledgeEffectSummary {
  actionLabel: string
  actionColor: KnowledgeBadgeColor
  citationText: string
  scheduleText: string
  cleanupText: string
}

/**
 * 依据当前表单选择计算面向用户的中文保存预期，避免在弹窗中输出代码字段名。
 */
export function describeBlogKnowledgeEffect(
  input: BlogKnowledgeEffectInput,
): BlogKnowledgeEffectSummary {
  const isProhibited = input.visibilityLevel === 3 || !input.aiIndexEnabled
  const isPublished = input.documentStatus === undefined || input.documentStatus === 'PUBLISHED'

  let citationText: string
  if (!isProhibited && input.visibilityLevel === 1) {
    citationText = isPublished ? '回答底部列出本文来源入口' : '发布后可作为公开来源引用'
  } else if (!isProhibited && input.visibilityLevel === 2) {
    citationText = '仅作背景参考，不暴露正文链接'
  } else if (input.visibilityLevel === 3) {
    citationText = '禁止进入 AI 知识库'
  } else {
    citationText = '已暂停 AI 检索引用'
  }

  let actionLabel: string
  let actionColor: KnowledgeBadgeColor
  let scheduleText: string

  if (isProhibited) {
    actionLabel = input.purgeVectorPayload ? '撤销检索并清理历史向量' : '撤销检索授权'
    actionColor = input.purgeVectorPayload ? 'error' : 'warning'
    scheduleText = '已停用知识索引同步'
  } else if (!isPublished) {
    actionLabel = '已保存策略，待发布生效'
    actionColor = 'neutral'
    scheduleText =
      input.indexBuildMode === 2 ? '发布后按离峰时机排队同步' : '发布后按立即时机同步索引'
  } else if (input.indexBuildMode === 2) {
    actionLabel = '排入离峰延迟同步'
    actionColor = 'warning'
    scheduleText = '本次保存按离峰时段排队构建'
  } else {
    actionLabel = '立即加入同步队列'
    actionColor = 'primary'
    scheduleText = '本次保存立即登记或调整构建任务'
  }

  let cleanupText = '不清理历史向量'
  if (input.purgeVectorPayload) {
    cleanupText = isProhibited ? '保存后异步彻底清除历史向量' : '仅在失去检索资格时触发彻底清理'
  } else if (isProhibited) {
    cleanupText = '立即撤销检索授权，按常规流程撤回'
  }

  return {
    actionLabel,
    actionColor,
    citationText,
    scheduleText,
    cleanupText,
  }
}
