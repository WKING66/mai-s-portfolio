import type { AssistantQuoteSource, AssistantQuoteSourceType } from './assistantQuestion'

/** 允许触发划词快捷提问的公开站内内容容器（覆盖公开页主内容区、首页与显式标注内容区）。 */
export const ASSISTANT_SELECTION_SCOPE = 'main, [data-home-content], [data-assistant-content]'

/**
 * 划词工具栏仅排除 AI 助手自身界面、交互表单控件、可编辑区域与导航容器；
 * 正文中的行内代码 `code`、代码块 `pre` 与正文超链接 `a[href]` 均允许划词提问。
 */
export const ASSISTANT_SELECTION_EXCLUDED =
  'button, input, textarea, select, [contenteditable], nav, form, [data-assistant-selection-ignore], .assistant-shell, .assistant-drawer, .assistant-launch, .selection-tools'

/** 公开内容容器与实体卡片标注划词来源的语义属性选择器。 */
export const ASSISTANT_SOURCE_SELECTOR = '[data-assistant-source-type]'

export const SELECTION_TOOLS_GAP = 8
export const SELECTION_TOOLS_VIEWPORT_PADDING = 8

/** 工具栏尚未测量 DOM 尺寸时的默认估算宽高。 */
export const DEFAULT_SELECTION_TOOLS_SIZE = {
  width: 252,
  height: 44,
} as const

export interface SelectionRectLike {
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
}

export interface ViewportSize {
  width: number
  height: number
  offsetLeft?: number
  offsetTop?: number
}

export interface VisualViewportLike {
  width: number
  height: number
  offsetLeft: number
  offsetTop: number
}

export interface ViewportWindowLike {
  innerWidth: number
  innerHeight: number
  visualViewport?: VisualViewportLike | null
}

export interface SelectionToolsPosition {
  x: number
  y: number
  maxWidth: number
  placement: 'bottom' | 'top'
}

interface SelectionToolsPositionOptions {
  gap?: number
  padding?: number
}

export interface ClosestCapableElement<TNode = unknown> {
  closest(selector: string): unknown
  getAttribute?(name: string): string | null
  querySelectorAll?(selector: string): Iterable<TNode>
}

/**
 * 划词来源解析的路由与文档标题兜底上下文。
 * 仅在选区祖先未标注 `data-assistant-source-type` 且不在 `.assistant-log` 内时生效：
 * - `pathname` 用于识别 `/`（首页）、`/blog/:slug`（博客文章）、`/blog`（博客笔记）与 `/projects`（项目作品）；
 * - `documentTitle` 用于在缺少实体标题标注时提取页面或文章主标题（自动剥离 ` · ` / ` - ` 站点后缀）。
 */
export interface SelectionSourceFallbackContext {
  pathname?: string
  documentTitle?: string
}

export interface SelectionNodeLike<TNode = unknown> {
  parentElement?: ClosestCapableElement<TNode> | null
  closest?: (selector: string) => unknown
  querySelectorAll?: (selector: string) => Iterable<TNode>
}

export interface SelectionRangeLike<TNode = unknown> {
  commonAncestorContainer: SelectionNodeLike<TNode> | null
  startContainer?: SelectionNodeLike<TNode> | null
  endContainer?: SelectionNodeLike<TNode> | null
  intersectsNode?: (node: TNode) => boolean
}

function toClosestCapableElement<TNode>(
  node: SelectionNodeLike<TNode> | null | undefined,
): ClosestCapableElement<TNode> | null {
  if (!node) {
    return null
  }
  if (typeof node.closest === 'function') {
    return node as ClosestCapableElement<TNode>
  }
  return node.parentElement ?? null
}

/** 判断路径是否属于禁用访客划词的后台管理路由。 */
export function isAdminSelectionPath(pathname?: string): boolean {
  const normalized = pathname?.trim() ?? ''
  return normalized === '/admin' || normalized.startsWith('/admin/')
}

/** 判断选区元素是否位于允许划词的公开内容区域且不在排除控件或助手自身区域内。 */
export function isEligibleSelectionElement(element: ClosestCapableElement | null): boolean {
  if (!element) {
    return false
  }
  return Boolean(
    element.closest(ASSISTANT_SELECTION_SCOPE) && !element.closest(ASSISTANT_SELECTION_EXCLUDED),
  )
}

