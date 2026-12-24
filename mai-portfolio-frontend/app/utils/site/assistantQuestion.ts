export const ASSISTANT_QUESTION_LIMIT = 300
export const ASSISTANT_QUOTE_LIMIT = 200
export const ASSISTANT_SOURCE_FIELD_LIMIT = 120
export const ASSISTANT_QUOTE_COLLAPSE_LINES = 3
export const ASSISTANT_QUOTE_COLLAPSE_CHARS = 80

const QUOTE_HEADER_WITH_SOURCE_PATTERN = /^参考以下摘录（(.+)）：$/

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
 * 将来源元数据格式化为纯展示可读标签，与后端持久化规则完全对齐：
 * - 保留合法标题（含 `CI/CD` 等普通斜杠与中文括号，上限 120 字，仅清理换行与多余空白），绝不拼接 `/ slug: xxx`；
 * - `blog` -> `博客文章《{title}》`
 * - `project` -> `项目《{title}》`
 * - `page` -> `网页内容 · {title}`
 * - `assistant` -> `对话记录`
 */
export function formatAssistantQuoteSource(source?: AssistantQuoteSource): string {
  if (!source) {
    return ''
  }
  const title = sliceUtf16Safe(normalizeInlineText(source.title), ASSISTANT_SOURCE_FIELD_LIMIT)

  if (source.type === 'blog' || source.type === 'project') {
    const label = { blog: '博客文章', project: '项目' }[source.type]
    return title ? `${label}《${title}》` : label
  }

  if (source.type === 'page') {
    return title ? `网页内容 · ${title}` : '网页内容'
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
  const header = quoteHeader(quote, source)
  return `${header}\n${formatQuoteBlock(quoteText)}\n\n${trimmed}`
}

/**
 * 可逆解析用户提问气泡文本（兼容新 `> ` 引用块与旧版历史记录）：
 * - 首行按行首 `参考以下摘录（` 与行末 `）：` 匹配，完整支持标题内含中文括号（如 `部署指南（上）`）；
 * - 仅当第 2 行至首个空行分隔符之间的每一行均以 `>` 开头且后续存在非空问题正文时，才按新引用块格式逐行解包；
 * - 否则回退旧版 `\n\n` 拆解（自动剔除首行 `/ slug: xxx` 尾缀），无摘录前缀则原样作为纯文本 `question` 返回。
 */
export function parseAssistantQuestion(rawText: string): ParsedAssistantQuestion {
  const normalized = normalizeLineBreaks(rawText)
  const firstNewline = normalized.indexOf('\n')
  if (firstNewline === -1) {
    return { question: normalized }
  }
  const sourceLabel = parseQuoteHeader(normalized.slice(0, firstNewline))
  if (sourceLabel === undefined) {
    return { question: normalized }
  }
  const rest = normalized.slice(firstNewline + 1)
  const block = parseQuoteBlock(rest, sourceLabel)
  if (block) {
    return block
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

function parseQuoteHeader(firstLine: string) {
  if (firstLine === '参考以下摘录：') {
    return ''
  }
  const label = QUOTE_HEADER_WITH_SOURCE_PATTERN.exec(firstLine)?.[1]
  return label ? cleanDisplaySourceLabel(label) : undefined
}

function parseQuoteBlock(rest: string, sourceLabel: string) {
  const lines = rest.split('\n')
  const isBlockquoteLine = (line: string) => line === '>' || line.startsWith('> ')
  const blankLineIndex = lines.indexOf('')

  if (blankLineIndex > 0) {
    const candidateQuoteLines = lines.slice(0, blankLineIndex)
    const candidateQuestion = lines.slice(blankLineIndex + 1).join('\n')
    if (candidateQuoteLines.every(isBlockquoteLine) && candidateQuestion.trim().length > 0) {
      const quote = candidateQuoteLines
        .map((line) => (line.startsWith('> ') ? line.slice(2) : ''))
        .join('\n')
      return {
        question: candidateQuestion,
        ...(quote ? { quote } : {}),
        ...(sourceLabel ? { sourceLabel } : {}),
      }
    }
  }
}

function quoteHeader(quote: string | AssistantPreparedQuote, source?: AssistantQuoteSource) {
  const resolvedSource = source ?? (typeof quote === 'string' ? undefined : quote.source)
  const sourceLabel =
    formatAssistantQuoteSource(resolvedSource) ||
    (typeof quote === 'string' ? '' : cleanDisplaySourceLabel(quote.sourceLabel ?? ''))
  return sourceLabel ? `参考以下摘录（${sourceLabel}）：` : '参考以下摘录：'
}

/** 判断摘录是否超过默认展示阈值（超过 3 行或超过 80 字），用于控制气泡内摘录默认折叠。 */
export function shouldCollapseAssistantQuote(quote: string): boolean {
  if (!quote) {
    return false
  }
  const lineCount = normalizeLineBreaks(quote).split('\n').length
  return lineCount > ASSISTANT_QUOTE_COLLAPSE_LINES || quote.length > ASSISTANT_QUOTE_COLLAPSE_CHARS
}
