import { BLOG_INPUT_LIMITS } from '../../constants/blogs'

export const ASSISTANT_QUESTION_LIMIT = 300
export const ASSISTANT_QUOTE_LIMIT = 200

const MAX_ENTITY_TITLE_LENGTH = 24
const MIN_BLOG_TITLE_LENGTH = 8
const MAX_PAGE_TITLE_LENGTH = 16
const MAX_BLOG_SLUG_LENGTH = BLOG_INPUT_LIMITS.slug
const QUOTE_WRAPPER_WITH_SOURCE_LENGTH = '参考以下摘录（）：\n\n\n'.length
const MIN_QUICK_ACTION_RESERVE = 8
const MIN_DYNAMIC_QUOTE_LIMIT = 16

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
 * 将来源元数据格式化为精炼可读标识。
 * 博客文章在契约上限（160 字符）内完整保留 `slug` 以区分同名文章；
 * 当 `slug` 较长时优先收紧标题展示长度，配合 `resolveAssistantQuoteLimit` 共同保障不超出 300 字提问预算。
 */
export function formatAssistantQuoteSource(source?: AssistantQuoteSource): string {
  if (!source) {
    return ''
  }
  const title = normalizeInlineText(source.title)
  const slug = normalizeInlineText(source.slug)

  if (source.type === 'blog') {
    const safeSlug = slug && slug.length <= MAX_BLOG_SLUG_LENGTH ? slug : ''
    const titleBudget =
      safeSlug.length > 40
        ? Math.max(MIN_BLOG_TITLE_LENGTH, Math.min(MAX_ENTITY_TITLE_LENGTH, 64 - safeSlug.length))
        : MAX_ENTITY_TITLE_LENGTH
    const shortTitle = title ? clipLabel(title, titleBudget) : ''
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
    if (title === 'AI对话回复' || title === '对话记录') {
      return title
    }
    const shortTitle = title ? clipLabel(title, MAX_PAGE_TITLE_LENGTH) : ''
    return shortTitle ? `对话记录·${shortTitle}` : '对话记录'
  }

  return ''
}

/**
 * 计算当前来源下允许引用的最大 UTF-16 码元长度：
 * 始终以 `ASSISTANT_QUOTE_LIMIT`（200）为上界，并扣减来源标识与快捷动作预留空间，
 * 确保即使文章携带 160 字符长 `slug`，快捷提问仍不超过 `ASSISTANT_QUESTION_LIMIT`（300）。
 */
export function resolveAssistantQuoteLimit(source?: AssistantQuoteSource): number {
  const sourceLabel = formatAssistantQuoteSource(source)
  if (!sourceLabel) {
    return ASSISTANT_QUOTE_LIMIT
  }
  const remaining =
    ASSISTANT_QUESTION_LIMIT -
    QUOTE_WRAPPER_WITH_SOURCE_LENGTH -
    sourceLabel.length -
    MIN_QUICK_ACTION_RESERVE
  return Math.min(ASSISTANT_QUOTE_LIMIT, Math.max(MIN_DYNAMIC_QUOTE_LIMIT, remaining))
}

/**
 * 裁剪用户划选文本并附带规范化来源标签。
 * 裁剪按 UTF-16 码元计数且保护代理对不被截断；若存在长来源标识，自动按剩余预算收紧摘录上限。
 */
export function prepareAssistantQuote(
  selection: string,
  source?: AssistantQuoteSource,
): AssistantPreparedQuote {
  const trimmed = selection.trim()
  const maxQuoteLength = resolveAssistantQuoteLimit(source)
  const truncated = trimmed.length > maxQuoteLength
  // Java String.length and browser maxlength both count UTF-16 code units.
  // Keep a surrogate pair intact when the selection crosses the limit.
  const text = truncated ? sliceUtf16Safe(trimmed, maxQuoteLength) : trimmed
  const sourceLabel = formatAssistantQuoteSource(source)
  if (source && sourceLabel) {
    return { text, truncated, source, sourceLabel }
  }
  return { text, truncated }
}

/**
 * 组装发送给 AI 向导的最终提问文本。
 * - 当 `question` 去除首尾空白后为空时返回空串，自动省略摘录；当摘录正文为空时仅返回裁剪后的 `question`。
 * - 本函数只负责无损拼装最终字符串，不做静默截断；总长度（`ASSISTANT_QUESTION_LIMIT = 300` UTF-16 码元）
 *   由界面提交层（`HomeAssistant.vue`）实时提示并拦截、`useSiteAssistant.ts` 二次兜底，并由后端接口做最终权威校验。
 */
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