/**
 * 判断被排除节点自身或其任意祖先是否处于视觉隐藏状态：
 * - 不将 `aria-hidden="true"` 视为隐藏（可见元素带 `aria-hidden="true"` 仍会被拖选中）；
 * - 沿祖先链检查 `[hidden]` 属性与计算样式 `display: none` / `visibility: hidden`，
 *   避免 `<div hidden><button>` 或隐藏/折叠容器中的控件误拦跨段正文选区。
 */
function isHiddenExcludedElement(node: unknown): boolean {
  if (!node || typeof node !== 'object') {
    return false
  }
  const candidate = node as {
    hidden?: boolean
    closest?: (selector: string) => unknown
    parentElement?: unknown
  }
  if (candidate.hidden || candidate.closest?.('[hidden]')) {
    return true
  }
  return hiddenByStyle(node)
}

function hiddenByStyle(node: unknown) {
  if (
    typeof window !== 'undefined' &&
    typeof window.getComputedStyle === 'function' &&
    typeof Element !== 'undefined' &&
    node instanceof Element
  ) {
    let current: Element | null = node
    while (current) {
      const style = window.getComputedStyle(current)
      if (style.display === 'none' || style.visibility === 'hidden') {
        return true
      }
      current = current.parentElement
    }
  }
  return false
}

/**
 * 校验真实选区 Range：
 * - 后台 `/admin/**` 路由直接禁用；
 * - 校验公共祖先及起止端点均位于公开主内容区且不在助手自身界面、导航或表单交互控件内；
 * - 校验选区不跨越可见的排除容器（如首页 `.home-ask-slot`、`button`、`nav`、`form`），
 *   同时正文中的 `code`、`pre`、`a[href]` 与隐藏/折叠占位节点不被误拦截。
 */
export function isEligibleSelectionRange<TNode>(
  range: SelectionRangeLike<TNode> | null,
  context: { pathname?: string } = {},
): boolean {
  if (!range || isAdminSelectionPath(context.pathname)) {
    return false
  }
  const commonElement = toClosestCapableElement(range.commonAncestorContainer)
  if (!isEligibleSelectionElement(commonElement)) {
    return false
  }
  if (!eligibleBoundary(range.startContainer) || !eligibleBoundary(range.endContainer)) {
    return false
  }
  return avoidsExcludedNodes(range, commonElement)
}

function eligibleBoundary(node: unknown) {
  return node === undefined || isEligibleSelectionElement(toClosestCapableElement(node))
}

function avoidsExcludedNodes<TNode>(
  range: SelectionRangeLike<TNode>,
  commonElement: ClosestCapableElement<TNode> | null,
) {
  if (commonElement?.querySelectorAll && typeof range.intersectsNode === 'function') {
    for (const excluded of commonElement.querySelectorAll(ASSISTANT_SELECTION_EXCLUDED)) {
      if (!isHiddenExcludedElement(excluded) && range.intersectsNode(excluded)) {
        return false
      }
    }
  }
  return true
}

const VALID_SOURCE_TYPES = new Set<AssistantQuoteSourceType>([
  'blog',
  'project',
  'page',
  'assistant',
])

function isValidSourceType(value: string | null | undefined): value is AssistantQuoteSourceType {
  return typeof value === 'string' && VALID_SOURCE_TYPES.has(value as AssistantQuoteSourceType)
}

function readElementAttribute(element: unknown, name: string): string {
  if (!element || typeof element !== 'object') {
    return ''
  }
  const candidate = element as { getAttribute?: (attr: string) => string | null }
  if (typeof candidate.getAttribute !== 'function') {
    return ''
  }
  return candidate.getAttribute(name)?.trim() ?? ''
}

function cleanDocumentTitle(rawTitle: string | undefined): string {
  if (!rawTitle) {
    return ''
  }
  const trimmed = rawTitle.trim()
  if (!trimmed) {
    return ''
  }
  const primary = trimmed.split(/\s+[·|-]\s+/)[0]?.trim() ?? ''
  return primary || trimmed
}

function safeDecodeSlug(rawSlug: string): string {
  try {
    return decodeURIComponent(rawSlug).trim()
  } catch {
    return rawSlug.trim()
  }
}

