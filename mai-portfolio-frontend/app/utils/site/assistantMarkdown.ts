import DOMPurify from 'dompurify'
import { ElementType, parseDocument } from 'htmlparser2'
import { Marked, Renderer } from 'marked'
import { MATH_LIMITS } from '../markdown/katexRender'
import { parseAnswerCitationSegments, type AnswerSegment } from './assistantCitations'

/** 回答正文安全渲染允许输出的 HTML 标签白名单。 */
export type AnswerMarkdownTag =
  | 'p'
  | 'br'
  | 'strong'
  | 'b'
  | 'em'
  | 'i'
  | 'del'
  | 's'
  | 'code'
  | 'pre'
  | 'blockquote'
  | 'ul'
  | 'ol'
  | 'li'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'hr'
  | 'a'
  | 'table'
  | 'thead'
  | 'tbody'
  | 'tr'
  | 'th'
  | 'td'
  | 'sup'
  | 'sub'

/** 消毒后的回答 Markdown AST 节点，供组件直接映射为 Vue VNode，不经由 v-html 注入。 */
export type AnswerMarkdownNode =
  | { kind: 'text'; text: string }
  | { kind: 'citation'; index: number; label: string }
  | { kind: 'mermaid'; index: number; code: string; closed: boolean }
  | {
      kind: 'math'
      index: number
      source: string
      raw: string
      block: boolean
      overLimit: boolean
    }
  | {
      kind: 'element'
      tag: AnswerMarkdownTag
      attrs?: Readonly<Record<string, string>>
      children: readonly AnswerMarkdownNode[]
    }

/** 可注入的 DOMPurify 精简接口，便于单测验证浏览器态消毒配置。 */
export interface AnswerHtmlPurifier {
  readonly isSupported: boolean
  sanitize(source: string, config: Record<string, unknown>): string
}

/**
 * `parseAnswerMarkdownNodes` 的可选解析参数。
 * - `segments`：可选的预解析引用片段，传入时必须由同一份 `text` 与 `sources` 经 `parseAnswerCitationSegments` 生成，以复用分段结果并避免重复扫描；
 * - `purifier`：可选的 DOMPurify 兼容消毒器注入点，缺省使用内置 `DOMPurify`，主要用于单测或特定运行时验证消毒契约。
 */
export interface ParseAnswerMarkdownOptions {
  segments?: readonly AnswerSegment[]
  purifier?: AnswerHtmlPurifier
  /** 标识当前正文是否仍处于 SSE 流式输出中；为 true 时未以换行结束的尾行围栏不提前判为闭合。 */
  streaming?: boolean
}

const ALLOWED_TAGS = new Set<AnswerMarkdownTag>([
  'p',
  'br',
  'strong',
  'b',
  'em',
  'i',
  'del',
  's',
  'code',
  'pre',
  'blockquote',
  'ul',
  'ol',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'a',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'sup',
  'sub',
])

/** 必须连同子节点一并剥离的危险或不可信容器标签。 */
const DROP_CONTENT_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'svg',
  'math',
  'form',
  'input',
  'textarea',
  'select',
  'option',
  'button',
  'noscript',
  'template',
  'img',
  'video',
  'audio',
  'source',
  'canvas',
  'meta',
  'link',
  'base',
  'title',
])

const ALLOWED_ATTRS_BY_TAG: Readonly<Partial<Record<AnswerMarkdownTag, ReadonlySet<string>>>> = {
  a: new Set(['href', 'title', 'target', 'rel']),
  ol: new Set(['start']),
  th: new Set(['colspan', 'rowspan', 'align']),
  td: new Set(['colspan', 'rowspan', 'align']),
}

const DOMPURIFY_CONFIG = {
  ALLOWED_TAGS: [...ALLOWED_TAGS],
  ALLOWED_ATTR: ['href', 'title', 'target', 'rel', 'start', 'colspan', 'rowspan', 'align'],
  FORBID_TAGS: [...DROP_CONTENT_TAGS],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  ALLOW_UNKNOWN_PROTOCOLS: false,
  RETURN_TRUSTED_TYPE: false,
} as const

