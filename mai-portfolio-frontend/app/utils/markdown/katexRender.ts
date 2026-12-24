import { DomUtils, parseDocument } from 'htmlparser2'

/**
 * 数学公式渲染的共享安全与防 DoS 限额，供博客阅读器、编辑器与 AI 助手统一执行。
 * 单条长度、整篇/整条回答数量与总字符数在解析与渲染边界共同约束，避免恶意公式耗尽主线程。
 */
export const MATH_LIMITS = {
  characters: 4000,
  formulas: 128,
  documentCharacters: 32000,
  maxExpand: 200,
  maxSize: 20,
} as const

/** KaTeX 渲染产物允许保留的 HTML/MathML/SVG 标签白名单。 */
export const ALLOWED_MATH_TAGS: ReadonlySet<string> = new Set(
  'span math semantics annotation mrow mi mo mn mtext mspace msup msub msubsup mfrac msqrt mroot mstyle mtable mtr mtd mover munder munderover mpadded menclose mphantom svg path line'.split(
    ' ',
  ),
)

/** KaTeX 渲染产物允许保留的布局与 MathML 属性白名单。 */
export const ALLOWED_MATH_ATTRIBUTES: ReadonlySet<string> = new Set(
  'class style xmlns aria-hidden encoding display mathvariant stretchy fence separator accent accentunder largeop movablelimits symmetric lspace rspace minsize maxsize scriptlevel displaystyle columnalign columnspacing rowspacing width height depth voffset viewBox preserveAspectRatio d fill stroke stroke-width x1 x2 y1 y2'.split(
    ' ',
  ),
)

/** 安全过滤后的 KaTeX DOM 文档及紧凑静态 HTML 产物。 */
export interface SafeKatexDocument {
  children: ReturnType<typeof parseDocument>['children']
  compactHtml: string
}

type KatexHtmlNode = ReturnType<typeof parseDocument>['children'][number]

const SAFE_KATEX_CACHE_LIMIT = 256
const safeKatexHtmlCache = new Map<string, string>()

function cacheKey(source: string, block: boolean): string {
  return `${block ? 'B' : 'I'}:${source}`
}

function writeCache(key: string, html: string): void {
  if (safeKatexHtmlCache.has(key)) {
    safeKatexHtmlCache.delete(key)
  } else if (safeKatexHtmlCache.size >= SAFE_KATEX_CACHE_LIMIT) {
    const oldestKey = safeKatexHtmlCache.keys().next().value
    if (oldestKey !== undefined) {
      safeKatexHtmlCache.delete(oldestKey)
    }
  }
  safeKatexHtmlCache.set(key, html)
}

/** 递归按标签与属性白名单原地裁剪 KaTeX 产物节点，拒绝任何非预期标签或事件属性。 */
function filterKatexNode(node: KatexHtmlNode): boolean {
  if (node.type === 'text') {
    return true
  }
  if (!('attribs' in node) || !ALLOWED_MATH_TAGS.has(node.name)) {
    return false
  }
  node.attribs = Object.fromEntries(
    Object.entries(node.attribs).filter(([key]) => ALLOWED_MATH_ATTRIBUTES.has(key)),
  )
  node.children = node.children.filter(filterKatexNode)
  return true
}

/**
 * 使用独立宏环境与安全限额按需调用 KaTeX，并对生成物执行白名单 DOM 过滤。
 * 任一环节超限、语法报错或加载失败均返回 null，由调用方优雅降级为转义后的 LaTeX 原文。
 */
export async function renderSafeKatexDocument(
  source: string,
  block: boolean,
): Promise<SafeKatexDocument | null> {
  if (source.length > MATH_LIMITS.characters) {
    return null
  }
  try {
    // 按需加载 KaTeX；每次渲染创建独立空宏对象，确保 \gdef 不会跨公式或跨请求污染。
    const katex = (await import('katex')).default
    const rawHtml = katex.renderToString(source, {
      displayMode: block,
      output: 'htmlAndMathml',
      throwOnError: true,
      trust: false,
      strict: 'ignore',
      maxExpand: MATH_LIMITS.maxExpand,
      maxSize: MATH_LIMITS.maxSize,
      macros: {},
      globalGroup: false,
    })
    const generated = parseDocument(rawHtml, { xmlMode: true, decodeEntities: true })
    generated.children = generated.children.filter(filterKatexNode)
    return {
      children: generated.children,
      compactHtml: '<span>' + DomUtils.getOuterHTML(generated.children) + '</span>',
    }
  } catch {
    return null
  }
}

/** 同步读取已缓存的安全 KaTeX 紧凑 HTML，避免重复公式或重挂载时短暂闪烁原文。 */
export function peekSafeKatexHtml(source: string, block: boolean): string | null {
  const key = cacheKey(source, block)
  const cached = safeKatexHtmlCache.get(key)
  if (cached === undefined) {
    return null
  }
  // 命中后刷新 LRU 顺序，优先保留当前会话中反复出现的变量与核心公式。
  safeKatexHtmlCache.delete(key)
  safeKatexHtmlCache.set(key, cached)
  return cached
}

/**
 * 按需将单条 LaTeX 渲染为白名单过滤后的紧凑静态 HTML 字符串（带轻量 LRU 缓存）。
 * 仅供受控公式组件以 `createStaticVNode` 挂载，不接受外部 HTML 输入。
 */
export async function renderSafeKatexHtml(source: string, block: boolean): Promise<string | null> {
  const cached = peekSafeKatexHtml(source, block)
  if (cached !== null) {
    return cached
  }
  const rendered = await renderSafeKatexDocument(source, block)
  if (!rendered) {
    return null
  }
  writeCache(cacheKey(source, block), rendered.compactHtml)
  return rendered.compactHtml
}

/** 清空内存公式渲染缓存（供单元测试隔离使用）。 */
export function clearSafeKatexCache(): void {
  safeKatexHtmlCache.clear()
}
