export const ASSISTANT_QUESTION_LIMIT = 300
export const ASSISTANT_QUOTE_LIMIT = 200
export const ASSISTANT_SOURCE_FIELD_LIMIT = 120
export const ASSISTANT_QUOTE_COLLAPSE_LINES = 3
export const ASSISTANT_QUOTE_COLLAPSE_CHARS = 80

const MAX_ENTITY_TITLE_LENGTH = 40
const MAX_PAGE_TITLE_LENGTH = 24
const QUOTE_HEADER_PATTERN = /^参考以下摘录(?:（([^）\n]+)）)?：\n/

/** 划词摘录的站内语义来源类型。 */
export type AssistantQuoteSourceType = 'blog' | 'project' | 'page' | 'assistant'

/** 划词摘录附带的来源元数据（title/slug 独立上限 120 字）。 */
export interface AssistantQuoteSource {
  type: AssistantQuoteSourceType
  title?: string
  slug?: string
}

/** 经独立 200 字长度裁剪与来源归一化后的摘录对象。 */
export interface AssistantPreparedQuote {
  text: string
  truncated: boolean
  source?: AssistantQuoteSource
  sourceLabel?: string
}

/** 解析用户提问气泡文本后的结构化结果，统一本地乐观展示与后端历史回放。 */
export interface ParsedAssistantQuestion {
  question: string
  quote?: string
  sourceLabel?: string
}

