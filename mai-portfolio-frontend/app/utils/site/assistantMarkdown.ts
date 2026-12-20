import DOMPurify from 'dompurify'
import { ElementType, parseDocument } from 'htmlparser2'
import { Marked, Renderer } from 'marked'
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

const answerMarked = new Marked({
  gfm: true,
  breaks: true,
})

type ParsedHtmlNode = ReturnType<typeof parseDocument>['children'][number]
type ParsedHtmlElement = Extract<ParsedHtmlNode, { attribs: Record<string, string> }>

/** 当前解析的占位符和签发索引都只在本次渲染中有效。 */
interface MarkdownCitations {
  placeholderRegex: RegExp
  signedIndices: ReadonlySet<number>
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

function createPlaceholderRegex(marker: string): RegExp {
  return new RegExp(`${PLACEHOLDER_OPEN}${marker}:([1-9][0-9]*)${PLACEHOLDER_CLOSE}`, 'g')
}

function restorePlaceholdersToText(value: string, placeholderRegex: RegExp): string {
  return value.replace(placeholderRegex, (_match, rawIndex: string) => `[${rawIndex}]`)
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

/** 在链接与围栏代码 token 层处理精确引用包装与 Mermaid 块提取，保留原始源码不被 HTML 实体改写。 */
function renderCitationMarkdown(
  markdown: string,
  marker: string,
  placeholders: ReadonlySet<string>,
  placeholderRegex: RegExp,
  mermaidBlocks: Map<string, ParsedMermaidBlock>,
  allowUnfinishedTail: boolean,
): string {
  const renderer = new Renderer()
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
  return answerMarked.parse(markdown, { async: false, renderer })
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
    // 统一拦截 `//`、`/\`、`\/`、`\\` 等跨站或反斜杠协议相对形式，再由 WHATWG URL 复核同源性。
    if (/^[/\\]{2}/.test(cleaned) || cleaned.includes('\\')) {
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
      if (/^[/\\]{2}/.test(finalHref) || finalHref.includes('\\')) {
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
  if (SAFE_MAILTO_PROTOCOL.test(cleaned)) {
    try {
      const parsed = new URL(cleaned)
      if (parsed.protocol === 'mailto:' && parsed.pathname.trim()) {
        return { href: parsed.href, external: false }
      }
    } catch {
      return null
    }
    return null
  }
  if (SAFE_EXTERNAL_URL_PREFIX.test(cleaned)) {
    try {
      const parsed = new URL(cleaned)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return { href: parsed.href, external: true }
      }
    } catch {
      return null
    }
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

/** 仅将本次签发的占位符还原为角标，代码容器内仍按普通文本显示。 */
function splitTextWithCitations(
  text: string,
  citations: MarkdownCitations,
  inCode: boolean,
  inLink: boolean,
): AnswerMarkdownNode[] {
  const { placeholderRegex, signedIndices } = citations
  if (!text) {
    return []
  }
  if (inCode) {
    return [{ kind: 'text', text: restorePlaceholdersToText(text, placeholderRegex) }]
  }
  const allowBareLinks = !inLink
  const nodes: AnswerMarkdownNode[] = []
  placeholderRegex.lastIndex = 0
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = placeholderRegex.exec(text)) !== null) {
    pushPlainTextNodes(nodes, text.slice(cursor, match.index), allowBareLinks)
    const index = Number(match[1])
    if (signedIndices.has(index)) {
      nodes.push({ kind: 'citation', index, label: `[${index}]` })
    } else {
      nodes.push({ kind: 'text', text: match[0] })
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
  const sanitized: Record<string, string> = {}
  const entries = rawAttrs ? Object.entries(rawAttrs) : []

  if (tag === 'a') {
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

  for (const [key, rawValue] of entries) {
    const lowerKey = key.toLowerCase()
    if (!allowedAttrs.has(lowerKey)) {
      continue
    }
    const value = restorePlaceholdersToText(rawValue, placeholderRegex).trim()
    if (!value) {
      continue
    }
    if (lowerKey === 'start' || lowerKey === 'colspan' || lowerKey === 'rowspan') {
      if (/^[1-9][0-9]*$/.test(value)) {
        sanitized[lowerKey] = value
      }
      continue
    }
    if (lowerKey === 'align') {
      const normalized = value.toLowerCase()
      if (ALLOWED_CELL_ALIGN.has(normalized)) {
        sanitized.align = normalized
      }
    }
  }

  return {
    attrs: Object.keys(sanitized).length ? sanitized : undefined,
    unwrap: false,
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

/** 判断角标移出后是否还留有能为链接提供名称的正文。 */
function hasLinkLabel(nodes: readonly AnswerMarkdownNode[]): boolean {
  return nodes.some((node) => {
    if (node.kind === 'text') {
      return node.text.trim().length > 0
    }
    return node.kind === 'element' && hasLinkLabel(node.children)
  })
}

interface ConvertDomContext {
  inCode: boolean
  inLink: boolean
  stripBlankText: boolean
}

function nextElementContext(
  tag: AnswerMarkdownTag,
  context: ConvertDomContext,
): ConvertDomContext {
  return {
    inCode: context.inCode || CODE_CONTAINER_TAGS.has(tag),
    inLink: context.inLink || tag === 'a',
    stripBlankText: STRUCTURAL_CONTAINER_TAGS.has(tag),
  }
}

/** 转换一个已解析节点，链接中的角标始终作为链接的后继节点。 */
function convertElement(
  node: ParsedHtmlElement,
  citations: MarkdownCitations,
  context: ConvertDomContext,
): AnswerMarkdownNode[] {
  const tag = node.name.toLowerCase()
  if (DROP_CONTENT_TAGS.has(tag)) {
    return []
  }
  if (!isAllowedTag(tag)) {
    return convertDomNodes(node.children, citations, context)
  }
  const children = convertDomNodes(node.children, citations, nextElementContext(tag, context))
  const { attrs, unwrap } = sanitizeElementAttrs(tag, node.attribs, citations.placeholderRegex)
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
  citations: MarkdownCitations,
  context: ConvertDomContext,
): AnswerMarkdownNode[] {
  const output: AnswerMarkdownNode[] = []
  const omitBlank = context.stripBlankText && !context.inCode
  for (const node of domNodes) {
    if (node.type === ElementType.Text) {
      if (!omitBlank || node.data.trim()) {
        output.push(...splitTextWithCitations(node.data, citations, context.inCode, context.inLink))
      }
    } else if (node.type === ElementType.Tag) {
      output.push(...convertElement(node, citations, context))
    }
  }
  return output
}

/** 将本次签发的 Mermaid 占位段落还原为结构化 mermaid AST 节点；无 Mermaid 块时直接跳过。 */
function hydrateMermaidNodes(
  nodes: readonly AnswerMarkdownNode[],
  mermaidBlocks: ReadonlyMap<string, ParsedMermaidBlock>,
): AnswerMarkdownNode[] {
  return nodes.map((node) => {
    if (node.kind !== 'element') {
      return node
    }
    if (node.tag === 'p' && node.children.length === 1 && node.children[0]?.kind === 'text') {
      const matched = mermaidBlocks.get(node.children[0].text.trim())
      if (matched) {
        return {
          kind: 'mermaid',
          index: matched.index,
          code: matched.code,
          closed: matched.closed,
        }
      }
    }
    return {
      ...node,
      children: hydrateMermaidNodes(node.children, mermaidBlocks),
    }
  })
}

/**
 * 将 AI 回答正文解析为安全的 Markdown + 脚注 + Mermaid 渲染树：
 * 1. 用本次解析独有的占位符保护已签发的角标与 Mermaid 围栏，避免分段或 HTML 消毒破坏原始语法；
 * 2. 在 `marked` token 层解包精确链接目标并提取 Mermaid 块，再生成 HTML 并执行 `DOMPurify` 消毒；
 * 3. 再由白名单 DOM 转换器生成纯数据渲染树并还原脚注与 Mermaid 节点，兼顾 SSR/CSR 安全与 Vue 交互。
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
  const placeholderRegex = createPlaceholderRegex(marker)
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
    placeholderRegex,
    mermaidBlocks,
    !options.streaming,
  )
  const sanitizedHtml = sanitizeAnswerHtml(rawHtml, options.purifier)
  const document = parseDocument(sanitizedHtml)
  const converted = convertDomNodes(
    document.children,
    { placeholderRegex, signedIndices },
    { inCode: false, inLink: false, stripBlankText: true },
  )
  return mermaidBlocks.size ? hydrateMermaidNodes(converted, mermaidBlocks) : converted
}
