/** 回答正文中的文本或有效来源脚注片段。 */
export type AnswerSegment =
  { kind: 'text'; text: string } | { kind: 'citation'; index: number; slug: string; label: string }

/** 底部来源列表中的单条展示项，顺序与正文 [1]、[2] 脚注一一对应。 */
export interface ResolvedCitation {
  index: number
  displayIndex: string
  slug: string
  href: string
  title: string
  typeLabel: string
}

const CITATION_AT_POS_PATTERN = /\[([1-9][0-9]*)\]/y
const FENCE_OPEN_PATTERN = /[ \t]{0,3}(`{3,}|~{3,})([^\n]*)/y
const LINE_REF_DEF_PATTERN = /[ \t]{0,3}\[[^\]\r\n]+\]:[ \t]*(?:\S[^\n]*)?/y
const INLINE_REF_DEF_PATTERN = /\[[1-9][0-9]*\]:/y
const AUTOLINK_PATTERN = /<https?:\/\/[^>]+>/iy
const BARE_URL_PATTERN = /https?:\/\/[^\s<>'"\u3000-\u303f\uff00-\uffef]+/iy
const INLINE_LINK_OR_IMAGE_PATTERN =
  /!?\[(?:\\.|[^\\[\]\r\n]|\[(?:\\.|[^\\[\]\r\n])*\])*\]\([^)\s\r\n]*(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\)/y
const IMAGE_REF_LINK_PATTERN = /!\[[^[\]\r\n]*\]\[[^[\]\r\n]*\]/y
const TEXT_REF_LINK_PATTERN = /\[(?![1-9][0-9]*\])[^[\]\r\n]+\]\[[1-9][0-9]*\]/y
const DEFAULT_CITATION_TYPE_LABEL = '博客'
const EMPTY_FALLBACK_TITLE = '站内文章'

function matchSticky(pattern: RegExp, text: string, pos: number): RegExpExecArray | null {
  pattern.lastIndex = pos
  return pattern.exec(text)
}

/** 从行首扫描围栏代码块（``` 或 ~~~）；未闭合时延展至文本末尾以避免流式误判。 */
function skipFencedCodeBlock(text: string, pos: number): number | null {
  const open = matchSticky(FENCE_OPEN_PATTERN, text, pos)
  if (!open) {
    return null
  }
  const fence = open[1]!
  const info = open[2] ?? ''
  const fenceChar = fence[0]!
  // CommonMark 约定反引号围栏的 info string 不能包含反引号。
  if (fenceChar === '`' && info.includes('`')) {
    return null
  }
  const lineEnd = text.indexOf('\n', pos)
  if (lineEnd === -1) {
    return text.length
  }
  let cursor = lineEnd + 1
  const closePattern = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fence.length},}[ \\t]*\\r?$`)
  while (cursor < text.length) {
    const nextNewline = text.indexOf('\n', cursor)
    const endOfLine = nextNewline === -1 ? text.length : nextNewline
    const line = text.slice(cursor, endOfLine)
    if (closePattern.test(line)) {
      return nextNewline === -1 ? text.length : nextNewline + 1
    }
    if (nextNewline === -1) {
      return text.length
    }
    cursor = nextNewline + 1
  }
  return text.length
}

/** 扫描等长反引号包裹的行内代码 span；未找到闭合反引号时仅跳过起始反引号序列。 */
function skipInlineCodeSpan(text: string, pos: number): number {
  let tickEnd = pos
  while (tickEnd < text.length && text[tickEnd] === '`') {
    tickEnd++
  }
  const tickLength = tickEnd - pos
  let cursor = tickEnd
  while (cursor < text.length) {
    if (text[cursor] !== '`') {
      cursor++
      continue
    }
    let closeEnd = cursor
    while (closeEnd < text.length && text[closeEnd] === '`') {
      closeEnd++
    }
    if (closeEnd - cursor === tickLength) {
      return closeEnd
    }
    cursor = closeEnd
  }
  return tickEnd
}

/**
 * 在输入边界规范化后端返回的来源 Slug 列表。
 * 忽略非法或空白项并按首次出现顺序去重，旧记录缺省时返回空数组。
 */
export function normalizeCitationSources(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return []
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') {
      continue
    }
    const slug = item.trim()
    if (slug && !seen.has(slug)) {
      seen.add(slug)
      result.push(slug)
    }
  }
  return result
}

/** 根据已核验授权的 L1 文档 Slug 组装站内博客路由路径。 */
export function buildCitationHref(slug: string): string {
  return '/blog/' + encodeURIComponent(slug.trim())
}

/** 格式化来源行两位序号（如 01、02）。 */
export function formatCitationIndex(index: number): string {
  return String(index).padStart(2, '0')
}

/**
 * 文章标题未缓存或历史来源已撤回时的平滑降级标题。
 * 不暴露接口状态或技术字段名，保留可读 Slug 方便辨认原文章。
 */
export function formatCitationFallbackTitle(slug: string): string {
  const trimmed = slug.trim()
  if (!trimmed) {
    return EMPTY_FALLBACK_TITLE
  }
  try {
    const decoded = decodeURIComponent(trimmed).trim()
    return decoded || trimmed
  } catch {
    return trimmed
  }
}

/**
 * 将回答正文拆分为普通文本与有效脚注引用片段。
 * 跳过围栏代码块、行内代码、反斜杠转义、Markdown 链接/图片语法及 URL，
 * 仅在普通正文中将匹配 1..sources.length 的 [N] 识别为可交互脚注，超出范围或无来源时保持纯文本。
 */
