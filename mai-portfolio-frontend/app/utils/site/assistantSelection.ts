/** 允许触发划词快捷提问的站内内容容器。 */
export const ASSISTANT_SELECTION_SCOPE =
  '[data-home-content], [data-assistant-content], .assistant-log'

/** 划词工具栏需要避开的交互控件、可编辑区域、链接、代码块与导航容器。 */
export const ASSISTANT_SELECTION_EXCLUDED =
  'button, input, textarea, select, [contenteditable="true"], a[href], pre, code, nav, [data-assistant-selection-ignore]'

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
  querySelectorAll?(selector: string): Iterable<TNode>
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

/** 判断选区元素是否位于允许划词的内容区域且不在排除控件或代码块内。 */
export function isEligibleSelectionElement(element: ClosestCapableElement | null): boolean {
  if (!element) {
    return false
  }
  return Boolean(
    element.closest(ASSISTANT_SELECTION_SCOPE) && !element.closest(ASSISTANT_SELECTION_EXCLUDED),
  )
}

/**
 * 校验真实选区 Range：除检查公共祖先外，同时校验起止端点并检查选区是否与排除控件/链接/代码块相交。
 */
export function isEligibleSelectionRange<TNode>(range: SelectionRangeLike<TNode> | null): boolean {
  if (!range) {
    return false
  }
  const commonElement = toClosestCapableElement(range.commonAncestorContainer)
  if (!isEligibleSelectionElement(commonElement)) {
    return false
  }
  const startElement =
    range.startContainer !== undefined ? toClosestCapableElement(range.startContainer) : null
  if (range.startContainer !== undefined && !isEligibleSelectionElement(startElement)) {
    return false
  }
  const endElement =
    range.endContainer !== undefined ? toClosestCapableElement(range.endContainer) : null
  if (range.endContainer !== undefined && !isEligibleSelectionElement(endElement)) {
    return false
  }
  if (commonElement?.querySelectorAll && typeof range.intersectsNode === 'function') {
    for (const excluded of commonElement.querySelectorAll(ASSISTANT_SELECTION_EXCLUDED)) {
      if (range.intersectsNode(excluded)) {
        return false
      }
    }
  }
  return true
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
      offsetLeft: Number.isFinite(visual.offsetLeft) ? visual.offsetLeft : 0,
      offsetTop: Number.isFinite(visual.offsetTop) ? visual.offsetTop : 0,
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
  if (viewport.width <= 0 || viewport.height <= 0) {
    return null
  }
  if (rect.width <= 0 && rect.height <= 0) {
    return null
  }
  const offsetLeft = Number.isFinite(viewport.offsetLeft) ? (viewport.offsetLeft ?? 0) : 0
  const offsetTop = Number.isFinite(viewport.offsetTop) ? (viewport.offsetTop ?? 0) : 0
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

  const gap = options.gap ?? SELECTION_TOOLS_GAP
  const padding = options.padding ?? SELECTION_TOOLS_VIEWPORT_PADDING
  const maxWidth = Math.max(0, Math.floor(viewport.width - padding * 2))
  const maxHeight = Math.max(0, Math.floor(viewport.height - padding * 2))
  const width = Math.min(Math.max(0, toolbarSize.width), maxWidth)
  const height = Math.min(Math.max(0, toolbarSize.height), maxHeight)

  const minX = offsetLeft + padding
  const minY = offsetTop + padding
  const maxRightEdge = viewportRight - padding
  const maxBottomEdge = viewportBottom - padding

  const belowY = rect.bottom + gap
  const aboveY = rect.top - height - gap
  const fitsBelow = belowY + height <= maxBottomEdge
  const fitsAbove = aboveY >= minY

  let placement: 'bottom' | 'top'
  let rawY: number
  if (fitsBelow) {
    placement = 'bottom'
    rawY = belowY
  } else if (fitsAbove) {
    placement = 'top'
    rawY = aboveY
  } else if (viewportBottom - rect.bottom >= rect.top - offsetTop) {
    placement = 'bottom'
    rawY = belowY
  } else {
    placement = 'top'
    rawY = aboveY
  }

  const maxX = Math.max(minX, maxRightEdge - width)
  const maxY = Math.max(minY, maxBottomEdge - height)
  const preferredLeft = rect.left
  const rawX = preferredLeft + width <= maxRightEdge ? preferredLeft : rect.right - width

  return {
    x: Math.round(clamp(rawX, minX, maxX)),
    y: Math.round(clamp(rawY, minY, maxY)),
    maxWidth,
    placement,
  }
}