/**
 * 解析当前有效选区所属的语义来源：
 * 1. 优先读取选区最近实体卡片或内容容器上的 `data-assistant-source-*`；
 * 2. 其次识别聊天历史 `.assistant-log`；
 * 3. 最后结合路由路径与页面标题兜底区分博客文章、项目、网页内容与首页。
 */
export function resolveSelectionSource<TNode>(
  range: SelectionRangeLike<TNode> | null,
  fallback: SelectionSourceFallbackContext = {},
): AssistantQuoteSource | undefined {
  if (!range) {
    return undefined
  }
  const anchorElement =
    toClosestCapableElement(range.commonAncestorContainer) ??
    toClosestCapableElement(range.startContainer)
  if (!anchorElement) {
    return undefined
  }

  return (
    taggedSource(anchorElement) ??
    conversationSource(anchorElement) ??
    pageSource(anchorElement, fallback)
  )
}

function taggedSource(anchorElement: ClosestCapableElement): AssistantQuoteSource | undefined {
  const taggedElement = anchorElement.closest(ASSISTANT_SOURCE_SELECTOR)
  const rawType = readElementAttribute(taggedElement, 'data-assistant-source-type')
  if (isValidSourceType(rawType)) {
    const title = readElementAttribute(taggedElement, 'data-assistant-source-title')
    const slug = readElementAttribute(taggedElement, 'data-assistant-source-slug')
    return {
      type: rawType,
      ...(title ? { title } : {}),
      ...(slug ? { slug } : {}),
    }
  }
}

function conversationSource(
  anchorElement: ClosestCapableElement,
): AssistantQuoteSource | undefined {
  if (anchorElement.closest('.assistant-log')) {
    if (anchorElement.closest('.stream-content')) {
      return { type: 'assistant', title: 'AI对话回复' }
    }
    if (anchorElement.closest('.source-section')) {
      return { type: 'assistant', title: '参考来源' }
    }
    if (anchorElement.closest('.assistant-question')) {
      return { type: 'assistant', title: '用户提问' }
    }
    if (anchorElement.closest('.assistant-welcome')) {
      return { type: 'assistant', title: '向导欢迎语' }
    }
    return { type: 'assistant', title: '对话记录' }
  }
}

function pageSource(
  anchorElement: ClosestCapableElement,
  fallback: SelectionSourceFallbackContext,
): AssistantQuoteSource | undefined {
  const rawPath = fallback.pathname?.trim() ?? ''
  const normalizedPath = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath
  const pageTitle = cleanDocumentTitle(fallback.documentTitle)

  if (normalizedPath === '/' || anchorElement.closest('[data-home-content]')) {
    return { type: 'page', title: '首页' }
  }

  return blogSource(normalizedPath, pageTitle) ?? pageLabel(normalizedPath, pageTitle)
}