export function parseAnswerCitationSegments(
  text: string,
  sources: readonly string[],
): AnswerSegment[] {
  if (!text) {
    return []
  }
  if (!sources.length) {
    return [{ kind: 'text', text }]
  }
  const segments: AnswerSegment[] = []
  let textStart = 0

  function pushText(end: number) {
    if (end <= textStart) {
      return
    }
    const chunk = text.slice(textStart, end)
    const previous = segments.at(-1)
    if (previous?.kind === 'text') {
      previous.text += chunk
    } else {
      segments.push({ kind: 'text', text: chunk })
    }
  }

  let pos = 0
  while (pos < text.length) {
    const atLineStart = pos === 0 || text[pos - 1] === '\n'
    if (atLineStart) {
      const fenceEnd = skipFencedCodeBlock(text, pos)
      if (fenceEnd !== null) {
        pos = fenceEnd
        continue
      }
      const lineRefDef = matchSticky(LINE_REF_DEF_PATTERN, text, pos)
      if (lineRefDef) {
        pos += lineRefDef[0].length
        continue
      }
    }

    const ch = text[pos]!
    if (ch === '\\') {
      pos += pos + 1 < text.length ? 2 : 1
      continue
    }

    if (ch === '`') {
      pos = skipInlineCodeSpan(text, pos)
      continue
    }

    if (ch === '<') {
      const autolink = matchSticky(AUTOLINK_PATTERN, text, pos)
      if (autolink) {
        pos += autolink[0].length
        continue
      }
    }

    if ((ch === 'h' || ch === 'H') && (pos === 0 || !/[A-Za-z0-9_]/.test(text[pos - 1]!))) {
      const bareUrl = matchSticky(BARE_URL_PATTERN, text, pos)
      if (bareUrl) {
        pos += bareUrl[0].length
        continue
      }
    }

    if (ch === '!' || ch === '[') {
      const inlineLink = matchSticky(INLINE_LINK_OR_IMAGE_PATTERN, text, pos)
      if (inlineLink) {
        pos += inlineLink[0].length
        continue
      }
      if (ch === '!') {
        const imageRef = matchSticky(IMAGE_REF_LINK_PATTERN, text, pos)
        if (imageRef) {
          pos += imageRef[0].length
          continue
        }
        pos++
        continue
      }
      const inlineRefDef = matchSticky(INLINE_REF_DEF_PATTERN, text, pos)
      if (inlineRefDef) {
        pos += inlineRefDef[0].length
        continue
      }
      const textRefLink = matchSticky(TEXT_REF_LINK_PATTERN, text, pos)
      if (textRefLink) {
        pos += textRefLink[0].length
        continue
      }
      // 与后端 CITATION_PATTERN 对齐：前面紧邻 ASCII 字母、数字或下划线时视为数组下标（如 arr[1]），不按脚注渲染。
      const precededByWordChar = pos > 0 && /[A-Za-z0-9_]/.test(text[pos - 1]!)
      const citationMatch = precededByWordChar ? null : matchSticky(CITATION_AT_POS_PATTERN, text, pos)
      if (citationMatch) {
        const index = Number(citationMatch[1])
        const slug = Number.isSafeInteger(index) && index >= 1 ? sources[index - 1] : undefined
        if (slug) {
          pushText(pos)
          segments.push({
            kind: 'citation',
            index,
            slug,
            label: citationMatch[0],
          })
          textStart = pos + citationMatch[0].length
        }
        pos += citationMatch[0].length
        continue
      }
    }

    pos++
  }

  pushText(text.length)
  return segments
}

/** 创建无原型链的标题映射表，避免 constructor、toString 等合法 slug 命中 Object.prototype。 */
export function createCitationTitleMap(
  initial?: Readonly<Record<string, string>>,
): Record<string, string> {
  const map: Record<string, string> = Object.create(null)
  if (initial) {
    for (const [slug, title] of Object.entries(initial)) {
      const cleanSlug = slug.trim()
      const cleanTitle = typeof title === 'string' ? title.trim() : ''
      if (cleanSlug && cleanTitle) {
        map[cleanSlug] = cleanTitle
      }
    }
  }
  return map
}

/** 安全读取指定 slug 的已缓存标题，严格忽略原型链属性。 */
export function readCitationTitle(
  titleMap: Readonly<Record<string, string>>,
  slug: string,
): string | undefined {
  if (!Object.hasOwn(titleMap, slug)) {
    return undefined
  }
  const title = titleMap[slug]
  return typeof title === 'string' && title.trim() ? title.trim() : undefined
}

/** 结合已解析标题缓存组装有序来源展示项；缺失标题平滑降级为 Slug。 */
export function resolveCitationItems(
  sources: readonly string[],
  titleMap: Readonly<Record<string, string>>,
): ResolvedCitation[] {
  return sources.map((slug, offset) => {
    const index = offset + 1
    const resolvedTitle = readCitationTitle(titleMap, slug)
    return {
      index,
      displayIndex: formatCitationIndex(index),
      slug,
      href: buildCitationHref(slug),
      title: resolvedTitle || formatCitationFallbackTitle(slug),
      typeLabel: DEFAULT_CITATION_TYPE_LABEL,
    }
  })
}

/**
 * 筛选回答正文中实际被引用的来源项；流式输出期间返回空数组以避免未引用候选提前闪烁。
 * 保留来源原始 `index` 与 `displayIndex`，确保与正文 `[N]` 脚注编号一致。
 */
export function filterReferencedCitations(
  segments: readonly AnswerSegment[],
  citations: readonly ResolvedCitation[],
  streaming = false,
): ResolvedCitation[] {
  if (streaming || !segments.length || !citations.length) {
    return []
  }
  const citedIndices = new Set<number>()
  for (const segment of segments) {
    if (segment.kind === 'citation') {
      citedIndices.add(segment.index)
    }
  }
  if (!citedIndices.size) {
    return []
  }
  return citations.filter((item) => citedIndices.has(item.index))
}
