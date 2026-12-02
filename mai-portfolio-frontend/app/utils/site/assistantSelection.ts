/** 允许触发划词快捷提问的站内内容容器。 */
export const ASSISTANT_SELECTION_SCOPE =
  '[data-home-content], [data-assistant-content], .assistant-log'

/** 划词工具栏需要避开的交互控件与可编辑区域。 */
export const ASSISTANT_SELECTION_EXCLUDED = 'button,input,textarea,select,[contenteditable="true"]'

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
}

export interface SelectionToolsPosition {
  x: number
  y: number
  placement: 'bottom' | 'top'
}

interface SelectionToolsPositionOptions {
  gap?: number
  padding?: number
}

interface ClosestCapableElement {
  closest(selector: string): unknown
}

/** 判断选区公共祖先元素是否位于允许划词的内容区域且不在交互控件内。 */
export function isEligibleSelectionElement(element: ClosestCapableElement | null): boolean {
  if (!element) {
    return false
  }
  return Boolean(
    element.closest(ASSISTANT_SELECTION_SCOPE) && !element.closest(ASSISTANT_SELECTION_EXCLUDED),
  )
}

function clamp(value: number, min: number, max: number): number {
  if (max <= min) {
    return min
  }
  return Math.min(Math.max(value, min), max)
}

/**
 * 计算划词工具栏在视口内的安全定位：
 * 纵向优先位于选区下方，底边不足时翻转到选区上方；
 * 横向优先与选区左对齐，右边不足时翻转对齐选区右缘并钳制在视口边距内。
 */
export function computeSelectionToolsPosition(
  rect: SelectionRectLike,
  viewport: ViewportSize,
  toolbarSize: ViewportSize = DEFAULT_SELECTION_TOOLS_SIZE,
  options: SelectionToolsPositionOptions = {},
): SelectionToolsPosition | null {
  if (viewport.width <= 0 || viewport.height <= 0) {
    return null
  }
  if (rect.width <= 0 && rect.height <= 0) {
    return null
  }
  if (
    rect.bottom <= 0 ||
    rect.top >= viewport.height ||
    rect.right <= 0 ||
    rect.left >= viewport.width
  ) {
    return null
  }

  const gap = options.gap ?? SELECTION_TOOLS_GAP
  const padding = options.padding ?? SELECTION_TOOLS_VIEWPORT_PADDING
  const maxWidth = Math.max(0, viewport.width - padding * 2)
  const maxHeight = Math.max(0, viewport.height - padding * 2)
  const width = Math.min(Math.max(0, toolbarSize.width), maxWidth)
  const height = Math.min(Math.max(0, toolbarSize.height), maxHeight)

  const belowY = rect.bottom + gap
  const aboveY = rect.top - height - gap
  const fitsBelow = belowY + height <= viewport.height - padding
  const fitsAbove = aboveY >= padding

  let placement: 'bottom' | 'top'
  let rawY: number
  if (fitsBelow) {
    placement = 'bottom'
    rawY = belowY
  } else if (fitsAbove) {
    placement = 'top'
    rawY = aboveY
  } else if (viewport.height - rect.bottom >= rect.top) {
    placement = 'bottom'
    rawY = belowY
  } else {
    placement = 'top'
    rawY = aboveY
  }

  const maxX = Math.max(padding, viewport.width - width - padding)
  const maxY = Math.max(padding, viewport.height - height - padding)
  const preferredLeft = rect.left
  const rawX =
    preferredLeft + width <= viewport.width - padding ? preferredLeft : rect.right - width

  return {
    x: Math.round(clamp(rawX, padding, maxX)),
    y: Math.round(clamp(rawY, padding, maxY)),
    placement,
  }
}