function blogSource(normalizedPath: string, pageTitle: string): AssistantQuoteSource | undefined {
  const blogDetailMatch = /^\/blog\/([^/?#]+)$/.exec(normalizedPath)
  if (blogDetailMatch?.[1]) {
    const slug = safeDecodeSlug(blogDetailMatch[1])
    return {
      type: 'blog',
      ...(pageTitle && pageTitle !== '博客' ? { title: pageTitle } : {}),
      ...(slug ? { slug } : {}),
    }
  }
}

function pageLabel(normalizedPath: string, pageTitle: string): AssistantQuoteSource | undefined {
  if (normalizedPath === '/blog') {
    return { type: 'page', title: '博客笔记' }
  }

  if (normalizedPath === '/projects') {
    return { type: 'page', title: '项目作品' }
  }

  if (pageTitle) {
    return { type: 'page', title: pageTitle }
  }

  if (normalizedPath) {
    return { type: 'page' }
  }

  return undefined
}

/**
 * 读取当前可见视口尺寸与偏移；双指缩放下优先使用 visualViewport，缺失时退回布局视口与 0 偏移。
 */
export function resolveSelectionViewport(
  win: ViewportWindowLike,
  fallbackSize?: { width: number; height: number },
): Required<ViewportSize> {
  const visual = win.visualViewport
  if (visual && visual.width > 0 && visual.height > 0) {
    return {
      width: visual.width,
      height: visual.height,
      offsetLeft: finiteOffset(visual.offsetLeft),
      offsetTop: finiteOffset(visual.offsetTop),
    }
  }
  const width = fallbackSize && fallbackSize.width > 0 ? fallbackSize.width : win.innerWidth
  const height = fallbackSize && fallbackSize.height > 0 ? fallbackSize.height : win.innerHeight
  return {
    width,
    height,
    offsetLeft: 0,
    offsetTop: 0,
  }
}

function clamp(value: number, min: number, max: number): number {
  if (max <= min) {
    return min
  }
  return Math.min(Math.max(value, min), max)
}

/**
 * 计算划词工具栏在可见视口内的安全定位：
 * 纵向优先位于选区下方，底边不足时翻转到选区上方；
 * 横向优先与选区左对齐，右边不足时翻转对齐选区右缘并钳制在可见视口边距内（兼容 visualViewport 偏移）。
 */
export function computeSelectionToolsPosition(
  rect: SelectionRectLike,
  viewport: ViewportSize,
  toolbarSize: Pick<ViewportSize, 'width' | 'height'> = DEFAULT_SELECTION_TOOLS_SIZE,
  options: SelectionToolsPositionOptions = {},
): SelectionToolsPosition | null {
  if (rect.width <= 0 && rect.height <= 0) {
    return null
  }
  const bounds = visibleSelectionBounds(rect, viewport)
  if (!bounds) {
    return null
  }

  const { offsetLeft, offsetTop, viewportRight, viewportBottom } = bounds
  const padding = options.padding ?? SELECTION_TOOLS_VIEWPORT_PADDING
  const maxWidth = Math.max(0, Math.floor(viewport.width - padding * 2))
  const maxHeight = Math.max(0, Math.floor(viewport.height - padding * 2))
  const width = Math.min(Math.max(0, toolbarSize.width), maxWidth)
  const height = Math.min(Math.max(0, toolbarSize.height), maxHeight)

  const minX = offsetLeft + padding
  const minY = offsetTop + padding
  const maxRightEdge = viewportRight - padding
  const { placement, rawY } = verticalPlacement(
    rect,
    height,
    options,
    offsetTop,
    viewportBottom,
    padding,
  )

  const maxX = Math.max(minX, maxRightEdge - width)
  const maxY = Math.max(minY, viewportBottom - padding - height)
  const preferredLeft = rect.left
  const rawX = preferredLeft + width <= maxRightEdge ? preferredLeft : rect.right - width

  return {
    x: Math.round(clamp(rawX, minX, maxX)),
    y: Math.round(clamp(rawY, minY, maxY)),
    maxWidth,
    placement,
  }
}

function verticalPlacement(
  rect: SelectionRectLike,
  height: number,
  options: SelectionToolsPositionOptions,
  offsetTop: number,
  viewportBottom: number,
  padding: number,
) {
  const gap = options.gap ?? SELECTION_TOOLS_GAP

  const belowY = rect.bottom + gap
  const aboveY = rect.top - height - gap
  const fitsBelow = belowY + height <= viewportBottom - padding
  const fitsAbove = aboveY >= offsetTop + padding
  const below = fitsBelow || (!fitsAbove && viewportBottom - rect.bottom >= rect.top - offsetTop)
  return below
    ? { placement: 'bottom' as const, rawY: belowY }
    : { placement: 'top' as const, rawY: aboveY }
}

function finiteOffset(value?: number) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function visibleSelectionBounds(rect: SelectionRectLike, viewport: ViewportSize) {
  if (viewport.width <= 0 || viewport.height <= 0) {
    return null
  }
  const offsetLeft = finiteOffset(viewport.offsetLeft)
  const offsetTop = finiteOffset(viewport.offsetTop)
  const viewportRight = offsetLeft + viewport.width
  const viewportBottom = offsetTop + viewport.height
  if (
    rect.bottom <= offsetTop ||
    rect.top >= viewportBottom ||
    rect.right <= offsetLeft ||
    rect.left >= viewportRight
  ) {
    return null
  }
  return { offsetLeft, offsetTop, viewportRight, viewportBottom }
}