const ALLOWED_CELL_ALIGN = new Set(['left', 'center', 'right'])
const CODE_CONTAINER_TAGS = new Set<AnswerMarkdownTag>(['code', 'pre'])
const STRUCTURAL_CONTAINER_TAGS = new Set<AnswerMarkdownTag>([
  'ul',
  'ol',
  'table',
  'thead',
  'tbody',
  'tr',
])
const INTERNAL_LINK_ORIGIN = 'https://assistant-link.invalid'
const SAFE_EXTERNAL_URL_PREFIX = /^https?:\/\//i
const SAFE_MAILTO_PROTOCOL = /^mailto:/i
// 仅识别常见公开顶级域名，移除 .cc 等源码后缀；对 .app/.dev/.io/.net 要求带路径，
// 避免将 README.md、main.cc、ASP.NET、java.io、com.example.app 或版本号误判为外链；
// 路径允许非空白 Unicode 字符（如中文百科路径），同时排除控制字符、中英文标点与引用占位符避免吞入正文。
const BARE_DOMAIN_REGEX =
  /\b(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+(?:(?:com|org|edu|gov|cn|me|co|ai|xyz|site|tech|info|top|pro|gg|tv|uk|jp|de|fr|ca|au|hk|tw|sg)(?:(?:[/?#][^\s\p{Cc}<>"'`\u2014\u2018-\u201F\u2026\u27E6\u27E7\u3000-\u303F\uFF00-\uFFEF]*)|(?=$|[^A-Za-z0-9_.-]))|(?:app|dev|io|net)\/[^\s\p{Cc}<>"'`\u2014\u2018-\u201F\u2026\u27E6\u27E7\u3000-\u303F\uFF00-\uFFEF]+)/giu
const BARE_DOMAIN_INVALID_PREFIX = /[A-Za-z0-9_./@:\\-]/

// 使用 Unicode 数学白方括号（Ps/Pe 标点类别）包裹占位符，既无 Markdown 语法含义，
// 又能保持 CommonMark 对标点后加粗闭合（如 **能吃辣。**[1]）的 flanking 判定。
const PLACEHOLDER_OPEN = '\u27E6'
const PLACEHOLDER_CLOSE = '\u27E7'

/** 当前解析提取出的数学公式记录，仅通过本次随机占位符映射回 AST。 */
interface ParsedMathBlock {
  readonly index: number
  readonly source: string
  readonly raw: string
  readonly block: boolean
}

interface MarkedMathToken {
  type: 'assistantMathBlock' | 'assistantMathInline'
  raw: string
  source: string
  rawSource: string
  block: boolean
}

interface AnswerCustomRenderer extends Renderer {
  renderAssistantMath?: (token: MarkedMathToken) => string
  streamTailSentinel?: string
}

const BLOCK_FENCE_BOUNDARY_REGEX = /\n {0,3}(?:`{3,}|~{3,})/

function countPrecedingBackslashes(value: string, index: number): number {
  let count = 0
  for (let i = index - 1; i >= 0 && value[i] === '\\'; i--) {
    count++
  }
  return count
}

function countRunLength(value: string, start: number, target: string): number {
  let end = start
  while (end < value.length && value[end] === target) {
    end++
  }
  return end - start
}

/** 按 CommonMark 规则查找与起始长度完全一致的闭合反引号串，判断是否存在真实行内代码跨度。 */
function findClosingBacktickRun(value: string, fromIndex: number, tickLength: number): number {
  let pos = fromIndex
  while (pos < value.length) {
    const tickStart = value.indexOf('`', pos)
    if (tickStart === -1) {
      return -1
    }
    const runLength = countRunLength(value, tickStart, '`')
    if (runLength === tickLength) {
      return tickStart
    }
    pos = tickStart + runLength
  }
  return -1
}

/** 检测候选公式区间内是否撞入真实反引号代码跨度，避免抢占行内代码中的 `$` 等分隔符。 */
function overlapsInlineCodeSpan(src: string, fromIndex: number, toIndex: number): boolean {
  let pos = fromIndex
  while (pos < toIndex) {
    const tickStart = src.indexOf('`', pos)
    if (tickStart === -1 || tickStart >= toIndex) {
      return false
    }
    const runLength = countRunLength(src, tickStart, '`')
    const tickEnd = tickStart + runLength
    if (
      countPrecedingBackslashes(src, tickStart) % 2 === 0 &&
      findClosingBacktickRun(src, tickEnd, runLength) !== -1
    ) {
      return true
    }
    pos = tickEnd
  }
  return false
}

/** 若未闭合块级公式后出现代码围栏起始行，将闭合搜索限制在围栏之前，避免吞掉后续代码块。 */
function findBlockMathSearchLimit(src: string, contentStart: number): number {
  const fenceOffset = src.slice(contentStart).search(BLOCK_FENCE_BOUNDARY_REGEX)
  return fenceOffset === -1 ? src.length : contentStart + fenceOffset
}

/** 判断流式文本是否以未转义的单个 `$` 结尾（用于暂缓右边界尚未到达的行内单美元判定）。 */
function endsWithUnescapedSingleDollar(value: string): boolean {
  if (!value.endsWith('$') || value.endsWith('$$')) {
    return false
  }
  return countPrecedingBackslashes(value, value.length - 1) % 2 === 0
}

/** 线性查找未被反斜线转义的公式闭合分隔符，避免正则在长反斜线串上产生回溯。 */
function findUnescapedDelimiter(
  value: string,
  delimiter: string,
  fromIndex: number,
  maxIndex = value.length,
): number {
  let pos = fromIndex
  while (pos < maxIndex) {
    const found = value.indexOf(delimiter, pos)
    if (found === -1 || found >= maxIndex) {
      return -1
    }
    if (countPrecedingBackslashes(value, found) % 2 === 0) {
      return found
    }
    pos = found + 1
  }
  return -1
}

function hasUnescapedTrailingSpace(content: string): boolean {
  const last = content[content.length - 1]
  if (!last || !/[ \t]/.test(last)) {
    return false
  }
  return countPrecedingBackslashes(content, content.length - 1) % 2 === 0
}

/** 匹配独立块级公式（$$...$$ 或 \[...\]），要求闭合符后仅余行尾空白与换行，且不跨越后续围栏代码块。 */
function matchBlockMathToken(src: string): MarkedMathToken | undefined {
  const lead = src.match(/^ {0,3}(\$\$|\\\[)/)
  if (!lead) {
    return undefined
  }
  const open = lead[1]!
  const close = open === '$$' ? '$$' : '\\]'
  const contentStart = lead[0].length
  const closeIndex = findUnescapedDelimiter(
    src,
    close,
    contentStart,
    findBlockMathSearchLimit(src, contentStart),
  )
  if (closeIndex === -1) {
    return undefined
  }
  const afterClose = closeIndex + close.length
  const tail = src.slice(afterClose).match(/^[ \t]*(?:\n|$)/)
  if (!tail) {
    return undefined
  }
  const content = src.slice(contentStart, closeIndex).trim()
  if (!content) {
    return undefined
  }
  const raw = src.slice(0, afterClose + tail[0].length)
  return {
    type: 'assistantMathBlock',
    raw,
    source: content,
    rawSource: raw.trimEnd(),
    block: true,
  }
}

/** 匹配行内双字符分隔符公式（$$...$$、\(...\)、\[...\]）；未闭合 $$ 按普通文本消费，防止流式阶段误拆为单美元公式。 */
function matchDelimitedInlineMath(
  src: string,
  open: string,
  close: string,
  block: boolean,
): MarkedMathToken | { type: 'text'; raw: string; text: string } | undefined {
  const closeIndex = findUnescapedDelimiter(src, close, open.length)
  const validClose = closeIndex !== -1 && !overlapsInlineCodeSpan(src, open.length, closeIndex)
  const content = validClose ? src.slice(open.length, closeIndex).trim() : ''
  if (!content) {
    return open === '$$' ? { type: 'text', raw: '$$', text: '$$' } : undefined
  }
  const raw = src.slice(0, closeIndex + close.length)
  return {
    type: 'assistantMathInline',
    raw,
    source: content,
    rawSource: raw,
    block,
  }
}

function isSingleDollarOpener(src: string): boolean {
  return src.length >= 3 && src[1] !== '$' && !/\s/.test(src[1]!)
}

function isValidSingleDollarBoundary(
  src: string,
  closeIndex: number,
  content: string,
  streamTailSentinel: string | undefined,
): boolean {
  if (!content || hasUnescapedTrailingSpace(content)) {
    return false
  }
  const rest = src.slice(closeIndex + 1)
  // 流式输出期间若闭合 `$` 位于整段回答最末尾（右边界尚未到达），暂缓判定，避免将 `$10-$`（后接 `20`）闪现为公式。
  if (streamTailSentinel && rest.startsWith(streamTailSentinel)) {
    return false
  }
  const nextChar = rest[0]
  return nextChar !== '$' && !(nextChar && /\d/.test(nextChar))
}

/** 匹配单美元行内公式（$...$），拒绝首尾空白、跨代码跨度、流式未明尾边界与后接数字（如 $10 - $20）。 */
function matchSingleDollarInlineMath(
  src: string,
  streamTailSentinel: string | undefined,
): MarkedMathToken | undefined {
  if (!isSingleDollarOpener(src)) {
    return undefined
  }
  const newlineIndex = src.indexOf('\n', 1)
  const limit = newlineIndex === -1 ? src.length : newlineIndex
  const closeIndex = findUnescapedDelimiter(src, '$', 1, limit)
  if (closeIndex === -1 || overlapsInlineCodeSpan(src, 1, closeIndex)) {
    return undefined
  }
  const content = src.slice(1, closeIndex)
  if (!isValidSingleDollarBoundary(src, closeIndex, content, streamTailSentinel)) {
    return undefined
  }
  const raw = src.slice(0, closeIndex + 1)
  return {
    type: 'assistantMathInline',
    raw,
    source: content,
    rawSource: raw,
    block: false,
  }
}

function matchInlineMathToken(
  src: string,
  streamTailSentinel: string | undefined,
): MarkedMathToken | { type: 'text'; raw: string; text: string } | undefined {
  if (src.startsWith('$$')) {
    return matchDelimitedInlineMath(src, '$$', '$$', true)
  }
  if (src.startsWith('\\(')) {
    return matchDelimitedInlineMath(src, '\\(', '\\)', false)
  }
  if (src.startsWith('\\[')) {
    return matchDelimitedInlineMath(src, '\\[', '\\]', true)
  }
  return src.startsWith('$') ? matchSingleDollarInlineMath(src, streamTailSentinel) : undefined
}

const answerMarked = new Marked({
  gfm: true,
  breaks: true,
})

// 无状态数学词法扩展仅在模块初始化时注册一次；实际占位符由每次解析传入的 renderer 实例隔离签发。
answerMarked.use({
  extensions: [
    {
      name: 'assistantMathBlock',
      level: 'block',
      start(src) {
        return src.search(/^ {0,3}(?:\$\$|\\\[)/m)
      },
      tokenizer(src) {
        return matchBlockMathToken(src)
      },
      renderer(token) {
        const customRenderer = this.parser.renderer as AnswerCustomRenderer
        return customRenderer.renderAssistantMath
          ? customRenderer.renderAssistantMath(token as MarkedMathToken)
          : token.raw
      },
    },
    {
      name: 'assistantMathInline',
      level: 'inline',
      start(src) {
        return src.search(/\$|\\\(|\\\[/)
      },
      tokenizer(src) {
        const customRenderer = this.lexer.options.renderer as AnswerCustomRenderer | undefined
        return matchInlineMathToken(src, customRenderer?.streamTailSentinel)
      },
      renderer(token) {
        const customRenderer = this.parser.renderer as AnswerCustomRenderer
        return customRenderer.renderAssistantMath
          ? customRenderer.renderAssistantMath(token as MarkedMathToken)
          : token.raw
      },
    },
  ],
})

type ParsedHtmlNode = ReturnType<typeof parseDocument>['children'][number]
type ParsedHtmlElement = Extract<ParsedHtmlNode, { attribs: Record<string, string> }>

/** 当前解析的占位符、签发索引与整条回答公式限额计数器都只在本次渲染中有效。 */
interface MarkdownPlaceholders {
  citationRegex: RegExp
  inlinePlaceholderRegex: RegExp
  signedIndices: ReadonlySet<number>
  mathBlocks: ReadonlyMap<number, ParsedMathBlock>
  mathQuota: { count: number; characters: number }
}

/** 每次解析生成独立的高熵标识，实体解码后的模型正文也无法预知该标识。 */
function createCollisionFreeMarker(text: string): string {
  let marker: string
  do {
    const random = globalThis.crypto.getRandomValues(new Uint32Array(4))
    marker = 'AMAICITE' + Array.from(random, (part) => part.toString(16).padStart(8, '0')).join('')
  } while (text.includes(marker))
  return marker
}

function formatPlaceholder(marker: string, index: number): string {
  return `${PLACEHOLDER_OPEN}${marker}:${index}${PLACEHOLDER_CLOSE}`
}

function formatMathPlaceholder(marker: string, index: number): string {
  return `${PLACEHOLDER_OPEN}${marker}:F${index}${PLACEHOLDER_CLOSE}`
}

function formatStreamTailSentinel(marker: string): string {
  return `${PLACEHOLDER_OPEN}${marker}:TAIL${PLACEHOLDER_CLOSE}`
}

function createPlaceholderRegex(marker: string): RegExp {
  return new RegExp(
    `${PLACEHOLDER_OPEN}${marker}:(?:([1-9][0-9]*)|(TAIL))${PLACEHOLDER_CLOSE}`,
    'g',
  )
}

function createInlinePlaceholderRegex(marker: string): RegExp {
  return new RegExp(
    `${PLACEHOLDER_OPEN}${marker}:(?:([1-9][0-9]*)|F([0-9]+)|(TAIL))${PLACEHOLDER_CLOSE}`,
    'g',
  )
}

function restorePlaceholdersToText(value: string, placeholderRegex: RegExp): string {
  return value.replace(placeholderRegex, (_match, rawIndex: string | undefined) =>
    rawIndex ? `[${rawIndex}]` : '',
  )
}

function restoreInlinePlaceholdersInCode(value: string, context: MarkdownPlaceholders): string {
  return value.replace(
    context.inlinePlaceholderRegex,
    (
      match,
      rawCitation: string | undefined,
      rawMath: string | undefined,
      rawTail: string | undefined,
    ) => {
      if (rawTail) {
        return ''
      }
      if (rawCitation) {
        return `[${rawCitation}]`
      }
      return rawMath !== undefined ? (context.mathBlocks.get(Number(rawMath))?.raw ?? match) : match
    },
  )
}

/** 当前解析提取出的 Mermaid 围栏块记录，仅通过本次随机占位符映射回 AST。 */
interface ParsedMermaidBlock {
  readonly index: number
  readonly code: string
  readonly closed: boolean
}

function formatMermaidPlaceholder(marker: string, index: number): string {
  return `${PLACEHOLDER_OPEN}${marker}:M${index}${PLACEHOLDER_CLOSE}`
}

function isMermaidCodeToken(token: { lang?: string; codeBlockStyle?: string }): boolean {
  if (token.codeBlockStyle === 'indented' || typeof token.lang !== 'string') {
    return false
  }
  return /^mermaid(?:\s|$)/i.test(token.lang.trim())
}

function isMatchingClosingFence(line: string, fenceChar: string, fenceLength: number): boolean {
  const trimmedEnd = line.replace(/[ \t]+$/, '')
  const body = trimmedEnd.replace(/^ {0,3}/, '')
  if (body.length < fenceLength || body.startsWith(' ')) {
    return false
  }
  return [...body].every((char) => char === fenceChar)
}

/**
 * 判断 marked 词法分析出的 Mermaid 围栏是否已接收到完整的闭合围栏行。
 * 流式输出期间未以换行结束的尾行（如刚好停在 ```）仍可能继续补写字符，须等换行到达或流结束后再判定闭合。
 */
function isClosedMermaidFence(raw: string, allowUnfinishedTail: boolean): boolean {
  if (!allowUnfinishedTail && !/\r?\n$/.test(raw)) {
    return false
  }
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  const openingMatch = lines[0]?.match(/^ {0,3}(`{3,}|~{3,})/)
  if (!openingMatch) {
    return false
  }
  let lastLineIndex = lines.length - 1
  while (lastLineIndex > 0 && lines[lastLineIndex]!.trim() === '') {
    lastLineIndex--
  }
  if (lastLineIndex <= 0) {
    return false
  }
  const fence = openingMatch[1]!
  return isMatchingClosingFence(lines[lastLineIndex]!, fence[0]!, fence.length)
}

/** 在链接、围栏代码与数学公式 token 层签发随机占位符，保留原始源码不被 Markdown 或 HTML 实体改写。 */
function renderCitationMarkdown(
  markdown: string,
  marker: string,
  placeholders: ReadonlySet<string>,
  placeholderRegex: RegExp,
  mermaidBlocks: Map<string, ParsedMermaidBlock>,
  mathBlocks: Map<number, ParsedMathBlock>,
  allowUnfinishedTail: boolean,
): string {
  const renderer = new Renderer() as AnswerCustomRenderer
  const streamTailSentinel =
    !allowUnfinishedTail && endsWithUnescapedSingleDollar(markdown)
      ? formatStreamTailSentinel(marker)
      : undefined
  renderer.streamTailSentinel = streamTailSentinel
  const markdownToParse = streamTailSentinel ? `${markdown}${streamTailSentinel}` : markdown
  renderer.link = function (token) {
    const href = token.href.trim()
    // marked 将空标题归一化为 null，核对行内链接目标的原文才能保留该区别。
    const destinationStart = token.raw.lastIndexOf('](')
    const destination = token.raw.slice(destinationStart + 2, -1).trim()
    if (
      token.title === null &&
      placeholders.has(href) &&
      destinationStart !== -1 &&
      (destination === href || destination === `<${href}>`)
    ) {
      return this.parser.parseInline(token.tokens) + href
    }
    return Renderer.prototype.link.call(this, {
      ...token,
      href: restorePlaceholdersToText(token.href, placeholderRegex),
    })
  }
  renderer.code = function (token) {
    if (!isMermaidCodeToken(token)) {
      return Renderer.prototype.code.call(this, token)
    }
    const index = mermaidBlocks.size
    const placeholder = formatMermaidPlaceholder(marker, index)
    mermaidBlocks.set(placeholder, {
      index,
      code: restorePlaceholdersToText(token.text, placeholderRegex),
      closed: isClosedMermaidFence(token.raw, allowUnfinishedTail),
    })
    return `<p>${placeholder}</p>\n`
  }
  renderer.renderAssistantMath = function (token) {
    const index = mathBlocks.size
    const placeholder = formatMathPlaceholder(marker, index)
    // 公式内部的 [1] 等标记还原为普通 LaTeX 文本，避免污染公式语法或误计为引用来源。
    mathBlocks.set(index, {
      index,
      source: restorePlaceholdersToText(token.source, placeholderRegex),
      raw: restorePlaceholdersToText(token.rawSource, placeholderRegex),
      block: token.block,
    })
    return token.type === 'assistantMathBlock' ? `<p>${placeholder}</p>\n` : placeholder
  }
  return answerMarked.parse(markdownToParse, { async: false, renderer })
}

/**
 * 校验并规范化回答 Markdown 链接地址。
 * 统一按 WHATWG `URL` 规范解析：仅允许同源站内路径/锚点、`mailto:` 与显式 `http(s)://` 外链，
 * 阻断 `javascript:`、`vbscript:`、`data:`、协议相对地址（`//...`）及反斜杠绕过（`/\...`、`\/...`、`\\...`）。
 */
export function sanitizeAnswerHref(rawHref: string): { href: string; external: boolean } | null {
  // eslint-disable-next-line no-control-regex -- 显式剔除控制字符以阻断 `java\tscript:` 等混淆协议。
  const cleaned = rawHref.replace(/[\u0000-\u001F\u007F]+/g, '').trim()
  if (!cleaned) {
    return null
  }
  if (cleaned.startsWith('#')) {
    return { href: cleaned, external: false }
  }
  if (cleaned.startsWith('/') || cleaned.startsWith('\\')) {
    return internalLink(cleaned)
  }
  if (SAFE_MAILTO_PROTOCOL.test(cleaned)) {
    return absoluteLink(cleaned, 'mailto')
  }
  if (SAFE_EXTERNAL_URL_PREFIX.test(cleaned)) {
    return absoluteLink(cleaned, 'web')
  }
  return null
}

function unsafeInternalPath(path: string) {
  return /^[/\\]{2}/.test(path) || path.includes('\\')
}

function internalLink(cleaned: string) {
  // 统一拦截 `//`、`/\`、`\/`、`\\` 等跨站或反斜杠协议相对形式，再由 WHATWG URL 复核同源性。
  if (unsafeInternalPath(cleaned)) {
    return null
  }
  try {
    const parsed = new URL(cleaned, INTERNAL_LINK_ORIGIN)
    if (parsed.origin !== INTERNAL_LINK_ORIGIN) {
      return null
    }
    const finalHref = `${parsed.pathname}${parsed.search}${parsed.hash}`
    // 点路径段折叠（如 `/.//evil.example`、`/a/..//evil.example`）后 pathname 仍可能以 `//` 开头；
    // 对最终写入 DOM 的站内 href 做二次反斜杠/双斜杠与 WHATWG 同源校验，彻底阻断跨站协议相对链接。
    if (unsafeInternalPath(finalHref)) {
      return null
    }
    const reparsed = new URL(finalHref, INTERNAL_LINK_ORIGIN)
    if (reparsed.origin !== INTERNAL_LINK_ORIGIN || /^[/\\]{2}/.test(reparsed.pathname)) {
      return null
    }
    return {
      href: finalHref,
      external: false,
    }
  } catch {
    return null
  }
}

function absoluteLink(cleaned: string, kind: 'mailto' | 'web') {
  try {
    const parsed = new URL(cleaned)
    if (kind === 'mailto') {
      return parsed.protocol === 'mailto:' && parsed.pathname.trim()
        ? { href: parsed.href, external: false }
        : null
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return { href: parsed.href, external: true }
    }
  } catch {
    return null
  }
  return null
}

/** 从最终消毒后的 Markdown 渲染树中提取实际可见的脚注片段，供来源列表与正文严格对齐。 */
export function collectAnswerMarkdownCitations(
  nodes: readonly AnswerMarkdownNode[],
  sources: readonly string[],
): AnswerSegment[] {
  const result: AnswerSegment[] = []
  function visit(list: readonly AnswerMarkdownNode[]) {
    for (const node of list) {
      if (node.kind === 'citation') {
        const slug =
          Number.isSafeInteger(node.index) && node.index >= 1 ? sources[node.index - 1] : undefined
        if (slug) {
          result.push({
            kind: 'citation',
            index: node.index,
            slug,
            label: node.label,
          })
        }
        continue
      }
      if (node.kind === 'element') {
        visit(node.children)
      }
    }
  }
  visit(nodes)
  return result
}

/** 使用 DOMPurify 消毒 Markdown 渲染产出的 HTML；无浏览器 DOM（如 SSR）时留待后续白名单树过滤。 */
export function sanitizeAnswerHtml(
  rawHtml: string,
  purifier: AnswerHtmlPurifier = DOMPurify as unknown as AnswerHtmlPurifier,
): string {
  if (!rawHtml) {
    return ''
  }
  if (!purifier.isSupported) {
    return rawHtml
  }
  return purifier.sanitize(rawHtml, { ...DOMPURIFY_CONFIG })
}

function isAllowedTag(tag: string): tag is AnswerMarkdownTag {
  return ALLOWED_TAGS.has(tag as AnswerMarkdownTag)
}

function countChar(value: string, target: string): number {
  let total = 0
  for (const ch of value) {
    if (ch === target) {
      total++
    }
  }
  return total
}

/** 剥离裸域名尾部不属于 URL 本体的句末标点与未配对右括号。 */
function trimBareLinkTail(raw: string): string {
  let value = raw.replace(/[.,;:!?'"\]}>]+$/, '')
  while (value.endsWith(')') && countChar(value, ')') > countChar(value, '(')) {
    value = value.slice(0, -1)
  }
  return value
}

/** 校验单个正则命中是否满足前置边界与外链安全协议，合法时返回展示文案与规范化链接。 */
function resolveBareLinkMatch(
  text: string,
  start: number,
  rawMatch: string,
): { candidate: string; href: string } | null {
  if (start > 0 && BARE_DOMAIN_INVALID_PREFIX.test(text[start - 1]!)) {
    return null
  }
  const candidate = trimBareLinkTail(rawMatch)
  if (!candidate) {
    return null
  }
  const safeLink = sanitizeAnswerHref(`https://${candidate}`)
  return safeLink?.external ? { candidate, href: safeLink.href } : null
}

/**
 * 将普通文本中的合法无协议头域名（如 `github.com/WKING66`）安全提升为外链节点。
 * 仅在非代码且非链接上下文中调用，最终仍经 `sanitizeAnswerHref` 走统一协议白名单校验。
 */
function splitTextWithBareLinks(text: string): AnswerMarkdownNode[] {
  if (!text.includes('.')) {
    return [{ kind: 'text', text }]
  }
  const nodes: AnswerMarkdownNode[] = []
  BARE_DOMAIN_REGEX.lastIndex = 0
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = BARE_DOMAIN_REGEX.exec(text)) !== null) {
    const resolved = resolveBareLinkMatch(text, match.index, match[0])
    if (!resolved) {
      continue
    }
    if (match.index > cursor) {
      nodes.push({ kind: 'text', text: text.slice(cursor, match.index) })
    }
    nodes.push({
      kind: 'element',
      tag: 'a',
      attrs: {
        href: resolved.href,
        target: '_blank',
        rel: 'noopener noreferrer',
      },
      children: [{ kind: 'text', text: resolved.candidate }],
    })
    cursor = match.index + resolved.candidate.length
  }
  if (cursor < text.length) {
    nodes.push({ kind: 'text', text: text.slice(cursor) })
  }
  return nodes
}

function pushPlainTextNodes(
  nodes: AnswerMarkdownNode[],
  text: string,
  allowBareLinks: boolean,
): void {
  if (!text) {
    return
  }
  if (allowBareLinks) {
    nodes.push(...splitTextWithBareLinks(text))
    return
  }
  nodes.push({ kind: 'text', text })
}

function buildMathNode(
  entry: ParsedMathBlock,
  mathQuota: { count: number; characters: number },
): Extract<AnswerMarkdownNode, { kind: 'math' }> {
  mathQuota.count += 1
  mathQuota.characters += entry.source.length
  const overLimit =
    entry.source.length > MATH_LIMITS.characters ||
    mathQuota.count > MATH_LIMITS.formulas ||
    mathQuota.characters > MATH_LIMITS.documentCharacters
  return {
    kind: 'math',
    index: entry.index,
    source: entry.source,
    raw: entry.raw,
    block: entry.block,
    overLimit,
  }
}

function resolveInlinePlaceholderMatch(
  match: RegExpExecArray,
  placeholders: MarkdownPlaceholders,
): AnswerMarkdownNode | null {
  if (match[3]) {
    return null
  }
  if (match[1]) {
    const index = Number(match[1])
    return placeholders.signedIndices.has(index)
      ? { kind: 'citation', index, label: `[${index}]` }
      : { kind: 'text', text: match[0] }
  }
  const mathEntry =
    match[2] !== undefined ? placeholders.mathBlocks.get(Number(match[2])) : undefined
  return mathEntry
    ? buildMathNode(mathEntry, placeholders.mathQuota)
    : { kind: 'text', text: match[0] }
}

/** 仅将本次签发的占位符还原为角标或数学公式节点，代码容器内仍按普通文本显示。 */
function splitTextWithPlaceholders(
  text: string,
  placeholders: MarkdownPlaceholders,
  inCode: boolean,
  inLink: boolean,
): AnswerMarkdownNode[] {
  if (!text) {
    return []
  }
  if (inCode) {
    return [{ kind: 'text', text: restoreInlinePlaceholdersInCode(text, placeholders) }]
  }
  const allowBareLinks = !inLink
  const nodes: AnswerMarkdownNode[] = []
  const { inlinePlaceholderRegex } = placeholders
  inlinePlaceholderRegex.lastIndex = 0
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = inlinePlaceholderRegex.exec(text)) !== null) {
    pushPlainTextNodes(nodes, text.slice(cursor, match.index), allowBareLinks)
    const resolved = resolveInlinePlaceholderMatch(match, placeholders)
    if (resolved) {
      nodes.push(resolved)
    }
    cursor = match.index + match[0].length
  }
  pushPlainTextNodes(nodes, text.slice(cursor), allowBareLinks)
  return nodes
}

function sanitizeElementAttrs(
  tag: AnswerMarkdownTag,
  rawAttrs: Record<string, string> | undefined,
  placeholderRegex: RegExp,
): { attrs?: Record<string, string>; unwrap: boolean } {
  const allowedAttrs = ALLOWED_ATTRS_BY_TAG[tag]
  if (!allowedAttrs) {
    return { unwrap: false }
  }
  if (tag === 'a') {
    return sanitizeAnchor(rawAttrs, placeholderRegex)
  }
  const sanitized: Record<string, string> = {}
  const entries = Object.entries(rawAttrs ?? {})

  for (const [key, rawValue] of entries) {
    const lowerKey = key.toLowerCase()
    if (!allowedAttrs.has(lowerKey)) {
      continue
    }
    const value = restorePlaceholdersToText(rawValue, placeholderRegex).trim()
    if (!value) {
      continue
    }
    applyTableOrListAttribute(sanitized, lowerKey, value)
  }

  return {
    attrs: Object.keys(sanitized).length ? sanitized : undefined,
    unwrap: false,
  }
}

function sanitizeAnchor(rawAttrs: Record<string, string> | undefined, placeholderRegex: RegExp) {
  const sanitized: Record<string, string> = {}
  const rawHref = rawAttrs?.href
  const safeLink =
    typeof rawHref === 'string'
      ? sanitizeAnswerHref(restorePlaceholdersToText(rawHref, placeholderRegex))
      : null
  if (!safeLink) {
    return { unwrap: true }
  }
  sanitized.href = safeLink.href
  if (safeLink.external) {
    sanitized.target = '_blank'
    sanitized.rel = 'noopener noreferrer'
  }
  if (typeof rawAttrs?.title === 'string' && rawAttrs.title.trim()) {
    sanitized.title = restorePlaceholdersToText(rawAttrs.title.trim(), placeholderRegex)
  }
  return { attrs: sanitized, unwrap: false }
}

function applyTableOrListAttribute(
  sanitized: Record<string, string>,
  lowerKey: string,
  value: string,
) {
  if (lowerKey === 'start' || lowerKey === 'colspan' || lowerKey === 'rowspan') {
    if (/^[1-9][0-9]*$/.test(value)) {
      sanitized[lowerKey] = value
    }
    return
  }
  if (lowerKey === 'align') {
    const normalized = value.toLowerCase()
    if (ALLOWED_CELL_ALIGN.has(normalized)) {
      sanitized.align = normalized
    }
  }
}

/** 将链接标签中的角标收集到链接外，保留其余标签节点和样式。 */
function liftLinkCitations(
  children: readonly AnswerMarkdownNode[],
  lifted: AnswerMarkdownNode[],
): AnswerMarkdownNode[] {
  return children.flatMap<AnswerMarkdownNode>((node) => {
    if (node.kind === 'citation') {
      lifted.push(node)
      return []
    }
    if (node.kind === 'element') {
      return [{ ...node, children: liftLinkCitations(node.children, lifted) }]
    }
    return [node]
  })
}

/** 判断角标移出后是否还留有能为链接提供名称的正文或公式。 */
function hasLinkLabel(nodes: readonly AnswerMarkdownNode[]): boolean {
  return nodes.some((node) => {
    if (node.kind === 'text') {
      return node.text.trim().length > 0
    }
    if (node.kind === 'math') {
      return true
    }
    return node.kind === 'element' && hasLinkLabel(node.children)
  })
}

interface ConvertDomContext {
  inCode: boolean
  inLink: boolean
  stripBlankText: boolean
}

function nextElementContext(tag: AnswerMarkdownTag, context: ConvertDomContext): ConvertDomContext {
  return {
    inCode: context.inCode || CODE_CONTAINER_TAGS.has(tag),
    inLink: context.inLink || tag === 'a',
    stripBlankText: STRUCTURAL_CONTAINER_TAGS.has(tag),
  }
}

/** 转换一个已解析节点，链接中的角标始终作为链接的后继节点。 */
function convertElement(
  node: ParsedHtmlElement,
  placeholders: MarkdownPlaceholders,
  context: ConvertDomContext,
): AnswerMarkdownNode[] {
  const tag = node.name.toLowerCase()
  if (DROP_CONTENT_TAGS.has(tag)) {
    return []
  }
  if (!isAllowedTag(tag)) {
    return convertDomNodes(node.children, placeholders, context)
  }
  const children = convertDomNodes(node.children, placeholders, nextElementContext(tag, context))
  const { attrs, unwrap } = sanitizeElementAttrs(tag, node.attribs, placeholders.citationRegex)
  if (unwrap) {
    return children
  }
  const element = { kind: 'element' as const, tag, attrs, children }
  if (tag !== 'a') {
    return [element]
  }
  const lifted: AnswerMarkdownNode[] = []
  element.children = liftLinkCitations(children, lifted)
  return lifted.length && !hasLinkLabel(element.children) ? lifted : [element, ...lifted]
}

/** 转换消毒后的 DOM，删除结构容器中仅用于排版的空白节点。 */
function convertDomNodes(
  domNodes: readonly ParsedHtmlNode[],
  placeholders: MarkdownPlaceholders,
  context: ConvertDomContext,
): AnswerMarkdownNode[] {
  const output: AnswerMarkdownNode[] = []
  const omitBlank = context.stripBlankText && !context.inCode
  for (const node of domNodes) {
    if (node.type === ElementType.Text) {
      if (!omitBlank || node.data.trim()) {
        output.push(
          ...splitTextWithPlaceholders(node.data, placeholders, context.inCode, context.inLink),
        )
      }
    } else if (node.type === ElementType.Tag) {
      output.push(...convertElement(node, placeholders, context))
    }
  }
  return output
}

function unwrapStandaloneBlockNode(
  node: Extract<AnswerMarkdownNode, { kind: 'element' }>,
  mermaidBlocks: ReadonlyMap<string, ParsedMermaidBlock>,
): AnswerMarkdownNode | null {
  if (node.tag !== 'p' || node.children.length !== 1) {
    return null
  }
  const onlyChild = node.children[0]!
  if (onlyChild.kind === 'math' && onlyChild.block) {
    return onlyChild
  }
  if (onlyChild.kind === 'text') {
    const matched = mermaidBlocks.get(onlyChild.text.trim())
    if (matched) {
      return {
        kind: 'mermaid',
        index: matched.index,
        code: matched.code,
        closed: matched.closed,
      }
    }
  }
  return null
}

/** 还原独占段落的 Mermaid 占位与块级数学公式节点，避免在块级展示容器外多包一层 <p>。 */
function hydrateSpecialBlockNodes(
  nodes: readonly AnswerMarkdownNode[],
  mermaidBlocks: ReadonlyMap<string, ParsedMermaidBlock>,
): AnswerMarkdownNode[] {
  return nodes.map((node) => {
    if (node.kind !== 'element') {
      return node
    }
    const unwrapped = unwrapStandaloneBlockNode(node, mermaidBlocks)
    if (unwrapped) {
      return unwrapped
    }
    return {
      ...node,
      children: hydrateSpecialBlockNodes(node.children, mermaidBlocks),
    }
  })
}

/**
 * 将 AI 回答正文解析为安全的 Markdown + 脚注 + Mermaid + LaTeX 数学公式渲染树：
 * 1. 用本次解析独有的占位符保护已签发的角标、Mermaid 围栏与数学公式，避免分段、emphasis 或 HTML 消毒破坏原始语法；
 * 2. 在 `marked` token 层解包精确链接目标并提取 Mermaid/数学公式块，再生成 HTML 并执行 `DOMPurify` 消毒；
 * 3. 再由白名单 DOM 转换器生成纯数据渲染树并按文档顺序还原脚注、公式（含 MATH_LIMITS 上限标记）与 Mermaid 节点，兼顾 SSR/CSR 安全与 Vue 交互。
 */
export function parseAnswerMarkdownNodes(
  text: string,
  sources: readonly string[],
  options: ParseAnswerMarkdownOptions = {},
): AnswerMarkdownNode[] {
  if (!text) {
    return []
  }
  const segments = options.segments ?? parseAnswerCitationSegments(text, sources)
  if (!segments.length) {
    return []
  }
  const marker = createCollisionFreeMarker(text)
  const signedIndices = new Set<number>()
  const placeholders = new Set<string>()
  const mermaidBlocks = new Map<string, ParsedMermaidBlock>()
  const mathBlocks = new Map<number, ParsedMathBlock>()
  const citationRegex = createPlaceholderRegex(marker)
  const inlinePlaceholderRegex = createInlinePlaceholderRegex(marker)
  const markdownWithPlaceholders = segments
    .map((segment) => {
      if (segment.kind === 'text') {
        return segment.text
      }
      const placeholder = formatPlaceholder(marker, segment.index)
      signedIndices.add(segment.index)
      placeholders.add(placeholder)
      return placeholder
    })
    .join('')

  const rawHtml = renderCitationMarkdown(
    markdownWithPlaceholders,
    marker,
    placeholders,
    citationRegex,
    mermaidBlocks,
    mathBlocks,
    !options.streaming,
  )
  const sanitizedHtml = sanitizeAnswerHtml(rawHtml, options.purifier)
  const document = parseDocument(sanitizedHtml)
  const converted = convertDomNodes(
    document.children,
    {
      citationRegex,
      inlinePlaceholderRegex,
      signedIndices,
      mathBlocks,
      mathQuota: { count: 0, characters: 0 },
    },
    { inCode: false, inLink: false, stripBlankText: true },
  )
  return mermaidBlocks.size || mathBlocks.size
    ? hydrateSpecialBlockNodes(converted, mermaidBlocks)
    : converted
}
