import type { FormError } from '@nuxt/ui'
import type { BlogPropertiesInput } from '../../api/blogs'
import { BLOG_INPUT_LIMITS } from '../../constants/blogs'
import { blogSlugIssue } from './slug'

export type BlogProperties = Omit<BlogPropertiesInput, 'revision' | 'requestId'>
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
 * 仅在知识策略成功回显时附带可见等级与 AI 开关；单次构建时机与向量清理按本次实际改动条件发送。
 */
export function buildBlogPropertiesSubmission(
  fields: BlogProperties,
  baseline: BlogProperties | undefined,
  knowledgeLoaded: boolean,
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
  const knowledgeStrategyChanged =
    fields.visibilityLevel !== baseline.visibilityLevel ||
    fields.aiIndexEnabled !== baseline.aiIndexEnabled ||
    fields.indexBuildMode !== baseline.indexBuildMode
  if (knowledgeStrategyChanged && fields.indexBuildMode !== undefined) {
    payload.indexBuildMode = fields.indexBuildMode
  }
  if (fields.purgeVectorPayload === true) {
    payload.purgeVectorPayload = true
  }
  return payload
}
