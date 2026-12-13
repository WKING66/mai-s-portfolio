import type { FormError } from '@nuxt/ui'
import type { Blog, BlogPropertiesInput } from '../../api/blogs'
import type { KnowledgeDocumentStatus, KnowledgeIndexStatus } from '../../api/knowledgeAdmin'
import { BLOG_INPUT_LIMITS } from '../../constants/blogs'
import { canPurgeOnPropertiesSave } from '../knowledge/presentation'
import { blogSlugIssue } from './slug'

export type BlogProperties = Omit<BlogPropertiesInput, 'revision' | 'requestId'>

/** 草稿响应允许空值，表单和未修改判断统一使用可编辑的字符串。 */
export function editableBlogProperties(post: Blog | null): BlogProperties {
  if (!post) {
    return { title: '', slug: '', summary: '', tagIds: [], allowDownload: true }
  }
  return {
    title: post.title ?? '',
    slug: post.slug ?? '',
    summary: post.summary ?? '',
    tagIds: post.tags.map((tag) => tag.id),
    allowDownload: post.allowDownload,
  }
}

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
 * 与弹窗预期预览共用同一套资格与清理规则：
 * 仅在本次保存处于不可索引状态（含已下架）且用户勾选时附带 purgeVectorPayload。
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

  if (fields.purgeVectorPayload === true && canPurgeOnPropertiesSave(policyContext)) {
    payload.purgeVectorPayload = true
  }

  return payload
}
