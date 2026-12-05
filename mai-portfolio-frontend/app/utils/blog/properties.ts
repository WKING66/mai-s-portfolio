import type { FormError } from '@nuxt/ui'
import type { BlogPropertiesInput } from '../../api/blogs'
import type { KnowledgeDocumentStatus, KnowledgeIndexStatus } from '../../api/knowledgeAdmin'
import { BLOG_INPUT_LIMITS } from '../../constants/blogs'
import {
  canPurgeOnPropertiesSave,
  canScheduleBuildModeOnPropertiesSave,
} from '../knowledge/presentation'
import { blogSlugIssue } from './slug'

export type BlogProperties = Omit<BlogPropertiesInput, 'revision' | 'requestId'>

export interface BlogPropertiesSubmissionContext {
  documentStatus?: KnowledgeDocumentStatus | null
  indexStatus?: KnowledgeIndexStatus | null
}

export function sameBlogProperties(left: BlogProperties, right: BlogProperties) {
  return (
    left.title === right.title &&
    left.slug === right.slug &&
    left.summary === right.summary &&
    left.allowDownload === right.allowDownload &&
    left.visibilityLevel === right.visibilityLevel &&
    left.aiIndexEnabled === right.aiIndexEnabled &&
    left.indexBuildMode === right.indexBuildMode &&
    left.purgeVectorPayload === right.purgeVectorPayload &&
    JSON.stringify([...left.tagIds].sort()) === JSON.stringify([...right.tagIds].sort())
  )
}

export function validateBlogProperties(value: BlogProperties, savedSlug: string): FormError[] {
  const errors: FormError[] = []
  const issue = value.slug === savedSlug ? '' : blogSlugIssue(value.slug.trim() ? value.slug : '')
  if (issue) {
    errors.push({ name: 'slug', message: issue })
  }
  if (value.title.length > BLOG_INPUT_LIMITS.title) {
    errors.push({ name: 'title', message: `标题最多 ${BLOG_INPUT_LIMITS.title} 字。` })
  }
  if (value.summary.length > BLOG_INPUT_LIMITS.summary) {
    errors.push({ name: 'summary', message: `摘要最多 ${BLOG_INPUT_LIMITS.summary} 字。` })
  }
  return errors
}

/**
 * 组装文章属性提交快照。
 * 与弹窗预期预览共用同一套资格、调度与清理规则：
 * 1. 仅在本次保存确实会登记或调整未领取构建任务时附带 indexBuildMode；
 * 2. 仅在本次保存处于不可索引状态（含已下架）且用户勾选时附带 purgeVectorPayload。
 */
export function buildBlogPropertiesSubmission(
  fields: BlogProperties,
  baseline: BlogProperties | undefined,
  knowledgeLoaded: boolean,
  context: BlogPropertiesSubmissionContext = {},
): BlogProperties {
  const payload: BlogProperties = {
    title: fields.title,
    slug: fields.slug,
    summary: fields.summary,
    tagIds: [...fields.tagIds],
    allowDownload: fields.allowDownload,
  }
  if (!knowledgeLoaded || !baseline) {
    return payload
  }
  payload.visibilityLevel = fields.visibilityLevel
  payload.aiIndexEnabled = fields.aiIndexEnabled

  const policyContext = {
    visibilityLevel: fields.visibilityLevel,
    aiIndexEnabled: fields.aiIndexEnabled,
    documentStatus: context.documentStatus,
    indexStatus: context.indexStatus,
    baselineVisibilityLevel: baseline.visibilityLevel,
    baselineAiIndexEnabled: baseline.aiIndexEnabled,
  }

  const knowledgeStrategyChanged =
    fields.visibilityLevel !== baseline.visibilityLevel ||
    fields.aiIndexEnabled !== baseline.aiIndexEnabled ||
    fields.indexBuildMode !== baseline.indexBuildMode

  if (
    knowledgeStrategyChanged &&
    fields.indexBuildMode !== undefined &&
    canScheduleBuildModeOnPropertiesSave(policyContext)
  ) {
    payload.indexBuildMode = fields.indexBuildMode
  }

  if (fields.purgeVectorPayload === true && canPurgeOnPropertiesSave(policyContext)) {
    payload.purgeVectorPayload = true
  }

  return payload
}
