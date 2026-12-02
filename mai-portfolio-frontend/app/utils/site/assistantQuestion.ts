export const ASSISTANT_QUESTION_LIMIT = 300
export const ASSISTANT_QUOTE_LIMIT = 200

const MAX_ENTITY_TITLE_LENGTH = 24
const MAX_PAGE_TITLE_LENGTH = 16
const MAX_BLOG_SLUG_LENGTH = 40

/** 划词摘录的站内语义来源类型。 */
export type AssistantQuoteSourceType = 'blog' | 'project' | 'page' | 'assistant'

/** 划词摘录附带的来源元数据。 */
export interface AssistantQuoteSource {
  type: AssistantQuoteSourceType
  title?: string
  slug?: string
}

/** 经长度裁剪与来源归一化后的摘录对象。 */
export interface AssistantPreparedQuote {
  text: string
  truncated: boolean
  source?: AssistantQuoteSource
  sourceLabel?: string
}

function normalizeInlineText(value: string | undefined): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

function sliceUtf16Safe(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value
  }
  const prefix = value.slice(0, maxLength)
  return prefix.replace(/[\uD800-\uDBFF]$/, '')
}

function clipLabel(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value
  }
  const body = sliceUtf16Safe(value, Math.max(1, maxLength - 1)).trimEnd()
  return body ? `${body}…` : ''
}

/**
 * 将来源元数据格式化为精炼可读标识，严格控制长度以免挤占 300 字提问预算。
 * 超长 slug 不做截断伪造，避免向后端或模型传递失真标识。
 */
export function formatAssistantQuoteSource(source?: AssistantQuoteSource): string {
  if (!source) {
    return ''
  }
  const title = normalizeInlineText(source.title)
  const slug = normalizeInlineText(source.slug)

  if (source.type === 'blog') {
    const shortTitle = title ? clipLabel(title, MAX_ENTITY_TITLE_LENGTH) : ''
    const safeSlug = slug && slug.length <= MAX_BLOG_SLUG_LENGTH ? slug : ''
    if (shortTitle && safeSlug) {
      return `博客文章《${shortTitle}》 / slug: ${safeSlug}`
    }
    if (shortTitle) {
      return `博客文章《${shortTitle}》`
    }
    if (safeSlug) {
      return `博客文章 / slug: ${safeSlug}`
    }
    return '博客文章'
  }

  if (source.type === 'project') {
    const shortTitle = title ? clipLabel(title, MAX_ENTITY_TITLE_LENGTH) : ''
    return shortTitle ? `项目《${shortTitle}》` : '项目'
  }

  if (source.type === 'page') {
    const shortTitle = title ? clipLabel(title, MAX_PAGE_TITLE_LENGTH) : ''
    return shortTitle ? `网页内容·${shortTitle}` : '网页内容'
  }

  if (source.type === 'assistant') {
    return 'AI对话回复'
  }

  return ''
}

export function prepareAssistantQuote(
  selection: string,
  source?: AssistantQuoteSource,
): AssistantPreparedQuote {
  const trimmed = selection.trim()
  const truncated = trimmed.length > ASSISTANT_QUOTE_LIMIT
  // Java String.length and browser maxlength both count UTF-16 code units.
  // Keep a surrogate pair intact when the selection crosses the limit.
  const text = truncated ? sliceUtf16Safe(trimmed, ASSISTANT_QUOTE_LIMIT) : trimmed
  const sourceLabel = formatAssistantQuoteSource(source)
  if (source && sourceLabel) {
    return { text, truncated, source, sourceLabel }
  }
  return { text, truncated }
}

export function formatAssistantQuestion(
  question: string,
  quote: string | AssistantPreparedQuote = '',
  source?: AssistantQuoteSource,
): string {
  const trimmed = question.trim()
  const quoteText = typeof quote === 'string' ? quote : quote.text
  if (!quoteText || !trimmed) {
    return trimmed
  }
  const resolvedSource = source ?? (typeof quote === 'string' ? undefined : quote.source)
  const sourceLabel =
    formatAssistantQuoteSource(resolvedSource) ||
    (typeof quote === 'string' ? '' : (quote.sourceLabel ?? ''))
  if (sourceLabel) {
    return `参考以下摘录（${sourceLabel}）：\n${quoteText}\n\n${trimmed}`
  }
  return `参考以下摘录：\n${quoteText}\n\n${trimmed}`
}
