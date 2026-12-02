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

const CITATION_PATTERN = /\[([1-9]\d*)\]/g
const DEFAULT_CITATION_TYPE_LABEL = '博客'
const EMPTY_FALLBACK_TITLE = '站内文章'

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
 * 仅将匹配 1..sources.length 的 [N] 识别为可交互脚注，超出范围或无来源时保持纯文本。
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

  CITATION_PATTERN.lastIndex = 0
  let match = CITATION_PATTERN.exec(text)
  while (match) {
    const index = Number(match[1])
    const slug = Number.isSafeInteger(index) && index >= 1 ? sources[index - 1] : undefined
    if (slug) {
      pushText(match.index)
      segments.push({
        kind: 'citation',
        index,
        slug,
        label: match[0],
      })
      textStart = match.index + match[0].length
    }
    match = CITATION_PATTERN.exec(text)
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
