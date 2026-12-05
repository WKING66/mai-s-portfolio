import DOMPurify from 'dompurify'
import { parseDocument } from 'htmlparser2'
import { Marked } from 'marked'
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

// 使用 Unicode 数学白方括号（Ps/Pe 标点类别）包裹占位符，既无 Markdown 语法含义，
// 又能保持 CommonMark 对标点后加粗闭合（如 **能吃辣。**[1]）的 flanking 判定。
const PLACEHOLDER_OPEN = '\u27E6'
const PLACEHOLDER_CLOSE = '\u27E7'

const answerMarked = new Marked({
  gfm: true,
  breaks: true,
})

interface HtmlParserNodeLike {
  type: string
  name?: string
  data?: string
  attribs?: Record<string, string>
  children?: HtmlParserNodeLike[]
}

function createCollisionFreeMarker(text: string): string {
  let marker = 'AMAICITE0'
  let attempt = 1
  while (text.includes(marker)) {
    marker = `AMAICITE${attempt}`
    attempt++
  }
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

function splitTextWithCitations(
  text: string,
  placeholderRegex: RegExp,
  inCode: boolean,
): AnswerMarkdownNode[] {
  if (!text) {
    return []
  }
  if (inCode) {
    return [{ kind: 'text', text: restorePlaceholdersToText(text, placeholderRegex) }]
  }
  const nodes: AnswerMarkdownNode[] = []
  placeholderRegex.lastIndex = 0
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = placeholderRegex.exec(text)) !== null) {
    if (match.index > cursor) {
      nodes.push({ kind: 'text', text: text.slice(cursor, match.index) })
    }
    const index = Number(match[1])
    if (Number.isSafeInteger(index) && index >= 1) {
      nodes.push({ kind: 'citation', index, label: `[${index}]` })
    } else {
      nodes.push({ kind: 'text', text: match[0] })
    }
    cursor = match.index + match[0].length
  }
  if (cursor < text.length) {
    nodes.push({ kind: 'text', text: text.slice(cursor) })
  }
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

function convertDomNodes(
  domNodes: readonly HtmlParserNodeLike[] | undefined,
  placeholderRegex: RegExp,
  inCode: boolean,
  stripBlankText: boolean,
): AnswerMarkdownNode[] {
  if (!domNodes?.length) {
    return []
  }
  const output: AnswerMarkdownNode[] = []
  for (const node of domNodes) {
    if (node.type === 'text') {
      const data = node.data ?? ''
      if (data && (!stripBlankText || data.trim())) {
        output.push(...splitTextWithCitations(data, placeholderRegex, inCode))
      }
      continue
    }
    if (node.type !== 'tag' && node.type !== 'script' && node.type !== 'style') {
      continue
    }
    const tag = (node.name ?? '').toLowerCase()
    if (!tag || DROP_CONTENT_TAGS.has(tag)) {
      continue
    }
    if (!isAllowedTag(tag)) {
      output.push(...convertDomNodes(node.children, placeholderRegex, inCode, stripBlankText))
      continue
    }
    const nextInCode = inCode || CODE_CONTAINER_TAGS.has(tag)
    const nextStripBlank = !nextInCode && STRUCTURAL_CONTAINER_TAGS.has(tag)
    const children = convertDomNodes(node.children, placeholderRegex, nextInCode, nextStripBlank)
    const { attrs, unwrap } = sanitizeElementAttrs(tag, node.attribs, placeholderRegex)
    if (unwrap) {
      output.push(...children)
      continue
    }
    output.push({
      kind: 'element',
      tag,
      ...(attrs ? { attrs } : {}),
      children,
    })
  }
  return output
}

/**
 * 将 AI 回答正文解析为安全的 Markdown + 脚注渲染树：
 * 1. 先按已有引用规则以无碰撞占位符保护有效 `[N]` 脚注，避免同一段落被切段打断排版；
 * 2. 经 `marked` 转为 HTML 后执行 `DOMPurify` 消毒；
 * 3. 再由白名单 DOM 转换器生成纯数据渲染树并还原脚注节点，兼顾 SSR/CSR 安全与 Vue 交互。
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
  const markdownWithPlaceholders = segments
    .map((segment) =>
      segment.kind === 'citation' ? formatPlaceholder(marker, segment.index) : segment.text,
    )
    .join('')

  const rawHtml = answerMarked.parse(markdownWithPlaceholders, { async: false })
  const sanitizedHtml = sanitizeAnswerHtml(rawHtml, options.purifier)
  const document = parseDocument(sanitizedHtml)
  const placeholderRegex = createPlaceholderRegex(marker)
  const nodes = convertDomNodes(
    document.children as unknown as HtmlParserNodeLike[],
    placeholderRegex,
    false,
    true,
  )
  return nodes
}