function normalizeLineBreaks(value: string): string {
  return value.replace(/\r\n?/g, '\n')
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

function formatQuoteBlock(quoteText: string): string {
  return normalizeLineBreaks(quoteText)
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n')
}

function cleanDisplaySourceLabel(rawLabel: string): string {
  const withoutSlug = rawLabel.replace(/\s*\/\s*slug:\s*.*$/i, '').trim()
  return withoutSlug.replace(/^网页内容·/, '网页内容 · ')
}

/** 规范化并按契约上限（title/slug <= 120 字）裁剪来源元数据，用于独立 source 字段提交。 */
export function normalizeAssistantQuoteSource(
  source?: AssistantQuoteSource,
): AssistantQuoteSource | undefined {
  if (!source) {
    return undefined
  }
  const title = sliceUtf16Safe(normalizeInlineText(source.title), ASSISTANT_SOURCE_FIELD_LIMIT)
  const slug = sliceUtf16Safe(normalizeInlineText(source.slug), ASSISTANT_SOURCE_FIELD_LIMIT)
  return {
    type: source.type,
    ...(title ? { title } : {}),
    ...(slug ? { slug } : {}),
  }
}

/**
 * 将来源元数据格式化为纯展示可读标签，绝不包含 `/ slug: xxx` 或内部路径：
 * - `blog` -> `博客文章《{title}》`
 * - `project` -> `项目《{title}》`
 * - `page` -> `网页内容 · {title}`
 * - `assistant` -> `对话记录`
 */
export function formatAssistantQuoteSource(source?: AssistantQuoteSource): string {
  if (!source) {
    return ''
  }
  const title = normalizeInlineText(source.title)

  if (source.type === 'blog') {
    const shortTitle = title ? clipLabel(title, MAX_ENTITY_TITLE_LENGTH) : ''
    return shortTitle ? `博客文章《${shortTitle}》` : '博客文章'
  }

  if (source.type === 'project') {
    const shortTitle = title ? clipLabel(title, MAX_ENTITY_TITLE_LENGTH) : ''
    return shortTitle ? `项目《${shortTitle}》` : '项目'
  }

  if (source.type === 'page') {
    const shortTitle = title ? clipLabel(title, MAX_PAGE_TITLE_LENGTH) : ''
    return shortTitle ? `网页内容 · ${shortTitle}` : '网页内容'
  }

  if (source.type === 'assistant') {
    return '对话记录'
  }

  return ''
}

/**
 * 裁剪用户划选文本并附带规范化来源元数据与展示标签。
 * 摘录独立受 `ASSISTANT_QUOTE_LIMIT`（200 UTF-16 码元）约束，不挤占 300 字提问额度，并保护代理对不被截断。
 */
export function prepareAssistantQuote(
  selection: string,
  source?: AssistantQuoteSource,
): AssistantPreparedQuote {
  const trimmed = normalizeLineBreaks(selection).trim()
  const truncated = trimmed.length > ASSISTANT_QUOTE_LIMIT
  const text = truncated ? sliceUtf16Safe(trimmed, ASSISTANT_QUOTE_LIMIT) : trimmed
  const normalizedSource = normalizeAssistantQuoteSource(source)
  const sourceLabel = formatAssistantQuoteSource(normalizedSource)
  return {
    text,
    truncated,
    ...(normalizedSource ? { source: normalizedSource } : {}),
    ...(sourceLabel ? { sourceLabel } : {}),
  }
}

/**
 * 生成与后端持久化完全一致的展示文本，用于前端本地乐观渲染用户气泡。
 * 摘录逐行加 `> `（空行写 `>`）以无损保留换行，来源标签绝不包含 `/ slug: xxx`。
 */
export function formatAssistantQuestion(
  question: string,
  quote: string | AssistantPreparedQuote = '',
  source?: AssistantQuoteSource,
): string {
  const trimmed = normalizeLineBreaks(question).trim()
  const rawQuote = typeof quote === 'string' ? quote : quote.text
  const quoteText = normalizeLineBreaks(rawQuote).trim()
  if (!quoteText || !trimmed) {
    return trimmed
  }
  const resolvedSource = source ?? (typeof quote === 'string' ? undefined : quote.source)
  const sourceLabel =
    formatAssistantQuoteSource(resolvedSource) ||
    (typeof quote === 'string' ? '' : cleanDisplaySourceLabel(quote.sourceLabel ?? ''))
  const header = sourceLabel ? `参考以下摘录（${sourceLabel}）：` : '参考以下摘录：'
  return `${header}\n${formatQuoteBlock(quoteText)}\n\n${trimmed}`
}

/**
 * 可逆解析用户提问气泡文本（兼容新 `> ` 引用块与旧版历史记录）：
 * - 新格式逐行解包 `> ` / `>`，即使摘录或问题本身含空行也可 100% 准确还原；
 * - 旧历史若首行含 `/ slug: xxx` 在展示层自动剔除，非 `> ` 块按首个 `\n\n` 拆解；
 * - 无摘录前缀时原样作为纯文本 `question` 返回。
 */
export function parseAssistantQuestion(rawText: string): ParsedAssistantQuestion {
  const normalized = normalizeLineBreaks(rawText)
  const headerMatch = QUOTE_HEADER_PATTERN.exec(normalized)
  if (!headerMatch) {
    return { question: normalized }
  }
  const sourceLabel = headerMatch[1] ? cleanDisplaySourceLabel(headerMatch[1]) : ''
  const rest = normalized.slice(headerMatch[0].length)
  const lines = rest.split('\n')
  const isBlockquoteLine = (line: string) => line === '>' || line.startsWith('> ')

  if (lines.length > 0 && isBlockquoteLine(lines[0]!)) {
    const quoteLines: string[] = []
    let index = 0
    while (index < lines.length && isBlockquoteLine(lines[index]!)) {
      const line = lines[index]!
      quoteLines.push(line.startsWith('> ') ? line.slice(2) : '')
      index++
    }
    if (index < lines.length && lines[index] === '') {
      index++
    }
    const quote = quoteLines.join('\n')
    const question = lines.slice(index).join('\n')
    return {
      question,
      ...(quote ? { quote } : {}),
      ...(sourceLabel ? { sourceLabel } : {}),
    }
  }

  const separatorIndex = rest.indexOf('\n\n')
  if (separatorIndex === -1) {
    return { question: normalized }
  }
  const quote = rest.slice(0, separatorIndex)
  const question = rest.slice(separatorIndex + 2)
  if (!quote.trim() || !question.trim()) {
    return { question: normalized }
  }
  return {
    question,
    quote,
    ...(sourceLabel ? { sourceLabel } : {}),
  }
}

/** 判断摘录是否超过默认展示阈值（超过 3 行或超过 80 字），用于控制气泡内摘录默认折叠。 */
export function shouldCollapseAssistantQuote(quote: string): boolean {
  if (!quote) {
    return false
  }
  const lineCount = normalizeLineBreaks(quote).split('\n').length
  return lineCount > ASSISTANT_QUOTE_COLLAPSE_LINES || quote.length > ASSISTANT_QUOTE_COLLAPSE_CHARS
}
